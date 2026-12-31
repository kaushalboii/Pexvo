# Pexvo ₹0 Zero-Manual Bridge Setup

Stream `.torrent` / `magnet:` (including UDP, DHT, TCP) **directly inside [https://kaushalboii.github.io/Pexvo/](https://kaushalboii.github.io/Pexvo/)** with **zero manual URL pasting**.

---

## Option 1 — Your Mac, Linux, or Raspberry Pi (Zero Signup, Auto-Connect)

Run this **one command**:

```bash
curl -fsSL https://raw.githubusercontent.com/kaushalboii/Pexvo/engine/start-bridge.sh | bash
```

What it does automatically:
1. Downloads the official prebuilt `rqbit` binary (and `cloudflared` if missing) into `~/.pexvo/bin/`.
2. Starts `rqbit` locally on `127.0.0.1:3030` with exact CORS for `https://kaushalboii.github.io`.
3. Starts a free Cloudflare HTTPS tunnel (`https://xxxx.trycloudflare.com`).
4. Keeps your Mac awake (`caffeinate -i`) while streaming.
5. Copies the link and **auto-opens Pexvo already connected** (`?bridge=https://...`).
6. Press `Ctrl+C` to stop cleanly.

To wipe cached files anytime:
```bash
bash start-bridge.sh --clean
```

---

## Option 2 — Windows (Zero Signup, Auto-Connect)

In PowerShell:

```powershell
irm https://raw.githubusercontent.com/kaushalboii/Pexvo/engine/start-bridge.ps1 | iex
```

---

## Option 3 — Permanent Fixed URL (Any Phone/Device Forever)

If you want a **never-changing** URL on your phone or laptop without reopening links:

1. Create a free **Cloudflare Named Tunnel** in Cloudflare Zero Trust pointing to `http://127.0.0.1:3030`.
2. Start with your token & domain:
   ```bash
   CLOUDFLARE_TUNNEL_TOKEN="your-token" \
   PEXVO_DOMAIN="bridge.yourdomain.com" \
   bash start-bridge.sh
   ```
3. Open `https://kaushalboii.github.io/Pexvo/?bridge=https://bridge.yourdomain.com` once per device and bookmark it.

---

## Option 4 — 24/7 Cloud (Render / Oracle Free ARM)

- **Render Free Tier** (zero card): Deploy this `engine` branch as a Docker Web Service (sleeps after 15 min idle, 512 MB RAM, ephemeral disk, no inbound UDP).
- **Oracle Cloud Always Free ARM**: Point `DOMAIN` in `.env` and run `sudo docker compose up -d`.

> Only stream content you have the rights to access.
