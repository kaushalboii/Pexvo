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

const STORAGE_KEY = 'pexvo.backendUrl';
const DEFAULT_BACKEND =
  location.protocol === 'http:' && ['localhost', '127.0.0.1', '0.0.0.0'].includes(location.hostname)
    ? location.origin
    : 'http://127.0.0.1:8081';

const DEFAULT_WSS_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.webtorrent.dev',
];

const state = {
  backendUrl: localStorage.getItem(STORAGE_KEY) || '',
  backend: null, // health JSON from Rust or Blood engine
  mode: 'browser', // 'backend' | 'browser'
  playMode: 'instant', // 'instant' (zero-backend embed) | 'webrtc' | 'native'
  current: null, // { id, name, infoHash, magnet, totalSize, trackers, files, source }
  activeFileIndex: 0,
  transcode: false,
  sse: null,
  objectUrls: [],
  subTrackUrl: null,
  probe: null,
  wtClient: null,
  wtTimer: null,
  embedSdkLoaded: false,
  graceTimer: null,
  startedAtMs: 0,
  startupState: 'idle', // idle | warming | playing | buffering | stall
};

const $ = (id) => document.getElementById(id);

function toast(msg, ms = 3000) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function revokeObjectUrls() {
  for (const url of state.objectUrls) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  state.objectUrls = [];
}

function closeSse() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
}

function clearWebRtcTimer() {
  if (state.wtTimer) {
    clearInterval(state.wtTimer);
    state.wtTimer = null;
  }
}

function clearGraceWatchdog() {
  if (state.graceTimer) {
    clearTimeout(state.graceTimer);
    state.graceTimer = null;
  }
}

function startGraceWatchdog(label = 'stream') {
  clearGraceWatchdog();
  state.startedAtMs = performance.now();
  state.startupState = 'warming';
  // Webtor-style startup grace watchdog: warns & offers instant switch if buffering > 9s
  state.graceTimer = setTimeout(() => {
    if (state.startupState === 'warming' || state.startupState === 'buffering') {
      state.startupState = 'stall';
      setPipeline({
        peersText: 'Slow Start',
        peersSub: 'Finding faster peers…',
        cachePct: Number($('pipe-cache-val').textContent.replace('%', '')) || 15,
        cacheSub: `${label} still buffering (>9s)`,
        youText: 'Retry / Switch',
        youSub: 'Try WebRTC P2P or own Rust/Blood backend',
        active: false,
      });
      toast('Startup taking >9s — try switching mode or wait for peer buffer.', 4000);
    }
  }, 9000);
}

function markPlaying(sourceLabel) {
  clearGraceWatchdog();
  const ms = state.startedAtMs ? Math.round(performance.now() - state.startedAtMs) : 0;
  state.startupState = 'playing';
  setPipeline({
    peersText: 'Connected',
    peersSub: sourceLabel,
    cachePct: 100,
    cacheSub: ms > 0 ? `First frame in ${ms} ms` : 'Zero-lag playback',
    youText: 'Playing',
    youSub: 'Unlimited · Smooth stream',
    active: true,
  });
}

function prewarmInstantSdk() {
  // Warm TLS + script cache during browser idle time so dropping a .torrent starts instantly
  const run = () => {
    if (state.mode !== 'backend') {
      ensureEmbedSdk().catch(() => {});
    }
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(run, { timeout: 1500 });
  } else {
    setTimeout(run, 800);
  }
}

function updateEngineBadge() {
  const dot = $('engine-dot');
  const label = $('engine-label');
  dot.className = 'dot';
  if (state.mode === 'backend' && state.backend) {
    const eng = (state.backend.engine || '').toLowerCase();
    if (eng.includes('blood')) {
      dot.classList.add('blood');
      label.textContent = `Blood ${state.backend.version || ''}`.trim();
    } else if (eng.includes('rust')) {
      dot.classList.add('rust');
      label.textContent = `Rust ${state.backend.version || ''}`.trim();
    } else {
      dot.classList.add('live');
      label.textContent = state.backend.engine || 'Backend Live';
    }
  } else {
    dot.classList.add('blood');
    label.textContent = 'Zero-Backend Live';
  }
}

function updatePlayModeButtons() {
  $('mode-instant-btn')?.classList.toggle('active', state.playMode === 'instant');
  $('mode-webrtc-btn')?.classList.toggle('active', state.playMode === 'webrtc');
  $('mode-native-btn')?.classList.toggle('active', state.playMode === 'native');
  const note = $('playback-source-note');
  if (note) {
    note.textContent =
      state.playMode === 'instant'
        ? 'Instant Online · No backend required'
        : state.playMode === 'webrtc'
          ? 'WebRTC P2P · Direct browser swarm'
          : state.mode === 'backend'
            ? `${state.backend?.engine || 'Backend'} · HTTP 206`
            : 'Direct HTML5 player';
  }
}

function showVideoSurface() {
  const embed = $('embed-player');
  const video = $('video-player');
  embed.classList.add('hidden');
  embed.innerHTML = '';
  video.classList.remove('hidden');
}

