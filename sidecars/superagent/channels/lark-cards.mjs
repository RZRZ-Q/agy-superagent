/**
 * Feishu / Lark Card 2.0 templates for agy-superagent.
 *
 * Follows Card 2.0 schema + lark-im-card-style.md P0-P7 visual principles:
 * - Explicit schema "2.0" & config.update_multi: true (no Card 1.0 open_ids)
 * - Clean header (no emoji in title, standard_icon exact token, subtitle, text_tag_list)
 * - Semantic color alignment & single focal block per card
 * - Container spacing & flex_mode: "none" (safe on mobile)
 * - Strict <= 30 KB JSON clamp for im.messages.patch compatibility
 * - Plain-text command fallback hints on every interactive card (ADR D2)
 */

const MAX_CARD_BYTES = 28800;
const MAX_DELIVERY_CHARS = 3500;

const STAGE_META = {
  'person/delivery': {
    label: '投递异常',
    template: 'red',
    tagColor: 'red',
    bgStyle: 'red-50',
    icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'red' },
  },
  'person/attention': {
    label: '等待决策',
    template: 'orange',
    tagColor: 'orange',
    bgStyle: 'orange-50',
    icon: { tag: 'standard_icon', token: 'todo_colorful' },
  },
  'person/blocked': {
    label: '受阻 / 失败',
    template: 'red',
    tagColor: 'red',
    bgStyle: 'red-50',
    icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'red' },
  },
  'person/review': {
    label: '待验收',
    template: 'green',
    tagColor: 'green',
    bgStyle: 'green-50',
    icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
  },
  'working/queued': {
    label: '排队中',
    template: 'blue',
    tagColor: 'wathet',
    bgStyle: 'blue-50',
    icon: { tag: 'standard_icon', token: 'time_outlined', color: 'blue' },
  },
  'working/running': {
    label: '执行中',
    template: 'blue',
    tagColor: 'blue',
    bgStyle: 'blue-50',
    icon: { tag: 'standard_icon', token: 'ai-common_colorful' },
  },
  idle: {
    label: '空闲',
    template: 'green',
    tagColor: 'green',
    bgStyle: 'green-50',
    icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
  },
  closed: {
    label: '已归档',
    template: 'grey',
    tagColor: 'neutral',
    bgStyle: 'grey-50',
    icon: { tag: 'standard_icon', token: 'info_outlined', color: 'grey' },
  },
};

export function getStageMeta(stage) {
  return STAGE_META[stage] || STAGE_META['working/running'];
}

function stripLeadingEmoji(str) {
  return String(str || '')
    .replace(/^[\p{Extended_Pictographic}\p{Emoji_Presentation}\u200d\ufe0f\s]+/gu, '')
    .trim();
}

function truncateText(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatClock(ts) {
  const d = ts ? new Date(ts) : new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Normalizes markdown headings (# / ## / ###) into bold lines so Feishu cards
 * stay visually restrained (P4) while preserving fenced code blocks.
 */
export function normalizeCardMarkdown(md) {
  const lines = String(md || '').split('\n');
  let inCode = false;
  const out = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      out.push(line);
      continue;
    }
    if (!inCode) {
      const m = /^\s*#{1,3}\s+(.+?)\s*$/.exec(line);
      if (m) {
        out.push(`**${m[1]}**`);
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

function makeCardBase({ title, subtitle, template, icon, tagText, tagColor, summary, elements }) {
  const cleanTitle = truncateText(stripLeadingEmoji(title) || 'SuperAgent', 56);
  const header = {
    title: { tag: 'plain_text', content: cleanTitle },
    template: template || 'blue',
  };
  if (subtitle) {
    header.subtitle = { tag: 'plain_text', content: truncateText(subtitle, 90) };
  }
  if (icon) {
    header.icon = icon;
  }
  if (tagText) {
    header.text_tag_list = [
      {
        tag: 'text_tag',
        text: { tag: 'plain_text', content: truncateText(tagText, 16) },
        color: tagColor || 'blue',
      },
    ];
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: truncateText(summary || cleanTitle, 100) },
      style: {
        color: {
          'cus-muted': {
            light_mode: 'rgba(100,106,115,1)',
            dark_mode: 'rgba(150,155,163,1)',
          },
        },
      },
    },
    header,
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

function makeHighlightBox(content, bgStyle = 'blue-50', margin = '0px 0px 8px 0px') {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    margin,
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        background_style: bgStyle,
        padding: '10px 12px 10px 12px',
        vertical_spacing: '4px',
        elements: [{ tag: 'markdown', content }],
      },
    ],
  };
}

function makeButtonRow(buttons, margin = '0px 0px 4px 0px') {
  if (!buttons.length) return null;
  if (buttons.length === 1) {
    return {
      ...buttons[0],
      width: 'fill',
      margin,
    };
  }
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    margin,
    columns: buttons.map((btn) => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [{ ...btn, width: 'fill' }],
    })),
  };
}

