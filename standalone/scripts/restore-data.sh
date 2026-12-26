#!/usr/bin/env bash
# 백업 복원. manifest checksum과 integrity를 검증한 뒤에만 복사한다.
# 사용자 DB는 DATA_DIR/users, usage.db는 DATA_DIR, model-artifact/는
# DATA_DIR/model-artifact로 복원한다. 기존 파일은 덮어쓰기 전에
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

check_integrity() {
  local file="$1" name="$2"
  if command -v sqlite3 >/dev/null 2>&1; then
    [ "$(sqlite3 "$file" 'PRAGMA integrity_check;')" = "ok" ] || {
      echo "integrity_check failed: $name" >&2; exit 1; }
  else
    bun "$SCRIPT_DIR/sqlite-tool.ts" integrity "$file" || {
      echo "integrity_check failed: $name" >&2; exit 1; }
  fi
}

stamp="$(date +%Y%m%d-%H%M%S)"
restore_file() {
  local src="$1" target="$2"
  mkdir -p "$(dirname "$target")"
  if [ -f "$target" ]; then
    mv "$target" "$target.pre-restore-$stamp"
    rm -f "$target-wal" "$target-shm"
  fi
  cp "$src" "$target"
}

mkdir -p "$DATA_DIR/users"
count=0
for db in "$BACKUP_DIR"/*.db; do
  name="$(basename "$db")"
  check_integrity "$db" "$name"
  if [ "$name" = "usage.db" ]; then
    # 전역 usage 캡 DB는 users/가 아니라 DATA_DIR 바로 아래다.
    restore_file "$db" "$DATA_DIR/usage.db"
  else
    restore_file "$db" "$DATA_DIR/users/$name"
  fi
  count=$((count + 1))
done

artifact_count=0
if [ -d "$BACKUP_DIR/model-artifact" ]; then
  while IFS= read -r -d '' file; do
    rel="${file#"$BACKUP_DIR"/}"
    restore_file "$file" "$DATA_DIR/$rel"
    artifact_count=$((artifact_count + 1))
  done < <(find "$BACKUP_DIR/model-artifact" -type f ! -name '*.tmp' -print0 | sort -z)
fi

echo "restored $count database(s) (usage.db included if present) and $artifact_count model-artifact file(s) to $DATA_DIR"
echo "서버를 다시 시작하면 migration이 자동 적용됩니다."
