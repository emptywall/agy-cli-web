import {
  api,
  applySessionConfigOptions,
  attachImeTracker,
  loadQuota,
  saveWebPrefs,
  state,
  syncToolbarCheckboxes,
  toast,
  updateTopbar,
} from '/lib/store.js';
import { escapeHtml, renderMarkdown } from '/lib/markdown.js';

const CLI_SLASH_COMMANDS = [
  { name: 'usage', description: '运行 agy -p /usage 查看模型配额用量', cliDirect: true },
  { name: 'credits', description: '运行 agy -p /credits 查看 AI Credits', cliDirect: true },
  { name: 'changelog', description: '查看 CLI 更新日志', cliDirect: true },
  { name: 'model', description: '查看或说明当前模型配置', cliDirect: true },
  { name: 'agents', description: '查看可用自定义 Agent 列表', cliDirect: true },
  { name: 'skills', description: '列出当前可用 Skills', cliDirect: true },
  { name: 'hooks', description: '查看 Lifecycle Hooks 状态', cliDirect: true },
  { name: 'permissions', description: '查看工具权限策略', cliDirect: true },
  { name: 'plugin', description: '查看已安装插件', cliDirect: true },
];

let attachedImages = [];
let attachedContextPaths = [];
let activeStreamMsg = null;
let lastReplayUserMsg = null;
let sessionSelection = 0;
let syncInFlight = false;
let lastSseChunkAt = 0;
let receivedStreamChunks = false;
let lastTranscriptUpdatedAt = null;
let watchdogInFlight = false;
let queuedPrompts = [];
const sessionMessageCache = new Map();
let cachedSessionList = null;

function assistantRichness(msg) {
  if (!msg || msg.role !== 'assistant') return 0;
  return (
    (msg.text || '').trim().length +
    (msg.thought || '').trim().length +
    (msg.tools?.length || 0) * 50 +
    (msg.plan?.length || 0) * 30
  );
}

function tailAssistantAfterLastUser(msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user') {
      return msgs[i + 1] || null;
    }
  }
  return msgs[msgs.length - 1] || null;
}

/**
 * Prevent background transcript sync from wiping out fresher in-memory ACP streamed replies
 * when transcript_full.jsonl lags behind or does not contain ACP-only chunks.
 */
function shouldAdoptTranscriptMessages(currentMsgs, diskMsgs) {
  if (!Array.isArray(diskMsgs) || diskMsgs.length === 0) return false;
  if (!Array.isArray(currentMsgs) || currentMsgs.length === 0) return true;

  const curUsers = currentMsgs.filter((m) => m.role === 'user').length;
  const diskUsers = diskMsgs.filter((m) => m.role === 'user').length;
  if (diskUsers < curUsers) return false;
  if (diskUsers > curUsers) return true;

  const curScore = assistantRichness(tailAssistantAfterLastUser(currentMsgs));
  const diskScore = assistantRichness(tailAssistantAfterLastUser(diskMsgs));
  return diskScore > curScore;
}

function cacheSessionMessages(sessionId, messages, transcriptUpdatedAt) {
  if (!sessionId || !Array.isArray(messages)) return;
  sessionMessageCache.set(sessionId, { messages, transcriptUpdatedAt: transcriptUpdatedAt || null });
  if (sessionMessageCache.size > 20) {
    const firstKey = sessionMessageCache.keys().next().value;
    sessionMessageCache.delete(firstKey);
  }
}

function updatePromptControls() {
  const sendBtn = document.getElementById('chat-send-btn');
  const interruptBtn = document.getElementById('chat-interrupt-send-btn');
  const cancelBtn = document.getElementById('chat-cancel-btn');
  const running = Boolean(state.isPromptRunning);
  if (sendBtn) {
    sendBtn.disabled = false;
    sendBtn.title = running ? '加入队列，当前轮次结束后自动发送' : '发送消息 (Enter)';
    sendBtn.innerHTML = running
      ? `排队发送`
      : `发送 <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>`;
  }
  if (interruptBtn) {
    interruptBtn.classList.toggle('hidden', !running);
  }
  if (cancelBtn) {
    cancelBtn.disabled = !(running || queuedPrompts.length > 0);
  }
}

function renderQueueBar() {
  const el = document.getElementById('chat-queue-bar');
  updatePromptControls();
  if (!el) return;
  if (!queuedPrompts.length) {
    el.innerHTML = '';
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = `
    <div class="queue-banner lg-glass">
      <div class="row" style="justify-content:space-between; gap:8px; flex-wrap:wrap;">
        <div class="row gap-xs">
          <span class="badge yellow">队列中 (${queuedPrompts.length})</span>
          <span class="muted">将在当前回复完成后按顺序自动发送</span>
        </div>
        <div class="row gap-xs">
          <button type="button" id="queue-flush-btn" class="btn btn-sm btn-primary">立即打断并发送</button>
          <button type="button" id="queue-clear-btn" class="btn btn-sm btn-ghost">清空队列</button>
        </div>
      </div>
      <div class="stack" style="gap:4px;">
        ${queuedPrompts
          .map(
            (q, i) =>
              `<div class="queue-item-row"><span class="muted">${i + 1}.</span><span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(q.textPreview || '[消息]')}</span></div>`
          )
          .join('')}
      </div>
    </div>`;
  document.getElementById('queue-flush-btn')?.addEventListener('click', async () => {
    try {
      await api('/api/acp/prompt/queue', {
        method: 'POST',
        body: { action: 'flush', sessionId: state.activeSessionId },
      });
    } catch (err) {
      toast(err.message, true);
    }
  });
  document.getElementById('queue-clear-btn')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/acp/prompt/queue', {
        method: 'POST',
        body: { action: 'remove', sessionId: state.activeSessionId },
      });
      queuedPrompts = res.queue || [];
      renderQueueBar();
    } catch (err) {
      toast(err.message, true);
    }
  });
}

function ensureAssistantMsg() {
  lastReplayUserMsg = null;
  if (!activeStreamMsg) {
    activeStreamMsg = {
      id: `ast-${Date.now()}`,
      role: 'assistant',
      text: '',
      thought: '',
      tools: [],
      plan: null,
    };
    state.messages.push(activeStreamMsg);
  }
  return activeStreamMsg;
}

