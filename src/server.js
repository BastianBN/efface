import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

import { detectCountry, extractClientIpForHashing } from './country.js';
import { ChatMatcher } from './matcher.js';
import { MetricsCollector, createMetricsServer } from './metrics.js';
import {
  EphemeralIpGuard,
  TokenBucket,
  applySecurityHeaders,
  isAllowedWebSocketOrigin,
  validateClientFrame,
} from './security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const FLAGS_DIR = path.resolve(__dirname, '..', 'node_modules', 'country-flag-icons', '3x2');
const FLAG_ROUTE_RE = /^\/flags\/([A-Z]{2})\.svg$/;

const STATIC_ROUTES = Object.freeze({
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/privacy': { file: 'privacy.html', contentType: 'text/html; charset=utf-8' },
  '/privacy.html': { file: 'privacy.html', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/crypto.js': { file: 'crypto.js', contentType: 'application/javascript; charset=utf-8' },
  '/translator.js': { file: 'translator.js', contentType: 'application/javascript; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
  '/privacy.js': { file: 'privacy.js', contentType: 'application/javascript; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', contentType: 'image/svg+xml; charset=utf-8' },
});

function parseEnvBoolean(value, fallback = false) {
  if (typeof value !== 'string') return fallback;
  return value.toLowerCase() === 'true' || value === '1';
}

function parseAllowedOrigins(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export async function createAppServer(options = {}) {
  const isProduction = options.isProduction ?? (process.env.NODE_ENV === 'production');
  const trustProxy = options.trustProxy ?? parseEnvBoolean(process.env.TRUST_PROXY, false);
  const enableHsts = options.enableHsts ?? parseEnvBoolean(process.env.ENABLE_HSTS, false);
  const allowDevOverride = options.allowDevOverride ?? !isProduction;
  const allowedOrigins = options.allowedOrigins ?? parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
  const maxConcurrentPerIp = options.maxConcurrentPerIp ?? Number(process.env.MAX_CONNS_PER_IP || 6);
  const maxUpgradesPerMinute = options.maxUpgradesPerMinute ?? Number(process.env.MAX_UPGRADES_PER_MIN || 18);
  const maxTotalConnections = options.maxTotalConnections ?? Number(process.env.MAX_TOTAL_CONNS || 5000);
  const abuseCooldownMs = options.abuseCooldownMs ?? 30_000;
  const maxAbuseStrikes = options.maxAbuseStrikes ?? 6;
  const unjoinedTimeoutMs = options.unjoinedTimeoutMs ?? 15_000;
  const rematchCooldownMs = options.rematchCooldownMs ?? 2500;
  const heartbeatMs = options.heartbeatMs ?? 25_000;
  const enableMetricsServer = options.enableMetricsServer ?? Boolean(process.env.METRICS_PORT);

  // Preload static assets into memory once (tiny footprint, zero per-request disk I/O, no path traversal)
  const assetCache = new Map();
  for (const [route, meta] of Object.entries(STATIC_ROUTES)) {
    const filePath = path.join(PUBLIC_DIR, meta.file);
    const content = await fs.readFile(filePath);
    assetCache.set(route, { content, contentType: meta.contentType });
  }

  // Allowlist self-hosted 3:2 SVG flags from local country-flag-icons (zero external requests)
  const unknownFlagSvg = await fs.readFile(path.join(PUBLIC_DIR, 'flag-unknown.svg'));
  const availableFlags = new Set();
  const flagCache = new Map();
  try {
    const entries = await fs.readdir(FLAGS_DIR);
    for (const entry of entries) {
      if (/^[A-Z]{2}\.svg$/.test(entry)) {
        availableFlags.add(entry.slice(0, 2));
      }
    }
  } catch {
    // Fallback gracefully to unknown globe icon if flags directory is missing
  }

  let metrics;
  const matcher = new ChatMatcher({
    rematchCooldownMs,
    onMatch: () => metrics?.onMatch(),
    onChatEnded: (durationMs) => metrics?.onChatEnded(durationMs),
  });
  metrics = new MetricsCollector(() => matcher.getDetailedStats());
  metrics.startSampling();

  const metricsServer = enableMetricsServer ? await createMetricsServer(metrics) : null;
  const ipGuard = new EphemeralIpGuard({
    maxConcurrentPerIp,
    maxHttpPerMinute: 180,
    maxUpgradesPerMinute,
    maxAbuseStrikes,
    cooldownDurationMs: abuseCooldownMs,
  });

  const server = http.createServer((req, res) => {
    applySecurityHeaders(req, res, { trustProxy, enableHsts });

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    const rawIp = extractClientIpForHashing(req, trustProxy);
    if (!ipGuard.allowHttpRequest(rawIp)) {
      res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Too Many Requests');
      return;
    }

    let pathname = '/';
    try {
      const parsedUrl = new URL(req.url || '/', 'http://localhost');
      pathname = parsedUrl.pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (pathname === '/api/country') {
      const country = detectCountry(req, { trustProxy, allowDevOverride });
      const body = JSON.stringify({ code: country.code, name: country.name });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    if (pathname === '/health') {
      const body = JSON.stringify({ status: 'ok' });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    const flagMatch = FLAG_ROUTE_RE.exec(pathname);
    if (flagMatch) {
      const code = flagMatch[1];
      if (code === 'XX') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': unknownFlagSvg.length,
        });
        res.end(req.method === 'HEAD' ? undefined : unknownFlagSvg);
        return;
      }

      if (!availableFlags.has(code)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const cachedSvg = flagCache.get(code);
      if (cachedSvg) {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': cachedSvg.length,
        });
        res.end(req.method === 'HEAD' ? undefined : cachedSvg);
        return;
      }

      fs.readFile(path.join(FLAGS_DIR, `${code}.svg`))
        .then((svgBuf) => {
          flagCache.set(code, svgBuf);
          res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Content-Length': svgBuf.length,
          });
          res.end(req.method === 'HEAD' ? undefined : svgBuf);
        })
        .catch(() => {
          if (!res.headersSent) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
          }
        });
      return;
    }

    const asset = assetCache.get(pathname);
    if (!asset) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': asset.contentType,
      'Content-Length': asset.content.length,
    });
    res.end(req.method === 'HEAD' ? undefined : asset.content);
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;

  // Defensively handle malformed HTTP sockets so broken pipes never destabilize the process
  server.on('clientError', (err, socket) => {
    if (err.code === 'ECONNRESET' || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 7680,
    perMessageDeflate: false, // Prevents BREACH/CRIME compression side-channels & CPU amplification
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!isAllowedWebSocketOrigin(req, allowedOrigins)) {
      metrics.onBlockedOrigin();
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (wss.clients.size >= maxTotalConnections) {
      metrics.onBlockedUpgrade();
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawIp = extractClientIpForHashing(req, trustProxy);
    const upgradeCheck = ipGuard.checkUpgradeAllowed(rawIp);
    if (!upgradeCheck.ok) {
      metrics.onBlockedUpgrade();
      const retryAfter = upgradeCheck.retryAfterSeconds || 10;
      socket.write(
        `HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${retryAfter}\r\nConnection: close\r\n\r\n`
      );
      socket.destroy();
      return;
    }
    const ipKey = upgradeCheck.ipKey;

    // Resolve country strictly once at upgrade; raw IP is discarded immediately after this scope.
    const country = detectCountry(req, { trustProxy, allowDevOverride });

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, { country, ipKey });
    });
  });

  wss.on('connection', (ws, meta) => {
    let cleanedUp = false;
    let isAlive = true;
    let hasJoined = false;
    let invalidFrames = 0;
    let msgLimitHits = 0;
    let msgCooldownUntil = 0;
    let actionLimitHits = 0;

    const msgBucket = new TokenBucket({ capacity: 8, refillPerSecond: 1.8 });
    const actionBucket = new TokenBucket({ capacity: 4, refillPerSecond: 0.6 });
    const typingBucket = new TokenBucket({ capacity: 2, refillPerSecond: 1 });
    const pingBucket = new TokenBucket({ capacity: 3, refillPerSecond: 0.25 });

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(unjoinedTimer);
      matcher.unregister(clientId);
      ipGuard.releaseConnection(meta.ipKey);
    };

    const safeSend = (payload) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify(payload), (err) => {
          if (err) {
            cleanup();
            ws.terminate();
          }
        });
      } catch {
        cleanup();
        ws.terminate();
      }
    };

    const clientId = matcher.register(meta.country, safeSend);
    metrics.onConnect();

    // Close bot connections that open /ws and squat without ever joining
    const unjoinedTimer = setTimeout(() => {
      if (!hasJoined && !cleanedUp) {
        ipGuard.recordAbuseStrike(meta.ipKey, 1);
        metrics.onBotDisconnect();
        ws.close(1008, 'Join timeout');
      }
    }, unjoinedTimeoutMs);
    if (typeof unjoinedTimer.unref === 'function') unjoinedTimer.unref();

    ws._isAlive = () => isAlive;
    ws._markPendingPing = () => {
      isAlive = false;
    };

    ws.on('pong', () => {
      isAlive = true;
    });

    safeSend({
      type: 'hello',
      country: meta.country,
    });

    ws.on('message', (data, isBinary) => {
      // Strictly text-only JSON frames; binary frames are rejected immediately.
      if (isBinary) {
        ipGuard.recordAbuseStrike(meta.ipKey, 2);
        metrics.onBotDisconnect();
        ws.close(1003, 'Text frames only');
        return;
      }

      isAlive = true;
      const frame = validateClientFrame(data.toString('utf8'));
      if (!frame) {
        invalidFrames += 1;
        if (invalidFrames >= 5) {
          ipGuard.recordAbuseStrike(meta.ipKey, 2);
          metrics.onBotDisconnect();
          ws.close(1008, 'Invalid protocol frames');
        }
        return;
      }

      const now = Date.now();

      switch (frame.type) {
        case 'ping':
          if (!pingBucket.take(1, now)) return;
          safeSend({ type: 'pong' });
          break;

        case 'join':
          hasJoined = true;
          clearTimeout(unjoinedTimer);
          if (!actionBucket.take(1, now)) {
            actionLimitHits += 1;
            metrics.onRateLimited('action');
            safeSend({ type: 'rate_limited', scope: 'action', retryAfterMs: 2500 });
            if (actionLimitHits >= 6) {
              ipGuard.recordAbuseStrike(meta.ipKey, 2, now);
              metrics.onBotDisconnect();
              ws.close(1008, 'Action rate limit exceeded');
            }
            return;
          }
          matcher.join(clientId, now);
          break;

        case 'skip':
          hasJoined = true;
          clearTimeout(unjoinedTimer);
          if (!actionBucket.take(1, now)) {
            actionLimitHits += 1;
            metrics.onRateLimited('action');
            safeSend({ type: 'rate_limited', scope: 'action', retryAfterMs: 2500 });
            if (actionLimitHits >= 6) {
              ipGuard.recordAbuseStrike(meta.ipKey, 2, now);
              metrics.onBotDisconnect();
              ws.close(1008, 'Action rate limit exceeded');
            }
            return;
          }
          metrics.onSkip();
          matcher.skip(clientId, now);
          break;

        case 'leave':
          metrics.onLeave();
          matcher.leave(clientId, now);
          break;

        case 'key':
          matcher.relayKey(clientId, frame.pub);
          break;

        case 'msg':
          if (now < msgCooldownUntil) {
            msgLimitHits += 1;
            metrics.onRateLimited('msg');
            safeSend({
              type: 'rate_limited',
              scope: 'msg',
              retryAfterMs: Math.max(500, msgCooldownUntil - now),
            });
            if (msgLimitHits >= 8) {
              ipGuard.recordAbuseStrike(meta.ipKey, 3, now);
              metrics.onBotDisconnect();
              ws.close(1008, 'Message spam detected');
            }
            return;
          }
          if (!msgBucket.take(1, now)) {
            msgLimitHits += 1;
            metrics.onRateLimited('msg');
            if (msgLimitHits >= 3) {
              msgCooldownUntil = now + 4000;
              ipGuard.recordAbuseStrike(meta.ipKey, 1, now);
            }
            safeSend({
              type: 'rate_limited',
              scope: 'msg',
              retryAfterMs: msgLimitHits >= 3 ? 4000 : 1500,
            });
            if (msgLimitHits >= 8) {
              ipGuard.recordAbuseStrike(meta.ipKey, 3, now);
              metrics.onBotDisconnect();
              ws.close(1008, 'Message rate limit exceeded');
            }
            return;
          }
          msgLimitHits = Math.max(0, msgLimitHits - 1);
          if (matcher.relayMessage(clientId, frame)) {
            metrics.onMessageRelayed();
          }
          break;

        case 'typing':
          if (!typingBucket.take(1, now)) return;
          matcher.relayTyping(clientId, frame.active);
          break;
      }
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const heartbeatInterval = setInterval(() => {
    ipGuard.pruneExpired();
    for (const ws of wss.clients) {
      if (typeof ws._isAlive === 'function' && !ws._isAlive()) {
        ws.terminate();
        continue;
      }
      if (typeof ws._markPendingPing === 'function') {
        ws._markPendingPing();
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }
    }
  }, heartbeatMs);
  if (typeof heartbeatInterval.unref === 'function') {
    heartbeatInterval.unref();
  }

  async function close() {
    clearInterval(heartbeatInterval);
    metrics.stop();
    matcher.dispose();
    for (const ws of wss.clients) {
      ws.terminate();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    if (metricsServer && metricsServer.listening) {
      await new Promise((resolve) => metricsServer.close(resolve));
    }
  }

  return { server, wss, matcher, metrics, metricsServer, close };
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  const metricsPort = process.env.METRICS_PORT ? Number(process.env.METRICS_PORT) : null;
  const metricsHost = process.env.METRICS_HOST || '127.0.0.1';

  const app = await createAppServer({ enableMetricsServer: Boolean(metricsPort) });

  app.server.listen(port, host, () => {
    console.log(`Efface listening on http://${host}:${port} (ephemeral zero-persistence mode)`);
  });

  if (app.metricsServer && metricsPort) {
    app.metricsServer.listen(metricsPort, metricsHost, () => {
      console.log(`Efface internal metrics on http://${metricsHost}:${metricsPort} (private loopback/tunnel only)`);
    });
  }

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
