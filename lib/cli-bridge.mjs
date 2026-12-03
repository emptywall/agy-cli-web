import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const AGY_BIN = process.env.AGY_BIN || 'agy';
let runtimeEnvOverrides = {};

export function setCliRuntimeEnv(env = {}) {
  runtimeEnvOverrides = { ...(env || {}) };
}

function buildChildEnv() {
  const env = { ...process.env, NO_COLOR: '1', TERM: 'dumb' };
  if (runtimeEnvOverrides.GEMINI_API_KEY) {
    env.GEMINI_API_KEY = runtimeEnvOverrides.GEMINI_API_KEY;
  } else if ('GEMINI_API_KEY' in runtimeEnvOverrides) {
    delete env.GEMINI_API_KEY;
  }
  return env;
}

// Strip ANSI escape sequences from CLI output.
export function stripAnsi(text) {
  if (!text) return '';
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
}

async function runAgy(args, { cwd, timeoutMs = 20000 } = {}) {
  const bin = process.env.AGY_BIN || AGY_BIN;
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: cwd || process.cwd(),
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      env: buildChildEnv(),
    });
    return {
      ok: true,
      code: 0,
      stdout: stripAnsi(stdout),
      stderr: stripAnsi(stderr),
    };
  } catch (err) {
    return {
      ok: false,
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: stripAnsi(err.stdout || ''),
      stderr: stripAnsi(err.stderr || err.message || ''),
    };
  }
}

export async function getCliVersion() {
  const res = await runAgy(['--version'], { timeoutMs: 8000 });
  return {
    version: (res.stdout || res.stderr || process.env.ANTIGRAVITY_LS_VERSION || 'unknown').trim(),
    ok: res.ok,
  };
}

export async function listModels() {
  const res = await runAgy(['models'], { timeoutMs: 15000 });
  const models = [];
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching')) continue;
    const match = line.match(/^([a-zA-Z0-9._:-]+)\s{2,}(.+)$/);
    if (match) {
      models.push({ id: match[1].trim(), name: match[2].trim() });
    }
  }
  return { ok: res.ok, models, raw: res.stdout, error: res.ok ? null : res.stderr };
}

export async function listAgents() {
  const res = await runAgy(['agents'], { timeoutMs: 12000 });
  const agents = [];
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching') || line.startsWith('No ')) continue;
    const match = line.match(/^([a-zA-Z0-9._:-]+)\s{2,}(.+)$/);
    if (match) {
      agents.push({ id: match[1].trim(), description: match[2].trim() });
    } else {
      agents.push({ id: line, description: '' });
    }
  }
  return { ok: res.ok, agents, raw: res.stdout, error: res.ok ? null : res.stderr };
}

export async function getChangelog() {
  const res = await runAgy(['changelog'], { timeoutMs: 12000 });
  return { ok: res.ok, changelog: res.stdout || res.stderr };
}

export async function mcpList() {
  const res = await runAgy(['mcp', 'list'], { timeoutMs: 12000 });
  return { ok: res.ok, output: res.stdout || res.stderr };
}

export async function mcpAdd({ name, type = 'stdio', commandOrUrl, args = [], env = [], headers = [] }) {
  if (!name || !commandOrUrl) {
    throw new Error('Both name and commandOrUrl are required');
  }
  const cmdArgs = ['mcp', 'add'];
  if (type === 'http') {
    cmdArgs.push('--type', 'http');
  } else {
    cmdArgs.push('--type', 'stdio');
  }
  for (const item of env) {
    if (item && String(item).includes('=')) {
      cmdArgs.push('--env', String(item));
    }
  }
  for (const h of headers) {
    if (h && String(h).includes(':')) {
      cmdArgs.push('--header', String(h));
    }
  }
  cmdArgs.push(name, commandOrUrl);
  if (Array.isArray(args) && args.length > 0) {
    cmdArgs.push('--', ...args.map(String));
  }
  return runAgy(cmdArgs, { timeoutMs: 15000 });
}

export async function mcpAction(action, name) {
  if (!['remove', 'enable', 'disable'].includes(action)) {
    throw new Error(`Unsupported MCP action: ${action}`);
  }
  if (!name) throw new Error('MCP server name is required');
  return runAgy(['mcp', action, name], { timeoutMs: 15000 });
}

