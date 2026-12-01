#!/usr/bin/env node
/**
 * Ultra-fast (<15ms), zero-dependency Antigravity lifecycle hook bridge for agy-superagent.
 *
 * Security & discovery contract (RFC-0001 v0.2 §5.2):
 * 1. Reads shared runtime.json (0600) from plugin_data/agy-superagent/runtime.json.
 * 2. POSTs normalized lifecycle event to http://127.0.0.1:<port>/internal/hook
 *    with header X-Superagent-Secret (300ms timeout).
 * 3. If Sidecar is unreachable/restarting, degrades gracefully by appending to
 *    hook_events.jsonl for replay on Sidecar boot.
 * 4. Always outputs `{}\n` and never blocks or mutates agent tool execution.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

const POST_TIMEOUT_MS = 300;

function getSharedDataDir() {
  return (
    process.env.AGY_SUPERAGENT_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-superagent')
  );
}

function readRuntimeInfo(dataDir) {
  try {
    const raw = readFileSync(join(dataDir, 'runtime.json'), 'utf8');
    const obj = JSON.parse(raw);
    const port = Number(obj?.port || 0);
    const secret = typeof obj?.secret === 'string' ? obj.secret : '';
    if (port > 0 && port < 65536 && secret) {
      return { port, secret };
    }
  } catch {
    // Missing or unreadable runtime.json -> fallback to jsonl
  }
  return null;
}

function appendFallback(dataDir, payload) {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    appendFileSync(
      join(dataDir, 'hook_events.jsonl'),
      `${JSON.stringify(payload)}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch {
    // Never fail or block Antigravity loop
  }
}

function normalizeEvent(raw) {
  let ev = {};
  try {
    ev = raw && raw.trim() ? JSON.parse(raw) : {};
  } catch {
    ev = {};
  }
  const toolName = typeof ev?.toolCall?.name === 'string' ? ev.toolCall.name : '';
  const errorStr = ev?.error
    ? (typeof ev.error === 'string' ? ev.error : (ev.error.message || JSON.stringify(ev.error))).slice(0, 400)
    : '';

  return {
    hookEventName: String(ev.hookEventName || ''),
    conversationId: String(ev.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || ''),
    projectId: String(ev.projectId || process.env.ANTIGRAVITY_PROJECT_ID || ''),
    toolName,
    hasError: Boolean(ev.error),
    error: errorStr,
    terminationReason: typeof ev.terminationReason === 'string' ? ev.terminationReason : '',
    fullyIdle: typeof ev.fullyIdle === 'boolean' ? ev.fullyIdle : undefined,
    ts: Date.now(),
  };
}

function postToSidecar(runtime, payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const req = request(
      {
        hostname: '127.0.0.1',
        port: runtime.port,
        path: '/internal/hook',
        method: 'POST',
        timeout: POST_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-Superagent-Secret': runtime.secret,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => done(res.statusCode >= 200 && res.statusCode < 300));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
    req.end(body);
  });
}

async function handleRaw(raw) {
  try {
    const payload = normalizeEvent(raw);
    if (payload.hookEventName && payload.conversationId) {
      const dataDir = getSharedDataDir();
      const runtime = readRuntimeInfo(dataDir);
      const delivered = runtime ? await postToSidecar(runtime, payload) : false;
      if (!delivered) {
        appendFallback(dataDir, payload);
      }
    }
  } catch {
    // Always swallow errors so Antigravity is never blocked
  }
  process.stdout.write('{}\n');
}

if (typeof globalThis.__SUPERAGENT_HOOK_RAW === 'string') {
  void handleRaw(globalThis.__SUPERAGENT_HOOK_RAW);
} else {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    raw += chunk;
  });
  process.stdin.on('end', () => {
    void handleRaw(raw);
  });
}