function showEmbedSurface() {
  const embed = $('embed-player');
  const video = $('video-player');
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.classList.add('hidden');
  embed.classList.remove('hidden');
}

async function ensureEmbedSdk() {
  if (state.embedSdkLoaded) return;
  await new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-pexvo-embed-sdk]');
    if (existing) return resolve();
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/@webtor/embed-sdk-js/dist/index.min.js';
    s.charset = 'utf-8';
    s.async = true;
    s.dataset.pexvoEmbedSdk = '1';
    s.onload = () => {
      state.embedSdkLoaded = true;
      resolve();
    };
    s.onerror = () => reject(new Error('Could not load instant online player SDK'));
    document.head.appendChild(s);
  });
}

async function mountInstantPlayer(fileIndex = 0) {
  const item = state.current;
  if (!item?.magnet) {
    toast('No magnet link available for Instant Online playback.');
    return;
  }
  state.playMode = 'instant';
  updatePlayModeButtons();
  showEmbedSurface();

  const embed = $('embed-player');
  const mountId = `pexvo-embed-${Date.now()}`;
  embed.innerHTML = `<div id="${mountId}" class="webtor" style="width:100%;height:100%"></div>`;

  const selectedFile = item.files?.[fileIndex];
  const cfg = {
    id: mountId,
    baseUrl: 'https://webtor.io',
    magnet: item.magnet,
    width: '100%',
    height: '100%',
    title: selectedFile?.name || item.name || 'Pexvo Stream',
    lang: 'en',
    controls: true,
    on: (e) => {
      if (e?.name === 'PLAYER_STATUS') {
        const txt = String(e.data || '');
        if (/play/i.test(txt)) {
          markPlaying('Instant Online bridge');
        } else if (txt) {
          $('pipe-swarm-sub').textContent = txt;
        }
      } else if (e?.name === 'TORRENT_FETCHED') {
        $('pipe-swarm-val').textContent = 'Fetched';
        $('pipe-cache-val').textContent = '45%';
        $('cache-progress-bar').style.width = '45%';
      }
    },
  };
  if (selectedFile?.path) cfg.path = selectedFile.path;

  window.webtor = window.webtor || [];
  window.webtor.push(cfg);
  startGraceWatchdog(selectedFile?.name || 'torrent');

  setPipeline({
    peersText: 'Connecting',
    peersSub: 'Joining TCP/UDP swarm…',
    cachePct: 12,
    cacheSub: 'Zero backend · SDK pre-warmed',
    youText: 'Starting…',
    youSub: selectedFile?.name || 'Press play if browser blocks autoplay',
    active: true,
  });

  try {
    await ensureEmbedSdk();
  } catch (err) {
    clearGraceWatchdog();
    toast(`${err.message} — try WebRTC P2P mode or run the Blood/Rust backend.`);
  }
}

