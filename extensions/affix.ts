import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * affix: append/prepend fixed text to each new user message.
 *
 * Safety contract (the whole point):
 * - Interactive and RPC user input is transformed before Pi creates the user
 *   message. History, tool results, summaries and extension control messages
 *   are never rewritten.
 * - Skill and prompt-template commands pass through unchanged because input
 *   runs before Pi expands them.
 * - Fail-open: any error (missing/broken config, unreadable file) sends the
 *   message exactly as written. This extension can never block a send.
 * - Idempotent: a message already ending with the append text (or starting
 *   with the prepend text) is left alone, so retries/steers cannot stack it.
 * - Session-local switch: /affix off affects only this Pi process.
 * - Subagent children (PI_SUBAGENT_CHILD=1) are skipped unless the config
 *   explicitly sets "subagents": true.
 * - No network, no processes, no system-prompt or tool changes.
 * - Deterministic: text is read fresh, newlines normalized to LF, and no
 *   mtime-based cache can return stale or differently-shaped content.
 *
 * Config: <agentDir>/affix.json  (agentDir = $PI_CODING_AGENT_DIR or ~/.pi/agent)
 * {
 *   "enabled": false,
 *   "appendFile": "affix-append.md",
 *   "prependFile": "affix-prepend.md",
 *   "models": [],
 *   "subagents": false,
 *   "rules": [
 *     { "match": { "provider": "magpie", "agent": "executor" }, "appendFile": "executor.md" },
 *     { "match": { "agent": "coordinator" }, "skip": true }
 *   ]
 * }
 * Text files are re-read on every message; cap 8 KiB each.
 */

const MAX_BYTES = 8 * 1024;
export const AFFIX_PROVENANCE_CUSTOM_TYPE = "pi-affix-provenance";
const AFFIX_PROVENANCE_VERSION = 1;

interface RuleMatch {
	provider?: string[];
	model?: string[];
	routeGroup?: string[];
	agent?: string[];
}

interface Rule {
	match: RuleMatch;
	skip: boolean;
	appendFile?: string;
	prependFile?: string;
	append?: string;
	prepend?: string;
}

interface Config {
	enabled: boolean;
	appendFile?: string;
	prependFile?: string;
	models: string[];
	subagents: boolean;
	rules: Rule[];
}

interface Route {
	provider: string;
	model: string;
	routeGroup: string;
	agent: string;
}

interface AffixContent {
	append: string;
	prepend: string;
}

interface AffixTransform {
	text: string;
	prepend?: string;
	append?: string;
}

export const START_LINE =
	"You are working inside Orca, a multi-agent IDE. You are a dispatched worker.";
export const TASK_SEPARATOR = "\n---\n\n=== TASK ===\n";

const TASK_ID_RE = /^task_[0-9a-f]{12}$/;
const DISPATCH_ID_RE = /^ctx_[0-9a-f]{12}$/;
const TERM_ID_RE =
	/^term_(?:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|[0-9a-f]{32})$/;
const COORDINATOR_ID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const TERMINAL_COORDINATOR_LINE =
	"Your coordinator receives mail you send with no recipient.";
const MINIMAL_PREAMBLE_IDENTITY_LINE =
	"task_id={{TASK_ID}} dispatch_id={{DISPATCH_ID}} terminal={{TERM_ID}}";
const MINIMAL_PREAMBLE_SESSION_IDENTITY_LINE =
	"task_id={{TASK_ID}} dispatch_id={{DISPATCH_ID}} session=orca_session_id:{{SESSION_ID}}";
const MINIMAL_PREAMBLE_COORDINATOR_LINE =
	"coordinator=orca_session_id:{{COORDINATOR_ID}}";
const MINIMAL_PREAMBLE_BODY_LINES = [
	"orca orchestration:",
	"Orca message: check --terminal {{TERM_ID}}",
	"Ask coordinator, end turn; Orca wakes you: ask --from {{TERM_ID}} --question '<question>'",
	"Blocked, coordinator acts: send --from {{TERM_ID}} --type escalation --subject 'Blocked: <reason>' --body '<details>' --task-id {{TASK_ID}} --dispatch-id {{DISPATCH_ID}}",
	"Optional: task-update --from {{TERM_ID}} --note '<status>'",
	"Reply asked only, no thanks/ack: reply --from {{TERM_ID}} --id <message_id> --body '<answer>'",
	"Finish once: orca orchestration send --from {{TERM_ID}} --type worker_done --subject '<short status>' --body '<summary: did/found/left>' --task-id {{TASK_ID}} --dispatch-id {{DISPATCH_ID}} --outcome succeeded",
	"--outcome failed only if cannot finish; poor results still succeeded, list them in --body; --files-modified/--report-path only real; follow printed recovery on send failure.",
	"Quote --subject/--question/--note/--body; complex: --body-file/--note-file <path>, unchanged until sent.",
	"worker_done ends turn idle: no work/sleep/poll/check; new work arrives as preamble+TASK.",
	"Helpers if asked: worker-start --from {{TERM_ID}} --spec \"<sub-task>\" --worktree current --agent <agent> --json; helper question/escalation/worker_done enter your check.",
	"After dispatch end turn wait Orca native messages, no block/sleep/poll; all settled (worker_done/failed start/stop/abandon) send worker_done naming failed; nesting capped.",
	"Shared git stash: no bare git stash pop/drop/clear; use WIP commit or git stash apply <sha>.",
];

