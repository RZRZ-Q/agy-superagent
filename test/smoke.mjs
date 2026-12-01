#!/usr/bin/env node
/**
 * Automated contract & integration smoke tests for agy-superagent (RFC-0001 v0.2).
 * Completely isolated inside os.tmpdir() — zero real Feishu calls, zero host mutations.
 */

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildDeliveryCard,
  buildErrorCard,
  buildHelpCard,
  buildQuestionCard,
  buildSelfTestCard,
  buildSessionsCard,
  buildStatusCard,
  buildStatusOverviewCard,
  clampCardJson,
} from '../sidecars/superagent/channels/lark-cards.mjs';
import { extractMessageAttachments } from '../sidecars/superagent/channels/lark-cli.mjs';
import { SuperAgentEngine } from '../sidecars/superagent/core/engine.mjs';
import {
  compareTicketsByUrgency,
  evaluatePolicy,
  parseSlashCommand,
  routeInboundMessage,
} from '../sidecars/superagent/core/router.mjs';
import { parseProjectAliases, SuperAgentStore } from '../sidecars/superagent/core/store.mjs';
import {
  composePromptWithAttachments,
  sanitizeAttachmentFilename,
} from '../sidecars/superagent/executors/antigravity-app.mjs';
import {
  getOrCreateInboxDir,
  hydrateFullStep,
  readLatestReplySummary,
  readTranscriptIncremental,
  scanTurnArtifacts,
} from '../sidecars/superagent/executors/transcript.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(err?.stack || err);
    process.exitCode = 1;
  }
}

function runHookProcess(stdinJson, env) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'hooks', 'record-lifecycle.mjs')], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(stdinJson));
  });
}

