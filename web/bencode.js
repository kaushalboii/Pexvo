// Pexvo pure-JS zero-dependency Bencode decoder/encoder, Magnet URI parser,
// WebCrypto SHA-1 infoHash calculator, and SRT -> WebVTT converter.

export const Bencode = {
  decode(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let pos = 0;
    let infoRange = null;

    function readUntil(delimByte) {
      const end = bytes.indexOf(delimByte, pos);
      if (end === -1) throw new Error(`Bencode: expected byte ${delimByte} at ${pos}`);
      const slice = bytes.subarray(pos, end);
      pos = end + 1;
      return slice;
    }

    function decodeInt() {
      pos++; // 'i'
      const raw = ascii(readUntil(0x65)); // 'e'
      if (!/^-?(0|[1-9][0-9]*)$/.test(raw)) throw new Error(`Bencode: invalid int "${raw}"`);
      const n = Number(raw);
      return Number.isSafeInteger(n) ? n : BigInt(raw);
    }

    function decodeBytes() {
      const lenStr = ascii(readUntil(0x3a)); // ':'
      const len = parseInt(lenStr, 10);
      if (!Number.isFinite(len) || len < 0 || pos + len > bytes.length) {
        throw new Error(`Bencode: invalid byte string length ${lenStr}`);
      }
      const out = bytes.subarray(pos, pos + len);
      pos += len;
      return out;
    }

    function decodeValue(depth = 0) {
      if (depth > 64) throw new Error('Bencode: nesting too deep');
      const ch = bytes[pos];
      if (ch === 0x69) return decodeInt();
      if (ch === 0x6c) {
        pos++; // 'l'
        const list = [];
        while (pos < bytes.length && bytes[pos] !== 0x65) list.push(decodeValue(depth + 1));
        if (bytes[pos] !== 0x65) throw new Error('Bencode: unterminated list');
        pos++;
        return list;
      }
      if (ch === 0x64) {
        pos++; // 'd'
        const dict = Object.create(null);
        while (pos < bytes.length && bytes[pos] !== 0x65) {
          const key = utf8(decodeBytes());
          const start = pos;
          const val = decodeValue(depth + 1);
          if (depth === 0 && key === 'info') {
            infoRange = [start, pos];
          }
          dict[key] = val;
        }
        if (bytes[pos] !== 0x65) throw new Error('Bencode: unterminated dict');
        pos++;
        return dict;
      }
      if (ch >= 0x30 && ch <= 0x39) return decodeBytes();
      throw new Error(`Bencode: unexpected byte 0x${ch?.toString(16)} at ${pos}`);
    }

    const value = decodeValue(0);
    return { value, infoRange, infoBytes: infoRange ? bytes.subarray(infoRange[0], infoRange[1]) : null };
  },
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
export function utf8(bytes) {
  return bytes instanceof Uint8Array ? utf8Decoder.decode(bytes) : String(bytes ?? '');
}

function ascii(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

export function toHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function base32ToHex(b32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  const clean = b32.toUpperCase().replace(/=+$/, '');
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) return null;
    bits += idx.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    hex += parseInt(bits.slice(i, i + 8), 2).toString(16).padStart(2, '0');
  }
  return hex.length === 40 ? hex : null;
}

export function parseMagnet(input) {
  const raw = input.trim();
  if (/^[0-9a-fA-F]{40}$/.test(raw)) {
    return {
      infoHash: raw.toLowerCase(),
      name: `Torrent ${raw.slice(0, 8)}`,
      trackers: [],
      webSeeds: [],
      magnet: `magnet:?xt=urn:btih:${raw.toLowerCase()}`,
    };
  }
  if (!raw.toLowerCase().startsWith('magnet:?')) {
    throw new Error('Paste a valid magnet:? URI, 40-char infoHash, or drop a .torrent file');
  }
  const params = new URLSearchParams(raw.slice('magnet:?'.length));
  const xts = params.getAll('xt');
  let infoHash = null;
  let hashVersion = 'v1';
  for (const xt of xts) {
    const m = xt.match(/^urn:btih:([0-9a-fA-F]{40}|[A-Za-z2-7]{32})$/i);
    if (m) {
      infoHash = m[1].length === 40 ? m[1].toLowerCase() : base32ToHex(m[1]);
      break;
    }
    const m2 = xt.match(/^urn:btmh:1220([0-9a-fA-F]{64})$/i);
    if (m2) {
      infoHash = m2[1].toLowerCase();
      hashVersion = 'v2';
    }
  }
  if (!infoHash) throw new Error('Magnet link is missing a valid btih/btmh infoHash');
  const trackers = [...new Set(params.getAll('tr').filter(Boolean))];
  const webSeeds = [...new Set(params.getAll('ws').filter(Boolean))];
  const name = params.get('dn') || `Torrent ${infoHash.slice(0, 10)}`;
  return { infoHash, hashVersion, name, trackers, webSeeds, magnet: raw };
}

