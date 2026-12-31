#!/usr/bin/env python3
"""Fair, reproducible head-to-head benchmark for Pexvo Rust vs Pexvo Blood."""
import http.client
import json
import os
import platform
import statistics
import subprocess
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RUST_BIN = ROOT / "backend-rust" / "target" / "release" / "pexvo-rust"
BLOOD_BIN = ROOT / "backend-blood" / "pexvo-blood"

SAMPLE_TORRENT = (
    b"d8:announce18:http://tracker/ann4:infod6:lengthi1048576e4:name8:test.mp4"
    b"12:piece lengthi262144e6:pieces80:"
    + b"01234567890123456789" * 4
    + b"ee"
)


def rss_mb(pid: int) -> float:
    try:
        out = subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)], text=True).strip()
        return int(out) / 1024.0
    except Exception:
        return 0.0


def wait_ready(port: int, timeout: float = 5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
            conn.request("GET", "/api/health")
            res = conn.getresponse()
            res.read()
            conn.close()
            if res.status == 200:
                return
        except Exception:
            time.sleep(0.05)
    raise RuntimeError(f"Server on port {port} did not become ready")


def verify_endpoints(port: int, name: str):
    base = f"http://127.0.0.1:{port}"
    # 1. Health
    with urllib.request.urlopen(f"{base}/api/health", timeout=3) as r:
        health = json.loads(r.read())
        assert r.status == 200 and health["lang"] in ("rust", "blood"), f"{name} health failed: {health}"

    # 2. Torrent parse
    req = urllib.request.Request(
        f"{base}/api/torrent/parse",
        data=SAMPLE_TORRENT,
        headers={"Content-Type": "application/octet-stream"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=3) as r:
        parsed = json.loads(r.read())
        assert parsed["name"] == "test.mp4", f"{name} parse name mismatch: {parsed}"
        assert parsed["totalSize"] == 1048576, f"{name} parse size mismatch: {parsed}"
        assert len(parsed["infoHash"]) == 40, f"{name} parse hash mismatch: {parsed}"

    # 3. Magnet metadata
    mag = "magnet%3A%3Fxt%3Durn%3Abtih%3Add8255ecdc7ca55fb0bbf81323d87062db1f6d1c%26dn%3DBig%2BBuck%2BBunny"
    with urllib.request.urlopen(f"{base}/api/metadata?magnet={mag}", timeout=3) as r:
        md = json.loads(r.read())
        assert md["infoHash"] == "dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c", f"{name} magnet mismatch: {md}"

    # 4. Range 206 payload
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    conn.request("GET", "/api/bench/payload", headers={"Range": "bytes=100-199"})
    res = conn.getresponse()
    chunk = res.read()
    conn.close()
    assert res.status == 206 and len(chunk) == 100, f"{name} range 206 failed: {res.status} len={len(chunk)}"

    # 5. Static HTML
    with urllib.request.urlopen(f"{base}/", timeout=3) as r:
        html = r.read().decode("utf-8", errors="ignore")
        assert "Pexvo" in html, f"{name} static index failed"

    # 6. Synthetic MP4 sample + HTTP 206 video seek
    req_s = urllib.request.Request(f"{base}/api/sample", data=b"", method="POST")
    with urllib.request.urlopen(req_s, timeout=15) as r:
        sample = json.loads(r.read())
        assert sample["totalSize"] > 10000, f"{name} sample failed: {sample}"
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("GET", f"/api/stream?id={sample['id']}&fileIndex=0", headers={"Range": "bytes=0-65535"})
    res = conn.getresponse()
    vchunk = res.read()
    conn.close()
    assert res.status == 206 and len(vchunk) == 65536, f"{name} video range 206 failed: {res.status}"

    return health, parsed["infoHash"]


def bench_health(port: int, n: int = 1000):
    lat = []
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    # Warmup
    for _ in range(50):
        conn.request("GET", "/api/health")
        conn.getresponse().read()
    t0 = time.perf_counter()
    for _ in range(n):
        s = time.perf_counter()
        conn.request("GET", "/api/health")
        res = conn.getresponse()
        res.read()
        lat.append((time.perf_counter() - s) * 1000.0)
    elapsed = time.perf_counter() - t0
    conn.close()
    lat.sort()
    return {
        "health_rps": n / elapsed,
        "health_p50_ms": lat[int(len(lat) * 0.50)],
        "health_p95_ms": lat[int(len(lat) * 0.95)],
        "health_p99_ms": lat[int(len(lat) * 0.99)],
    }


def bench_range_stream(port: int, rounds: int = 40):
    # Each round streams full 4 MiB deterministic payload with Range: bytes=0-4194303
    total_bytes = 0
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    # Warmup
    for _ in range(4):
        conn.request("GET", "/api/bench/payload", headers={"Range": "bytes=0-4194303"})
        conn.getresponse().read()
    t0 = time.perf_counter()
    for _ in range(rounds):
        conn.request("GET", "/api/bench/payload", headers={"Range": "bytes=0-4194303"})
        res = conn.getresponse()
        data = res.read()
        assert res.status == 206
        total_bytes += len(data)
    elapsed = time.perf_counter() - t0
    conn.close()
    return (total_bytes / (1024.0 * 1024.0)) / elapsed


def bench_sha1(port: int):
    # 1 MiB * 40 iterations = 40 MiB hashed
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/bench/sha1?bytes=1048576&iters=40", timeout=30) as r:
        data = json.loads(r.read())
    return data["mbPerSec"], data["digest"]


def bench_bencode(port: int):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/bench/bencode?iters=2000",
        data=SAMPLE_TORRENT,
        headers={"Content-Type": "application/octet-stream"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.loads(r.read())
    return data["opsPerSec"]


def run_engine(name: str, bin_path: Path, port: int, version: str):
    env = os.environ.copy()
    env["PORT"] = str(port)
    env["WEB_DIR"] = str(ROOT / "web")
    env["CACHE_DIR"] = str(ROOT / "tmp")
    proc = subprocess.Popen([str(bin_path)], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        wait_ready(port)
        idle_rss = rss_mb(proc.pid)
        health, info_hash = verify_endpoints(port, name)
        h_stats = bench_health(port, 1000)
        range_mb_s = bench_range_stream(port, 40)
        sha1_mb_s, sha1_digest = bench_sha1(port)
        bencode_ops = bench_bencode(port)
        peak_rss = rss_mb(proc.pid)
        bin_kb = bin_path.stat().st_size / 1024.0
        print(
            f"[{name.upper()}] ✅ verified | infoHash={info_hash[:12]}… | "
            f"Range={range_mb_s:.0f} MB/s | Health={h_stats['health_rps']:.0f} req/s "
            f"(p50={h_stats['health_p50_ms']:.3f}ms p99={h_stats['health_p99_ms']:.3f}ms) | "
            f"SHA1={sha1_mb_s:.0f} MB/s | Bencode={bencode_ops:.0f} ops/s | "
            f"RSS={idle_rss:.1f}->{peak_rss:.1f} MB | Bin={bin_kb:.0f} KB"
        )
        return {
            "version": version,
            "binary_kb": round(bin_kb, 1),
            "rss_mb": round(idle_rss, 2),
            "rss_after_mb": round(peak_rss, 2),
            "range_mb_s": round(range_mb_s, 1),
            "health_rps": round(h_stats["health_rps"], 1),
            "health_p50_ms": round(h_stats["health_p50_ms"], 3),
            "health_p95_ms": round(h_stats["health_p95_ms"], 3),
            "health_p99_ms": round(h_stats["health_p99_ms"], 3),
            "sha1_mb_s": round(sha1_mb_s, 1),
            "sha1_digest": sha1_digest,
            "bencode_ops_s": round(bencode_ops, 1),
            "info_hash": info_hash,
        }
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except Exception:
            proc.kill()


def main():
    rust_ver = subprocess.check_output(["rustc", "--version"], text=True).strip().split()[1]
    blood_bin = os.path.expanduser("~/.blood/bin/blood")
    blood_ver = subprocess.check_output([blood_bin, "--version"], text=True).strip().split()[1]
    rust = run_engine("rust", RUST_BIN, 18080, rust_ver)
    blood = run_engine("blood", BLOOD_BIN, 18081, blood_ver)

    assert rust["info_hash"] == blood["info_hash"], "infoHash mismatch between Rust and Blood!"
    assert rust["sha1_digest"] == blood["sha1_digest"], "SHA-1 digest mismatch between Rust and Blood!"

    out = {
        "machine": f"{platform.system()} {platform.mac_ver()[0] or platform.release()} ({platform.machine()})",
        "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "engines": {"rust": rust, "blood": blood},
    }
    dest_bench = ROOT / "bench" / "results.json"
    dest_web = ROOT / "web" / "bench-results.json"
    dest_bench.write_text(json.dumps(out, indent=2) + "\n")
    dest_web.write_text(json.dumps(out, indent=2) + "\n")
    print(f"\nExact parity verified (infoHash & 40MB SHA-1 digest match bit-for-bit).")
    print(f"Saved results to {dest_bench} and {dest_web}")


if __name__ == "__main__":
    main()
