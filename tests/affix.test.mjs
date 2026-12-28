import assert from "node:assert";
import { mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the extension at a temp agent dir before importing it.
const dir = mkdtempSync(join(tmpdir(), "affix-test-"));
process.env.PI_CODING_AGENT_DIR = dir;
const writeConfig = (config) => writeFileSync(join(dir, "affix.json"), JSON.stringify(config));
const writeText = (name, text) => writeFileSync(join(dir, name), text);

writeText("affix-append.md", "SUFFIX");
writeConfig({
	enabled: true, appendFile: "affix-append.md", models: ["deepseek"], subagents: false,
});

const { default: affix, affixText } = await import("../extensions/affix.ts");

// Pure function: idempotent, empty-safe, newline-normalized.
assert.equal(affixText("hi", "", "SUFFIX"), "hi\n\nSUFFIX");
assert.equal(affixText("hi\n\nSUFFIX", "", "SUFFIX"), null);
assert.equal(affixText("  ", "", "SUFFIX"), null);
assert.equal(affixText("hi", "PRE", ""), "PRE\n\nhi");
assert.equal(affixText("hi", "", "LINE1\r\nLINE2\rLINE3"), "hi\n\nLINE1\nLINE2\nLINE3");

// Harness: capture the input handler.
let handler;
const pi = {
	registerCommand() {},
	on(name, fn) { if (name === "input") handler = fn; },
};
affix(pi);
const ctx = (id, provider = "opencode-go") => ({ model: { provider, id }, ui: { notify() {} } });

// Matching model: appended once.
let r = handler({ text: "do it", source: "interactive" }, ctx("deepseek-v4.1-flash"));
assert.deepEqual(r, { action: "transform", text: "do it\n\nSUFFIX", images: undefined });
// Already suffixed: untouched (no stacking on retry/steer).
r = handler({ text: "do it\n\nSUFFIX", source: "interactive" }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
// Other model: untouched.
r = handler({ text: "do it", source: "interactive" }, ctx("glm-5.3"));
assert.equal(r, undefined);
// Extension-generated control messages: untouched.
r = handler({ text: "do it", source: "extension" }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
// Skill and prompt-template commands: untouched because input runs before expansion.
r = handler({ text: "/skill:review", source: "interactive" }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
r = handler({ text: "/template review", source: "rpc" }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
// Images pass through the input transform.
r = handler({ text: "look", images: [{ type: "image", data: "x" }], source: "rpc" }, ctx("deepseek-v4.1-flash"));
assert.equal(r.text, "look\n\nSUFFIX");
assert.deepEqual(r.images, [{ type: "image", data: "x" }]);
// Subagent child: skipped by default.
process.env.PI_SUBAGENT_CHILD = "1";
r = handler({ text: "do it", source: "interactive" }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
delete process.env.PI_SUBAGENT_CHILD;

console.log("affix tests: all pass");

// Deterministic text: CRLF->LF, same content stays byte-identical across mtime changes,
// and content changes are observed even when mtime is preserved.
writeConfig({ enabled: true, appendFile: "affix-append.md", models: [], subagents: false });
writeText("affix-append.md", "LINE1\r\nLINE2\r\n");
const first = handler({ text: "hi", source: "interactive" }, ctx("any"));
assert.equal(first.text, "hi\n\nLINE1\nLINE2");
const appendPath = join(dir, "affix-append.md");
const originalStat = statSync(appendPath);
const touched = new Date(originalStat.mtimeMs + 5000);
utimesSync(appendPath, touched, touched);
const touchedConfig = new Date(Date.now() + 5000);
utimesSync(join(dir, "affix.json"), touchedConfig, touchedConfig);
const second = handler({ text: "hi", source: "interactive" }, ctx("any"));
assert.equal(second.text, first.text);
writeText("affix-append.md", "CHANGED\r\n");
utimesSync(appendPath, originalStat.atime, originalStat.mtime);
const changed = handler({ text: "hi", source: "interactive" }, ctx("any"));
assert.equal(changed.text, "hi\n\nCHANGED");
console.log("affix determinism tests: all pass");

// Route targeting: legacy defaults stay, rules override by dimensions or skip.
writeText("base.md", "BASE");
writeText("executor.md", "DISCIPLINE\r\nLINE2");
writeText("codex.md", "CODEX");
writeConfig({
	enabled: true,
	appendFile: "base.md",
	models: ["deepseek"],
	subagents: false,
	rules: [
		{
			match: { provider: "magpie", routeGroup: "group", agent: "executor", model: "group/executor" },
			appendFile: "executor.md",
		},
		{ match: { agent: ["coordinator"] }, skip: true },
		{ match: { provider: "openai-codex" }, appendFile: "codex.md", prepend: "INLINE\r\nPRE" },
		{ match: { routeGroup: "opencode-go" }, skip: true },
	],
});
r = handler({ text: "go", source: "interactive" }, ctx("group/executor", "magpie"));
assert.equal(r.text, "go\n\nDISCIPLINE\nLINE2");
r = handler({ text: "go", source: "interactive" }, ctx("group/coordinator", "magpie"));
assert.equal(r, undefined);
r = handler({ text: "go", source: "interactive" }, ctx("deepseek-v4.1-flash", "deepseek"));
assert.equal(r.text, "go\n\nBASE");
r = handler({ text: "go", source: "interactive" }, ctx("opencode-go/glm-5.3-flash", "opencode-go"));
assert.equal(r, undefined);
r = handler({ text: "go", source: "interactive" }, ctx("codex-1", "openai-codex"));
assert.equal(r.text, "INLINE\nPRE\n\ngo\n\nCODEX");
r = handler({ text: "go", source: "interactive" }, ctx("group/executor", "other"));
assert.equal(r, undefined);
// Subagent skip still wins over a matching rule unless subagents is enabled.
process.env.PI_SUBAGENT_CHILD = "1";
r = handler({ text: "go", source: "interactive" }, ctx("group/executor", "magpie"));
assert.equal(r, undefined);
writeConfig({
	enabled: true,
	appendFile: "base.md",
	models: ["deepseek"],
	subagents: true,
	rules: [{ match: { agent: "executor" }, appendFile: "executor.md" }],
});
r = handler({ text: "go", source: "interactive" }, ctx("group/executor", "magpie"));
assert.equal(r.text, "go\n\nDISCIPLINE\nLINE2");
delete process.env.PI_SUBAGENT_CHILD;
console.log("affix route tests: all pass");

// Malformed or empty match rules are ignored, never treated as wildcards.
writeText("bad.md", "BAD");
for (const rule of [
	{ appendFile: "bad.md" },
	{ match: { provider: 123 }, skip: true },
	{ match: {}, appendFile: "bad.md" },
]) {
	writeConfig({ enabled: true, appendFile: "base.md", models: [], subagents: false, rules: [rule] });
	r = handler({ text: "go", source: "interactive" }, ctx("group/executor", "magpie"));
	assert.equal(r.text, "go\n\nBASE");
}
console.log("affix malformed rule tests: all pass");

// Broken config fails open without blocking or corrupting the send.
writeText("affix.json", "{ not json");
r = handler({ text: "keep me", source: "interactive" }, ctx("group/executor", "magpie"));
assert.equal(r, undefined);
console.log("affix fail-open tests: all pass");

// /affix set append persists globally and takes effect immediately.
writeConfig({ enabled: true, appendFile: "affix-append.md", models: ["deepseek"], subagents: false });
let cmdHandler;
affix({ registerCommand(_n, c) { cmdHandler = c.handler; }, on() {} });
const notes = [];
await cmdHandler("set append NEW SUFFIX", { ui: { notify: (m) => notes.push(m) } });
assert.match(notes[0], /saved/);
r = handler({ text: "go", source: "interactive" }, ctx("deepseek-v4.1-flash"));
assert.equal(r.text, "go\n\nNEW SUFFIX");
await cmdHandler("clear append", { ui: { notify: (m) => notes.push(m) } });
r = handler({ text: "go", source: "interactive" }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
console.log("affix set/clear tests: all pass");

// Orca receipt notices pass through verbatim; no affix is added around them.
writeText("notice-pre.md", "PRE");
writeText("notice-append.md", "SUFFIX");
const NOTICE_SINGLE =
	"You have 1 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.";
const NOTICE_MULTI =
	"You have 2 orchestration messages. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.";
const affixed = (text) => `PRE\n\n${text}\n\nSUFFIX`;
const noticeConfig = (enabled) => writeConfig({
	enabled, prependFile: "notice-pre.md", appendFile: "notice-append.md", models: [], subagents: false,
});

noticeConfig(true);
assert.equal(handler({ text: NOTICE_SINGLE, source: "rpc" }, ctx("any")), undefined);
assert.equal(handler({ text: NOTICE_MULTI, source: "interactive" }, ctx("any")), undefined);
assert.equal(handler({ text: "hello", source: "interactive" }, ctx("any")).text, affixed("hello"));

// Text that only resembles a notice, is wrapped, or lacks the complete structure remains ordinary text.
const ordinaryCases = [
	"You have 1 orchestration message. Please check your inbox.",
	"You have 1 orchestration message. Run `orca orchestration check --terminal term_00000000-0000-4000-8000-000000000001`.",
	"You have 1 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001` now.",
	"FYI: You have 1 orchestration message. Run `orca orchestration check --run run_x --terminal term_x`.\n\nPlease act on it.",
	`> ${NOTICE_SINGLE}`,
	`\`\`\`text\n${NOTICE_SINGLE}\n\`\`\``,
	"You have 2 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.",
	"You have 1 orchestration messages. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.",
];
for (const text of ordinaryCases) {
	assert.deepEqual(handler({ text, source: "interactive" }, ctx("any")), {
		action: "transform",
		text: affixed(text),
		images: undefined,
	});
}

// Disabled config and session-local /affix on still skip notices while affixing ordinary text.
noticeConfig(false);
assert.equal(handler({ text: NOTICE_SINGLE, source: "rpc" }, ctx("any")), undefined);
assert.equal(handler({ text: "hello", source: "interactive" }, ctx("any")), undefined);
let noticeHandler;
let noticeCmdHandler;
affix({
	registerCommand(_n, c) { noticeCmdHandler = c.handler; },
	on(name, fn) { if (name === "input") noticeHandler = fn; },
});
await noticeCmdHandler("on", { ui: { notify() {} } });
assert.equal(noticeHandler({ text: "hello", source: "interactive" }, ctx("any")).text, affixed("hello"));
assert.equal(noticeHandler({ text: NOTICE_MULTI, source: "rpc" }, ctx("any")), undefined);
console.log("affix orca notice tests: all pass");
