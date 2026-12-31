use crate::blood_ffi::{sha1_digest, to_hex};

#[derive(Debug, Clone)]
pub enum BVal<'a> {
    Int(i64),
    Bytes(&'a [u8]),
    List(Vec<BVal<'a>>),
    Dict(Vec<(&'a [u8], BVal<'a>)>),
}

impl<'a> BVal<'a> {
    pub fn get(&self, key: &[u8]) -> Option<&BVal<'a>> {
        if let BVal::Dict(entries) = self {
            for (k, v) in entries {
                if *k == key {
                    return Some(v);
                }
            }
        }
        None
    }

    pub fn as_bytes(&self) -> Option<&'a [u8]> {
        match self {
            BVal::Bytes(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<String> {
        self.as_bytes().map(|b| String::from_utf8_lossy(b).into_owned())
    }

    pub fn as_int(&self) -> Option<i64> {
        match self {
            BVal::Int(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_list(&self) -> Option<&[BVal<'a>]> {
        match self {
            BVal::List(l) => Some(l.as_slice()),
            _ => None,
        }
    }
}

pub struct Decoded<'a> {
    pub root: BVal<'a>,
    pub info_slice: Option<&'a [u8]>,
}

pub fn decode<'a>(data: &'a [u8]) -> Result<Decoded<'a>, String> {
    let mut pos = 0usize;
    let mut info_range: Option<(usize, usize)> = None;
    let root = decode_at(data, &mut pos, 0, &mut info_range)?;
    let info_slice = info_range.map(|(s, e)| &data[s..e]);
    Ok(Decoded { root, info_slice })
}

/// Zero-allocation bencode validator (superseded at runtime by Blood FFI `pexvo_bt_bencode_validate`).
#[allow(dead_code)]
pub fn validate(data: &[u8]) -> bool {
    let mut pos = 0usize;
    skip_val(data, &mut pos, 0)
}

#[allow(dead_code)]
fn skip_val(data: &[u8], pos: &mut usize, depth: usize) -> bool {
    if depth > 64 || *pos >= data.len() {
        return false;
    }
    match data[*pos] {
        b'i' => {
            *pos += 1;
            if *pos < data.len() && data[*pos] == b'-' {
                *pos += 1;
            }
            let start = *pos;
            while *pos < data.len() && data[*pos].is_ascii_digit() {
                *pos += 1;
            }
            if *pos == start || *pos >= data.len() || data[*pos] != b'e' {
                return false;
            }
            *pos += 1;
            true
        }
        b'l' => {
            *pos += 1;
            while *pos < data.len() && data[*pos] != b'e' {
                if !skip_val(data, pos, depth + 1) {
                    return false;
                }
            }
            if *pos >= data.len() {
                return false;
            }
            *pos += 1;
            true
        }
        b'd' => {
            *pos += 1;
            while *pos < data.len() && data[*pos] != b'e' {
                if !skip_bytes(data, pos) || !skip_val(data, pos, depth + 1) {
                    return false;
                }
            }
            if *pos >= data.len() {
                return false;
            }
            *pos += 1;
            true
        }
        b'0'..=b'9' => skip_bytes(data, pos),
        _ => false,
    }
}

#[allow(dead_code)]
fn skip_bytes(data: &[u8], pos: &mut usize) -> bool {
    let start = *pos;
    let mut len = 0usize;
    while *pos < data.len() && data[*pos].is_ascii_digit() {
        len = match len.checked_mul(10).and_then(|v| v.checked_add((data[*pos] - b'0') as usize)) {
            Some(x) => x,
            None => return false,
        };
        *pos += 1;
    }
    if *pos == start || *pos >= data.len() || data[*pos] != b':' {
        return false;
    }
    *pos += 1;
    match pos.checked_add(len) {
        Some(end) if end <= data.len() => {
            *pos = end;
            true
        }
        _ => false,
    }
}

fn decode_at<'a>(
    data: &'a [u8],
    pos: &mut usize,
    depth: usize,
    info_range: &mut Option<(usize, usize)>,
) -> Result<BVal<'a>, String> {
    if depth > 64 {
        return Err("bencode nesting too deep".into());
    }
    let &b = data.get(*pos).ok_or_else(|| "unexpected EOF".to_string())?;
    match b {
        b'i' => {
            *pos += 1;
            let start = *pos;
            let end = data[start..]
                .iter()
                .position(|&c| c == b'e')
                .map(|i| start + i)
                .ok_or_else(|| "unterminated int".to_string())?;
            let s = std::str::from_utf8(&data[start..end]).map_err(|_| "invalid int utf8".to_string())?;
            let n: i64 = s.parse().map_err(|_| format!("invalid int '{s}'"))?;
            *pos = end + 1;
            Ok(BVal::Int(n))
        }
        b'l' => {
            *pos += 1;
            let mut items = Vec::new();
            while *pos < data.len() && data[*pos] != b'e' {
                items.push(decode_at(data, pos, depth + 1, info_range)?);
            }
            if data.get(*pos) != Some(&b'e') {
                return Err("unterminated list".into());
            }
            *pos += 1;
            Ok(BVal::List(items))
        }
        b'd' => {
            *pos += 1;
            let mut entries = Vec::new();
            while *pos < data.len() && data[*pos] != b'e' {
                let key = decode_bytes(data, pos)?;
                let val_start = *pos;
                let val = decode_at(data, pos, depth + 1, info_range)?;
                if depth == 0 && key == b"info" {
                    *info_range = Some((val_start, *pos));
                }
                entries.push((key, val));
            }
            if data.get(*pos) != Some(&b'e') {
                return Err("unterminated dict".into());
            }
            *pos += 1;
            Ok(BVal::Dict(entries))
        }
        b'0'..=b'9' => Ok(BVal::Bytes(decode_bytes(data, pos)?)),
        _ => Err(format!("unexpected byte 0x{b:02x} at {}", *pos)),
    }
}

