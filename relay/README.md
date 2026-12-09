# Weng backup installer relay

This service is the fallback download point for **脚手架+ / Weng** client updates.
The desktop client still reads GitHub Releases first. If the download is blocked,
stalled, or fails three times in ten minutes, it offers the Tencent Cloud Seoul
relay after user confirmation.

## What it enforces

- At most **5 concurrent installer downloads**.
- Extra clients wait in a FIFO queue; the status endpoint reports a position
  such as `6/132`. Cancelling a queued ticket removes it; a new request joins
  the back of the queue.
- **3 download attempts per user per day**, counted when the ticket is created,
  whether or not the download finishes. The counter resets at 00:00
  Asia/Shanghai.
- A user is identified by the desktop-generated `weng-client-id`; if it is
  absent, the relay falls back to a hash of the nginx-forwarded client IP.
- Installers are synced from public GitHub Releases at **03:03, 12:12 and
  18:18 Asia/Shanghai**. The relay never accepts uploads and only serves files
  present in its release store.

## API

All paths below are relative to `https://fleet.geefish.cn/weng-relay`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness, active/queued counts and current version |
| `GET` | `/api/current` | Current installer metadata per platform |
| `POST` | `/api/downloads` | Create a ticket; body `{platform, clientId, arch, version}` |
| `GET` | `/api/downloads/{id}` | Ticket state, queue position and counters |
| `GET` | `/api/downloads/{id}/file` | Stream the installer (Range supported) |
| `POST` | `/api/downloads/{id}/cancel` | Leave the queue or release an active slot |

`platform` is `win-x64` or `mac-arm64`. A full-daily-limit response is HTTP 429
with `state=limit` and message `每日下载次数已用完 3/3 次`.

## Debian 12 deployment

The relay is dependency-free Python 3.11 (`zoneinfo`, `http.server`, `urllib`).

```bash
# 0. From the relay directory
chmod +x install.sh
./install.sh
```

The script copies the service files, installs the systemd units, enables the
timer, and runs the first sync. It does not edit nginx automatically because the
existing `fleet.geefish.cn` server block must keep its collaboration routes.

```bash
# 1. User and directories
useradd --system --home /var/lib/weng-relay --shell /usr/sbin/nologin weng-relay
install -d -o weng-relay -g weng-relay -m 0750 /var/lib/weng-relay /var/lib/weng-relay/releases
install -d -m 0755 /opt/weng-relay /etc/weng-relay

# 2. Code
install -o root -g root -m 0644 server.py sync_releases.py /opt/weng-relay/
install -o root -g root -m 0644 config.example.json /etc/weng-relay/config.json

# 3. systemd
install -o root -g root -m 0644 weng-relay.service weng-relay-sync.service \
  weng-relay-sync.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now weng-relay.service
systemctl enable --now weng-relay-sync.timer

# 4. First sync (the timer will also run at the next scheduled time)
sudo -u weng-relay /usr/bin/python3 /opt/weng-relay/sync_releases.py \
  --data-dir /var/lib/weng-relay

# 5. nginx: include weng-relay.conf inside the existing
#    server { server_name fleet.geefish.cn; ... } block, then:
nginx -t && systemctl reload nginx

# 6. Verify
curl -fsS https://fleet.geefish.cn/weng-relay/health
curl -fsS https://fleet.geefish.cn/weng-relay/api/current
```

Optional: put a GitHub token in `/etc/weng-relay/github.env` as
`GITHUB_TOKEN=...` to raise the unauthenticated API quota. The token is only
read by the sync service.

## Files and retention

```
/var/lib/weng-relay/
  current.json                 # atomic pointer to the latest per-platform assets
  state.json                   # daily counters, persisted across restarts
  releases/<version>/<asset>   # installers and optional .sha256 files
```

The sync writes `current.json.tmp` and renames it only after every platform
download and SHA-256 check succeeds. Old version directories are removed after
seven days, except the versions referenced by `current.json`.

## Client contract

The desktop fallback is implemented in `ci/client-update/client-update.ts` and
uses `https://fleet.geefish.cn/weng-relay`. It shows the required dialogs:

- 1 minute at 0%: `目前网络被墙，是否切换腾讯云备用服务器下载更新。`
- 10 minutes below 10%: `目前网络不佳，是否切换腾讯云备用服务器下载更新。`
- 3 failures in 10 minutes: `目前网络不佳，是否切换腾讯云备用服务器下载更新。`

Both dialogs use `确认` / `取消`. Confirming aborts the GitHub stream and starts
the relay ticket; the settings row shows the queue position and the exact daily
limit message. The queue button becomes `取消排队` so a waiting user can leave
and rejoin at the back of the queue.

## Operational notes

- The service binds `127.0.0.1:8088`; only nginx exposes it on 443. Do not open
  8088 in the Tencent Cloud security group.
- The relay is a download cache, not a general proxy. It does not proxy GitHub
  API calls or arbitrary URLs.
- Two CPU cores and 2 GB RAM are adequate for five 30 Mbps streams. The
  `MemoryMax=768M` cap is intentional; nginx does the TLS and socket work.
- Logs go to the journal: `journalctl -u weng-relay -f` and
  `journalctl -u weng-relay-sync -n 100`.
