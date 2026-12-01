/**
 * Native Antigravity 2.0 Execution Adapter (`ConversationService` + async `agentapi`).
 *
 * Strictly adheres to AGENTS.md & RFC-0001 v0.2:
 * - Zero Host Patch / Zero CDP / Zero external `agy` CLI
 * - Zero `execFileSync` (all `agentapi` calls run in an async concurrency pool)
 * - Supports both Mode A (`Managed Worker`) and Mode B (`Attached Desktop Session`)
 * - Zero-prompt attachment staging directly into `~/.gemini/antigravity/brain/<convId>/inbox/`
 */

import { execFile } from 'node:child_process';
import { extname, join } from 'node:path';
import {
  getOrCreateInboxDir,
  hydrateFullStep,
  isValidConversationId,
  readLatestReplySummary,
  readTranscriptIncremental,
  scanTurnArtifacts,
} from './transcript.mjs';

const LS_TIMEOUT_MS = 4000;
const AGENTAPI_TIMEOUT_MS = 30000;

class AsyncExecPool {
  constructor(concurrency = 2) {
    this.concurrency = concurrency;
    this.active = 0;
    this.queue = [];
  }

  run(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this._drain();
    });
  }

  _drain() {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      this.active += 1;
      Promise.resolve()
        .then(item.fn)
        .then(item.resolve, item.reject)
        .finally(() => {
          this.active -= 1;
          this._drain();
        });
    }
  }
}

let attachSeq = 1;

export function sanitizeAttachmentFilename(rawName = '', fileKey = '', type = 'file') {
  const base = String(rawName || '').trim().split(/[\\/]/).pop() || '';
  const cleaned = base.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_').replace(/^\.+/, '');
  const ext = extname(cleaned);
  const stamp = `${Date.now().toString(36)}-${attachSeq++}`;

  if (cleaned && cleaned.length <= 80) {
    const stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
    const safeExt = ext || (type === 'image' ? '.png' : '');
    return `${stamp}_${stem.slice(0, 48)}${safeExt}`;
  }
  const keyStem = String(fileKey || 'attachment').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'att';
  const fallbackExt = type === 'image' ? '.png' : '.bin';
  return `${stamp}_${keyStem}${fallbackExt}`;
}

export function composePromptWithAttachments(userText, stagedFiles = []) {
  const baseText = String(userText || '').trim();
  if (!stagedFiles || stagedFiles.length === 0) return baseText;

  const lines = [];
  if (baseText) {
    lines.push(baseText);
    lines.push('');
  } else {
    lines.push('用户通过飞书发送了以下附件，请直接使用 read_file 读取内容并回复处理结果：');
    lines.push('');
  }
  lines.push('[飞书附件已落盘至当前会话免弹窗收件箱，请用 read_file 原生读取]');
  for (const f of stagedFiles) {
    lines.push(`- (${f.type === 'image' ? '图片' : '文件'}) ${f.savedPath}`);
  }
  return lines.join('\n');
}

