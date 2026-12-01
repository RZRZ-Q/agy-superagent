/**
 * Feishu / Lark Channel Adapter backed by local `lark-cli` (Phase 1).
 *
 * Strictly enforces RFC-0001 v0.2 & AGENTS.md contracts:
 * - Explicit macOS GUI PATH resolution (/opt/homebrew/bin/lark-cli fallback)
 * - Zero execFileSync (all commands go through async execFile pool, concurrency = 2)
 * - Zero-config Owner discovery via `lark-cli auth status`
 * - Dual event consume subprocesses (im.message.receive_v1 + card.action.trigger)
 *   with open stdin, stderr ready-marker handshake, graceful failed_precondition
 *   degradation, and clean stdin.end() + SIGTERM shutdown (NEVER kill -9)
 * - In-place Card 2.0 updates via `im messages patch`
 * - Zero-prompt attachment download into caller-specified `brain/<convId>/inbox/`
 */

import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { clampCardJson } from './lark-cards.mjs';

const DEFAULT_TIMEOUT_MS = 30000;
const POOL_CONCURRENCY = 2;

class AsyncCommandPool {
  constructor(concurrency = POOL_CONCURRENCY) {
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

async function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveLarkCliPath(customPath = '') {
  const candidates = [];
  if (process.env.LARK_CLI_BIN) candidates.push(process.env.LARK_CLI_BIN);
  if (customPath) candidates.push(customPath);

  const envPath = process.env.PATH || '';
  for (const dir of envPath.split(':')) {
    if (dir) candidates.push(join(dir, 'lark-cli'));
  }

  candidates.push(
    '/opt/homebrew/bin/lark-cli',
    '/usr/local/bin/lark-cli',
    join(homedir(), '.local', 'bin', 'lark-cli')
  );

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (await isExecutable(cand)) return cand;
  }
  return '';
}

function tryParseJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLI outputs emit logs before a JSON envelope; extract last JSON object block.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function parseJsonErrorEnvelope(stderr) {
  const parsed = tryParseJson(stderr);
  if (parsed && parsed.ok === false && parsed.error) {
    return {
      type: String(parsed.error.type || 'unknown'),
      subtype: String(parsed.error.subtype || ''),
      message: String(parsed.error.message || ''),
      hint: String(parsed.error.hint || ''),
      missingScopes: Array.isArray(parsed.error.missing_scopes) ? parsed.error.missing_scopes : [],
    };
  }
  return null;
}

/**
 * Extracts attachment resource keys from lark-cli convertlib-rendered message content.
 * Never blindly JSON.parse()s non-interactive content.
 */
export function extractMessageAttachments(ev) {
  const msgType = String(ev?.message_type || '');
  const content = typeof ev?.content === 'string' ? ev.content : '';
  const found = [];
  const seenKeys = new Set();

  const add = (fileKey, type, filename = '') => {
    if (!fileKey || seenKeys.has(fileKey)) return;
    seenKeys.add(fileKey);
    found.push({ fileKey, type, filename: filename || '' });
  };

  // Match XML-ish convertlib tags first to preserve original filenames when present
  // e.g. <file key="file_v3_xxx" name="report.pdf"/> or <audio key="file_v3_xxx" .../>
  const tagRe = /<(file|audio|video|media|image|img)\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(content)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = m[2] || '';
    const keyM = /(?:key|file_key|image_key)\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const nameM = /(?:name|file_name|filename)\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (keyM) {
      const key = keyM[1];
      const type = (tag === 'image' || tag === 'img' || key.startsWith('img_')) ? 'image' : 'file';
      add(key, type, nameM ? nameM[1] : '');
    }
  }

  // Fallback token scan for img_xxx / file_xxx anywhere in pre-rendered markdown/text
  if (['image', 'file', 'audio', 'media', 'post'].includes(msgType)) {
    for (const imgMatch of content.matchAll(/\b(img_[A-Za-z0-9_-]{6,})\b/g)) {
      add(imgMatch[1], 'image', '');
    }
    for (const fileMatch of content.matchAll(/\b(file_[A-Za-z0-9_-]{6,})\b/g)) {
      add(fileMatch[1], 'file', '');
    }
  }

  return found;
}

