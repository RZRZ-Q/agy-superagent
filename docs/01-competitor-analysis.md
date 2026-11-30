# 竞品与前沿范式深度拆解（2026-11-30）

本文系统梳理与 `agy-superagent` 相关的三大类参考系：
1. **新一代 Personal Agent / Super-Agent 前沿标杆**（Grok Bot、OpenAI Dots + Codex、DeepSeek `dsh-superagent-prototype`、DeerFlow 2.0、OpenClaw 2.0）
2. **同名仓库 `gaoshanyuhupo/agy-bot` 源码级拆解**
3. **Antigravity & Coding-Agent IM 桥接生态**

所有 GitHub 数据均于 `2026-11-30` 通过公开 API 实时核验。

---

## 一、前沿 Personal Agent / Super-Agent 标杆对比

2026 年下半年，Agent 产品从「一次性聊天框」集体演进为「**常驻后台、自带手脚、分层委派、守卫人类注意力**」的 Personal Super-Agent：

| 标杆产品 | 出品方 / 性质 | 核心架构范式 | 杀手级体验 | 局限与空白 | `agy-superagent` 的吸收点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Grok Bot** | xAI（闭源商业，2026.08 Beta） | 持久化云端专属 Linux VM + 浏览器/终端/App + Routines | 24h 常驻运行；定时 Routines 自动推进；遇 2FA/验证码主动向人类 Handoff | 闭源高价（\$200/月档）；不在本地开发机，无法直接操盘本地仓库与桌面 IDE 会话；不接飞书 | **持久化工作上下文 + 定时 Routines + 遇阻才触发 Human Handoff** |
| **OpenAI Dots (+ Codex)** | OpenAI（闭源商业，2026.09 DevDay） | **双层协同**：`Dots`（常驻个人总管 + 跨应用记忆 + Custom Rules）→ 委派重型编程任务给 `Codex` 专业底座 | 人类只面对一个懂自己的个人管家，复杂开发自动下沉到专业编码 Agent 并行完成 | 绑定 ChatGPT/OpenAI 生态；与本地 Antigravity 桌面工作区割裂；国内飞书生态支持弱 | **单入口个人总管 + 跨项目记忆（`USER.md`/`RULES.md`）+ 重任务委派给原生 Antigravity 执行** |
| **DeepSeek Superagent** (`deepseek-ai/dsh-superagent-prototype`) | DeepSeek Harness 团队（MIT 开源研究原型，**★24,856**，2026.10.31 发布） | **Router + Worker 分层** + 极简领域模型（`Source → Trigger → Thread → Eval → Ticket → Assignment → Executor → Attention/Report → Channel`）+ `off/observe/auto` 安全分级 | 彻底贯彻**“最小化人类注意力消耗”**：Router 不写代码只分诊；Worker 隔离目录并行；Panel 仅显示需要人类介入的事项 | 仅面向**单 GitHub 仓库的团队协作**（非个人多项目管家）；运行在 DeepSeek Harness (Cordis) 上，无法对接 Antigravity 2.0 | **直接继承其领域模型、Ticket 状态优先级表、注意力优先面板、与 `off/observe/auto` 渐进自治** |
| **DeerFlow 2.0** (`bytedance/deer-flow`) | 字节跳动（MIT 开源，**★85,987**） | 通用 Super-Agent Harness（Sub-agents + Memory + Sandboxes + Skills） | 长周期研究/代码/内容生产全流程编排，Docker 沙盒隔离，生态极其完善 | 重型独立平台（Python + Node + Docker + Nginx），与桌面 Antigravity 会话无直接联动 | **Skills 驱动扩展与长周期任务产物交付思路** |
| **OpenClaw 2.0** | 开源社区个人 Agent 网关 | 本地 Control Plane + 多渠道 Inbox + SQLite 会话 + `SKILL.md` 生态 | 高度自由可控，支持任意模型与多聊天软件 | 环境搭建复杂；依赖第三方反代/OAuth 容易触发风控；社区 Skill 供应链安全风险高 | **本地优先（Local-First）+ 数据主权留在自己机器 + 走官方原生协议绝不走风控反代** |

---

## 二、同名仓库 `gaoshanyuhupo/agy-bot` 源码级深度拆解

- **仓库地址**：`https://github.com/gaoshanyuhupo/agy-bot`
- **基础画像**：创建于 `2026-11-18`，最新提交 `2026-11-30`，**★13 / 2 Forks**，MIT 协议，主语言 Python + React/Vite。

