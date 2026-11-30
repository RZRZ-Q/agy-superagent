# RFC-0001: `agy-superagent` — Antigravity 2.0 原生 Personal Super-Agent 架构设计

- **状态**：Draft（待评审）
- **版本**：`v0.1-rfc`
- **日期**：2026-11-30
- **关联文档**：[竞品与前沿范式深度拆解](./01-competitor-analysis.md)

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

1. **注意力守恒（Attention-First）**：每条飞书通知、每个面板卡片、每个配置项都在消耗人类注意力。**确认一次 → 执行期间保持安静（或原地更新单张状态卡） → 仅在交付就绪、需要决策或受阻失败时发声。**
2. **桌面与手机同一真理源（Single Source of Truth）**：所有重任务都是真实的 Antigravity 2.0 Conversation，不做两套平行黑盒会话。手机发出的任务回到电脑立刻能看到完整轨迹与文件改动；电脑开了一半的会话出门在手机上无缝接着聊。
3. **零基础设施门槛（Zero-Infra Local-First）**：优先复用本机已配置好的 `lark-cli` 长连接事件流与消息接口，零公网 IP、零 ngrok、零 Docker、零独立数据库服务；同时通过清晰的 `ChannelAdapter` 抽象保留飞书官方 SDK / Telegram / Discord 的平滑扩展能力。
4. **按影响边界停步与渐进自治（Stop by Impact & Graduated Autonomy）**：默认 `off` / `observe` 安全起步；清晰区分“显式指令”、“桌面接力”与“主动规则触发”，绝不越权执行破坏性或对外发声操作。
5. **极简概念与原生集成**：不重复造轮子（不自建独立 IDE WebUI、不重新实现浏览器沙盒），全面复用 Antigravity 内置 Browser Subagent、Skills、MCP、Artifacts 与 `read_file` 多模态能力。

---

## 2. 核心领域模型与状态机

为避免系统膨胀成难以维护的“脚本大杂烩”，全系统严格围绕 **9 个核心领域概念** 建模（继承并适配自 DeepSeek Superagent 的领域模型，新增面向个人多端场景的 **Desktop Session Attach** 与 **Memory/Routine** 抽象）：

```mermaid
flowchart LR
  subgraph Ingress["外部事件与入口"]
    Lark["LarkCli Source<br/>(im.message / card.action)"]
    Cron["Routine Source<br/>(定时巡检 / 规则触发)"]
    Hook["Antigravity Hooks<br/>(桌面实时事件)"]
  end

  subgraph ControlPlane["Super-Agent 控制面 (Sidecar Engine)"]
    Trig["Trigger<br/>(幂等事件单元)"]
    Policy["Admission & Policy<br/>(白名单 / off·observe·auto)"]
    Router["Router / Concierge<br/>(分诊 · 记忆 · 路由)"]
    Ticket["Ticket<br/>(托管任务 / 挂载桌面会话)"]
    Inbox["Attention Inbox<br/>(高信号待办与决策)"]
    Outbox["Channel Outbox<br/>(卡片原地更新 · 防刷屏)"]
  end

  subgraph Execution["Antigravity 2.0 原生执行面"]
    NewConv["Managed Worker<br/>(新建隔离 Conversation)"]
    DeskConv["Attached Desktop Session<br/>(接管桌面已有 Conversation)"]
  end

  Lark --> Trig
  Cron --> Trig
  Trig --> Policy
  Policy -->|允许/命中订阅| Router
  Policy -->|拒绝/observe仅记录| Audit[("Audit Log")]
  Router -->|创建或路由| Ticket
  Ticket -->|Managed| NewConv
  Ticket -->|Attached| DeskConv
  Hook --> Ticket
  NewConv & DeskConv -->|Transcript + Artifacts| Ticket
  Ticket -->|需决策/就绪/失败| Inbox
  Inbox --> Outbox
  Outbox -->|飞书卡片/回复| Lark
```

### 2.1 领域概念表

| 概念 | 定义 | 关键不变量 / 规则 |
| :--- | :--- | :--- |
| **`Source`** | 外部事件流适配器（Phase 1：`LarkCliSource`、`RoutineSource`；未来：`LarkSdkSource`、`GitHubSource`、`TelegramSource`） | 持有自身连接生命周期与消费游标；丢弃 Bot 自身消息与非监听事件；负责将原始事件翻译为标准 `Trigger` |
| **`Trigger`** | 不可变的标准化输入事件（消息、卡片点击、定时信号） | 携带全局幂等键（飞书消息为 `message_id`，卡片回调为 `event_id`），重启后绝不重复创建任务 |
| **`Thread`** | 同一上下文对话线（飞书 P2P 聊天 / 群话题 `thread_id` / 绑定卡片线程） | 一个 `Thread` 可绑定当前活跃的 `Ticket`（实现“直接回复卡片/话题即追问该任务”） |
| **`Policy`** | 准入与自治边界策略（白名单 `allowedOpenIds`、自治档位 `off` / `observe` / `auto`、项目映射规则、只读/写边界） | **先于模型调用执行确定性校验**；非白名单用户永远不会触达任何 LLM 或工具 |
| **`Router`** | 个人大总管分诊器（确定性命令路由 + 轻量 LLM 意图分诊） | **Router 本身不直接改代码**。它负责：① 处理快捷命令（`/sessions`、`/attach`、`/new`、`/status`）；② 结合 Personal Memory 判断某条自然语言该“直接轻答”、“路由到已有 Ticket”，还是“新开 Worker Ticket” |
| **`Ticket`** | 一等工作项，统一抽象两类会话：<br>• `kind: "managed"`（由 Router 派发的新 Worker 会话）<br>• `kind: "attached"`（挂载接力的桌面已有会话） | 每个 `Ticket` 1:1 映射一个真实 `conversationId`、一个 `projectId`、一组来源 `ChannelAddress` 订阅以及当前阶段 `stage` |
| **`Assignment` / `Executor`** | 将 `Ticket` 投递到 Antigravity 2.0 执行面的运行时绑定 | 负责调用 `ConversationService` / `agentapi`、监听 `Hooks` + `transcript.jsonl`、控制并发 Worker 上限（默认 `maxWorkers = 3`）与投递失败指数退避重试 |
| **`Attention` & `Report`** | 高信号输出原语：<br>• `Attention`：结构化需要人类拍板/回答的问题或审批请求<br>• `Report`：阶段性或最终交付结论（`ready` / `waiting` / `blocked` / `failed` + Artifacts 列表） | 同一 Ticket 同一时刻最多挂起一个未决 `Attention`，问题必须具体、可交互（优先飞书按钮卡片） |
| **`Channel` / `Outbox`** | 出站投递与限流队列 | 同一 Ticket 的过程更新优先 **原地刷新状态卡片**（受限于飞书 token 次数时回退为单条回复），确保绝不刷屏、绝不丢消息 |

