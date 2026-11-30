# RFC-0001: `agy-superagent` — Antigravity 2.0 原生 Personal Super-Agent 架构设计

- **状态**：Approved（`v0.2` 评审修订定稿，待进入 M0/Phase 1 实现）
- **版本**：`v0.2-rfc`
- **日期**：2026-11-30
- **关联文档**：[竞品与前沿范式深度拆解](./01-competitor-analysis.md) · [开发规范与契约速查](../AGENTS.md)

> **v0.2 修订摘要**：根据工程评审与本机实测（`Antigravity Helper` Node v24.22.0 + `lark-cli` v1.0.93），已完成 9 项关键架构修正并锁定全部默认产品决策：① 飞书卡片原地更新改为 `im messages patch`（解除无按钮回调 `token` 无法刷新的死结）；② 附件改为以目标会话 `brain/<convId>/inbox/` 为 `cwd` 落盘（规避 `/tmp` 触发非工作区权限弹窗挂死）；③ 新增 `runtime.json` (`0600`) + `X-Superagent-Secret` 解决 Hook 端口发现与本地鉴权；④ 补齐 macOS GUI `PATH` 下 `lark-cli` 绝对路径探测；⑤ 严格校验顶层 `conversationId` 与 `Stop.fullyIdle === true` 杜绝子 Agent / 后台任务“假完成”；⑥ 全异步非阻塞 `execFile` 池 + `transcript.jsonl` 按 `byteOffset` 增量追尾；⑦ 利用 `lark-cli auth status` 自动识别本人 `open_id` 一键预填白名单；⑧ YAGNI 瘦身（用原子 `state.json` + `audit.jsonl` 替代 5 表 SQLite、合并 `PROFILE.md`、侧边栏压缩为单屏主视图 + 设置抽屉）。

---

## 1. 背景、定位与设计哲学

### 1.1 我们要解决的真实问题

2026 年下半年，AI Agent 的瓶颈已经从“单次对话够不够聪明”转移到了 **人类注意力瓶颈（Human Attention Bottleneck）** 与 **多端割裂**：

1. **多会话监控过载**：开发者在 Antigravity 桌面端同时开 3–8 个并行会话和子 Agent，人脑根本盯不过来谁完成了、谁报错了、谁在等决策。
2. **离开桌面即失联**：手机端目前要么使用官方 Remote Control（仅限 Google 自家 Web 页面，不接入飞书/IM、无群聊、无工作流触发），要么使用社区的 CDP 劫持 / 外挂 `agy` CLI 桥接工具（要么脆弱，要么与桌面 Antigravity 2.0 真实会话完全割裂）。
3. **缺少常驻的“个人大总管”层**：Grok Bot、OpenAI Dots（+ Codex）与 DeepSeek Superagent 已经证明了下一代形态——你需要一个 **常驻后台、记得你的项目与习惯、能主动分诊并委派并行 Worker、平时保持安静只在关键节点打扰你** 的 Personal Super-Agent。

### 1.2 产品定位

**`agy-superagent` 是一个直接寄生在 Google Antigravity 2.0 内的原生官方插件（Zero Host Patch / Zero CDP / Zero 外部 `agy` CLI 依赖）**：

- **对你而言**：手机飞书里只有一个专属个人超级智能体（你的 Router / Dot）。你可以直接用文字、语音、截图交代任何事，也可以一键接管/续聊电脑上 Antigravity 桌面 App 里正在跑的真实会话。
- **对 Antigravity 而言**：它把 Antigravity 2.0 原本强大的本地执行能力（文件系统、终端、浏览器、MCP、Skills、多会话、Artifacts）升级为一个 **Router + Worker 分层、注意力优先、跨会话持久化记忆** 的个人自治系统。

### 1.3 五条设计铁律

借鉴 DeepSeek `dsh-superagent-prototype` 的核心哲学并面向个人场景演进：

1. **注意力守恒（Attention-First）**：每条飞书通知、每个面板卡片、每个配置项都在消耗人类注意力。**确认一次 → 执行期间保持安静（或节流原地 `patch` 单张状态卡） → 仅在交付就绪、需要决策或受阻失败时发声。**
2. **桌面与手机同一真理源（Single Source of Truth）**：所有重任务都是真实的 Antigravity 2.0 Conversation，不做两套平行黑盒会话。手机发出的任务回到电脑立刻能看到完整轨迹与文件改动；电脑开了一半的会话出门在手机上无缝接着聊。
3. **零基础设施门槛（Zero-Infra Local-First）**：优先复用本机已配置好的 `lark-cli` 长连接事件流与消息接口，自动探测本人 `open_id` 预填白名单，零公网 IP、零 ngrok、零 Docker、零独立数据库服务。
4. **按影响边界停步与渐进自治（Stop by Impact & Graduated Autonomy）**：默认 `off` 安全起步；清晰区分“本人 P2P 指令”、“桌面接力”与“主动规则触发”，绝不越权执行破坏性或对外发声操作。
5. **极简概念与原生集成**：不重复造轮子（不自建独立 IDE WebUI、不提前造空抽象层），全面复用 Antigravity 内置 Browser Subagent、Skills、MCP、Artifacts 与 `read_file` 多模态能力。

