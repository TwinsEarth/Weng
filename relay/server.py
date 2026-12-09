#!/usr/bin/env python3
"""Weng backup download relay.

Serves the latest Windows/macOS installers synced from GitHub Releases with a
small fair queue: at most N concurrent downloads, a per-client daily attempt
limit, and explicit queue positions for waiting clients.

The service is intentionally dependency-free (Python 3.11 standard library) so
it can run on a small Debian host behind the existing nginx TLS endpoint.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import queue
import re
import secrets
import signal
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

try:
    TZ = ZoneInfo("Asia/Shanghai")
except ZoneInfoNotFoundError:  # Windows test hosts may not ship tzdata.
    TZ = timezone(timedelta(hours=8), "CST")
MAX_BODY = 16 * 1024
CHUNK = 256 * 1024
PLATFORMS = {"win-x64", "mac-arm64"}
PLATFORM_PATTERN = re.compile(r"^[a-z0-9-]{3,32}$", re.IGNORECASE)
CLIENT_ID_PATTERN = re.compile(r"^[A-Za-z0-9._:-]{8,96}$")
VERSION_PATTERN = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$")


def now_iso() -> str:
    return datetime.now(TZ).isoformat(timespec="seconds")


def today_key() -> str:
    return datetime.now(TZ).date().isoformat()


def semver(value: str) -> tuple[int, int, int] | None:
    match = VERSION_PATTERN.match(value)
    return None if match is None else (int(match.group(1)), int(match.group(2)), int(match.group(3)))


@dataclass
class Config:
    host: str = "127.0.0.1"
    port: int = 8088
    data_dir: Path = Path("/var/lib/weng-relay")
    public_base_url: str = "https://fleet.geefish.cn/weng-relay"
    max_active: int = 5
    daily_limit: int = 3
    queue_ttl_seconds: int = 1800
    active_timeout_seconds: int = 120
    ticket_ttl_seconds: int = 6 * 3600

    @property
    def releases_dir(self) -> Path:
        return self.data_dir / "releases"

    @property
    def current_file(self) -> Path:
        return self.data_dir / "current.json"

    @property
    def state_file(self) -> Path:
        return self.data_dir / "state.json"


@dataclass
class Ticket:
    id: str
    client_key: str
    platform: str
    version: str
    asset: str
    size: int
    sha256: str
    state: str = "queued"
    created_at: float = field(default_factory=time.time)
    last_seen: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None

    def active(self) -> bool:
        return self.state in {"active", "downloading"}


class RelayState:
    def __init__(self, config: Config) -> None:
        self.config = config
        self.lock = threading.RLock()
        self.tickets: dict[str, Ticket] = {}
        self.waiting: deque[str] = deque()
        self.counts: dict[str, int] = {}
        self.counts_date = today_key()
        self.current: dict[str, Any] = {}
        self.current_mtime: float = 0.0
        self.stopping = threading.Event()
        self._load()

    def _load(self) -> None:
        try:
            stat = self.config.current_file.stat()
            self.current = json.loads(self.config.current_file.read_text("utf-8"))
            self.current_mtime = stat.st_mtime
        except (OSError, ValueError):
            self.current = {}
            self.current_mtime = 0.0
        try:
            payload = json.loads(self.config.state_file.read_text("utf-8"))
            if payload.get("date") == self.counts_date and isinstance(payload.get("counts"), dict):
                self.counts = {str(key): int(value) for key, value in payload["counts"].items()}
        except (OSError, ValueError, TypeError):
            self.counts = {}

    def _persist_counts(self) -> None:
        self.config.state_file.parent.mkdir(parents=True, exist_ok=True)
        temp = self.config.state_file.with_suffix(".tmp")
        temp.write_text(json.dumps({"date": self.counts_date, "counts": self.counts}, ensure_ascii=False), "utf-8")
        os.replace(temp, self.config.state_file)

    def _roll_date(self) -> None:
        today = today_key()
        if today != self.counts_date:
            self.counts_date = today
            self.counts = {}
            self._persist_counts()

    def refresh_current(self) -> None:
        """Pick up an atomic current.json replacement without a service restart."""
        try:
            stat = self.config.current_file.stat()
        except OSError:
            return
        if stat.st_mtime == self.current_mtime:
            return
        with self.lock:
            try:
                payload = json.loads(self.config.current_file.read_text("utf-8"))
            except (OSError, ValueError):
                return
            self.current = payload if isinstance(payload, dict) else {}
            self.current_mtime = stat.st_mtime

    def active_count(self) -> int:
        return sum(1 for ticket in self.tickets.values() if ticket.active())

    def queued_count(self) -> int:
        return sum(1 for ticket_id in self.waiting if self.tickets.get(ticket_id) is not None and self.tickets[ticket_id].state == "queued")

    def total_count(self) -> int:
        return self.active_count() + self.queued_count()

    def position(self, ticket: Ticket) -> int | None:
        if ticket.state != "queued":
            return None
        try:
            index = self.waiting.index(ticket.id)
        except ValueError:
            return None
        return self.active_count() + index + 1

    def platform_info(self, platform: str) -> dict[str, Any] | None:
        self.refresh_current()
        platforms = self.current.get("platforms")
        if not isinstance(platforms, dict):
            return None
        value = platforms.get(platform)
        return value if isinstance(value, dict) else None

    def promote(self) -> None:
        with self.lock:
            while self.active_count() < self.config.max_active and self.waiting:
                ticket_id = self.waiting.popleft()
                ticket = self.tickets.get(ticket_id)
                if ticket is None or ticket.state != "queued":
                    continue
                ticket.state = "active"
                ticket.started_at = time.time()
                ticket.last_seen = ticket.started_at

    def create(self, client_key: str, platform: str) -> tuple[Ticket | None, int]:
        with self.lock:
            self._roll_date()
            used = self.counts.get(client_key, 0)
            if used >= self.config.daily_limit:
                return None, used
            info = self.platform_info(platform)
            if info is None:
                raise ValueError("platform is not available")
            version = str(info.get("version") or "")
            asset = str(info.get("asset") or "")
            size = int(info.get("size") or 0)
            sha256 = str(info.get("sha256") or "")
            if not version or not asset or not sha256:
                raise ValueError("release metadata is incomplete")
            path = self.config.releases_dir / version / asset
            if not path.is_file():
                raise ValueError("release asset is missing on the server")
            self._roll_date()
            self.counts[client_key] = used + 1
            self._persist_counts()
            ticket = Ticket(
                id=secrets.token_urlsafe(18),
                client_key=client_key,
                platform=platform,
                version=version,
                asset=asset,
                size=size,
                sha256=sha256,
            )
            self.tickets[ticket.id] = ticket
            if self.active_count() < self.config.max_active and not self.waiting:
                ticket.state = "active"
                ticket.started_at = time.time()
            else:
                self.waiting.append(ticket.id)
            return ticket, used + 1

    def get(self, ticket_id: str) -> Ticket | None:
        with self.lock:
            ticket = self.tickets.get(ticket_id)
            if ticket is not None:
                ticket.last_seen = time.time()
            return ticket

    def cancel(self, ticket_id: str) -> Ticket | None:
        with self.lock:
            ticket = self.tickets.get(ticket_id)
            if ticket is None:
                return None
            if ticket.state in {"active", "downloading", "queued"}:
                ticket.state = "cancelled"
                ticket.finished_at = time.time()
                try:
                    self.waiting.remove(ticket.id)
                except ValueError:
                    pass
                self.promote()
            return ticket

    def finish(self, ticket: Ticket) -> None:
        with self.lock:
            if ticket.state in {"active", "downloading"}:
                ticket.state = "done"
                ticket.finished_at = time.time()
                self.promote()

    def release(self, ticket: Ticket) -> None:
        with self.lock:
            if ticket.state in {"active", "downloading"}:
                ticket.state = "active"
                ticket.last_seen = time.time()
                self.promote()

    def reap(self) -> None:
        now = time.time()
        with self.lock:
            for ticket in list(self.tickets.values()):
                if ticket.state == "queued" and now - ticket.created_at > self.config.queue_ttl_seconds:
                    ticket.state = "expired"
                    ticket.finished_at = now
                    try:
                        self.waiting.remove(ticket.id)
                    except ValueError:
                        pass
                elif ticket.state in {"active", "downloading"} and now - ticket.last_seen > self.config.active_timeout_seconds:
                    ticket.state = "expired"
                    ticket.finished_at = now
            self.promote()
            # Keep memory bounded; completed tickets are only needed for a short
            # status lookup after a client disconnects.
            for ticket_id, ticket in list(self.tickets.items()):
                if ticket.finished_at is not None and now - ticket.finished_at > self.config.ticket_ttl_seconds:
                    self.tickets.pop(ticket_id, None)

    def snapshot(self, ticket: Ticket) -> dict[str, Any]:
        with self.lock:
            position = self.position(ticket)
            active = self.active_count()
            total = self.total_count()
            used = self.counts.get(ticket.client_key, 0)
            return {
                "id": ticket.id,
                "state": ticket.state,
                "platform": ticket.platform,
                "version": ticket.version,
                "asset": ticket.asset,
                "size": ticket.size,
                "sha256": ticket.sha256,
                "position": position,
                "active": active,
                "total": total,
                "used": used,
                "limit": self.config.daily_limit,
                "fileUrl": (
                    f"{self.config.public_base_url}/api/downloads/{ticket.id}/file"
                    if ticket.state in {"active", "downloading"}
                    else None
                ),
                "message": (
                    f"每日下载次数已用完 {used}/{self.config.daily_limit} 次"
                    if ticket.state == "limit"
                    else None
                ),
            }


class Handler(BaseHTTPRequestHandler):
    server_version = "weng-relay/1.0"
    protocol_version = "HTTP/1.1"

    @property
    def state(self) -> RelayState:
        return self.server.state  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write("%s %s\n" % (datetime.now(TZ).isoformat(timespec="seconds"), fmt % args))

    def _send(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None
        if length <= 0 or length > MAX_BODY:
            return None
        try:
            payload = json.loads(self.rfile.read(length))
        except (ValueError, OSError):
            return None
        return payload if isinstance(payload, dict) else None

    def _client_key(self, payload: dict[str, Any]) -> str:
        client_id = payload.get("clientId")
        if isinstance(client_id, str) and CLIENT_ID_PATTERN.fullmatch(client_id):
            return "client:" + client_id
        ip = self.headers.get("X-Real-IP") or self.headers.get("X-Forwarded-For", "").split(",", 1)[0].strip()
        if not ip:
            ip = self.client_address[0]
        return "ip:" + hashlib.sha256(ip.encode("utf-8")).hexdigest()[:24]

    def _route(self) -> list[str]:
        path = urlparse(self.path).path
        if path.startswith("/weng-relay/"):
            path = path[len("/weng-relay/"):]
        return [part for part in path.split("/") if part]

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Allow", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self) -> None:
        parts = self._route()
        if parts == ["health"]:
            self.state.refresh_current()
            self._send(HTTPStatus.OK, {
                "ok": True,
                "time": now_iso(),
                "active": self.state.active_count(),
                "queued": self.state.queued_count(),
                "version": self.state.current.get("version"),
            })
            return
        if parts == ["api", "current"]:
            self.state.refresh_current()
            self._send(HTTPStatus.OK, self.state.current)
            return
        if len(parts) >= 3 and parts[0] == "api" and parts[1] == "downloads":
            ticket_id = parts[2]
            ticket = self.state.get(ticket_id)
            if ticket is None:
                self._send(HTTPStatus.NOT_FOUND, {"state": "not_found", "message": "ticket not found"})
                return
            if len(parts) == 4 and parts[3] == "file":
                self._serve_file(ticket)
                return
            if len(parts) == 3:
                self._send(HTTPStatus.OK, self.state.snapshot(ticket))
                return
        self._send(HTTPStatus.NOT_FOUND, {"state": "not_found"})

    def do_POST(self) -> None:
        parts = self._route()
        if parts == ["api", "downloads"]:
            payload = self._read_json()
            if payload is None:
                self._send(HTTPStatus.BAD_REQUEST, {"state": "bad_request", "message": "invalid JSON body"})
                return
            platform = payload.get("platform")
            if not isinstance(platform, str) or platform not in PLATFORMS:
                self._send(HTTPStatus.BAD_REQUEST, {"state": "bad_request", "message": "unsupported platform"})
                return
            try:
                ticket, used = self.state.create(self._client_key(payload), platform)
            except ValueError as error:
                self._send(HTTPStatus.CONFLICT, {"state": "unavailable", "message": str(error)})
                return
            if ticket is None:
                self._send(HTTPStatus.TOO_MANY_REQUESTS, {
                    "state": "limit",
                    "used": used,
                    "limit": self.state.config.daily_limit,
                    "message": f"每日下载次数已用完 {self.state.config.daily_limit}/{self.state.config.daily_limit} 次",
                })
                return
            self._send(HTTPStatus.CREATED, self.state.snapshot(ticket))
            return
        if len(parts) == 4 and parts[0] == "api" and parts[1] == "downloads" and parts[3] == "cancel":
            ticket = self.state.cancel(parts[2])
            if ticket is None:
                self._send(HTTPStatus.NOT_FOUND, {"state": "not_found"})
            else:
                self._send(HTTPStatus.OK, self.state.snapshot(ticket))
            return
        self._send(HTTPStatus.NOT_FOUND, {"state": "not_found"})

    def _serve_file(self, ticket: Ticket) -> None:
        if ticket.state not in {"active", "downloading"}:
            self._send(HTTPStatus.CONFLICT, {"state": ticket.state, "message": "ticket is not active"})
            return
        path = self.state.config.releases_dir / ticket.version / ticket.asset
        if not path.is_file():
            self._send(HTTPStatus.NOT_FOUND, {"state": "missing", "message": "installer is missing"})
            return
        size = path.stat().st_size
        start, end = 0, size - 1
        partial = False
        range_header = self.headers.get("Range")
        if range_header:
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
            if match is None:
                self._send(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE, {"state": "bad_range"})
                return
            if match.group(1):
                start = int(match.group(1))
            if match.group(2):
                end = int(match.group(2))
            if start < 0 or start >= size or end < start:
                self._send(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE, {"state": "bad_range"})
                return
            end = min(end, size - 1)
            partial = not (start == 0 and end == size - 1)
        with self.state.lock:
            if ticket.state == "active":
                ticket.state = "downloading"
            ticket.last_seen = time.time()
        self.send_response(HTTPStatus.PARTIAL_CONTENT if partial else HTTPStatus.OK)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Content-Disposition", f'attachment; filename="{ticket.asset}"')
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        sent = 0
        try:
            with path.open("rb") as source:
                source.seek(start)
                remaining = end - start + 1
                while remaining > 0 and not self.state.stopping.is_set():
                    chunk = source.read(min(CHUNK, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    sent += len(chunk)
                    remaining -= len(chunk)
                    with self.state.lock:
                        ticket.last_seen = time.time()
            if not partial and sent == size:
                self.state.finish(ticket)
            else:
                self.state.release(ticket)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.state.release(ticket)
        except OSError:
            self.state.release(ticket)
            raise

    def do_HEAD(self) -> None:
        parts = self._route()
        if len(parts) == 4 and parts[0] == "api" and parts[1] == "downloads" and parts[3] == "file":
            ticket = self.state.get(parts[2])
            if ticket is None:
                self.send_response(HTTPStatus.NOT_FOUND)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            path = self.state.config.releases_dir / ticket.version / ticket.asset
            if not path.is_file():
                self.send_response(HTTPStatus.NOT_FOUND)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(path.stat().st_size))
            self.send_header("Accept-Ranges", "bytes")
            self.end_headers()
            return
        self.send_response(HTTPStatus.METHOD_NOT_ALLOWED)
        self.send_header("Content-Length", "0")
        self.end_headers()


class RelayServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], config: Config) -> None:
        self.state = RelayState(config)
        super().__init__(address, Handler)


def load_config(path: str) -> Config:
    config = Config()
    if path:
        with open(path, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
        for key, value in payload.items():
            if hasattr(config, key):
                if key == "data_dir":
                    value = Path(str(value))
                setattr(config, key, value)
    return config


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="/etc/weng-relay/config.json")
    parser.add_argument("--data-dir", default="")
    args = parser.parse_args()
    config = load_config(args.config)
    if args.data_dir:
        config.data_dir = Path(args.data_dir)
    config.data_dir.mkdir(parents=True, exist_ok=True)
    config.releases_dir.mkdir(parents=True, exist_ok=True)
    server = RelayServer((config.host, config.port), config)

    def stop(_signum: int, _frame: object) -> None:
        server.state.stopping.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    def reap() -> None:
        while not server.state.stopping.wait(2.0):
            try:
                server.state.reap()
            except Exception as error:  # keep the queue alive
                sys.stderr.write(f"reaper: {error}\n")

    threading.Thread(target=reap, daemon=True).start()
    print(f"weng-relay listening on {config.host}:{config.port} data={config.data_dir}", flush=True)
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