### 2.2 Ticket 生命周期状态机（按优先级判定）

直接吸收 DeepSeek Superagent 的“按人类介入紧迫度排序”设计，Sidecar 面板与飞书 `/status` 永远把 `person/*` 排在最前面：

| 优先级 | Stage | 触发条件 | 面板与飞书徽章 | 是否主动推送飞书 |
| :---: | :--- | :--- | :--- | :---: |
| 1 | `person/delivery` | 向 Antigravity 投递消息失败（自动 2s→4s→…→60s 重试中） | 投递异常 | 连续失败 3 次后告警 |
| 2 | `person/attention` | 存在未决 `Attention`（需决策问题 / 远程审批 / 2FA Handoff） | 等待你决策 | **立即推送互动卡片** |
| 3 | `person/blocked` | Worker 报错终止或明确报告受阻，且之后尚无人类新消息 | 受阻 / 失败 | **立即推送告警卡片** |
| 4 | `person/review` | 最新 `Report.status === "ready"`，结果与产物已就绪 | 待验收 | **立即推送交付卡片** |
| 5 | `working/queued` | 并发槽位已满，排队等待 Worker 槽位 | 排队中 | 静默（仅在确认卡体现） |
| 6 | `working/running` | Antigravity 会话处于 `RUN_STATE_RUNNING` | 执行中 | 静默（按节流原地刷新状态卡） |
| 7 | `idle` | 本轮完成且已验收/无需进一步动作，等待后续新消息唤醒 | 空闲 | 静默 |
| 8 | `closed` | 用户归档/关闭绑定（桌面原会话仍保留在 Antigravity 中） | 已归档 | 静默 |

---

## 3. 系统总体架构

`agy-superagent` 以标准 Antigravity 2.0 Plugin 形态运行，内部拆分为 5 个松耦合模块，全部运行在本地回环（`127.0.0.1`），**无任何公网入站监听端口**：

```mermaid
flowchart TB
  subgraph FeishuCloud["飞书 / Lark 开放平台 (Outbound WS)"]
    FeishuApp["飞书移动端 / 桌面端"]
  end

  subgraph LocalLark["本机 lark-cli 运行时"]
    LarkBus["lark-cli Local UDS Bus Daemon"]
    SubMsg["subprocess:<br/>lark-cli event consume im.message.receive_v1 --as bot"]
    SubCard["subprocess:<br/>lark-cli event consume card.action.trigger --as bot"]
    CmdSend["CLI calls:<br/>lark-cli im +messages-send/+reply/+resources-download<br/>lark-cli api POST .../card/update"]
  end

  subgraph Plugin["Antigravity 2.0 Native Plugin (agy-superagent)"]
    Hooks["hooks.json<br/>(SessionStart / PreInvocation / PostToolUse / Stop / Opt-in PreToolUse)"]
    subgraph Sidecar["Sidecar Node.js Process (127.0.0.1)"]
      Adapter["ChannelAdapter<br/>(LarkCliAdapter -> 未来可插 LarkSdk / TG / Discord)"]
      Engine["SuperAgent Engine<br/>(Policy · Router · TicketMgr · Scheduler · Outbox)"]
      Store[("Local Store<br/>PLUGIN_DATA/state.db (SQLite / WAL)<br/>+ memory/{USER,PROJECTS,MEMORY}.md")]
      Exec["AntigravityExecutor<br/>(ConversationService + agentapi + TranscriptTailer)"]
      UI["Attention Panel Web UI<br/>(Aux Pane + SSE Live Sync)"]
    end
  end

  subgraph AGY["Antigravity 2.0 Desktop App & Language Server"]
    LS["Language Server<br/>(product.v1.ConversationService)"]
    AgentAPI["agentapi binary<br/>(send-message / new-conversation)"]
    Brain["~/.gemini/antigravity/brain/<convId>/<br/>transcript.jsonl + artifacts/"]
    HostUI["Antigravity Chat Canvas<br/>(window.sidecar.ui.toggleConversation)"]
  end

  FeishuApp <-->|WSS 长连接| LarkBus
  LarkBus --> SubMsg & SubCard
  SubMsg & SubCard -->|NDJSON stdout| Adapter
  Adapter -->|spawn| CmdSend
  CmdSend --> FeishuApp

  Adapter <--> Engine
  Engine <--> Store
  Engine <--> Exec
  Engine <--> UI
  Hooks -->|写入/IPC通知| Sidecar

  Exec -->|HTTP+JSON| LS
  Exec -->|CLI| AgentAPI
  Exec -->|fs.watch/tail| Brain
  UI -->|sidecar_sdk| HostUI
```

