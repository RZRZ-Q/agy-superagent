/**
 * SuperAgent Control Plane Engine (RFC-0001 v0.2).
 *
 * Orchestrates:
 * - Ticket lifecycle state machine & human-urgency prioritization
 * - Managed Worker concurrency queue (default maxWorkers = 3)
 * - Delivery retry with exponential backoff (2s -> 4s -> ... -> 60s, alert at 3rd fail)
 * - Throttled Outbox (`im messages patch` >= 2.5s interval, graceful fallback if expired)
 * - Zero-prompt attachment staging (`brain/<convId>/inbox/`)
 * - Three-Signal Anti-Fake-Completion Gate (top-level convId + Stop.fullyIdle + incremental byteOffset)
 * - 5s lightweight reconciler for running Tickets
 */

import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildDeliveryCard,
  buildErrorCard,
  buildHelpCard,
  buildQuestionCard,
  buildSelfTestCard,
  buildSessionsCard,
  buildStatusCard,
  buildStatusOverviewCard,
} from '../channels/lark-cards.mjs';
import {
  composePromptWithAttachments,
  sanitizeAttachmentFilename,
} from '../executors/antigravity-app.mjs';
import { describeToolActivity } from '../executors/transcript.mjs';
import {
  compareTicketsByUrgency,
  evaluatePolicy,
  isPersonAttentionStage,
  routeInboundMessage,
} from './router.mjs';

const PATCH_THROTTLE_MS = 2500;
const RECONCILE_INTERVAL_MS = 5000;
const LONG_REPLY_THRESHOLD = 3500;

function makeTicketId() {
  return `tk_${Date.now().toString(36).slice(-4)}${randomBytes(2).toString('hex')}`;
}

function deriveTitle(text, fallback = '飞书任务') {
  const cleaned = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^\/new\s+/i, '')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 40 ? `${cleaned.slice(0, 39)}…` : cleaned;
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '数秒';
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
}

export class SuperAgentEngine {
  constructor({
    store,
    channel,
    executor,
    onUiChange = () => {},
    onFocusDesktop = () => ({ sent: 0 }),
    log = () => {},
  }) {
    this.store = store;
    this.channel = channel;
    this.executor = executor;
    this.onUiChange = onUiChange;
    this.onFocusDesktop = onFocusDesktop;
    this.log = log;

    this.lastP2pChatId = '';
    this.lastListedSessions = [];
    this.desktopHookActivity = new Map(); // convId -> { activity, lastEvent, updatedAt }
    this._patchState = new Map(); // ticketId -> { lastSentAt, timer }
    this._retryTimers = new Map(); // ticketId -> timer
    this._reconcileTimer = null;
    this._reconciling = false;
    this._finalizingTickets = new Set();

    this.diagnostics = {
      selfTest: null, // { testId, status: 'pending'|'passed'|'failed', messageId, sentAt, verifiedAt, error }
      lastHookAt: 0,
      replayedHooks: 0,
    };
  }

  async start({ autoConnectChannel = true } = {}) {
    await this.store.init();
    await this.channel.checkAuthStatus();

    // Replay fallback hook events queued while Sidecar was offline
    const fallbackEvents = await this.store.drainFallbackHookEvents();
    this.diagnostics.replayedHooks = fallbackEvents.length;
    for (const ev of fallbackEvents) {
      await this.handleHookEvent(ev);
    }

    // Fail-Closed: only start Feishu event consumers automatically when Owner is already configured
    const cfg = this.store.state.config;
    if (
      autoConnectChannel &&
      cfg.enabled &&
      cfg.allowedOpenIds.length > 0 &&
      this.channel.auth.botReady
    ) {
      await this.channel.startConsumers();
    }

    this._reconcileTimer = setInterval(() => {
      void this._reconcileRunningTickets();
    }, RECONCILE_INTERVAL_MS);
    this._reconcileTimer.unref?.();
    this._emitUiChange();
  }

  async stop() {
    if (this._reconcileTimer) {
      clearInterval(this._reconcileTimer);
      this._reconcileTimer = null;
    }
    for (const st of this._patchState.values()) {
      if (st.timer) clearTimeout(st.timer);
    }
    this._patchState.clear();
    for (const timer of this._retryTimers.values()) {
      clearTimeout(timer);
    }
    this._retryTimers.clear();
    await this.channel.stopConsumers();
    await this.store.flush();
  }

  _emitUiChange() {
    try {
      this.onUiChange();
    } catch {
      // ignore
    }
  }

  _getTicket(ticketId) {
    return ticketId ? this.store.state.tickets[ticketId] || null : null;
  }

  _findTicketByConversationId(conversationId, { includeClosed = false } = {}) {
    if (!conversationId) return null;
    for (const tk of Object.values(this.store.state.tickets)) {
      if (tk.conversationId === conversationId && (includeClosed || tk.stage !== 'closed')) {
        return tk;
      }
    }
    return null;
  }

  _findParentTicketForSubagent(subConvId) {
    if (!subConvId) return null;
    for (const tk of Object.values(this.store.state.tickets)) {
      if (tk.stage === 'closed') continue;
      const subs = tk.transcriptCursor?.subagents || {};
      if (subs[subConvId]) {
        return { ticket: tk, subagent: subs[subConvId] };
      }
    }
    return null;
  }

  _countRunningManagedWorkers() {
    let count = 0;
    for (const tk of Object.values(this.store.state.tickets)) {
      if (tk.kind === 'managed' && tk.stage === 'working/running') count += 1;
    }
    return count;
  }

  _getPrimaryOwnerOpenId() {
    return this.store.state.config.allowedOpenIds[0] || '';
  }

  _getTicketFeishuTarget(ticket) {
    if (ticket?.chatId) return { chatId: ticket.chatId };
    if (this.lastP2pChatId) return { chatId: this.lastP2pChatId };
    const owner = this._getPrimaryOwnerOpenId();
    if (owner) return { userId: owner };
    return null;
  }

  // -------------------------------------------------------------------------
  // Throttled Outbox (`im messages patch`, min 2.5s interval)
  // -------------------------------------------------------------------------