### 2.1 真实目录与模块架构

从源码目录结构可见，它是一个**非常重型的外挂式多 Bot 协作运维平台**：

```text
gaoshanyuhupo/agy-bot/
├── bridge/          (27 files) 核心 Telegram 桥接、多 Bot 文件总线 (bot_bus.py + MCP)、
│                               任务队列 (job_queue.py)、联邦网关 (federation_hub.py)、GitHub webhook
├── browser_hub/     (7 files)  多指纹多 IP 的 Camoufox 反检测浏览器 + MCP 封装 + 清洗器
├── mem-hub/         (3 dirs)   跨会话记忆守护进程 (agy_instinct_daemon.py) 与观察沙盒
├── hooks/           (5 files)  多 Bot 隔离守卫、压缩后记忆回注 (rehydrate_after_compact.py)、防外泄污点拦截
├── studio/          (22 files) 自研 aiohttp 后端控制面 (attention_service / chat_service / room_service / browser_proxy ...)
├── webui/           (React 19) 自研「模拟桌面版反重力工作台」三端 WebUI
├── systemd/         (examples) Linux systemd 服务托管配置
└── docker-compose.example.yml  容器编排 + OpenBao 密钥托管
```

### 2.2 它到底在做什么？

1. **Telegram 群组三权分立多 Bot**：在 TG 群里部署 Coordinator / Dev / 只读 QA 三个 Bot，通过文件锁总线（`fcntl.flock`）与 MCP 协作派单审码。
2. **Camoufox + TG Mini App 实时浏览器接管**：把反检测浏览器以 8–12 FPS 二进制 JPEG 串流进 Telegram Mini App，遇到验证码/登录时手机端 8 秒人工接管。
3. **跨会话记忆与防污点外泄**：压缩后回注上下文（`rehydrate_after_compact.py`），加 `taint_outbound_guard.py` 防止敏感数据外泄。
4. **自研 AGY Studio 模拟桌面工作台 + 外部 Agent 联邦**：后端 22 个 Python 服务 + React 前端，试图在浏览器里重造一个“仿 Antigravity 桌面端”，同时兼容接入 Hermes / Muse / A2A 外部节点与 OpenBao 密钥管理。

### 2.3 客观优缺点评估（对我们的启示）

- **值得借鉴的亮点**：
  - `attention_service.py`（高信号注意力汇聚思想）；
  - `rehydrate_after_compact.py`（长会话压缩防遗忘回注）；
  - `taint_outbound_guard.py`（出站敏感信息脱敏防泄漏）；
  - 队列排队与「紧急插队」交互体验。
- **核心短板（以及为什么不适合我们的场景）**：
  1. **架构过重、部署成本极高**：需要 Python venv + `agy` CLI + Telegram Bot + systemd/Docker + OpenBao + Camoufox + 独立前后端，单人日常使用维护负担重。
  2. **强绑定 Telegram，无飞书 / Lark 生态**：核心交互和 Mini App 全部围绕 Telegram 构建。
  3. **与 Antigravity 2.0 桌面 App 彻底割裂**：它底层是外部 `spawn` `agy` CLI，**根本看不见也接管不了你电脑上 Antigravity 2.0 桌面 App 里正在跑的真实会话**——正因如此它才被迫重写了 22 个后端模块 + React 前端去“模拟”一个桌面工作台。

---

## 三、Antigravity 与 Coding-Agent IM 桥接生态全景