---

## 2. 核心领域模型与状态机

全系统严格围绕 **9 个核心领域概念** 建模（继承并适配自 DeepSeek Superagent 的领域模型，新增面向个人多端场景的 **Desktop Session Attach** 与轻量 **`PROFILE.md` / Routine**）：

```mermaid
flowchart LR
  subgraph Ingress["外部事件与入口"]
    Lark["LarkCli Source<br/>(im.message / card.action)"]
    Cron["Routine Source<br/>(定时巡检 / 规则触发)"]
    Hook["Antigravity Hooks<br/>(runtime.json + Secret IPC)"]
  end

  subgraph ControlPlane["Super-Agent 控制面 (Sidecar Engine)"]
    Trig["Trigger<br/>(幂等事件单元)"]
    Policy["Admission & Policy<br/>(P2P Owner 白名单 / off·observe·auto)"]
    Router["Router / Concierge<br/>(分诊 · PROFILE.md · 路由)"]
    Ticket["Ticket<br/>(托管任务 / 挂载桌面会话)"]
    Inbox["Attention Inbox<br/>(高信号待办与决策)"]
    Outbox["Channel Outbox<br/>(im messages patch · 防刷屏)"]
  end

  subgraph Execution["Antigravity 2.0 原生执行面"]
    NewConv["Managed Worker<br/>(新建隔离 Conversation)"]
    DeskConv["Attached Desktop Session<br/>(接管桌面已有 Conversation)"]
  end

  Lark --> Trig
  Cron --> Trig
  Trig --> Policy
  Policy -->|允许/命中订阅| Router
  Policy -->|拒绝/observe仅记录| Audit[("audit.jsonl")]
  Router -->|创建或路由| Ticket
  Ticket -->|Managed| NewConv
  Ticket -->|Attached| DeskConv
  Hook -->|顶层 + fullyIdle 校验| Ticket
  NewConv & DeskConv -->|Incremental Transcript + Artifacts| Ticket
  Ticket -->|需决策/就绪/失败| Inbox
  Inbox --> Outbox
  Outbox -->|飞书卡片创建/原地patch/回复| Lark
```

### 2.1 领域概念表

| 概念 | 定义 | 关键不变量 / 规则 |
| :--- | :--- | :--- |
| **`Source`** | 外部事件流（Phase 1：`LarkCliSource`；Phase 2：`RoutineSource`、`LarkSdkSource`；Phase 3：`TelegramSource` / `DiscordSource`） | 持有自身连接生命周期与消费游标；丢弃 Bot 自身消息与非监听事件；负责将原始事件翻译为标准 `Trigger` |
| **`Trigger`** | 不可变的标准化输入事件（消息、卡片点击、定时信号） | 携带全局幂等键（飞书消息为 `message_id`，卡片回调为 `event_id`），重启后绝不重复创建任务 |
| **`Thread`** | 同一上下文对话线（飞书 P2P 默认活跃槽位，或回复某张特定卡片的 `reply_to` 消息链） | 回复某张卡片确定性路由至该卡绑定的 `Ticket`；P2P 直接发言默认发给当前活跃挂载 `Ticket`（未挂载则按默认项目新建 `Managed` Ticket） |
| **`Policy`** | 准入与自治边界策略（`allowedOpenIds`、Phase 1 仅限 `chat_type === "p2p"`、自治档位 `off` / `observe` / `auto`） | **先于模型调用执行确定性校验**；非白名单用户永远不会触达任何 LLM 或工具 |
| **`Router`** | 个人大总管分诊器（Phase 1 确定性命令路由；Phase 2 轻量 Flash 意图分诊） | **Router 本身不直接改代码**。负责处理 `/sessions`、`/attach`、`/detach`、`/new`、`/status`、`/cancel`，以及默认会话路由 |
| **`Ticket`** | 一等工作项，统一抽象两类会话：<br>• `kind: "managed"`（由 Super-Agent 新建的会话）<br>• `kind: "attached"`（挂载接力的桌面已有会话） | 每个 `Ticket` 1:1 映射一个真实 `conversationId`、一个 `projectId`、状态卡片 `statusCardMessageId` 以及当前阶段 `stage` |
| **`Assignment` / `Executor`** | 将 `Ticket` 投递到 Antigravity 2.0 执行面的运行时绑定 | 全异步调用 `ConversationService` / `agentapi`、监听 `Hooks` + 增量 `transcript.jsonl`、控制并发托管 Worker 上限（默认 `maxWorkers = 3`） |
| **`Attention` & `Report`** | 高信号输出原语：<br>• `Attention`：结构化待决策问题或审批请求<br>• `Report`：交付结论（`ready` / `waiting` / `blocked` / `failed` + Artifacts 列表） | 同一 Ticket 同一时刻最多挂起一个未决 `Attention`；仅当顶层会话 `fullyIdle === true` 完结时才生成 `ready` Report |
| **`Channel` / `Outbox`** | 出站投递与节流原地刷新器 | 过程进度通过 `im messages patch` 节流原地刷新 `statusCardMessageId`（最小间隔 `2.5s`），绝不刷屏、无需依赖回调 `token` |

