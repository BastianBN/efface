# Efface — Codebase Architecture & Security Guide

This guide explains how every file in **Efface** works, how data moves through the system, and what the security and encryption model does (and does not) protect against. Written with familiar Python/backend analogies where helpful.

---

## 1. High-Level Architecture

Efface has **no framework** (no Express, no React, no bundler) and **no database**. It is a single-process Node.js (`>=20`) ESM server using only 3 runtime dependencies (`ws`, `ip2country`, `country-flag-icons`) and vanilla ES modules in the browser.

```
  Browser A (France)                                  Browser B (Japan)
  ┌───────────────────────────┐                       ┌───────────────────────────┐
  │ public/app.js (UI & state)│                       │ public/app.js (UI & state)│
  │ public/crypto.js (E2EE)   │                       │ public/crypto.js (E2EE)   │
  │ public/translator.js      │                       │ public/translator.js      │
  └─────────────┬─────────────┘                       └─────────────┬─────────────┘
                │ HTTPS / WSS (TLS 1.3 via Caddy)                   │
                ▼                                                   ▼
  ┌───────────────────────────────────────────────────────────────────────────────┐
  │ Caddy (reverse proxy, automatic Let's Encrypt HTTPS, zero HTTP access logs)  │
  └───────────────────────────────────────┬───────────────────────────────────────┘
                                          │ Internal Docker network (HTTP/WS)
                                          ▼
  ┌───────────────────────────────────────────────────────────────────────────────┐
  │ Efface Node.js Container (read_only: true, non-root, RAM only)                │
  │                                                                               │
  │  src/server.js   ── HTTP static allowlist + /api/country + /flags/:CODE.svg   │
  │                  ── WebSocket upgrade (Origin check + HMAC IP guard)          │
  │  src/country.js  ── Transient IP -> 2-letter ISO code (IP discarded at once)  │
  │  src/security.js ── CSP/headers, token buckets, strict JSON frame validator   │
  │  src/matcher.js  ── In-memory waiting queue & opaque ciphertext relay         │
  └───────────────────────────────────────────────────────────────────────────────┘
```

*(Python mental model: think `asyncio` + `websockets` + `http.server` in one event loop, where every connected user is an entry in an in-memory `dict` and a waiting `list`.)*

---

## 2. File-by-File Code Map

### Backend (`src/`)

#### `src/server.js` — HTTP Server & WebSocket Relay
Entry point (`createAppServer()` exported for tests, auto-started when run directly via `node src/server.js`).
- **Static asset allowlist (`STATIC_ROUTES` & `assetCache`)**: Instead of joining `req.url` onto a filesystem path (which risks path traversal), all public files (`/`, `/privacy`, `/styles.css`, `/app.js`, `/crypto.js`, `/translator.js`, `/privacy.js`, `/favicon.svg`) are preloaded into RAM at startup from a hardcoded map. Only `GET` and `HEAD` are accepted (`405` for everything else).
- **Self-hosted SVG flags (`FLAG_ROUTE_RE`)**: At startup, scans `node_modules/country-flag-icons/3x2/` for valid `[A-Z]{2}.svg` filenames into an allowlist `Set`. Serves `/flags/FR.svg` (and `/flags/XX.svg` globe fallback) with `Cache-Control: no-store` so even browser disk cache doesn't retain which countries you chatted with.
- **`GET /api/country`**: Returns `{ code, name }` resolved transiently from the request, with zero cookies or storage.
- **WebSocket upgrade handler (`server.on('upgrade')`)**:
  1. Accepts only `/ws`.
  2. Checks `Origin` header (`isAllowedWebSocketOrigin`) to block Cross-Site WebSocket Hijacking (CSWSH).
  3. Enforces global connection cap (`maxTotalConnections`) and per-IP burst/concurrent/cooldown caps (`ipGuard.checkUpgradeAllowed`).
  4. Resolves country **once** during handshake; the raw IP goes out of scope immediately and is never stored on the client object.
- **Per-connection lifecycle (`wss.on('connection')`)**:
  - Rejects binary WebSocket frames immediately (`1003`).
  - Runs an unjoined squatter timer (`unjoinedTimeoutMs = 15s`): closes bot connections that open `/ws` without sending `join`.
  - Runs 4 per-socket `TokenBucket` limiters (`msg`, `join`/`skip`, `typing`, `ping`), escalating sustained spam into temporary cooldowns and `1008` disconnects + ephemeral IP abuse strikes.
  - Wraps every `ws.send()` and `ws.ping()` in `try/catch` + `server.on('clientError')` so broken pipes cannot crash the process.
  - Runs a 25s ping/pong heartbeat interval to terminate zombie connections and prune expired rate-limit buckets.

