#!/usr/bin/env python3
"""Dependency-free smoke tests for the Weng relay queue and quota."""
from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import Config, RelayServer  # noqa: E402


class RelaySmokeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        release = root / "releases" / "1.5.0"
        release.mkdir(parents=True)
        self.payload = b"weng-relay-test-payload" * 4096
        (release / "jiaoshoujia-plus-1.5.0-win-x64-unsigned.exe").write_bytes(self.payload)
        (root / "current.json").write_text(json.dumps({
            "version": "1.5.0",
            "platforms": {
                "win-x64": {
                    "version": "1.5.0",
                    "asset": "jiaoshoujia-plus-1.5.0-win-x64-unsigned.exe",
                    "size": len(self.payload),
                    "sha256": "0" * 64,
                },
            },
        }), "utf-8")
        config = Config(
            host="127.0.0.1",
            port=0,
            data_dir=root,
            public_base_url="http://127.0.0.1",
            max_active=2,
            daily_limit=3,
        )
        self.server = RelayServer(("127.0.0.1", 0), config)
        self.server.state.current = json.loads((root / "current.json").read_text("utf-8"))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.temp.cleanup()

    def post(self, client_id: str) -> tuple[int, dict]:
        request = urllib.request.Request(
            self.base + "/api/downloads",
            data=json.dumps({"platform": "win-x64", "clientId": client_id}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def get(self, path: str) -> dict:
        with urllib.request.urlopen(self.base + path, timeout=5) as response:
            return json.load(response)

    def test_queue_positions_and_quota(self) -> None:
        first = self.post("client-11111111")[1]
        second = self.post("client-22222222")[1]
        third = self.post("client-33333333")[1]
        self.assertEqual(first["state"], "active")
        self.assertEqual(second["state"], "active")
        self.assertEqual(third["state"], "queued")
        self.assertEqual(third["position"], 3)
        self.assertEqual(third["total"], 3)

        status = self.get(f"/api/downloads/{third['id']}")
        self.assertEqual(status["position"], 3)

        cancelled = urllib.request.Request(
            self.base + f"/api/downloads/{third['id']}/cancel",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(cancelled, timeout=5) as response:
            self.assertEqual(json.load(response)["state"], "cancelled")

        fourth = self.post("client-44444444")[1]
        self.assertEqual(fourth["state"], "queued")
        self.assertEqual(fourth["position"], 3)

        # Releasing an active ticket promotes the queued one.
        self.server.state.finish(self.server.state.tickets[first["id"]])
        promoted = self.get(f"/api/downloads/{fourth['id']}")
        self.assertEqual(promoted["state"], "active")

    def test_six_of_132_queue_shape(self) -> None:
        self.server.state.config.max_active = 5
        tickets = [self.server.state.create(f"client-bulk-{index:04d}", "win-x64")[0] for index in range(132)]
        self.assertEqual(tickets[4].state, "active")
        self.assertEqual(tickets[5].state, "queued")
        self.assertEqual(self.server.state.position(tickets[5]), 6)
        self.assertEqual(self.server.state.total_count(), 132)

    def test_daily_limit_is_three_attempts(self) -> None:
        for _ in range(3):
            status, payload = self.post("client-same-1111")
            self.assertEqual(status, 201, payload)
        status, payload = self.post("client-same-1111")
        self.assertEqual(status, 429)
        self.assertEqual(payload["state"], "limit")
        self.assertEqual(payload["used"], 3)
        self.assertEqual(payload["message"], "每日下载次数已用完 3/3 次")

    def test_file_download(self) -> None:
        ticket = self.post("client-file-1111")[1]
        with urllib.request.urlopen(self.base + f"/api/downloads/{ticket['id']}/file", timeout=5) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.read(), self.payload)
        status = self.get(f"/api/downloads/{ticket['id']}")
        self.assertEqual(status["state"], "done")


if __name__ == "__main__":
    unittest.main()