function handleAcpEvent(payload, render = true) {
  if (payload.type === 'sse_reconnected') {
    pollActiveSessionState();
    return;
  }
  if (payload.type === 'permission_request' || payload.type === 'permission_resolved') {
    if (state.activeView === 'chat') renderMessagesAndPermissions();
    return;
  }
  if (payload.type === 'prompt_start' && payload.sessionId === state.activeSessionId) {
    state.isPromptRunning = true;
    updatePromptControls();
    if (state.activeView === 'chat') renderMessagesAndPermissions();
    return;
  }
  if (payload.type === 'prompt_done' && payload.sessionId === state.activeSessionId) {
    const hadChunks = receivedStreamChunks;
    state.isPromptRunning = false;
    activeStreamMsg = null;
    receivedStreamChunks = false;
    cacheSessionMessages(state.activeSessionId, state.messages, lastTranscriptUpdatedAt);
    updatePromptControls();
    if (state.activeView === 'chat') renderMessagesAndPermissions();
    if (!hadChunks) {
      syncActiveTranscript({ silent: true });
    }
    loadQuota({ refresh: true });
    return;
  }
  if (payload.type === 'prompt_error' && payload.sessionId === state.activeSessionId) {
    state.isPromptRunning = false;
    const errMsg = payload.error || '未知错误';
    if (errMsg !== 'Prompt interrupted' && errMsg !== 'Turn interrupted') {
      toast(`执行出错: ${errMsg}`, true);
      ensureAssistantMsg().text += `\n\n> Error: ${errMsg}`;
    }
    activeStreamMsg = null;
    receivedStreamChunks = false;
    updatePromptControls();
    if (state.activeView === 'chat') renderMessagesAndPermissions();
    loadQuota({ refresh: true });
    return;
  }
  if (payload.type === 'prompt_queue_updated' && payload.sessionId === state.activeSessionId) {
    queuedPrompts = payload.queue || [];
    renderQueueBar();
    return;
  }
  if (payload.type === 'transcript_updated') {
    if (payload.sessionId && payload.sessionId === state.activeSessionId) {
      if (!state.isPromptRunning || Date.now() - lastSseChunkAt > 2500) {
        syncActiveTranscript({ silent: true });
      }
    }
    return;
  }
  if (payload.type !== 'acp_update' || payload.sessionId !== state.activeSessionId) return;

  if (render) {
    lastSseChunkAt = Date.now();
    receivedStreamChunks = true;
  }

  const upd = payload.update || {};
  const kind = upd.sessionUpdate;

  if (kind === 'available_commands_update') {
    state.availableCommands = upd.availableCommands || [];
  } else if (kind === 'config_option_update') {
    applySessionConfigOptions({ configOptions: upd.configOptions });
    if (render) updateTopbar();
  } else if (kind === 'current_mode_update') {
    state.currentMode = upd.currentModeId || state.currentMode;
    if (render) updateTopbar();
  } else if (kind === 'usage_update') {
    state.usage = { used: upd.used, size: upd.size, cost: upd.cost };
  } else if (kind === 'agent_message_chunk') {
    const msg = ensureAssistantMsg();
    if (upd.content?.type === 'text') msg.text += upd.content.text || '';
  } else if (kind === 'agent_thought_chunk') {
    const msg = ensureAssistantMsg();
    if (upd.content?.type === 'text') msg.thought += upd.content.text || '';
  } else if (kind === 'tool_call') {
    const msg = ensureAssistantMsg();
    msg.tools.push({
      toolCallId: upd.toolCallId,
      title: upd.title || upd.toolCallId,
      kind: upd.kind || 'tool',
      status: upd.status || 'in_progress',
      rawInput: upd.rawInput,
      content: upd.content,
    });
  } else if (kind === 'tool_call_update') {
    const msg = ensureAssistantMsg();
    const t = msg.tools.find((x) => x.toolCallId === upd.toolCallId);
    if (t) {
      if (upd.status) t.status = upd.status;
      if (upd.title) t.title = upd.title;
      if (upd.content) t.content = upd.content;
      if (upd.rawOutput) t.rawOutput = upd.rawOutput;
    }
  } else if (kind === 'plan') {
    const msg = ensureAssistantMsg();
    msg.plan = upd.entries || [];
  } else if (kind === 'user_message_chunk') {
    if (activeStreamMsg) {
      activeStreamMsg = null;
      lastReplayUserMsg = null;
    }
    if (upd.content?.type === 'text') {
      const chunkText = upd.content.text || '';
      if (lastReplayUserMsg) {
        lastReplayUserMsg.text += chunkText;
      } else {
        lastReplayUserMsg = { role: 'user', text: chunkText };
        state.messages.push(lastReplayUserMsg);
      }
    }
  }

  if (render && state.activeView === 'chat') {
    renderMessagesAndPermissions();
  }
}

state.sseListeners.add(handleAcpEvent);

/**
 * Read parsed conversation history from /api/conversations/:id (backed by transcript_full.jsonl).
 */
async function readTranscriptMessages(conversationId) {
  if (!conversationId) return { messages: [], transcriptUpdatedAt: null };
  try {
    const details = await api(`/api/conversations/${encodeURIComponent(conversationId)}?view=chat`);
    if (Array.isArray(details.messages) && details.messages.length > 0) {
      return {
        messages: details.messages,
        transcriptUpdatedAt: details.transcriptUpdatedAt || null,
      };
    }
    return { messages: [], transcriptUpdatedAt: details.transcriptUpdatedAt || null };
  } catch (err) {
    console.warn('Failed to load transcript history:', err);
    return { messages: [], transcriptUpdatedAt: null };
  }
}

export async function preloadTranscriptSession(conversationId) {
  if (!conversationId) return false;
  const { messages, transcriptUpdatedAt } = await readTranscriptMessages(conversationId);
  if (!messages.length) return false;
  state.activeSessionId = conversationId;
  localStorage.setItem('agy_active_session_id', conversationId);
  state.messages = messages;
  lastTranscriptUpdatedAt = transcriptUpdatedAt;
  cacheSessionMessages(conversationId, messages, transcriptUpdatedAt);
  activeStreamMsg = null;
  lastReplayUserMsg = null;
  updateTopbar();
  if (state.activeView === 'chat') {
    renderMessagesAndPermissions();
  }
  return true;
}

export async function syncActiveTranscript({ silent = false } = {}) {
  if (!state.activeSessionId || syncInFlight) return;
  syncInFlight = true;
  try {
    const sid = state.activeSessionId;
    const { messages, transcriptUpdatedAt } = await readTranscriptMessages(sid);
    if (sid !== state.activeSessionId) return;
    if (transcriptUpdatedAt) {
      lastTranscriptUpdatedAt = transcriptUpdatedAt;
    }
    if (messages.length > 0) {
      if (silent && !shouldAdoptTranscriptMessages(state.messages, messages)) {
        return;
      }
      state.messages = messages;
      cacheSessionMessages(sid, messages, transcriptUpdatedAt);
      activeStreamMsg = null;
      lastReplayUserMsg = null;
      if (state.activeView === 'chat') {
        renderMessagesAndPermissions();
      }
      if (!silent) toast(`已同步会话 ${sid.slice(0, 8)} 最新 CLI 记录 (${messages.length} 条)`);
    } else if (!silent) {
      toast('当前会话暂无本地 Transcript 日志');
    }
  } finally {
    syncInFlight = false;
  }
}

