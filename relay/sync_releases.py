#!/usr/bin/env python3
"""Sync the latest Weng installers from GitHub Releases into the relay store.

Run from a systemd timer at 03:03, 12:12 and 18:18 Asia/Shanghai. The script
keeps one current release per platform, writes current.json atomically, and
never replaces a working release with a partial download.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

try:
    TZ = ZoneInfo("Asia/Shanghai")
except ZoneInfoNotFoundError:  # Windows test hosts may not ship tzdata.
    TZ = timezone(timedelta(hours=8), "CST")
API = "https://api.github.com/repos/TwinsEarth/Weng/releases?per_page=30"
PLATFORMS = {
    "win-x64": "-win-x64-unsigned.exe",
    "mac-arm64": "-mac-arm64-unsigned.dmg",
}
VERSION_PATTERN = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$")
CHUNK = 256 * 1024


def log(message: str) -> None:
    print(f"{datetime.now(TZ).isoformat(timespec='seconds')} {message}", flush=True)


def semver(value: str) -> tuple[int, int, int] | None:
    match = VERSION_PATTERN.match(value)
    return None if match is None else (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def github_json(url: str) -> Any:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "weng-relay-sync/1.0",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def download(url: str, target: Path) -> str:
    target.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    temp = target.with_suffix(target.suffix + ".part")
    headers = {"User-Agent": "weng-relay-sync/1.0"}
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=120) as response, temp.open("wb") as output:
        while True:
            chunk = response.read(CHUNK)
            if not chunk:
                break
            digest.update(chunk)
            output.write(chunk)
    if temp.stat().st_size <= 0:
        temp.unlink(missing_ok=True)
        raise RuntimeError(f"empty download: {url}")
    os.replace(temp, target)
    return digest.hexdigest()


def read_sha_asset(release: dict[str, Any], installer_name: str) -> str | None:
    candidates = {installer_name + ".sha256", installer_name.replace("-unsigned.exe", "-unsigned.exe.sha256").replace("-unsigned.dmg", "-unsigned.dmg.sha256")}
    for asset in release.get("assets", []):
        if asset.get("name") in candidates:
            request = urllib.request.Request(
                asset["browser_download_url"],
                headers={"User-Agent": "weng-relay-sync/1.0"},
            )
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    text = response.read(4096).decode("utf-8", "replace").strip()
                match = re.search(r"\b([a-fA-F0-9]{64})\b", text)
                return match.group(1).lower() if match else None
            except OSError:
                return None
    return None


def pick_release(releases: list[dict[str, Any]], suffix: str) -> tuple[str, dict[str, Any], dict[str, Any]] | None:
    for release in releases:
        if release.get("draft") or release.get("prerelease"):
            continue
        tag = str(release.get("tag_name", ""))
        version = tag[1:] if tag.startswith("v") else tag
        if semver(version) is None:
            continue
        for asset in release.get("assets", []):
            name = str(asset.get("name", ""))
            if name.endswith(suffix) and name.startswith("jiaoshoujia-plus-"):
                return version, release, asset
    return None


def sync(data_dir: Path) -> int:
    releases_dir = data_dir / "releases"
    releases_dir.mkdir(parents=True, exist_ok=True)
    releases = github_json(API)
    if not isinstance(releases, list):
        raise RuntimeError("GitHub API did not return a release list")

    platforms: dict[str, Any] = {}
    for platform, suffix in PLATFORMS.items():
        picked = pick_release(releases, suffix)
        if picked is None:
            raise RuntimeError(f"no release asset found for {platform}")
        version, release, asset = picked
        name = str(asset["name"])
        target = releases_dir / version / name
        expected = read_sha_asset(release, name)
        if target.is_file() and target.stat().st_size == int(asset.get("size", 0)):
            actual = sha256_file(target)
            if expected is None or actual == expected:
                log(f"{platform}: keep {version}/{name}")
                platforms[platform] = {
                    "version": version,
                    "asset": name,
                    "size": target.stat().st_size,
                    "sha256": actual,
                    "tag": release.get("tag_name"),
                }
                continue
        log(f"{platform}: download {version}/{name}")
        actual = download(str(asset["browser_download_url"]), target)
        if expected and actual != expected:
            target.unlink(missing_ok=True)
            raise RuntimeError(f"sha256 mismatch for {name}: {actual} != {expected}")
        platforms[platform] = {
            "version": version,
            "asset": name,
            "size": target.stat().st_size,
            "sha256": actual,
            "tag": release.get("tag_name"),
        }

    versions = sorted({entry["version"] for entry in platforms.values()}, key=semver, reverse=True)
    current = {
        "version": versions[0] if versions else None,
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "platforms": platforms,
    }
    temp = data_dir / "current.json.tmp"
    temp.write_text(json.dumps(current, ensure_ascii=False, indent=2) + "\n", "utf-8")
    os.replace(temp, data_dir / "current.json")
    prune(releases_dir, {entry["version"] for entry in platforms.values()})
    log(f"current: {current['version']} {', '.join(platforms)}")
    return 0


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(CHUNK)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def prune(releases_dir: Path, keep: set[str]) -> None:
    for directory in releases_dir.iterdir():
        if not directory.is_dir() or directory.name in keep:
            continue
        age = time.time() - directory.stat().st_mtime
        if age > 7 * 24 * 3600:
            shutil.rmtree(directory, ignore_errors=True)
            log(f"prune {directory.name}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", default="/var/lib/weng-relay")
    args = parser.parse_args()
    try:
        return sync(Path(args.data_dir))
    except (urllib.error.URLError, OSError, RuntimeError, ValueError) as error:
        log(f"sync failed: {error}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
