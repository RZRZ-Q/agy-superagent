/**
 * Incremental byteOffset Transcript Tailer & Turn Artifact Scanner for Antigravity 2.0.
 *
 * Strictly zero sync blocking (uses fs/promises & streaming readline):
 * - Tracks per-conversation byteOffset to read only newly appended JSONL bytes
 * - Handles partial trailing lines & file truncation/rotation safely
 * - Lazily hydrates truncated PLANNER_RESPONSE content via single-step scan of transcript_full.jsonl
 * - Detects pending `ask_question` tool calls and spawned subagent/swarm conversationIds
 * - Scans newly modified Markdown / Image artifacts in `brain/<conversationId>/`
 */

import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const CONV_ID_RE = /^[0-9a-zA-Z_-]{8,}$/;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_ARTIFACT_BYTES = 15 * 1024 * 1024;
const SUMMARY_TAIL_BYTES = 64 * 1024;

export function isValidConversationId(id) {
  return typeof id === 'string' && CONV_ID_RE.test(id);
}

export function resolveBrainRoots(customBrainRoot = '') {
  if (customBrainRoot) return [resolve(customBrainRoot)];
  const roots = [];
  const execData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execData) {
    let cur = resolve(execData);
    for (let i = 0; i < 6; i++) {
      const candidate = join(cur, 'brain');
      if (existsSync(candidate)) {
        roots.push(candidate);
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const home = homedir();
  for (const dir of [
    join(home, '.gemini', 'antigravity', 'brain'),
    join(home, '.gemini', 'antigravity-ide', 'brain'),
    join(home, '.gemini', 'antigravity-cli', 'brain'),
  ]) {
    if (!roots.includes(dir)) roots.push(dir);
  }
  return roots;
}

export function findConversationBrainDir(conversationId, { brainRoot = '' } = {}) {
  if (!isValidConversationId(conversationId)) return '';
  for (const root of resolveBrainRoots(brainRoot)) {
    const dir = join(root, conversationId);
    if (existsSync(dir)) return dir;
  }
  return '';
}

/**
 * Ensures the zero-prompt inbox directory `brain/<conversationId>/inbox/` exists (mode 0700).
 * Never uses /tmp so Antigravity's Non-Workspace File Access dialog never triggers.
 */
export async function getOrCreateInboxDir(conversationId, { brainRoot = '' } = {}) {
  if (!isValidConversationId(conversationId)) {
    throw new Error(`Invalid conversationId for inbox: ${conversationId}`);
  }
  let convDir = findConversationBrainDir(conversationId, { brainRoot });
  if (!convDir) {
    const primaryRoot = resolveBrainRoots(brainRoot)[0];
    convDir = join(primaryRoot, conversationId);
  }
  const inboxDir = join(convDir, 'inbox');
  await mkdir(inboxDir, { recursive: true, mode: 0o700 });
  return inboxDir;
}

export function describeToolActivity(toolName, args = {}) {
  const name = String(toolName || '');
  if (!name) return '正在思考处理…';
  if (name === 'ask_question') return '等待你的决策回复…';
  if (name === 'invoke_subagent') {
    const role = args?.Role || args?.role || '子 Agent';
    return `已派出子 Agent（${String(role).slice(0, 20)}）协作…`;
  }
  if (/run_command|run_checks/i.test(name)) return '正在运行命令或测试…';
  if (/edit_file|write_file|apply_edits/i.test(name)) return '正在编辑代码文件…';
  if (/read_file|search|outline|slice|list|grep|find/i.test(name)) return '正在检索和分析代码…';
  if (/browser/i.test(name)) return '正在操作内置浏览器…';
  if (/web|search_web/i.test(name)) return '正在联网检索资料…';
  return `正在调用工具 ${name.slice(0, 28)}…`;
}

function extractAskQuestionPayload(toolCall, stepIndex) {
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const rawQuestions = Array.isArray(args.questions) ? args.questions : [];
  const questions = rawQuestions
    .map((q) => {
      if (!q || typeof q !== 'object') return null;
      const question = String(q.question || q.prompt || '').trim();
      const options = Array.isArray(q.options)
        ? q.options.map((opt) => (typeof opt === 'string' ? opt : String(opt?.label || opt?.text || ''))).filter(Boolean)
        : [];
      if (!question && options.length === 0) return null;
      return {
        question: question || '请选择下一步方案',
        options,
        isMultiSelect: Boolean(q.is_multi_select || q.isMultiSelect),
      };
    })
    .filter(Boolean);

  if (questions.length === 0 && typeof args.question === 'string' && args.question.trim()) {
    questions.push({
      question: args.question.trim(),
      options: Array.isArray(args.options) ? args.options.map(String) : [],
      isMultiSelect: false,
    });
  }

  return {
    stepIndex,
    questions: questions.length > 0 ? questions : [{ question: '智能体正在等待你的确认，请查看并回复。', options: [], isMultiSelect: false }],
  };
}

function extractTextFromStep(obj) {
  if (typeof obj?.content === 'string' && obj.content.trim()) return obj.content;
  if (typeof obj?.response === 'string' && obj.response.trim()) return obj.response;
  return '';
}

function hasTruncatedReplyText(obj) {
  if (!Array.isArray(obj?.truncated_fields)) return false;
  return obj.truncated_fields.includes('content') || obj.truncated_fields.includes('response');
}

/**
 * Incrementally reads newly appended JSONL lines from `transcript.jsonl` starting at `cursor.byteOffset`.
 */
export async function readTranscriptIncremental(conversationId, prevCursor = null, opts = {}) {
  const cursor = {
    byteOffset: Number(prevCursor?.byteOffset || 0),
    lastDeliveredStepIndex: Number.isInteger(prevCursor?.lastDeliveredStepIndex)
      ? prevCursor.lastDeliveredStepIndex
      : -1,
    subagents: { ...(prevCursor?.subagents || {}) },
    lastActivity: String(prevCursor?.lastActivity || ''),
    pendingRole: String(prevCursor?.pendingRole || ''),
  };

  const convDir = findConversationBrainDir(conversationId, opts);
  if (!convDir) {
    return {
      found: false,
      cursor,
      hasNewData: false,
      latestPlanner: null,
      pendingQuestion: null,
      latestError: null,
      subagents: cursor.subagents,
    };
  }

  const tp = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
  let st;
  try {
    st = await stat(tp);
  } catch {
    return {
      found: false,
      cursor,
      hasNewData: false,
      latestPlanner: null,
      pendingQuestion: null,
      latestError: null,
      subagents: cursor.subagents,
    };
  }

  // Handle file truncation/rotation safely
  if (st.size < cursor.byteOffset) {
    cursor.byteOffset = 0;
  }

  let latestPlanner = null;
  let pendingQuestion = null;
  let latestError = null;
  let hasNewData = false;

  const bytesToRead = st.size - cursor.byteOffset;
  if (bytesToRead > 0) {
    const fh = await open(tp, 'r');
    try {
      const buf = Buffer.alloc(bytesToRead);
      const { bytesRead } = await fh.read(buf, 0, bytesToRead, cursor.byteOffset);
      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);

      if (lastNewline >= 0) {
        const completeChunk = slice.subarray(0, lastNewline + 1).toString('utf8');
        cursor.byteOffset += lastNewline + 1;
        hasNewData = true;

        for (const rawLine of completeChunk.split('\n')) {
          const line = rawLine.trim();
          if (!line) continue;
          let obj;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }

          const stepIndex = Number.isInteger(obj.step_index) ? obj.step_index : -1;

          if (obj.type === 'USER_INPUT') {
            pendingQuestion = null;
            cursor.lastActivity = '正在阅读你的消息…';
          } else if (obj.type === 'ERROR_MESSAGE' || obj.status === 'ERROR') {
            latestError = {
              stepIndex,
              message: String(obj.content || obj.error || '会话执行出错').trim(),
            };
            cursor.lastActivity = '执行遇到错误';
          } else if (obj.type === 'PLANNER_RESPONSE') {
            const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
            const text = extractTextFromStep(obj);
            const truncatedContent = hasTruncatedReplyText(obj);

            if (toolCalls.length > 0) {
              const lastTc = toolCalls[toolCalls.length - 1];
              cursor.lastActivity = describeToolActivity(lastTc?.name, lastTc?.args);
              for (const tc of toolCalls) {
                if (tc?.name === 'invoke_subagent') {
                  cursor.pendingRole = String(tc?.args?.Role || tc?.args?.role || '子 Agent').slice(0, 32);
                }
                if (tc?.name === 'ask_question') {
                  pendingQuestion = extractAskQuestionPayload(tc, stepIndex);
                }
              }
            } else {
              pendingQuestion = null;
              if (obj.status === 'DONE' || text) {
                cursor.lastActivity = '本轮回复已生成';
              }
            }

            latestPlanner = {
              stepIndex,
              status: String(obj.status || ''),
              text,
              truncatedContent,
              hasToolCalls: toolCalls.length > 0,
              toolCallsCount: toolCalls.length,
            };
          } else if (obj.type === 'GENERIC') {
            const contentStr = typeof obj.content === 'string' ? obj.content : '';
            if (pendingQuestion && contentStr) {
              // Tool result for ask_question arrived -> question was answered
              pendingQuestion = null;
            }
            if (contentStr.includes('Created the following subagent') || contentStr.includes('"conversationId"')) {
              const m = /"conversationId"\s*:\s*"([0-9a-zA-Z_-]{8,})"/i.exec(contentStr);
              if (m && m[1] !== conversationId) {
                cursor.subagents[m[1]] = {
                  conversationId: m[1],
                  role: cursor.pendingRole || '子 Agent',
                };
                cursor.pendingRole = '';
              }
            }
          }
        }
      }
    } finally {
      await fh.close();
    }
  }

  // Also merge native swarm roster if present (async, non-blocking)
  const swarmFile = join(convDir, '.system_generated', 'swarm', 'members.json');
  try {
    const rawSwarm = await readFile(swarmFile, 'utf8');
    const swarm = JSON.parse(rawSwarm);
    const members = swarm?.members || {};
    for (const [name, info] of Object.entries(members)) {
      if (!info?.conversation_id || info.conversation_id === conversationId || info.killed) continue;
      cursor.subagents[info.conversation_id] = {
        conversationId: info.conversation_id,
        role: name,
      };
    }
  } catch {
    // No swarm active
  }

  return {
    found: true,
    cursor,
    hasNewData,
    latestPlanner,
    pendingQuestion,
    latestError,
    subagents: cursor.subagents,
  };
}

