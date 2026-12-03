export const VIEW_TITLES = {
  chat: '对话工作台',
  conversations: '会话与产物',
  accounts: '账号与工作区',
  extensions: '扩展与规则',
  settings: '偏好设置',
  workspace: '文件与 Git',
  terminal: '实时终端',
  system: '系统与远程',
};

const WEB_PREFS_KEY = 'agy_web_prefs_v1';

function loadSavedAddDirs() {
  try {
    const parsed = JSON.parse(localStorage.getItem('agy_additional_dirs') || '[]');
    return Array.isArray(parsed) ? parsed.filter((d) => typeof d === 'string' && d.trim()) : [];
  } catch {
    return [];
  }
}

function normalizeDirList(dirs) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(dirs) ? dirs : []) {
    const cleaned = String(raw || '').trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export function loadSavedWebPrefs() {
  let legacyAgent = '';
  try {
    legacyAgent = String(localStorage.getItem('agy_current_agent') || '').trim();
  } catch {}
  const legacyAddDirs = loadSavedAddDirs();
  try {
    const raw = localStorage.getItem(WEB_PREFS_KEY);
    if (!raw) {
      return {
        sandbox: null,
        dangerouslySkipPermissions: null,
        agent: legacyAgent,
        addDirs: legacyAddDirs,
        model: '',
        effort: '',
        mode: '',
        updatedAt: 0,
      };
    }
    const parsed = JSON.parse(raw);
    return {
      sandbox: typeof parsed?.sandbox === 'boolean' ? parsed.sandbox : null,
      dangerouslySkipPermissions:
        typeof parsed?.dangerouslySkipPermissions === 'boolean'
          ? parsed.dangerouslySkipPermissions
          : null,
      agent: typeof parsed?.agent === 'string' ? parsed.agent.trim() : legacyAgent,
      addDirs: Array.isArray(parsed?.addDirs) ? normalizeDirList(parsed.addDirs) : legacyAddDirs,
      model: typeof parsed?.model === 'string' ? parsed.model.trim() : '',
      effort: typeof parsed?.effort === 'string' ? parsed.effort.trim() : '',
      mode: typeof parsed?.mode === 'string' ? parsed.mode.trim() : '',
      updatedAt: Number.isFinite(Number(parsed?.updatedAt)) ? Number(parsed.updatedAt) : 0,
    };
  } catch {
    return {
      sandbox: null,
      dangerouslySkipPermissions: null,
      agent: legacyAgent,
      addDirs: legacyAddDirs,
      model: '',
      effort: '',
      mode: '',
      updatedAt: 0,
    };
  }
}

function persistLocalWebPrefsSnapshot() {
  const snapshot = {
    sandbox: state.preferredSandbox,
    dangerouslySkipPermissions: state.preferredSkipPermissions,
    agent: state.currentAgent || '',
    addDirs: normalizeDirList(state.additionalDirectories),
    model: state.preferredModel || '',
    effort: state.preferredEffort || '',
    mode: state.preferredMode || '',
    updatedAt: Date.now(),
  };
  try {
    localStorage.setItem(WEB_PREFS_KEY, JSON.stringify(snapshot));
  } catch {}
  try {
    localStorage.setItem('agy_current_agent', snapshot.agent);
  } catch {}
  try {
    localStorage.setItem('agy_additional_dirs', JSON.stringify(snapshot.addDirs));
  } catch {}
}

export function saveWebPrefs(patch = {}) {
  if (!patch || typeof patch !== 'object') return;
  if (patch.sandbox !== undefined) {
    state.preferredSandbox = patch.sandbox === null ? null : Boolean(patch.sandbox);
  }
  if (patch.dangerouslySkipPermissions !== undefined) {
    state.preferredSkipPermissions =
      patch.dangerouslySkipPermissions === null ? null : Boolean(patch.dangerouslySkipPermissions);
  }
  if (patch.agent !== undefined) {
    state.currentAgent = String(patch.agent || '').trim();
  }
  if (patch.addDirs !== undefined) {
    state.additionalDirectories = normalizeDirList(patch.addDirs);
  }
  if (patch.model !== undefined) {
    state.preferredModel = String(patch.model || '').trim();
  }
  if (patch.effort !== undefined) {
    state.preferredEffort = String(patch.effort || '').trim();
  }
  if (patch.mode !== undefined) {
    state.preferredMode = String(patch.mode || '').trim();
  }
  persistLocalWebPrefsSnapshot();
}

export function adoptServerWebPrefs(serverPrefs) {
  if (!serverPrefs || typeof serverPrefs !== 'object') return;
  const patch = {};
  if (typeof serverPrefs.sandbox === 'boolean') patch.sandbox = serverPrefs.sandbox;
  if (typeof serverPrefs.dangerouslySkipPermissions === 'boolean') {
    patch.dangerouslySkipPermissions = serverPrefs.dangerouslySkipPermissions;
  }
  if (typeof serverPrefs.agent === 'string') patch.agent = serverPrefs.agent;
  if (Array.isArray(serverPrefs.addDirs)) patch.addDirs = serverPrefs.addDirs;
  if (typeof serverPrefs.model === 'string') {
    patch.model = serverPrefs.model;
    if (!state.activeSessionId && serverPrefs.model) {
      state.currentModel = serverPrefs.model;
    }
  }
  if (typeof serverPrefs.effort === 'string') {
    patch.effort = serverPrefs.effort;
    if (!state.activeSessionId && serverPrefs.effort) {
      state.currentEffort = serverPrefs.effort;
    }
  }
  if (typeof serverPrefs.mode === 'string') {
    patch.mode = serverPrefs.mode;
    if (!state.activeSessionId && serverPrefs.mode) {
      state.currentMode = serverPrefs.mode;
    }
  }
  saveWebPrefs(patch);
}

export function syncToolbarCheckboxes() {
  const sandboxChk = document.getElementById('acp-sandbox-chk');
  const skipPermChk = document.getElementById('acp-skip-perm-chk');
  const flags = state.acpStatus?.flags;
  if (sandboxChk) {
    sandboxChk.checked = flags ? Boolean(flags.sandbox) : Boolean(state.preferredSandbox);
  }
  if (skipPermChk) {
    skipPermChk.checked = flags
      ? Boolean(flags.dangerouslySkipPermissions)
      : Boolean(state.preferredSkipPermissions);
  }
}

const SESSION_STORAGE_KEY = 'agy_web_session';
const LEGACY_TOKEN_KEY = 'agy_web_token';

export function loadSavedSession() {
  try {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {}
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return { token: '', expiresAt: null };
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.token === 'string' &&
      parsed.token &&
      typeof parsed.expiresAt === 'number' &&
      parsed.expiresAt > Date.now()
    ) {
      return { token: parsed.token, expiresAt: parsed.expiresAt };
    }
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    try {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {}
  }
  return { token: '', expiresAt: null };
}

export function saveSession(sessionToken, expiresAt) {
  try {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {}
  if (
    typeof sessionToken === 'string' &&
    sessionToken &&
    typeof expiresAt === 'number' &&
    expiresAt > Date.now()
  ) {
    state.token = sessionToken;
    state.authExpiresAt = expiresAt;
    try {
      localStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({ token: sessionToken, expiresAt })
      );
    } catch {}
  } else {
    state.token = '';
    state.authExpiresAt = null;
    try {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {}
  }
}

export function clearSavedSession() {
  state.authenticated = false;
  state.token = '';
  state.authExpiresAt = null;
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {}
}

const initialSession = loadSavedSession();
const initialPrefs = loadSavedWebPrefs();

export const state = {
  authenticated: false,
  token: initialSession.token,
  authExpiresAt: initialSession.expiresAt,
  workspace: localStorage.getItem('agy_workspace') || '/home/ubuntu/antigravity',
  activeView: 'chat',
  accountsTab: 'accounts',
  accounts: [],
  activeAccountId: null,
  workspaces: [],
  acpStatus: null,
  activeSessionId: localStorage.getItem('agy_active_session_id') || '',
  models: [],
  agents: [],
  sessionModels: [],
  sessionEfforts: [],
  sessionModes: [],
  currentAgent: initialPrefs.agent || '',
  currentModel: initialPrefs.model || '',
  currentEffort: initialPrefs.effort || 'high',
  currentMode: initialPrefs.mode || 'default',
  preferredModel: initialPrefs.model || '',
  preferredEffort: initialPrefs.effort || '',
  preferredMode: initialPrefs.mode || '',
  preferredSandbox: initialPrefs.sandbox,
  preferredSkipPermissions: initialPrefs.dangerouslySkipPermissions,
  additionalDirectories: initialPrefs.addDirs || [],
  availableCommands: [],
  usage: null,
  quota: null,
  quotaLoading: false,
  messages: [],
  pendingPermissions: [],
  isPromptRunning: false,
  sse: null,
  sseListeners: new Set(),
};

let viewRenderer = null;

export function registerViewRenderer(fn) {
  viewRenderer = fn;
}

/**
 * Track CJK/IME composition state on an input or textarea so pressing Enter
 * to commit IME characters never accidentally submits a message or command.
 * Includes a short post-compositionend window for Safari/WebKit where
 * compositionend fires immediately before the Enter keydown event.
 */
export function attachImeTracker(el) {
  if (!el) return (e) => Boolean(e?.isComposing || e?.keyCode === 229 || e?.key === 'Process');
  let composing = false;
  let lastCompositionEnd = 0;
  el.addEventListener('compositionstart', () => {
    composing = true;
  });
  el.addEventListener('compositionend', () => {
    composing = false;
    lastCompositionEnd = Date.now();
  });
  return (e) =>
    Boolean(
      composing ||
        e?.isComposing ||
        e?.keyCode === 229 ||
        e?.key === 'Process' ||
        Date.now() - lastCompositionEnd < 80
    );
}

export function toast(msg, isError = false) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast lg-glass${isError ? ' error' : ''}`;
  el.dataset.glassLayer = 'top';
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

export function showAuthGate(message = '') {
  state.authenticated = false;
  if (state.sse) {
    try {
      state.sse.close();
    } catch {}
    state.sse = null;
  }
  const overlay = document.getElementById('auth-overlay');
  if (!overlay) return;
  overlay.classList.remove('hidden');
  const errEl = document.getElementById('auth-error');
  if (errEl) {
    if (message) {
      errEl.textContent = message;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
  }
}

export function hideAuthGate() {
  document.getElementById('auth-overlay')?.classList.add('hidden');
}

export async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && typeof opts.body !== 'string' && !(opts.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    opts = { ...opts, body: JSON.stringify(opts.body) };
  }
  if (state.authExpiresAt && Date.now() >= state.authExpiresAt) {
    clearSavedSession();
  }
  if (state.token) {
    headers['x-agy-token'] = state.token;
  }
  const res = await fetch(path, { ...opts, headers, credentials: 'same-origin' });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  const isTokenAuthError =
    res.status === 401 ||
    (res.status === 403 && (data.code === 'TOKEN_REQUIRED' || data.code === 'TOKEN_INVALID'));
  if (isTokenAuthError) {
    if (path !== '/api/auth/login') {
      clearSavedSession();
      showAuthGate('登录凭证已过期或无效，请重新输入 Token');
    }
    throw new Error(data.error || '未授权，请输入访问 Token');
  }
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

export function applySessionConfigOptions(res) {
  const opts = res?.configOptions || res?.cachedMeta?.configOptions || [];
  const modelOpt = opts.find((c) => c.id === 'model');
  const effortOpt = opts.find((c) => c.id === 'thought_level');
  const modeOpt = opts.find((c) => c.id === 'mode');
  if (modelOpt) {
    state.sessionModels = modelOpt.options || [];
    state.currentModel = modelOpt.currentValue || state.currentModel;
  }
  if (effortOpt) {
    state.sessionEfforts = effortOpt.options || [];
    state.currentEffort = effortOpt.currentValue || state.currentEffort;
  }
  if (modeOpt) {
    state.sessionModes = modeOpt.options || [];
    state.currentMode = modeOpt.currentValue || state.currentMode;
  } else if (res?.modes?.availableModes) {
    state.sessionModes = res.modes.availableModes.map((m) => ({
      value: m.id,
      name: m.name,
      description: m.description,
    }));
    if (res.modes.currentModeId) {
      state.currentMode = res.modes.currentModeId;
    }
  }
}

export function updateTopbar() {
  const sessionBadge = document.getElementById('active-session-badge');
  if (sessionBadge) {
    sessionBadge.textContent = state.activeSessionId
      ? `会话 ${state.activeSessionId.slice(0, 8)}`
      : '未连接会话';
  }

  const pill = document.getElementById('acp-status-pill');
  const txt = document.getElementById('acp-status-text');
  if (pill && txt) {
    pill.classList.remove('ready', 'error');
    if (state.acpStatus?.initialized) {
      pill.classList.add('ready');
      txt.textContent = `ACP 就绪 (v${state.acpStatus.agentInfo?.version || ''})`;
    } else if (state.acpStatus?.running) {
      txt.textContent = 'ACP 启动中...';
    } else {
      txt.textContent = 'ACP 待机';
    }
  }

  const agentSelect = document.getElementById('top-agent-select');
  if (agentSelect) {
    const opts = [
      '<option value="">默认</option>',
      ...(state.agents || []).map(
        (a) =>
          `<option value="${escapeAttr(a.id)}" title="${escapeAttr(a.description || a.id)}">${escapeAttr(a.id)}</option>`
      ),
    ];
    if (state.currentAgent && !(state.agents || []).some((a) => a.id === state.currentAgent)) {
      opts.push(
        `<option value="${escapeAttr(state.currentAgent)}">${escapeAttr(state.currentAgent)}</option>`
      );
    }
    agentSelect.innerHTML = opts.join('');
    agentSelect.value = state.currentAgent || '';
  }

  const modelSelect = document.getElementById('top-model-select');
  if (modelSelect) {
    const models = state.sessionModels.length ? state.sessionModels : state.models;
    const opts = models.map(
      (m) =>
        `<option value="${escapeAttr(m.value || m.id)}">${escapeAttr(m.name || m.value || m.id)}</option>`
    );
    if (state.currentModel && !models.some((m) => (m.value || m.id) === state.currentModel)) {
      opts.push(
        `<option value="${escapeAttr(state.currentModel)}">${escapeAttr(state.currentModel)}</option>`
      );
    }
    modelSelect.innerHTML = opts.join('');
    if (state.currentModel) {
      modelSelect.value = state.currentModel;
    }
  }

  const effortEl = document.getElementById('top-effort-select');
  if (effortEl) {
    const defaultEfforts = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'XHigh' },
      { value: 'max', name: 'Max' },
    ];
    if (state.sessionEfforts.length > 0) {
      const hasMax = state.sessionEfforts.some((o) => (o.value || o.id) === 'max');
      const items = state.sessionEfforts.map(
        (o) =>
          `<option value="${escapeAttr(o.value || o.id)}">${escapeAttr(o.name || o.value || o.id)}</option>`
      );
      if (!hasMax) {
        items.push('<option value="max" disabled>Max (当前模型不支持)</option>');
      }
      effortEl.innerHTML = items.join('');
    } else {
      effortEl.innerHTML = defaultEfforts
        .map((o) => `<option value="${escapeAttr(o.value)}">${escapeAttr(o.name)}</option>`)
        .join('');
    }
    if (state.currentEffort) effortEl.value = state.currentEffort;
  }

  const modeEl = document.getElementById('top-mode-select');
  if (modeEl) {
    const baseModes = state.sessionModes.length
      ? state.sessionModes.map((m) => ({
          value: m.value || m.id,
          name: m.name || m.value || m.id,
        }))
      : [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'plan', name: 'Plan' },
        ];
    const autoLabel = state.acpStatus?.flags?.sandbox ? 'Auto' : 'Auto (沙箱自动)';
    const idxAuto = baseModes.findIndex((m) => m.value === 'auto');
    if (idxAuto === -1) {
      baseModes.push({ value: 'auto', name: autoLabel });
    } else {
      baseModes[idxAuto].name = autoLabel;
    }
    modeEl.innerHTML = baseModes
      .map((m) => `<option value="${escapeAttr(m.value)}">${escapeAttr(m.name)}</option>`)
      .join('');
    if (state.currentMode) modeEl.value = state.currentMode;
  }
  syncToolbarCheckboxes();
}

export function switchView(viewName) {
  state.activeView = viewName;
  const heading = document.getElementById('view-heading');
  if (heading) heading.textContent = VIEW_TITLES[viewName] || viewName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelector('.sidebar')?.classList.remove('open');
  document.getElementById('sidebar-backdrop')?.classList.remove('open');
  if (viewRenderer) viewRenderer();
}

function escapeAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatResetTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  if (d.getFullYear() <= 1970) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function shortGroupLabel(name) {
  if (/gemini/i.test(name)) return 'Gemini 模型';
  if (/claude|gpt/i.test(name)) return 'Claude / GPT';
  return name;
}

export function renderSidebarQuota() {
  const bodyEl = document.getElementById('sidebar-quota-body');
  const btnEl = document.getElementById('quota-refresh-btn');
  if (!bodyEl) return;

  if (btnEl) {
    btnEl.classList.toggle('spinning', Boolean(state.quotaLoading));
  }

  const q = state.quota;
  if (!q) {
    bodyEl.innerHTML = state.quotaLoading
      ? '<div class="muted">获取额度中...</div>'
      : '<div class="muted">暂无额度数据</div>';
    return;
  }

  if (!q.ok && (!q.groups || q.groups.length === 0)) {
    bodyEl.innerHTML = `<div class="muted" title="${escapeAttr(q.error || '')}">获取失败，点 ↻ 重试</div>`;
    return;
  }

  const groupsHtml = (q.groups || [])
    .map((g) => {
      const buckets = [...(g.buckets || [])].sort((a, b) =>
        a.window === '5h' ? -1 : b.window === '5h' ? 1 : 0
      );
      const rows = buckets
        .map((b) => {
          const pct = typeof b.remainingPercent === 'number' ? b.remainingPercent : 0;
          const level = pct > 50 ? 'ok' : pct > 20 ? 'warn' : 'low';
          const winLabel = b.window === '5h' ? '5小时' : b.window === 'weekly' ? '本周' : b.window || b.name;
          const resetStr = formatResetTime(b.resetTime);
          const expLabel = resetStr ? `到期 ${resetStr}` : pct === 100 ? '满额待用' : '';
          const tip = [b.name, b.description, resetStr ? `到期/重置时间: ${resetStr}` : '尚未消耗，使用后开始计算重置窗口']
            .filter(Boolean)
            .join('\n');
          return `
            <div class="quota-item" title="${escapeAttr(tip)}">
              <div class="quota-item-head">
                <span class="quota-win">${escapeAttr(winLabel)}</span>
                <span class="quota-exp">${escapeAttr(expLabel)}</span>
                <span class="quota-pct ${level}">${pct}%</span>
              </div>
              <div class="quota-track"><div class="quota-fill ${level}" style="width:${Math.max(0, Math.min(100, pct))}%"></div></div>
            </div>`;
        })
        .join('');
      return `
        <div class="quota-group">
          <div class="quota-group-name" title="${escapeAttr(g.description || g.name)}">${escapeAttr(shortGroupLabel(g.name))}</div>
          ${rows}
        </div>`;
    })
    .join('');

  const creditsNum = q.credits?.remaining;
  const creditsHtml =
    typeof creditsNum === 'number'
      ? `<div class="quota-credits-row" title="AI Credits 余额"><span>AI Credits</span><strong>${creditsNum.toLocaleString()}</strong></div>`
      : '';

  bodyEl.innerHTML = `${groupsHtml || '<div class="muted">无配额分组</div>'}${creditsHtml}`;
  if (btnEl && q.fetchedAt) {
    btnEl.title = `刷新剩余额度 (上次更新: ${formatResetTime(q.fetchedAt)})`;
  }
}

let lastQuotaFetchAt = 0;
const CLIENT_QUOTA_MIN_REFRESH_MS = 30_000;

export function isQuotaStale(maxAgeMs = 10 * 60_000) {
  return !lastQuotaFetchAt || Date.now() - lastQuotaFetchAt >= maxAgeMs;
}

export async function loadQuota({ refresh = false, manual = false } = {}) {
  if (state.quotaLoading) return;
  if (!manual && typeof document !== 'undefined' && document.hidden) return;
  if (
    !manual &&
    refresh &&
    lastQuotaFetchAt &&
    Date.now() - lastQuotaFetchAt < CLIENT_QUOTA_MIN_REFRESH_MS
  ) {
    return;
  }
  state.quotaLoading = true;
  renderSidebarQuota();
  try {
    state.quota = await api(`/api/system/quota${refresh ? '?refresh=1' : ''}`);
    lastQuotaFetchAt = Date.now();
  } catch (err) {
    if (!state.quota) {
      state.quota = { ok: false, groups: [], error: err.message };
    }
  } finally {
    state.quotaLoading = false;
    renderSidebarQuota();
  }
}

export function renderSidebarSwitchers() {
  const accSel = document.getElementById('sidebar-account-select');
  if (accSel) {
    if (state.accounts.length) {
      accSel.innerHTML = state.accounts
        .map((a) => {
          const suffix = a.email ? ` (${a.email})` : a.authType === 'gemini-api-key' ? ' (API Key)' : '';
          return `<option value="${escapeAttr(a.id)}">${escapeAttr(`${a.name}${suffix}`)}</option>`;
        })
        .join('');
      if (state.activeAccountId) {
        accSel.value = state.activeAccountId;
      }
    } else {
      accSel.innerHTML = '<option value="">未配置账号</option>';
    }
  }

  const wsSel = document.getElementById('sidebar-workspace-select');
  if (wsSel) {
    const list = state.workspaces.length
      ? state.workspaces
      : [{ path: state.workspace, name: state.workspace.split('/').pop() || state.workspace }];
    const hasCurrent = list.some((w) => w.path === state.workspace);
    const items = hasCurrent
      ? list
      : [{ path: state.workspace, name: state.workspace.split('/').pop() || state.workspace }, ...list];
    wsSel.innerHTML = items
      .map((w) => `<option value="${escapeAttr(w.path)}">${escapeAttr(`${w.name} — ${w.path}`)}</option>`)
      .join('');
    wsSel.value = state.workspace;
  }
}

export async function loadAccounts() {
  try {
    const res = await api('/api/accounts');
    state.accounts = res.accounts || [];
    state.activeAccountId = res.activeAccountId || null;
    renderSidebarSwitchers();
    return res;
  } catch {
    return { accounts: [], activeAccountId: null };
  }
}

export async function loadWorkspaces() {
  try {
    const res = await api('/api/workspaces');
    state.workspaces = res.workspaces || [];
    renderSidebarSwitchers();
    return res;
  } catch {
    return { workspaces: [] };
  }
}

export async function activateAccount(accountId) {
  const res = await api(`/api/accounts/${encodeURIComponent(accountId)}/activate`, {
    method: 'POST',
    body: {},
  });
  state.accounts = res.accounts || state.accounts;
  state.activeAccountId = res.activeAccountId || accountId;
  renderSidebarSwitchers();
  toast(`已切换认证方式: ${res.account?.name || accountId}`);
  lastQuotaFetchAt = 0;
  loadQuota({ refresh: true, manual: true });
  return res;
}

export async function switchWorkspace(nextPath, { navigateTo = null } = {}) {
  const cleaned = String(nextPath || '').trim();
  if (!cleaned) return;
  state.workspace = cleaned;
  localStorage.setItem('agy_workspace', cleaned);
  renderSidebarSwitchers();
  const ws = state.workspaces.find((w) => w.path === cleaned);
  if (ws?.id) {
    api(`/api/workspaces/${encodeURIComponent(ws.id)}`, {
      method: 'PATCH',
      body: { touch: true },
    }).catch(() => {});
  }
  toast(`已切换工作区: ${ws?.name || cleaned}`);
  if (navigateTo) {
    switchView(navigateTo);
  } else if (viewRenderer) {
    viewRenderer();
  }
}
