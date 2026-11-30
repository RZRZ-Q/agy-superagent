# AGENTS.md — agy-superagent Development Guide

本文件面向后续参与 `agy-superagent` 开发的工程师与 AI Agent，沉淀本项目的设计铁律、已核验的外部接口契约与工程约束（同步至 `RFC-0001 v0.2`）。

## 1. 核心架构红线（不可违背）

1. **零宿主魔改（Zero Host Patch）**：严禁修改 Antigravity App 内部文件、严禁依赖 Chrome DevTools Protocol (`--remote-debugging-port`) 抓取 DOM、严禁手工改写 `~/.gemini/config/config.json`。一切集成必须走官方 Plugin / Sidecar / Hooks / `ConversationService` / `agentapi` 公开契约。
2. **注意力守恒（Attention Conservation）**：默认不向用户飞书推送中间过程刷屏日志。确认一次 → 静默执行（或节流原地 `patch` 同一张状态卡片） → 仅在顶层会话真正完结（`fullyIdle === true`）产生 `ready`、或遇到 `awaiting_answer` / `blocked` / `failed` 时主动通知。
3. **默认安全闭环（Fail-Closed）**：
   - Phase 1 默认仅放行已确认的个人 Owner `open_id` 在 P2P 私聊（`chat_type === "p2p"`）中的消息；非白名单消息静默丢弃并记入 `audit.jsonl`。
   - 自治模式默认从 `off` 起步，严禁未经用户确认默认启用无人值守自动写入外部系统。
   - `PreToolUse` 远程审批 Hook 默认关闭（Opt-in），仅对 IM 绑定会话在显式开启 AFK 远程审批模式时触发，且超时必须降级为 `ask`，绝不默认放行 `allow`。
4. **全异步非阻塞（Zero Sync Blocking）**：Sidecar 启动完成后严禁调用 `execFileSync` 或对大文件全量 `readFileSync`；所有 `lark-cli` 与 `agentapi` 调用必须走带超时与并发上限的异步 `execFile`，`transcript.jsonl` 必须按 `byteOffset` 增量读取。
5. **严禁引入隐私信息**：代码与文档中不得硬编码个人绝对路径、真实 `open_id` / `chat_id` / App ID / Token / 邮箱。

## 2. 已核验的外部底层契约

### A. Antigravity 2.0 Sidecar、Hooks 与会话执行面
- **环境变量差异与 IPC 握手**：
  - Sidecar 注入 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_AGENTAPI_EXE`、`ANTIGRAVITY_PROJECT_ID`、`ANTIGRAVITY_SIDECAR_WEB_PORT`、`ANTIGRAVITY_SIDECAR_UI_TOKEN`、`ANTIGRAVITY_EXECUTABLE_DATA_DIR`（位于 `sidecar_data/`）；
  - Hooks 注入 `PLUGIN_ROOT` 与 `PLUGIN_DATA`（位于 `plugin_data/`），**拿不到动态 `ANTIGRAVITY_SIDECAR_WEB_PORT`**。
  - 因此 Sidecar 启动时必须在固定共享目录 `~/.gemini/antigravity/plugin_data/agy-superagent/runtime.json`（权限 `0600`）原子写入 `{ pid, port, secret, updatedAt }`；Hook 携带 `X-Superagent-Secret` 请求 `http://127.0.0.1:<port>/internal/...`，不可达时降级追加 `hook_events.jsonl`。
- **官方 `ConversationService`（Connect HTTP+JSON）**：
  - `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/{CreateConversation,ListConversations,GetConversation,UpdateConversation,DeleteConversation}`
  - 必需 Headers：`Content-Type: application/json`、`Connect-Protocol-Version: 1`、`x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`。
- **官方 `agentapi` CLI（必须异步 `execFile` 调用）**：
  - `"$ANTIGRAVITY_AGENTAPI_EXE" agentapi new-conversation [--model=...] [--title=...] [--profile=...] <prompt>`
  - `"$ANTIGRAVITY_AGENTAPI_EXE" agentapi send-message [--title=...] <recipient_id> <content>`
  - `"$ANTIGRAVITY_AGENTAPI_EXE" agentapi get-conversation-metadata <conversation_id>`
- **官方 Transcript 与完成判定**：
  - 路径：`~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`（按 `byteOffset` 增量追尾；若 `truncated_fields` 含 `content`，按 `step_index` 懒回读 `transcript_full.jsonl` 对应单行）。
  - 仅当 `conversationId === ticket.conversationId`（排除子 Agent 会话）且 `Stop` 事件 `fullyIdle === true && terminationReason === "NO_TOOL_CALL"` 时判定本轮真正完成。
- **Sidecar UI 跳转**：关闭侧边栏后 Sidecar iframe 仍保持存活，可通过 SSE + `window.sidecar.ui.toggleConversation(conversationId)` 实现 `<5ms` 跳转至指定桌面会话。

### B. `lark-cli` 事件与消息通道契约
- **可执行路径显式解析**：macOS Dock 启动的 `Antigravity Helper` 默认 `PATH` 不含 Homebrew，必须按 `LARK_CLI_BIN` → 配置项 → `PATH` → `/opt/homebrew/bin/lark-cli` → `/usr/local/bin/lark-cli` → `~/.local/bin/lark-cli` 顺序定位绝对路径。
- **零配置白名单预填**：通过异步调用 `lark-cli auth status` 检测 `identities.bot.status === "ready"`，并提取 `identities.user.openId` 作为默认候选 Owner 供用户一键确认。
- **事件监听（双子进程，共享本地 UDS Bus Daemon）**：
  - `lark-cli event consume im.message.receive_v1 --as bot`
  - `lark-cli event consume card.action.trigger --as bot`
  - **就绪握手**：等待 stderr 出现 `[event] ready event_key=<key>`，禁止用 `sleep` 或 `--quiet`。
  - **stdin 保活与优雅停机**：无界运行必须保持 `child.stdin` 打开；退出时关闭 `stdin` 或发 `SIGTERM`，**严禁 `kill -9`**。
- **消息、卡片原地刷新与免弹窗附件落盘**：
  - 消息去重用 `message_id`（`om_xxx`），卡片回调去重用 `event_id`。
  - 非 `interactive` 消息的 `.content` 已由 `convertlib` 预渲染为可读文本，**严禁对其盲目 `JSON.parse`**。
  - **卡片原地更新**：统一调用 `lark-cli im messages patch --message-id <om_xxx> --data '{"content":"..."}' --as bot`（14 天内不限次数，单卡 `<= 30 KB`，Card 2.0 无需 `open_ids`），无需依赖回调 `token`。
  - **免弹窗附件落盘**：严禁存往 `/tmp`（会触发 Antigravity 非工作区读取弹窗卡死会话）。必须将下载子进程 `cwd` 设为目标会话免弹窗目录 `~/.gemini/antigravity/brain/<conversation_id>/inbox/`（新建带附件会话先空 `prompt` 调 `CreateConversation` 拿 ID，再落盘，再 `send-message`），配合 `--output ./<safeName>` 下载后交由 `read_file` 原生读取。

## 3. 文档与代码演进规则

- 优先采用原子 `state.json` + 追加 `audit.jsonl` 做轻量持久化（零实验性 SQLite 警告、肉眼可查），Phase 1 不提前引入多通道空抽象层。
- 任何涉及领域概念增删或外部通道契约变更的改动，必须同步更新 `docs/00-rfc-architecture.md`。
- 提交或发布前执行隐私正则扫描，确保零本地路径与个人凭据残留。