function normalizeMessageEvent(raw) {
  const messageId = String(raw?.message_id || raw?.id || '');
  const messageType = String(raw?.message_type || 'text');
  const content = typeof raw?.content === 'string' ? raw.content : '';
  return {
    kind: 'im.message.receive_v1',
    dedupKey: messageId,
    messageId,
    eventId: String(raw?.event_id || ''),
    chatId: String(raw?.chat_id || ''),
    chatType: String(raw?.chat_type || ''),
    senderId: String(raw?.sender_id || ''),
    senderType: String(raw?.sender_type || ''),
    messageType,
    content,
    replyTo: String(raw?.reply_to || ''),
    rootId: String(raw?.root_id || ''),
    threadId: String(raw?.thread_id || ''),
    mentions: Array.isArray(raw?.mentions) ? raw.mentions : [],
    attachments: extractMessageAttachments({ message_type: messageType, content }),
    timestamp: Number(raw?.timestamp || raw?.create_time || Date.now()),
  };
}

function normalizeCardActionEvent(raw) {
  const parseMaybeJson = (val) => {
    if (val && typeof val === 'object') return val;
    if (typeof val !== 'string' || !val.trim()) return null;
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  };
  const eventId = String(raw?.event_id || '');
  return {
    kind: 'card.action.trigger',
    dedupKey: eventId,
    eventId,
    operatorId: String(raw?.operator_id || ''),
    messageId: String(raw?.message_id || ''),
    chatId: String(raw?.chat_id || ''),
    host: String(raw?.host || ''),
    actionTag: String(raw?.action_tag || ''),
    actionName: String(raw?.action_name || ''),
    actionValue: parseMaybeJson(raw?.action_value),
    formValue: parseMaybeJson(raw?.form_value),
    option: String(raw?.option || ''),
    options: String(raw?.options || ''),
    inputValue: String(raw?.input_value || ''),
    checked: typeof raw?.checked === 'boolean' ? raw.checked : undefined,
    token: String(raw?.token || ''),
    timestamp: Number(raw?.timestamp || Date.now()),
  };
}

export class LarkCliChannel {
  constructor({
    customPath = '',
    onMessage = () => {},
    onCardAction = () => {},
    onStatusChange = () => {},
    onPidsChange = () => {},
    log = () => {},
  } = {}) {
    this.customPath = customPath;
    this.onMessage = onMessage;
    this.onCardAction = onCardAction;
    this.onStatusChange = onStatusChange;
    this.onPidsChange = onPidsChange;
    this.log = log;

    this.binPath = '';
    this.pool = new AsyncCommandPool(POOL_CONCURRENCY);
    this.stopping = false;
    this.started = false;

    this.auth = {
      checked: false,
      botReady: false,
      botMessage: '',
      userOpenId: '',
      userName: '',
      brand: 'feishu',
      error: '',
    };

    this.consumers = {
      'im.message.receive_v1': this._createConsumerState('im.message.receive_v1'),
      'card.action.trigger': this._createConsumerState('card.action.trigger'),
    };
  }

  _createConsumerState(eventKey) {
    return {
      eventKey,
      status: 'stopped', // stopped | starting | ready | unsubscribed | error
      child: null,
      pid: 0,
      backoffMs: 3000,
      reconnectTimer: null,
      readyAt: 0,
      lastError: '',
      hint: '',
      eventCount: 0,
    };
  }

  setCustomPath(pathStr) {
    this.customPath = String(pathStr || '').trim();
  }

  getConsumerPids() {
    return Object.values(this.consumers)
      .map((c) => c.pid)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  }

  getStatusSnapshot() {
    const msg = this.consumers['im.message.receive_v1'];
    const card = this.consumers['card.action.trigger'];
    return {
      binPath: this.binPath,
      auth: { ...this.auth },
      messageStream: {
        status: msg.status,
        pid: msg.pid,
        readyAt: msg.readyAt,
        lastError: msg.lastError,
        hint: msg.hint,
        eventCount: msg.eventCount,
      },
      cardStream: {
        status: card.status,
        pid: card.pid,
        readyAt: card.readyAt,
        lastError: card.lastError,
        hint: card.hint,
        eventCount: card.eventCount,
      },
    };
  }

  _notifyStatus() {
    try {
      this.onStatusChange(this.getStatusSnapshot());
    } catch {
      // ignore listener errors
    }
  }

  _notifyPids() {
    try {
      this.onPidsChange(this.getConsumerPids());
    } catch {
      // ignore
    }
  }

  async ensureBinary() {
    if (this.binPath && (await isExecutable(this.binPath))) {
      return this.binPath;
    }
    this.binPath = await resolveLarkCliPath(this.customPath);
    return this.binPath;
  }