### 2.2 Ticket 生命周期状态机（按人类介入紧迫度判定）

面板与飞书 `/status` 永远把 `person/*` 排在最前面；健康执行中的任务不抢占人类注意力：

| 优先级 | Stage | 触发条件 | 面板与飞书徽章 | 飞书通知策略 |
| :---: | :--- | :--- | :--- | :--- |
| 1 | `person/delivery` | 向 Antigravity 投递消息失败（自动 2s→4s→…→60s 重试中） | 投递异常 | 连续失败 3 次后推告警卡 |
| 2 | `person/attention` | 存在未决 `Attention`（`ask_question` 选择题 / 远程审批 / 人工接管） | 等待你决策 | **立即推送新互动决策卡** |
| 3 | `person/blocked` | 顶层会话报错终止（`ERROR`）或明确受阻，且之后尚无人类新消息 | 受阻 / 失败 | **立即推送告警卡** |
| 4 | `person/review` | 顶层会话 `fullyIdle === true && NO_TOOL_CALL`，最终回复与产物已就绪 | 待验收 | **立即推送最终交付卡**（同时将原接单状态卡 `patch` 为已完成） |
| 5 | `working/queued` | 托管 Worker 并发槽位已满，排队等待槽位 | 排队中 | 静默（仅在接单卡显示队列位置） |
| 6 | `working/running` | 顶层会话运行中，或 `Stop.fullyIdle === false`（子 Agent / 后台命令仍在跑） | 执行中 | 静默（低频节流 `patch` 接单卡副标题） |
| 7 | `idle` | 本轮已交付且无未决问题，等待后续追问唤醒 | 空闲 | 静默 |
| 8 | `closed` | 用户解绑/归档该 Ticket（桌面原会话完整保留在 Antigravity 中） | 已归档 | 静默 |

---

## 3. 系统总体架构

`agy-superagent` 以标准 Antigravity 2.0 Plugin 形态运行，全部绑定本地回环（`127.0.0.1`），**无任何公网入站监听端口**：

```mermaid
flowchart TB
  subgraph FeishuCloud["飞书 / Lark 开放平台 (Outbound WS)"]
    FeishuApp["飞书移动端 / 桌面端"]
  end

  subgraph LocalLark["本机 lark-cli 运行时 (显式路径探测)"]
    LarkBus["lark-cli Local UDS Bus Daemon"]
    SubMsg["subprocess:<br/>lark-cli event consume im.message.receive_v1 --as bot"]
    SubCard["subprocess:<br/>lark-cli event consume card.action.trigger --as bot"]
    CmdAsync["Async execFile Pool (concurrency=2):<br/>+messages-send / +messages-reply / im messages patch<br/>+messages-resources-download / auth status"]
  end

  subgraph Plugin["Antigravity 2.0 Native Plugin (agy-superagent)"]
    Hooks["hooks.json<br/>(SessionStart / PreInvocation / PostToolUse / Stop / Opt-in PreToolUse)"]
    SharedIPC[("plugin_data/agy-superagent/<br/>runtime.json (0600: pid, port, secret)<br/>hook_events.jsonl")]
    subgraph Sidecar["Sidecar Node.js Process (Antigravity Helper, 127.0.0.1)"]
      LarkMod["channels/lark-cli.mjs<br/>+ lark-cards.mjs (Card 2.0)"]
      Engine["core/engine.mjs<br/>(Policy · Router · TicketMgr · Outbox)"]
      Store[("state.json (atomic 0600)<br/>audit.jsonl (append, rotated)<br/>PROFILE.md")]
      Exec["executors/antigravity-app.mjs<br/>(ConversationService + async agentapi + OffsetTailer)"]
      UI["public/ (Single-Screen Inbox+Sessions<br/>+ Settings Drawer + SSE Jump)"]
    end
  end

  subgraph AGY["Antigravity 2.0 Desktop App & Language Server"]
    LS["Language Server<br/>(product.v1.ConversationService)"]
    AgentAPI["agentapi binary<br/>(async execFile)"]
    Brain["~/.gemini/antigravity/brain/<convId>/<br/>transcript.jsonl + artifacts/ + inbox/"]
    HostUI["Antigravity Chat Canvas<br/>(window.sidecar.ui.toggleConversation)"]
  end

  FeishuApp <-->|WSS 长连接| LarkBus
  LarkBus --> SubMsg & SubCard
  SubMsg & SubCard -->|NDJSON stdout| LarkMod
  LarkMod -->|async execFile| CmdAsync
  CmdAsync --> FeishuApp

  LarkMod <--> Engine
  Engine <--> Store
  Engine <--> Exec
  Engine <--> UI
  Sidecar -->|原子写入| SharedIPC
  Hooks -->|读 runtime.json + X-Superagent-Secret| Sidecar
  Hooks -.->|不可达时降级追加| SharedIPC

  Exec -->|HTTP+JSON| LS
  Exec -->|async execFile| AgentAPI
  Exec -->|byteOffset tail + inbox stage| Brain
  UI -->|sidecar_sdk| HostUI
```

