# Pexvo

A clean, ad-free torrent and media player hosted **100% on GitHub Pages** with a **Rust WebAssembly core (`18 KB`)** — no local server, no accounts, no tracking.

**Live:** https://kaushalboii.github.io/Pexvo/

## Layout

- `web/` — Deployed directly to GitHub Pages (`gh-pages`), including `pexvo_core.wasm`
- `wasm-core/` — Zero-dependency Rust WebAssembly source (SHA-1, zero-alloc Bencode validator)

## Features

- Instant local video playback with auto-resume & recent history
- Drag-and-drop `.srt` → `.vtt` subtitle conversion while watching
- Rust WASM `.torrent` validation, file listing, tracker diagnostics, and `fastest` file marker
- Direct WebRTC P2P streaming + one-click VLC command for UDP-only torrents
- Pro keyboard shortcuts (`Space`, `J`/`L`, `←`/`→`, `[`/`]`, `P`, `S`, `M`, `F`)

## Archive Branches

- `blood` — standalone pure Blood 0.0.28 engine
- `rust` — standalone pure Rust engine
