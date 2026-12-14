import crypto from 'node:crypto';

// Strict Content Security Policy: zero external scripts/fonts/styles/images, no inline execution.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self' ws: wss:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

export const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Pragma': 'no-cache',
});

export function applySecurityHeaders(req, res, { trustProxy = false, enableHsts = false } = {}) {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(key, value);
  }
  const forwardedProto = trustProxy ? req.headers['x-forwarded-proto'] : undefined;
  const isHttps = enableHsts || forwardedProto === 'https' || Boolean(req.socket?.encrypted);
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  }
}

/**
 * Validate Origin header on WebSocket upgrades to block Cross-Site WebSocket Hijacking (CSWSH).
 */
export function isAllowedWebSocketOrigin(req, allowedOrigins = null) {
  const origin = req.headers?.origin;
  const host = req.headers?.host;

  if (typeof origin !== 'string' || !origin) {
    return false;
  }

  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  if (Array.isArray(allowedOrigins) && allowedOrigins.length > 0) {
    return allowedOrigins.includes(parsedOrigin.origin);
  }

  if (typeof host !== 'string' || !host) {
    return false;
  }

  return parsedOrigin.host.toLowerCase() === host.toLowerCase();
}

/**
 * Ephemeral in-memory rate limiter and concurrent-connection tracker.
 * Uses a per-process random HMAC key so raw IP addresses are never stored in memory or logged.
 */
export class EphemeralIpGuard {
  constructor({
    maxConcurrentPerIp = 6,
    maxHttpPerMinute = 180,
    maxUpgradesPerMinute = 18,
    maxAbuseStrikes = 6,
    abuseWindowMs = 120_000,
    cooldownDurationMs = 30_000,
  } = {}) {
    this.secret = crypto.randomBytes(32);
    this.maxConcurrentPerIp = maxConcurrentPerIp;
    this.maxHttpPerMinute = maxHttpPerMinute;
    this.maxUpgradesPerMinute = maxUpgradesPerMinute;
    this.maxAbuseStrikes = maxAbuseStrikes;
    this.abuseWindowMs = abuseWindowMs;
    this.cooldownDurationMs = cooldownDurationMs;

    this.activeConnections = new Map(); // hash -> count
    this.httpHits = new Map(); // hash -> { count, resetAt }
    this.upgradeHits = new Map(); // hash -> { count, resetAt }
    this.abuseStrikes = new Map(); // hash -> { count, resetAt }
    this.cooldowns = new Map(); // hash -> untilTimestamp
  }

  hashIp(rawIp) {
    return crypto
      .createHmac('sha256', this.secret)
      .update(String(rawIp || 'unknown'))
      .digest('hex')
      .slice(0, 20);
  }

  allowHttpRequest(rawIp, now = Date.now()) {
    const key = this.hashIp(rawIp);
    const entry = this.httpHits.get(key);

    if (!entry || now >= entry.resetAt) {
      this.httpHits.set(key, { count: 1, resetAt: now + 60_000 });
      return true;
    }

    if (entry.count >= this.maxHttpPerMinute) {
      return false;
    }

    entry.count += 1;
    return true;
  }

  checkUpgradeAllowed(rawIp, now = Date.now()) {
    const key = this.hashIp(rawIp);

    const cooledUntil = this.cooldowns.get(key);
    if (cooledUntil && now < cooledUntil) {
      return {
        ok: false,
        reason: 'cooldown',
        retryAfterSeconds: Math.max(1, Math.ceil((cooledUntil - now) / 1000)),
      };
    }
    if (cooledUntil && now >= cooledUntil) {
      this.cooldowns.delete(key);
    }

    const upgradeEntry = this.upgradeHits.get(key);
    if (!upgradeEntry || now >= upgradeEntry.resetAt) {
      this.upgradeHits.set(key, { count: 1, resetAt: now + 60_000 });
    } else if (upgradeEntry.count >= this.maxUpgradesPerMinute) {
      this.recordAbuseStrike(key, 2, now);
      return {
        ok: false,
        reason: 'burst',
        retryAfterSeconds: Math.max(1, Math.ceil((upgradeEntry.resetAt - now) / 1000)),
      };
    } else {
      upgradeEntry.count += 1;
    }

    const current = this.activeConnections.get(key) || 0;
    if (current >= this.maxConcurrentPerIp) {
      return {
        ok: false,
        reason: 'concurrent',
        retryAfterSeconds: 5,
      };
    }

    this.activeConnections.set(key, current + 1);
    return { ok: true, ipKey: key };
  }

  acquireConnection(rawIp, now = Date.now()) {
    const result = this.checkUpgradeAllowed(rawIp, now);
    return result.ok ? result.ipKey : null;
  }