  async runLarkCliAsync(args, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const bin = await this.ensureBinary();
    if (!bin) {
      return {
        ok: false,
        data: null,
        raw: '',
        stderr: '',
        error: '未找到 lark-cli 可执行文件，请先安装或在设置中指定路径',
      };
    }

    return this.pool.run(
      () =>
        new Promise((resolve) => {
          execFile(
            bin,
            args,
            {
              cwd,
              timeout: timeoutMs,
              maxBuffer: 4 * 1024 * 1024,
              encoding: 'utf8',
              env: { ...process.env },
            },
            (err, stdout, stderr) => {
              const outStr = String(stdout || '');
              const errStr = String(stderr || '');
              const parsedOut = tryParseJson(outStr);
              const parsedErr = parseJsonErrorEnvelope(errStr) || parseJsonErrorEnvelope(outStr);

              if (err || parsedErr || parsedOut?.ok === false) {
                const msg =
                  parsedErr?.message ||
                  parsedOut?.error?.message ||
                  errStr.trim() ||
                  err?.message ||
                  'lark-cli command failed';
                resolve({
                  ok: false,
                  data: parsedOut?.data ?? parsedOut ?? null,
                  raw: outStr,
                  stderr: errStr,
                  error: msg,
                  errorEnvelope: parsedErr || parsedOut?.error || null,
                });
                return;
              }

              resolve({
                ok: true,
                data: parsedOut?.data ?? parsedOut ?? null,
                raw: outStr,
                stderr: errStr,
                error: '',
              });
            }
          );
        })
    );
  }

  async checkAuthStatus() {
    const bin = await this.ensureBinary();
    if (!bin) {
      this.auth = {
        checked: true,
        botReady: false,
        botMessage: 'lark-cli 未安装或不在 PATH 中',
        userOpenId: '',
        userName: '',
        brand: 'feishu',
        error: 'lark-cli not found',
      };
      this._notifyStatus();
      return this.auth;
    }

    const res = await this.runLarkCliAsync(['auth', 'status'], { timeoutMs: 12000 });
    const parsed = tryParseJson(res.raw);
    if (!res.ok || !parsed) {
      this.auth = {
        checked: true,
        botReady: false,
        botMessage: res.error || '无法读取 lark-cli 认证状态',
        userOpenId: '',
        userName: '',
        brand: 'feishu',
        error: res.error || 'auth status failed',
      };
      this._notifyStatus();
      return this.auth;
    }

    const bot = parsed.identities?.bot || {};
    const user = parsed.identities?.user || {};
    this.auth = {
      checked: true,
      botReady: Boolean(bot.available === true || bot.status === 'ready'),
      botMessage: String(bot.message || bot.status || ''),
      userOpenId: typeof user.openId === 'string' ? user.openId : '',
      userName: typeof user.userName === 'string' ? user.userName : '',
      brand: String(parsed.brand || 'feishu'),
      error: '',
    };
    this._notifyStatus();
    return this.auth;
  }

  async startConsumers() {
    this.stopping = false;
    this.started = true;
    const bin = await this.ensureBinary();
    if (!bin) {
      for (const state of Object.values(this.consumers)) {
        state.status = 'error';
        state.lastError = '未找到 lark-cli';
      }
      this._notifyStatus();
      return false;
    }

    if (!this.auth.checked) {
      await this.checkAuthStatus();
    }
    if (!this.auth.botReady) {
      for (const state of Object.values(this.consumers)) {
        state.status = 'error';
        state.lastError = this.auth.botMessage || 'Bot 身份未就绪';
      }
      this._notifyStatus();
      return false;
    }

    this._spawnConsumer('im.message.receive_v1');
    this._spawnConsumer('card.action.trigger');
    return true;
  }

