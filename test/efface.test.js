import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

import { detectCountry, normalizeIp, resolveCountryCode, UNKNOWN_COUNTRY } from '../src/country.js';
import { ChatMatcher } from '../src/matcher.js';
import {
  EphemeralIpGuard,
  isAllowedWebSocketOrigin,
  validateClientFrame,
} from '../src/security.js';
import { createAppServer } from '../src/server.js';
import { EphemeralChatCrypto } from '../public/crypto.js';
import { getLanguageForCountry } from '../public/translator.js';

function createWsClient(url, origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, origin ? { headers: { Origin: origin } } : undefined);
    const inbox = [];
    const waiters = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8'));
      if (waiters.length > 0) {
        const next = waiters.shift();
        next.resolve(parsed);
      } else {
        inbox.push(parsed);
      }
    });

    const nextMessage = (timeoutMs = 3000) => {
      if (inbox.length > 0) {
        return Promise.resolve(inbox.shift());
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
          if (idx !== -1) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        const wrappedResolve = (val) => {
          clearTimeout(timer);
          res(val);
        };
        waiters.push({ resolve: wrappedResolve });
      });
    };

    const send = (obj) => ws.send(JSON.stringify(obj));

    ws.once('open', () => resolve({ ws, nextMessage, send }));
    ws.once('error', reject);
  });
}

describe('country detection', () => {
  it('unwraps IPv4-mapped IPv6 addresses and detects countries offline', () => {
    assert.equal(normalizeIp('::ffff:80.12.35.1'), '80.12.35.1');

    const fr = detectCountry({
      socket: { remoteAddress: '::ffff:80.12.35.1' },
      headers: {},
      url: '/ws',
    });
    assert.equal(fr.code, 'FR');
    assert.equal(fr.name, 'France');

    const jp = detectCountry({
      socket: { remoteAddress: '210.130.0.1' },
      headers: {},
      url: '/ws',
    });
    assert.equal(jp.code, 'JP');
    assert.equal(jp.name, 'Japan');
  });

  it('ignores spoofed proxy headers when trustProxy is false, honors them when true', () => {
    const req = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'cf-ipcountry': 'DE' },
      url: '/ws',
    };
    assert.deepEqual(detectCountry(req, { trustProxy: false }), UNKNOWN_COUNTRY);

    const trusted = detectCountry(req, { trustProxy: true });
    assert.equal(trusted.code, 'DE');
    assert.equal(trusted.name, 'Germany');
  });

  it('allows ?country= override strictly on loopback when allowDevOverride is true', () => {
    const loopbackReq = {
      socket: { remoteAddress: '::1' },
      headers: {},
      url: '/ws?country=br',
    };
    assert.equal(detectCountry(loopbackReq, { allowDevOverride: true }).code, 'BR');
    assert.deepEqual(detectCountry(loopbackReq, { allowDevOverride: false }), UNKNOWN_COUNTRY);

    const publicReq = {
      socket: { remoteAddress: '80.12.35.1' },
      headers: {},
      url: '/ws?country=jp',
    };
    // Even if allowDevOverride is true, non-loopback ignores query override
    assert.equal(detectCountry(publicReq, { allowDevOverride: true }).code, 'FR');
  });

  it('rejects invalid and reserved country codes', () => {
    assert.equal(resolveCountryCode('XX'), null);
    assert.equal(resolveCountryCode('ZZ'), null);
    assert.equal(resolveCountryCode('T1'), null);
    assert.equal(resolveCountryCode('12'), null);
    assert.equal(resolveCountryCode('FRANCE'), null);
  });
});

