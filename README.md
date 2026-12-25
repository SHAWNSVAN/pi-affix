# pi-affix

English | [简体中文](README.zh-CN.md)

A zero-dependency Pi extension that appends or prepends fixed text to each new user message. It is fail-open, idempotent, and disabled by default.

## Features

- **Fixed prefix and suffix.** Prepends and appends configured text to new user messages, separated by a blank line. Existing image attachments pass through unchanged.
- **Input-only transformation.** Runs in Pi's `input` hook, before Pi creates the user message. History, tool results, summaries, extension control messages, and `/skill:` or `/template` commands are never modified.
- **Fail-open.** Missing or malformed configuration and unreadable text files leave the original message untouched. The extension never blocks a send.
- **Idempotent.** A message that already starts with the prepend text or ends with the append text is left alone, so retries and steers cannot stack affixes.
- **Session-local switches.** `/affix on` and `/affix off` override the global `enabled` switch for the current conversation only. Model filtering and subagent skipping still apply.
- **Model filtering.** `models` matches substrings against the lowercased `provider/id` value; an empty array applies to every model.
- **Route rules.** Optional `rules` match by `provider`, `model`, `routeGroup`, and `agent`, and can replace the prefix/suffix text or skip matching routes.
- **Subagent control.** Child sessions marked by `PI_SUBAGENT_CHILD=1` are skipped unless `"subagents": true` is configured. Independent Pi processes, including Orca-dispatched agents, do not carry that marker and are treated as normal conversations.
- **Deterministic injection.** Text files are read fresh on every message, CRLF/CR line endings are normalized to LF, and output does not depend on mtimes or cached stale content. The same configuration and input always produce byte-identical affix text.
- **No side effects.** The extension makes no network requests, starts no processes, and does not change the system prompt, tool list, or cache fields. Each prefix or suffix file is capped at 8 KiB.

## Install

Install from npm:

```bash
pi install npm:@shawn-svan/pi-affix
```

Or install from GitHub:

```bash
pi install git:github.com/SHAWNSVAN/pi-affix
```

Or install from a local checkout:

```bash
pi install .
```

Use one source only. Reload or restart existing sessions with `/reload` after installing.

## Requirements

- Pi coding agent with `@earendil-works/pi-coding-agent >=0.87.1`.
- Node.js with `--experimental-strip-types` support for the test command. The extension has no external runtime dependencies beyond Pi.

## Usage

All conversations start without affixing. Saving text with `/affix set` does not enable it; use `/affix on` in a conversation, or set `"enabled": true` in the user configuration.

```text
/affix set append <text>       save the suffix for all conversations
/affix set prepend <text>      save the prefix for all conversations
/affix clear append|prepend    clear the saved text
/affix on                      enable affixing in the current conversation
/affix off                     disable affixing in the current conversation
/affix status                  show session and configuration state
/affix preview                 show the current prefix and suffix text
```

`/affix on` enables the current conversation even when the global `enabled` switch is `false`; `/affix off` disables it even when `enabled` is `true`. Both overrides are process-local and are not written to `affix.json`. With rules configured, `/affix status` and `/affix preview` show the effective rule and content for the current model.

Saving text persists it under the agent directory using the configured `appendFile` or `prependFile`, or the defaults `affix-append.md` and `affix-prepend.md`. Changes take effect immediately without reloading. `/affix set` only writes the top-level files; when a rule matches, the rule's `append`/`prepend` or `appendFile`/`prependFile` content takes precedence.

## Configuration

The user-level configuration file is `~/.pi/agent/affix.json` or `$PI_CODING_AGENT_DIR/affix.json`:

```json
{
  "enabled": false,
  "appendFile": "affix-append.md",
  "prependFile": "affix-prepend.md",
  "models": [],
  "subagents": false,
  "rules": []
}
```

- `enabled` is the global master switch and defaults to `false`.
- `appendFile` and `prependFile` are optional file names relative to the agent directory. They contain the suffix and prefix text, respectively.
- `models` is an array of case-insensitive substrings matched against `provider/id`. An empty array matches every model; for example, `["deepseek"]` only affixes DeepSeek models.
- `subagents` defaults to `false`. Set it to `true` to also affix child sessions with `PI_SUBAGENT_CHILD=1`.
- `rules` is an ordered array of route rules. The first matching rule wins. A rule can set `skip: true` to inject nothing, and can override `appendFile`, `prependFile`, or inline `append`/`prepend` text; omitted content fields inherit the top-level values, and an empty string clears that side. A matching rule overrides the legacy `models` filter; when no rule matches, the top-level files and `models` filter apply as before. The subagent skip rule and the `enabled`/session switch still apply before rules.
- Rule matching dimensions come only from fields Pi actually exposes to the `input` hook: `ctx.model.provider` and `ctx.model.id`. Pi has no separate agent-name or route-group field. `provider` matches `ctx.model.provider`; `model` matches `ctx.model.id`; `routeGroup` is the part of `ctx.model.id` before the first `/` (empty when absent); `agent` is the part after the first `/` (or the full model id when there is no `/`). Match values are case-insensitive substrings and may be a string or an array (any element matches); multiple fields in one rule are ANDed. For example, `{ "provider": "magpie", "agent": "executor" }` targets `magpie` model `group/executor`, while `{ "agent": "coordinator" }` with `skip: true` leaves coordinator conversations untouched.
- Text files are read fresh on every message. CRLF and CR line endings are normalized to LF and surrounding whitespace is trimmed. File mtime changes never change the injected text; content changes take effect even if mtime is unchanged. Each file is capped at 8 KiB; larger files are ignored.
- Missing or invalid configuration and unreadable text files are fail-open: the message is sent unchanged.

The repository includes `affix.example.json` and `affix-append.example.md` as starting points.

## Upstream and fork changes

This extension is standalone and has no upstream repository. Its behavior is maintained directly in this repository.

## Development

Run the test suite:

```bash
npm test
npm run check
```

The tests use a temporary agent directory and do not modify the real `~/.pi/agent` configuration.

## License

MIT.
