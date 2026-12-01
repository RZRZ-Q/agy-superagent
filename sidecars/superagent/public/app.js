/**
 * SuperAgent Narrow-Pane Frontend Controller (280px-360px friendly).
 * - Single-screen Attention Inbox + Synced & Desktop Sessions
 * - Slide-over Settings & Diagnostics Drawer
 * - <5ms SSE host bridge calling window.sidecar.ui.toggleConversation
 */
(() => {
  const $ = (id) => document.getElementById(id);

  const urlParams = new URLSearchParams(location.search);
  const urlToken = urlParams.get('token') || '';
  const isSidecarIframe = window.parent && window.parent !== window;
  const currentConvId = () => window.sidecar?.conversationId || urlParams.get('conversationId') || '';

  const STAGE_LABEL = {
    'person/delivery': { text: '投递异常', cls: 'red' },
    'person/attention': { text: '待决策', cls: 'orange' },
    'person/blocked': { text: '受阻失败', cls: 'red' },
    'person/review': { text: '待验收', cls: 'green' },
    'working/queued': { text: '排队中', cls: 'blue' },
    'working/running': { text: '执行中', cls: 'blue' },
    idle: { text: '空闲', cls: '' },
    closed: { text: '已归档', cls: '' },
  };

  let snapshot = null;
  let drawerOpen = false;
  let toastTimer = null;
  let refreshPending = false;
  let profileDirty = false;
  let configHydrated = false;

  function withTokenUrl(path) {
    if (!urlToken) return path;
    const sep = path.includes('?') ? '&' : '?';
    return `${path}${sep}token=${encodeURIComponent(urlToken)}`;
  }

  async function apiGet(path) {
    const res = await window.sidecar.fetch(path, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body = {}) {
    const res = await window.sidecar.fetch(path, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function showToast(msg, ms = 2200) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function focusConversation(conversationId) {
    if (!conversationId) return;
    if (window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(conversationId);
      showToast('已跳转至桌面会话');
    } else {
      apiPost('/api/ui/focus', { conversationId }).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  // SSE Bridge (<5ms toggleConversation from Feishu card clicks + live refresh)
  // -------------------------------------------------------------------------
  const bridgeId = `sb_${Math.random().toString(36).slice(2, 10)}`;
  const isPaneVisible = () => window.innerWidth > 0 && window.innerHeight > 0;
  const handledFocusIds = new Set();

  function handleIncomingFocus(msg) {
    if (!msg?.conversationId) return;
    const reqId = Number(msg.reqId || 0);
    if (reqId && handledFocusIds.has(reqId)) return;
    if (reqId) {
      handledFocusIds.add(reqId);
      if (handledFocusIds.size > 40) {
        handledFocusIds.delete(handledFocusIds.values().next().value);
      }
    }
    if (window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(msg.conversationId);
    }
    if (reqId) {
      apiPost('/api/ui/ack', { reqId, bridgeId }).catch(() => {});
    }
  }

  function reportBridgeState() {
    apiPost('/api/ui/bridge-state', {
      bridgeId,
      visible: isPaneVisible(),
      pageVisible: !document.hidden,
      conversationId: currentConvId(),
    }).catch(() => {});
  }

  let activeEs = null;
  let sseSuperseded = false;
  let sseRetryTimer = null;

  function closeSse() {
    if (sseRetryTimer) {
      clearTimeout(sseRetryTimer);
      sseRetryTimer = null;
    }
    if (activeEs) {
      try { activeEs.close(); } catch {}
      activeEs = null;
    }
  }

  function connectSse() {
    if (typeof EventSource === 'undefined' || activeEs || sseSuperseded) return;
    const qs = new URLSearchParams({
      bridgeId,
      visible: isPaneVisible() ? '1' : '0',
      pageVisible: document.hidden ? '0' : '1',
      conversationId: currentConvId(),
    });
    const es = new EventSource(withTokenUrl(`/api/ui/events?${qs.toString()}`));
    activeEs = es;
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'superseded') {
          sseSuperseded = true;
          closeSse();
          return;
        }
        if (msg.type === 'focus-conversation') {
          handleIncomingFocus(msg);
        } else if (msg.type === 'snapshot-dirty') {
          void refreshSnapshot();
        }
      } catch {
        // ignore malformed event
      }
    };
    es.onerror = () => {
      if (activeEs === es) activeEs = null;
      es.close();
      if (!sseSuperseded && !sseRetryTimer) {
        sseRetryTimer = setTimeout(() => {
          sseRetryTimer = null;
          connectSse();
        }, 3000);
      }
    };
  }

  function maybeReviveSse() {
    if (sseSuperseded && isPaneVisible() && !document.hidden) {
      sseSuperseded = false;
      connectSse();
    }
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  function computeChannelSummary(snap) {
    const ch = snap.channel || {};
    const cfg = snap.config || {};
    if (!cfg.enabled) return { dot: 'neutral', text: '飞书监听已暂停' };
    if (!ch.binPath) return { dot: 'red', text: '未检测到 lark-cli' };
    if (!ch.auth?.botReady) return { dot: 'red', text: 'Bot 未认证' };
    if (!cfg.allowedOpenIds?.length) return { dot: 'orange', text: '待确认 Owner' };
    if (ch.messageStream?.status === 'ready') {
      if (ch.cardStream?.status === 'ready') return { dot: 'green', text: 'Feishu Ready' };
      if (ch.cardStream?.status === 'unsubscribed') return { dot: 'green', text: 'Feishu 就绪(文本模式)' };
      return { dot: 'green', text: 'Feishu 已连接' };
    }
    if (ch.messageStream?.status === 'starting') return { dot: 'blue', text: '正在连接飞书…' };
    return { dot: 'red', text: '飞书连接异常' };
  }

  function renderMain(snap) {
    const summary = computeChannelSummary(snap);
    $('status-dot').className = `dot ${summary.dot}`;
    $('status-label').textContent = summary.text;

    // Owner candidate zero-config banner
    const ownerBanner = $('owner-banner');
    if (snap.ownerCandidate) {
      ownerBanner.classList.remove('hidden');
      $('owner-banner-desc').textContent = `检测到当前登录飞书账号：${snap.ownerCandidate.userName} (${snap.ownerCandidate.openId})`;
    } else {
      ownerBanner.classList.add('hidden');
    }

    // Active P2P default route bar
    const activeTk = (snap.tickets || []).find((t) => t.id === snap.activeP2pTicketId);
    $('active-route-val').textContent = activeTk
      ? `续聊「${activeTk.title}」`
      : '未挂载（直发自动新建托管任务）';

    // Pinned Attention Inbox (0 height when empty)
    const inbox = snap.inbox || [];
    const inboxSection = $('inbox-section');
    const inboxList = $('inbox-list');
    if (inbox.length === 0) {
      inboxSection.classList.add('hidden');
      inboxList.innerHTML = '';
    } else {
      inboxSection.classList.remove('hidden');
      $('inbox-count').textContent = String(inbox.length);
      inboxList.innerHTML = inbox
        .map((tk) => {
          const st = STAGE_LABEL[tk.stage] || { text: tk.stage, cls: '' };
          const stageKey = tk.stage.split('/')[1] || 'review';
          const detail =
            tk.pendingAttention?.summary ||
            tk.lastError ||
            tk.lastReport?.text ||
            tk.activity ||
            '';
          const retryBtn =
            tk.stage === 'person/delivery'
              ? `<button class="btn primary xs" data-act="retry" data-id="${escapeHtml(tk.id)}">立即重试</button>`
              : '';
          const ackBtn =
            tk.stage === 'person/review' || tk.stage === 'person/blocked'
              ? `<button class="btn xs" data-act="ack" data-id="${escapeHtml(tk.id)}">已读</button>`
              : '';
          const focusBtn = tk.conversationId
            ? `<button class="btn ${retryBtn ? '' : 'primary '}xs" data-act="focus" data-conv="${escapeHtml(tk.conversationId)}">聚焦桌面</button>`
            : '';
          return `
            <article class="item-card stage-${escapeHtml(stageKey)}">
              <div class="item-top">
                <span class="item-title" title="${escapeHtml(tk.title)}">${escapeHtml(tk.title)}</span>
                <span class="pill ${st.cls}">${st.text}</span>
              </div>
              <div class="item-sub">${escapeHtml(detail)}</div>
              <div class="item-actions">${retryBtn}${focusBtn}${ackBtn}</div>
            </article>
          `;
        })
        .join('');
    }

    // Synced Feishu Tickets
    const tickets = snap.tickets || [];
    const ticketsSection = $('tickets-section');
    const ticketsList = $('tickets-list');
    if (tickets.length === 0) {
      ticketsSection.classList.add('hidden');
      ticketsList.innerHTML = '';
    } else {
      ticketsSection.classList.remove('hidden');
      $('tickets-count').textContent = String(tickets.length);
      ticketsList.innerHTML = tickets
        .map((tk) => {
          const st = STAGE_LABEL[tk.stage] || { text: tk.stage, cls: '' };
          const isActive = tk.id === snap.activeP2pTicketId;
          const activePill = isActive ? '<span class="pill blue">活跃</span>' : '';
          const setActiveBtn = !isActive
            ? `<button class="btn xs" data-act="set-active" data-id="${escapeHtml(tk.id)}">设为默认</button>`
            : '';
          const focusBtn = tk.conversationId
            ? `<button class="btn xs" data-act="focus" data-conv="${escapeHtml(tk.conversationId)}">跳转</button>`
            : '';
          return `
            <article class="item-card ${isActive ? 'active-p2p' : ''}">
              <div class="item-top">
                <span class="item-title" title="${escapeHtml(tk.title)}">${escapeHtml(tk.title)}</span>
                ${activePill}
                <span class="pill ${st.cls}">${st.text}</span>
              </div>
              <div class="item-sub">${escapeHtml(tk.activity || (tk.kind === 'attached' ? '桌面接力会话' : '托管 Worker'))}</div>
              <div class="item-actions">
                ${setActiveBtn}
                ${focusBtn}
                <button class="btn ghost xs" data-act="detach" data-id="${escapeHtml(tk.id)}">解绑</button>
              </div>
            </article>
          `;
        })
        .join('');
    }

    // Recent Desktop Antigravity Sessions (unbound ones)
    const unbound = (snap.desktopSessions || []).filter((s) => !s.boundTicketId);
    $('desktop-count').textContent = String(unbound.length);
    const desktopList = $('desktop-list');
    if (unbound.length === 0) {
      desktopList.innerHTML = `<div class="empty-state">${
        snap.executor?.hasLanguageServer
          ? '所有近期桌面会话均已绑定，或在飞书直接发消息新建任务。'
          : '未连接到 Antigravity Language Server（独立预览模式）。'
      }</div>`;
    } else {
      desktopList.innerHTML = unbound
        .slice(0, 12)
        .map((s) => {
          const running = s.runState === 'RUN_STATE_RUNNING';
          const statePill = running
            ? '<span class="pill blue">运行中</span>'
            : '<span class="pill">空闲</span>';
          return `
            <article class="item-card">
              <div class="item-top">
                <span class="item-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span>
                ${statePill}
              </div>
              ${s.liveActivity ? `<div class="item-sub">${escapeHtml(s.liveActivity)}</div>` : ''}
              <div class="item-actions">
                <button class="btn primary xs" data-act="attach" data-conv="${escapeHtml(s.conversationId)}" data-title="${escapeHtml(s.title)}" data-proj="${escapeHtml(s.projectId || '')}" data-run-state="${escapeHtml(s.runState || '')}">绑定飞书</button>
                <button class="btn xs" data-act="focus" data-conv="${escapeHtml(s.conversationId)}">跳转</button>
              </div>
            </article>
          `;
        })
        .join('');
    }
  }

  function renderDrawer(snap) {
    const ch = snap.channel || {};
    const cfg = snap.config || {};

    $('diag-bin').textContent = ch.binPath || '未找到';
    $('diag-bot').textContent = ch.auth?.botReady ? '就绪 (Ready)' : (ch.auth?.botMessage || '未就绪');
    $('diag-msg-stream').textContent = formatStreamStatus(ch.messageStream);
    $('diag-card-stream').textContent = formatStreamStatus(ch.cardStream);

    const guide = $('callback-guide');
    if (ch.cardStream?.status === 'unsubscribed') {
      guide.classList.remove('hidden');
      const urlMatch = /https:\/\/[^\s]+/.exec(ch.cardStream.hint || '');
      if (urlMatch) {
        $('callback-hint-wrap').classList.remove('hidden');
        $('callback-hint-url').value = urlMatch[0];
      } else {
        $('callback-hint-wrap').classList.add('hidden');
      }
    } else {
      guide.classList.add('hidden');
    }

    const st = snap.diagnostics?.selfTest;
    const stEl = $('selftest-status');
    if (!st) {
      stEl.textContent = '';
    } else if (st.status === 'passed') {
      stEl.textContent = '双向回调验证通过';
      stEl.style.color = 'var(--green)';
    } else if (st.status === 'pending') {
      stEl.textContent = '已发送，请在飞书点击按钮…';
      stEl.style.color = 'var(--accent)';
    } else {
      stEl.textContent = `发送失败：${st.error || '请检查 Bot 权限'}`;
      stEl.style.color = 'var(--red)';
    }

    if (!configHydrated || !drawerOpen) {
      $('input-owners').value = (cfg.allowedOpenIds || []).join(', ');
      $('chk-enabled').checked = cfg.enabled !== false;
      $('select-model').value = cfg.defaultModel || 'pro';
      $('input-max-workers').value = String(cfg.maxWorkers || 3);
      $('input-lark-bin').value = cfg.larkCliPath || '';

      const projSel = $('select-project');
      const projects = snap.projects || [];
      const opts = ['<option value="">自动使用当前工作区项目</option>'];
      const seen = new Set(['']);
      for (const p of projects) {
        if (!p.projectId || seen.has(p.projectId)) continue;
        seen.add(p.projectId);
        opts.push(
          `<option value="${escapeHtml(p.projectId)}">${escapeHtml(p.projectId.slice(0, 8))} · ${escapeHtml(p.sampleTitle || 'Project')}</option>`
        );
      }
      if (cfg.defaultProjectId && !seen.has(cfg.defaultProjectId)) {
        opts.push(`<option value="${escapeHtml(cfg.defaultProjectId)}">${escapeHtml(cfg.defaultProjectId)}</option>`);
      }
      projSel.innerHTML = opts.join('');
      projSel.value = cfg.defaultProjectId || '';
      configHydrated = true;
    }

    if (!profileDirty) {
      $('input-profile').value = snap.profileText || '';
    }
  }

  function formatStreamStatus(stream) {
    if (!stream) return '-';
    if (stream.status === 'ready') return `在线 (已收 ${stream.eventCount || 0})`;
    if (stream.status === 'starting') return '连接中…';
    if (stream.status === 'unsubscribed') return '未开通(文本兜底可用)';
    if (stream.status === 'stopped') return '已停止';
    return `异常: ${stream.lastError || 'unknown'}`;
  }

  async function refreshSnapshot() {
    if (refreshPending) return;
    refreshPending = true;
    try {
      snapshot = await apiGet('/api/snapshot');
      renderMain(snapshot);
      renderDrawer(snapshot);
    } catch (err) {
      $('status-dot').className = 'dot red';
      $('status-label').textContent = 'Sidecar 连接失败';
    } finally {
      refreshPending = false;
    }
  }

  async function loadAudit() {
    const listEl = $('audit-list');
    try {
      const res = await apiGet('/api/audit?limit=15');
      const items = res.items || [];
      if (items.length === 0) {
        listEl.textContent = '暂无审计记录';
        return;
      }
      listEl.innerHTML = items
        .map((it) => {
          const t = new Date(it.ts).toTimeString().slice(0, 8);
          const extra = it.reason || it.action || it.command || it.ticketId || '';
          return `<div class="audit-row"><span class="mono">${escapeHtml(it.kind)}${extra ? ` · ${escapeHtml(extra)}` : ''}</span><span class="mono">${t}</span></div>`;
        })
        .join('');
    } catch {
      listEl.textContent = '加载失败';
    }
  }

  function setDrawerOpen(open) {
    drawerOpen = open;
    $('drawer-backdrop').classList.toggle('hidden', !open);
    $('settings-drawer').classList.toggle('hidden', !open);
    if (open && snapshot) {
      configHydrated = false;
      renderDrawer(snapshot);
    }
  }

  // -------------------------------------------------------------------------
  // Event Delegation & Handlers
  // -------------------------------------------------------------------------
  $('btn-status-pill').addEventListener('click', () => setDrawerOpen(true));
  $('btn-settings').addEventListener('click', () => setDrawerOpen(true));
  $('btn-close-drawer').addEventListener('click', () => setDrawerOpen(false));
  $('drawer-backdrop').addEventListener('click', () => setDrawerOpen(false));
  $('btn-refresh').addEventListener('click', () => {
    void refreshSnapshot();
    showToast('已刷新');
  });

  $('btn-confirm-owner').addEventListener('click', async () => {
    const cand = snapshot?.ownerCandidate;
    if (!cand?.openId) return;
    try {
      await apiPost('/api/owner/confirm', { openId: cand.openId });
      showToast('已设为唯一 Owner 并启动飞书监听');
      await refreshSnapshot();
    } catch (err) {
      showToast(`确认失败：${err.message}`);
    }
  });

  $('btn-reconnect').addEventListener('click', async () => {
    try {
      await apiPost('/api/channel/reconnect', {});
      showToast('正在重连飞书通道…');
      await refreshSnapshot();
    } catch (err) {
      showToast(`重连失败：${err.message}`);
    }
  });

  $('btn-selftest').addEventListener('click', async () => {
    try {
      await apiPost('/api/diagnostics/selftest', {});
      showToast('自检卡已发送至你的飞书私聊');
      await refreshSnapshot();
    } catch (err) {
      showToast(`发送失败：${err.message}`);
    }
  });

  $('btn-copy-hint').addEventListener('click', async () => {
    const val = $('callback-hint-url').value;
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      showToast('已复制飞书回调配置链接');
    } catch {
      $('callback-hint-url').select();
      showToast('请按 Cmd+C 复制链接');
    }
  });

  $('btn-save-config').addEventListener('click', async () => {
    const owners = $('input-owners')
      .value.split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await apiPost('/api/config', {
        enabled: $('chk-enabled').checked,
        allowedOpenIds: owners,
        defaultProjectId: $('select-project').value,
        defaultModel: $('select-model').value,
        maxWorkers: Number.parseInt($('input-max-workers').value, 10) || 3,
        larkCliPath: $('input-lark-bin').value.trim(),
      });
      showToast('配置已保存');
      configHydrated = false;
      await refreshSnapshot();
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  });

  $('input-profile').addEventListener('input', () => {
    profileDirty = true;
  });

  $('btn-save-profile').addEventListener('click', async () => {
    try {
      await apiPost('/api/profile', { text: $('input-profile').value });
      profileDirty = false;
      showToast('PROFILE.md 已保存');
      await refreshSnapshot();
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  });

  $('audit-details').addEventListener('toggle', (e) => {
    if (e.target.open) void loadAudit();
  });

  document.body.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    try {
      if (act === 'focus') {
        focusConversation(btn.dataset.conv);
      } else if (act === 'attach') {
        await apiPost('/api/sessions/attach', {
          conversationId: btn.dataset.conv,
          title: btn.dataset.title,
          projectId: btn.dataset.proj,
          runState: btn.dataset.runState || '',
        });
        showToast('已挂载到飞书（设为当前活跃）');
        await refreshSnapshot();
      } else if (act === 'detach') {
        await apiPost('/api/sessions/detach', { ticketId: btn.dataset.id });
        showToast('已解除飞书绑定');
        await refreshSnapshot();
      } else if (act === 'set-active') {
        await apiPost('/api/sessions/set-active', { ticketId: btn.dataset.id });
        showToast('已切换为飞书默认活跃会话');
        await refreshSnapshot();
      } else if (act === 'ack') {
        await apiPost('/api/inbox/ack', { ticketId: btn.dataset.id });
        await refreshSnapshot();
      } else if (act === 'retry') {
        await apiPost('/api/tickets/retry', { ticketId: btn.dataset.id });
        showToast('已触发重试投递');
        await refreshSnapshot();
      }
    } catch (err) {
      showToast(`操作失败：${err.message}`);
    }
  });

  // Boot
  connectSse();
  if (isSidecarIframe) {
    window.addEventListener('resize', () => { reportBridgeState(); maybeReviveSse(); });
    document.addEventListener('visibilitychange', () => { reportBridgeState(); maybeReviveSse(); });
    window.addEventListener('focus', () => { reportBridgeState(); maybeReviveSse(); });
    window.addEventListener('pagehide', closeSse);
    window.addEventListener('beforeunload', closeSse);
  }
  void refreshSnapshot();
  setInterval(() => {
    if (!document.hidden) void refreshSnapshot();
  }, 8000);
})();
