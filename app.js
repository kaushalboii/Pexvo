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
    : 'http://127.0.0.1:8080';

const DEFAULT_WSS_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.webtorrent.dev',
];

const state = {
  backendUrl: localStorage.getItem(STORAGE_KEY) || '',
  backend: null,
  mode: 'browser', // 'backend' | 'browser'
  playMode: 'instant', // 'instant' | 'webrtc' | 'native'
  current: null,
  activeFileIndex: 0,
  fastestFileIndex: -1,
  showAllFiles: false,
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
  startupState: 'idle',
};

const $ = (id) => document.getElementById(id);

function toast(msg, ms = 3200) {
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

function analyzeTrackers(trackers = [], knownSchemes = null) {
  if (knownSchemes) return knownSchemes;
  const s = { udp: 0, http: 0, https: 0, wss: 0, other: 0 };
  for (const t of trackers) {
    const scheme = (String(t).split('://')[0] || '').toLowerCase();
    if (scheme in s) s[scheme]++;
    else s.other++;
  }
  return s;
}

function findFastestVideoIndex(files = []) {
  let bestIdx = -1;
  let bestLen = Infinity;
  files.forEach((f) => {
    const k = fileKind(f.name);
    if (k.startsWith('video') && f.length > 0 && f.length < bestLen) {
      bestLen = f.length;
      bestIdx = f.index;
    }
  });
  return bestIdx;
}

function buildCliCommand(item) {
  const m = item?.magnet || '';
  if (!m) return '';
  return `npx --yes webtorrent-cli "${m}" --vlc`;
}

function renderDiagnostics(item) {
  const box = $('diag-box');
  const title = $('diag-title');
  const badges = $('diag-badges');
  const text = $('diag-text');
  const cmdEl = $('diag-cmd');

  if (!item || item.source === 'local') {
    box.classList.add('hidden');
    return;
  }

  const schemes = analyzeTrackers(item.trackers, item.trackerSchemes);
  const hasWss = schemes.wss > 0;
  const hasUdpOnly = schemes.udp > 0 && !hasWss;
  const hasMkv = (item.files || []).some((f) => f.name.toLowerCase().endsWith('.mkv'));

  box.classList.remove('hidden');
  box.classList.toggle('udp', hasUdpOnly || hasMkv);

  const pills = [];
  if (schemes.udp > 0) pills.push(`<span class="badge warn">UDP: ${schemes.udp}</span>`);
  if (schemes.http > 0) pills.push(`<span class="badge">HTTP: ${schemes.http}</span>`);
  if (schemes.https > 0) pills.push(`<span class="badge teal">HTTPS: ${schemes.https}</span>`);
  if (schemes.wss > 0) pills.push(`<span class="badge ok">WSS: ${schemes.wss}</span>`);
  else pills.push(`<span class="badge warn">WSS: 0</span>`);
  if (hasMkv) pills.push(`<span class="badge warn">MKV container</span>`);
  badges.innerHTML = pills.join('');

  if (hasUdpOnly) {
    title.textContent = 'Browser Compatibility Check: Needs Bridge or Native Player';
    const fastest = item.files?.[state.fastestFileIndex];
    text.textContent =
      `This torrent has ${schemes.udp} UDP tracker(s) and 0 WebRTC (WSS) trackers — browsers cannot connect to UDP peers directly. ` +
      `Use Online Bridge (or click "Open Player ↗" above), or run the command below locally for maximum zero-lag speed.` +
      (fastest ? ` Fastest file to start: ${fastest.name} (${formatBytes(fastest.length)}).` : '');
  } else if (hasMkv) {
    title.textContent = 'MKV Container Detected — Remux Bridge Recommended';
    text.textContent = 'Browsers often fail to play MKV audio/video directly. Online Bridge or your Rust/Blood FFmpeg backend handles it automatically.';
  } else {
    title.textContent = 'Ready for Direct Browser Streaming';
    text.textContent = hasWss
      ? 'WebRTC (WSS) trackers found — works in both Online Bridge and direct WebRTC P2P mode.'
      : 'Connect a backend or use Online Bridge to stream TCP/HTTP seeders directly.';
  }

  const cli = buildCliCommand(item);
  if (cli) {
    cmdEl.textContent = cli;
    cmdEl.classList.remove('hidden');
  } else {
    cmdEl.classList.add('hidden');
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
    label.textContent = 'Online Studio';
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
        ? 'Online Bridge · Zero backend'
        : state.playMode === 'webrtc'
          ? 'WebRTC P2P · Direct browser'
          : state.mode === 'backend'
            ? `${state.backend?.engine || 'Backend'} · HTTP 206`
            : 'Direct HTML5 player';
  }
}

function showEmptyStage() {
  $('dropzone').classList.remove('hidden');
  $('video-player').classList.add('hidden');
  $('embed-player').classList.add('hidden');
  $('embed-player').innerHTML = '';
  $('fallback-strip').classList.add('hidden');
}

function showVideoSurface() {
  $('dropzone').classList.add('hidden');
  $('embed-player').classList.add('hidden');
  $('embed-player').innerHTML = '';
  $('fallback-strip').classList.add('hidden');
  $('video-player').classList.remove('hidden');
}

function showEmbedSurface(item) {
  const video = $('video-player');
  video.pause();
  video.removeAttribute('src');
  video.load();
  $('dropzone').classList.add('hidden');
  video.classList.add('hidden');
  $('embed-player').classList.remove('hidden');
  const fb = $('fallback-strip');
  fb.classList.remove('hidden');
  const openBtn = $('open-webtor-btn');
  if (item?.infoHash) {
    openBtn.href = `https://webtor.io/${encodeURIComponent(item.infoHash)}`;
  } else if (item?.magnet) {
    openBtn.href = `https://webtor.io/#/show?magnet=${encodeURIComponent(item.magnet)}`;
  }
}

function startGraceWatchdog(label = 'stream') {
  clearGraceWatchdog();
  state.startedAtMs = performance.now();
  state.startupState = 'warming';
  state.graceTimer = setTimeout(() => {
    if (state.startupState === 'warming' || state.startupState === 'buffering') {
      state.startupState = 'stall';
      setPipeline({
        peersText: 'Slow / Blocked',
        peersSub: 'Try "Open Player ↗" or VLC CLI',
        cachePct: Number($('pipe-cache-val').textContent.replace('%', '')) || 10,
        cacheSub: `${label} waiting (>8s)`,
        youText: 'Fallback Ready',
        youSub: 'Use button below player',
        active: false,
      });
      toast('Still waiting to start — click "Open Player ↗" or "Copy VLC/CLI" below the player!', 4500);
    }
  }, 8000);
}

function markPlaying(sourceLabel) {
  clearGraceWatchdog();
  const ms = state.startedAtMs ? Math.round(performance.now() - state.startedAtMs) : 0;
  state.startupState = 'playing';
  setPipeline({
    peersText: 'Connected',
    peersSub: sourceLabel,
    cachePct: 100,
    cacheSub: ms > 0 ? `First frame in ${ms} ms` : 'Streaming',
    youText: 'Playing',
    youSub: 'Smooth playback',
    active: true,
  });
}

async function ensureEmbedSdk() {
  if (state.embedSdkLoaded || (window.webtor && typeof window.webtor.init === 'function')) {
    state.embedSdkLoaded = true;
    return;
  }
  await new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-pexvo-embed-sdk]');
    if (existing) {
      existing.addEventListener('load', () => { state.embedSdkLoaded = true; resolve(); }, { once: true });
      existing.addEventListener('error', () => reject(new Error('Embed SDK blocked')), { once: true });
      return;
    }
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/@webtor/embed-sdk-js/dist/index.min.js';
    s.charset = 'utf-8';
    s.async = true;
    s.dataset.pexvoEmbedSdk = '1';
    s.onload = () => { state.embedSdkLoaded = true; resolve(); };
    s.onerror = () => reject(new Error('Embed SDK blocked by network or adblocker'));
    document.head.appendChild(s);
  });
}