---

## 4. 飞书通道详细契约（`channels/lark-cli.mjs`）

**Phase 1 直接聚焦做透本机已认证的 `lark-cli`（已实测 v1.0.93 且 `identities.bot.status === "ready"`）**，不提前引入空的抽象包装文件；待 Phase 2 引入 `@larksuiteoapi/node-sdk` 时再按完全一致的模块方法签名平替扩展。

### 4.1 可执行路径探测与「真·零配置」Owner 发现

1. **macOS GUI 环境路径探测**：
   - 从 Dock 启动的 `Antigravity Helper` 进程默认 `PATH` 常不含 `/opt/homebrew/bin`。启动时按以下顺序定位 `lark-cli` 绝对路径：
     `process.env.LARK_CLI_BIN` → `state.json` 自定义路径 → `PATH` 查找 → `/opt/homebrew/bin/lark-cli` → `/usr/local/bin/lark-cli` → `~/.local/bin/lark-cli`。
2. **自动发现 Bot 状态与默认 Owner `open_id`**：
   - 启动时异步执行 `lark-cli auth status`，解析 JSON：
     - 校验 `identities.bot.available === true`；
     - 若 `state.json` 的 `allowedOpenIds` 为空且 `identities.user?.openId` 存在，则在面板顶部提示「检测到当前登录飞书账号 `<userName> (<openId>)` — [一键设为唯一 Owner 并启动]」，彻底免去手动查抄 `open_id`。

### 4.2 双消费子进程生命周期契约

1. **双消费者并行（共享单个本地 UDS Bus Daemon）**：
   - 进程 1：`<larkCliBin> event consume im.message.receive_v1 --as bot`
   - 进程 2：`<larkCliBin> event consume card.action.trigger --as bot`
2. **严格 Ready Marker 握手（禁止 `sleep` / `--quiet`）**：
   - 逐行监听 `stderr`，读到 `[event] ready event_key=<key>` 后才标记该流 `READY`。
3. **无界运行防 stdin EOF 陷阱**：
   - 必须以 `stdio: ['pipe', 'pipe', 'pipe']` 启动并**保持 `child.stdin` 打开**（未设置 `--max-events` 时关闭 `stdin` 会触发 `lark-cli` 立即退出）。
4. **单实例 PID 锁与优雅停机（严禁 `kill -9`）**：
   - `card.action.trigger` 具有 `single_consumer: true` 约束。Sidecar 启动时检查 `runtime.json` 中上一次残留的子进程 PID 并发送 `SIGTERM` 等待清理；自身收到 `SIGTERM` / `SIGINT` / `exit` 时先关闭 `child.stdin` 并发送 `SIGTERM`，绝不使用 `SIGKILL` 防止服务端订阅泄漏。
5. **全异步命令池（禁止 `execFileSync`）**：
   - 所有发送、编辑、下载操作统一经由 `runLarkCliAsync(args, { cwd, timeoutMs })` 异步队列（并发上限 `2`）执行，保证即使上传/下载大文件也绝不阻塞 Sidecar 主事件循环与 SSE。

### 4.3 消息解析、原地刷卡与免弹窗附件契约

- **幂等去重**：
  - `im.message.receive_v1` 严格以 **`message_id`（`om_xxx`）** 去重；`card.action.trigger` 以 **`event_id`** 去重（滑动保留最近 1,000 条 ID 于 `state.json`）。
- **`.content` 预渲染陷阱防护**：
  - `lark-cli` 已通过 `convertlib` 预渲染非卡片消息：`text` / `post` / `image` / `file` / `audio` 的 `.content` 已是可读文本，**严禁对其盲目 `JSON.parse`**；仅 `message_type === "interactive"` 为原始 JSON 字符串。
