import {
  activateAccount,
  api,
  attachImeTracker,
  loadAccounts,
  loadWorkspaces,
  state,
  switchView,
  switchWorkspace,
  toast,
} from '/lib/store.js';
import { escapeHtml } from '/lib/markdown.js';

let loginWs = null;
let loginTermBuf = '';
let detectedAuthUrl = '';

function stripAnsi(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '');
}

function closeLoginWs() {
  if (loginWs) {
    try {
      loginWs.close();
    } catch {}
    loginWs = null;
  }
}

function formatQuotaSummary(lastQuota) {
  if (!lastQuota?.groups?.length) return '<span class="muted">暂无额度快照（切换后自动获取）</span>';
  return lastQuota.groups
    .map((g) => {
      const label = /gemini/i.test(g.name) ? 'Gemini' : /claude|gpt/i.test(g.name) ? 'Claude/GPT' : g.name;
      const parts = (g.buckets || [])
        .map((b) => `${b.window === '5h' ? '5h' : '周'} ${b.remainingPercent ?? '--'}%`)
        .join(' · ');
      return `<span class="badge">${escapeHtml(label)}: ${escapeHtml(parts)}</span>`;
    })
    .join(' ');
}

export async function renderAccountsView(container) {
  closeLoginWs();
  const activeTab = state.accountsTab || 'accounts';

  container.innerHTML = `
    <div class="tabs" id="acct-ws-tabs">
      <button class="tab-btn ${activeTab === 'accounts' ? 'active' : ''}" data-tab="accounts">多账号管理</button>
      <button class="tab-btn ${activeTab === 'workspaces' ? 'active' : ''}" data-tab="workspaces">多工作区管理</button>
    </div>
    <div id="acct-ws-body" class="stack" style="flex:1; min-height:0;"></div>`;

  document.getElementById('acct-ws-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    state.accountsTab = btn.dataset.tab;
    renderAccountsView(container);
  });

  const bodyEl = document.getElementById('acct-ws-body');
  if (activeTab === 'workspaces') {
    await renderWorkspacesTab(bodyEl);
  } else {
    await renderAccountsTab(bodyEl);
  }
}

