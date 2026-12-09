#!/usr/bin/env python3
"""Unit tests for release selection without touching GitHub."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from sync_releases import pick_release, semver  # noqa: E402


def release(tag: str, names: list[str], draft: bool = False) -> dict:
    return {
        "tag_name": tag,
        "draft": draft,
        "prerelease": False,
        "assets": [{"name": name, "browser_download_url": "https://example.invalid/" + name} for name in names],
    }


class SyncSelectionTest(unittest.TestCase):
    def test_semver(self) -> None:
        self.assertEqual(semver("v1.5.0"), (1, 5, 0))
        self.assertIsNone(semver("nightly"))

    def test_picks_latest_stable_asset(self) -> None:
        releases = [
            release("v1.6.0", ["jiaoshoujia-plus-1.6.0-win-x64-unsigned.exe"], draft=True),
            release("v1.5.0", ["jiaoshoujia-plus-1.5.0-win-x64-unsigned.exe"]),
            release("v1.4.0", ["jiaoshoujia-plus-1.4.0-win-x64-unsigned.exe"]),
        ]
        picked = pick_release(releases, "-win-x64-unsigned.exe")
        self.assertIsNotNone(picked)
        version, selected, asset = picked
        self.assertEqual(version, "1.5.0")
        self.assertEqual(selected["tag_name"], "v1.5.0")
        self.assertEqual(asset["name"], "jiaoshoujia-plus-1.5.0-win-x64-unsigned.exe")

    def test_skips_prerelease(self) -> None:
        releases = [
            {"tag_name": "v1.6.0", "prerelease": True, "assets": []},
            release("v1.5.0", ["jiaoshoujia-plus-1.5.0-mac-arm64-unsigned.dmg"]),
        ]
        picked = pick_release(releases, "-mac-arm64-unsigned.dmg")
        self.assertEqual(picked[0], "1.5.0")


if __name__ == "__main__":
    unittest.main()