  recordAbuseStrike(ipKey, weight = 1, now = Date.now()) {
    if (!ipKey) return { cooledDown: false, strikes: 0 };
    const existing = this.abuseStrikes.get(ipKey);
    let count;
    if (!existing || now >= existing.resetAt) {
      count = weight;
      this.abuseStrikes.set(ipKey, { count, resetAt: now + this.abuseWindowMs });
    } else {
      count = existing.count + weight;
      existing.count = count;
    }

    if (count >= this.maxAbuseStrikes) {
      this.abuseStrikes.delete(ipKey);
      this.cooldowns.set(ipKey, now + this.cooldownDurationMs);
      return { cooledDown: true, strikes: count };
    }
    return { cooledDown: false, strikes: count };
  }

  releaseConnection(ipKey) {
    if (!ipKey) return;
    const current = this.activeConnections.get(ipKey) || 0;
    if (current <= 1) {
      this.activeConnections.delete(ipKey);
    } else {
      this.activeConnections.set(ipKey, current - 1);
    }
  }

  pruneExpired(now = Date.now()) {
    for (const [key, entry] of this.httpHits) {
      if (now >= entry.resetAt) this.httpHits.delete(key);
    }
    for (const [key, entry] of this.upgradeHits) {
      if (now >= entry.resetAt) this.upgradeHits.delete(key);
    }
    for (const [key, entry] of this.abuseStrikes) {
      if (now >= entry.resetAt) this.abuseStrikes.delete(key);
    }
    for (const [key, until] of this.cooldowns) {
      if (now >= until) this.cooldowns.delete(key);
    }
  }
}

/**
 * Simple per-socket token bucket limiter.
 */
export class TokenBucket {
  constructor({ capacity, refillPerSecond }) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.refillPerSecond = refillPerSecond;
    this.lastRefill = Date.now();
  }

  take(cost = 1, now = Date.now()) {
    const elapsedSeconds = Math.max(0, (now - this.lastRefill) / 1000);
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.refillPerSecond);
    this.lastRefill = now;
    if (this.tokens < cost) {
      return false;
    }
    this.tokens -= cost;
    return true;
  }
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isValidBase64OfByteLength(str, minBytes, maxBytes) {
  if (typeof str !== 'string' || str.length === 0 || str.length % 4 !== 0) {
    return null;
  }
  if (!BASE64_RE.test(str)) {
    return null;
  }
  const buf = Buffer.from(str, 'base64');
  if (buf.length < minBytes || buf.length > maxBytes) {
    return null;
  }
  return buf;
}

/**
 * Validate incoming WebSocket JSON frames strictly.
 * Returns normalized payload or null if invalid.
 */
export function validateClientFrame(rawData) {
  let msg;
  try {
    msg = JSON.parse(rawData);
  } catch {
    return null;
  }

  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return null;
  }

  switch (msg.type) {
    case 'join':
    case 'skip':
    case 'leave':
    case 'ping':
      return { type: msg.type };

    case 'typing':
      if (typeof msg.active !== 'boolean') return null;
      return { type: 'typing', active: msg.active };

    case 'key': {
      // Uncompressed ECDH P-256 public key is always 65 bytes starting with 0x04
      const pubBuf = isValidBase64OfByteLength(msg.pub, 65, 65);
      if (!pubBuf || pubBuf[0] !== 0x04) return null;
      return { type: 'key', pub: msg.pub };
    }

    case 'msg': {
      if (!Number.isSafeInteger(msg.seq) || msg.seq < 1 || msg.seq > 1_000_000) {
        return null;
      }
      // AES-GCM 96-bit IV = 12 bytes
      const ivBuf = isValidBase64OfByteLength(msg.iv, 12, 12);
      if (!ivBuf) return null;

      // Ciphertext = 1..4784 bytes plaintext envelope (1000 chars + reply snippet/JSON) + 16-byte GCM tag
      const ctBuf = isValidBase64OfByteLength(msg.ct, 17, 4800);
      if (!ctBuf) return null;

      return {
        type: 'msg',
        seq: msg.seq,
        iv: msg.iv,
        ct: msg.ct,
      };
    }

    default:
      return null;
  }
}

const LANG_TAG_RE = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/;

/**
 * Validate optional /api/translate JSON payload strictly.
 */
export function validateTranslateBody(rawBody) {
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.text !== 'string') return null;

  const text = body.text.trim();
  if (!text || text.length > 1000) return null;

  if (typeof body.targetLang !== 'string' || !LANG_TAG_RE.test(body.targetLang.trim())) {
    return null;
  }
  const targetLang = body.targetLang.trim();

  let sourceLang = 'auto';
  if (
    typeof body.sourceLang === 'string' &&
    body.sourceLang.trim() &&
    body.sourceLang.trim() !== 'auto'
  ) {
    const candidate = body.sourceLang.trim();
    if (!LANG_TAG_RE.test(candidate)) return null;
    sourceLang = candidate;
  }

  return { text, targetLang, sourceLang };
}
