import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const NATIVE_OAUTH_ACCOUNT_ID = 'cli-oauth';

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
    this.#migrateAndSyncState();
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
        return {
          activeAccountId: NATIVE_OAUTH_ACCOUNT_ID,
          oauthLastQuota: null,
          oauthLastUsedAt: null,
          accounts: [],
        };
      }
      const raw = fs.readFileSync(this.manifestPath, 'utf8').trim();
      if (!raw) {
        return {
          activeAccountId: NATIVE_OAUTH_ACCOUNT_ID,
          oauthLastQuota: null,
          oauthLastUsedAt: null,
          accounts: [],
        };
      }
      const parsed = JSON.parse(raw);
      return {
        activeAccountId: parsed.activeAccountId || NATIVE_OAUTH_ACCOUNT_ID,
        oauthLastQuota: parsed.oauthLastQuota || null,
        oauthLastUsedAt: parsed.oauthLastUsedAt || null,
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      };
    } catch {
      return {
        activeAccountId: NATIVE_OAUTH_ACCOUNT_ID,
        oauthLastQuota: null,
        oauthLastUsedAt: null,
        accounts: [],
      };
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

  /**
   * Read-only inspection of native CLI OAuth status metadata.
   * Never copies or stores raw OAuth tokens or credentials.
   */
  #readLiveOAuthStatus() {
    if (!fs.existsSync(this.liveOAuthPath)) {
      return { loggedIn: false, email: '', authMethod: 'oauth-personal' };
    }
    const raw = fs.readFileSync(this.liveOAuthPath, 'utf8');
    if (!raw.trim()) {
      return { loggedIn: false, email: '', authMethod: 'oauth-personal' };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    return {
      loggedIn: true,
      email: parsed?.id_token_email || parsed?.email || '',
      authMethod: parsed?.auth_method || 'oauth-personal',
    };
  }

  /**
   * Purge any legacy copied OAuth vault entries/files and synchronize runtimeEnv.
   * Never modifies or deletes this.liveOAuthPath.
   */
  #migrateAndSyncState() {
    const manifest = this.#readManifest();
    const apiKeyAccounts = [];
    const legacyOAuthAccounts = [];

    for (const acc of manifest.accounts) {
      if (acc && acc.authType === 'gemini-api-key') {
        apiKeyAccounts.push(acc);
      } else if (acc) {
        legacyOAuthAccounts.push(acc);
      }
    }

    let dirty = legacyOAuthAccounts.length > 0;
    for (const legacy of legacyOAuthAccounts) {
      if (manifest.activeAccountId === legacy.id) {
        if (!manifest.oauthLastQuota && legacy.lastQuota) {
          manifest.oauthLastQuota = legacy.lastQuota;
          dirty = true;
        }
        if (!manifest.oauthLastUsedAt && legacy.lastUsedAt) {
          manifest.oauthLastUsedAt = legacy.lastUsedAt;
          dirty = true;
        }
      }
      if (legacy.id) {
        const legacyTokenFile = path.join(this.tokensDir, `${path.basename(String(legacy.id))}.json`);
        try {
          if (legacyTokenFile !== this.liveOAuthPath && fs.existsSync(legacyTokenFile)) {
            fs.unlinkSync(legacyTokenFile);
          }
        } catch {}
      }
    }

    manifest.accounts = apiKeyAccounts;

    if (
      manifest.activeAccountId !== NATIVE_OAUTH_ACCOUNT_ID &&
      !apiKeyAccounts.some((a) => a.id === manifest.activeAccountId)
    ) {
      manifest.activeAccountId = NATIVE_OAUTH_ACCOUNT_ID;
      dirty = true;
    }

    if (dirty) {
      this.#writeManifest(manifest);
    }

    if (manifest.activeAccountId !== NATIVE_OAUTH_ACCOUNT_ID) {
      const active = apiKeyAccounts.find((a) => a.id === manifest.activeAccountId);
      const credRaw = active ? this.#readTokenFile(active.id) : null;
      let restoredKey = '';
      if (credRaw) {
        try {
          restoredKey = JSON.parse(credRaw)?.apiKey || '';
        } catch {}
      }
      this.runtimeEnv = restoredKey ? { GEMINI_API_KEY: restoredKey } : {};
    } else {
      this.runtimeEnv = {};
    }

    return manifest;
  }

  #buildNativeOAuthEntry(manifest, live) {
    return {
      id: NATIVE_OAUTH_ACCOUNT_ID,
      name: live.email ? `本机 CLI 登录 (${live.email.split('@')[0]})` : '本机 CLI Google 登录',
      email: live.email || '',
      authType: 'oauth',
      authMethod: live.authMethod || 'oauth-personal',
      maskedKey: '',
      note: live.loggedIn
        ? '由官方 agy CLI 原生管理（不拷贝、不覆写 OAuth 凭证）'
        : '尚未在本机 CLI 登录，请在终端运行 agy acp --login',
      isActive: manifest.activeAccountId === NATIVE_OAUTH_ACCOUNT_ID,
      isSystem: true,
      loggedIn: live.loggedIn,
      hasCredential: live.loggedIn,
      lastQuota: manifest.oauthLastQuota || null,
      createdAt: null,
      lastUsedAt: manifest.oauthLastUsedAt || null,
    };
  }

  #sanitize(acc, activeId) {
    const tokenExists = fs.existsSync(path.join(this.tokensDir, `${acc.id}.json`));
    return {
      id: acc.id,
      name: acc.name,
      email: acc.email || '',
      authType: acc.authType || 'gemini-api-key',
      authMethod: acc.authMethod || 'gemini-api-key',
      maskedKey: acc.maskedKey || '',
      note: acc.note || '',
      isActive: acc.id === activeId,
      isSystem: false,
      hasCredential: tokenExists,
      lastQuota: acc.lastQuota || null,
      createdAt: acc.createdAt || null,
      lastUsedAt: acc.lastUsedAt || null,
    };
  }

  getRuntimeEnv() {
    return { ...this.runtimeEnv };
  }

  listAccounts() {
    const manifest = this.#migrateAndSyncState();
    const live = this.#readLiveOAuthStatus();
    return {
      activeAccountId: manifest.activeAccountId,
      liveOAuthEmail: live.email || null,
      liveOAuthLoggedIn: live.loggedIn,
      accounts: [
        this.#buildNativeOAuthEntry(manifest, live),
        ...manifest.accounts.map((a) => this.#sanitize(a, manifest.activeAccountId)),
      ],
    };
  }

  addApiKeyAccount({ name, apiKey, note = '' } = {}) {
    const trimmedKey = String(apiKey || '').trim();
    if (!trimmedKey) throw new Error('Gemini API Key 不能为空');
    const manifest = this.#migrateAndSyncState();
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

  updateAccount(id, { name, note, apiKey, lastQuota } = {}) {
    if (id === NATIVE_OAUTH_ACCOUNT_ID) {
      const err = new Error('原生 CLI 登录态由官方 agy CLI 管理，不支持编辑');
      err.statusCode = 400;
      throw err;
    }
    const manifest = this.#migrateAndSyncState();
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
    const manifest = this.#migrateAndSyncState();
    const summary = {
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
    if (manifest.activeAccountId === NATIVE_OAUTH_ACCOUNT_ID) {
      manifest.oauthLastQuota = summary;
      this.#writeManifest(manifest);
      return;
    }
    const acc = manifest.accounts.find((a) => a.id === manifest.activeAccountId);
    if (!acc) return;
    acc.lastQuota = summary;
    this.#writeManifest(manifest);
  }

  activateAccount(id) {
    const manifest = this.#migrateAndSyncState();
    const now = new Date().toISOString();

    if (id === NATIVE_OAUTH_ACCOUNT_ID) {
      this.runtimeEnv = {};
      try {
        const { settings } = this.storage.readSettings();
        if (settings.modelProvider === 'gemini') {
          delete settings.modelProvider;
          this.storage.writeSettings(settings);
        }
      } catch {}
      manifest.activeAccountId = NATIVE_OAUTH_ACCOUNT_ID;
      manifest.oauthLastUsedAt = now;
      this.#writeManifest(manifest);
      return {
        account: this.#buildNativeOAuthEntry(manifest, this.#readLiveOAuthStatus()),
        runtimeEnv: this.getRuntimeEnv(),
      };
    }

    const target = manifest.accounts.find((a) => a.id === id);
    if (!target) {
      const err = new Error('Account not found');
      err.statusCode = 404;
      throw err;
    }

    const rawCred = this.#readTokenFile(target.id);
    if (!rawCred) {
      throw new Error(`凭证 "${target.name}" 缺少 API Key 文件，请更新或重新添加`);
    }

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

    target.lastUsedAt = now;
    manifest.activeAccountId = target.id;
    this.#writeManifest(manifest);

    return {
      account: this.#sanitize(target, manifest.activeAccountId),
      runtimeEnv: this.getRuntimeEnv(),
    };
  }

  deleteAccount(id) {
    if (id === NATIVE_OAUTH_ACCOUNT_ID) {
      const err = new Error('原生 CLI 登录态不可删除');
      err.statusCode = 400;
      throw err;
    }
    const manifest = this.#migrateAndSyncState();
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
      manifest.activeAccountId = NATIVE_OAUTH_ACCOUNT_ID;
      this.runtimeEnv = {};
      try {
        const { settings } = this.storage.readSettings();
        if (settings.modelProvider === 'gemini') {
          delete settings.modelProvider;
          this.storage.writeSettings(settings);
        }
      } catch {}
    }
    this.#writeManifest(manifest);
    return {
      ok: true,
      id: removed.id,
      activeAccountId: manifest.activeAccountId,
      runtimeEnv: this.getRuntimeEnv(),
    };
  }
}