  _scheduleStatusPatch(ticket, { immediate = false } = {}) {
    if (!ticket?.statusCardMessageId) return;
    let st = this._patchState.get(ticket.id);
    if (!st) {
      st = { lastSentAt: 0, timer: null };
      this._patchState.set(ticket.id, st);
    }

    const doPatch = async () => {
      st.timer = null;
      const latest = this._getTicket(ticket.id);
      if (!latest || !latest.statusCardMessageId) return;
      st.lastSentAt = Date.now();
      const card = buildStatusCard(latest);
      const res = await this.channel.patchCard({
        messageId: latest.statusCardMessageId,
        card,
      });
      if (!res.ok && res.fallbackNeeded) {
        // Card >14 days or deleted: detach stale status card id so we don't keep failing
        const staleId = latest.statusCardMessageId;
        latest.statusCardMessageId = '';
        this.store.scheduleSave();
        if (immediate) {
          await this.channel.replyCard({ messageId: staleId, card, replyInThread: true });
        }
      }
    };

    const elapsed = Date.now() - st.lastSentAt;
    if (immediate || elapsed >= PATCH_THROTTLE_MS) {
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      void doPatch();
    } else if (!st.timer) {
      st.timer = setTimeout(() => {
        void doPatch();
      }, PATCH_THROTTLE_MS - elapsed);
      st.timer.unref?.();
    }
  }

  async _sendOrReplyCard({ replyToMessageId = '', chatId = '', userId = '', card, ticketId = '' }) {
    let res;
    if (replyToMessageId) {
      res = await this.channel.replyCard({ messageId: replyToMessageId, card });
    } else {
      res = await this.channel.sendCard({ chatId, userId, card });
    }
    if (res.ok && res.messageId && ticketId) {
      this.store.mapCardToTicket(res.messageId, ticketId);
    }
    return res;
  }

  // -------------------------------------------------------------------------
  // Inbound Feishu Messages (`im.message.receive_v1`)
  // -------------------------------------------------------------------------

  async handleInboundMessage(ev) {
    if (!ev?.messageId) return { ignored: true, reason: 'no_message_id' };
    if (this.store.hasDedup(ev.messageId)) {
      return { ignored: true, reason: 'duplicate' };
    }
    this.store.recordDedup(ev.messageId);

    const route = routeInboundMessage({
      event: ev,
      state: this.store.state,
      projectAliases: this.store.projectAliases,
    });

    if (route.action === 'deny') {
      await this.store.appendAudit({
        kind: 'policy_deny',
        eventKind: ev.kind,
        reason: route.reason,
        chatType: ev.chatType,
        messageId: ev.messageId,
      });
      return { denied: true, reason: route.reason };
    }

    if (ev.chatId) this.lastP2pChatId = ev.chatId;
    await this.store.appendAudit({
      kind: 'inbound_message',
      action: route.action,
      command: route.command?.name || '',
      ticketId: route.ticketId || '',
      messageType: ev.messageType,
      attachmentsCount: ev.attachments?.length || 0,
      messageId: ev.messageId,
    });

    if (route.action === 'command') {
      return this._handleSlashCommand(ev, route.command);
    }
    if (route.action === 'answer_attention') {
      return this._resolvePendingAttention(route.ticketId, route.text, { replyToMessageId: ev.messageId });
    }
    if (route.action === 'reply_ticket') {
      return this._deliverMessageToTicket(route.ticketId, ev);
    }
    if (route.action === 'create_managed') {
      return this._createManagedTicket({
        promptText: route.text,
        projectId: route.projectId,
        projectAlias: route.projectAlias,
        chatId: ev.chatId,
        replyToMessageId: ev.messageId,
        inboundMessageId: ev.messageId,
        attachments: ev.attachments || [],
      });
    }
    return { ok: true };
  }

