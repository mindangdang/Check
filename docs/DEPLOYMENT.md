# Deployment — Railway primary

근거: [REPOSITORY-AUDIT.md](REPOSITORY-AUDIT.md) OD-1 추천(Railway 단일),
[PRODUCTION.md](PRODUCTION.md). Vercel은 Preview
staging 전용이다 ([VERCEL-STAGING.md](VERCEL-STAGING.md), RT-02).

## 구성

- 단일 서비스, replica 1 (사용자별 SQLite 파일 전제. 다중 replica는
  split-brain이므로 금지. 확장이 필요하면 Postgres 전환이 선행 과제다).
- `standalone/Dockerfile` (bun 1.3.10, frozen lockfile, non-root 실행).
- 볼륨을 `/data`에 연결한다. `DATA_DIR=/data`가 이미지 기본값이라
  볼륨이 없어도 readiness는 통과하지만 재배포 시 기록이 사라진다.
  **볼륨 연결 여부를 배포 전에 반드시 확인한다.**
- healthcheck는 `/readyz`다 (env·DB·migration 검증 포함).
  `/healthz`는 liveness 전용이다.

## 필수 환경 변수

| 변수 | 설명 |
|---|---|
| `AUTH_JWKS_URL` | Supabase JWKS URL (https) |
| `AUTH_ISSUER` | Supabase issuer (https) |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` | 로그인 페이지용 공개 설정 |
| `DATA_DIR` | `/data` (이미지 기본값, 명시 권장) |
| `ALLOWED_USER_IDS` | closed beta allowlist (쉼표 구분 user id, 권장) |
| `VISION_API_KEY`, `VLM_SNAPSHOT_SECRET` | AI 분석에 필요한 서버 전용 키. Luna 설정은 [OWNER-SETUP.md](OWNER-SETUP.md) 참조 |

선택: `VISION_DAILY_LIMIT`(기본 30), `VISION_GLOBAL_DAILY_LIMIT`(500),
`MAX_USER_DBS`(1000), `ENABLE_EVALUATION`(production 기본 차단).

env 검증에 실패하면 서버는 기동을 거부한다(fail-closed). 특히 JWT
모드에서 ephemeral `DATA_DIR`(/tmp 등)이나 Vercel 기본 저장소는
거부된다. 로그의 `startup_refused_env` 이벤트에 사유가 남는다.

## 배포 절차

1. Supabase 프로젝트에서 Auth 이메일 매직링크를 활성화하고 위 env를
   Railway 서비스에 설정한다.
2. `/data` 볼륨 연결과 replica 1을 확인한다.
3. 배포 후 `/readyz`가 200인지, `persistentRecords: true`인지 본다.
4. 로그인 → 기록 저장 → 재배포 후 기록 유지까지 확인한다
   (실계정 검증 전까지 NOT_VERIFIED).

## 기존 기록 이전 (RT-01)

기존 `app.db`를 소유자 파일
(`$DATA_DIR/users/<sha256(userId)>.db`)로 복사하면 된다. 추적
테이블이 없어도 스키마를 감지해 baseline marking 후 남은 migration만
적용하며 데이터는 보존된다. 복사 전 백업을 확보하고, 서버를 멈춘
상태에서 복사한다. WAL 파일(`-wal`, `-shm`)이 있으면 함께 복사하거나
체크포인트 후 복사한다.

## 백업 / 복원

```bash
DATA_DIR=/data bash standalone/scripts/backup-data.sh ./backups/$(date +%Y%m%d)
# 서버 중지 후:
DATA_DIR=/data bash standalone/scripts/restore-data.sh ./backups/20261225
```

백업은 `VACUUM INTO` 스냅샷 + integrity_check + sha256 manifest를
남기고, 복원은 manifest와 integrity를 검증한 뒤에만 교체한다
(기존 파일은 `.pre-restore-*`로 보존). 백업본은 볼륨 밖(오프사이트)에
보관한다. 복원 리허설은 Gate B 항목이다.

## 운영 한계 (알려진 것)

- 분당 요청 수와 동시 실행 수는 프로세스별이다. 일일 사용량은
  `usage.db`에 저장한다. 월간 추정 비용은 재시작 시 초기화된다. 비용 상한의 최종 방어선은 제공자
  측 사용량 알림/한도 설정이다.
- migration은 forward-only다. 롤백은 이전 이미지 + 백업 복원으로 한다.
- 로그는 구조화 JSON이며 토큰·본문·사용자 id 원문을 남기지 않는다.
  요청 추적은 응답의 `x-request-id`로 한다.

## Bun 버전 / lockfile

고정 버전은 bun 1.3.10이다 (`packageManager`, CI, Dockerfile 일치).
`bun.lock`은 lockfileVersion 1이어야 한다. bun 1.4.x로
`bun install`(non-frozen)을 실행하면 lockfileVersion 2로 올라가
CI의 1.3.10이 `Unknown lockfile version`으로 실패한다. 의존성을
바꿀 때는 1.3.10으로 설치하거나, 변경 후 lockfileVersion을 1로
되돌리고 `bun install --frozen-lockfile`을 양쪽 버전에서 확인한다.