async function renderAccountsTab(el) {
  el.innerHTML = '<div class="muted">正在加载账号列表...</div>';
  await loadAccounts();
  const accounts = state.accounts || [];

  el.innerHTML = `
    <div class="card stack">
      <div class="card-header wrap">
        <div>
          <div class="card-title">已保存账号 (${accounts.length})</div>
          <div class="muted">凭证保存在本机加密权限目录 (<code>0600</code>)，支持 Google OAuth 与 Gemini API Key 一键无缝切换并自动刷新配额。</div>
        </div>
        <div class="row gap-xs wrap">
          <button id="acc-sync-cli-btn" class="btn btn-sm">同步本机 CLI 登录态</button>
          <button id="acc-oauth-login-btn" class="btn btn-sm btn-primary">+ 登录新 Google 账号</button>
        </div>
      </div>

      <div class="grid-2" id="accounts-grid">
        ${
          accounts.length
            ? accounts
                .map((a) => {
                  const initial = (a.name || a.email || 'A').trim().charAt(0).toUpperCase();
                  const isApiKey = a.authType === 'gemini-api-key';
                  return `
                  <div class="entity-card ${a.isActive ? 'active' : ''}" data-acc-id="${escapeHtml(a.id)}">
                    <div class="row" style="justify-content:space-between; gap:8px;">
                      <div class="row gap-sm" style="min-width:0;">
                        <span class="entity-avatar ${isApiKey ? 'orange' : 'blue'}">${escapeHtml(initial)}</span>
                        <div style="min-width:0;">
                          <div class="row gap-xs wrap">
                            <strong>${escapeHtml(a.name)}</strong>
                            ${a.isActive ? '<span class="badge green">当前使用</span>' : ''}
                            <span class="badge ${isApiKey ? 'yellow' : 'purple'}">${isApiKey ? 'Gemini API Key' : escapeHtml(a.authMethod || 'Google OAuth')}</span>
                          </div>
                          <div class="muted mono" style="overflow:hidden; text-overflow:ellipsis;">${escapeHtml(a.email || a.maskedKey || '已保存 OAuth 凭证')}</div>
                        </div>
                      </div>
                    </div>
                    ${a.note ? `<div class="muted">${escapeHtml(a.note)}</div>` : ''}
                    <div class="row gap-xs wrap">${formatQuotaSummary(a.lastQuota)}</div>
                    <div class="row" style="justify-content:space-between; margin-top:4px; gap:8px; flex-wrap:wrap;">
                      <span class="muted">${a.lastUsedAt ? `最近使用: ${escapeHtml(a.lastUsedAt.slice(0, 16).replace('T', ' '))}` : '尚未使用'}</span>
                      <div class="row gap-xs">
                        ${
                          a.isActive
                            ? '<button class="btn btn-sm" disabled>使用中</button>'
                            : `<button class="btn btn-sm btn-primary" data-acc-act="activate" data-id="${escapeHtml(a.id)}">切换使用</button>`
                        }
                        <button class="btn btn-sm" data-acc-act="edit" data-id="${escapeHtml(a.id)}">编辑</button>
                        <button class="btn btn-sm btn-danger" data-acc-act="delete" data-id="${escapeHtml(a.id)}">删除</button>
                      </div>
                    </div>
                  </div>`;
                })
                .join('')
            : '<div class="muted">暂无已保存账号，请点击右上角登录 Google 账号或在下方添加 Gemini API Key。</div>'
        }
      </div>
    </div>

    <div id="oauth-login-panel" class="card stack hidden">
      <div class="card-header wrap">
        <div>
          <div class="card-title">交互式登录新 Google 账号 (<code>agy acp --login</code>)</div>
          <div class="muted">已自动备份当前账号凭证；完成下方授权登录后，点击「保存刚登录的账号」即可纳入多账号列表。</div>
        </div>
        <button id="oauth-close-btn" class="btn btn-sm btn-ghost">关闭</button>
      </div>
      <div id="oauth-url-banner" class="card hidden" style="background:var(--accent-soft); border-color:var(--accent); padding:10px 12px;"></div>
      <pre id="oauth-term-screen" class="terminal-screen" style="min-height:180px; max-height:260px;"></pre>
      <div class="row gap-xs wrap">
        <input id="oauth-code-input" type="text" placeholder="如终端提示输入授权码或按回车确认，可在此粘贴后发送..." style="flex:1; min-width:240px;" />
        <button id="oauth-send-btn" class="btn btn-sm">发送到终端</button>
      </div>
      <div class="row gap-xs wrap" style="border-top:1px solid var(--border); padding-top:10px;">
        <input id="oauth-label-input" type="text" placeholder="给新账号起个名称（留空则自动用邮箱前缀）" style="max-width:260px;" />
        <input id="oauth-note-input" type="text" placeholder="备注（如：备用账号 / 公司号）" style="max-width:240px;" />
        <button id="oauth-capture-btn" class="btn btn-sm btn-primary">保存刚登录的账号</button>
      </div>
    </div>

    <div class="card stack">
      <div class="card-header">
        <div>
          <div class="card-title">添加 Gemini API Key 账号</div>
          <div class="muted">通过 Gemini Developer API Key 直连模型，切换时自动生效且不影响已保存的 Google OAuth 账号。</div>
        </div>
      </div>
      <form id="add-apikey-form" class="grid-3" style="align-items:end;">
        <div>
          <label class="field-label">账号名称</label>
          <input id="apikey-name" type="text" placeholder="例如：Gemini Pro Key" required />
        </div>
        <div>
          <label class="field-label">GEMINI_API_KEY</label>
          <input id="apikey-secret" type="password" placeholder="AIza..." required />
        </div>
        <div class="row gap-xs">
          <div style="flex:1;">
            <label class="field-label">备注（可选）</label>
            <input id="apikey-note" type="text" placeholder="用途说明" />
          </div>
          <button type="submit" class="btn btn-primary">添加账号</button>
        </div>
      </form>
    </div>`;

  document.getElementById('acc-sync-cli-btn').addEventListener('click', async () => {
    try {
      await api('/api/accounts/oauth/capture', { method: 'POST', body: {} });
      toast('已同步当前本机 CLI 登录态');
      renderAccountsTab(el);
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('add-apikey-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/accounts/apikey', {
        method: 'POST',
        body: {
          name: document.getElementById('apikey-name').value.trim(),
          apiKey: document.getElementById('apikey-secret').value.trim(),
          note: document.getElementById('apikey-note').value.trim(),
        },
      });
      toast('Gemini API Key 账号已添加');
      renderAccountsTab(el);
    } catch (err) {
      toast(err.message, true);
    }
  });

  el.querySelectorAll('[data-acc-act]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const act = btn.dataset.accAct;
      const acc = accounts.find((x) => x.id === id);
      if (act === 'activate') {
        btn.disabled = true;
        btn.textContent = '切换中...';
        try {
          await activateAccount(id);
          renderAccountsTab(el);
        } catch (err) {
          toast(`切换失败: ${err.message}`, true);
          btn.disabled = false;
          btn.textContent = '切换使用';
        }
      } else if (act === 'edit') {
        const nextName = prompt('修改账号名称:', acc?.name || '');
        if (nextName === null) return;
        const nextNote = prompt('修改备注:', acc?.note || '');
        if (nextNote === null) return;
        try {
          await api(`/api/accounts/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: { name: nextName.trim(), note: nextNote.trim() },
          });
          toast('账号信息已更新');
          renderAccountsTab(el);
        } catch (err) {
          toast(err.message, true);
        }
      } else if (act === 'delete') {
        if (!confirm(`确定删除已保存的账号「${acc?.name || id}」吗？`)) return;
        try {
          await api(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast('账号已删除');
          renderAccountsTab(el);
        } catch (err) {
          toast(err.message, true);
        }
      }
    })
  );

  // Interactive OAuth Login PTY Flow
  const panel = document.getElementById('oauth-login-panel');
  const screen = document.getElementById('oauth-term-screen');
  const urlBanner = document.getElementById('oauth-url-banner');
  const codeInput = document.getElementById('oauth-code-input');

  document.getElementById('acc-oauth-login-btn').addEventListener('click', async () => {
    try {
      await api('/api/accounts/oauth/prepare', { method: 'POST', body: {} });
    } catch (err) {
      toast(`备份当前账号失败: ${err.message}`, true);
      return;
    }
    panel.classList.remove('hidden');
    urlBanner.classList.add('hidden');
    detectedAuthUrl = '';
    loginTermBuf = '正在启动 agy acp --login ...\n';
    screen.textContent = loginTermBuf;

    closeLoginWs();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tokenParam = state.token ? `&token=${encodeURIComponent(state.token)}` : '';
    const ws = new WebSocket(
      `${proto}//${window.location.host}/ws/terminal?mode=agy-login&cwd=${encodeURIComponent(state.workspace)}&cols=110&rows=24${tokenParam}`
    );
    loginWs = ws;

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'output') {
          loginTermBuf += stripAnsi(msg.data);
          screen.textContent = loginTermBuf.slice(-20000);
          screen.scrollTop = screen.scrollHeight;
          const urlMatch = loginTermBuf.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+|https:\/\/[^\s"'<>]*oauth[^\s"'<>]*/i);
          if (urlMatch && urlMatch[0] !== detectedAuthUrl) {
            detectedAuthUrl = urlMatch[0];
            urlBanner.classList.remove('hidden');
            urlBanner.innerHTML = `<div class="row" style="justify-content:space-between; gap:8px; flex-wrap:wrap;"><span>检测到 Google 授权链接：</span><a class="btn btn-sm btn-primary" href="${escapeHtml(detectedAuthUrl)}" target="_blank" rel="noopener noreferrer">在新标签页打开授权 ↗</a></div>`;
          }
        } else if (msg.type === 'exit') {
          loginTermBuf += `\n[登录进程已退出 code=${msg.code}，如已授权请点击下方「保存刚登录的账号」]\n`;
          screen.textContent = loginTermBuf;
        }
      } catch {}
    };
  });

  document.getElementById('oauth-close-btn').addEventListener('click', () => {
    closeLoginWs();
    panel.classList.add('hidden');
  });

  const sendOAuthLine = () => {
    if (!loginWs || loginWs.readyState !== WebSocket.OPEN) {
      toast('登录终端未连接', true);
      return;
    }
    loginWs.send(JSON.stringify({ type: 'input', data: `${codeInput.value}\r` }));
    codeInput.value = '';
  };
  document.getElementById('oauth-send-btn').addEventListener('click', sendOAuthLine);
  const isCodeComposing = attachImeTracker(codeInput);
  codeInput.addEventListener('keydown', (e) => {
    if (isCodeComposing(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      sendOAuthLine();
    }
  });

  document.getElementById('oauth-capture-btn').addEventListener('click', async () => {
    try {
      const res = await api('/api/accounts/oauth/capture', {
        method: 'POST',
        body: {
          name: document.getElementById('oauth-label-input').value.trim(),
          note: document.getElementById('oauth-note-input').value.trim(),
        },
      });
      closeLoginWs();
      toast(`已保存并切换至账号: ${res.account?.name || res.account?.email || '新账号'}`);
      renderAccountsTab(el);
    } catch (err) {
      toast(err.message, true);
    }
  });
}