export async function parseTorrentFile(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const { value: root, infoBytes } = Bencode.decode(buf);
  if (!root || !root.info || !infoBytes) throw new Error('Invalid .torrent: missing info dictionary');

  const hashBuf = await crypto.subtle.digest('SHA-1', infoBytes);
  const infoHash = toHex(hashBuf);
  const info = root.info;
  const name = utf8(info['name.utf-8'] || info.name || file.name.replace(/\.torrent$/i, ''));
  const pieceLength = Number(info['piece length'] || 0);
  const piecesLen = info.pieces ? info.pieces.length : 0;
  const pieceCount = Math.floor(piecesLen / 20);
  const isPrivate = Number(info.private || 0) === 1;

  const trackers = new Set();
  if (root.announce) trackers.add(utf8(root.announce));
  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (Array.isArray(tier)) {
        for (const t of tier) trackers.add(utf8(t));
      }
    }
  }

  const files = [];
  if (Array.isArray(info.files)) {
    let offset = 0;
    info.files.forEach((f, index) => {
      const parts = (f['path.utf-8'] || f.path || []).map(utf8);
      const relPath = parts.join('/') || `file-${index}`;
      const length = Number(f.length || 0);
      files.push({ index, name: parts[parts.length - 1] || relPath, path: relPath, length, offset });
      offset += length;
    });
  } else {
    const length = Number(info.length || 0);
    files.push({ index: 0, name, path: name, length, offset: 0 });
  }

  const totalSize = files.reduce((s, f) => s + f.length, 0);
  const trList = [...trackers];
  const trackerSchemes = { udp: 0, http: 0, https: 0, wss: 0, other: 0 };
  for (const t of trList) {
    const scheme = (t.split('://')[0] || '').toLowerCase();
    if (scheme in trackerSchemes) trackerSchemes[scheme]++;
    else trackerSchemes.other++;
  }
  const magnet =
    `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(name)}` +
    trList.slice(0, 8).map((t) => `&tr=${encodeURIComponent(t)}`).join('');

  return {
    id: infoHash,
    infoHash,
    name,
    pieceLength,
    pieceCount,
    totalSize,
    isPrivate,
    trackers: trList,
    trackerSchemes,
    comment: root.comment ? utf8(root.comment) : '',
    createdBy: root['created by'] ? utf8(root['created by']) : '',
    files,
    magnet,
    rawBytes: buf,
  };
}

export function srtToVtt(srtText) {
  const clean = srtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const body = clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return body.startsWith('WEBVTT') ? body : `WEBVTT\n\n${body}`;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

export function formatSpeed(bps) {
  const n = Number(bps) || 0;
  if (n <= 0) return '0 B/s';
  return `${formatBytes(n)}/s`;
}

export function fileKind(name = '') {
  const ext = name.toLowerCase().split('.').pop();
  if (['mp4', 'm4v', 'mov', 'webm', 'ogv'].includes(ext)) return 'video-native';
  if (['mkv', 'avi', 'wmv', 'flv', 'ts', 'm2ts', 'mpg', 'mpeg'].includes(ext)) return 'video-transcode';
  if (['mp3', 'aac', 'm4a', 'ogg', 'opus', 'flac', 'wav'].includes(ext)) return 'audio';
  if (['srt', 'vtt', 'ass', 'ssa', 'sub'].includes(ext)) return 'subtitle';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg'].includes(ext)) return 'image';
  return 'other';
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
