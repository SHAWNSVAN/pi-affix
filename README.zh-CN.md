# pi-affix

[English](README.md) | 简体中文

一个零外部运行时依赖的 Pi 扩展，为每条新用户消息添加固定前缀或后缀。它采用 fail-open、幂等设计，默认关闭。

## 功能

- **固定前缀与后缀。** 在新用户消息前添加前缀、后添加后缀，二者均以空行分隔；已有图片附件原样保留。
- **仅在输入阶段改写。** 运行在 Pi 的 `input` 钩子中，早于 Pi 创建用户消息。历史记录、工具结果、摘要、扩展控制消息以及 `/skill:`、`/template` 命令都不会被修改。
- **Fail-open。** 配置缺失或损坏、文本文件无法读取时，原消息保持不变，扩展不会阻塞发送。
- **幂等。** 已以 prepend 文本开头或以 append 文本结尾的消息不会重复添加，重试和 steer 不会叠加。
- **会话内开关。** `/affix on` 和 `/affix off` 只覆盖当前对话的全局 `enabled` 开关；模型过滤和子代理跳过规则仍然生效。
- **模型过滤。** `models` 以不区分大小写的子串匹配 `provider/id`；空数组表示适用于所有模型。
- **子代理控制。** 带 `PI_SUBAGENT_CHILD=1` 的子会话默认跳过，只有配置 `"subagents": true` 时才处理。Orca 派发的独立 Pi 进程不带该标记，按普通对话处理。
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

即使全局 `enabled` 为 `false`，`/affix on` 也会为当前对话启用；即使 `enabled` 为 `true`，`/affix off` 也会为当前对话关闭。两种覆盖都只在当前进程中生效，不会写入 `affix.json`。

保存文本会写入 agent 目录下配置的 `appendFile` 或 `prependFile`，未配置时分别使用 `affix-append.md` 与 `affix-prepend.md`。修改后立即生效，无需重新加载。

## 配置

用户级配置文件位于 `~/.pi/agent/affix.json` 或 `$PI_CODING_AGENT_DIR/affix.json`：

```json
{
  "enabled": false,
  "appendFile": "affix-append.md",
  "prependFile": "affix-prepend.md",
  "models": [],
  "subagents": false
}
```

- `enabled` 是全局总开关，默认 `false`。
- `appendFile` 与 `prependFile` 是相对 agent 目录的可选文件名，分别保存后缀与前缀文本。
- `models` 是不区分大小写的子串数组，用于匹配 `provider/id`。空数组匹配所有模型；例如 `["deepseek"]` 只对 DeepSeek 模型生效。
- `subagents` 默认 `false`。设为 `true` 时，也会处理带 `PI_SUBAGENT_CHILD=1` 的子会话。
- 文本文件按修改时间重新读取；CRLF 换行会规范化为 LF，首尾空白会被去除。每个文件上限为 8 KiB，超过上限的文件会被忽略。
- 配置缺失或无效、文本文件无法读取时采用 fail-open：消息原样发送。

仓库提供 `affix.example.json` 与 `affix-append.example.md` 作为配置起点。

## 上游与 fork 改动

本扩展为独立实现，没有上游仓库，其行为直接在本仓库维护。

## 开发

运行测试套件：

```bash
npm test
```

测试使用临时 agent 目录，不会修改真实的 `~/.pi/agent` 配置。

## 许可证

MIT。