async function renderWorkspacesTab(el) {
  el.innerHTML = '<div class="muted">正在加载工作区列表...</div>';
  await loadWorkspaces();
  const workspaces = state.workspaces || [];

  el.innerHTML = `
    <div class="card stack">
      <div class="card-header wrap">
        <div>
          <div class="card-title">已管理工作区 (${workspaces.length})</div>
          <div class="muted">统一管理多个项目目录，支持一键切换对话/文件/终端上下文，并自动同步 <code>settings.json</code> 中的 <code>trustedWorkspaces</code>。</div>
        </div>
      </div>

      <div class="grid-2" id="workspaces-grid">
        ${workspaces
          .map((w) => {
            const isCurrent = w.path === state.workspace;
            const initial = (w.name || 'W').trim().charAt(0).toUpperCase();
            return `
            <div class="entity-card ${isCurrent ? 'active' : ''}">
              <div class="row" style="justify-content:space-between; gap:8px;">
                <div class="row gap-sm" style="min-width:0;">
                  <span class="entity-avatar teal">${escapeHtml(initial)}</span>
                  <div style="min-width:0;">
                    <div class="row gap-xs wrap">
                      <strong>${w.pinned ? '📌 ' : ''}${escapeHtml(w.name)}</strong>
                      ${isCurrent ? '<span class="badge green">当前工作区</span>' : ''}
                      ${w.isDefault ? '<span class="badge">默认</span>' : ''}
                      ${w.isGitRepo ? '<span class="badge purple">Git</span>' : ''}
                      ${!w.exists ? '<span class="badge red">目录不存在</span>' : ''}
                    </div>
                    <div class="muted mono" style="overflow:hidden; text-overflow:ellipsis;">${escapeHtml(w.path)}</div>
                  </div>
                </div>
              </div>
              ${w.description ? `<div class="muted">${escapeHtml(w.description)}</div>` : ''}
              <div class="row" style="justify-content:space-between; margin-top:4px; gap:8px; flex-wrap:wrap;">
                <label class="row gap-xs muted" style="cursor:pointer;">
                  <input type="checkbox" data-ws-trust="${escapeHtml(w.id)}" ${w.trusted ? 'checked' : ''} /> 受信任工作区
                </label>
                <div class="row gap-xs wrap">
                  ${
                    isCurrent
                      ? '<button class="btn btn-sm" disabled>当前中</button>'
                      : `<button class="btn btn-sm btn-primary" data-ws-act="switch" data-path="${escapeHtml(w.path)}">切换使用</button>`
                  }
                  <button class="btn btn-sm" data-ws-act="files" data-path="${escapeHtml(w.path)}">文件</button>
                  <button class="btn btn-sm" data-ws-act="pin" data-id="${escapeHtml(w.id)}">${w.pinned ? '取消置顶' : '置顶'}</button>
                  <button class="btn btn-sm" data-ws-act="edit" data-id="${escapeHtml(w.id)}">编辑</button>
                  ${
                    w.isDefault
                      ? ''
                      : `<button class="btn btn-sm btn-danger" data-ws-act="remove" data-id="${escapeHtml(w.id)}">移除</button>`
                  }
                </div>
              </div>
            </div>`;
          })
          .join('')}
      </div>
    </div>

    <div class="card stack">
      <div class="card-header">
        <div>
          <div class="card-title">添加新工作区</div>
          <div class="muted">输入服务器上的项目绝对路径，或点击「浏览目录」可视化选择文件夹。</div>
        </div>
      </div>
      <form id="add-workspace-form" class="stack">
        <div class="grid-3">
          <div>
            <label class="field-label">目录路径</label>
            <div class="row gap-xs">
              <input id="ws-new-path" type="text" placeholder="/home/ubuntu/my-project" required />
              <button type="button" id="ws-browse-btn" class="btn btn-sm">浏览目录</button>
            </div>
          </div>
          <div>
            <label class="field-label">显示名称（可选）</label>
            <input id="ws-new-name" type="text" placeholder="留空自动取目录名" />
          </div>
          <div>
            <label class="field-label">备注说明（可选）</label>
            <input id="ws-new-desc" type="text" placeholder="例如：后端微服务 / 前端项目" />
          </div>
        </div>
        <div id="ws-browser-panel" class="card hidden" style="background:var(--code-bg); padding:10px 12px;"></div>
        <div class="row" style="justify-content:space-between; flex-wrap:wrap; gap:10px;">
          <div class="row gap-md wrap">
            <label class="row gap-xs muted" style="cursor:pointer;">
              <input type="checkbox" id="ws-new-create" /> 目录不存在时自动创建
            </label>
            <label class="row gap-xs muted" style="cursor:pointer;">
              <input type="checkbox" id="ws-new-trust" checked /> 同步加入受信任工作区 (trustedWorkspaces)
            </label>
          </div>
          <button type="submit" class="btn btn-primary">+ 添加工作区</button>
        </div>
      </form>
    </div>`;

  const browserPanel = document.getElementById('ws-browser-panel');
  const openDirBrowser = async (targetDir = '') => {
    browserPanel.classList.remove('hidden');
    browserPanel.innerHTML = '<div class="muted">读取目录中...</div>';
    try {
      const res = await api(`/api/workspaces/browse?path=${encodeURIComponent(targetDir)}`);
      browserPanel.innerHTML = `
        <div class="row" style="justify-content:space-between; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
          <span class="mono" style="font-size:12px;">${escapeHtml(res.path)}</span>
          <div class="row gap-xs">
            ${res.parent ? `<button type="button" class="btn btn-sm" id="ws-b-up">.. 上级</button>` : ''}
            <button type="button" class="btn btn-sm btn-primary" id="ws-b-select">选中此目录</button>
            <button type="button" class="btn btn-sm btn-ghost" id="ws-b-close">关闭</button>
          </div>
        </div>
        <div class="row gap-xs wrap" style="max-height:180px; overflow-y:auto;">
          ${
            res.dirs.length
              ? res.dirs
                  .map(
                    (d) =>
                      `<button type="button" class="btn btn-sm" data-bdir="${escapeHtml(d.path)}">${d.isGitRepo ? '⎇ ' : ''}${escapeHtml(d.name)}</button>`
                  )
                  .join('')
              : '<span class="muted">（无子目录）</span>'
          }
        </div>`;
      document.getElementById('ws-b-up')?.addEventListener('click', () => openDirBrowser(res.parent));
      document.getElementById('ws-b-close').addEventListener('click', () => browserPanel.classList.add('hidden'));
      document.getElementById('ws-b-select').addEventListener('click', () => {
        document.getElementById('ws-new-path').value = res.path;
        if (!document.getElementById('ws-new-name').value.trim()) {
          document.getElementById('ws-new-name').value = res.path.split('/').filter(Boolean).pop() || '';
        }
        browserPanel.classList.add('hidden');
      });
      browserPanel.querySelectorAll('[data-bdir]').forEach((b) =>
        b.addEventListener('click', () => openDirBrowser(b.dataset.bdir))
      );
    } catch (err) {
      browserPanel.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
    }
  };

  document.getElementById('ws-browse-btn').addEventListener('click', () => {
    const cur = document.getElementById('ws-new-path').value.trim() || state.workspace;
    openDirBrowser(cur);
  });

  document.getElementById('add-workspace-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/workspaces', {
        method: 'POST',
        body: {
          path: document.getElementById('ws-new-path').value.trim(),
          name: document.getElementById('ws-new-name').value.trim(),
          description: document.getElementById('ws-new-desc').value.trim(),
          createIfMissing: document.getElementById('ws-new-create').checked,
          trustInSettings: document.getElementById('ws-new-trust').checked,
        },
      });
      toast(`工作区已添加: ${res.workspace?.name || ''}`);
      renderWorkspacesTab(el);
    } catch (err) {
      toast(err.message, true);
    }
  });

  el.querySelectorAll('[data-ws-trust]').forEach((chk) =>
    chk.addEventListener('change', async () => {
      try {
        await api(`/api/workspaces/${encodeURIComponent(chk.dataset.wsTrust)}`, {
          method: 'PATCH',
          body: { trusted: chk.checked },
        });
        toast(chk.checked ? '已加入受信任工作区' : '已取消受信任标记');
        await loadWorkspaces();
      } catch (err) {
        chk.checked = !chk.checked;
        toast(err.message, true);
      }
    })
  );

  el.querySelectorAll('[data-ws-act]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const act = btn.dataset.wsAct;
      const id = btn.dataset.id;
      const wsPath = btn.dataset.path;
      const ws = workspaces.find((x) => x.id === id);
      if (act === 'switch') {
        await switchWorkspace(wsPath, { navigateTo: 'chat' });
      } else if (act === 'files') {
        await switchWorkspace(wsPath, { navigateTo: 'workspace' });
      } else if (act === 'pin') {
        await api(`/api/workspaces/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: { pinned: !ws?.pinned },
        });
        renderWorkspacesTab(el);
      } else if (act === 'edit') {
        const nextName = prompt('修改工作区名称:', ws?.name || '');
        if (nextName === null) return;
        const nextDesc = prompt('修改备注说明:', ws?.description || '');
        if (nextDesc === null) return;
        await api(`/api/workspaces/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: { name: nextName.trim(), description: nextDesc.trim() },
        });
        toast('工作区信息已更新');
        renderWorkspacesTab(el);
      } else if (act === 'remove') {
        if (!confirm(`确定从管理列表移除「${ws?.name || id}」吗？（不会删除磁盘上的任何文件）`)) return;
        try {
          await api(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast('已从工作区列表移除');
          renderWorkspacesTab(el);
        } catch (err) {
          toast(err.message, true);
        }
      }
    })
  );
}
