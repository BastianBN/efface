import ip2country from 'ip2country';

const regionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });

const ISO_ALPHA2_RE = /^[A-Z]{2}$/;
const IGNORED_CODES = new Set(['XX', 'ZZ', 'T1', 'A1', 'A2', 'O1']);

const PROXY_COUNTRY_HEADERS = [
  'cf-ipcountry',
  'x-vercel-ip-country',
  'fly-client-country',
  'cloudfront-viewer-country',
  'x-country-code',
];

export const UNKNOWN_COUNTRY = Object.freeze({
  code: 'XX',
  name: 'Unknown location',
});

/**
 * Strip IPv4-mapped IPv6 prefix and trim brackets/zones.
 * Never store or log the returned IP.
 */
export function normalizeIp(rawIp) {
  if (typeof rawIp !== 'string') return '';
  let ip = rawIp.trim();
  if (!ip) return '';

  // Remove IPv6 zone index if present (e.g. fe80::1%lo0)
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  // Unwrap IPv4-mapped IPv6 (e.g. ::ffff:80.12.35.1)
  if (ip.toLowerCase().startsWith('::ffff:')) {
    const candidate = ip.slice(7);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(candidate)) {
      return candidate;
    }
  }
  return ip;
}

export function isLoopbackIp(rawIp) {
  const ip = normalizeIp(rawIp);
  return ip === '127.0.0.1' || ip === '::1';
}

/**
 * Validate a 2-letter ISO 3166-1 alpha-2 country code and resolve its English name.
 */
export function resolveCountryCode(rawCode) {
  if (typeof rawCode !== 'string') return null;
  const code = rawCode.trim().toUpperCase();
  if (!ISO_ALPHA2_RE.test(code) || IGNORED_CODES.has(code)) {
    return null;
  }

  try {
    const name = regionDisplayNames.of(code);
    // Intl.DisplayNames returns the code itself if unrecognized in some runtimes
    if (!name || name.toUpperCase() === code) {
      return null;
    }
    return Object.freeze({ code, name });
  } catch {
    return null;
  }
}

/**
 * Resolve a visitor's country without making external requests or retaining IP addresses.
 * Priority:
 *   1. Dev-only loopback override (?country=FR), strictly disabled in production or non-loopback.
 *   2. Trusted reverse proxy country headers (only when trustProxy=true).
 *   3. Local offline IP-to-country lookup (ip2country).
 *   4. Graceful fallback to Unknown location.
 */
export function detectCountry(req, options = {}) {
  const {
    trustProxy = false,
    allowDevOverride = false,
  } = options;

  const socketIp = normalizeIp(req.socket?.remoteAddress || '');

  // 1. Local dev/testing helper: only on loopback AND only when explicitly allowed (non-production)
  if (allowDevOverride && isLoopbackIp(socketIp) && typeof req.url === 'string') {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      const override = resolveCountryCode(parsed.searchParams.get('country'));
      if (override) return override;
    } catch {
      // Ignore malformed URLs
    }
  }

  // 2. Trusted CDN / reverse proxy headers (Cloudflare, Vercel, Fly.io, CloudFront, Nginx GeoIP2)
  if (trustProxy && req.headers) {
    for (const headerName of PROXY_COUNTRY_HEADERS) {
      const headerVal = req.headers[headerName];
      const value = Array.isArray(headerVal) ? headerVal[0] : headerVal;
      const resolved = resolveCountryCode(value);
      if (resolved) return resolved;
    }
  }

  // 3. Offline IP-to-country lookup (IP is used transiently and immediately discarded)
  let lookupIp = socketIp;
  if (trustProxy && req.headers?.['x-forwarded-for']) {
    const xff = Array.isArray(req.headers['x-forwarded-for'])
      ? req.headers['x-forwarded-for'][0]
      : req.headers['x-forwarded-for'];
    const firstHop = typeof xff === 'string' ? xff.split(',')[0] : '';
    const normalizedHop = normalizeIp(firstHop);
    if (normalizedHop) lookupIp = normalizedHop;
  }

  if (lookupIp && !isLoopbackIp(lookupIp)) {
    try {
      const code = ip2country(lookupIp);
      const resolved = resolveCountryCode(code);
      if (resolved) return resolved;
    } catch {
      // Fall through to unknown
    }
  }

  return UNKNOWN_COUNTRY;
}

/**
 * Extract the effective client IP transiently for ephemeral HMAC rate-limiting only.
 */
export function extractClientIpForHashing(req, trustProxy = false) {
  if (trustProxy && req.headers) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) {
      return normalizeIp(cfIp);
    }
    const xff = req.headers['x-forwarded-for'];
    const rawXff = Array.isArray(xff) ? xff[0] : xff;
    if (typeof rawXff === 'string' && rawXff.trim()) {
      return normalizeIp(rawXff.split(',')[0]);
    }
  }
  return normalizeIp(req.socket?.remoteAddress || 'unknown');
}
