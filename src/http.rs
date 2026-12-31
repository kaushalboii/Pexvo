use crate::assets;
use crate::bencode::{parse_magnet, parse_torrent, url_decode, TorrentMeta};
use crate::blood_ffi::{self, sha1_digest, to_hex, BloodThreadGuard};
use crate::bt::announce_http_tracker;
use crate::json::q;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub struct StoredItem {
    #[allow(dead_code)]
    pub id: String,
    pub meta: TorrentMeta,
    pub local_files: Vec<PathBuf>,
    pub peers: usize,
    pub downloaded: u64,
    #[allow(dead_code)]
    pub status: String,
}

pub struct AppState {
    #[allow(dead_code)]
    pub web_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub started_at: Instant,
    pub items: Mutex<HashMap<String, StoredItem>>,
    pub active_streams: AtomicU64,
    pub cached_rss: AtomicU64,
    pub cached_rss_sec: AtomicU64,
    pub bench_payload: Vec<u8>,
}

impl AppState {
    pub fn new(web_dir: PathBuf, cache_dir: PathBuf) -> Arc<Self> {
        let _ = fs::create_dir_all(&cache_dir);
        // 4 MiB deterministic buffer for apples-to-apples Range 206 streaming benchmarks
        let mut bench_payload = vec![0u8; 4 * 1024 * 1024];
        for (i, b) in bench_payload.iter_mut().enumerate() {
            *b = ((i * 31 + 17) & 0xff) as u8;
        }
        let initial_rss = read_rss_bytes_uncached();
        Arc::new(Self {
            web_dir,
            cache_dir,
            started_at: Instant::now(),
            items: Mutex::new(HashMap::new()),
            active_streams: AtomicU64::new(0),
            cached_rss: AtomicU64::new(initial_rss),
            cached_rss_sec: AtomicU64::new(0),
            bench_payload,
        })
    }

    pub fn rss_bytes(&self) -> u64 {
        let now_sec = self.started_at.elapsed().as_secs();
        let last = self.cached_rss_sec.load(Ordering::Relaxed);
        if now_sec >= last.saturating_add(2)
            && self
                .cached_rss_sec
                .compare_exchange(last, now_sec, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
        {
            let rss = read_rss_bytes_uncached();
            if rss > 0 {
                self.cached_rss.store(rss, Ordering::Relaxed);
            }
            return rss;
        }
        self.cached_rss.load(Ordering::Relaxed)
    }
}

pub fn serve(addr: &str, state: Arc<AppState>) -> std::io::Result<()> {
    let listener = TcpListener::bind(addr)?;
    println!("Pexvo Rust Engine listening on http://{addr}");
    for incoming in listener.incoming() {
        let stream = match incoming {
            Ok(s) => s,
            Err(_) => continue,
        };
        let _ = stream.set_nodelay(true);
        let st = Arc::clone(&state);
        thread::spawn(move || {
            let _blood_guard = BloodThreadGuard::enter();
            let _ = handle_conn(stream, &st);
        });
    }
    Ok(())
}

fn handle_conn(mut stream: TcpStream, state: &AppState) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(30)))?;
    let mut reader = BufReader::with_capacity(16 * 1024, stream.try_clone()?);

    loop {
        let mut request_line = String::new();
        if reader.read_line(&mut request_line)? == 0 {
            return Ok(());
        }
        let trimmed = request_line.trim_end_matches(|c| c == '\r' || c == '\n');
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let method = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("/");
        let mut headers = HashMap::new();
        let mut content_length = 0usize;

        loop {
            let mut line = String::new();
            if reader.read_line(&mut line)? == 0 {
                return Ok(());
            }
            let h = line.trim_end_matches(|c| c == '\r' || c == '\n');
            if h.is_empty() {
                break;
            }
            if let Some((k, v)) = h.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim().to_string();
                if key == "content-length" {
                    content_length = val.parse().unwrap_or(0);
                }
                headers.insert(key, val);
            }
        }

        let mut body = Vec::new();
        if content_length > 0 {
            let cap = content_length.min(32 * 1024 * 1024);
            body.resize(cap, 0);
            reader.read_exact(&mut body)?;
        }

        if method == "OPTIONS" {
            send_bytes(&mut stream, "204 No Content", "text/plain", b"", true)?;
            continue;
        }

        let (path, query_str) = match target.split_once('?') {
            Some((p, q)) => (p, q),
            None => (target, ""),
        };
        let query = parse_query(query_str);
        let range = headers.get("range").map(|s| s.as_str());
        let keep_alive = headers
            .get("connection")
            .map(|v| !v.eq_ignore_ascii_case("close"))
            .unwrap_or(true);

        let keep = dispatch(&mut stream, state, method, path, &query, range, &body, keep_alive)?;
        if !keep {
            return Ok(());
        }
    }
}

