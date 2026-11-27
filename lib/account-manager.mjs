import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function maskSecret(secret) {
  const s = String(secret || '');
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 6)}••••${s.slice(-4)}`;
}

export class AccountManager {
  constructor({ appDataDir, storage }) {
    this.appDataDir = path.resolve(appDataDir);
    this.storage = storage;
    this.vaultDir = path.join(this.appDataDir, 'web-accounts');
    this.tokensDir = path.join(this.vaultDir, 'tokens');
    this.manifestPath = path.join(this.vaultDir, 'accounts.json');
    this.liveOAuthPath = path.join(this.appDataDir, 'antigravity-oauth-token');
    this.runtimeEnv = {};
    this.#ensureDirs();
    this.syncCurrentOAuthSnapshot();
  }

  #ensureDirs() {
    fs.mkdirSync(this.tokensDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.vaultDir, 0o700);
      fs.chmodSync(this.tokensDir, 0o700);
    } catch {}
  }

  #readManifest() {
    try {
      if (!fs.existsSync(this.manifestPath)) {
        return { activeAccountId: null, accounts: [] };
      }
      const raw = fs.readFileSync(this.manifestPath, 'utf8').trim();
      if (!raw) return { activeAccountId: null, accounts: [] };
      const parsed = JSON.parse(raw);
      return {
        activeAccountId: parsed.activeAccountId || null,
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      };
    } catch {
      return { activeAccountId: null, accounts: [] };
    }
  }

  #writeManifest(manifest) {
    this.#ensureDirs();
    const tmpPath = `${this.manifestPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, this.manifestPath);
    try {
      fs.chmodSync(this.manifestPath, 0o600);
    } catch {}
  }

  #writeTokenFile(id, rawContent) {
    this.#ensureDirs();
    const filePath = path.join(this.tokensDir, `${id}.json`);
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, rawContent, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {}
    return filePath;
  }

  #readTokenFile(id) {
    const filePath = path.join(this.tokensDir, `${id}.json`);
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8');
  }

  #readLiveOAuth() {
    if (!fs.existsSync(this.liveOAuthPath)) return null;
    const raw = fs.readFileSync(this.liveOAuthPath, 'utf8');
    if (!raw.trim()) return null;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    return {
      raw,
      hash: sha256(raw),
      email: parsed?.id_token_email || parsed?.email || '',
      authMethod: parsed?.auth_method || 'oauth-personal',
    };
  }

  #writeLiveOAuth(rawContent) {
    fs.mkdirSync(path.dirname(this.liveOAuthPath), { recursive: true });
    const tmpPath = `${this.liveOAuthPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, rawContent, { mode: 0o600 });
    fs.renameSync(tmpPath, this.liveOAuthPath);
    try {
      fs.chmodSync(this.liveOAuthPath, 0o600);
    } catch {}
  }

  #sanitize(acc, activeId) {
    const tokenExists = fs.existsSync(path.join(this.tokensDir, `${acc.id}.json`));
    return {
      id: acc.id,
      name: acc.name,
      email: acc.email || '',
      authType: acc.authType || 'oauth',
      authMethod: acc.authMethod || (acc.authType === 'gemini-api-key' ? 'gemini-api-key' : 'oauth-personal'),
      maskedKey: acc.maskedKey || '',
      note: acc.note || '',
      isActive: acc.id === activeId,
      hasCredential: tokenExists,
      lastQuota: acc.lastQuota || null,
      createdAt: acc.createdAt || null,
      lastUsedAt: acc.lastUsedAt || null,
    };
  }

  /**
   * Snapshot the currently active CLI OAuth token into the vault so it is never lost
   * and appears automatically in the multi-account list.
   */
  syncCurrentOAuthSnapshot() {
    const manifest = this.#readManifest();
    const live = this.#readLiveOAuth();
    const now = new Date().toISOString();

    if (live) {
      let existing = manifest.accounts.find(
        (a) =>
          a.authType === 'oauth' &&
          ((live.email && a.email && a.email.toLowerCase() === live.email.toLowerCase()) ||
            a.tokenHash === live.hash)
      );
      if (!existing) {
        const id = `acc-${crypto.randomBytes(6).toString('hex')}`;
        existing = {
          id,
          name: live.email ? live.email.split('@')[0] : '默认 Google 账号',
          email: live.email || '',
          authType: 'oauth',
          authMethod: live.authMethod || 'oauth-personal',
          note: '本机 CLI 已登录账号',
          tokenHash: live.hash,
          createdAt: now,
          lastUsedAt: now,
        };
        manifest.accounts.push(existing);
        this.#writeTokenFile(id, live.raw);
      } else {
        // Keep vaulted OAuth refresh token up to date with live file
        if (existing.tokenHash !== live.hash || !fs.existsSync(path.join(this.tokensDir, `${existing.id}.json`))) {
          this.#writeTokenFile(existing.id, live.raw);
          existing.tokenHash = live.hash;
        }
        if (live.email && !existing.email) existing.email = live.email;
        if (live.authMethod) existing.authMethod = live.authMethod;
      }

      if (!manifest.activeAccountId) {
        manifest.activeAccountId = existing.id;
      }
      this.#writeManifest(manifest);
    }

    // Restore runtimeEnv if active account is a Gemini API Key account
    const active = manifest.accounts.find((a) => a.id === manifest.activeAccountId);
    if (active?.authType === 'gemini-api-key') {
      const credRaw = this.#readTokenFile(active.id);
      if (credRaw) {
        try {
          const parsed = JSON.parse(credRaw);
          if (parsed.apiKey) {
            this.runtimeEnv = { GEMINI_API_KEY: parsed.apiKey };
          }
        } catch {}
      }
    } else {
      this.runtimeEnv = {};
    }

    return manifest;
  }

  getRuntimeEnv() {
    return { ...this.runtimeEnv };
  }

  listAccounts() {
    const manifest = this.syncCurrentOAuthSnapshot();
    const live = this.#readLiveOAuth();
    return {
      activeAccountId: manifest.activeAccountId,
      liveOAuthEmail: live?.email || null,
      accounts: manifest.accounts.map((a) => this.#sanitize(a, manifest.activeAccountId)),
    };
  }

  addApiKeyAccount({ name, apiKey, note = '' } = {}) {
    const trimmedKey = String(apiKey || '').trim();
    if (!trimmedKey) throw new Error('Gemini API Key 不能为空');
    const manifest = this.#readManifest();
    const now = new Date().toISOString();
    const id = `acc-${crypto.randomBytes(6).toString('hex')}`;
    const record = {
      id,
      name: String(name || '').trim() || `Gemini Key (${maskSecret(trimmedKey)})`,
      email: '',
      authType: 'gemini-api-key',
      authMethod: 'gemini-api-key',
      maskedKey: maskSecret(trimmedKey),
      note: String(note || '').trim(),
      createdAt: now,
      lastUsedAt: null,
    };
    this.#writeTokenFile(id, JSON.stringify({ apiKey: trimmedKey }, null, 2));
    manifest.accounts.push(record);
    this.#writeManifest(manifest);
    return this.#sanitize(record, manifest.activeAccountId);
  }

  /**
   * Safely back up the currently active OAuth token before starting an interactive
   * `agy acp --login` flow for a new account.
   */
  prepareOAuthLogin() {
    const manifest = this.syncCurrentOAuthSnapshot();
    const live = this.#readLiveOAuth();
    return {
      ok: true,
      backedUpEmail: live?.email || null,
      activeAccountId: manifest.activeAccountId,
    };
  }

  /**
   * Capture the live `~/.gemini/antigravity-cli/antigravity-oauth-token` after an interactive
   * `agy acp --login` completes and register/activate it in the vault.
   */
  captureCurrentOAuthAccount({ name = '', note = '' } = {}) {
    const live = this.#readLiveOAuth();
    if (!live) {
      throw new Error('未检测到已登录的 Google OAuth 凭证，请先完成终端内的登录流程');
    }
    const manifest = this.#readManifest();
    const now = new Date().toISOString();
    let target = manifest.accounts.find(
      (a) =>
        a.authType === 'oauth' &&
        ((live.email && a.email && a.email.toLowerCase() === live.email.toLowerCase()) ||
          a.tokenHash === live.hash)
    );
    if (target) {
      this.#writeTokenFile(target.id, live.raw);
      target.tokenHash = live.hash;
      target.authMethod = live.authMethod || target.authMethod;
      target.lastUsedAt = now;
      if (String(name || '').trim()) target.name = String(name).trim();
      if (String(note || '').trim()) target.note = String(note).trim();
    } else {
      const id = `acc-${crypto.randomBytes(6).toString('hex')}`;
      target = {
        id,
        name: String(name || '').trim() || (live.email ? live.email.split('@')[0] : `Google 账号 ${manifest.accounts.length + 1}`),
        email: live.email || '',
        authType: 'oauth',
        authMethod: live.authMethod || 'oauth-personal',
        note: String(note || '').trim(),
        tokenHash: live.hash,
        createdAt: now,
        lastUsedAt: now,
      };
      this.#writeTokenFile(id, live.raw);
      manifest.accounts.push(target);
    }

    manifest.activeAccountId = target.id;
    this.#writeManifest(manifest);
    this.runtimeEnv = {};

    // Ensure settings.json uses OAuth rather than gemini API key mode
    try {
      const { settings } = this.storage.readSettings();
      if (settings.modelProvider === 'gemini') {
        delete settings.modelProvider;
        this.storage.writeSettings(settings);
      }
    } catch {}

    return this.#sanitize(target, manifest.activeAccountId);
  }

  updateAccount(id, { name, note, apiKey, lastQuota } = {}) {
    const manifest = this.#readManifest();
    const acc = manifest.accounts.find((a) => a.id === id);
    if (!acc) {
      const err = new Error('Account not found');
      err.statusCode = 404;
      throw err;
    }
    if (typeof name === 'string' && name.trim()) acc.name = name.trim();
    if (typeof note === 'string') acc.note = note.trim();
    if (lastQuota !== undefined) acc.lastQuota = lastQuota;
    if (acc.authType === 'gemini-api-key' && typeof apiKey === 'string' && apiKey.trim()) {
      const trimmed = apiKey.trim();
      this.#writeTokenFile(acc.id, JSON.stringify({ apiKey: trimmed }, null, 2));
      acc.maskedKey = maskSecret(trimmed);
      if (manifest.activeAccountId === acc.id) {
        this.runtimeEnv = { GEMINI_API_KEY: trimmed };
      }
    }
    this.#writeManifest(manifest);
    return this.#sanitize(acc, manifest.activeAccountId);
  }

  recordActiveQuota(quotaPayload) {
    if (!quotaPayload?.ok) return;
    const manifest = this.#readManifest();
    const acc = manifest.accounts.find((a) => a.id === manifest.activeAccountId);
    if (!acc) return;
    acc.lastQuota = {
      fetchedAt: quotaPayload.fetchedAt || new Date().toISOString(),
      groups: (quotaPayload.groups || []).map((g) => ({
        name: g.name,
        buckets: (g.buckets || []).map((b) => ({
          window: b.window,
          remainingPercent: b.remainingPercent,
          resetTime: b.resetTime,
        })),
      })),
      credits: quotaPayload.credits?.remaining ?? null,
    };
    this.#writeManifest(manifest);
  }

  activateAccount(id) {
    const manifest = this.syncCurrentOAuthSnapshot();
    const target = manifest.accounts.find((a) => a.id === id);
    if (!target) {
      const err = new Error('Account not found');
      err.statusCode = 404;
      throw err;
    }

    // 1. Back up live OAuth token to currently active OAuth account before switching
    const current = manifest.accounts.find((a) => a.id === manifest.activeAccountId);
    if (current && current.authType === 'oauth') {
      const live = this.#readLiveOAuth();
      if (live && (!current.email || !live.email || current.email.toLowerCase() === live.email.toLowerCase())) {
        this.#writeTokenFile(current.id, live.raw);
        current.tokenHash = live.hash;
      }
    }

    // 2. Apply target account credentials
    const rawCred = this.#readTokenFile(target.id);
    if (!rawCred) {
      throw new Error(`账号 "${target.name}" 缺少凭证文件，请重新登录或更新密钥`);
    }

    if (target.authType === 'gemini-api-key') {
      let parsed = {};
      try {
        parsed = JSON.parse(rawCred);
      } catch {}
      if (!parsed.apiKey) throw new Error('无效的 Gemini API Key 凭证');
      this.runtimeEnv = { GEMINI_API_KEY: parsed.apiKey };
      try {
        const { settings } = this.storage.readSettings();
        settings.modelProvider = 'gemini';
        this.storage.writeSettings(settings);
      } catch {}
    } else {
      this.#writeLiveOAuth(rawCred);
      this.runtimeEnv = {};
      try {
        const { settings } = this.storage.readSettings();
        if (settings.modelProvider === 'gemini') {
          delete settings.modelProvider;
          this.storage.writeSettings(settings);
        }
      } catch {}
    }

    target.lastUsedAt = new Date().toISOString();
    manifest.activeAccountId = target.id;
    this.#writeManifest(manifest);

    return {
      account: this.#sanitize(target, manifest.activeAccountId),
      runtimeEnv: this.getRuntimeEnv(),
    };
  }

  deleteAccount(id) {
    const manifest = this.#readManifest();
    const idx = manifest.accounts.findIndex((a) => a.id === id);
    if (idx === -1) {
      const err = new Error('Account not found');
      err.statusCode = 404;
      throw err;
    }
    const [removed] = manifest.accounts.splice(idx, 1);
    const tokenFile = path.join(this.tokensDir, `${removed.id}.json`);
    try {
      if (fs.existsSync(tokenFile)) fs.unlinkSync(tokenFile);
    } catch {}
    if (manifest.activeAccountId === removed.id) {
      manifest.activeAccountId = manifest.accounts[0]?.id || null;
    }
    this.#writeManifest(manifest);
    return { ok: true, id: removed.id, activeAccountId: manifest.activeAccountId };
  }
}