const MINIMAL_TOKEN_RE =
	/\{\{(TASK_ID|DISPATCH_ID|TERM_ID|COORDINATOR_ID|SESSION_ID)\}\}/g;

export interface OrcaIdentity {
	taskId: string;
	dispatchId: string;
	terminal?: string;
	sessionId?: string;
	coordinatorId?: string;
}

export type OrcaReason =
	| "stripped"
	| "disabled"
	| "not_orca"
	| "wrong_source"
	| "missing_task_body"
	| "parse_error";

export interface OrcaInputEvent {
	text: string;
	source?: string;
	images?: unknown;
}

export type OrcaRecognition =
	| {
			status: "matched";
			text: string;
			identity: OrcaIdentity | null;
			taskBody: string;
			boundaryText: string;
		}
	| {
			status: "pass_through";
			reason: OrcaReason;
			text: string;
			suspectedOrca: boolean;
		};

export interface OrcaAnalysis {
	status: "stripped" | "pass_through";
	reason: OrcaReason;
	text: string;
	suspectedOrca: boolean;
}

interface AnalyzeOptions {
	enabled?: boolean;
	handle?: string | undefined;
	sessionId?: string | undefined;
	agentDir?: string;
	model?: { provider?: string; id?: string };
}

export interface OrcaConfig {
	enabled: boolean;
	diagnosticFile?: string;
}

function isSuspectedOrca(text: string): boolean {
	return text === START_LINE || text.startsWith(START_LINE + "\n");
}

function isOrcaDispatchText(text: string): boolean {
	if (isSuspectedOrca(text)) return true;
	const headings = new Set<string>();
	for (const line of text.split("\n")) {
		if (STRUCTURAL_HEADING_SET.has(line)) headings.add(line);
	}
	return headings.size >= 3;
}

function locateTaskBoundary(
	text: string,
): { taskBody: string; boundaryText: string } | null {
	const separatorIndex = text.indexOf(TASK_SEPARATOR);
	if (separatorIndex >= 0) {
		return {
			taskBody: text.slice(separatorIndex + TASK_SEPARATOR.length),
			boundaryText: text.slice(separatorIndex),
		};
	}
	let offset = 0;
	while (offset <= text.length) {
		const newline = text.indexOf("\n", offset);
		const lineEnd = newline < 0 ? text.length : newline;
		if (text.slice(offset, lineEnd) === "=== TASK ===") {
			const bodyStart = newline < 0 ? text.length : newline + 1;
			return { taskBody: text.slice(bodyStart), boundaryText: text.slice(offset) };
		}
		if (newline < 0) break;
		offset = newline + 1;
	}
	return null;
}

function passThrough(
	text: string,
	reason: OrcaReason,
	suspectedOrca: boolean,
): OrcaRecognition {
	return { status: "pass_through", reason, text, suspectedOrca };
}

function buildMinimalPreamble(identity: OrcaIdentity): string {
	const isSession = identity.sessionId !== undefined;
	const values: Record<string, string> = {
		TASK_ID: identity.taskId,
		DISPATCH_ID: identity.dispatchId,
		TERM_ID: isSession ? `orca_session_id:${identity.sessionId}` : (identity.terminal ?? ""),
		COORDINATOR_ID: identity.coordinatorId ?? "",
		SESSION_ID: identity.sessionId ?? "",
	};
	const lines = [
		isSession
			? MINIMAL_PREAMBLE_SESSION_IDENTITY_LINE
			: MINIMAL_PREAMBLE_IDENTITY_LINE,
	];
	if (identity.coordinatorId !== undefined) {
		lines.push(MINIMAL_PREAMBLE_COORDINATOR_LINE);
	}
	if (isSession) {
		lines.push(MINIMAL_PREAMBLE_BODY_LINES[0], ...MINIMAL_PREAMBLE_BODY_LINES.slice(2));
	} else {
		lines.push(...MINIMAL_PREAMBLE_BODY_LINES);
	}
	return (lines.join("\n") + "\n").replace(
		MINIMAL_TOKEN_RE,
		(_match, token: string) => values[token],
	);
}

