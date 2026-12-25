#!/usr/bin/env bash
# 사용자별 SQLite 데이터 백업. 실행 중인 서버의 WAL을 포함해
# sqlite3 VACUUM INTO로 일관된 스냅샷을 만든다.
# 사용법: DATA_DIR=/data bash standalone/scripts/backup-data.sh [출력디렉터리]
set -euo pipefail
DATA_DIR="${DATA_DIR:-./data}"
OUT_DIR="${1:-./backups/$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUT_DIR"
shopt -s nullglob
count=0
for db in "$DATA_DIR"/users/*.db; do
  name="$(basename "$db")"
  sqlite3 "$db" "VACUUM INTO '$OUT_DIR/$name'"
  count=$((count + 1))
done
echo "backed up $count user database(s) to $OUT_DIR"
