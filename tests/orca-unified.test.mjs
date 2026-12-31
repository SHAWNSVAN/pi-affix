import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
	default: affix,
	analyzeOrcaDispatch,
	recognizeOrcaDispatch,
	rewriteOrcaDispatch,
	loadOrcaPreambleConfig,
	START_LINE,
	TASK_SEPARATOR,
} = await import("../extensions/affix.ts");

const fixtures = {
	baseline: readFileSync(new URL("./fixtures/orca-dispatch-baseline.txt", import.meta.url), "utf8"),
	chatConfig: readFileSync(new URL("./fixtures/orca-dispatch-chat-config.txt", import.meta.url), "utf8"),
	reopened: readFileSync(new URL("./fixtures/orca-dispatch-reopened.txt", import.meta.url), "utf8"),
	chatNoConfig: readFileSync(new URL("./fixtures/orca-dispatch-chat-no-config.txt", import.meta.url), "utf8"),
};

const TERM = "term_152aed84-85af-4229-852f-0fbec6ff82cc";
const CHAT_TERM = "term_11112222-3333-4444-8555-666677778888";
const SESSION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const SESSION_OTHER = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const MODEL = { provider: "magpie", id: "group/executor" };
const PRE = "PRE";
const SUF = "SUFFIX";
const PRE_INS = `${PRE}\n\n`;
const SUF_INS = `\n\n${SUF}`;

const VALID_NOTICES = [
	"You have 1 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.",
	"You have 1 orchestration message. Run `orca orchestration check --terminal term_00000000-0000-4000-8000-000000000001`.",
	"You have 2 orchestration messages (msg_a1, msg_b2). Run `orca orchestration check --dispatch ctx_aaaabbbbcccc`.",
	"You have 1 new orchestration message (msg_a1b2) after delivery dlv_a1b2c3, which you have not acknowledged. If you no longer have it, run `orca orchestration check --terminal term_00000000-0000-4000-8000-000000000001` to see it again; once it is handled, run `orca orchestration check --terminal term_00000000-0000-4000-8000-000000000001 --ack dlv_a1b2c3`, then `orca orchestration check --terminal term_00000000-0000-4000-8000-000000000001` for the new mail.",
];

const INVALID_NOTICES = [
	"You have 1 orchestration message. Please check your inbox.",
	"You have 1 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001` now.",
	"FYI: You have 1 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.\n\nPlease act on it.",
	`> ${VALID_NOTICES[0]}`,
	`\`\`\`text\n${VALID_NOTICES[0]}\n\`\`\``,
	"You have 2 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.",
	"You have 1 orchestration messages. Run `orca orchestration check --run run_a1b2c3d4e5f6 --terminal term_00000000-0000-4000-8000-000000000001`.",
	"You have 1 orchestration message. Run `orca orchestration check --run run_a1b2c3d4e5f6 --dispatch ctx_aaaabbbbcccc`.",
	VALID_NOTICES[3].replace("--ack dlv_a1b2c3", "--ack dlv_other"),
	VALID_NOTICES[3].replace("once it is handled, run `orca orchestration check --terminal term_00000000-0000-4000-8000-000000000001", "once it is handled, run `orca orchestration check --terminal term_00000000-0000-4000-8000-000000000002"),
];

function splitInput(text) {
	const index = text.indexOf(TASK_SEPARATOR);
	return {
		preamble: index < 0 ? text : text.slice(0, index),
		body: index < 0 ? "" : text.slice(index + TASK_SEPARATOR.length),
	};
}

function minimalOf(text) {
	const index = text.indexOf(TASK_SEPARATOR);
	return index < 0 ? text : text.slice(0, index);
}

function bodyOf(text) {
	const index = text.indexOf(TASK_SEPARATOR);
	return index < 0 ? "" : text.slice(index + TASK_SEPARATOR.length);
}

