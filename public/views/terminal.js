import { attachImeTracker, state, toast } from '/lib/store.js';

let activeWs = null;
let termBuffer = '';

function stripVtForDisplay(chunk, current) {
  let out = current;
  // Handle basic clear screen
  if (chunk.includes('\x1b[2J')) {
    const idx = chunk.lastIndexOf('\x1b[2J');
    out = '';
    chunk = chunk.slice(idx + 4);
  }
  // Strip CSI & OSC sequences cleanly for readable fallback terminal view
  const cleaned = chunk
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '');

  for (const ch of cleaned) {
    if (ch === '\b' || ch === '\x7f') {
      out = out.slice(0, -1);
    } else {
      out += ch;
    }
  }
  if (out.length > 60000) {
    out = out.slice(-60000);
  }
  return out;
}

export function renderTerminalView(container) {
  container.innerHTML = `
    <div class="card" style="padding:10px 14px;">
      <div class="row gap-xs wrap" style="justify-content:space-between;">
        <div class="row gap-xs wrap">
          <button id="term-start-agy" class="btn btn-sm btn-primary">启动 agy 交互 TUI</button>
          <button id="term-start-bash" class="btn btn-sm">启动 Bash Shell</button>
          <button id="term-disconnect" class="btn btn-sm btn-danger" disabled>断开</button>
          <span id="term-status" class="badge">未连接</span>
        </div>
        <div class="row gap-xs wrap">
          <button class="btn btn-sm" data-seq="\x03">Ctrl+C</button>
          <button class="btn btn-sm" data-seq="\x04">Ctrl+D</button>
          <button class="btn btn-sm" data-seq="\x1b[Z">Shift+Tab</button>
          <button class="btn btn-sm" data-seq="\x1b">Esc</button>
          <button class="btn btn-sm" id="term-clear-btn">清屏</button>
        </div>
      </div>
    </div>
    <div class="muted">提示：点击下方黑色终端区域即可直接键盘输入（支持方向键、Tab、Ctrl+C/D、粘贴，或用底部快捷命令行发送文本）。适用于 <code>/context</code>、<code>/diff</code>、<code>/swarm board</code>、<code>/config</code> 等 TUI 原生界面。</div>
    <pre id="terminal-screen" class="terminal-screen" tabindex="0">点击「启动 agy 交互 TUI」或「启动 Bash Shell」建立实时 PTY 连接...</pre>
    <div class="row gap-xs">
      <input id="term-line-input" type="text" placeholder="在此输入整行命令或斜杠指令后回车发送（如 /usage, /context, ls -la）..." />
      <button id="term-send-line-btn" class="btn btn-primary">发送行</button>
    </div>`;

  const screen = document.getElementById('terminal-screen');
  const statusBadge = document.getElementById('term-status');
  const disconnectBtn = document.getElementById('term-disconnect');

  const sendInput = (data) => {
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      activeWs.send(JSON.stringify({ type: 'input', data }));
    }
  };

  const connect = (mode) => {
    if (activeWs) {
      activeWs.close();
      activeWs = null;
    }
    termBuffer = '';
    screen.textContent = `正在连接 ${mode} PTY...\n`;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tokenParam = state.token ? `&token=${encodeURIComponent(state.token)}` : '';
    const url = `${proto}//${window.location.host}/ws/terminal?mode=${encodeURIComponent(mode)}&cwd=${encodeURIComponent(state.workspace)}&cols=110&rows=34${tokenParam}`;

    const ws = new WebSocket(url);
    activeWs = ws;

    ws.onopen = () => {
      statusBadge.textContent = `已连接 (${mode})`;
      statusBadge.className = 'badge green';
      disconnectBtn.disabled = false;
      screen.focus();
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'output') {
          termBuffer = stripVtForDisplay(msg.data, termBuffer);
          screen.textContent = termBuffer;
          screen.scrollTop = screen.scrollHeight;
        } else if (msg.type === 'exit') {
          termBuffer += `\n[进程已退出 code=${msg.code}]\n`;
          screen.textContent = termBuffer;
        }
      } catch {}
    };

    ws.onclose = () => {
      statusBadge.textContent = '已断开';
      statusBadge.className = 'badge';
      disconnectBtn.disabled = true;
      if (activeWs === ws) activeWs = null;
    };

    ws.onerror = () => {
      toast('终端 WebSocket 连接失败', true);
    };
  };

  document.getElementById('term-start-agy').addEventListener('click', () => connect('agy'));
  document.getElementById('term-start-bash').addEventListener('click', () => connect('bash'));
  disconnectBtn.addEventListener('click', () => activeWs?.close());
  document.getElementById('term-clear-btn').addEventListener('click', () => {
    termBuffer = '';
    screen.textContent = '';
  });

  container.querySelectorAll('[data-seq]').forEach((btn) =>
    btn.addEventListener('click', () => {
      sendInput(btn.dataset.seq);
      screen.focus();
    })
  );

  const lineInput = document.getElementById('term-line-input');
  const sendLine = () => {
    if (!activeWs || activeWs.readyState !== WebSocket.OPEN) {
      toast('请先连接终端', true);
      return;
    }
    sendInput(`${lineInput.value}\r`);
    lineInput.value = '';
  };
  document.getElementById('term-send-line-btn').addEventListener('click', sendLine);
  const isLineComposing = attachImeTracker(lineInput);
  lineInput.addEventListener('keydown', (e) => {
    if (isLineComposing(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      sendLine();
    }
  });

  const isScreenComposing = attachImeTracker(screen);
  screen.addEventListener('keydown', (e) => {
    if (isScreenComposing(e)) return;
    if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return;
    if (e.ctrlKey && e.key.length === 1) {
      const code = e.key.toUpperCase().charCodeAt(0) - 64;
      if (code >= 1 && code <= 26) {
        e.preventDefault();
        sendInput(String.fromCharCode(code));
        return;
      }
    }
    const keyMap = {
      Enter: '\r',
      Backspace: '\x7f',
      Tab: e.shiftKey ? '\x1b[Z' : '\t',
      Escape: '\x1b',
      ArrowUp: '\x1b[A',
      ArrowDown: '\x1b[B',
      ArrowRight: '\x1b[C',
      ArrowLeft: '\x1b[D',
    };
    if (keyMap[e.key]) {
      e.preventDefault();
      sendInput(keyMap[e.key]);
      return;
    }
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      sendInput(e.key);
    }
  });

  screen.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text');
    if (text) {
      e.preventDefault();
      sendInput(text);
    }
  });
}