async function pollActiveSessionState() {
  if (!state.authenticated || !state.activeSessionId || watchdogInFlight) return;
  if (document.hidden && !state.isPromptRunning) return;
  watchdogInFlight = true;
  try {
    const sid = state.activeSessionId;
    const info = await api(`/api/acp/sessions/meta?sessionId=${encodeURIComponent(sid)}`);
    if (sid !== state.activeSessionId) return;

    // Sync pending permission requests if missed over SSE
    if (Array.isArray(info.pendingPermissions)) {
      const otherPerms = state.pendingPermissions.filter((p) => p.sessionId !== sid);
      const changed =
        info.pendingPermissions.length !==
        state.pendingPermissions.filter((p) => p.sessionId === sid).length;
      state.pendingPermissions = [
        ...otherPerms,
        ...info.pendingPermissions.map((p) => ({ type: 'permission_request', ...p })),
      ];
      if (changed && state.activeView === 'chat') {
        renderMessagesAndPermissions();
      }
    }

    const remoteTranscriptAt = info.transcriptStat?.updatedAt || null;
    const transcriptChanged =
      Boolean(remoteTranscriptAt) && remoteTranscriptAt !== lastTranscriptUpdatedAt;

    if (Array.isArray(info.queuedPrompts)) {
      const prevIds = queuedPrompts.map((q) => q.queueId).join(',');
      const nextIds = info.queuedPrompts.map((q) => q.queueId).join(',');
      queuedPrompts = info.queuedPrompts;
      if (prevIds !== nextIds) renderQueueBar();
    }

    if (state.isPromptRunning) {
      if (!info.isPromptRunning) {
        // Backend prompt completed while SSE was buffered/reconnecting
        state.isPromptRunning = false;
        activeStreamMsg = null;
        receivedStreamChunks = false;
        updatePromptControls();
        if (
          info.lastPromptError?.error &&
          info.lastPromptError.error !== 'Prompt interrupted' &&
          info.lastPromptError.error !== 'Turn interrupted' &&
          !receivedStreamChunks
        ) {
          ensureAssistantMsg().text += `\n\n> Error: ${info.lastPromptError.error}`;
          activeStreamMsg = null;
        }
        await syncActiveTranscript({ silent: true });
        if (state.activeView === 'chat') renderMessagesAndPermissions();
        loadQuota({ refresh: true });
      } else if (transcriptChanged && Date.now() - lastSseChunkAt > 3000) {
        // Fallback live sync while prompt is running if SSE updates are delayed
        await syncActiveTranscript({ silent: true });
      }
    } else if (info.isPromptRunning) {
      state.isPromptRunning = true;
      updatePromptControls();
      if (transcriptChanged) await syncActiveTranscript({ silent: true });
    } else if (transcriptChanged && state.activeView === 'chat') {
      await syncActiveTranscript({ silent: true });
    }
  } catch {
    // Ignore transient network errors during background poll
  } finally {
    watchdogInFlight = false;
  }
}

if (!window.__agySessionWatchdog) {
  window.__agySessionWatchdog = setInterval(pollActiveSessionState, 2500);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollActiveSessionState();
  });
}

async function applyPreferredSessionConfig(sessionId, res, isStale = () => false) {
  if (!sessionId || res?.isPromptRunning || isStale()) return;
  let changed = false;

  if (
    state.preferredModel &&
    state.preferredModel !== state.currentModel &&
    state.sessionModels.some((m) => (m.value || m.id) === state.preferredModel)
  ) {
    try {
      const updated = await api('/api/acp/sessions/config', {
        method: 'POST',
        body: { sessionId, configId: 'model', value: state.preferredModel },
      });
      if (isStale()) return;
      applySessionConfigOptions(updated);
      changed = true;
    } catch {}
  }

  if (
    !isStale() &&
    state.preferredEffort &&
    state.preferredEffort !== state.currentEffort &&
    state.sessionEfforts.some((o) => (o.value || o.id) === state.preferredEffort)
  ) {
    try {
      const updated = await api('/api/acp/sessions/config', {
        method: 'POST',
        body: { sessionId, configId: 'thought_level', value: state.preferredEffort },
      });
      if (isStale()) return;
      applySessionConfigOptions(updated);
      changed = true;
    } catch {}
  }

  if (!isStale() && state.preferredMode && state.preferredMode !== state.currentMode) {
    const canApplyMode =
      state.preferredMode === 'auto'
        ? Boolean(state.acpStatus?.flags?.sandbox)
        : state.sessionModes.some((m) => (m.value || m.id) === state.preferredMode);
    if (canApplyMode) {
      try {
        const updated = await api('/api/acp/sessions/config', {
          method: 'POST',
          body: { sessionId, configId: 'mode', value: state.preferredMode },
        });
        if (isStale()) return;
        applySessionConfigOptions(updated);
        changed = true;
      } catch {}
    }
  }

  if (changed && !isStale()) {
    updateTopbar();
  }
}

export async function createNewSession({ silent = false } = {}) {
  const selection = ++sessionSelection;
  try {
    if (!silent) toast('正在创建 ACP 会话...');
    const res = await api('/api/acp/sessions/new', {
      method: 'POST',
      body: {
        cwd: state.workspace,
        additionalDirectories: state.additionalDirectories || [],
      },
    });
    if (selection !== sessionSelection) return;
    state.activeSessionId = res.sessionId;
    localStorage.setItem('agy_active_session_id', res.sessionId);
    state.messages = [];
    queuedPrompts = [];
    activeStreamMsg = null;
    lastReplayUserMsg = null;

    applySessionConfigOptions(res);
    if (res.cachedMeta?.availableCommands) {
      state.availableCommands = res.cachedMeta.availableCommands;
    }
    await applyPreferredSessionConfig(res.sessionId, res, () => selection !== sessionSelection);
    if (selection !== sessionSelection) return;
    updateTopbar();
    if (state.activeView === 'chat') {
      renderChatView(document.getElementById('view-container'));
    }
    if (!silent) toast(`新会话已就绪: ${res.sessionId.slice(0, 8)}`);
  } catch (err) {
    if (!silent) toast(`创建会话失败: ${err.message}`, true);
    else throw err;
  }
}

window.addEventListener('agy:new-session', () => createNewSession());

export async function resumeSessionInChat(sessionId, { silent = false, cwd = state.workspace } = {}) {
  const selection = ++sessionSelection;
  const requestedWorkspace = state.workspace;
  try {
    // 1. Immediately switch active session & render cached history (0ms perceived switch)
    state.activeSessionId = sessionId;
    localStorage.setItem('agy_active_session_id', sessionId);
    activeStreamMsg = null;
    lastReplayUserMsg = null;
    queuedPrompts = [];
    state.isPromptRunning = false;
    const cached = sessionMessageCache.get(sessionId);
    if (cached) {
      state.messages = cached.messages;
      lastTranscriptUpdatedAt = cached.transcriptUpdatedAt;
    } else {
      state.messages = [];
      lastTranscriptUpdatedAt = null;
    }
    updateTopbar();
    updatePromptControls();
    if (state.activeView === 'chat') {
      if (cached) {
        renderMessagesAndPermissions();
      } else {
        const listEl = document.getElementById('chat-messages');
        if (listEl) {
          listEl.innerHTML = '<div class="card" style="text-align:center; padding:24px;"><div class="muted">正在切换会话...</div></div>';
        }
      }
    }

    // 2. Fetch compact chat messages AND fast ACP session/resume in parallel (no 1.8MB history replay!)
    const transcriptPromise = readTranscriptMessages(sessionId).then((transcriptData) => {
      if (selection !== sessionSelection || requestedWorkspace !== state.workspace) return transcriptData;
      if (transcriptData.transcriptUpdatedAt) {
        lastTranscriptUpdatedAt = transcriptData.transcriptUpdatedAt;
      }
      if (transcriptData.messages.length > 0 && shouldAdoptTranscriptMessages(state.messages, transcriptData.messages)) {
        state.messages = transcriptData.messages;
        cacheSessionMessages(sessionId, transcriptData.messages, transcriptData.transcriptUpdatedAt);
        if (state.activeView === 'chat') renderMessagesAndPermissions();
      }
      return transcriptData;
    });

    const resumePromise = api('/api/acp/sessions/load', {
      method: 'POST',
      body: {
        sessionId,
        cwd,
        additionalDirectories: state.additionalDirectories || [],
        mode: 'resume',
      },
    });

    const [transcriptData, res] = await Promise.all([transcriptPromise, resumePromise]);
    if (selection !== sessionSelection || requestedWorkspace !== state.workspace) return;

    state.usage = res.cachedMeta?.usage || null;
    state.availableCommands = res.cachedMeta?.availableCommands || [];
    state.isPromptRunning = Boolean(res.isPromptRunning);
    applySessionConfigOptions(res);
    await applyPreferredSessionConfig(
      sessionId,
      res,
      () => selection !== sessionSelection || requestedWorkspace !== state.workspace
    );
    if (selection !== sessionSelection || requestedWorkspace !== state.workspace) return;
    updateTopbar();
    updatePromptControls();

    // 3. Only fall back to full ACP session/load replay when no local Brain transcript exists
    if (!transcriptData.messages.length) {
      const fullRes = await api('/api/acp/sessions/load', {
        method: 'POST',
        body: { sessionId, cwd, mode: 'load' },
      });
      if (selection !== sessionSelection || requestedWorkspace !== state.workspace) return;
      const updates = fullRes.historyUpdates || [];
      state.messages = [];
      activeStreamMsg = null;
      lastReplayUserMsg = null;
      for (const update of updates) {
        handleAcpEvent({ type: 'acp_update', sessionId, update }, false);
      }
      activeStreamMsg = null;
      lastReplayUserMsg = null;
      cacheSessionMessages(sessionId, state.messages, null);
    }

    if (state.activeView === 'chat') {
      renderMessagesAndPermissions();
    }
    if (!silent) toast(`已切换会话 ${sessionId.slice(0, 8)}`);
  } catch (err) {
    if (!silent) toast(`恢复会话失败: ${err.message}`, true);
    else throw err;
  }
}

