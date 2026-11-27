import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const AGY_BIN = process.env.AGY_BIN || 'agy';

export class AcpManager extends EventEmitter {
  constructor({ defaultWorkspace, agyBin = AGY_BIN, initialFlags = {} }) {
    super();
    this.defaultWorkspace = defaultWorkspace;
    this.agyBin = agyBin;
    this.historyReplays = new Map();
    this.historyReplayPromises = new Map();
    this.promptingSessions = new Set();
    this.activePromptRpcIds = new Map();
    this.promptQueues = new Map();
    this.loadedSessions = new Set();
    this.lastPromptErrors = new Map();
    this.proc = null;
    this.initialized = false;
    this.agentInfo = null;
    this.agentCapabilities = null;
    this.authMethods = [];
    this.nextId = 1;
    this.pendingRequests = new Map();
    this.pendingPermissions = new Map();
    this.sessionMeta = new Map();
    this.activeFlags = {
      sandbox: Boolean(initialFlags?.sandbox),
      dangerouslySkipPermissions: Boolean(initialFlags?.dangerouslySkipPermissions),
      agent: String(initialFlags?.agent || '').trim(),
      addDirs: this.#normalizeAddDirs(initialFlags?.addDirs || []),
    };
    this.runtimeEnv = {};
    this.startPromise = null;
    this.stdoutBuffer = '';
    this.stderrTail = [];
  }

  setRuntimeEnv(env = {}) {
    this.runtimeEnv = { ...(env || {}) };
  }

  async restart() {
    if (this.proc) {
      await this.stop();
    }
    return this.ensureStarted();
  }

