import { initGlisse } from '/lib/glisse.js';
import {
  activateAccount,
  adoptServerWebPrefs,
  api,
  applySessionConfigOptions,
  clearSavedSession,
  hideAuthGate,
  isQuotaStale,
  loadAccounts,
  loadQuota,
  loadWorkspaces,
  registerViewRenderer,
  renderSidebarSwitchers,
  saveSession,
  saveWebPrefs,
  showAuthGate,
  state,
  switchView,
  switchWorkspace,
  syncToolbarCheckboxes,
  toast,
  updateTopbar,
} from '/lib/store.js';
import {
  createNewSession,
  preloadTranscriptSession,
  renderChatView,
  resumeSessionInChat,
} from '/views/chat.js';
import { renderAccountsView } from '/views/accounts.js';
import { renderConversationsView } from '/views/conversations.js';
import { renderExtensionsView } from '/views/extensions.js';
import { renderSettingsView } from '/views/settings.js';
import { renderSystemView } from '/views/system.js';
import { renderTerminalView } from '/views/terminal.js';
import { renderWorkspaceView } from '/views/workspace.js';

// Capture ?token= from URL in memory for one-time exchange and clean URL bar
const urlParams = new URLSearchParams(window.location.search);
let pendingUrlToken = '';
if (urlParams.has('token')) {
  pendingUrlToken = (urlParams.get('token') || '').trim();
  urlParams.delete('token');
  const nextSearch = urlParams.toString();
  history.replaceState(null, '', window.location.pathname + (nextSearch ? `?${nextSearch}` : ''));
}

export function renderActiveView() {
  const container = document.getElementById('view-container');
  const handlers = {
    chat: renderChatView,
    conversations: renderConversationsView,
    accounts: renderAccountsView,
    extensions: renderExtensionsView,
    settings: renderSettingsView,
    workspace: renderWorkspaceView,
    terminal: renderTerminalView,
    system: renderSystemView,
  };
  const fn = handlers[state.activeView] || renderChatView;
  fn(container);
}

registerViewRenderer(renderActiveView);

let sseHasConnectedOnce = false;
let sseReconnectTimer = null;

function disconnectSse() {
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (state.sse) {
    try {
      state.sse.close();
    } catch {}
    state.sse = null;
  }
}

function connectSse() {
  if (!state.authenticated) return;
  disconnectSse();
  if (state.authExpiresAt && Date.now() >= state.authExpiresAt) {
    clearSavedSession();
  }
  const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  const es = new EventSource(`/api/events${tokenParam}`, { withCredentials: true });
  state.sse = es;

  es.onopen = () => {
    if (sseHasConnectedOnce) {
      for (const listener of state.sseListeners) {
        listener({ type: 'sse_reconnected' });
      }
    }
    sseHasConnectedOnce = true;
  };

  es.onerror = () => {
    if (!state.authenticated) {
      disconnectSse();
      return;
    }
    if (es.readyState === EventSource.CLOSED && !sseReconnectTimer) {
      sseReconnectTimer = setTimeout(() => {
        sseReconnectTimer = null;
        if (state.authenticated) connectSse();
      }, 2000);
    }
  };

  es.onmessage = (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (payload.type === 'hello' || payload.type === 'acp_ready') {
        state.acpStatus = payload.status;
        updateTopbar();
      } else if (payload.type === 'acp_exit') {
        state.acpStatus = payload.status || {
          ...(state.acpStatus || {}),
          running: false,
          initialized: false,
        };
        updateTopbar();
      } else if (payload.type === 'web_prefs_updated') {
        if (payload.prefs) {
          adoptServerWebPrefs(payload.prefs);
          updateTopbar();
        }
      } else if (payload.type === 'permission_request') {
        if (!state.pendingPermissions.some((p) => p.permissionId === payload.permissionId)) {
          state.pendingPermissions.push(payload);
          toast('Agent 请求操作权限审批');
        }
      } else if (payload.type === 'permission_resolved') {
        state.pendingPermissions = state.pendingPermissions.filter(
          (p) => p.permissionId !== payload.permissionId
        );
      } else if (payload.type === 'account_switched') {
        loadAccounts();
        loadQuota();
      } else if (payload.type === 'workspaces_updated') {
        loadWorkspaces();
      }
      for (const listener of state.sseListeners) {
        listener(payload);
      }
    } catch {}
  };
}

