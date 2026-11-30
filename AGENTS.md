# AGENTS.md — agy-superagent Development Guide

本文件面向后续参与 `agy-superagent` 开发的工程师与 AI Agent，沉淀本项目的设计铁律、已核验的外部接口契约与工程约束。

## 1. 核心架构红线（不可违背）

1. **零宿主魔改（Zero Host Patch）**：严禁修改 Antigravity App 内部文件、严禁依赖 Chrome DevTools Protocol (`--remote-debugging-port`) 抓取 DOM、严禁手工改写 `~/.gemini/config/config.json`。一切集成必须走官方 Plugin / Sidecar / Hooks / `ConversationService` / `agentapi` 公开契约。
2. **注意力守恒（Attention Conservation）**：默认不向用户飞书推送中间过程刷屏日志。确认一次 → 静默执行（或原地更新同一张状态卡片） → 仅在 `ready` / `awaiting_answer` / `blocked` / `failed` 时主动通知。
3. **默认安全闭环（Fail-Closed）**：
   - 未在发送者白名单（`allowedOpenIds`）中的飞书消息直接静默丢弃并记审计日志。
   - 自治模式默认从 `off` / `observe` 起步，严禁在未经用户确认的情况下默认启用无人值守自动写入外部系统。
   - `PreToolUse` 远程审批 Hook 默认关闭（Opt-in），仅对 IM 绑定会话在显式开启远程审批模式时触发，且超时必须降级为 `ask`，绝不默认放行 `allow`。
4. **严禁引入隐私信息**：代码中不得硬编码个人绝对路径、真实 `open_id` / `chat_id` / Token / 邮箱。

## 2. 已核验的外部底层契约

### A. Antigravity 2.0 Sidecar 与会话执行面
- **环境变量注入**：Sidecar 进程自动获得 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_AGENTAPI_EXE`、`ANTIGRAVITY_PROJECT_ID`、`ANTIGRAVITY_SIDECAR_WEB_PORT`、`ANTIGRAVITY_SIDECAR_UI_TOKEN`、`PLUGIN_ROOT`、`PLUGIN_DATA`。
- **官方 `ConversationService`（Connect HTTP+JSON）**：
  - `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/{CreateConversation,ListConversations,GetConversation,UpdateConversation,DeleteConversation}`
  - 必需 Headers：`Content-Type: application/json`、`Connect-Protocol-Version: 1`、`x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`。
- **官方 `agentapi` CLI**：
  - `"$ANTIGRAVITY_AGENTAPI_EXE" agentapi new-conversation [--model=...] [--title=...] [--profile=...] <prompt>`
  - `"$ANTIGRAVITY_AGENTAPI_EXE" agentapi send-message [--title=...] <recipient_id> <content>`
  - `"$ANTIGRAVITY_AGENTAPI_EXE" agentapi get-conversation-metadata <conversation_id>`
- **官方 Transcript**：`~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`，最终回答位于 `type === "PLANNER_RESPONSE"` 且 `status === "DONE"` 的记录的 `content` 字段。
- **官方 Hooks**：`hooks.json` 必须位于插件根目录，支持 `SessionStart`、`PreToolUse`、`PostToolUse`、`PreInvocation`、`PostInvocation`、`Stop`；脚本路径必须兼容不同 `cwd`（通过 `PLUGIN_ROOT` / 回退路径解析）。
- **Sidecar UI 跳转**：关闭侧边栏后 Sidecar iframe 仍保持存活，可通过 SSE + `window.sidecar.ui.toggleConversation(conversationId)` 实现毫秒级跳转至指定桌面会话。

### B. `lark-cli` 事件与消息通道契约
- **事件监听（双子进程，共享本地 UDS Bus Daemon）**：
  - `lark-cli event consume im.message.receive_v1 --as bot`
  - `lark-cli event consume card.action.trigger --as bot`
  - **就绪握手**：阻塞等待 stderr 出现 `[event] ready event_key=<key>` 再视为就绪，禁止用 `sleep`。
  - **stdin 保活**：无界消费时必须保持子进程 stdin pipe 打开；关闭 stdin 会触发优雅退出。
  - **禁止 `kill -9`**：关闭消费者必须发送 `SIGTERM` 或关闭 stdin，防止服务端订阅泄漏。
- **数据契约陷阱**：
  - `im.message.receive_v1` 已由 `lark-cli` 拍平并经 `convertlib` 预渲染：非 `interactive` 类型消息的 `.content` 已是人类可读纯文本，**切勿盲目 `JSON.parse`**；仅 `message_type === "interactive"` 为原始 JSON 字符串。
  - 消息幂等去重键必须用 `message_id`（`om_xxx`），不要用 `event_id`；卡片回调去重用 `event_id`。
  - 卡片延迟更新令牌 `token` 有效期 30 分钟、最多更新 2 次，通过 `lark-cli api POST /open-apis/interactive/v1/card/update --as bot` 提交完整新卡片 JSON（Card 2.0 无需 `open_ids`）。
  - 附件下载：`lark-cli im +messages-resources-download --message-id <om_xxx> --file-key <key> --type <image|file> --output <path> --as bot`（输出路径需落在允许目录内，如工作区或 `/tmp`）。

## 3. 文档与代码演进规则

- 任何涉及领域概念增删或外部通道契约变更的改动，必须先同步更新 `docs/00-rfc-architecture.md`。
- 优先使用零依赖原生 Node.js（Node 20+）编写 Sidecar 核心，保持安装体积轻、启动快、跨平台可维护。
- 发布或提交前确保所有文档与测试无个人隐私字段残留。
