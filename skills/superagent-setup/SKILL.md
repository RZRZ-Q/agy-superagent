---
name: superagent-setup
description: "Guide setup, Owner whitelist confirmation, and Feishu/Lark callback diagnostics for the agy-superagent Antigravity 2.0 plugin. Use when the user asks to configure SuperAgent, connect Feishu, fix card.action.trigger callbacks, or diagnose lark-cli connectivity."
---

# SuperAgent Setup & Diagnostics Guide

Help the user get `agy-superagent` running end-to-end with zero infrastructure setup.

## Step 1: Verify `lark-cli` & Bot Identity

Run:

```bash
lark-cli auth status
```

Verify:
1. `identities.bot.status === "ready"` (`available: true`).
2. If not ready, guide the user to run `lark-cli config init` / `lark-cli auth login` per the `lark-shared` skill.
3. On macOS GUI launches, Antigravity Sidecar automatically checks `/opt/homebrew/bin/lark-cli`, `/usr/local/bin/lark-cli`, and `~/.local/bin/lark-cli`.

## Step 2: Confirm Owner Whitelist (Fail-Closed)

1. Open the **SuperAgent** panel in Antigravity's Auxiliary Pane.
2. When `allowedOpenIds` is empty and `lark-cli auth status` exposes `identities.user.openId`, the top banner offers a one-click **"一键设为唯一 Owner 并启动"** button.
3. Confirming sets Phase 1 Fail-Closed security: only that Owner's P2P direct messages (`chat_type === "p2p"`) with the bot are accepted; all other messages are silently dropped and logged to `audit.jsonl`.

## Step 3: Optional Card Button Callback (`card.action.trigger`)

SuperAgent's plain-text commands (`/sessions`, `/attach <序号>`, `/detach`, `/new [别名] <任务>`, `/status`, `/cancel`, `/help`) work immediately as soon as `im.message.receive_v1` is connected.

To also enable clicking interactive buttons inside Feishu cards:
1. Open the Feishu Developer Console for the configured app.
2. Navigate to **应用 → 事件与回调 → 回调配置** (Events & Callbacks → Callback Configuration).
3. Select **使用长连接接收回调** (WebSocket long connection) and subscribe to **`card.action.trigger`** (or scan the launcher URL shown in the SuperAgent Settings Drawer).
4. Click **重连通道** and then **发送飞书自检卡** in the Settings Drawer to verify the button callback + `im messages patch` in-place refresh loop.

## Step 4: Configure Project Aliases (`PROFILE.md`)

In the Settings Drawer (or `~/.gemini/antigravity/plugin_data/agy-superagent/PROFILE.md`), add project aliases under `## 项目别名`:

```markdown
- myproj: <project-uuid>
```

Then in Feishu P2P chat, `/new myproj Fix the login race condition` creates a Managed Worker directly inside that project.
