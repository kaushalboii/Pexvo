mod assets;
mod bencode;
mod blood_ffi;
mod bt;
mod http;
mod json;

use std::env;
use std::path::PathBuf;

fn main() {
    let _blood_main = blood_ffi::BloodThreadGuard::enter();
    let port = env::var("PORT").unwrap_or_else(|_| "8080".into());
    let host = env::var("HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let cache_dir = env::var("CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("./tmp"));

    let state = http::AppState::new(PathBuf::from("web"), cache_dir);
    let addr = format!("{host}:{port}");
    println!(
        "Pexvo Unified Engine v0.2.0 (Rust + Blood 0.0.{} core + embedded UI)",
        blood_ffi::blood_version()
    );
    if let Err(e) = http::serve(&addr, state) {
        eprintln!("Pexvo error: {e}");
        std::process::exit(1);
    }
}
