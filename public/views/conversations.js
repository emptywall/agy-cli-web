import { api, attachImeTracker, state, switchView, toast } from '/lib/store.js';
import { escapeHtml, renderMarkdown } from '/lib/markdown.js';
import { resumeSessionInChat } from '/views/chat.js';

let selectedConvId = null;

export async function renderConversationsView(container) {
  container.innerHTML = `
    <div class="card">
      <div class="row gap-sm wrap">
        <input id="conv-search-input" type="text" placeholder="全文搜索历史会话标题/内容..." style="max-width:360px;" />
        <label class="row gap-xs muted"><input type="checkbox" id="conv-archived-chk" /> 包含已归档</label>
        <button id="conv-refresh-btn" class="btn btn-sm">刷新</button>
        <span id="conv-ls-badge" class="badge">检查 LS 连接...</span>
      </div>
    </div>
    <div class="split-pane">
      <div id="conv-list" class="card stack" style="overflow-y:auto;"></div>
      <div id="conv-detail" class="card stack" style="overflow-y:auto;">
        <div class="muted">选择左侧会话以查看注解操作、Transcript 日志及 Brain 产物（Implementation Plan / Walkthrough 等）。</div>
      </div>
    </div>`;

  const loadList = async () => {
    const q = document.getElementById('conv-search-input').value.trim();
    const includeArchived = document.getElementById('conv-archived-chk').checked;
    const listEl = document.getElementById('conv-list');
    listEl.innerHTML = '<div class="muted">加载会话列表...</div>';
    try {
      const data = await api(
        `/api/conversations?q=${encodeURIComponent(q)}&includeArchived=${includeArchived}`
      );
      const badge = document.getElementById('conv-ls-badge');
      badge.textContent = data.lsConnected ? 'ConversationService 已连接' : 'SQLite 只读索引模式';
      badge.className = `badge ${data.lsConnected ? 'green' : 'yellow'}`;

      const items = data.conversations || [];
      if (!items.length) {
        listEl.innerHTML = '<div class="muted">没有匹配的会话记录。</div>';
        return;
      }

      listEl.innerHTML = items
        .map(
          (c) => `
          <div class="list-item ${c.id === selectedConvId ? 'active' : ''}" data-cid="${escapeHtml(c.id)}">
            <div class="row" style="justify-content:space-between; gap:6px;">
              <div class="row gap-xs" style="min-width:0;">
                ${c.pinned ? '<span class="badge">置顶</span>' : ''}
                ${c.starred ? '<span class="badge yellow">星标</span>' : ''}
                <strong style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(c.title)}</strong>
              </div>
              <span class="badge">${escapeHtml(c.runState?.replace('RUN_STATE_', '') || c.source)}</span>
            </div>
            <div class="muted">${escapeHtml(c.id.slice(0, 12))} · ${escapeHtml(String(c.updateTime || '').slice(0, 19))}</div>
          </div>`
        )
        .join('');

      listEl.querySelectorAll('[data-cid]').forEach((el) =>
        el.addEventListener('click', () => loadDetails(el.dataset.cid, items.find((x) => x.id === el.dataset.cid)))
      );
    } catch (err) {
      listEl.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
    }
  };

  const loadDetails = async (convId, convObj) => {
    selectedConvId = convId;
    const detailEl = document.getElementById('conv-detail');
    detailEl.innerHTML = '<div class="muted">正在读取会话详情与产物...</div>';
    try {
      const details = await api(`/api/conversations/${encodeURIComponent(convId)}`);
      const artifacts = details.artifacts || [];
      const transcript = details.transcript || [];

      detailEl.innerHTML = `
        <div class="card-header wrap">
          <div>
            <div class="card-title">${escapeHtml(convObj?.title || convId)}</div>
            <div class="muted mono">${escapeHtml(convId)}</div>
          </div>
          <div class="row gap-xs wrap">
            <button class="btn btn-sm btn-primary" id="conv-resume-btn">在对话台恢复</button>
            <button class="btn btn-sm" id="conv-pin-btn">${convObj?.pinned ? '取消置顶' : '置顶'}</button>
            <button class="btn btn-sm" id="conv-star-btn">${convObj?.starred ? '取消星标' : '星标'}</button>
            <button class="btn btn-sm" id="conv-archive-btn">${convObj?.archived ? '取消归档' : '归档'}</button>
            <button class="btn btn-sm" id="conv-rename-btn">重命名</button>
            <button class="btn btn-sm btn-danger" id="conv-delete-btn">删除</button>
          </div>
        </div>

        <div class="stack">
          <div class="field-label">Brain 产物 (${artifacts.length})</div>
          <div class="row gap-xs wrap" id="artifact-chips">
            ${
              artifacts.length
                ? artifacts
                    .map(
                      (a) =>
                        `<button class="btn btn-sm mono" data-art="${escapeHtml(a.path)}">${escapeHtml(a.path)}</button>`
                    )
                    .join('')
                : '<span class="muted">无产物文件</span>'
            }
          </div>
          <div id="artifact-preview" class="card hidden" style="background:var(--code-bg);"></div>
        </div>

        <div class="stack">
          <div class="field-label">Transcript 最近记录 (${transcript.length} 条)</div>
          <div style="max-height:320px; overflow:auto; border:1px solid var(--border); border-radius:8px; padding:8px; background:var(--code-bg);">
            ${
              transcript.length
                ? transcript
                    .slice(-30)
                    .map(
                      (row) =>
                        `<pre class="mono" style="font-size:11px; border-bottom:1px solid var(--border); padding-bottom:6px; margin:0 0 6px; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word;">${escapeHtml(JSON.stringify(row))}</pre>`
                    )
                    .join('')
                : '<div class="muted">暂无 transcript.jsonl 日志</div>'
            }
          </div>
        </div>`;

      document.getElementById('conv-resume-btn').addEventListener('click', async () => {
        switchView('chat');
        await resumeSessionInChat(convId);
      });

      const patchConv = async (annotations) => {
        try {
          await api(`/api/conversations/${encodeURIComponent(convId)}`, {
            method: 'PATCH',
            body: annotations,
          });
          toast('会话状态已更新');
          await loadList();
        } catch (err) {
          toast(err.message, true);
        }
      };

      document.getElementById('conv-pin-btn').addEventListener('click', () => patchConv({ pinned: !convObj?.pinned }));
      document.getElementById('conv-star-btn').addEventListener('click', () => patchConv({ starred: !convObj?.starred }));
      document.getElementById('conv-archive-btn').addEventListener('click', () => patchConv({ archived: !convObj?.archived }));
      document.getElementById('conv-rename-btn').addEventListener('click', () => {
        const nextTitle = prompt('输入新标题:', convObj?.title || '');
        if (nextTitle !== null && nextTitle.trim()) patchConv({ title: nextTitle.trim() });
      });
      document.getElementById('conv-delete-btn').addEventListener('click', async () => {
        if (!confirm('确定永久删除该会话及其数据吗？')) return;
        try {
          await api(`/api/conversations/${encodeURIComponent(convId)}`, { method: 'DELETE' });
          toast('会话已删除');
          selectedConvId = null;
          await loadList();
        } catch (err) {
          toast(err.message, true);
        }
      });

      detailEl.querySelectorAll('[data-art]').forEach((btn) =>
        btn.addEventListener('click', async () => {
          const preview = document.getElementById('artifact-preview');
          preview.classList.remove('hidden');
          preview.innerHTML = '<div class="muted">读取中...</div>';
          try {
            const art = await api(
              `/api/conversations/${encodeURIComponent(convId)}/artifact?path=${encodeURIComponent(btn.dataset.art)}`
            );
            preview.innerHTML = `<div class="card-header"><span class="mono">${escapeHtml(art.path)}</span></div>${
              art.path.endsWith('.md')
                ? renderMarkdown(art.content)
                : `<pre class="mono" style="overflow:auto; max-width:100%;">${escapeHtml(art.content)}</pre>`
            }`;
          } catch (err) {
            preview.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
          }
        })
      );
    } catch (err) {
      detailEl.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
    }
  };

  document.getElementById('conv-refresh-btn').addEventListener('click', loadList);
  document.getElementById('conv-archived-chk').addEventListener('change', loadList);
  const convSearchInput = document.getElementById('conv-search-input');
  const isSearchComposing = attachImeTracker(convSearchInput);
  convSearchInput.addEventListener('keydown', (e) => {
    if (isSearchComposing(e)) return;
    if (e.key === 'Enter') loadList();
  });

  await loadList();
}