async function mountInstantPlayer(fileIndex = 0) {
  const item = state.current;
  if (!item?.magnet) {
    toast('Load a magnet or .torrent first, or click "Watch Instant Demo"!');
    return;
  }
  state.playMode = 'instant';
  updatePlayModeButtons();
  showEmbedSurface(item);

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
        if (/play/i.test(txt)) markPlaying('Online Bridge');
        else if (txt) $('pipe-swarm-sub').textContent = txt;
      } else if (e?.name === 'TORRENT_FETCHED') {
        $('pipe-swarm-val').textContent = 'Fetched';
        $('pipe-cache-val').textContent = '50%';
        $('cache-progress-bar').style.width = '50%';
      }
    },
  };

  window.webtor = window.webtor || [];
  if (typeof window.webtor.push === 'function') {
    window.webtor.push(cfg);
  } else if (typeof window.webtor.init === 'function') {
    window.webtor.init(cfg);
  }

  startGraceWatchdog(selectedFile?.name || item.name || 'torrent');
  setPipeline({
    peersText: 'Connecting',
    peersSub: 'Joining TCP/UDP swarm…',
    cachePct: 12,
    cacheSub: 'Online Bridge active',
    youText: 'Starting…',
    youSub: selectedFile?.name || 'Loading player frame',
    active: true,
  });

  try {
    await ensureEmbedSdk();
  } catch (err) {
    clearGraceWatchdog();
    $('fallback-msg').textContent = `${err.message}. Click "Open Player ↗" or copy the VLC/CLI command:`;
    toast('Online frame blocked — click "Open Player ↗" right below the stage!', 4500);
  }
}

