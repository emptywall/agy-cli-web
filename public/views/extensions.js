import { api, state, toast } from '/lib/store.js';
import { escapeHtml } from '/lib/markdown.js';

let activeTab = 'mcp';

export async function renderExtensionsView(container) {
  container.innerHTML = `
    <div class="tabs" id="ext-tabs">
      <button class="tab-btn ${activeTab === 'mcp' ? 'active' : ''}" data-tab="mcp">MCP Servers</button>
      <button class="tab-btn ${activeTab === 'plugins' ? 'active' : ''}" data-tab="plugins">Plugins</button>
      <button class="tab-btn ${activeTab === 'skills' ? 'active' : ''}" data-tab="skills">Skills</button>
      <button class="tab-btn ${activeTab === 'rules' ? 'active' : ''}" data-tab="rules">Rules (GEMINI/AGENTS.md)</button>
      <button class="tab-btn ${activeTab === 'hooks' ? 'active' : ''}" data-tab="hooks">Lifecycle Hooks</button>
    </div>
    <div id="ext-body" class="stack" style="flex:1; min-height:0;"></div>`;

  document.getElementById('ext-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    activeTab = btn.dataset.tab;
    renderExtensionsView(container);
  });

  const bodyEl = document.getElementById('ext-body');
  if (activeTab === 'mcp') return renderMcpTab(bodyEl);
  if (activeTab === 'plugins') return renderPluginsTab(bodyEl);
  if (activeTab === 'skills') return renderSkillsTab(bodyEl);
  if (activeTab === 'rules') return renderRulesTab(bodyEl);
  if (activeTab === 'hooks') return renderHooksTab(bodyEl);
}

async function renderMcpTab(el) {
  el.innerHTML = '<div class="muted">加载 MCP 配置...</div>';
  try {
    const data = await api('/api/mcp');
    const servers = Object.entries(data.config?.mcpServers || {});
    el.innerHTML = `
      <div class="grid-2">
        <div class="card stack">
          <div class="card-header"><span class="card-title">添加 MCP Server (agy mcp add)</span></div>
          <form id="mcp-add-form" class="stack">
            <div class="grid-2">
              <div><label class="field-label">名称</label><input id="mcp-name" type="text" placeholder="my-server" required /></div>
              <div><label class="field-label">传输类型</label>
                <select id="mcp-type"><option value="stdio">stdio (本地命令)</option><option value="http">http (Streamable HTTP)</option></select>
              </div>
            </div>
            <div><label class="field-label">命令或 URL</label><input id="mcp-target" type="text" placeholder="npx 或 https://example.com/mcp" required /></div>
            <div><label class="field-label">参数 (空格分隔，仅 stdio)</label><input id="mcp-args" type="text" placeholder="-y @modelcontextprotocol/server-filesystem /work" /></div>
            <div><label class="field-label">环境变量 / Headers (每行一条 KEY=VAL 或 Key: Val)</label><textarea id="mcp-extra" rows="3" placeholder="API_KEY=xxx"></textarea></div>
            <button type="submit" class="btn btn-primary">添加 / 更新 MCP Server</button>
          </form>
        </div>

        <div class="card stack">
          <div class="card-header">
            <span class="card-title">CLI 输出 (agy mcp list)</span>
            <button id="mcp-refresh-btn" class="btn btn-sm">刷新</button>
          </div>
          <pre class="mono" style="margin:0; font-size:12px; background:var(--code-bg); padding:10px; border-radius:8px; overflow:auto;">${escapeHtml(data.output || '')}</pre>
          <div class="field-label">已配置服务器 (${servers.length})</div>
          <div class="stack">
            ${
              servers.length
                ? servers
                    .map(
                      ([name, cfg]) => `
                <div class="list-item" style="cursor:default;">
                  <div class="row" style="justify-content:space-between;">
                    <strong>${escapeHtml(name)}</strong>
                    <div class="row gap-xs">
                      <button class="btn btn-sm" data-mcp-act="enable" data-name="${escapeHtml(name)}">启用</button>
                      <button class="btn btn-sm" data-mcp-act="disable" data-name="${escapeHtml(name)}">禁用</button>
                      <button class="btn btn-sm btn-danger" data-mcp-act="remove" data-name="${escapeHtml(name)}">移除</button>
                    </div>
                  </div>
                  <div class="muted mono">${escapeHtml(cfg.url || cfg.serverUrl || [cfg.command, ...(cfg.args || [])].join(' '))}</div>
                </div>`
                    )
                    .join('')
                : '<div class="muted">暂无配置的 MCP Server</div>'
            }
          </div>
        </div>
      </div>

      <div class="card stack">
        <div class="card-header">
          <span class="card-title">原始 mcp_config.json (${escapeHtml(data.configPath || '')})</span>
          <button id="mcp-save-raw-btn" class="btn btn-sm btn-primary">保存 JSON</button>
        </div>
        <textarea id="mcp-raw-json" class="mono" rows="10">${escapeHtml(JSON.stringify(data.config || { mcpServers: {} }, null, 2))}</textarea>
      </div>`;

    document.getElementById('mcp-refresh-btn').addEventListener('click', () => renderMcpTab(el));
    document.getElementById('mcp-add-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const type = document.getElementById('mcp-type').value;
      const rawArgs = document.getElementById('mcp-args').value.trim();
      const extraLines = document
        .getElementById('mcp-extra')
        .value.split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        await api('/api/mcp/add', {
          method: 'POST',
          body: {
            name: document.getElementById('mcp-name').value.trim(),
            type,
            commandOrUrl: document.getElementById('mcp-target').value.trim(),
            args: rawArgs ? rawArgs.split(/\s+/) : [],
            env: type === 'stdio' ? extraLines : [],
            headers: type === 'http' ? extraLines : [],
          },
        });
        toast('MCP Server 已配置');
        renderMcpTab(el);
      } catch (err) {
        toast(err.message, true);
      }
    });

    el.querySelectorAll('[data-mcp-act]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api('/api/mcp/action', {
            method: 'POST',
            body: { action: btn.dataset.mcpAct, name: btn.dataset.name },
          });
          toast(`已执行 ${btn.dataset.mcpAct}: ${btn.dataset.name}`);
          renderMcpTab(el);
        } catch (err) {
          toast(err.message, true);
        }
      })
    );

    document.getElementById('mcp-save-raw-btn').addEventListener('click', async () => {
      try {
        const parsed = JSON.parse(document.getElementById('mcp-raw-json').value);
        await api('/api/mcp/config', { method: 'PUT', body: { config: parsed } });
        toast('mcp_config.json 已保存');
        renderMcpTab(el);
      } catch (err) {
        toast(err.message, true);
      }
    });
  } catch (err) {
    el.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
  }
}