- **卡片构造与原地更新（`im messages patch`）**：
  - 统一采用 **飞书 Card 2.0 Schema**（`"schema": "2.0"`），无需填写 Card 1.0 的 `open_ids`。
  - **主动状态原地刷新**：统一调用：
    ```bash
    lark-cli im messages patch \
      --message-id <om_xxx> \
      --data '{"content":"<escaped_card_v2_json>"}' \
      --as bot
    ```
    支持 14 天内不限次数更新（单卡 `<= 30 KB`），无需等待用户先点按钮生成回调 `token`；仅当消息超过 14 天或被撤回时降级为 `+messages-reply --reply-in-thread`。
- **多媒体附件（图片 / PDF / 代码 / 语音条）免弹窗直通**：
  - **严禁落盘至 `/tmp`**（会触发 Antigravity 的 Non-Workspace File Access `ask` 桌面权限弹窗，导致远程无人值守时直接挂死！）。
  - **免弹窗落盘流程**：
    1. 若当前为新建会话，先调用 `ConversationService/CreateConversation`（不传 `prompt`，创建空 Idle 会话拿到 `conversationId`）；若为已有会话则直接使用其 `conversationId`。
    2. 创建该会话专属免弹窗收件箱目录 `~/.gemini/antigravity/brain/<conversationId>/inbox/`（权限 `0700`）。
    3. 以 **`cwd: inboxDir`** 异步调用：
       ```bash
       lark-cli im +messages-resources-download \
         --message-id <om_xxx> --file-key <key> --type <image|file> \
         --output ./<safe_filename> --as bot
       ```
       （既满足 `lark-cli` 仅允许写入当前工作目录的沙盒规则，又落在 Antigravity 该会话天然免弹窗的 `brain/<conversationId>/` 目录内！）
    4. 将文件绝对路径拼入消息通过 `agentapi send-message` 投递给该会话，Agent 直接用内置 `read_file` 原生读取图片、PDF 或音频语音条（零 Whisper 依赖）。

---

## 5. Antigravity 2.0 原生执行层契约（`executors/antigravity-app.mjs`）

### 5.1 统一支持两类核心交互模式

#### 模式 A：新建托管任务（`Managed Worker Ticket`）
1. 用户在飞书发 `/new [proj] <任务>`，或在未挂载任何会话时于 P2P 直接发送任务描述。
2. Router 解析目标 `projectId`（匹配 `PROFILE.md` 中的项目别名，未命中则取默认项目）与模型档位（默认继承或 `pro`）。
3. 调用 `ConversationService/CreateConversation`（无附件时直接带 `prompt`；有附件时按 4.3 节先建空会话落盘附件再 `send-message`），打上 `tags: ["agy-superagent", "ticket:<id>"]`。
4. 立即在飞书回复一张精简的 Card 2.0 **「已接单状态卡」**（记录其 `statusCardMessageId`，提供 **[停止提醒/解绑]** 按钮），并自动将该新 Ticket 设为当前 P2P 默认活跃会话。

#### 模式 B：一键接管/续聊桌面已有会话（`Attached Desktop Session`）
1. 用户在飞书发送 `/sessions`（或点击欢迎卡上的 **[桌面会话列表]** 按钮）。
2. Sidecar 调用 `ConversationService/ListConversations`（`pageSize: 15, includeArchived: false`）结合 Hook 活跃态，回传一张互动选择卡，列出桌面最近会话（标题、项目、运行中/空闲、子 Agent 数，每行带 **[挂载续聊]** 按钮；同时标注序号支持纯文本 `/attach 1` 兜底）。
3. 点击 **[挂载续聊]** 或发 `/attach <序号>`：
   - 创建或激活对应 `conversationId` 的 `kind: "attached"` Ticket，设为当前 P2P 默认活跃会话；
   - 回传该会话最近一轮结论摘要（增量尾部读取）。
4. 后续用户在飞书直接发消息，即通过异步 `execFile` 调用：
   ```bash
   "$ANTIGRAVITY_AGENTAPI_EXE" agentapi send-message \
     --title="Feishu message" "<conversation_id>" "<message>"
   ```
   桌面 Antigravity App 与手机飞书 100% 共享同一真实上下文。

### 5.2 Hook ↔ Sidecar 安全握手与「防假完成」三信号融合

1. **共享端点发现与本地鉴权（`runtime.json`）**：
   - Sidecar 启动监听 `127.0.0.1:<port>` 后，生成 256-bit 随机 `secret`，原子写入 `~/.gemini/antigravity/plugin_data/agy-superagent/runtime.json`（权限 `0600`）：
     ```json
     { "pid": 12345, "port": 58123, "secret": "<hex>", "updatedAt": 1796030000000 }
     ```
   - `hooks/record-lifecycle.mjs`（挂载 `SessionStart` / `PreInvocation` / `PostToolUse` / `Stop`，**常规不挂 `PreToolUse`**）读取 `runtime.json`，带请求头 `X-Superagent-Secret: <secret>` 向 `http://127.0.0.1:<port>/internal/hook` 发送事件（超时 `300ms`）；若 Sidecar 正在重启不可达，则降级追加写入 `hook_events.jsonl`（`<15ms` 退出，绝不卡顿主流程）。