function enrichMagnetWithWss(magnet) {
  if (!magnet) return '';
  if (magnet.includes('wss%3A') || magnet.includes('wss://')) return magnet;
  return `${magnet}${DEFAULT_WSS_TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}`;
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
          youSub: d.rssBytes ? `RSS ${formatBytes(d.rssBytes)}` : 'Zero-copy HTTP 206',
          active: (d.downloadSpeed ?? 0) > 0 || (d.activeStreams ?? 0) > 0 || pct > 0,
        });
      } catch {}
    };
    es.onerror = () => {};
  } catch {}
}

function renderLoaded(item, opts = { autoPlay: true }) {
  state.current = item;
  state.fastestFileIndex = findFastestVideoIndex(item.files || []);
  state.activeFileIndex = state.fastestFileIndex >= 0 ? state.fastestFileIndex : 0;
  state.showAllFiles = false;
  state.transcode = false;

  $('status-card').classList.remove('hidden');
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
    state.playMode = 'native';
  } else if (item.source === 'local') {
    badge.classList.add('ok');
    badge.textContent = 'Direct Play';
    state.playMode = 'native';
  } else {
    badge.classList.add('teal');
    badge.textContent = 'Online Bridge';
    state.playMode = 'instant';
  }
  updatePlayModeButtons();
  renderDiagnostics(item);
  renderFileList();

  const pickIdx = state.activeFileIndex;
  if (opts.autoPlay) {
    if (item.source === 'browser' && item.magnet) {
      selectFileMeta(pickIdx);
      mountInstantPlayer(pickIdx);
    } else if (item.files?.length > 0) {
      playFile(pickIdx);
    }
  } else {
    selectFileMeta(pickIdx);
  }
  $('stage-viewport').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderFileList() {
  const item = state.current;
  if (!item) return;
  const q = $('file-search').value.trim().toLowerCase();
  const totalCount = item.files?.length || 0;
  const nonJunk = (item.files || []).filter((f) => {
    const k = fileKind(f.name);
    return k !== 'other' || f.length >= 1_000_000;
  });
  const hasHiddenJunk = totalCount > nonJunk.length;
  const toggleBtn = $('toggle-all-files-btn');
  toggleBtn.classList.toggle('hidden', !hasHiddenJunk);
  toggleBtn.textContent = state.showAllFiles ? 'Videos only' : `Show all (${totalCount})`;

  const baseList = state.showAllFiles || !hasHiddenJunk ? (item.files || []) : nonJunk;
  const filtered = baseList.filter((f) => !q || f.name.toLowerCase().includes(q) || (f.path || '').toLowerCase().includes(q));
  $('file-count').textContent = String(filtered.length);

  if (filtered.length === 0) {
    $('file-list').innerHTML = `<div class="muted" style="font-size:0.8rem;padding:10px 4px">${
      item.source === 'browser' && item.magnet
        ? 'Magnet loaded — browse & pick files inside the player, or drop the .torrent file for full diagnostics.'
        : 'No files match filter.'
    }</div>`;
    return;
  }

  $('file-list').innerHTML = filtered
    .map((f) => {
      const kind = fileKind(f.name);
      const isActive = f.index === state.activeFileIndex;
      const isFastest = f.index === state.fastestFileIndex && filtered.length > 1;
      const typeBadge =
        kind === 'video-native'
          ? '<span class="badge ok">MP4 Direct</span>'
          : kind === 'video-transcode'
            ? '<span class="badge warn">MKV</span>'
            : kind === 'audio'
              ? '<span class="badge teal">Audio</span>'
              : kind === 'subtitle'
                ? '<span class="badge">Sub</span>'
                : '';
      const fastBadge = isFastest ? '<span class="badge amber">Fastest start</span>' : '';
      const dlHref = buildDownloadUrl(f.index);
      return `
        <div class="file-row ${isActive ? 'active' : ''} ${isFastest ? 'recommended' : ''}" data-idx="${f.index}">
          <div class="file-meta">
            <div class="file-name" title="${escapeHtml(f.path || f.name)}">${escapeHtml(f.name)}</div>
            <div class="file-sub">
              <span>${formatBytes(f.length)}</span>
              ${fastBadge}
              ${typeBadge}
            </div>
          </div>
          <div class="file-actions">
            ${kind !== 'other' ? `<button class="btn btn-sm btn-primary" data-play="${f.index}" type="button">Play</button>` : ''}
            ${dlHref ? `<a class="btn btn-sm" href="${escapeHtml(dlHref)}" download="${escapeHtml(f.name)}" title="Download">↓</a>` : ''}
          </div>
        </div>
      `;
    })
    .join('');
}