export async function pluginList() {
  const res = await runAgy(['plugin', 'list', '--json'], { timeoutMs: 15000 });
  let plugins = [];
  if (res.stdout.trim()) {
    try {
      const parsed = JSON.parse(res.stdout);
      if (Array.isArray(parsed)) plugins = parsed;
    } catch {
      // Fallback to raw output
    }
  }
  return { ok: res.ok, plugins, raw: res.stdout, error: res.ok ? null : res.stderr };
}

export async function pluginAction(action, target, { strict = false } = {}) {
  const allowed = ['install', 'uninstall', 'enable', 'disable', 'validate', 'import'];
  if (!allowed.includes(action)) {
    throw new Error(`Unsupported plugin action: ${action}`);
  }
  const cmdArgs = ['plugin', action];
  if (target) cmdArgs.push(target);
  if (action === 'validate') {
    cmdArgs.push('--json');
    if (strict) cmdArgs.push('--strict');
  }
  return runAgy(cmdArgs, { timeoutMs: 30000 });
}

export async function remoteControlStatus() {
  const res = await runAgy(['remote-control', 'status'], { timeoutMs: 10000 });
  const text = `${res.stdout}\n${res.stderr}`.trim();
  const active = /status:\s*active|running/i.test(text) && !/inactive/i.test(text);
  return { ok: res.ok, active, raw: text };
}

export async function remoteControlAction(action, { name, session = false } = {}) {
  if (action === 'start') {
    const args = ['remote-control', 'start'];
    if (name) args.push('--name', name);
    if (session) args.push('--session');
    return runAgy(args, { timeoutMs: 20000 });
  }
  if (action === 'stop') {
    return runAgy(['remote-control', 'stop'], { timeoutMs: 15000 });
  }
  throw new Error(`Unsupported remote-control action: ${action}`);
}

/**
 * Parse `agy -p /usage --output-format json` stdout into normalized quota groups.
 */
export function parseUsageJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return { groups: [], description: '', raw: '' };
  try {
    const parsed = JSON.parse(text);
    const data = parsed?.command?.data || {};
    const groups = Array.isArray(data.groups)
      ? data.groups.map((g) => ({
          name: g.name || 'Models',
          description: g.description || '',
          buckets: Array.isArray(g.buckets)
            ? g.buckets.map((b) => {
                const frac = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null;
                return {
                  id: b.id || `${g.name}-${b.window || b.name}`,
                  name: b.name || b.window || '',
                  window: b.window || '',
                  description: b.description || '',
                  remainingFraction: frac,
                  remainingPercent: frac !== null ? Math.round(frac * 100) : null,
                  resetTime: b.reset_time || null,
                };
              })
            : [],
        }))
      : [];
    return {
      groups,
      description: data.description || '',
      raw: parsed?.response || text,
    };
  } catch {
    // Fallback parser for plain text output
    const groupsMap = new Map();
    for (const line of text.split('\n')) {
      const m = line.match(/^(.+?)\s+(Weekly Limit Remaining|Five Hour Limit Remaining)\s+(\d+)%\s*(.*)$/i);
      if (!m) continue;
      const groupName = m[1].trim();
      const bucketName = m[2].trim();
      const pct = parseInt(m[3], 10);
      const resetTime = m[4].trim() || null;
      const win = /weekly/i.test(bucketName) ? 'weekly' : '5h';
      if (!groupsMap.has(groupName)) {
        groupsMap.set(groupName, { name: groupName, description: '', buckets: [] });
      }
      groupsMap.get(groupName).buckets.push({
        id: `${groupName}-${win}`,
        name: bucketName,
        window: win,
        description: '',
        remainingFraction: pct / 100,
        remainingPercent: pct,
        resetTime,
      });
    }
    return { groups: Array.from(groupsMap.values()), description: '', raw: text };
  }
}

/**
 * Parse `agy -p /credits --output-format json` (or text) output.
 */