#### `src/country.js` — Privacy-Preserving Geolocation
- `normalizeIp(rawIp)`: Unwraps IPv4-mapped IPv6 addresses (`::ffff:80.12.35.1` → `80.12.35.1`) and strips IPv6 zone indices.
- `detectCountry(req, options)`:
  1. Loopback dev override (`?country=FR`) — strictly gated on `allowDevOverride` (`NODE_ENV !== 'production'`) **and** loopback IP (`127.0.0.1` / `::1`).
  2. Trusted proxy country headers (`CF-IPCountry`, `X-Vercel-IP-Country`, `Fly-Client-Country`, `CloudFront-Viewer-Country`, `X-Country-Code`) — **ignored** unless `TRUST_PROXY=true` so direct clients cannot spoof headers.
  3. Local offline lookup via `ip2country` (bundled BGP/ASN table in RAM — zero outbound HTTP calls).
  4. Fallback to `{ code: 'XX', name: 'Unknown location' }`.

#### `src/security.js` — Headers, Origin Checks, Rate Limits & Validators
- `SECURITY_HEADERS`: Sets strict `Content-Security-Policy` (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` (disables camera/mic/GPS/USB/payment), `Cache-Control: no-store`, and conditional `HSTS` over HTTPS.
- `isAllowedWebSocketOrigin(req, allowedOrigins)`: Verifies `Origin` matches `Host` (or `ALLOWED_ORIGINS`) over `http:`/`https:`.
- `EphemeralIpGuard`: Generates a random 32-byte secret on boot (`crypto.randomBytes(32)`, like Python's `secrets.token_bytes(32)`). Hashes IPs with `HMAC-SHA256` (`hmac.new`) into a 20-hex-char RAM-only key to track HTTP rate limits, WebSocket upgrade bursts, concurrent sockets, abuse strikes, and temporary 30s cooldowns—without ever storing or logging raw IPs.
- `TokenBucket`: Classic leaky/token bucket rate limiter for per-socket frame throttling.
- `validateClientFrame(rawData)`: Strict allowlist parser for JSON frames (`join`, `skip`, `leave`, `ping`, `typing`, `key`, `msg`). Verifies P-256 public keys are exactly 65 bytes starting with `0x04`, AES-GCM IVs are 12 bytes, and ciphertexts are bounded (`17..4800` bytes).

#### `src/matcher.js` — In-Memory Matchmaking & Opaque Relay
- Pure state machine (`ChatMatcher`, zero I/O, easy to unit test):
  - Client states: `'idle' | 'waiting' | 'chatting'`.
  - `#enqueueAndMatch()`: Prefers pairing with a waiting stranger who isn't your `lastPartnerId` within `rematchCooldownMs` (`2.5s`). If the only waiting person is a recent partner (e.g., 2 users testing), schedules a brief retry timer so the queue never deadlocks.
  - `#pair(a, b)`: Generates a fresh random 16-byte `salt`, assigns `role: 'a'` and `role: 'b'`, and sends `{ type: 'matched', role, salt, peerCountry }` to both.
  - `relayKey(clientId, pub)`: Enforces `keySentInRoom` so each peer can send **at most one** public key per match (prevents mid-chat key-swap attempts).
  - `relayMessage(clientId, frame)`: Forwards `{ type: 'msg', seq, iv, ct }` blindly to the paired partner without inspecting or storing anything.
  - `skip()` / `leave()` / `unregister()`: Immediately severs the room pointers and notifies the partner with `{ type: 'partner_left' }` without dropping the partner's WebSocket.

#### `src/metrics.js` & `src/admin/` — Private RAM-Only Internal Metrics
- `MetricsCollector`: Tracks strictly anonymous aggregate counts in volatile memory (`connected`, `waiting`, `activeRooms`, `countries`, cumulative matches/skips/relayed frames, average chat length, anti-spam blocks, Node RSS/heap RAM) plus 15-minute (10s) and 24-hour (60s) ring buffers (~80 KB RAM, zero disk writes).
- `createMetricsServer(collector)`: Serves the private live SVG dashboard (`src/admin/metrics.html`, `metrics.css`, `metrics.js`) and `/api/metrics` JSON strictly on loopback (`127.0.0.1:9090` on the VPS host via Docker port bind), accessible only through an SSH tunnel.

---

### Frontend (`public/`)

#### `public/crypto.js` — Browser End-to-End Encryption (`EphemeralChatCrypto`)
Uses the browser's native Web Crypto API (`crypto.subtle`, equivalent to Python's `cryptography` library):
1. **`beginSession({ role, saltBase64 })`**: Generates a brand-new ephemeral **ECDH P-256** key pair with `extractable: false` (private key cannot be exported even by JS) and exports the 65-byte raw public key to send to the peer.
2. **`completeHandshake(peerPublicKeyBase64)`**:
   - Imports the peer's raw P-256 public key.
   - Runs `ECDH` (`deriveBits`) → 256-bit shared secret.
   - Runs **`HKDF-SHA256`** with the per-match random 128-bit `salt` and domain label `efface-e2ee-v1` → derives a non-extractable **AES-GCM-256** `CryptoKey`.
   - Drops references to the handshake keypair and salt immediately.