/**
 * Single-step hydration from `transcript_full.jsonl` when `truncated_fields` indicates
 * content/response was truncated in `transcript.jsonl`. Streams line-by-line and aborts immediately on match.
 */
export async function hydrateFullStep(conversationId, stepIndex, opts = {}) {
  if (!Number.isInteger(stepIndex) || stepIndex < 0) return '';
  const convDir = findConversationBrainDir(conversationId, opts);
  if (!convDir) return '';
  const fullPath = join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (!existsSync(fullPath)) return '';

  const stream = createReadStream(fullPath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      // Fast substring pre-filter avoids JSON.parse on unrelated huge lines
      if (!line.includes(`"step_index":${stepIndex}`) && !line.includes(`"step_index": ${stepIndex}`)) {
        continue;
      }
      try {
        const obj = JSON.parse(line);
        if (obj.step_index === stepIndex) {
          return extractTextFromStep(obj);
        }
      } catch {
        // continue
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return '';
}

/**
 * Reads the tail (<= 64 KB) of `transcript.jsonl` to produce a recent conclusion summary
 * when attaching an existing desktop conversation, and returns the current end-of-file cursor.
 */
export async function readLatestReplySummary(conversationId, opts = {}) {
  const convDir = findConversationBrainDir(conversationId, opts);
  if (!convDir) {
    return { stepIndex: -1, text: '', byteOffset: 0, subagents: {} };
  }
  const tp = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
  let st;
  try {
    st = await stat(tp);
  } catch {
    return { stepIndex: -1, text: '', byteOffset: 0, subagents: {} };
  }

  const start = Math.max(0, st.size - SUMMARY_TAIL_BYTES);
  const len = st.size - start;
  const fh = await open(tp, 'r');
  let chunk = '';
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    chunk = buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }

  // If we started mid-file, discard the first potentially partial line
  const lines = chunk.split('\n');
  if (start > 0 && lines.length > 0) lines.shift();

  let latest = null;
  const subagents = {};
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type === 'PLANNER_RESPONSE' && (!Array.isArray(obj.tool_calls) || obj.tool_calls.length === 0)) {
      const text = extractTextFromStep(obj);
      if (text || hasTruncatedReplyText(obj)) {
        latest = {
          stepIndex: Number.isInteger(obj.step_index) ? obj.step_index : -1,
          text,
          truncated: hasTruncatedReplyText(obj),
        };
      }
    } else if (obj.type === 'GENERIC' && typeof obj.content === 'string' && obj.content.includes('"conversationId"')) {
      const m = /"conversationId"\s*:\s*"([0-9a-zA-Z_-]{8,})"/i.exec(obj.content);
      if (m && m[1] !== conversationId) {
        subagents[m[1]] = { conversationId: m[1], role: '子 Agent' };
      }
    }
  }

  let finalText = latest?.text || '';
  if (latest?.truncated && latest.stepIndex >= 0) {
    const full = await hydrateFullStep(conversationId, latest.stepIndex, opts);
    if (full) finalText = full;
  }

  return {
    stepIndex: latest?.stepIndex ?? -1,
    text: finalText,
    byteOffset: st.size,
    subagents,
  };
}

/**
 * Scans `brain/<conversationId>/` for newly produced Markdown reports or images during this turn.
 */
export async function scanTurnArtifacts(conversationId, sinceMs = 0, opts = {}) {
  const convDir = findConversationBrainDir(conversationId, opts);
  if (!convDir) return [];

  let entries;
  try {
    entries = await readdir(convDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const artifacts = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    const ext = extname(entry.name).toLowerCase();
    const isMd = ext === '.md';
    const isImg = IMAGE_EXTS.has(ext);
    if (!isMd && !isImg) continue;

    const fullPath = join(convDir, entry.name);
    try {
      const st = await stat(fullPath);
      if (st.size <= 0 || st.size > MAX_ARTIFACT_BYTES) continue;
      if (sinceMs > 0 && st.mtimeMs < sinceMs - 1000) continue;
      artifacts.push({
        name: entry.name,
        path: fullPath,
        kind: isImg ? 'image' : 'markdown',
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // ignore unreadable entry
    }
  }

  artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return artifacts.slice(0, 6);
}
