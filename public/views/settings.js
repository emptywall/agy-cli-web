import { api, state, toast } from '/lib/store.js';
import { escapeHtml } from '/lib/markdown.js';

export async function renderSettingsView(container) {
  container.innerHTML = '<div class="muted">正在加载 settings.json 与全局配置...</div>';
  try {
    const [res, modelsRes] = await Promise.all([api('/api/settings'), api('/api/system/models')]);
    const s = res.settings || {};
    const gc = res.globalConfig?.config || {};
    const modelOptions = modelsRes.models || [];

    const boolChecked = (val, def = false) => ((val === undefined ? def : Boolean(val)) ? 'checked' : '');
    const listText = (arr) => (Array.isArray(arr) ? arr.join('\n') : '');

    container.innerHTML = `
      <div class="card">
        <div class="card-header wrap">
          <div>
            <div class="card-title">Antigravity CLI 配置 (settings.json)</div>
            <div class="muted mono">${escapeHtml(res.path || '')}</div>
          </div>
          <div class="row gap-xs">
            <button id="save-settings-form-btn" class="btn btn-primary">保存表单配置</button>
            <button id="reload-settings-btn" class="btn">重新加载</button>
          </div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card stack">
          <div class="card-title">执行策略与模型</div>
          <div>
            <label class="field-label">默认执行模式 (agentMode)</label>
            <select id="s-agentMode">
              <option value="">"" (Default)</option>
              <option value="auto">auto (Sandbox Auto)</option>
              <option value="accept-edits">accept-edits</option>
              <option value="plan">plan</option>
            </select>
          </div>
          <div>
            <label class="field-label">工具权限策略 (toolPermission)</label>
            <select id="s-toolPermission">
              <option value="request-review">request-review (默认)</option>
              <option value="proceed-in-sandbox">proceed-in-sandbox</option>
              <option value="always-proceed">always-proceed</option>
              <option value="strict">strict (每次都确认)</option>
            </select>
          </div>
          <div>
            <label class="field-label">Artifact 审批策略 (artifactReviewPolicy)</label>
            <select id="s-artifactReviewPolicy">
              <option value="asks-for-review">asks-for-review</option>
              <option value="agent-decides">agent-decides</option>
              <option value="always-proceed">always-proceed</option>
            </select>
          </div>
          <div>
            <label class="field-label">默认模型 (model)</label>
            <input id="s-model" type="text" list="settings-model-list" value="${escapeHtml(s.model || '')}" placeholder="留空使用系统默认" />
            <datalist id="settings-model-list">
              ${modelOptions.map((m) => `<option value="${escapeHtml(m.name)}">${escapeHtml(m.id)}</option>`).join('')}
            </datalist>
          </div>
          <div>
            <label class="field-label">模型提供方 (modelProvider)</label>
            <select id="s-modelProvider">
              <option value="">默认 (Antigravity 账号)</option>
              <option value="gemini">gemini (GEMINI_API_KEY 直连)</option>
            </select>
          </div>
          <label class="row gap-xs"><input type="checkbox" id="s-enableTerminalSandbox" ${boolChecked(s.enableTerminalSandbox, false)} /> 启用终端沙箱 (enableTerminalSandbox)</label>
          <label class="row gap-xs"><input type="checkbox" id="s-allowNonWorkspaceAccess" ${boolChecked(s.allowNonWorkspaceAccess, false)} /> 允许工作区外文件访问 (allowNonWorkspaceAccess)</label>
          <label class="row gap-xs"><input type="checkbox" id="s-useG1Credits" ${boolChecked(s.useG1Credits, false)} /> 配额耗尽后使用 AI Credits (useG1Credits)</label>
          <label class="row gap-xs"><input type="checkbox" id="s-disableSlashCommands" ${boolChecked(s.disableSlashCommands, false)} /> Headless 模式禁用斜杠命令扩展 (disableSlashCommands)</label>
        </div>

        <div class="card stack">
          <div class="card-title">交互与界面偏好</div>
          <div class="grid-2">
            <div>
              <label class="field-label">输出详细度 (verbosity)</label>
              <select id="s-verbosity">
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="low">low</option>
              </select>
            </div>
            <div>
              <label class="field-label">主题配色 (colorScheme)</label>
              <input id="s-colorScheme" type="text" value="${escapeHtml(s.colorScheme || '')}" placeholder="tokyo night / default" />
            </div>
            <div>
              <label class="field-label">备用屏幕模式 (altScreenMode)</label>
              <select id="s-altScreenMode">
                <option value="default">default</option>
                <option value="always">always</option>
                <option value="never">never</option>
              </select>
            </div>
            <div>
              <label class="field-label">输入队列行为 (queuedMessages)</label>
              <select id="s-queuedMessages">
                <option value="queue">queue (排队等待)</option>
                <option value="send-immediately">send-immediately (立即打断)</option>
              </select>
            </div>
            <div>
              <label class="field-label">编辑器模式 (editorMode)</label>
              <select id="s-editorMode">
                <option value="default">default</option>
                <option value="vim">vim</option>
              </select>
            </div>
            <div>
              <label class="field-label">外部编辑器 (editor)</label>
              <input id="s-editor" type="text" value="${escapeHtml(s.editor || 'auto')}" />
            </div>
            <div>
              <label class="field-label">历史记录条数 (historySize)</label>
              <input id="s-historySize" type="number" value="${escapeHtml(String(s.historySize ?? 2000))}" />
            </div>
            <div>
              <label class="field-label">会话分组 (pickerGrouping)</label>
              <select id="s-pickerGrouping">
                <option value="none">none</option>
                <option value="grouped">grouped</option>
              </select>
            </div>
          </div>
          <label class="row gap-xs"><input type="checkbox" id="s-notifications" ${boolChecked(s.notifications, false)} /> 启用通知 (notifications)</label>
          <label class="row gap-xs"><input type="checkbox" id="s-showTips" ${boolChecked(s.showTips, true)} /> 显示提示语 (showTips)</label>
          <label class="row gap-xs"><input type="checkbox" id="s-vimInsertFirst" ${boolChecked(s.vimInsertFirst, false)} /> Vim 默认进入 Insert 模式 (vimInsertFirst)</label>
          <label class="row gap-xs"><input type="checkbox" id="s-hideActiveItems" ${boolChecked(s.hideActiveItems, false)} /> 隐藏底部活动任务列表 (hideActiveItems)</label>
        </div>
      </div>

      <div class="grid-2">
        <div class="card stack">
          <div class="card-title">权限规则 (permissions: allow / ask / deny，每行一条)</div>
          <div><label class="field-label">Allow 规则</label><textarea id="s-perm-allow" class="mono" rows="4">${escapeHtml(listText(s.permissions?.allow))}</textarea></div>
          <div><label class="field-label">Ask 规则</label><textarea id="s-perm-ask" class="mono" rows="3">${escapeHtml(listText(s.permissions?.ask))}</textarea></div>
          <div><label class="field-label">Deny 规则</label><textarea id="s-perm-deny" class="mono" rows="3">${escapeHtml(listText(s.permissions?.deny))}</textarea></div>
        </div>

        <div class="card stack">
          <div class="card-title">受信任工作区 (trustedWorkspaces，每行一个路径)</div>
          <textarea id="s-trustedWorkspaces" class="mono" rows="5">${escapeHtml(listText(s.trustedWorkspaces))}</textarea>
          <div class="card-title" style="margin-top:6px;">高级 JSON 直编 (settings.json / config.json)</div>
          <div class="row gap-xs">
            <button id="save-raw-settings-btn" class="btn btn-sm">保存原始 settings.json</button>
            <button id="save-global-config-btn" class="btn btn-sm">保存 config.json</button>
          </div>
          <textarea id="s-raw-json" class="mono" rows="8">${escapeHtml(JSON.stringify(s, null, 2))}</textarea>
          <textarea id="gc-raw-json" class="mono" rows="5">${escapeHtml(JSON.stringify(gc, null, 2))}</textarea>
        </div>
      </div>`;

    // Set select values safely
    document.getElementById('s-agentMode').value = s.agentMode || '';
    document.getElementById('s-toolPermission').value = s.toolPermission || 'request-review';
    document.getElementById('s-artifactReviewPolicy').value = s.artifactReviewPolicy || 'asks-for-review';
    document.getElementById('s-modelProvider').value = s.modelProvider || '';
    document.getElementById('s-verbosity').value = s.verbosity || 'medium';
    document.getElementById('s-altScreenMode').value = s.altScreenMode || 'default';
    document.getElementById('s-queuedMessages').value = s.queuedMessages || 'queue';
    document.getElementById('s-editorMode').value = s.editorMode || 'default';
    document.getElementById('s-pickerGrouping').value = s.pickerGrouping || 'none';

    const splitLines = (id) =>
      document
        .getElementById(id)
        .value.split('\n')
        .map((x) => x.trim())
        .filter(Boolean);

    document.getElementById('reload-settings-btn').addEventListener('click', () => renderSettingsView(container));

    document.getElementById('save-settings-form-btn').addEventListener('click', async () => {
      const next = { ...s };
      const assignOrDelete = (k, val) => {
        if (val === '' || val === undefined) delete next[k];
        else next[k] = val;
      };
      assignOrDelete('agentMode', document.getElementById('s-agentMode').value);
      next.toolPermission = document.getElementById('s-toolPermission').value;
      next.artifactReviewPolicy = document.getElementById('s-artifactReviewPolicy').value;
      assignOrDelete('model', document.getElementById('s-model').value.trim());
      assignOrDelete('modelProvider', document.getElementById('s-modelProvider').value);
      next.enableTerminalSandbox = document.getElementById('s-enableTerminalSandbox').checked;
      next.allowNonWorkspaceAccess = document.getElementById('s-allowNonWorkspaceAccess').checked;
      next.useG1Credits = document.getElementById('s-useG1Credits').checked;
      next.disableSlashCommands = document.getElementById('s-disableSlashCommands').checked;
      next.verbosity = document.getElementById('s-verbosity').value;
      assignOrDelete('colorScheme', document.getElementById('s-colorScheme').value.trim());
      next.altScreenMode = document.getElementById('s-altScreenMode').value;
      next.queuedMessages = document.getElementById('s-queuedMessages').value;
      next.editorMode = document.getElementById('s-editorMode').value;
      next.editor = document.getElementById('s-editor').value.trim() || 'auto';
      next.historySize = parseInt(document.getElementById('s-historySize').value, 10) || 2000;
      next.pickerGrouping = document.getElementById('s-pickerGrouping').value;
      next.notifications = document.getElementById('s-notifications').checked;
      next.showTips = document.getElementById('s-showTips').checked;
      next.vimInsertFirst = document.getElementById('s-vimInsertFirst').checked;
      next.hideActiveItems = document.getElementById('s-hideActiveItems').checked;
      next.permissions = {
        ...(s.permissions || {}),
        allow: splitLines('s-perm-allow'),
        ask: splitLines('s-perm-ask'),
        deny: splitLines('s-perm-deny'),
      };
      next.trustedWorkspaces = splitLines('s-trustedWorkspaces');

      try {
        await api('/api/settings', { method: 'PUT', body: { settings: next } });
        toast('settings.json 已保存');
        renderSettingsView(container);
      } catch (err) {
        toast(err.message, true);
      }
    });

    document.getElementById('save-raw-settings-btn').addEventListener('click', async () => {
      try {
        const parsed = JSON.parse(document.getElementById('s-raw-json').value);
        await api('/api/settings', { method: 'PUT', body: { settings: parsed } });
        toast('原始 settings.json 已保存');
        renderSettingsView(container);
      } catch (err) {
        toast(err.message, true);
      }
    });

    document.getElementById('save-global-config-btn').addEventListener('click', async () => {
      try {
        const parsed = JSON.parse(document.getElementById('gc-raw-json').value);
        await api('/api/global-config', { method: 'PUT', body: { config: parsed } });
        toast('config.json 已保存');
        renderSettingsView(container);
      } catch (err) {
        toast(err.message, true);
      }
    });
  } catch (err) {
    container.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
  }
}
