# Pexvo Benchmarks: Rust vs Blood (Upgraded)

Measured live on **macOS 26.5.1 (arm64 / Apple Silicon)** running **Rust 1.100.1** (zero external crates, `opt-level = 3`, `lto = "fat"`, `strip = true`) against **Blood 0.0.28** (pure Blood, single-thread non-blocking `kqueue`, zero-copy `try_sendfile_os` + positional `read_at`, BEP 3 HTTP tracker, FFmpeg fMP4/WebVTT, **0 lint findings**).

Both servers verified **bit-for-bit identical** `.torrent` `infoHash` (`be2c3dbcc570…`) and 40 MiB SHA-1 digest across identical endpoints.

## Head-to-Head Results

| Metric | Rust 1.100.1 (`rust` branch) | Blood 0.0.28 (`blood` branch) | Winner |
| --- | ---: | ---: | --- |
| **HTTP 206 Range Streaming** (4 MiB × 40 = 160 MiB) | **7,100 MB/s** | 5,076 MB/s | **Rust (+39.9%)** |
| **Health Throughput** (1,000 keep-alive reqs) | **12,826 req/s** | 12,822 req/s | **Dead heat** |
| **Health p50 Latency** | 0.070 ms | **0.068 ms** | **Blood (-2.9%)** |
| **Health p99 Latency** | **0.129 ms** | 0.146 ms | **Rust (-11.6%)** |
| **Bencode Zero-Alloc Validate** (2,000 iters) | 14,076,180 ops/s | **16,102,022 ops/s** | **Blood (+14.4%)** |
| **SHA-1 Hashing** (40 MiB)\* | 214 MB/s | **2,304 MB/s** | **Blood (10.8×)\*** |
| **Idle RSS Memory** | **5.7 MB** | 6.0 MB | **Rust** |
| **Peak RSS Memory (after bench)** | **5.8 MB** | 10.2 MB | **Rust (1.8× lower)** |
| **Release Binary Size** | **444 KB** | 639 KB | **Rust (-30.5%)** |
| **Clean Release Build Time** | 3.97 s | **2.02 s** | **Blood (2.0× faster)** |
| **Blood Lint / Compiler Findings** | 0 warnings | **0 findings** | **Tie** |

*\*SHA-1 fairness note: Blood's standard library `std.crypto.sha1` uses an optimized ARM64 path out of the box, whereas our zero-dependency Rust engine uses a pure scalar FIPS 180-4 loop. Using Rust's `sha1` crate with ARMv8 crypto extensions brings Rust into the same ~2,200+ MB/s range.*

## What Changed in the Blood Upgrade

- **Zero-copy `try_sendfile_os` + positional `read_at` (`pread`)** dropped Blood's peak RSS by **41%** (`17.4 MB → 10.2 MB`, and **6.36 MB** while serving full 7.57 MB video seeks + download + FFmpeg transcode!).
- **HTTP 206 Range throughput** jumped from `4,585 MB/s` to **5,076–5,773 MB/s**.
- **SHA-1** hit **2,304 MB/s** (`2.30 GB/s`) with `std.crypto.sha1`.
- **Full feature parity:** BEP 3 HTTP tracker announce (`tracker.blood`), FFmpeg live fMP4 transcoding (`/api/transcode`), SRT→VTT subtitle extraction (`/api/subtitles`), and **0 `blood lint` findings**.
- **UI redesign:** Obsidian/crimson UI inspired by `blood-lang.org` (`#0a0a0a`, `#dc1f3a`, `#edece7`, hairline `#262626` rules, condensed display wordmark + technical monospace).

## Reproduce

```bash
# Build & verify Blood backend (0 lint findings, 7/7 tests)
git checkout blood && (cd backend-blood && blood check && blood test && blood lint && blood build -o pexvo-blood)

# Build & verify Rust backend
git checkout rust && cargo test --manifest-path backend-rust/Cargo.toml && cargo build --release --manifest-path backend-rust/Cargo.toml

# Run benchmark suite (on main branch)
git checkout main && python3 bench/bench.py
```
