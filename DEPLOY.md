# Deploying Efface on Amazon Lightsail (Low-Cost & Hardened)

This guide walks through picking an affordable domain, deploying **Efface** with Docker + Caddy on **Amazon Lightsail**, locking down the server, and **strictly limiting AWS costs** so you never get a surprise bill.

---

## 1. Choosing a Cheap Domain (1 Year & Renewal)

Avoid registrars with cheap year-1 promos that jump steeply on renewal or charge extra for WHOIS privacy. Two reliable registrars with free WHOIS privacy and transparent pricing:

| Goal | Registrar | Extension | Approx. 1st Year | Approx. Renewal |
| :--- | :--- | :--- | :--- | :--- |
| Cheapest for 1 year | [Porkbun](https://porkbun.com) | `.xyz` | ~$2 | ~$14/yr |
| Cheapest clean short domain long-term | [Cloudflare Registrar](https://dash.cloudflare.com) | `.cc` | ~$8 | ~$8/yr |
| Classic all-rounder | Cloudflare or Porkbun | `.com` | ~$11–12 | ~$11–12/yr |

- **Free hostname for initial testing:** Use a free DuckDNS subdomain (`yourname.duckdns.org`) pointed at your Lightsail Static IPv4—Caddy will issue a real Let's Encrypt HTTPS certificate automatically.

---

## 2. Picking the Cheapest Lightsail Plan & Limiting Costs

Amazon Lightsail uses **flat-rate monthly bundles** (compute + SSD + 1–2 TB bundled outbound traffic), making costs far more predictable than raw EC2.

### Recommended bundle
- **Best default (works with DuckDNS or any domain):** **Linux/Unix → OS Only → Ubuntu 24.04 LTS → Dual-stack (IPv4 + IPv6) — $5/month** *(512 MB–1 GB RAM, 20–40 GB SSD, 1–2 TB transfer; eligible new AWS accounts get the first **3 months free**)*.
  - On a 512 MB instance, add a small 1 GB swap file (Step 5 below) so `docker compose up -d --build` never runs out of memory.
  - If you prefer zero swap tuning, the **$7/month (1 GB RAM)** bundle also has plenty of headroom.
- **Cheapest possible ($3.50/month IPv6-only):** Only pick IPv6-only if you own a domain routed through **Cloudflare Free** (Cloudflare proxies IPv4 visitors to your IPv6 Lightsail origin and provides `CF-IPCountry` for both IPv4 & IPv6). Do **not** pick IPv6-only if you use DuckDNS directly, because IPv4-only users won't be able to reach the site.

### Strict Cost-Control Rules (Read Before Launching!)
1. **Set an AWS Billing Budget immediately:**
   - Open **AWS Console → Billing and Cost Management → Budgets → Create budget → Monthly cost budget**.
   - Set a fixed cap (e.g., **$6** or **$8/month**) with email alerts at **80%** and **100%** (and forecasted > 100%).
2. **Skip all paid Lightsail add-ons:**
   - **No Automatic Snapshots** (Efface has zero database and all code lives on GitHub—snapshots are pure extra cost).
   - **No Lightsail Load Balancer** ($18/mo), **No Managed Database** ($15+/mo), **No Lightsail Distribution/CDN**. Caddy inside your instance handles HTTPS and WebSockets for **$0**.
3. **Attach a Static IP (free while attached):**
   - In Lightsail → **Networking → Attach static IP** ($0 while attached to an instance). If you ever delete the instance, **also delete the Static IP**, because *unattached* Static IPs incur a small hourly charge.
4. **Stop vs. Delete:**
   - Stopping a Lightsail instance **still bills** for reserved capacity. To stop paying completely, **Delete** the instance.
5. **Prevent bandwidth overage:**
   - Plain-text chat uses tiny traffic (1 TB easily covers hundreds of millions of messages). Efface's built-in rate limits (`MAX_TOTAL_CONNS`, `MAX_CONNS_PER_IP`, `maxPayload: 7680`) and optional Cloudflare Free proxy prevent bots from burning your transfer quota.

---

## 3. Creating the Lightsail Instance & Firewall

1. In **AWS Console → Lightsail → Create instance**:
   - **Region:** Closest to your main users (e.g., Paris `eu-west-3` or Frankfurt `eu-central-1`).
   - **Platform:** Linux/Unix → **OS Only → Ubuntu 24.04 LTS**.
   - **SSH key pair:** Upload your PC's public key (`~/.ssh/id_ed25519.pub` or `id_rsa.pub`) so you can log in from your terminal without passwords.
   - **Network type:** Dual-stack (IPv4 + IPv6) — **$5/month** (or $7/month).
   - **Automatic snapshots:** Leave **OFF**.
2. Once running, go to your instance → **Networking**:
   - Click **Attach static IP** and name it (e.g., `efface-ip`).
   - Under **IPv4 Firewall** (and **IPv6 Firewall**), configure **only** these rules:
     - **SSH** — TCP `22` *(ideally restrict to your own IP address, or remove if you only use Lightsail's browser SSH)*.
     - **HTTP** — TCP `80` *(required for Let's Encrypt HTTP-01 + HTTPS redirect)*.
     - **HTTPS** — TCP `443` *(not open by default in Lightsail—you must add it!)*.
     - **Custom (optional)** — UDP `443` *(for HTTP/3 QUIC with Caddy)*.
   - **Never** open port `3000`.

---

## 4. Pointing Your Domain (or DuckDNS) to Lightsail

Add an **A** record pointing to your Lightsail Static IPv4 address (and an **AAAA** record for your Lightsail IPv6 address if desired):

- **Type:** `A`
- **Name:** `@` (root domain, or your DuckDNS subdomain)
- **Value:** `<YOUR_LIGHTSAIL_STATIC_IP>`

If using **Cloudflare DNS**:
- Start with **Proxy status = DNS only (grey cloud)** while Caddy fetches its initial Let's Encrypt certificate.
- If you want Cloudflare's free DDoS protection, unlimited bandwidth shield, and IPv4+IPv6 `CF-IPCountry` geolocation, enable the **orange cloud** and set Cloudflare **SSL/TLS → Overview → Full (strict)**.

---

## 5. Preparing Ubuntu (Swap, Firewall, Hardening & Docker)

Connect via SSH from PowerShell or terminal:

```bash
ssh ubuntu@<YOUR_LIGHTSAIL_STATIC_IP>
```

### A. Add a 1 GB swap file (recommended on 512 MB / 1 GB bundles)

Prevents Out-Of-Memory errors during Docker image builds (`npm ci`) at $0 extra cost:

```bash
sudo fallocate -l 1G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

### B. Update OS, enable automatic security patches & Fail2ban

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git ufw ca-certificates curl unattended-upgrades fail2ban
sudo dpkg-reconfigure -f noninteractive unattended-upgrades
sudo systemctl enable --now fail2ban
```

### C. Harden SSH (keys only, no root login)

```bash
sudo tee /etc/ssh/sshd_config.d/99-hardening.conf >/dev/null <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
MaxAuthTries 3
EOF

sudo sshd -t && sudo systemctl reload ssh
```

> Keep your first SSH session open and verify login from a **second** terminal before closing the first one.

### D. Configure host firewall (`ufw`) & install Docker

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw enable

curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
newgrp docker
```

---

## 6. Deploying Efface

Clone the repo, set your domain in `.env`, and start Efface + Caddy:

```bash
git clone https://github.com/BastianBN/efface.git efface
cd efface
cp .env.example .env
nano .env
```

Set `DOMAIN` inside `.env`:

```env
DOMAIN=your-domain.com
```

Save (`Ctrl+O`, `Enter`, `Ctrl+X`), then build and launch:

```bash
docker compose up -d --build
```

Verify containers and automatic HTTPS certificate issuance:

```bash
docker compose ps
docker compose logs -n 30 caddy
```

Within ~10 seconds, `https://your-domain.com` is live on PC and phone.

### Built-in container isolation (`docker-compose.yml`)
- **`efface`**: non-root `node` user, `read_only: true` filesystem (kernel-enforced zero disk writes), `cap_drop: [ALL]`, `no-new-privileges: true`, `mem_limit: 256m`, private internal bridge network (port `3000` unreachable from outside).
- **`caddy`**: automatic Let's Encrypt TLS + WebSocket proxying on ports `80`/`443`, with HTTP access logs off by default.

### Viewing the Private Internal Metrics Dashboard (SSH Tunnel)

`docker-compose.yml` binds Efface's internal RAM-only metrics dashboard exclusively to **`127.0.0.1:9090`** on the VPS host (never exposed to Caddy or the public internet).

From your PC (PowerShell or terminal), open an SSH tunnel:

```bash
ssh -L 9090:127.0.0.1:9090 ubuntu@<YOUR_LIGHTSAIL_STATIC_IP>
```

Then open **`http://localhost:9090`** in your browser to view live connections, active chats, waiting queue, average chat duration, active country counts, RAM usage, and anti-spam stats—refreshing every 3 seconds with zero disk writes.

### Updating later

```bash
cd ~/efface
git pull
docker compose up -d --build
docker image prune -f   # keeps the 20 GB SSD clean
```

---

## 7. CDN / Edge Shield (Cloudflare vs. CloudFront) & DuckDNS

- **Starting free with DuckDNS:** Point your DuckDNS `A` record directly to your Lightsail Static IPv4 and set `DOMAIN=yourname.duckdns.org` in `.env`. Caddy handles HTTPS automatically.
- **Why DuckDNS cannot sit directly in front of CloudFront or Cloudflare:** DuckDNS only supports `A`, `AAAA`, and `TXT` records (no `CNAME` records and no custom nameservers).
- **Avoid AWS CloudFront if strictly limiting AWS costs:** CloudFront bills per GB beyond the free tier if a spike or bot attack hits. For a $0/month edge shield once you own a cheap domain (`$2` `.xyz` or `$8` `.cc`), **Cloudflare Free** gives unlimited bandwidth, DDoS protection, WebSockets, and automatic IPv4 + IPv6 `CF-IPCountry` headers.
- **Hide your origin IP once behind Cloudflare:** Restrict TCP `80`/`443` in the Lightsail **IPv4/IPv6 Firewall** (or `ufw`) to Cloudflare's published IP ranges so attackers cannot bypass Cloudflare to hit your Lightsail IP directly.