2. **严格过滤子 Agent 与未完结后台任务（杜绝假完成）**：
   - **顶层匹配**：收到 Hook 事件时，若 `event.conversationId` 不属于任何活跃 `Ticket.conversationId`（例如它是某个会话内部派生的 `research`/`browser` 子 Agent），仅将其作为父会话的实时活动副标题（如 `"子 Agent 正在检索文档…"`）节流刷新状态卡，**绝不触发完成交付**。
   - **`fullyIdle` 门禁**：顶层会话触发 `Stop` Hook 时：
     - 若 `fullyIdle === false`（说明仍有后台 shell 任务或异步子 Agent 在跑，等待后续唤醒）：保持 `working/running`，状态卡副标题更新为 `"后台任务运行中，等待汇总…"`；
     - 仅当 **`fullyIdle === true && terminationReason === "NO_TOOL_CALL"`** 时，才进入最终交付抽取流程！
     - 若 `terminationReason === "ERROR"`，立即转入 `person/blocked` 并推送报错卡片。
3. **按 `byteOffset` 增量读取 `transcript.jsonl` + 产物扫描**：
   - 每个被追踪的 `conversationId` 维护 `{ byteOffset, lastDeliveredStepIndex }`：每次仅打开文件从 `byteOffset` 读取新增字节（若文件被截断变小则归零重扫）。
   - 提取最新 `type === "PLANNER_RESPONSE" && status === "DONE"` 的记录；若 `truncated_fields` 含 `"content"`，按 `step_index` 单点回读 `transcript_full.jsonl` 获取完整正文。
   - 若最新一步停在 `ask_question` 工具调用，自动提取问题与选项构造 **飞书互动单选/多选卡片**，转入 `person/attention`，用户点选后直接把答案 `send-message` 回传给会话。
   - 扫描本轮新增于 `brain/<conversationId>/` 下的 Markdown 报告与图片（`.png`/`.jpg`/`.webp`），随最终交付卡一并上传/附带。
4. **5s 轻量保底对账（Reconciler）**：
   - 仅对活跃绑定中的 `Ticket` 调用 `ConversationService/GetConversation` 核对 `runState`，防止极端情况下漏收 `Stop` 事件。

### 5.3 长回复防刷屏策略

- 回复正文 `<= 3500` 字：直接渲染为飞书 Card 2.0 Markdown 交付卡（底部带 **[在桌面打开]** **[解绑归档]** 按钮）。
- 回复正文 `> 3500` 字：交付卡展示核心前导段落，完整内容保存为 `.md` 文件通过 `lark-cli im +messages-send --file` 随卡发出。

---

## 6. Personal Agent 灵魂层：Router、档案、安全分级与主动巡检

### 6.1 两层 Router 分诊架构

- **Phase 1（确定性零延迟路由 — 默认锁定策略）**：
  1. **显式斜杠命令**：
     - `/sessions`：列出桌面最近会话卡片；
     - `/attach <序号|id>`：绑定指定会话为当前 P2P 默认活跃会话；
     - `/detach`：解除当前默认绑定；
     - `/new [项目别名] <任务>`：强制在指定（或默认）项目新建一个 `Managed` 会话并切换绑定；
     - `/status`：查看当前待决策项与活跃 Ticket；
     - `/cancel [id]`：解除绑定/停止通知；
     - `/help`：显示简洁指令速查卡。
  2. **引用/话题回复路由**：在飞书中直接「回复」任意一张历史任务卡片（`reply_to` 命中该 Ticket 的卡片 ID），消息 **100% 确定性发往该卡片对应的会话**（哪怕当前默认挂载的是另一个会话）。
  3. **P2P 主窗口直发默认策略（已按默认拍板）**：
     - 若当前存在活跃挂载会话（`activeTicketId`），直接续聊该会话；
     - 若当前无活跃挂载会话，自动在默认项目新建一个 `Managed Worker` 会话并绑定为活跃会话。
- **Phase 2（Smart LLM Router 增强）**：
  - 可选开启轻量 `flash` 分诊：在未手动锁死会话时，自动结合 `PROFILE.md` 识别“这句话是在问新项目的事还是接着聊刚才的事”，自动切换或新建 Worker。

### 6.2 单文件个人档案（`PROFILE.md`）

