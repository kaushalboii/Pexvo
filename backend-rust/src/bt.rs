use crate::bencode::decode;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;

/// Percent-encodes raw 20-byte info_hash for BEP 3 HTTP tracker announce.
pub fn percent_encode_raw(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(bytes.len() * 3);
    for &b in bytes {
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

/// Performs a lightweight BEP 3 HTTP tracker announce and parses compact IPv4 peers.
pub fn announce_http_tracker(tracker_url: &str, info_hash: &[u8; 20], port: u16) -> Result<Vec<SocketAddr>, String> {
    let rest = tracker_url
        .strip_prefix("http://")
        .ok_or_else(|| "only http:// trackers supported in zero-dep mode".to_string())?;
    let (host_port, path) = match rest.split_once('/') {
        Some((hp, p)) => (hp, format!("/{p}")),
        None => (rest, "/announce".to_string()),
    };
    let addr = if host_port.contains(':') {
        host_port.to_string()
    } else {
        format!("{host_port}:80")
    };
    let sock = addr
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or_else(|| "dns resolution failed".to_string())?;

    let mut stream = TcpStream::connect_timeout(&sock, Duration::from_secs(3)).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(3))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(3))).ok();

    let sep = if path.contains('?') { '&' } else { '?' };
    let peer_id = b"-PX0100-0123456789ab";
    let req = format!(
        "GET {path}{sep}info_hash={}&peer_id={}&port={port}&uploaded=0&downloaded=0&left=1&compact=1&numwant=30 HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\nUser-Agent: Pexvo/0.1\r\n\r\n",
        percent_encode_raw(info_hash),
        percent_encode_raw(peer_id)
    );
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).map_err(|e| e.to_string())?;

    let header_end = resp
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4)
        .ok_or_else(|| "malformed tracker HTTP response".to_string())?;
    let decoded = decode(&resp[header_end..])?;
    let mut peers = Vec::new();
    if let Some(compact) = decoded.root.get(b"peers").and_then(|v| v.as_bytes()) {
        for chunk in compact.chunks_exact(6) {
            let ip = std::net::Ipv4Addr::new(chunk[0], chunk[1], chunk[2], chunk[3]);
            let p = u16::from_be_bytes([chunk[4], chunk[5]]);
            peers.push(SocketAddr::from((ip, p)));
        }
    }
    Ok(peers)
}

/// Builds a standard 68-byte BEP 3 BitTorrent peer wire handshake (with BEP 10 extension bit set).
#[allow(dead_code)]
pub fn build_handshake(info_hash: &[u8; 20], peer_id: &[u8; 20]) -> [u8; 68] {
    let mut msg = [0u8; 68];
    msg[0] = 19;
    msg[1..20].copy_from_slice(b"BitTorrent protocol");
    msg[25] = 0x10; // BEP 10 extension protocol (for BEP 9 ut_metadata)
    msg[28..48].copy_from_slice(info_hash);
    msg[48..68].copy_from_slice(peer_id);
    msg
}
