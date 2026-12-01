#!/usr/bin/env python3
"""
Prepare self-contained portable Python + static FFmpeg/FFprobe + locked client_config.json
inside `runtime/` for Electron Desktop Installer builds (macOS arm64 & Windows x64).
"""
import argparse
import json
import os
import platform
import shutil
import ssl
import stat
import subprocess
import sys
import tarfile
import urllib.request

try:
    import certifi
    SSL_CTX = ssl.create_default_context(cafile=certifi.where())
except Exception:
    SSL_CTX = ssl.create_default_context()

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUNTIME_DIR = os.path.join(BASE_DIR, "runtime")
CACHE_DIR = os.path.join(BASE_DIR, "build-cache")


def _http_json(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "Voxly-Desktop-Builder"})
    with urllib.request.urlopen(req, timeout=30, context=SSL_CTX) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _download_cached(url: str, filename: str) -> str:
    os.makedirs(CACHE_DIR, exist_ok=True)
    dest = os.path.join(CACHE_DIR, filename)
    if os.path.exists(dest) and os.path.getsize(dest) > 1024:
        print(f"[Cache hit] {filename}")
        return dest
    print(f"[Downloading] {url} -> {dest}")
    tmp = f"{dest}.part"
    req = urllib.request.Request(url, headers={"User-Agent": "Voxly-Desktop-Builder"})
    with urllib.request.urlopen(req, timeout=300, context=SSL_CTX) as resp, open(tmp, "wb") as out:
        shutil.copyfileobj(resp, out, length=1024 * 256)
    os.replace(tmp, dest)
    return dest


def prepare_python(target: str, skip_pip: bool = False) -> str:
    py_dir = os.path.join(RUNTIME_DIR, "python")
    py_bin = os.path.join(py_dir, "python.exe" if target.startswith("win") else "bin/python3")

    if not os.path.exists(py_bin):
        rel = _http_json("https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest")
        triple = "aarch64-apple-darwin" if target == "darwin-arm64" else "x86_64-pc-windows-msvc"
        match_asset = None
        for asset in rel.get("assets", []):
            name = asset.get("name", "")
            if (
                "cpython-3.12." in name
                and triple in name
                and name.endswith("-install_only.tar.gz")
                and not name.endswith(".sha256")
            ):
                match_asset = asset
                break
        if not match_asset:
            raise RuntimeError(f"Could not find python-build-standalone 3.12 asset for {triple}")

        tgz_path = _download_cached(match_asset["browser_download_url"], f"{target}-{match_asset['name']}")
        if os.path.exists(py_dir):
            shutil.rmtree(py_dir)
        os.makedirs(RUNTIME_DIR, exist_ok=True)
        print(f"[Extracting] {tgz_path} -> {RUNTIME_DIR}")
        with tarfile.open(tgz_path, "r:gz") as tf:
            tf.extractall(RUNTIME_DIR)
        if not os.path.exists(py_bin):
            raise RuntimeError(f"Expected python binary missing at {py_bin}")

    req_file = os.path.join(BASE_DIR, "requirements.txt")
    if target == "win32-x64" and platform.system() != "Windows":
        win_site = os.path.join(py_dir, "Lib", "site-packages")
        win_pkgs = [
            "edge-tts>=7.0.0",
            "piper-tts>=1.8.0",
            "vieneu>=3.8.0",
            "numpy>=1.24.0",
            "faster-whisper>=1.1.0",
            "yt-dlp>=2025.1.0",
            "requests>=2.31.0",
            "opencc-python-reimplemented>=0.1.7",
            "librosa>=0.10.0",
            "scikit-learn>=1.3.0",
        ]
        print(f"[Cross-installing Windows cp312-win_amd64 wheels -> {win_site}]")
        subprocess.run(
            [
                sys.executable, "-m", "pip", "install",
                "--no-cache-dir", "--only-binary=:all:",
                "--platform", "win_amd64",
                "--python-version", "3.12",
                "--implementation", "cp",
                "--abi", "cp312",
                "--target", win_site,
                "--upgrade",
                *win_pkgs,
            ],
            check=True,
        )
    elif skip_pip:
        print("[Skipping pip install]")
        return py_bin
    else:
        print(f"[Installing pip dependencies] {py_bin} -m pip install -r {req_file}")
        subprocess.run([py_bin, "-m", "pip", "install", "--upgrade", "pip", "setuptools", "wheel"], check=True)
        subprocess.run([py_bin, "-m", "pip", "install", "--no-cache-dir", "-r", req_file], check=True)

    # Strip __pycache__ & pip wheel caches inside standalone python to slim installer size
    for root, dirs, _files in os.walk(py_dir):
        for d in list(dirs):
            if d == "__pycache__":
                shutil.rmtree(os.path.join(root, d), ignore_errors=True)
                dirs.remove(d)
    return py_bin


