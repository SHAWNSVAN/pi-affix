import assert from "node:assert";
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

// Save transaction: only missing config initializes; bad JSON, same-file target, and mid-save failures leave both files untouched.
const freshAgentDir = () => {
	const next = mkdtempSync(join(tmpdir(), "affix-save-"));
	process.env.PI_CODING_AGENT_DIR = next;
	return next;
};
const runCommand = async (command, saveDir) => {
	const messages = [];
	await cmdHandler(command, { ui: { notify: (message, level) => messages.push({ message, level }) } });
	return messages;
};
try {
	// Bad JSON is preserved, including an existing content file.
	{
		const saveDir = freshAgentDir();
		const broken = "{ not json";
		writeFileSync(join(saveDir, "affix.json"), broken);
		writeFileSync(join(saveDir, "affix-append.md"), "OLD");
		const warnings = await runCommand("set append NEW", saveDir);
		assert.match(warnings[0].message, /affix save failed/);
		assert.equal(readFileSync(join(saveDir, "affix.json"), "utf8"), broken);
		assert.equal(readFileSync(join(saveDir, "affix-append.md"), "utf8"), "OLD");
	}

	// A content target that resolves to affix.json is rejected before any write.
	{
		const saveDir = freshAgentDir();
		const config = JSON.stringify({ enabled: true, appendFile: "affix.json", models: [], subagents: false });
		writeFileSync(join(saveDir, "affix.json"), config);
		const warnings = await runCommand("set append NEW", saveDir);
		assert.match(warnings[0].message, /affix save failed/);
		assert.equal(readFileSync(join(saveDir, "affix.json"), "utf8"), config);
		assert.equal(existsSync(join(saveDir, "affix-append.md")), false);
	}

	// A hardlink alias of affix.json has a different path but the same file identity, so it is rejected before any write.
	{
		const saveDir = freshAgentDir();
		const configPath = join(saveDir, "affix.json");
		const contentPath = join(saveDir, "content.md");
		const config = JSON.stringify({ enabled: true, appendFile: "content.md", models: ["m"], subagents: false });
		writeFileSync(configPath, config);
		linkSync(configPath, contentPath);
		assert.equal(statSync(configPath).ino, statSync(contentPath).ino);
		const warnings = await runCommand("set append sample", saveDir);
		assert.match(warnings[0].message, /affix save failed/);
		assert.equal(readFileSync(configPath, "utf8"), config);
		assert.equal(readFileSync(contentPath, "utf8"), config);
	}

	// Second write failure rolls back the first file, restoring both existing files or removing a new one.
	{
		const saveDir = freshAgentDir();
		const configPath = join(saveDir, "affix.json");
		const contentPath = join(saveDir, "content.md");
		const config = JSON.stringify({ enabled: true, appendFile: "content.md", models: ["m"], subagents: false });
		writeFileSync(configPath, config);
		writeFileSync(contentPath, "OLD");
		chmodSync(configPath, 0o444);
		try {
			const warnings = await runCommand("set append NEW", saveDir);
			assert.match(warnings[0].message, /affix save failed/);
			assert.equal(readFileSync(contentPath, "utf8"), "OLD");
			assert.equal(readFileSync(configPath, "utf8"), config);
			assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), JSON.parse(config));
		} finally {
			chmodSync(configPath, 0o644);
		}
	}
	{
		const saveDir = freshAgentDir();
		const configPath = join(saveDir, "affix.json");
		const contentPath = join(saveDir, "affix-append.md");
		const config = JSON.stringify({ enabled: true, appendFile: "affix-append.md", models: [], subagents: false });
		writeFileSync(configPath, config);
		chmodSync(configPath, 0o444);
		try {
			const warnings = await runCommand("set append NEW", saveDir);
			assert.match(warnings[0].message, /affix save failed/);
			assert.equal(existsSync(contentPath), false);
			assert.equal(readFileSync(configPath, "utf8"), config);
		} finally {
			chmodSync(configPath, 0o644);
		}
	}

	// Normal save: missing config is initialized and existing entries are preserved.
	{
		const saveDir = freshAgentDir();
		const messages = await runCommand("set append NEW", saveDir);
		assert.match(messages[0].message, /saved/);
		assert.equal(readFileSync(join(saveDir, "affix-append.md"), "utf8"), "NEW\n");
		assert.deepEqual(JSON.parse(readFileSync(join(saveDir, "affix.json"), "utf8")), {
			enabled: false,
			appendFile: "affix-append.md",
			models: [],
		});
	}
	{
		const saveDir = freshAgentDir();
		writeFileSync(join(saveDir, "affix.json"), JSON.stringify({
			enabled: true, appendFile: "custom.md", models: ["deepseek"], subagents: true, extra: "keep",
		}));
		const messages = await runCommand("set append UPDATED", saveDir);
		assert.match(messages[0].message, /saved/);
		assert.equal(readFileSync(join(saveDir, "custom.md"), "utf8"), "UPDATED\n");
		assert.deepEqual(JSON.parse(readFileSync(join(saveDir, "affix.json"), "utf8")), {
			enabled: true, appendFile: "custom.md", models: ["deepseek"], subagents: true, extra: "keep",
		});
	}
} finally {
	process.env.PI_CODING_AGENT_DIR = dir;
}
console.log("affix save transaction tests: all pass");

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

