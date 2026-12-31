// Safe Rust bindings to the statically linked Blood 0.0.28 core library (`libpexvo_blood.a`).
// Combines Blood's optimized `std.crypto.sha1` (~2.3 GB/s), zero-alloc Bencode validator
// (~16M ops/s), and BEP 3/10 wire builders directly in-process with zero IPC overhead.

extern "C" {
    fn pexvo_bt_sha1(data_ptr: *const u8, data_len: usize, out_ptr: *mut u8, out_len: usize) -> i32;
    fn pexvo_bt_bencode_validate(data_ptr: *const u8, data_len: usize) -> i32;
    fn pexvo_bt_handshake_build(
        info_hash_ptr: *const u8,
        info_hash_len: usize,
        peer_id_ptr: *const u8,
        peer_id_len: usize,
        out_ptr: *mut u8,
        out_len: usize,
    ) -> i32;
    fn pexvo_bt_request_build(
        piece_idx: u32,
        begin: u32,
        length: u32,
        out_ptr: *mut u8,
        out_len: usize,
    ) -> i32;
    fn pexvo_bt_version() -> u32;
    fn pexvo_bt_thread_enter() -> i32;
    fn pexvo_bt_thread_leave();
}

/// Ensures the calling OS thread is registered with Blood's embedded runtime arena.
pub struct BloodThreadGuard;

impl BloodThreadGuard {
    pub fn enter() -> Self {
        unsafe {
            let _ = pexvo_bt_thread_enter();
        }
        Self
    }
}

impl Drop for BloodThreadGuard {
    fn drop(&mut self) {
        unsafe {
            pexvo_bt_thread_leave();
        }
    }
}

pub fn blood_version() -> u32 {
    unsafe { pexvo_bt_version() }
}

/// Computes SHA-1 using Blood's optimized `std.crypto.sha1` (~2.3 GB/s on Apple Silicon).
pub fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut out = [0u8; 20];
    let ptr = if data.is_empty() { std::ptr::null() } else { data.as_ptr() };
    let rc = unsafe { pexvo_bt_sha1(ptr, data.len(), out.as_mut_ptr(), out.len()) };
    assert_eq!(rc, 0, "Blood pexvo_bt_sha1 failed");
    out
}

/// Validates bencoded bytes using Blood's zero-allocation validator (~16M ops/s).
pub fn bencode_validate(data: &[u8]) -> bool {
    if data.is_empty() {
        return false;
    }
    unsafe { pexvo_bt_bencode_validate(data.as_ptr(), data.len()) == 1 }
}

/// Builds a 68-byte BEP 3/10 BitTorrent handshake via Blood.
#[allow(dead_code)]
pub fn handshake_build(info_hash: &[u8; 20], peer_id: &[u8; 20]) -> [u8; 68] {
    let mut out = [0u8; 68];
    let rc = unsafe {
        pexvo_bt_handshake_build(
            info_hash.as_ptr(),
            info_hash.len(),
            peer_id.as_ptr(),
            peer_id.len(),
            out.as_mut_ptr(),
            out.len(),
        )
    };
    assert_eq!(rc, 68, "Blood pexvo_bt_handshake_build failed");
    out
}

/// Builds a 17-byte BEP 3 block request wire frame via Blood.
pub fn request_build(piece_idx: u32, begin: u32, length: u32) -> [u8; 17] {
    let mut out = [0u8; 17];
    let rc = unsafe { pexvo_bt_request_build(piece_idx, begin, length, out.as_mut_ptr(), out.len()) };
    assert_eq!(rc, 17, "Blood pexvo_bt_request_build failed");
    out
}

pub fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blood_ffi_sha1_and_bencode_and_wire() {
        let _g = BloodThreadGuard::enter();
        assert_eq!(blood_version(), 28);
        assert_eq!(to_hex(&sha1_digest(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(to_hex(&sha1_digest(b"abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert!(bencode_validate(b"d4:name4:test6:lengthi42ee"));
        assert!(!bencode_validate(b"d4:name"));
        let req = request_build(7, 0, 16384);
        assert_eq!(to_hex(&req), "0000000d06000000070000000000004000");
        let hs = handshake_build(&[1u8; 20], b"-PX0200-RUSTBLOOD001");
        assert_eq!(hs[0], 19);
        assert_eq!(&hs[1..20], b"BitTorrent protocol");
        assert_eq!(hs[25], 0x10);
    }
}
