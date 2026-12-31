#!/usr/bin/env bash
# Pexvo Zero-Manual Bridge Launcher (macOS / Linux / Raspberry Pi)
# Auto-starts rqbit + HTTPS tunnel (Cloudflare -> Pinggy:443 -> localhost.run fallback),
# waits until live, copies link, and opens Pexvo already connected.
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
    Darwin:*)                  asset="rqbit-osx-universal" ;;
    Linux:x86_64)              asset="rqbit-linux-amd64" ;;
    Linux:aarch64|Linux:arm64) asset="rqbit-linux-arm64" ;;
    Linux:armv7l)              asset="rqbit-linux-arm-v7" ;;
    *) echo "Unsupported OS/arch: $OS/$ARCH"; exit 1 ;;
  esac
  RQBIT_BIN="$BIN_DIR/rqbit"
  download_file "https://github.com/ikatson/rqbit/releases/download/${RQBIT_VERSION}/${asset}" "$RQBIT_BIN"
  if [[ "$OS" == "Darwin" ]]; then
    xattr -dr com.apple.quarantine "$RQBIT_BIN" 2>/dev/null || true
  fi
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

RQBIT_PID=""
TUNNEL_PID=""
CAFF_PID=""

cleanup() {
  echo ""
  echo "Stopping Pexvo bridge..."
  [[ -n "$TUNNEL_PID" ]] && kill "$TUNNEL_PID" 2>/dev/null || true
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

# Reuse rqbit if already running on this port, otherwise start fresh
if curl -fsS -m 2 "http://127.0.0.1:${PORT}/torrents" >/dev/null 2>&1; then
  echo "Reusing running rqbit on http://127.0.0.1:${PORT}"
else
  echo "Starting rqbit ($("$RQBIT_BIN" --version 2>/dev/null || echo "$RQBIT_VERSION"))..."
  RQBIT_LOG="$LOG_DIR/rqbit.log"
  RQBIT_HTTP_API_LISTEN_ADDR="127.0.0.1:${PORT}" \
  RQBIT_LISTEN_PORT="4240" \
  RQBIT_UPNP_PORT_FORWARD_DISABLE="true" \
  RQBIT_EXPERIMENTAL_UTP_LISTEN_ENABLE="true" \
  RQBIT_PEER_CONNECT_TIMEOUT="6s" \
  RQBIT_PEER_READ_WRITE_TIMEOUT="20s" \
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

TUNNEL_LOG="$LOG_DIR/tunnel.log"
rm -f "$TUNNEL_LOG"
BRIDGE_URL=""
TUNNEL_KIND=""

start_cloudflare() {
  local cf_bin
  cf_bin="$(command -v cloudflared || true)"
  [[ -z "$cf_bin" ]] && return 1
  if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" && -n "${PEXVO_DOMAIN:-}" ]]; then
    echo "Starting permanent Cloudflare Named Tunnel for https://${PEXVO_DOMAIN} ..."
    "$cf_bin" tunnel --no-autoupdate --protocol http2 run --token "$CLOUDFLARE_TUNNEL_TOKEN" >"$TUNNEL_LOG" 2>&1 &
    TUNNEL_PID=$!
    BRIDGE_URL="https://${PEXVO_DOMAIN#https://}"
    BRIDGE_URL="${BRIDGE_URL%/}"
    TUNNEL_KIND="Cloudflare Named Tunnel"
    return 0
  fi
  # Fast check: Cloudflare tunnels require outbound port 7844 (TCP/UDP)
  if ! port_open "198.41.192.27" "7844"; then
    echo "Note: Port 7844 is blocked on this network — skipping Cloudflare Tunnel."
    return 1
  fi
  echo "Starting Cloudflare Quick Tunnel..."
  "$cf_bin" tunnel --no-autoupdate --protocol http2 --url "http://127.0.0.1:${PORT}" >"$TUNNEL_LOG" 2>&1 &
  TUNNEL_PID=$!
  for _ in $(seq 1 30); do
    kill -0 "$TUNNEL_PID" 2>/dev/null || return 1
    BRIDGE_URL="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" | head -n 1 || true)"
    if [[ -n "$BRIDGE_URL" ]]; then
      TUNNEL_KIND="Cloudflare Quick Tunnel"
      return 0
    fi
    sleep 0.5
  done
  kill "$TUNNEL_PID" 2>/dev/null || true
  TUNNEL_PID=""
  return 1
}

