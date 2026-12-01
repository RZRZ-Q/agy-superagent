/**
 * Deterministic Phase 1 Policy Admission & Router (RFC-0001 v0.2 §2.2 & §6.1, ADR D1 & D3).
 *
 * Pure module (zero I/O) for effortless contract testing:
 * - Fail-Closed policy gate runs BEFORE any routing or LLM execution
 * - Phase 1 strictly allows only configured Owner open_id(s) in P2P direct chat
 * - Deterministic routing order:
 *     1. Explicit slash commands (/sessions, /attach, /detach, /new, /status, /cancel, /answer, /help)
 *     2. Reply-to any historical Ticket card -> 100% deterministic to that card's Ticket
 *     3. Active P2P Ticket -> reply (or answer pending ask_question)
 *     4. No active Ticket -> auto-create Managed Worker in default project
 */

export const STAGE_PRIORITY = {
  'person/delivery': 1,
  'person/attention': 2,
  'person/blocked': 3,
  'person/review': 4,
  'working/queued': 5,
  'working/running': 6,
  idle: 7,
  closed: 8,
};

export function compareTicketsByUrgency(a, b) {
  const pa = STAGE_PRIORITY[a?.stage] ?? 99;
  const pb = STAGE_PRIORITY[b?.stage] ?? 99;
  if (pa !== pb) return pa - pb;
  return (b?.updatedAt || 0) - (a?.updatedAt || 0);
}

export function isPersonAttentionStage(stage) {
  return typeof stage === 'string' && stage.startsWith('person/');
}

/**
 * Fail-Closed Admission Policy Gate (ADR D3).
 */
export function evaluatePolicy({ event, config }) {
  if (!config || config.enabled !== true) {
    return { allowed: false, reason: 'channel_disabled' };
  }
  const allowedIds = new Set(
    Array.isArray(config.allowedOpenIds)
      ? config.allowedOpenIds.map((s) => String(s).trim()).filter(Boolean)
      : []
  );

  if (allowedIds.size === 0) {
    return { allowed: false, reason: 'owner_unconfigured' };
  }

  if (event?.kind === 'im.message.receive_v1') {
    if (event.chatType !== 'p2p') {
      return { allowed: false, reason: 'non_p2p_chat' };
    }
    if (!event.senderId || !allowedIds.has(event.senderId)) {
      return { allowed: false, reason: 'sender_not_allowed' };
    }
    return { allowed: true, reason: 'ok' };
  }

  if (event?.kind === 'card.action.trigger') {
    if (!event.operatorId || !allowedIds.has(event.operatorId)) {
      return { allowed: false, reason: 'operator_not_allowed' };
    }
    return { allowed: true, reason: 'ok' };
  }

  return { allowed: false, reason: 'unknown_event_kind' };
}

/**
 * Parses explicit slash commands from message text.
 */
export function parseSlashCommand(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed.startsWith('/')) return null;

  const m = /^\/([a-zA-Z?]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!m) return null;

  const cmd = m[1].toLowerCase();
  const rest = (m[2] || '').trim();

  if (cmd === 'sessions' || cmd === 'list' || cmd === 'ls') {
    return { name: 'sessions', rest };
  }
  if (cmd === 'attach' || cmd === 'bind') {
    return { name: 'attach', target: rest };
  }
  if (cmd === 'detach' || cmd === 'unbind') {
    return { name: 'detach', rest };
  }
  if (cmd === 'new') {
    return { name: 'new', rest };
  }
  if (cmd === 'status' || cmd === 'st') {
    return { name: 'status', rest };
  }
  if (cmd === 'cancel' || cmd === 'stop' || cmd === 'archive') {
    return { name: 'cancel', target: rest };
  }
  if (cmd === 'answer' || cmd === 'reply') {
    return { name: 'answer', answer: rest };
  }
  if (cmd === 'help' || cmd === '?') {
    return { name: 'help', rest };
  }
  return null;
}

/**
 * Resolves `/new [projectAlias] <task>` against PROFILE.md aliases.
 */
export function resolveNewCommandArgs(rest, projectAliases = {}, defaultProjectId = '') {
  const trimmed = String(rest || '').trim();
  if (!trimmed) {
    return { projectId: defaultProjectId || '', projectAlias: '', prompt: '' };
  }
  const firstSpace = trimmed.search(/\s/);
  if (firstSpace > 0) {
    const firstToken = trimmed.slice(0, firstSpace).toLowerCase();
    const tail = trimmed.slice(firstSpace + 1).trim();
    if (projectAliases[firstToken] && tail) {
      return {
        projectId: projectAliases[firstToken],
        projectAlias: firstToken,
        prompt: tail,
      };
    }
  }
  return {
    projectId: defaultProjectId || '',
    projectAlias: '',
    prompt: trimmed,
  };
}

/**
 * Deterministic Phase 1 Message Router (ADR D1).
 */
export function routeInboundMessage({ event, state, projectAliases = {} }) {
  const policy = evaluatePolicy({ event, config: state?.config });
  if (!policy.allowed) {
    return { action: 'deny', reason: policy.reason };
  }

  const text = String(event?.content || '').trim();
  const hasAttachments = Array.isArray(event?.attachments) && event.attachments.length > 0;

  // 1. Explicit slash commands
  const command = parseSlashCommand(text);
  if (command) {
    if (command.name === 'new') {
      const resolved = resolveNewCommandArgs(
        command.rest,
        projectAliases,
        state?.config?.defaultProjectId || ''
      );
      return { action: 'command', command: { ...command, ...resolved } };
    }
    return { action: 'command', command };
  }

  // 2. Deterministic reply-to historical Ticket card (reply_to or root_id)
  const cardMap = state?.cardToTicket || {};
  const tickets = state?.tickets || {};
  const refTicketId =
    (event.replyTo && cardMap[event.replyTo]) ||
    (event.rootId && cardMap[event.rootId]) ||
    '';

  if (refTicketId && tickets[refTicketId] && tickets[refTicketId].stage !== 'closed') {
    const tk = tickets[refTicketId];
    if (tk.pendingAttention && !hasAttachments) {
      return { action: 'answer_attention', ticketId: tk.id, text };
    }
    return { action: 'reply_ticket', ticketId: tk.id, text, viaCardReply: true };
  }

  // 3. Active P2P Ticket
  const activeId = state?.activeP2pTicketId || '';
  if (activeId && tickets[activeId] && tickets[activeId].stage !== 'closed') {
    const tk = tickets[activeId];
    if (tk.pendingAttention && !hasAttachments) {
      return { action: 'answer_attention', ticketId: tk.id, text };
    }
    return { action: 'reply_ticket', ticketId: tk.id, text, viaCardReply: false };
  }

  // 4. No active Ticket -> auto-create Managed Worker in default project
  return {
    action: 'create_managed',
    projectId: state?.config?.defaultProjectId || '',
    projectAlias: '',
    text,
  };
}
