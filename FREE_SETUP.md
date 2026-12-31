# Pexvo ₹0 Lifetime-Free Bridge Setup

Stream **every** `.torrent` / `magnet:?` (including UDP, DHT, uTP) **directly inside https://kaushalboii.github.io/Pexvo/** for **₹0/month forever**.

---

## Option A — 24/7 Cloud (Oracle Cloud Always Free ARM — ₹0 Forever)

1. Create a free account at https://www.oracle.com/cloud/free/
2. Create an **Ubuntu ARM VM** (`VM.Standard.A1.Flex`, up to 4 OCPUs / 24 GB RAM — Always Free).
3. Open ports `80`, `443` (TCP) and `4240` (TCP+UDP) in the Oracle VCN Security List.
4. Grab a free HTTPS domain at https://www.duckdns.org/ pointing to your VM's public IP (e.g. `my-pexvo.duckdns.org`).
5. SSH into the VM and run:
   ```bash
   curl -fsSL https://get.docker.com | sh
   git clone -b engine https://github.com/kaushalboii/Pexvo.git pexvo-engine
   cd pexvo-engine
   echo "DOMAIN=my-pexvo.duckdns.org" > .env
   sudo docker compose up -d
   ```
6. Open **https://kaushalboii.github.io/Pexvo/** → **Info → Bridge** → paste `https://my-pexvo.duckdns.org` → **Save & test**!

Done! Every `.torrent` and `magnet:?` now streams straight inside your Pexvo website forever for **₹0**.

---

## Option B — Zero-Signup Instant Test (Your Mac/PC + Cloudflare Tunnel — ₹0 Forever)

1. Install `rqbit` and `cloudflared`:
   ```bash
   brew install cloudflared
   cargo install rqbit
   ```
2. Terminal 1 — start `rqbit`:
   ```bash
   rqbit server start ~/Downloads/pexvo-cache --http-api-listen-addr 127.0.0.1:3030
   ```
3. Terminal 2 — give it a free HTTPS URL:
   ```bash
   cloudflared tunnel --url http://127.0.0.1:3030
   ```
4. Copy the printed `https://xxxx.trycloudflare.com` URL → paste into **Pexvo → Info → Bridge → Save & test**!

*(Note: `trycloudflare.com` works while your Mac is awake. Use Option A for 24/7 lifetime free hosting.)*

> Only stream content you have the rights to access.