function renderMessagesAndPermissions() {
  const listEl = document.getElementById('chat-messages');
  const permEl = document.getElementById('chat-permissions');
  const usageEl = document.getElementById('chat-usage-badge');
  if (!listEl || !permEl) return;

  if (usageEl) {
    if (state.usage && state.usage.size) {
      const pct = ((state.usage.used / state.usage.size) * 100).toFixed(1);
      usageEl.textContent = `上下文: ${state.usage.used.toLocaleString()} / ${state.usage.size.toLocaleString()} (${pct}%)`;
    } else if (state.messages.length > 0) {
      usageEl.textContent = `上下文 · ${state.messages.length} 条消息`;
    } else {
      usageEl.textContent = '上下文 --';
    }
  }
  if (!document.getElementById('context-info-drawer')?.classList.contains('hidden')) {
    renderContextInfoDrawer();
  }

  if (state.messages.length === 0) {
    listEl.innerHTML = `
      <div class="chat-empty-hero lg-glass">
        <div class="chat-empty-icon">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L3 7l9 5 9-5-9-5z"/><path d="M3 17l9 5 9-5"/><path d="M3 12l9 5 9-5"/></svg>
        </div>
        <div class="chat-empty-title">有什么可以帮你？</div>
        <p class="muted" style="max-width:420px; margin:0;">支持实时流式思考、工具执行、权限确认、<code>/</code> 斜杠指令、<code>@</code> 引用工作区文件与图片分析。</p>
        <div class="row gap-sm" style="justify-content:center; margin-top:8px;">
          <button class="btn btn-primary" id="empty-new-session-btn">新建对话</button>
          <button class="btn" id="empty-quick-usage-btn">查询配额 (/usage)</button>
        </div>
      </div>`;
    document.getElementById('empty-new-session-btn')?.addEventListener('click', createNewSession);
    document.getElementById('empty-quick-usage-btn')?.addEventListener('click', () => runCliSlash('/usage'));
  } else {
    listEl.innerHTML = state.messages
      .map((m) => {
        if (m.role === 'user') {
          return `<div class="msg-bubble user"><div class="msg-role">You</div><div class="md-body">${escapeHtml(m.text).replace(/\n/g, '<br>')}</div></div>`;
        }
        const thoughtHtml = m.thought
          ? `<details class="thought-box"><summary><span>思考过程</span><span class="muted">${m.thought.length} 字</span></summary><pre>${escapeHtml(m.thought)}</pre></details>`
          : '';
        const planHtml = m.plan?.length
          ? `<div class="card" style="margin:8px 0; padding:10px 12px; box-shadow:none; background:var(--code-bg);"><div class="field-label">执行计划</div><div class="stack" style="gap:5px;">${m.plan
              .map(
                (p) =>
                  `<div class="row gap-xs"><span class="badge ${p.status === 'done' ? 'green' : p.status === 'in_progress' ? 'yellow' : ''}">${escapeHtml(p.status)}</span><span>${escapeHtml(p.content)}</span></div>`
              )
              .join('')}</div></div>`
          : '';
        const toolsHtml = (m.tools || [])
          .map((t) => {
            const rawOut = t.rawOutput
              ? typeof t.rawOutput === 'string'
                ? t.rawOutput
                : JSON.stringify(t.rawOutput, null, 2)
              : t.content
                ? JSON.stringify(t.content, null, 2)
                : '';
            const outputText =
              rawOut.length > 3500 ? `${rawOut.slice(0, 3500)}\n... [已截断，共 ${rawOut.length} 字符]` : rawOut;
            const rawIn = t.rawInput ? JSON.stringify(t.rawInput, null, 2) : '';
            const inputText =
              rawIn.length > 2500 ? `${rawIn.slice(0, 2500)}\n... [已截断，共 ${rawIn.length} 字符]` : rawIn;
            return `<details class="tool-box"><summary><span>⌘ ${escapeHtml(t.title)}</span><span class="badge ${t.status === 'completed' ? 'green' : t.status === 'failed' ? 'red' : 'yellow'}">${escapeHtml(t.status)}</span></summary><pre>${escapeHtml([inputText, outputText].filter(Boolean).join('\n---\n'))}</pre></details>`;
          })
          .join('');
        return `<div class="msg-bubble assistant"><div class="msg-role"><span class="msg-role-dot">A</span><span>Antigravity</span></div>${thoughtHtml}${planHtml}${toolsHtml}${renderMarkdown(m.text || (state.isPromptRunning ? '_正在思考..._' : ''))}</div>`;
      })
      .join('');
    listEl.scrollTop = listEl.scrollHeight;
  }

  const perms = state.pendingPermissions.filter(
    (p) => !state.activeSessionId || p.sessionId === state.activeSessionId
  );
  permEl.innerHTML = perms
    .map((p) => {
      const tc = p.params?.toolCall || {};
      const opts = p.params?.options || [];
      return `
        <div class="permission-card lg-glass stack">
          <div class="row" style="justify-content:space-between;">
            <strong>Agent 请求权限审批: ${escapeHtml(tc.title || tc.name || 'Tool Execution')}</strong>
            <span class="badge yellow">${escapeHtml(tc.kind || 'permission')}</span>
          </div>
          <pre class="mono" style="margin:0; font-size:12px; overflow:auto;">${escapeHtml(JSON.stringify(tc.rawInput || p.params, null, 2))}</pre>
          <div class="row gap-xs wrap">
            ${opts
              .map(
                (o) =>
                  `<button class="btn btn-sm ${o.kind?.includes('allow') ? 'btn-success' : 'btn-danger'}" data-perm-id="${escapeHtml(p.permissionId)}" data-opt-id="${escapeHtml(o.optionId)}">${escapeHtml(o.name)}</button>`
              )
              .join('')}
            <button class="btn btn-sm btn-ghost" data-perm-id="${escapeHtml(p.permissionId)}" data-cancel="1">取消</button>
          </div>
        </div>`;
    })
    .join('');

  permEl.querySelectorAll('button[data-perm-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api('/api/acp/permissions/respond', {
          method: 'POST',
          body: {
            permissionId: btn.dataset.permId,
            optionId: btn.dataset.optId || undefined,
            cancelled: btn.dataset.cancel === '1',
          },
        });
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
}

