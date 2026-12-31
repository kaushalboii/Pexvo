#!/usr/bin/env bash
# Pexvo Zero-Manual Bridge Launcher (macOS / Linux / Raspberry Pi)
# - Starts/reuses rqbit on 127.0.0.1:3030 (TCP + uTP, tuned timeouts)
# - Serves Pexvo locally on http://127.0.0.1:3031 (zero CORS, zero tunnel warning, unlimited speed)
# - Automatically adds a Cloudflare HTTPS tunnel whenever port 7844 is open (for phone/remote use)
set -euo pipefail

SITE_URL="${PEXVO_SITE_URL:-https://kaushalboii.github.io/Pexvo/}"
ORIGIN_REGEX="${PEXVO_CORS_REGEX:-^https://kaushalboii\\.github\\.io$}"
PORT="${PEXVO_PORT:-3030}"
UI_PORT="${PEXVO_UI_PORT:-3031}"
CACHE_DIR="${PEXVO_CACHE_DIR:-$HOME/Downloads/pexvo-cache}"
BIN_DIR="$HOME/.pexvo/bin"
WEB_DIR="$HOME/.pexvo/web"
LOG_DIR="$HOME/.pexvo/logs"
RQBIT_VERSION="${RQBIT_VERSION:-v9.1.0}"
RAW_WEB_BASE="https://raw.githubusercontent.com/kaushalboii/Pexvo/gh-pages"

mkdir -p "$CACHE_DIR" "$BIN_DIR" "$WEB_DIR" "$LOG_DIR"
export PATH="$BIN_DIR:/opt/homebrew/bin:/usr/local/bin:$PATH"

if [[ "${1:-}" == "--clean" ]]; then
  echo "Cleaning cache at $CACHE_DIR ..."
  rm -rf "$CACHE_DIR"
  mkdir -p "$CACHE_DIR"
  echo "Done."
  exit 0
fi

OS="$(uname -s)"
ARCH="$(uname -m)"

download_file() {
  local url="$1" dest="$2"
  curl -fsSL "$url" -o "$dest"
}

ensure_rqbit() {
  if command -v rqbit >/dev/null 2>&1; then
    RQBIT_BIN="$(command -v rqbit)"
    return
  fi
  local asset=""
  case "$OS:$ARCH" in
    Darwin:*)                  asset="rqbit-osx-universal" ;;
    Linux:x86_64)              asset="rqbit-linux-amd64" ;;
    Linux:aarch64|Linux:arm64) asset="rqbit-linux-arm64" ;;
    Linux:armv7l)              asset="rqbit-linux-arm-v7" ;;
    *) echo "Unsupported OS/arch: $OS/$ARCH"; exit 1 ;;
  esac
  RQBIT_BIN="$BIN_DIR/rqbit"
  echo "Downloading $(basename "$RQBIT_BIN") ..."
  download_file "https://github.com/ikatson/rqbit/releases/download/${RQBIT_VERSION}/${asset}" "$RQBIT_BIN"
  chmod +x "$RQBIT_BIN"
  if [[ "$OS" == "Darwin" ]]; then
    xattr -dr com.apple.quarantine "$RQBIT_BIN" 2>/dev/null || true
  fi
}

sync_local_web() {
  echo "Syncing Pexvo UI to $WEB_DIR ..."
  for f in index.html styles.css app.js bencode.js probe.js pexvo_core.wasm icon.svg manifest.webmanifest; do
    download_file "${RAW_WEB_BASE}/${f}" "${WEB_DIR}/${f}" || true
  done
}

port_open() {
  local host="$1" port="$2"
  if command -v nc >/dev/null 2>&1; then
    nc -z -G 2 "$host" "$port" >/dev/null 2>&1 || nc -z -w 2 "$host" "$port" >/dev/null 2>&1
  else
    return 1
  fi
}

copy_clip() {
  local txt="$1"
  if command -v pbcopy >/dev/null 2>&1; then printf "%s" "$txt" | pbcopy
  elif command -v wl-copy >/dev/null 2>&1; then printf "%s" "$txt" | wl-copy
  elif command -v xclip >/dev/null 2>&1; then printf "%s" "$txt" | xclip -selection clipboard
  fi
}

open_url() {
  local url="$1"
  if [[ "${PEXVO_NO_OPEN:-0}" == "1" ]]; then return; fi
  if command -v open >/dev/null 2>&1; then open "$url" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$url" >/dev/null 2>&1 || true
  fi
}

ensure_rqbit
sync_local_web

RQBIT_PID=""
UI_PID=""
TUNNEL_PID=""
CAFF_PID=""

cleanup() {
  echo ""
  echo "Stopping Pexvo bridge..."
  [[ -n "$TUNNEL_PID" ]] && kill "$TUNNEL_PID" 2>/dev/null || true
  [[ -n "$UI_PID" ]] && kill "$UI_PID" 2>/dev/null || true
  [[ -n "$RQBIT_PID" ]] && kill "$RQBIT_PID" 2>/dev/null || true
  [[ -n "$CAFF_PID" ]] && kill "$CAFF_PID" 2>/dev/null || true
  wait 2>/dev/null || true
  echo "Stopped cleanly."
}
trap cleanup INT TERM EXIT