3. **`encryptText(plaintext)`**:
   - Increments `sendSeq` (`1, 2, 3...`).
   - Generates a fresh 96-bit random IV (`crypto.getRandomValues(new Uint8Array(12))`).
   - Attaches Additional Authenticated Data (`AAD`) = `"efface-v1:<myRole>:<seq>"`.
   - Encrypts UTF-8 bytes with `AES-GCM-256`.
4. **`decryptText({ seq, iv, ct })`**:
   - Enforces strictly monotonic `seq > lastRecvSeq` (blocks replay & reordering).
   - Reconstructs `AAD` = `"efface-v1:<peerRole>:<seq>"` (blocks reflection attacks where someone echoes your own ciphertext back to you).
   - Decrypts & verifies the 128-bit GCM authentication tag (blocks any tampering).
5. **`destroy()`**: Increments internal `generation` counter (invalidating any in-flight async handshakes) and nulls out all key references.

#### `public/app.js` — Client State Machine, Features & DOM Rendering
- **Zero `innerHTML`**: Every message, quote, reaction, and RPS card is constructed with `document.createElement` + `.textContent` (XSS-proof by construction).
- **Encrypted inner envelope**: All chat interactions ride inside the AES-GCM encrypted string as compact JSON so the server cannot distinguish them:
  - `{ k: 'text', id, text, replyTo? }` — Plain text messages + optional quoted reply snippet.
  - `{ k: 'react', targetId, emoji }` — Quick reactions (`👍 😂 ❤️ 😮`, strictly allowlisted).
  - `{ k: 'rps_invite' | 'rps_commit' | 'rps_reveal', ... }` — Inline Rock–Paper–Scissors using cryptographic **SHA-256 commit–reveal** (`SHA-256(round:choice:randomNonce)` sent first; choices revealed & verified against the hash only after both players lock in, making cheating impossible).
- **Connection resilience**: 20s `{ type: 'ping' }` keepalive with 7s pong watchdog, jittered exponential-backoff auto-reconnect while waiting, and instant retry on browser `online` / tab focus.
- **UX features (100% RAM-only, zero storage)**:
  - `window.visualViewport` sync (`--app-height`) so the composer stays pinned above mobile keyboards.
  - Web Audio API synthesized chime (no external audio files) + tab title alerts when hidden.
  - 6 switchable Horizon Glass palettes + Light/Dark theme toggle.
  - `wipeConversation()` clears DOM, messages map, RPS scoreboard, reply bar, translator cache, and crypto keys on skip, leave, or `pagehide`.

#### `public/translator.js` — On-Device Browser Translation
- Maps 2-letter ISO country codes (`FR → fr`, `JP → ja`, etc.) to primary languages via `COUNTRY_TO_LANG` + `Intl.DisplayNames`.
- Uses **only** the browser's built-in `window.Translator` + `window.LanguageDetector` APIs (Chrome, Edge, Opera).
- `probeAvailability()` checks real browser support for the language pair (`available` / `downloadable` / `unavailable`) with timeout guards so the UI hides the button when unsupported and only downloads packs on explicit user click (`warmUp()`). Zero network calls to Efface or external APIs.

