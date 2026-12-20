import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the extension at a temp agent dir before importing it.
const dir = mkdtempSync(join(tmpdir(), "affix-test-"));
process.env.PI_CODING_AGENT_DIR = dir;
writeFileSync(join(dir, "affix-append.md"), "SUFFIX");
writeFileSync(join(dir, "affix.json"), JSON.stringify({
	enabled: true, appendFile: "affix-append.md", models: ["deepseek"], subagents: false,
}));

const { default: affix, affixText } = await import("../extensions/affix.ts");

// Pure function: idempotent, empty-safe.
assert.equal(affixText("hi", "", "SUFFIX"), "hi\n\nSUFFIX");
assert.equal(affixText("hi\n\nSUFFIX", "", "SUFFIX"), null);
assert.equal(affixText("  ", "", "SUFFIX"), null);
assert.equal(affixText("hi", "PRE", ""), "PRE\n\nhi");

// Harness: capture the input handler.
let handler;
const pi = {
	registerCommand() {},
	on(name, fn) { if (name === "input") handler = fn; },
};
affix(pi);
const ctx = (id) => ({ model: { provider: "opencode-go", id }, ui: { notify() {} } });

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

// /affix set append persists globally and takes effect immediately.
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
