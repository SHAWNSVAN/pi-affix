# pi-affix

[English](README.md) | 简体中文

一个零外部运行时依赖的 Pi 扩展：单一输入入口先缩短可核验的 Orca 派工前言，再为新用户消息添加固定前缀或后缀。它采用 fail-open、幂等设计，默认不添加前缀或后缀。

## 功能

- **固定前缀与后缀。** 在新用户消息前添加前缀、后添加后缀，二者均以空行分隔；已有图片附件原样保留。
- **仅在输入阶段改写。** 运行在 Pi 的 `input` 钩子中，早于 Pi 创建用户消息。历史记录、工具结果、摘要、扩展控制消息以及 `/skill:`、`/template` 命令都不会被修改。
- **Fail-open。** 配置缺失或损坏、文本文件无法读取时，原消息保持不变，扩展不会阻塞发送。
- **幂等。** 已以 prepend 文本开头或以 append 文本结尾的消息不会重复添加，重试和 steer 不会叠加。
- **会话内开关。** `/affix on` 和 `/affix off` 只覆盖当前对话的全局 `enabled` 开关；模型过滤和子代理跳过规则仍然生效。
- **模型过滤。** `models` 以不区分大小写的子串匹配 `provider/id`；空数组表示适用于所有模型。
- **路由规则。** 可选 `rules` 按 `provider`、`model`、`routeGroup`、`agent` 匹配，可替换前缀/后缀内容或跳过匹配的路由。
- **子代理控制。** 带 `PI_SUBAGENT_CHILD=1` 的子会话默认跳过，只有配置 `"subagents": true` 时才处理。Orca 派发的独立 Pi 进程不带该标记，按普通对话处理。
- **注入逐字节稳定。** 每条消息都会重新读取文本文件，CRLF/CR 换行统一为 LF，输出不依赖 mtime 或过期缓存。同一配置与输入重复注入得到逐字节一致的附加文本。
- **Orca 派工裁剪。** 首行是 START_LINE，或四个结构标题中至少三个按整行出现，即判定为 Orca 派工；身份字段完整且无冲突时把前言替换为最小身份/命令模板，缺失或冲突时丢掉前言、从原任务边界（分隔符或 `=== TASK ===` 行起）保留正文与附件。两条触发条件都不命中的普通文本原样放行；扩展来源、收据通知以及 `/skill:`、`/template` 命令仍跳过。
- **Orca 收据与正文引用。** 合法单行收据（orchestration 消息及 after-delivery/ack 形式）原样放行，不附加文字；同一句话出现在 TASK 正文中仍按正文保留，派工照常裁剪。
- **独立开关。** `affix.json` 与 `/affix on|off` 只控制前缀/后缀添加；`orca-preamble.json` 只控制 Orca 派工裁剪。缺少该配置时默认启用裁剪，`"enabled": false` 或损坏的 JSON 只关闭裁剪，不影响 affix。
- **凭据由事件绑定。** `pi-affix-provenance` 只记录本输入事件实际插入的片段；在本扩展的 `message_end` 处理前，遇到重复、中断或改写时不猜测归属。后置插件继续改写消息的限制见下文。
- **无副作用。** 扩展不发起网络请求、不启动进程，也不修改 system prompt、工具列表或缓存字段。每个前缀或后缀文件上限为 8 KiB。

## 安装

从 npm 安装：

```bash
pi install npm:@shawn-svan/pi-affix
```

或从 GitHub 安装：

```bash
pi install git:github.com/SHAWNSVAN/pi-affix
```

或从本地 checkout 安装：

```bash
pi install .
```

只使用其中一个来源。安装后对已打开的会话执行 `/reload`，或重启 Pi。

## 要求

- Pi coding agent，使用 `@earendil-works/pi-coding-agent >=0.87.1`。
- 测试命令需要支持 `--experimental-strip-types` 的 Node.js。扩展本身除 Pi 外没有外部运行时依赖。

## 用法

所有对话默认都不拼。使用 `/affix set` 保存文本不会开启拼接；请在当前对话执行 `/affix on`，或在用户配置中设置 `"enabled": true`。

```text
/affix set append <text>       保存后缀（所有对话共用）
/affix set prepend <text>      保存前缀（所有对话共用）
/affix clear append|prepend    清空已保存的文本
/affix on                      在当前对话启用拼接
/affix off                     在当前对话关闭拼接
/affix status                  查看会话与配置状态
/affix preview                 查看当前前缀与后缀原文
```

即使全局 `enabled` 为 `false`，`/affix on` 也会为当前对话启用；即使 `enabled` 为 `true`，`/affix off` 也会为当前对话关闭。两种覆盖都只在当前进程中生效，不会写入 `affix.json`。配置规则后，`/affix status` 与 `/affix preview` 会显示当前模型命中的规则与生效内容。

保存文本会写入 agent 目录下配置的 `appendFile` 或 `prependFile`，未配置时分别使用 `affix-append.md` 与 `affix-prepend.md`。修改后立即生效，无需重新加载。`/affix set` 只写入顶层文件；命中规则时，规则中的 `append`/`prepend` 或 `appendFile`/`prependFile` 内容优先。

## 配置

用户级配置文件位于 `~/.pi/agent/affix.json` 或 `$PI_CODING_AGENT_DIR/affix.json`：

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

