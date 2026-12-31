# Pexvo Architecture

Pexvo delivers a **Webtor-style browser torrent streaming experience** that is completely free, ad-free, tracker-free, and unlimited.

## High-Level Flow

```text
Browser (GitHub Pages: web/)
  ├── Standalone Browser Mode (zero server needed!)
  │     ├── Pure-JS Bencode + WebCrypto SHA-1 .torrent parser
  │     ├── Magnet URI parser (hex & base32 btih/btmh)
  │     ├── Codec Decode Probe (H.264 / HEVC / AV1 / VP9 / AAC / Opus / AC-3 / HLS)
  │     ├── Auto .srt -> .vtt subtitle converter
  │     ├── Local video instant-drop player
  │     └── Optional WebRTC P2P (WebTorrent) toggle
  │
  └── Connected Native Backend Mode (swap Rust or Blood seamlessly!)
        ├── GET  /api/health            Engine info, RSS, uptime, capabilities
        ├── POST /api/torrent/parse     Bencode decode + SHA-1 infoHash + file tree
        ├── GET  /api/metadata?magnet=  Magnet parser + HTTP tracker announce
        ├── POST /api/sample            Generates local 720p H.264/AAC MP4 via FFmpeg
        ├── GET  /api/stream?id=...     HTTP 206 Partial Content Range streaming
        ├── GET  /api/download?id=...   Direct attachment download
        ├── GET  /api/transcode?id=...  FFmpeg on-the-fly fragmented MP4 (Rust branch)
        ├── GET  /api/subtitles?id=...  FFmpeg embedded SRT -> WebVTT (Rust branch)
        ├── GET  /api/events?id=...     SSE real-time Swarm -> Cache -> You telemetry
        └── GET  /api/bench/*           Reproducible Range/SHA-1/Bencode benchmarks
```

## Why GitHub Pages Alone Cannot Run TCP/UDP BitTorrent

Browsers only allow **HTTP/HTTPS/WebSocket/WebRTC** — they cannot open raw TCP/UDP sockets to standard BitTorrent peers or run native FFmpeg transcoders.

So Pexvo splits cleanly into:
1. **Static Frontend (`web/`, deployed to `gh-pages`)** — works immediately at `https://kaushalboii.github.io/Pexvo/` for `.torrent` inspection, magnet parsing, codec probing, local playback, WebRTC P2P, and the live benchmark explorer.
2. **Interchangeable Native Streaming Backend (`rust` or `blood` branch)** — handles raw TCP/UDP BitTorrent swarms, zero-copy HTTP `206` Range seeking, FFmpeg `.mkv`/AC3/DTS transcoding, and subtitle extraction.

## Best Free / Low-Cost Backend Hosting Options (for later)

| Provider | Free Tier / Cost | TCP/UDP BitTorrent? | Notes |
| --- | --- | --- | --- |
| **Local PC + Cloudflare Tunnel** | \$0/mo | Yes | Fastest option — zero egress caps, works behind NAT |
| **Oracle Cloud Always Free (ARM)** | \$0/mo (4 OCPU, 24 GB RAM) | Yes | Best free cloud option for Rust + FFmpeg |
| **Hetzner Cloud (CX22 / CAX11)** | ~€3.8–€4.5/mo | Yes | Best paid bandwidth value (20 TB/mo) |
| **Fly.io** | Pay-as-you-go (small free allowances) | Limited UDP | Good for HTTP Range proxy / metadata |

> **Legal note:** Only stream and cache content you have the rights to access.
