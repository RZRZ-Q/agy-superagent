# agy-superagent

> **Google Antigravity 2.0 原生 Personal Super-Agent（个人超级智能体）插件**  
> 融合 DeepSeek Superagent 的 **Router + Worker / 注意力守恒** 范式、OpenAI Dots 的 **常驻个人总管 + 跨项目记忆** 理念，以及 Antigravity 2.0 的 **原生 Sidecar + ConversationService + Hooks** 能力，通过飞书 / Lark 随时随地驱动本机真实开发会话。

![Status](https://img.shields.io/badge/status-Phase%201%20MVP%20Ready-success)
![Runtime](https://img.shields.io/badge/runtime-Antigravity%202.0%20Native%20Plugin-111827)
![IM](https://img.shields.io/badge/IM-Feishu%20%2F%20Lark%20(lark--cli%20first)-00D6B9)
![License](https://img.shields.io/badge/license-MIT-green)

---

## 核心理念

**消耗最少的人类注意力，交付最大的工作价值。**

1. **不是简单的聊天转发器，而是 Personal Super-Agent**：你在飞书里只需面对一个专属个人总管（Router）；日常琐事直接处理，重型编码与研究自动派发给隔离的 Antigravity Worker 会话并行推进，仅在需要决策、遇到阻塞或产物就绪时推送高信号卡片。
2. **与 Antigravity 2.0 桌面 App 零割裂双向同步**：零宿主补丁（Zero Host Patch）、零 CDP DOM 劫持、零外部 `agy` CLI 依赖。手机飞书既可新建任务会话，也能一键接管/续聊桌面 App 里正在运行的真实会话，回到电脑前上下文 100% 连续。
3. **免公网 IP、真·零配置起步**：优先复用本机已认证的 `lark-cli`（WebSocket 长连接事件流 + `im messages patch` 原地刷卡 + 自动识别本人 `open_id` 预填白名单），零公网端口即可秒级跑通；后续平滑扩展飞书官方 Node SDK、Telegram、Discord 与无头服务器模式。

---

## 文档导航（按顺序阅读）

| 文档 | 内容摘要 | 状态 |
| :--- | :--- | :--- |
| [**`docs/00-rfc-architecture.md`**](./docs/00-rfc-architecture.md) | **RFC-0001 完整架构设计（`v0.2` 已评审定稿）**：设计哲学、领域模型与状态机、`lark-cli` 通道契约、Antigravity 原生执行层、个人档案/安全分级/例行巡检、精简侧边栏 Attention Panel UI 与实施计划 | 已定稿 (`v0.2`) |
| [**`docs/01-competitor-analysis.md`**](./docs/01-competitor-analysis.md) | **竞品与前沿范式深度拆解**：对比 Grok Bot、OpenAI Dots (+ Codex)、DeepSeek `dsh-superagent-prototype`、DeerFlow 2.0、`gaoshanyuhupo/agy-bot` 源码级拆解及主流 Coding-Agent IM 桥接工具 | 已完成 |
| [**`AGENTS.md`**](./AGENTS.md) | 仓库工程规范、Antigravity & `lark-cli` 已核验的底层契约速查，以及进入编码阶段的约束清单 | 已就绪 |

---

## 快速安装与验证

```bash
# 1. 软链安装至 Antigravity 插件目录
ln -sfn "$(pwd)" ~/.gemini/config/plugins/agy-superagent

# 2. 运行全量契约与端到端冒烟测试（零外部副作用）
node test/smoke.mjs
```

安装后在 Antigravity 侧边栏打开 **SuperAgent** 面板：
1. 若本机 `lark-cli auth status` 已就绪，面板顶部会自动识别本人飞书账号并提供 **「一键设为唯一 Owner 并启动」**；
2. 点击右上角 `⚙️` 进入设置与诊断抽屉，可发送 **飞书自检卡**、管理默认项目与编辑 `PROFILE.md`。

---

## 当前进度

- [x] 生态调研、竞品源码拆解与底层官方契约核验（Antigravity `ConversationService` / `agentapi` / `Hooks` / `transcript.jsonl` + `lark-cli` Event/Card Schema）
- [x] RFC-0001 完整架构设计与竞品分析文档落盘（`v0.2` 定稿）
- [x] Milestone 0：本机 `lark-cli` 双流握手与 `ConversationService` / `transcript.jsonl` 链路实测验证
- [x] Phase 1 MVP：插件清单与跨 `cwd` 安全 Hook、`lark-cli` + Card 2.0 通道、Antigravity 原生执行层与 `byteOffset` 增量解析、窄栏单屏 Attention Panel UI 与 `test/smoke.mjs` 自动化冒烟测试
- [ ] Phase 2：Smart Path Flash 分诊、`off/observe/auto` 定时 Routines、Opt-in `PreToolUse` 远程审批与 `@larksuiteoapi/node-sdk` 通用飞书适配器

---

## License

[MIT](./LICENSE)