export function parseCreditsOutput(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return { remaining: null, upgradeUrl: null, raw: '' };
  let bodyText = text;
  try {
    const parsed = JSON.parse(text);
    const data = parsed?.command?.data;
    if (data && typeof data === 'object') {
      const num =
        typeof data.remaining_credits === 'number'
          ? data.remaining_credits
          : typeof data.remaining === 'number'
            ? data.remaining
            : typeof data.credits === 'number'
              ? data.credits
              : null;
      if (num !== null) {
        return {
          remaining: num,
          upgradeUrl: data.upgrade_url || data.upgradeUrl || null,
          raw: parsed?.response || text,
        };
      }
    }
    if (typeof parsed?.response === 'string') {
      bodyText = parsed.response;
    }
  } catch {}
  const m = bodyText.match(/Remaining credits\s+([0-9,.]+)/i);
  const u = bodyText.match(/Upgrade\s+(https?:\/\/\S+)/i);
  return {
    remaining: m ? Number(m[1].replace(/,/g, '')) : null,
    upgradeUrl: u ? u[1] : null,
    raw: bodyText,
  };
}

let quotaCache = { data: null, fetchedAt: 0 };
let quotaInflight = null;
export const QUOTA_CACHE_TTL_MS = 5 * 60_000;
export const QUOTA_MIN_FORCE_INTERVAL_MS = 15_000;

export function clearQuotaCache() {
  quotaCache = { data: null, fetchedAt: 0 };
}

export async function getUsageQuota({ forceRefresh = false, cwd } = {}) {
  const now = Date.now();
  if (quotaCache.data) {
    const age = now - quotaCache.fetchedAt;
    if (
      (!forceRefresh && age < QUOTA_CACHE_TTL_MS) ||
      (forceRefresh && age < QUOTA_MIN_FORCE_INTERVAL_MS)
    ) {
      return { ...quotaCache.data, cached: true };
    }
  }
  if (quotaInflight) {
    return quotaInflight;
  }
  quotaInflight = (async () => {
    const [usageRes, creditsRes] = await Promise.all([
      runAgy(['-p', '/usage', '--output-format', 'json'], { cwd, timeoutMs: 25000 }),
      runAgy(['-p', '/credits', '--output-format', 'json'], { cwd, timeoutMs: 25000 }),
    ]);
    const usage = parseUsageJson(usageRes.stdout);
    const credits = parseCreditsOutput(creditsRes.stdout);
    const payload = {
      ok: usageRes.ok || usage.groups.length > 0,
      fetchedAt: new Date().toISOString(),
      groups: usage.groups,
      description: usage.description,
      credits,
      error: usageRes.ok ? null : usageRes.stderr || 'Failed to fetch usage quota',
    };
    if (payload.ok) {
      quotaCache = { data: payload, fetchedAt: Date.now() };
    }
    return { ...payload, cached: false };
  })().finally(() => {
    quotaInflight = null;
  });
  return quotaInflight;
}

/**
 * Update the Antigravity CLI binary (`agy update`).
 */
export async function updateCli() {
  const res = await runAgy(['update'], { timeoutMs: 120000 });
  return {
    ...res,
    output: [res.stdout, res.stderr].filter(Boolean).join('\n').trim(),
  };
}

/**
 * Configure environment paths and shell settings (`agy install`).
 */
export async function installCliEnv({ dir = '', skipAliases = false, skipPath = false } = {}) {
  const args = ['install'];
  if (dir && String(dir).trim()) {
    args.push('--dir', String(dir).trim());
  }
  if (skipAliases) args.push('--skip-aliases');
  if (skipPath) args.push('--skip-path');
  const res = await runAgy(args, { timeoutMs: 30000 });
  return {
    ...res,
    output: [res.stdout, res.stderr].filter(Boolean).join('\n').trim(),
  };
}

/**
 * Run a CLI-handled slash command or single-shot prompt via `agy -p`.
 */
export async function runPrintCommand({
  prompt,
  cwd,
  model,
  mode,
  effort,
  agent,
  addDirs = [],
  sandbox = false,
}) {
  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required');
  }
  const args = ['-p', prompt, '--output-format', 'text'];
  if (model) args.push('--model', model);
  if (mode && ['accept-edits', 'auto', 'plan'].includes(mode)) args.push('--mode', mode);
  if (effort) args.push('--effort', effort);
  if (agent && String(agent).trim()) args.push('--agent', String(agent).trim());
  if (Array.isArray(addDirs)) {
    for (const dir of addDirs) {
      const cleaned = String(dir || '').trim();
      if (cleaned) args.push('--add-dir', cleaned);
    }
  }
  if (sandbox) args.push('--sandbox');
  return runAgy(args, { cwd, timeoutMs: 120000 });
}
