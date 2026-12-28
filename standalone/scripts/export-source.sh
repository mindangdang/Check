#!/usr/bin/env bash
# 독립 실행 가능한 전체 소스코드를 tar.gz로 내보낸다.
# 포함: frontend/backend/shared scoring/feature extraction/
#       vision advisor/schema/migrations/tests/evaluation/docs/standalone/CI
# 제외: DB 파일(개인 기록), secret(.env), node_modules, 빌드 산출물
#       (client/dist, server/dist, standalone/dist),
#       Muse 플랫폼 내부 상태(.harness, audits, .space-build*, space.json 등)
set -euo pipefail
cd "$(dirname "$0")/../.."
OUT="${1:-oemocekeu-source-$(date +%Y%m%d).tar.gz}"
tar -czf "$OUT" \
  --exclude='node_modules' \
  --exclude='client/dist' --exclude='server/dist' --exclude='standalone/dist' \
  --exclude='data' \
  --exclude='*.db' --exclude='*.db-wal' --exclude='*.db-shm' \
  --exclude='.env' --exclude='.env.*' \
  --exclude='.vercel' --exclude='backups' \
  --exclude='.harness' --exclude='audits' \
  --exclude='.space-build' --exclude='.space-build-*' \
  --exclude='.bun-cache' --exclude='*.tsbuildinfo*' \
  client server drizzle tests docs standalone .github \
  package.json bun.lock README.md railway.toml vercel.json .dockerignore .gitignore \
  tsconfig.base.json tsconfig.standalone.json bunfig.toml
TMP="$(mktemp -d)"
mkdir -p "$TMP/oemocekeu"
tar -xzf "$OUT" -C "$TMP/oemocekeu"
# .env.* 제외로 빠진 예시 파일만 따로 넣는다 (secret 아님)
cp .env.example "$TMP/oemocekeu/.env.example"
tar -czf "$OUT" -C "$TMP" oemocekeu
rm -rf "$TMP"
echo "exported: $OUT"
tar -tzf "$OUT" | sed -n '1,20p'
