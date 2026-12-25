#!/bin/sh
# 볼륨(/data)은 root 소유로 마운트될 수 있어, root로 시작하면
# 소유권을 bun 사용자로 넘기고 권한을 낮춰 실행한다.
set -e
DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR/users"
if [ "$(id -u)" = "0" ]; then
  chown -R bun:bun "$DATA_DIR" 2>/dev/null || true
  exec su bun -s /bin/sh -c 'exec "$@"' sh "$@"
fi
exec "$@"