摒弃分散的 4 个配置文件，统一收敛为单个纯文本可读可改的 `~/.gemini/antigravity/plugin_data/agy-superagent/PROFILE.md`：
- **Owner 偏好与通知静默窗口**（如深夜免打扰时段仅入面板 Inbox 不推飞书）；
- **项目别名表**（如 `pet -> <projectId>`, `superagent -> <projectId>`，支持从 `ListConversations` 自动发现填充）；
- **个人自然语言守则（Custom Rules）** 与跨会话沉淀摘要。

### 6.3 自治分级、定时 Routines 与可选远程审批（Phase 2）

- **`off`（Phase 1 默认） / `observe` / `auto`**：严格管控定时巡检与群聊自动介入；`observe` 先只记审计日志供校准，确认可靠后再切 `auto`。
- **Proactive Routines**：轻量 Cron 触发器编排本机已有 Skills（早报、PR/CI 监控、长跑任务看门狗）。
- **Opt-in `PreToolUse` 高危审批**：仅在显式开启 AFK 模式且命中绑定会话高危命令时触发，通过 `runtime.json` 同步等待飞书审批卡点击（上限 `115s`，超时一律安全降级返回 `{"decision": "ask"}`）。

---

## 7. Antigravity Sidecar 面板 UI 设计（窄栏友好的极简双层视图）

针对 Antigravity Aux Pane 常见宽度（`280px–360px`），取消拥挤的 4-Tab 顶栏，压缩为 **「单屏主视图 + 滑出式设置抽屉」**：

1. **主视图（Inbox + Active/Desktop Sessions 一屏直看）**：
   - **顶栏**：通道在线状态胶囊（`Feishu Ready` / 异常提示）+ 当前活跃会话指示 + 右上角 `⚙️` 设置按钮。
   - **置顶区 — Attention Inbox（有待办时才出现，平时 0 高度）**：高亮列出待回答问题、报错阻塞、待验收结果，支持一键 **[聚焦桌面会话]**（`<5ms` `toggleConversation`）或 **[已读归档]**。
   - **列表区 — 飞书同步会话 & 桌面近期会话**：展示当前哪些会话已挂载飞书（带 `📱 活跃绑定` 标记），桌面其他会话右侧提供一键 **[绑定飞书]** 开关与 **[跳转]** 按钮。
2. **设置与自检抽屉（Settings & Diagnostics Drawer）**：
   - **零配置 Owner 确认框**：自动展示 `lark-cli auth status` 检测到的 Bot 状态与本人 `open_id` 一键确认按钮；
   - **一键端到端自检**：点击 **[发送飞书自检卡]** 验证发消息 + 点按钮回调闭环（若未开启后台回调开关，给出明确三步开启指引，并自动启用纯文本指令兜底）；
   - **默认项目选择** 与 **`PROFILE.md` 快捷编辑框**。

---

## 8. 精简后的仓库目录结构与存储契约

砍掉过度设计后，Phase 1 目录干净紧凑、零原生编译依赖、零实验性 SQLite 警告：

```text
agy-superagent/
├── plugin.json                      # Antigravity 原生插件清单
├── hooks.json                       # 根目录生命周期 Hooks（SessionStart/PreInvocation/PostToolUse/Stop）
├── hooks/
│   └── record-lifecycle.mjs         # <15ms 零依赖：读 runtime.json 带 Secret 上报，失败降级写 jsonl
├── sidecars/
│   └── superagent/
│       ├── sidecar.json             # AUX_PANE Sidecar 声明（title: "SuperAgent"）
│       ├── package.json             # 原生 ESM，零第三方 npm 依赖
│       ├── main.mjs                 # 入口：写 runtime.json、托管 HTTP/SSE、拉起 Engine 与优雅退出
│       ├── core/
│       │   ├── store.mjs            # 原子 state.json (0600) + 轮转 audit.jsonl + PROFILE.md 读写
│       │   ├── router.mjs           # 斜杠命令、引用回复直连、P2P 默认活跃会话路由
│       │   └── engine.mjs           # Ticket 状态机、防假完成门禁、节流 Outbox 编排
│       ├── channels/
│       │   ├── lark-cli.mjs         # 路径探测、auth status 自发现、双事件流守护、异步命令池
│       │   └── lark-cards.mjs       # 飞书 Card 2.0 模板（接单卡/会话列表卡/决策卡/交付卡/自检卡）
│       ├── executors/
│       │   ├── antigravity-app.mjs  # ConversationService + 异步 agentapi + 免弹窗附件落盘
│       │   └── transcript.mjs       # byteOffset 增量解析 + truncated_fields 回读 + 产物扫描
│       └── public/                  # 极简窄栏自适应前端（Inbox+Sessions 单屏 + 设置抽屉）
│           ├── index.html
│           ├── styles.css
│           └── app.js
├── skills/
│   └── superagent-setup/
│       └── SKILL.md                 # 交互式配置与飞书回调排障向导
├── docs/
│   ├── 00-rfc-architecture.md
│   └── 01-competitor-analysis.md
├── test/
│   └── smoke.mjs                    # 契约单测与模拟端到端冒烟测试
├── AGENTS.md
├── README.md
└── LICENSE
```