async function probeBackend(url, silent = false) {
  const clean = url.replace(/\/+$/, '');
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1400);
    const t0 = performance.now();
    const res = await fetch(`${clean}/api/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rtt = (performance.now() - t0).toFixed(1);
    state.backendUrl = clean;
    state.backend = { ...data, rttMs: Number(rtt) };
    state.mode = 'backend';
    localStorage.setItem(STORAGE_KEY, clean);
    updateEngineBadge();
    if (!silent) toast(`Connected to ${data.engine} (${rtt} ms)`);
    return { ok: true, data, rtt };
  } catch (err) {
    if (!silent) {
      $('backend-probe-status').textContent = `Offline: ${err.message || 'Unreachable'} — using Zero-Backend Auto-Play`;
    }
    return { ok: false, error: err };
  }
}

function setPipeline({ peersText, peersSub, cachePct, cacheSub, youText, youSub, active }) {
  $('pipe-swarm-val').textContent = peersText;
  $('pipe-swarm-sub').textContent = peersSub;
  $('pipe-cache-val').textContent = `${cachePct}%`;
  $('pipe-cache-sub').textContent = cacheSub;
  $('pipe-you-val').textContent = youText;
  $('pipe-you-sub').textContent = youSub;
  $('cache-progress-bar').style.width = `${Math.max(0, Math.min(100, cachePct))}%`;
  $('pipe-link-1').classList.toggle('active', Boolean(active));
  $('pipe-link-2').classList.toggle('active', Boolean(active));
}

function attachSse(id) {
  closeSse();
  if (state.mode !== 'backend' || !state.backendUrl || !id) return;
  try {
    const es = new EventSource(`${state.backendUrl}/api/events?id=${encodeURIComponent(id)}`);
    state.sse = es;
    es.onmessage = (ev) => {
      try {
        const d = JSON.parse(ev.data);
        const pct = Math.round((d.progress ?? 0) * 100);
        setPipeline({
          peersText: `${d.peers ?? 0} peers`,
          peersSub: `${formatSpeed(d.downloadSpeed ?? 0)} in`,
          cachePct: pct,
          cacheSub: `${formatBytes(d.downloaded ?? 0)} · ${d.engine || 'cache'}`,
          youText: d.activeStreams > 0 ? `${d.activeStreams} streaming` : 'Unlimited',
          youSub: d.rssBytes ? `RSS ${formatBytes(d.rssBytes)} · sendfile` : 'No speed cap',
          active: (d.downloadSpeed ?? 0) > 0 || (d.activeStreams ?? 0) > 0 || pct > 0,
        });
      } catch {}
    };
    es.onerror = () => {};
  } catch {}
}

function enrichMagnetWithWss(magnet) {
  if (!magnet) return '';
  if (magnet.includes('wss%3A') || magnet.includes('wss://')) return magnet;
  const extra = DEFAULT_WSS_TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join('');
  return `${magnet}${extra}`;
}

function renderLoaded(item, opts = { autoPlay: true }) {
  state.current = item;
  state.activeFileIndex = 0;
  state.transcode = false;
  $('status-card').classList.remove('hidden');
  $('workspace-grid').classList.remove('hidden');
  $('torrent-title').textContent = item.name || 'Loaded Media';
  $('torrent-hash').textContent = item.infoHash ? item.infoHash.slice(0, 16) + '…' : 'local';
  $('torrent-hash').title = item.infoHash || '';
  $('torrent-size').textContent = formatBytes(item.totalSize || 0);
  $('torrent-trackers').textContent = `${item.trackers?.length || 0} trackers`;

  const badge = $('transport-badge');
  badge.className = 'badge';
  if (item.source === 'backend') {
    const eng = (state.backend?.engine || '').toLowerCase();
    badge.classList.add(eng.includes('blood') ? 'blood' : 'rust');
    badge.textContent = `${state.backend?.engine || 'Backend'} Engine`;
    $('webrtc-btn').classList.add('hidden');
    state.playMode = 'native';
  } else if (item.source === 'local') {
    badge.classList.add('ok');
    badge.textContent = 'Direct Local File';
    $('webrtc-btn').classList.add('hidden');
    state.playMode = 'native';
  } else {
    badge.classList.add('blood');
    badge.textContent = 'Zero-Backend Auto-Play';
    $('webrtc-btn').classList.toggle('hidden', !item.magnet);
    state.playMode = 'instant';
  }
  updatePlayModeButtons();

  renderFileList();
  const firstVideo = item.files.findIndex((f) => fileKind(f.name).startsWith('video') || fileKind(f.name) === 'audio');
  const pickIdx = firstVideo >= 0 ? firstVideo : 0;

  if (opts.autoPlay) {
    if (item.source === 'browser' && item.magnet) {
      selectFileMeta(pickIdx);
      mountInstantPlayer(pickIdx);
      $('workspace-grid').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else if (item.files.length > 0) {
      playFile(pickIdx);
    }
  } else if (item.files.length > 0) {
    selectFileMeta(pickIdx);
  }
}

function renderFileList() {
  const item = state.current;
  if (!item) return;
  const q = $('file-search').value.trim().toLowerCase();
  const filtered = item.files.filter((f) => !q || f.name.toLowerCase().includes(q) || (f.path || '').toLowerCase().includes(q));
  $('file-count').textContent = String(item.files.length);

  if (filtered.length === 0) {
    $('file-list').innerHTML = `<div class="muted" style="font-size:0.78rem;padding:10px">${
      item.source === 'browser' && item.magnet
        ? 'Instant Online player is loading the torrent file list directly inside the player.'
        : 'No files match filter.'
    }</div>`;
    return;
  }

  $('file-list').innerHTML = filtered
    .map((f) => {
      const kind = fileKind(f.name);
      const isActive = f.index === state.activeFileIndex;
      const badge =
        kind === 'video-native'
          ? '<span class="badge ok">Direct 206</span>'
          : kind === 'video-transcode'
            ? '<span class="badge warn">MKV / Auto</span>'
            : kind === 'audio'
              ? '<span class="badge primary">Audio</span>'
              : kind === 'subtitle'
                ? '<span class="badge">Subtitle</span>'
                : '';
      const dlHref = buildDownloadUrl(f.index);
      return `
        <div class="file-row ${isActive ? 'active' : ''}" data-idx="${f.index}">
          <div class="file-meta">
            <div class="file-name" title="${escapeHtml(f.path || f.name)}">${escapeHtml(f.name)}</div>
            <div class="file-sub">
              <span>${formatBytes(f.length)}</span>
              ${badge}
            </div>
          </div>
          <div class="file-actions">
            ${kind !== 'other' ? `<button class="btn btn-sm btn-primary" data-play="${f.index}" type="button">Play</button>` : ''}
            ${dlHref ? `<a class="btn btn-sm" href="${escapeHtml(dlHref)}" download="${escapeHtml(f.name)}" title="Direct download">↓</a>` : ''}
          </div>
        </div>
      `;
    })
    .join('');
}

function buildStreamUrl(idx) {
  const item = state.current;
  if (!item) return '';
  const f = item.files[idx];
  if (!f) return '';
  if (f.blobUrl) return f.blobUrl;
  if (item.source === 'backend' && state.backendUrl) {
    const endpoint = state.transcode ? 'transcode' : 'stream';
    const param = item.id ? `id=${encodeURIComponent(item.id)}` : `magnet=${encodeURIComponent(item.magnet || '')}`;
    return `${state.backendUrl}/api/${endpoint}?${param}&fileIndex=${idx}`;
  }
  return f.directUrl || '';
}

function buildDownloadUrl(idx) {
  const item = state.current;
  if (!item) return '';
  const f = item.files[idx];
  if (!f) return '';
  if (f.blobUrl) return f.blobUrl;
  if (item.source === 'backend' && state.backendUrl) {
    const param = item.id ? `id=${encodeURIComponent(item.id)}` : `magnet=${encodeURIComponent(item.magnet || '')}`;
    return `${state.backendUrl}/api/download?${param}&fileIndex=${idx}`;
  }
  return f.directUrl || '';
}

function selectFileMeta(idx) {
  state.activeFileIndex = idx;
  const f = state.current?.files[idx];
  $('now-playing').textContent = f?.name || state.current?.name || 'Streaming';
  const dl = $('download-active-btn');
  const dlUrl = buildDownloadUrl(idx);
  if (dlUrl) {
    dl.href = dlUrl;
    dl.download = f?.name || 'video';
    dl.textContent = 'Download';
    dl.classList.remove('hidden');
  } else {
    dl.classList.add('hidden');
  }
  renderFileList();
}

function playFile(idx) {
  const item = state.current;
  if (!item) return;
  selectFileMeta(idx);

  if (item.source === 'browser' && item.magnet) {
    if (state.playMode === 'webrtc') {
      startWebRtcStream(idx);
    } else {
      mountInstantPlayer(idx);
    }
    return;
  }

  const f = item.files[idx];
  if (!f) return;
  showVideoSurface();
  const rec = state.probe?.recommendedMode(f.name);
  $('stream-mode-badge').textContent = state.transcode ? 'FFmpeg fMP4' : rec?.label || 'Direct';
  $('transcode-toggle-btn').textContent = state.transcode ? 'fMP4 Transcode' : 'Direct 206';

  const url = buildStreamUrl(idx);
  const video = $('video-player');
  if (!url) {
    mountInstantPlayer(idx);
    return;
  }
  startGraceWatchdog(f.name);
  video.src = url;
  attachExistingSubtitle();
  video.play().catch(() => {});
  $('workspace-grid').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function attachExistingSubtitle() {
  const video = $('video-player');
  video.querySelectorAll('track').forEach((t) => t.remove());
  if (state.subTrackUrl) {
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = 'Loaded Subtitle';
    track.srclang = 'en';
    track.src = state.subTrackUrl;
    track.default = true;
    video.appendChild(track);
  }
}

async function handleMagnet(raw) {
  let parsed;
  try {
    parsed = parseMagnet(raw);
  } catch (err) {
    toast(err.message);
    return;
  }

  closeSse();
  clearWebRtcTimer();

  // Save shareable deep link in URL hash/query without reloading
  try {
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('magnet', parsed.magnet);
    history.replaceState(null, '', nextUrl.toString());
  } catch {}

  if (state.mode === 'backend' && state.backendUrl) {
    toast(`Loading via ${state.backend?.engine || 'backend'}…`);
    try {
      const res = await fetch(`${state.backendUrl}/api/metadata?magnet=${encodeURIComponent(parsed.magnet)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (Array.isArray(data.files) && data.files.length > 0) {
        renderLoaded({ ...data, source: 'backend', magnet: data.magnet || parsed.magnet });
        attachSse(data.id || data.infoHash);
        return;
      }
      // Backend parsed magnet & queried trackers, no local files yet -> auto-play online seamlessly!
      renderLoaded({
        ...data,
        source: 'browser',
        magnet: enrichMagnetWithWss(data.magnet || parsed.magnet),
      });
      toast(`${data.status || 'Auto-playing online (zero backend)'}`);
      return;
    } catch {}
  }

  renderLoaded({
    id: parsed.infoHash,
    infoHash: parsed.infoHash,
    name: parsed.name,
    totalSize: 0,
    trackers: parsed.trackers,
    magnet: enrichMagnetWithWss(parsed.magnet),
    files: [],
    source: 'browser',
  });
  toast('Auto-playing online — no backend required.');
}