function makeCallbackButton(label, value, type = 'default', size = 'medium') {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: truncateText(label, 32) },
    type,
    size,
    behaviors: [{ type: 'callback', value }],
  };
}

function makeMutedCaption(text) {
  return {
    tag: 'markdown',
    content: `<font color='grey'>${text}</font>`,
    text_size: 'notation',
  };
}

/**
 * Serializes a Card 2.0 object and guarantees its UTF-8 byte size stays under 30 KB.
 */
export function clampCardJson(card, maxBytes = MAX_CARD_BYTES) {
  let json = JSON.stringify(card);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json;

  const clone = structuredClone(card);
  const markdowns = [];
  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'markdown' && typeof node.content === 'string') {
      markdowns.push(node);
    }
    if (Array.isArray(node.elements)) node.elements.forEach(collect);
    if (Array.isArray(node.columns)) node.columns.forEach(collect);
    if (node.body) collect(node.body);
  };
  collect(clone);
  markdowns.sort((a, b) => b.content.length - a.content.length);

  for (let round = 0; round < 10; round++) {
    json = JSON.stringify(clone);
    if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json;
    const longest = markdowns[0];
    if (!longest || longest.content.length < 160) break;
    const nextLen = Math.max(120, Math.floor(longest.content.length * 0.65));
    longest.content = `${longest.content.slice(0, nextLen)}\n\n<font color='grey'>（内容已按飞书 30 KB 卡片上限裁剪）</font>`;
    markdowns.sort((a, b) => b.content.length - a.content.length);
  }
  return JSON.stringify(clone);
}

/**
 * 1. Live Status Card (accepted / queued / running / completed / detached / blocked)
 * Updated in place via `im messages patch`.
 */
export function buildStatusCard(ticket) {
  const meta = getStageMeta(ticket.stage);
  const modeText = ticket.kind === 'attached' ? '桌面接力' : '托管 Worker';
  const projectLabel = ticket.projectAlias || (ticket.projectId ? ticket.projectId.slice(0, 8) : '默认项目');
  const convShort = ticket.conversationId ? ticket.conversationId.slice(0, 8) : '创建中';
  const activity = ticket.activity || (
    ticket.stage === 'working/queued'
      ? `前方还有 ${ticket.queuePosition || 1} 个托管任务，槽位释放后自动启动`
      : ticket.stage === 'working/running'
        ? '已派发给 Antigravity 后台执行，完成后将主动汇报'
        : ticket.stage === 'person/review' || ticket.stage === 'idle'
          ? '本轮已完结，可随时直接回复继续追问'
          : ticket.stage === 'closed'
            ? '已解除飞书通知绑定（桌面原会话完整保留）'
            : '等待处理'
  );

  const elements = [
    makeHighlightBox(`**当前进度**\n${truncateText(activity, 240)}`, meta.bgStyle, '0px 0px 8px 0px'),
    {
      tag: 'div',
      fields: [
        { is_short: true, text: { tag: 'lark_md', content: `**模式**\n${modeText}` } },
        { is_short: true, text: { tag: 'lark_md', content: `**会话 ID**\n\`${convShort}\`` } },
        { is_short: true, text: { tag: 'lark_md', content: `**项目**\n${truncateText(projectLabel, 24)}` } },
        { is_short: true, text: { tag: 'lark_md', content: `**更新于**\n${formatClock(ticket.updatedAt)}` } },
      ],
    },
  ];

  if (ticket.stage !== 'closed') {
    const btns = [];
    if (ticket.conversationId) {
      btns.push(makeCallbackButton('在桌面打开', { action: 'focus_desktop', ticketId: ticket.id, conversationId: ticket.conversationId }, 'primary_filled'));
    }
    btns.push(makeCallbackButton('停止提醒 / 解绑', { action: 'detach_ticket', ticketId: ticket.id }, 'default'));
    const row = makeButtonRow(btns, '4px 0px 4px 0px');
    if (row) elements.push(row);
    elements.push(makeMutedCaption('回复此卡片可直连该会话 · 文本指令：/detach 解绑 · /status 总览'));
  } else {
    elements.push(makeMutedCaption('该任务已归档，发送 /sessions 可重新挂载桌面会话。'));
  }

  return makeCardBase({
    title: ticket.title || '托管任务',
    subtitle: `${modeText} · ${projectLabel} · #${ticket.id}`,
    template: meta.template,
    icon: meta.icon,
    tagText: meta.label,
    tagColor: meta.tagColor,
    summary: `[${meta.label}] ${ticket.title || 'SuperAgent 任务'}`,
    elements,
  });
}

