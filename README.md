# Efface

A simple, end-to-end encrypted, zero-persistence text chat between two strangers. Only each person's country (with a self-hosted flag) is shared, and no messages, accounts, cookies, or chat logs are kept.

## Features

- **Text-only stranger chat**: Pair randomly with one stranger at a time, see only their country flag and name, quote-reply to specific messages, drop quick reactions (`👍 😂 ❤️ 😮`), play inline commit–reveal Rock–Paper–Scissors (`✊` / `/rps`), and skip anytime (two-step confirmation or `Esc` twice) without losing your connection.
- **Toggleable auto-translation**: Translates incoming messages into your country flag's language directly underneath each bubble in smaller text. Uses your browser's built-in on-device Translator API first (100% local, zero network traffic), with optional server-side fallback via self-hosted **LibreTranslate** (`LIBRETRANSLATE_URL`) or **DeepL** (`DEEPL_API_KEY`) for browsers without on-device translation.
- **Browser end-to-end encryption**: Each match generates fresh ephemeral **ECDH P-256** keys in the browser, derives a non-extractable **AES-GCM-256** key via **HKDF-SHA256**, and authenticates every message with directional sequence AAD. The server only relays opaque ciphertext and cannot read messages.
- **Zero data persistence**: No database, no log files, no cookies, no `localStorage`/`sessionStorage`, and no third-party CDNs, fonts, or trackers. Includes an in-app data transparency page at `/privacy`.
- **Self-hosted country flags**: Crisp 3:2 SVG flags (`country-flag-icons`) work consistently on desktop and mobile and are served locally with `Cache-Control: no-store`.
- **Connection stability & mobile UX**: Client/server keepalive heartbeats, jittered exponential-backoff auto-reconnect while waiting, tab title alerts with a toggleable synthesized Web Audio chime, `visualViewport` keyboard anchoring on phones, and a **Light / Dark** theme toggle.
- **Anti-spam & security hardening**: Strict Content Security Policy (`default-src 'none'`), Cross-Site WebSocket Hijacking (`Origin`) checks, binary-frame blocking (`1003`), `textContent`-only rendering, and RAM-only ephemeral `HMAC-SHA256` rate limiting (upgrade burst throttling, message/skip cooldowns, and unjoined squatter timeouts).

## Run Locally

```bash
npm install
npm start
```

Open two browser tabs at `http://localhost:3000`.

To simulate two different countries while testing on `localhost` (disabled when `NODE_ENV=production` or for non-loopback IPs):

- Tab 1: `http://localhost:3000/?country=FR`
- Tab 2: `http://localhost:3000/?country=JP`

## Run Tests

```bash
npm test
```

## Production Deployment

### Deploy with Docker (recommended)

On any Linux VPS with Docker installed and your domain pointed at the server's IP:

```bash
git clone https://github.com/BastianBN/passby.git efface
cd efface
cp .env.example .env
# Edit .env and set DOMAIN=your-domain.com
docker compose up -d --build
```

`docker-compose.yml` runs:
- **Efface** in a non-root container with a **read-only root filesystem** (`read_only: true`, `cap_drop: [ALL]`, `no-new-privileges: true`) on a private internal network (port `3000` is never exposed publicly).
- **Caddy** on ports `80`/`443` for automatic Let's Encrypt HTTPS and WebSocket proxying, with zero HTTP access logs by default.

To update later:

```bash
git pull && docker compose up -d --build
```

### Environment Variables

Serve behind HTTPS (e.g., Caddy, Cloudflare, Nginx, Fly.io, Render) because browsers require a Secure Context (`https://` or `localhost`) for Web Crypto API encryption.

- `NODE_ENV=production` — Disables local `?country=` dev overrides and binds to `0.0.0.0` by default.
- `PORT=3000` — Listening port.
- `HOST=0.0.0.0` — Bind address override.
- `TRUST_PROXY=true` — Enable **only** behind a trusted reverse proxy/CDN so `CF-IPCountry`, `X-Vercel-IP-Country`, `Fly-Client-Country`, `CloudFront-Viewer-Country`, `X-Country-Code`, and `X-Forwarded-For` are honored.
- `ENABLE_HSTS=true` — Send `Strict-Transport-Security` header.
- `ALLOWED_ORIGINS=https://chat.example.com` — Comma-separated explicit WebSocket origin allowlist (defaults to matching the request `Host` header).
- `MAX_CONNS_PER_IP=6` — Max simultaneous WebSocket connections per hashed IP.
- `MAX_UPGRADES_PER_MIN=18` — Max WebSocket upgrades per minute per hashed IP.
- `MAX_TOTAL_CONNS=5000` — Global concurrent WebSocket connection cap.
- `LIBRETRANSLATE_URL=http://127.0.0.1:5000` — Optional self-hosted LibreTranslate base URL for server-side translation fallback (with optional `LIBRETRANSLATE_API_KEY`).
- `DEEPL_API_KEY=...` — Optional DeepL API key (`:fx` free or Pro) for server-side translation fallback on browsers without Chrome's built-in on-device Translator API.
