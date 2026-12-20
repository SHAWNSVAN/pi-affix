# pi-affix

每条新 user message 自动加前缀/后缀。零依赖，fail-open。

**默认所有对话都不拼。** 保存文本不会开启；只有当前对话里 `/affix on`，或自己把配置里 `enabled` 改成 `true`，才会拼。

命令：
```
/affix set append <后缀文本>    保存后缀（所有对话共用一份，不开启）
/affix set prepend <前缀文本>   保存前缀（同上）
/affix clear append|prepend     清空
/affix on                       只在当前对话开启
/affix off                      只在当前对话关闭
/affix status                   看状态
/affix preview                  看当前前后缀原文
```

安全约定：
- 在输入阶段只处理 interactive/RPC 用户输入，拼一次；历史、工具结果、
  摘要、skill/template 命令和 extension 内部消息永不改。
- fail-open：配置缺失/损坏/文件读不到 → 原样发送，永不堵会话。
- 幂等：已带前后缀的消息不重复拼（重试/steer 不叠加）。
- 子代理（PI_SUBAGENT_CHILD=1）默认跳过，配置里 `"subagents": true` 才拼。Orca 派的独立 Pi 进程不带这个标记，按普通对话处理。
- 无网络、无进程、不动 system prompt/工具/缓存字段。文本上限 8KiB。

配置 `~/.pi/agent/affix.json`（或 $PI_CODING_AGENT_DIR），示例 `affix.example.json`：
```json
{ "enabled": false, "appendFile": "affix-append.md", "models": [], "subagents": false }
```
- `enabled` 是唯一全局开关，默认 `false`；改成 `true` 所有对话都拼。
- `models` 是 provider/id 子串匹配，空数组 = 全部模型（如 `["deepseek"]` 只拼 DS）。
- 前后缀文本在同目录 `affix-append.md` / `affix-prepend.md`，用上面的 set 命令改，不用手动编辑；改完立刻生效，不用 reload。

装法：解压后 `pi install <本目录路径>` 全局加载（Mac/WSL 各一次），已开会话 `/reload`。
