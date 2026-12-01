/**
 * Lightweight, zero-warning persistent storage for agy-superagent (RFC-0001 v0.2 §8.1).
 *
 * Files under `~/.gemini/antigravity/plugin_data/agy-superagent/` (mode 0700):
 * - `state.json` (0600): atomic write via temp file + rename
 * - `audit.jsonl` (0600): append-only audit log with 2 MB rotation
 * - `PROFILE.md` (0600): single human-readable personal profile & project aliases
 * - `runtime.json` (0600): Sidecar port, 256-bit hook secret, PID & consumer PIDs
 * - `hook_events.jsonl` (0600): fallback queue drained on Sidecar boot
 */

import { existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_DEDUP_IDS = 1000;
const MAX_CARD_MAPPINGS = 500;
const MAX_AUDIT_BYTES = 2 * 1024 * 1024;

export const DEFAULT_PROFILE_TEMPLATE = `# SuperAgent Personal Profile

## 偏好与通知
- 默认响应语言：中文
- 静默时段（示例）：23:30-08:00（Phase 2 生效）

## 项目别名
<!-- 每行格式：- 别名: <Antigravity projectId>，用于 /new <别名> <任务> -->
<!-- 示例：- superagent: 00000000-0000-0000-0000-000000000000 -->

## 个人守则
- 仅在交付就绪、需要决策或遇到阻塞时发飞书通知，执行过程保持安静。
- 涉及破坏性命令或对外发送内容时，先请示确认。
`;

export function getSharedDataDir() {
  return (
    process.env.AGY_SUPERAGENT_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-superagent')
  );
}

export function createDefaultState() {
  return {
    version: 1,
    config: {
      enabled: true,
      larkCliPath: '',
      allowedOpenIds: [],
      defaultProjectId: '',
      defaultModel: 'pro',
      autonomyMode: 'off',
      maxWorkers: 3,
    },
    activeP2pTicketId: '',
    dedupIds: [],
    cardToTicket: {},
    tickets: {},
  };
}

/**
 * Extracts project alias mappings (`- alias: <projectId>`) from PROFILE.md.
 */
export function parseProjectAliases(markdown) {
  const aliases = {};
  const lines = String(markdown || '').split('\n');
  let inComment = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('<!--')) inComment = true;
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    const m = /^[-*]?\s*([a-zA-Z0-9_-]{2,28})\s*(?::|=|->|→)\s*([0-9a-zA-Z_-]{8,64})\b/.exec(line);
    if (m) {
      aliases[m[1].toLowerCase()] = m[2];
    }
  }
  return aliases;
}

let tmpSeq = 1;