fn decode_bytes<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    let start = *pos;
    let colon = data[start..]
        .iter()
        .position(|&c| c == b':')
        .map(|i| start + i)
        .ok_or_else(|| "missing ':' in byte string".to_string())?;
    let len_str = std::str::from_utf8(&data[start..colon]).map_err(|_| "invalid len utf8".to_string())?;
    let len: usize = len_str.parse().map_err(|_| "invalid byte len".to_string())?;
    let body_start = colon + 1;
    let body_end = body_start.checked_add(len).ok_or_else(|| "byte len overflow".to_string())?;
    if body_end > data.len() {
        return Err("byte string out of bounds".into());
    }
    *pos = body_end;
    Ok(&data[body_start..body_end])
}

#[derive(Debug, Clone)]
pub struct TorrentFileInfo {
    pub index: usize,
    pub name: String,
    pub path: String,
    pub length: u64,
    pub offset: u64,
}

#[derive(Debug, Clone)]
pub struct TorrentMeta {
    pub info_hash: String,
    #[allow(dead_code)]
    pub info_hash_raw: [u8; 20],
    pub name: String,
    pub piece_length: u64,
    pub piece_count: u64,
    pub total_size: u64,
    pub trackers: Vec<String>,
    pub files: Vec<TorrentFileInfo>,
    pub magnet: String,
}

pub fn parse_torrent(data: &[u8]) -> Result<TorrentMeta, String> {
    let decoded = decode(data)?;
    let info_bytes = decoded.info_slice.ok_or_else(|| "missing info dict".to_string())?;
    let info_hash_raw = sha1_digest(info_bytes);
    let info_hash = to_hex(&info_hash_raw);

    let info = decoded.root.get(b"info").ok_or_else(|| "missing info dict".to_string())?;
    let name = info
        .get(b"name.utf-8")
        .or_else(|| info.get(b"name"))
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| format!("torrent-{}", &info_hash[..8]));
    let piece_length = info.get(b"piece length").and_then(|v| v.as_int()).unwrap_or(0).max(0) as u64;
    let pieces_len = info.get(b"pieces").and_then(|v| v.as_bytes()).map(|b| b.len()).unwrap_or(0);
    let piece_count = (pieces_len / 20) as u64;

    let mut trackers = Vec::new();
    if let Some(a) = decoded.root.get(b"announce").and_then(|v| v.as_str()) {
        if !trackers.contains(&a) {
            trackers.push(a);
        }
    }
    if let Some(tiers) = decoded.root.get(b"announce-list").and_then(|v| v.as_list()) {
        for tier in tiers {
            if let Some(urls) = tier.as_list() {
                for u in urls {
                    if let Some(s) = u.as_str() {
                        if !trackers.contains(&s) {
                            trackers.push(s);
                        }
                    }
                }
            }
        }
    }

    let mut files = Vec::new();
    let mut offset = 0u64;
    if let Some(flist) = info.get(b"files").and_then(|v| v.as_list()) {
        for (index, item) in flist.iter().enumerate() {
            let length = item.get(b"length").and_then(|v| v.as_int()).unwrap_or(0).max(0) as u64;
            let parts: Vec<String> = item
                .get(b"path.utf-8")
                .or_else(|| item.get(b"path"))
                .and_then(|v| v.as_list())
                .map(|l| l.iter().filter_map(|p| p.as_str()).collect())
                .unwrap_or_default();
            let path = if parts.is_empty() { format!("file-{index}") } else { parts.join("/") };
            let fname = parts.last().cloned().unwrap_or_else(|| path.clone());
            files.push(TorrentFileInfo { index, name: fname, path, length, offset });
            offset += length;
        }
    } else {
        let length = info.get(b"length").and_then(|v| v.as_int()).unwrap_or(0).max(0) as u64;
        files.push(TorrentFileInfo { index: 0, name: name.clone(), path: name.clone(), length, offset: 0 });
        offset = length;
    }

    let mut magnet = format!("magnet:?xt=urn:btih:{info_hash}&dn={}", url_encode(&name));
    for tr in trackers.iter().take(6) {
        magnet.push_str("&tr=");
        magnet.push_str(&url_encode(tr));
    }

    Ok(TorrentMeta {
        info_hash,
        info_hash_raw,
        name,
        piece_length,
        piece_count,
        total_size: offset,
        trackers,
        files,
        magnet,
    })
}