async function handleTorrentFile(file) {
  if (!file) return;
  closeSse();
  clearWebRtcTimer();
  try {
    const parsed = await parseTorrentFile(file);
    if (state.mode === 'backend' && state.backendUrl) {
      try {
        const res = await fetch(`${state.backendUrl}/api/torrent/parse`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: parsed.rawBytes,
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.files) && data.files.some((f) => f.directUrl)) {
            renderLoaded({ ...data, source: 'backend', magnet: data.magnet || parsed.magnet });
            attachSse(data.id || data.infoHash);
            return;
          }
        }
      } catch {}
    }

    // Zero-backend auto-play! Convert .torrent -> magnet+trackers and launch instantly!
    renderLoaded({
      ...parsed,
      magnet: enrichMagnetWithWss(parsed.magnet),
      source: 'browser',
    });
    toast(`Parsed "${parsed.name}" (${parsed.files.length} files) — starting online player!`);
  } catch (err) {
    toast(`Failed to parse .torrent: ${err.message}`);
  }
}

function handleLocalVideo(file) {
  if (!file) return;
  closeSse();
  clearWebRtcTimer();
  revokeObjectUrls();
  const blobUrl = URL.createObjectURL(file);
  state.objectUrls.push(blobUrl);
  renderLoaded({
    id: 'local-' + Date.now(),
    infoHash: '',
    name: file.name,
    totalSize: file.size,
    trackers: [],
    magnet: '',
    source: 'local',
    files: [{ index: 0, name: file.name, path: file.name, length: file.size, blobUrl }],
  });
  setPipeline({
    peersText: 'Local Disk',
    peersSub: 'Direct browser playback',
    cachePct: 100,
    cacheSub: formatBytes(file.size),
    youText: 'Instant',
    youSub: '0 ms network latency',
    active: true,
  });
}

