import {
  parseMagnet,
  parseTorrentFile,
  srtToVtt,
  formatBytes,
  formatSpeed,
  fileKind,
  escapeHtml,
} from './bencode.js';
import { probeBrowserCodecs } from './probe.js';

const KEYS = {
  recents: 'pexvo.recents.v1',
  resume: 'pexvo.resume.v1',
  bridge: 'pexvo.bridgeUrl.v1',
  bridges: 'pexvo.bridges.v1',
};

const WSS_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.webtorrent.dev',
  'wss://tracker.novage.com.ua',
];

const state = {
  wasm: null,
  bridgeUrl: (localStorage.getItem(KEYS.bridge) || '').replace(/\/+$/, ''),
  bridgeTimer: null,
  bridgeWaitTimer: null,
  bridgeAbort: null,
  current: null,
  activeIdx: 0,
  fastestIdx: -1,
  showAllFiles: false,
  episodesOpen: false,
  subUrl: null,
  objectUrls: [],
  wtClient: null,
  wtTimer: null,
  wtSearchTimer: null,
  wtTimeout: null,
  resumeTimer: null,
};

const $ = (id) => document.getElementById(id);

function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) || '') ?? fallback; } catch { return fallback; }
}

function writeJson(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}

async function loadWasmCore() {
  try {
    const res = await fetch('pexvo_core.wasm');
    if (!res.ok) throw new Error('missing wasm');
    const bytes = await res.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes);
    state.wasm = instance.exports;
    $('wasm-dot').classList.add('live');
    $('wasm-label').textContent = 'WASM';
    $('wasm-status').textContent = `Rust WebAssembly v${state.wasm.pexvo_version()} active (18 KB)`;
  } catch {
    $('wasm-status').textContent = 'JS fallback active';
  }
}

function wasmValidateBencode(u8) {
  const e = state.wasm;
  if (!e || !u8?.length) return true;
  const ptr = e.pexvo_alloc(u8.length);
  if (!ptr) return true;
  new Uint8Array(e.memory.buffer, ptr, u8.length).set(u8);
  const ok = e.pexvo_bencode_validate(ptr, u8.length) === 1;
  e.pexvo_free(ptr, u8.length);
  return ok;
}

function saveRecent(item) {
  if (!item?.magnet && item?.source === 'local') return;
  const list = readJson(KEYS.recents, []).filter((x) => x.id !== item.id);
  list.unshift({
    id: item.id || item.infoHash || item.name,
    name: item.name,
    infoHash: item.infoHash || '',
    magnet: item.magnet || '',
    totalSize: item.totalSize || 0,
    at: Date.now(),
  });
  writeJson(KEYS.recents, list.slice(0, 5));
  renderRecents();
}

function renderRecents() {
  const list = readJson(KEYS.recents, []);
  const box = $('recents');
  if (!list.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  $('recents-list').innerHTML = list
    .map(
      (r, i) => `
      <div class="recent-row" data-recent="${i}">
        <span class="recent-name">${escapeHtml(r.name)}</span>
        <span class="recent-meta">${r.totalSize ? formatBytes(r.totalSize) : 'magnet'}</span>
      </div>
    `
    )
    .join('');
}

function resumeKey(item, idx) {
  const f = item?.files?.[idx];
  return `${item?.infoHash || item?.name || 'local'}::${f?.name || idx}`;
}

function getSavedTime(item, idx) {
  const map = readJson(KEYS.resume, {});
  const t = Number(map[resumeKey(item, idx)] || 0);
  return t >= 10 ? t : 0;
}

function saveTime(item, idx, sec) {
  if (!item || !Number.isFinite(sec) || sec < 10) return;
  const map = readJson(KEYS.resume, {});
  map[resumeKey(item, idx)] = Math.floor(sec);
  const keys = Object.keys(map);
  if (keys.length > 40) delete map[keys[0]];
  writeJson(KEYS.resume, map);
}

function enrichMagnet(m) {
  if (!m) return '';
  // Strip known-dead public WSS tracker so browser console stays spotless
  const cleaned = m.replace(/&tr=wss%3A%2F%2Ftracker\.btorrent\.xyz[^&]*/gi, '').replace(/&tr=wss:\/\/tracker\.btorrent\.xyz[^&]*/gi, '');
  if (cleaned.includes('wss%3A') || cleaned.includes('wss://')) return cleaned;
  return `${cleaned}${WSS_TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}`;
}

function trackerSchemes(item) {
  if (item?.trackerSchemes) return item.trackerSchemes;
  const s = { udp: 0, http: 0, https: 0, wss: 0 };
  for (const t of item?.trackers || []) {
    const k = (String(t).split('://')[0] || '').toLowerCase();
    if (k in s) s[k]++;
  }
  return s;
}

function fastestVideoIdx(files = []) {
  let idx = -1;
  let min = Infinity;
  for (const f of files) {
    if (fileKind(f.name).startsWith('video') && f.length > 0 && f.length < min) {
      min = f.length;
      idx = f.index;
    }
  }
  return idx;
}

function buildCli(item) {
  return item?.magnet ? `npx --yes webtorrent-cli "${item.magnet}" --vlc` : '';
}

function revokeUrls() {
  state.objectUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch {} });
  state.objectUrls = [];
}

