# Pexvo

One single **Rust + Blood 0.0.28** executable with the entire UI embedded inside — no separate frontend or backend, no Node, no Python, no ads, no tracking.

## Run

```bash
./start.sh
# Starts on http://127.0.0.1:8080
```

## Layout

- `blood-core/` — Pure **Blood 0.0.28** C-ABI static library (`std.crypto.sha1`, zero-alloc Bencode validator, BEP 3/10 wire frame builders)
- `src/` — **Rust 1.100.1** multithreaded host linking `libpexvo_blood.a` in-process (HTTP `206` Range streaming, direct downloads, FFmpeg live fMP4 transcoding, SRT→VTT subtitles, SSE telemetry, HTTP tracker announce)
- `web/` — Minimal UI embedded straight into the binary via `include_str!`
- `start.sh` — One-command build & launch

## Verify

```bash
export PATH="$HOME/.blood/bin:$PATH"
(cd blood-core && blood check && blood test && blood lint)
cargo test
cargo build --release
```

## Separate Comparison Branches

- `blood` — standalone pure Blood `kqueue`/`sendfile` + BEP 15 UDP tracker engine
- `rust` — standalone pure Rust engine
- `gh-pages` — static browser site (https://kaushalboii.github.io/Pexvo/)