function updateAddDirButtonLabel() {
  const btn = document.getElementById('chat-add-dir-btn');
  if (!btn) return;
  const count = state.additionalDirectories?.length || 0;
  btn.textContent = count ? `+ 附加目录 (${count})` : '+ 附加目录';
}

function renderContextInfoDrawer() {
  const drawer = document.getElementById('context-info-drawer');
  if (!drawer || drawer.classList.contains('hidden')) return;

  const used = state.usage?.used || 0;
  const size = state.usage?.size || 0;
  const pctNum = size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0;
  const level = pctNum < 60 ? 'ok' : pctNum < 85 ? 'warn' : 'low';
  const userMsgs = state.messages.filter((m) => m.role === 'user').length;
  const astMsgs = state.messages.filter((m) => m.role === 'assistant').length;
  const toolCount = state.messages.reduce((acc, m) => acc + (m.tools?.length || 0), 0);
  const addDirs = state.additionalDirectories || [];

  drawer.innerHTML = `
    <div class="card-header" style="margin-bottom:8px;">
      <span class="card-title">当前会话上下文与环境详情</span>
      <div class="row gap-xs">
        <button id="ctx-compact-run-btn" class="btn btn-sm btn-primary" ${state.activeSessionId ? '' : 'disabled'}>压缩上下文 (/compact)</button>
        <button id="ctx-drawer-close-btn" class="btn btn-sm">关闭</button>
      </div>
    </div>
    ${
      size > 0
        ? `
      <div class="stack" style="gap:5px; margin-bottom:10px;">
        <div class="row" style="justify-content:space-between; font-size:12px;">
          <span>上下文窗口占用</span>
          <strong>${used.toLocaleString()} / ${size.toLocaleString()} tokens (${pctNum}%)</strong>
        </div>
        <div class="quota-track" style="height:6px;"><div class="quota-fill ${level}" style="width:${pctNum}%"></div></div>
      </div>`
        : '<div class="muted" style="margin-bottom:8px;">尚未收到本轮 Token 统计，发送消息或运行后将自动更新。</div>'
    }
    <div class="grid-2" style="gap:8px; font-size:12.5px;">
      <div><span class="muted">会话 ID：</span><span class="mono">${escapeHtml(state.activeSessionId || '未连接')}</span></div>
      <div><span class="muted">消息统计：</span><span>${userMsgs} 提问 · ${astMsgs} 回复 · ${toolCount} 工具调用</span></div>
      <div><span class="muted">自定义 Agent：</span><span class="mono">${escapeHtml(state.currentAgent || '默认')}</span></div>
      <div><span class="muted">模型 / 思考 / 模式：</span><span class="mono">${escapeHtml(state.currentModel || '-')} · ${escapeHtml(state.currentEffort)} · ${escapeHtml(state.currentMode)}</span></div>
      <div><span class="muted">主工作区：</span><span class="mono">${escapeHtml(state.workspace)}</span></div>
      <div><span class="muted">运行策略：</span><span>${state.acpStatus?.flags?.sandbox ? '沙箱已启用' : '标准环境'} · ${state.acpStatus?.flags?.dangerouslySkipPermissions ? '免审权限' : '审批确认'}</span></div>
    </div>
    <div class="row gap-xs wrap" style="margin-top:8px;">
      <span class="muted">附加目录 (--add-dir)：</span>
      ${
        addDirs.length
          ? addDirs.map((d) => `<span class="badge purple mono">${escapeHtml(d)}</span>`).join('')
          : '<span class="muted">无</span>'
      }
      <button id="ctx-open-add-dir-btn" class="link-btn">管理附加目录</button>
    </div>`;

  document.getElementById('ctx-drawer-close-btn')?.addEventListener('click', () => {
    drawer.classList.add('hidden');
  });
  document.getElementById('ctx-compact-run-btn')?.addEventListener('click', () => {
    drawer.classList.add('hidden');
    document.getElementById('chat-compact-btn')?.click();
  });
  document.getElementById('ctx-open-add-dir-btn')?.addEventListener('click', () => {
    drawer.classList.add('hidden');
    document.getElementById('chat-add-dir-btn')?.click();
  });
}

async function applyAdditionalDirectories(nextDirs) {
  const cleaned = [];
  const seen = new Set();
  for (const raw of nextDirs) {
    const val = String(raw || '').trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      cleaned.push(val);
    }
  }
  saveWebPrefs({ addDirs: cleaned });
  updateAddDirButtonLabel();

  if (!state.isPromptRunning) {
    try {
      const prevSessionId = state.activeSessionId;
      const status = await api('/api/acp/start', {
        method: 'POST',
        body: {
          sandbox: Boolean(state.acpStatus?.flags?.sandbox),
          dangerouslySkipPermissions: Boolean(state.acpStatus?.flags?.dangerouslySkipPermissions),
          agent: state.currentAgent,
          addDirs: cleaned,
        },
      });
      state.acpStatus = status;
      updateTopbar();
      if (prevSessionId) {
        await resumeSessionInChat(prevSessionId, { silent: true });
      }
      toast('附加目录已更新并应用到 ACP 引擎');
    } catch (err) {
      toast(`应用附加目录失败: ${err.message}`, true);
    }
  } else {
    api('/api/web-prefs', { method: 'PUT', body: { addDirs: cleaned } }).catch(() => {});
    toast('附加目录已保存，将在新建会话或空闲同步时应用');
  }
}

async function runCliSlash(cmdText) {
  state.messages.push({ role: 'user', text: cmdText });
  const ast = { role: 'assistant', text: `_正在执行 \`agy -p "${cmdText}"\` ..._`, thought: '', tools: [] };
  state.messages.push(ast);
  renderMessagesAndPermissions();
  try {
    const res = await api('/api/cli/run', {
      method: 'POST',
      body: {
        prompt: cmdText,
        cwd: state.workspace,
        model: state.currentModel || undefined,
        mode: ['accept-edits', 'auto', 'plan'].includes(state.currentMode) ? state.currentMode : undefined,
        effort: state.currentEffort || undefined,
        agent: state.currentAgent || undefined,
        addDirs: state.additionalDirectories || [],
        sandbox: Boolean(state.acpStatus?.flags?.sandbox),
      },
    });
    ast.text = res.stdout || res.stderr || '(无输出)';
  } catch (err) {
    ast.text = `执行出错: ${err.message}`;
  }
  renderMessagesAndPermissions();
}