// S3 provenance: record only fragments actually inserted on the message_end
// of the exact transformed user message, via the Pi custom-entry API.
const provenanceConfig = (extra) => writeConfig({ enabled: true, models: [], subagents: false, ...extra });
const harness = () => {
	const records = [];
	let inputHandler;
	let endHandler;
	affix({
		registerCommand() {},
		on(name, fn) {
			if (name === "input") inputHandler = fn;
			if (name === "message_end") endHandler = fn;
		},
		appendEntry(customType, data) { records.push({ customType, data }); },
	});
	return {
		records,
		input: (event) => inputHandler(event, ctx("any")),
		end: (text, images = []) => endHandler({
			message: { role: "user", content: [{ type: "text", text }, ...images] },
		}, ctx("any")),
	};
};

writeText("pre.md", "PRE\r\nLINE");
writeText("suf.md", "SUFFIX");
// Positive prepend / append / both, with exact inserted fragments (including separators).
provenanceConfig({ prependFile: "pre.md" });
{
	const h = harness();
	const out = h.input({ text: "hello", source: "interactive" });
	assert.deepEqual(out, { action: "transform", text: "PRE\nLINE\n\nhello", images: undefined });
	h.end(out.text);
	assert.deepEqual(h.records, [{
		customType: "pi-affix-provenance",
		data: { version: 1, prepend: "PRE\nLINE\n\n" },
	}]);
}
provenanceConfig({ appendFile: "suf.md" });
{
	const h = harness();
	const out = h.input({ text: "hello", source: "rpc" });
	assert.deepEqual(out, { action: "transform", text: "hello\n\nSUFFIX", images: undefined });
	h.end(out.text);
	assert.deepEqual(h.records, [{
		customType: "pi-affix-provenance",
		data: { version: 1, append: "\n\nSUFFIX" },
	}]);
}
provenanceConfig({ prependFile: "pre.md", appendFile: "suf.md" });
{
	const h = harness();
	const out = h.input({ text: "hello", source: "interactive" });
	assert.deepEqual(out, { action: "transform", text: "PRE\nLINE\n\nhello\n\nSUFFIX", images: undefined });
	h.end(out.text);
	assert.deepEqual(h.records, [{
		customType: "pi-affix-provenance",
		data: { version: 1, prepend: "PRE\nLINE\n\n", append: "\n\nSUFFIX" },
	}]);
}

// Idempotence and no-op/disabled/fail-open/mismatched messages never create evidence.
{
	const h = harness();
	// Already starts with PRE: only the suffix is inserted and recorded.
	const first = h.input({ text: "PRE\nLINE\nhello", source: "interactive" });
	assert.equal(first.text, "PRE\nLINE\nhello\n\nSUFFIX");
	h.end(first.text);
	assert.deepEqual(h.records, [{
		customType: "pi-affix-provenance",
		data: { version: 1, append: "\n\nSUFFIX" },
	}]);
	// Already has both: untouched and no evidence.
	assert.equal(h.input({ text: "PRE\nLINE\nhello\n\nSUFFIX", source: "interactive" }), undefined);
	h.end("PRE\nLINE\nhello\n\nSUFFIX");
	// Unrelated user message does not consume pending evidence.
	h.end("unrelated user text");
	assert.equal(h.records.length, 1);
	// Blank input is a no-op.
	assert.equal(h.input({ text: "   ", source: "interactive" }), undefined);
}
{
	const h = harness();
	const notice = "You have 1 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.";
	assert.equal(h.input({ text: notice, source: "rpc" }), undefined);
	h.end(notice);
	assert.deepEqual(h.records, [], "Orca notice stays skipped and unrecorded");
}
for (const broken of [true, false]) {
	if (broken) writeText("affix.json", "{ not json");
	else provenanceConfig({ enabled: false, prependFile: "pre.md", appendFile: "suf.md" });
	const h = harness();
	assert.equal(h.input({ text: "hello", source: "interactive" }), undefined);
	h.end("hello");
	assert.deepEqual(h.records, [], "disabled/broken config produces no evidence");
}

// Images pass through unchanged and evidence still records the inserted text.
provenanceConfig({ prependFile: "pre.md", appendFile: "suf.md" });
{
	const h = harness();
	const images = [{ type: "image", data: "abc", mimeType: "image/png" }];
	const out = h.input({ text: "look", images, source: "interactive" });
	assert.equal(out.text, "PRE\nLINE\n\nlook\n\nSUFFIX");
	assert.equal(out.images, images, "image array identity preserved");
	h.end(out.text, images);
	assert.deepEqual(h.records, [{
		customType: "pi-affix-provenance",
		data: { version: 1, prepend: "PRE\nLINE\n\n", append: "\n\nSUFFIX" },
	}]);
}

// Configuration replacement after input does not rewrite the already inserted provenance.
{
	const h = harness();
	const out = h.input({ text: "hello", source: "interactive" });
	writeText("pre.md", "NEWPRE");
	writeText("suf.md", "NEWSUF");
	provenanceConfig({ prependFile: "pre.md", appendFile: "suf.md" });
	h.end(out.text);
	assert.deepEqual(h.records, [{
		customType: "pi-affix-provenance",
		data: { version: 1, prepend: "PRE\nLINE\n\n", append: "\n\nSUFFIX" },
	}]);
}
console.log("affix provenance tests: all pass");