const STRUCTURAL_HEADINGS = [
	"=== CLI COMMANDS ===",
	"=== AFTER YOU SEND worker_done ===",
	"=== SUB-DISPATCH ===",
	"=== TASK ===",
];
const STRUCTURAL_HEADING_SET = new Set(STRUCTURAL_HEADINGS);
const COORDINATOR_SESSION_PREFIX = "Your coordinator's Orca session ID is: orca_session_id:";
const OWN_SESSION_PREFIX = "Your Orca session ID is: orca_session_id:";

function commandFlagValues(preamble: string, flag: string): string[] {
	const pattern = new RegExp(`--${flag}\\s+([^\\s\x60'\"]+)`, "g");
	const values: string[] = [];
	for (const line of preamble.split("\n")) {
		if (!/^\s*orca orchestration (?:send|ask|check|task-update|reply|worker-start)\b/.test(line)) continue;
		for (const match of line.matchAll(pattern)) {
			const value = match[1];
			if (value.startsWith("<") && value.endsWith(">")) continue;
			values.push(value);
		}
	}
	return values;
}

function singleCandidate(
	values: string[],
	pattern: RegExp,
): { value: string | null; ok: boolean } {
	if (values.length === 0) return { value: null, ok: true };
	const first = values[0];
	if (!pattern.test(first) || values.some((value) => value !== first)) {
		return { value: null, ok: false };
	}
	return { value: first, ok: true };
}