  async _handleSlashCommand(ev, cmd) {
    if (cmd.name === 'help') {
      const activeTk = this._getTicket(this.store.state.activeP2pTicketId);
      await this._sendOrReplyCard({
        replyToMessageId: ev.messageId,
        chatId: ev.chatId,
        card: buildHelpCard(activeTk),
      });
      return { ok: true, command: 'help' };
    }

    if (cmd.name === 'sessions') {
      const convs = await this.executor.listConversations({ pageSize: 12, includeArchived: false, force: true });
      this.lastListedSessions = convs;
      const activeTk = this._getTicket(this.store.state.activeP2pTicketId);
      const card = buildSessionsCard(convs, activeTk?.conversationId || '');
      await this._sendOrReplyCard({ replyToMessageId: ev.messageId, chatId: ev.chatId, card });
      return { ok: true, command: 'sessions', count: convs.length };
    }

    if (cmd.name === 'attach') {
      const target = String(cmd.target || '').trim();
      if (!target) {
        return this._handleSlashCommand(ev, { name: 'sessions' });
      }
      if (this.lastListedSessions.length === 0) {
        this.lastListedSessions = await this.executor.listConversations({ pageSize: 15, includeArchived: false });
      }
      let chosen = null;
      const num = Number.parseInt(target, 10);
      if (/^\d+$/.test(target) && num >= 1 && num <= this.lastListedSessions.length) {
        chosen = this.lastListedSessions[num - 1];
      } else {
        chosen = this.lastListedSessions.find(
          (s) => s.conversationId === target || s.conversationId.startsWith(target)
        );
      }
      if (!chosen) {
        const direct = await this.executor.getConversation(target);
        if (direct.ok && direct.conversation) chosen = direct.conversation;
      }
      if (!chosen) {
        const card = buildErrorCard(
          { id: 'attach', title: '挂载桌面会话', conversationId: '' },
          { message: `未找到序号或会话 ID「${target}」。请先发送 /sessions 查看最新列表。` }
        );
        await this._sendOrReplyCard({ replyToMessageId: ev.messageId, chatId: ev.chatId, card });
        return { ok: false, command: 'attach' };
      }
      const tk = await this.attachConversation({
        conversationId: chosen.conversationId,
        title: chosen.title,
        projectId: chosen.projectId,
        runState: chosen.runState || '',
        chatId: ev.chatId,
        replyToMessageId: ev.messageId,
        notifyFeishu: true,
      });
      return { ok: true, command: 'attach', ticketId: tk.id };
    }

    if (cmd.name === 'detach' || cmd.name === 'cancel') {
      const targetId = cmd.target || this.store.state.activeP2pTicketId;
      const tk =
        this._getTicket(targetId) ||
        Object.values(this.store.state.tickets).find((t) => t.id.startsWith(targetId) && t.stage !== 'closed');
      if (!tk) {
        await this._sendOrReplyCard({
          replyToMessageId: ev.messageId,
          chatId: ev.chatId,
          card: buildHelpCard(null),
        });
        return { ok: false, command: cmd.name };
      }
      await this.detachTicket(tk.id, { replyToMessageId: ev.messageId, chatId: ev.chatId });
      return { ok: true, command: cmd.name, ticketId: tk.id };
    }

    if (cmd.name === 'status') {
      const tickets = Object.values(this.store.state.tickets)
        .filter((t) => t.stage !== 'closed')
        .sort(compareTicketsByUrgency);
      const inboxCount = tickets.filter((t) => isPersonAttentionStage(t.stage)).length;
      const runningCount = tickets.filter((t) => t.stage === 'working/running' || t.stage === 'working/queued').length;
      const activeTk = this._getTicket(this.store.state.activeP2pTicketId);
      const card = buildStatusOverviewCard({
        inboxCount,
        runningCount,
        attachedCount: tickets.length,
        activeTicket: activeTk && activeTk.stage !== 'closed' ? activeTk : null,
        items: tickets,
      });
      await this._sendOrReplyCard({ replyToMessageId: ev.messageId, chatId: ev.chatId, card });
      return { ok: true, command: 'status' };
    }

    if (cmd.name === 'answer') {
      const activeId = this.store.state.activeP2pTicketId;
      const attentionTk =
        (activeId && this._getTicket(activeId)?.pendingAttention ? this._getTicket(activeId) : null) ||
        Object.values(this.store.state.tickets).find((t) => t.stage === 'person/attention' && t.pendingAttention);
      if (!attentionTk || !cmd.answer) {
        await this._sendOrReplyCard({
          replyToMessageId: ev.messageId,
          chatId: ev.chatId,
          card: buildHelpCard(this._getTicket(activeId)),
        });
        return { ok: false, command: 'answer' };
      }
      return this._resolvePendingAttention(attentionTk.id, cmd.answer, { replyToMessageId: ev.messageId });
    }

    if (cmd.name === 'new') {
      if (!cmd.prompt && (!ev.attachments || ev.attachments.length === 0)) {
        await this._sendOrReplyCard({
          replyToMessageId: ev.messageId,
          chatId: ev.chatId,
          card: buildHelpCard(this._getTicket(this.store.state.activeP2pTicketId)),
        });
        return { ok: false, command: 'new' };
      }
      return this._createManagedTicket({
        promptText: cmd.prompt,
        projectId: cmd.projectId,
        projectAlias: cmd.projectAlias,
        chatId: ev.chatId,
        replyToMessageId: ev.messageId,
        inboundMessageId: ev.messageId,
        attachments: ev.attachments || [],
      });
    }

    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Inbound Card Callback (`card.action.trigger`)
  // -------------------------------------------------------------------------

  async handleCardAction(ev) {
    if (!ev?.eventId) return { ignored: true, reason: 'no_event_id' };
    if (this.store.hasDedup(ev.eventId)) {
      return { ignored: true, reason: 'duplicate' };
    }
    this.store.recordDedup(ev.eventId);

    const policy = evaluatePolicy({ event: ev, config: this.store.state.config });
    if (!policy.allowed) {
      await this.store.appendAudit({
        kind: 'policy_deny',
        eventKind: ev.kind,
        reason: policy.reason,
        eventId: ev.eventId,
      });
      return { denied: true, reason: policy.reason };
    }

    if (ev.chatId) this.lastP2pChatId = ev.chatId;
    const val = ev.actionValue && typeof ev.actionValue === 'object' ? ev.actionValue : {};
    const action = String(val.action || '');

    await this.store.appendAudit({
      kind: 'card_action',
      action,
      ticketId: val.ticketId || '',
      eventId: ev.eventId,
    });

    if (action === 'selftest_ack') {
      const testId = String(val.testId || 'self');
      const now = Date.now();
      this.diagnostics.selfTest = {
        ...(this.diagnostics.selfTest || {}),
        testId,
        status: 'passed',
        verifiedAt: now,
        error: '',
      };
      if (ev.messageId) {
        await this.channel.patchCard({
          messageId: ev.messageId,
          card: buildSelfTestCard({ testId, verified: true }),
        });
      }
      this._emitUiChange();
      return { ok: true, action };
    }

    if (action === 'focus_desktop') {
      const convId = String(val.conversationId || this._getTicket(val.ticketId)?.conversationId || '');
      if (convId) {
        this.onFocusDesktop(convId);
      }
      return { ok: true, action, conversationId: convId };
    }

    if (action === 'list_sessions') {
      const convs = await this.executor.listConversations({ pageSize: 12, includeArchived: false, force: true });
      this.lastListedSessions = convs;
      const activeTk = this._getTicket(this.store.state.activeP2pTicketId);
      await this._sendOrReplyCard({
        chatId: ev.chatId,
        userId: ev.operatorId,
        card: buildSessionsCard(convs, activeTk?.conversationId || ''),
      });
      return { ok: true, action };
    }

    if (action === 'attach_session' && val.conversationId) {
      const cached = this.lastListedSessions.find((s) => s.conversationId === val.conversationId);
      const convInfo = cached || (await this.executor.getConversation(val.conversationId)).conversation;
      const tk = await this.attachConversation({
        conversationId: val.conversationId,
        title: convInfo?.title || `Session ${val.conversationId.slice(0, 8)}`,
        projectId: convInfo?.projectId || '',
        runState: convInfo?.runState || '',
        chatId: ev.chatId,
        notifyFeishu: true,
      });
      return { ok: true, action, ticketId: tk.id };
    }

    if (action === 'detach_ticket' && val.ticketId) {
      await this.detachTicket(val.ticketId, { chatId: ev.chatId, patchMessageId: ev.messageId });
      return { ok: true, action };
    }

    if (action === 'answer_question' && val.ticketId) {
      const answerText = String(val.optionText || val.optionIndex || '').trim();
      return this._resolvePendingAttention(val.ticketId, answerText, {
        questionCardMessageId: ev.messageId,
      });
    }

    if (action === 'retry_delivery' && val.ticketId) {
      await this.retryDelivery(val.ticketId);
      return { ok: true, action };
    }

    return { ok: true, action };
  }

  // -------------------------------------------------------------------------
  // Mode A: Managed Worker Ticket Creation & Concurrency Queue
  // -------------------------------------------------------------------------

  async _createManagedTicket({
    promptText = '',
    projectId = '',
    projectAlias = '',
    chatId = '',
    replyToMessageId = '',
    inboundMessageId = '',
    attachments = [],
  }) {
    const now = Date.now();
    const ticketId = makeTicketId();
    const maxWorkers = this.store.state.config.maxWorkers || 3;
    const runningManaged = this._countRunningManagedWorkers();
    const shouldQueue = runningManaged >= maxWorkers;

    const ticket = {
      id: ticketId,
      kind: 'managed',
      conversationId: '',
      projectId: projectId || this.store.state.config.defaultProjectId || this.executor.defaultProjectId || '',
      projectAlias: projectAlias || '',
      title: deriveTitle(promptText, attachments.length ? '飞书附件任务' : '托管任务'),
      stage: shouldQueue ? 'working/queued' : 'working/running',
      activity: shouldQueue ? '排队等待托管 Worker 槽位…' : '正在创建 Antigravity 会话…',
      chatId: chatId || this.lastP2pChatId || '',
      statusCardMessageId: '',
      queuePosition: shouldQueue ? this._getQueuedTickets().length + 1 : 0,
      turnStartedAt: now,
      createdAt: now,
      updatedAt: now,
      deliveryAttempts: 0,
      lastError: '',
      pendingAttention: null,
      lastReport: null,
      pendingPayload: {
        promptText,
        inboundMessageId,
        attachments,
      },
      transcriptCursor: {
        byteOffset: 0,
        lastDeliveredStepIndex: -1,
        subagents: {},
        lastActivity: '',
      },
    };

    this.store.state.tickets[ticketId] = ticket;
    this.store.state.activeP2pTicketId = ticketId;
    this.store.scheduleSave();
    this._emitUiChange();

    // Send accepted Status Card right away (confirm once -> stay quiet!)
    const target = this._getTicketFeishuTarget(ticket);
    const sendRes = await this._sendOrReplyCard({
      replyToMessageId,
      chatId: target?.chatId,
      userId: target?.userId,
      card: buildStatusCard(ticket),
      ticketId: ticket.id,
    });
    if (sendRes.ok && sendRes.messageId) {
      ticket.statusCardMessageId = sendRes.messageId;
      if (sendRes.chatId) ticket.chatId = sendRes.chatId;
      this.store.scheduleSave();
    }

    if (!shouldQueue) {
      await this._dispatchManagedTicket(ticket);
    }

    return { ok: true, ticketId: ticket.id, queued: shouldQueue };
  }

  _getQueuedTickets() {
    return Object.values(this.store.state.tickets)
      .filter((t) => t.kind === 'managed' && t.stage === 'working/queued')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async _drainManagedQueue() {
    const maxWorkers = this.store.state.config.maxWorkers || 3;
    const queued = this._getQueuedTickets();
    let running = this._countRunningManagedWorkers();

    for (const tk of queued) {
      if (running >= maxWorkers) break;
      running += 1;
      tk.queuePosition = 0;
      tk.stage = 'working/running';
      tk.activity = '槽位已就绪，正在启动会话…';
      tk.turnStartedAt = Date.now();
      tk.updatedAt = Date.now();
      this.store.scheduleSave();
      this._scheduleStatusPatch(tk, { immediate: true });
      this._emitUiChange();
      void this._dispatchManagedTicket(tk);
    }
  }

  async _stageAttachments(conversationId, inboundMessageId, attachments = []) {
    if (!attachments || attachments.length === 0) return [];
    const inboxDir = await this.executor.ensureInboxDir(conversationId);
    const staged = [];
    for (const att of attachments) {
      const safeFilename = sanitizeAttachmentFilename(att.filename, att.fileKey, att.type);
      const dl = await this.channel.downloadResource({
        messageId: inboundMessageId,
        fileKey: att.fileKey,
        type: att.type,
        destDir: inboxDir,
        safeFilename,
      });
      if (dl.ok && dl.savedPath) {
        staged.push({
          type: att.type,
          fileKey: att.fileKey,
          savedPath: dl.savedPath,
          sizeBytes: dl.sizeBytes,
        });
      }
    }
    return staged;
  }

  async _dispatchManagedTicket(ticket) {
    const payload = ticket.pendingPayload || { promptText: '', inboundMessageId: '', attachments: [] };
    const hasAttachments = Array.isArray(payload.attachments) && payload.attachments.length > 0;
    const tags = ['agy-superagent', `ticket:${ticket.id}`];
    const model = this.store.state.config.defaultModel || 'pro';

    try {
      if (!ticket.conversationId) {
        // Zero-prompt attachment rule (RFC §4.3): create EMPTY idle conversation first if attachments exist!
        const created = await this.executor.createConversation({
          projectId: ticket.projectId,
          title: ticket.title,
          model,
          tags,
          prompt: hasAttachments ? '' : payload.promptText,
        });
        if (!created.ok || !created.conversationId) {
          throw new Error(created.error || 'CreateConversation failed');
        }
        ticket.conversationId = created.conversationId;
        if (created.conversation?.projectId) {
          ticket.projectId = created.conversation.projectId;
        }
        this.store.scheduleSave();

        if (hasAttachments) {
          ticket.activity = `正在将 ${payload.attachments.length} 个附件落盘至免弹窗收件箱…`;
          this._scheduleStatusPatch(ticket);
          const staged = await this._stageAttachments(
            ticket.conversationId,
            payload.inboundMessageId,
            payload.attachments
          );
          const fullPrompt = composePromptWithAttachments(payload.promptText, staged);
          const sent = await this.executor.sendMessage(ticket.conversationId, fullPrompt, {
            title: 'Feishu message',
            projectId: ticket.projectId,
          });
          if (!sent.ok) {
            throw new Error(sent.error || 'send-message with attachments failed');
          }
        }
      } else {
        // Retrying delivery on an already-created conversation
        const staged = hasAttachments
          ? await this._stageAttachments(ticket.conversationId, payload.inboundMessageId, payload.attachments)
          : [];
        const fullPrompt = composePromptWithAttachments(payload.promptText, staged);
        const sent = await this.executor.sendMessage(ticket.conversationId, fullPrompt, {
          title: 'Feishu message',
          projectId: ticket.projectId,
        });
        if (!sent.ok) {
          throw new Error(sent.error || 'send-message failed');
        }
      }

      ticket.deliveryAttempts = 0;
      ticket.lastError = '';
      ticket.pendingPayload = null;
      ticket.stage = 'working/running';
      ticket.activity = '已进入 Antigravity 执行中，完成后自动汇报';
      ticket.updatedAt = Date.now();
      this.store.scheduleSave();
      this._scheduleStatusPatch(ticket, { immediate: true });
      this._emitUiChange();
    } catch (err) {
      await this._handleDeliveryFailure(ticket, err?.message || String(err));
    }
  }

  // -------------------------------------------------------------------------
  // Mode B: Attached Desktop Session & Follow-up Message Delivery
  // -------------------------------------------------------------------------

  async attachConversation({
    conversationId,
    title = '',
    projectId = '',
    runState = '',
    chatId = '',
    replyToMessageId = '',
    notifyFeishu = false,
  }) {
    let ticket = this._findTicketByConversationId(conversationId, { includeClosed: true });
    const summary = await this.executor.readLatestReplySummary(conversationId);
    const now = Date.now();
    const isRunningNow = runState === 'RUN_STATE_RUNNING';

    if (!ticket) {
      ticket = {
        id: makeTicketId(),
        kind: 'attached',
        conversationId,
        projectId: projectId || '',
        projectAlias: '',
        title: title || `Session ${conversationId.slice(0, 8)}`,
        stage: isRunningNow ? 'working/running' : 'idle',
        activity: isRunningNow
          ? '桌面会话正在执行中，完成后将主动汇报'
          : summary.text
            ? `最近结论：${summary.text.replace(/\s+/g, ' ').slice(0, 110)}`
            : '已挂载桌面会话，可直接续聊',
        chatId: chatId || this.lastP2pChatId || '',
        statusCardMessageId: '',
        queuePosition: 0,
        turnStartedAt: now,
        createdAt: now,
        updatedAt: now,
        deliveryAttempts: 0,
        lastError: '',
        pendingAttention: null,
        lastReport: summary.text ? { text: summary.text, deliveredAt: now } : null,
        pendingPayload: null,
        transcriptCursor: {
          byteOffset: summary.byteOffset || 0,
          lastDeliveredStepIndex: summary.stepIndex ?? -1,
          subagents: summary.subagents || {},
          lastActivity: '',
        },
      };
      this.store.state.tickets[ticket.id] = ticket;
    } else {
      ticket.title = title || ticket.title;
      if (projectId) ticket.projectId = projectId;
      if (chatId) ticket.chatId = chatId;
      if (ticket.stage === 'closed') ticket.stage = 'idle';
      ticket.updatedAt = now;
      if (summary.byteOffset > (ticket.transcriptCursor?.byteOffset || 0)) {
        ticket.transcriptCursor = {
          ...(ticket.transcriptCursor || {}),
          byteOffset: summary.byteOffset,
          lastDeliveredStepIndex: Math.max(ticket.transcriptCursor?.lastDeliveredStepIndex ?? -1, summary.stepIndex ?? -1),
          subagents: { ...(ticket.transcriptCursor?.subagents || {}), ...(summary.subagents || {}) },
        };
      }
      if (summary.text) {
        ticket.activity = `最近结论：${summary.text.replace(/\s+/g, ' ').slice(0, 110)}`;
      }
    }

    this.store.state.activeP2pTicketId = ticket.id;
    this.store.scheduleSave();
    this._emitUiChange();

    if (notifyFeishu) {
      const target = this._getTicketFeishuTarget(ticket);
      if (replyToMessageId || target) {
        const res = await this._sendOrReplyCard({
          replyToMessageId,
          chatId: target?.chatId,
          userId: target?.userId,
          card: buildStatusCard(ticket),
          ticketId: ticket.id,
        });
        if (res.ok && res.messageId) {
          ticket.statusCardMessageId = res.messageId;
          if (res.chatId) ticket.chatId = res.chatId;
          this.store.scheduleSave();
        }
      }
    }

    await this.store.appendAudit({
      kind: 'session_attached',
      ticketId: ticket.id,
      conversationId,
    });
    return ticket;
  }

  async detachTicket(ticketId, { replyToMessageId = '', chatId = '', patchMessageId = '' } = {}) {
    const ticket = this._getTicket(ticketId);
    if (!ticket) return false;

    const retryTimer = this._retryTimers.get(ticketId);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this._retryTimers.delete(ticketId);
    }

    ticket.stage = 'closed';
    ticket.pendingAttention = null;
    ticket.pendingPayload = null;
    ticket.activity = '已解除飞书同步（桌面原会话完整保留）';
    ticket.updatedAt = Date.now();

    if (this.store.state.activeP2pTicketId === ticket.id) {
      this.store.state.activeP2pTicketId = '';
    }
    this.store.scheduleSave();
    this._emitUiChange();

    const closedCard = buildStatusCard(ticket);
    if (patchMessageId) {
      await this.channel.patchCard({ messageId: patchMessageId, card: closedCard });
    } else if (ticket.statusCardMessageId) {
      this._scheduleStatusPatch(ticket, { immediate: true });
    }
    if (replyToMessageId) {
      await this._sendOrReplyCard({
        replyToMessageId,
        chatId,
        card: closedCard,
      });
    }

    await this.store.appendAudit({
      kind: 'ticket_detached',
      ticketId: ticket.id,
      conversationId: ticket.conversationId,
    });
    void this._drainManagedQueue();
    return true;
  }

  async _deliverMessageToTicket(ticketId, ev) {
    const ticket = this._getTicket(ticketId);
    if (!ticket || !ticket.conversationId) {
      return this._createManagedTicket({
        promptText: ev.content,
        chatId: ev.chatId,
        replyToMessageId: ev.messageId,
        inboundMessageId: ev.messageId,
        attachments: ev.attachments || [],
      });
    }

    const now = Date.now();
    ticket.stage = 'working/running';
    ticket.turnStartedAt = now;
    ticket.updatedAt = now;
    ticket.lastError = '';
    ticket.activity = '正在投递消息到桌面会话…';
    if (ev.chatId) ticket.chatId = ev.chatId;
    ticket.pendingPayload = {
      promptText: ev.content || '',
      inboundMessageId: ev.messageId,
      attachments: ev.attachments || [],
    };
    this.store.scheduleSave();
    this._emitUiChange();

    // Send or refresh status card so user gets immediate single-confirmation feedback
    const sendRes = await this._sendOrReplyCard({
      replyToMessageId: ev.messageId,
      chatId: ticket.chatId,
      card: buildStatusCard(ticket),
      ticketId: ticket.id,
    });
    if (sendRes.ok && sendRes.messageId) {
      ticket.statusCardMessageId = sendRes.messageId;
      this.store.scheduleSave();
    }

    await this._dispatchFollowUp(ticket);
    return { ok: true, ticketId: ticket.id };
  }

  async _dispatchFollowUp(ticket) {
    const payload = ticket.pendingPayload || { promptText: '', inboundMessageId: '', attachments: [] };
    try {
      const staged =
        payload.attachments?.length > 0
          ? await this._stageAttachments(ticket.conversationId, payload.inboundMessageId, payload.attachments)
          : [];
      const fullPrompt = composePromptWithAttachments(payload.promptText, staged);
      const res = await this.executor.sendMessage(ticket.conversationId, fullPrompt, {
        title: 'Feishu message',
        projectId: ticket.projectId,
      });
      if (!res.ok) {
        throw new Error(res.error || 'agentapi send-message failed');
      }
      ticket.deliveryAttempts = 0;
      ticket.lastError = '';
      ticket.pendingPayload = null;
      ticket.stage = 'working/running';
      ticket.activity = '已送达 Antigravity，执行中…';
      ticket.updatedAt = Date.now();
      this.store.scheduleSave();
      this._scheduleStatusPatch(ticket, { immediate: true });
      this._emitUiChange();
    } catch (err) {
      await this._handleDeliveryFailure(ticket, err?.message || String(err));
    }
  }

  async _handleDeliveryFailure(ticket, errorMsg) {
    ticket.deliveryAttempts = (ticket.deliveryAttempts || 0) + 1;
    ticket.stage = 'person/delivery';
    ticket.lastError = errorMsg;
    ticket.activity = `投递失败（第 ${ticket.deliveryAttempts} 次），自动重试中…`;
    ticket.updatedAt = Date.now();
    this.store.scheduleSave();
    this._emitUiChange();

    await this.store.appendAudit({
      kind: 'delivery_failure',
      ticketId: ticket.id,
      attempts: ticket.deliveryAttempts,
      error: errorMsg.slice(0, 240),
    });

    if (ticket.deliveryAttempts === 3) {
      const target = this._getTicketFeishuTarget(ticket);
      if (target) {
        await this._sendOrReplyCard({
          ...target,
          card: buildErrorCard(ticket, { kind: 'delivery', message: errorMsg }),
          ticketId: ticket.id,
        });
      }
    } else {
      this._scheduleStatusPatch(ticket);
    }

    const delayMs = Math.min(60000, 2000 * 2 ** Math.min(5, ticket.deliveryAttempts - 1));
    const prev = this._retryTimers.get(ticket.id);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this._retryTimers.delete(ticket.id);
      void this.retryDelivery(ticket.id);
    }, delayMs);
    timer.unref?.();
    this._retryTimers.set(ticket.id, timer);
  }

  async retryDelivery(ticketId) {
    const ticket = this._getTicket(ticketId);
    if (!ticket || ticket.stage === 'closed' || !ticket.pendingPayload) return false;
    const prev = this._retryTimers.get(ticketId);
    if (prev) {
      clearTimeout(prev);
      this._retryTimers.delete(ticketId);
    }
    if (ticket.kind === 'managed' && !ticket.conversationId) {
      await this._dispatchManagedTicket(ticket);
    } else {
      await this._dispatchFollowUp(ticket);
    }
    return true;
  }

  async _resolvePendingAttention(ticketId, rawAnswer, { replyToMessageId = '', questionCardMessageId = '' } = {}) {
    const ticket = this._getTicket(ticketId);
    if (!ticket || !ticket.pendingAttention) return { ok: false, reason: 'no_pending_attention' };

    const firstQ = ticket.pendingAttention.questions?.[0];
    const options = Array.isArray(firstQ?.options) ? firstQ.options : [];
    let answerText = String(rawAnswer || '').trim();
    if (/^\d+$/.test(answerText)) {
      const idx = Number.parseInt(answerText, 10) - 1;
      if (idx >= 0 && idx < options.length) {
        answerText = options[idx];
      }
    }

    const answeredAttention = {
      ...ticket.pendingAttention,
      answeredText: answerText,
    };
    const qCardMsgId = questionCardMessageId || ticket.pendingAttention.cardMessageId || '';
    ticket.pendingAttention = null;
    ticket.stage = 'working/running';
    ticket.turnStartedAt = Date.now();
    ticket.activity = `已收到你的选择，继续执行中…`;
    ticket.updatedAt = Date.now();
    ticket.pendingPayload = {
      promptText: answerText,
      inboundMessageId: replyToMessageId,
      attachments: [],
    };
    this.store.scheduleSave();
    this._emitUiChange();

    if (qCardMsgId) {
      await this.channel.patchCard({
        messageId: qCardMsgId,
        card: buildQuestionCard(ticket, answeredAttention),
      });
    }

    await this._dispatchFollowUp(ticket);
    return { ok: true, ticketId: ticket.id, answerText };
  }

  // -------------------------------------------------------------------------
  // Three-Signal Anti-Fake-Completion Gate (RFC-0001 v0.2 §5.2)
  // -------------------------------------------------------------------------

  async handleHookEvent(ev) {
    if (!ev?.conversationId || !ev?.hookEventName) return { handled: false };
    this.diagnostics.lastHookAt = Date.now();

    const eventName = String(ev.hookEventName);
    const convId = String(ev.conversationId);

    // Record lightweight desktop activity for UI panel display
    const act =
      eventName === 'PostToolUse'
        ? describeToolActivity(ev.toolName)
        : eventName === 'PreInvocation'
          ? '正在思考…'
          : eventName === 'Stop'
            ? ev.fullyIdle === false
              ? '后台任务运行中…'
              : '本轮已完成'
            : '会话活跃';
    this.desktopHookActivity.set(convId, {
      activity: act,
      lastEvent: eventName,
      updatedAt: Date.now(),
    });

    // Signal 1: Exact top-level Ticket match ONLY!
    const ticket = this._findTicketByConversationId(convId);
    if (!ticket) {
      // Check if this event belongs to a known subagent of an active Ticket
      const parentMatch = this._findParentTicketForSubagent(convId);
      if (parentMatch) {
        const { ticket: parentTk, subagent } = parentMatch;
        parentTk.activity = `子 Agent（${subagent.role || '协作'}）：${act}`;
        parentTk.updatedAt = Date.now();
        this.store.scheduleSave();
        this._scheduleStatusPatch(parentTk); // Throttled subtitle only — NEVER complete!
        this._emitUiChange();
        return { handled: true, subagentOf: parentTk.id };
      }
      this._emitUiChange();
      return { handled: false, reason: 'untracked_conversation' };
    }

    ticket.updatedAt = Date.now();

    if (eventName === 'PreInvocation' || eventName === 'SessionStart') {
      if (ticket.stage !== 'working/running') {
        ticket.stage = 'working/running';
        ticket.turnStartedAt = Date.now();
      }
      ticket.activity = '正在思考与规划…';
      this.store.scheduleSave();
      this._scheduleStatusPatch(ticket);
      this._emitUiChange();
      return { handled: true, ticketId: ticket.id };
    }

    if (eventName === 'PostToolUse') {
      ticket.stage = 'working/running';
      ticket.activity = describeToolActivity(ev.toolName);
      this.store.scheduleSave();
      if (ev.toolName === 'ask_question') {
        await this._checkTranscriptForQuestionOrDelivery(ticket, { allowFinalDelivery: false });
      } else {
        this._scheduleStatusPatch(ticket);
      }
      this._emitUiChange();
      return { handled: true, ticketId: ticket.id };
    }

    if (eventName === 'Stop') {
      const reason = String(ev.terminationReason || '');

      if (reason === 'ERROR') {
        ticket.stage = 'person/blocked';
        ticket.lastError = ev.error || '会话执行异常终止 (ERROR)';
        ticket.activity = '执行报错，等待排查';
        this.store.scheduleSave();
        this._scheduleStatusPatch(ticket, { immediate: true });
        const target = this._getTicketFeishuTarget(ticket);
        if (target) {
          await this._sendOrReplyCard({
            ...target,
            card: buildErrorCard(ticket, { kind: 'blocked', message: ticket.lastError }),
            ticketId: ticket.id,
          });
        }
        this._emitUiChange();
        void this._drainManagedQueue();
        return { handled: true, ticketId: ticket.id, outcome: 'blocked' };
      }

      if (reason === 'USER_CANCELED') {
        ticket.stage = 'idle';
        ticket.activity = '本轮已取消/暂停';
        this.store.scheduleSave();
        this._scheduleStatusPatch(ticket, { immediate: true });
        this._emitUiChange();
        void this._drainManagedQueue();
        return { handled: true, ticketId: ticket.id, outcome: 'canceled' };
      }

      // Signal 2: Strict fullyIdle === true gate!
      if (ev.fullyIdle === false) {
        ticket.stage = 'working/running';
        ticket.activity = '后台任务或子 Agent 运行中，等待汇总…';
        this.store.scheduleSave();
        this._scheduleStatusPatch(ticket);
        this._emitUiChange();
        return { handled: true, ticketId: ticket.id, outcome: 'waiting_background' };
      }

      // Only deliver when fullyIdle === true AND terminationReason is NO_TOOL_CALL (or empty)
      if (ev.fullyIdle === true && (!reason || reason === 'NO_TOOL_CALL')) {
        const delivered = await this._checkTranscriptForQuestionOrDelivery(ticket, { allowFinalDelivery: true });
        if (!delivered && ticket.stage === 'working/running') {
          // Guard against slight transcript.jsonl disk-flush lag right after Stop hook
          const retryCheck = setTimeout(() => {
            const latest = this._getTicket(ticket.id);
            if (latest && latest.stage === 'working/running') {
              void this._checkTranscriptForQuestionOrDelivery(latest, { allowFinalDelivery: true });
            }
          }, 400);
          retryCheck.unref?.();
        }
        return { handled: true, ticketId: ticket.id, outcome: 'finalized' };
      }
    }

    return { handled: true, ticketId: ticket.id };
  }

  async _checkTranscriptForQuestionOrDelivery(ticket, { allowFinalDelivery = true } = {}) {
    if (!ticket?.conversationId) return;
    if (this._finalizingTickets.has(ticket.id)) return;
    this._finalizingTickets.add(ticket.id);

    try {
      const scan = await this.executor.readTranscriptIncremental(
        ticket.conversationId,
        ticket.transcriptCursor
      );
      ticket.transcriptCursor = scan.cursor;
      if (scan.cursor.lastActivity && ticket.stage === 'working/running') {
        ticket.activity = scan.cursor.lastActivity;
      }

      // 1. Check for pending ask_question -> push interactive Question Card!
      if (
        scan.pendingQuestion &&
        scan.pendingQuestion.stepIndex !== ticket.lastQuestionStepIndex
      ) {
        ticket.lastQuestionStepIndex = scan.pendingQuestion.stepIndex;
        ticket.stage = 'person/attention';
        ticket.activity = '等待你的决策回复';
        ticket.pendingAttention = {
          kind: 'ask_question',
          stepIndex: scan.pendingQuestion.stepIndex,
          questions: scan.pendingQuestion.questions,
          summary: scan.pendingQuestion.questions?.[0]?.question || '需要你确认',
          createdAt: Date.now(),
          cardMessageId: '',
        };
        ticket.updatedAt = Date.now();
        this.store.scheduleSave();
        this._scheduleStatusPatch(ticket, { immediate: true });

        const target = this._getTicketFeishuTarget(ticket);
        if (target) {
          const res = await this._sendOrReplyCard({
            ...target,
            card: buildQuestionCard(ticket, ticket.pendingAttention),
            ticketId: ticket.id,
          });
          if (res.ok && res.messageId) {
            ticket.pendingAttention.cardMessageId = res.messageId;
            this.store.scheduleSave();
          }
        }
        this._emitUiChange();
        return true;
      }

      // 2. Check for explicit transcript error
      if (scan.latestError && allowFinalDelivery) {
        ticket.stage = 'person/blocked';
        ticket.lastError = scan.latestError.message;
        ticket.activity = '执行遇到错误';
        ticket.updatedAt = Date.now();
        this.store.scheduleSave();
        this._scheduleStatusPatch(ticket, { immediate: true });
        const target = this._getTicketFeishuTarget(ticket);
        if (target) {
          await this._sendOrReplyCard({
            ...target,
            card: buildErrorCard(ticket, { kind: 'blocked', message: scan.latestError.message }),
            ticketId: ticket.id,
          });
        }
        this._emitUiChange();
        void this._drainManagedQueue();
        return true;
      }

      // 3. True completion delivery (Signal 3: new completed PLANNER_RESPONSE > lastDeliveredStepIndex)
      const planner = scan.latestPlanner;
      if (
        allowFinalDelivery &&
        planner &&
        !planner.hasToolCalls &&
        planner.status === 'DONE' &&
        planner.stepIndex > (ticket.transcriptCursor.lastDeliveredStepIndex ?? -1)
      ) {
        let replyText = planner.text || '';
        if (planner.truncatedContent) {
          const hydrated = await this.executor.hydrateFullStep(ticket.conversationId, planner.stepIndex);
          if (hydrated) replyText = hydrated;
        }

        const artifacts = await this.executor.scanTurnArtifacts(
          ticket.conversationId,
          ticket.turnStartedAt || 0
        );

        let longReplyFilePath = '';
        let longReplyFileName = '';
        if (replyText.length > LONG_REPLY_THRESHOLD) {
          try {
            const inboxDir = await this.executor.ensureInboxDir(ticket.conversationId);
            longReplyFileName = `reply-${ticket.id}-step${planner.stepIndex}.md`;
            longReplyFilePath = join(inboxDir, longReplyFileName);
            await writeFile(longReplyFilePath, replyText, { encoding: 'utf8', mode: 0o600 });
          } catch {
            longReplyFilePath = '';
            longReplyFileName = '';
          }
        }

        const durationText = formatDuration(Date.now() - (ticket.turnStartedAt || Date.now()));
        ticket.transcriptCursor.lastDeliveredStepIndex = planner.stepIndex;
        ticket.stage = 'person/review';
        ticket.pendingAttention = null;
        ticket.activity = `本轮已完成（${durationText}）`;
        ticket.updatedAt = Date.now();
        ticket.lastReport = {
          stepIndex: planner.stepIndex,
          text: replyText.slice(0, 1200),
          artifacts: artifacts.map((a) => ({ name: a.name, kind: a.kind })),
          deliveredAt: Date.now(),
          durationText,
        };
        this.store.scheduleSave();

        // Patch original status card to green completed state
        this._scheduleStatusPatch(ticket, { immediate: true });

        // Push final high-signal Delivery Card
        const target = this._getTicketFeishuTarget(ticket);
        if (target) {
          const deliveryRes = await this._sendOrReplyCard({
            ...target,
            card: buildDeliveryCard(ticket, {
              text: replyText,
              durationText,
              artifacts,
              longReplyFileName,
            }),
            ticketId: ticket.id,
          });

          const replyMsgId = deliveryRes.messageId || '';
          if (longReplyFilePath) {
            await this.channel.sendFile({
              ...target,
              filePath: longReplyFilePath,
              replyToMessageId: replyMsgId,
            });
          }
          for (const art of artifacts.slice(0, 3)) {
            if (art.kind === 'image') {
              await this.channel.sendImage({ ...target, imagePath: art.path, replyToMessageId: replyMsgId });
            } else {
              await this.channel.sendFile({ ...target, filePath: art.path, replyToMessageId: replyMsgId });
            }
          }
        }

        await this.store.appendAudit({
          kind: 'turn_delivered',
          ticketId: ticket.id,
          conversationId: ticket.conversationId,
          stepIndex: planner.stepIndex,
          replyChars: replyText.length,
          artifactsCount: artifacts.length,
        });
        this._emitUiChange();
        void this._drainManagedQueue();
        return true;
      } else {
        this.store.scheduleSave();
        return false;
      }
    } finally {
      this._finalizingTickets.delete(ticket.id);
    }
  }

  /**
   * 5s lightweight reconciler: ONLY polls active `working/running` tickets to guard against dropped Stop hooks.
   */
  async _reconcileRunningTickets() {
    if (this._reconciling) return;
    const running = Object.values(this.store.state.tickets).filter(
      (t) => t.stage === 'working/running' && t.conversationId
    );
    if (running.length === 0) return;

    this._reconciling = true;
    try {
      for (const tk of running) {
        const res = await this.executor.getConversation(tk.conversationId);
        const runState = res.ok ? res.conversation?.runState : '';
        if (runState === 'RUN_STATE_IDLE' && Date.now() - (tk.turnStartedAt || 0) >= 3500) {
          await this._checkTranscriptForQuestionOrDelivery(tk, { allowFinalDelivery: true });
        } else {
          await this._checkTranscriptForQuestionOrDelivery(tk, { allowFinalDelivery: false });
        }
      }
    } catch {
      // never throw inside interval
    } finally {
      this._reconciling = false;
    }
  }

  // -------------------------------------------------------------------------
  // Sidecar Desktop UI Actions & Live Snapshot
  // -------------------------------------------------------------------------

  async confirmOwner(openId) {
    const clean = String(openId || '').trim();
    if (!clean) return { ok: false, error: '无效的 open_id' };
    this.store.updateConfig({ allowedOpenIds: [clean], enabled: true });
    await this.store.flush();
    await this.store.appendAudit({ kind: 'owner_confirmed' });
    await this.channel.checkAuthStatus();
    if (this.channel.auth.botReady) {
      await this.channel.startConsumers();
    }
    this._emitUiChange();
    return { ok: true, allowedOpenIds: this.store.state.config.allowedOpenIds };
  }

  async setActiveTicket(ticketId) {
    const tk = this._getTicket(ticketId);
    if (!tk || tk.stage === 'closed') return { ok: false, error: 'Ticket 不存在或已归档' };
    this.store.state.activeP2pTicketId = tk.id;
    this.store.scheduleSave();
    this._emitUiChange();
    return { ok: true, activeP2pTicketId: tk.id };
  }

  async acknowledgeInboxTicket(ticketId) {
    const tk = this._getTicket(ticketId);
    if (!tk) return { ok: false, error: 'Ticket 不存在' };
    if (tk.stage === 'person/review' || tk.stage === 'person/blocked') {
      tk.stage = 'idle';
      tk.updatedAt = Date.now();
      this.store.scheduleSave();
      this._emitUiChange();
    }
    return { ok: true };
  }

  async sendSelfTestCard() {
    const owner = this._getPrimaryOwnerOpenId();
    if (!owner) {
      return { ok: false, error: '请先确认 Owner open_id 白名单' };
    }
    const testId = randomBytes(3).toString('hex');
    const card = buildSelfTestCard({ testId, verified: false });
    const res = await this.channel.sendCard({ userId: owner, card });
    this.diagnostics.selfTest = {
      testId,
      status: res.ok ? 'pending' : 'failed',
      messageId: res.messageId || '',
      sentAt: Date.now(),
      verifiedAt: 0,
      error: res.error || '',
    };
    await this.store.appendAudit({
      kind: 'selftest_sent',
      ok: res.ok,
      testId,
      error: res.error || '',
    });
    this._emitUiChange();
    return { ok: res.ok, selfTest: this.diagnostics.selfTest, error: res.error || '' };
  }

  async getUiSnapshot() {
    const desktopConvs = await this.executor.listConversations({ pageSize: 15, includeArchived: false });
    this.lastListedSessions = desktopConvs;
    const projects = await this.executor.discoverProjects();

    const tickets = Object.values(this.store.state.tickets)
      .filter((t) => t.stage !== 'closed')
      .sort(compareTicketsByUrgency);

    const inbox = tickets.filter((t) => isPersonAttentionStage(t.stage));
    const ticketByConv = new Map();
    for (const tk of tickets) {
      if (tk.conversationId) ticketByConv.set(tk.conversationId, tk);
    }

    const desktopSessions = desktopConvs.map((c) => {
      const bound = ticketByConv.get(c.conversationId) || null;
      const hook = this.desktopHookActivity.get(c.conversationId) || null;
      return {
        ...c,
        boundTicketId: bound?.id || '',
        boundStage: bound?.stage || '',
        isActiveP2p: Boolean(bound && bound.id === this.store.state.activeP2pTicketId),
        liveActivity: bound?.activity || hook?.activity || '',
      };
    });

    const cfg = this.store.state.config;
    const channelStatus = this.channel.getStatusSnapshot();
    const ownerCandidate =
      cfg.allowedOpenIds.length === 0 && channelStatus.auth.userOpenId
        ? {
            openId: channelStatus.auth.userOpenId,
            userName: channelStatus.auth.userName || '当前飞书用户',
          }
        : null;

    return {
      ts: Date.now(),
      config: { ...cfg },
      ownerCandidate,
      channel: channelStatus,
      executor: {
        hasLanguageServer: this.executor.hasLanguageServer(),
        hasAgentApi: this.executor.hasAgentApi(),
        defaultProjectId: this.executor.defaultProjectId,
      },
      activeP2pTicketId: this.store.state.activeP2pTicketId,
      inbox,
      tickets,
      desktopSessions,
      projects,
      profileText: this.store.profileText,
      projectAliases: { ...this.store.projectAliases },
      diagnostics: { ...this.diagnostics },
    };
  }
}