/**
 * 2. Final Delivery Card (person/review)
 */
export function buildDeliveryCard(ticket, report = {}) {
  const fullText = normalizeCardMarkdown(report.text || '本轮任务已执行完成（无额外正文输出）。');
  const isLong = fullText.length > MAX_DELIVERY_CHARS;
  const displayBody = isLong
    ? `${fullText.slice(0, MAX_DELIVERY_CHARS).trim()}\n\n<font color='grey'>……正文较长（共 ${fullText.length} 字），完整内容已转为 Markdown 附件随卡发出。</font>`
    : fullText;

  const projectLabel = ticket.projectAlias || (ticket.projectId ? ticket.projectId.slice(0, 8) : '默认项目');
  const elements = [
    makeHighlightBox(
      `**交付结论已就绪** · 耗时 ${report.durationText || '本轮完成'} · 会话 \`${(ticket.conversationId || '').slice(0, 8)}\``,
      'green-50',
      '0px 0px 8px 0px'
    ),
    {
      tag: 'markdown',
      content: displayBody,
    },
  ];

  const artifacts = Array.isArray(report.artifacts) ? report.artifacts : [];
  if (artifacts.length > 0 || report.longReplyFileName) {
    const lines = [];
    if (report.longReplyFileName) {
      lines.push(`- 完整回复：\`${report.longReplyFileName}\`（已作为附件发送）`);
    }
    for (const art of artifacts.slice(0, 5)) {
      lines.push(`- ${art.kind === 'image' ? '图片' : '文档'}：\`${art.name}\``);
    }
    elements.push(makeHighlightBox(`**本轮产物**\n${lines.join('\n')}`, 'grey-50', '4px 0px 8px 0px'));
  }

  const btns = [
    makeCallbackButton('在桌面打开', { action: 'focus_desktop', ticketId: ticket.id, conversationId: ticket.conversationId }, 'primary_filled'),
    makeCallbackButton('解绑归档', { action: 'detach_ticket', ticketId: ticket.id }, 'default'),
  ];
  elements.push(makeButtonRow(btns, '4px 0px 4px 0px'));
  elements.push(makeMutedCaption('直接回复此卡片即可继续追问该会话 · 文本指令：/detach 解绑'));

  return makeCardBase({
    title: `已完成：${truncateText(ticket.title || '任务交付', 36)}`,
    subtitle: `${projectLabel} · #${ticket.id} · ${formatClock(Date.now())}`,
    template: 'green',
    icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
    tagText: '待验收',
    tagColor: 'green',
    summary: `[已完成] ${ticket.title || '任务交付'}`,
    elements,
  });
}

/**
 * 3. Attention / Decision Card (person/attention from ask_question)
 */
