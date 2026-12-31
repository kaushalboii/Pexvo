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
  clearTimeout(state.wtTimeout);
  state.resumeTimer = null;
  state.wtTimer = null;
  state.wtSearchTimer = null;
  state.bridgeTimer = null;
  state.wtTimeout = null;
}

function updateBridgeIndicator() {
  if (state.bridgeUrl) {
    $('wasm-dot').classList.add('live');
    $('wasm-label').textContent = 'Bridge';
    $('bridge-status').textContent = `Active: ${state.bridgeUrl}`;
  } else if (state.wasm) {
    $('wasm-dot').classList.add('live');
    $('wasm-label').textContent = 'WASM';
    $('bridge-status').textContent = 'No bridge set — browser-only mode active.';
  }
}

async function testBridge(url) {
  const clean = url.replace(/\/+$/, '');
  try {
    const res = await fetch(`${clean}/torrents`, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.bridgeUrl = clean;
    localStorage.setItem(KEYS.bridge, clean);
    updateBridgeIndicator();
    $('bridge-status').textContent = `Connected: ${clean}`;
    toast('Bridge connected');
    return true;
  } catch (err) {
    $('bridge-status').textContent = `Unreachable (${err.message || 'CORS / offline'})`;
    return false;
  }
}

async function playViaBridge(item, idx = null) {
  const clean = state.bridgeUrl;
  if (!clean) return false;
  clearTimers();
  showPlayerView();
  showOverlay('Adding to bridge…', 'Connecting to TCP/UDP/DHT swarm via your rqbit bridge…', true);

  try {
    const res = await fetch(`${clean}/torrents?overwrite=true`, {
      method: 'POST',
      body: item.rawBytes ? item.rawBytes : item.magnet,
    });
    if (!res.ok) throw new Error(`Bridge HTTP ${res.status}`);
    const data = await res.json();
    const tid = data.id;
    const rawFiles = data.details?.files || [];
    const files = rawFiles.map((f, i) => ({
      index: i,
      name: f.name || (f.components || []).slice(-1)[0] || `file-${i}`,
      path: (f.components || []).join('/') || f.name || `file-${i}`,
      length: f.length || 0,
      directUrl: `${clean}/torrents/${tid}/stream/${i}`,
    }));

    const enriched = {
      ...item,
      id: `bridge-${tid}`,
      bridgeId: tid,
      name: data.details?.name || item.name,
      files: files.length ? files : item.files,
      totalSize: files.reduce((a, b) => a + b.length, 0) || item.totalSize,
      source: 'bridge',
    };
    state.current = enriched;
    state.fastestIdx = fastestVideoIdx(enriched.files);
    state.activeIdx = idx !== null ? idx : (state.fastestIdx >= 0 ? state.fastestIdx : 0);
    state.episodesOpen = enriched.files.length > 1;
    renderEpisodes();
    saveRecent(enriched);

    const f = enriched.files[state.activeIdx];
    if (!f) {
      showOverlay('No playable video found', 'This torrent has no supported video files.');
      return true;
    }
    $('now-playing').textContent = f.name;
    hideOverlay();
    playDirect(enriched, state.activeIdx);

    state.bridgeTimer = setInterval(async () => {
      try {
        const sr = await fetch(`${clean}/torrents/${tid}/stats/v1`);
        if (!sr.ok) return;
        const st = await sr.json();
        const total = st.total_bytes || enriched.totalSize || 1;
        const pct = Math.min(100, Math.round(((st.progress_bytes || 0) / total) * 100));
        const speed = (st.live?.download_speed?.mbps || 0).toFixed(1);
        const peers = st.live?.snapshot?.peer_stats?.live || 0;
        $('now-meta').textContent = `${peers} peers · ${speed} MB/s · ${pct}%`;
      } catch {}
    }, 1500);
    return true;
  } catch (err) {
    showOverlay('Bridge error', `${err.message}. Check your bridge URL in Info → Bridge.`);
    return true;
  }
}

function showOverlay(title, detail, searching = false) {
  const el = $('swarm-status');
  el.innerHTML = searching
    ? `<span class="pulse-dot" aria-hidden="true"></span>${escapeHtml(title)}`
    : escapeHtml(title);
  $('swarm-detail').textContent = detail;
  $('swarm-overlay').classList.remove('hidden');
}

function hideOverlay() {
  $('swarm-overlay').classList.add('hidden');
}

function showHome() {
  clearTimers();
  const v = $('video-player');
  v.pause();
  v.removeAttribute('src');
  v.load();
  hideOverlay();
  state.current = null;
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
  v.src = url;
  attachSubtitles();

  const dl = $('download-btn');
  dl.href = url;
  dl.download = f?.name || 'video';
  dl.classList.remove('hidden');

  startResumeTracker(item, idx);
  v.play().catch(() => {});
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

  $('retry-webrtc-btn').addEventListener('click', () => state.current && startWebRtc(state.current, state.activeIdx));
  $('overlay-cli-btn').addEventListener('click', copyCliCommand);
  $('copy-cli-btn').addEventListener('click', copyCliCommand);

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
    if (state.current.source === 'local' || state.current.source === 'bridge') playDirect(state.current, idx);
    else startWebRtc(state.current, idx);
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
    dlg.showModal();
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
  updateBridgeIndicator();

  try {
    const mag = new URLSearchParams(location.search).get('magnet');
    if (mag) handleMagnet(mag);
  } catch {}
})();