async function handleSubtitleFile(file) {
  if (!file) return;
  const text = await file.text();
  const vtt = file.name.toLowerCase().endsWith('.srt') ? srtToVtt(text) : text;
  const blob = new Blob([vtt], { type: 'text/vtt' });
  if (state.subTrackUrl) URL.revokeObjectURL(state.subTrackUrl);
  state.subTrackUrl = URL.createObjectURL(blob);
  attachExistingSubtitle();
  toast(`Attached subtitle: ${file.name}`);
}

async function loadDemo() {
  closeSse();
  clearWebRtcTimer();
  if (state.mode === 'backend' && state.backendUrl) {
    try {
      const res = await fetch(`${state.backendUrl}/api/sample`, { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        renderLoaded({ ...data, source: 'backend' });
        attachSse(data.id);
        setPipeline({
          peersText: 'Local Seed',
          peersSub: `${state.backend?.engine} sendfile`,
          cachePct: 100,
          cacheSub: 'Zero-copy HTTP 206 Range active',
          youText: 'Streaming',
          youSub: `RTT ${state.backend?.rttMs ?? '<1'} ms · No limit`,
          active: true,
        });
        toast(`Streaming real HTTP 206 sample from ${state.backend?.engine}!`);
        return;
      }
    } catch {}
  }

  renderLoaded({
    id: 'demo-flower',
    infoHash: '08ada5a7a6183aae1e09d831df6748d566095a10',
    name: 'Open CC0 Stream Demo',
    totalSize: 5_510_872,
    trackers: DEFAULT_WSS_TRACKERS,
    magnet: '',
    source: 'local',
    files: [
      {
        index: 0,
        name: 'flower-cc0-demo.mp4',
        path: 'flower-cc0-demo.mp4',
        length: 5_510_872,
        directUrl: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
      },
    ],
  });
  setPipeline({
    peersText: 'CC0 Demo',
    peersSub: 'Direct HTTPS Range 206',
    cachePct: 100,
    cacheSub: 'Instant browser preview',
    youText: 'Unlimited',
    youSub: 'Drop any .torrent or paste magnet to play',
    active: true,
  });
}

async function startWebRtcStream(fileIdx = 0) {
  const magnet = state.current?.magnet;
  if (!magnet) return;
  state.playMode = 'webrtc';
  updatePlayModeButtons();
  showVideoSurface();
  clearWebRtcTimer();
  toast('Connecting pure browser WebRTC P2P swarm…');
  setPipeline({
    peersText: 'Searching…',
    peersSub: 'Connecting wss:// trackers',
    cachePct: 0,
    cacheSub: 'Pure browser WebRTC',
    youText: 'Waiting',
    youSub: 'Needs WebRTC-capable peers',
    active: false,
  });

  try {
    if (!window.WebTorrent) {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/webtorrent@2/dist/webtorrent.min.js';
        s.onload = resolve;
        s.onerror = () => reject(new Error('Could not load WebTorrent CDN'));
        document.head.appendChild(s);
      });
    }
    if (!state.wtClient) state.wtClient = new window.WebTorrent();
    const enriched = enrichMagnetWithWss(magnet);
    const existing = state.wtClient.torrents.find((t) => t.infoHash === state.current?.infoHash);
    const onTorrent = (torrent) => {
      const files = torrent.files.map((f, index) => ({ index, name: f.name, path: f.path, length: f.length }));
      state.current.files = files;
      state.current.totalSize = torrent.length;
      state.current.name = torrent.name || state.current.name;
      $('torrent-title').textContent = state.current.name;
      $('torrent-size').textContent = formatBytes(torrent.length);
      renderFileList();

      const target = torrent.files[fileIdx] || torrent.files.find((f) => fileKind(f.name).startsWith('video')) || torrent.files[0];
      if (target) {
        $('now-playing').textContent = target.name;
        if (typeof target.streamTo === 'function') {
          target.streamTo($('video-player'));
        } else if (typeof target.renderTo === 'function') {
          target.renderTo('#video-player', { autoplay: true });
        }
      }
      state.wtTimer = setInterval(() => {
        if (!torrent.destroyed) {
          setPipeline({
            peersText: `${torrent.numPeers} WebRTC`,
            peersSub: `${formatSpeed(torrent.downloadSpeed)} in`,
            cachePct: Math.round(torrent.progress * 100),
            cacheSub: `${formatBytes(torrent.downloaded)} cached`,
            youText: `${formatSpeed(torrent.uploadSpeed)} up`,
            youSub: torrent.numPeers === 0 ? '0 WebRTC peers — switch to Instant Online' : 'Pure browser P2P',
            active: torrent.numPeers > 0,
          });
        } else {
          clearWebRtcTimer();
        }
      }, 1000);
    };

    if (existing) onTorrent(existing);
    else state.wtClient.add(enriched, onTorrent);
  } catch (err) {
    toast(`WebRTC note: ${err.message}. Switching to Instant Online.`);
    mountInstantPlayer(fileIdx);
  }
}