function makeSessionDispatch({ effort = true } = {}) {
	let text = fixtures.chatConfig
		.replace(
			"Your task ID is: task_1234567890ab\n",
			`Your task ID is: task_1234567890ab\nYour Orca session ID is: orca_session_id:${SESSION_ID}\n`,
		)
		.replace("The coordinator cannot see this terminal", "The coordinator cannot see this chat")
		.replace(`  # When Orca says you have messages, read them:\n  orca orchestration check --terminal ${CHAT_TERM}\n\n`, "")
		.replaceAll(`--from ${CHAT_TERM}`, `--from orca_session_id:${SESSION_ID}`)
		.replace(
			"Do not exit the shell. More supervised work arrives here as a fresh preamble\nand TASK block;",
			"More supervised work arrives in this chat as a fresh preamble and TASK\nblock;",
		)
		.replace("  # Add --files-modified", "  # Name any file you made for the user by its full path.\n  # Add --files-modified");
	return effort ? text : text.replace(" effort=high", "");
}

function makeTempDir(files) {
	const dir = mkdtempSync(join(tmpdir(), "affix-unified-test-"));
	for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
	return dir;
}

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_SESSION_ID", "PI_SUBAGENT_CHILD"];

function scenario({ files = {}, env = {}, model = MODEL }, fn) {
	const dir = makeTempDir(files);
	const saved = {};
	for (const key of ENV_KEYS) saved[key] = process.env[key];
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		for (const [key, value] of Object.entries({
			ORCA_TERMINAL_HANDLE: env.terminal,
			ORCA_AGENT_SESSION_ID: env.session,
			PI_SUBAGENT_CHILD: env.subagent,
		})) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		const records = [];
		let inputHandler;
		let endHandler;
		let commandHandler;
		affix({
			registerCommand(name, command) {
				if (name === "affix") commandHandler = command.handler;
			},
			on(name, handler) {
				if (name === "input") inputHandler = handler;
				if (name === "message_end") endHandler = handler;
			},
			appendEntry(customType, data) {
				records.push({ customType, data });
			},
		});
		const ctx = { model, ui: { notify() {} } };
		const harness = {
			dir,
			records,
			input(text, options = {}) {
				const event = { type: "input", text, source: options.source ?? "interactive" };
				if (options.images !== undefined) event.images = options.images;
				return inputHandler(event, ctx);
			},
			end(text, options = {}) {
				const content = [{ type: "text", text }, ...(options.extraContent ?? [])];
				endHandler({ type: "message_end", message: { role: "user", content } }, ctx);
			},
			command(args) {
				return commandHandler(args, ctx);
			},
		};
		fn(harness);
	} finally {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

function affixFiles({ prepend, append, enabled = true, config = {}, orca } = {}) {
	const files = {};
	const raw = { enabled, models: [], subagents: false, ...config };
	if (prepend !== undefined) {
		files["pre.txt"] = prepend;
		raw.prependFile = "pre.txt";
	}
	if (append !== undefined) {
		files["suf.txt"] = append;
		raw.appendFile = "suf.txt";
	}
	files["affix.json"] = JSON.stringify(raw);
	if (orca === "malformed") files["orca-preamble.json"] = "{ not json";
	else if (orca !== undefined) files["orca-preamble.json"] = JSON.stringify(orca);
	return files;
}

const provenance = (records) => records.filter((entry) => entry.customType === "pi-affix-provenance");

// Baseline terminal fixture and previously missed structured session dispatch.
{
	const expected = analyzeOrcaDispatch(
		{ text: fixtures.baseline, source: "interactive" },
		{ enabled: true, handle: TERM },
	);
	assert.equal(expected.status, "stripped");
	assert.equal(expected.reason, "stripped");
	assert.equal(bodyOf(expected.text), splitInput(fixtures.baseline).body);
	assert.ok(!expected.text.includes("=== CLI COMMANDS ==="));
	assert.ok(!expected.text.includes("Configured model="));
	assert.ok(expected.text.includes("task_id=task_feab8bb98afb"));
	assert.ok(expected.text.includes("dispatch_id=ctx_f0dfae82d50a"));
	assert.ok(expected.text.includes(`terminal=${TERM}`));

	const sessionDispatch = makeSessionDispatch();
	assert.ok(sessionDispatch.startsWith(START_LINE + "\n"));
	const session = analyzeOrcaDispatch(
		{ text: sessionDispatch, source: "interactive" },
		{ enabled: true, sessionId: SESSION_ID },
	);
	assert.equal(session.status, "stripped");
	assert.equal(bodyOf(session.text), splitInput(sessionDispatch).body);
	const sessionMinimal = minimalOf(session.text);
	assert.equal(
		sessionMinimal.split("\n")[0],
		`task_id=task_1234567890ab dispatch_id=ctx_abcdef123456 session=orca_session_id:${SESSION_ID}`,
	);
	assert.equal(
		sessionMinimal.split("\n")[1],
		"coordinator=orca_session_id:5f0b1c2d-3e4f-4a5b-8c6d-7e8f90a1b2c3",
	);
	assert.ok(!sessionMinimal.includes("Your Orca session ID is:"));
	assert.ok(!sessionMinimal.includes("Configured model="));
	assert.ok(!sessionMinimal.includes("=== CLI COMMANDS ==="));
	assert.equal(recognizeOrcaDispatch({ text: sessionDispatch, source: "interactive" }, { sessionId: SESSION_ID }).status, "matched");
	assert.equal(
		rewriteOrcaDispatch(recognizeOrcaDispatch({ text: sessionDispatch, source: "interactive" }, { sessionId: SESSION_ID })),
		session.text,
	);
	const reopened = analyzeOrcaDispatch(
		{ text: fixtures.reopened, source: "interactive" },
		{ enabled: true, handle: "term_5c238adfa8e8c899ba8afcca1cdafaec" },
	);
	assert.equal(reopened.status, "stripped");
	assert.equal(bodyOf(reopened.text), splitInput(fixtures.reopened).body);
	const finish = sessionMinimal.split("\n").find((line) => line.startsWith("Finish once:"));
	assert.ok(finish?.includes(`orca orchestration send --from orca_session_id:${SESSION_ID} --type worker_done --subject`));
	console.log("unified orca recognition tests: all pass");
}

// Start line alone triggers; heading union triggers without START_LINE or interactive source.
{
	const { preamble, body } = splitInput(fixtures.baseline);
	const expectedMinimal = minimalOf(
		analyzeOrcaDispatch(
			{ text: fixtures.baseline, source: "interactive" },
			{ enabled: true, handle: TERM },
		).text,
	);
	const withoutHeadings = preamble
		.replace("=== CLI COMMANDS ===\n", "")
		.replace("=== AFTER YOU SEND worker_done ===\n", "")
		.replace("=== SUB-DISPATCH ===\n", "");
	const firstLineOnly = `${withoutHeadings}${TASK_SEPARATOR}${body}`;
	const firstLineResult = analyzeOrcaDispatch(
		{ text: firstLineOnly, source: "interactive" },
		{ enabled: true, handle: TERM },
	);
	assert.deepEqual(
		[firstLineResult.status, firstLineResult.reason, firstLineResult.text],
		["stripped", "stripped", `${expectedMinimal}${TASK_SEPARATOR}${body}`],
	);

	const preambleWithoutStart = preamble.split("\n").slice(1).join("\n")
		.replace("=== SUB-DISPATCH ===\n", "");
	const headingOnlyText = `${preambleWithoutStart}\n=== TASK ===\n${body}`;
	const headingOnlyResult = analyzeOrcaDispatch(
		{ text: headingOnlyText, source: "rpc" },
		{ enabled: true, handle: TERM },
	);
	assert.deepEqual(
		[headingOnlyResult.status, headingOnlyResult.reason, headingOnlyResult.text],
		["stripped", "stripped", `${expectedMinimal}${TASK_SEPARATOR}${body}`],
	);
	assert.ok(!headingOnlyText.startsWith(START_LINE));

	for (const variant of [
		preamble.replace(/^Terminals you open.*\n/m, ""),
		preamble.replace("=== CLI COMMANDS ===", "=== CLI COMMAND ==="),
		preamble.replace("=== AFTER YOU SEND worker_done ===", "=== AFTER ==="),
		preamble.replace("=== SUB-DISPATCH ===", "=== DISPATCH ==="),
		preamble + "extra line\n",
	]) {
		const result = analyzeOrcaDispatch(
			{ text: `${variant}${TASK_SEPARATOR}${body}`, source: "rpc" },
			{ enabled: true, handle: TERM },
		);
		assert.equal(result.status, "stripped");
		assert.equal(result.text, `${expectedMinimal}${TASK_SEPARATOR}${body}`);
	}

	const twoMissing = preamble
		.replace("=== CLI COMMANDS ===", "=== CLI COMMAND ===")
		.replace("=== AFTER YOU SEND worker_done ===", "=== AFTER ===")
		.replace("=== SUB-DISPATCH ===", "=== DISPATCH ===");
	const fakeInBody =
		twoMissing +
		TASK_SEPARATOR +
		`=== CLI COMMANDS ===\n=== AFTER YOU SEND worker_done ===\n=== SUB-DISPATCH ===\n${body}`;
	const fakeBody = `=== CLI COMMANDS ===\n=== AFTER YOU SEND worker_done ===\n=== SUB-DISPATCH ===\n${body}`;
	const fakeResult = analyzeOrcaDispatch(
		{ text: fakeInBody, source: "interactive" },
		{ enabled: true, handle: TERM },
	);
	assert.deepEqual(
		[fakeResult.status, fakeResult.reason, bodyOf(fakeResult.text)],
		["stripped", "stripped", fakeBody],
	);

	const outOfOrder = preamble.replace("=== CLI COMMANDS ===\n", "").replace(
		"=== AFTER YOU SEND worker_done ===",
		"=== AFTER YOU SEND worker_done ===\n=== CLI COMMANDS ===",
	);
	const orderResult = analyzeOrcaDispatch(
		{ text: `${outOfOrder}${TASK_SEPARATOR}${body}`, source: "interactive" },
		{ enabled: true, handle: TERM },
	);
	assert.equal(orderResult.status, "stripped");
	assert.equal(orderResult.text, `${expectedMinimal}${TASK_SEPARATOR}${body}`);
	console.log("unified structural boundary tests: all pass");
}

// Identity conflicts drop the preamble and keep the Task boundary; missing fields do the same.
{
	const baselineFallback = TASK_SEPARATOR + splitInput(fixtures.baseline).body;
	const baselineWrong = analyzeOrcaDispatch(
		{ text: fixtures.baseline, source: "interactive" },
		{ enabled: true, handle: "term_00000000-0000-4000-8000-000000000000" },
	);
	assert.deepEqual(
		[baselineWrong.status, baselineWrong.reason, baselineWrong.text],
		["stripped", "stripped", baselineFallback],
	);
	const sessionDispatch = makeSessionDispatch();
	const sessionFallback = TASK_SEPARATOR + splitInput(sessionDispatch).body;
	const sessionWrong = analyzeOrcaDispatch(
		{ text: sessionDispatch, source: "interactive" },
		{ enabled: true, sessionId: SESSION_OTHER },
	);
	assert.deepEqual(
		[sessionWrong.status, sessionWrong.reason, sessionWrong.text],
		["stripped", "stripped", sessionFallback],
	);
	const mutatedTask = fixtures.baseline.replace("task_feab8bb98afb", "task_000000000000");
	const mutatedResult = analyzeOrcaDispatch(
		{ text: mutatedTask, source: "interactive" },
		{ enabled: true, handle: TERM },
	);
	assert.deepEqual(
		[mutatedResult.status, mutatedResult.reason, mutatedResult.text],
		["stripped", "stripped", baselineFallback],
	);

	const missingSeparatorIdentity = `${fixtures.baseline.slice(0, fixtures.baseline.indexOf("Your task ID is:"))}${TASK_SEPARATOR}body`;
	const missingSeparatorResult = analyzeOrcaDispatch(
		{ text: missingSeparatorIdentity, source: "interactive" },
		{ enabled: true, handle: TERM },
	);
	assert.equal(missingSeparatorResult.status, "stripped");
	assert.equal(missingSeparatorResult.text, `${TASK_SEPARATOR}body`);
	const headingOnlyMissing =
		"=== CLI COMMANDS ===\n=== AFTER YOU SEND worker_done ===\n=== SUB-DISPATCH ===\n=== TASK ===\nbody";
	const headingOnlyMissingResult = analyzeOrcaDispatch(
		{ text: headingOnlyMissing, source: "rpc" },
		{ enabled: true, handle: TERM },
	);
	assert.deepEqual(
		[headingOnlyMissingResult.status, headingOnlyMissingResult.reason, headingOnlyMissingResult.text],
		["stripped", "stripped", "=== TASK ===\nbody"],
	);

	scenario({ files: affixFiles({ append: SUF }), env: { session: SESSION_OTHER } }, (h) => {
		const out = h.input(sessionDispatch);
		assert.deepEqual(out, { action: "transform", text: `${sessionFallback}${SUF_INS}`, images: undefined });
		h.end(out.text);
		assert.deepEqual(provenance(h.records), [{ customType: "pi-affix-provenance", data: { version: 1, append: SUF_INS } }]);
	});
	scenario({ files: affixFiles({ append: SUF }), env: { session: SESSION_ID } }, (h) => {
		const out = h.input(sessionDispatch);
		assert.equal(out.action, "transform");
		assert.ok(out.text.startsWith("task_id=task_1234567890ab "));
		assert.ok(out.text.endsWith(SUF_INS));
		assert.equal(bodyOf(out.text.slice(0, -SUF_INS.length)), splitInput(sessionDispatch).body);
		h.end(out.text);
		assert.deepEqual(provenance(h.records), [{ customType: "pi-affix-provenance", data: { version: 1, append: SUF_INS } }]);
	});
	scenario({ files: affixFiles({ append: SUF, enabled: false }), env: { terminal: "term_00000000-0000-4000-8000-000000000000" } }, (h) => {
		assert.deepEqual(h.input(fixtures.baseline), { action: "transform", text: baselineFallback, images: undefined });
	});
	scenario({ files: affixFiles({ append: SUF }), env: { terminal: "term_00000000-0000-4000-8000-000000000000" } }, (h) => {
		const out = h.input(fixtures.baseline);
		assert.deepEqual(out, { action: "transform", text: `${baselineFallback}${SUF_INS}`, images: undefined });
		assert.ok(!out.text.includes("=== CLI COMMANDS ==="));
	});
	console.log("unified identity binding tests: all pass");
}

// Union trigger does not fire on ordinary text, separators, or a single heading; extension and enabled stay off.
{
	for (const text of [
		"ordinary text",
		`ordinary\n${TASK_SEPARATOR}body`,
		"=== TASK ===\nbody",
		"=== CLI COMMANDS ===\n=== TASK ===\nbody",
	]) {
		const result = analyzeOrcaDispatch(
			{ text, source: "interactive" },
			{ enabled: true, handle: TERM },
		);
		assert.deepEqual(
			[result.status, result.reason, result.text],
			["pass_through", "not_orca", text],
		);
	}
	const disabled = analyzeOrcaDispatch(
		{ text: fixtures.baseline, source: "interactive" },
		{ enabled: false, handle: TERM },
	);
	assert.deepEqual(
		[disabled.status, disabled.reason, disabled.text],
		["pass_through", "disabled", fixtures.baseline],
	);
	const extension = analyzeOrcaDispatch(
		{ text: fixtures.baseline, source: "extension" },
		{ enabled: true, handle: TERM },
	);
	assert.deepEqual(
		[extension.status, extension.reason, extension.text],
		["pass_through", "wrong_source", fixtures.baseline],
	);
	console.log("unified trigger boundary tests: all pass");
}

// Images pass through the combined transform and provenance boundary unchanged.
{
	const sessionDispatch = makeSessionDispatch();
	const images = [{ type: "image", data: "abc", mimeType: "image/png" }];
	scenario({ files: affixFiles({ prepend: PRE, append: SUF }), env: { session: SESSION_ID } }, (h) => {
		const out = h.input(sessionDispatch, { images });
		assert.equal(out.action, "transform");
		assert.equal(out.images, images);
		assert.equal(out.text, `${PRE_INS}${minimalOf(analyzeOrcaDispatch({ text: sessionDispatch, source: "interactive" }, { sessionId: SESSION_ID }).text)}${TASK_SEPARATOR}${splitInput(sessionDispatch).body}${SUF_INS}`);
		h.end(out.text, { extraContent: images });
		assert.deepEqual(provenance(h.records), [{
			customType: "pi-affix-provenance",
			data: { version: 1, prepend: PRE_INS, append: SUF_INS },
		}]);
	});
	const baselineImages = [{ type: "image", data: "xyz", mimeType: "image/jpeg" }];
	scenario({ files: affixFiles({ append: SUF }), env: { terminal: TERM } }, (h) => {
		const out = h.input(fixtures.baseline, { images: baselineImages });
		assert.equal(out.images, baselineImages);
		assert.equal(bodyOf(out.text.slice(0, -SUF_INS.length)), splitInput(fixtures.baseline).body);
	});
	console.log("unified image attachment tests: all pass");
}

// Orca receipts pass through untouched; TASK bodies citing them still strip byte-exactly.
{
	for (const notice of VALID_NOTICES) {
		scenario({ files: affixFiles({ prepend: PRE, append: SUF }) }, (h) => {
			assert.equal(h.input(notice), undefined);
			h.end(notice);
			assert.deepEqual(provenance(h.records), []);
		});
	}
	for (const notice of INVALID_NOTICES) {
		scenario({ files: affixFiles({ prepend: PRE, append: SUF }) }, (h) => {
			const out = h.input(notice);
			assert.deepEqual(out, { action: "transform", text: `${PRE_INS}${notice}${SUF_INS}`, images: undefined });
		});
	}
	scenario({ files: affixFiles({ append: SUF }), env: { terminal: TERM } }, (h) => {
		const citation = `TASK BODY cites mid-run notice:\n${VALID_NOTICES[1]}\n=== CLI COMMANDS ===\nEND`;
		const dispatch =
			fixtures.baseline.slice(0, fixtures.baseline.indexOf(TASK_SEPARATOR) + TASK_SEPARATOR.length) + citation;
		const out = h.input(dispatch);
		assert.equal(out.action, "transform");
		assert.ok(!out.text.includes("=== AFTER YOU SEND worker_done ==="));
		assert.ok(out.text.endsWith(SUF_INS));
		assert.equal(bodyOf(out.text.slice(0, -SUF_INS.length)), citation);
		h.end(out.text);
		assert.deepEqual(provenance(h.records), [{ customType: "pi-affix-provenance", data: { version: 1, append: SUF_INS } }]);
	});
	console.log("unified receipt and citation tests: all pass");
}

// Affix composition order, wrapper idempotence, independent switches, and diagnostics.
{
	const sessionDispatch = makeSessionDispatch();
	const sessionMinimal = minimalOf(
		analyzeOrcaDispatch({ text: sessionDispatch, source: "interactive" }, { sessionId: SESSION_ID }).text,
	);
	scenario({ files: affixFiles({ prepend: PRE, append: SUF }), env: { session: SESSION_ID } }, (h) => {
		const out = h.input(sessionDispatch);
		assert.equal(
			out.text,
			`${PRE_INS}${sessionMinimal}${TASK_SEPARATOR}${splitInput(sessionDispatch).body}${SUF_INS}`,
		);
		assert.equal(bodyOf(out.text.slice(PRE_INS.length, -SUF_INS.length)), splitInput(sessionDispatch).body);
		h.end(out.text);
		assert.deepEqual(provenance(h.records), [{
			customType: "pi-affix-provenance",
			data: { version: 1, prepend: PRE_INS, append: SUF_INS },
		}]);
	});
	scenario({ files: affixFiles({ prepend: PRE, append: SUF }), env: { session: SESSION_ID } }, (h) => {
		const rawWrapped = `${PRE_INS}${sessionDispatch}${SUF_INS}`;
		const out = h.input(rawWrapped);
		assert.equal(
			out.text,
			`${PRE_INS}${sessionMinimal}${TASK_SEPARATOR}${splitInput(sessionDispatch).body}${SUF_INS}`,
		);
		h.end(out.text);
		assert.deepEqual(provenance(h.records), []);
	});
	scenario({ files: affixFiles({ prepend: PRE, append: SUF }), env: { session: SESSION_ID } }, (h) => {
		const merged = `${PRE_INS}${sessionMinimal}${TASK_SEPARATOR}${splitInput(sessionDispatch).body}${SUF_INS}`;
		assert.equal(h.input(merged), undefined);
		h.end(merged);
		assert.deepEqual(provenance(h.records), []);
	});
	scenario({ files: affixFiles({ prepend: PRE, append: SUF }), env: { session: SESSION_ID } }, (h) => {
		h.command("off");
		const out = h.input(sessionDispatch);
		assert.equal(
			out.text,
			`${sessionMinimal}${TASK_SEPARATOR}${splitInput(sessionDispatch).body}`,
		);
		h.end(out.text);
		assert.deepEqual(provenance(h.records), []);
	});
	scenario(
		{
			files: affixFiles({ prepend: PRE, append: SUF, orca: { enabled: false } }),
			env: { session: SESSION_ID },
		},
		(h) => {
			assert.deepEqual(loadOrcaPreambleConfig(h.dir), { enabled: false });
			const out = h.input(sessionDispatch);
			assert.equal(out.text, `${PRE_INS}${sessionDispatch}${SUF_INS}`);
			h.end(out.text);
			assert.deepEqual(provenance(h.records), [{
				customType: "pi-affix-provenance",
				data: { version: 1, prepend: PRE_INS, append: SUF_INS },
			}]);
		},
	);
	scenario(
		{
			files: affixFiles({ prepend: PRE, append: SUF, orca: "malformed" }),
			env: { session: SESSION_ID },
		},
		(h) => {
			const out = h.input(sessionDispatch);
			assert.equal(out.text, `${PRE_INS}${sessionDispatch}${SUF_INS}`);
		},
	);
	scenario(
		{ files: { "affix.json": "{ not json" }, env: { session: SESSION_ID } },
		(h) => {
			const out = h.input(sessionDispatch);
			assert.equal(
				out.text,
				`${sessionMinimal}${TASK_SEPARATOR}${splitInput(sessionDispatch).body}`,
			);
			h.end(out.text);
			assert.deepEqual(provenance(h.records), []);
			assert.equal(h.input("ordinary"), undefined);
		},
	);
	scenario(
		{
			files: {
				...affixFiles({ append: SUF, enabled: false }),
				"orca-preamble.json": JSON.stringify({ enabled: true, diagnosticFile: "diag.jsonl" }),
			},
			env: { session: SESSION_ID },
		},
		(h) => {
			const bad = `${START_LINE}\nYour task ID is: task_1234567890ab\nno task boundary`;
			assert.equal(h.input(bad), undefined);
			assert.ok(existsSync(join(h.dir, "diag.jsonl")));
			const line = readFileSync(join(h.dir, "diag.jsonl"), "utf8").trim();
			const payload = JSON.parse(line);
			assert.equal(payload.reason, "missing_task_body");
			assert.ok(!line.includes("no task boundary"));
		},
	);
	console.log("unified composition and switch tests: all pass");
}

// Provenance correlation fails closed on ambiguity and never guesses from affix-like text.
{
	scenario({ files: affixFiles({ append: SUF }) }, (h) => {
		const literal = `literal task ending with configured suffix${SUF_INS}`;
		assert.equal(h.input(literal), undefined);
		h.end(literal);
		assert.deepEqual(provenance(h.records), []);
	});
	scenario({ files: affixFiles({ prepend: PRE, append: SUF }) }, (h) => {
		const first = h.input("body with unique tail A");
		assert.ok(first.text.startsWith(PRE_INS));
		h.end(first.text.slice(PRE_INS.length, first.text.length - SUF_INS.length));
		assert.deepEqual(provenance(h.records), []);
	});
	scenario({ files: affixFiles({ prepend: PRE, append: SUF }) }, (h) => {
		h.input("pending dispatch body\nsteady tail");
		h.end(`${PRE_INS}unrelated human text\nsteady tail${SUF_INS}`);
		assert.deepEqual(provenance(h.records), []);
	});
	scenario({ files: affixFiles({ append: SUF }) }, (h) => {
		const first = h.input("interrupted body");
		assert.equal(h.input(first.text), undefined);
		h.end(first.text);
		assert.deepEqual(provenance(h.records), []);
	});
	scenario({ files: affixFiles({ prepend: PRE, append: SUF }) }, (h) => {
		const first = h.input("interleaved body\nunique tail");
		const second = h.input(first.text);
		assert.equal(second, undefined);
		h.end(first.text);
		h.end(first.text);
		assert.deepEqual(provenance(h.records), []);
	});
	scenario({ files: affixFiles({ append: SUF }) }, (h) => {
		const input = h.input("duplicate message end body");
		h.end(input.text);
		assert.equal(provenance(h.records).length, 1);
		h.end(input.text);
		assert.equal(provenance(h.records).length, 1);
	});
	console.log("unified provenance ambiguity tests: all pass");
}

console.log("unified orca input tests: all pass");
