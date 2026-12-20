import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * affix: append/prepend fixed text to each new user message.
 *
 * Safety contract (the whole point):
 * - Only new messages with role "user" are touched, once, at message_end.
 *   History, tool results, summaries and other sessions are never rewritten.
 * - Fail-open: any error (missing/broken config, unreadable file) sends the
 *   message exactly as written. This extension can never block a send.
 * - Idempotent: a message already ending with the append text (or starting
 *   with the prepend text) is left alone, so retries/steers cannot stack it.
 * - Session-local switch: /affix off affects only this Pi process.
 * - Subagent children (PI_SUBAGENT_CHILD=1) are skipped unless the config
 *   explicitly sets "subagents": true.
 * - No network, no processes, no system-prompt or tool changes.
 *
 * Config: <agentDir>/affix.json  (agentDir = $PI_CODING_AGENT_DIR or ~/.pi/agent)
 * {
 *   "enabled": false,                // global master switch, default OFF; /affix on enables one conversation
 *   "appendFile": "affix-append.md", // relative to agentDir, optional
 *   "prependFile": "affix-prepend.md",
 *   "models": ["deepseek"],          // substring match on provider/id; [] = all
 *   "subagents": false
 * }
 * Text files are re-read when their mtime changes; cap 8 KiB each.
 */

const MAX_BYTES = 8 * 1024;

interface Config {
	enabled: boolean;
	appendFile?: string;
	prependFile?: string;
	models: string[];
	subagents: boolean;
}

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

let cache: { key: string; config: Config; append: string; prepend: string } | undefined;

function readCapped(path: string): string {
	const st = statSync(path);
	if (st.size > MAX_BYTES) return "";
	return readFileSync(path, "utf8").replace(/\r\n/g, "\n").trim();
}

function load(): { config: Config; append: string; prepend: string } {
	const dir = agentDir();
	const cfgPath = join(dir, "affix.json");
	const cfgStat = statSync(cfgPath);
	const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
	const config: Config = {
		enabled: raw.enabled === true,
		appendFile: typeof raw.appendFile === "string" ? raw.appendFile : undefined,
		prependFile: typeof raw.prependFile === "string" ? raw.prependFile : undefined,
		models: Array.isArray(raw.models) ? raw.models.filter((m): m is string => typeof m === "string") : [],
		subagents: raw.subagents === true,
	};
	const parts: string[] = [String(cfgStat.mtimeMs)];
	const read = (name?: string): string => {
		if (!name || name.includes("..")) return "";
		const p = join(dir, name);
		parts.push(name, String(statSync(p).mtimeMs));
		return readCapped(p);
	};
	const append = read(config.appendFile);
	const prepend = read(config.prependFile);
	const key = parts.join("|");
	if (cache?.key === key) return cache;
	cache = { key, config, append, prepend };
	return cache;
}

export function affixText(text: string, prepend: string, append: string): string | null {
	if (!text.trim()) return null;
	let out = text;
	if (prepend && !out.startsWith(prepend)) out = `${prepend}\n\n${out}`;
	if (append && !out.endsWith(append)) out = `${out}\n\n${append}`;
	return out === text ? null : out;
}

export default function affix(pi: ExtensionAPI) {
	let sessionState: "on" | "off" | undefined; // undefined = follow config (default off)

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
					cache = undefined;
					ctx.ui.notify(text ? `affix ${part} saved (${text.length} chars); use /affix on in a conversation to enable it there` : `affix ${part} cleared`, "info");
				} catch (e) {
					ctx.ui.notify(`affix save failed: ${e instanceof Error ? e.message : e}`, "warning");
				}
				return;
			}
			let detail = "";
			try {
				const { config, append, prepend } = load();
				detail = `config enabled=${config.enabled} models=[${config.models.join(",") || "all"}] subagents=${config.subagents} prepend=${prepend.length}B append=${append.length}B`;
				if (cmd === "preview") detail += `\n--- prepend ---\n${prepend}\n--- append ---\n${append}`;
			} catch {
				detail = "no readable affix.json (fail-open: nothing is added)";
			}
			ctx.ui.notify(`affix session=${sessionState ?? "follow-config"}; ${detail}`, "info");
		},
	});

	pi.on("message_end", (event, ctx) => {
		try {
			if (sessionState === "off") return;
			const msg = event.message as { role?: string; content?: unknown };
			if (msg.role !== "user") return;
			const { config, append, prepend } = load();
			if ((sessionState !== "on" && !config.enabled) || (!append && !prepend)) return;
			if (!config.subagents && process.env.PI_SUBAGENT_CHILD === "1") return;
			if (config.models.length > 0) {
				const id = `${ctx.model?.provider ?? ""}/${ctx.model?.id ?? ""}`.toLowerCase();
				if (!config.models.some((m) => id.includes(m.toLowerCase()))) return;
			}
			if (typeof msg.content === "string") {
				const out = affixText(msg.content, prepend, append);
				if (out !== null) return { message: { ...msg, content: out } };
				return;
			}
			if (Array.isArray(msg.content)) {
				const blocks = msg.content as Array<{ type?: string; text?: string }>;
				const first = blocks.findIndex((b) => b.type === "text" && typeof b.text === "string");
				if (first === -1) return;
				const joined = blocks
					.filter((b) => b.type === "text")
					.map((b) => b.text)
					.join("\n");
				if (affixText(joined, prepend, append) === null) return;
				const next = blocks.map((b) => ({ ...b }));
				if (prepend && !joined.startsWith(prepend)) next[first] = { ...next[first], text: `${prepend}\n\n${next[first].text}` };
				if (append && !joined.endsWith(append)) {
					const last = next.map((b, i) => (b.type === "text" ? i : -1)).filter((i) => i >= 0).pop() as number;
					next[last] = { ...next[last], text: `${next[last].text}\n\n${append}` };
				}
				return { message: { ...msg, content: next } };
			}
		} catch {
			// Fail-open: never block or corrupt a send.
			return;
		}
	});
}
