import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PTY_SCRIPT = path.join(__dirname, 'pty_bridge.py');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Encode a WebSocket RFC 6455 frame (server -> client, unmasked).
 */
export function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '', 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Stateful RFC 6455 frame decoder for client -> server masked frames.
 */
export function createWsFrameParser(onFrame) {
  let buffer = Buffer.alloc(0);

  return function push(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i % 4];
        }
        payload = unmasked;
      }

      buffer = buffer.subarray(offset + maskLen + payloadLen);
      onFrame({ opcode, payload });
    }
  };
}

export class TerminalManager {
  constructor({ defaultWorkspace }) {
    this.defaultWorkspace = defaultWorkspace;
    this.activeSessions = new Set();
  }

  handleUpgrade(req, socket, head, parsedUrl) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n')
    );

    const mode = parsedUrl.searchParams.get('mode') || 'agy';
    const cwd = parsedUrl.searchParams.get('cwd') || this.defaultWorkspace;
    const cols = parseInt(parsedUrl.searchParams.get('cols') || '120', 10) || 120;
    const rows = parseInt(parsedUrl.searchParams.get('rows') || '36', 10) || 36;
    const conversationId = parsedUrl.searchParams.get('conversationId') || '';

    const targetCmd =
      mode === 'bash'
        ? ['/bin/bash', '-l']
        : mode === 'agy-login'
          ? [process.env.AGY_BIN || 'agy', 'acp', '--login']
          : conversationId
            ? [process.env.AGY_BIN || 'agy', '--conversation', conversationId]
            : [process.env.AGY_BIN || 'agy'];

    const proc = spawn('python3', [PTY_SCRIPT, String(cols), String(rows), ...targetCmd], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });

    const session = { proc, socket };
    this.activeSessions.add(session);

    const sendText = (text) => {
      if (!socket.destroyed) {
        socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
      }
    };

    proc.stdout.on('data', (chunk) => {
      sendText(JSON.stringify({ type: 'output', data: chunk.toString('utf8') }));
    });
    proc.stderr.on('data', (chunk) => {
      sendText(JSON.stringify({ type: 'output', data: chunk.toString('utf8') }));
    });
    proc.on('exit', (code) => {
      sendText(JSON.stringify({ type: 'exit', code }));
      if (!socket.destroyed) {
        socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
        socket.end();
      }
      this.activeSessions.delete(session);
    });

    const parser = createWsFrameParser(({ opcode, payload }) => {
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) socket.write(encodeWsFrame(0xA, payload));
        return;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        const text = payload.toString('utf8');
        try {
          const msg = JSON.parse(text);
          if (msg.type === 'input' && typeof msg.data === 'string') {
            proc.stdin.write(msg.data);
          } else if (msg.type === 'resize' && proc.stdio[3] && !proc.stdio[3].destroyed) {
            proc.stdio[3].write(`${JSON.stringify({ type: 'resize', cols: msg.cols, rows: msg.rows })}\n`);
          }
        } catch {
          proc.stdin.write(text);
        }
      }
    });

    if (head && head.length > 0) {
      parser(head);
    }
    socket.on('data', parser);
    socket.on('close', () => {
      this.activeSessions.delete(session);
      if (!proc.killed) {
        proc.kill('SIGTERM');
      }
    });
    socket.on('error', () => {
      if (!proc.killed) proc.kill('SIGTERM');
    });
  }

  closeAll() {
    for (const s of this.activeSessions) {
      try {
        s.proc.kill('SIGTERM');
      } catch {}
      try {
        s.socket.destroy();
      } catch {}
    }
    this.activeSessions.clear();
  }
}