### 3.1 为什么不依赖外部 Daemon 或 `agy` CLI？

| 维度 | 外部 `agy` CLI / `tmux` 方案 | `agy-superagent` 原生 Sidecar 插件方案 |
| :--- | :--- | :--- |
| 安装与常驻 | 需单独装 `agy` CLI、Python venv、systemd/pm2 | 放入 `~/.gemini/config/plugins/agy-superagent` 启用即随 App 自启 |
| 桌面会话接力 | **做不到**（独立黑盒会话，App 里看不到也接管不了） | **原生支持**（直接读写 `ConversationService` + `agentapi` + 真实 `transcript.jsonl`） |
| 生态复用 | 需重复配置 MCP/Skills/Browser/Auth | 100% 继承 Antigravity 已装 Skills（如 `lark-*`、`paper-search`）、MCP、内置浏览器与登录态 |
| 侧边栏跳转 | 需另开独立浏览器 WebUI | 原生 Aux Pane 面板，点任务 `<5ms` 跳转至对应桌面会话 |
| 未来无头扩展 | 原生支持 Linux 服务器 | 通过 `ExecutorAdapter` 接口在 Phase 3 可插拔接入 `agy -p --output-format stream-json` / Python SDK |

---

## 4. 飞书通道详细契约（`LarkCliChannelAdapter`）

根据需求，**Phase 1 优先复用本机已配置认证的 `lark-cli`（已实测 v1.0.93 可用）**，实现零额外密钥配置快速跑通；同时将接口抽象为 `ChannelAdapter`，为 Phase 2/3 开源给无 `lark-cli` 用户时接入 `@larksuiteoapi/node-sdk` 留好插槽。

### 4.1 统一通道接口（`ChannelAdapter`）

```ts
export interface ChannelAdapter {
  readonly kind: 'lark-cli' | 'lark-sdk' | 'telegram' | 'discord';
  start(onTrigger: (trigger: NormalizedTrigger) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  health(): ChannelHealth;

  sendCard(target: ChannelTarget, card: CardSpec): Promise<{ messageId: string }>;
  replyCard(replyToMessageId: string, card: CardSpec, inThread?: boolean): Promise<{ messageId: string }>;
  updateCardByToken(token: string, card: CardSpec): Promise<boolean>;
  sendMarkdown(target: ChannelTarget, markdown: string, replyTo?: string): Promise<{ messageId: string }>;
  sendFileOrImage(target: ChannelTarget, filePath: string, kind: 'image' | 'file', replyTo?: string): Promise<{ messageId: string }>;
  downloadAttachment(ref: AttachmentRef, destPath: string): Promise<{ savedPath: string; sizeBytes: number }>;
}
```

### 4.2 `lark-cli` 子进程生命周期与已核验约束

经实地读取 `lark-event` 与 `lark-im` 技能规范及执行 `lark-cli event schema` 验证，适配器必须严格遵守以下 **6 条底层契约**：

1. **双消费者并行（One Consume, One EventKey）**：
   - 进程 1：`lark-cli event consume im.message.receive_v1 --as bot`
   - 进程 2：`lark-cli event consume card.action.trigger --as bot`
   - 两者底层自动共享单个本地 UDS Bus Daemon，资源开销极低且故障隔离。
2. **严格 Ready Marker 握手（禁止 `sleep`）**：
   - 启动后逐行监听 `stderr`，直到读到固定行 `[event] ready event_key=<key>` 才将通道健康状态置为 `READY`；不得使用 `--quiet`（会隐藏就绪与丢事件告警）。
3. **无界运行防 stdin EOF 陷阱**：
   - `lark-cli event consume` 在未指定 `--max-events` / `--timeout` 时，会把 `stdin` 关闭视为优雅关闭信号。Node.js `child_process.spawn` 必须以 `stdio: ['pipe', 'pipe', 'pipe']` 启动并**保持 `child.stdin` 句柄打开**（不可立即 `.end()` 或重定向 `/dev/null`）。
4. **优雅停机（严禁 `kill -9`）**：
   - Sidecar 退出或重启适配器时，优先关闭 `child.stdin` 或发送 `SIGTERM`，等待进程打印 `[event] exited ...` 后正常退出（超时 5s 再兜底），绝不直接 `SIGKILL`，避免服务端订阅状态异常。
5. **结构化错误解析与自愈退避**：
   - 非零退出码（`1`=业务错误、`2`=校验或重复 bus 冲突、`3`=鉴权/缺 scope、`4/5`=网络/内部错误）时，解析 stderr 的 JSON 信封 `{"ok":false,"error":{"type","subtype","message","hint","missing_scopes"}}` 并直接展示在 Sidecar 面板上（给出可一键复制的修复提示），对 `4/5` 实行 2s→4s→8s→30s 指数退避重启；对 `3`（缺权限）停止重试并高亮告警。
6. **已知前置开关提示（Preflight Check）**：
   - `card.action.trigger` 要求飞书开放平台后台已开启 **「事件与回调 → 回调配置」**（未开启时监听器不会报错，只是收不到点击回调）。首次启动向导中需提供一个 **"发送自检互动卡片"** 按钮，用户点击按钮即完成端到端双向闭环验收。

### 4.3 `im.message.receive_v1` 与 `card.action.trigger` 解析契约