- `enabled` 是全局总开关，默认 `false`。
- `appendFile` 与 `prependFile` 是相对 agent 目录的可选文件名，分别保存后缀与前缀文本。
- `models` 是不区分大小写的子串数组，用于匹配 `provider/id`。空数组匹配所有模型；例如 `["deepseek"]` 只对 DeepSeek 模型生效。
- `subagents` 默认 `false`。设为 `true` 时，也会处理带 `PI_SUBAGENT_CHILD=1` 的子会话。
- `rules` 是有序的路由规则数组，第一条匹配的规则生效。规则可用 `skip: true` 跳过注入，也可覆盖 `appendFile`、`prependFile` 或内联 `append`/`prepend` 文本；未写的内容字段继承顶层配置，空字符串表示清空该侧。规则命中时覆盖旧的 `models` 过滤；无规则命中时按原有顶层文件与 `models` 过滤生效。子代理跳过规则和 `enabled`/会话开关仍先于规则生效。
- 规则匹配维度只取自 Pi `input` 钩子实际提供的字段：`ctx.model.provider` 与 `ctx.model.id`。Pi 没有独立的 agent 名称或路由组字段。`provider` 匹配 `ctx.model.provider`；`model` 匹配 `ctx.model.id`；`routeGroup` 是 `ctx.model.id` 第一个 `/` 之前的部分（无 `/` 时为空）；`agent` 是第一个 `/` 之后的部分（无 `/` 时为完整模型 id）。匹配值均为不区分大小写的子串，可写字符串或数组（数组任一命中）；同一条规则内的多个字段为 AND。例如 `{ "provider": "magpie", "agent": "executor" }` 命中 `magpie` 的 `group/executor`，而 `{ "agent": "coordinator" }` 配 `skip: true` 会让 coordinator 对话不注入。
- 每条消息都会重新读取文本文件；CRLF 与 CR 换行规范化为 LF，首尾空白会被去除。文件 mtime 变化不会改变注入文本；即使 mtime 不变，内容变化也会立即生效。每个文件上限为 8 KiB，超过上限的文件会被忽略。
- 配置缺失或无效、文本文件无法读取时采用 fail-open：消息原样发送。

Orca 派工裁剪使用独立的 `~/.pi/agent/orca-preamble.json` 或 `$PI_CODING_AGENT_DIR/orca-preamble.json`：

```json
{
  "enabled": true,
  "diagnosticFile": "orca-preamble-diag.jsonl"
}
```

- 缺少 `orca-preamble.json` 时启用裁剪；`"enabled": false` 或 JSON 损坏只关闭裁剪。可选 `diagnosticFile` 为识别失败的疑似派工写入不含任务正文的原因/字节数诊断行。

### 迁移与宿主边界

- 安装本整合入口后应移除或停用旧的 `@shawn-svan/pi-preamble-slim`；旧插件已由这里的单一输入钩子替代。两者同时加载时旧插件是多余的；如果旧插件排在前面，它会对本入口已成功处理的结构化派工写入误导性的 `unknown_format` 诊断行。只保留一份 Orca 输入实现。
- Pi 在所有 `message_end` 处理器结束后才持久化用户消息，且没有 finalize 钩子。凭据必须在本扩展的 `message_end` 内写入才能成为消息的父条目；若排在后面的插件在同一 `message_end` 阶段再次改写用户消息，父链上的旧凭据仍会保留，即使插入的 affix 字节已被改动或删除：最终文本不再满足记录片段边界时，当前消费者会按整条最终消息回退为 user 归属；若改写后最终文本仍恰好满足记录的边界（例如插入的 suffix 被删掉，但用户正文本身也以相同的 suffix 边界结尾），消费者可能把这段用户字面内容拆作 host 附加片段。具体结果取决于改写后的最终文本，本入口无法保证任意后置插件下的行为。
- 所有会在 `message_end` 改写用户消息的插件都应排在本入口之前，确保凭据判定后没有后置插件再改动持久化文本；前置改写只会因精确 pending 匹配失败而不写凭据（覆盖损失，不会留下陈旧凭据）。不要与旧的 `@shawn-svan/pi-preamble-slim` 同时加载。当前默认安装把 `resident-slim` 放在 affix 之前，正常派工路径安全；它的 `/pi` docs 前缀改写也在本入口之前发生，因此该条消息没有凭据而不是陈旧凭据。这只是部署排序约束，插件本身无法检测后置改写或自行排序，Pi 也没有提供可覆盖任意插件集合的 finalize 钩子。

仓库提供 `affix.example.json` 与 `affix-append.example.md` 作为配置起点。

## 上游与 fork 改动

本扩展为独立实现，没有上游仓库，其行为直接在本仓库维护。

## 开发

运行测试套件：

```bash
npm test
npm run check
```

测试使用临时 agent 目录，不会修改真实的 `~/.pi/agent` 配置。`tests/orca-unified.test.mjs` 只验证整合后的单一输入入口，覆盖结构标题、身份不匹配、附件、收据变体与正文引用、独立开关以及 fail-closed 凭据场景。`tests/orca-host-boundary.test.mjs` 在存在 Pi 安装时运行真实 Pi `ExtensionRunner`/`SessionManager` 链，覆盖正常持久化、前置用户消息改写和后置 `message_end` 删除场景。

## 许可证

MIT。