| 项目 | Stars | 最新更新 | 接入渠道 | 底层接入方式 | 优缺点简评 |
| :--- | :---: | :---: | :--- | :--- | :--- |
| **`sandbox-quantum/switch`** | ★4,920 | 2026-11-30 | Slack, Teams, Discord, TG, Mattermost | 外部团队协作平台（多 Agent 接入） | 偏重多人团队 AI 同事房间，架构较重，无飞书与 Antigravity 原生插件深度融合 |
| **`op7418/Claude-to-IM-skill`** | ★2,905 | 2026-03-23 | TG, Discord, 飞书, QQ, 微信 | 独立守护进程 + Claude/Codex SDK | 交互成熟（流式预览、内联审批按钮），但原生面向 Claude Code/Codex，不支持 Antigravity 2.0 |
| **`zarazhangrui/lark-coding-agent-bridge`** | ★2,870 | 2026-08-31 | 飞书 / Lark | 飞书流式卡片 + 本地 Claude/Codex CLI | 飞书体验优秀（流式卡片、按群隔离会话、多工作区），但仅限 Claude/Codex CLI |
| **`deepcoldy/botmux`** | ★2,235 | 2026-11-30 | 飞书 / 企微 | `tmux` 托管多款 CLI（含 `agy`）+ 终端截屏卡片 | 飞书与企微打磨极好（实时卡片、Oncall、多 Bot 审码、定时汇报）；但强依赖终端 CLI + `tmux`，与 Antigravity 桌面 App 会话割裂 |
| **`tokyoweb3/LazyGravity`** | ★244 | 2026-09-06 | Discord（可选 TG） | **CDP 劫持** Antigravity Electron DOM | 能操作桌面 App，但强依赖 `--remote-debugging-port` 与前端 DOM 选择器，更新即碎 |
| **`emreturkmencom/antigravity-telegram-suite`** | ★201 | 2026-11-19 | Telegram | **CDP 劫持**（App 9333 / IDE 9334） | 功能丰富（模式切换、主动播报），但同样受限于 CDP 脆弱性与端口风险 |
| **`zhixuli0406/DuDuClaw`** | ★51 | 2026-11-30 | 11 渠道（含飞书/企微/钉钉/TG） | Rust 外部网关 + Coding CLI | 渠道覆盖最全，但依然是外挂 CLI 架构，不接入 Antigravity 桌面实时会话 |
| **`hah23255/agy-to-im`** | ★10 | 2026-11-03 | Telegram | Python `systemd` + `agy` CLI | 轻量规整，但仅 TG + `agy` CLI，无飞书也无桌面联动 |
| **`dev-sseul/linkgravity`** | ★9 | 2026-11-12 | Discord, TG, Slack | Python + `agy` CLI + 语音通道 | 线程映射与语音审批思路不错，但仅限外挂 CLI，无飞书 |
| **Google 官方 Remote Control** | 官方内置 | 持续更新 | 自家 Web / PWA (`antigravity.google.com`) | 官方原生隧道 | 稳定性与体验最好，但封闭在自家 Web 页面，**不接飞书/IM、无群聊/外部规则触发、无跨项目 Personal Agent 大总管层** |

---

## 四、`agy-superagent` 的战略生态卡位

把所有竞品映射到「**接入 Antigravity 深度** × **产品智能层级**」两个维度：

```text
                        ▲ 高（Personal Super-Agent：Router+Worker · 记忆 · 主动巡检 · 注意力优先）
                        │
                        │     [Grok Bot / OpenAI Dots]          ★ agy-superagent（目标卡位）
                        │     (闭源云端，不接本地 AGY/飞书)       (原生插件 · 桌面真会话同步 · 飞书优先)
                        │
                        │     [dsh-superagent ★24.8k]
                        │     (单仓库团队 · DeepSeek Harness)
                        │
   外挂 CLI / 独立平台 ◄┼────────────────────────────────────────────────────────► 原生深入 Antigravity 2.0
   (与桌面 App 割裂)     │                                                         (零 CDP · 双向同一会话)
                        │     [botmux ★2.2k / gaoshanyuhupo/agy-bot]
                        │     [Claude-to-IM ★2.9k / DuDuClaw]
                        │                                       [LazyGravity / TG-Suite] (脆：CDP)
                        │                                       [官方 Remote Control] (封闭 Web，无 IM)
                        │
                        ▼ 低（被动消息转发 / 单向遥控器）
```

### 总结：我们不做“另一个转发脚本”，也不做“重造桌面 IDE 的怪物”

1. **相对 `LazyGravity` / `antigravity-telegram-suite`**：彻底告别脆弱的 CDP 调试端口与 DOM 抓取，100% 走 Antigravity 官方 `Plugin + Sidecar + ConversationService + agentapi + Hooks + transcript.jsonl`。
2. **相对 `botmux` / `gaoshanyuhupo/agy-bot` / `DuDuClaw`**：零外部 `agy` CLI / `tmux` / Docker 依赖，不再与桌面 App 割裂——**手机飞书直接新建并无缝接力电脑 Antigravity App 里正在跑的真实会话**。
3. **相对 `dsh-superagent-prototype` / `OpenAI Dots` / `Grok Bot`**：把 DeepSeek Superagent 的 **Router + Worker / 注意力守恒**、Dots 的 **个人大总管与跨项目记忆**、以及 Grok Bot 的 **Routines 与 Human Handoff**，第一次以极简零配置的官方插件形态落到 **Antigravity 2.0 + 飞书（`lark-cli` 优先）** 生态上。
