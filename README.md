# Pexvo

> **Free, ad-free, unlimited Webtor-style torrent streaming** — built with a zero-dependency frontend on GitHub Pages and benchmarked across interchangeable native **Rust** and **Blood** backends.

Live UI: **https://kaushalboii.github.io/Pexvo/**

## Branch Map

| Branch | Purpose |
| --- | --- |
| `main` | Shared Webtor-inspired frontend (`web/`), benchmark harness (`bench/`), docs, and real results (`BENCHMARKS.md`) |
| `rust` | Native zero-dependency **Rust 1.100.1** backend (`backend-rust/`) — multithreaded HTTP 206 Range + `pread`, SHA-1, Bencode, BEP 3 HTTP tracker, SSE, FFmpeg transcode & SRT→VTT |
| `blood` | Native **Blood 0.0.28** backend (`backend-blood/`) — single-thread non-blocking `kqueue`/`epoll`, HTTP 206 Range, native `std.crypto.sha1`, Bencode, SSE, FFmpeg sample |
| `gh-pages` | Deployed static site served by GitHub Pages |

## Quick Benchmark Summary (Apple Silicon arm64)

Full details and methodology in [BENCHMARKS.md](BENCHMARKS.md).

- **HTTP 206 Range Streaming:** Rust **5,610 MB/s** vs Blood **4,585 MB/s** → **Rust wins (+22.4%)**
- **Health Req/s & p99 Latency:** Blood **14,080 req/s (0.116 ms p99)** vs Rust **10,451 req/s (0.301 ms p99)** → **Blood wins (+34.7%)**
- **SHA-1 (40 MiB):** Blood **2,165 MB/s** (`std.crypto.sha1`) vs Rust **204 MB/s** (pure scalar) — *see [BENCHMARKS.md](BENCHMARKS.md) note*
- **Peak RSS Memory:** Rust **5.8 MB** vs Blood **17.4 MB** → **Rust wins (3.0× lower)**
- **Binary Size:** Rust **444 KB** vs Blood **574 KB** → **Rust wins**
- **Release Compile Time:** Blood **1.99 s** vs Rust **3.97 s** → **Blood wins (2.0× faster)**

**Recommendation:** Use **`rust`** for production (fastest streaming throughput, lowest memory, mature BitTorrent/TLS ecosystem). Keep **`blood`** for experimentation and tracking its rapid pre-alpha progress.

## Quick Start

### 1. Run the Rust Engine
```bash
git checkout rust
cargo run --release --manifest-path backend-rust/Cargo.toml
# Opens on http://127.0.0.1:8080 (serves both API and web UI!)
```

### 2. Run the Blood Engine
```bash
git checkout blood
cd backend-blood && blood run --release
# Opens on http://127.0.0.1:8081 (serves both API and web UI!)
```

### 3. Reproduce Benchmarks
```bash
git checkout main
python3 bench/bench.py
```

## Features

- Webtor-inspired **Swarm → Cache → You** real-time pipeline visualizer (SSE)
- **Zero ads, zero tracking, zero subscriptions, zero 5 Mbps cap**
- Instant client-side `.torrent` parser (pure-JS Bencode + WebCrypto SHA-1) & Magnet URI parser
- Browser **Codec Decode Probe** (`H.264`, `HEVC`, `AV1`, `VP9`, `AAC`, `Opus`, `AC-3`, `HLS`)
- Drag-and-drop local video playback + automatic `.srt` → `.vtt` subtitle conversion
- Optional **WebRTC P2P (WebTorrent)** mode right in the browser
- Interactive **Blood vs Rust Benchmark Explorer** built into the UI