async function renderPluginsTab(el) {
  el.innerHTML = '<div class="muted">加载插件列表...</div>';
  try {
    const [cliRes, customRes] = await Promise.all([
      api('/api/plugins'),
      api(`/api/customizations?workspace=${encodeURIComponent(state.workspace)}`),
    ]);
    const installed = cliRes.plugins || [];
    const discovered = customRes.plugins || [];

    el.innerHTML = `
      <div class="card stack">
        <div class="card-header"><span class="card-title">安装 / 导入 / 校验插件 (agy plugin)</span></div>
        <div class="row gap-sm wrap">
          <input id="plugin-target-input" type="text" placeholder="plugin[@marketplace] 或目录/URL/路径" style="max-width:420px;" />
          <button id="plugin-install-btn" class="btn btn-primary">安装 (install)</button>
          <button id="plugin-validate-btn" class="btn">校验 (validate)</button>
          <button id="plugin-import-btn" class="btn">导入 (import)</button>
        </div>
        <pre id="plugin-action-out" class="mono hidden" style="background:var(--code-bg); padding:10px; border-radius:8px; margin:0; font-size:12px; overflow:auto;"></pre>
      </div>

      <div class="grid-2">
        <div class="card stack">
          <div class="card-header"><span class="card-title">已安装插件 (${installed.length})</span></div>
          ${
            installed.length
              ? installed
                  .map(
                    (p) => `
              <div class="list-item" style="cursor:default;">
                <div class="row" style="justify-content:space-between;">
                  <strong>${escapeHtml(p.name || p.id || JSON.stringify(p))}</strong>
                  <div class="row gap-xs">
                    <button class="btn btn-sm" data-plg-act="enable" data-name="${escapeHtml(p.name || p.id)}">启用</button>
                    <button class="btn btn-sm" data-plg-act="disable" data-name="${escapeHtml(p.name || p.id)}">禁用</button>
                    <button class="btn btn-sm btn-danger" data-plg-act="uninstall" data-name="${escapeHtml(p.name || p.id)}">卸载</button>
                  </div>
                </div>
                <div class="muted mono">${escapeHtml(JSON.stringify(p))}</div>
              </div>`
                  )
                  .join('')
              : '<div class="muted">暂无通过 agy plugin install 安装的外部插件</div>'
          }
        </div>

        <div class="card stack">
          <div class="card-header"><span class="card-title">发现的插件 (工作区/全局/内置: ${discovered.length})</span></div>
          ${discovered
            .map(
              (p) => `
            <div class="list-item" style="cursor:default;">
              <div class="row" style="justify-content:space-between;">
                <strong>${escapeHtml(p.name)}</strong>
                <div class="row gap-xs">
                  <span class="badge">${escapeHtml(p.scope)}</span>
                  <button class="btn btn-sm" data-plg-act="enable" data-name="${escapeHtml(p.dirName)}">启用</button>
                  <button class="btn btn-sm" data-plg-act="disable" data-name="${escapeHtml(p.dirName)}">禁用</button>
                </div>
              </div>
              <div class="muted mono">${escapeHtml(p.path)}</div>
            </div>`
            )
            .join('')}
        </div>
      </div>`;

    const runAction = async (action, target) => {
      const out = document.getElementById('plugin-action-out');
      try {
        const res = await api('/api/plugins/action', { method: 'POST', body: { action, target } });
        out.classList.remove('hidden');
        out.textContent = res.stdout || res.stderr || '完成';
        toast(`插件操作 ${action} 完成`);
        if (['install', 'uninstall', 'enable', 'disable', 'import'].includes(action)) {
          renderPluginsTab(el);
        }
      } catch (err) {
        toast(err.message, true);
      }
    };

    document.getElementById('plugin-install-btn').addEventListener('click', () =>
      runAction('install', document.getElementById('plugin-target-input').value.trim())
    );
    document.getElementById('plugin-validate-btn').addEventListener('click', () =>
      runAction('validate', document.getElementById('plugin-target-input').value.trim())
    );
    document.getElementById('plugin-import-btn').addEventListener('click', () =>
      runAction('import', document.getElementById('plugin-target-input').value.trim())
    );

    el.querySelectorAll('[data-plg-act]').forEach((btn) =>
      btn.addEventListener('click', () => runAction(btn.dataset.plgAct, btn.dataset.name))
    );
  } catch (err) {
    el.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
  }
}

