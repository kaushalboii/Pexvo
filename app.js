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
  backend: 'pexvo.backendUrl',
  recents: 'pexvo.recents.v1',
  resume: 'pexvo.resume.v1',
};

const WSS_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.webtorrent.dev',
];

const state = {
  backendUrl: localStorage.getItem(KEYS.backend) || '',
  backend: null,
  current: null,
  activeIdx: 0,
  fastestIdx: -1,
  showAllFiles: false,
  episodesOpen: false,
  subUrl: null,
  objectUrls: [],
  wtClient: null,
  wtTimer: null,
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
  if (m.includes('wss%3A') || m.includes('wss://')) return m;
  return `${m}${WSS_TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}`;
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
  state.resumeTimer = null;
  state.wtTimer = null;
}

function showOverlay(title, detail) {
  $('swarm-status').textContent = title;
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

function updateEngineIndicator() {
  const dot = $('engine-dot');
  const label = $('engine-label');
  dot.className = 'dot';
  if (state.backend) {
    dot.classList.add(String(state.backend.engine).toLowerCase().includes('blood') ? 'accent' : 'live');
    label.textContent = state.backend.engine;
  } else {
    label.textContent = 'Settings';
  }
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

async function startOwnWebRtc(item, idx) {
  clearTimers();
  const s = trackerSchemes(item);
  $('copy-cli-btn').classList.remove('hidden');
  $('download-btn').classList.add('hidden');

  showOverlay(
    'Searching peers…',
    s.udp > 0 && s.wss === 0
      ? `Found ${s.udp} UDP tracker(s) and 0 WebRTC trackers. Browsers cannot talk to UDP directly — trying WSS bridge peers, or copy the VLC command / connect your Pexvo server.`
      : 'Connecting directly via Pexvo WebRTC P2P swarm…'
  );

  try {
    if (!window.WebTorrent) {
      await new Promise((resolve, reject) => {
        const sc = document.createElement('script');
        sc.src = 'https://cdn.jsdelivr.net/npm/webtorrent@2/dist/webtorrent.min.js';
        sc.onload = resolve;
        sc.onerror = () => reject(new Error('Could not load WebRTC module'));
        document.head.appendChild(sc);
      });
    }
    if (!state.wtClient) state.wtClient = new window.WebTorrent();

    const targetMagnet = enrichMagnet(item.magnet);
    const existing = state.wtClient.torrents.find((t) => t.infoHash === item.infoHash);
    const onTorrent = (torrent) => {
      if (!item.files?.length) {
        item.files = torrent.files.map((f, i) => ({ index: i, name: f.name, path: f.path, length: f.length }));
        item.totalSize = torrent.length;
        item.name = torrent.name || item.name;
        state.fastestIdx = fastestVideoIdx(item.files);
        state.activeIdx = state.fastestIdx >= 0 ? state.fastestIdx : 0;
        renderEpisodes();
      }
      const chosen = torrent.files[idx] || torrent.files[state.activeIdx] || torrent.files.find((f) => fileKind(f.name).startsWith('video')) || torrent.files[0];
      if (!chosen) return;
      $('now-playing').textContent = chosen.name;
      const v = $('video-player');
      attachSubtitles();
      hideOverlay();
      if (typeof chosen.streamTo === 'function') chosen.streamTo(v);
      else if (typeof chosen.renderTo === 'function') chosen.renderTo('#video-player', { autoplay: true });
      startResumeTracker(item, state.activeIdx);

      state.wtTimer = setInterval(() => {
        if (torrent.destroyed) return clearInterval(state.wtTimer);
        $('now-meta').textContent = `${torrent.numPeers} peers · ${formatSpeed(torrent.downloadSpeed)} · ${Math.round(torrent.progress * 100)}%`;
      }, 1000);
    };

    if (existing) onTorrent(existing);
    else state.wtClient.add(targetMagnet, onTorrent);

    // Clear honest timeout if 0 WebRTC peers exist
    setTimeout(() => {
      if (state.current === item && !$('swarm-overlay').classList.contains('hidden')) {
        showOverlay(
          'No WebRTC peers found',
          s.udp > 0 && s.wss === 0
            ? `This torrent only uses UDP/HTTPS trackers (${s.udp} UDP, 0 WSS), which browsers cannot reach directly. Stream it instantly with the VLC command or your own Pexvo Rust/Blood server.`
            : 'No browser-compatible peers are seeding right now. Try the VLC command or your own Pexvo Rust/Blood server.'
        );
      }
    }, 9000);
  } catch (err) {
    showOverlay('WebRTC unavailable', err.message || 'Use the VLC command or your own Pexvo server.');
  }
}

function playDirect(item, idx) {
  clearTimers();
  hideOverlay();
  $('copy-cli-btn').classList.add('hidden');

  const f = item.files?.[idx];
  const url = f?.blobUrl || f?.directUrl || (state.backend && item.source === 'backend'
    ? `${state.backendUrl}/api/stream?id=${encodeURIComponent(item.id)}&fileIndex=${idx}`
    : '');
  if (!url) return startOwnWebRtc(item, idx);

  const v = $('video-player');
  v.src = url;
  attachSubtitles();

  const dl = $('download-btn');
  dl.href = f?.blobUrl || f?.directUrl || `${state.backendUrl}/api/download?id=${encodeURIComponent(item.id)}&fileIndex=${idx}`;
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

  if (item.source === 'local' || item.source === 'backend') {
    playDirect(item, state.activeIdx);
  } else {
    // Pure Pexvo flow: try backend if connected, otherwise inspect & run our own WebRTC engine
    const s = trackerSchemes(item);
    $('copy-cli-btn').classList.remove('hidden');
    if (s.udp > 0 && s.wss === 0) {
      showOverlay(
        'UDP torrent detected',
        `${s.udp} UDP tracker(s), 0 WebRTC (WSS) trackers. Browsers cannot open UDP sockets directly. Run the VLC command for instant streaming, connect your own Pexvo server (./start.sh rust), or try WebRTC anyway.`
      );
    } else {
      startOwnWebRtc(item, state.activeIdx);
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

async function loadDemo() {
  if (state.backend) {
    try {
      const r = await fetch(`${state.backendUrl}/api/sample`, { method: 'POST' });
      if (r.ok) {
        const d = await r.json();
        openItem({ ...d, source: 'backend' });
        return;
      }
    } catch {}
  }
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

async function probeBackend(url, silent = false) {
  const clean = url.replace(/\/+$/, '');
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    const t0 = performance.now();
    const res = await fetch(`${clean}/api/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rtt = (performance.now() - t0).toFixed(1);
    state.backendUrl = clean;
    state.backend = data;
    localStorage.setItem(KEYS.backend, clean);
    updateEngineIndicator();
    if (!silent) {
      $('backend-status').textContent = `Connected: ${data.engine} (${rtt} ms)`;
      toast(`Connected to ${data.engine}`);
    }
    return true;
  } catch {
    if (!silent) $('backend-status').textContent = 'Could not reach server — staying in browser mode.';
    return false;
  }
}

async function loadBenchmarks() {
  try {
    const res = await fetch('bench-results.json', { cache: 'no-store' });
    const data = await res.json();
    const r = data.engines?.rust;
    const b = data.engines?.blood;
    if (!r || !b) return;
    const rows = [
      ['HTTP 206 Range', 'MB/s', r.range_mb_s, b.range_mb_s],
      ['Health throughput', 'req/s', r.health_rps, b.health_rps],
      ['SHA-1 (40 MB)', 'MB/s', r.sha1_mb_s, b.sha1_mb_s],
      ['Bencode validate', 'ops/s', r.bencode_ops_s, b.bencode_ops_s],
      ['Peak RSS', 'MB', r.rss_after_mb || r.rss_mb, b.rss_after_mb || b.rss_mb],
    ];
    $('bench-list').innerHTML = rows
      .map(([label, unit, rv, bv]) => {
        const max = Math.max(rv, bv, 1);
        const fmt = (v) => (v >= 100 ? v.toFixed(0) : v.toFixed(1));
        return `
          <div class="bench-row">
            <div class="bench-head"><span>${label}</span><span class="mono muted">${unit}</span></div>
            <div class="bar-line"><span>Rust</span><div class="bar-track"><div class="bar-fill rust" style="width:${(rv/max*100).toFixed(1)}%"></div></div><span style="text-align:right">${fmt(rv)}</span></div>
            <div class="bar-line"><span>Blood</span><div class="bar-track"><div class="bar-fill blood" style="width:${(bv/max*100).toFixed(1)}%"></div></div><span style="text-align:right">${fmt(bv)}</span></div>
          </div>
        `;
      })
      .join('');
  } catch {
    $('bench-list').innerHTML = `<div class="muted" style="font-size:0.8rem">No benchmark data found.</div>`;
  }
}

async function loadCodecs() {
  const probe = await probeBrowserCodecs();
  $('codec-list').innerHTML = probe.codecs
    .map(
      (c) => `
      <div class="codec-item">
        <span>${escapeHtml(c.label)}</span>
        <span class="mono" style="color:${c.native ? 'var(--ok)' : 'var(--ink-3)'}">${c.native ? 'native' : 'server'}</span>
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

  $('retry-webrtc-btn').addEventListener('click', () => state.current && startOwnWebRtc(state.current, state.activeIdx));
  $('overlay-cli-btn').addEventListener('click', copyCliCommand);
  $('copy-cli-btn').addEventListener('click', copyCliCommand);
  $('overlay-server-btn').addEventListener('click', () => {
    $('backend-url-input').value = state.backendUrl || 'http://127.0.0.1:8080';
    $('settings-dialog').showModal();
  });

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
    if (state.current.source === 'local' || state.current.source === 'backend') playDirect(state.current, idx);
    else startOwnWebRtc(state.current, idx);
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
    $('backend-url-input').value = state.backendUrl || 'http://127.0.0.1:8080';
    dlg.showModal();
  });
  $('connect-btn').addEventListener('click', () => {
    const u = $('backend-url-input').value.trim();
    if (u) probeBackend(u, false);
  });
  $('use-browser-btn').addEventListener('click', () => {
    state.backend = null;
    localStorage.removeItem(KEYS.backend);
    updateEngineIndicator();
    $('backend-status').textContent = 'Browser mode — no server connected.';
  });

  dlg.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      dlg.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const k = tab.dataset.tab;
      ['engine', 'bench', 'codecs', 'keys'].forEach((n) => $(`tab-${n}`).classList.toggle('hidden', n !== k));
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
  loadBenchmarks();
  loadCodecs();

  const isLocalHost = ['localhost', '127.0.0.1', '0.0.0.0'].includes(location.hostname);
  if (state.backendUrl) {
    await probeBackend(state.backendUrl, true);
  } else if (isLocalHost && location.protocol === 'http:') {
    await probeBackend(location.origin, true);
  }
  updateEngineIndicator();

  try {
    const mag = new URLSearchParams(location.search).get('magnet');
    if (mag) handleMagnet(mag);
  } catch {}
})();