  _spawnConsumer(eventKey) {
    const st = this.consumers[eventKey];
    if (!st || this.stopping) return;
    if (st.reconnectTimer) {
      clearTimeout(st.reconnectTimer);
      st.reconnectTimer = null;
    }
    if (st.child && !st.child.killed && st.child.exitCode === null) return;

    st.status = 'starting';
    st.lastError = '';
    st.hint = '';
    this._notifyStatus();

    const child = spawn(this.binPath, ['event', 'consume', eventKey, '--as', 'bot'], {
      stdio: ['pipe', 'pipe', 'pipe'], // Keep stdin open so unbounded consume stays alive!
      env: { ...process.env },
    });

    st.child = child;
    st.pid = child.pid || 0;
    this._notifyPids();

    let stdoutBuf = '';
    let stderrFull = '';
    let stderrLineBuf = '';
    const readyMarker = `[event] ready event_key=${eventKey}`;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        st.eventCount += 1;
        if (eventKey === 'im.message.receive_v1') {
          const ev = normalizeMessageEvent(obj);
          if (ev.senderType === 'app' || ev.senderType === 'bot') continue;
          if (!ev.messageId) continue;
          Promise.resolve(this.onMessage(ev)).catch((e) => {
            this.log('warn', `onMessage error: ${e?.message || e}`);
          });
        } else if (eventKey === 'card.action.trigger') {
          const ev = normalizeCardActionEvent(obj);
          if (!ev.eventId) continue;
          Promise.resolve(this.onCardAction(ev)).catch((e) => {
            this.log('warn', `onCardAction error: ${e?.message || e}`);
          });
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrFull += chunk;
      if (stderrFull.length > 8192) stderrFull = stderrFull.slice(-4096);
      stderrLineBuf += chunk;
      let idx;
      while ((idx = stderrLineBuf.indexOf('\n')) !== -1) {
        const line = stderrLineBuf.slice(0, idx).trim();
        stderrLineBuf = stderrLineBuf.slice(idx + 1);
        if (line.includes(readyMarker) && st.status !== 'ready') {
          st.status = 'ready';
          st.readyAt = Date.now();
          st.backoffMs = 3000;
          st.lastError = '';
          st.hint = '';
          this.log('info', `[lark-cli] consumer ready: ${eventKey} (pid=${st.pid})`);
          this._notifyStatus();
        }
      }
    });

    child.on('error', (err) => {
      st.lastError = err?.message || String(err);
      st.status = 'error';
      this._notifyStatus();
    });