describe('security validators and guards', () => {
  it('blocks cross-site WebSocket origins (CSWSH)', () => {
    assert.equal(
      isAllowedWebSocketOrigin({ headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } }),
      true
    );
    assert.equal(
      isAllowedWebSocketOrigin({ headers: { host: 'localhost:3000', origin: 'https://evil.example' } }),
      false
    );
    assert.equal(
      isAllowedWebSocketOrigin({ headers: { host: 'localhost:3000' } }),
      false
    );
    assert.equal(
      isAllowedWebSocketOrigin({ headers: { host: 'localhost:3000', origin: 'javascript:alert(1)' } }),
      false
    );
  });

  it('enforces per-IP connection caps without storing raw IPs', () => {
    const guard = new EphemeralIpGuard({ maxConcurrentPerIp: 2 });
    const k1 = guard.acquireConnection('203.0.113.10');
    const k2 = guard.acquireConnection('203.0.113.10');
    const k3 = guard.acquireConnection('203.0.113.10');

    assert.ok(k1);
    assert.ok(k2);
    assert.equal(k3, null);
    // Verify raw IP does not appear as a map key
    for (const storedKey of guard.activeConnections.keys()) {
      assert.ok(!storedKey.includes('203.0.113.10'));
    }

    guard.releaseConnection(k1);
    assert.ok(guard.acquireConnection('203.0.113.10'));
  });

  it('throttles WebSocket upgrade bursts and enforces temporary cooldown on abuse strikes', () => {
    const guard = new EphemeralIpGuard({
      maxConcurrentPerIp: 10,
      maxUpgradesPerMinute: 3,
      maxAbuseStrikes: 4,
      cooldownDurationMs: 10_000,
    });

    const t0 = 100_000;
    const u1 = guard.checkUpgradeAllowed('198.51.100.7', t0);
    const u2 = guard.checkUpgradeAllowed('198.51.100.7', t0 + 10);
    const u3 = guard.checkUpgradeAllowed('198.51.100.7', t0 + 20);
    assert.equal(u1.ok, true);
    assert.equal(u2.ok, true);
    assert.equal(u3.ok, true);

    // 4th upgrade in same minute triggers burst rejection
    const u4 = guard.checkUpgradeAllowed('198.51.100.7', t0 + 30);
    assert.equal(u4.ok, false);
    assert.equal(u4.reason, 'burst');

    // Another strike puts ephemeral IP hash into temporary cooldown
    const strikeRes = guard.recordAbuseStrike(u1.ipKey, 2, t0 + 40);
    assert.equal(strikeRes.cooledDown, true);

    const duringCooldown = guard.checkUpgradeAllowed('198.51.100.7', t0 + 5000);
    assert.equal(duringCooldown.ok, false);
    assert.equal(duringCooldown.reason, 'cooldown');

    // After cooldown & burst window expire, connections work again cleanly
    guard.pruneExpired(t0 + 70_000);
    const afterExpiry = guard.checkUpgradeAllowed('198.51.100.7', t0 + 70_000);
    assert.equal(afterExpiry.ok, true);
  });

  it('strictly validates incoming client WebSocket frames', () => {
    assert.deepEqual(validateClientFrame('{"type":"join"}'), { type: 'join' });
    assert.deepEqual(validateClientFrame('{"type":"ping"}'), { type: 'ping' });
    assert.deepEqual(validateClientFrame('{"type":"typing","active":true}'), {
      type: 'typing',
      active: true,
    });

    assert.equal(validateClientFrame('not json'), null);
    assert.equal(validateClientFrame('{"type":"eval"}'), null);
    assert.equal(validateClientFrame('{"type":"typing","active":"yes"}'), null);
    // Invalid P-256 key (wrong prefix byte)
    const badPub = Buffer.alloc(65, 0x02).toString('base64');
    assert.equal(validateClientFrame(JSON.stringify({ type: 'key', pub: badPub })), null);
    // Valid P-256 uncompressed key shape
    const goodPubBuf = Buffer.alloc(65, 0x11);
    goodPubBuf[0] = 0x04;
    assert.ok(validateClientFrame(JSON.stringify({ type: 'key', pub: goodPubBuf.toString('base64') })));
    // Invalid seq / IV length / huge ciphertext
    const goodIv = Buffer.alloc(12, 1).toString('base64');
    const badIv = Buffer.alloc(8, 1).toString('base64');
    const goodCt = Buffer.alloc(32, 2).toString('base64');
    assert.equal(validateClientFrame(JSON.stringify({ type: 'msg', seq: 0, iv: goodIv, ct: goodCt })), null);
    assert.equal(validateClientFrame(JSON.stringify({ type: 'msg', seq: 1, iv: badIv, ct: goodCt })), null);
    assert.ok(validateClientFrame(JSON.stringify({ type: 'msg', seq: 1, iv: goodIv, ct: goodCt })));
  });

  it('maps country flags to target languages for on-device translation', () => {
    assert.equal(getLanguageForCountry('FR').code, 'fr');
    assert.equal(getLanguageForCountry('JP').code, 'ja');
    assert.equal(getLanguageForCountry('BR').code, 'pt');
    assert.equal(getLanguageForCountry('US').code, 'en');
  });
});

