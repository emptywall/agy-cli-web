import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SESSION_TTL_SECONDS,
  buildAuthCookieHeader,
  buildClearAuthCookieHeader,
  createSessionToken,
  safeTokenEqual,
  verifyAuthToken,
  verifySessionToken,
  writeAccessUrlFile,
} from '../lib/auth.mjs';
import { AccountManager, NATIVE_OAUTH_ACCOUNT_ID } from '../lib/account-manager.mjs';
import { AcpManager } from '../lib/acp-manager.mjs';
import {
  clearQuotaCache,
  getUsageQuota,
  parseCreditsOutput,
  parseUsageJson,
} from '../lib/cli-bridge.mjs';
import { StorageManager } from '../lib/storage-manager.mjs';
import { createWsFrameParser, encodeWsFrame } from '../lib/terminal-manager.mjs';
import { createAgyWebServer } from '../server.mjs';

function makeTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-web-test-'));
  const workspace = path.join(root, 'ws');
  const appDataDir = path.join(root, 'app-data');
  const globalConfigDir = path.join(root, 'global-config');
  const globalAgentsSkillsDir = path.join(root, 'agents-skills');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(globalConfigDir, { recursive: true });
  fs.mkdirSync(globalAgentsSkillsDir, { recursive: true });
  return { root, workspace, appDataDir, globalConfigDir, globalAgentsSkillsDir };
}

test('auth helpers: safeTokenEqual and writeAccessUrlFile', () => {
  assert.equal(safeTokenEqual('abc12345', 'abc12345'), true);
  assert.equal(safeTokenEqual('abc12345', 'wrong'), false);
  assert.equal(safeTokenEqual('', 'abc12345'), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auth-'));
  const filePath = path.join(tmp, 'access-url.txt');
  const info = writeAccessUrlFile({ filePath, host: '0.0.0.0', port: 3900, token: 'test-token-123456' });
  assert.equal(info.localUrl, 'http://127.0.0.1:3900/?token=test-token-123456');
  const written = fs.readFileSync(filePath, 'utf8');
  assert.match(written, /Token: test-token-123456/);
  assert.match(written, /LocalURL: http:\/\/127\.0\.0\.1:3900\/\?token=test-token-123456/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('WebSocket RFC 6455 frame encode/decode round-trip', () => {
  const payload = Buffer.from('hello terminal', 'utf8');
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  const clientFrame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
  const received = [];
  const parser = createWsFrameParser((f) => received.push(f));
  parser(clientFrame.subarray(0, 4));
  parser(clientFrame.subarray(4));
  assert.equal(received.length, 1);
  assert.equal(received[0].opcode, 0x1);
  assert.equal(received[0].payload.toString('utf8'), 'hello terminal');

  const serverFrame = encodeWsFrame(0x1, Buffer.from('pong'));
  assert.equal(serverFrame[0], 0x81);
  assert.equal(serverFrame[1], 4);
  assert.equal(serverFrame.subarray(2).toString('utf8'), 'pong');
});

test('existing ACP session can be listed and restored with ordered history, without SSE duplication', async () => {
  const dirs = makeTempDirs();
  const fakeAgy = path.join(dirs.root, 'fake-agy');
  fs.writeFileSync(fakeAgy, `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
rl.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  let result = {};
  if (method === 'initialize') result = { protocolVersion: 1 };
  else if (method === 'session/list') result = { sessions: [{ sessionId: 'existing', cwd: params.cwd }] };
  else if (method === 'session/load') {
    for (const [sessionUpdate, text] of [['user_message_chunk', 'existing question'], ['agent_message_chunk', 'existing answer']]) {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate, content: { type: 'text', text } } } });
    }
  } else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live reply' } } } });
  }
  send({ id, result });
});
`, { mode: 0o700 });
  const acp = new AcpManager({ defaultWorkspace: dirs.workspace, agyBin: fakeAgy });
  const updates = [];
  acp.on('event', (event) => { if (event.type === 'acp_update') updates.push(event); });
  const app = createAgyWebServer({
    acp, workspace: dirs.workspace, token: 'test-restore-token',
    tokenFilePath: path.join(dirs.root, '.auth-token'),
    accessUrlFile: path.join(dirs.root, 'access-url.txt'),
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { 'x-agy-token': 'test-restore-token', 'content-type': 'application/json' };
  try {
    const listing = await fetch(`${base}/api/acp/sessions?cwd=${encodeURIComponent(dirs.workspace)}`, { headers });
    assert.equal(listing.status, 200);
    assert.deepEqual((await listing.json()).sessions, [{ sessionId: 'existing', cwd: dirs.workspace }]);
    const restored = await fetch(`${base}/api/acp/sessions/load`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 'existing', cwd: dirs.workspace, mode: 'load' }),
    });
    assert.equal(restored.status, 200);
    assert.deepEqual((await restored.json()).historyUpdates.map(u => [u.sessionUpdate, u.content.text]), [
      ['user_message_chunk', 'existing question'], ['agent_message_chunk', 'existing answer'],
    ]);
    assert.deepEqual(updates, []);
    await acp.prompt({ sessionId: 'existing', text: 'next' });
    assert.deepEqual(updates.map(e => e.update.content.text), ['live reply']);

    // Verify SSE anti-buffering header and async non-blocking prompt lifecycle
    const sseController = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { headers, signal: sseController.signal });
    assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
    sseController.abort();

    const lifecycleEvents = [];
    acp.on('event', (ev) => {
      if (ev.type === 'prompt_start' || ev.type === 'prompt_done') lifecycleEvents.push(ev.type);
    });
    const asyncRes = await fetch(`${base}/api/acp/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: 'existing', cwd: dirs.workspace, text: 'async next', async: true }),
    });
    assert.equal(asyncRes.status, 202);
    const asyncBody = await asyncRes.json();
    assert.equal(asyncBody.accepted, true);
    for (let i = 0; i < 20 && !lifecycleEvents.includes('prompt_done'); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(lifecycleEvents, ['prompt_start', 'prompt_done']);
  } finally {
    await app.shutdown();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Brain transcript_full.jsonl is parsed into structured chat messages with thoughts, plans, and tool outputs', () => {
  const dirs = makeTempDirs();
  try {
    const storage = new StorageManager({
      defaultWorkspace: dirs.workspace,
      appDataDir: dirs.appDataDir,
      globalConfigDir: dirs.globalConfigDir,
      globalAgentsSkillsDir: dirs.globalAgentsSkillsDir,
    });
    const convId = 'conv-sync-test-1';
    const logsDir = path.join(dirs.appDataDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const rows = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n帮我查看目录\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        thinking: 'Checking workspace files',
        content: '正在查看目录内容。',
        tool_calls: [
          { name: 'update_steps', args: { steps: [{ title: 'Check files', status: 'in_progress' }] } },
          { name: 'run_command', args: { CommandLine: 'ls -la', toolSummary: 'List dir' } },
        ],
      },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'OK' },
      { step_index: 3, source: 'MODEL', type: 'GENERIC', content: 'total 4\nserver.mjs' },
    ];
    fs.writeFileSync(
      path.join(logsDir, 'transcript_full.jsonl'),
      `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
    );

    const details = storage.getConversationDetails(convId);
    assert.equal(details.messages.length, 2);
    assert.equal(details.messages[0].role, 'user');
    assert.equal(details.messages[0].text, '帮我查看目录');
    assert.equal(details.messages[1].role, 'assistant');
    assert.equal(details.messages[1].thought, 'Checking workspace files');
    assert.equal(details.messages[1].text, '正在查看目录内容。');
    assert.equal(details.messages[1].plan[0].content, 'Check files');
    assert.equal(details.messages[1].tools[1].rawOutput, 'total 4\nserver.mjs');

    const chatDetails = storage.getConversationDetails(convId, { view: 'chat' });
    assert.equal(chatDetails.messages.length, 2);
    assert.equal(chatDetails.transcript, undefined);
    assert.equal(chatDetails.artifacts, undefined);
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('parseUsageJson and parseCreditsOutput parse CLI quota payloads', () => {
  const sampleUsage = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Quota summary',
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.961, reset_time: '2026-12-03T02:24:19Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.844, reset_time: '2026-11-26T07:24:19Z' },
            ],
          },
        ],
      },
    },
  });
  const parsed = parseUsageJson(sampleUsage);
  assert.equal(parsed.groups.length, 1);
  assert.equal(parsed.groups[0].buckets[0].remainingPercent, 96);
  assert.equal(parsed.groups[0].buckets[1].remainingPercent, 84);

  const credits = parseCreditsOutput('Model credits\nRemaining credits  1250\nUpgrade  https://antigravity.google/g1-upgrade');
  assert.equal(credits.remaining, 1250);
  assert.equal(credits.upgradeUrl, 'https://antigravity.google/g1-upgrade');
});