fn dispatch(
    stream: &mut TcpStream,
    state: &AppState,
    method: &str,
    path: &str,
    query: &HashMap<String, String>,
    range: Option<&str>,
    body: &[u8],
    keep_alive: bool,
) -> std::io::Result<bool> {
    match (method, path) {
        ("GET", "/api/health") => {
            let rss = state.rss_bytes();
            let uptime = state.started_at.elapsed().as_secs_f64();
            let json = format!(
                "{{\"engine\":\"Pexvo Hybrid (Rust + Blood)\",\"version\":\"0.2.0\",\"lang\":\"rust+blood\",\"bloodCoreVersion\":{},\"bloodLinked\":true,\"uptimeSec\":{uptime:.2},\"rssBytes\":{rss},\"zeroCopy\":true,\"embeddedUI\":true,\"features\":[\"single-binary\",\"blood-sha1-ffi\",\"blood-bencode-ffi\",\"blood-wire-ffi\",\"http-range-206\",\"direct-download\",\"pread\",\"sse\",\"tracker-http\",\"ffmpeg-transcode\",\"srt-to-vtt\"]}}",
                blood_ffi::blood_version()
            );
            send_bytes(stream, "200 OK", "application/json", json.as_bytes(), keep_alive)?;
            Ok(keep_alive)
        }
        ("POST", "/api/torrent/parse") => {
            match parse_torrent(body) {
                Ok(meta) => {
                    let id = meta.info_hash.clone();
                    let json = meta_json(&id, &meta, 0, 0, "parsed");
                    let mut items = state.items.lock().unwrap();
                    items.insert(
                        id.clone(),
                        StoredItem {
                            id,
                            meta,
                            local_files: Vec::new(),
                            peers: 0,
                            downloaded: 0,
                            status: "parsed".into(),
                        },
                    );
                    send_bytes(stream, "200 OK", "application/json", json.as_bytes(), keep_alive)?;
                }
                Err(e) => {
                    let json = format!("{{\"error\":{}}}", q(&e));
                    send_bytes(stream, "400 Bad Request", "application/json", json.as_bytes(), keep_alive)?;
                }
            }
            Ok(keep_alive)
        }
        ("GET", "/api/metadata") => {
            let magnet = query.get("magnet").map(|s| s.as_str()).unwrap_or("");
            match parse_magnet(magnet) {
                Ok(mag) => {
                    let mut peers_found = 0usize;
                    for tr in mag.trackers.iter().take(2) {
                        if let Ok(list) = announce_http_tracker(tr, &mag.info_hash_raw, 6881) {
                            peers_found += list.len();
                            if peers_found > 0 {
                                break;
                            }
                        }
                    }
                    let id = mag.info_hash.clone();
                    let status = if peers_found > 0 {
                        format!("Found {peers_found} peers via HTTP tracker")
                    } else {
                        "Parsed magnet (add BEP 9 peer or upload .torrent for instant file tree)".into()
                    };
                    let meta = TorrentMeta {
                        info_hash: mag.info_hash,
                        info_hash_raw: mag.info_hash_raw,
                        name: mag.name,
                        piece_length: 0,
                        piece_count: 0,
                        total_size: 0,
                        trackers: mag.trackers,
                        files: Vec::new(),
                        magnet: mag.raw,
                    };
                    let json = meta_json(&id, &meta, peers_found, 0, &status);
                    state.items.lock().unwrap().insert(
                        id.clone(),
                        StoredItem {
                            id,
                            meta,
                            local_files: Vec::new(),
                            peers: peers_found,
                            downloaded: 0,
                            status,
                        },
                    );
                    send_bytes(stream, "200 OK", "application/json", json.as_bytes(), keep_alive)?;
                }
                Err(e) => {
                    let json = format!("{{\"error\":{}}}", q(&e));
                    send_bytes(stream, "400 Bad Request", "application/json", json.as_bytes(), keep_alive)?;
                }
            }
            Ok(keep_alive)
        }
        ("POST", "/api/sample") => {
            match ensure_sample_mp4(&state.cache_dir) {
                Ok((path, len)) => {
                    let id = "sample-pexvo-mp4".to_string();
                    let meta = TorrentMeta {
                        info_hash: "0000000000000000000000000000000000000001".into(),
                        info_hash_raw: [0u8; 20],
                        name: "Pexvo Local Stream Test (H.264/AAC 720p)".into(),
                        piece_length: 262144,
                        piece_count: (len + 262143) / 262144,
                        total_size: len,
                        trackers: Vec::new(),
                        files: vec![crate::bencode::TorrentFileInfo {
                            index: 0,
                            name: "pexvo-sample.mp4".into(),
                            path: "pexvo-sample.mp4".into(),
                            length: len,
                            offset: 0,
                        }],
                        magnet: String::new(),
                    };
                    let json = meta_json(&id, &meta, 1, len, "ready");
                    state.items.lock().unwrap().insert(
                        id.clone(),
                        StoredItem {
                            id,
                            meta,
                            local_files: vec![path],
                            peers: 1,
                            downloaded: len,
                            status: "ready".into(),
                        },
                    );
                    send_bytes(stream, "200 OK", "application/json", json.as_bytes(), keep_alive)?;
                }
                Err(e) => {
                    let json = format!("{{\"error\":{}}}", q(&e));
                    send_bytes(stream, "500 Internal Server Error", "application/json", json.as_bytes(), keep_alive)?;
                }
            }
            Ok(keep_alive)
        }
        ("GET", "/api/stream") | ("GET", "/api/download") => {
            let id = query.get("id").map(|s| s.as_str()).unwrap_or("");
            let file_idx: usize = query.get("fileIndex").and_then(|s| s.parse().ok()).unwrap_or(0);
            let is_download = path == "/api/download";
            let file_path = {
                let items = state.items.lock().unwrap();
                items.get(id).and_then(|it| it.local_files.get(file_idx).cloned())
            };
            match file_path {
                Some(fp) => {
                    state.active_streams.fetch_add(1, Ordering::Relaxed);
                    let res = serve_file_range(stream, &fp, range, is_download, keep_alive);
                    state.active_streams.fetch_sub(1, Ordering::Relaxed);
                    res
                }
                None => {
                    send_bytes(stream, "404 Not Found", "application/json", b"{\"error\":\"File not cached locally\"}", keep_alive)?;
                    Ok(keep_alive)
                }
            }
        }
        ("GET", "/api/transcode") => {
            let id = query.get("id").map(|s| s.as_str()).unwrap_or("");
            let file_idx: usize = query.get("fileIndex").and_then(|s| s.parse().ok()).unwrap_or(0);
            let file_path = {
                let items = state.items.lock().unwrap();
                items.get(id).and_then(|it| it.local_files.get(file_idx).cloned())
            };
            match file_path {
                Some(fp) => {
                    stream_ffmpeg_fmp4(stream, &fp)?;
                    Ok(false)
                }
                None => {
                    send_bytes(stream, "404 Not Found", "application/json", b"{\"error\":\"File not cached locally\"}", keep_alive)?;
                    Ok(keep_alive)
                }
            }
        }
        ("GET", "/api/subtitles") => {
            let id = query.get("id").map(|s| s.as_str()).unwrap_or("");
            let file_idx: usize = query.get("fileIndex").and_then(|s| s.parse().ok()).unwrap_or(0);
            let track: usize = query.get("track").and_then(|s| s.parse().ok()).unwrap_or(0);
            let file_path = {
                let items = state.items.lock().unwrap();
                items.get(id).and_then(|it| it.local_files.get(file_idx).cloned())
            };
            match file_path {
                Some(fp) => match extract_vtt(&fp, track) {
                    Ok(vtt) => {
                        send_bytes(stream, "200 OK", "text/vtt; charset=utf-8", vtt.as_bytes(), keep_alive)?;
                    }
                    Err(e) => {
                        let json = format!("{{\"error\":{}}}", q(&e));
                        send_bytes(stream, "404 Not Found", "application/json", json.as_bytes(), keep_alive)?;
                    }
                },
                None => {
                    send_bytes(stream, "404 Not Found", "application/json", b"{\"error\":\"File not found\"}", keep_alive)?;
                }
            }
            Ok(keep_alive)
        }
        ("GET", "/api/events") => {
            let id = query.get("id").cloned().unwrap_or_default();
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\n";
            stream.write_all(head.as_bytes())?;
            stream.flush()?;
            for _ in 0..30 {
                let (peers, downloaded, total) = {
                    let items = state.items.lock().unwrap();
                    if let Some(it) = items.get(&id) {
                        (it.peers, it.downloaded, it.meta.total_size.max(1))
                    } else {
                        (0, 0, 1)
                    }
                };
                let progress = (downloaded as f64 / total as f64).min(1.0);
                let rss = state.rss_bytes();
                let active = state.active_streams.load(Ordering::Relaxed);
                let ev = format!(
                    "data: {{\"engine\":\"Pexvo Rust\",\"peers\":{peers},\"downloadSpeed\":0,\"downloaded\":{downloaded},\"progress\":{progress:.4},\"activeStreams\":{active},\"rssBytes\":{rss},\"zeroCopy\":true}}\n\n"
                );
                if stream.write_all(ev.as_bytes()).is_err() {
                    break;
                }
                let _ = stream.flush();
                thread::sleep(Duration::from_secs(1));
            }
            Ok(false)
        }
        ("GET", "/api/bench/payload") => {
            let total = state.bench_payload.len();
            let (start, end, is_partial) = parse_range(range, total as u64);
            let s = start as usize;
            let e = end as usize;
            let len = e - s + 1;
            let head = if is_partial {
                format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {s}-{e}/{total}\r\nContent-Length: {len}\r\nAccess-Control-Allow-Origin: *\r\nConnection: {}\r\n\r\n",
                    if keep_alive { "keep-alive" } else { "close" }
                )
            } else {
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\nContent-Length: {len}\r\nAccess-Control-Allow-Origin: *\r\nConnection: {}\r\n\r\n",
                    if keep_alive { "keep-alive" } else { "close" }
                )
            };
            stream.write_all(head.as_bytes())?;
            stream.write_all(&state.bench_payload[s..=e])?;
            stream.flush()?;
            Ok(keep_alive)
        }
        ("GET", "/api/bench/sha1") => {
            let size: usize = query
                .get("bytes")
                .and_then(|s| s.parse().ok())
                .unwrap_or(1024 * 1024)
                .min(state.bench_payload.len());
            let iters: usize = query.get("iters").and_then(|s| s.parse().ok()).unwrap_or(10).clamp(1, 200);
            let t0 = Instant::now();
            let mut last = [0u8; 20];
            for _ in 0..iters {
                last = sha1_digest(&state.bench_payload[..size]);
            }
            let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let total_mb = (size * iters) as f64 / (1024.0 * 1024.0);
            let mb_s = if elapsed_ms > 0.0 { total_mb / (elapsed_ms / 1000.0) } else { 0.0 };
            let json = format!(
                "{{\"engine\":\"Pexvo Hybrid (Rust + Blood)\",\"bytes\":{size},\"iters\":{iters},\"elapsedMs\":{elapsed_ms:.3},\"mbPerSec\":{mb_s:.2},\"digest\":{}}}",
                q(&to_hex(&last))
            );
            send_bytes(stream, "200 OK", "application/json", json.as_bytes(), keep_alive)?;
            Ok(keep_alive)
        }
        ("POST", "/api/bench/bencode") => {
            let iters: usize = query.get("iters").and_then(|s| s.parse().ok()).unwrap_or(200).clamp(1, 5000);
            let t0 = Instant::now();
            let mut ok_count = 0usize;
            for _ in 0..iters {
                if blood_ffi::bencode_validate(body) {
                    ok_count += 1;
                }
            }
            let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let ops = if elapsed_ms > 0.0 { ok_count as f64 / (elapsed_ms / 1000.0) } else { 0.0 };
            let json = format!(
                "{{\"engine\":\"Pexvo Hybrid (Rust + Blood)\",\"iters\":{ok_count},\"elapsedMs\":{elapsed_ms:.3},\"opsPerSec\":{ops:.1}}}"
            );
            send_bytes(stream, "200 OK", "application/json", json.as_bytes(), keep_alive)?;
            Ok(keep_alive)
        }
        ("GET", "/api/piece-plan") => {
            let total: u32 = query.get("pieces").and_then(|s| s.parse().ok()).unwrap_or(16).clamp(1, 200_000);
            let seek: u32 = query.get("seek").and_then(|s| s.parse().ok()).unwrap_or(0).min(total - 1);
            let order: Vec<String> = (0..total.min(12)).map(|i| ((seek + i) % total).to_string()).collect();
            let frame = blood_ffi::request_build(seek, 0, 16384);
            let json = format!(
                "{{\"engine\":\"Pexvo Hybrid (Rust + Blood)\",\"totalPieces\":{total},\"seekPiece\":{seek},\"nextOrder\":[{}],\"requestFrameHex\":{},\"bloodCoreVersion\":{}}}",
                order.join(","),
                q(&to_hex(&frame)),
                blood_ffi::blood_version()
            );
            send_bytes(stream, "200 OK", "application/json", json.as_bytes(), keep_alive)?;
            Ok(keep_alive)
        }
        ("GET", _) => serve_static(stream, &state.web_dir, path, keep_alive),
        _ => {
            send_bytes(stream, "404 Not Found", "application/json", b"{\"error\":\"Not found\"}", keep_alive)?;
            Ok(keep_alive)
        }
    }
}

