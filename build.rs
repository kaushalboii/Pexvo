use std::path::PathBuf;
use std::process::Command;

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let blood_dir = manifest_dir.join("blood-core");
    let lib_path = blood_dir.join("libpexvo_blood.a");

    println!("cargo:rerun-if-changed=blood-core/core.blood");
    println!("cargo:rerun-if-changed=blood-core/package.blood");

    if !lib_path.exists() {
        let blood_bin = std::env::var("BLOOD_BIN").unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_default();
            let candidate = format!("{home}/.blood/bin/blood");
            if std::path::Path::new(&candidate).exists() {
                candidate
            } else {
                "blood".to_string()
            }
        });
        let status = Command::new(&blood_bin)
            .current_dir(&blood_dir)
            .args([
                "build",
                "--release",
                "--emit",
                "staticlib",
                "--emit-header",
                "pexvo_blood.h",
                "--rt-prefix",
                "pexvo_bt",
                "-o",
                "libpexvo_blood.a",
            ])
            .status()
            .expect("failed to invoke blood compiler — install Blood 0.0.28 from https://blood-lang.org/");
        assert!(status.success(), "blood build --emit staticlib failed");
    }

    println!("cargo:rustc-link-search=native={}", blood_dir.display());
    println!("cargo:rustc-link-lib=static=pexvo_blood");
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rustc-link-lib=System");
    }
    #[cfg(target_os = "linux")]
    {
        println!("cargo:rustc-link-lib=pthread");
        println!("cargo:rustc-link-lib=dl");
        println!("cargo:rustc-link-lib=m");
    }
}