test('toggling dangerouslySkipPermissions hot-approves pending and future permissions without restarting ACP', async () => {
  const dirs = makeTempDirs();
  const fakeAgy = path.join(dirs.root, 'fake-agy-perm');
  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
let permSeq = 100;
const waiters = new Map();
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const w = waiters.get(msg.id);
    if (w) { waiters.delete(msg.id); w(msg.result); }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') return send({ id, result: { sessionId: 's1' } });
  if (method === 'session/prompt') {
    const reqId = permSeq++;
    waiters.set(reqId, (res) => send({ id, result: { outcome: res.outcome } }));
    send({
      id: reqId,
      method: 'session/request_permission',
      params: {
        sessionId: params.sessionId,
        toolCall: { title: 'run test' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      },
    });
  }
});
`,
    { mode: 0o700 }
  );
  const acp = new AcpManager({ defaultWorkspace: dirs.workspace, agyBin: fakeAgy });
  try {
    const s0 = await acp.ensureStarted();
    const pidBefore = s0.pid;
    await acp.newSession({ cwd: dirs.workspace });

    // 1. Prompt triggers a pending permission request while auto-approve is OFF
    const p1 = acp.prompt({ sessionId: 's1', text: 'first' });
    for (let i = 0; i < 30 && acp.getPendingPermissions('s1').length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(acp.getPendingPermissions('s1').length, 1);

    // 2. Enabling dangerouslySkipPermissions must NOT restart ACP and must immediately approve pending request
    const s1 = await acp.ensureStarted({ dangerouslySkipPermissions: true });
    assert.equal(s1.pid, pidBefore);
    assert.equal(s1.restarted, false);
    assert.equal(s1.autoApproved, 1);
    const r1 = await p1;
    assert.deepEqual(r1.outcome, { outcome: 'selected', optionId: 'allow' });
    assert.equal(acp.getPendingPermissions('s1').length, 0);

    // 3. Subsequent permission request is auto-approved immediately without restarting
    const r2 = await acp.prompt({ sessionId: 's1', text: 'second' });
    assert.deepEqual(r2.outcome, { outcome: 'selected', optionId: 'allow' });
    assert.equal(acp.getStatus().pid, pidBefore);
  } finally {
    await acp.stop();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Compliant native OAuth status, legacy OAuth vault purge, GEMINI_API_KEY switching, and workspace CRUD', async () => {
  const dirs = makeTempDirs();
  try {
    // Seed a simulated native CLI OAuth token file AND legacy copied OAuth vault artifacts
    const oauthPath = path.join(dirs.appDataDir, 'antigravity-oauth-token');
    fs.writeFileSync(
      oauthPath,
      JSON.stringify({ token: 'secret-oauth-token-1', auth_method: 'oauth-personal', id_token_email: 'alice@example.com' }),
      { mode: 0o600 }
    );
    const legacyTokensDir = path.join(dirs.appDataDir, 'web-accounts', 'tokens');
    fs.mkdirSync(legacyTokensDir, { recursive: true });
    const legacyOAuthFile = path.join(legacyTokensDir, 'acc-legacy-oauth.json');
    fs.writeFileSync(legacyOAuthFile, JSON.stringify({ token: 'legacy-copied-oauth' }), { mode: 0o600 });
    fs.writeFileSync(
      path.join(dirs.appDataDir, 'web-accounts', 'accounts.json'),
      JSON.stringify({
        activeAccountId: 'acc-legacy-oauth',
        accounts: [
          {
            id: 'acc-legacy-oauth',
            name: 'Legacy OAuth',
            email: 'alice@example.com',
            authType: 'oauth',
            lastUsedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
      { mode: 0o600 }
    );

    const storage = new StorageManager({
      defaultWorkspace: dirs.workspace,
      appDataDir: dirs.appDataDir,
      globalConfigDir: dirs.globalConfigDir,
      globalAgentsSkillsDir: dirs.globalAgentsSkillsDir,
    });
    const accounts = new AccountManager({ appDataDir: dirs.appDataDir, storage });

    // 1. Legacy OAuth vault file is purged, native OAuth status is read-only & raw token is NEVER copied/exposed
    assert.equal(fs.existsSync(legacyOAuthFile), false);
    assert.match(fs.readFileSync(oauthPath, 'utf8'), /secret-oauth-token-1/);
    const list1 = accounts.listAccounts();
    assert.equal(list1.activeAccountId, NATIVE_OAUTH_ACCOUNT_ID);
    assert.equal(list1.liveOAuthLoggedIn, true);
    assert.equal(list1.accounts.length, 1);
    assert.equal(list1.accounts[0].id, NATIVE_OAUTH_ACCOUNT_ID);
    assert.equal(list1.accounts[0].email, 'alice@example.com');
    assert.equal(list1.accounts[0].isActive, true);
    assert.equal(list1.accounts[0].isSystem, true);
    assert.equal(list1.accounts[0].loggedIn, true);
    assert.equal(fs.readdirSync(legacyTokensDir).length, 0);
    assert.equal(JSON.stringify(list1).includes('secret-oauth-token-1'), false);

    // 2. Add a Gemini API Key account and switch to it
    const keyAcc = accounts.addApiKeyAccount({ name: 'Dev Key', apiKey: 'AIzaSyTestSecretKey123456', note: 'backup' });
    assert.equal(keyAcc.authType, 'gemini-api-key');
    assert.equal(JSON.stringify(keyAcc).includes('AIzaSyTestSecretKey123456'), false);
    assert.equal(fs.readdirSync(legacyTokensDir).length, 1);

    const actKey = accounts.activateAccount(keyAcc.id);
    assert.equal(actKey.runtimeEnv.GEMINI_API_KEY, 'AIzaSyTestSecretKey123456');
    assert.equal(storage.readSettings().settings.modelProvider, 'gemini');

    // 3. Simulate external CLI refresh of native OAuth token; switching back clears GEMINI_API_KEY without touching native OAuth file
    fs.writeFileSync(
      oauthPath,
      JSON.stringify({ token: 'updated-by-official-cli', auth_method: 'oauth-personal', id_token_email: 'alice@example.com' }),
      { mode: 0o600 }
    );
    const actOauth = accounts.activateAccount(NATIVE_OAUTH_ACCOUNT_ID);
    assert.equal(actOauth.runtimeEnv.GEMINI_API_KEY, undefined);
    assert.equal(storage.readSettings().settings.modelProvider, undefined);
    assert.match(fs.readFileSync(oauthPath, 'utf8'), /updated-by-official-cli/);
    assert.equal(JSON.stringify(actOauth).includes('updated-by-official-cli'), false);

    // 4. Native CLI OAuth entry cannot be deleted; deleting active API key reverts cleanly to native CLI OAuth
    assert.throws(() => accounts.deleteAccount(NATIVE_OAUTH_ACCOUNT_ID), /不可删除/);
    accounts.activateAccount(keyAcc.id);
    assert.equal(accounts.getRuntimeEnv().GEMINI_API_KEY, 'AIzaSyTestSecretKey123456');
    const delRes = accounts.deleteAccount(keyAcc.id);
    assert.equal(delRes.activeAccountId, NATIVE_OAUTH_ACCOUNT_ID);
    assert.equal(delRes.runtimeEnv.GEMINI_API_KEY, undefined);
    assert.equal(accounts.getRuntimeEnv().GEMINI_API_KEY, undefined);
    assert.equal(storage.readSettings().settings.modelProvider, undefined);

    // 5. Multi-workspace add (with auto-create + trustedWorkspaces sync), update, browse, remove
    const ws2Path = path.join(dirs.root, 'project-beta');
    const ws2 = storage.addWorkspace({
      path: ws2Path,
      name: 'Project Beta',
      createIfMissing: true,
      trustInSettings: true,
    });
    assert.equal(ws2.exists, true);
    assert.equal(ws2.trusted, true);
    assert.ok(storage.readSettings().settings.trustedWorkspaces.includes(ws2Path));

    const browsed = storage.browseDirectories(dirs.root);
    assert.ok(browsed.dirs.some((d) => d.name === 'project-beta'));

    const updatedWs = storage.updateWorkspace(ws2.id, { name: 'Beta v2', pinned: true, trusted: false });
    assert.equal(updatedWs.name, 'Beta v2');
    assert.equal(updatedWs.pinned, true);
    assert.equal(updatedWs.trusted, false);

    storage.removeWorkspace(ws2.id);
    assert.equal(storage.listWorkspaces().workspaces.some((w) => w.id === ws2.id), false);
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('busy session queues follow-up prompts by default and supports interrupt-and-send', async () => {
  const dirs = makeTempDirs();
  const fakeAgy = path.join(dirs.root, 'fake-agy-queue');
  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
let activePromptId = null;
let turn = 0;
rl.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') return send({ id, result: { sessionId: 'q-sess' } });
  if (method === 'session/resume') return send({ id, result: {} });
  if (method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (method === 'session/prompt') {
    turn += 1;
    if (turn === 1 || turn === 3) {
      // Hold turn 1 and turn 3 open until cancelled
      activePromptId = id;
    } else {
      const text = params.prompt.map((b) => b.text || '').join(' ');
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + text } },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
    }
  }
});
`,
    { mode: 0o700 }
  );
  const acp = new AcpManager({ defaultWorkspace: dirs.workspace, agyBin: fakeAgy });
  const events = [];
  acp.on('event', (e) => events.push(e));
  try {
    await acp.newSession({ cwd: dirs.workspace });

    // 1. Start turn 1 (holds open)
    const p1 = await acp.startPrompt({ sessionId: 'q-sess', cwd: dirs.workspace, text: 'first' });
    assert.equal(p1.accepted, true);
    assert.equal(p1.queued, false);
    assert.equal(acp.isPromptRunning('q-sess'), true);

    // 2. Follow-up prompt while busy is queued instead of throwing "Session is busy"
    const p2 = await acp.startPrompt({ sessionId: 'q-sess', cwd: dirs.workspace, text: 'second' });
    assert.equal(p2.accepted, true);
    assert.equal(p2.queued, true);
    assert.equal(acp.getQueuedPrompts('q-sess').length, 1);

    // 3. Flush cancels turn 1 and runs queued turn 2
    await acp.flushQueuedPrompts({ sessionId: 'q-sess' });
    for (let i = 0; i < 40 && acp.isPromptRunning('q-sess'); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(acp.isPromptRunning('q-sess'), false);
    assert.equal(acp.getQueuedPrompts('q-sess').length, 0);
    const replyChunk = events.find(
      (e) => e.type === 'acp_update' && e.update?.sessionUpdate === 'agent_message_chunk'
    );
    assert.equal(replyChunk?.update?.content?.text, 'reply:second');

    // 4. Verify busyMode: 'interrupt' interrupts an in-flight turn immediately and sends the new prompt
    const p3 = await acp.startPrompt({ sessionId: 'q-sess', cwd: dirs.workspace, text: 'third-held' });
    assert.equal(p3.accepted, true);
    assert.equal(acp.isPromptRunning('q-sess'), true);
    const p4 = await acp.startPrompt({
      sessionId: 'q-sess',
      cwd: dirs.workspace,
      text: 'fourth-interrupt',
      busyMode: 'interrupt',
    });
    assert.equal(p4.accepted, true);
    assert.equal(p4.queued, false);
    for (let i = 0; i < 40 && acp.isPromptRunning('q-sess'); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(acp.isPromptRunning('q-sess'), false);
    assert.ok(
      events.some((e) => e.type === 'acp_update' && e.update?.content?.text === 'reply:fourth-interrupt')
    );
  } finally {
    await acp.stop();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('missing CLI reports a recoverable startup error', async () => {
  const dirs = makeTempDirs();
  try {
    const acp = new AcpManager({ defaultWorkspace: dirs.workspace, agyBin: path.join(dirs.root, 'missing-agy') });
    await assert.rejects(acp.ensureStarted(), { code: 'ENOENT' });
    assert.equal(acp.getStatus().running, false);
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('HTTP server auth, path traversal guard, settings, customizations, and workspace CRUD', async () => {
  const dirs = makeTempDirs();
  const storage = new StorageManager({
    defaultWorkspace: dirs.workspace,
    appDataDir: dirs.appDataDir,
    globalConfigDir: dirs.globalConfigDir,
    globalAgentsSkillsDir: dirs.globalAgentsSkillsDir,
  });

  const mockAcp = {
    on() {},
    getStatus: () => ({ running: false, initialized: false }),
    getPendingPermissions: () => [],
    async stop() {},
  };

  const app = createAgyWebServer({
    workspace: dirs.workspace,
    token: 'unit-test-secret-token',
    tokenFilePath: path.join(dirs.root, '.auth-token'),
    accessUrlFile: path.join(dirs.root, 'access-url.txt'),
    storage,
    acp: mockAcp,
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check without token reports authRequired=true, authenticated=false
    const hUnauth = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(hUnauth.ok, true);
    assert.equal(hUnauth.authRequired, true);
    assert.equal(hUnauth.authenticated, false);

    // 2. Protected API returns 403 TOKEN_REQUIRED (never 401, so reverse-proxy Basic Auth stays cached)
    const unauthSettings = await fetch(`${baseUrl}/api/settings`);
    assert.equal(unauthSettings.status, 403);
    assert.equal(unauthSettings.headers.get('www-authenticate'), null);
    assert.equal((await unauthSettings.json()).code, 'TOKEN_REQUIRED');

    // 3. Protected API succeeds with Bearer token
    const headers = {
      Authorization: 'Bearer unit-test-secret-token',
      'Content-Type': 'application/json',
    };
    const putSettings = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ settings: { agentMode: 'plan', verbosity: 'high' } }),
    });
    assert.equal(putSettings.status, 200);
    const getSettings = await fetch(`${baseUrl}/api/settings`, { headers }).then((r) => r.json());
    assert.equal(getSettings.settings.agentMode, 'plan');
    assert.equal(getSettings.settings.verbosity, 'high');

    // 4. Path traversal protection (403 without token auth error code)
    const traversalRes = await fetch(
      `${baseUrl}/api/workspace/file?workspace=${encodeURIComponent(dirs.workspace)}&path=../../etc/passwd`,
      { headers }
    );
    assert.equal(traversalRes.status, 403);
    assert.equal((await traversalRes.json()).code, undefined);

    // 5. Workspace write/read/tree/search
    const writeFileRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        workspace: dirs.workspace,
        path: 'src/hello.txt',
        content: 'hello world',
      }),
    });
    assert.equal(writeFileRes.status, 200);
    const readFileRes = await fetch(
      `${baseUrl}/api/workspace/file?workspace=${encodeURIComponent(dirs.workspace)}&path=src/hello.txt`,
      { headers }
    ).then((r) => r.json());
    assert.equal(readFileRes.content, 'hello world');

    // 6. Customizations create/discover/delete
    const putSkill = await fetch(`${baseUrl}/api/customizations/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        type: 'skill',
        scope: 'workspace',
        name: 'demo-skill',
        content: '---\nname: demo-skill\ndescription: Demo test skill\n---\n\n# Demo\n',
        workspaceDir: dirs.workspace,
      }),
    });
    assert.equal(putSkill.status, 200);
    const disc = await fetch(
      `${baseUrl}/api/customizations?workspace=${encodeURIComponent(dirs.workspace)}`,
      { headers }
    ).then((r) => r.json());
    assert.ok(disc.skills.some((s) => s.name === 'demo-skill' && s.scope === 'workspace'));

    // 7. Cookie auth flow via GET /?token=...
    const rootRes = await fetch(`${baseUrl}/?token=unit-test-secret-token`);
    assert.equal(rootRes.status, 200);
    const setCookie = rootRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /agy_web_token=/);

    // 8. Live PTY WebSocket upgrade & bash echo
    const wsKey = crypto.randomBytes(16).toString('base64');
    const wsOutput = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write(
          [
            `GET /ws/terminal?mode=bash&cwd=${encodeURIComponent(dirs.workspace)}&token=unit-test-secret-token HTTP/1.1`,
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${wsKey}`,
            'Sec-WebSocket-Version: 13',
            '\r\n',
          ].join('\r\n')
        );
      });
      let handshakeDone = false;
      let accText = '';
      const parser = createWsFrameParser(({ opcode, payload }) => {
        if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.type === 'output') {
              accText += msg.data;
              if (accText.includes('PTY_OK_999')) {
                sock.end();
                resolve(accText);
              }
            }
          } catch {}
        }
      });

      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`PTY test timed out. Captured: ${accText}`));
      }, 6000);

      sock.on('data', (chunk) => {
        if (!handshakeDone) {
          const str = chunk.toString('utf8');
          const idx = str.indexOf('\r\n\r\n');
          if (idx === -1) return;
          handshakeDone = true;
          assert.match(str.slice(0, idx), /101 Switching Protocols/);
          const rest = chunk.subarray(Buffer.byteLength(str.slice(0, idx + 4), 'utf8'));
          if (rest.length) parser(rest);
          // Send masked WS command
          const msgBuf = Buffer.from(JSON.stringify({ type: 'input', data: 'echo PTY_OK_999\r' }));
          const m = crypto.randomBytes(4);
          const out = Buffer.alloc(msgBuf.length);
          for (let i = 0; i < msgBuf.length; i++) out[i] = msgBuf[i] ^ m[i % 4];
          const lenByte = msgBuf.length < 126 ? 0x80 | msgBuf.length : 0x80 | 126;
          const hdr =
            msgBuf.length < 126
              ? Buffer.from([0x81, lenByte])
              : (() => {
                  const b = Buffer.alloc(4);
                  b[0] = 0x81;
                  b[1] = 0xfe;
                  b.writeUInt16BE(msgBuf.length, 2);
                  return b;
                })();
          sock.write(Buffer.concat([hdr, m, out]));
        } else {
          parser(chunk);
        }
      });
      sock.on('close', () => clearTimeout(timer));
      sock.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    assert.match(wsOutput, /PTY_OK_999/);
  } finally {
    await app.shutdown();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('AcpManager launches with --agent / --add-dir, passes additionalDirectories on session/new, and restarts on flag changes', async () => {
  const dirs = makeTempDirs();
  const extraDirA = path.join(dirs.root, 'extra-a');
  const extraDirB = path.join(dirs.root, 'extra-b');
  fs.mkdirSync(extraDirA, { recursive: true });
  fs.mkdirSync(extraDirB, { recursive: true });

  const spawnLog = path.join(dirs.root, 'spawn-argv.jsonl');
  const fakeAgy = path.join(dirs.root, 'fake-agy-flags');
  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + '\\n');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
rl.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') {
    return send({ id, result: { sessionId: 'flag-sess-' + process.pid, receivedParams: params } });
  }
  send({ id, result: {} });
});
`,
    { mode: 0o700 }
  );

  const acp = new AcpManager({ defaultWorkspace: dirs.workspace, agyBin: fakeAgy });
  try {
    const s1 = await acp.ensureStarted({ agent: 'code-reviewer', addDirs: [extraDirA] });
    assert.equal(s1.flags.agent, 'code-reviewer');
    assert.deepEqual(s1.flags.addDirs, [extraDirA]);

    const sess1 = await acp.newSession({ cwd: dirs.workspace, additionalDirectories: [extraDirB] });
    assert.deepEqual(sess1.receivedParams.additionalDirectories, [extraDirA, extraDirB]);
    assert.deepEqual(sess1.cachedMeta.additionalDirectories, [extraDirA, extraDirB]);
    assert.equal(sess1.cachedMeta.agent, 'code-reviewer');

    // No flag change -> does NOT restart
    const s2 = await acp.ensureStarted({ agent: 'code-reviewer', addDirs: [extraDirA] });
    assert.equal(s2.restarted, false);
    assert.equal(s2.pid, s1.pid);

    // Changing agent or addDirs -> cleanly restarts with updated argv
    const s3 = await acp.ensureStarted({ agent: 'architect', addDirs: [extraDirB] });
    assert.equal(s3.restarted, true);
    assert.notEqual(s3.pid, s1.pid);
    assert.equal(s3.flags.agent, 'architect');
    assert.deepEqual(s3.flags.addDirs, [extraDirB]);

    const spawns = fs
      .readFileSync(spawnLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(spawns.length, 2);
    assert.deepEqual(spawns[0].argv, ['acp', '--agent', 'code-reviewer', '--add-dir', extraDirA]);
    assert.deepEqual(spawns[1].argv, ['acp', '--agent', 'architect', '--add-dir', extraDirB]);
  } finally {
    await acp.stop();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Workspace mkdir/delete guards, Git write actions, and /api/system/update + install endpoints work cleanly', async () => {
  const { execFileSync } = await import('node:child_process');
  const dirs = makeTempDirs();
  execFileSync('git', ['init'], { cwd: dirs.workspace });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dirs.workspace });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dirs.workspace });

  const fakeAgy = path.join(dirs.root, 'fake-agy-sys');
  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 9.9.9-test'); process.exit(0); }
if (args[0] === 'update') { console.log('Updated CLI to 9.9.9-test'); process.exit(0); }
if (args[0] === 'install') { console.log('Configured PATH: ' + args.join(' ')); process.exit(0); }
console.log('ok');
`,
    { mode: 0o700 }
  );

  const storage = new StorageManager({
    defaultWorkspace: dirs.workspace,
    appDataDir: dirs.appDataDir,
    globalConfigDir: dirs.globalConfigDir,
    globalAgentsSkillsDir: dirs.globalAgentsSkillsDir,
  });

  const mockAcp = {
    on() {},
    getStatus: () => ({ running: false, initialized: false, promptingSessions: [] }),
    getPendingPermissions: () => [],
    async stop() {},
  };

  const app = createAgyWebServer({
    workspace: dirs.workspace,
    token: 'unit-test-secret-token',
    tokenFilePath: path.join(dirs.root, '.auth-token'),
    accessUrlFile: path.join(dirs.root, 'access-url.txt'),
    storage,
    acp: mockAcp,
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const headers = {
    Authorization: 'Bearer unit-test-secret-token',
    'Content-Type': 'application/json',
  };
  const prevAgyBin = process.env.AGY_BIN;
  process.env.AGY_BIN = fakeAgy;

  try {
    // 1. Workspace mkdir, write, delete + security guards
    const mkdirRes = await fetch(`${baseUrl}/api/workspace/mkdir`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspace: dirs.workspace, path: 'docs/sub' }),
    });
    assert.equal(mkdirRes.status, 200);
    assert.equal(fs.existsSync(path.join(dirs.workspace, 'docs', 'sub')), true);

    await fetch(`${baseUrl}/api/workspace/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ workspace: dirs.workspace, path: 'docs/sub/readme.md', content: '# Hi\n' }),
    });

    const delGitRes = await fetch(
      `${baseUrl}/api/workspace/file?workspace=${encodeURIComponent(dirs.workspace)}&path=.git`,
      { method: 'DELETE', headers }
    );
    assert.equal(delGitRes.status, 403);

    const delTraversal = await fetch(
      `${baseUrl}/api/workspace/file?workspace=${encodeURIComponent(dirs.workspace)}&path=../outside`,
      { method: 'DELETE', headers }
    );
    assert.equal(delTraversal.status, 403);

    // 2. Git stage_all, unstage_all, commit
    const stageRes = await fetch(`${baseUrl}/api/workspace/git`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspace: dirs.workspace, action: 'stage_all' }),
    }).then((r) => r.json());
    assert.equal(stageRes.ok, true);
    assert.match(stageRes.git.status, /A\s+docs\/sub\/readme\.md/);

    const unstageRes = await fetch(`${baseUrl}/api/workspace/git`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspace: dirs.workspace, action: 'unstage_all' }),
    }).then((r) => r.json());
    assert.equal(unstageRes.ok, true);
    assert.match(unstageRes.git.status, /\?\?\s+docs\//);

    const commitRes = await fetch(`${baseUrl}/api/workspace/git`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspace: dirs.workspace,
        action: 'commit',
        message: 'Initial commit',
        stageAll: true,
      }),
    }).then((r) => r.json());
    assert.equal(commitRes.ok, true);
    assert.match(commitRes.git.log, /Initial commit/);

    // Delete file & folder after test
    const delFileRes = await fetch(
      `${baseUrl}/api/workspace/file?workspace=${encodeURIComponent(dirs.workspace)}&path=docs/sub/readme.md`,
      { method: 'DELETE', headers }
    );
    assert.equal(delFileRes.status, 200);
    assert.equal(fs.existsSync(path.join(dirs.workspace, 'docs', 'sub', 'readme.md')), false);

    // 3. System update & install endpoints
    const upRes = await fetch(`${baseUrl}/api/system/update`, { method: 'POST', headers }).then((r) => r.json());
    assert.equal(upRes.ok, true);
    assert.equal(upRes.version, 'agy 9.9.9-test');
    assert.match(upRes.output, /Updated CLI to 9\.9\.9-test/);

    const instRes = await fetch(`${baseUrl}/api/system/install`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dir: '/usr/local/bin', skipAliases: true }),
    }).then((r) => r.json());
    assert.equal(instRes.ok, true);
    assert.match(instRes.output, /--dir \/usr\/local\/bin --skip-aliases/);
  } finally {
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
    await app.shutdown();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('30-day persistent session tokens: HMAC signing, expiration, cookies, and HTTP/SSE auth', async () => {
  const masterToken = 'master-secret-token-for-30d-test';
  const baseNow = Date.UTC(2026, 0, 1, 0, 0, 0);

  // 1. Unit tests for createSessionToken / verifySessionToken / verifyAuthToken / cookies
  const minted = createSessionToken(masterToken, { now: baseNow });
  assert.equal(SESSION_TTL_SECONDS, 2592000);
  assert.equal(minted.maxAgeSeconds, 2592000);
  assert.equal(minted.expiresAt, baseNow + 30 * 24 * 60 * 60 * 1000);
  assert.match(minted.sessionToken, /^v1\.\d+\.[0-9a-f]{64}$/);

  const validCheck = verifySessionToken(minted.sessionToken, masterToken, { now: baseNow + 1000 });
  assert.deepEqual(validCheck, { valid: true, expired: false, expiresAt: minted.expiresAt });

  const expiredCheck = verifySessionToken(minted.sessionToken, masterToken, { now: minted.expiresAt });
  assert.deepEqual(expiredCheck, { valid: false, expired: true, expiresAt: minted.expiresAt });

  const parts = minted.sessionToken.split('.');
  const tamperedTs = verifySessionToken(`v1.${Number(parts[1]) + 1000}.${parts[2]}`, masterToken, { now: baseNow });
  assert.deepEqual(tamperedTs, { valid: false, expired: false, expiresAt: null });

  const tamperedSig = `v1.${parts[1]}.${'0'.repeat(64)}`;
  assert.deepEqual(verifySessionToken(tamperedSig, masterToken, { now: baseNow }), {
    valid: false,
    expired: false,
    expiresAt: null,
  });

  assert.deepEqual(verifySessionToken(minted.sessionToken, 'wrong-master-token', { now: baseNow }), {
    valid: false,
    expired: false,
    expiresAt: null,
  });

  assert.deepEqual(verifyAuthToken(masterToken, masterToken, { now: baseNow }), {
    valid: true,
    kind: 'master',
    expired: false,
    expiresAt: null,
  });
  assert.deepEqual(verifyAuthToken(minted.sessionToken, masterToken, { now: baseNow }), {
    valid: true,
    kind: 'session',
    expired: false,
    expiresAt: minted.expiresAt,
  });

  const httpCookie = buildAuthCookieHeader(minted.sessionToken, {
    maxAgeSeconds: minted.maxAgeSeconds,
    expiresAt: minted.expiresAt,
    secure: false,
  });
  assert.match(httpCookie, /agy_web_token=v1\./);
  assert.match(httpCookie, /HttpOnly/);
  assert.match(httpCookie, /Max-Age=2592000/);
  assert.match(httpCookie, /Expires=/);
  assert.match(httpCookie, /SameSite=Lax/);
  assert.equal(/;\s*Secure\b/.test(httpCookie), false);

  const httpsCookie = buildAuthCookieHeader(minted.sessionToken, {
    maxAgeSeconds: minted.maxAgeSeconds,
    expiresAt: minted.expiresAt,
    secure: true,
  });
  assert.match(httpsCookie, /;\s*Secure\b/);

  const clearHttpCookie = buildClearAuthCookieHeader({ secure: false });
  assert.match(clearHttpCookie, /Max-Age=0/);
  assert.match(clearHttpCookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
  assert.equal(/;\s*Secure\b/.test(clearHttpCookie), false);

  const clearHttpsCookie = buildClearAuthCookieHeader({ secure: true });
  assert.match(clearHttpsCookie, /Max-Age=0/);
  assert.match(clearHttpsCookie, /;\s*Secure\b/);

  // 2. HTTP integration test
  const dirs = makeTempDirs();
  const storage = new StorageManager({
    defaultWorkspace: dirs.workspace,
    appDataDir: dirs.appDataDir,
    globalConfigDir: dirs.globalConfigDir,
    globalAgentsSkillsDir: dirs.globalAgentsSkillsDir,
  });
  const mockAcp = {
    on() {},
    getStatus: () => ({ running: false, initialized: false, promptingSessions: [] }),
    getPendingPermissions: () => [],
    async stop() {},
  };
  const app = createAgyWebServer({
    workspace: dirs.workspace,
    token: masterToken,
    tokenFilePath: path.join(dirs.root, '.auth-token'),
    accessUrlFile: path.join(dirs.root, 'access-url.txt'),
    storage,
    acp: mockAcp,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // Login with master token behind HTTPS proxy headers -> sets persistent Secure 30-day cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ token: masterToken }),
    });
    assert.equal(loginRes.status, 200);
    const loginSetCookie = loginRes.headers.get('set-cookie') || '';
    assert.match(loginSetCookie, /agy_web_token=v1\./);
    assert.match(loginSetCookie, /HttpOnly/);
    assert.match(loginSetCookie, /Max-Age=2592000/);
    assert.match(loginSetCookie, /Expires=/);
    assert.match(loginSetCookie, /SameSite=Lax/);
    assert.match(loginSetCookie, /;\s*Secure\b/);

    const loginBody = await loginRes.json();
    assert.equal(loginBody.ok, true);
    assert.equal(loginBody.authenticated, true);
    assert.equal(loginBody.ttlDays, 30);
    assert.match(loginBody.sessionToken, /^v1\.\d+\.[0-9a-f]{64}$/);
    assert.ok(loginBody.expiresAt > Date.now());

    const cookiePair = loginSetCookie.split(';')[0];

    // Cookie-only auth on /api/health, /api/settings, /api/events
    const healthRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Cookie: cookiePair },
    }).then((r) => r.json());
    assert.equal(healthRes.authenticated, true);
    assert.equal(healthRes.authTtlDays, 30);
    assert.equal(healthRes.authExpiresAt, loginBody.expiresAt);

    const settingsByCookie = await fetch(`${baseUrl}/api/settings`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(settingsByCookie.status, 200);

    const settingsByHeader = await fetch(`${baseUrl}/api/settings`, {
      headers: { 'x-agy-token': loginBody.sessionToken },
    });
    assert.equal(settingsByHeader.status, 200);

    const sseCtrl = new AbortController();
    const sseByCookie = await fetch(`${baseUrl}/api/events`, {
      headers: { Cookie: cookiePair },
      signal: sseCtrl.signal,
    });
    assert.equal(sseByCookie.status, 200);
    sseCtrl.abort();

    // POST /api/auth/login rejects a sessionToken or wrong token with 403 TOKEN_INVALID (no 401)
    const reloginWithSession = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: loginBody.sessionToken }),
    });
    assert.equal(reloginWithSession.status, 403);
    assert.equal(reloginWithSession.headers.get('www-authenticate'), null);
    assert.equal((await reloginWithSession.json()).code, 'TOKEN_INVALID');

    const badMasterLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-master-token' }),
    });
    assert.equal(badMasterLogin.status, 403);
    assert.equal(badMasterLogin.headers.get('www-authenticate'), null);
    assert.equal((await badMasterLogin.json()).code, 'TOKEN_INVALID');

    // Expired signed session token is rejected with 403 TOKEN_REQUIRED
    const expiredSession = createSessionToken(masterToken, { ttlMs: -5000 }).sessionToken;
    const expiredSettings = await fetch(`${baseUrl}/api/settings`, {
      headers: { 'x-agy-token': expiredSession },
    });
    assert.equal(expiredSettings.status, 403);
    assert.equal(expiredSettings.headers.get('www-authenticate'), null);
    assert.equal((await expiredSettings.json()).code, 'TOKEN_REQUIRED');

    const expiredHealth = await fetch(`${baseUrl}/api/health`, {
      headers: { 'x-agy-token': expiredSession },
    }).then((r) => r.json());
    assert.equal(expiredHealth.authenticated, false);

    // Request with expired x-agy-token header PLUS valid Cookie still succeeds (multi-candidate check)
    const fallbackToCookie = await fetch(`${baseUrl}/api/settings`, {
      headers: {
        'x-agy-token': expiredSession,
        Cookie: cookiePair,
      },
    });
    assert.equal(fallbackToCookie.status, 200);

    // GET /?token=<masterToken> sets persistent 30-day signed cookie
    const rootWithQuery = await fetch(`${baseUrl}/?token=${encodeURIComponent(masterToken)}`);
    assert.equal(rootWithQuery.status, 200);
    const rootCookie = rootWithQuery.headers.get('set-cookie') || '';
    assert.match(rootCookie, /agy_web_token=v1\./);
    assert.match(rootCookie, /Max-Age=2592000/);

    // POST /api/auth/logout clears cookie properly including Secure under HTTPS proxy
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.equal(logoutRes.status, 200);
    const logoutCookie = logoutRes.headers.get('set-cookie') || '';
    assert.match(logoutCookie, /Max-Age=0/);
    assert.match(logoutCookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
    assert.match(logoutCookie, /;\s*Secure\b/);

    // Unauthenticated WebSocket upgrade gets 403 Forbidden (not 401)
    const wsStatusLine = await new Promise((resolve, reject) => {
      const addr = app.server.address();
      const sock = net.createConnection({ host: '127.0.0.1', port: addr.port }, () => {
        sock.write(
          [
            'GET /ws/terminal?mode=bash HTTP/1.1',
            `Host: 127.0.0.1:${addr.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            '\r\n',
          ].join('\r\n')
        );
      });
      let acc = '';
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('Timed out waiting for WS rejection'));
      }, 3000);
      sock.on('data', (chunk) => {
        acc += chunk.toString('utf8');
        if (acc.includes('\r\n')) {
          clearTimeout(timer);
          sock.destroy();
          resolve(acc.split('\r\n')[0]);
        }
      });
      sock.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(wsStatusLine, 'HTTP/1.1 403 Forbidden');
  } finally {
    await app.shutdown();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('web preferences persist sandbox, skip-permissions, model, effort, and mode across server restarts', async () => {
  const dirs = makeTempDirs();
  const extraDir = path.join(dirs.root, 'extra-prefs-dir');
  fs.mkdirSync(extraDir, { recursive: true });

  const fakeAgy = path.join(dirs.root, 'fake-agy-prefs');
  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
let permSeq = 500;
const waiters = new Map();
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const w = waiters.get(msg.id);
    if (w) { waiters.delete(msg.id); w(msg.result); }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') {
    return send({
      id,
      result: {
        sessionId: 'prefs-sess',
        configOptions: [
          { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }] },
          { id: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }] },
          { id: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
        ],
      },
    });
  }
  if (method === 'session/set_config_option') {
    return send({
      id,
      result: {
        configOptions: [
          { id: params.configId, currentValue: params.value, options: [] },
        ],
      },
    });
  }
  if (method === 'session/prompt') {
    const reqId = permSeq++;
    waiters.set(reqId, (res) => send({ id, result: { outcome: res.outcome } }));
    send({
      id: reqId,
      method: 'session/request_permission',
      params: {
        sessionId: params.sessionId,
        toolCall: { title: 'edit file' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      },
    });
  }
});
`,
    { mode: 0o700 }
  );

  const storageOpts = {
    appDataDir: dirs.appDataDir,
    globalConfigDir: dirs.globalConfigDir,
    globalAgentsSkillsDir: dirs.globalAgentsSkillsDir,
  };
  const storage1 = new StorageManager({ defaultWorkspace: dirs.workspace, ...storageOpts });
  const initialRead = storage1.readWebPrefs();
  assert.equal(initialRead.dangerouslySkipPermissions, false);
  assert.equal(initialRead.sandbox, false);
  assert.equal(initialRead.model, '');

  const writtenDirect = storage1.writeWebPrefs({ model: 'gemini-4-neon', effort: 'high' });
  assert.equal(writtenDirect.model, 'gemini-4-neon');
  assert.equal(storage1.readWebPrefs().model, 'gemini-4-neon');

  const acp1 = new AcpManager({ defaultWorkspace: dirs.workspace, agyBin: fakeAgy });
  const app1 = createAgyWebServer({
    workspace: dirs.workspace,
    token: 'prefs-test-token',
    tokenFilePath: path.join(dirs.root, '.auth-token'),
    accessUrlFile: path.join(dirs.root, 'access-url.txt'),
    storage: storage1,
    acp: acp1,
  });
  await new Promise((resolve) => app1.server.listen(0, '127.0.0.1', resolve));
  const base1 = `http://127.0.0.1:${app1.server.address().port}`;
  const headers = { Authorization: 'Bearer prefs-test-token', 'Content-Type': 'application/json' };

  try {
    const startRes = await fetch(`${base1}/api/acp/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sandbox: false,
        dangerouslySkipPermissions: true,
        agent: 'code-reviewer',
        addDirs: [extraDir],
      }),
    });
    assert.equal(startRes.status, 200);

    const newSessRes = await fetch(`${base1}/api/acp/sessions/new`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cwd: dirs.workspace }),
    }).then((r) => r.json());
    assert.equal(newSessRes.sessionId, 'prefs-sess');

    for (const [configId, value] of [
      ['model', 'gemini-pro-orchestrator-neon'],
      ['thought_level', 'xhigh'],
      ['mode', 'plan'],
    ]) {
      const cfgRes = await fetch(`${base1}/api/acp/sessions/config`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId: 'prefs-sess', configId, value }),
      });
      assert.equal(cfgRes.status, 200);
    }

    const gotPrefs = await fetch(`${base1}/api/web-prefs`, { headers }).then((r) => r.json());
    assert.equal(gotPrefs.dangerouslySkipPermissions, true);
    assert.equal(gotPrefs.sandbox, false);
    assert.equal(gotPrefs.agent, 'code-reviewer');
    assert.deepEqual(gotPrefs.addDirs, [extraDir]);
    assert.equal(gotPrefs.model, 'gemini-pro-orchestrator-neon');
    assert.equal(gotPrefs.effort, 'xhigh');
    assert.equal(gotPrefs.mode, 'plan');
    assert.ok(gotPrefs.updatedAt > 0);

    const putRes = await fetch(`${base1}/api/web-prefs`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ effort: 'medium' }),
    }).then((r) => r.json());
    assert.equal(putRes.effort, 'medium');
    assert.equal(putRes.model, 'gemini-pro-orchestrator-neon');
  } finally {
    await app1.shutdown();
    await new Promise((resolve) => app1.server.close(resolve));
  }

  // Simulated server restart: create a brand-new server with default AcpManager
  const app2 = createAgyWebServer({
    workspace: dirs.workspace,
    token: 'prefs-test-token',
    tokenFilePath: path.join(dirs.root, '.auth-token'),
    accessUrlFile: path.join(dirs.root, 'access-url.txt'),
    storageOptions: storageOpts,
  });
  app2.acp.agyBin = fakeAgy;
  await new Promise((resolve) => app2.server.listen(0, '127.0.0.1', resolve));
  const base2 = `http://127.0.0.1:${app2.server.address().port}`;

  try {
    // 1. Even before any frontend toggle, server AcpManager starts with persisted flags
    const statusBeforeStart = await fetch(`${base2}/api/acp/status`, { headers }).then((r) => r.json());
    assert.equal(statusBeforeStart.flags.dangerouslySkipPermissions, true);
    assert.equal(statusBeforeStart.flags.agent, 'code-reviewer');
    assert.deepEqual(statusBeforeStart.flags.addDirs, [extraDir]);

    // 2. First prompt auto-approves permission without re-toggling dangerouslySkipPermissions
    await app2.acp.newSession({ cwd: dirs.workspace });
    const promptRes = await app2.acp.prompt({ sessionId: 'prefs-sess', text: 'do work' });
    assert.deepEqual(promptRes.outcome, { outcome: 'selected', optionId: 'allow' });
    assert.equal(app2.acp.getPendingPermissions('prefs-sess').length, 0);
  } finally {
    await app2.shutdown();
    await new Promise((resolve) => app2.server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});


test('retires /api/accounts/oauth/* vault endpoints (410 Gone) and syncs runtimeEnv on API key delete', async () => {
  const dirs = makeTempDirs();
  const app = createAgyWebServer({
    workspace: dirs.workspace,
    token: 'oauth-gone-token',
    tokenFilePath: path.join(dirs.root, '.auth-token'),
    accessUrlFile: path.join(dirs.root, 'access-url.txt'),
    storageOptions: {
      appDataDir: dirs.appDataDir,
      globalConfigDir: dirs.globalConfigDir,
      globalAgentsSkillsDir: dirs.globalAgentsSkillsDir,
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { Authorization: 'Bearer oauth-gone-token', 'Content-Type': 'application/json' };

  try {
    for (const endpoint of ['/api/accounts/oauth/prepare', '/api/accounts/oauth/capture']) {
      const res = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 410);
      const payload = await res.json();
      assert.equal(payload.code, 'OAUTH_VAULT_REMOVED');
    }

    const added = await fetch(`${base}/api/accounts/apikey`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Overflow Key', apiKey: 'AIzaSyOverflowKey987654' }),
    }).then((r) => r.json());
    const keyId = added.account.id;
    assert.ok(keyId);

    const actRes = await fetch(`${base}/api/accounts/${encodeURIComponent(keyId)}/activate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(actRes.status, 200);
    assert.equal(app.acp.runtimeEnv.GEMINI_API_KEY, 'AIzaSyOverflowKey987654');

    const delRes = await fetch(`${base}/api/accounts/${encodeURIComponent(keyId)}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delRes.status, 200);
    const delPayload = await delRes.json();
    assert.equal(delPayload.activeAccountId, NATIVE_OAUTH_ACCOUNT_ID);
    assert.equal(app.acp.runtimeEnv.GEMINI_API_KEY, undefined);
  } finally {
    await app.shutdown();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('getUsageQuota caches results and enforces forced-refresh cooldown', async () => {
  const dirs = makeTempDirs();
  const prevAgyBin = process.env.AGY_BIN;
  const counterFile = path.join(dirs.root, 'calls.txt');
  const fakeAgy = path.join(dirs.root, 'fake-agy-quota');

  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(counterFile)}, args.join(' ') + '\\n');
if (args.includes('/usage')) {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [{ name: 'Gemini', buckets: [{ id: '5h', window: '5h', remaining_fraction: 0.9 }] }],
      },
    },
  }));
} else if (args.includes('/credits')) {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 500 } } }));
}
`,
    { mode: 0o700 }
  );

  process.env.AGY_BIN = fakeAgy;
  clearQuotaCache();
  try {
    const q1 = await getUsageQuota({ forceRefresh: false, cwd: dirs.workspace });
    assert.equal(q1.ok, true);
    assert.equal(q1.cached, false);
    assert.equal(q1.credits.remaining, 500);

    const callsAfterFirst = fs.readFileSync(counterFile, 'utf8').trim().split('\n').length;
    assert.equal(callsAfterFirst, 2);

    // Normal cached read returns without spawning agy
    const q2 = await getUsageQuota({ forceRefresh: false, cwd: dirs.workspace });
    assert.equal(q2.cached, true);
    assert.equal(fs.readFileSync(counterFile, 'utf8').trim().split('\n').length, 2);

    // Rapid forceRefresh within 15s cooldown also returns cached payload without spawning agy
    const q3 = await getUsageQuota({ forceRefresh: true, cwd: dirs.workspace });
    assert.equal(q3.cached, true);
    assert.equal(fs.readFileSync(counterFile, 'utf8').trim().split('\n').length, 2);
  } finally {
    clearQuotaCache();
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