start_pinggy() {
  command -v ssh >/dev/null 2>&1 || return 1
  echo "Starting HTTPS tunnel over port 443 (Pinggy, works on restricted Wi-Fi)..."
  ssh -o StrictHostKeyChecking=accept-new \
      -o ServerAliveInterval=30 \
      -o ConnectTimeout=8 \
      -o ExitOnForwardFailure=yes \
      -p 443 -R "0:127.0.0.1:${PORT}" a.pinggy.io >"$TUNNEL_LOG" 2>&1 &
  TUNNEL_PID=$!
  for _ in $(seq 1 24); do
    kill -0 "$TUNNEL_PID" 2>/dev/null || return 1
    BRIDGE_URL="$(grep -Eo 'https://[a-z0-9-]+\.(run\.pinggy-free\.link|free\.pinggy\.net)' "$TUNNEL_LOG" | head -n 1 || true)"
    if [[ -n "$BRIDGE_URL" ]]; then
      TUNNEL_KIND="Pinggy HTTPS (port 443, 60 min free session)"
      return 0
    fi
    sleep 0.5
  done
  kill "$TUNNEL_PID" 2>/dev/null || true
  TUNNEL_PID=""
  return 1
}

start_localhost_run() {
  command -v ssh >/dev/null 2>&1 || return 1
  echo "Starting fallback HTTPS tunnel (localhost.run)..."
  ssh -o StrictHostKeyChecking=accept-new \
      -o BatchMode=yes \
      -o ServerAliveInterval=30 \
      -o ConnectTimeout=8 \
      -R "80:127.0.0.1:${PORT}" nokey@localhost.run >"$TUNNEL_LOG" 2>&1 &
  TUNNEL_PID=$!
  for _ in $(seq 1 24); do
    kill -0 "$TUNNEL_PID" 2>/dev/null || return 1
    BRIDGE_URL="$(grep -Eo 'https://[a-z0-9-]+\.lhr\.life' "$TUNNEL_LOG" | head -n 1 || true)"
    if [[ -n "$BRIDGE_URL" ]]; then
      TUNNEL_KIND="localhost.run HTTPS"
      return 0
    fi
    sleep 0.5
  done
  kill "$TUNNEL_PID" 2>/dev/null || true
  TUNNEL_PID=""
  return 1
}

if ! start_cloudflare; then
  rm -f "$TUNNEL_LOG"
  if ! start_pinggy; then
    rm -f "$TUNNEL_LOG"
    start_localhost_run || {
      echo "Could not open any HTTPS tunnel. Local UI still works at: http://127.0.0.1:${PORT}/web/"
      tail -n 20 "$TUNNEL_LOG" 2>/dev/null || true
      exit 1
    }
  fi
fi

# Verify the public HTTPS URL genuinely answers /torrents with HTTP 200 before opening browser
READY=0
for _ in $(seq 1 25); do
  if curl -fsS -m 4 "${BRIDGE_URL}/torrents" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.6
done

if [[ "$READY" != "1" ]]; then
  echo "Tunnel created (${BRIDGE_URL}) but /torrents did not respond 200."
  tail -n 20 "$TUNNEL_LOG"
  exit 1
fi

AUTO_LINK="${SITE_URL}?bridge=${BRIDGE_URL}"
copy_clip "$AUTO_LINK"

echo ""
echo "================================================================"
echo "  Pexvo Bridge is LIVE! (${TUNNEL_KIND})"
echo "  Bridge URL : ${BRIDGE_URL}"
echo "  Open link  : ${AUTO_LINK}"
echo "  Local UI   : http://127.0.0.1:${PORT}/web/"
echo "  Cache dir  : ${CACHE_DIR}"
echo "  (Link copied to clipboard & opening browser automatically)"
echo "  Press Ctrl+C to stop."
echo "================================================================"
echo ""

open_url "$AUTO_LINK"
if [[ -n "$RQBIT_PID" ]]; then
  wait "$RQBIT_PID" "$TUNNEL_PID"
else
  wait "$TUNNEL_PID"
fi