async function syncWebPrefsFromServer() {
  try {
    const serverPrefs = await api('/api/web-prefs');
    if (serverPrefs && serverPrefs.updatedAt > 0) {
      adoptServerWebPrefs(serverPrefs);
      updateTopbar();
      return serverPrefs;
    }
    const hasClientPrefs = Boolean(
      state.preferredModel ||
        state.preferredEffort ||
        state.preferredMode ||
        state.currentAgent ||
        (state.additionalDirectories && state.additionalDirectories.length > 0) ||
        state.preferredSandbox === true ||
        state.preferredSkipPermissions === true
    );
    if (hasClientPrefs) {
      await api('/api/web-prefs', {
        method: 'PUT',
        body: {
          sandbox: Boolean(state.preferredSandbox),
          dangerouslySkipPermissions: Boolean(state.preferredSkipPermissions),
          agent: state.currentAgent || '',
          addDirs: state.additionalDirectories || [],
          model: state.preferredModel || '',
          effort: state.preferredEffort || '',
          mode: state.preferredMode || '',
        },
      }).catch(() => {});
    }
    return serverPrefs;
  } catch {
    return null;
  }
}

async function ensureInitialAcpReady() {
  try {
    const savedId = state.activeSessionId;
    const cwd = state.workspace;

    // 1. Immediately discover & render current CLI conversation from local storage/Brain
    //    so the user sees ongoing CLI history right away without waiting on ACP cold start.
    let preferredConvId = savedId;
    try {
      const convList = await api('/api/conversations');
      if (!preferredConvId && convList.currentConversationId) {
        preferredConvId = convList.currentConversationId;
      } else if (
        convList.currentConversationId &&
        convList.conversations?.some(
          (c) => c.id === convList.currentConversationId && c.runState === 'RUN_STATE_RUNNING'
        )
      ) {
        // Always prioritize an actively running CLI conversation on initial page open
        preferredConvId = convList.currentConversationId;
      }
      if (preferredConvId && state.workspace === cwd) {
        await preloadTranscriptSession(preferredConvId);
      }
    } catch {}

    // 2. Ensure ACP honors saved sandbox / skip-permissions / agent / addDirs flags
    const curFlags = state.acpStatus?.flags || {};
    const desiredSandbox =
      state.preferredSandbox !== null ? Boolean(state.preferredSandbox) : Boolean(curFlags.sandbox);
    const desiredSkip =
      state.preferredSkipPermissions !== null
        ? Boolean(state.preferredSkipPermissions)
        : Boolean(curFlags.dangerouslySkipPermissions);
    const desiredAgent = state.currentAgent || '';
    const desiredAddDirs = state.additionalDirectories || [];
    const curAddDirs = Array.isArray(curFlags.addDirs) ? curFlags.addDirs : [];
    const dirsDiffer =
      desiredAddDirs.length !== curAddDirs.length ||
      desiredAddDirs.some((d, idx) => d !== curAddDirs[idx]);
    const flagsDiffer =
      !state.acpStatus?.running ||
      desiredSandbox !== Boolean(curFlags.sandbox) ||
      desiredSkip !== Boolean(curFlags.dangerouslySkipPermissions) ||
      desiredAgent !== String(curFlags.agent || '') ||
      dirsDiffer;
    if (flagsDiffer) {
      const startedStatus = await api('/api/acp/start', {
        method: 'POST',
        body: {
          sandbox: desiredSandbox,
          dangerouslySkipPermissions: desiredSkip,
          agent: desiredAgent,
          addDirs: desiredAddDirs,
        },
      }).catch(() => null);
      if (startedStatus) {
        state.acpStatus = startedStatus;
        updateTopbar();
      }
    }
    const { sessions = [] } = await api(`/api/acp/sessions?cwd=${encodeURIComponent(cwd)}`);
    const status = await api('/api/acp/status').catch(() => null);
    if (status) {
      state.acpStatus = status;
      updateTopbar();
    }

    if (state.workspace !== cwd) return;
    const ordered = sessions
      .filter((session) => session.sessionId)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const target =
      ordered.find((session) => session.sessionId === preferredConvId) ||
      ordered.find((session) => session.sessionId === savedId) ||
      ordered[0];

    if (target) {
      await resumeSessionInChat(target.sessionId, { silent: true, cwd: target.cwd || cwd });
    } else if (preferredConvId) {
      // Try loading preferredConvId directly; if not in ACP yet, keep preloaded transcript visible
      await resumeSessionInChat(preferredConvId, { silent: true, cwd }).catch(() => {});
    } else {
      await createNewSession({ silent: true });
    }
  } catch (err) {
    toast(`ACP 自动初始化失败: ${err.message}`, true);
  }
}

