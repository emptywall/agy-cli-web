import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class StorageManager {
  constructor({
    defaultWorkspace,
    appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    globalConfigDir = path.join(os.homedir(), '.gemini', 'config'),
    globalAgentsSkillsDir = path.join(os.homedir(), '.agents', 'skills'),
  }) {
    this.defaultWorkspace = path.resolve(defaultWorkspace);
    this.appDataDir = path.resolve(appDataDir);
    this.globalConfigDir = path.resolve(globalConfigDir);
    this.globalAgentsSkillsDir = path.resolve(globalAgentsSkillsDir);
    this.transcriptCache = new Map();
  }

  resolveSafeInside(baseDir, relPath = '') {
    const resolvedBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
    const cleaned = String(relPath || '').replace(/^\/+/, '');
    const candidate = path.resolve(resolvedBase, cleaned);
    const checkTarget = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
    if (checkTarget !== resolvedBase && !checkTarget.startsWith(resolvedBase + path.sep)) {
      const err = new Error('Access denied: path escapes allowed root');
      err.statusCode = 403;
      throw err;
    }
    return candidate;
  }

  #readJsonSafe(filePath, fallback = {}) {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
    }
  }

  #writeJsonAtomic(filePath, data, mode = 0o600) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, mode);
    } catch {}
    return data;
  }

  getSettingsPath() {
    return path.join(this.appDataDir, 'settings.json');
  }

  readSettings() {
    return {
      path: this.getSettingsPath(),
      settings: this.#readJsonSafe(this.getSettingsPath(), {}),
    };
  }

  writeSettings(nextSettings) {
    if (!nextSettings || typeof nextSettings !== 'object' || Array.isArray(nextSettings)) {
      throw new Error('settings must be a JSON object');
    }
    this.#writeJsonAtomic(this.getSettingsPath(), nextSettings, 0o600);
    return this.readSettings();
  }

  getGlobalConfigPath() {
    return path.join(this.globalConfigDir, 'config.json');
  }

  readGlobalConfig() {
    return {
      path: this.getGlobalConfigPath(),
      config: this.#readJsonSafe(this.getGlobalConfigPath(), {}),
    };
  }

  writeGlobalConfig(nextConfig) {
    if (!nextConfig || typeof nextConfig !== 'object' || Array.isArray(nextConfig)) {
      throw new Error('config must be a JSON object');
    }
    this.#writeJsonAtomic(this.getGlobalConfigPath(), nextConfig, 0o600);
    return this.readGlobalConfig();
  }

  getWebPrefsPath() {
    return path.join(this.appDataDir, 'web-prefs.json');
  }

  #normalizeWebPrefs(raw = {}) {
    const addDirs = [];
    const seen = new Set();
    for (const dir of Array.isArray(raw.addDirs) ? raw.addDirs : []) {
      const cleaned = String(dir || '').trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        addDirs.push(cleaned);
      }
    }
    const updatedAtNum = Number(raw.updatedAt);
    return {
      sandbox: Boolean(raw.sandbox),
      dangerouslySkipPermissions: Boolean(raw.dangerouslySkipPermissions),
      agent: typeof raw.agent === 'string' ? raw.agent.trim() : '',
      addDirs,
      model: typeof raw.model === 'string' ? raw.model.trim() : '',
      effort: typeof raw.effort === 'string' ? raw.effort.trim() : '',
      mode: typeof raw.mode === 'string' ? raw.mode.trim() : '',
      updatedAt: Number.isFinite(updatedAtNum) ? updatedAtNum : 0,
    };
  }

  readWebPrefs() {
    try {
      const raw = this.#readJsonSafe(this.getWebPrefsPath(), {});
      return this.#normalizeWebPrefs(raw);
    } catch {
      return this.#normalizeWebPrefs({});
    }
  }

  writeWebPrefs(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('web prefs patch must be a JSON object');
    }
    const current = this.readWebPrefs();
    const merged = { ...current };
    for (const key of [
      'sandbox',
      'dangerouslySkipPermissions',
      'agent',
      'addDirs',
      'model',
      'effort',
      'mode',
    ]) {
      if (patch[key] !== undefined) {
        merged[key] = patch[key];
      }
    }
    merged.updatedAt = Date.now();
    const next = this.#normalizeWebPrefs(merged);
    this.#writeJsonAtomic(this.getWebPrefsPath(), next, 0o600);
    return next;
  }

  getMcpConfigPath() {
    return path.join(this.globalConfigDir, 'mcp_config.json');
  }

  readMcpConfig() {
    return {
      path: this.getMcpConfigPath(),
      config: this.#readJsonSafe(this.getMcpConfigPath(), { mcpServers: {} }),
    };
  }

  writeMcpConfig(nextConfig) {
    if (!nextConfig || typeof nextConfig !== 'object' || Array.isArray(nextConfig)) {
      throw new Error('mcp_config must be a JSON object');
    }
    this.#writeJsonAtomic(this.getMcpConfigPath(), nextConfig, 0o644);
    return this.readMcpConfig();
  }

  async callConversationService(method, body = {}) {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!addr || !csrf) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async listConversations({ includeArchived = false, query = '', pageSize = 50 } = {}) {
    const [lsResult, dbRows] = await Promise.all([
      this.callConversationService('ListConversations', { pageSize, includeArchived }),
      this.#queryConversationSummariesDb({ query, limit: pageSize }),
    ]);

    const byId = new Map();
    if (lsResult?.conversations) {
      for (const c of lsResult.conversations) {
        byId.set(c.id, {
          id: c.id,
          title: c.annotations?.title || c.state?.summary || '(Untitled)',
          summary: c.state?.summary || '',
          runState: c.state?.runState || '',
          updateTime: c.state?.updateTime || c.metadata?.createTime || '',
          createTime: c.metadata?.createTime || '',
          projectId: c.metadata?.projectId || '',
          pinned: Boolean(c.annotations?.pinned),
          starred: Boolean(c.annotations?.starred),
          archived: Boolean(c.annotations?.archived),
          tags: c.annotations?.tags || c.metadata?.tags || [],
          source: 'ls',
        });
      }
    }

    for (const row of dbRows) {
      const existing = byId.get(row.conversation_id);
      if (existing) {
        existing.stepCount = row.step_count;
        existing.workspaceUris = row.workspace_uris;
        existing.preview = row.preview;
        if (!existing.title || existing.title === '(Untitled)') {
          existing.title = row.title || row.preview || row.conversation_id;
        }
      } else if (!query || this.#matchesQuery(row, query)) {
        byId.set(row.conversation_id, {
          id: row.conversation_id,
          title: row.title || row.preview || row.conversation_id,
          summary: row.preview || '',
          runState: row.not_fully_idle ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
          updateTime: row.last_modified_time,
          projectId: row.project_id,
          stepCount: row.step_count,
          workspaceUris: row.workspace_uris,
          pinned: false,
          starred: false,
          archived: false,
          tags: [],
          source: 'sqlite',
        });
      }
    }

    let items = Array.from(byId.values());
    if (query) {
      const q = query.toLowerCase();
      items = items.filter(
        (c) =>
          (c.title || '').toLowerCase().includes(q) ||
          (c.summary || '').toLowerCase().includes(q) ||
          (c.id || '').toLowerCase().includes(q)
      );
    }
    items.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return String(b.updateTime || '').localeCompare(String(a.updateTime || ''));
    });

    const runningConv = items.find((c) => c.runState === 'RUN_STATE_RUNNING');
    const detectedCurrentId =
      process.env.ANTIGRAVITY_CONVERSATION_ID || runningConv?.id || items[0]?.id || null;

    return {
      lsConnected: Boolean(lsResult),
      currentConversationId: detectedCurrentId,
      conversations: items,
    };
  }

  #matchesQuery(row, query) {
    const q = query.toLowerCase();
    return (
      String(row.title || '').toLowerCase().includes(q) ||
      String(row.preview || '').toLowerCase().includes(q) ||
      String(row.conversation_id || '').toLowerCase().includes(q)
    );
  }

  async #queryConversationSummariesDb({ query = '', limit = 50 } = {}) {
    const dbPath = path.join(this.appDataDir, 'conversation_summaries.db');
    if (!fs.existsSync(dbPath)) return [];
    const pyCode = `
import json, sqlite3, sys
db_path, q, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
try:
    if q.strip():
        rows = conn.execute("""
            SELECT cs.conversation_id, cs.title, cs.preview, cs.step_count,
                   cs.last_modified_time, cs.workspace_uris, cs.status, cs.project_id,
                   cs.not_fully_idle
            FROM conversation_summaries cs
            WHERE cs.conversation_id IN (
                SELECT conversation_id FROM conversations_fts WHERE conversations_fts MATCH ?
            )
            OR lower(cs.title) LIKE ? OR lower(cs.preview) LIKE ?
            ORDER BY cs.last_modified_time DESC LIMIT ?
        """, (q.strip() + "*", f"%{q.lower()}%", f"%{q.lower()}%", limit)).fetchall()
    else:
        rows = conn.execute("""
            SELECT conversation_id, title, preview, step_count, last_modified_time,
                   workspace_uris, status, project_id, not_fully_idle
            FROM conversation_summaries
            ORDER BY last_modified_time DESC LIMIT ?
        """, (limit,)).fetchall()
    print(json.dumps([dict(r) for r in rows]))
except Exception:
    rows = conn.execute("""
        SELECT conversation_id, title, preview, step_count, last_modified_time,
               workspace_uris, status, project_id, not_fully_idle
        FROM conversation_summaries
        ORDER BY last_modified_time DESC LIMIT ?
    """, (limit,)).fetchall()
    print(json.dumps([dict(r) for r in rows]))
`;
    try {
      const { stdout } = await execFileAsync('python3', ['-c', pyCode, dbPath, query, String(limit)], {
        timeout: 5000,
      });
      return JSON.parse(stdout || '[]');
    } catch {
      return [];
    }
  }

  async updateConversation(conversationId, annotations) {
    const res = await this.callConversationService('UpdateConversation', {
      conversationId,
      annotations,
    });
    if (!res) {
      throw new Error('ConversationService is unavailable (requires running within active LS)');
    }
    return res;
  }

  async deleteConversation(conversationId) {
    const res = await this.callConversationService('DeleteConversation', { conversationId });
    if (!res) {
      throw new Error('ConversationService is unavailable (requires running within active LS)');
    }
    return res;
  }

  getTranscriptStat(conversationId) {
    if (!conversationId || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
      return null;
    }
    try {
      const brainRoot = path.join(this.appDataDir, 'brain');
      const brainDir = this.resolveSafeInside(brainRoot, conversationId);
      const logsDir = path.join(brainDir, '.system_generated', 'logs');
      const fullTranscriptPath = path.join(logsDir, 'transcript_full.jsonl');
      const compactTranscriptPath = path.join(logsDir, 'transcript.jsonl');
      const target = fs.existsSync(fullTranscriptPath) ? fullTranscriptPath : compactTranscriptPath;
      if (!fs.existsSync(target)) return null;
      const st = fs.statSync(target);
      return { updatedAt: st.mtime.toISOString(), size: st.size };
    } catch {
      return null;
    }
  }

  getConversationDetails(conversationId, { view = 'full' } = {}) {
    if (!conversationId || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
      throw new Error('Invalid conversationId');
    }
    const brainRoot = path.join(this.appDataDir, 'brain');
    const brainDir = this.resolveSafeInside(brainRoot, conversationId);
    const artifacts = [];
    let transcript = [];
    const chatOnly = view === 'chat';

    if (fs.existsSync(brainDir)) {
      if (!chatOnly) {
        const walk = (dir, relBase = '') => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
            if (entry.name === '.system_generated') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walk(full, rel);
            } else {
              const st = fs.statSync(full);
              artifacts.push({
                path: rel,
                size: st.size,
                mtime: st.mtime.toISOString(),
              });
            }
          }
        };
        walk(brainDir);
      }

      const logsDir = path.join(brainDir, '.system_generated', 'logs');
      const fullTranscriptPath = path.join(logsDir, 'transcript_full.jsonl');
      const compactTranscriptPath = path.join(logsDir, 'transcript.jsonl');
      const chosenTranscriptPath = fs.existsSync(fullTranscriptPath)
        ? fullTranscriptPath
        : compactTranscriptPath;

      if (fs.existsSync(chosenTranscriptPath)) {
        const st = fs.statSync(chosenTranscriptPath);
        const transcriptUpdatedAt = st.mtime.toISOString();
        const cacheKey = `${conversationId}:${view}`;
        const sig = `${chosenTranscriptPath}:${st.size}:${Math.floor(st.mtimeMs)}`;
        const cached = this.transcriptCache.get(cacheKey);
        if (cached && cached.sig === sig) {
          return chatOnly
            ? { conversationId, messages: cached.messages, transcriptUpdatedAt }
            : { conversationId, artifacts, transcript: cached.transcript, messages: cached.messages, transcriptUpdatedAt };
        }

        const lines = fs.readFileSync(chosenTranscriptPath, 'utf8').split('\n').filter(Boolean);
        const parsedAll = lines.map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return { raw: line };
          }
        });
        const messages = this.#buildMessagesFromTranscript(parsedAll, { compact: chatOnly });
        if (!chatOnly) {
          transcript = parsedAll.slice(-200).map((entry) => {
            if (entry && typeof entry.content === 'string' && entry.content.length > 4000 && entry.type === 'GENERIC') {
              return { ...entry, content: `${entry.content.slice(0, 4000)}\n...[truncated]` };
            }
            return entry;
          });
        }
        this.transcriptCache.set(cacheKey, { sig, messages, transcript });
        if (this.transcriptCache.size > 40) {
          const oldestKey = this.transcriptCache.keys().next().value;
          this.transcriptCache.delete(oldestKey);
        }
        return chatOnly
          ? { conversationId, messages, transcriptUpdatedAt }
          : { conversationId, artifacts, transcript, messages, transcriptUpdatedAt };
      }
    }

    return chatOnly
      ? { conversationId, messages: [], transcriptUpdatedAt: null }
      : { conversationId, artifacts, transcript, messages: [], transcriptUpdatedAt: null };
  }

  #compactToolArgs(args, maxValLen = 500) {
    if (!args || typeof args !== 'object') return args;
    const out = {};
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === 'string' && v.length > maxValLen) {
        out[k] = `${v.slice(0, maxValLen)}... [已截断，共 ${v.length} 字符]`;
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  #buildMessagesFromTranscript(entries, { compact = false } = {}) {
    const messages = [];
    let currentAssistant = null;
    let pendingToolQueue = [];
    const outputLimit = compact ? 900 : 3000;

    const flushAssistant = () => {
      if (currentAssistant) {
        if (
          currentAssistant.text.trim() ||
          currentAssistant.thought.trim() ||
          currentAssistant.tools.length > 0 ||
          (currentAssistant.plan && currentAssistant.plan.length > 0)
        ) {
          messages.push(currentAssistant);
        }
        currentAssistant = null;
      }
      pendingToolQueue = [];
    };

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.type === 'USER_INPUT') {
        flushAssistant();
        const raw = String(entry.content || '');
        const reqMatches = [...raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)];
        if (reqMatches.length > 0) {
          for (const m of reqMatches) {
            const txt = m[1].trim();
            if (txt) messages.push({ role: 'user', text: txt, createdAt: entry.created_at || null });
          }
        } else {
          const cleaned = raw
            .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '')
            .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
            .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
            .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
            .trim();
          if (cleaned) {
            messages.push({ role: 'user', text: cleaned, createdAt: entry.created_at || null });
          }
        }
      } else if (entry.type === 'PLANNER_RESPONSE') {
        if (!currentAssistant) {
          currentAssistant = {
            id: `hist-${entry.step_index ?? messages.length}`,
            role: 'assistant',
            text: '',
            thought: '',
            tools: [],
            plan: null,
            createdAt: entry.created_at || null,
          };
        }
        if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
          currentAssistant.thought += (currentAssistant.thought ? '\n\n' : '') + entry.thinking.trim();
        }
        if (typeof entry.content === 'string' && entry.content.trim()) {
          currentAssistant.text += (currentAssistant.text ? '\n\n' : '') + entry.content.trim();
        }
        pendingToolQueue = [];
        if (Array.isArray(entry.tool_calls)) {
          for (let i = 0; i < entry.tool_calls.length; i++) {
            const tc = entry.tool_calls[i];
            if (tc.name === 'update_steps' && tc.args?.steps) {
              let steps = tc.args.steps;
              if (typeof steps === 'string') {
                try {
                  steps = JSON.parse(steps);
                } catch {}
              }
              if (Array.isArray(steps)) {
                currentAssistant.plan = steps.map((s) => ({
                  status: s.status || 'pending',
                  content: s.title || s.content || '',
                }));
              }
            }
            const toolObj = {
              toolCallId: `tc-${entry.step_index ?? 0}-${i}`,
              title: tc.args?.toolSummary
                ? `${tc.name}: ${String(tc.args.toolSummary).replace(/^"|"$/g, '')}`
                : tc.name || 'tool',
              kind: tc.name || 'tool',
              status: 'completed',
              rawInput: compact ? this.#compactToolArgs(tc.args) : tc.args,
              rawOutput: '',
            };
            currentAssistant.tools.push(toolObj);
            pendingToolQueue.push(toolObj);
          }
        }
      } else if (entry.type === 'GENERIC' && entry.source === 'MODEL') {
        const targetTool = pendingToolQueue.shift();
        if (targetTool && typeof entry.content === 'string') {
          targetTool.rawOutput =
            entry.content.length > outputLimit
              ? `${entry.content.slice(0, outputLimit)}\n... [输出已截断，共 ${entry.content.length} 字符]`
              : entry.content;
        }
      }
    }

    flushAssistant();
    return messages.slice(-80);
  }

  readArtifact(conversationId, artifactRelPath) {
    if (!conversationId || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
      throw new Error('Invalid conversationId');
    }
    const brainDir = path.join(this.appDataDir, 'brain', conversationId);
    const full = this.resolveSafeInside(brainDir, artifactRelPath);
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      const err = new Error('Artifact not found');
      err.statusCode = 404;
      throw err;
    }
    return {
      path: artifactRelPath,
      content: fs.readFileSync(full, 'utf8'),
    };
  }

  #parseSkillFrontmatter(content, fallbackName) {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    let name = fallbackName;
    let description = '';
    if (match) {
      const yaml = match[1];
      const nameMatch = yaml.match(/^name:[ \t]+(.+)$/m);
      if (nameMatch) name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
      const descInline = yaml.match(/^description:[ \t]+(?!>-|\|)(.+)$/m);
      if (descInline) {
        description = descInline[1].trim().replace(/^['"]|['"]$/g, '');
      } else {
        const descBlock = yaml.match(/^description:[ \t]*[>-]+[ \t]*\r?\n((?:[ \t]+.+\r?\n?)+)/m);
        if (descBlock) {
          description = descBlock[1].replace(/^\s+/gm, ' ').trim();
        }
      }
    }
    return { name, description };
  }

  discoverCustomizations(workspaceDir = this.defaultWorkspace) {
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const roots = [
      { scope: 'workspace', base: path.join(ws, '.agents'), writable: true },
      { scope: 'global', base: this.globalConfigDir, writable: true },
      { scope: 'global-agents', base: path.dirname(this.globalAgentsSkillsDir), writable: true },
      { scope: 'builtin', base: path.join(this.appDataDir, 'builtin'), writable: false },
    ];

    const skills = [];
    const rules = [];
    const hooks = [];
    const plugins = [];

    for (const fname of ['GEMINI.md', 'AGENTS.md']) {
      const wsRule = path.join(ws, fname);
      if (fs.existsSync(wsRule)) {
        rules.push({
          scope: 'workspace',
          name: fname,
          path: wsRule,
          writable: true,
          size: fs.statSync(wsRule).size,
        });
      }
      const glRule = path.join(this.globalConfigDir, fname);
      if (fs.existsSync(glRule)) {
        rules.push({
          scope: 'global',
          name: fname,
          path: glRule,
          writable: true,
          size: fs.statSync(glRule).size,
        });
      }
    }

    for (const root of roots) {
      if (!fs.existsSync(root.base)) continue;

      const skillsDir = path.join(root.base, 'skills');
      if (fs.existsSync(skillsDir)) {
        for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
          if (!fs.existsSync(skillMd)) continue;
          const content = fs.readFileSync(skillMd, 'utf8');
          const meta = this.#parseSkillFrontmatter(content, entry.name);
          skills.push({
            id: `${root.scope}:${entry.name}`,
            dirName: entry.name,
            name: meta.name,
            description: meta.description,
            scope: root.scope,
            writable: root.writable,
            path: skillMd,
          });
        }
      }

      const rulesDir = path.join(root.base, 'rules');
      if (fs.existsSync(rulesDir)) {
        for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
          const full = path.join(rulesDir, entry.name);
          rules.push({
            scope: root.scope,
            name: entry.name,
            path: full,
            writable: root.writable,
            size: fs.statSync(full).size,
          });
        }
      }

      const hooksFile = path.join(root.base, 'hooks.json');
      if (fs.existsSync(hooksFile)) {
        let parsed = {};
        try {
          parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8') || '{}');
        } catch {}
        hooks.push({
          scope: root.scope,
          path: hooksFile,
          writable: root.writable,
          entries: parsed,
        });
      }

      const pluginsDir = path.join(root.base, 'plugins');
      if (fs.existsSync(pluginsDir)) {
        for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const manifestPath = path.join(pluginsDir, entry.name, 'plugin.json');
          if (!fs.existsSync(manifestPath)) continue;
          let manifest = {};
          try {
            manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8') || '{}');
          } catch {}
          plugins.push({
            dirName: entry.name,
            name: manifest.name || entry.name,
            scope: root.scope,
            writable: root.writable,
            path: path.join(pluginsDir, entry.name),
            manifest,
          });
        }
      }
    }

    return { skills, rules, hooks, plugins };
  }

  #assertAllowedCustomizationPath(targetPath, workspaceDir) {
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const allowedRoots = [
      path.join(ws, '.agents'),
      path.join(ws, 'GEMINI.md'),
      path.join(ws, 'AGENTS.md'),
      this.globalConfigDir,
      this.globalAgentsSkillsDir,
      path.join(this.appDataDir, 'builtin'),
    ];
    const resolved = path.resolve(targetPath);
    const ok = allowedRoots.some((root) => {
      const r = path.resolve(root);
      return resolved === r || resolved.startsWith(r + path.sep);
    });
    if (!ok) {
      const err = new Error('Customization path is outside allowed roots');
      err.statusCode = 403;
      throw err;
    }
    return resolved;
  }

  readCustomizationFile(targetPath, workspaceDir) {
    const resolved = this.#assertAllowedCustomizationPath(targetPath, workspaceDir);
    if (!fs.existsSync(resolved)) {
      const err = new Error('File not found');
      err.statusCode = 404;
      throw err;
    }
    const builtinRoot = path.join(this.appDataDir, 'builtin');
    const writable = !resolved.startsWith(builtinRoot + path.sep);
    return {
      path: resolved,
      writable,
      content: fs.readFileSync(resolved, 'utf8'),
    };
  }

  writeCustomizationFile({ type, scope = 'workspace', name, content, filePath, workspaceDir }) {
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    let target = filePath;
    if (!target) {
      const base =
        scope === 'global'
          ? this.globalConfigDir
          : scope === 'global-agents'
            ? path.dirname(this.globalAgentsSkillsDir)
            : path.join(ws, '.agents');
      if (type === 'skill') {
        const slug = String(name || '').replace(/[^a-zA-Z0-9_-]/g, '-');
        if (!slug) throw new Error('Skill name is required');
        target = path.join(base, 'skills', slug, 'SKILL.md');
      } else if (type === 'rule') {
        const fname = String(name || '').replace(/[^a-zA-Z0-9._-]/g, '-');
        if (!fname) throw new Error('Rule file name is required');
        if (fname === 'GEMINI.md' || fname === 'AGENTS.md') {
          target = path.join(scope === 'global' ? this.globalConfigDir : ws, fname);
        } else {
          target = path.join(base, 'rules', fname.endsWith('.md') ? fname : `${fname}.md`);
        }
      } else if (type === 'hooks') {
        target = path.join(base, 'hooks.json');
      } else {
        throw new Error(`Unsupported customization type: ${type}`);
      }
    }

    const resolved = this.#assertAllowedCustomizationPath(target, ws);
    const builtinRoot = path.join(this.appDataDir, 'builtin');
    if (resolved.startsWith(builtinRoot + path.sep)) {
      const err = new Error('Built-in customizations are read-only');
      err.statusCode = 403;
      throw err;
    }
    if (resolved.endsWith('.json')) {
      JSON.parse(content);
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, content, 'utf8');
    return { ok: true, path: resolved };
  }

  deleteCustomizationFile(targetPath, workspaceDir) {
    const resolved = this.#assertAllowedCustomizationPath(targetPath, workspaceDir);
    const builtinRoot = path.join(this.appDataDir, 'builtin');
    if (resolved.startsWith(builtinRoot + path.sep)) {
      const err = new Error('Built-in customizations cannot be deleted');
      err.statusCode = 403;
      throw err;
    }
    if (!fs.existsSync(resolved)) {
      const err = new Error('File not found');
      err.statusCode = 404;
      throw err;
    }
    fs.unlinkSync(resolved);
    return { ok: true, path: resolved };
  }

  getWorkspacesManifestPath() {
    return path.join(this.appDataDir, 'web-workspaces.json');
  }

  #readWorkspacesManifest() {
    const data = this.#readJsonSafe(this.getWorkspacesManifestPath(), { workspaces: [] });
    return {
      workspaces: Array.isArray(data.workspaces) ? data.workspaces : [],
    };
  }

  #writeWorkspacesManifest(manifest) {
    return this.#writeJsonAtomic(this.getWorkspacesManifestPath(), manifest, 0o600);
  }

  #syncTrustedWorkspaceInSettings(wsPath, shouldTrust) {
    const resolved = path.resolve(wsPath);
    const { settings } = this.readSettings();
    const list = Array.isArray(settings.trustedWorkspaces) ? [...settings.trustedWorkspaces] : [];
    const normalized = new Set(list.map((p) => path.resolve(p)));
    if (shouldTrust) {
      if (!normalized.has(resolved)) list.push(resolved);
    } else {
      const filtered = list.filter((p) => path.resolve(p) !== resolved);
      settings.trustedWorkspaces = filtered;
      this.writeSettings(settings);
      return;
    }
    settings.trustedWorkspaces = list;
    this.writeSettings(settings);
  }

  listWorkspaces() {
    const manifest = this.#readWorkspacesManifest();
    const { settings } = this.readSettings();
    const trustedSet = new Set(
      (Array.isArray(settings.trustedWorkspaces) ? settings.trustedWorkspaces : []).map((p) =>
        path.resolve(p)
      )
    );

    const byPath = new Map();
    for (const w of manifest.workspaces) {
      if (!w?.path) continue;
      const resolved = path.resolve(w.path);
      byPath.set(resolved, {
        id: w.id || `ws-${crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 10)}`,
        name: w.name || path.basename(resolved) || resolved,
        path: resolved,
        description: w.description || '',
        pinned: Boolean(w.pinned),
        createdAt: w.createdAt || null,
        lastUsedAt: w.lastUsedAt || null,
      });
    }

    // Ensure defaultWorkspace and all trustedWorkspaces are present
    const ensurePaths = [this.defaultWorkspace, ...trustedSet];
    let dirty = false;
    for (const p of ensurePaths) {
      const resolved = path.resolve(p);
      if (!byPath.has(resolved)) {
        const entry = {
          id: `ws-${crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 10)}`,
          name: path.basename(resolved) || resolved,
          path: resolved,
          description: resolved === this.defaultWorkspace ? '默认工作区' : '',
          pinned: resolved === this.defaultWorkspace,
          createdAt: new Date().toISOString(),
          lastUsedAt: null,
        };
        byPath.set(resolved, entry);
        manifest.workspaces.push(entry);
        dirty = true;
      }
    }
    if (dirty) {
      this.#writeWorkspacesManifest(manifest);
    }

    const items = Array.from(byPath.values()).map((w) => {
      let exists = false;
      let isGitRepo = false;
      try {
        exists = fs.existsSync(w.path) && fs.statSync(w.path).isDirectory();
        if (exists) {
          isGitRepo = fs.existsSync(path.join(w.path, '.git'));
        }
      } catch {}
      return {
        ...w,
        exists,
        isGitRepo,
        isDefault: w.path === this.defaultWorkspace,
        trusted: trustedSet.has(w.path),
      };
    });

    items.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return String(b.lastUsedAt || b.createdAt || '').localeCompare(
        String(a.lastUsedAt || a.createdAt || '')
      );
    });

    return { defaultWorkspace: this.defaultWorkspace, workspaces: items };
  }

  addWorkspace({
    path: wsPath,
    name = '',
    description = '',
    createIfMissing = false,
    trustInSettings = true,
    pinned = false,
  } = {}) {
    const raw = String(wsPath || '').trim();
    if (!raw) throw new Error('工作区路径不能为空');
    const resolved = path.resolve(raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw);
    if (!fs.existsSync(resolved)) {
      if (createIfMissing) {
        fs.mkdirSync(resolved, { recursive: true });
      } else {
        throw new Error(`目录不存在: ${resolved}（可勾选“不存在时自动创建”）`);
      }
    }
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error(`路径不是目录: ${resolved}`);
    }

    const manifest = this.#readWorkspacesManifest();
    let entry = manifest.workspaces.find((w) => path.resolve(w.path) === resolved);
    const now = new Date().toISOString();
    if (entry) {
      if (String(name || '').trim()) entry.name = String(name).trim();
      if (typeof description === 'string') entry.description = description.trim();
      if (pinned) entry.pinned = true;
      entry.lastUsedAt = now;
    } else {
      entry = {
        id: `ws-${crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 10)}`,
        name: String(name || '').trim() || path.basename(resolved) || resolved,
        path: resolved,
        description: String(description || '').trim(),
        pinned: Boolean(pinned),
        createdAt: now,
        lastUsedAt: now,
      };
      manifest.workspaces.push(entry);
    }
    this.#writeWorkspacesManifest(manifest);
    if (trustInSettings) {
      this.#syncTrustedWorkspaceInSettings(resolved, true);
    }
    return this.listWorkspaces().workspaces.find((w) => w.path === resolved);
  }

  updateWorkspace(id, { name, description, pinned, trusted, touch = false } = {}) {
    const manifest = this.#readWorkspacesManifest();
    // Ensure synced entries exist in manifest
    this.listWorkspaces();
    const fresh = this.#readWorkspacesManifest();
    const entry = fresh.workspaces.find((w) => w.id === id || path.resolve(w.path) === path.resolve(id || ''));
    if (!entry) {
      const err = new Error('Workspace not found');
      err.statusCode = 404;
      throw err;
    }
    if (typeof name === 'string' && name.trim()) entry.name = name.trim();
    if (typeof description === 'string') entry.description = description.trim();
    if (typeof pinned === 'boolean') entry.pinned = pinned;
    if (touch) entry.lastUsedAt = new Date().toISOString();
    this.#writeWorkspacesManifest(fresh);
    if (typeof trusted === 'boolean') {
      this.#syncTrustedWorkspaceInSettings(entry.path, trusted);
    }
    return this.listWorkspaces().workspaces.find((w) => w.id === entry.id);
  }

  removeWorkspace(id, { untrust = false } = {}) {
    this.listWorkspaces();
    const manifest = this.#readWorkspacesManifest();
    const idx = manifest.workspaces.findIndex((w) => w.id === id);
    if (idx === -1) {
      const err = new Error('Workspace not found');
      err.statusCode = 404;
      throw err;
    }
    const [removed] = manifest.workspaces.splice(idx, 1);
    if (path.resolve(removed.path) === this.defaultWorkspace) {
      throw new Error('默认工作区不可移除');
    }
    this.#writeWorkspacesManifest(manifest);
    if (untrust) {
      this.#syncTrustedWorkspaceInSettings(removed.path, false);
    }
    return { ok: true, id: removed.id, path: removed.path };
  }

  browseDirectories(targetPath = os.homedir()) {
    const raw = String(targetPath || os.homedir()).trim();
    const resolved = path.resolve(raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      const err = new Error(`目录不存在: ${resolved}`);
      err.statusCode = 404;
      throw err;
    }
    const parent = path.dirname(resolved) !== resolved ? path.dirname(resolved) : null;
    const dirs = fs
      .readdirSync(resolved, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => {
        const full = path.join(resolved, e.name);
        return {
          name: e.name,
          path: full,
          isGitRepo: fs.existsSync(path.join(full, '.git')),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { path: resolved, parent, dirs };
  }

  listWorkspaceTree(workspaceDir = this.defaultWorkspace, relPath = '') {
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const target = this.resolveSafeInside(ws, relPath);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      const err = new Error('Directory not found');
      err.statusCode = 404;
      throw err;
    }
    const entries = fs
      .readdirSync(target, { withFileTypes: true })
      .filter((e) => e.name !== '.git')
      .map((e) => {
        const full = path.join(target, e.name);
        const rel = path.relative(ws, full);
        const isDir = e.isDirectory();
        let size = 0;
        if (!isDir) {
          try {
            size = fs.statSync(full).size;
          } catch {}
        }
        return { name: e.name, path: rel, isDir, size };
      })
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    return { workspace: ws, relPath, entries };
  }

  searchWorkspaceFiles(workspaceDir = this.defaultWorkspace, query = '', limit = 60) {
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const skipDirs = new Set(['.git', 'node_modules', '.next', 'dist', '__pycache__']);
    const matches = [];
    const q = query.toLowerCase();

    const walk = (dir) => {
      if (matches.length >= limit) return;
      let items;
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of items) {
        if (matches.length >= limit) return;
        if (skipDirs.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = path.relative(ws, full);
        if (entry.isDirectory()) {
          walk(full);
        } else if (!q || rel.toLowerCase().includes(q)) {
          matches.push(rel);
        }
      }
    };
    walk(ws);
    return matches;
  }

  readWorkspaceFile(workspaceDir = this.defaultWorkspace, relPath) {
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const full = this.resolveSafeInside(ws, relPath);
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      const err = new Error('File not found');
      err.statusCode = 404;
      throw err;
    }
    const stat = fs.statSync(full);
    if (stat.size > 1024 * 1024) {
      throw new Error('File exceeds 1MB preview/edit limit');
    }
    return {
      workspace: ws,
      path: relPath,
      fullPath: full,
      size: stat.size,
      content: fs.readFileSync(full, 'utf8'),
    };
  }

  writeWorkspaceFile(workspaceDir = this.defaultWorkspace, relPath, content) {
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const full = this.resolveSafeInside(ws, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    return { ok: true, path: relPath, fullPath: full };
  }

  createWorkspaceDirectory(workspaceDir = this.defaultWorkspace, relPath) {
    const cleaned = String(relPath || '').trim();
    if (!cleaned) {
      const err = new Error('Directory path is required');
      err.statusCode = 400;
      throw err;
    }
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const full = this.resolveSafeInside(ws, cleaned);
    if (full === ws) {
      const err = new Error('Cannot create workspace root');
      err.statusCode = 400;
      throw err;
    }
    fs.mkdirSync(full, { recursive: true });
    return { ok: true, path: path.relative(ws, full), fullPath: full };
  }

  deleteWorkspaceEntry(workspaceDir = this.defaultWorkspace, relPath) {
    const cleaned = String(relPath || '').trim();
    if (!cleaned) {
      const err = new Error('Path is required');
      err.statusCode = 400;
      throw err;
    }
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const full = this.resolveSafeInside(ws, cleaned);
    if (full === ws) {
      const err = new Error('Cannot delete workspace root');
      err.statusCode = 400;
      throw err;
    }
    const rel = path.relative(ws, full);
    if (rel === '.git' || rel.startsWith(`.git${path.sep}`)) {
      const err = new Error('Cannot delete .git directory');
      err.statusCode = 403;
      throw err;
    }
    if (!fs.existsSync(full)) {
      const err = new Error('File or directory not found');
      err.statusCode = 404;
      throw err;
    }
    fs.rmSync(full, { recursive: true, force: false });
    return { ok: true, path: rel };
  }

  async getGitInfo(workspaceDir = this.defaultWorkspace) {
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const runGit = async (args) => {
      try {
        const { stdout } = await execFileAsync('git', args, {
          cwd: ws,
          timeout: 8000,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        });
        return { ok: true, stdout };
      } catch (err) {
        return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message };
      }
    };

    const status = await runGit(['status', '--short', '--branch']);
    if (!status.ok) {
      return { isGitRepo: false, message: status.stderr || 'Not a git repository' };
    }
    const [diff, stagedDiff, log] = await Promise.all([
      runGit(['diff']),
      runGit(['diff', '--cached']),
      runGit(['log', '-n', '15', '--oneline']),
    ]);
    return {
      isGitRepo: true,
      status: status.stdout,
      diff: diff.stdout,
      stagedDiff: stagedDiff.stdout,
      log: log.stdout,
    };
  }

  async runGitAction(workspaceDir = this.defaultWorkspace, { action, message = '', stageAll = false } = {}) {
    const allowed = ['stage_all', 'unstage_all', 'commit', 'pull', 'push'];
    if (!allowed.includes(action)) {
      const err = new Error(`Unsupported Git action: ${action}`);
      err.statusCode = 400;
      throw err;
    }
    const ws = path.resolve(workspaceDir || this.defaultWorkspace);
    const runGit = async (args, timeout = 30000) => {
      try {
        const { stdout, stderr } = await execFileAsync('git', args, {
          cwd: ws,
          timeout,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        });
        return { ok: true, stdout: stdout || '', stderr: stderr || '' };
      } catch (err) {
        return {
          ok: false,
          stdout: err.stdout || '',
          stderr: err.stderr || err.message || 'Git command failed',
        };
      }
    };

    let res;
    if (action === 'stage_all') {
      res = await runGit(['add', '-A']);
    } else if (action === 'unstage_all') {
      const hasHead = await runGit(['rev-parse', '--verify', 'HEAD'], 5000);
      res = hasHead.ok
        ? await runGit(['reset', 'HEAD'])
        : await runGit(['rm', '-r', '--cached', '--ignore-unmatch', '.']);
    } else if (action === 'commit') {
      const msg = String(message || '').trim();
      if (!msg) {
        const err = new Error('请输入提交说明 (Commit Message)');
        err.statusCode = 400;
        throw err;
      }
      if (stageAll) {
        const stageRes = await runGit(['add', '-A']);
        if (!stageRes.ok) {
          const out = [stageRes.stdout, stageRes.stderr].filter(Boolean).join('\n').trim();
          return {
            ok: false,
            action,
            output: out,
            error: out || 'Git add failed',
            git: await this.getGitInfo(ws),
          };
        }
      }
      res = await runGit(['commit', '-m', msg]);
    } else if (action === 'pull') {
      res = await runGit(['pull'], 45000);
    } else if (action === 'push') {
      res = await runGit(['push'], 45000);
    }

    const output = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    return {
      ok: res.ok,
      action,
      output: output || (res.ok ? 'Done' : ''),
      error: res.ok ? null : output || `Git ${action} failed`,
      git: await this.getGitInfo(ws),
    };
  }
}
