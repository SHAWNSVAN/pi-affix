import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

interface PendingAffixTransform {
	text: string;
	prepend?: string;
	append?: string;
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

const ORCA_RECEIPT_NOTICE =
	/^You have ([1-9]\d*) orchestration (message|messages)\. Run `orca orchestration check --run [^\s`]+ --terminal [^\s`]+`\.$/;

function isOrcaReceiptNotice(text: string): boolean {
	const match = ORCA_RECEIPT_NOTICE.exec(text);
	return match !== null && (match[1] === "1") === (match[2] === "message");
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
	const pendingTransforms: PendingAffixTransform[] = [];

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
					let raw: Record<string, unknown> = {};
					try { raw = JSON.parse(readFileSync(join(dir, "affix.json"), "utf8")); } catch {}
					const part = cmd.split(" ")[1];
					const fileKey = part === "append" ? "appendFile" : "prependFile";
					const configured = typeof raw[fileKey] === "string" ? (raw[fileKey] as string) : "";
					const fileName = configured && !configured.includes("..") && !configured.includes("/") && !configured.includes("\\") ? configured : `affix-${part}.md`;
					const text = cmd.startsWith("clear") ? "" : trimmed.replace(/^set (append|prepend)\s*/i, "");
					if (Buffer.byteLength(text) > MAX_BYTES) {
						ctx.ui.notify(`affix ${part} too long (max ${MAX_BYTES}B), not saved`, "warning");
						return;
					}
					writeFileSync(join(dir, fileName), text ? `${text}\n` : "");
					if (typeof raw.enabled !== "boolean") raw.enabled = false; // saving text never enables it
					raw[fileKey] = fileName;
					if (!Array.isArray(raw.models)) raw.models = [];
					writeFileSync(join(dir, "affix.json"), JSON.stringify(raw, null, 2) + "\n");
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
			if (isOrcaReceiptNotice(event.text)) return;
			if (/^\/skill:|^\/template(?:\s|$)/.test(event.text)) return;
			if (sessionState === "off") return;
			const config = loadConfig();
			if (sessionState !== "on" && !config.enabled) return;
			if (!config.subagents && process.env.PI_SUBAGENT_CHILD === "1") return;
			const route = routeFromModel(ctx.model);
			const rule = selectRule(config.rules, route);
			if (rule?.skip) return;
			if (!rule && !matchesLegacyModels(config.models, route)) return;
			const { append, prepend } = resolveContent(agentDir(), config, rule);
			if (!append && !prepend) return;
			const out = affixTextDetailed(event.text, prepend, append);
			if (out !== null) {
				if (typeof pi.appendEntry === "function") {
					pendingTransforms.push(out);
					if (pendingTransforms.length > 64) pendingTransforms.shift();
				}
				return { action: "transform", text: out.text, images: event.images };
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
			const index = pendingTransforms.findIndex((pending) => pending.text === text);
			if (index < 0) return;
			const [pending] = pendingTransforms.splice(index, 1);
			if (!pending || typeof pi.appendEntry !== "function") return;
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