async function bootstrap() {
  renderSidebarSwitchers();

  if (pendingUrlToken) {
    const rawToken = pendingUrlToken;
    pendingUrlToken = '';
    try {
      const loginRes = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: rawToken }),
        credentials: 'same-origin',
      });
      if (loginRes.ok) {
        const data = await loginRes.json().catch(() => ({}));
        if (data.sessionToken && data.expiresAt) {
          saveSession(data.sessionToken, data.expiresAt);
        }
      }
    } catch {}
  }

  if (state.authExpiresAt && Date.now() >= state.authExpiresAt) {
    clearSavedSession();
  }

  const health = await fetch('/api/health', {
    headers: state.token ? { 'x-agy-token': state.token } : {},
    credentials: 'same-origin',
  }).then((r) => r.json());

  if (health.defaultWorkspace && !localStorage.getItem('agy_workspace')) {
    state.workspace = health.defaultWorkspace;
    renderSidebarSwitchers();
  }

  if (health.authRequired && !health.authenticated) {
    state.authenticated = false;
    disconnectSse();
    clearSavedSession();
    showAuthGate();
    return;
  }

  if (health.authExpiresAt && !state.authExpiresAt) {
    state.authExpiresAt = health.authExpiresAt;
  }

  state.authenticated = true;
  hideAuthGate();
  state.acpStatus = health.acp;
  updateTopbar();
  connectSse();
  renderActiveView();

  // Load metadata, accounts, workspaces, remaining quota, and auto-initialize ACP + session in background
  Promise.all([
    api('/api/system/info').then((info) => {
      document.getElementById('cli-version-badge').textContent = `CLI ${info.version || ''}`;
    }),
    api('/api/system/models').then((res) => {
      state.models = res.models || [];
      if (!state.currentModel && !state.preferredModel && state.models.length) {
        state.currentModel = state.models[0].id;
      }
      updateTopbar();
    }),
    api('/api/system/agents').then((res) => {
      state.agents = res.agents || [];
      updateTopbar();
    }),
    loadAccounts(),
    loadWorkspaces(),
    loadQuota(),
    syncWebPrefsFromServer().then(() => ensureInitialAcpReady()),
  ]).catch(() => {});

  if (!window.__agyQuotaInterval) {
    window.__agyQuotaInterval = setInterval(() => {
      if (!state.authenticated || document.hidden) return;
      loadQuota();
    }, 15 * 60_000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.authenticated && isQuotaStale(10 * 60_000)) {
        loadQuota();
      }
    });
  }
}

