import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ADMIN_DIR = path.resolve(__dirname, 'admin');

const MAX_FINE_POINTS = 90; // 15 minutes at 10s resolution
const MAX_COARSE_POINTS = 1440; // 24 hours at 60s resolution

const METRICS_HEADERS = Object.freeze({
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
});

/**
 * Strictly anonymous, RAM-only aggregate metrics collector.
 * Never records IP addresses, session IDs, or chat contents, and writes zero files to disk.
 */
export class MetricsCollector {
  constructor(getLiveStatsFn) {
    this.getLiveStats = getLiveStatsFn;
    this.startedAt = Date.now();

    this.peakConnected = 0;
    this.peakActiveRooms = 0;

    this.counters = {
      totalConnections: 0,
      totalMatches: 0,
      totalSkips: 0,
      totalLeaves: 0,
      totalMessagesRelayed: 0,
      completedChats: 0,
      totalChatDurationMs: 0,
      blockedOrigins: 0,
      blockedUpgradesBurst: 0,
      rateLimitedMsgs: 0,
      rateLimitedActions: 0,
      botDisconnects: 0,
    };

    // Per-bucket deltas for charts
    this.fineDelta = { matches: 0, skips: 0, blocks: 0 };
    this.coarseDelta = { matches: 0, skips: 0, blocks: 0 };
    this.fineHistory = [];
    this.coarseHistory = [];

    this.fineTimer = null;
    this.coarseTimer = null;
  }

  startSampling({ fineIntervalMs = 10_000, coarseIntervalMs = 60_000 } = {}) {
    this.#recordPoint(this.fineHistory, MAX_FINE_POINTS, this.fineDelta);
    this.#recordPoint(this.coarseHistory, MAX_COARSE_POINTS, this.coarseDelta);

    this.fineTimer = setInterval(() => {
      this.#recordPoint(this.fineHistory, MAX_FINE_POINTS, this.fineDelta);
    }, fineIntervalMs);
    if (typeof this.fineTimer.unref === 'function') this.fineTimer.unref();

    this.coarseTimer = setInterval(() => {
      this.#recordPoint(this.coarseHistory, MAX_COARSE_POINTS, this.coarseDelta);
    }, coarseIntervalMs);
    if (typeof this.coarseTimer.unref === 'function') this.coarseTimer.unref();
  }

  stop() {
    if (this.fineTimer) clearInterval(this.fineTimer);
    if (this.coarseTimer) clearInterval(this.coarseTimer);
    this.fineTimer = null;
    this.coarseTimer = null;
  }

  onConnect() {
    this.counters.totalConnections += 1;
    this.#refreshPeaks();
  }

  onMatch() {
    this.counters.totalMatches += 1;
    this.fineDelta.matches += 1;
    this.coarseDelta.matches += 1;
    this.#refreshPeaks();
  }

  onSkip() {
    this.counters.totalSkips += 1;
    this.fineDelta.skips += 1;
    this.coarseDelta.skips += 1;
  }

  onLeave() {
    this.counters.totalLeaves += 1;
  }

  onChatEnded(durationMs) {
    if (typeof durationMs === 'number' && durationMs >= 0 && Number.isFinite(durationMs)) {
      this.counters.completedChats += 1;
      this.counters.totalChatDurationMs += durationMs;
    }
  }

  onMessageRelayed() {
    this.counters.totalMessagesRelayed += 1;
  }

  onBlockedOrigin() {
    this.counters.blockedOrigins += 1;
    this.fineDelta.blocks += 1;
    this.coarseDelta.blocks += 1;
  }

  onBlockedUpgrade() {
    this.counters.blockedUpgradesBurst += 1;
    this.fineDelta.blocks += 1;
    this.coarseDelta.blocks += 1;
  }

  onRateLimited(scope) {
    if (scope === 'msg') this.counters.rateLimitedMsgs += 1;
    else this.counters.rateLimitedActions += 1;
  }

  onBotDisconnect() {
    this.counters.botDisconnects += 1;
    this.fineDelta.blocks += 1;
    this.coarseDelta.blocks += 1;
  }