function clearTimers() {
  clearInterval(state.resumeTimer);
  clearInterval(state.wtTimer);
  clearInterval(state.wtSearchTimer);
  clearInterval(state.bridgeTimer);
  clearInterval(state.bridgeWaitTimer);
  clearTimeout(state.wtTimeout);
  if (state.bridgeAbort) {
    try { state.bridgeAbort.abort(); } catch {}
  }
  state.resumeTimer = null;
  state.wtTimer = null;
  state.wtSearchTimer = null;
  state.bridgeTimer = null;
  state.bridgeWaitTimer = null;
  state.bridgeAbort = null;
  state.wtTimeout = null;
}

function stripWssTrackers(m) {
  if (!m) return '';
  return m
    .replace(/&tr=wss(?:%3A%2F%2F|:\/\/)[^&]*/gi, '')
    .replace(/\?tr=wss(?:%3A%2F%2F|:\/\/)[^&]*&?/gi, '?')
    .replace(/\?&/, '?');
}

function bridgeAddBody(item) {
  return item.rawBytes ? item.rawBytes : stripWssTrackers(item.magnet);
}

function startBridgeStats(clean, tid, enriched) {
  clearInterval(state.bridgeTimer);
  state.bridgeTimer = setInterval(async () => {
    try {
      const sr = await fetch(`${clean}/torrents/${tid}/stats/v1`);
      if (!sr.ok) return;
      const st = await sr.json();
      const total = st.total_bytes || enriched.totalSize || 1;
      const pct = Math.min(100, Math.round(((st.progress_bytes || 0) / total) * 100));
      const speed = st.live?.download_speed?.human_readable || `${(st.live?.download_speed?.mbps || 0).toFixed(1)} MiB/s`;
      const peers = st.live?.snapshot?.peer_stats?.live || 0;
      const seen = st.live?.snapshot?.peer_stats?.seen || 0;
      const dead = st.live?.snapshot?.peer_stats?.dead || 0;
      const connecting = st.live?.snapshot?.peer_stats?.connecting || 0;
      const peerTxt = peers > 0
        ? `${peers} live`
        : connecting > 0
          ? `${connecting} connecting · ${seen} seen`
          : dead >= seen && seen > 0
            ? `0/${seen} reachable (try Mac bridge)`
            : `${seen} seen`;
      if (st.error) {
        $('now-meta').textContent = `Bridge: ${st.error}`;
      } else {
        $('now-meta').textContent = `${peerTxt} · ${speed} · ${pct}%`;
      }
    } catch {}
  }, 1500);
}

function bridgeFilesFromDetails(clean, tid, details) {
  const rawFiles = details?.files || [];
  return rawFiles.map((f, i) => ({
    index: i,
    name: f.name || (f.components || []).slice(-1)[0] || `file-${i}`,
    path: (f.components || []).join('/') || f.name || `file-${i}`,
    length: f.length || 0,
    directUrl: `${clean}/torrents/${tid}/stream/${i}`,
  }));
}

