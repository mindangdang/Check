#!/usr/bin/env bash
# 백업 복원. manifest checksum과 integrity를 검증한 뒤에만
# DATA_DIR/users로 복사한다. 기존 파일은 덮어쓰기 전에
# .pre-restore-<timestamp>로 옮겨 둔다.
# 사용법: DATA_DIR=/data bash standalone/scripts/restore-data.sh <백업디렉터리>
# 주의: 서버를 멈춘 상태에서 실행한다 (실행 중 교체 금지).
set -euo pipefail
DATA_DIR="${DATA_DIR:-./data}"
BACKUP_DIR="${1:?백업 디렉터리를 지정하세요}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
shopt -s nullglob

if [ -f "$BACKUP_DIR/manifest.sha256" ]; then
  (cd "$BACKUP_DIR" && sha256sum -c manifest.sha256)
fi

mkdir -p "$DATA_DIR/users"
stamp="$(date +%Y%m%d-%H%M%S)"
count=0
for db in "$BACKUP_DIR"/*.db; do
  name="$(basename "$db")"
  if command -v sqlite3 >/dev/null 2>&1; then
    [ "$(sqlite3 "$db" 'PRAGMA integrity_check;')" = "ok" ] || {
      echo "integrity_check failed: $name" >&2; exit 1; }
  else
    bun "$SCRIPT_DIR/sqlite-tool.ts" integrity "$db" || {
      echo "integrity_check failed: $name" >&2; exit 1; }
  fi
  target="$DATA_DIR/users/$name"
  if [ -f "$target" ]; then
    mv "$target" "$target.pre-restore-$stamp"
    rm -f "$target-wal" "$target-shm"
  fi
  cp "$db" "$target"
  count=$((count + 1))
done
echo "restored $count user database(s) to $DATA_DIR/users"
echo "서버를 다시 시작하면 migration이 자동 적용됩니다."