describe('ephemeral browser E2EE crypto', () => {
  it('completes ECDH+HKDF+AES-GCM handshake, blocks replay, reflection, and tampering', async () => {
    const saltBase64 = Buffer.alloc(16, 7).toString('base64');
    const alice = new EphemeralChatCrypto();
    const bob = new EphemeralChatCrypto();

    const [alicePub, bobPub] = await Promise.all([
      alice.beginSession({ role: 'a', saltBase64 }),
      bob.beginSession({ role: 'b', saltBase64 }),
    ]);

    await Promise.all([
      alice.completeHandshake(bobPub),
      bob.completeHandshake(alicePub),
    ]);

    const enc1 = await alice.encryptText('Bonjour from France! \n<script>alert(1)</script>');
    const dec1 = await bob.decryptText(enc1);
    assert.equal(dec1, 'Bonjour from France! \n<script>alert(1)</script>');

    // Replay attack rejected
    await assert.rejects(() => bob.decryptText(enc1));

    // Reflection attack rejected (role mismatch in AAD)
    await assert.rejects(() => alice.decryptText(enc1));

    // Tampered ciphertext rejected
    const tampered = { ...enc1, seq: 2 };
    await assert.rejects(() => bob.decryptText(tampered));

    // Reverse direction works cleanly
    const encReply = await bob.encryptText('こんにちは from Japan!');
    const decReply = await alice.decryptText(encReply);
    assert.equal(decReply, 'こんにちは from Japan!');

    // Destroy wipes session keys
    alice.destroy();
    assert.equal(alice.isReady(), false);
    await assert.rejects(() => alice.encryptText('after destroy'));
  });
});

describe('chat matcher', () => {
  it('pairs strangers, avoids immediate rematch when a 3rd stranger waits, and cleans up on skip', () => {
    const matcher = new ChatMatcher({ rematchCooldownMs: 5000 });
    const logs = { a: [], b: [], c: [] };

    const idA = matcher.register({ code: 'FR', name: 'France' }, (m) => logs.a.push(m));
    const idB = matcher.register({ code: 'JP', name: 'Japan' }, (m) => logs.b.push(m));
    const idC = matcher.register({ code: 'BR', name: 'Brazil' }, (m) => logs.c.push(m));

    matcher.join(idA, 1000);
    matcher.join(idB, 1001);

    const matchA = logs.a.find((m) => m.type === 'matched');
    const matchB = logs.b.find((m) => m.type === 'matched');
    assert.equal(matchA.peerCountry.code, 'JP');
    assert.equal(matchB.peerCountry.code, 'FR');

    // Third stranger enters waiting queue
    matcher.join(idC, 1002);

    // A skips B -> B gets partner_left, A immediately pairs with C (Brazil)
    matcher.skip(idA, 1003);
    assert.ok(logs.b.some((m) => m.type === 'partner_left'));

    const secondMatchA = logs.a.filter((m) => m.type === 'matched')[1];
    assert.equal(secondMatchA.peerCountry.code, 'BR');

    matcher.dispose();
  });
});