- **幂等去重**：
  - `im.message.receive_v1` 必须以 **`message_id`（`om_xxx`）** 为唯一去重键持久化入库（官方 schema 明确标注不可用 `event_id` 做消息去重）。
  - `card.action.trigger` 以 **`event_id`** 去重。
- **`.content` 预渲染陷阱防护**：
  - `lark-cli` 已通过 `convertlib` 拍平 V2 信封并预渲染 `.content`：`text` / `post` / `image` / `file` / `audio` 等类型的 `.content` 直接是人类可读文本（含已解析的 `@mention` 名称），**禁止直接 `JSON.parse(.content)`**；仅 `message_type === "interactive"` 为原始 JSON 字符串。
- **多媒体附件（图片 / 文件 / 语音条）直通**：
  - 当收到 `image` / `file` / `audio` / `video` 消息时，提取资源键（`img_xxx` / `file_xxx`），调用：
    ```bash
    lark-cli im +messages-resources-download \
      --message-id <om_xxx> --file-key <key> --type <image|file> \
      --output <allowed_inbox_path> --as bot
    ```
  - **路径约束**：`lark-cli` 限制 `--output` 必须位于工作目录、`/tmp` 或 `~/files` 下，因此下载收件箱统一放在 `/tmp/agy-superagent-inbox/<ticketId>/`（权限 `0700`，定期清理），下载后将路径注入发给 Antigravity Worker 的 Prompt，**直接复用 Antigravity 原生 `read_file` 读取图片、PDF 甚至音频语音条**（零额外 Whisper 依赖！）。
- **卡片交互与更新约束**：
  - 统一使用 **飞书 Card 2.0 Schema**（避免 Card 1.0 必须填 `open_ids` 导致 `code 300090` 错误）。
  - 收到 `card.action.trigger` 后，其 `token` **30 分钟内有效、最多使用 2 次**；状态更新通过 `lark-cli api POST /open-apis/interactive/v1/card/update --as bot` 提交完整新卡片 JSON；超出 2 次或超时时，优雅降级为在原消息下 `lark-cli im +messages-reply --reply-in-thread` 发新状态卡。

---

## 5. Antigravity 2.0 原生执行层契约（`AntigravityExecutor`）

### 5.1 统一支持两类核心交互模式

用户在手机飞书上最核心的两大诉求在执行层被无缝统一到同一个 `Ticket` 模型下：

#### 模式 A：新建托管任务（`Managed Worker Ticket`）
1. 手机飞书发来任务（例如：“帮我调研一下 repo X 的最新 PR 并在本地跑一遍单测”）或显式 `/new [project] <任务>`。
2. Router 结合 `PROJECTS.md` 与当前上下文决定目标 `projectId`、推荐模型档位（`flash` / `pro`）、工作标题与 Mandate（边界约束）。
3. 调用官方 `ConversationService/CreateConversation`：
   ```json
   POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation
   {
     "projectId": "<resolved_project_id>",
     "title": "[SA] <short_title>",
     "model": "pro",
     "tags": ["agy-superagent", "ticket:<ticket_id>"],
     "prompt": [{ "text": "<assembled_mandate_and_user_prompt>" }]
   }
   ```
4. 返回的 `conversation.id` 绑定到该 `Ticket`，立刻在飞书回复一张紧凑的「任务已接单」确认卡（含会话短 ID、目标项目、停止/查看按钮），随后保持静默直到阶段状态变化。

#### 模式 B：一键接管/续聊桌面已有会话（`Attached Desktop Session`）
1. 手机飞书发 `/sessions`（或点击主菜单按钮「桌面会话」）。
2. Sidecar 调用 `ConversationService/ListConversations`（`pageSize: 15, includeArchived: false`）并结合 `Hooks` 实时活跃状态，返回一张**互动选择卡片**，按最近活跃排序展示桌面正在运行/近期聊过的真实会话（标题、项目名、运行中/空闲状态、子 Agent 数量）。
3. 用户点击卡片上某个会话的 **「接力续聊」** 按钮（或输入 `/attach <序号>`）：
   - `agy-superagent` 为该既有 `conversationId` 创建一个 `kind: "attached"` 的 `Ticket`，将当前飞书对话线绑定到该桌面会话，并回传该会话最近一轮的简要摘要（从 `transcript.jsonl` 尾部读取）。
4. 此后用户在飞书发出的消息，直接通过官方 `agentapi` 投递进该桌面真实会话：
   ```bash
   "$ANTIGRAVITY_AGENTAPI_EXE" agentapi send-message \
     --title="Feishu follow-up" \
     "<conversation_id>" \
     "<user_message_and_attachment_refs>"
   ```
5. **双向实时可见**：你在 Antigravity 桌面端界面里能立刻看到手机发进来的追问和 Agent 正在执行的每一步；回到电脑前无需任何导入导出，直接继续敲键盘即可！

### 5.2 实时观测、去噪与结果回传机制

如何准确知道一个 Antigravity 会话“正在做什么”、“什么时候说完”、“最终说了什么”、“产出了什么文件”？采用 **三信号融合**（全部已在 `antigravity-pet` 与本地实测中验证）：

1. **快速感知信号（Lifecycle Hooks — `<15ms` 延迟）**：
   - `hooks.json` 注册 `SessionStart`、`PreInvocation`、`PostToolUse`、`Stop`（注意：常规观测**不**挂 `PreToolUse`，避免给每次工具调用引入同步阻塞延迟）。
   - Hook 脚本将极简 JSON 事件追加/发送给 Sidecar 本地回环接口（`POST http://127.0.0.1:<port>/internal/hook`），失败时写盘降级到 `PLUGIN_DATA/hook_events.jsonl`，零影响 Agent 主循环。
   - 当 `Stop` Hook 触发（包含 `terminationReason`: `NO_TOOL_CALL` / `ERROR` / `USER_CANCELED` / `MAX_INVOCATIONS` 与 `fullyIdle`），Sidecar 毫秒级触发最终结果抽取与飞书交付！