    child.on('close', (code) => {
      if (st.child === child) {
        st.child = null;
        st.pid = 0;
        this._notifyPids();
      }
      if (this.stopping) {
        st.status = 'stopped';
        this._notifyStatus();
        return;
      }

      const envErr = parseJsonErrorEnvelope(stderrFull);
      if (envErr) {
        st.lastError = envErr.message || `exit ${code}`;
        st.hint = envErr.hint || '';
        if (
          eventKey === 'card.action.trigger' &&
          (envErr.subtype === 'failed_precondition' || envErr.type === 'validation')
        ) {
          // Graceful degradation (ADR D2): card callback not yet subscribed in Feishu console.
          st.status = 'unsubscribed';
          this.log('info', `[lark-cli] card.action.trigger not subscribed; text commands remain active.`);
          this._notifyStatus();
          return;
        }
        if (code === 3 || envErr.subtype === 'missing_scope') {
          st.status = 'error';
          this._notifyStatus();
          return;
        }
      } else if (code !== 0) {
        st.lastError = stderrFull.trim().slice(-240) || `consumer exited (${code})`;
      }

      st.status = 'error';
      this._notifyStatus();

      const delay = st.backoffMs;
      st.backoffMs = Math.min(60000, Math.round(st.backoffMs * 1.8));
      st.reconnectTimer = setTimeout(() => {
        st.reconnectTimer = null;
        if (!this.stopping && this.started) {
          this._spawnConsumer(eventKey);
        }
      }, delay);
      st.reconnectTimer.unref?.();
    });
  }

  /**
   * Graceful shutdown: closes stdin AND sends SIGTERM. NEVER calls SIGKILL.
   */
  async stopConsumers() {
    this.stopping = true;
    this.started = false;
    const waits = [];
    for (const st of Object.values(this.consumers)) {
      if (st.reconnectTimer) {
        clearTimeout(st.reconnectTimer);
        st.reconnectTimer = null;
      }
      const child = st.child;
      if (!child || child.exitCode !== null) {
        st.child = null;
        st.pid = 0;
        st.status = 'stopped';
        continue;
      }
      waits.push(
        new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 3000);
          timer.unref?.();
          child.once('close', done);
          try {
            child.stdin?.end();
          } catch {
            // ignore
          }
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        })
      );
    }
    await Promise.all(waits);
    this._notifyPids();
    this._notifyStatus();
  }

  async reconnect() {
    await this.stopConsumers();
    await this.checkAuthStatus();
    return this.startConsumers();
  }

  // -------------------------------------------------------------------------
  // Outbound Card & Media Operations (all async via pool)
  // -------------------------------------------------------------------------

  async sendCard({ chatId, userId, card, idempotencyKey = '' }) {
    const targetArgs = chatId ? ['--chat-id', chatId] : userId ? ['--user-id', userId] : null;
    if (!targetArgs) return { ok: false, error: 'missing chatId or userId' };

    const cardJson = clampCardJson(card);
    const args = ['im', '+messages-send', ...targetArgs, '--msg-type', 'interactive', '--content', cardJson, '--as', 'bot'];
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey.slice(0, 50));

    const res = await this.runLarkCliAsync(args);
    const messageId = String(res.data?.message_id || '');
    return {
      ok: res.ok && Boolean(messageId),
      messageId,
      chatId: String(res.data?.chat_id || chatId || ''),
      error: res.error || '',
    };
  }

  async replyCard({ messageId, card, replyInThread = false, idempotencyKey = '' }) {
    if (!messageId) return { ok: false, error: 'missing messageId' };
    const cardJson = clampCardJson(card);
    const args = ['im', '+messages-reply', '--message-id', messageId, '--msg-type', 'interactive', '--content', cardJson, '--as', 'bot'];
    if (replyInThread) args.push('--reply-in-thread');
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey.slice(0, 50));

    const res = await this.runLarkCliAsync(args);
    const newMsgId = String(res.data?.message_id || '');
    return {
      ok: res.ok && Boolean(newMsgId),
      messageId: newMsgId,
      chatId: String(res.data?.chat_id || ''),
      error: res.error || '',
    };
  }

  async patchCard({ messageId, card }) {
    if (!messageId) return { ok: false, fallbackNeeded: true, error: 'missing messageId' };
    const cardJson = clampCardJson(card);
    const dataPayload = JSON.stringify({ content: cardJson });
    const res = await this.runLarkCliAsync([
      'im',
      'messages',
      'patch',
      '--message-id',
      messageId,
      '--data',
      dataPayload,
      '--as',
      'bot',
    ]);
    if (res.ok) {
      return { ok: true, fallbackNeeded: false, error: '' };
    }
    const errText = `${res.error} ${res.stderr}`.toLowerCase();
    const fallbackNeeded =
      /14\s*day|withdrawn|deleted|not\s*found|recalled|230011|230072|230099/i.test(errText);
    return {
      ok: false,
      fallbackNeeded,
      error: res.error || 'patch card failed',
    };
  }

  async sendFile({ chatId, userId, filePath, replyToMessageId = '' }) {
    const dir = dirname(filePath);
    const rel = `./${basename(filePath)}`;
    const args = replyToMessageId
      ? ['im', '+messages-reply', '--message-id', replyToMessageId, '--file', rel, '--as', 'bot']
      : [
          'im',
          '+messages-send',
          ...(chatId ? ['--chat-id', chatId] : ['--user-id', userId]),
          '--file',
          rel,
          '--as',
          'bot',
        ];
    const res = await this.runLarkCliAsync(args, { cwd: dir, timeoutMs: 60000 });
    return {
      ok: res.ok,
      messageId: String(res.data?.message_id || ''),
      error: res.error || '',
    };
  }

  async sendImage({ chatId, userId, imagePath, replyToMessageId = '' }) {
    const dir = dirname(imagePath);
    const rel = `./${basename(imagePath)}`;
    const args = replyToMessageId
      ? ['im', '+messages-reply', '--message-id', replyToMessageId, '--image', rel, '--as', 'bot']
      : [
          'im',
          '+messages-send',
          ...(chatId ? ['--chat-id', chatId] : ['--user-id', userId]),
          '--image',
          rel,
          '--as',
          'bot',
        ];
    const res = await this.runLarkCliAsync(args, { cwd: dir, timeoutMs: 60000 });
    return {
      ok: res.ok,
      messageId: String(res.data?.message_id || ''),
      error: res.error || '',
    };
  }

  /**
   * Downloads a Feishu attachment directly into `destDir` (brain/<convId>/inbox/)
   * by setting subprocess cwd = destDir and --output ./<safeFilename>.
   */
  async downloadResource({ messageId, fileKey, type = 'file', destDir, safeFilename }) {
    if (!messageId || !fileKey || !destDir || !safeFilename) {
      return { ok: false, savedPath: '', sizeBytes: 0, error: 'missing download params' };
    }
    await mkdir(destDir, { recursive: true, mode: 0o700 });
    const res = await this.runLarkCliAsync(
      [
        'im',
        '+messages-resources-download',
        '--message-id',
        messageId,
        '--file-key',
        fileKey,
        '--type',
        type === 'image' ? 'image' : 'file',
        '--output',
        `./${safeFilename}`,
        '--as',
        'bot',
      ],
      { cwd: destDir, timeoutMs: 60000 }
    );
    if (!res.ok) {
      return { ok: false, savedPath: '', sizeBytes: 0, error: res.error || 'download failed' };
    }
    return {
      ok: true,
      savedPath: join(destDir, safeFilename),
      sizeBytes: Number(res.data?.size_bytes || 0),
      error: '',
    };
  }
}