function setBridgeOnlyFile(clean, tid, fileIdx) {
  return fetch(`${clean}/torrents/${tid}/update_only_files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ only_files: [fileIdx] }),
  }).catch(() => {});
}

function updateBridgeIndicator(status = null) {
  const dot = $('wasm-dot');
  const label = $('wasm-label');
  if (state.bridgeUrl) {
    if (status === 'offline') {
      dot.classList.remove('live');
      label.textContent = 'Bridge offline';
      $('bridge-status').textContent = `Offline: ${state.bridgeUrl}`;
    } else {
      dot.classList.add('live');
      label.textContent = 'Bridge';
      $('bridge-status').textContent = `Connected: ${state.bridgeUrl}`;
    }
  } else if (state.wasm) {
    dot.classList.add('live');
    label.textContent = 'WASM';
    $('bridge-status').textContent = 'No bridge set — browser-only mode active.';
  }
}

function saveBridgePreset(url) {
  const clean = (url || '').replace(/\/+$/, '');
  if (!clean) return;
  const list = readJson(KEYS.bridges, []).filter((u) => u !== clean);
  list.unshift(clean);
  writeJson(KEYS.bridges, list.slice(0, 4));
  renderBridgePresets();
}

function renderBridgePresets() {
  const el = $('bridge-presets');
  if (!el) return;
  const list = readJson(KEYS.bridges, []);
  if (!list.length) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = list
    .map((u) => {
      const label = u.includes('onrender.com')
        ? 'Render'
        : u.includes('127.0.0.1') || u.includes('localhost')
          ? 'Mac (local)'
          : u.includes('trycloudflare.com')
            ? 'Mac (Cloudflare)'
            : u.includes('lhr.life')
              ? 'Mac (lhr)'
              : u.replace(/^https?:\/\//, '').slice(0, 20);
      const active = u === state.bridgeUrl ? ' primary' : '';
      return `<button class="chip-btn${active}" type="button" data-preset="${escapeHtml(u)}" style="font-size:0.74rem;padding:4px 9px">${escapeHtml(label)}</button>`;
    })
    .join('');
}

async function testBridge(url, { silent = false } = {}) {
  const clean = (url || '').replace(/\/+$/, '');
  if (!clean) return false;
  if (!silent && /pinggy\.(net|link)/i.test(clean)) {
    $('bridge-status').textContent = 'Pinggy free blocks browsers with an HTML warning page (CORS error). Use local mode (127.0.0.1:3031), Render, or Cloudflare Tunnel.';
    return false;
  }
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), silent ? 12000 : 20000);
    const res = await fetch(`${clean}/torrents`, { method: 'GET', signal: ac.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.bridgeUrl = clean;
    localStorage.setItem(KEYS.bridge, clean);
    saveBridgePreset(clean);
    updateBridgeIndicator('online');
    if (!silent) toast('Bridge connected');
    // If a torrent is already open on screen, send it straight to the newly connected bridge
    if (state.current && state.current.source !== 'local' && !$('player-view').classList.contains('hidden')) {
      if (state.current.source !== 'bridge' || !String(state.current.files?.[state.activeIdx]?.directUrl || '').startsWith(clean)) {
        if (!silent && $('settings-dialog').open) $('settings-dialog').close();
        playViaBridge(state.current, state.activeIdx);
      }
    }
    return true;
  } catch (err) {
    if (!silent) {
      $('bridge-status').textContent = `Unreachable (${err.message || 'CORS / offline'})`;
    } else if (state.bridgeUrl === clean) {
      updateBridgeIndicator('offline');
    }
    return false;
  }
}

async function removeCurrentFromBridge() {
  const item = state.current;
  if (!item || item.source !== 'bridge' || !state.bridgeUrl || item.bridgeId === undefined) return;
  try {
    await fetch(`${state.bridgeUrl}/torrents/${item.bridgeId}/delete`, { method: 'POST' });
    toast('Removed from bridge');
  } catch {
    toast('Could not reach bridge');
  }
  showHome();
}

async function playViaBridge(item, idx = null) {
  const clean = state.bridgeUrl;
  if (!clean) return false;
  clearTimers();
  showPlayerView();
  $('swarm-actions').classList.add('hidden');
  const hasMeta = Boolean(item.rawBytes);
  const baseMsg = hasMeta
    ? 'Uploading .torrent metadata to bridge…'
    : 'Resolving magnet metadata from TCP/UDP/DHT peers…';
  showOverlay('Adding to bridge…', baseMsg, true);

  let secs = 0;
  state.bridgeWaitTimer = setInterval(() => {
    secs += 1;
    if (!$('swarm-overlay').classList.contains('hidden')) {
      const hint = !hasMeta && secs >= 12
        ? ' — tip: drop the .torrent file directly for instant load.'
        : '';
      $('swarm-detail').textContent = `${baseMsg} (${secs}s)${hint}`;
    } else {
      clearInterval(state.bridgeWaitTimer);
    }
  }, 1000);

  const ac = new AbortController();
  state.bridgeAbort = ac;
  const abortTimer = setTimeout(() => ac.abort(), 50000);

  try {
    let tid = null;
    let details = null;

    // Reuse torrent if it is already loaded on the bridge
    if (item.infoHash) {
      try {
        const lr = await fetch(`${clean}/torrents`, { signal: ac.signal });
        if (lr.ok) {
          const list = await lr.json();
          const match = (list.torrents || []).find(
            (t) => String(t.info_hash || '').toLowerCase() === item.infoHash.toLowerCase()
          );
          if (match) {
            const dr = await fetch(`${clean}/torrents/${match.id}`, { signal: ac.signal });
            if (dr.ok) {
              tid = match.id;
              details = await dr.json();
            }
          }
        }
      } catch {}
    }

    if (tid === null) {
      const params = new URLSearchParams({ overwrite: 'true' });
      if (hasMeta && idx !== null && idx >= 0 && item.files?.[idx]) {
        params.set('only_files', String(idx));
      }
      const res = await fetch(`${clean}/torrents?${params.toString()}`, {
        method: 'POST',
        body: bridgeAddBody(item),
        signal: ac.signal,
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`Bridge HTTP ${res.status}${txt ? `: ${txt.slice(0, 140)}` : ''}`);
      }
      const data = await res.json();
      tid = data.id;
      details = data.details || {};
    }

    clearTimeout(abortTimer);
    clearInterval(state.bridgeWaitTimer);
    state.bridgeAbort = null;

    const files = bridgeFilesFromDetails(clean, tid, details);
    const enriched = {
      ...item,
      id: `bridge-${tid}`,
      bridgeId: tid,
      name: details?.name || item.name,
      files: files.length ? files : item.files,
      totalSize: files.reduce((a, b) => a + b.length, 0) || item.totalSize,
      source: 'bridge',
    };
    state.current = enriched;
    state.fastestIdx = fastestVideoIdx(enriched.files);
    state.activeIdx = idx !== null && enriched.files[idx]
      ? idx
      : (state.fastestIdx >= 0 ? state.fastestIdx : 0);
    state.episodesOpen = enriched.files.length > 1;
    renderEpisodes();
    saveRecent(enriched);

    const f = enriched.files[state.activeIdx];
    if (!f) {
      $('swarm-actions').classList.remove('hidden');
      showOverlay('No playable video found', 'This torrent has no supported video files.');
      return true;
    }

    // Focus download on the active file so free-tier bridges stay within RAM/disk
    setBridgeOnlyFile(clean, tid, f.index);

    $('now-playing').textContent = f.name;
    hideOverlay();
    playDirect(enriched, state.activeIdx);
    return true;
  } catch (err) {
    clearTimeout(abortTimer);
    clearInterval(state.bridgeWaitTimer);
    state.bridgeAbort = null;
    $('swarm-actions').classList.remove('hidden');
    if (err?.name === 'AbortError') {
      showOverlay(
        'Metadata timed out (50s)',
        hasMeta
          ? 'The bridge took too long to add this .torrent. Check Render Logs or retry.'
          : 'No TCP/UDP peers responded with magnet metadata in 50s. Drop the .torrent file directly to skip metadata lookup, or check if this torrent has active seeders.'
      );
    } else {
      showOverlay('Bridge error', `${err.message}. Check Info → Bridge or Render Logs.`);
    }
    return true;
  }
}

function showOverlay(title, detail, searching = false) {
  const el = $('swarm-status');
  el.innerHTML = searching
    ? `<span class="pulse-dot" aria-hidden="true"></span>${escapeHtml(title)}`
    : escapeHtml(title);
  $('swarm-detail').textContent = detail;
  $('retry-webrtc-btn').textContent = state.bridgeUrl ? 'Retry via Bridge' : 'Try WebRTC';
  if (!searching) $('swarm-actions').classList.remove('hidden');
  $('swarm-overlay').classList.remove('hidden');
}

function hideOverlay() {
  $('swarm-overlay').classList.add('hidden');
}

function showHome() {
  clearTimers();
  const v = $('video-player');
  v.onerror = null;
  v.onwaiting = null;
  v.pause();
  v.removeAttribute('src');
  v.load();
  hideOverlay();
  state.current = null;
  $('remove-bridge-btn').classList.add('hidden');
  $('player-view').classList.add('hidden');
  $('home-view').classList.remove('hidden');
  try {
    const u = new URL(location.href);
    u.searchParams.delete('magnet');
    history.replaceState(null, '', u.toString());
  } catch {}
}

function showPlayerView() {
  $('home-view').classList.add('hidden');
  $('player-view').classList.remove('hidden');
}

function attachSubtitles() {
  const v = $('video-player');
  v.querySelectorAll('track').forEach((t) => t.remove());
  if (state.subUrl) {
    const tr = document.createElement('track');
    tr.kind = 'subtitles';
    tr.label = 'Subtitle';
    tr.srclang = 'en';
    tr.src = state.subUrl;
    tr.default = true;
    v.appendChild(tr);
  }
}

function renderEpisodes() {
  const item = state.current;
  const files = item?.files || [];
  const toggleBtn = $('episodes-toggle-btn');
  const panel = $('episodes');

  if (files.length <= 1) {
    toggleBtn.classList.add('hidden');
    panel.classList.add('hidden');
    return;
  }

  toggleBtn.classList.remove('hidden');
  const visibleVideos = files.filter((f) => fileKind(f.name) !== 'other' || f.length >= 1_000_000);
  const hasJunk = files.length > visibleVideos.length;
  toggleBtn.textContent = `${visibleVideos.length} files`;
  $('episodes-count').textContent = state.showAllFiles ? `All ${files.length} files` : `${visibleVideos.length} media files`;
  $('toggle-all-btn').classList.toggle('hidden', !hasJunk);
  $('toggle-all-btn').textContent = state.showAllFiles ? 'Media only' : `Show all (${files.length})`;

  const list = state.showAllFiles || !hasJunk ? files : visibleVideos;
  $('episodes-list').innerHTML = list
    .map(
      (f) => `
      <div class="ep-row ${f.index === state.activeIdx ? 'active' : ''}" data-idx="${f.index}">
        <span class="ep-name" title="${escapeHtml(f.path || f.name)}">${escapeHtml(f.name)}</span>
        <span class="ep-meta">
          ${f.index === state.fastestIdx ? '<span class="ep-fast">fastest</span>' : ''}
          <span>${formatBytes(f.length)}</span>
        </span>
      </div>
    `
    )
    .join('');

  panel.classList.toggle('hidden', !state.episodesOpen);
}

function startResumeTracker(item, idx) {
  const v = $('video-player');
  const saved = getSavedTime(item, idx);
  v.onloadedmetadata = () => {
    if (saved > 0 && saved < (v.duration || Infinity) - 10) {
      v.currentTime = saved;
      toast(`Resumed at ${formatTime(saved)}`);
    }
  };
  clearInterval(state.resumeTimer);
  state.resumeTimer = setInterval(() => {
    if (!v.paused && v.currentTime >= 10) saveTime(item, idx, v.currentTime);
  }, 5000);
}

async function loadWebTorrent() {
  if (window.WebTorrent && typeof window.WebTorrent === 'function') {
    return window.WebTorrent;
  }
  const mod = await import('https://cdn.jsdelivr.net/npm/webtorrent@2/dist/webtorrent.min.js');
  const Ctor = mod.default || mod.WebTorrent;
  if (typeof Ctor !== 'function') {
    throw new Error('WebTorrent module did not export a constructor');
  }
  window.WebTorrent = Ctor;
  return Ctor;
}

async function startWebRtc(item, idx) {
  clearTimers();
  const s = trackerSchemes(item);
  $('copy-cli-btn').classList.remove('hidden');
  $('download-btn').classList.add('hidden');

  const baseMsg = s.udp > 0 && s.wss === 0
    ? `${s.udp} UDP tracker(s), 0 WebRTC trackers. Checking browser peers…`
    : 'Connecting via WebRTC P2P swarm…';
  showOverlay('Searching peers…', baseMsg, true);

  let secs = 0;
  state.wtSearchTimer = setInterval(() => {
    secs += 1;
    if (!$('swarm-overlay').classList.contains('hidden')) {
      $('swarm-detail').textContent = `${baseMsg} (${secs}s)`;
    } else {
      clearInterval(state.wtSearchTimer);
    }
  }, 1000);

  try {
    const WebTorrent = await loadWebTorrent();
    if (!state.wtClient) {
      state.wtClient = new WebTorrent();
      state.wtClient.on('error', (err) => {
        if (state.current === item && !$('swarm-overlay').classList.contains('hidden')) {
          showOverlay('Swarm error', err?.message || 'Could not join swarm.');
        }
      });
    }

    const targetMagnet = enrichMagnet(item.magnet);
    const existing = state.wtClient.torrents.find((t) => t.infoHash === item.infoHash);
    const onTorrent = (torrent) => {
      clearInterval(state.wtSearchTimer);
      clearTimeout(state.wtTimeout);
      if (!item.files?.length) {
        item.files = torrent.files.map((f, i) => ({ index: i, name: f.name, path: f.path, length: f.length }));
        item.totalSize = torrent.length;
        item.name = torrent.name || item.name;
        state.fastestIdx = fastestVideoIdx(item.files);
        state.activeIdx = state.fastestIdx >= 0 ? state.fastestIdx : 0;
        renderEpisodes();
      }
      const chosen = torrent.files[idx] || torrent.files[state.activeIdx] || torrent.files.find((f) => fileKind(f.name).startsWith('video')) || torrent.files[0];
      if (!chosen) {
        showOverlay('No playable video found', 'This torrent contains no supported video files.');
        return;
      }
      $('now-playing').textContent = chosen.name;
      const v = $('video-player');
      attachSubtitles();
      hideOverlay();
      if (typeof chosen.streamTo === 'function') {
        chosen.streamTo(v);
      } else if (typeof chosen.getBlobURL === 'function') {
        chosen.getBlobURL((err, url) => {
          if (!err && url) {
            v.src = url;
            v.play().catch(() => {});
          }
        });
      }
      startResumeTracker(item, state.activeIdx);

      state.wtTimer = setInterval(() => {
        if (torrent.destroyed) return clearInterval(state.wtTimer);
        $('now-meta').textContent = `${torrent.numPeers} peers · ${formatSpeed(torrent.downloadSpeed)} · ${Math.round(torrent.progress * 100)}%`;
      }, 1000);
    };

    if (existing) onTorrent(existing);
    else {
      const t = state.wtClient.add(targetMagnet, { announce: WSS_TRACKERS }, onTorrent);
      t.on('error', (err) => {
        clearInterval(state.wtSearchTimer);
        showOverlay('Torrent error', err?.message || 'Failed to read torrent.');
      });
    }

    state.wtTimeout = setTimeout(() => {
      clearInterval(state.wtSearchTimer);
      if (state.current === item && !$('swarm-overlay').classList.contains('hidden')) {
        showOverlay(
          'No WebRTC peers found',
          s.udp > 0 && s.wss === 0
            ? `This torrent only has UDP/HTTPS trackers (${s.udp} UDP, 0 WSS). Browsers cannot connect to UDP seeders directly — click Copy VLC cmd to play instantly.`
            : 'No browser-compatible WebRTC peers are seeding this torrent right now. Click Copy VLC cmd to play via desktop.'
        );
      }
    }, 10000);
  } catch (err) {
    clearInterval(state.wtSearchTimer);
    showOverlay('WebRTC unavailable', err?.message || 'Click Copy VLC cmd to stream locally.');
  }
}

function playDirect(item, idx) {
  clearTimers();
  hideOverlay();
  $('copy-cli-btn').classList.add('hidden');

  const f = item.files?.[idx];
  const url = f?.blobUrl || f?.directUrl || '';
  if (!url) return startWebRtc(item, idx);

  const v = $('video-player');
  v.onerror = () => {
    const isMkv = /\.mkv$/i.test(f?.name || '');
    showOverlay(
      isMkv ? 'Browser could not decode this MKV' : 'Playback error',
      isMkv
        ? 'Chrome/Safari cannot always play MKV or AC-3/HEVC tracks inline. Click Download or Copy VLC cmd to play smoothly.'
        : 'Stream could not start. Check your bridge connection or click Download / Copy VLC cmd.'
    );
    $('copy-cli-btn').classList.remove('hidden');
  };
  v.onwaiting = () => {
    if (item.source === 'bridge' && !$('now-meta').textContent.includes('buffering')) {
      $('now-meta').textContent = `${$('now-meta').textContent || 'Connecting'} · buffering…`;
    }
  };
  v.src = url;
  attachSubtitles();

  const dl = $('download-btn');
  dl.href = url;
  dl.download = f?.name || 'video';
  dl.classList.remove('hidden');
  $('remove-bridge-btn').classList.toggle('hidden', item.source !== 'bridge');

  startResumeTracker(item, idx);
  v.play().catch(() => {});
  if (item.source === 'bridge' && state.bridgeUrl && item.bridgeId !== undefined) {
    startBridgeStats(state.bridgeUrl, item.bridgeId, item);
  }
}

function openItem(item, idx = null) {
  state.current = item;
  state.fastestIdx = fastestVideoIdx(item.files || []);
  state.activeIdx = idx !== null ? idx : (state.fastestIdx >= 0 ? state.fastestIdx : 0);
  state.showAllFiles = false;
  state.episodesOpen = (item.files?.length || 0) > 1;

  const f = item.files?.[state.activeIdx];
  $('now-playing').textContent = f?.name || item.name || 'Playing';
  const meta = [];
  if (f?.length) meta.push(formatBytes(f.length));
  else if (item.totalSize) meta.push(formatBytes(item.totalSize));
  if (item.trackers?.length) meta.push(`${item.trackers.length} trackers`);
  $('now-meta').textContent = meta.join(' · ');

  showPlayerView();
  renderEpisodes();
  saveRecent(item);

  if (item.source === 'local' || item.source === 'bridge') {
    playDirect(item, state.activeIdx);
  } else if (state.bridgeUrl) {
    playViaBridge(item, state.activeIdx);
  } else {
    const s = trackerSchemes(item);
    $('copy-cli-btn').classList.remove('hidden');
    if (s.udp > 0 && s.wss === 0) {
      showOverlay(
        'UDP torrent detected',
        `${s.udp} UDP tracker(s), 0 WebRTC trackers. Add a free rqbit Bridge URL in Info → Bridge to play inside this site, or click Copy VLC cmd.`
      );
    } else {
      startWebRtc(item, state.activeIdx);
    }
  }
}

async function handleMagnet(raw) {
  let p;
  try {
    p = parseMagnet(raw);
  } catch (err) {
    toast(err.message);
    return;
  }
  try {
    const u = new URL(location.href);
    u.searchParams.set('magnet', p.magnet);
    history.replaceState(null, '', u.toString());
  } catch {}
  openItem({
    id: p.infoHash,
    infoHash: p.infoHash,
    name: p.name,
    magnet: enrichMagnet(p.magnet),
    trackers: p.trackers,
    files: [],
    totalSize: 0,
    source: 'torrent',
  });
}

async function handleTorrent(file) {
  if (!file) return;
  try {
    const raw = new Uint8Array(await file.arrayBuffer());
    if (!wasmValidateBencode(raw)) {
      toast('Invalid .torrent file (rejected by WASM validator)');
      return;
    }
    const p = await parseTorrentFile(file);
    openItem({ ...p, source: 'torrent' });
  } catch (err) {
    toast(`Invalid .torrent: ${err.message}`);
  }
}

function handleLocal(file) {
  if (!file) return;
  revokeUrls();
  const blobUrl = URL.createObjectURL(file);
  state.objectUrls.push(blobUrl);
  openItem({
    id: `local-${file.name}`,
    name: file.name,
    infoHash: '',
    magnet: '',
    totalSize: file.size,
    trackers: [],
    source: 'local',
    files: [{ index: 0, name: file.name, path: file.name, length: file.size, blobUrl }],
  });
}

async function handleSub(file) {
  if (!file) return;
  const text = await file.text();
  const vtt = file.name.toLowerCase().endsWith('.srt') ? srtToVtt(text) : text;
  if (state.subUrl) URL.revokeObjectURL(state.subUrl);
  state.subUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
  attachSubtitles();
  toast(`Subtitles loaded: ${file.name}`);
}

function loadDemo() {
  openItem({
    id: 'demo-cc0',
    name: 'Sample video (CC0)',
    infoHash: '',
    magnet: '',
    totalSize: 5_510_872,
    trackers: [],
    source: 'local',
    files: [{
      index: 0,
      name: 'flower.mp4',
      path: 'flower.mp4',
      length: 5_510_872,
      directUrl: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
    }],
  });
}

async function loadCodecs() {
  const probe = await probeBrowserCodecs();
  $('codec-list').innerHTML = probe.codecs
    .map(
      (c) => `
      <div class="codec-item">
        <span>${escapeHtml(c.label)}</span>
        <span class="mono" style="color:${c.native ? 'var(--ok)' : 'var(--ink-3)'}">${c.native ? 'native' : 'unsupported'}</span>
      </div>
    `
    )
    .join('');
}

async function copyCliCommand() {
  const cmd = buildCli(state.current);
  if (!cmd) return toast('Load a torrent or magnet first.');
  await navigator.clipboard?.writeText(cmd);
  toast('Copied VLC stream command');
}

function wire() {
  $('omni-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('magnet-input').value.trim();
    if (!v) {
      toast('Paste a magnet link or drop a .torrent file');
      $('magnet-input').focus();
      return;
    }
    handleMagnet(v);
  });

  $('home-link').addEventListener('click', (e) => { e.preventDefault(); showHome(); });
  $('close-btn').addEventListener('click', showHome);
  $('pick-torrent-btn').addEventListener('click', () => $('torrent-file-input').click());
  $('pick-video-btn').addEventListener('click', () => $('video-file-input').click());
  $('subs-btn').addEventListener('click', () => $('sub-file-input').click());
  $('demo-btn').addEventListener('click', loadDemo);

  $('retry-webrtc-btn').addEventListener('click', () => {
    if (!state.current) return;
    if (state.bridgeUrl && state.current.source !== 'local') playViaBridge(state.current, state.activeIdx);
    else startWebRtc(state.current, state.activeIdx);
  });
  $('overlay-cli-btn').addEventListener('click', copyCliCommand);
  $('copy-cli-btn').addEventListener('click', copyCliCommand);
  $('remove-bridge-btn').addEventListener('click', removeCurrentFromBridge);

  $('torrent-file-input').addEventListener('change', (e) => handleTorrent(e.target.files?.[0]));
  $('video-file-input').addEventListener('change', (e) => handleLocal(e.target.files?.[0]));
  $('sub-file-input').addEventListener('change', (e) => handleSub(e.target.files?.[0]));

  $('episodes-toggle-btn').addEventListener('click', () => {
    state.episodesOpen = !state.episodesOpen;
    $('episodes').classList.toggle('hidden', !state.episodesOpen);
  });
  $('toggle-all-btn').addEventListener('click', () => {
    state.showAllFiles = !state.showAllFiles;
    renderEpisodes();
  });
  $('episodes-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-idx]');
    if (!row || !state.current) return;
    const idx = Number(row.dataset.idx);
    state.activeIdx = idx;
    const f = state.current.files[idx];
    $('now-playing').textContent = f?.name || state.current.name;
    renderEpisodes();
    if (state.current.source === 'bridge' && state.bridgeUrl && state.current.bridgeId !== undefined) {
      setBridgeOnlyFile(state.bridgeUrl, state.current.bridgeId, f?.index ?? idx);
      playDirect(state.current, idx);
    } else if (state.current.source === 'local') {
      playDirect(state.current, idx);
    } else if (state.bridgeUrl) {
      playViaBridge(state.current, idx);
    } else {
      startWebRtc(state.current, idx);
    }
  });

  $('share-btn').addEventListener('click', async () => {
    const url = state.current?.magnet
      ? `${location.origin}${location.pathname}?magnet=${encodeURIComponent(state.current.magnet)}`
      : location.href;
    await navigator.clipboard?.writeText(url);
    toast('Link copied');
  });

  $('speed-select').addEventListener('change', (e) => {
    $('video-player').playbackRate = Number(e.target.value);
  });

  $('recents-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-recent]');
    if (!row) return;
    const item = readJson(KEYS.recents, [])[Number(row.dataset.recent)];
    if (item?.magnet) handleMagnet(item.magnet);
  });
  $('clear-recents-btn').addEventListener('click', () => {
    localStorage.removeItem(KEYS.recents);
    renderRecents();
  });

  const home = $('home-view');
  ['dragenter', 'dragover'].forEach((evt) =>
    document.addEventListener(evt, (e) => { e.preventDefault(); home.classList.add('dragover'); })
  );
  ['dragleave', 'drop'].forEach((evt) =>
    document.addEventListener(evt, (e) => { e.preventDefault(); home.classList.remove('dragover'); })
  );
  document.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const low = file.name.toLowerCase();
    if (low.endsWith('.torrent')) handleTorrent(file);
    else if (low.endsWith('.srt') || low.endsWith('.vtt')) handleSub(file);
    else handleLocal(file);
  });

  const dlg = $('settings-dialog');
  $('settings-btn').addEventListener('click', () => {
    $('bridge-url-input').value = state.bridgeUrl || '';
    renderBridgePresets();
    dlg.showModal();
  });
  $('bridge-presets').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (!btn) return;
    const u = btn.dataset.preset;
    $('bridge-url-input').value = u;
    testBridge(u);
  });
  $('copy-bridge-link-btn').addEventListener('click', async () => {
    const u = ($('bridge-url-input').value.trim() || state.bridgeUrl || '').replace(/\/+$/, '');
    if (!u) return toast('Save a bridge URL first');
    const link = `${location.origin}${location.pathname}?bridge=${encodeURIComponent(u)}`;
    await navigator.clipboard?.writeText(link);
    toast('Auto-connect link copied');
  });
  $('save-bridge-btn').addEventListener('click', () => {
    const u = $('bridge-url-input').value.trim();
    if (!u) return toast('Enter your https:// rqbit bridge URL');
    testBridge(u);
  });
  $('clear-bridge-btn').addEventListener('click', () => {
    state.bridgeUrl = '';
    localStorage.removeItem(KEYS.bridge);
    $('bridge-url-input').value = '';
    updateBridgeIndicator();
    toast('Bridge cleared');
  });
  dlg.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      dlg.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const k = tab.dataset.tab;
      ['about', 'bridge', 'codecs', 'keys'].forEach((n) => $(`tab-${n}`).classList.toggle('hidden', n !== k));
    });
  });

  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    const v = $('video-player');
    if (v.classList.contains('hidden') || !v.src) return;
    const k = e.key.toLowerCase();
    if (e.key === ' ') { e.preventDefault(); v.paused ? v.play() : v.pause(); }
    else if (e.key === 'ArrowRight' || k === 'l') v.currentTime += 10;
    else if (e.key === 'ArrowLeft' || k === 'j') v.currentTime = Math.max(0, v.currentTime - 10);
    else if (e.key === 'ArrowUp') { e.preventDefault(); v.volume = Math.min(1, v.volume + 0.1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); v.volume = Math.max(0, v.volume - 0.1); }
    else if (k === 'm') v.muted = !v.muted;
    else if (k === 'f') document.fullscreenElement ? document.exitFullscreen() : v.requestFullscreen?.();
    else if (k === 'p') document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture?.().catch(() => {});
    else if (k === 's') $('sub-file-input').click();
    else if (e.key === ']') { v.playbackRate = Math.min(2, +(v.playbackRate + 0.25).toFixed(2)); $('speed-select').value = String(v.playbackRate); toast(`${v.playbackRate}×`); }
    else if (e.key === '[') { v.playbackRate = Math.max(0.75, +(v.playbackRate - 0.25).toFixed(2)); $('speed-select').value = String(v.playbackRate); toast(`${v.playbackRate}×`); }
  });
}

(async function init() {
  wire();
  renderRecents();
  loadCodecs();
  await loadWasmCore();

  const params = new URLSearchParams(location.search);
  const bridgeParam = params.get('bridge');
  const isLocalHost = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  const bridgeRe = isLocalHost
    ? /^https?:\/\/[^/\s]+/i
    : /^https:\/\/[^/\s]+/i;
  if (bridgeParam && bridgeRe.test(bridgeParam.trim())) {
    const cleanBridge = bridgeParam.trim().replace(/\/+$/, '');
    state.bridgeUrl = cleanBridge;
    localStorage.setItem(KEYS.bridge, cleanBridge);
    params.delete('bridge');
    try {
      const qs = params.toString();
      history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}`);
    } catch {}
    updateBridgeIndicator('online');
    testBridge(cleanBridge, { silent: false });
  } else {
    updateBridgeIndicator();
    if (state.bridgeUrl) testBridge(state.bridgeUrl, { silent: true });
  }

  try {
    const mag = params.get('magnet');
    if (mag) handleMagnet(mag);
  } catch {}
})();