#### `public/index.html`, `public/privacy.html`, `public/privacy.js`, `public/styles.css`
- Strictly CSP-compliant (zero inline `<script>` or `<style>` blocks).
- `styles.css` implements all 6 Horizon Glass palettes in Light & Dark via CSS custom properties (`:root[data-palette=...][data-theme=dark]`), responsive phone layout (`<= 640px`), floating PC palette dock (`> 890px`), and `@media (prefers-reduced-motion: reduce)`.

---

## 3. Automated Test Suite (`test/efface.test.js`)

Run with `npm test` (uses Node's built-in `node:test` runner, similar to `pytest`). Currently runs **13 tests across 5 suites**:

1. **`country detection` (4 tests)**: IPv4-mapped IPv6 unwrapping + offline lookup; ignoring spoofed proxy headers when `trustProxy: false` vs. honoring when `true`; dev `?country=` override strictly limited to loopback + non-production; rejecting invalid/reserved codes (`XX`, `ZZ`, `T1`).
2. **`security validators and guards` (5 tests)**: Blocking cross-site WebSocket origins (CSWSH); per-IP concurrent connection caps verifying raw IPs never appear in map keys; WebSocket upgrade burst throttling & temporary abuse cooldowns; strict client frame schema validation (`key`, `msg`, `typing`, `ping`); country-flag-to-language mapping.
3. **`ephemeral browser E2EE crypto` (1 test)**: Full ECDH P-256 + HKDF-SHA256 + AES-GCM-256 bidirectional chat between role `a` and role `b`, confirming **replay rejection**, **reflection rejection**, **tampered-frame rejection**, and **`destroy()` key invalidation**.
4. **`chat matcher` (1 test)**: Pairing two strangers, skip notifications, and avoiding immediate rematch when a third stranger is waiting.
5. **`HTTP & WebSocket integration` (2 tests)**: Security headers (`CSP`, `X-Frame-Options`, `nosniff`, `no-referrer`, `no-store`) on `/` and `/privacy`; path traversal blocking (`/../package.json` → `404`); `405` on non-GET/HEAD; self-hosted `/flags/*.svg` (`no-store`) + invalid flag `404`; CSWSH `403` rejection; binary frame rejection (`1003`); full live two-stranger encrypted WebSocket chat + skip without dropping partner's socket + pairing with 3rd stranger; unjoined bot squatter timeout (`1008`); message flood rate-limiting (`rate_limited` → `1008`); and upgrade burst `429`.

---

## 4. Honest Security & Threat Model (Including MITM)

| Threat | Status | How it is handled |
| :--- | :--- | :--- |
| **Network MITM (Wi-Fi, ISP, rogue router)** | **Protected in prod** | Enforced by HTTPS/WSS (TLS 1.3 via Caddy + Let's Encrypt + HSTS). Not covered by local HTTP unit tests since TLS runs at Caddy. |
| **Passive server eavesdropping / DB leak** | **Protected** | No database exists; `read_only: true` Docker container; messages are AES-GCM-256 encrypted in the browser before transmission. |
| **Message replay / reflection / tampering** | **Protected & tested** | Strictly increasing `seq` + directional `role:seq` AAD + 128-bit GCM auth tag verified in `efface.test.js`. |
| **Mid-chat key-swap injection** | **Protected** | `matcher.js` enforces `keySentInRoom` (each peer can send only 1 public key per match). |
| **Active malicious / compromised server MITM** | **Inherent limit of anonymous E2EE** | Because two random strangers have no pre-shared identity, an *actively compromised* server could swap both ECDH public keys during the initial handshake (`A ↔ EvilServer ↔ B`). Mitigation: open-source auditable `server.js`, hardened VPS + read-only container; optionally detectable in the future via an out-of-band Safety Code (SAS) fingerprint. |
| **XSS / script injection** | **Protected** | Strict CSP (`default-src 'none'`), zero `innerHTML` (strictly `textContent`), binary frames blocked. |
| **CSWSH (Cross-Site WebSocket Hijacking)** | **Protected & tested** | Strict `Origin` validation on `/ws` upgrades. |
| **Bot / spam floods** | **Protected & tested** | Ephemeral HMAC-SHA256 IP guard (upgrade bursts, concurrent caps, abuse cooldowns), unjoined squatter timeout, per-socket token buckets. |
| **Client-side screenshots / copy-paste** | **Not preventable** | Like Signal or any chat app, nothing prevents the other human from photographing or screenshotting their own screen. |