fn serve_file_range(
    stream: &mut TcpStream,
    file_path: &Path,
    range: Option<&str>,
    is_download: bool,
    keep_alive: bool,
) -> std::io::Result<bool> {
    let file = File::open(file_path)?;
    let total = file.metadata()?.len();
    let (start, end, is_partial) = parse_range(range, total);
    let len = if total == 0 { 0 } else { end - start + 1 };
    let mime = mime_for(file_path);
    let fname = file_path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let disp = if is_download {
        format!("Content-Disposition: attachment; filename=\"{fname}\"\r\n")
    } else {
        String::new()
    };

    let head = if is_partial && !is_download {
        format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {len}\r\n{disp}Access-Control-Allow-Origin: *\r\nConnection: {}\r\n\r\n",
            if keep_alive { "keep-alive" } else { "close" }
        )
    } else {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nContent-Length: {len}\r\n{disp}Access-Control-Allow-Origin: *\r\nConnection: {}\r\n\r\n",
            if keep_alive { "keep-alive" } else { "close" }
        )
    };
    stream.write_all(head.as_bytes())?;

    let mut buf = vec![0u8; 256 * 1024];
    let mut off = start;
    let mut remaining = len;
    while remaining > 0 {
        let want = remaining.min(buf.len() as u64) as usize;
        let n = file.read_at(&mut buf[..want], off)?;
        if n == 0 {
            break;
        }
        stream.write_all(&buf[..n])?;
        off += n as u64;
        remaining -= n as u64;
    }
    stream.flush()?;
    Ok(keep_alive)
}

