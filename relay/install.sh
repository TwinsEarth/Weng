#!/usr/bin/env bash
# Install the Weng backup relay on Debian 12. Run as root from the directory
# containing server.py, sync_releases.py and the systemd/nginx files.
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "run as root" >&2
  exit 1
fi

SOURCE_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
DATA_DIR=/var/lib/weng-relay
CONFIG_DIR=/etc/weng-relay
APP_DIR=/opt/weng-relay

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required" >&2
  exit 1
fi

if ! id -u weng-relay >/dev/null 2>&1; then
  useradd --system --home "${DATA_DIR}" --shell /usr/sbin/nologin weng-relay
fi

install -d -o weng-relay -g weng-relay -m 0750 "${DATA_DIR}" "${DATA_DIR}/releases"
install -d -m 0755 "${APP_DIR}" "${CONFIG_DIR}"

install -o root -g root -m 0644 "${SOURCE_DIR}/server.py" "${APP_DIR}/server.py"
install -o root -g root -m 0644 "${SOURCE_DIR}/sync_releases.py" "${APP_DIR}/sync_releases.py"
if [[ ! -f "${CONFIG_DIR}/config.json" ]]; then
  install -o root -g root -m 0644 "${SOURCE_DIR}/config.example.json" "${CONFIG_DIR}/config.json"
fi

install -o root -g root -m 0644 "${SOURCE_DIR}/systemd/weng-relay.service" /etc/systemd/system/weng-relay.service
install -o root -g root -m 0644 "${SOURCE_DIR}/systemd/weng-relay-sync.service" /etc/systemd/system/weng-relay-sync.service
install -o root -g root -m 0644 "${SOURCE_DIR}/systemd/weng-relay-sync.timer" /etc/systemd/system/weng-relay-sync.timer
install -d -m 0755 /etc/nginx/snippets
install -o root -g root -m 0644 "${SOURCE_DIR}/nginx/weng-relay.conf" /etc/nginx/snippets/weng-relay.conf

systemctl daemon-reload
systemctl enable --now weng-relay.service
systemctl enable --now weng-relay-sync.timer

# First sync is deliberately synchronous so the first client does not receive
# an empty current.json. A GitHub outage leaves the previous store untouched.
if ! runuser -u weng-relay -- /usr/bin/python3 "${APP_DIR}/sync_releases.py" --data-dir "${DATA_DIR}"; then
  echo "initial sync failed; relay is up but has no current release" >&2
  echo "retry: runuser -u weng-relay -- /usr/bin/python3 ${APP_DIR}/sync_releases.py --data-dir ${DATA_DIR}" >&2
fi

echo
echo "Relay is listening on 127.0.0.1:8088."
echo "Add this line inside the fleet.geefish.cn TLS server block:"
echo "    include snippets/weng-relay.conf;"
echo "Then run: nginx -t && systemctl reload nginx"
echo "Verify: curl -fsS https://fleet.geefish.cn/weng-relay/health"