export function renderChatView(container) {
  container.innerHTML = `
    <div class="chat-layout">
      <div class="chat-toolbar">
        <div class="row gap-xs wrap">
          <button id="chat-new-btn" class="btn btn-sm">新建会话</button>
          <button id="chat-load-list-btn" class="btn btn-sm">历史会话</button>
          <button id="chat-add-dir-btn" class="btn btn-sm" title="为当前对话附加额外工作目录 (--add-dir)">+ 附加目录${state.additionalDirectories.length ? ` (${state.additionalDirectories.length})` : ''}</button>
          <button id="chat-sync-btn" class="btn btn-sm" title="从本地 Brain Transcript 同步当前 CLI 最新对话进展">同步会话</button>
          <button id="chat-compact-btn" class="btn btn-sm" title="总结历史以压缩释放上下文窗口 (/compact)">压缩上下文</button>
          <button id="chat-cancel-btn" class="btn btn-sm btn-danger" ${state.isPromptRunning ? '' : 'disabled'}>停止</button>
          <button id="chat-clear-btn" class="btn btn-sm btn-ghost">清屏</button>
        </div>
        <div class="row gap-sm wrap">
          <button type="button" class="badge" id="chat-usage-badge" style="cursor:pointer;" title="点击查看当前会话上下文窗口与环境详情">上下文 --</button>
          <label class="row gap-xs muted" style="cursor:pointer;">
            <input type="checkbox" id="acp-sandbox-chk" ${(state.acpStatus?.flags ? state.acpStatus.flags.sandbox : state.preferredSandbox) ? 'checked' : ''} /> 沙箱
          </label>
          <label class="row gap-xs muted" style="cursor:pointer;">
            <input type="checkbox" id="acp-skip-perm-chk" ${(state.acpStatus?.flags ? state.acpStatus.flags.dangerouslySkipPermissions : state.preferredSkipPermissions) ? 'checked' : ''} /> 免审权限
          </label>
        </div>
      </div>

      <div id="session-picker-drawer" class="card hidden"></div>
      <div id="add-dir-drawer" class="card hidden"></div>
      <div id="context-info-drawer" class="card hidden"></div>
      <div id="chat-messages" class="chat-messages"></div>
      <div id="chat-permissions" class="stack"></div>
      <div id="chat-queue-bar" class="stack hidden"></div>

      <div class="chat-composer lg-glass" data-variant="regular">
        <div id="autocomplete-menu" class="autocomplete-menu lg-glass hidden" data-glass-layer="top"></div>
        <div id="attachments-row" class="row gap-xs wrap"></div>
        <textarea id="chat-input" placeholder="发消息给 Antigravity... 运行中发送会自动排队或点「打断并发送」 (Enter 发送，Shift+Enter 换行)"></textarea>
        <div class="row" style="justify-content:space-between;">
          <div class="row gap-xs">
            <label class="btn btn-sm btn-ghost" style="cursor:pointer;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
              图片
              <input id="chat-image-input" type="file" accept="image/*" multiple class="hidden" />
            </label>
            <button id="chat-slash-btn" class="btn btn-sm btn-ghost">/ 指令</button>
            <button id="chat-at-btn" class="btn btn-sm btn-ghost">@ 文件</button>
          </div>
          <div class="row gap-xs">
            <button id="chat-interrupt-send-btn" class="btn btn-sm btn-danger hidden" title="中断当前回复并立即发送">打断并发送</button>
            <button id="chat-send-btn" class="btn btn-primary send-pill-btn lg-glass" data-interactive>
              发送
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
            </button>
          </div>
        </div>
      </div>
    </div>`;

  renderMessagesAndPermissions();
  renderQueueBar();
  renderAttachments();
  syncToolbarCheckboxes();

  const inputEl = document.getElementById('chat-input');
  const menuEl = document.getElementById('autocomplete-menu');

  function renderAttachments() {
    const row = document.getElementById('attachments-row');
    if (!row) return;
    const chips = [
      ...attachedContextPaths.map(
        (p, idx) => `<span class="badge purple">@${escapeHtml(p)} <a href="#" data-rm-file="${idx}" style="color:inherit;text-decoration:none;">×</a></span>`
      ),
      ...attachedImages.map(
        (img, idx) => `<span class="badge green">[图片] ${escapeHtml(img.name)} <a href="#" data-rm-img="${idx}" style="color:inherit;text-decoration:none;">×</a></span>`
      ),
    ];
    row.innerHTML = chips.join('');
    row.querySelectorAll('[data-rm-file]').forEach((a) =>
      a.addEventListener('click', (e) => {
        e.preventDefault();
        attachedContextPaths.splice(Number(a.dataset.rmFile), 1);
        renderAttachments();
      })
    );
    row.querySelectorAll('[data-rm-img]').forEach((a) =>
      a.addEventListener('click', (e) => {
        e.preventDefault();
        attachedImages.splice(Number(a.dataset.rmImg), 1);
        renderAttachments();
      })
    );
  }

  async function sendCurrentPrompt(busyModeOverride = null) {
    const text = inputEl.value.trim();
    if (!text && attachedImages.length === 0) return;

    // Direct CLI slash commands like /usage, /credits, /changelog
    const firstWord = text.split(/\s+/)[0];
    const directCmd = CLI_SLASH_COMMANDS.find((c) => `/${c.name}` === firstWord);
    if (directCmd && attachedImages.length === 0) {
      inputEl.value = '';
      menuEl.classList.add('hidden');
      await runCliSlash(text);
      return;
    }

    if (!state.activeSessionId) {
      await createNewSession();
      if (!state.activeSessionId) return;
    }

    const wasRunning = Boolean(state.isPromptRunning);
    const hasPendingPerm = state.pendingPermissions.some(
      (p) => p.sessionId === state.activeSessionId
    );
    // If a previous turn already streamed output and has stalled with zero activity/permissions for >4s,
    // automatically interrupt the stale RPC instead of getting stuck behind it.
    const effectiveBusyMode =
      busyModeOverride ||
      (wasRunning && receivedStreamChunks && !hasPendingPerm && Date.now() - lastSseChunkAt > 4000
        ? 'interrupt'
        : null);

    state.messages.push({ role: 'user', text });
    if (!wasRunning || effectiveBusyMode === 'interrupt') {
      activeStreamMsg = null;
      receivedStreamChunks = false;
      lastSseChunkAt = Date.now();
    }
    state.isPromptRunning = true;
    inputEl.value = '';
    menuEl.classList.add('hidden');

    const imgsToSend = [...attachedImages];
    const filesToSend = [...attachedContextPaths];
    attachedImages = [];
    attachedContextPaths = [];
    renderAttachments();
    updatePromptControls();
    renderMessagesAndPermissions();

    try {
      const payloadBody = {
        sessionId: state.activeSessionId,
        cwd: state.workspace,
        text,
        images: imgsToSend.map(({ data, mimeType }) => ({ data, mimeType })),
        contextPaths: filesToSend,
        async: true,
      };
      if (effectiveBusyMode) {
        payloadBody.busyMode = effectiveBusyMode;
      }
      const res = await api('/api/acp/prompt', {
        method: 'POST',
        body: payloadBody,
      });
      if (res?.queued) {
        queuedPrompts = res.queue || queuedPrompts;
        renderQueueBar();
        toast('当前会话运行中，消息已加入发送队列');
      }
    } catch (err) {
      state.isPromptRunning = wasRunning;
      toast(`执行出错: ${err.message}`, true);
      ensureAssistantMsg().text += `\n\n> Error: ${err.message}`;
      if (!wasRunning) activeStreamMsg = null;
      updatePromptControls();
      renderMessagesAndPermissions();
    }
  }

  async function updateAutocomplete() {
    const val = inputEl.value;
    if (val.startsWith('/') && !val.includes('\n')) {
      const q = val.slice(1).toLowerCase();
      const allCmds = [...state.availableCommands, ...CLI_SLASH_COMMANDS];
      const matches = allCmds.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 14);
      if (matches.length === 0) {
        menuEl.classList.add('hidden');
        return;
      }
      menuEl.innerHTML = matches
        .map(
          (c) =>
            `<div class="autocomplete-item" data-cmd="/${escapeHtml(c.name)}"><strong>/${escapeHtml(c.name)}</strong><span class="muted">${escapeHtml(c.description || '')}</span></div>`
        )
        .join('');
      menuEl.classList.remove('hidden');
      menuEl.querySelectorAll('[data-cmd]').forEach((item) => {
        item.addEventListener('click', () => {
          inputEl.value = `${item.dataset.cmd} `;
          menuEl.classList.add('hidden');
          inputEl.focus();
        });
      });
      return;
    }

    const atMatch = val.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      const q = atMatch[1];
      try {
        const res = await api(`/api/workspace/search?workspace=${encodeURIComponent(state.workspace)}&q=${encodeURIComponent(q)}`);
        const files = (res.files || []).slice(0, 12);
        if (files.length === 0) {
          menuEl.classList.add('hidden');
          return;
        }
        menuEl.innerHTML = files
          .map(
            (f) =>
              `<div class="autocomplete-item" data-file="${escapeHtml(f)}"><span class="mono">${escapeHtml(f)}</span><span class="muted">附加到上下文</span></div>`
          )
          .join('');
        menuEl.classList.remove('hidden');
        menuEl.querySelectorAll('[data-file]').forEach((item) => {
          item.addEventListener('click', () => {
            const rel = item.dataset.file;
            if (!attachedContextPaths.includes(rel)) attachedContextPaths.push(rel);
            inputEl.value = val.replace(/@([^\s]*)$/, `@${rel} `);
            menuEl.classList.add('hidden');
            renderAttachments();
            inputEl.focus();
          });
        });
      } catch {}
      return;
    }

    menuEl.classList.add('hidden');
  }

  const isInputComposing = attachImeTracker(inputEl);
  inputEl.addEventListener('input', updateAutocomplete);
  inputEl.addEventListener('keydown', (e) => {
    if (isInputComposing(e)) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendCurrentPrompt();
    } else if (e.key === 'Escape') {
      menuEl.classList.add('hidden');
    }
  });

  document.getElementById('chat-send-btn').addEventListener('click', () => sendCurrentPrompt());
  document.getElementById('chat-interrupt-send-btn')?.addEventListener('click', () => sendCurrentPrompt('interrupt'));
  document.getElementById('chat-new-btn').addEventListener('click', createNewSession);
  document.getElementById('chat-sync-btn').addEventListener('click', () => syncActiveTranscript({ silent: false }));
  document.getElementById('chat-clear-btn').addEventListener('click', () => {
    state.messages = [];
    renderMessagesAndPermissions();
  });

  document.getElementById('chat-cancel-btn').addEventListener('click', async () => {
    if (!state.activeSessionId) return;
    await api('/api/acp/cancel', { method: 'POST', body: { sessionId: state.activeSessionId } }).catch((err) =>
      toast(err.message, true)
    );
  });

  document.getElementById('chat-slash-btn').addEventListener('click', () => {
    inputEl.value = '/';
    inputEl.focus();
    updateAutocomplete();
  });

  document.getElementById('chat-at-btn').addEventListener('click', () => {
    inputEl.value = `${inputEl.value}${inputEl.value && !inputEl.value.endsWith(' ') ? ' ' : ''}@`;
    inputEl.focus();
    updateAutocomplete();
  });

  document.getElementById('chat-image-input').addEventListener('change', async (e) => {
    for (const file of e.target.files || []) {
      const dataUrl = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.split(',')[1] || '';
      if (base64) {
        attachedImages.push({ name: file.name, mimeType: file.type || 'image/png', data: base64 });
      }
    }
    renderAttachments();
    e.target.value = '';
  });

  const skipPermChk = document.getElementById('acp-skip-perm-chk');
  const sandboxChk = document.getElementById('acp-sandbox-chk');

  skipPermChk.addEventListener('change', async () => {
    const dangerouslySkipPermissions = skipPermChk.checked;
    try {
      const status = await api('/api/acp/start', {
        method: 'POST',
        body: {
          dangerouslySkipPermissions,
          agent: state.currentAgent,
          addDirs: state.additionalDirectories,
        },
      });
      state.acpStatus = status;
      saveWebPrefs({ dangerouslySkipPermissions });
      updateTopbar();
      if (dangerouslySkipPermissions) {
        const extra = status.autoApproved ? `，已自动放行 ${status.autoApproved} 项待审操作` : '';
        toast(`已开启免审权限（当前会话不受影响${extra}）`);
      } else {
        toast('已关闭免审权限（后续操作将弹窗确认）');
      }
    } catch (err) {
      syncToolbarCheckboxes();
      toast(err.message, true);
    }
  });

  sandboxChk.addEventListener('change', async () => {
    const sandbox = sandboxChk.checked;
    if (state.isPromptRunning) {
      const ok = confirm('切换沙箱模式需要重启 ACP 引擎并中断当前正在进行的回复，确定切换吗？');
      if (!ok) {
        sandboxChk.checked = !sandbox;
        return;
      }
    }
    const prevSessionId = state.activeSessionId;
    try {
      const status = await api('/api/acp/start', {
        method: 'POST',
        body: {
          sandbox,
          dangerouslySkipPermissions: skipPermChk.checked,
          agent: state.currentAgent,
          addDirs: state.additionalDirectories,
        },
      });
      state.acpStatus = status;
      saveWebPrefs({ sandbox, dangerouslySkipPermissions: skipPermChk.checked });
      state.isPromptRunning = false;
      updateTopbar();
      updatePromptControls();
      if (prevSessionId) {
        toast(`已${sandbox ? '开启' : '关闭'}沙箱模式，正在自动恢复当前会话...`);
        await resumeSessionInChat(prevSessionId, { silent: true });
        toast(`已应用沙箱设置并保持当前会话 ${prevSessionId.slice(0, 8)}`);
      } else {
        toast(`已${sandbox ? '开启' : '关闭'}沙箱模式`);
      }
    } catch (err) {
      syncToolbarCheckboxes();
      toast(err.message, true);
    }
  });

  document.getElementById('chat-compact-btn')?.addEventListener('click', async () => {
    if (!state.activeSessionId) {
      toast('请先新建或打开一个会话', true);
      return;
    }
    inputEl.value = '/compact';
    await sendCurrentPrompt();
  });

  document.getElementById('chat-usage-badge')?.addEventListener('click', () => {
    const ctxDrawer = document.getElementById('context-info-drawer');
    document.getElementById('session-picker-drawer')?.classList.add('hidden');
    document.getElementById('add-dir-drawer')?.classList.add('hidden');
    if (!ctxDrawer) return;
    const willOpen = ctxDrawer.classList.contains('hidden');
    ctxDrawer.classList.toggle('hidden', !willOpen);
    if (willOpen) renderContextInfoDrawer();
  });

  document.getElementById('chat-add-dir-btn')?.addEventListener('click', () => {
    const drawer = document.getElementById('add-dir-drawer');
    document.getElementById('session-picker-drawer')?.classList.add('hidden');
    document.getElementById('context-info-drawer')?.classList.add('hidden');
    if (!drawer) return;
    if (!drawer.classList.contains('hidden')) {
      drawer.classList.add('hidden');
      return;
    }
    drawer.classList.remove('hidden');

    const renderAddDirDrawer = () => {
      const dirs = state.additionalDirectories || [];
      const wsOptions = (state.workspaces || []).filter((w) => w.path !== state.workspace);
      drawer.innerHTML = `
        <div class="card-header" style="margin-bottom:8px;">
          <span class="card-title">附加工作目录 (--add-dir)</span>
          <button class="btn btn-sm" id="add-dir-close-btn">关闭</button>
        </div>
        <div class="muted" style="margin-bottom:8px;">允许当前会话同时读取或操作主工作区以外的目录（等价于 CLI <code>--add-dir</code>）。</div>
        <div class="row gap-xs wrap" id="add-dir-chips" style="margin-bottom:8px;">
          ${
            dirs.length
              ? dirs
                  .map(
                    (d, idx) =>
                      `<span class="badge purple mono">${escapeHtml(d)} <a href="#" data-rm-adddir="${idx}" style="color:inherit;text-decoration:none;font-weight:700;">×</a></span>`
                  )
                  .join('')
              : '<span class="muted">当前未附加任何额外目录</span>'
          }
        </div>
        <div class="row gap-xs wrap">
          <input id="add-dir-input" type="text" placeholder="/path/to/another/repo" style="flex:1; min-width:220px;" />
          ${
            wsOptions.length
              ? `<select id="add-dir-preset" style="max-width:220px;"><option value="">从已有工作区选择...</option>${wsOptions
                  .map((w) => `<option value="${escapeHtml(w.path)}">${escapeHtml(w.name)} (${escapeHtml(w.path)})</option>`)
                  .join('')}</select>`
              : ''
          }
          <button type="button" id="add-dir-browse-btn" class="btn btn-sm">浏览目录</button>
          <button type="button" id="add-dir-submit-btn" class="btn btn-sm btn-primary">添加</button>
        </div>
        <div id="add-dir-browser" class="stack hidden" style="margin-top:8px; max-height:190px; overflow-y:auto;"></div>`;

      document.getElementById('add-dir-close-btn')?.addEventListener('click', () => {
        drawer.classList.add('hidden');
      });

      drawer.querySelectorAll('[data-rm-adddir]').forEach((a) =>
        a.addEventListener('click', async (e) => {
          e.preventDefault();
          const next = [...(state.additionalDirectories || [])];
          next.splice(Number(a.dataset.rmAdddir), 1);
          await applyAdditionalDirectories(next);
          renderAddDirDrawer();
        })
      );

      document.getElementById('add-dir-preset')?.addEventListener('change', (e) => {
        if (e.target.value) {
          document.getElementById('add-dir-input').value = e.target.value;
        }
      });

      document.getElementById('add-dir-submit-btn')?.addEventListener('click', async () => {
        const val = document.getElementById('add-dir-input')?.value.trim();
        if (!val) return;
        await applyAdditionalDirectories([...(state.additionalDirectories || []), val]);
        renderAddDirDrawer();
      });

      const loadBrowser = async (targetPath) => {
        const box = document.getElementById('add-dir-browser');
        if (!box) return;
        box.classList.remove('hidden');
        box.innerHTML = '<div class="muted">读取目录中...</div>';
        try {
          const data = await api(
            `/api/workspaces/browse?path=${encodeURIComponent(targetPath || state.workspace)}`
          );
          box.innerHTML = `
            <div class="row" style="justify-content:space-between;">
              <span class="mono" style="font-size:12px;">${escapeHtml(data.path)}</span>
              <div class="row gap-xs">
                ${data.parent ? `<button type="button" class="btn btn-sm" id="add-dir-br-up">.. 上级</button>` : ''}
                <button type="button" class="btn btn-sm btn-primary" id="add-dir-br-pick">选择当前目录</button>
              </div>
            </div>
            <div class="stack" style="gap:4px;">
              ${(data.dirs || [])
                .map(
                  (d) =>
                    `<div class="list-item" data-br-path="${escapeHtml(d.path)}" style="padding:6px 10px;"><span class="mono">${escapeHtml(d.name)}/</span></div>`
                )
                .join('')}
            </div>`;
          document.getElementById('add-dir-br-up')?.addEventListener('click', () => loadBrowser(data.parent));
          document.getElementById('add-dir-br-pick')?.addEventListener('click', async () => {
            await applyAdditionalDirectories([...(state.additionalDirectories || []), data.path]);
            renderAddDirDrawer();
          });
          box.querySelectorAll('[data-br-path]').forEach((item) =>
            item.addEventListener('click', () => loadBrowser(item.dataset.brPath))
          );
        } catch (err) {
          box.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
        }
      };

      document.getElementById('add-dir-browse-btn')?.addEventListener('click', () => {
        const cur = document.getElementById('add-dir-input')?.value.trim() || state.workspace;
        loadBrowser(cur);
      });
    };

    renderAddDirDrawer();
  });

  document.getElementById('chat-load-list-btn').addEventListener('click', async () => {
    document.getElementById('add-dir-drawer')?.classList.add('hidden');
    document.getElementById('context-info-drawer')?.classList.add('hidden');
    const drawer = document.getElementById('session-picker-drawer');
    if (!drawer.classList.contains('hidden')) {
      drawer.classList.add('hidden');
      return;
    }
    drawer.classList.remove('hidden');

    const renderSessionPicker = (sessions) => {
      drawer.innerHTML = `
        <div class="card-header"><span class="card-title">ACP 可恢复会话 (${sessions.length})</span><button class="btn btn-sm" id="close-drawer-btn">关闭</button></div>
        <div class="stack" style="max-height:280px; overflow-y:auto;">${
          sessions.length
            ? sessions
                .map(
                  (s) =>
                    `<div class="list-item ${s.sessionId === state.activeSessionId ? 'active' : ''}" data-sid="${escapeHtml(s.sessionId)}" data-cwd="${escapeHtml(s.cwd || '')}"><strong>${escapeHtml(s.title || s.sessionId)}</strong><span class="muted">${escapeHtml(s.cwd || '')} · ${escapeHtml(s.updatedAt || '')}</span></div>`
                )
                .join('')
            : '<div class="muted">暂无历史会话</div>'
        }</div>`;
      document.getElementById('close-drawer-btn').addEventListener('click', () => drawer.classList.add('hidden'));
      drawer.querySelectorAll('[data-sid]').forEach((el) =>
        el.addEventListener('click', () => {
          drawer.classList.add('hidden');
          resumeSessionInChat(el.dataset.sid, { cwd: el.dataset.cwd || state.workspace });
        })
      );
    };

    if (cachedSessionList) {
      renderSessionPicker(cachedSessionList);
    } else {
      drawer.innerHTML = '<div class="muted">加载中...</div>';
    }
    try {
      const res = await api('/api/acp/sessions');
      const sessions = (res.sessions || []).sort((a, b) =>
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      );
      cachedSessionList = sessions;
      if (!drawer.classList.contains('hidden')) {
        renderSessionPicker(sessions);
      }
    } catch (err) {
      if (!cachedSessionList) {
        drawer.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
      }
    }
  });
}
