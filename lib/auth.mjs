import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const COOKIE_NAME = 'agy_web_token';
export const SESSION_TTL_DAYS = 30;
export const SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 60 * 60;
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

/**
 * Constant-time token comparison using SHA-256 digests so lengths never leak.
 */
export function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) {
    return false;
  }
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Mint an HMAC-signed stateless session token valid for 30 days by default.
 */
export function createSessionToken(masterToken, { ttlMs = SESSION_TTL_MS, now = Date.now() } = {}) {
  if (typeof masterToken !== 'string' || !masterToken) {
    throw new Error('Cannot create session token without master token');
  }
  const expiresAt = Math.floor(now + ttlMs);
  const sig = crypto
    .createHmac('sha256', masterToken)
    .update(`agy-web-session:v1:${expiresAt}`)
    .digest('hex');
  return {
    sessionToken: `v1.${expiresAt}.${sig}`,
    expiresAt,
    maxAgeSeconds: Math.max(0, Math.floor((expiresAt - now) / 1000)),
  };
}

/**
 * Verify an HMAC-signed session token and enforce expiration.
 */
export function verifySessionToken(sessionToken, masterToken, { now = Date.now() } = {}) {
  if (
    typeof sessionToken !== 'string' ||
    !sessionToken ||
    typeof masterToken !== 'string' ||
    !masterToken
  ) {
    return { valid: false, expired: false, expiresAt: null };
  }
  const match = sessionToken.trim().match(/^v1\.(\d{10,16})\.([0-9a-f]{64})$/);
  if (!match) {
    return { valid: false, expired: false, expiresAt: null };
  }
  const expiresAt = Number(match[1]);
  if (!Number.isFinite(expiresAt)) {
    return { valid: false, expired: false, expiresAt: null };
  }
  const expectedSig = crypto
    .createHmac('sha256', masterToken)
    .update(`agy-web-session:v1:${expiresAt}`)
    .digest('hex');
  const providedBuf = Buffer.from(match[2], 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, expired: false, expiresAt: null };
  }
  if (now >= expiresAt) {
    return { valid: false, expired: true, expiresAt };
  }
  return { valid: true, expired: false, expiresAt };
}

/**
 * Verify either a raw master token or a signed session token.
 */
export function verifyAuthToken(provided, masterToken, { now = Date.now() } = {}) {
  if (!masterToken) {
    return { valid: true, kind: 'no-auth', expired: false, expiresAt: null };
  }
  if (typeof provided !== 'string' || !provided.trim()) {
    return { valid: false, kind: null, expired: false, expiresAt: null };
  }
  const trimmed = provided.trim();
  if (safeTokenEqual(trimmed, masterToken)) {
    return { valid: true, kind: 'master', expired: false, expiresAt: null };
  }
  const res = verifySessionToken(trimmed, masterToken, { now });
  if (res.valid) {
    return { valid: true, kind: 'session', expired: false, expiresAt: res.expiresAt };
  }
  return { valid: false, kind: null, expired: res.expired, expiresAt: res.expiresAt };
}

/**
 * Detect whether an HTTP request arrived over HTTPS (directly or via reverse proxy).
 */
export function isSecureRequest(req) {
  if (req?.socket?.encrypted) return true;
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return xfProto === 'https';
}

/**
 * Format a persistent HttpOnly Set-Cookie header with both Max-Age and Expires.
 */
