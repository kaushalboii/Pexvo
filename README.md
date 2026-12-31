# Pexvo

> **Free, ad-free, unlimited Webtor-style torrent streaming** — built with a zero-dependency frontend on GitHub Pages and benchmarked across interchangeable native **Rust** and **Blood** backends.

Live UI: **https://kaushalboii.github.io/Pexvo/**

## Single Unified Binary (Rust + Blood + Embedded UI)

No separate frontend or backend required! On `main`, `cargo build --release` statically links **Blood 0.0.28** (`blood-core/libpexvo_blood.a`) directly into **Rust 1.100.1** and embeds the entire UI inside **one 591 KB executable**:

```bash
./start.sh
# Opens http://127.0.0.1:8080 — streaming, downloads, Blood SHA-1/Bencode FFI, FFmpeg transcode & UI in ONE binary!
```

| Branch | Purpose |
| --- | --- |
| `main` | **Unified hybrid binary** (`Cargo.toml`, `blood-core/`, `src/`, embedded `web/`), benchmarks, and docs |
| `rust` | Native zero-dependency **Rust 1.100.1** backend (`backend-rust/`) — multithreaded HTTP 206 Range + `pread`, SHA-1, Bencode, BEP 3 HTTP tracker, SSE, FFmpeg transcode & SRT→VTT |
| `blood` | Native **Blood 0.0.28** backend (`backend-blood/`) — single-thread non-blocking `kqueue`/`epoll`, HTTP 206 Range, native `std.crypto.sha1`, Bencode, SSE, FFmpeg sample |
| `gh-pages` | Deployed static site served by GitHub Pages |

## Quick Benchmark Summary (Apple Silicon arm64)

Full details and methodology in [BENCHMARKS.md](BENCHMARKS.md).

- **HTTP 206 Range Streaming:** Rust **7,100 MB/s** vs Blood **5,076 MB/s** → **Rust wins (+39.9%)**
- **Health Req/s & p50 Latency:** Rust **12,826 req/s (0.070 ms)** vs Blood **12,822 req/s (0.068 ms)** → **Dead heat**
- **Bencode Zero-Alloc Validate:** Blood **16.10M ops/s** vs Rust **14.08M ops/s** → **Blood wins (+14.4%)**
- **SHA-1 (40 MiB):** Blood **2,304 MB/s** (`std.crypto.sha1`) vs Rust **214 MB/s** (pure scalar) — *see [BENCHMARKS.md](BENCHMARKS.md) note*
- **Peak RSS Memory:** Rust **5.8 MB** vs Blood **10.2 MB** (down 41% via zero-copy `sendfile` + `pread`) → **Rust wins (1.8× lower)**
- **Binary Size:** Rust **444 KB** vs Blood **639 KB** → **Rust wins**
- **Release Compile Time:** Blood **2.02 s** (0 lint findings!) vs Rust **3.97 s** → **Blood wins (2.0× faster)**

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