### 8.1 `state.json` 数据结构（存于 `~/.gemini/antigravity/plugin_data/agy-superagent/state.json`，`0600`）

```json
{
  "version": 1,
  "config": {
    "enabled": true,
    "larkCliPath": "",
    "allowedOpenIds": [],
    "defaultProjectId": "",
    "defaultModel": "pro",
    "autonomyMode": "off",
    "maxWorkers": 3
  },
  "activeP2pTicketId": "",
  "dedupIds": [],
  "cardToTicket": {},
  "tickets": {}
}
```

---

## 9. 分阶段实施路线图

### Milestone 0：核心链路真机联调验证（Spike）
- [ ] 验证本机 `lark-cli` Bot 发送测试 Card 2.0、`im messages patch` 原地更新，以及 `im.message.receive_v1` / `card.action.trigger` 消费连通性。
- [ ] 验证 `ConversationService/CreateConversation` + `agentapi send-message` + `byteOffset` 增量读取 `transcript.jsonl` 闭环。

### Phase 1：MVP 完整落地（飞书 ↔ Antigravity 桌面原生双向接力 + Attention Panel）
- [ ] 插件清单与跨 `cwd` 安全 Hook（`plugin.json`、`hooks.json`、`hooks/record-lifecycle.mjs` + `runtime.json` Secret 握手）。
- [ ] `channels/lark-cli.mjs` + `lark-cards.mjs`：路径自动探测、Owner `open_id` 自动预填、双事件流守护、Card 2.0 接单/原地 `patch`/交付/提问卡、免弹窗附件直通 `brain/<convId>/inbox/`。
- [ ] `executors/antigravity-app.mjs` + `transcript.mjs`：Managed 新建与 Attached 桌面会话挂载、顶层 `fullyIdle` 完成门禁、长文自动转 `.md` 附件与产物回传。
- [ ] `core/{store,router,engine}.mjs`：`/sessions`、`/attach`、`/detach`、`/new`、`/status`、`/cancel`、卡片引用直连与 P2P 默认活跃会话续聊。
- [ ] Sidecar 单屏面板 + 设置自检抽屉 + `<5ms` `toggleConversation` 桌面跳转。
- [ ] 完整契约冒烟测试（`node test/smoke.mjs`）与本机启用实测。

### Phase 2：Personal Super-Agent 进阶与通用开源发布
- [ ] Smart Path Flash 分诊、`PROFILE.md` 上下文注入、`off/observe/auto` 定时 Routines、Opt-in `PreToolUse` 远程审批卡。
- [ ] 补齐 `@larksuiteoapi/node-sdk` 通用飞书适配器（免装 `lark-cli` 亦可填 App ID/Secret 直连），脱敏核查并正式开源至 `RZRZ-Q/agy-superagent`。

### Phase 3：多渠道与无头扩展
- [ ] Telegram / Discord 通道扩展、无头 CLI/SDK 执行器、与 `antigravity-pet` 悬浮窗状态联动。

---

## 10. 已锁定架构决策记录（ADR Summary）

| 编号 | 决策项 | 已锁定方案（`v0.2` 默认定稿） |
| :---: | :--- | :--- |
| **D1** | **飞书 P2P 主窗口默认路由** | 若当前已挂载活跃会话（`activeP2pTicketId`），直接续聊该会话；若未挂载，则按默认项目自动新建一个 `Managed Worker` 会话并绑定为活跃会话；**引用回复任意历史卡片始终 100% 路由至该卡片所属会话** |
| **D2** | **飞书接入与回退策略** | Phase 1 优先复用本机已就绪的 `lark-cli`（已验证 `bot: ready`），通过 `im messages patch` 原地刷卡；若飞书后台尚未打开 `card.action.trigger` 回调开关，所有卡片操作均同步支持纯文本 `/attach <序号>` 等指令无损兜底 |
| **D3** | **Phase 1 触发权限边界** | 严格限定**仅本人 Owner `open_id` 的 P2P 私聊（`chat_type === "p2p"`）**可触发，通过 `lark-cli auth status` 自动识别预填并经本人确认生效；群聊 `@机器人` 留至 Phase 2 |
| **D4** | **存储、UI 与开源节奏** | 采用零警告原子 `state.json` + `audit.jsonl`；侧边栏采用窄栏友好的「单屏主视图 + 设置抽屉」；Phase 1 先跑通本机 `lark-cli` 闭环自用打磨，Phase 2 补齐官方 SDK 通用适配器后公开至 `RZRZ-Q/agy-superagent` |
