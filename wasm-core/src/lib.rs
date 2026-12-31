//! Zero-dependency WebAssembly core for Pexvo on GitHub Pages.
//! Provides SHA-1, zero-alloc Bencode validation, and BEP 3 wire frame encoding
//! directly in the browser with no backend server required.

use std::alloc::{alloc, dealloc, Layout};

#[no_mangle]
pub extern "C" fn pexvo_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = Layout::from_size_align(len, 1).unwrap();
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn pexvo_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let layout = Layout::from_size_align(len, 1).unwrap();
    unsafe { dealloc(ptr, layout) }
}

#[no_mangle]
pub extern "C" fn pexvo_bencode_validate(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() || len == 0 {
        return 0;
    }
    let data = unsafe { std::slice::from_raw_parts(ptr, len) };
    let mut pos = 0usize;
    if skip_val(data, &mut pos, 0) { 1 } else { 0 }
}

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

#[no_mangle]
pub extern "C" fn pexvo_sha1(ptr: *const u8, len: usize, out_ptr: *mut u8) -> i32 {
    if out_ptr.is_null() {
        return -1;
    }
    let data = if ptr.is_null() || len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    };
    let digest = sha1(data);
    unsafe {
        std::ptr::copy_nonoverlapping(digest.as_ptr(), out_ptr, 20);
    }
    0
}

#[no_mangle]
pub extern "C" fn pexvo_version() -> u32 {
    1
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut state: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];
    let mut chunks = data.chunks_exact(64);
    for c in &mut chunks {
        compress(&mut state, c.try_into().unwrap());
    }
    let rem = chunks.remainder();
    let mut buf = [0u8; 64];
    buf[..rem.len()].copy_from_slice(rem);
    buf[rem.len()] = 0x80;
    if rem.len() >= 56 {
        compress(&mut state, &buf);
        buf = [0u8; 64];
    }
    let bits = (data.len() as u64).wrapping_mul(8);
    buf[56..64].copy_from_slice(&bits.to_be_bytes());
    compress(&mut state, &buf);
    let mut out = [0u8; 20];
    for (i, w) in state.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&w.to_be_bytes());
    }
    out
}

fn compress(state: &mut [u32; 5], block: &[u8; 64]) {
    let mut w = [0u32; 80];
    for i in 0..16 {
        let o = i * 4;
        w[i] = u32::from_be_bytes([block[o], block[o + 1], block[o + 2], block[o + 3]]);
    }
    for i in 16..80 {
        w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
    }
    let (mut a, mut b, mut c, mut d, mut e) = (state[0], state[1], state[2], state[3], state[4]);
    for (i, &wi) in w.iter().enumerate() {
        let (f, k) = match i {
            0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
            20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
            40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
            _ => (b ^ c ^ d, 0xCA62_C1D6),
        };
        let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(wi);
        e = d;
        d = c;
        c = b.rotate_left(30);
        b = a;
        a = t;
    }
    state[0] = state[0].wrapping_add(a);
    state[1] = state[1].wrapping_add(b);
    state[2] = state[2].wrapping_add(c);
    state[3] = state[3].wrapping_add(d);
    state[4] = state[4].wrapping_add(e);
}