  #pickAllowOption(options = []) {
    if (!Array.isArray(options) || options.length === 0) return null;
    return (
      options.find((o) => o?.kind === 'allow_once') ||
      options.find((o) => typeof o?.kind === 'string' && o.kind.includes('allow')) ||
      options.find((o) => /allow/i.test(String(o?.optionId || o?.name || ''))) ||
      options[0]
    );
  }

  #autoApprovePending() {
    let approvedCount = 0;
    for (const [permissionId, record] of Array.from(this.pendingPermissions.entries())) {
      const opt = this.#pickAllowOption(record.params?.options || []);
      if (!opt?.optionId) continue;
      try {
        this.respondPermission(permissionId, { optionId: opt.optionId });
        approvedCount += 1;
      } catch {}
    }
    return approvedCount;
  }

  setAutoApprovePermissions(enabled) {
    const next = Boolean(enabled);
    const changed = next !== this.activeFlags.dangerouslySkipPermissions;
    this.activeFlags.dangerouslySkipPermissions = next;
    const autoApproved = next ? this.#autoApprovePending() : 0;
    if (changed || autoApproved > 0) {
      this.emit('event', { type: 'acp_ready', status: this.getStatus() });
    }
    return { ...this.getStatus(), restarted: false, autoApproved };
  }

  #normalizeAddDirs(dirs) {
    if (!Array.isArray(dirs)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of dirs) {
      const cleaned = String(raw || '').trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
    return out;
  }

  async ensureStarted(flags = {}) {
    if (flags.dangerouslySkipPermissions !== undefined) {
      this.activeFlags.dangerouslySkipPermissions = Boolean(flags.dangerouslySkipPermissions);
    }

    const nextSandbox =
      flags.sandbox !== undefined ? Boolean(flags.sandbox) : this.activeFlags.sandbox;
    const nextAgent =
      flags.agent !== undefined ? String(flags.agent || '').trim() : this.activeFlags.agent;
    const nextAddDirs =
      flags.addDirs !== undefined
        ? this.#normalizeAddDirs(flags.addDirs)
        : this.activeFlags.addDirs;

    const sandboxChanged = nextSandbox !== this.activeFlags.sandbox;
    const agentChanged = nextAgent !== this.activeFlags.agent;
    const addDirsChanged =
      nextAddDirs.length !== this.activeFlags.addDirs.length ||
      nextAddDirs.some((d, idx) => d !== this.activeFlags.addDirs[idx]);
    const needsRestart = sandboxChanged || agentChanged || addDirsChanged;

    if (this.proc && !this.proc.killed && this.initialized && !needsRestart) {
      const autoApproved = this.activeFlags.dangerouslySkipPermissions
        ? this.#autoApprovePending()
        : 0;
      if (flags.dangerouslySkipPermissions !== undefined) {
        this.emit('event', { type: 'acp_ready', status: this.getStatus() });
      }
      return { ...this.getStatus(), restarted: false, autoApproved };
    }
    let restarted = false;
    if (needsRestart && this.proc) {
      await this.stop();
      restarted = true;
    }
    if (this.startPromise) {
      await this.startPromise;
      const autoApproved = this.activeFlags.dangerouslySkipPermissions
        ? this.#autoApprovePending()
        : 0;
      if (flags.dangerouslySkipPermissions !== undefined) {
        this.emit('event', { type: 'acp_ready', status: this.getStatus() });
      }
      return { ...this.getStatus(), restarted, autoApproved };
    }

    this.activeFlags = {
      sandbox: nextSandbox,
      dangerouslySkipPermissions: Boolean(
        flags.dangerouslySkipPermissions ?? this.activeFlags.dangerouslySkipPermissions
      ),
      agent: nextAgent,
      addDirs: nextAddDirs,
    };

    this.startPromise = this.#spawnAndInit().finally(() => {
      this.startPromise = null;
    });
    const status = await this.startPromise;
    return { ...status, restarted };
  }

  async #spawnAndInit() {
    const args = ['acp'];
    if (this.activeFlags.sandbox) args.push('--sandbox');
    if (this.activeFlags.agent) args.push('--agent', this.activeFlags.agent);
    for (const dir of this.activeFlags.addDirs || []) {
      args.push('--add-dir', dir);
    }
    // Auto-approve permissions is handled hot inside AcpManager so toggling it
    // never interrupts or restarts an active session.

    this.initialized = false;
    this.stdoutBuffer = '';
    const childEnv = { ...process.env };
    if (this.runtimeEnv.GEMINI_API_KEY) {
      childEnv.GEMINI_API_KEY = this.runtimeEnv.GEMINI_API_KEY;
    } else if ('GEMINI_API_KEY' in this.runtimeEnv) {
      delete childEnv.GEMINI_API_KEY;
    }
    this.proc = spawn(this.agyBin, args, {
      cwd: this.defaultWorkspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    this.proc.stdout.on('data', (chunk) => {
      this.stdoutBuffer += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = this.stdoutBuffer.indexOf('\n')) !== -1) {
        const line = this.stdoutBuffer.slice(0, nlIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1);
        if (line) this.#handleLine(line);
      }
    });

    this.proc.stderr.on('data', (chunk) => {
      const lines = chunk.toString('utf8').split('\n').filter(Boolean);
      this.stderrTail.push(...lines);
      if (this.stderrTail.length > 80) {
        this.stderrTail.splice(0, this.stderrTail.length - 80);
      }
    });

    const proc = this.proc;
    const onFailure = (err, code = null, signal = null) => {
      if (this.proc !== proc) return;
      for (const pending of this.pendingRequests.values()) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(err);
      }
      this.pendingRequests.clear();
      this.pendingPermissions.clear();
      this.promptingSessions.clear();
      this.activePromptRpcIds.clear();
      this.promptQueues.clear();
      this.historyReplayPromises.clear();
      this.loadedSessions.clear();
      this.initialized = false;
      this.proc = null;
      this.emit('event', { type: 'acp_exit', code, signal, status: this.getStatus() });
    };
    proc.on('error', (err) => onFailure(err));
    proc.on('exit', (code, signal) => {
      onFailure(new Error(`agy acp exited (code=${code}, signal=${signal})`), code, signal);
    });

    const initResult = await this.#sendRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'agy-web', version: '1.0.0' },
      },
      25000
    );

    this.initialized = true;
    this.agentInfo = initResult?.agentInfo || null;
    this.agentCapabilities = initResult?.agentCapabilities || null;
    this.authMethods = initResult?.authMethods || [];
    this.emit('event', { type: 'acp_ready', status: this.getStatus() });
    return this.getStatus();
  }

  #handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.id !== undefined && !msg.method) {
      const pending = this.pendingRequests.get(msg.id);
      if (!pending) return;
      this.pendingRequests.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'session/request_permission') {
        const permissionId = crypto.randomUUID();
        const sessionId = msg.params?.sessionId || '';
        if (this.activeFlags.dangerouslySkipPermissions) {
          const opt = this.#pickAllowOption(msg.params?.options || []);
          if (opt?.optionId) {
            const outcome = { outcome: 'selected', optionId: opt.optionId };
            this.#sendResponse(msg.id, { outcome });
            this.emit('event', {
              type: 'permission_resolved',
              permissionId,
              sessionId,
              outcome,
              autoApproved: true,
            });
            return;
          }
        }
        const record = {
          permissionId,
          rpcId: msg.id,
          sessionId,
          params: msg.params || {},
          createdAt: new Date().toISOString(),
        };
        this.pendingPermissions.set(permissionId, record);
        this.emit('event', {
          type: 'permission_request',
          permissionId,
          sessionId,
          params: record.params,
          createdAt: record.createdAt,
        });
      } else {
        this.#sendError(msg.id, -32601, `Method not implemented in web bridge: ${msg.method}`);
      }
      return;
    }

    if (msg.method === 'session/update') {
      const sessionId = msg.params?.sessionId;
      const update = msg.params?.update;
      if (sessionId && update) {
        this.#cacheUpdate(sessionId, update);
        const replay = this.historyReplays.get(sessionId);
        if (replay) {
          replay.push(update);
          return;
        }
      }
      this.emit('event', {
        type: 'acp_update',
        sessionId,
        update,
      });
    }
  }

  #cacheUpdate(sessionId, update) {
    const meta = this.sessionMeta.get(sessionId) || {
      availableCommands: [],
      usage: null,
      configOptions: null,
    };
    if (update.sessionUpdate === 'available_commands_update') {
      meta.availableCommands = update.availableCommands || [];
    } else if (update.sessionUpdate === 'usage_update') {
      meta.usage = { used: update.used, size: update.size, cost: update.cost };
    } else if (update.sessionUpdate === 'config_option_update') {
      meta.configOptions = update.configOptions || meta.configOptions;
    } else if (update.sessionUpdate === 'current_mode_update') {
      meta.currentModeId = update.currentModeId;
    }
    this.sessionMeta.set(sessionId, meta);
  }

  #sendRaw(payload) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('agy acp process is not running');
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #sendRequest(method, params, timeoutMs = 30000, onRpcId = null) {
    const id = this.nextId++;
    if (onRpcId) onRpcId(id);
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRequests.delete(id);
              reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      this.pendingRequests.set(id, {
        resolve,
        reject,
        timer,
        method,
        sessionId: params?.sessionId || null,
      });
      try {
        this.#sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  #sendResponse(id, result) {
    this.#sendRaw({ jsonrpc: '2.0', id, result });
  }

  #sendError(id, code, message) {
    this.#sendRaw({ jsonrpc: '2.0', id, error: { code, message } });
  }

  getStatus() {
    return {
      running: Boolean(this.proc && !this.proc.killed),
      initialized: this.initialized,
      pid: this.proc?.pid || null,
      agentInfo: this.agentInfo,
      agentCapabilities: this.agentCapabilities,
      authMethods: this.authMethods,
      flags: this.activeFlags,
      pendingPermissionsCount: this.pendingPermissions.size,
      promptingSessions: Array.from(this.promptingSessions),
      stderrTail: this.stderrTail.slice(-15),
    };
  }

  getPendingPermissions(sessionId) {
    const items = [];
    for (const p of this.pendingPermissions.values()) {
      if (!sessionId || p.sessionId === sessionId) {
        items.push({
          permissionId: p.permissionId,
          sessionId: p.sessionId,
          params: p.params,
          createdAt: p.createdAt,
        });
      }
    }
    return items;
  }

  respondPermission(permissionId, { optionId, cancelled = false } = {}) {
    const record = this.pendingPermissions.get(permissionId);
    if (!record) {
      throw new Error(`Permission request "${permissionId}" not found or already resolved`);
    }
    this.pendingPermissions.delete(permissionId);
    const outcome =
      cancelled || !optionId
        ? { outcome: 'cancelled' }
        : { outcome: 'selected', optionId };
    this.#sendResponse(record.rpcId, { outcome });
    this.emit('event', {
      type: 'permission_resolved',
      permissionId,
      sessionId: record.sessionId,
      outcome,
    });
    return { ok: true, permissionId, outcome };
  }

  async newSession({ cwd, additionalDirectories = [], mcpServers = [] } = {}) {
    await this.ensureStarted();
    const mergedDirs = this.#normalizeAddDirs([
      ...(this.activeFlags.addDirs || []),
      ...(Array.isArray(additionalDirectories) ? additionalDirectories : []),
    ]);
    const params = {
      cwd: cwd || this.defaultWorkspace,
      mcpServers,
    };
    if (mergedDirs.length > 0) {
      params.additionalDirectories = mergedDirs;
      params._meta = { additionalDirectories: mergedDirs };
    }
    const res = await this.#sendRequest('session/new', params, 30000);
    if (res?.sessionId) {
      this.loadedSessions.add(res.sessionId);
      const existing = this.sessionMeta.get(res.sessionId) || {};
      this.sessionMeta.set(res.sessionId, {
        ...existing,
        models: res.models,
        modes: res.modes,
        configOptions: res.configOptions,
        tier: res._meta?.antigravity?.tier || null,
        additionalDirectories: mergedDirs,
        agent: this.activeFlags.agent || null,
      });
    }
    return { ...res, cachedMeta: this.sessionMeta.get(res?.sessionId) || null };
  }

  async loadOrResumeSession({
    sessionId,
    cwd,
    additionalDirectories = [],
    mcpServers = [],
    mode = 'resume',
  } = {}) {
    await this.ensureStarted();
    if (!sessionId) throw new Error('sessionId is required');
    const mergedDirs = this.#normalizeAddDirs([
      ...(this.activeFlags.addDirs || []),
      ...(Array.isArray(additionalDirectories) ? additionalDirectories : []),
    ]);
    const method = mode === 'load' ? 'session/load' : 'session/resume';
    if (mode === 'resume') {
      const existingMeta = this.sessionMeta.get(sessionId) || null;
      if (this.promptingSessions.has(sessionId)) {
        return {
          sessionId,
          alreadyActive: true,
          isPromptRunning: true,
          models: existingMeta?.models,
          modes: existingMeta?.modes,
          configOptions: existingMeta?.configOptions,
          cachedMeta: existingMeta,
        };
      }
      if (this.loadedSessions.has(sessionId) && existingMeta?.configOptions) {
        return {
          sessionId,
          alreadyAttached: true,
          isPromptRunning: false,
          models: existingMeta.models,
          modes: existingMeta.modes,
          configOptions: existingMeta.configOptions,
          cachedMeta: existingMeta,
        };
      }
    }
    if (this.historyReplayPromises.has(sessionId)) {
      const ongoing = await this.historyReplayPromises.get(sessionId);
      if (mode === 'load') return ongoing;
    }
    if (mode === 'load' && this.promptingSessions.has(sessionId)) {
      const existingMeta = this.sessionMeta.get(sessionId) || null;
      return {
        sessionId,
        alreadyActive: true,
        isPromptRunning: true,
        historyUpdates: [],
        models: existingMeta?.models,
        modes: existingMeta?.modes,
        configOptions: existingMeta?.configOptions,
        cachedMeta: existingMeta,
      };
    }
    if (this.promptingSessions.has(sessionId)) {
      throw new Error('Session is busy; try again after the current operation finishes');
    }
    const historyUpdates = [];
    if (mode === 'load') this.historyReplays.set(sessionId, historyUpdates);
    const runLoad = (async () => {
      try {
        const reqParams = { sessionId, cwd: cwd || this.defaultWorkspace, mcpServers };
        if (mergedDirs.length > 0) {
          reqParams.additionalDirectories = mergedDirs;
        }
        const res = await this.#sendRequest(method, reqParams, 45000);
        this.loadedSessions.add(sessionId);
        if (res) {
          const existing = this.sessionMeta.get(sessionId) || {};
          this.sessionMeta.set(sessionId, {
            ...existing,
            models: res.models || existing.models,
            modes: res.modes || existing.modes,
            configOptions: res.configOptions || existing.configOptions,
            additionalDirectories: mergedDirs.length ? mergedDirs : existing.additionalDirectories || [],
            agent: this.activeFlags.agent || existing.agent || null,
          });
        }
        return {
          ...res,
          sessionId,
          cachedMeta: this.sessionMeta.get(sessionId) || null,
          ...(mode === 'load' ? { historyUpdates } : {}),
        };
      } finally {
        if (mode === 'load') {
          this.historyReplays.delete(sessionId);
          this.historyReplayPromises.delete(sessionId);
        }
      }
    })();
    if (mode === 'load') {
      this.historyReplayPromises.set(sessionId, runLoad);
    }
    return runLoad;
  }

  async listSessions({ cwd } = {}) {
    await this.ensureStarted();
    const params = cwd ? { cwd } : {};
    return this.#sendRequest('session/list', params, 20000);
  }

  async closeSession({ sessionId } = {}) {
    await this.ensureStarted();
    if (!sessionId) throw new Error('sessionId is required');
    const res = await this.#sendRequest('session/close', { sessionId }, 15000);
    this.sessionMeta.delete(sessionId);
    this.loadedSessions.delete(sessionId);
    return res || { ok: true };
  }

  async setConfigOption({ sessionId, configId, value } = {}) {
    await this.ensureStarted();
    if (!sessionId || !configId) throw new Error('sessionId and configId are required');
    const res = await this.#sendRequest(
      'session/set_config_option',
      { sessionId, configId, value },
      15000
    );
    if (res?.configOptions) {
      const meta = this.sessionMeta.get(sessionId) || {};
      meta.configOptions = res.configOptions;
      this.sessionMeta.set(sessionId, meta);
    }
    return res;
  }

  async setMode({ sessionId, modeId } = {}) {
    await this.ensureStarted();
    return this.#sendRequest('session/set_mode', { sessionId, modeId }, 15000);
  }

  async setModel({ sessionId, modelId } = {}) {
    await this.ensureStarted();
    return this.#sendRequest('session/set_model', { sessionId, modelId }, 15000);
  }

  #buildPromptBlocks({ text, images = [], contextFiles = [] } = {}) {
    const promptBlocks = [];
    for (const file of contextFiles) {
      if (file?.path && typeof file?.content === 'string') {
        promptBlocks.push({
          type: 'resource',
          resource: {
            uri: `file://${file.path}`,
            mimeType: 'text/plain',
            text: file.content,
          },
        });
      }
    }
    for (const img of images) {
      if (img?.data && img?.mimeType) {
        promptBlocks.push({
          type: 'image',
          data: img.data,
          mimeType: img.mimeType,
        });
      }
    }
    if (text && text.trim()) {
      promptBlocks.push({ type: 'text', text });
    }
    if (promptBlocks.length === 0) {
      throw new Error('Prompt cannot be empty');
    }
    return promptBlocks;
  }

  async #ensureSessionAttached(sessionId, cwd) {
    if (this.loadedSessions.has(sessionId)) return;
    try {
      await this.#sendRequest(
        'session/resume',
        { sessionId, cwd: cwd || this.defaultWorkspace, mcpServers: [] },
        30000
      );
      this.loadedSessions.add(sessionId);
    } catch {
      // Allow session/prompt to proceed if resume is unsupported or session is freshly created
    }
  }

  getQueuedPrompts(sessionId) {
    return (this.promptQueues.get(sessionId) || []).map(({ queueId, textPreview, createdAt }) => ({
      queueId,
      textPreview,
      createdAt,
    }));
  }

  removeQueuedPrompt(sessionId, queueId = null) {
    if (!sessionId) throw new Error('sessionId is required');
    if (queueId) {
      const q = this.promptQueues.get(sessionId) || [];
      const next = q.filter((item) => item.queueId !== queueId);
      if (next.length > 0) this.promptQueues.set(sessionId, next);
      else this.promptQueues.delete(sessionId);
    } else {
      this.promptQueues.delete(sessionId);
    }
    const queue = this.getQueuedPrompts(sessionId);
    this.emit('event', { type: 'prompt_queue_updated', sessionId, queue });
    return { ok: true, queue };
  }

  #dequeueAndRunNext(sessionId) {
    const q = this.promptQueues.get(sessionId);
    if (!q || q.length === 0 || !this.proc || this.proc.killed || !this.initialized) {
      return false;
    }
    const nextItem = q.shift();
    if (q.length === 0) this.promptQueues.delete(sessionId);
    this.emit('event', {
      type: 'prompt_queue_updated',
      sessionId,
      queue: this.getQueuedPrompts(sessionId),
    });
    this.#executePromptRun(sessionId, nextItem.promptBlocks, crypto.randomUUID(), nextItem.cwd).catch(
      () => {}
    );
    return true;
  }

  async #executePromptRun(sessionId, promptBlocks, runId, cwd) {
    this.promptingSessions.add(sessionId);
    this.lastPromptErrors.delete(sessionId);
    this.emit('event', { type: 'prompt_start', sessionId, runId });
    try {
      await this.#ensureSessionAttached(sessionId, cwd);
      const result = await this.#sendRequest(
        'session/prompt',
        { sessionId, prompt: promptBlocks },
        0,
        (rpcId) => this.activePromptRpcIds.set(sessionId, rpcId)
      );
      this.emit('event', { type: 'prompt_done', sessionId, runId, result });
      return result;
    } catch (err) {
      const errMsg = err?.message || String(err);
      this.lastPromptErrors.set(sessionId, { error: errMsg, at: new Date().toISOString(), runId });
      this.emit('event', { type: 'prompt_error', sessionId, runId, error: errMsg });
      throw err;
    } finally {
      this.promptingSessions.delete(sessionId);
      this.activePromptRpcIds.delete(sessionId);
      this.#dequeueAndRunNext(sessionId);
    }
  }

  async prompt({ sessionId, cwd, text, images = [], contextFiles = [] } = {}) {
    await this.ensureStarted();
    if (!sessionId) throw new Error('sessionId is required');
    const promptBlocks = this.#buildPromptBlocks({ text, images, contextFiles });
    if (this.historyReplayPromises.has(sessionId)) {
      await this.historyReplayPromises.get(sessionId).catch(() => {});
    }
    if (this.historyReplays.has(sessionId) || this.promptingSessions.has(sessionId)) {
      throw new Error('Session is busy; try again after the current operation finishes');
    }
    const runId = crypto.randomUUID();
    return this.#executePromptRun(sessionId, promptBlocks, runId, cwd);
  }

  async startPrompt({ sessionId, cwd, text, images = [], contextFiles = [], busyMode = 'queue' } = {}) {
    await this.ensureStarted();
    if (!sessionId) throw new Error('sessionId is required');
    const promptBlocks = this.#buildPromptBlocks({ text, images, contextFiles });
    if (this.historyReplayPromises.has(sessionId)) {
      await this.historyReplayPromises.get(sessionId).catch(() => {});
    }
    if (this.promptingSessions.has(sessionId)) {
      if (busyMode === 'interrupt') {
        await this.cancel({ sessionId, clearQueue: false, forceAfterMs: 2500 });
      } else if (busyMode === 'reject') {
        throw new Error('Session is busy; try again after the current operation finishes');
      } else {
        const queueId = crypto.randomUUID();
        const textPreview = String(text || '[附件]').trim().slice(0, 120);
        const list = this.promptQueues.get(sessionId) || [];
        list.push({
          queueId,
          textPreview,
          cwd: cwd || this.defaultWorkspace,
          promptBlocks,
          createdAt: new Date().toISOString(),
        });
        this.promptQueues.set(sessionId, list);
        const queue = this.getQueuedPrompts(sessionId);
        this.emit('event', { type: 'prompt_queue_updated', sessionId, queue });
        return { ok: true, accepted: true, queued: true, queueId, sessionId, queue };
      }
    }
    const runId = crypto.randomUUID();
    this.#executePromptRun(sessionId, promptBlocks, runId, cwd).catch(() => {});
    return { ok: true, accepted: true, queued: false, sessionId, runId };
  }

  async flushQueuedPrompts({ sessionId } = {}) {
    if (!sessionId) throw new Error('sessionId is required');
    if (this.promptingSessions.has(sessionId)) {
      await this.cancel({ sessionId, clearQueue: false, forceAfterMs: 2500 });
    }
    if (!this.promptingSessions.has(sessionId)) {
      this.#dequeueAndRunNext(sessionId);
    }
    return { ok: true, queue: this.getQueuedPrompts(sessionId) };
  }

  isPromptRunning(sessionId) {
    return Boolean(sessionId && this.promptingSessions.has(sessionId));
  }

  getLastPromptError(sessionId) {
    return (sessionId && this.lastPromptErrors.get(sessionId)) || null;
  }

  async cancel({ sessionId, clearQueue = false, forceAfterMs = 2500 } = {}) {
    await this.ensureStarted();
    if (!sessionId) throw new Error('sessionId is required');

    for (const [permissionId, record] of Array.from(this.pendingPermissions.entries())) {
      if (record.sessionId === sessionId) {
        try {
          this.respondPermission(permissionId, { cancelled: true });
        } catch {}
      }
    }

    if (clearQueue) {
      this.removeQueuedPrompt(sessionId, null);
    }

    try {
      this.#sendRaw({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId },
      });
    } catch {}

    if (this.promptingSessions.has(sessionId) && forceAfterMs > 0) {
      const deadline = Date.now() + forceAfterMs;
      while (this.promptingSessions.has(sessionId) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (this.promptingSessions.has(sessionId)) {
        const rpcId = this.activePromptRpcIds.get(sessionId);
        const pending = rpcId !== undefined ? this.pendingRequests.get(rpcId) : null;
        if (pending) {
          this.pendingRequests.delete(rpcId);
          if (pending.timer) clearTimeout(pending.timer);
          pending.reject(new Error('Prompt interrupted'));
          // Let #executePromptRun's catch/finally settle before returning
          await new Promise((r) => setTimeout(r, 20));
        }
        this.promptingSessions.delete(sessionId);
        this.activePromptRpcIds.delete(sessionId);
      }
    }

    return { ok: true };
  }

  async logout() {
    await this.ensureStarted();
    return this.#sendRequest('auth/logout', {}, 15000);
  }

  getSessionMeta(sessionId) {
    return this.sessionMeta.get(sessionId) || null;
  }

  async stop() {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    this.initialized = false;
    for (const pending of this.pendingRequests.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error('agy acp stopped'));
    }
    this.pendingRequests.clear();
    this.pendingPermissions.clear();
    this.promptingSessions.clear();
    this.activePromptRpcIds.clear();
    this.promptQueues.clear();
    this.historyReplayPromises.clear();
    this.loadedSessions.clear();
    try {
      proc.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
        resolve();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(t);
        resolve();
      }
    });
  }
}