def prepare_ffmpeg(target: str) -> None:
    bin_dir = os.path.join(RUNTIME_DIR, "bin")
    os.makedirs(bin_dir, exist_ok=True)
    rel = _http_json("https://api.github.com/repos/eugeneware/ffmpeg-static/releases/latest")
    asset_map = {a["name"]: a["browser_download_url"] for a in rel.get("assets", [])}
    suffix = "darwin-arm64" if target == "darwin-arm64" else "win32-x64"
    exe_ext = ".exe" if target.startswith("win") else ""

    for tool in ("ffmpeg", "ffprobe"):
        asset_name = f"{tool}-{suffix}"
        if asset_name not in asset_map:
            raise RuntimeError(f"Missing static asset {asset_name}")
        cached = _download_cached(asset_map[asset_name], asset_name)
        dest = os.path.join(bin_dir, f"{tool}{exe_ext}")
        shutil.copy2(cached, dest)
        if not target.startswith("win"):
            os.chmod(dest, os.stat(dest).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        print(f"[FFmpeg ready] {dest}")


def prepare_client_config(license_url: str) -> None:
    clean_url = (license_url or "").strip().rstrip("/")
    cfg = {
        "isCustomerClient": True,
        "licenseServerUrl": clean_url,
        "builtAt": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
        "note": "Voxly Studio Desktop Customer Client — Online HWID + License Quota Verification"
    }
    dest = os.path.join(RUNTIME_DIR, "client_config.json")
    with open(dest, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
    print(f"[Client config ready] {dest} -> {clean_url or '(UNCONFIGURED)'}")


def main() -> None:
    default_target = "darwin-arm64" if platform.system() == "Darwin" else "win32-x64"
    parser = argparse.ArgumentParser()
    parser.add_argument("--target", choices=["darwin-arm64", "win32-x64"], default=default_target)
    parser.add_argument("--license-url", default="https://voxly-license-master.onrender.com")
    parser.add_argument("--clean", action="store_true")
    parser.add_argument("--skip-pip", action="store_true")
    args = parser.parse_args()

    marker = os.path.join(RUNTIME_DIR, ".target")
    prev_target = open(marker).read().strip() if os.path.exists(marker) else ""
    if (args.clean or (prev_target and prev_target != args.target)) and os.path.exists(RUNTIME_DIR):
        shutil.rmtree(RUNTIME_DIR)
    os.makedirs(RUNTIME_DIR, exist_ok=True)
    with open(marker, "w", encoding="utf-8") as mf:
        mf.write(args.target)

    auto_skip = args.skip_pip or (args.target == "win32-x64" and platform.system() != "Windows")
    prepare_python(args.target, skip_pip=auto_skip)
    prepare_ffmpeg(args.target)
    prepare_client_config(args.license_url)

    # Compile macOS Apple Vision OCR helper if building on Darwin
    if args.target == "darwin-arm64" and platform.system() == "Darwin":
        ocr_swift = os.path.join(BASE_DIR, "subtitle_ocr_mac.swift")
        ocr_bin = os.path.join(BASE_DIR, "subtitle_ocr_mac")
        if os.path.exists(ocr_swift) and not os.path.exists(ocr_bin):
            swiftc = shutil.which("swiftc") or "/usr/bin/swiftc"
            if os.path.exists(swiftc):
                subprocess.run([swiftc, "-O", ocr_swift, "-o", ocr_bin], check=True)
                print(f"[OCR ready] {ocr_bin}")


if __name__ == "__main__":
    main()
