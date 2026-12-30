import assert from "node:assert";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PRE = "PRE";
const SUF = "SUFFIX";
const PRE_INS = `${PRE}\n\n`;
const SUF_INS = `\n\n${SUF}`;

function findPiPackage() {
	const explicit = process.env.PI_CODING_AGENT_PACKAGE;
	const candidates = [];
	if (explicit) {
		candidates.push(explicit.endsWith("index.js") ? explicit : join(explicit, "dist", "index.js"));
	}
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	if (existsSync(releasesDir)) {
		for (const release of readdirSync(releasesDir).sort().reverse()) {
			candidates.push(
				join(releasesDir, release, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
			);
		}
	}
	return candidates.find((path) => existsSync(path));
}

const piPackage = findPiPackage();
if (!piPackage) {
	console.log("host boundary tests: skipped (Pi host package not found)");
} else {
	const piDistDir = dirname(piPackage);
	const { ExtensionRunner, SessionManager } = await import(pathToFileURL(piPackage).href);
	const { createEventBus } = await import(pathToFileURL(join(piDistDir, "core", "event-bus.js")).href);
	const { createExtensionRuntime, loadExtensionFromFactory } = await import(
		pathToFileURL(join(piDistDir, "core", "extensions", "loader.js")).href
	);
	const affixPath = fileURLToPath(new URL("../extensions/affix.ts", import.meta.url));
	const { default: affixFactory } = await import(pathToFileURL(affixPath).href);

	const ENV_KEYS = ["PI_CODING_AGENT_DIR", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_SESSION_ID"];

	function makeEarlyDocsTransform() {
		return (pi) => {
			pi.on("message_end", (event) => {
				if (event.message?.role !== "user") return;
				const original = event.message.content;
				if (typeof original === "string") {
					if (original.startsWith("<pi_docs>")) return;
					return { message: { ...event.message, content: `<pi_docs>\n...\n</pi_docs>\n\n${original}` } };
				}
				if (Array.isArray(original) && original[0]?.text?.startsWith("<pi_docs>")) return;
				return {
					message: {
						...event.message,
						content: [{ type: "text", text: "<pi_docs>\n...\n</pi_docs>" }, ...original],
					},
				};
			});
		};
	}

	function makeLateRemover(mode) {
		return (pi) => {
			pi.on("message_end", (event) => {
				if (event.message?.role !== "user") return;
				const text = Array.isArray(event.message.content)
					? event.message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")
					: event.message.content;
				let next = text;
				if (mode === "both" && next.startsWith(PRE_INS)) next = next.slice(PRE_INS.length);
				if ((mode === "suffix" || mode === "both") && next.endsWith(SUF_INS)) {
					next = next.slice(0, -SUF_INS.length);
				}
				if (next === text) return;
				return { message: { ...event.message, content: [{ type: "text", text: next }] } };
			});
		};
	}

	function messageText(message) {
		if (typeof message.content === "string") return message.content;
		return message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
	}

	async function runHostScenario({ extensions, files, inputText }) {
		const dir = mkdtempSync(join(tmpdir(), "affix-host-test-"));
		const saved = {};
		for (const key of ENV_KEYS) saved[key] = process.env[key];
		try {
			for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
			process.env.PI_CODING_AGENT_DIR = dir;
			process.env.ORCA_TERMINAL_HANDLE = "";
			process.env.ORCA_AGENT_SESSION_ID = "";
			const runtime = createExtensionRuntime();
			const eventBus = createEventBus();
			const loaded = [];
			for (const { factory, name } of extensions) {
				loaded.push(await loadExtensionFromFactory(factory, dir, eventBus, runtime, join(dir, name)));
			}
			const session = SessionManager.inMemory(dir);
			const runner = new ExtensionRunner(loaded, runtime, dir, session, {});
			runtime.appendEntry = (customType, data) => session.appendCustomEntry(customType, data);
			const inputResult = await runner.emitInput(inputText, undefined, "interactive", undefined);
			assert.equal(inputResult.action, "transform");
			const userMessage = {
				role: "user",
				content: [{ type: "text", text: inputResult.text }],
				timestamp: Date.now(),
			};
			const replacement = await runner.emitMessageEnd({ type: "message_end", message: userMessage });
			const finalMessage = replacement ?? userMessage;
			session.appendMessage(finalMessage);
			return {
				entries: session.getEntries(),
				finalText: messageText(finalMessage),
				provenance: session.getEntries().filter((entry) => entry.type === "custom" && entry.customType === "pi-affix-provenance"),
			};
		} finally {
			for (const key of ENV_KEYS) {
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
			}
			rmSync(dir, { recursive: true, force: true });
		}
	}

	function files({ prepend, append }) {
		const config = { enabled: true, models: [], subagents: true };
		const out = {};
		if (prepend !== undefined) {
			out["pre.md"] = prepend;
			config.prependFile = "pre.md";
		}
		if (append !== undefined) {
			out["suf.md"] = append;
			config.appendFile = "suf.md";
		}
		out["affix.json"] = JSON.stringify(config);
		return out;
	}

	assert.equal(affixFactory.name, "affix");

	// Normal Pi chain: input transform, message_end evidence as parent, persisted final message.
	{
		const result = await runHostScenario({
			extensions: [{ factory: affixFactory, name: "affix.ts" }],
			files: files({ append: SUF }),
			inputText: "do it",
		});
		assert.equal(result.finalText, `do it${SUF_INS}`);
		assert.equal(result.provenance.length, 1);
		assert.deepEqual(result.provenance[0].data, { version: 1, append: SUF_INS });
		const messageEntry = result.entries.find((entry) => entry.type === "message");
		assert.equal(messageEntry.parentId, result.provenance[0].id);
	}

	// Earlier message_end user rewrite (resident-slim order): no exact pending match, no stale evidence.
	{
		const result = await runHostScenario({
			extensions: [
				{ factory: makeEarlyDocsTransform(), name: "early-docs.ts" },
				{ factory: affixFactory, name: "affix.ts" },
			],
			files: files({ append: SUF }),
			inputText: "do it",
		});
		assert.equal(result.finalText, `<pi_docs>\n...\n</pi_docs>\ndo it${SUF_INS}`);
		assert.equal(result.provenance.length, 0);
	}

	// Known Pi host limitation: a later message_end remover runs after evidence was written as parent.
	// The consumer rejects byte-missing evidence and treats the whole final message as user text.
	{
		const result = await runHostScenario({
			extensions: [
				{ factory: affixFactory, name: "affix.ts" },
				{ factory: makeLateRemover("suffix"), name: "late-suffix.ts" },
			],
			files: files({ append: SUF }),
			inputText: "do it",
		});
		assert.equal(result.finalText, "do it");
		assert.equal(result.provenance.length, 1);
		assert.deepEqual(result.provenance[0].data, { version: 1, append: SUF_INS });
		const messageEntry = result.entries.find((entry) => entry.type === "message");
		assert.equal(messageEntry.parentId, result.provenance[0].id);
		assert.ok(!result.finalText.endsWith(SUF_INS));
	}
	{
		const result = await runHostScenario({
			extensions: [
				{ factory: affixFactory, name: "affix.ts" },
				{ factory: makeLateRemover("both"), name: "late-both.ts" },
			],
			files: files({ prepend: PRE, append: SUF }),
			inputText: "do it",
		});
		assert.equal(result.finalText, "do it");
		assert.equal(result.provenance.length, 1);
		assert.deepEqual(result.provenance[0].data, { version: 1, prepend: PRE_INS, append: SUF_INS });
		assert.ok(!result.finalText.includes(PRE_INS) && !result.finalText.includes(SUF_INS));
	}

	console.log("host boundary tests: all pass");
}
