import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { AccountManager } from './lib/account-manager.mjs';
import { AcpManager } from './lib/acp-manager.mjs';
import {
  SESSION_TTL_DAYS,
  authenticateRequest,
  buildAuthCookieHeader,
  buildClearAuthCookieHeader,
  createSessionToken,
  isSecureRequest,
  loadOrCreateToken,
  safeTokenEqual,
  writeAccessUrlFile,
} from './lib/auth.mjs';
import * as cli from './lib/cli-bridge.mjs';
import { StorageManager } from './lib/storage-manager.mjs';
import { TerminalManager } from './lib/terminal-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

export function parseArgs(argv) {
  const opts = {
    host: process.env.HOST || '127.0.0.1',
    port: parseInt(process.env.PORT || '3900', 10) || 3900,
    workspace: process.env.AGY_WORKSPACE || '/home/ubuntu/antigravity',
    noAuth: process.env.AGY_WEB_NO_AUTH === '1',
    token: process.env.AGY_WEB_TOKEN || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (arg === '--port' && argv[i + 1]) opts.port = parseInt(argv[++i], 10) || opts.port;
    else if (arg === '--workspace' && argv[i + 1]) opts.workspace = argv[++i];
    else if (arg === '--token' && argv[i + 1]) opts.token = argv[++i];
    else if (arg === '--no-auth') opts.noAuth = true;
  }
  return opts;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  if (res._acceptsGzip && raw.length > 1024) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
    headers['Content-Length'] = gz.length;
    res.writeHead(statusCode, headers);
    res.end(gz);
    return;
  }
  headers['Content-Length'] = raw.length;
  res.writeHead(statusCode, headers);
  res.end(raw);
}

async function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Request body too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON body');
    err.statusCode = 400;
    throw err;
  }
}