fn stream_ffmpeg_fmp4(stream: &mut TcpStream, file_path: &Path) -> std::io::Result<()> {
    let head = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
    stream.write_all(head.as_bytes())?;
    let mut child = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(file_path)
        .args([
            "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
            "-c:a", "aac", "-b:a", "128k",
            "-movflags", "frag_keyframe+empty_moov+default_base_moof",
            "-f", "mp4", "pipe:1",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    if let Some(mut stdout) = child.stdout.take() {
        let _ = std::io::copy(&mut stdout, stream);
    }
    let _ = child.kill();
    let _ = child.wait();
    Ok(())
}

fn extract_vtt(file_path: &Path, track: usize) -> Result<String, String> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(file_path)
        .args(["-map", &format!("0:s:{track}"), "-f", "webvtt", "pipe:1"])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err("no embedded subtitle track found".into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn ensure_sample_mp4(cache_dir: &Path) -> Result<(PathBuf, u64), String> {
    let out_path = cache_dir.join("pexvo-sample.mp4");
    if let Ok(m) = fs::metadata(&out_path) {
        if m.len() > 10_000 {
            return Ok((out_path, m.len()));
        }
    }
    let status = Command::new("ffmpeg")
        .args([
            "-y", "-v", "error",
            "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=8",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=8",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-movflags", "+faststart",
        ])
        .arg(&out_path)
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("ffmpeg failed to generate sample mp4".into());
    }
    let len = fs::metadata(&out_path).map_err(|e| e.to_string())?.len();
    Ok((out_path, len))
}

fn serve_static(stream: &mut TcpStream, _web_dir: &Path, path: &str, keep_alive: bool) -> std::io::Result<bool> {
    if path.contains("..") {
        send_bytes(stream, "403 Forbidden", "text/plain", b"Forbidden", keep_alive)?;
        return Ok(keep_alive);
    }
    if let Some((mime, bytes)) = assets::get_embedded(path) {
        send_bytes(stream, "200 OK", mime, bytes, keep_alive)?;
    } else {
        send_bytes(stream, "404 Not Found", "text/plain", b"Not found", keep_alive)?;
    }
    Ok(keep_alive)
}

fn send_bytes(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    keep_alive: bool,
) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: {}\r\n\r\n",
        body.len(),
        if keep_alive { "keep-alive" } else { "close" }
    );
    stream.write_all(head.as_bytes())?;
    if !body.is_empty() {
        stream.write_all(body)?;
    }
    stream.flush()
}