#[derive(Debug, Clone)]
pub struct MagnetInfo {
    pub info_hash: String,
    #[allow(dead_code)]
    pub info_hash_raw: [u8; 20],
    pub name: String,
    pub trackers: Vec<String>,
    pub raw: String,
}

pub fn parse_magnet(input: &str) -> Result<MagnetInfo, String> {
    let raw = input.trim();
    if raw.len() == 40 && raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        let lower = raw.to_ascii_lowercase();
        let hash_raw = hex_to_20(&lower)?;
        return Ok(MagnetInfo {
            name: format!("Torrent {}", &lower[..8]),
            info_hash_raw: hash_raw,
            info_hash: lower.clone(),
            trackers: Vec::new(),
            raw: format!("magnet:?xt=urn:btih:{lower}"),
        });
    }
    let query = raw
        .strip_prefix("magnet:?")
        .or_else(|| raw.strip_prefix("MAGNET:?"))
        .ok_or_else(|| "invalid magnet URI".to_string())?;
    let mut info_hash: Option<String> = None;
    let mut name: Option<String> = None;
    let mut trackers = Vec::new();
    for part in query.split('&') {
        if let Some((k, v)) = part.split_once('=') {
            let val = url_decode(v);
            match k {
                "xt" => {
                    if let Some(h) = val.strip_prefix("urn:btih:").or_else(|| val.strip_prefix("URN:BTIH:")) {
                        if h.len() == 40 && h.bytes().all(|b| b.is_ascii_hexdigit()) {
                            info_hash = Some(h.to_ascii_lowercase());
                        } else if let Some(hex) = base32_to_hex(h) {
                            info_hash = Some(hex);
                        }
                    }
                }
                "dn" => name = Some(val),
                "tr" => {
                    if !val.is_empty() && !trackers.contains(&val) {
                        trackers.push(val);
                    }
                }
                _ => {}
            }
        }
    }
    let ih = info_hash.ok_or_else(|| "magnet missing valid btih".to_string())?;
    let ih_raw = hex_to_20(&ih)?;
    Ok(MagnetInfo {
        name: name.unwrap_or_else(|| format!("Torrent {}", &ih[..8])),
        info_hash: ih,
        info_hash_raw: ih_raw,
        trackers,
        raw: raw.to_string(),
    })
}

pub fn hex_to_20(hex: &str) -> Result<[u8; 20], String> {
    if hex.len() != 40 {
        return Err("expected 40 hex chars".into());
    }
    let mut out = [0u8; 20];
    let b = hex.as_bytes();
    for i in 0..20 {
        let hi = from_hex(b[i * 2])?;
        let lo = from_hex(b[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

fn from_hex(c: u8) -> Result<u8, String> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => Err(format!("invalid hex char {}", c as char)),
    }
}

pub fn base32_to_hex(input: &str) -> Option<String> {
    let mut acc = 0u32;
    let mut bits = 0u32;
    let mut out = Vec::with_capacity(20);
    for ch in input.bytes() {
        if ch == b'=' {
            break;
        }
        let val = match ch.to_ascii_uppercase() {
            b'A'..=b'Z' => (ch.to_ascii_uppercase() - b'A') as u32,
            b'2'..=b'7' => (ch - b'2' + 26) as u32,
            _ => return None,
        };
        acc = (acc << 5) | val;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    if out.len() == 20 { Some(to_hex(&out)) } else { None }
}

pub fn url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Ok(hi), Ok(lo)) = (from_hex(bytes[i + 1]), from_hex(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn url_encode(s: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_single_file_torrent() {
        let torrent = b"d8:announce18:http://tracker/ann4:infod6:lengthi1024e4:name8:test.mp412:piece lengthi256e6:pieces20:01234567890123456789ee";
        let meta = parse_torrent(torrent).unwrap();
        assert_eq!(meta.name, "test.mp4");
        assert_eq!(meta.total_size, 1024);
        assert_eq!(meta.piece_count, 1);
        assert_eq!(meta.files.len(), 1);
        assert_eq!(meta.info_hash.len(), 40);
    }

    #[test]
    fn parses_magnet() {
        let m = parse_magnet("magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Big+Buck+Bunny&tr=http%3A%2F%2Fa.b").unwrap();
        assert_eq!(m.info_hash, "dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c");
        assert_eq!(m.name, "Big Buck Bunny");
        assert_eq!(m.trackers, vec!["http://a.b"]);
    }
}