export function createAgyWebServer(options = {}) {
  const defaultWorkspace = path.resolve(options.workspace || '/home/ubuntu/antigravity');
  const tokenFilePath = options.tokenFilePath || path.join(__dirname, '.auth-token');
  const accessUrlFile = options.accessUrlFile || path.join(__dirname, 'access-url.txt');
  const token = loadOrCreateToken(tokenFilePath, {
    explicitToken: options.token,
    noAuth: options.noAuth,
  });

  const storage = options.storage || new StorageManager({ defaultWorkspace, ...options.storageOptions });
  const savedWebPrefs = typeof storage.readWebPrefs === 'function' ? storage.readWebPrefs() : {};
  const accounts = options.accounts || new AccountManager({ appDataDir: storage.appDataDir, storage });
  const acp =
    options.acp ||
    new AcpManager({
      defaultWorkspace,
      initialFlags: {
        sandbox: Boolean(savedWebPrefs.sandbox),
        dangerouslySkipPermissions: Boolean(savedWebPrefs.dangerouslySkipPermissions),
        agent: savedWebPrefs.agent || '',
        addDirs: savedWebPrefs.addDirs || [],
      },
    });
  acp.setRuntimeEnv?.(accounts.getRuntimeEnv());
  cli.setCliRuntimeEnv(accounts.getRuntimeEnv());
  const terminal = options.terminal || new TerminalManager({ defaultWorkspace });
  const sseClients = new Set();

  const broadcastSse = (event) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded) {
        res.write(line);
      }
    }
  };
  acp.on('event', broadcastSse);

  // Poll brain transcript mtime for active SSE clients so ongoing CLI turns sync live to Web UI
  const transcriptSnapshots = new Map();
  const scanBrainTranscripts = (emitChanges = true) => {
    const brainRoot = path.join(storage.appDataDir, 'brain');
    if (!fs.existsSync(brainRoot)) return;
    try {
      for (const entry of fs.readdirSync(brainRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const convId = entry.name;
        const logsDir = path.join(brainRoot, convId, '.system_generated', 'logs');
        const fullLog = path.join(logsDir, 'transcript_full.jsonl');
        const compactLog = path.join(logsDir, 'transcript.jsonl');
        const target = fs.existsSync(fullLog) ? fullLog : compactLog;
        if (!fs.existsSync(target)) continue;
        const st = fs.statSync(target);
        const sig = `${st.size}:${Math.floor(st.mtimeMs)}`;
        const prev = transcriptSnapshots.get(convId);
        transcriptSnapshots.set(convId, sig);
        if (emitChanges && prev !== undefined && prev !== sig && sseClients.size > 0) {
          broadcastSse({
            type: 'transcript_updated',
            sessionId: convId,
            updatedAt: st.mtime.toISOString(),
            size: st.size,
          });
        }
      }
    } catch {}
  };
  scanBrainTranscripts(false);
  const transcriptWatchTimer = setInterval(() => {
    if (sseClients.size === 0) return;
    scanBrainTranscripts(true);
  }, 1000);
  transcriptWatchTimer.unref?.();

  const isAuthenticated = (req, parsedUrl) => authenticateRequest(req, parsedUrl, token).authenticated;

  const server = http.createServer(async (req, res) => {
    res._acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        const auth = authenticateRequest(req, parsedUrl, token);
        return sendJson(res, 200, {
          ok: true,
          authRequired: Boolean(token),
          authenticated: auth.authenticated,
          authExpiresAt: auth.expiresAt,
          authTtlDays: SESSION_TTL_DAYS,
          defaultWorkspace,
          acp: acp.getStatus(),
        });
      }

      if (pathname === '/api/auth/login' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!token) {
          return sendJson(res, 200, { ok: true, authenticated: true });
        }
        if (safeTokenEqual(body.token || '', token)) {
          const { sessionToken, expiresAt, maxAgeSeconds } = createSessionToken(token);
          const cookie = buildAuthCookieHeader(sessionToken, {
            maxAgeSeconds,
            expiresAt,
            secure: isSecureRequest(req),
          });
          return sendJson(
            res,
            200,
            {
              ok: true,
              authenticated: true,
              sessionToken,
              expiresAt,
              maxAgeSeconds,
              ttlDays: SESSION_TTL_DAYS,
            },
            { 'Set-Cookie': cookie }
          );
        }
        return sendJson(res, 403, { error: 'Invalid access token', code: 'TOKEN_INVALID' });
      }

      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': buildClearAuthCookieHeader({ secure: isSecureRequest(req) }) }
        );
      }

      if (pathname.startsWith('/api/')) {
        if (!isAuthenticated(req, parsedUrl)) {
          return sendJson(res, 403, {
            error: 'Unauthorized: valid access token required',
            code: 'TOKEN_REQUIRED',
          });
        }

        if (pathname === '/api/events' && req.method === 'GET') {
          req.socket?.setNoDelay?.(true);
          res.socket?.setNoDelay?.(true);
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          res.flushHeaders?.();
          res.write(': connected\n\n');
          res.write(`data: ${JSON.stringify({ type: 'hello', status: acp.getStatus() })}\n\n`);
          for (const p of acp.getPendingPermissions()) {
            res.write(`data: ${JSON.stringify({ type: 'permission_request', ...p })}\n\n`);
          }
          sseClients.add(res);
          const heartbeat = setInterval(() => {
            if (!res.writableEnded) res.write(': ping\n\n');
          }, 15000);
          heartbeat.unref?.();
          req.on('close', () => {
            clearInterval(heartbeat);
            sseClients.delete(res);
          });
          return;
        }

        if (pathname === '/api/system/info' && req.method === 'GET') {
          const [ver, rc, convs] = await Promise.all([
            cli.getCliVersion(),
            cli.remoteControlStatus(),
            storage.listConversations({ pageSize: 10 }).catch(() => ({ currentConversationId: null })),
          ]);
          return sendJson(res, 200, {
            version: ver.version,
            defaultWorkspace,
            remoteControl: rc,
            acp: acp.getStatus(),
            env: {
              lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || null,
              projectId: process.env.ANTIGRAVITY_PROJECT_ID || null,
              conversationId:
                process.env.ANTIGRAVITY_CONVERSATION_ID || convs.currentConversationId || null,
              appDataDir: storage.appDataDir,
            },
          });
        }

        if (pathname === '/api/system/models' && req.method === 'GET') {
          return sendJson(res, 200, await cli.listModels());
        }

        if (pathname === '/api/system/agents' && req.method === 'GET') {
          return sendJson(res, 200, await cli.listAgents());
        }

        if (pathname === '/api/system/changelog' && req.method === 'GET') {
          return sendJson(res, 200, await cli.getChangelog());
        }

        if (pathname === '/api/system/update' && req.method === 'POST') {
          const resUp = await cli.updateCli();
          const ver = await cli.getCliVersion();
          if (
            resUp.ok &&
            acp.getStatus?.().running &&
            (acp.getStatus?.().promptingSessions?.length || 0) === 0 &&
            typeof acp.restart === 'function'
          ) {
            await acp.restart().catch(() => {});
          }
          return sendJson(res, resUp.ok ? 200 : 400, {
            ...resUp,
            version: ver.version,
            error: resUp.ok ? null : resUp.stderr || resUp.stdout || 'Update failed',
          });
        }

        if (pathname === '/api/system/install' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const resInst = await cli.installCliEnv({
            dir: body.dir,
            skipAliases: Boolean(body.skipAliases),
            skipPath: Boolean(body.skipPath),
          });
          return sendJson(res, resInst.ok ? 200 : 400, {
            ...resInst,
            error: resInst.ok ? null : resInst.stderr || resInst.stdout || 'Install failed',
          });
        }

        if (pathname === '/api/system/quota' && req.method === 'GET') {
          const forceRefresh =
            parsedUrl.searchParams.get('refresh') === '1' ||
            parsedUrl.searchParams.get('refresh') === 'true';
          const quota = await cli.getUsageQuota({ forceRefresh, cwd: defaultWorkspace });
          accounts.recordActiveQuota(quota);
          return sendJson(res, 200, quota);
        }

        // ---- Multi-Account Management ----
        if (pathname === '/api/accounts' && req.method === 'GET') {
          return sendJson(res, 200, accounts.listAccounts());
        }

        if (pathname === '/api/accounts/apikey' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const account = accounts.addApiKeyAccount(body);
          return sendJson(res, 201, { ok: true, account, ...accounts.listAccounts() });
        }

        if (pathname === '/api/accounts/oauth/prepare' && req.method === 'POST') {
          return sendJson(res, 200, accounts.prepareOAuthLogin());
        }

        if (pathname === '/api/accounts/oauth/capture' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const account = accounts.captureCurrentOAuthAccount(body);
          const runtimeEnv = accounts.getRuntimeEnv();
          acp.setRuntimeEnv?.(runtimeEnv);
          cli.setCliRuntimeEnv(runtimeEnv);
          cli.clearQuotaCache();
          if (acp.getStatus?.().running && typeof acp.restart === 'function') {
            await acp.restart().catch(() => {});
          }
          broadcastSse({ type: 'account_switched', account });
          return sendJson(res, 200, { ok: true, account, ...accounts.listAccounts() });
        }

        if (pathname.startsWith('/api/accounts/') && req.method === 'POST') {
          const parts = pathname.slice('/api/accounts/'.length).split('/');
          const accId = parts[0];
          if (parts[1] === 'activate') {
            const { account, runtimeEnv } = accounts.activateAccount(accId);
            acp.setRuntimeEnv?.(runtimeEnv);
            cli.setCliRuntimeEnv(runtimeEnv);
            cli.clearQuotaCache();
            if (acp.getStatus?.().running && typeof acp.restart === 'function') {
              await acp.restart().catch(() => {});
            }
            broadcastSse({ type: 'account_switched', account });
            return sendJson(res, 200, { ok: true, account, ...accounts.listAccounts() });
          }
        }

        if (pathname.startsWith('/api/accounts/') && req.method === 'PATCH') {
          const accId = pathname.slice('/api/accounts/'.length);
          const body = await readJsonBody(req);
          const account = accounts.updateAccount(accId, body);
          return sendJson(res, 200, { ok: true, account, ...accounts.listAccounts() });
        }

        if (pathname.startsWith('/api/accounts/') && req.method === 'DELETE') {
          const accId = pathname.slice('/api/accounts/'.length);
          const result = accounts.deleteAccount(accId);
          return sendJson(res, 200, { ...result, ...accounts.listAccounts() });
        }

        // ---- Multi-Workspace Management ----
        if (pathname === '/api/workspaces' && req.method === 'GET') {
          return sendJson(res, 200, storage.listWorkspaces());
        }

        if (pathname === '/api/workspaces/browse' && req.method === 'GET') {
          const dir = parsedUrl.searchParams.get('path') || '';
          return sendJson(res, 200, storage.browseDirectories(dir || undefined));
        }

        if (pathname === '/api/workspaces' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const workspace = storage.addWorkspace(body);
          broadcastSse({ type: 'workspaces_updated' });
          return sendJson(res, 201, { ok: true, workspace, ...storage.listWorkspaces() });
        }

        if (pathname.startsWith('/api/workspaces/') && req.method === 'PATCH') {
          const wsId = pathname.slice('/api/workspaces/'.length);
          const body = await readJsonBody(req);
          const workspace = storage.updateWorkspace(wsId, body);
          broadcastSse({ type: 'workspaces_updated' });
          return sendJson(res, 200, { ok: true, workspace, ...storage.listWorkspaces() });
        }

        if (pathname.startsWith('/api/workspaces/') && req.method === 'DELETE') {
          const wsId = pathname.slice('/api/workspaces/'.length);
          const untrust = parsedUrl.searchParams.get('untrust') === 'true';
          const result = storage.removeWorkspace(wsId, { untrust });
          broadcastSse({ type: 'workspaces_updated' });
          return sendJson(res, 200, { ...result, ...storage.listWorkspaces() });
        }

        if (pathname === '/api/system/remote-control' && req.method === 'GET') {
          return sendJson(res, 200, await cli.remoteControlStatus());
        }

        if (pathname === '/api/system/remote-control' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = await cli.remoteControlAction(body.action, {
            name: body.name,
            session: Boolean(body.session),
          });
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (pathname === '/api/cli/run' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = await cli.runPrintCommand({
            prompt: body.prompt,
            cwd: body.cwd || defaultWorkspace,
            model: body.model,
            mode: body.mode,
            effort: body.effort,
            agent: body.agent,
            addDirs: Array.isArray(body.addDirs) ? body.addDirs : [],
            sandbox: Boolean(body.sandbox),
          });
          return sendJson(res, 200, result);
        }

        if (pathname === '/api/web-prefs' && req.method === 'GET') {
          const prefs = typeof storage.readWebPrefs === 'function' ? storage.readWebPrefs() : {};
          return sendJson(res, 200, prefs);
        }

        if (pathname === '/api/web-prefs' && req.method === 'PUT') {
          const body = await readJsonBody(req);
          if (typeof storage.writeWebPrefs !== 'function') {
            return sendJson(res, 501, { error: 'Web preferences storage unavailable' });
          }
          const prefs = storage.writeWebPrefs(body.prefs ?? body);
          broadcastSse({ type: 'web_prefs_updated', prefs });
          return sendJson(res, 200, prefs);
        }

        if (pathname === '/api/acp/status' && req.method === 'GET') {
          return sendJson(res, 200, acp.getStatus());
        }

        if (pathname === '/api/acp/start' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const status = await acp.ensureStarted({
            sandbox: body.sandbox,
            dangerouslySkipPermissions: body.dangerouslySkipPermissions,
            agent: body.agent,
            addDirs: body.addDirs,
          });
          if (typeof storage.writeWebPrefs === 'function') {
            const prefPatch = {};
            if (body.sandbox !== undefined) prefPatch.sandbox = Boolean(body.sandbox);
            if (body.dangerouslySkipPermissions !== undefined) {
              prefPatch.dangerouslySkipPermissions = Boolean(body.dangerouslySkipPermissions);
            }
            if (body.agent !== undefined) prefPatch.agent = String(body.agent || '').trim();
            if (Array.isArray(body.addDirs)) prefPatch.addDirs = body.addDirs;
            if (Object.keys(prefPatch).length > 0) {
              const prefs = storage.writeWebPrefs(prefPatch);
              broadcastSse({ type: 'web_prefs_updated', prefs });
            }
          }
          return sendJson(res, 200, status);
        }

        if (pathname === '/api/acp/sessions' && req.method === 'GET') {
          const cwd = parsedUrl.searchParams.get('cwd') || '';
          return sendJson(res, 200, await acp.listSessions({ cwd: cwd || undefined }));
        }

        if (pathname === '/api/acp/sessions/new' && req.method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, await acp.newSession(body));
        }

        if (pathname === '/api/acp/sessions/load' && req.method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, await acp.loadOrResumeSession(body));
        }

        if (pathname === '/api/acp/sessions/close' && req.method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, await acp.closeSession(body));
        }

        if (pathname === '/api/acp/sessions/meta' && req.method === 'GET') {
          const sessionId = parsedUrl.searchParams.get('sessionId') || '';
          return sendJson(res, 200, {
            sessionId,
            meta: acp.getSessionMeta(sessionId),
            isPromptRunning: acp.isPromptRunning?.(sessionId) || false,
            lastPromptError: acp.getLastPromptError?.(sessionId) || null,
            queuedPrompts: acp.getQueuedPrompts?.(sessionId) || [],
            pendingPermissions: acp.getPendingPermissions(sessionId),
            transcriptStat: storage.getTranscriptStat?.(sessionId) || null,
          });
        }

        if (pathname === '/api/acp/sessions/config' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const persistConfigPref = (patch) => {
            if (typeof storage.writeWebPrefs !== 'function') return;
            const prefs = storage.writeWebPrefs(patch);
            broadcastSse({ type: 'web_prefs_updated', prefs });
          };
          if (body.configId) {
            const result = await acp.setConfigOption(body);
            if (body.configId === 'model' && body.value) {
              persistConfigPref({ model: String(body.value) });
            } else if (body.configId === 'thought_level' && body.value) {
              persistConfigPref({ effort: String(body.value) });
            } else if (body.configId === 'mode' && body.value) {
              persistConfigPref({ mode: String(body.value) });
            }
            return sendJson(res, 200, result);
          }
          if (body.modeId) {
            const result = await acp.setMode(body);
            persistConfigPref({ mode: String(body.modeId) });
            return sendJson(res, 200, result);
          }
          if (body.modelId) {
            const result = await acp.setModel(body);
            persistConfigPref({ model: String(body.modelId) });
            return sendJson(res, 200, result);
          }
          return sendJson(res, 400, { error: 'configId, modeId, or modelId is required' });
        }

        if (pathname === '/api/acp/prompt' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const ws = body.cwd || defaultWorkspace;
          const contextFiles = [];
          if (Array.isArray(body.contextPaths)) {
            for (const rel of body.contextPaths) {
              try {
                const file = storage.readWorkspaceFile(ws, rel);
                contextFiles.push({ path: file.fullPath, content: file.content });
              } catch {}
            }
          }
          const defaultBusyMode =
            storage.readSettings().settings?.queuedMessages === 'send-immediately'
              ? 'interrupt'
              : 'queue';
          const promptArgs = {
            sessionId: body.sessionId,
            cwd: ws,
            text: body.text,
            images: body.images || [],
            contextFiles,
            busyMode: body.busyMode || defaultBusyMode,
          };
          if (body.async) {
            return sendJson(res, 202, await acp.startPrompt(promptArgs));
          }
          return sendJson(res, 200, await acp.prompt(promptArgs));
        }

        if (pathname === '/api/acp/prompt/queue' && req.method === 'POST') {
          const body = await readJsonBody(req);
          if (body.action === 'flush') {
            return sendJson(res, 200, await acp.flushQueuedPrompts({ sessionId: body.sessionId }));
          }
          if (body.action === 'remove') {
            return sendJson(res, 200, acp.removeQueuedPrompt(body.sessionId, body.queueId || null));
          }
          return sendJson(res, 400, { error: 'Unsupported queue action (expected flush or remove)' });
        }

        if (pathname === '/api/acp/cancel' && req.method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(
            res,
            200,
            await acp.cancel({
              sessionId: body.sessionId,
              clearQueue: body.clearQueue !== false,
            })
          );
        }

        if (pathname === '/api/acp/permissions' && req.method === 'GET') {
          const sessionId = parsedUrl.searchParams.get('sessionId') || '';
          return sendJson(res, 200, { permissions: acp.getPendingPermissions(sessionId) });
        }

        if (pathname === '/api/acp/permissions/respond' && req.method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, acp.respondPermission(body.permissionId, body));
        }

        if (pathname === '/api/acp/logout' && req.method === 'POST') {
          return sendJson(res, 200, await acp.logout());
        }

        if (pathname === '/api/conversations' && req.method === 'GET') {
          const includeArchived = parsedUrl.searchParams.get('includeArchived') === 'true';
          const query = parsedUrl.searchParams.get('q') || '';
          return sendJson(res, 200, await storage.listConversations({ includeArchived, query }));
        }

        if (pathname.startsWith('/api/conversations/') && req.method === 'GET') {
          const parts = pathname.slice('/api/conversations/'.length).split('/');
          const convId = parts[0];
          if (parts[1] === 'artifact') {
            const artifactPath = parsedUrl.searchParams.get('path') || '';
            return sendJson(res, 200, storage.readArtifact(convId, artifactPath));
          }
          const view = parsedUrl.searchParams.get('view') || 'full';
          return sendJson(res, 200, storage.getConversationDetails(convId, { view }));
        }

        if (pathname.startsWith('/api/conversations/') && req.method === 'PATCH') {
          const convId = pathname.slice('/api/conversations/'.length);
          const body = await readJsonBody(req);
          return sendJson(res, 200, await storage.updateConversation(convId, body));
        }

        if (pathname.startsWith('/api/conversations/') && req.method === 'DELETE') {
          const convId = pathname.slice('/api/conversations/'.length);
          return sendJson(res, 200, await storage.deleteConversation(convId));
        }

        if (pathname === '/api/settings' && req.method === 'GET') {
          return sendJson(res, 200, {
            ...storage.readSettings(),
            globalConfig: storage.readGlobalConfig(),
          });
        }

        if (pathname === '/api/settings' && req.method === 'PUT') {
          const body = await readJsonBody(req);
          const updated = storage.writeSettings(body.settings ?? body);
          return sendJson(res, 200, updated);
        }

        if (pathname === '/api/global-config' && req.method === 'PUT') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, storage.writeGlobalConfig(body.config ?? body));
        }

        if (pathname === '/api/mcp' && req.method === 'GET') {
          const [listRes, rawConfig] = await Promise.all([cli.mcpList(), Promise.resolve(storage.readMcpConfig())]);
          return sendJson(res, 200, { ...listRes, config: rawConfig.config, configPath: rawConfig.path });
        }

        if (pathname === '/api/mcp/add' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const resCli = await cli.mcpAdd(body);
          return sendJson(res, resCli.ok ? 200 : 400, resCli);
        }

        if (pathname === '/api/mcp/action' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const resCli = await cli.mcpAction(body.action, body.name);
          return sendJson(res, resCli.ok ? 200 : 400, resCli);
        }

        if (pathname === '/api/mcp/config' && req.method === 'PUT') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, storage.writeMcpConfig(body.config ?? body));
        }

        if (pathname === '/api/plugins' && req.method === 'GET') {
          return sendJson(res, 200, await cli.pluginList());
        }

        if (pathname === '/api/plugins/action' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const resCli = await cli.pluginAction(body.action, body.target, { strict: Boolean(body.strict) });
          return sendJson(res, resCli.ok ? 200 : 400, resCli);
        }

        if (pathname === '/api/customizations' && req.method === 'GET') {
          const ws = parsedUrl.searchParams.get('workspace') || defaultWorkspace;
          return sendJson(res, 200, storage.discoverCustomizations(ws));
        }

        if (pathname === '/api/customizations/file' && req.method === 'GET') {
          const filePath = parsedUrl.searchParams.get('path') || '';
          const ws = parsedUrl.searchParams.get('workspace') || defaultWorkspace;
          return sendJson(res, 200, storage.readCustomizationFile(filePath, ws));
        }

        if (pathname === '/api/customizations/file' && req.method === 'PUT') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, storage.writeCustomizationFile(body));
        }

        if (pathname === '/api/customizations/file' && req.method === 'DELETE') {
          const filePath = parsedUrl.searchParams.get('path') || '';
          const ws = parsedUrl.searchParams.get('workspace') || defaultWorkspace;
          return sendJson(res, 200, storage.deleteCustomizationFile(filePath, ws));
        }

        if (pathname === '/api/workspace/tree' && req.method === 'GET') {
          const ws = parsedUrl.searchParams.get('workspace') || defaultWorkspace;
          const rel = parsedUrl.searchParams.get('path') || '';
          return sendJson(res, 200, storage.listWorkspaceTree(ws, rel));
        }

        if (pathname === '/api/workspace/search' && req.method === 'GET') {
          const ws = parsedUrl.searchParams.get('workspace') || defaultWorkspace;
          const q = parsedUrl.searchParams.get('q') || '';
          return sendJson(res, 200, { files: storage.searchWorkspaceFiles(ws, q) });
        }

        if (pathname === '/api/workspace/file' && req.method === 'GET') {
          const ws = parsedUrl.searchParams.get('workspace') || defaultWorkspace;
          const rel = parsedUrl.searchParams.get('path') || '';
          return sendJson(res, 200, storage.readWorkspaceFile(ws, rel));
        }

        if (pathname === '/api/workspace/file' && req.method === 'PUT') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, storage.writeWorkspaceFile(body.workspace, body.path, body.content));
        }

        if (pathname === '/api/workspace/file' && req.method === 'DELETE') {
          const ws = parsedUrl.searchParams.get('workspace') || defaultWorkspace;
          const rel = parsedUrl.searchParams.get('path') || '';
          return sendJson(res, 200, storage.deleteWorkspaceEntry(ws, rel));
        }

        if (pathname === '/api/workspace/mkdir' && req.method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(
            res,
            200,
            storage.createWorkspaceDirectory(body.workspace || defaultWorkspace, body.path)
          );
        }

        if (pathname === '/api/workspace/git' && req.method === 'GET') {
          const ws = parsedUrl.searchParams.get('workspace') || defaultWorkspace;
          return sendJson(res, 200, await storage.getGitInfo(ws));
        }

        if (pathname === '/api/workspace/git' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = await storage.runGitAction(body.workspace || defaultWorkspace, body);
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        return sendJson(res, 404, { error: `Unknown API route: ${pathname}` });
      }

      let setCookieHeader = null;
      if (token && pathname === '/' && parsedUrl.searchParams.has('token')) {
        const qToken = parsedUrl.searchParams.get('token') || '';
        if (safeTokenEqual(qToken, token)) {
          const { sessionToken, expiresAt, maxAgeSeconds } = createSessionToken(token);
          setCookieHeader = buildAuthCookieHeader(sessionToken, {
            maxAgeSeconds,
            expiresAt,
            secure: isSecureRequest(req),
          });
        }
      }

      const relAsset = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const fullAsset = storage.resolveSafeInside(PUBLIC_DIR, relAsset);
      if (!fs.existsSync(fullAsset) || fs.statSync(fullAsset).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(fullAsset).toLowerCase();
      const headers = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      };
      if (setCookieHeader) {
        headers['Set-Cookie'] = setCookieHeader;
      }
      res.writeHead(200, headers);
      fs.createReadStream(fullAsset).pipe(res);
    } catch (err) {
      const code = err.statusCode || 500;
      sendJson(res, code, { error: err.message || 'Internal server error' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (parsedUrl.pathname !== '/ws/terminal') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isAuthenticated(req, parsedUrl)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    terminal.handleUpgrade(req, socket, head, parsedUrl);
  });

  const shutdown = async () => {
    clearInterval(transcriptWatchTimer);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {}
    }
    sseClients.clear();
    terminal.closeAll();
    server.closeAllConnections?.();
    await acp.stop();
  };

  return {
    server,
    token,
    accessUrlFile,
    acp,
    storage,
    terminal,
    shutdown,
    writeAccessInfo(boundPort, boundHost) {
      return writeAccessUrlFile({
        filePath: accessUrlFile,
        host: boundHost,
        port: boundPort,
        token,
      });
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const app = createAgyWebServer(opts);

  app.server.listen(opts.port, opts.host, () => {
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : opts.port;
    const info = app.writeAccessInfo(port, opts.host);
    console.log(`Antigravity CLI Web Console listening on http://${opts.host}:${port}`);
    console.log(`Local URL:    ${info.localUrl}`);
    for (const extUrl of info.externalUrls) {
      console.log(`External URL: ${extUrl}`);
    }
    console.log(`Access info saved to: ${app.accessUrlFile}`);
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      await app.shutdown();
      app.server.close(() => process.exit(0));
    });
  }
}
