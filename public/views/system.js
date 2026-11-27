import { api, state, toast } from '/lib/store.js';
import { escapeHtml } from '/lib/markdown.js';

export async function renderSystemView(container) {
  container.innerHTML = '<div class="muted">正在收集系统、模型、Agent 与 Remote Control 状态...</div>';
  try {
    const [info, models, agents, changelog] = await Promise.all([
      api('/api/system/info'),
      api('/api/system/models'),
      api('/api/system/agents'),
      api('/api/system/changelog'),
    ]);

    const rcActive = info.remoteControl?.active;

    container.innerHTML = `
      <div class="grid-2">
        <div class="card stack">
          <div class="card-header"><span class="card-title">CLI 运行环境</span></div>
          <div><strong>CLI 版本:</strong> <span class="mono">${escapeHtml(info.version || 'unknown')}</span></div>
          <div><strong>默认工作区:</strong> <span class="mono">${escapeHtml(info.defaultWorkspace)}</span></div>
          <div><strong>数据目录:</strong> <span class="mono">${escapeHtml(info.env?.appDataDir || '')}</span></div>
          <div><strong>LS 地址:</strong> <span class="mono">${escapeHtml(info.env?.lsAddress || '未附着 (独立模式)')}</span></div>
          <div><strong>ACP 引擎:</strong> <span class="badge ${info.acp?.initialized ? 'green' : 'yellow'}">${info.acp?.initialized ? `运行中 (PID ${info.acp.pid})` : '待机'}</span></div>
          <div class="row gap-xs wrap" style="margin-top:6px;">
            <button id="sys-acp-restart-btn" class="btn btn-sm">初始化 / 重启 ACP</button>
            <button id="sys-cli-update-btn" class="btn btn-sm btn-primary">检查并升级 CLI (agy update)</button>
            <button id="sys-cli-install-btn" class="btn btn-sm">配置 PATH 环境 (agy install)</button>
            <button id="sys-logout-btn" class="btn btn-sm btn-danger">注销 Google 账号 (auth/logout)</button>
          </div>
          <pre id="sys-env-out" class="mono hidden" style="margin:6px 0 0; font-size:12px; background:var(--code-bg); padding:10px; border-radius:8px; max-height:220px; overflow:auto; white-space:pre-wrap;"></pre>
        </div>

        <div class="card stack">
          <div class="card-header">
            <span class="card-title">Remote Control 守护进程</span>
            <span class="badge ${rcActive ? 'green' : 'yellow'}">${rcActive ? 'Active' : 'Inactive'}</span>
          </div>
          <pre class="mono" style="margin:0; font-size:12px; background:var(--code-bg); padding:10px; border-radius:8px; overflow:auto;">${escapeHtml(info.remoteControl?.raw || '')}</pre>
          <div class="row gap-xs wrap">
            <input id="rc-name-input" type="text" placeholder="实例名 (可选, 如 devbox-1)" style="max-width:220px;" />
            <button id="rc-start-btn" class="btn btn-sm btn-primary">启动 (start)</button>
            <button id="rc-stop-btn" class="btn btn-sm btn-danger">停止 (stop)</button>
          </div>
        </div>
      </div>

      <div class="card stack">
        <div class="card-header"><span class="card-title">快速 CLI 命令执行器 (agy -p)</span></div>
        <div class="row gap-xs wrap">
          <button class="btn btn-sm" data-quick-cmd="/usage">/usage (模型配额)</button>
          <button class="btn btn-sm" data-quick-cmd="/credits">/credits (AI Credits)</button>
          <button class="btn btn-sm" data-quick-cmd="/model">/model (模型信息)</button>
          <input id="sys-cli-input" type="text" placeholder="输入单次命令或提示词 (如 /usage)..." style="max-width:340px;" />
          <button id="sys-cli-run-btn" class="btn btn-sm btn-primary">执行</button>
        </div>
        <pre id="sys-cli-out" class="mono hidden" style="margin:0; font-size:12px; background:var(--code-bg); padding:10px; border-radius:8px; overflow:auto; max-height:240px;"></pre>
      </div>

      <div class="grid-2">
        <div class="card stack">
          <div class="card-title">可用模型 (agy models: ${(models.models || []).length})</div>
          <div style="max-height:260px; overflow:auto;" class="stack">
            ${(models.models || [])
              .map(
                (m) =>
                  `<div class="row" style="justify-content:space-between; border-bottom:1px solid var(--border); padding-bottom:4px;"><span class="mono">${escapeHtml(m.id)}</span><span class="muted">${escapeHtml(m.name)}</span></div>`
              )
              .join('')}
          </div>
        </div>

        <div class="card stack">
          <div class="card-title">自定义 Agents (agy agents: ${(agents.agents || []).length})</div>
          <div style="max-height:260px; overflow:auto;" class="stack">
            ${
              (agents.agents || []).length
                ? agents.agents
                    .map(
                      (a) =>
                        `<div class="list-item" style="cursor:default;"><strong>${escapeHtml(a.id)}</strong><span class="muted">${escapeHtml(a.description)}</span></div>`
                    )
                    .join('')
                : '<div class="muted">暂无自定义 Agent</div>'
            }
          </div>
        </div>
      </div>

      <div class="card stack">
        <div class="card-title">CLI Changelog</div>
        <pre class="mono" style="margin:0; font-size:12px; background:var(--code-bg); padding:10px; border-radius:8px; max-height:320px; overflow:auto; white-space:pre-wrap;">${escapeHtml(changelog.changelog || '')}</pre>
      </div>`;

    document.getElementById('sys-acp-restart-btn').addEventListener('click', async () => {
      await api('/api/acp/start', { method: 'POST', body: {} });
      toast('ACP 引擎已启动');
      renderSystemView(container);
    });

    const envOut = document.getElementById('sys-env-out');
    const updateBtn = document.getElementById('sys-cli-update-btn');
    updateBtn?.addEventListener('click', async () => {
      updateBtn.disabled = true;
      envOut.classList.remove('hidden');
      envOut.textContent = '正在执行 agy update，请稍候...';
      try {
        const res = await api('/api/system/update', { method: 'POST', body: {} });
        envOut.textContent = res.output || res.stdout || res.stderr || 'CLI 已检查更新';
        if (res.version) {
          const badge = document.getElementById('cli-version-badge');
          if (badge) badge.textContent = `CLI ${res.version}`;
        }
        toast('CLI 更新检查完成');
      } catch (err) {
        envOut.textContent = `更新失败: ${err.message}`;
        toast(`CLI 更新失败: ${err.message}`, true);
      } finally {
        updateBtn.disabled = false;
      }
    });

    const installBtn = document.getElementById('sys-cli-install-btn');
    installBtn?.addEventListener('click', async () => {
      installBtn.disabled = true;
      envOut.classList.remove('hidden');
      envOut.textContent = '正在执行 agy install 配置 PATH...';
      try {
        const res = await api('/api/system/install', { method: 'POST', body: {} });
        envOut.textContent = res.output || res.stdout || res.stderr || 'PATH 配置完成';
        toast('CLI 环境安装配置完成');
      } catch (err) {
        envOut.textContent = `配置失败: ${err.message}`;
        toast(`配置失败: ${err.message}`, true);
      } finally {
        installBtn.disabled = false;
      }
    });

    document.getElementById('sys-logout-btn').addEventListener('click', async () => {
      if (!confirm('确定要注销当前 Antigravity CLI 账号吗？')) return;
      await api('/api/acp/logout', { method: 'POST' });
      toast('已注销登录');
    });

    document.getElementById('rc-start-btn').addEventListener('click', async () => {
      try {
        await api('/api/system/remote-control', {
          method: 'POST',
          body: { action: 'start', name: document.getElementById('rc-name-input').value.trim() },
        });
        toast('Remote Control 已启动');
        renderSystemView(container);
      } catch (err) {
        toast(err.message, true);
      }
    });

    document.getElementById('rc-stop-btn').addEventListener('click', async () => {
      try {
        await api('/api/system/remote-control', { method: 'POST', body: { action: 'stop' } });
        toast('Remote Control 已停止');
        renderSystemView(container);
      } catch (err) {
        toast(err.message, true);
      }
    });

    const runQuick = async (cmd) => {
      const out = document.getElementById('sys-cli-out');
      out.classList.remove('hidden');
      out.textContent = `正在执行 ${cmd}...`;
      try {
        const res = await api('/api/cli/run', {
          method: 'POST',
          body: { prompt: cmd, cwd: state.workspace },
        });
        out.textContent = res.stdout || res.stderr || '(无输出)';
      } catch (err) {
        out.textContent = `错误: ${err.message}`;
      }
    };

    container.querySelectorAll('[data-quick-cmd]').forEach((btn) =>
      btn.addEventListener('click', () => runQuick(btn.dataset.quickCmd))
    );
    document.getElementById('sys-cli-run-btn').addEventListener('click', () => {
      const v = document.getElementById('sys-cli-input').value.trim();
      if (v) runQuick(v);
    });
  } catch (err) {
    container.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
  }
}
