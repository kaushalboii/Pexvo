mod bencode;
mod bt;
mod http;
mod json;
mod sha1;

use std::env;
use std::path::PathBuf;

fn main() {
    let port = env::var("PORT").unwrap_or_else(|_| "8080".into());
    let host = env::var("HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let web_dir = env::var("WEB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            if PathBuf::from("web").is_dir() {
                PathBuf::from("web")
            } else {
                PathBuf::from("../web")
            }
        });
    let cache_dir = env::var("CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("./tmp"));

    let state = http::AppState::new(web_dir, cache_dir);
    let addr = format!("{host}:{port}");
    if let Err(e) = http::serve(&addr, state) {
        eprintln!("Pexvo Rust Engine error: {e}");
        std::process::exit(1);
    }
}