export class AntigravityExecutor {
  constructor({
    lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '',
    csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
    agentApiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE || '',
    defaultProjectId = process.env.ANTIGRAVITY_PROJECT_ID || '',
    brainRoot = '',
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.lsAddress = lsAddress;
    this.csrfToken = csrfToken;
    this.agentApiExe = agentApiExe;
    this.defaultProjectId = defaultProjectId;
    this.brainRoot = brainRoot;
    this.fetchImpl = fetchImpl;
    this.pool = new AsyncExecPool(2);
    this._listCache = { ts: 0, list: [] };
  }

  hasLanguageServer() {
    return Boolean(this.lsAddress && this.csrfToken);
  }

  hasAgentApi() {
    return Boolean(this.agentApiExe);
  }

  async _callConversationService(method, body = {}, timeoutMs = LS_TIMEOUT_MS) {
    if (!this.lsAddress || !this.csrfToken) {
      return { ok: false, status: 0, data: null, error: 'ANTIGRAVITY_LS_ADDRESS / CSRF token unavailable' };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(
        `http://${this.lsAddress}/product.v1.ConversationService/${method}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': this.csrfToken,
          },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        }
      );
      clearTimeout(timer);
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { raw: text };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          data,
          error: data?.message || `ConversationService/${method} HTTP ${res.status}`,
        };
      }
      return { ok: true, status: res.status, data, error: '' };
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, status: 0, data: null, error: err?.message || String(err) };
    }
  }

  _normalizeConversation(c) {
    if (!c || typeof c !== 'object') return null;
    const id = String(c.id || '');
    if (!id) return null;
    return {
      conversationId: id,
      title: c.annotations?.title || c.state?.summary || `Session ${id.slice(0, 8)}`,
      projectId: String(c.metadata?.projectId || ''),
      parentConversationId: String(c.metadata?.parentConversationId || ''),
      rootConversationId: String(c.metadata?.rootConversationId || ''),
      tags: Array.isArray(c.metadata?.tags) ? c.metadata.tags : [],
      runState: String(c.state?.runState || 'RUN_STATE_IDLE'),
      archived: Boolean(c.annotations?.archived),
      updateTimeMs: c.state?.updateTime ? Date.parse(c.state.updateTime) || 0 : 0,
    };
  }

  async listConversations({ pageSize = 15, includeArchived = false, projectId = '', tags = null, force = false } = {}) {
    const now = Date.now();
    if (!force && !projectId && !tags && now - this._listCache.ts < 1500 && this._listCache.list.length > 0) {
      return this._listCache.list;
    }

    const body = { pageSize, includeArchived };
    if (projectId) body.projectId = projectId;
    if (Array.isArray(tags) && tags.length > 0) body.tags = tags;

    const res = await this._callConversationService('ListConversations', body);
    if (!res.ok) {
      return this._listCache.list;
    }
    const rawList = Array.isArray(res.data?.conversations) ? res.data.conversations : [];
    const normalized = rawList.map((c) => this._normalizeConversation(c)).filter(Boolean);
    if (!projectId && !tags) {
      this._listCache = { ts: now, list: normalized };
    }
    return normalized;
  }

  async getConversation(conversationId) {
    if (!isValidConversationId(conversationId)) {
      return { ok: false, conversation: null, error: 'invalid conversationId' };
    }
    const res = await this._callConversationService('GetConversation', { conversationId });
    if (!res.ok) {
      return { ok: false, conversation: null, error: res.error };
    }
    // GetConversation returns the Conversation directly at top level (verified in M0),
    // while CreateConversation wraps it under `.conversation`. Support both safely.
    const raw = res.data?.conversation || res.data;
    const conv = this._normalizeConversation(raw);
    return { ok: Boolean(conv), conversation: conv, error: conv ? '' : 'empty conversation response' };
  }

  /**
   * Creates a new Antigravity conversation.
   * When `prompt` is empty/omitted, creates an empty idle conversation (for zero-prompt attachment staging).
   */
  async createConversation({ projectId = '', title = '', model = 'pro', tags = [], prompt = '' } = {}) {
    const body = {};
    const targetProject = projectId || this.defaultProjectId;
    if (targetProject) body.projectId = targetProject;
    if (title) body.title = title;
    if (model) body.model = model;
    if (Array.isArray(tags) && tags.length > 0) body.tags = tags;
    if (prompt && String(prompt).trim()) {
      body.prompt = [{ text: String(prompt) }];
    }

    const res = await this._callConversationService('CreateConversation', body, 10000);
    if (!res.ok) {
      return { ok: false, conversationId: '', conversation: null, error: res.error };
    }
    const raw = res.data?.conversation || res.data;
    const conv = this._normalizeConversation(raw);
    return {
      ok: Boolean(conv?.conversationId),
      conversationId: conv?.conversationId || '',
      conversation: conv,
      error: conv ? '' : 'CreateConversation returned no id',
    };
  }

  async updateConversation(conversationId, annotations = {}) {
    if (!isValidConversationId(conversationId)) {
      return { ok: false, error: 'invalid conversationId' };
    }
    return this._callConversationService('UpdateConversation', { conversationId, annotations });
  }

  async execAgentApiAsync(args, { projectId = '', timeoutMs = AGENTAPI_TIMEOUT_MS } = {}) {
    const env = { ...process.env };
    if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
    const file = this.agentApiExe || 'agentapi';
    const execArgs = this.agentApiExe ? ['agentapi', ...args] : args;

    return this.pool.run(
      () =>
        new Promise((resolve) => {
          execFile(
            file,
            execArgs,
            {
              env,
              timeout: timeoutMs,
              maxBuffer: 2 * 1024 * 1024,
              encoding: 'utf8',
            },
            (err, stdout, stderr) => {
              const outStr = String(stdout || '').trim();
              const errStr = String(stderr || '').trim();
              if (err) {
                resolve({
                  ok: false,
                  data: null,
                  error: errStr || err.message || 'agentapi failed',
                });
                return;
              }
              let parsed = {};
              if (outStr) {
                try {
                  parsed = JSON.parse(outStr);
                } catch {
                  parsed = { raw: outStr };
                }
              }
              resolve({ ok: true, data: parsed, error: '' });
            }
          );
        })
    );
  }

  async sendMessage(conversationId, content, { title = 'Feishu message', projectId = '' } = {}) {
    if (!isValidConversationId(conversationId)) {
      return { ok: false, error: 'invalid conversationId' };
    }
    const args = ['send-message'];
    if (title) args.push(`--title=${title}`);
    args.push(conversationId, String(content || ''));
    return this.execAgentApiAsync(args, { projectId });
  }

  async newConversationCli(prompt, { model = 'pro', title = '', projectId = '' } = {}) {
    const args = ['new-conversation'];
    if (model) args.push(`--model=${model}`);
    if (title) args.push(`--title=${title}`);
    args.push(String(prompt || ''));
    return this.execAgentApiAsync(args, { projectId });
  }

  async getConversationMetadata(conversationId) {
    if (!isValidConversationId(conversationId)) {
      return { ok: false, data: null, error: 'invalid conversationId' };
    }
    return this.execAgentApiAsync(['get-conversation-metadata', conversationId]);
  }

  async ensureInboxDir(conversationId) {
    return getOrCreateInboxDir(conversationId, { brainRoot: this.brainRoot });
  }

  async readTranscriptIncremental(conversationId, cursor) {
    return readTranscriptIncremental(conversationId, cursor, { brainRoot: this.brainRoot });
  }

  async hydrateFullStep(conversationId, stepIndex) {
    return hydrateFullStep(conversationId, stepIndex, { brainRoot: this.brainRoot });
  }

  async readLatestReplySummary(conversationId) {
    return readLatestReplySummary(conversationId, { brainRoot: this.brainRoot });
  }

  async scanTurnArtifacts(conversationId, sinceMs) {
    return scanTurnArtifacts(conversationId, sinceMs, { brainRoot: this.brainRoot });
  }

  async discoverProjects() {
    const convs = await this.listConversations({ pageSize: 30, includeArchived: false });
    const seen = new Map();
    if (this.defaultProjectId) {
      seen.set(this.defaultProjectId, {
        projectId: this.defaultProjectId,
        sampleTitle: '当前工作区项目',
        count: 0,
      });
    }
    for (const c of convs) {
      if (!c.projectId) continue;
      const cur = seen.get(c.projectId) || {
        projectId: c.projectId,
        sampleTitle: c.title,
        count: 0,
      };
      cur.count += 1;
      seen.set(c.projectId, cur);
    }
    return [...seen.values()];
  }

  getInboxPathPreview(conversationId, safeFilename) {
    return join('brain', conversationId, 'inbox', safeFilename);
  }
}