# Keep Mac awake while streaming
if [[ "$OS" == "Darwin" ]] && command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i -w $$ &
  CAFF_PID=$!
fi

# 1. Start or reuse rqbit on 127.0.0.1:3030
if curl -fsS -m 2 "http://127.0.0.1:${PORT}/torrents" >/dev/null 2>&1; then
  echo "Reusing running rqbit on http://127.0.0.1:${PORT}"
else
  echo "Starting rqbit ($("$RQBIT_BIN" --version 2>/dev/null || echo "$RQBIT_VERSION"))..."
  RQBIT_LOG="$LOG_DIR/rqbit.log"
  RQBIT_HTTP_API_LISTEN_ADDR="127.0.0.1:${PORT}" \
  RQBIT_LISTEN_PORT="4240" \
  RQBIT_EXPERIMENTAL_UTP_LISTEN_ENABLE="true" \
  RQBIT_PEER_CONNECT_TIMEOUT="6s" \
  RQBIT_PEER_READ_WRITE_TIMEOUT="20s" \
  RQBIT_UPNP_PORT_FORWARD_DISABLE="true" \
  RQBIT_SESSION_PERSISTENCE_DISABLE="true" \
  CORS_ALLOW_REGEXP="$ORIGIN_REGEX" \
    "$RQBIT_BIN" server start "$CACHE_DIR" >"$RQBIT_LOG" 2>&1 &
  RQBIT_PID=$!

  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${PORT}/torrents" >/dev/null 2>&1; then
      break
    fi
    if ! kill -0 "$RQBIT_PID" 2>/dev/null; then
      echo "rqbit failed to start. Log:"
      tail -n 30 "$RQBIT_LOG"
      exit 1
    fi
    sleep 0.5
  done
fi

# 2. Serve Pexvo locally on http://127.0.0.1:3031 (built into rqbit's ALLOWED_ORIGINS — zero CORS!)
LOCAL_PEXVO_URL="http://127.0.0.1:${UI_PORT}/?bridge=http://127.0.0.1:${PORT}"
if command -v python3 >/dev/null 2>&1; then
  if ! curl -fsS -m 1 "http://127.0.0.1:${UI_PORT}/" >/dev/null 2>&1; then
    (cd "$WEB_DIR" && exec python3 -m http.server "$UI_PORT" --bind 127.0.0.1 >/dev/null 2>&1) &
    UI_PID=$!
    sleep 0.4
  fi
fi

# 3. Optional remote HTTPS tunnel via Cloudflare (ONLY when port 7844 is open — no broken Pinggy interstitials)
REMOTE_LINK=""
CF_BIN="$(command -v cloudflared || true)"
TUNNEL_LOG="$LOG_DIR/cloudflared.log"
rm -f "$TUNNEL_LOG"
if [[ -n "$CF_BIN" ]]; then
  if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" && -n "${PEXVO_DOMAIN:-}" ]]; then
    "$CF_BIN" tunnel --no-autoupdate --protocol http2 run --token "$CLOUDFLARE_TUNNEL_TOKEN" >"$TUNNEL_LOG" 2>&1 &
    TUNNEL_PID=$!
    REMOTE_BRIDGE="https://${PEXVO_DOMAIN#https://}"
    REMOTE_LINK="${SITE_URL}?bridge=${REMOTE_BRIDGE%/}"
  elif port_open "198.41.192.27" "7844"; then
    echo "Port 7844 open — starting Cloudflare HTTPS tunnel for remote/phone access..."
    "$CF_BIN" tunnel --no-autoupdate --protocol http2 --url "http://127.0.0.1:${PORT}" >"$TUNNEL_LOG" 2>&1 &
    TUNNEL_PID=$!
    for _ in $(seq 1 30); do
      kill -0 "$TUNNEL_PID" 2>/dev/null || break
      FOUND="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" | head -n 1 || true)"
      if [[ -n "$FOUND" ]]; then
        for _ in $(seq 1 20); do
          if curl -fsS -m 3 "${FOUND}/torrents" >/dev/null 2>&1; then
            REMOTE_LINK="${SITE_URL}?bridge=${FOUND}"
            break
          fi
          sleep 0.5
        done
        break
      fi
      sleep 0.5
    done
  else
    echo "Note: Port 7844 blocked on this Wi-Fi — using zero-tunnel local mode (no CORS, no limits)."
  fi
fi

copy_clip "$LOCAL_PEXVO_URL"

echo ""
echo "================================================================"
echo "  Pexvo Local Bridge is LIVE! (zero CORS, no tunnel limits)"
echo "  Pexvo UI   : ${LOCAL_PEXVO_URL}"
echo "  rqbit UI   : http://127.0.0.1:${PORT}/web/"
if [[ -n "$REMOTE_LINK" ]]; then
  echo "  Phone link : ${REMOTE_LINK}"
fi
echo "  Cache dir  : ${CACHE_DIR}"
echo "  Press Ctrl+C to stop."
echo "================================================================"
echo ""

open_url "$LOCAL_PEXVO_URL"

if [[ -n "$RQBIT_PID" ]]; then
  wait "$RQBIT_PID"
elif [[ -n "$UI_PID" ]]; then
  wait "$UI_PID"
elif [[ -n "$TUNNEL_PID" ]]; then
  wait "$TUNNEL_PID"
fi