function extractIdentity(
	preamble: string,
	handle: string | undefined,
	sessionId: string | undefined,
): OrcaIdentity | null {
	const lines = preamble.split("\n");
	const taskValues = [
		...preamble.matchAll(/\btask_[A-Za-z0-9_]+/g),
	].map((match) => match[0]).concat(commandFlagValues(preamble, "task-id"));
	const dispatchValues = [...preamble.matchAll(/\bctx_[A-Za-z0-9_]+/g)]
		.map((match) => match[0])
		.concat(commandFlagValues(preamble, "dispatch-id"));
	const terminalValues = [...preamble.matchAll(/\bterm_[A-Za-z0-9_-]+/g)].map(
		(match) => match[0],
	);
	const sessionTokens = [
		...preamble.matchAll(/orca_session_id:([^\s`'\"]+)/g),
	].map((match) => match[1]);
	const coordinatorLines: string[] = [];
	const ownSessionLines: string[] = [];
	let terminalCoordinator = false;
	for (const line of lines) {
		if (line === TERMINAL_COORDINATOR_LINE) {
			terminalCoordinator = true;
		} else if (line.startsWith(COORDINATOR_SESSION_PREFIX)) {
			coordinatorLines.push(line.slice(COORDINATOR_SESSION_PREFIX.length));
		} else if (line.startsWith(OWN_SESSION_PREFIX)) {
			ownSessionLines.push(line.slice(OWN_SESSION_PREFIX.length));
		}
	}
	const fromFlags = commandFlagValues(preamble, "from");
	const ownSessionFlags = fromFlags
		.filter((value) => value.startsWith("orca_session_id:"))
		.map((value) => value.slice("orca_session_id:".length));
	const task = singleCandidate(taskValues, TASK_ID_RE);
	const dispatch = singleCandidate(dispatchValues, DISPATCH_ID_RE);
	const terminal = singleCandidate(terminalValues, TERM_ID_RE);
	const coordinator = singleCandidate(coordinatorLines, COORDINATOR_ID_RE);
	const ownSession = singleCandidate(
		[...ownSessionLines, ...ownSessionFlags],
		COORDINATOR_ID_RE,
	);
	if (!task.ok || !dispatch.ok || !terminal.ok || !coordinator.ok || !ownSession.ok) {
		return null;
	}
	if (!task.value || !dispatch.value) return null;
	if (terminalCoordinator && coordinatorLines.length > 0) return null;
	if (!terminalCoordinator && coordinatorLines.length === 0) return null;
	if (sessionTokens.some((value) => !COORDINATOR_ID_RE.test(value))) return null;
	if (ownSession.value !== null) {
		if (terminalCoordinator || terminal.value !== null) return null;
		if (coordinator.value === null) return null;
		if (
			sessionTokens.some(
				(value) => value !== ownSession.value && value !== coordinator.value,
			)
		) {
			return null;
		}
		if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId !== ownSession.value) {
			return null;
		}
		return {
			taskId: task.value,
			dispatchId: dispatch.value,
			sessionId: ownSession.value,
			coordinatorId: coordinator.value,
		};
	}
	if (terminal.value === null) return null;
	if (terminalCoordinator) {
		if (sessionTokens.length > 0) return null;
		if (typeof handle !== "string" || handle.length === 0 || handle !== terminal.value) return null;
		return { taskId: task.value, dispatchId: dispatch.value, terminal: terminal.value };
	}
	if (coordinator.value === null) return null;
	if (sessionTokens.some((value) => value !== coordinator.value)) return null;
	if (typeof handle !== "string" || handle.length === 0 || handle !== terminal.value) return null;
	return {
		taskId: task.value,
		dispatchId: dispatch.value,
		terminal: terminal.value,
		coordinatorId: coordinator.value,
	};
}

export function recognizeOrcaDispatch(
	event: OrcaInputEvent,
	options: AnalyzeOptions = {},
): OrcaRecognition {
	let text = "";
	let suspected = false;
	try {
		text = typeof event?.text === "string" ? event.text : "";
		suspected = isOrcaDispatchText(text);
		if (options.enabled === false) return passThrough(text, "disabled", suspected);
		if (!suspected) return passThrough(text, "not_orca", false);
		if (event.source === "extension") return passThrough(text, "wrong_source", true);
		const boundary = locateTaskBoundary(text);
		if (!boundary || boundary.taskBody.trim() === "") {
			return passThrough(text, "missing_task_body", true);
		}
		const preamble = text.slice(0, text.length - boundary.boundaryText.length);
		const handle = Object.prototype.hasOwnProperty.call(options, "handle")
			? options.handle
			: process.env.ORCA_TERMINAL_HANDLE;
		const sessionId = Object.prototype.hasOwnProperty.call(options, "sessionId")
			? options.sessionId
			: process.env.ORCA_AGENT_SESSION_ID;
		const identity = extractIdentity(preamble, handle, sessionId);
		return {
			status: "matched",
			text,
			identity,
			taskBody: boundary.taskBody,
			boundaryText: boundary.boundaryText,
		};
	} catch {
		return passThrough(text, "parse_error", suspected);
	}
}

export function rewriteOrcaDispatch(recognition: OrcaRecognition): string | null {
	if (recognition.status !== "matched") return null;
	if (recognition.identity === null) return recognition.boundaryText;
	return buildMinimalPreamble(recognition.identity) + TASK_SEPARATOR + recognition.taskBody;
}

export function analyzeOrcaDispatch(
	event: OrcaInputEvent,
	options: AnalyzeOptions = {},
): OrcaAnalysis {
	const recognition = recognizeOrcaDispatch(event, options);
	if (recognition.status === "matched") {
		const text = rewriteOrcaDispatch(recognition);
		if (text !== null) {
			return { status: "stripped", reason: "stripped", text, suspectedOrca: true };
		}
	}
	const failed = recognition as Extract<OrcaRecognition, { status: "pass_through" }>;
	return {
		status: "pass_through",
		reason: failed.reason,
		text: failed.text,
		suspectedOrca: failed.suspectedOrca,
	};
}

export function slimOrcaDispatch(
	event: OrcaInputEvent,
	options: AnalyzeOptions = {},
): OrcaAnalysis {
	return analyzeOrcaDispatch(event, options);
}

export function loadOrcaPreambleConfig(dir: string = agentDir()): OrcaConfig {
	try {
		const raw = readFileSync(join(dir, "orca-preamble.json"), "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { enabled: false };
		}
		if (typeof parsed.enabled !== "boolean") return { enabled: false };
		if (parsed.diagnosticFile !== undefined) {
			if (
				typeof parsed.diagnosticFile !== "string" ||
				parsed.diagnosticFile.trim() === ""
			) {
				return { enabled: false };
			}
		}
		if (!parsed.enabled) return { enabled: false };
		return parsed.diagnosticFile !== undefined
			? { enabled: true, diagnosticFile: parsed.diagnosticFile }
			: { enabled: true };
	} catch (error) {
		const code = (error as { code?: string } | null)?.code;
		return { enabled: code === "ENOENT" };
	}
}

export function resolveDiagnosticPath(
	dir: string,
	diagnosticFile: string,
): string {
	return isAbsolute(diagnosticFile)
		? diagnosticFile
		: join(dir, diagnosticFile);
}

export function formatDiagnosticLine(
	event: OrcaInputEvent,
	reason: OrcaReason,
	now: Date = new Date(),
): string {
	const text = typeof event?.text === "string" ? event.text : "";
	const payload = {
		time: now.toISOString(),
		reason,
		source: typeof event?.source === "string" ? event.source : null,
		chars: text.length,
		bytes: Buffer.byteLength(text, "utf8"),
	};
	return JSON.stringify(payload) + "\n";
}

function stripConfiguredAffixWrapper(
	text: string,
	prepend: string,
	append: string,
): { core: string; prefix: string; suffix: string } | null {
	if (!prepend && !append) return null;
	const preIns = prepend ? `${prepend}\n\n` : "";
	const sufIns = append ? `\n\n${append}` : "";
	let start = 0;
	let end = text.length;
	if (preIns && text.startsWith(preIns)) start = preIns.length;
	if (sufIns && text.endsWith(sufIns)) {
		const suffixStart = text.length - sufIns.length;
		if (suffixStart < start) return null;
		end = suffixStart;
	}
	if (start === 0 && end === text.length) return null;
	const core = text.slice(start, end);
	if (!core) return null;
	return { core, prefix: text.slice(0, start), suffix: text.slice(end) };
}

function messageContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const b = block as { type?: string; text?: string };
		if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
	}
	return parts.join("\n");
}

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function normalizeNewlines(value: string): string {
	return value.replace(/\r\n?/g, "\n");
}

function normalizeText(value: string): string {
	return normalizeNewlines(value).replace(/^\uFEFF/, "").trim();
}

function readCapped(path: string): string {
	const raw = readFileSync(path, "utf8");
	if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) return "";
	return normalizeText(raw);
}

function patterns(value: unknown): string[] | undefined {
	if (typeof value === "string") return value.length > 0 ? [value] : undefined;
	if (!Array.isArray(value) || value.length === 0) return undefined;
	if (!value.every((item): item is string => typeof item === "string" && item.length > 0)) return undefined;
	return value;
}

function parseMatch(value: unknown): RuleMatch | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const match: RuleMatch = {};
	let fields = 0;
	for (const [key, name, alias] of [
		["provider", "provider", undefined],
		["model", "model", undefined],
		["routeGroup", "routeGroup", "route_group"],
		["agent", "agent", undefined],
	] as const) {
		const hasName = Object.prototype.hasOwnProperty.call(raw, name);
		const hasAlias = alias !== undefined && Object.prototype.hasOwnProperty.call(raw, alias);
		if (!hasName && !hasAlias) continue;
		const list = patterns(hasName ? raw[name] : raw[alias!]);
		if (!list) return undefined;
		match[key] = list;
		fields += 1;
	}
	return fields > 0 ? match : undefined;
}

function parseRule(value: unknown): Rule | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const match = parseMatch(raw.match);
	if (!match) return undefined;
	return {
		match,
		skip: raw.skip === true,
		appendFile: typeof raw.appendFile === "string" ? raw.appendFile : undefined,
		prependFile: typeof raw.prependFile === "string" ? raw.prependFile : undefined,
		append: typeof raw.append === "string" ? raw.append : undefined,
		prepend: typeof raw.prepend === "string" ? raw.prepend : undefined,
	};
}

function isMissingFile(error: unknown): boolean {
	return (error as { code?: string } | undefined)?.code === "ENOENT";
}

function readConfigForSave(configPath: string): Record<string, unknown> {
	let text: string;
	try {
		text = readFileSync(configPath, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return {};
		throw error;
	}
	const raw = JSON.parse(text) as unknown;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid affix config");
	return raw as Record<string, unknown>;
}

type FileSnapshot = { existed: false } | { existed: true; data: Buffer };

function snapshotFile(path: string): FileSnapshot {
	try {
		return { existed: true, data: readFileSync(path) };
	} catch (error) {
		if (isMissingFile(error)) return { existed: false };
		throw error;
	}
}

function restoreFile(path: string, snapshot: FileSnapshot): void {
	if (!snapshot.existed) {
		try {
			unlinkSync(path);
		} catch (error) {
			if (!isMissingFile(error)) throw error;
		}
		return;
	}
	writeFileSync(path, snapshot.data);
}

function fileIdentity(path: string): string | undefined {
	try {
		const stat = statSync(path, { bigint: true });
		return `${stat.dev}:${stat.ino}`;
	} catch {
		return undefined;
	}
}

function sameFile(a: string, b: string): boolean {
	if (resolve(a) === resolve(b)) return true;
	const aIdentity = fileIdentity(a);
	const bIdentity = fileIdentity(b);
	if (aIdentity !== undefined && aIdentity === bIdentity) return true;
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

function loadConfig(): Config {
	const raw = JSON.parse(readFileSync(join(agentDir(), "affix.json"), "utf8")) as unknown;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid affix config");
	const record = raw as Record<string, unknown>;
	return {
		enabled: record.enabled === true,
		appendFile: typeof record.appendFile === "string" ? record.appendFile : undefined,
		prependFile: typeof record.prependFile === "string" ? record.prependFile : undefined,
		models: Array.isArray(record.models)
			? record.models.filter((model): model is string => typeof model === "string")
			: [],
		subagents: record.subagents === true,
		rules: Array.isArray(record.rules)
			? record.rules.map(parseRule).filter((rule): rule is Rule => rule !== undefined)
			: [],
	};
}

function routeFromModel(model: { provider?: string; id?: string } | undefined): Route {
	const provider = typeof model?.provider === "string" ? model.provider : "";
	const id = typeof model?.id === "string" ? model.id : "";
	const slash = id.indexOf("/");
	return {
		provider,
		model: id,
		routeGroup: slash >= 0 ? id.slice(0, slash) : "",
		agent: slash >= 0 ? id.slice(slash + 1) : id,
	};
}

function matchesField(value: string, wanted: string[] | undefined): boolean {
	if (!wanted) return true;
	const lower = value.toLowerCase();
	return wanted.some((pattern) => lower.includes(pattern.toLowerCase()));
}

function matchesRule(rule: Rule, route: Route): boolean {
	return (
		matchesField(route.provider, rule.match.provider) &&
		matchesField(route.model, rule.match.model) &&
		matchesField(route.routeGroup, rule.match.routeGroup) &&
		matchesField(route.agent, rule.match.agent)
	);
}

function selectRule(rules: Rule[], route: Route): Rule | undefined {
	return rules.find((rule) => matchesRule(rule, route));
}

function matchesLegacyModels(models: string[], route: Route): boolean {
	if (models.length === 0) return true;
	const id = `${route.provider}/${route.model}`.toLowerCase();
	return models.some((model) => id.includes(model.toLowerCase()));
}

function readAffixFile(dir: string, name: string | undefined): string {
	if (!name || name.includes("..")) return "";
	return readCapped(join(dir, name));
}

function resolveContent(dir: string, config: Config, rule: Rule | undefined): AffixContent {
	const append =
		rule?.append !== undefined
			? normalizeText(rule.append)
			: readAffixFile(dir, rule?.appendFile !== undefined ? rule.appendFile : config.appendFile);
	const prepend =
		rule?.prepend !== undefined
			? normalizeText(rule.prepend)
			: readAffixFile(dir, rule?.prependFile !== undefined ? rule.prependFile : config.prependFile);
	return { append, prepend };
}

const ORCA_CHECK_COMMAND =
	"orca orchestration check(?: --(?:run|dispatch) [^\\s\\x60]+)?(?: --terminal [^\\s\\x60]+)?";
const ORCA_RECEIPT_NOTICE = new RegExp(
	"^You have ([1-9]\\d*) orchestration (message|messages)(?: \\([^()\\n]+\\))?\\. Run \\x60" +
		ORCA_CHECK_COMMAND + "\\x60\\.$",
);
const ORCA_RECEIPT_AFTER_DELIVERY = new RegExp(
	"^You have ([1-9]\\d*) new orchestration (message|messages)(?: \\([^()\\n]+\\))? after delivery ([^\\s\\x60]+), which you have not acknowledged\\. If you no longer have it, run \\x60(" +
		ORCA_CHECK_COMMAND + ")\\x60 to see it again; once it is handled, run \\x60(" +
		ORCA_CHECK_COMMAND + ") --ack ([^\\s\\x60]+)\\x60, then \\x60(" +
		ORCA_CHECK_COMMAND + ")\\x60 for the new mail\\.$",
);

function isOrcaReceiptNotice(text: string): boolean {
	const normal = ORCA_RECEIPT_NOTICE.exec(text);
	if (normal) return (normal[1] === "1") === (normal[2] === "message");
	const after = ORCA_RECEIPT_AFTER_DELIVERY.exec(text);
	if (!after) return false;
	if ((after[1] === "1") !== (after[2] === "message")) return false;
	if (after[4] !== after[5] || after[5] !== after[7]) return false;
	return after[6] === after[3];
}

export function affixTextDetailed(text: string, prepend: string, append: string): AffixTransform | null {
	if (!text.trim()) return null;
	const pre = normalizeNewlines(prepend);
	const suf = normalizeNewlines(append);
	let out = text;
	let insertedPrepend: string | undefined;
	let insertedAppend: string | undefined;
	if (pre && !out.startsWith(pre)) {
		insertedPrepend = `${pre}\n\n`;
		out = `${insertedPrepend}${out}`;
	}
	if (suf && !out.endsWith(suf)) {
		insertedAppend = `\n\n${suf}`;
		out = `${out}${insertedAppend}`;
	}
	if (out === text) return null;
	return {
		text: out,
		...(insertedPrepend ? { prepend: insertedPrepend } : {}),
		...(insertedAppend ? { append: insertedAppend } : {}),
	};
}

export function affixText(text: string, prepend: string, append: string): string | null {
	return affixTextDetailed(text, prepend, append)?.text ?? null;
}

export default function affix(pi: ExtensionAPI) {
	let sessionState: "on" | "off" | undefined; // undefined = follow config (default off)
	const pendingTransforms: AffixTransform[] = [];
	const resolveAffixPlan = (model: { provider?: string; id?: string } | undefined): AffixContent | null => {
		if (sessionState === "off") return null;
		let config: Config;
		try {
			config = loadConfig();
		} catch {
			return null;
		}
		if (sessionState !== "on" && !config.enabled) return null;
		if (!config.subagents && process.env.PI_SUBAGENT_CHILD === "1") return null;
		const route = routeFromModel(model);
		const rule = selectRule(config.rules, route);
		if (rule?.skip) return null;
		if (!rule && !matchesLegacyModels(config.models, route)) return null;
		let content: AffixContent;
		try {
			content = resolveContent(agentDir(), config, rule);
		} catch {
			return null;
		}
		if (!content.append && !content.prepend) return null;
		return content;
	};

	pi.registerCommand("affix", {
		description: "Affix text for every conversation: /affix set append|prepend <text>, clear append|prepend, on|off|status|preview",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const cmd = trimmed.toLowerCase();
			if (cmd === "off") sessionState = "off";
			else if (cmd === "on") sessionState = "on";
			else if (/^(set|clear) (append|prepend)\b/.test(cmd)) {
				// Persist to the agent dir so every conversation picks it up.
				// Creates a global config (all models) on first use.
				try {
					const dir = agentDir();
					mkdirSync(dir, { recursive: true });
					const configPath = join(dir, "affix.json");
					const raw = readConfigForSave(configPath);
					const part = cmd.split(" ")[1];
					const fileKey = part === "append" ? "appendFile" : "prependFile";
					const configured = typeof raw[fileKey] === "string" ? (raw[fileKey] as string) : "";
					const fileName = configured && !configured.includes("..") && !configured.includes("/") && !configured.includes("\\") ? configured : `affix-${part}.md`;
					const contentPath = join(dir, fileName);
					if (sameFile(contentPath, configPath)) {
						ctx.ui.notify(`affix save failed: ${fileKey} refers to affix.json`, "warning");
						return;
					}
					const text = cmd.startsWith("clear") ? "" : trimmed.replace(/^set (append|prepend)\s*/i, "");
					if (Buffer.byteLength(text) > MAX_BYTES) {
						ctx.ui.notify(`affix ${part} too long (max ${MAX_BYTES}B), not saved`, "warning");
						return;
					}
					const contentBefore = snapshotFile(contentPath);
					const configBefore = snapshotFile(configPath);
					let contentTouched = false;
					let configTouched = false;
					try {
						contentTouched = true;
						writeFileSync(contentPath, text ? `${text}\n` : "");
						if (typeof raw.enabled !== "boolean") raw.enabled = false; // saving text never enables it
						raw[fileKey] = fileName;
						if (!Array.isArray(raw.models)) raw.models = [];
						configTouched = true;
						writeFileSync(configPath, JSON.stringify(raw, null, 2) + "\n");
					} catch (error) {
						const rollbackErrors: string[] = [];
						for (const [path, snapshot, touched] of [
							[contentPath, contentBefore, contentTouched],
							[configPath, configBefore, configTouched],
						] as const) {
							if (!touched) continue;
							try {
								restoreFile(path, snapshot);
							} catch (rollbackError) {
								rollbackErrors.push(rollbackError instanceof Error ? rollbackError.message : String(rollbackError));
							}
						}
						const detail = error instanceof Error ? error.message : String(error);
						throw new Error(rollbackErrors.length ? `${detail}; rollback failed: ${rollbackErrors.join("; ")}` : detail);
					}
					ctx.ui.notify(text ? `affix ${part} saved (${text.length} chars); use /affix on in a conversation to enable it there` : `affix ${part} cleared`, "info");
				} catch (e) {
					ctx.ui.notify(`affix save failed: ${e instanceof Error ? e.message : e}`, "warning");
				}
				return;
			}
			let detail = "";
			try {
				const config = loadConfig();
				const route = routeFromModel(ctx.model);
				const rule = selectRule(config.rules, route);
				if (rule?.skip) {
					detail = `config enabled=${config.enabled} models=[${config.models.join(",") || "all"}] subagents=${config.subagents} rules=${config.rules.length} effective=skip(rule)`;
				} else if (!rule && !matchesLegacyModels(config.models, route)) {
					detail = `config enabled=${config.enabled} models=[${config.models.join(",") || "all"}] subagents=${config.subagents} rules=${config.rules.length} effective=skip(models)`;
				} else {
					const { append, prepend } = resolveContent(agentDir(), config, rule);
					detail = `config enabled=${config.enabled} models=[${config.models.join(",") || "all"}] subagents=${config.subagents} rules=${config.rules.length} effective=rule:${rule ? "match" : "none"} prepend=${prepend.length}B append=${append.length}B`;
					if (cmd === "preview") detail += `\n--- prepend ---\n${prepend}\n--- append ---\n${append}`;
				}
			} catch {
				detail = "no readable affix.json or affix text (fail-open: nothing is added)";
			}
			ctx.ui.notify(`affix session=${sessionState ?? "follow-config"}; ${detail}`, "info");
		},
	});

	pi.on("input", (event, ctx) => {
		try {
			if (event.source === "extension") return;
			const originalText = typeof event.text === "string" ? event.text : "";
			const receiptNotice = isOrcaReceiptNotice(originalText);
			const command = /^\/skill:|^\/template(?:\s|$)/.test(originalText);
			const affixPlan = receiptNotice || command ? null : resolveAffixPlan(ctx.model);
			let text = originalText;
			if (!receiptNotice && !command) {
				const dir = agentDir();
				const orcaConfig = loadOrcaPreambleConfig(dir);
				if (orcaConfig.enabled) {
					const analyzeText = (candidate: string) =>
						recognizeOrcaDispatch(
							{ text: candidate, source: event.source },
							{
								enabled: true,
								handle: process.env.ORCA_TERMINAL_HANDLE,
								sessionId: process.env.ORCA_AGENT_SESSION_ID,
								agentDir: dir,
								model: ctx.model,
							},
						);
					let diagnosticReason: OrcaReason | undefined;
					const wrapped = affixPlan
						? stripConfiguredAffixWrapper(originalText, affixPlan.prepend, affixPlan.append)
						: null;
					if (wrapped && isOrcaDispatchText(wrapped.core)) {
						const recognition = analyzeText(wrapped.core);
						if (recognition.status === "matched") {
							const minimal = rewriteOrcaDispatch(recognition);
							if (minimal !== null) text = wrapped.prefix + minimal + wrapped.suffix;
						} else if (recognition.suspectedOrca) {
							diagnosticReason = recognition.reason;
						}
					} else if (isOrcaDispatchText(originalText)) {
						const recognition = analyzeText(originalText);
						if (recognition.status === "matched") {
							text = rewriteOrcaDispatch(recognition) ?? originalText;
						} else if (recognition.suspectedOrca) {
							diagnosticReason = recognition.reason;
						}
					}
					if (diagnosticReason !== undefined && orcaConfig.diagnosticFile !== undefined) {
						try {
							const path = resolveDiagnosticPath(dir, orcaConfig.diagnosticFile);
							appendFileSync(
								path,
								formatDiagnosticLine({ text: originalText, source: event.source }, diagnosticReason),
								"utf8",
							);
						} catch {
							// Diagnostic failures must never block or alter the message.
						}
					}
				}
			}
			let out = text;
			let transform: AffixTransform | null = null;
			if (affixPlan) {
				transform = affixTextDetailed(text, affixPlan.prepend, affixPlan.append);
				if (transform) out = transform.text;
			}
			if (typeof pi.appendEntry === "function") {
				pendingTransforms.push({
					text: out,
					...(transform?.prepend !== undefined ? { prepend: transform.prepend } : {}),
					...(transform?.append !== undefined ? { append: transform.append } : {}),
				});
				if (pendingTransforms.length > 64) pendingTransforms.shift();
			}
			if (out !== originalText) {
				return { action: "transform", text: out, images: event.images };
			}
		} catch {
			// Fail-open: never block or corrupt a send.
			return;
		}
	});

	pi.on("message_end", (event) => {
		try {
			const message = event.message as { role?: string; content?: unknown } | undefined;
			if (message?.role !== "user") return;
			const text = messageContentText(message.content);
			// Pi persists after every message_end handler, so a later handler can still rewrite this text.
			// appendEntry must run here to become the message's parent, not a child after persistence.
			const matches: number[] = [];
			for (let index = 0; index < pendingTransforms.length; index++) {
				if (pendingTransforms[index].text === text) matches.push(index);
			}
			if (matches.length !== 1) return;
			const [pending] = pendingTransforms.splice(matches[0], 1);
			if (!pending || typeof pi.appendEntry !== "function") return;
			if (pending.prepend === undefined && pending.append === undefined) return;
			pi.appendEntry(AFFIX_PROVENANCE_CUSTOM_TYPE, {
				version: AFFIX_PROVENANCE_VERSION,
				...(pending.prepend !== undefined ? { prepend: pending.prepend } : {}),
				...(pending.append !== undefined ? { append: pending.append } : {}),
			});
		} catch {
			// Fail-open: provenance recording must never block or alter a message.
		}
	});
}