async function atomicWriteFile(filePath, content, mode = 0o600) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${tmpSeq++}`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode });
  try {
    await chmod(tmpPath, mode);
  } catch {
    // ignore chmod failures on non-POSIX filesystems
  }
  await rename(tmpPath, filePath);
}

export class SuperAgentStore {
  constructor(dataDir = getSharedDataDir()) {
    this.dataDir = dataDir;
    this.statePath = join(dataDir, 'state.json');
    this.auditPath = join(dataDir, 'audit.jsonl');
    this.profilePath = join(dataDir, 'PROFILE.md');
    this.runtimePath = join(dataDir, 'runtime.json');
    this.hookFallbackPath = join(dataDir, 'hook_events.jsonl');

    this.state = createDefaultState();
    this.dedupSet = new Set();
    this.profileText = DEFAULT_PROFILE_TEMPLATE;
    this.projectAliases = {};

    this._initialized = false;
    this._writeChain = Promise.resolve();
    this._saveTimer = null;
    this._dirty = false;
  }

  async init() {
    if (this._initialized) return this.state;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await this._loadState();
    await this._loadProfile();
    this._initialized = true;
    return this.state;
  }

  async _loadState() {
    const defaults = createDefaultState();
    try {
      const raw = await readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = {
        version: 1,
        config: {
          ...defaults.config,
          ...(parsed?.config && typeof parsed.config === 'object' ? parsed.config : {}),
        },
        activeP2pTicketId: typeof parsed?.activeP2pTicketId === 'string' ? parsed.activeP2pTicketId : '',
        dedupIds: Array.isArray(parsed?.dedupIds) ? parsed.dedupIds.slice(-MAX_DEDUP_IDS) : [],
        cardToTicket: parsed?.cardToTicket && typeof parsed.cardToTicket === 'object' ? parsed.cardToTicket : {},
        tickets: parsed?.tickets && typeof parsed.tickets === 'object' ? parsed.tickets : {},
      };
      if (!Array.isArray(this.state.config.allowedOpenIds)) {
        this.state.config.allowedOpenIds = [];
      }
      this.state.config.maxWorkers = Math.max(1, Math.min(8, Number(this.state.config.maxWorkers) || 3));
    } catch {
      this.state = defaults;
      await this.flush();
    }
    this.dedupSet = new Set(this.state.dedupIds);
  }

  async _loadProfile() {
    try {
      this.profileText = await readFile(this.profilePath, 'utf8');
    } catch {
      this.profileText = DEFAULT_PROFILE_TEMPLATE;
      await atomicWriteFile(this.profilePath, this.profileText, 0o600);
    }
    this.projectAliases = parseProjectAliases(this.profileText);
  }

  scheduleSave() {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      void this.flush();
    }, 150);
    this._saveTimer.unref?.();
  }

  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
    const serialized = `${JSON.stringify(this.state, null, 2)}\n`;
    this._writeChain = this._writeChain
      .then(() => atomicWriteFile(this.statePath, serialized, 0o600))
      .catch(() => {});
    return this._writeChain;
  }

  hasDedup(id) {
    if (!id) return false;
    return this.dedupSet.has(id);
  }

  recordDedup(id) {
    if (!id || this.dedupSet.has(id)) return false;
    this.dedupSet.add(id);
    this.state.dedupIds.push(id);
    if (this.state.dedupIds.length > MAX_DEDUP_IDS) {
      const removed = this.state.dedupIds.splice(0, this.state.dedupIds.length - MAX_DEDUP_IDS);
      for (const oldId of removed) this.dedupSet.delete(oldId);
    }
    this.scheduleSave();
    return true;
  }

  mapCardToTicket(messageId, ticketId) {
    if (!messageId || !ticketId) return;
    this.state.cardToTicket[messageId] = ticketId;
    const keys = Object.keys(this.state.cardToTicket);
    if (keys.length > MAX_CARD_MAPPINGS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_CARD_MAPPINGS)) {
        delete this.state.cardToTicket[oldKey];
      }
    }
    this.scheduleSave();
  }

  getTicketIdForCard(messageId) {
    if (!messageId) return '';
    return this.state.cardToTicket[messageId] || '';
  }

  updateConfig(patch = {}) {
    const cfg = this.state.config;
    if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
    if (typeof patch.larkCliPath === 'string') cfg.larkCliPath = patch.larkCliPath.trim();
    if (Array.isArray(patch.allowedOpenIds)) {
      cfg.allowedOpenIds = [...new Set(patch.allowedOpenIds.map((s) => String(s).trim()).filter(Boolean))];
    }
    if (typeof patch.defaultProjectId === 'string') cfg.defaultProjectId = patch.defaultProjectId.trim();
    if (typeof patch.defaultModel === 'string' && patch.defaultModel.trim()) {
      cfg.defaultModel = patch.defaultModel.trim();
    }
    if (['off', 'observe', 'auto'].includes(patch.autonomyMode)) {
      cfg.autonomyMode = patch.autonomyMode;
    }
    if (patch.maxWorkers !== undefined) {
      const n = Number(patch.maxWorkers);
      if (Number.isFinite(n)) cfg.maxWorkers = Math.max(1, Math.min(8, Math.round(n)));
    }
    this.scheduleSave();
    return { ...cfg };
  }

  async readProfile() {
    try {
      this.profileText = await readFile(this.profilePath, 'utf8');
      this.projectAliases = parseProjectAliases(this.profileText);
    } catch {
      // keep cached
    }
    return this.profileText;
  }

  async writeProfile(markdown) {
    this.profileText = String(markdown || '');
    this.projectAliases = parseProjectAliases(this.profileText);
    await atomicWriteFile(this.profilePath, this.profileText, 0o600);
    return { text: this.profileText, projectAliases: { ...this.projectAliases } };
  }

  async appendAudit(entry) {
    try {
      if (existsSync(this.auditPath)) {
        const st = await stat(this.auditPath);
        if (st.size >= MAX_AUDIT_BYTES) {
          await rename(this.auditPath, `${this.auditPath}.1`).catch(() => {});
        }
      }
      const line = `${JSON.stringify({ ts: Date.now(), ...entry })}\n`;
      await appendFile(this.auditPath, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Never throw on audit failure
    }
  }

  async readRecentAudit(limit = 30) {
    try {
      const raw = await readFile(this.auditPath, 'utf8');
      const lines = raw.trim().split('\n').filter(Boolean);
      return lines
        .slice(-Math.max(1, limit))
        .reverse()
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async writeRuntime(info) {
    const payload = {
      pid: process.pid,
      port: Number(info.port || 0),
      secret: String(info.secret || ''),
      consumerPids: Array.isArray(info.consumerPids) ? info.consumerPids : [],
      updatedAt: Date.now(),
    };
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await atomicWriteFile(this.runtimePath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    return payload;
  }

  async readRuntime() {
    try {
      const raw = await readFile(this.runtimePath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async clearRuntime() {
    try {
      const current = await this.readRuntime();
      if (current && current.pid === process.pid) {
        await unlink(this.runtimePath);
      }
    } catch {
      // ignore
    }
  }

  /**
   * Atomically drains fallback hook events written to `hook_events.jsonl` while Sidecar was offline.
   */
  async drainFallbackHookEvents() {
    if (!existsSync(this.hookFallbackPath)) return [];
    const drainPath = `${this.hookFallbackPath}.drain.${process.pid}.${tmpSeq++}`;
    try {
      await rename(this.hookFallbackPath, drainPath);
    } catch {
      return [];
    }
    try {
      const raw = await readFile(drainPath, 'utf8');
      const events = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          events.push(JSON.parse(trimmed));
        } catch {
          // ignore malformed line
        }
      }
      return events;
    } catch {
      return [];
    } finally {
      await unlink(drainPath).catch(() => {});
    }
  }
}
