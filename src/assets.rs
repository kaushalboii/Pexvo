/// Embedded single-binary UI assets compiled straight into `./pexvo`.
/// No separate frontend folder or server required.

pub fn get_embedded(path: &str) -> Option<(&'static str, &'static [u8])> {
    match path {
        "/" | "/index.html" => Some(("text/html; charset=utf-8", include_str!("../web/index.html").as_bytes())),
        "/styles.css" => Some(("text/css; charset=utf-8", include_str!("../web/styles.css").as_bytes())),
        "/app.js" => Some(("text/javascript; charset=utf-8", include_str!("../web/app.js").as_bytes())),
        "/bencode.js" => Some(("text/javascript; charset=utf-8", include_str!("../web/bencode.js").as_bytes())),
        "/probe.js" => Some(("text/javascript; charset=utf-8", include_str!("../web/probe.js").as_bytes())),
        "/icon.svg" => Some(("image/svg+xml", include_str!("../web/icon.svg").as_bytes())),
        "/manifest.webmanifest" => Some(("application/json", include_str!("../web/manifest.webmanifest").as_bytes())),
        "/bench-results.json" => Some(("application/json", include_str!("../web/bench-results.json").as_bytes())),
        _ => None,
    }
}
