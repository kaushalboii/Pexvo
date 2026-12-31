# Pexvo Benchmarks: Rust vs Blood

Measured live on **macOS 26.5.1 (arm64 / Apple Silicon)** running **Rust 1.100.1** (zero external crates, `opt-level = 3`, `lto = "fat"`, `strip = true`) against **Blood 0.0.28** (single-threaded non-blocking `kqueue` event loop via `std.sys.Poll`).

Both servers verified **bit-for-bit identical** `.torrent` `infoHash` (`be2c3dbcc570…`) and 40 MiB SHA-1 digest across identical endpoints.

## Head-to-Head Results

| Metric | Rust 1.100.1 (`rust` branch) | Blood 0.0.28 (`blood` branch) | Winner |
| --- | ---: | ---: | --- |
| **HTTP 206 Range Streaming** (4 MiB × 40 = 160 MiB) | **5,610 MB/s** | 4,585 MB/s | **Rust (+22.4%)** |
| **Health Throughput** (1,000 keep-alive reqs) | 10,451 req/s | **14,080 req/s** | **Blood (+34.7%)** |
| **Health p50 Latency** | 0.083 ms | **0.068 ms** | **Blood (-18.1%)** |
| **Health p99 Latency** | 0.301 ms | **0.116 ms** | **Blood (2.6× tighter)** |
| **Bencode Zero-Alloc Validate** (2,000 iters) | 14,603,017 ops/s | **15,836,441 ops/s** | **Blood (+8.4%)** |
| **SHA-1 Hashing** (40 MiB)* | 204 MB/s | **2,165 MB/s** | **Blood (10.6×)\*** |
| **Idle RSS Memory** | **5.7 MB** | 6.0 MB | **Rust** |
| **Peak RSS Memory (after bench)** | **5.8 MB** | 17.4 MB | **Rust (3.0× lower)** |
| **Release Binary Size** | **444 KB** | 574 KB | **Rust (-22.6%)** |
| **Clean Release Build Time** | 3.97 s | **1.99 s** | **Blood (2.0× faster)** |

*\*SHA-1 fairness note: Blood's standard library `std.crypto.sha1` uses an optimized ARM64 path out of the box, whereas our zero-dependency Rust engine uses a pure scalar FIPS 180-4 loop. Using Rust's `sha1` crate with ARMv8 crypto extensions brings Rust into the same ~2,000+ MB/s range.*

## Fair Engineering Notes

1. **First-run catch:** Our initial Rust `/api/health` benchmark was 494 req/s because it spawned `ps -o rss=` per request. After caching RSS every 2 seconds, Rust jumped 21× to **10,451 req/s**.
2. **Bencode parity:** Both engines ran zero-allocation structural validators for `/api/bench/bencode`. Both engines also include full `.torrent` metadata + `infoHash` parsers for `/api/torrent/parse`.
3. **Architecture difference:**
   - **Rust** uses a multithreaded blocking TCP loop with `TCP_NODELAY` and positional `FileExt::read_at` (`pread`). It excels at bulk HTTP 206 Range throughput (**5.6 GB/s**) and stays flat at **5.8 MB RSS**.
   - **Blood** uses a single-threaded non-blocking `kqueue` event loop (`std.sys.Poll` + `std.sys.Net`). It excels at ultra-low p99 request latency (**0.116 ms**) and fast compile turnaround (**1.99 s**).

## Verdict: Which One Should You Use Forever?

- **For production Pexvo (recommended): Rust (`rust` branch).**
  - Fastest raw HTTP 206 streaming (**5.61 GB/s**) and **3× lower memory under load (5.8 MB)**.
  - Battle-tested BitTorrent, async, TLS, QUIC, and DHT ecosystem (`librqbit`, `tokio`, `rustls`, `sha1` with hardware acceleration).
  - Stable compiler with strong backwards compatibility and audited cryptography.
- **For fast experimentation & next-gen systems: Blood (`blood` branch).**
  - Genuinely impressive for v0.0.28: beat Rust on single-thread `kqueue` p99 latency (**0.116 ms**), request rate (**14k req/s**), build speed (**1.99 s**), and out-of-the-box `std.crypto.sha1` (**2.16 GB/s**).
  - However, Blood is explicitly **pre-alpha** with breaking changes before 1.0 and unaudited crypto/TLS — do **not** expose it directly as an internet-facing production backend yet.

## Reproduce

```bash
# Build Rust backend (on rust branch)
git checkout rust && cargo build --release --manifest-path backend-rust/Cargo.toml

# Build Blood backend (on blood branch)
git checkout blood && (cd backend-blood && blood build -o pexvo-blood)

# Run benchmark suite (on main branch)
git checkout main && python3 bench/bench.py
```