export function buildQuestionCard(ticket, attention = {}) {
  const questions = Array.isArray(attention.questions) ? attention.questions : [];
  const firstQ = questions[0] || { question: attention.summary || '智能体需要你的确认才能继续。', options: [] };
  const options = Array.isArray(firstQ.options) ? firstQ.options.slice(0, 6) : [];
  const answered = Boolean(attention.answeredText);

  const qLines = [`**${firstQ.question || '请确认下一步方案'}**`];
  if (options.length > 0) {
    options.forEach((opt, idx) => {
      qLines.push(`${idx + 1}. ${opt}`);
    });
  }
  if (questions.length > 1) {
    qLines.push(`<font color='grey'>（此外还有 ${questions.length - 1} 个附加问题，建议直接文字回复或桌面查看）</font>`);
  }

  const elements = [
    makeHighlightBox(qLines.join('\n'), answered ? 'green-50' : 'orange-50', '0px 0px 8px 0px'),
  ];

  if (answered) {
    elements.push({
      tag: 'markdown',
      content: `**已回传你的选择**：${truncateText(attention.answeredText, 200)}`,
    });
  } else {
    if (options.length > 0) {
      for (let i = 0; i < options.length; i += 2) {
        const pair = options.slice(i, i + 2).map((opt, offset) => {
          const idx = i + offset;
          return makeCallbackButton(
            `${idx + 1}. ${truncateText(opt, 24)}`,
            {
              action: 'answer_question',
              ticketId: ticket.id,
              optionIndex: idx,
              optionText: opt,
            },
            idx === 0 ? 'primary_filled' : 'default'
          );
        });
        elements.push(makeButtonRow(pair, '0px 0px 6px 0px'));
      }
    }
    elements.push(
      makeButtonRow(
        [
          makeCallbackButton('在桌面打开', { action: 'focus_desktop', ticketId: ticket.id, conversationId: ticket.conversationId }, options.length ? 'default' : 'primary_filled'),
        ],
        '2px 0px 4px 0px'
      )
    );
    elements.push(
      makeMutedCaption(
        options.length
          ? '未开卡片回调时可直接回复选项序号（如 1）或直接发文字回答。'
          : '请直接回复文字，系统将原样送回该会话继续执行。'
      )
    );
  }

  return makeCardBase({
    title: answered
      ? `已决策：${truncateText(ticket.title || '任务', 36)}`
      : `等待决策：${truncateText(ticket.title || '任务', 36)}`,
    subtitle: `会话 #${ticket.id} · ${answered ? '已继续执行' : '当前已暂停等待你确认'}`,
    template: answered ? 'green' : 'orange',
    icon: answered
      ? { tag: 'standard_icon', token: 'done_outlined', color: 'green' }
      : { tag: 'standard_icon', token: 'todo_colorful' },
    tagText: answered ? '已回复' : '等待决策',
    tagColor: answered ? 'green' : 'orange',
    summary: `[等待决策] ${ticket.title || '需要确认'}`,
    elements,
  });
}

/**
 * 4. Error / Blocked Alert Card (person/blocked or person/delivery)
 */
export function buildErrorCard(ticket, errorInfo = {}) {
  const isDelivery = errorInfo.kind === 'delivery' || ticket.stage === 'person/delivery';
  const detail = truncateText(errorInfo.message || ticket.lastError || '执行过程中遇到异常终止，请在桌面端检查详情。', 700);
  const elements = [
    makeHighlightBox(`**错误摘要**\n${detail}`, 'red-50', '0px 0px 8px 0px'),
    {
      tag: 'div',
      fields: [
        { is_short: true, text: { tag: 'lark_md', content: `**会话**\n\`${(ticket.conversationId || '-').slice(0, 8)}\`` } },
        { is_short: true, text: { tag: 'lark_md', content: `**时间**\n${formatClock(Date.now())}` } },
      ],
    },
  ];

  const btns = [];
  if (isDelivery) {
    btns.push(makeCallbackButton('立即重试投递', { action: 'retry_delivery', ticketId: ticket.id }, 'primary_filled'));
  } else if (ticket.conversationId) {
    btns.push(makeCallbackButton('在桌面打开排查', { action: 'focus_desktop', ticketId: ticket.id, conversationId: ticket.conversationId }, 'primary_filled'));
  }
  btns.push(makeCallbackButton('解绑归档', { action: 'detach_ticket', ticketId: ticket.id }, 'default'));
  elements.push(makeButtonRow(btns, '4px 0px 4px 0px'));
  elements.push(makeMutedCaption('回复此卡片可继续向该会话发补充指令 · /detach 可解除绑定'));

  return makeCardBase({
    title: `${isDelivery ? '投递异常' : '任务受阻'}：${truncateText(ticket.title || '会话', 34)}`,
    subtitle: `#${ticket.id} · 需要你的关注`,
    template: 'red',
    icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'red' },
    tagText: isDelivery ? '投递异常' : '受阻失败',
    tagColor: 'red',
    summary: `[${isDelivery ? '投递异常' : '任务受阻'}] ${ticket.title || '会话'}`,
    elements,
  });
}

/**
 * 5. Desktop Sessions Picker Card (/sessions)
 */