  snapshot() {
    const live = this.getLiveStats();
    if (live.connected > this.peakConnected) this.peakConnected = live.connected;
    if (live.activeRooms > this.peakActiveRooms) this.peakActiveRooms = live.activeRooms;

    const mem = process.memoryUsage();
    const avgChatDurationSec =
      this.counters.completedChats > 0
        ? Math.round(this.counters.totalChatDurationMs / this.counters.completedChats / 1000)
        : 0;

    return {
      now: Date.now(),
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      live: {
        connected: live.connected,
        waiting: live.waiting,
        chatting: live.chatting,
        activeRooms: live.activeRooms,
        idle: live.idle,
        countries: live.countries,
      },
      peaks: {
        connected: this.peakConnected,
        activeRooms: this.peakActiveRooms,
      },
      totals: {
        connections: this.counters.totalConnections,
        matches: this.counters.totalMatches,
        skips: this.counters.totalSkips,
        leaves: this.counters.totalLeaves,
        messagesRelayed: this.counters.totalMessagesRelayed,
        completedChats: this.counters.completedChats,
        avgChatDurationSec,
      },
      security: {
        blockedOrigins: this.counters.blockedOrigins,
        blockedUpgradesBurst: this.counters.blockedUpgradesBurst,
        rateLimitedMsgs: this.counters.rateLimitedMsgs,
        rateLimitedActions: this.counters.rateLimitedActions,
        botDisconnects: this.counters.botDisconnects,
      },
      process: {
        rssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        nodeVersion: process.version,
      },
      history: {
        fine: this.fineHistory,
        coarse: this.coarseHistory,
      },
    };
  }

  #refreshPeaks() {
    const live = this.getLiveStats();
    if (live.connected > this.peakConnected) this.peakConnected = live.connected;
    if (live.activeRooms > this.peakActiveRooms) this.peakActiveRooms = live.activeRooms;
  }

  #recordPoint(series, maxLen, delta) {
    const live = this.getLiveStats();
    if (live.connected > this.peakConnected) this.peakConnected = live.connected;
    if (live.activeRooms > this.peakActiveRooms) this.peakActiveRooms = live.activeRooms;

    series.push({
      ts: Date.now(),
      connected: live.connected,
      activeRooms: live.activeRooms,
      waiting: live.waiting,
      matches: delta.matches,
      skips: delta.skips,
      blocks: delta.blocks,
    });
    delta.matches = 0;
    delta.skips = 0;
    delta.blocks = 0;

    if (series.length > maxLen) {
      series.splice(0, series.length - maxLen);
    }
  }
}

/**
 * Private internal HTTP server for admin metrics (intended for loopback / SSH tunnel only).
 */
export async function createMetricsServer(collector) {
  const [htmlBuf, cssBuf, jsBuf] = await Promise.all([
    fs.readFile(path.join(ADMIN_DIR, 'metrics.html')),
    fs.readFile(path.join(ADMIN_DIR, 'metrics.css')),
    fs.readFile(path.join(ADMIN_DIR, 'metrics.js')),
  ]);

  const staticMap = new Map([
    ['/', { buf: htmlBuf, type: 'text/html; charset=utf-8' }],
    ['/metrics.css', { buf: cssBuf, type: 'text/css; charset=utf-8' }],
    ['/metrics.js', { buf: jsBuf, type: 'application/javascript; charset=utf-8' }],
  ]);

  const server = http.createServer((req, res) => {
    for (const [k, v] of Object.entries(METRICS_HEADERS)) {
      res.setHeader(k, v);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (pathname === '/api/metrics') {
      const body = JSON.stringify(collector.snapshot());
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    const asset = staticMap.get(pathname);
    if (!asset) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': asset.type,
      'Content-Length': asset.buf.length,
    });
    res.end(req.method === 'HEAD' ? undefined : asset.buf);
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.on('clientError', (err, socket) => {
    if (err.code === 'ECONNRESET' || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  return server;
}