2. **权威内容信号（`transcript.jsonl` 增量读取）**：
   - 路径：`~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`（若存在 `truncated_fields`，按行号精准回读 `transcript_full.jsonl` 对应单行）。
   - 抽取最新已完成回复：筛选 `type === "PLANNER_RESPONSE" && status === "DONE"` 且含 `content` 字段的记录，同时提取 `model`、`input_tokens`、`output_tokens`、`step_index` 用于防重复推送（记录 `lastDeliveredStepIndex`）。
   - 抽取结构化提问/阻塞：检查最新步骤是否包含 `ask_question` 工具调用（或 `ERROR_MESSAGE`），若 Agent 正在等待用户做选择题，自动把选项渲染成**飞书互动按钮卡片**推给用户，用户点按钮即把选项文本回传给该会话！
3. **产物自动打包回传（Artifacts Scanner）**：
   - 扫描本次轮次期间在 `~/.gemini/antigravity/brain/<conversation_id>/` 下新生成或更新的 Markdown 报告 / 图片（`.png` / `.jpg` / `.webp`），若为报告则在飞书卡片附上摘要并支持按钮查看全文/上传文件；若为生成的图表/截图则自动上传并随交付卡片回传。
4. **保底轮询（Reconciler — 5s 周期）**：
   - 即使某次 Hook 漏报（如历史桌面会话在插件启用前已启动），5s 定时 Reconciler 通过 `ConversationService/ListConversations` 核对 `runState`（`RUN_STATE_RUNNING` → `RUN_STATE_IDLE` 跃迁）自动补齐状态同步与交付。

### 5.3 长回复与大文件防刷屏策略

- 回复正文 `<= 3500` 字：直接渲染为飞书 Card 2.0 Markdown 卡片（含底部的「继续追问」「在桌面聚焦」「归档」动作栏）。
- 回复正文 `> 3500` 字：卡片展示前导核心摘要 + 关键结论，完整正文自动保存为 `.md` 附件通过 `lark-cli im +messages-send --file` 随卡片发送，避免把飞书聊天窗口刷成十几屏。

---

## 6. Personal Agent 灵魂层：Router、记忆、安全分级与主动巡检

这是 `agy-superagent` 区别于普通 IM 转发脚本的核心——让它真正成为像 **OpenAI Dots + DeepSeek Superagent + Grok Bot** 一样的个人超级智能体。

### 6.1 两层 Router 分诊架构（Fast Path + Smart Path）

```mermaid
flowchart TD
  Msg["飞书入站消息 / 卡片点击"] --> Gate{"白名单 & 去重校验"}
  Gate -->|不通过| Drop["静默丢弃 + 审计日志"]
  Gate -->|通过| Fast{"命中确定性路径?<br/>(/指令 · 卡片动作 · 已绑定Thread直复)"}
  Fast -->|是| Direct["0-LLM 毫秒级直达<br/>(切换/续聊/审批/取消/查状态)"]
  Fast -->|否| Smart["Smart Router 分诊<br/>(轻量 Flash 模型 + Personal Memory)"]
  Smart -->|A. 轻量问答/查记忆/查状态| QuickReply["直接快速回复飞书"]
  Smart -->|B. 属于某个活跃桌面/托管会话| RouteExisting["路由续聊已有 Ticket"]
  Smart -->|C. 需要深度执行/写代码/多步研究| SpawnWorker["生成 Mandate + 选 projectId<br/>创建隔离 Managed Worker Ticket"]
```

- **Fast Path（0 LLM 延迟，Phase 1 必做）**：
  - 显式指令：`/sessions`（列桌面会话）、`/attach <n>`（挂载桌面会话）、`/detach`（解绑回总管模式）、`/new [proj] <task>`（指定项目开新 Worker）、`/status`（看 Attention Inbox 与运行中任务）、`/mode <off|observe|auto>`（切换自治级别）、`/memory`（查看/记一条个人偏好）、`/cancel <id>`（终止提醒/归档）。
  - 飞书话题内回复（`reply_to` 命中某张 Ticket 卡片的 `message_id`）→ 100% 确定性路由到对应 `Ticket`，不经过多余分诊，零误判！
- **Smart Path（Phase 2 增强）**：
  - 用户在 P2P 主窗口随口发一句自然语言且未绑定特定桌面会话时，唤醒一个常驻轻量 **Router Conversation**（固定用 `flash` / `flash_lite` 模型 + 只读工具集 + 注入 `USER.md` / `PROJECTS.md` / 当前活跃 Ticket 摘要），输出严格 JSON 路由决策：`{ action: "reply" | "route" | "spawn", targetTicketId?, projectId?, model?, title?, mandate?, replyText? }`。

### 6.2 跨会话个人记忆（Personal Memory）

全部以可读、可手动编辑的纯 Markdown 文件存储在 `PLUGIN_DATA/memory/`，零黑盒向量库依赖（需要时直接给 Router 与 Worker 注入精简摘要）：