document.getElementById('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const tokenInput = document.getElementById('auth-token-input');
  const input = tokenInput.value.trim();
  try {
    const res = await api('/api/auth/login', { method: 'POST', body: { token: input } });
    if (res.sessionToken && res.expiresAt) {
      saveSession(res.sessionToken, res.expiresAt);
    } else {
      clearSavedSession();
    }
    tokenInput.value = '';
    hideAuthGate();
    toast('解锁成功，30 天内免重复输入 Token');
    await bootstrap();
  } catch (err) {
    showAuthGate(err.message);
  }
});

document.getElementById('nav-list').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-item');
  if (btn?.dataset.view) switchView(btn.dataset.view);
});

document.getElementById('mobile-menu-btn').addEventListener('click', () => {
  const open = document.querySelector('.sidebar').classList.toggle('open');
  document.getElementById('sidebar-backdrop')?.classList.toggle('open', open);
});

document.getElementById('sidebar-backdrop')?.addEventListener('click', () => {
  document.querySelector('.sidebar')?.classList.remove('open');
  document.getElementById('sidebar-backdrop')?.classList.remove('open');
});

document.getElementById('sidebar-account-select')?.addEventListener('change', async (e) => {
  const id = e.target.value;
  if (!id || id === state.activeAccountId) return;
  try {
    await activateAccount(id);
  } catch (err) {
    toast(`切换账号失败: ${err.message}`, true);
    renderSidebarSwitchers();
  }
});

document.getElementById('sidebar-workspace-select')?.addEventListener('change', async (e) => {
  const val = e.target.value;
  if (!val) return;
  await switchWorkspace(val);
});

document.getElementById('manage-accounts-btn')?.addEventListener('click', () => {
  state.accountsTab = 'accounts';
  switchView('accounts');
});

document.getElementById('manage-workspaces-btn')?.addEventListener('click', () => {
  state.accountsTab = 'workspaces';
  switchView('accounts');
});

const savedTheme = localStorage.getItem('agy_theme_v2') || 'light';
document.documentElement.dataset.theme = savedTheme;

document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
  const html = document.documentElement;
  const next = html.dataset.theme === 'dark' ? 'light' : 'dark';
  html.dataset.theme = next;
  localStorage.setItem('agy_theme_v2', next);
});

document.getElementById('logout-web-btn').addEventListener('click', async () => {
  state.authenticated = false;
  disconnectSse();
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  clearSavedSession();
  showAuthGate('已锁定控制台，请重新输入 Token');
});

document.getElementById('top-agent-select')?.addEventListener('change', async (e) => {
  const nextAgent = e.target.value;
  const prevAgent = state.currentAgent;
  if (state.isPromptRunning) {
    const ok = confirm('切换自定义 Agent 需要重启 ACP 引擎并开启新会话，将中断当前进行中的回复，确定切换吗？');
    if (!ok) {
      e.target.value = prevAgent;
      return;
    }
  }
  state.currentAgent = nextAgent;
  saveWebPrefs({ agent: nextAgent });
  try {
    const status = await api('/api/acp/start', {
      method: 'POST',
      body: {
        sandbox: Boolean(state.acpStatus?.flags?.sandbox),
        dangerouslySkipPermissions: Boolean(state.acpStatus?.flags?.dangerouslySkipPermissions),
        agent: nextAgent,
        addDirs: state.additionalDirectories,
      },
    });
    state.acpStatus = status;
    state.isPromptRunning = false;
    switchView('chat');
    await createNewSession({ silent: true });
    updateTopbar();
    toast(nextAgent ? `已切换至 Agent: ${nextAgent} 并开启新会话` : '已切回默认 Agent 并开启新会话');
  } catch (err) {
    state.currentAgent = prevAgent;
    saveWebPrefs({ agent: prevAgent });
    updateTopbar();
    toast(`切换 Agent 失败: ${err.message}`, true);
  }
});