describe('HTTP & WebSocket integration', () => {
  it('enforces security headers, blocks traversal/CSWSH/binary frames, and relays E2EE chat + skip', async () => {
    const app = await createAppServer({
      isProduction: false,
      allowDevOverride: true,
      rematchCooldownMs: 200,
    });

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    try {
      // 1. Security headers & static serving
      const homeRes = await fetch(`${baseUrl}/`);
      assert.equal(homeRes.status, 200);
      assert.equal(homeRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(homeRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(homeRes.headers.get('referrer-policy'), 'no-referrer');
      assert.ok(homeRes.headers.get('content-security-policy').includes("default-src 'none'"));
      assert.ok(homeRes.headers.get('cache-control').includes('no-store'));

      const privacyRes = await fetch(`${baseUrl}/privacy`);
      assert.equal(privacyRes.status, 200);
      assert.ok(privacyRes.headers.get('content-security-policy').includes("default-src 'none'"));
      assert.ok(privacyRes.headers.get('cache-control').includes('no-store'));
      const privacyHtml = await privacyRes.text();
      assert.ok(privacyHtml.includes('How your data is used'));
      assert.ok(privacyHtml.includes('HMAC-SHA256'));
      assert.ok(privacyHtml.includes('100% on-device message translation'));

      const privacyJsRes = await fetch(`${baseUrl}/privacy.js`);
      assert.equal(privacyJsRes.status, 200);

      // 2. Path traversal blocked & non-GET methods blocked
      const travRes = await fetch(`${baseUrl}/../package.json`);
      assert.equal(travRes.status, 404);
      const postRes = await fetch(`${baseUrl}/`, { method: 'POST' });
      assert.equal(postRes.status, 405);

      // 3. Country endpoint & self-hosted SVG flags (no-store, zero external CDN)
      const countryRes = await fetch(`${baseUrl}/api/country?country=FR`);
      assert.equal(countryRes.status, 200);
      assert.deepEqual(await countryRes.json(), {
        code: 'FR',
        name: 'France',
      });

      // Server accepts strictly GET/HEAD only (no external/server translate endpoint)
      const postTranslate = await fetch(`${baseUrl}/api/translate`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello', targetLang: 'fr' }),
      });
      assert.equal(postTranslate.status, 405);

      const frFlag = await fetch(`${baseUrl}/flags/FR.svg`);
      assert.equal(frFlag.status, 200);
      assert.ok(frFlag.headers.get('content-type').includes('image/svg+xml'));
      assert.ok(frFlag.headers.get('cache-control').includes('no-store'));
      assert.ok((await frFlag.text()).includes('<svg'));

      const xxFlag = await fetch(`${baseUrl}/flags/XX.svg`);
      assert.equal(xxFlag.status, 200);
      assert.ok((await xxFlag.text()).includes('<svg'));

      const badFlag = await fetch(`${baseUrl}/flags/ZZ.svg`);
      assert.equal(badFlag.status, 404);
      const lowerFlag = await fetch(`${baseUrl}/flags/fr.svg`);
      assert.equal(lowerFlag.status, 404);

      // 4. CSWSH cross-origin upgrade rejected with 403
      await assert.rejects(
        () => createWsClient(`${wsBase}/ws`, 'https://attacker.example'),
        /403/
      );

      // 5. Binary frame rejected with 1003
      const binClient = await createWsClient(`${wsBase}/ws`, baseUrl);
      await binClient.nextMessage(); // hello
      const binCloseCode = await new Promise((resolve) => {
        binClient.ws.once('close', (code) => resolve(code));
        binClient.ws.send(Buffer.from([1, 2, 3, 4]));
      });
      assert.equal(binCloseCode, 1003);

      // 6. Full E2EE chat between Stranger A (FR) and Stranger B (JP), then Skip to Stranger C (CA)
      const clientA = await createWsClient(`${wsBase}/ws?country=FR`, baseUrl);
      const clientB = await createWsClient(`${wsBase}/ws?country=JP`, baseUrl);

      const helloA = await clientA.nextMessage();
      const helloB = await clientB.nextMessage();
      assert.equal(helloA.country.code, 'FR');
      assert.equal(helloB.country.code, 'JP');

      clientA.send({ type: 'join' });
      assert.equal((await clientA.nextMessage()).type, 'waiting');

      clientB.send({ type: 'join' });
      assert.equal((await clientB.nextMessage()).type, 'waiting');

      const matchedA = await clientA.nextMessage();
      const matchedB = await clientB.nextMessage();
      assert.equal(matchedA.type, 'matched');
      assert.equal(matchedA.peerCountry.code, 'JP');
      assert.equal(matchedB.type, 'matched');
      assert.equal(matchedB.peerCountry.code, 'FR');

      // Perform browser-identical ECDH + HKDF + AES-GCM exchange over server relay
      const cryptoA = new EphemeralChatCrypto();
      const cryptoB = new EphemeralChatCrypto();

      const pubA = await cryptoA.beginSession({ role: matchedA.role, saltBase64: matchedA.salt });
      const pubB = await cryptoB.beginSession({ role: matchedB.role, saltBase64: matchedB.salt });

      clientA.send({ type: 'key', pub: pubA });
      clientB.send({ type: 'key', pub: pubB });

      const peerKeyForA = await clientA.nextMessage();
      const peerKeyForB = await clientB.nextMessage();
      assert.equal(peerKeyForA.type, 'key');
      assert.equal(peerKeyForB.type, 'key');

      await cryptoA.completeHandshake(peerKeyForA.pub);
      await cryptoB.completeHandshake(peerKeyForB.pub);

      const secretText = 'Hello stranger, this server cannot read this!';
      const encFrame = await cryptoA.encryptText(secretText);
      // Confirm ciphertext never contains plaintext
      assert.ok(!encFrame.ct.includes('Hello'));
      clientA.send({ type: 'msg', ...encFrame });

      const relayedToB = await clientB.nextMessage();
      assert.equal(relayedToB.type, 'msg');
      assert.equal(await cryptoB.decryptText(relayedToB), secretText);

      // Stranger C (Canada) joins queue, A skips B -> B notified, A pairs with C
      const clientC = await createWsClient(`${wsBase}/ws?country=CA`, baseUrl);
      await clientC.nextMessage(); // hello
      clientC.send({ type: 'join' });
      assert.equal((await clientC.nextMessage()).type, 'waiting');

      clientA.send({ type: 'skip' });
      assert.equal((await clientB.nextMessage()).type, 'partner_left');
      // Skipping does NOT drop partner B's WebSocket connection
      assert.equal(clientB.ws.readyState, WebSocket.OPEN);
      clientB.send({ type: 'ping' });
      assert.equal((await clientB.nextMessage()).type, 'pong');

      assert.equal((await clientA.nextMessage()).type, 'waiting');

      const matchedAC = await clientA.nextMessage();
      const matchedCA = await clientC.nextMessage();
      assert.equal(matchedAC.type, 'matched');
      assert.equal(matchedAC.peerCountry.code, 'CA');
      assert.equal(matchedCA.type, 'matched');
      assert.equal(matchedCA.peerCountry.code, 'FR');

      clientA.ws.close();
      clientB.ws.close();
      clientC.ws.close();
    } finally {
      await app.close();
    }
  });

  it('disconnects unjoined bot squatters, rejects upgrade bursts with 429, and throttles message floods', async () => {
    const app = await createAppServer({
      isProduction: false,
      allowDevOverride: true,
      maxUpgradesPerMinute: 6,
      unjoinedTimeoutMs: 120,
      abuseCooldownMs: 5000,
    });

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    try {
      // 1. Unjoined squatter closed automatically with 1008
      const squatter = await createWsClient(`${wsBase}/ws`, baseUrl);
      await squatter.nextMessage(); // hello
      const closeCode = await new Promise((resolve) => {
        squatter.ws.once('close', (code) => resolve(code));
      });
      assert.equal(closeCode, 1008);

      // 2. Message spam flood triggers rate_limited and eventually closes with 1008
      const sender = await createWsClient(`${wsBase}/ws?country=FR`, baseUrl);
      const receiver = await createWsClient(`${wsBase}/ws?country=DE`, baseUrl);
      await sender.nextMessage(); // hello
      await receiver.nextMessage(); // hello

      sender.send({ type: 'join' });
      await sender.nextMessage(); // waiting
      receiver.send({ type: 'join' });
      await receiver.nextMessage(); // waiting
      await sender.nextMessage(); // matched
      await receiver.nextMessage(); // matched

      const iv = Buffer.alloc(12, 1).toString('base64');
      const ct = Buffer.alloc(32, 2).toString('base64');

      let sawRateLimit = false;
      const spamClosePromise = new Promise((resolve) => {
        sender.ws.once('close', (code) => resolve(code));
      });

      sender.ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8'));
        if (parsed.type === 'rate_limited') sawRateLimit = true;
      });

      for (let seq = 1; seq <= 20; seq += 1) {
        if (sender.ws.readyState === WebSocket.OPEN) {
          sender.send({ type: 'msg', seq, iv, ct });
        }
      }

      const spamCloseCode = await spamClosePromise;
      assert.equal(sawRateLimit, true);
      assert.equal(spamCloseCode, 1008);
      // Receiver stays connected cleanly with partner_left
      let foundPartnerLeft = false;
      for (let i = 0; i < 16; i += 1) {
        const ev = await receiver.nextMessage();
        if (ev.type === 'partner_left') {
          foundPartnerLeft = true;
          break;
        }
      }
      assert.equal(foundPartnerLeft, true);
      assert.equal(receiver.ws.readyState, WebSocket.OPEN);
      receiver.ws.close();

      // 3. Upgrade burst above limit rejected with 429
      const extras = [];
      let saw429 = false;
      for (let i = 0; i < 6; i += 1) {
        try {
          const c = await createWsClient(`${wsBase}/ws`, baseUrl);
          extras.push(c);
          c.ws.close();
        } catch (err) {
          if (/429/.test(String(err.message))) {
            saw429 = true;
            break;
          }
        }
      }
      assert.equal(saw429, true);
    } finally {
      await app.close();
    }
  });

  it('tracks anonymous aggregate metrics and serves the private metrics dashboard', async () => {
    const app = await createAppServer({
      isProduction: false,
      allowDevOverride: true,
      enableMetricsServer: true,
    });

    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => app.metricsServer.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const { port: metricsPort } = app.metricsServer.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;
    const metricsBase = `http://127.0.0.1:${metricsPort}`;

    try {
      const dashRes = await fetch(`${metricsBase}/`);
      assert.equal(dashRes.status, 200);
      assert.ok((await dashRes.text()).includes('Efface Internal Metrics'));
      assert.ok(dashRes.headers.get('cache-control').includes('no-store'));

      const a = await createWsClient(`${wsBase}/ws?country=FR`, baseUrl);
      const b = await createWsClient(`${wsBase}/ws?country=JP`, baseUrl);
      await a.nextMessage(); // hello
      await b.nextMessage(); // hello

      a.send({ type: 'join' });
      await a.nextMessage(); // waiting
      b.send({ type: 'join' });
      await b.nextMessage(); // waiting
      await a.nextMessage(); // matched
      await b.nextMessage(); // matched

      const iv = Buffer.alloc(12, 1).toString('base64');
      const ct = Buffer.alloc(32, 2).toString('base64');
      a.send({ type: 'msg', seq: 1, iv, ct });
      await b.nextMessage(); // msg

      const snapRes = await fetch(`${metricsBase}/api/metrics`);
      assert.equal(snapRes.status, 200);
      const snap = await snapRes.json();

      assert.equal(snap.live.connected, 2);
      assert.equal(snap.live.activeRooms, 1);
      assert.equal(snap.live.countries.FR, 1);
      assert.equal(snap.live.countries.JP, 1);
      assert.equal(snap.totals.matches, 1);
      assert.equal(snap.totals.messagesRelayed, 1);

      a.ws.close();
      b.ws.close();
    } finally {
      await app.close();
    }
  });
});