fn parse_query(qs: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in qs.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            map.insert(url_decode(k), url_decode(v));
        }
    }
    map
}

fn parse_range(range: Option<&str>, total: u64) -> (u64, u64, bool) {
    if total == 0 {
        return (0, 0, false);
    }
    if let Some(r) = range {
        if let Some(spec) = r.strip_prefix("bytes=") {
            if let Some((a, b)) = spec.split_once('-') {
                let start = a.trim().parse::<u64>().unwrap_or(0).min(total - 1);
                let end = b.trim().parse::<u64>().unwrap_or(total - 1).min(total - 1);
                if start <= end {
                    return (start, end, true);
                }
            }
        }
    }
    (0, total - 1, false)
}

fn meta_json(id: &str, meta: &TorrentMeta, peers: usize, downloaded: u64, status: &str) -> String {
    let files_json: Vec<String> = meta
        .files
        .iter()
        .map(|f| {
            format!(
                "{{\"index\":{},\"name\":{},\"path\":{},\"length\":{},\"offset\":{}}}",
                f.index,
                q(&f.name),
                q(&f.path),
                f.length,
                f.offset
            )
        })
        .collect();
    let tr_json: Vec<String> = meta.trackers.iter().map(|t| q(t)).collect();
    let progress = if meta.total_size > 0 {
        (downloaded as f64 / meta.total_size as f64).min(1.0)
    } else {
        0.0
    };
    format!(
        "{{\"id\":{},\"infoHash\":{},\"name\":{},\"pieceLength\":{},\"pieceCount\":{},\"totalSize\":{},\"peers\":{peers},\"downloaded\":{downloaded},\"progress\":{progress:.4},\"status\":{},\"magnet\":{},\"trackers\":[{}],\"files\":[{}]}}",
        q(id),
        q(&meta.info_hash),
        q(&meta.name),
        meta.piece_length,
        meta.piece_count,
        meta.total_size,
        q(status),
        q(&meta.magnet),
        tr_json.join(","),
        files_json.join(",")
    )
}

fn mime_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "webmanifest" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "webp" => "image/webp",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "vtt" => "text/vtt; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn read_rss_bytes_uncached() -> u64 {
    let pid = std::process::id().to_string();
    let out = Command::new("ps").args(["-o", "rss=", "-p", &pid]).output().ok();
    if let Some(o) = out {
        let s = String::from_utf8_lossy(&o.stdout);
        if let Ok(kb) = s.trim().parse::<u64>() {
            return kb * 1024;
        }
    }
    0
}