export function buildAuthCookieHeader(
  value,
  { maxAgeSeconds = SESSION_TTL_SECONDS, expiresAt = Date.now() + maxAgeSeconds * 1000, secure = false } = {}
) {
  const maxAge = Math.max(0, Math.floor(maxAgeSeconds));
  const expires = new Date(expiresAt).toUTCString();
  return `${COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; Max-Age=${maxAge}; Expires=${expires}; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/**
 * Format a Set-Cookie header that clears the persisted auth cookie.
 */
export function buildClearAuthCookieHeader({ secure = false } = {}) {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/**
 * Load an existing token from env or disk, or generate and persist a fresh 32-byte hex token.
 */
export function loadOrCreateToken(tokenFilePath, { explicitToken, noAuth = false } = {}) {
  if (noAuth) {
    return null;
  }
  if (explicitToken && explicitToken.trim()) {
    return explicitToken.trim();
  }
  if (process.env.AGY_WEB_TOKEN && process.env.AGY_WEB_TOKEN.trim()) {
    return process.env.AGY_WEB_TOKEN.trim();
  }
  try {
    if (fs.existsSync(tokenFilePath)) {
      const saved = fs.readFileSync(tokenFilePath, 'utf8').trim();
      if (saved.length >= 16) {
        return saved;
      }
    }
  } catch {
    // Regenerate if unreadable
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(path.dirname(tokenFilePath), { recursive: true });
  fs.writeFileSync(tokenFilePath, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tokenFilePath, 0o600);
  } catch {
    // Best-effort permission lock
  }
  return token;
}

/**
 * Parse Cookie header into a key/value map.
 */
export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

/**
 * Collect ordered, deduplicated auth token candidates from headers, query, and cookies.
 */
export function extractTokenCandidates(req, parsedUrl) {
  const candidates = [];
  const add = (val) => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && !candidates.includes(trimmed)) {
        candidates.push(trimmed);
      }
    }
  };
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    add(authHeader.slice(7));
  }
  add(req.headers['x-agy-token']);
  if (parsedUrl?.searchParams) {
    add(parsedUrl.searchParams.get('token'));
  }
  const cookies = parseCookies(req.headers['cookie']);
  add(cookies[COOKIE_NAME]);
  return candidates;
}

/**
 * Extract bearer, header, query, or cookie token from an incoming HTTP request.
 */
export function extractTokenFromRequest(req, parsedUrl) {
  return extractTokenCandidates(req, parsedUrl)[0] || '';
}

/**
 * Authenticate an incoming HTTP/WS request against any valid token candidate.
 */
export function authenticateRequest(req, parsedUrl, masterToken, { now = Date.now() } = {}) {
  if (!masterToken) {
    return { authenticated: true, kind: 'no-auth', expiresAt: null };
  }
  for (const candidate of extractTokenCandidates(req, parsedUrl)) {
    const res = verifyAuthToken(candidate, masterToken, { now });
    if (res.valid) {
      return { authenticated: true, kind: res.kind, expiresAt: res.expiresAt };
    }
  }
  return { authenticated: false, kind: null, expiresAt: null };
}

/**
 * Return non-internal IPv4 addresses on this host for external access URLs.
 */
export function getHostIpv4Addresses() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const entries of Object.values(ifaces)) {
    if (!Array.isArray(entries)) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        ips.push(info.address);
      }
    }
  }
  return ips;
}

/**
 * Write a human-readable access link file to disk containing local & external URLs and token.
 */
export function writeAccessUrlFile({ filePath, host, port, token }) {
  const ips = getHostIpv4Addresses();
  const tokenQuery = token ? `?token=${token}` : '';
  const localUrl = `http://127.0.0.1:${port}/${tokenQuery}`;
  const externalUrls =
    host === '0.0.0.0' || host === '::'
      ? ips.map((ip) => `http://${ip}:${port}/${tokenQuery}`)
      : host !== '127.0.0.1' && host !== 'localhost'
        ? [`http://${host}:${port}/${tokenQuery}`]
        : [];

  const lines = [
    '# Antigravity CLI Web Console Access Info',
    `GeneratedAt: ${new Date().toISOString()}`,
    `BindHost: ${host}`,
    `Port: ${port}`,
    `AuthEnabled: ${Boolean(token)}`,
    ...(token ? [`Token: ${token}`] : []),
    '',
    `LocalURL: ${localUrl}`,
    ...externalUrls.map((u, idx) => `ExternalURL${idx === 0 ? '' : `_${idx + 1}`}: ${u}`),
    '',
    ...(token
      ? [
          '# API Usage Example:',
          `# curl -H "Authorization: Bearer ${token}" http://127.0.0.1:${port}/api/health`,
        ]
      : []),
  ];

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that do not support chmod
  }
  return { localUrl, externalUrls, token };
}