document.getElementById('top-model-select').addEventListener('change', async (e) => {
  const prevModel = state.currentModel;
  state.currentModel = e.target.value;
  if (state.activeSessionId) {
    try {
      const res = await api('/api/acp/sessions/config', {
        method: 'POST',
        body: { sessionId: state.activeSessionId, configId: 'model', value: state.currentModel },
      });
      applySessionConfigOptions(res);
      saveWebPrefs({ model: state.currentModel });
      updateTopbar();
      toast(`模型已切换: ${state.currentModel}`);
    } catch (err) {
      state.currentModel = prevModel;
      updateTopbar();
      toast(err.message, true);
    }
  } else {
    saveWebPrefs({ model: state.currentModel });
    api('/api/web-prefs', { method: 'PUT', body: { model: state.currentModel } }).catch(() => {});
    updateTopbar();
  }
});

document.getElementById('top-effort-select').addEventListener('change', async (e) => {
  const prevEffort = state.currentEffort;
  state.currentEffort = e.target.value;
  if (state.activeSessionId) {
    try {
      const res = await api('/api/acp/sessions/config', {
        method: 'POST',
        body: { sessionId: state.activeSessionId, configId: 'thought_level', value: state.currentEffort },
      });
      applySessionConfigOptions(res);
      saveWebPrefs({ effort: state.currentEffort });
      updateTopbar();
      toast(`思考深度已切换: ${state.currentEffort}`);
    } catch (err) {
      state.currentEffort = prevEffort;
      updateTopbar();
      toast(err.message, true);
    }
  } else {
    saveWebPrefs({ effort: state.currentEffort });
    api('/api/web-prefs', { method: 'PUT', body: { effort: state.currentEffort } }).catch(() => {});
    updateTopbar();
  }
});

document.getElementById('top-mode-select').addEventListener('change', async (e) => {
  const prevMode = state.currentMode;
  const nextMode = e.target.value;
  state.currentMode = nextMode;
  try {
    if (nextMode === 'auto' && !state.acpStatus?.flags?.sandbox) {
      if (state.isPromptRunning) {
        const ok = confirm('Auto 模式需要启用终端沙箱并重启 ACP 引擎，将中断当前进行中的回复，确定切换吗？');
        if (!ok) {
          state.currentMode = prevMode;
          updateTopbar();
          return;
        }
      }
      const prevSessionId = state.activeSessionId;
      const status = await api('/api/acp/start', {
        method: 'POST',
        body: {
          sandbox: true,
          dangerouslySkipPermissions: Boolean(state.acpStatus?.flags?.dangerouslySkipPermissions),
          agent: state.currentAgent,
          addDirs: state.additionalDirectories,
        },
      });
      state.acpStatus = status;
      saveWebPrefs({ sandbox: true });
      state.isPromptRunning = false;
      syncToolbarCheckboxes();
      if (prevSessionId) {
        await resumeSessionInChat(prevSessionId, { silent: true });
      }
    }
    if (state.activeSessionId) {
      const res = await api('/api/acp/sessions/config', {
        method: 'POST',
        body: { sessionId: state.activeSessionId, configId: 'mode', value: nextMode },
      });
      applySessionConfigOptions(res);
      state.currentMode = nextMode;
      saveWebPrefs({ mode: state.currentMode });
      updateTopbar();
      toast(
        nextMode === 'auto'
          ? '已自动启用沙箱并切换至 Auto 模式'
          : `执行模式已切换: ${state.currentMode}`
      );
    } else {
      saveWebPrefs({ mode: state.currentMode });
      api('/api/web-prefs', { method: 'PUT', body: { mode: state.currentMode } }).catch(() => {});
      updateTopbar();
    }
  } catch (err) {
    state.currentMode = prevMode;
    updateTopbar();
    const hint =
      nextMode === 'auto'
        ? `Auto 模式当前不可用（需系统终端沙箱支持与账号权限）: ${err.message}`
        : err.message;
    toast(hint, true);
  }
});

document.getElementById('new-chat-btn').addEventListener('click', async () => {
  switchView('chat');
  await createNewSession();
});

document.getElementById('quota-refresh-btn')?.addEventListener('click', () => {
  loadQuota({ refresh: true, manual: true });
});

initGlisse();
bootstrap();
