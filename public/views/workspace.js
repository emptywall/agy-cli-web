import { api, state, toast } from '/lib/store.js';
import { escapeHtml } from '/lib/markdown.js';

let currentRelDir = '';

function formatDiff(diffText) {
  if (!diffText) return '<span class="muted">（无变更）</span>';
  return diffText
    .split('\n')
    .map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${esc}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${esc}</span>`;
      if (line.startsWith('@@') || line.startsWith('diff ')) return `<span class="diff-hunk">${esc}</span>`;
      return esc;
    })
    .join('\n');
}

export async function renderWorkspaceView(container) {
  container.innerHTML = `
    <div class="tabs">
      <button class="tab-btn active" id="ws-tab-files">工作区文件</button>
      <button class="tab-btn" id="ws-tab-git">Git 状态与 Diff</button>
    </div>
    <div id="ws-body" class="stack" style="flex:1; min-height:0;"></div>`;

  const body = document.getElementById('ws-body');
  const tabFiles = document.getElementById('ws-tab-files');
  const tabGit = document.getElementById('ws-tab-git');

  const showFiles = async (relDir = currentRelDir) => {
    currentRelDir = relDir;
    tabFiles.classList.add('active');
    tabGit.classList.remove('active');
    body.innerHTML = `
      <div class="split-pane">
        <div class="card stack" style="overflow-y:auto;">
          <div class="row wrap" style="justify-content:space-between; gap:6px;">
            <strong class="mono">/${escapeHtml(relDir)}</strong>
            <div class="row gap-xs">
              <button id="ws-new-file-btn" class="btn btn-sm">+ 新建文件</button>
              <button id="ws-new-dir-btn" class="btn btn-sm">+ 新建目录</button>
              ${relDir ? '<button id="ws-up-btn" class="btn btn-sm">.. 上级</button>' : ''}
            </div>
          </div>
          <div id="ws-tree-list" class="stack"></div>
        </div>
        <div id="ws-file-editor" class="card stack">
          <div class="muted">点击左侧文件以查看或编辑内容。</div>
        </div>
      </div>`;

    const tree = await api(
      `/api/workspace/tree?workspace=${encodeURIComponent(state.workspace)}&path=${encodeURIComponent(relDir)}`
    );
    const dirGlyph = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color:var(--text-dim);"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
    const fileGlyph = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color:var(--text-dim);"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
    const listEl = document.getElementById('ws-tree-list');
    listEl.innerHTML = (tree.entries || [])
      .map(
        (e) => `
        <div class="list-item" data-path="${escapeHtml(e.path)}" data-dir="${e.isDir ? '1' : '0'}">
          <div class="row" style="justify-content:space-between; gap:6px;">
            <span class="row gap-xs" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${e.isDir ? dirGlyph : fileGlyph}<span>${escapeHtml(e.name)}</span></span>
            <div class="row gap-xs" style="flex-shrink:0;">
              ${e.isDir ? '' : `<span class="muted mono">${e.size} B</span>`}
              <button type="button" class="btn btn-sm btn-ghost" data-del-path="${escapeHtml(e.path)}" title="删除" style="padding:2px 6px; color:var(--red);">×</button>
            </div>
          </div>
        </div>`
      )
      .join('');

    const openFileInEditor = async (fileRelPath) => {
      const ed = document.getElementById('ws-file-editor');
      if (!ed) return;
      ed.innerHTML = '<div class="muted">加载文件...</div>';
      try {
        const f = await api(
          `/api/workspace/file?workspace=${encodeURIComponent(state.workspace)}&path=${encodeURIComponent(fileRelPath)}`
        );
        ed.innerHTML = `
          <div class="card-header">
            <span class="card-title mono">${escapeHtml(f.path)}</span>
            <div class="row gap-xs">
              <button id="ws-save-file-btn" class="btn btn-sm btn-primary">保存文件</button>
              <button id="ws-delete-file-btn" class="btn btn-sm btn-danger">删除</button>
            </div>
          </div>
          <textarea id="ws-file-textarea" class="mono" style="flex:1; min-height:420px;">${escapeHtml(f.content)}</textarea>`;
        document.getElementById('ws-save-file-btn').addEventListener('click', async () => {
          try {
            await api('/api/workspace/file', {
              method: 'PUT',
              body: {
                workspace: state.workspace,
                path: f.path,
                content: document.getElementById('ws-file-textarea').value,
              },
            });
            toast(`已保存 ${f.path}`);
          } catch (err) {
            toast(err.message, true);
          }
        });
        document.getElementById('ws-delete-file-btn').addEventListener('click', async () => {
          if (!confirm(`确定删除文件 "${f.path}" 吗？此操作不可恢复。`)) return;
          try {
            await api(
              `/api/workspace/file?workspace=${encodeURIComponent(state.workspace)}&path=${encodeURIComponent(f.path)}`,
              { method: 'DELETE' }
            );
            toast(`已删除 ${f.path}`);
            await showFiles(relDir);
          } catch (err) {
            toast(err.message, true);
          }
        });
      } catch (err) {
        ed.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
      }
    };

    document.getElementById('ws-new-file-btn')?.addEventListener('click', async () => {
      const rawName = prompt('输入新文件名（支持子路径，例如 notes/todo.md）：', '');
      const cleaned = rawName ? rawName.trim().replace(/^\/+/, '') : '';
      if (!cleaned) return;
      const targetPath = relDir ? `${relDir}/${cleaned}` : cleaned;
      try {
        await api('/api/workspace/file', {
          method: 'PUT',
          body: { workspace: state.workspace, path: targetPath, content: '' },
        });
        toast(`已创建文件 ${targetPath}`);
        await showFiles(relDir);
        await openFileInEditor(targetPath);
      } catch (err) {
        toast(err.message, true);
      }
    });

    document.getElementById('ws-new-dir-btn')?.addEventListener('click', async () => {
      const rawName = prompt('输入新建目录名：', '');
      const cleaned = rawName ? rawName.trim().replace(/^\/+/, '') : '';
      if (!cleaned) return;
      const targetPath = relDir ? `${relDir}/${cleaned}` : cleaned;
      try {
        await api('/api/workspace/mkdir', {
          method: 'POST',
          body: { workspace: state.workspace, path: targetPath },
        });
        toast(`已创建目录 ${targetPath}`);
        await showFiles(relDir);
      } catch (err) {
        toast(err.message, true);
      }
    });

    document.getElementById('ws-up-btn')?.addEventListener('click', () => {
      const parts = relDir.split('/').filter(Boolean);
      parts.pop();
      showFiles(parts.join('/'));
    });

    listEl.querySelectorAll('[data-del-path]').forEach((btn) =>
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const targetPath = btn.dataset.delPath;
        if (!confirm(`确定删除 "${targetPath}" 吗？此操作不可恢复。`)) return;
        try {
          await api(
            `/api/workspace/file?workspace=${encodeURIComponent(state.workspace)}&path=${encodeURIComponent(targetPath)}`,
            { method: 'DELETE' }
          );
          toast(`已删除 ${targetPath}`);
          await showFiles(relDir);
        } catch (err) {
          toast(err.message, true);
        }
      })
    );

    listEl.querySelectorAll('[data-path]').forEach((item) =>
      item.addEventListener('click', async () => {
        if (item.dataset.dir === '1') {
          showFiles(item.dataset.path);
          return;
        }
        await openFileInEditor(item.dataset.path);
      })
    );
  };

  const renderGitData = (g, lastActionOutput = '') => {
    if (!g.isGitRepo) {
      body.innerHTML = `<div class="card"><div class="muted">${escapeHtml(g.message || '当前目录不是 Git 仓库')}</div></div>`;
      return;
    }
    body.innerHTML = `
      <div class="card stack">
        <div class="card-header wrap">
          <span class="card-title">Git 快捷操作与提交</span>
          <div class="row gap-xs wrap">
            <button type="button" class="btn btn-sm" data-git-act="stage_all">全部暂存 (git add -A)</button>
            <button type="button" class="btn btn-sm" data-git-act="unstage_all">取消暂存 (Unstage)</button>
            <button type="button" class="btn btn-sm" data-git-act="pull">拉取 (Pull)</button>
            <button type="button" class="btn btn-sm btn-primary" data-git-act="push">推送 (Push)</button>
            <button type="button" class="btn btn-sm" id="ws-git-refresh-btn">刷新状态</button>
          </div>
        </div>
        <form id="ws-git-commit-form" class="row gap-xs wrap">
          <input id="ws-git-msg" type="text" placeholder="输入 Commit 提交说明..." style="flex:1; min-width:240px;" />
          <label class="row gap-xs muted" style="cursor:pointer;">
            <input type="checkbox" id="ws-git-stage-chk" checked /> 自动暂存全部变更
          </label>
          <button type="submit" class="btn btn-sm btn-primary">提交 (Commit)</button>
        </form>
        <pre id="ws-git-out" class="mono ${lastActionOutput ? '' : 'hidden'}" style="margin:0; font-size:12px; background:var(--code-bg); padding:10px; border-radius:8px; max-height:180px; overflow:auto; white-space:pre-wrap;">${escapeHtml(lastActionOutput)}</pre>
      </div>
      <div class="grid-2">
        <div class="card stack">
          <div class="card-title">Git Status</div>
          <pre class="mono" style="margin:0; font-size:12px;">${escapeHtml(g.status || 'Clean')}</pre>
        </div>
        <div class="card stack">
          <div class="card-title">最近提交 (git log)</div>
          <pre class="mono" style="margin:0; font-size:12px;">${escapeHtml(g.log || '')}</pre>
        </div>
      </div>
      <div class="card stack">
        <div class="card-title">未暂存变更 (git diff)</div>
        <div class="diff-view mono">${formatDiff(g.diff)}</div>
      </div>
      ${
        g.stagedDiff
          ? `<div class="card stack"><div class="card-title">已暂存变更 (git diff --cached)</div><div class="diff-view mono">${formatDiff(g.stagedDiff)}</div></div>`
          : ''
      }`;

    const runGit = async (payload) => {
      const outEl = document.getElementById('ws-git-out');
      if (outEl) {
        outEl.classList.remove('hidden');
        outEl.textContent = `正在执行 git ${payload.action}...`;
      }
      try {
        const res = await api('/api/workspace/git', {
          method: 'POST',
          body: { workspace: state.workspace, ...payload },
        });
        toast(`Git ${payload.action} 完成`);
        renderGitData(res.git || (await api(`/api/workspace/git?workspace=${encodeURIComponent(state.workspace)}`)), res.output || 'Done');
      } catch (err) {
        if (outEl) {
          outEl.classList.remove('hidden');
          outEl.textContent = `错误: ${err.message}`;
        }
        toast(err.message, true);
      }
    };

    document.getElementById('ws-git-refresh-btn')?.addEventListener('click', showGit);
    body.querySelectorAll('[data-git-act]').forEach((btn) =>
      btn.addEventListener('click', () => runGit({ action: btn.dataset.gitAct }))
    );
    document.getElementById('ws-git-commit-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const message = document.getElementById('ws-git-msg')?.value.trim();
      const stageAll = Boolean(document.getElementById('ws-git-stage-chk')?.checked);
      if (!message) {
        toast('请输入 Commit 提交说明', true);
        return;
      }
      runGit({ action: 'commit', message, stageAll });
    });
  };

  const showGit = async () => {
    tabGit.classList.add('active');
    tabFiles.classList.remove('active');
    body.innerHTML = '<div class="muted">正在检查 Git 状态...</div>';
    try {
      const g = await api(`/api/workspace/git?workspace=${encodeURIComponent(state.workspace)}`);
      renderGitData(g);
    } catch (err) {
      body.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
    }
  };

  tabFiles.addEventListener('click', () => showFiles(currentRelDir));
  tabGit.addEventListener('click', showGit);
  showFiles(currentRelDir);
}