async function renderCustomizationEditor(el, kind) {
  el.innerHTML = '<div class="muted">扫描自定义配置...</div>';
  const data = await api(`/api/customizations?workspace=${encodeURIComponent(state.workspace)}`);
  const items = kind === 'skill' ? data.skills : data.rules;

  el.innerHTML = `
    <div class="split-pane">
      <div class="card stack" style="overflow-y:auto;">
        <div class="card-header">
          <span class="card-title">${kind === 'skill' ? 'Skills' : 'Rules'} (${items.length})</span>
          <button id="cust-new-btn" class="btn btn-sm btn-primary">+ 新建</button>
        </div>
        ${items
          .map(
            (it) => `
          <div class="list-item" data-cpath="${escapeHtml(it.path)}">
            <div class="row" style="justify-content:space-between;">
              <strong>${escapeHtml(it.name)}</strong>
              <span class="badge ${it.scope === 'builtin' ? 'purple' : 'green'}">${escapeHtml(it.scope)}</span>
            </div>
            <div class="muted">${escapeHtml(it.description || it.path)}</div>
          </div>`
          )
          .join('')}
      </div>
      <div id="cust-editor-pane" class="card stack">
        <div class="muted">选择左侧条目查看或编辑，或点击「+ 新建」创建工作区/全局 ${kind === 'skill' ? 'Skill' : 'Rule'}。</div>
      </div>
    </div>`;

  const editorPane = document.getElementById('cust-editor-pane');

  const openFile = async (filePath) => {
    const file = await api(
      `/api/customizations/file?path=${encodeURIComponent(filePath)}&workspace=${encodeURIComponent(state.workspace)}`
    );
    editorPane.innerHTML = `
      <div class="card-header wrap">
        <div><div class="card-title mono">${escapeHtml(file.path)}</div><span class="badge">${file.writable ? '可读写' : '内置只读'}</span></div>
        <div class="row gap-xs">
          ${file.writable ? '<button id="cust-save-btn" class="btn btn-sm btn-primary">保存</button>' : ''}
          ${file.writable ? '<button id="cust-del-btn" class="btn btn-sm btn-danger">删除</button>' : ''}
        </div>
      </div>
      <textarea id="cust-content" class="mono" style="flex:1; min-height:380px;" ${file.writable ? '' : 'readonly'}>${escapeHtml(file.content)}</textarea>`;

    document.getElementById('cust-save-btn')?.addEventListener('click', async () => {
      try {
        await api('/api/customizations/file', {
          method: 'PUT',
          body: { filePath: file.path, content: document.getElementById('cust-content').value, workspaceDir: state.workspace },
        });
        toast('已保存');
      } catch (err) {
        toast(err.message, true);
      }
    });
    document.getElementById('cust-del-btn')?.addEventListener('click', async () => {
      if (!confirm(`确定删除 ${file.path} 吗？`)) return;
      await api(`/api/customizations/file?path=${encodeURIComponent(file.path)}&workspace=${encodeURIComponent(state.workspace)}`, {
        method: 'DELETE',
      });
      toast('已删除');
      renderCustomizationEditor(el, kind);
    });
  };

  el.querySelectorAll('[data-cpath]').forEach((item) =>
    item.addEventListener('click', () => openFile(item.dataset.cpath))
  );

  document.getElementById('cust-new-btn').addEventListener('click', () => {
    const template =
      kind === 'skill'
        ? `---\nname: my-custom-skill\ndescription: Describe when the agent should use this skill.\n---\n\n# My Custom Skill\n\n1. Step one\n`
        : `# Workspace Guidelines\n\n- Follow project coding conventions.\n`;
    editorPane.innerHTML = `
      <div class="card-header"><span class="card-title">新建 ${kind === 'skill' ? 'Skill' : 'Rule'}</span></div>
      <div class="grid-2">
        <div><label class="field-label">作用域</label>
          <select id="new-cust-scope"><option value="workspace">Workspace (.agents)</option><option value="global">Global (~/.gemini/config)</option></select>
        </div>
        <div><label class="field-label">名称</label><input id="new-cust-name" type="text" placeholder="${kind === 'skill' ? 'my-skill' : 'GEMINI.md 或 coding-style.md'}" /></div>
      </div>
      <textarea id="new-cust-content" class="mono" style="min-height:300px;">${escapeHtml(template)}</textarea>
      <button id="new-cust-create-btn" class="btn btn-primary">创建并保存</button>`;

    document.getElementById('new-cust-create-btn').addEventListener('click', async () => {
      try {
        await api('/api/customizations/file', {
          method: 'PUT',
          body: {
            type: kind,
            scope: document.getElementById('new-cust-scope').value,
            name: document.getElementById('new-cust-name').value.trim(),
            content: document.getElementById('new-cust-content').value,
            workspaceDir: state.workspace,
          },
        });
        toast('创建成功');
        renderCustomizationEditor(el, kind);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
}

function renderSkillsTab(el) {
  return renderCustomizationEditor(el, 'skill');
}

function renderRulesTab(el) {
  return renderCustomizationEditor(el, 'rule');
}

async function renderHooksTab(el) {
  el.innerHTML = '<div class="muted">加载 Lifecycle Hooks...</div>';
  const data = await api(`/api/customizations?workspace=${encodeURIComponent(state.workspace)}`);
  const hooksList = data.hooks || [];
  const wsHooks = hooksList.find((h) => h.scope === 'workspace');
  const defaultTemplate = {
    'example-lint': {
      enabled: false,
      PostToolUse: [
        {
          matcher: 'write_file|edit_file',
          hooks: [{ type: 'command', command: './scripts/lint.sh', timeout: 10 }],
        },
      ],
    },
  };

  el.innerHTML = `
    <div class="card stack">
      <div class="card-header">
        <div>
          <div class="card-title">Workspace Lifecycle Hooks (.agents/hooks.json)</div>
          <div class="muted">支持 SessionStart / PreToolUse / PostToolUse / PreInvocation / PostInvocation / Stop</div>
        </div>
        <div class="row gap-xs">
          <select id="hooks-scope-select" style="width:auto;">
            <option value="workspace">Workspace (.agents/hooks.json)</option>
            <option value="global">Global (~/.gemini/config/hooks.json)</option>
          </select>
          <button id="hooks-save-btn" class="btn btn-primary">保存 hooks.json</button>
        </div>
      </div>
      <textarea id="hooks-json-editor" class="mono" rows="16">${escapeHtml(JSON.stringify(wsHooks?.entries || defaultTemplate, null, 2))}</textarea>
    </div>`;

  const sel = document.getElementById('hooks-scope-select');
  const ed = document.getElementById('hooks-json-editor');
  sel.addEventListener('change', () => {
    const found = hooksList.find((h) => h.scope === sel.value);
    ed.value = JSON.stringify(found?.entries || defaultTemplate, null, 2);
  });

  document.getElementById('hooks-save-btn').addEventListener('click', async () => {
    try {
      JSON.parse(ed.value);
      await api('/api/customizations/file', {
        method: 'PUT',
        body: {
          type: 'hooks',
          scope: sel.value,
          content: ed.value,
          workspaceDir: state.workspace,
        },
      });
      toast('hooks.json 已保存并校验通过');
    } catch (err) {
      toast(err.message, true);
    }
  });
}