- `USER.md`：用户身份偏好、语言习惯、工作节奏、通知静默时段（如 23:00–08:00 仅存 Inbox 不弹飞书）。
- `PROJECTS.md`：本地常用代码仓与 Antigravity `projectId`、技术栈、默认模型与禁止动作的映射表（支持自动从 `ConversationService` 发现并提示用户确认）。
- `MEMORY.md`：长期沉淀的跨会话经验、常用工作流、待跟进事项（带时间戳与来源 Ticket 引用，防止长对话压缩遗忘）。
- `RULES.md`：用自然语言写给 Super-Agent 的个人规则（借鉴 OpenAI Dots Custom Rules 与 DeepSeek Superagent 原则——“能用自然语言规则表达的行为，不做成一堆开关配置”）。

### 6.3 三档自治安全分级（Graduated Autonomy）

直接继承 DeepSeek Superagent 的 `off / observe / auto` 安全分级，但聚焦在“主动规则 / 定时巡检 / 群聊自动介入”上（你本人在 P2P 私聊直接下达的指令始终生效）：

| 档位 | 适用范围 | 行为 |
| :--- | :--- | :--- |
| **`off`（默认）** | 外部触发源（群聊、定时规则、GitHub/监控事件） | 完全不主动派发任务，仅响应你本人在 P2P 的直接对话、`/指令` 或明确 `@机器人` |
| **`observe`** | 新编写的主动规则 / 定时巡检 | 照常拉取外部事件并运行 Router 评估，但**不实际启动 Worker**，只在 Sidecar 面板记录「若开启 auto 我将创建什么 Ticket」供你审计校准 |
| **`auto`** | 经你审计确认并显式开启的规则 | 自动创建隔离 Worker 执行，按规则产出草稿/报告并进入你的 Attention Inbox 等待验收 |

### 6.4 主动例行任务（Proactive Routines — Phase 2）

内置轻量 Cron 调度器，每条 Routine 定义为一条声明式 YAML/JSON 规则（`cron`、`autonomyMode`、`projectId`、`prompt`、`notifyPolicy: "always" | "on_anomaly"`），天然编排 Antigravity 已安装的 Skills：
- 示例 1（每日晨报）：每个工作日 09:00 汇总昨日未完成任务、今日飞书日程（复用 `lark-calendar` + `lark-task`），推送一张精炼飞书早报卡片。
- 示例 2（代码/论文雷达）：定时巡检关注仓库的 PR/CI 或最新论文（复用 `paper-search`），仅在发现失败或高相关条目时推卡（`on_anomaly`）。
- 示例 3（长时间任务看门狗）：监控桌面长跑会话（如夜间 `/goal` 或训练任务），完成或卡住立即推飞书提醒。

### 6.5 可选高危远程审批（Opt-in `PreToolUse` Approval — Phase 2）

- **默认关闭**，避免拖慢本地正常开发。
- 当用户在飞书或面板开启 **「AFK 离开桌面审批模式」** 且当前会话已绑定 `Ticket` 时：
  - `PreToolUse` Hook 拦截命中高危正则的工具调用（如 `rm -rf`、`git push --force`、非沙盒外部网络/系统命令）。
  - Hook 向 Sidecar `POST /internal/approval` 发起同步长轮询等待（Hook `timeout` 设为 `120s`）。
  - Sidecar 立即向飞书推送一张高危审批卡片（展示完整命令、目标会话、风险原因 + **[允许本次]** **[拒绝]** 按钮）。
  - 用户手机点击按钮 → `card.action.trigger` 唤醒挂起请求 → Hook 返回 `{"decision": "allow"}` 或 `{"decision": "deny", "reason": "Denied via Feishu"}`。
  - **超时兜底（Fail-Safe）**：115s 内未点击 → 自动返回 `{"decision": "ask"}` 交回 Antigravity 桌面默认安全弹窗，绝不误放行！

---

## 7. Antigravity Sidecar 面板 UI 设计（Attention Panel）