export function buildSessionsCard(sessions = [], activeConvId = '') {
  const list = sessions.slice(0, 8);
  const elements = [];

  if (list.length === 0) {
    elements.push(makeHighlightBox('桌面 Antigravity 暂无最近会话。\n直接发送任务内容即可自动新建托管 Worker 会话。', 'blue-50', '0px 0px 8px 0px'));
  } else {
    list.forEach((sess, idx) => {
      const num = idx + 1;
      const isAttached = Boolean(sess.conversationId && sess.conversationId === activeConvId);
      const isRunning = sess.runState === 'RUN_STATE_RUNNING';
      const stateTag = isRunning
        ? "<text_tag color='blue'>运行中</text_tag>"
        : "<text_tag color='neutral'>空闲</text_tag>";
      const activeBadge = isAttached ? " <text_tag color='green'>当前活跃</text_tag>" : '';
      const proj = sess.projectAlias || (sess.projectId ? sess.projectId.slice(0, 8) : '默认');
      const titleLine = `**${num}. ${truncateText(sess.title || `Session ${sess.conversationId.slice(0, 8)}`, 34)}**`;
      const metaLine = `${stateTag}${activeBadge} <font color='grey'>· ${proj}</font>`;

      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        margin: idx === list.length - 1 ? '0px 0px 8px 0px' : '0px 0px 6px 0px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 4,
            background_style: isAttached ? 'blue-50' : 'grey-50',
            padding: '8px 10px 8px 10px',
            vertical_spacing: '2px',
            elements: [
              { tag: 'markdown', content: titleLine },
              { tag: 'markdown', content: metaLine, text_size: 'notation' },
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: isAttached ? '已活跃' : '挂载续聊' },
                type: isAttached ? 'default' : (idx === 0 ? 'primary_filled' : 'primary'),
                size: 'small',
                disabled: isAttached,
                behaviors: [
                  {
                    type: 'callback',
                    value: {
                      action: 'attach_session',
                      conversationId: sess.conversationId,
                      index: num,
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
    });
  }

  elements.push(makeMutedCaption('纯文本兜底：发送 /attach 1 挂载第 1 项 · /new <任务> 新建托管任务'));

  return makeCardBase({
    title: 'Antigravity 桌面会话列表',
    subtitle: `最近 ${list.length} 个会话 · 一键挂载无缝续聊`,
    template: 'blue',
    icon: { tag: 'standard_icon', token: 'ai-common_colorful' },
    tagText: '桌面接力',
    tagColor: 'blue',
    summary: `桌面会话列表（${list.length} 个）`,
    elements,
  });
}

/**
 * 6. Status Overview Card (/status)
 */
export function buildStatusOverviewCard({ inboxCount = 0, runningCount = 0, attachedCount = 0, activeTicket = null, items = [] }) {
  const metricCol = (val, label, color) => ({
    tag: 'column',
    width: 'weighted',
    weight: 1,
    background_style: 'grey-50',
    padding: '10px 8px 10px 8px',
    vertical_spacing: '2px',
    elements: [
      { tag: 'markdown', content: `## <font color='${color}'>${val}</font>`, text_align: 'center' },
      { tag: 'markdown', content: `<font color='grey'>${label}</font>`, text_align: 'center', text_size: 'notation' },
    ],
  });

  const elements = [
    {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      margin: '0px 0px 8px 0px',
      columns: [
        metricCol(inboxCount, '待你处理', inboxCount > 0 ? 'orange' : 'grey'),
        metricCol(runningCount, '执行中', 'blue'),
        metricCol(attachedCount, '已绑定', 'green'),
      ],
    },
  ];

  if (items.length === 0) {
    elements.push(makeHighlightBox('当前无活跃绑定任务。直接发送文字或附件即可自动启动托管 Worker。', 'blue-50', '0px 0px 8px 0px'));
  } else {
    const lines = items.slice(0, 6).map((tk) => {
      const m = getStageMeta(tk.stage);
      const star = activeTicket && activeTicket.id === tk.id ? ' **[活跃]**' : '';
      return `- <text_tag color='${m.tagColor}'>${m.label}</text_tag> **${truncateText(tk.title || tk.id, 30)}**${star}`;
    });
    elements.push(makeHighlightBox(`**任务优先级队列**\n${lines.join('\n')}`, 'grey-50', '0px 0px 8px 0px'));
  }

  const btns = [makeCallbackButton('查看桌面会话', { action: 'list_sessions' }, 'primary_filled')];
  if (activeTicket) {
    btns.push(makeCallbackButton('解绑当前会话', { action: 'detach_ticket', ticketId: activeTicket.id }, 'default'));
  }
  elements.push(makeButtonRow(btns, '2px 0px 4px 0px'));
  elements.push(makeMutedCaption('指令：/sessions · /attach <序号> · /detach · /new <任务> · /help'));

  return makeCardBase({
    title: 'SuperAgent 运行总览',
    subtitle: activeTicket ? `当前默认活跃：${truncateText(activeTicket.title, 36)}` : '当前未挂载默认会话（直发将新建任务）',
    template: inboxCount > 0 ? 'orange' : 'blue',
    icon: { tag: 'standard_icon', token: 'ai-common_colorful' },
    tagText: inboxCount > 0 ? `${inboxCount} 项待处理` : '运行正常',
    tagColor: inboxCount > 0 ? 'orange' : 'blue',
    summary: `待处理 ${inboxCount} · 运行中 ${runningCount} · 已绑定 ${attachedCount}`,
    elements,
  });
}

/**
 * 7. Help Card (/help)
 */
export function buildHelpCard(activeTicket = null) {
  const cmds = [
    '- `/sessions` — 列出桌面 Antigravity 最近会话',
    '- `/attach <序号>` — 挂载桌面会话为当前默认续聊目标',
    '- `/detach` — 解除当前默认绑定（保留桌面会话）',
    '- `/new [项目别名] <任务>` — 新建隔离托管 Worker 会话',
    '- `/status` — 查看待决策项与活跃任务总览',
    '- `/cancel [编号]` — 停止指定任务提醒并归档',
  ].join('\n');

  const elements = [
    makeHighlightBox(`**常用指令**\n${cmds}`, 'blue-50', '0px 0px 8px 0px'),
    {
      tag: 'div',
      fields: [
        { is_short: true, text: { tag: 'lark_md', content: '**引用回复卡片**\n100% 路由至该卡片所属会话' } },
        { is_short: true, text: { tag: 'lark_md', content: '**图片 / 文件 / 语音**\n自动直通会话收件箱免弹窗读取' } },
      ],
    },
    makeButtonRow([makeCallbackButton('查看桌面会话', { action: 'list_sessions' }, 'primary_filled')], '4px 0px 4px 0px'),
    makeMutedCaption(
      activeTicket
        ? `当前直发默认发往：「${truncateText(activeTicket.title, 28)}」`
        : '当前未挂载会话，直接发消息将自动在默认项目新建任务。'
    ),
  ];

  return makeCardBase({
    title: 'SuperAgent 使用指南',
    subtitle: 'Antigravity 2.0 原生个人超级智能体',
    template: 'blue',
    icon: { tag: 'standard_icon', token: 'info_outlined', color: 'blue' },
    tagText: '指令速查',
    tagColor: 'blue',
    summary: 'SuperAgent 指令速查',
    elements,
  });
}

/**
 * 8. Diagnostics Self-Test Card
 */
export function buildSelfTestCard({ testId, verified = false, verifiedAt = '' }) {
  const elements = [
    makeHighlightBox(
      verified
        ? '**双向闭环已完全打通！**\n已成功接收按钮点击回调并完成卡片原地 `patch` 刷新。'
        : '**第 1 步（消息下发）已成功**\n请点击下方按钮，验证 `card.action.trigger` 回调与 `im messages patch` 原地更新闭环。',
      verified ? 'green-50' : 'blue-50',
      '0px 0px 8px 0px'
    ),
  ];

  if (!verified) {
    elements.push(
      makeButtonRow(
        [makeCallbackButton('点击验证回调与原地刷新', { action: 'selftest_ack', testId }, 'primary_filled')],
        '4px 0px 4px 0px'
      )
    );
    elements.push(
      makeMutedCaption('若点击无响应，说明飞书应用后台尚未开启 card.action.trigger 回调；纯文本指令（/sessions、/attach 1 等）仍可正常使用。')
    );
  } else {
    elements.push(makeMutedCaption(`验证完成时间：${verifiedAt || formatClock(Date.now())}`));
  }

  return makeCardBase({
    title: verified ? '飞书双向链路验证通过' : 'SuperAgent 连接自检卡',
    subtitle: `自检编号 #${testId}`,
    template: verified ? 'green' : 'blue',
    icon: verified
      ? { tag: 'standard_icon', token: 'done_outlined', color: 'green' }
      : { tag: 'standard_icon', token: 'ai-common_colorful' },
    tagText: verified ? '已通过' : '待点击',
    tagColor: verified ? 'green' : 'blue',
    summary: verified ? 'SuperAgent 自检通过' : 'SuperAgent 连接自检卡',
    elements,
  });
}