async function runAll() {
  const workDir = await mkdtemp(join(tmpdir(), 'agy-superagent-smoke-'));
  try {
    // -----------------------------------------------------------------------
    // 1. Store: atomic state.json (0600), dedup window, audit, PROFILE aliases
    // -----------------------------------------------------------------------
    await test('Store atomic state.json (0600), dedup window, and PROFILE.md aliases', async () => {
      const dataDir = join(workDir, 'store-test');
      const store = new SuperAgentStore(dataDir);
      await store.init();
      store.updateConfig({ allowedOpenIds: ['ou_test_owner_1'], defaultModel: 'pro', maxWorkers: 2 });
      assert.equal(store.recordDedup('om_dup_1'), true);
      assert.equal(store.recordDedup('om_dup_1'), false);
      assert.equal(store.hasDedup('om_dup_1'), true);
      store.mapCardToTicket('om_card_1', 'tk_abc1');
      await store.flush();

      const st = await stat(join(dataDir, 'state.json'));
      assert.equal(st.mode & 0o777, 0o600);

      const reloaded = new SuperAgentStore(dataDir);
      await reloaded.init();
      assert.deepEqual(reloaded.state.config.allowedOpenIds, ['ou_test_owner_1']);
      assert.equal(reloaded.hasDedup('om_dup_1'), true);
      assert.equal(reloaded.getTicketIdForCard('om_card_1'), 'tk_abc1');

      const aliases = parseProjectAliases(`
# Profile
## 项目别名
<!-- - comment: 12345678-1234-1234-1234-1234567890ab -->
- superagent: 11111111-2222-3333-4444-555555555555
- demo -> aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
`);
      assert.equal(aliases.superagent, '11111111-2222-3333-4444-555555555555');
      assert.equal(aliases.demo, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
      assert.equal(aliases.comment, undefined);
    });

    // -----------------------------------------------------------------------
    // 2. Router: Fail-Closed Policy, Slash Commands, Card Reply, Active P2P
    // -----------------------------------------------------------------------
    await test('Router Fail-Closed policy and deterministic routing order', async () => {
      const baseState = {
        config: { enabled: true, allowedOpenIds: ['ou_owner_a'], defaultProjectId: 'proj-default' },
        activeP2pTicketId: 'tk_active',
        cardToTicket: { om_card_old: 'tk_old' },
        tickets: {
          tk_active: { id: 'tk_active', stage: 'idle', conversationId: 'conv-active-1111' },
          tk_old: { id: 'tk_old', stage: 'person/review', conversationId: 'conv-old-2222' },
        },
      };

      // Reject empty whitelist
      assert.equal(
        evaluatePolicy({
          event: { kind: 'im.message.receive_v1', chatType: 'p2p', senderId: 'ou_owner_a' },
          config: { enabled: true, allowedOpenIds: [] },
        }).allowed,
        false
      );

      // Reject group chat even from owner (Phase 1 strict P2P boundary)
      assert.equal(
        routeInboundMessage({
          event: { kind: 'im.message.receive_v1', chatType: 'group', senderId: 'ou_owner_a', content: '/status' },
          state: baseState,
        }).action,
        'deny'
      );

      // Reject non-owner P2P
      assert.equal(
        routeInboundMessage({
          event: { kind: 'im.message.receive_v1', chatType: 'p2p', senderId: 'ou_stranger', content: 'hi' },
          state: baseState,
        }).action,
        'deny'
      );

      // Slash command with project alias
      const newRoute = routeInboundMessage({
        event: { kind: 'im.message.receive_v1', chatType: 'p2p', senderId: 'ou_owner_a', content: '/new web Fix CSS' },
        state: baseState,
        projectAliases: { web: 'proj-web-1234' },
      });
      assert.equal(newRoute.action, 'command');
      assert.equal(newRoute.command.name, 'new');
      assert.equal(newRoute.command.projectId, 'proj-web-1234');
      assert.equal(newRoute.command.prompt, 'Fix CSS');

      // Deterministic reply-to historical card overrides active P2P ticket!
      const replyCardRoute = routeInboundMessage({
        event: {
          kind: 'im.message.receive_v1',
          chatType: 'p2p',
          senderId: 'ou_owner_a',
          content: 'Continue old task',
          replyTo: 'om_card_old',
        },
        state: baseState,
      });
      assert.equal(replyCardRoute.action, 'reply_ticket');
      assert.equal(replyCardRoute.ticketId, 'tk_old');

      // Direct P2P routes to active ticket
      const activeRoute = routeInboundMessage({
        event: { kind: 'im.message.receive_v1', chatType: 'p2p', senderId: 'ou_owner_a', content: 'Follow up' },
        state: baseState,
      });
      assert.equal(activeRoute.action, 'reply_ticket');
      assert.equal(activeRoute.ticketId, 'tk_active');

      // Direct P2P without active ticket creates Managed Worker
      const createRoute = routeInboundMessage({
        event: { kind: 'im.message.receive_v1', chatType: 'p2p', senderId: 'ou_owner_a', content: 'Build feature X' },
        state: { ...baseState, activeP2pTicketId: '' },
      });
      assert.equal(createRoute.action, 'create_managed');
      assert.equal(createRoute.projectId, 'proj-default');

      // Urgency sorting places person/* ahead of working/*
      const sorted = [
        { id: '1', stage: 'working/running', updatedAt: 999 },
        { id: '2', stage: 'person/review', updatedAt: 100 },
        { id: '3', stage: 'person/attention', updatedAt: 50 },
        { id: '4', stage: 'person/delivery', updatedAt: 10 },
      ].sort(compareTicketsByUrgency);
      assert.deepEqual(sorted.map((x) => x.id), ['4', '3', '2', '1']);
      assert.equal(parseSlashCommand('/attach 2').target, '2');
    });

    // -----------------------------------------------------------------------
    // 3. Card 2.0 Schema Validation, 30 KB Clamp, and Attachment Extraction
    // -----------------------------------------------------------------------
    await test('Card 2.0 templates, 30 KB patch clamp, and safe pre-rendered attachment parsing', async () => {
      const sampleTicket = {
        id: 'tk_demo1',
        kind: 'managed',
        title: '重构支付回调模块',
        conversationId: '12345678-1234-1234-1234-1234567890ab',
        stage: 'working/running',
        activity: '正在运行单元测试…',
        updatedAt: Date.now(),
      };

      const cards = [
        buildStatusCard(sampleTicket),
        buildDeliveryCard(sampleTicket, { text: '# 标题\n\n完成改造并通过测试。', durationText: '12 秒', artifacts: [{ name: 'report.md', kind: 'markdown' }] }),
        buildQuestionCard(sampleTicket, { questions: [{ question: '选择部署环境？', options: ['Staging', 'Production'] }] }),
        buildErrorCard(sampleTicket, { kind: 'blocked', message: 'SyntaxError in handler' }),
        buildSessionsCard([{ conversationId: sampleTicket.conversationId, title: '主会话', runState: 'RUN_STATE_RUNNING' }], ''),
        buildStatusOverviewCard({ inboxCount: 1, runningCount: 2, attachedCount: 3, activeTicket: sampleTicket, items: [sampleTicket] }),
        buildHelpCard(sampleTicket),
        buildSelfTestCard({ testId: 'abc123', verified: false }),
      ];

      for (const card of cards) {
        assert.equal(card.schema, '2.0');
        assert.equal(card.config.update_multi, true);
        assert.ok(card.header?.title?.content);
        assert.equal(card.open_ids, undefined); // Card 1.0 field must not exist
        const json = clampCardJson(card);
        assert.ok(Buffer.byteLength(json, 'utf8') <= 29000);
      }

      // Clamp huge 60 KB card safely under 29 KB
      const hugeCard = buildDeliveryCard(sampleTicket, { text: '测试超长正文。'.repeat(5000) });
      const clamped = clampCardJson(hugeCard, 28800);
      assert.ok(Buffer.byteLength(clamped, 'utf8') <= 28800);

      // Attachment extraction never blindly JSON.parse()s convertlib plain text!
      const att1 = extractMessageAttachments({
        message_type: 'file',
        content: '<file key="file_v3_demo12345" name="spec.pdf"/>',
      });
      assert.equal(att1.length, 1);
      assert.equal(att1[0].fileKey, 'file_v3_demo12345');
      assert.equal(att1[0].type, 'file');
      assert.equal(att1[0].filename, 'spec.pdf');

      const att2 = extractMessageAttachments({
        message_type: 'image',
        content: '![image](img_v3_screen98765)',
      });
      assert.equal(att2.length, 1);
      assert.equal(att2[0].fileKey, 'img_v3_screen98765');
      assert.equal(att2[0].type, 'image');

      const attPlain = extractMessageAttachments({
        message_type: 'text',
        content: 'hello plain text not json',
      });
      assert.equal(attPlain.length, 0);
    });

    // -----------------------------------------------------------------------
    // 4. Transcript Incremental byteOffset Tailer + Hydration + Artifacts
    // -----------------------------------------------------------------------
    await test('Incremental byteOffset transcript tailer, full hydration, ask_question, and artifacts', async () => {
      const brainRoot = join(workDir, 'brain');
      const convId = 'aaaaaaaa-1111-2222-3333-444444444444';
      const logDir = join(brainRoot, convId, '.system_generated', 'logs');
      await mkdir(logDir, { recursive: true });
      const tp = join(logDir, 'transcript.jsonl');
      const fullTp = join(logDir, 'transcript_full.jsonl');

      const step0 = JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Analyze repo' });
      const step1 = JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Code Researcher' } }],
      });
      const step2 = JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Created the following subagent: {"conversationId":"bbbbbbbb-1111-2222-3333-444444444444"}',
      });
      // Write with an incomplete trailing line to verify partial-line preservation
      const step3 = JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Pick DB?', options: ['SQLite', 'JSON'] }] } }],
      });
      await writeFile(tp, `${step0}\n${step1}\n${step2}\n${step3.slice(0, 20)}`, 'utf8');

      const scan1 = await readTranscriptIncremental(convId, null, { brainRoot });
      assert.equal(scan1.found, true);
      assert.ok(scan1.subagents['bbbbbbbb-1111-2222-3333-444444444444']);
      assert.equal(scan1.subagents['bbbbbbbb-1111-2222-3333-444444444444'].role, 'Code Researcher');
      assert.equal(scan1.pendingQuestion, null);

      // Complete step3 and append truncated final step4
      const step4Trunc = JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'short preview...',
        truncated_fields: ['content'],
      });
      const step4Full = JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'FULL HYDRATED REPLY CONTENT FROM TRANSCRIPT_FULL',
      });
      await writeFile(tp, `${step0}\n${step1}\n${step2}\n${step3}\n`, 'utf8');
      const scan2 = await readTranscriptIncremental(convId, scan1.cursor, { brainRoot });
      assert.ok(scan2.pendingQuestion);
      assert.equal(scan2.pendingQuestion.questions[0].question, 'Pick DB?');

      // Now answer arrived + final truncated reply
      await writeFile(tp, `${step0}\n${step1}\n${step2}\n${step3}\n${step4Trunc}\n`, 'utf8');
      await writeFile(fullTp, `${step0}\n${step4Full}\n`, 'utf8');
      const scan3 = await readTranscriptIncremental(convId, scan2.cursor, { brainRoot });
      assert.equal(scan3.latestPlanner.stepIndex, 4);
      assert.equal(scan3.latestPlanner.truncatedContent, true);
      const hydrated = await hydrateFullStep(convId, 4, { brainRoot });
      assert.equal(hydrated, 'FULL HYDRATED REPLY CONTENT FROM TRANSCRIPT_FULL');

      // Artifact scanner
      await writeFile(join(brainRoot, convId, 'summary-report.md'), '# Report\nAll good.', 'utf8');
      const arts = await scanTurnArtifacts(convId, Date.now() - 5000, { brainRoot });
      assert.equal(arts.length, 1);
      assert.equal(arts[0].name, 'summary-report.md');
      assert.equal(arts[0].kind, 'markdown');

      // Summary tail reader
      const summary = await readLatestReplySummary(convId, { brainRoot });
      assert.equal(summary.stepIndex, 4);
      assert.equal(summary.text, 'FULL HYDRATED REPLY CONTENT FROM TRANSCRIPT_FULL');
    });

    // -----------------------------------------------------------------------
    // 5. Engine: 3-Signal Anti-Fake-Completion, ask_question, Queue, Attachments
    // -----------------------------------------------------------------------
    await test('Engine anti-fake-completion gate, zero-prompt attachment staging, and worker queue', async () => {
      const dataDir = join(workDir, 'engine-data');
      const brainRoot = join(workDir, 'engine-brain');
      const store = new SuperAgentStore(dataDir);
      await store.init();
      store.updateConfig({ allowedOpenIds: ['ou_owner_test'], maxWorkers: 1, enabled: true });

      const sentCards = [];
      const patchedCards = [];
      const sentFiles = [];
      const downloaded = [];
      let msgSeq = 1;

      const mockChannel = {
        auth: { checked: true, botReady: true, userOpenId: 'ou_owner_test', userName: 'Owner' },
        checkAuthStatus: async () => mockChannel.auth,
        startConsumers: async () => true,
        stopConsumers: async () => {},
        getStatusSnapshot: () => ({ binPath: '/mock/lark-cli', auth: mockChannel.auth, messageStream: { status: 'ready' }, cardStream: { status: 'ready' } }),
        sendCard: async ({ card, chatId, userId }) => {
          const messageId = `om_out_${msgSeq++}`;
          sentCards.push({ messageId, card, chatId, userId });
          return { ok: true, messageId, chatId: chatId || 'oc_p2p_1' };
        },
        replyCard: async ({ messageId: replyTo, card }) => {
          const messageId = `om_out_${msgSeq++}`;
          sentCards.push({ messageId, replyTo, card });
          return { ok: true, messageId, chatId: 'oc_p2p_1' };
        },
        patchCard: async ({ messageId, card }) => {
          patchedCards.push({ messageId, card });
          return { ok: true, fallbackNeeded: false };
        },
        sendFile: async ({ filePath }) => {
          sentFiles.push(filePath);
          return { ok: true, messageId: `om_file_${msgSeq++}` };
        },
        sendImage: async () => ({ ok: true, messageId: `om_img_${msgSeq++}` }),
        downloadResource: async ({ fileKey, destDir, safeFilename }) => {
          const savedPath = join(destDir, safeFilename);
          await mkdir(destDir, { recursive: true });
          await writeFile(savedPath, 'fake-image-bytes');
          downloaded.push({ fileKey, destDir, savedPath });
          return { ok: true, savedPath, sizeBytes: 16 };
        },
      };

      const createdConvs = [];
      const sentMessages = [];
      let convSeq = 1;

      const mockExecutor = {
        defaultProjectId: 'proj-1',
        hasLanguageServer: () => true,
        hasAgentApi: () => true,
        listConversations: async () => [],
        discoverProjects: async () => [],
        getConversation: async (id) => ({ ok: true, conversation: { conversationId: id, runState: 'RUN_STATE_RUNNING' } }),
        createConversation: async (opts) => {
          const id = `conv-${String(convSeq++).padStart(4, '0')}-aaaaaaaa`;
          createdConvs.push({ id, ...opts });
          return { ok: true, conversationId: id, conversation: { conversationId: id, projectId: opts.projectId || 'proj-1' } };
        },
        sendMessage: async (conversationId, content) => {
          sentMessages.push({ conversationId, content });
          return { ok: true };
        },
        ensureInboxDir: (cid) => getOrCreateInboxDir(cid, { brainRoot }),
        readTranscriptIncremental: (cid, cursor) => readTranscriptIncremental(cid, cursor, { brainRoot }),
        hydrateFullStep: (cid, stepIndex) => hydrateFullStep(cid, stepIndex, { brainRoot }),
        readLatestReplySummary: (cid) => readLatestReplySummary(cid, { brainRoot }),
        scanTurnArtifacts: (cid, sinceMs) => scanTurnArtifacts(cid, sinceMs, { brainRoot }),
      };

      const engine = new SuperAgentEngine({ store, channel: mockChannel, executor: mockExecutor });
      await engine.start({ autoConnectChannel: false });

      // Task 1 with attachment -> must create EMPTY conversation first, stage into brain/<id>/inbox/, then sendMessage!
      const res1 = await engine.handleInboundMessage({
        kind: 'im.message.receive_v1',
        messageId: 'om_in_1',
        chatId: 'oc_p2p_1',
        chatType: 'p2p',
        senderId: 'ou_owner_test',
        messageType: 'image',
        content: '帮我看下这张图',
        attachments: [{ fileKey: 'img_v3_demo1', type: 'image', filename: 'bug.png' }],
      });
      assert.equal(res1.ok, true);
      assert.equal(createdConvs.length, 1);
      assert.equal(createdConvs[0].prompt, ''); // MUST be empty for zero-prompt attachment staging!
      assert.equal(downloaded.length, 1);
      assert.ok(downloaded[0].destDir.includes(join(createdConvs[0].id, 'inbox')));
      assert.ok(!downloaded[0].destDir.startsWith('/tmp/'));
      assert.equal(sentMessages.length, 1);
      assert.ok(sentMessages[0].content.includes(downloaded[0].savedPath));

      const tk1 = store.state.tickets[res1.ticketId];
      const conv1 = tk1.conversationId;

      // Task 2 while maxWorkers=1 -> must enter working/queued!
      const res2 = await engine.handleInboundMessage({
        kind: 'im.message.receive_v1',
        messageId: 'om_in_2',
        chatId: 'oc_p2p_1',
        chatType: 'p2p',
        senderId: 'ou_owner_test',
        messageType: 'text',
        content: '/new 第二个排队任务',
        attachments: [],
      });
      assert.equal(res2.queued, true);
      assert.equal(store.state.tickets[res2.ticketId].stage, 'working/queued');
      assert.equal(createdConvs.length, 1); // Not yet created!

      // Seed transcript for conv1 with a subagent + long final reply (>3500 chars)
      const logDir1 = join(brainRoot, conv1, '.system_generated', 'logs');
      await mkdir(logDir1, { recursive: true });
      const subId = 'subagent-9999-bbbbbbbb';
      tk1.transcriptCursor.subagents[subId] = { conversationId: subId, role: 'Browser' };

      const cardsBefore = sentCards.length;

      // Subagent Stop -> MUST NOT deliver final card!
      const subRes = await engine.handleHookEvent({
        hookEventName: 'Stop',
        conversationId: subId,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
      });
      assert.equal(subRes.subagentOf, tk1.id);
      assert.equal(tk1.stage, 'working/running');
      assert.equal(sentCards.length, cardsBefore);

      // Top-level Stop with fullyIdle: false -> MUST NOT deliver final card!
      const bgRes = await engine.handleHookEvent({
        hookEventName: 'Stop',
        conversationId: conv1,
        fullyIdle: false,
        terminationReason: 'NO_TOOL_CALL',
      });
      assert.equal(bgRes.outcome, 'waiting_background');
      assert.equal(tk1.stage, 'working/running');
      assert.equal(sentCards.length, cardsBefore);

      // Pending ask_question -> transitions to person/attention, pushes Question Card, and text reply "1" resumes!
      await writeFile(
        join(logDir1, 'transcript.jsonl'),
        `${JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'ask_question', args: { questions: [{ question: '继续发布吗？', options: ['确认发布', '暂缓'] }] } }],
        })}\n`,
        'utf8'
      );
      await engine.handleHookEvent({
        hookEventName: 'PostToolUse',
        conversationId: conv1,
        toolName: 'ask_question',
      });
      assert.equal(tk1.stage, 'person/attention');
      assert.equal(sentCards.length, cardsBefore + 1);
      const qAns = await engine.handleInboundMessage({
        kind: 'im.message.receive_v1',
        messageId: 'om_in_ans_1',
        chatId: 'oc_p2p_1',
        chatType: 'p2p',
        senderId: 'ou_owner_test',
        messageType: 'text',
        content: '1',
        replyTo: tk1.pendingAttention.cardMessageId,
      });
      assert.equal(qAns.ok, true);
      assert.equal(qAns.answerText, '确认发布');
      assert.equal(tk1.stage, 'working/running');

      const cardsBeforeFinal = sentCards.length;

      // Now append final DONE PLANNER_RESPONSE (>3500 chars) and fire true Stop (fullyIdle: true)
      const longReply = '这是详细分析报告内容。\n'.repeat(380);
      await writeFile(
        join(logDir1, 'transcript.jsonl'),
        `${JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'ask_question', args: { questions: [{ question: '继续发布吗？', options: ['确认发布', '暂缓'] }] } }],
        })}\n${JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', content: longReply })}\n`,
        'utf8'
      );

      const doneRes = await engine.handleHookEvent({
        hookEventName: 'Stop',
        conversationId: conv1,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
      });
      assert.equal(doneRes.outcome, 'finalized');
      assert.equal(tk1.stage, 'person/review');
      assert.equal(sentCards.length, cardsBeforeFinal + 1); // Final delivery card pushed!
      assert.equal(sentFiles.length, 1); // Long reply >3500 chars uploaded as .md attachment!
      assert.ok(patchedCards.some((p) => p.messageId === tk1.statusCardMessageId));

      // Wait briefly for queued task 2 to auto-dispatch after task 1 released worker slot!
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(store.state.tickets[res2.ticketId].stage, 'working/running');
      assert.equal(createdConvs.length, 2);

      await engine.stop();
    });

    // -----------------------------------------------------------------------
    // 6. Live Sidecar HTTP + runtime.json (0600) + Hook IPC + SSE + Fallback
    // -----------------------------------------------------------------------
    await test('Live Sidecar HTTP/SSE server, runtime.json secret IPC, and offline hook fallback', async () => {
      const liveDataDir = join(workDir, 'live-sidecar');
      const sidecar = spawn(process.execPath, [join(REPO_ROOT, 'sidecars', 'superagent', 'main.mjs')], {
        env: {
          ...process.env,
          PORT: '0',
          ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
          ANTIGRAVITY_SIDECAR_UI_TOKEN: 'test-ui-token-xyz',
          AGY_SUPERAGENT_DATA_DIR: liveDataDir,
          AGY_SUPERAGENT_NO_AUTO_CONNECT: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const runtimePath = join(liveDataDir, 'runtime.json');
      let runtime = null;
      for (let i = 0; i < 60; i++) {
        try {
          const raw = await readFile(runtimePath, 'utf8');
          const parsed = JSON.parse(raw);
          if (parsed?.port > 0 && parsed?.secret) {
            runtime = parsed;
            break;
          }
        } catch {
          // wait for boot
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(runtime, 'runtime.json should be written on startup');
      const rtStat = await stat(runtimePath);
      assert.equal(rtStat.mode & 0o777, 0o600);

      const base = `http://127.0.0.1:${runtime.port}`;

      // /healthz & /preload.js
      const healthRes = await fetch(`${base}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);

      const preloadRes = await fetch(`${base}/preload.js`);
      assert.equal(preloadRes.status, 200);
      assert.ok((await preloadRes.text()).includes('window.sidecar'));

      // UI token enforcement
      const unauthSnap = await fetch(`${base}/api/snapshot`);
      assert.equal(unauthSnap.status, 401);
      const authSnap = await fetch(`${base}/api/snapshot`, {
        headers: { 'X-Sidecar-Token': 'test-ui-token-xyz' },
      });
      assert.equal(authSnap.status, 200);

      // /internal/hook secret enforcement
      const badHook = await fetch(`${base}/internal/hook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Superagent-Secret': 'wrong' },
        body: JSON.stringify({ hookEventName: 'Stop', conversationId: 'conv-12345678' }),
      });
      assert.equal(badHook.status, 401);

      // Real hooks/record-lifecycle.mjs delivers live via runtime.json secret!
      const hookRun = await runHookProcess(
        { hookEventName: 'PreInvocation', conversationId: 'conv-live-12345678' },
        { AGY_SUPERAGENT_DATA_DIR: liveDataDir }
      );
      assert.equal(hookRun.code, 0);
      assert.equal(hookRun.stdout.trim(), '{}');

      // SSE focus-conversation (<5ms jump bridge)
      const sseCtrl = new AbortController();
      const sseRes = await fetch(`${base}/api/ui/events?token=test-ui-token-xyz&visible=1&bridgeId=b1`, {
        signal: sseCtrl.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      await reader.read(); // read ': connected\n\n'

      const focusPromise = fetch(`${base}/api/ui/focus`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'test-ui-token-xyz' },
        body: JSON.stringify({ conversationId: 'conv-jump-99999999' }),
      });
      const { value: sseChunk } = await reader.read();
      const sseText = decoder.decode(sseChunk);
      assert.ok(sseText.includes('focus-conversation'));
      assert.ok(sseText.includes('conv-jump-99999999'));
      await focusPromise;
      sseCtrl.abort();

      // Graceful SIGTERM shutdown cleans up runtime.json
      const exitCode = await new Promise((resolveExit) => {
        sidecar.once('close', (code) => resolveExit(code));
        sidecar.kill('SIGTERM');
      });
      assert.equal(exitCode, 0);

      // Offline hook fallback writes hook_events.jsonl cleanly
      const offlineRun = await runHookProcess(
        { hookEventName: 'Stop', conversationId: 'conv-offline-12345', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' },
        { AGY_SUPERAGENT_DATA_DIR: liveDataDir }
      );
      assert.equal(offlineRun.code, 0);
      assert.equal(offlineRun.stdout.trim(), '{}');
      const fallbackRaw = await readFile(join(liveDataDir, 'hook_events.jsonl'), 'utf8');
      assert.ok(fallbackRaw.includes('conv-offline-12345'));
    });

    // -----------------------------------------------------------------------
    // 7. Privacy & Architectural Red-Line Scan across repository
    // -----------------------------------------------------------------------
    await test('Privacy scan (zero local paths / real credentials) & zero execFileSync/SIGKILL in Sidecar', async () => {
      const scanFiles = [];
      async function walk(dir) {
        const entries = await readdir(dir, { withFileTypes: true });
        for (const e of entries) {
          if (e.name === '.git' || e.name === 'node_modules') continue;
          const p = join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else if (/\.(mjs|js|json|html|css|md|svg)$/.test(e.name)) scanFiles.push(p);
        }
      }
      await walk(REPO_ROOT);

      const personalPathRe = /\/Users\/[a-zA-Z0-9._-]+\//;
      const realFeishuIdRe = /\b(ou|oc|cli)_[0-9a-f]{16,}\b/;

      for (const file of scanFiles) {
        const content = await readFile(file, 'utf8');
        assert.equal(personalPathRe.test(content), false, `Found personal local path in ${file}`);
        assert.equal(realFeishuIdRe.test(content), false, `Found real Feishu ID in ${file}`);

        if (file.includes('/sidecars/superagent/') && file.endsWith('.mjs')) {
          const codeOnly = content
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/^\s*\/\/.*$/gm, '');
          assert.equal(/\bexecFileSync\b/.test(codeOnly), false, `Forbidden execFileSync in ${file}`);
          assert.equal(/kill\(\s*['"]SIGKILL['"]\s*\)|kill\s+-9/.test(codeOnly), false, `Forbidden SIGKILL in ${file}`);
        }
      }

      // Validate all plugin/sidecar/hook JSON manifests strictly parse
      for (const rel of ['plugin.json', 'hooks.json', 'sidecars/superagent/sidecar.json', 'sidecars/superagent/package.json']) {
        const raw = await readFile(join(REPO_ROOT, rel), 'utf8');
        const parsed = JSON.parse(raw);
        assert.ok(parsed && typeof parsed === 'object', `${rel} must parse to JSON object`);
      }

      // Utility check
      const safe = sanitizeAttachmentFilename('../../evil name.png', 'img_123', 'image');
      assert.ok(!safe.includes('..') && !safe.includes('/'));
      const prompt = composePromptWithAttachments('', [{ type: 'image', savedPath: '/brain/x/inbox/a.png' }]);
      assert.ok(prompt.includes('read_file'));
    });

    console.log(`\nAll ${passed} smoke test suites completed.`);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

await runAll();