作为标准 Aux Pane Sidecar（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`，标题 `SuperAgent`），严格遵守 **“健康状态不占版面，需人介入项永远置顶”** 原则，共 4 个轻量标签页：

1. **Inbox（默认首页 — 注意力收件箱）**：
   - 顶部紧凑状态条：`lark-cli` 双通道在线绿点 + 当前自治模式切换（`off` / `observe` / `auto`）+ AFK 审批开关。
   - 仅高亮列出处于 `person/*` 状态的事项（需回答的问题、待验收的交付、报错受阻的任务），支持直接在面板回复/验收/忽略，或一键点击 **「聚焦会话」**（通过 `window.sidecar.ui.toggleConversation(convId)` `<5ms` 切到主画布）。
   - 若当前一切健康无待办，仅显示一行极简空态提示 + 当前后台正在跑的 Worker 计数。
2. **Sessions（托管 Worker & 桌面会话绑定）**：
   - 上半区：所有活跃 `Managed Worker` 与 `Attached Desktop Session` 列表（显示绑定的飞书来源、项目、运行状态、最近耗时）。
   - 下半区：实时拉取的桌面 Antigravity 会话列表，支持一键绑定/解绑飞书同步。
3. **Memory & Routines（个人记忆与例行巡检）**：
   - 内置轻量编辑器直接查看/编辑 `USER.md` / `PROJECTS.md` / `MEMORY.md` / `RULES.md`。
   - 例行 Routine 开关、下次触发时间、最近一次 `observe` / `auto` 审计记录与一键“立即试跑”。
4. **Channels & Setup（通道配置与一键自检）**：
   - 展示 `lark-cli` 检测状态（版本、Bot 身份、事件消费进程状态、`allowedOpenIds` 白名单配置、错误修复指引）。
   - 提供 **「发送飞书自检卡片」** 按钮：一键发测试卡片 → 手机点击按钮 → 验证 `im.message.receive_v1` 与 `card.action.trigger` 全链路打通。
   - 预留通道扩展位（Feishu Official SDK / Telegram / Discord）。

---

## 8. 目标仓库目录结构与本地存储设计

评审通过进入编码阶段后的目标目录规划（遵循 Antigravity 原生 Plugin 目录规范）：

```text
agy-superagent/
├── plugin.json                      # Antigravity 原生插件清单
├── hooks.json                       # 根目录生命周期 Hooks（跨 cwd 解析）
├── hooks/
│   ├── record-lifecycle.mjs         # <15ms 零依赖上报 SessionStart/PreInvocation/PostToolUse/Stop
│   └── approval-gate.mjs            # Opt-in PreToolUse 远程审批钩子（Phase 2）
├── sidecars/
│   └── superagent/
│       ├── sidecar.json             # AUX_PANE Sidecar 声明
│       ├── package.json             # Node.js 20+ 原生零/极少依赖
│       ├── main.mjs                 # 入口 Composition Root（HTTP + SSE + 启动/优雅退出）
│       ├── core/
│       │   ├── domain.mjs           # Ticket / Trigger / Attention / Report 状态机与类型
│       │   ├── policy.mjs           # 白名单、去重、off/observe/auto 策略引擎
│       │   ├── router.mjs           # Fast Path 指令路由 + Smart Path LLM 分诊
│       │   ├── engine.mjs           # 核心编排引擎（Ticket 生命周期、Worker 槽位、Outbox）
│       │   ├── memory.mjs           # USER/PROJECTS/MEMORY/RULES 读写与摘要注入
│       │   ├── routines.mjs         # 轻量 Cron 调度器（Phase 2）
│       │   └── store.mjs            # SQLite (node:sqlite / WAL) 或原子 JSONL 持久化层
│       ├── channels/
│       │   ├── adapter.mjs          # ChannelAdapter 抽象接口
│       │   ├── lark-cli.mjs         # Phase 1: lark-cli 事件流 + IM + 卡片2.0适配器
│       │   ├── lark-cards.mjs       # 飞书 Card 2.0 模板库（接单/桌面列表/交付/提问/审批）
│       │   └── lark-sdk.mjs         # Phase 2+: @larksuiteoapi/node-sdk 适配器（开源通用）
│       ├── executors/
│       │   ├── adapter.mjs          # ExecutorAdapter 抽象接口
│       │   ├── antigravity-app.mjs  # Phase 1: ConversationService + agentapi + TranscriptTailer
│       │   └── transcript.mjs       # transcript.jsonl / transcript_full.jsonl 增量解析与产物扫描
│       └── public/                  # Attention Panel 前端（原生 HTML/CSS/ESM，零构建依赖）
│           ├── index.html
│           ├── styles.css
│           └── app.js
├── skills/
│   └── superagent-setup/
│       └── SKILL.md                 # 交互式一键配置与排障向导（借鉴 dsh-superagent SETUP.md）
├── docs/
│   ├── 00-rfc-architecture.md
│   └── 01-competitor-analysis.md
├── test/
│   └── smoke.mjs                    # 契约单测与端到端冒烟测试
├── AGENTS.md
├── README.md
└── LICENSE
```

### 8.1 持久化数据表（存于 `PLUGIN_DATA/superagent.db` 或等效原子存储）

| 表 / 集合 | 核心字段 | 用途 |
| :--- | :--- | :--- |
| `dedup_events` | `source`, `dedup_key (PK)`, `received_at` | 保证 `message_id` / `event_id` 永不重复处理（保留 7 天滑动清理） |
| `tickets` | `id`, `kind (managed\|attached)`, `conversation_id`, `project_id`, `title`, `stage`, `mandate`, `last_delivered_step`, `created_at`, `updated_at` | 核心工作项状态与桌面会话映射 |
| `thread_bindings` | `channel_kind`, `chat_id`, `thread_or_msg_id`, `ticket_id`, `is_active` | 飞书对话线/卡片与 `Ticket` 的双向绑定 |
| `attentions` | `id`, `ticket_id`, `kind (question\|approval\|handoff)`, `payload_json`, `card_message_id`, `card_token`, `token_uses`, `status`, `resolved_at` | 挂起的待决策项与卡片令牌生命周期追踪 |
| `audit_log` | `id`, `ts`, `actor`, `action`, `decision`, `detail_json` | 白名单拦截、`observe` 模拟决策、远程审批全量审计 |

---

## 9. 关键技术风险与验证计划（Milestone 0 Spike）

在正式大面积写代码前，有 **5 个真实工程风险** 必须先通过 30 分钟的 **Milestone 0 技术验证实验** 逐一实测确认：

| # | 技术风险 | 潜在影响 | 验证实验 & 缓解方案 |
| :-: | :--- | :--- | :--- |
| **R1** | `agentapi send-message` 唤醒 **Idle 桌面会话** 时的实际表现 | 若 `send-message` 仅投递系统消息但某些场景下未触发回复，或回复格式与普通 `USER_INPUT` 不同，会影响「桌面会话续聊」体验 | **M0 实测**：对一个真实 Idle 测试会话调用 `agentapi send-message`，观察 `ConversationService/GetConversation` 状态跃迁与 `transcript.jsonl` 新写入的 `PLANNER_RESPONSE`；同步确认 `CreateConversation` 直接带 `prompt` 的行为差异 |
| **R2** | 本机 `lark-cli` 当前 Bot 鉴权、Scope 与飞书后台「回调配置」状态 | 若当前 `lark-cli` 仅授权了 `--as user` 未配 Bot 身份，或未开 `card.action.trigger` 回调，会导致收不到事件 | **M0 实测**：运行 `lark-cli event status` 与带 `--max-events 1 --timeout 15s` 的消费探针；若无 Bot 回调权限，Phase 1 可降级支持「文本回复序号/关键词」兜底，不阻塞核心收发 |
| **R3** | 多个 Sidecar 重载时残留旧的 `lark-cli event consume` 子进程 | `card.action.trigger` 标注 `single_consumer: true`，旧进程未退出会导致新 Sidecar 启动报 exit code 2 | Sidecar 启动时写 PID 文件并对旧 PID 发 `SIGTERM` 清理；进程退出监听 `SIGINT`/`SIGTERM`/`exit` 同步关闭子进程 `stdin` |
| **R4** | `transcript.jsonl` 长内容被截断（`truncated_fields`） | 直接读紧凑日志会导致发回飞书的回答不完整 | 解析器检测到 `truncated_fields` 包含 `content` 时，自动按 `step_index` 定位读取 `transcript_full.jsonl` 对应行 |
| **R5** | Prompt 注入与多人误触（群聊 / 非本人消息） | 外部消息若被直接喂给有本地文件与终端权限的 Worker，存在严重安全风险 | 严格默认仅允许 `allowedOpenIds` 列表中的个人 `open_id` 触发执行；外部消息永远不进入 Worker；所有附件落盘严格校验路径与扩展名 |

---

## 10. 分阶段实施路线图

### Milestone 0：核心链路 30 分钟验证（Spike）
- 验证本机 `lark-cli` Bot 事件消费 (`im.message.receive_v1` / `card.action.trigger`) 与发卡能力。
- 验证 `ConversationService/CreateConversation` + `agentapi send-message` + `transcript.jsonl` 抽取闭环。

### Phase 1：可用 MVP（飞书 ↔ Antigravity 桌面原生双向接力 + Attention Panel）
- [ ] 标准插件骨架：`plugin.json`、`hooks.json`、`sidecars/superagent/`、`skills/superagent-setup/`。
- [ ] `LarkCliChannelAdapter`：双子进程稳健托管（Ready Marker、stdin 保活、SIGTERM 清理、错误自愈）、消息幂等去重、Markdown/Card 2.0 发送与回调更新、图片/文件/语音附件自动下载直通。
- [ ] `AntigravityExecutor`：新建 Managed Worker 会话 + 一键列出/接力续聊桌面已有会话 + Hooks & `transcript.jsonl` 融合观测 + 长文/产物自动回传。
- [ ] Fast Path Router：`/sessions`、`/attach`、`/detach`、`/new`、`/status`、`/cancel` + 话题回复直连对应 Ticket。
- [ ] Sidecar Attention Panel UI：Inbox / Sessions / Channels 自检页 + `<5ms` `toggleConversation` 聚焦跳转。
- [ ] 端到端冒烟测试（`node test/smoke.mjs`）与真机飞书联调验收。

### Phase 2：Personal Super-Agent 灵魂（Dots + DeepSeek Superagent 化）
- [ ] Smart Path LLM Router：自然语言免命令自动分诊（直接轻答 / 路由旧会话 / 自动选项目派发新 Worker）。
- [ ] Personal Memory：`USER.md` / `PROJECTS.md` / `MEMORY.md` / `RULES.md` 持久化与会话自动注入。
- [ ] 自治安全分级（`off` / `observe` / `auto`）与 Proactive Routines 定时巡检引擎。
- [ ] Opt-in `PreToolUse` 高危操作飞书卡片远程审批（超时自动降级 `ask`）。
- [ ] 飞书官方 Node SDK 适配器（`@larksuiteoapi/node-sdk`），让开源社区中未安装 `lark-cli` 的用户也能零门槛开箱即用。

### Phase 3：生态扩展与联动
- [ ] 扩展 Telegram / Discord 通道适配器。
- [ ] 抽象 `HeadlessCliExecutor`（适配 `agy -p --output-format stream-json` / Python SDK），支持 7×24 无桌面 Linux VPS 模式。
- [ ] 与 `antigravity-pet` 联动（悬浮宠物显示当前飞书远程驱动 / 待办徽章）。

---

## 11. 待评审开放决策（Open Questions）

请你评审本 RFC 时重点确认以下 4 个决策点，确认后即可启动 Milestone 0 与 Phase 1 编码：

1. **P2P 主对话默认路由策略**：在 Phase 1 尚未开启 Smart LLM Router 时，当你直接在飞书 P2P 窗口发一条普通消息（不带 `/` 命令，也不是回复某张旧卡片），默认行为更希望是：
   - **选项 1（推荐）**：若当前已 `/attach` 某个桌面/托管会话，则直接发给该活跃会话；若未绑定，则自动用默认项目开一个新 Managed Worker 会话。
   - **选项 2**：总是新开一个临时会话，除非显式在原卡片下「回复」。
2. **飞书交互形式与权限边界**：当前本机 `lark-cli` 是否已经配置好可用的自建应用 Bot 身份（`--as bot`）及卡片回调，还是在 Milestone 0 需要我顺便协助你检查一遍 `lark-cli` 状态？
3. **默认允许触发的来源范围**：Phase 1 是否**严格限定仅你个人 `open_id` 的 P2P 私聊**（最安全），群聊 `@机器人` 留到 Phase 2 再放开？
4. **开源节奏**：是否在 Phase 1 跑通你本机 `lark-cli` 闭环后，紧接着在 Phase 2 补齐 `@larksuiteoapi/node-sdk` 通用飞书适配器后再对外开源发布到 `RZRZ-Q/agy-superagent`？