async function renderBenchmarks() {
  const summaryEl = $('bench-summary');
  const barsEl = $('bench-bars');
  const metaEl = $('bench-meta');
  try {
    const res = await fetch('bench-results.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('missing');
    const data = await res.json();
    const rust = data.engines?.rust;
    const blood = data.engines?.blood;
    if (!rust || !blood) throw new Error('incomplete');

    summaryEl.innerHTML = `
      <div class="stat-box">
        <div class="stat-label">Peak Range Throughput</div>
        <div class="stat-val" style="color:var(--red-hi)">${Math.max(rust.range_mb_s, blood.range_mb_s).toFixed(0)} MB/s</div>
        <div class="stat-note">Winner: ${rust.range_mb_s >= blood.range_mb_s ? 'Rust' : 'Blood'}</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Health p50 Latency</div>
        <div class="stat-val" style="color:var(--ok)">${Math.min(rust.health_p50_ms, blood.health_p50_ms).toFixed(3)} ms</div>
        <div class="stat-note">Winner: ${blood.health_p50_ms <= rust.health_p50_ms ? 'Blood' : 'Rust'}</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Binary Size (release)</div>
        <div class="stat-val">${Math.min(rust.binary_kb, blood.binary_kb).toFixed(0)} KB</div>
        <div class="stat-note">Rust ${rust.binary_kb.toFixed(0)} KB · Blood ${blood.binary_kb.toFixed(0)} KB</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Peak RSS Memory</div>
        <div class="stat-val">${Math.min(rust.rss_after_mb || rust.rss_mb, blood.rss_after_mb || blood.rss_mb).toFixed(1)} MB</div>
        <div class="stat-note">Rust ${(rust.rss_after_mb || rust.rss_mb).toFixed(1)} · Blood ${(blood.rss_after_mb || blood.rss_mb).toFixed(1)} MB</div>
      </div>
    `;

    const metrics = [
      { label: 'HTTP 206 Range Streaming (MB/s)', unit: 'MB/s', r: rust.range_mb_s, b: blood.range_mb_s, higherBetter: true },
      { label: 'Health Endpoint Throughput (req/s)', unit: 'req/s', r: rust.health_rps, b: blood.health_rps, higherBetter: true },
      { label: 'SHA-1 Hashing Benchmark (MB/s)', unit: 'MB/s', r: rust.sha1_mb_s, b: blood.sha1_mb_s, higherBetter: true },
      { label: 'Bencode Zero-Alloc Validate (ops/s)', unit: 'ops/s', r: rust.bencode_ops_s, b: blood.bencode_ops_s, higherBetter: true },
      { label: 'Health p99 Latency (lower is better)', unit: 'ms', r: rust.health_p99_ms, b: blood.health_p99_ms, higherBetter: false },
      { label: 'Peak RSS Memory (lower is better)', unit: 'MB', r: rust.rss_after_mb || rust.rss_mb, b: blood.rss_after_mb || blood.rss_mb, higherBetter: false },
    ];

    barsEl.innerHTML = metrics
      .map((m) => {
        const max = Math.max(m.r, m.b, 0.0001);
        const rw = (m.r / max) * 100;
        const bw = (m.b / max) * 100;
        const winner = m.higherBetter ? (m.r >= m.b ? 'Rust' : 'Blood') : (m.r <= m.b ? 'Rust' : 'Blood');
        const fmt = (v) => (v >= 100 ? v.toFixed(0) : v.toFixed(2));
        return `
          <div class="bench-row">
            <div class="bench-head">
              <span>${escapeHtml(m.label)}</span>
              <span class="badge ${winner === 'Rust' ? 'rust' : 'blood'}">${winner} faster</span>
            </div>
            <div class="bar-pair">
              <div class="bar-line">
                <span style="color:#fdba74;font-weight:700">Rust</span>
                <div class="bar-track"><div class="bar-fill rust" style="width:${rw.toFixed(1)}%"></div></div>
                <span class="mono" style="text-align:right">${fmt(m.r)} ${m.unit}</span>
              </div>
              <div class="bar-line">
                <span style="color:#ff8596;font-weight:700">Blood</span>
                <div class="bar-track"><div class="bar-fill blood" style="width:${bw.toFixed(1)}%"></div></div>
                <span class="mono" style="text-align:right">${fmt(m.b)} ${m.unit}</span>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    metaEl.textContent = `Measured on ${data.machine || 'local host'} · ${data.timestamp || ''} · Rust ${rust.version} vs Blood ${blood.version}. Reproduce: python3 bench/bench.py`;
  } catch {
    summaryEl.innerHTML = '';
    barsEl.innerHTML = `<div class="muted" style="font-size:0.82rem">Run <span class="mono">python3 bench/bench.py</span> to generate Rust vs Blood numbers.</div>`;
    metaEl.textContent = '';
  }
}

async function renderCodecProbe() {
  state.probe = await probeBrowserCodecs();
  $('codec-grid').innerHTML = state.probe.codecs
    .map(
      (c) => `
      <div class="codec-chip">
        <strong>${escapeHtml(c.label)}</strong>
        <div style="display:flex;gap:5px;flex-wrap:wrap">
          <span class="badge ${c.native ? 'ok' : ''}">${c.native ? 'Native ✓' : 'Transcode'}</span>
          <span class="badge ${c.mse ? 'primary' : ''}">${c.mse ? state.probe.mseType + ' ✓' : 'No MSE'}</span>
        </div>
        ${c.powerEfficient ? '<span class="subtle" style="font-size:0.7rem">HW accelerated</span>' : ''}
      </div>
    `
    )
    .join('');
}

function wireEvents() {
  $('omni-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('magnet-input').value.trim();
    if (!v) return;
    handleMagnet(v);
  });

  $('pick-torrent-btn').addEventListener('click', () => $('torrent-file-input').click());
  $('pick-video-btn').addEventListener('click', () => $('video-file-input').click());
  $('pick-sub-btn').addEventListener('click', () => $('sub-file-input').click());
  $('demo-btn').addEventListener('click', loadDemo);
  $('webrtc-btn').addEventListener('click', () => startWebRtcStream(state.activeFileIndex));

  $('mode-instant-btn')?.addEventListener('click', () => mountInstantPlayer(state.activeFileIndex));
  $('mode-webrtc-btn')?.addEventListener('click', () => startWebRtcStream(state.activeFileIndex));
  $('mode-native-btn')?.addEventListener('click', () => {
    state.playMode = 'native';
    updatePlayModeButtons();
    showVideoSurface();
    const url = buildStreamUrl(state.activeFileIndex);
    if (url) {
      $('video-player').src = url;
      attachExistingSubtitle();
      $('video-player').play().catch(() => {});
    } else {
      toast('Connect your Blood (:8081) or Rust (:8080) backend for direct HTTP 206 playback.');
    }
  });

  $('torrent-file-input').addEventListener('change', (e) => handleTorrentFile(e.target.files?.[0]));
  $('video-file-input').addEventListener('change', (e) => handleLocalVideo(e.target.files?.[0]));
  $('sub-file-input').addEventListener('change', (e) => handleSubtitleFile(e.target.files?.[0]));

  const dz = $('dropzone');
  ['dragenter', 'dragover'].forEach((evt) =>
    document.addEventListener(evt, (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    })
  );
  ['dragleave', 'drop'].forEach((evt) =>
    document.addEventListener(evt, (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
    })
  );
  document.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const low = file.name.toLowerCase();
    if (low.endsWith('.torrent')) handleTorrentFile(file);
    else if (low.endsWith('.srt') || low.endsWith('.vtt')) handleSubtitleFile(file);
    else handleLocalVideo(file);
  });

  $('file-search').addEventListener('input', renderFileList);
  $('file-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-play]');
    if (btn) playFile(Number(btn.dataset.play));
  });

  $('speed-select').addEventListener('change', (e) => {
    $('video-player').playbackRate = Number(e.target.value);
  });

  $('transcode-toggle-btn').addEventListener('click', () => {
    if (state.current?.source !== 'backend') {
      toast('Instant Online already transcodes MKV automatically with zero backend.');
      return;
    }
    state.transcode = !state.transcode;
    playFile(state.activeFileIndex);
  });

  $('pip-btn').addEventListener('click', async () => {
    const v = $('video-player');
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch {
      toast('PiP works in Direct / Local / WebRTC video mode.');
    }
  });

  $('copy-stream-btn').addEventListener('click', async () => {
    const shareUrl = state.current?.magnet
      ? `${location.origin}${location.pathname}?magnet=${encodeURIComponent(state.current.magnet)}`
      : buildStreamUrl(state.activeFileIndex);
    if (!shareUrl) return toast('No stream link active yet.');
    await navigator.clipboard?.writeText(shareUrl);
    toast('Copied shareable play link!');
  });

  $('copy-magnet-btn').addEventListener('click', async () => {
    const m = state.current?.magnet;
    if (!m) return toast('No magnet URI for this local file.');
    await navigator.clipboard?.writeText(m);
    toast('Copied magnet link!');
  });

  $('clear-btn').addEventListener('click', () => {
    closeSse();
    clearWebRtcTimer();
    clearGraceWatchdog();
    revokeObjectUrls();
    state.current = null;
    showVideoSurface();
    const v = $('video-player');
    v.pause();
    v.removeAttribute('src');
    v.load();
    $('status-card').classList.add('hidden');
    $('workspace-grid').classList.add('hidden');
    try {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete('magnet');
      history.replaceState(null, '', nextUrl.toString());
    } catch {}
  });

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const target = tab.dataset.tab;
      ['bench', 'probe', 'engines'].forEach((k) => $(`tab-${k}`).classList.toggle('hidden', k !== target));
    });
  });

  const dlg = $('engine-dialog');
  $('engine-btn').addEventListener('click', () => {
    $('backend-url-input').value = state.backendUrl || DEFAULT_BACKEND;
    $('backend-probe-status').textContent =
      state.mode === 'backend' && state.backend
        ? `Connected: ${state.backend.engine} v${state.backend.version} · ${state.backend.rttMs ?? '?'} ms`
        : 'Zero-Backend Auto-Play active (Instant Online + WebRTC P2P)';
    dlg.showModal();
  });

  $('connect-backend-btn').addEventListener('click', async () => {
    const url = $('backend-url-input').value.trim();
    if (!url) return;
    $('backend-probe-status').textContent = 'Probing…';
    const r = await probeBackend(url, false);
    if (r.ok) {
      $('backend-probe-status').textContent = `Connected: ${r.data.engine} v${r.data.version} · ${r.rtt} ms`;
      dlg.close();
    }
  });

  $('use-browser-btn').addEventListener('click', () => {
    state.mode = 'browser';
    state.backend = null;
    localStorage.removeItem(STORAGE_KEY);
    closeSse();
    updateEngineBadge();
    $('backend-probe-status').textContent = 'Switched to Zero-Backend Auto-Play';
    dlg.close();
    toast('Using Zero-Backend Auto-Play');
  });

  const vEl = $('video-player');
  vEl.addEventListener('playing', () => markPlaying(state.mode === 'backend' ? `${state.backend?.engine} HTTP 206` : 'Direct stream'));
  vEl.addEventListener('waiting', () => {
    if (state.startupState === 'playing') {
      state.startupState = 'buffering';
      $('pipe-you-val').textContent = 'Buffering…';
    }
  });
  vEl.addEventListener('error', () => {
    clearGraceWatchdog();
    if (state.current?.magnet && state.playMode !== 'instant') {
      toast('Direct codec unsupported — auto-switching to Instant Online!', 3000);
      mountInstantPlayer(state.activeFileIndex);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    const v = $('video-player');
    if (v.classList.contains('hidden') || !v.src) return;
    if (e.key === ' ') {
      e.preventDefault();
      v.paused ? v.play() : v.pause();
    } else if (e.key === 'ArrowRight') v.currentTime += 10;
    else if (e.key === 'ArrowLeft') v.currentTime = Math.max(0, v.currentTime - 10);
    else if (e.key === 'ArrowUp') { e.preventDefault(); v.volume = Math.min(1, v.volume + 0.1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); v.volume = Math.max(0, v.volume - 0.1); }
    else if (e.key.toLowerCase() === 'm') v.muted = !v.muted;
    else if (e.key.toLowerCase() === 'f') {
      document.fullscreenElement ? document.exitFullscreen() : v.requestFullscreen?.();
    }
  });
}

(async function init() {
  wireEvents();
  await renderCodecProbe();
  await renderBenchmarks();

  // Auto-detect local Blood/Rust backend silently when not on GitHub Pages
  const candidates = [...new Set([state.backendUrl, location.origin, 'http://127.0.0.1:8081', 'http://127.0.0.1:8080'].filter(Boolean))];
  for (const url of candidates) {
    if (url.startsWith('https://kaushalboii.github.io')) continue;
    const r = await probeBackend(url, true);
    if (r.ok) break;
  }
  updateEngineBadge();
  updatePlayModeButtons();
  prewarmInstantSdk();

  // Support direct deep-link: ?magnet=magnet:?xt=...
  try {
    const qp = new URLSearchParams(window.location.search);
    const mag = qp.get('magnet');
    if (mag) {
      $('magnet-input').value = mag;
      handleMagnet(mag);
    }
  } catch {}
})();
