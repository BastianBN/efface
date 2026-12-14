# Deploying Efface on an OVHcloud VPS

This guide covers picking an affordable domain and deploying **Efface** with Docker and Caddy (automatic HTTPS + WebSockets, zero access logs, read-only container).

---

## 1. Choosing a Cheap Domain (1 Year & Renewal)

Avoid registrars that advertise steep year-1 discounts with expensive renewals or paid WHOIS privacy. Two reliable registrars with free WHOIS privacy and transparent pricing:

| Goal | Registrar | Extension | Approx. 1st Year | Approx. Renewal |
| :--- | :--- | :--- | :--- | :--- |
| Cheapest for 1 year | [Porkbun](https://porkbun.com) | `.xyz` | ~$2 | ~$14/yr |
| Cheapest clean short domain long-term | [Cloudflare Registrar](https://dash.cloudflare.com) | `.cc` | ~$8 | ~$8/yr |
| Classic all-rounder | Cloudflare or Porkbun | `.com` | ~$11–12 | ~$11–12/yr |

Notes:
- **Cloudflare Registrar** sells domains at wholesale cost (no renewal jump), requires using Cloudflare DNS, and optionally offers free DDoS protection + IPv4/IPv6 `CF-IPCountry` headers.
- **Porkbun** has nearly identical pricing with full DNS freedom (you can point nameservers anywhere).
- For free testing before buying a domain, you can use a DuckDNS subdomain (`yourname.duckdns.org`) or `<YOUR_VPS_IP>.sslip.io`—both work with Let's Encrypt HTTPS.

---

## 2. Ordering an OVHcloud VPS

1. Go to [OVHcloud](https://www.ovhcloud.com) → **Bare Metal & VPS → VPS**.
2. Select the entry-level **VPS-1** plan (~$4.50–5.50/month: 2 vCores, 4 GB RAM, 40 GB NVMe SSD, unlimited traffic). Efface uses no database and very little memory, so this handles thousands of concurrent WebSocket chats comfortably.
3. Choose **Ubuntu 24.04 LTS** (or **Debian 12**) and a datacenter near your main audience (e.g., Gravelines or Strasbourg for Europe).
4. Add your SSH public key (e.g., `~/.ssh/id_ed25519.pub`) during checkout or in the OVH control panel so you can connect without password login.

---

## 3. Pointing Your Domain to the VPS

Once OVH provisions your VPS and gives you its IPv4 address, add an **A** record in your registrar's DNS panel:

- **Type:** `A`
- **Name:** `@` (your root domain)
- **Value:** `<YOUR_VPS_IP>`

If using **Cloudflare DNS**:
- Start with **Proxy status = DNS only (grey cloud)** so Caddy connects directly to Let's Encrypt and terminates TLS on your VPS with no third-party proxy inspecting traffic.
- If you later want Cloudflare's free DDoS protection and IPv6 `CF-IPCountry` header, enable the orange cloud and set **SSL/TLS → Overview → Full (strict)** after Caddy has obtained its certificate.

---

## 4. Preparing the VPS (Firewall + Docker)

Connect via SSH:

```bash
ssh ubuntu@<YOUR_VPS_IP>
# Use debian@<YOUR_VPS_IP> if you installed Debian
```

Update the system, lock down the firewall, and install Docker:

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git ufw ca-certificates curl

# Allow only SSH, HTTP (Let's Encrypt), and HTTPS (TCP + HTTP/3 UDP)
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw enable

# Install Docker Engine and the Compose plugin
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
newgrp docker
```

---

## 5. Deploying Efface

Clone the repository, configure `.env`, and launch both containers:

```bash
git clone https://github.com/BastianBN/passby.git efface
cd efface
cp .env.example .env
nano .env
```

Set your domain in `.env`:

```env
DOMAIN=your-domain.com
```

Save (`Ctrl+O`, `Enter`, `Ctrl+X`), then build and start the stack:

```bash
docker compose up -d --build
```

What runs inside `docker-compose.yml`:
- **`efface`**: non-root `node:22-alpine` container with `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges: true`, and a 256 MB memory limit on a private Docker bridge network (port `3000` is never exposed publicly).
- **`caddy`**: `caddy:2-alpine` listening on ports `80`/`443`, automatically issuing/renewing Let's Encrypt TLS certificates, proxying WebSockets to `efface:3000`, and keeping HTTP access logs disabled by default.

---

## 6. Verifying & Updating

Check container health and certificate issuance:

```bash
docker compose ps
docker compose logs -n 30 caddy
```

Within ~10 seconds, `https://your-domain.com` will be live on PC and mobile.

To deploy future updates from GitHub:

```bash
cd ~/efface
git pull
docker compose up -d --build
```
