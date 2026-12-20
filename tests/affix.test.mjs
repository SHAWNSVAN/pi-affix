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

// Harness: capture the message_end handler.
let handler;
const pi = {
	registerCommand() {},
	on(name, fn) { if (name === "message_end") handler = fn; },
};
affix(pi);
const ctx = (id) => ({ model: { provider: "opencode-go", id }, ui: { notify() {} } });

// Matching model: appended once.
let r = handler({ message: { role: "user", content: "do it" } }, ctx("deepseek-v4.1-flash"));
assert.equal(r.message.content, "do it\n\nSUFFIX");
// Already suffixed: untouched (no stacking on retry/steer).
r = handler({ message: { role: "user", content: "do it\n\nSUFFIX" } }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
// Other model: untouched.
r = handler({ message: { role: "user", content: "do it" } }, ctx("glm-5.3"));
assert.equal(r, undefined);
// Non-user roles: untouched.
r = handler({ message: { role: "toolResult", content: "do it" } }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
// Block content: suffix lands in last text block, image block preserved.
r = handler({ message: { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "x" }] } }, ctx("deepseek-v4.1-flash"));
assert.equal(r.message.content[0].text, "look\n\nSUFFIX");
assert.equal(r.message.content[1].type, "image");
// Subagent child: skipped by default.
process.env.PI_SUBAGENT_CHILD = "1";
r = handler({ message: { role: "user", content: "do it" } }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
delete process.env.PI_SUBAGENT_CHILD;

console.log("affix tests: all pass");

// /affix set append persists globally and takes effect immediately.
let cmdHandler;
affix({ registerCommand(_n, c) { cmdHandler = c.handler; }, on() {} });
const notes = [];
await cmdHandler("set append NEW SUFFIX", { ui: { notify: (m) => notes.push(m) } });
assert.match(notes[0], /saved/);
r = handler({ message: { role: "user", content: "go" } }, ctx("deepseek-v4.1-flash"));
assert.equal(r.message.content, "go\n\nNEW SUFFIX");
await cmdHandler("clear append", { ui: { notify: (m) => notes.push(m) } });
r = handler({ message: { role: "user", content: "go" } }, ctx("deepseek-v4.1-flash"));
assert.equal(r, undefined);
console.log("affix set/clear tests: all pass");
