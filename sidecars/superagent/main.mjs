/**
 * agy-superagent Native Sidecar Server (Antigravity 2.0 AUX_PANE).
 *
 * Responsibilities:
 * - Binds strictly to 127.0.0.1 (zero public inbound ports)
 * - Loads official sidecar_sdk/preload.js (with standalone browser fallback)
 * - Generates 256-bit Hook IPC secret & atomically writes runtime.json (0600)
 * - Cleans up stale consumer PIDs via SIGTERM (never SIGKILL) before startup
 * - Hosts authenticated Sidecar UI API, /internal/hook IPC, and <5ms SSE focus bridge
 * - Shuts down lark-cli consumers cleanly on SIGTERM / SIGINT
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LarkCliChannel } from './channels/lark-cli.mjs';
import { SuperAgentEngine } from './core/engine.mjs';
import { getSharedDataDir, SuperAgentStore } from './core/store.mjs';
import { AntigravityExecutor } from './executors/antigravity-app.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, 'public');
const HOME_DIR = homedir();
const BIND_HOST = '127.0.0.1';

const PORT = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || '0', 10);
const UI_TOKEN = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
const AUTO_CONNECT = process.env.AGY_SUPERAGENT_NO_AUTO_CONNECT !== '1';
const HOOK_SECRET = randomBytes(32).toString('hex');
let ACTIVE_PORT = PORT;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

// ---------------------------------------------------------------------------
// Load official sidecar_sdk preload.js once at startup
// ---------------------------------------------------------------------------
function loadPreloadJs() {
  const candidates = [];
  try {
    candidates.push(fileURLToPath(import.meta.resolve('sidecar_sdk/preload.js')));
  } catch {
    // standalone mode
  }
  candidates.push(join(HOME_DIR, '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'));
  for (const p of candidates) {
    if (p && existsSync(p)) {
      try {
        return readFileSync(p, 'utf8');
      } catch {
        // continue
      }
    }
  }
  return `(function(){
  const params = new URLSearchParams(location.search);
  const token = params.get('token') || '';
  const conversationId = params.get('conversationId') || '';
  window.sidecar = {
    conversationId,
    fetch(url, opts = {}) {
      const headers = new Headers(opts.headers || {});
      if (!headers.has('Content-Type') && opts.body) headers.set('Content-Type', 'application/json');
      if (token) headers.set('X-Sidecar-Token', token);
      return fetch(url, { ...opts, headers });
    },
    async getWorkspaceUris() { return []; },
    onWorkspaceChange() { return () => {}; },
    agent: { async sendMessage() { return {}; }, async startConversation() { return {}; }, async getConversationMetadata() { return {}; } },
    ui: { toggleAuxPane() {}, toggleConversation() {}, addArtifactComment() {} },
    auth: { requestCredentialRefresh() {} }
  };
})();`;
}

const PRELOAD_JS = loadPreloadJs();

function log(level, message) {
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(`[agy-superagent] ${message}`);
}

// ---------------------------------------------------------------------------
// SSE Bridge for live UI updates & <5ms desktop toggleConversation jump
// ---------------------------------------------------------------------------
const sseClients = new Map(); // res -> { id, bridgeId, visible, pageVisible, conversationId, ts, lastActiveTs }
let bridgeSeq = 1;
let focusReqSeq = 1;
let pendingFocus = null;
let uiDirtyTimer = null;

function rankSseClients() {
  const now = Date.now();
  const ranked = [];
  for (const [res, meta] of sseClients.entries()) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    const lastActive = meta.lastActiveTs || meta.ts || 0;
    const fresh = now - lastActive < 20000;
    let tier = 0;
    if (meta.visible && meta.pageVisible) tier = 3;
    else if (meta.pageVisible && fresh) tier = 2;
    else if (meta.pageVisible) tier = 1;
    ranked.push({ res, meta, tier, lastActive });
  }
  ranked.sort((a, b) => (b.tier - a.tier) || (b.lastActive - a.lastActive) || (b.meta.ts - a.meta.ts));
  return ranked;
}

function writeSseEvent(res, payloadObj) {
  try {
    res.write(`data: ${JSON.stringify(payloadObj)}\n\n`);
    return true;
  } catch {
    sseClients.delete(res);
    return false;
  }
}

function broadcastUiDirty() {
  if (uiDirtyTimer) return;
  uiDirtyTimer = setTimeout(() => {
    uiDirtyTimer = null;
    const payload = { type: 'snapshot-dirty', ts: Date.now() };
    for (const res of sseClients.keys()) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      writeSseEvent(res, payload);
    }
  }, 80);
  uiDirtyTimer.unref?.();
}

function broadcastFocusConversation(conversationId) {
  if (!conversationId) return { sent: 0, clients: sseClients.size, reqId: 0 };
  const ranked = rankSseClients();
  const reqObj = {
    reqId: focusReqSeq++,
    conversationId,
    ts: Date.now(),
    delivered: false,
    triedIds: new Set(),
  };
  pendingFocus = reqObj;

  let sent = 0;
  for (const entry of ranked) {
    if (
      writeSseEvent(entry.res, {
        type: 'focus-conversation',
        reqId: reqObj.reqId,
        conversationId,
        ts: reqObj.ts,
      })
    ) {
      reqObj.triedIds.add(entry.meta.id);
      sent = 1;
      break;
    }
  }

  if (ranked.length > 1) {
    const failover = setTimeout(() => {
      if (pendingFocus !== reqObj || reqObj.delivered) return;
      const next = rankSseClients().find((e) => !reqObj.triedIds.has(e.meta.id));
      if (next) {
        writeSseEvent(next.res, {
          type: 'focus-conversation',
          reqId: reqObj.reqId,
          conversationId,
          ts: reqObj.ts,
        });
      }
    }, 220);
    failover.unref?.();
  }

  return { sent, clients: ranked.length, reqId: reqObj.reqId };
}

// ---------------------------------------------------------------------------
// Core Modules Wiring
// ---------------------------------------------------------------------------
const store = new SuperAgentStore(getSharedDataDir());
const executor = new AntigravityExecutor();

let engine;
const channel = new LarkCliChannel({
  onMessage: (ev) => engine?.handleInboundMessage(ev),
  onCardAction: (ev) => engine?.handleCardAction(ev),
  onStatusChange: () => broadcastUiDirty(),
  onPidsChange: (pids) => {
    if (ACTIVE_PORT > 0) {
      void store.writeRuntime({
        port: ACTIVE_PORT,
        secret: HOOK_SECRET,
        consumerPids: pids,
      });
    }
  },
  log,
});

engine = new SuperAgentEngine({
  store,
  channel,
  executor,
  onUiChange: () => broadcastUiDirty(),
  onFocusDesktop: (convId) => broadcastFocusConversation(convId),
  log,
});

// ---------------------------------------------------------------------------
// Auth & HTTP Helpers
// ---------------------------------------------------------------------------
function validateUiToken(req, url) {
  if (!UI_TOKEN) return true;
  const provided = String(req.headers['x-sidecar-token'] || url.searchParams.get('token') || '');
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(UI_TOKEN, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function validateHookSecret(req) {
  const provided = String(req.headers['x-superagent-secret'] || '');
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(HOOK_SECRET, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 2 * 1024 * 1024) {
        rejectBody(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolveBody({});
      try {
        resolveBody(JSON.parse(body));
      } catch {
        rejectBody(new Error('Invalid JSON body'));
      }
    });
    req.on('error', rejectBody);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

async function servePublic(res, relPath) {
  const safe = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const full = join(PUBLIC_DIR, safe);
  if (!full.startsWith(PUBLIC_DIR)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  try {
    const st = await stat(full);
    if (st.isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const content = await readFile(full);
    const ext = extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------
const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${BIND_HOST}:${ACTIVE_PORT || 80}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(PRELOAD_JS);
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      await servePublic(res, 'index.html');
      return;
    }

    if (req.method === 'GET' && (pathname === '/styles.css' || pathname === '/app.js')) {
      await servePublic(res, pathname.slice(1));
      return;
    }

    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, {
        ok: true,
        port: ACTIVE_PORT,
        channel: channel.getStatusSnapshot().messageStream.status,
      });
      return;
    }

    // Internal Hook IPC (authenticated via X-Superagent-Secret from runtime.json)
    if (req.method === 'POST' && pathname === '/internal/hook') {
      if (!validateHookSecret(req)) {
        sendJson(res, 401, { error: 'invalid_hook_secret' });
        return;
      }
      const ev = await readJsonBody(req);
      const result = await engine.handleHookEvent(ev);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    // Authenticated Sidecar UI & /_sidecar/* endpoints
    if (!validateUiToken(req, url)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    // Built-in /_sidecar/* compatibility routes (fully async)
    if (req.method === 'POST' && pathname === '/_sidecar/get-conversation-metadata') {
      const data = await readJsonBody(req);
      sendJson(res, 200, await executor.getConversationMetadata(data.conversationId));
      return;
    }
    if (req.method === 'POST' && pathname === '/_sidecar/send-message') {
      const data = await readJsonBody(req);
      sendJson(
        res,
        200,
        await executor.sendMessage(data.conversationId, data.message, {
          title: data.title || 'SuperAgent',
          projectId: data.projectId || '',
        })
      );
      return;
    }
    if (req.method === 'POST' && pathname === '/_sidecar/new-conversation') {
      const data = await readJsonBody(req);
      sendJson(
        res,
        200,
        await executor.newConversationCli(data.message, {
          model: data.model || 'pro',
          title: data.title || '',
          projectId: data.projectId || '',
        })
      );
      return;
    }

    // SSE stream for Sidecar iframe (live updates + <5ms focus jump)
    if (req.method === 'GET' && pathname === '/api/ui/events') {
      const visible = url.searchParams.get('visible') === '1';
      const pageVisible = url.searchParams.get('pageVisible') !== '0';
      const bridgeId = String(url.searchParams.get('bridgeId') || '');
      const conversationId = String(url.searchParams.get('conversationId') || '');

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      res.write(': connected\n\n');

      const now = Date.now();
      sseClients.set(res, {
        id: bridgeSeq++,
        bridgeId,
        visible,
        pageVisible,
        conversationId,
        ts: now,
        lastActiveTs: now,
      });

      // Cap concurrent SSE streams to 2 so hidden iframes never exhaust Chromium's HTTP/1.1 6-socket pool
      const MAX_SSE_CLIENTS = 2;
      if (sseClients.size > MAX_SSE_CLIENTS) {
        const victims = [...sseClients.entries()]
          .filter(([r]) => r !== res)
          .sort((a, b) => {
            const va = a[1].visible ? 1 : 0;
            const vb = b[1].visible ? 1 : 0;
            if (va !== vb) return va - vb;
            return (a[1].lastActiveTs || a[1].ts) - (b[1].lastActiveTs || b[1].ts);
          });
        while (sseClients.size > MAX_SSE_CLIENTS && victims.length > 0) {
          const [oldRes] = victims.shift();
          sseClients.delete(oldRes);
          try {
            if (!oldRes.writableEnded && !oldRes.destroyed) {
              oldRes.write(`data: ${JSON.stringify({ type: 'superseded' })}\n\n`);
              oldRes.end();
            }
          } catch {
            // ignore
          }
        }
      }

      const keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(keepAlive);
          sseClients.delete(res);
          return;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 20000);
      keepAlive.unref?.();

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ui/bridge-state') {
      const data = await readJsonBody(req);
      const bridgeId = String(data.bridgeId || '');
      for (const meta of sseClients.values()) {
        if (meta.bridgeId === bridgeId) {
          meta.visible = Boolean(data.visible);
          meta.pageVisible = data.pageVisible !== false;
          if (data.conversationId) meta.conversationId = String(data.conversationId);
          meta.lastActiveTs = Date.now();
        }
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ui/ack') {
      const data = await readJsonBody(req);
      const reqId = Number(data.reqId || 0);
      if (pendingFocus && pendingFocus.reqId === reqId) {
        pendingFocus.delivered = true;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ui/focus') {
      const data = await readJsonBody(req);
      const result = broadcastFocusConversation(String(data.conversationId || ''));
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/snapshot') {
      sendJson(res, 200, await engine.getUiSnapshot());
      return;
    }

    if (req.method === 'POST' && pathname === '/api/owner/confirm') {
      const data = await readJsonBody(req);
      const result = await engine.confirmOwner(data.openId);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const data = await readJsonBody(req);
      const prevPath = store.state.config.larkCliPath;
      const prevEnabled = store.state.config.enabled;
      const updated = store.updateConfig(data);
      await store.flush();

      if (updated.larkCliPath !== prevPath) {
        channel.setCustomPath(updated.larkCliPath);
      }
      if (!updated.enabled && prevEnabled) {
        await channel.stopConsumers();
      } else if (updated.enabled && updated.allowedOpenIds.length > 0 && (!prevEnabled || updated.larkCliPath !== prevPath)) {
        await channel.reconnect();
      }
      broadcastUiDirty();
      sendJson(res, 200, { ok: true, config: updated });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/profile') {
      const data = await readJsonBody(req);
      const result = await store.writeProfile(data.text || '');
      broadcastUiDirty();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/channel/reconnect') {
      channel.setCustomPath(store.state.config.larkCliPath);
      if (store.state.config.enabled && store.state.config.allowedOpenIds.length > 0) {
        await channel.reconnect();
      } else {
        await channel.checkAuthStatus();
      }
      broadcastUiDirty();
      sendJson(res, 200, { ok: true, channel: channel.getStatusSnapshot() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/diagnostics/selftest') {
      const result = await engine.sendSelfTestCard();
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sessions/attach') {
      const data = await readJsonBody(req);
      const convId = String(data.conversationId || '');
      if (!convId) {
        sendJson(res, 400, { ok: false, error: 'missing conversationId' });
        return;
      }
      const tk = await engine.attachConversation({
        conversationId: convId,
        title: String(data.title || ''),
        projectId: String(data.projectId || ''),
        runState: String(data.runState || ''),
        notifyFeishu: Boolean(data.notifyFeishu),
      });
      sendJson(res, 200, { ok: true, ticket: tk });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sessions/detach') {
      const data = await readJsonBody(req);
      const ok = await engine.detachTicket(String(data.ticketId || ''));
      sendJson(res, ok ? 200 : 404, { ok });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sessions/set-active') {
      const data = await readJsonBody(req);
      const result = await engine.setActiveTicket(String(data.ticketId || ''));
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/inbox/ack') {
      const data = await readJsonBody(req);
      const result = await engine.acknowledgeInboxTicket(String(data.ticketId || ''));
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/tickets/retry') {
      const data = await readJsonBody(req);
      const ok = await engine.retryDelivery(String(data.ticketId || ''));
      sendJson(res, ok ? 200 : 400, { ok });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/audit') {
      const limit = Number.parseInt(url.searchParams.get('limit') || '25', 10);
      const items = await store.readRecentAudit(Math.min(100, Math.max(1, limit || 25)));
      sendJson(res, 200, { ok: true, items });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

// ---------------------------------------------------------------------------
// Orphan Consumer Cleanup & Boot Sequence
// ---------------------------------------------------------------------------
async function cleanupStaleConsumers() {
  const prev = await store.readRuntime();
  if (!prev || prev.pid === process.pid) return;
  const pids = Array.isArray(prev.consumerPids) ? prev.consumerPids : [];
  let sent = 0;
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
      process.kill(pid, 'SIGTERM'); // Graceful SIGTERM ONLY, never SIGKILL
      sent += 1;
    } catch {
      // already exited
    }
  }
  if (sent > 0) {
    await new Promise((r) => setTimeout(r, 250));
  }
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', `shutting down (${signal})...`);
  try {
    await engine.stop();
  } catch {
    // ignore
  }
  try {
    await store.clearRuntime();
  } catch {
    // ignore
  }
  try {
    for (const res of sseClients.keys()) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    server.close();
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

async function boot() {
  await cleanupStaleConsumers();
  await store.init();
  channel.setCustomPath(store.state.config.larkCliPath);

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(PORT, BIND_HOST, () => {
      server.off('error', rejectListen);
      ACTIVE_PORT = server.address().port;
      resolveListen();
    });
  });

  await store.writeRuntime({
    port: ACTIVE_PORT,
    secret: HOOK_SECRET,
    consumerPids: [],
  });

  log('info', `listening on http://${BIND_HOST}:${ACTIVE_PORT}`);
  await engine.start({ autoConnectChannel: AUTO_CONNECT });
}

boot().catch((err) => {
  log('error', `fatal boot error: ${err?.stack || err}`);
  process.exit(1);
});
