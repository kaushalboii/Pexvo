#!/usr/bin/env bash
# Pexvo Zero-Manual Bridge Launcher (macOS / Linux / Raspberry Pi)
# Starts rqbit + Cloudflare Tunnel, waits until live, copies link, and opens Pexvo auto-connected.
set -euo pipefail

SITE_URL="${PEXVO_SITE_URL:-https://kaushalboii.github.io/Pexvo/}"
ORIGIN_REGEX="${PEXVO_CORS_REGEX:-^https://kaushalboii\\.github\\.io$}"
PORT="${PEXVO_PORT:-3030}"
CACHE_DIR="${PEXVO_CACHE_DIR:-$HOME/Downloads/pexvo-cache}"
BIN_DIR="$HOME/.pexvo/bin"
LOG_DIR="$HOME/.pexvo/logs"
RQBIT_VERSION="${RQBIT_VERSION:-v9.1.0}"

mkdir -p "$CACHE_DIR" "$BIN_DIR" "$LOG_DIR"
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
  echo "Downloading $(basename "$dest") ..."
  curl -fsSL "$url" -o "$dest"
  chmod +x "$dest"
}

ensure_rqbit() {
  if command -v rqbit >/dev/null 2>&1; then
    RQBIT_BIN="$(command -v rqbit)"
    return
  fi
  local asset=""
  case "$OS:$ARCH" in
    Darwin:*)         asset="rqbit-osx-universal" ;;
    Linux:x86_64)     asset="rqbit-linux-amd64" ;;
    Linux:aarch64|Linux:arm64) asset="rqbit-linux-arm64" ;;
    Linux:armv7l)     asset="rqbit-linux-arm-v7" ;;
    *) echo "Unsupported OS/arch: $OS/$ARCH"; exit 1 ;;
  esac
  RQBIT_BIN="$BIN_DIR/rqbit"
  download_file "https://github.com/ikatson/rqbit/releases/download/${RQBIT_VERSION}/${asset}" "$RQBIT_BIN"
  if [[ "$OS" == "Darwin" ]]; then
    xattr -dr com.apple.quarantine "$RQBIT_BIN" 2>/dev/null || true
  fi
}

ensure_cloudflared() {
  if command -v cloudflared >/dev/null 2>&1; then
    CF_BIN="$(command -v cloudflared)"
    return
  fi
  if [[ "$OS" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    echo "Installing cloudflared via Homebrew ..."
    brew install cloudflared
    CF_BIN="$(command -v cloudflared)"
    return
  fi
  local url=""
  case "$OS:$ARCH" in
    Linux:x86_64)              url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" ;;
    Linux:aarch64|Linux:arm64) url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64" ;;
    Linux:armv7l)              url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm" ;;
    *) echo "Please install cloudflared first: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"; exit 1 ;;
  esac
  CF_BIN="$BIN_DIR/cloudflared"
  download_file "$url" "$CF_BIN"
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
ensure_cloudflared

RQBIT_PID=""
CF_PID=""
CAFF_PID=""

cleanup() {
  echo ""
  echo "Stopping Pexvo bridge..."
  [[ -n "$CF_PID" ]] && kill "$CF_PID" 2>/dev/null || true
  [[ -n "$RQBIT_PID" ]] && kill "$RQBIT_PID" 2>/dev/null || true
  [[ -n "$CAFF_PID" ]] && kill "$CAFF_PID" 2>/dev/null || true
  wait 2>/dev/null || true
  echo "Stopped cleanly."
}
trap cleanup INT TERM EXIT

# Keep Mac awake while streaming (never sleeps mid-movie)
if [[ "$OS" == "Darwin" ]] && command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i -w $$ &
  CAFF_PID=$!
fi

# Start rqbit locally on loopback (all public traffic enters through Cloudflare HTTPS)
echo "Starting rqbit ($("$RQBIT_BIN" --version 2>/dev/null || echo "$RQBIT_VERSION"))..."
RQBIT_LOG="$LOG_DIR/rqbit.log"
RQBIT_HTTP_API_LISTEN_ADDR="127.0.0.1:${PORT}" \
RQBIT_LISTEN_PORT="4240" \
RQBIT_UPNP_PORT_FORWARD_DISABLE="true" \
RQBIT_PEER_CONNECT_TIMEOUT="5s" \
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

# Start Cloudflare Tunnel (Named Tunnel if token+domain set, else zero-signup Quick Tunnel)
CF_LOG="$LOG_DIR/cloudflared.log"
rm -f "$CF_LOG"
BRIDGE_URL=""

if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" && -n "${PEXVO_DOMAIN:-}" ]]; then
  echo "Starting permanent Cloudflare Named Tunnel for https://${PEXVO_DOMAIN} ..."
  "$CF_BIN" tunnel --no-autoupdate --protocol http2 run --token "$CLOUDFLARE_TUNNEL_TOKEN" >"$CF_LOG" 2>&1 &
  CF_PID=$!
  BRIDGE_URL="https://${PEXVO_DOMAIN#https://}"
  BRIDGE_URL="${BRIDGE_URL%/}"
else
  echo "Starting free Cloudflare Quick Tunnel (zero signup)..."
  "$CF_BIN" tunnel --no-autoupdate --protocol http2 --url "http://127.0.0.1:${PORT}" >"$CF_LOG" 2>&1 &
  CF_PID=$!
  for _ in $(seq 1 40); do
    if ! kill -0 "$CF_PID" 2>/dev/null; then
      echo "cloudflared failed to start. Log:"
      tail -n 30 "$CF_LOG"
      exit 1
    fi
    FOUND="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$CF_LOG" | head -n 1 || true)"
    if [[ -n "$FOUND" ]]; then
      BRIDGE_URL="$FOUND"
      break
    fi
    sleep 0.5
  done
fi

if [[ -z "$BRIDGE_URL" ]]; then
  echo "Timed out waiting for Cloudflare Tunnel URL. Log:"
  tail -n 30 "$CF_LOG"
  exit 1
fi

# Wait until the public HTTPS tunnel actually responds (HTTP 200)
READY=0
for _ in $(seq 1 40); do
  if curl -fsS -m 4 "${BRIDGE_URL}/torrents" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.75
done
if [[ "$READY" != "1" ]]; then
  echo "Tunnel URL created (${BRIDGE_URL}) but did not answer /torrents yet."
  echo "Last cloudflared log lines:"
  tail -n 15 "$CF_LOG"
  exit 1
fi

AUTO_LINK="${SITE_URL}?bridge=${BRIDGE_URL}"
copy_clip "$AUTO_LINK"

echo ""
echo "================================================================"
echo "  Pexvo Bridge is LIVE!"
echo "  Bridge URL : ${BRIDGE_URL}"
echo "  Open link  : ${AUTO_LINK}"
echo "  Cache dir  : ${CACHE_DIR}"
echo "  (Link copied to clipboard & opening browser automatically)"
echo "  Press Ctrl+C to stop."
echo "================================================================"
echo ""

open_url "$AUTO_LINK"
wait "$RQBIT_PID" "$CF_PID"
