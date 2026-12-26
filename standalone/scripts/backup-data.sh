#!/usr/bin/env bash
# 데이터 백업: 사용자별 SQLite + 전역 usage.db(Vision 영속 캡/kill
# switch) + model-artifact/(활성/이전 canonical artifact).
# 실행 중인 서버의 WAL을 포함해 VACUUM INTO로 일관된 스냅샷을 만들고,
# integrity_check와 sha256 manifest를 함께 남긴다.
# 사용법: DATA_DIR=/data bash standalone/scripts/backup-data.sh [출력디렉터리]
# sqlite3 CLI가 없으면 bun:sqlite로 대체한다 (배포 이미지 기본).
set -euo pipefail
DATA_DIR="${DATA_DIR:-./data}"
OUT_DIR="${1:-./backups/$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUT_DIR"
shopt -s nullglob

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
vacuum_into() {
  local src="$1" dst="$2"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$src" "VACUUM INTO '$dst'"
  else
    bun "$SCRIPT_DIR/sqlite-tool.ts" vacuum "$src" "$dst"
  fi
}

integrity_ok() {
  local file="$1"
  if command -v sqlite3 >/dev/null 2>&1; then
    [ "$(sqlite3 "$file" 'PRAGMA integrity_check;')" = "ok" ]
  else
    bun "$SCRIPT_DIR/sqlite-tool.ts" integrity "$file"
  fi
}

count=0
: > "$OUT_DIR/manifest.sha256"
for db in "$DATA_DIR"/users/*.db; do
  name="$(basename "$db")"
  vacuum_into "$db" "$OUT_DIR/$name"
  if ! integrity_ok "$OUT_DIR/$name"; then
    echo "integrity_check failed: $name" >&2
    exit 1
  fi
  (cd "$OUT_DIR" && sha256sum "$name" >> manifest.sha256)
  count=$((count + 1))
done

# 전역 usage 캡 DB (없으면 건너뜀 — 구버전 DATA_DIR 호환)
usage_count=0
if [ -f "$DATA_DIR/usage.db" ]; then
  vacuum_into "$DATA_DIR/usage.db" "$OUT_DIR/usage.db"
  if ! integrity_ok "$OUT_DIR/usage.db"; then
    echo "integrity_check failed: usage.db" >&2
    exit 1
  fi
  (cd "$OUT_DIR" && sha256sum "usage.db" >> manifest.sha256)
  usage_count=1
fi

# 활성 모델 artifact (active.json/previous.json 등, .tmp 제외)
artifact_count=0
if [ -d "$DATA_DIR/model-artifact" ]; then
  while IFS= read -r -d '' file; do
    rel="${file#"$DATA_DIR"/}"
    mkdir -p "$OUT_DIR/$(dirname "$rel")"
    cp "$file" "$OUT_DIR/$rel"
    (cd "$OUT_DIR" && sha256sum "$rel" >> manifest.sha256)
    artifact_count=$((artifact_count + 1))
  done < <(find "$DATA_DIR/model-artifact" -type f ! -name '*.tmp' -print0 | sort -z)
fi

echo "backed up $count user database(s), usage.db=$usage_count, model-artifact file(s)=$artifact_count to $OUT_DIR (integrity ok)"