function buildStreamUrl(idx) {
  const item = state.current;
  if (!item) return '';
  const f = item.files?.[idx];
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
  const f = item.files?.[idx];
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
  const f = state.current?.files?.[idx];
  $('now-playing').textContent = f?.name || state.current?.name || 'Streaming';
  const dl = $('download-active-btn');
  const dlUrl = buildDownloadUrl(idx);
  if (dlUrl) {
    dl.href = dlUrl;
    dl.download = f?.name || 'video';
    dl.classList.remove('hidden');
  } else {
    dl.classList.add('hidden');
  }
  renderFileList();
}

function playFile(idx) {
  const item = state.current;
  if (!item) {
    loadDemo();
    return;
  }
  selectFileMeta(idx);

  if (item.source === 'browser' && item.magnet) {
    if (state.playMode === 'webrtc') startWebRtcStream(idx);
    else mountInstantPlayer(idx);
    return;
  }

  const f = item.files?.[idx];
  if (!f) return;
  showVideoSurface();
  const rec = state.probe?.recommendedMode(f.name);
  $('stream-mode-badge').textContent = state.transcode ? 'FFmpeg fMP4' : rec?.label || 'Direct';
  $('transcode-toggle-btn').textContent = state.transcode ? 'fMP4 Transcode' : 'Direct 206';

  const url = buildStreamUrl(idx);
  if (!url) {
    mountInstantPlayer(idx);
    return;
  }
  const video = $('video-player');
  startGraceWatchdog(f.name);
  video.src = url;
  attachExistingSubtitle();
  video.play().catch(() => {});
  $('stage-viewport').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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

  try {
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('magnet', parsed.magnet);
    history.replaceState(null, '', nextUrl.toString());
  } catch {}

  if (state.mode === 'backend' && state.backendUrl) {
    try {
      const res = await fetch(`${state.backendUrl}/api/metadata?magnet=${encodeURIComponent(parsed.magnet)}`);
      const data = await res.json();
      if (res.ok && Array.isArray(data.files) && data.files.length > 0) {
        renderLoaded({ ...data, source: 'backend', magnet: data.magnet || parsed.magnet });
        attachSse(data.id || data.infoHash);
        return;
      }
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
  toast('Loaded magnet — starting Online Bridge (or click "Open Player ↗" below).');
}

async function handleTorrentFile(file) {
  if (!file) return;
  closeSse();
  clearWebRtcTimer();
  try {
    const parsed = await parseTorrentFile(file);
    renderLoaded({
      ...parsed,
      magnet: enrichMagnetWithWss(parsed.magnet),
      source: 'browser',
    });
    const fastest = parsed.files[state.fastestFileIndex];
    toast(
      fastest
        ? `Analyzed ${parsed.files.length} files — fastest start: ${fastest.name} (${formatBytes(fastest.length)})`
        : `Parsed "${parsed.name}" (${parsed.files.length} files)`,
      4200
    );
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
    youText: 'Playing',
    youSub: '0 ms latency',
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
        toast(`Streaming HTTP 206 demo from ${state.backend?.engine}!`);
        return;
      }
    } catch {}
  }

  renderLoaded({
    id: 'demo-flower',
    infoHash: '',
    name: 'Instant CC0 Demo (MP4 Direct)',
    totalSize: 5_510_872,
    trackers: [],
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
    youText: 'Playing',
    youSub: 'Drop any .torrent or local video anytime',
    active: true,
  });
}

