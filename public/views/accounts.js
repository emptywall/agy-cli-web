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
      <button class="tab-btn ${activeTab === 'accounts' ? 'active' : ''}" data-tab="accounts">认证与凭证</button>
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
  el.innerHTML = '<div class="muted">正在加载认证配置...</div>';
  await loadAccounts();
  const accounts = state.accounts || [];

  el.innerHTML = `
    <div class="card stack">
      <div class="card-header wrap">
        <div>
          <div class="card-title">认证方式与凭证 (${accounts.length})</div>
          <div class="muted">遵循 Google Antigravity 服务条款：不拷贝、不存储、不覆写官方 OAuth Token，不支持多 Google 个人号轮换。仅在本机官方 CLI 原生登录态与您自行添加的官方 <code>GEMINI_API_KEY</code> 之间切换。</div>
        </div>
        <div class="row gap-xs wrap">
          <button id="acc-refresh-btn" class="btn btn-sm">刷新本机登录态</button>
          <button id="acc-oauth-login-btn" class="btn btn-sm btn-primary">本机 CLI 登录 (agy acp --login)</button>
        </div>
      </div>

      <div class="grid-2" id="accounts-grid">
        ${
          accounts.length
            ? accounts
                .map((a) => {
                  const initial = (a.name || a.email || 'A').trim().charAt(0).toUpperCase();
                  const isApiKey = a.authType === 'gemini-api-key';
                  const isSystem = Boolean(a.isSystem);
                  return `
                  <div class="entity-card ${a.isActive ? 'active' : ''}" data-acc-id="${escapeHtml(a.id)}">
                    <div class="row" style="justify-content:space-between; gap:8px;">
                      <div class="row gap-sm" style="min-width:0;">
                        <span class="entity-avatar ${isApiKey ? 'orange' : 'blue'}">${escapeHtml(initial)}</span>
                        <div style="min-width:0;">
                          <div class="row gap-xs wrap">
                            <strong>${escapeHtml(a.name)}</strong>
                            ${a.isActive ? '<span class="badge green">当前使用</span>' : ''}
                            ${
                              isSystem
                                ? `<span class="badge purple">官方原生 CLI</span><span class="badge ${a.loggedIn ? 'green' : 'yellow'}">${a.loggedIn ? '已登录' : '未登录'}</span>`
                                : `<span class="badge yellow">Gemini API Key</span>`
                            }
                          </div>
                          <div class="muted mono" style="overflow:hidden; text-overflow:ellipsis;">${escapeHtml(
                            isSystem
                              ? a.email || (a.loggedIn ? '原生 CLI OAuth 已登录' : '未登录官方 CLI')
                              : a.maskedKey || '已保存 API Key'
                          )}</div>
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
                            : `<button class="btn btn-sm btn-primary" data-acc-act="activate" data-id="${escapeHtml(a.id)}">${isSystem ? '切回本机 CLI 登录' : '切换使用'}</button>`
                        }
                        ${
                          isSystem
                            ? ''
                            : `<button class="btn btn-sm" data-acc-act="edit" data-id="${escapeHtml(a.id)}">编辑</button>
                               <button class="btn btn-sm btn-danger" data-acc-act="delete" data-id="${escapeHtml(a.id)}">删除</button>`
                        }
                      </div>
                    </div>
                  </div>`;
                })
                .join('')
            : '<div class="muted">暂无可用认证方式。</div>'
        }
      </div>
    </div>

    <div id="oauth-login-panel" class="card stack hidden">
      <div class="card-header wrap">
        <div>
          <div class="card-title">本机 CLI 交互式登录 (<code>agy acp --login</code>)</div>
          <div class="muted">直接在本机终端运行官方 <code>agy acp --login</code> 完成授权；控制台不会拷贝或保存您的 OAuth Token。</div>
        </div>
        <button id="oauth-close-btn" class="btn btn-sm btn-ghost">关闭</button>
      </div>
      <div id="oauth-url-banner" class="card hidden" style="background:var(--accent-soft); border-color:var(--accent); padding:10px 12px;"></div>
      <pre id="oauth-term-screen" class="terminal-screen" style="min-height:180px; max-height:260px;"></pre>
      <div class="row gap-xs wrap">
        <input id="oauth-code-input" type="text" placeholder="如终端提示输入授权码或按回车确认，可在此粘贴后发送..." style="flex:1; min-width:240px;" />
        <button id="oauth-send-btn" class="btn btn-sm">发送到终端</button>
        <button id="oauth-refresh-btn" class="btn btn-sm btn-primary">登录完成，刷新状态</button>
      </div>
    </div>

    <div class="card stack">
      <div class="card-header">
        <div>
          <div class="card-title">添加 Gemini API Key 凭证</div>
          <div class="muted">使用官方 Google AI Studio / GCP <code>GEMINI_API_KEY</code> 直连模型（官方推荐的超额替代方案），切换时自动生效且不修改本机 OAuth 登录文件。</div>
        </div>
      </div>
      <form id="add-apikey-form" class="grid-3" style="align-items:end;">
        <div>
          <label class="field-label">凭证名称</label>
          <input id="apikey-name" type="text" placeholder="例如：Google AI Studio Key" required />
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
          <button type="submit" class="btn btn-primary">添加凭证</button>
        </div>
      </form>
    </div>`;

  document.getElementById('acc-refresh-btn').addEventListener('click', async () => {
    await renderAccountsTab(el);
    toast('已刷新本机 CLI 登录状态');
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
      toast('Gemini API Key 凭证已添加');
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
          btn.textContent = acc?.isSystem ? '切回本机 CLI 登录' : '切换使用';
        }
      } else if (act === 'edit') {
        const nextName = prompt('修改凭证名称:', acc?.name || '');
        if (nextName === null) return;
        const nextNote = prompt('修改备注:', acc?.note || '');
        if (nextNote === null) return;
        try {
          await api(`/api/accounts/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: { name: nextName.trim(), note: nextNote.trim() },
          });
          toast('凭证信息已更新');
          renderAccountsTab(el);
        } catch (err) {
          toast(err.message, true);
        }
      } else if (act === 'delete') {
        if (!confirm(`确定删除已保存的凭证「${acc?.name || id}」吗？`)) return;
        try {
          await api(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast('凭证已删除');
          renderAccountsTab(el);
        } catch (err) {
          toast(err.message, true);
        }
      }
    })
  );

  // Interactive OAuth Login PTY Flow (direct official `agy acp --login`, no token backup/capture)
  const panel = document.getElementById('oauth-login-panel');
  const screen = document.getElementById('oauth-term-screen');
  const urlBanner = document.getElementById('oauth-url-banner');
  const codeInput = document.getElementById('oauth-code-input');

  document.getElementById('acc-oauth-login-btn').addEventListener('click', () => {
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
          loginTermBuf += `\n[登录进程已退出 code=${msg.code}，请点击「登录完成，刷新状态」]\n`;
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

  document.getElementById('oauth-refresh-btn').addEventListener('click', async () => {
    closeLoginWs();
    await renderAccountsTab(el);
    toast('已刷新本机 CLI 登录状态');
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