async function startWebRtcStream(fileIdx = 0) {
  const magnet = state.current?.magnet;
  if (!magnet) {
    toast('Load a magnet or .torrent first to use WebRTC P2P.');
    return;
  }
  const schemes = analyzeTrackers(state.current.trackers, state.current.trackerSchemes);
  if (schemes.wss === 0) {
    toast('Note: this torrent has 0 WSS trackers, so WebRTC P2P may find 0 peers.', 4500);
  }
  state.playMode = 'webrtc';
  updatePlayModeButtons();
  showVideoSurface();
  clearWebRtcTimer();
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
      const target = torrent.files[fileIdx] || torrent.files.find((f) => fileKind(f.name).startsWith('video')) || torrent.files[0];
      if (target) {
        $('now-playing').textContent = target.name;
        if (typeof target.streamTo === 'function') target.streamTo($('video-player'));
        else if (typeof target.renderTo === 'function') target.renderTo('#video-player', { autoplay: true });
      }
      state.wtTimer = setInterval(() => {
        if (!torrent.destroyed) {
          setPipeline({
            peersText: `${torrent.numPeers} WebRTC`,
            peersSub: `${formatSpeed(torrent.downloadSpeed)} in`,
            cachePct: Math.round(torrent.progress * 100),
            cacheSub: `${formatBytes(torrent.downloaded)} cached`,
            youText: torrent.numPeers > 0 ? 'Streaming' : '0 Peers',
            youSub: torrent.numPeers === 0 ? 'Switch to Online Bridge' : 'Pure browser P2P',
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
    toast(`WebRTC failed: ${err.message}. Switching to Online Bridge.`);
    mountInstantPlayer(fileIdx);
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
    if (!silent) $('backend-probe-status').textContent = `Offline: ${err.message || 'Unreachable'}`;
    return { ok: false, error: err };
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
        <div class="stat-label">Peak Range Speed</div>
        <div class="stat-val" style="color:var(--teal)">${Math.max(rust.range_mb_s, blood.range_mb_s).toFixed(0)} MB/s</div>
        <div class="stat-note">Winner: ${rust.range_mb_s >= blood.range_mb_s ? 'Rust' : 'Blood'}</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Health p50 Latency</div>
        <div class="stat-val" style="color:var(--green)">${Math.min(rust.health_p50_ms, blood.health_p50_ms).toFixed(3)} ms</div>
        <div class="stat-note">Winner: ${blood.health_p50_ms <= rust.health_p50_ms ? 'Blood' : 'Rust'}</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Binary Size</div>
        <div class="stat-val">${Math.min(rust.binary_kb, blood.binary_kb).toFixed(0)} KB</div>
        <div class="stat-note">Rust ${rust.binary_kb.toFixed(0)} · Blood ${blood.binary_kb.toFixed(0)} KB</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Peak RSS Memory</div>
        <div class="stat-val" style="color:var(--amber)">${Math.min(rust.rss_after_mb || rust.rss_mb, blood.rss_after_mb || blood.rss_mb).toFixed(1)} MB</div>
        <div class="stat-note">Rust ${(rust.rss_after_mb || rust.rss_mb).toFixed(1)} · Blood ${(blood.rss_after_mb || blood.rss_mb).toFixed(1)} MB</div>
      </div>
    `;

    const metrics = [
      { label: 'HTTP 206 Range Streaming (MB/s)', unit: 'MB/s', r: rust.range_mb_s, b: blood.range_mb_s, higherBetter: true },
      { label: 'Health Throughput (req/s)', unit: 'req/s', r: rust.health_rps, b: blood.health_rps, higherBetter: true },
      { label: 'SHA-1 Hashing (MB/s)', unit: 'MB/s', r: rust.sha1_mb_s, b: blood.sha1_mb_s, higherBetter: true },
      { label: 'Bencode Validate (ops/s)', unit: 'ops/s', r: rust.bencode_ops_s, b: blood.bencode_ops_s, higherBetter: true },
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
              <span class="badge ${winner === 'Rust' ? 'rust' : 'teal'}">${winner} faster</span>
            </div>
            <div class="bar-pair">
              <div class="bar-line">
                <span style="color:#fdba74;font-weight:700">Rust</span>
                <div class="bar-track"><div class="bar-fill rust" style="width:${rw.toFixed(1)}%"></div></div>
                <span class="mono" style="text-align:right">${fmt(m.r)} ${m.unit}</span>
              </div>
              <div class="bar-line">
                <span style="color:var(--teal);font-weight:700">Blood</span>
                <div class="bar-track"><div class="bar-fill blood" style="width:${bw.toFixed(1)}%"></div></div>
                <span class="mono" style="text-align:right">${fmt(m.b)} ${m.unit}</span>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
    metaEl.textContent = `Measured on ${data.machine || 'local host'} · ${data.timestamp || ''} · Rust ${rust.version} vs Blood ${blood.version}`;
  } catch {
    summaryEl.innerHTML = '';
    barsEl.innerHTML = `<div class="muted" style="font-size:0.82rem">Run <span class="mono">python3 bench/bench.py</span> to generate benchmark results.</div>`;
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
        <div style="display:flex;gap:4px;flex-wrap:wrap">
          <span class="badge ${c.native ? 'ok' : ''}">${c.native ? 'Native ✓' : 'Bridge'}</span>
          <span class="badge ${c.mse ? 'teal' : ''}">${c.mse ? state.probe.mseType + ' ✓' : 'No MSE'}</span>
        </div>
      </div>
    `
    )
    .join('');
}

function wireEvents() {
  $('omni-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('magnet-input').value.trim();
    if (!v) {
      toast('Paste a magnet:? link, drop a .torrent file, or click "Watch Instant Demo"!');
      $('magnet-input').focus();
      return;
    }
    handleMagnet(v);
  });

  $('pick-torrent-btn').addEventListener('click', () => $('torrent-file-input').click());
  $('empty-torrent-btn').addEventListener('click', () => $('torrent-file-input').click());
  $('pick-video-btn').addEventListener('click', () => $('video-file-input').click());
  $('empty-video-btn').addEventListener('click', () => $('video-file-input').click());
  $('pick-sub-btn').addEventListener('click', () => $('sub-file-input').click());
  $('demo-btn').addEventListener('click', loadDemo);
  $('hero-play-btn').addEventListener('click', loadDemo);

  $('toggle-all-files-btn').addEventListener('click', () => {
    state.showAllFiles = !state.showAllFiles;
    renderFileList();
  });

  $('copy-cli-btn').addEventListener('click', async () => {
    const cli = buildCliCommand(state.current);
    if (!cli) return toast('No magnet loaded yet.');
    await navigator.clipboard?.writeText(cli);
    toast('Copied desktop VLC stream command! Paste in Terminal.');
  });

  $('mode-instant-btn').addEventListener('click', () => {
    if (!state.current?.magnet) {
      toast('Drop a .torrent or paste a magnet link first.');
      return;
    }
    mountInstantPlayer(state.activeFileIndex);
  });
  $('mode-webrtc-btn').addEventListener('click', () => startWebRtcStream(state.activeFileIndex));
  $('mode-native-btn').addEventListener('click', () => {
    state.playMode = 'native';
    updatePlayModeButtons();
    const url = buildStreamUrl(state.activeFileIndex);
    if (url) {
      showVideoSurface();
      $('video-player').src = url;
      attachExistingSubtitle();
      $('video-player').play().catch(() => {});
    } else {
      toast('Connect a Rust/Blood backend or drop a local video file for direct playback.');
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
      toast('Online Bridge handles MKV automatically. Connect Rust/Blood backend for local FFmpeg.');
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
      toast('PiP works for Local, Demo, WebRTC, and Backend video streams.');
    }
  });

  $('copy-stream-btn').addEventListener('click', async () => {
    const shareUrl = state.current?.magnet
      ? `${location.origin}${location.pathname}?magnet=${encodeURIComponent(state.current.magnet)}`
      : buildStreamUrl(state.activeFileIndex);
    if (!shareUrl) return toast('Load a video or magnet first.');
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
    const v = $('video-player');
    v.pause();
    v.removeAttribute('src');
    v.load();
    showEmptyStage();
    $('status-card').classList.add('hidden');
    $('file-list').innerHTML = `<div class="muted" style="font-size:0.82rem;padding:12px 4px">Drop a <span class="mono">.torrent</span> file to inspect every video, find the fastest file to start, and check tracker compatibility.</div>`;
    $('file-count').textContent = '0';
    $('now-playing').textContent = 'Nothing playing — open a .torrent, paste a magnet, or click Demo';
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
        : 'Online Studio active (no backend needed)';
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
    dlg.close();
    toast('Switched to Online Studio');
  });

  const vEl = $('video-player');
  vEl.addEventListener('playing', () => markPlaying(state.mode === 'backend' ? `${state.backend?.engine} HTTP 206` : 'Direct stream'));
  vEl.addEventListener('error', () => {
    clearGraceWatchdog();
    if (state.current?.magnet && state.playMode !== 'instant') {
      toast('Direct codec unsupported — switching to Online Bridge!');
      mountInstantPlayer(state.activeFileIndex);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    const v = $('video-player');
    if (v.classList.contains('hidden') || !v.src) return;
    if (e.key === ' ') { e.preventDefault(); v.paused ? v.play() : v.pause(); }
    else if (e.key === 'ArrowRight') v.currentTime += 10;
    else if (e.key === 'ArrowLeft') v.currentTime = Math.max(0, v.currentTime - 10);
    else if (e.key === 'ArrowUp') { e.preventDefault(); v.volume = Math.min(1, v.volume + 0.1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); v.volume = Math.max(0, v.volume - 0.1); }
    else if (e.key.toLowerCase() === 'm') v.muted = !v.muted;
    else if (e.key.toLowerCase() === 'f') document.fullscreenElement ? document.exitFullscreen() : v.requestFullscreen?.();
  });
}

(async function init() {
  wireEvents();
  await renderCodecProbe();
  await renderBenchmarks();

  const candidates = [...new Set([state.backendUrl, location.origin, 'http://127.0.0.1:8080', 'http://127.0.0.1:8081'].filter(Boolean))];
  for (const url of candidates) {
    if (url.startsWith('https://kaushalboii.github.io')) continue;
    const r = await probeBackend(url, true);
    if (r.ok) break;
  }
  updateEngineBadge();
  updatePlayModeButtons();

  try {
    const qp = new URLSearchParams(window.location.search);
    const mag = qp.get('magnet');
    if (mag) {
      $('magnet-input').value = mag;
      handleMagnet(mag);
    }
  } catch {}
})();
