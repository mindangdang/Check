# 외모체크

얼굴 사진으로 느좋력 점수와 피부·헤어·스타일링 피드백을 보여주고, 날짜별
기록을 저장해 개인 기준선과 비교하는 웹 서비스. 얼굴 분석은 기기 안에서
실행되고 원본 사진은 기본적으로 서버에 전송되지 않는다. Vision 스타일링
분석은 촬영 전 명시적 동의 시에만 ROI 이미지를 전송한다.

## 독립 실행 (Muse 플랫폼 없이)

React/TypeScript 클라이언트와 서버 액션을 공유하고,
플랫폼 종속 부분만 `standalone/` 런타임으로 대체한다. 자세한 종속성
감사·배포·데이터 이전 절차는 [docs/MIGRATION.md](docs/MIGRATION.md),
Vercel staging(Preview 실기기 테스트) 구성은
[docs/VERCEL-STAGING.md](docs/VERCEL-STAGING.md) 참조.

```bash
bun install
cp .env.example .env   # 값 채우기 (로컬 개발은 AUTH_MODE=dev 가능)
bun run build          # standalone/dist/ 에 클라이언트+서버 번들
bun run start          # http://localhost:3000
bun test               # 전체 테스트
bun run typecheck      # 독립 환경 타입체크 (tsconfig.standalone.json)
```

이 레포는 프론트엔드·백엔드·공유 스코어링 엔진·테스트·문서를 모두 담은
단일 레포다. 루트 `package.json`이 독립 실행용 manifest이며, CI
(`.github/workflows/ci.yml`)가 push/PR마다 타입체크·테스트·빌드를 검증한다.
개인 기록 DB(`*.db`)와 secret(`.env`)은 커밋하지 않는다. 레포 생성·push
절차는 [docs/GITHUB-REPO.md](docs/GITHUB-REPO.md) 참조.

로컬 개발 빠른 시작 (인증 없이, 개발 전용):

```bash
AUTH_MODE=dev bun run dev
```

## 평가 경로

MediaPipe 특징과 촬영 품질을 기기에서 계산하고 서버가 규칙 점수를 확정한다.
AI 맞춤에 동의하면 Luna를 한 번 호출해 TOP3와 얼굴별 조언을 만든다. 완전한 평가만
규칙 30%와 Luna 70%로 합산한다. OFF는 기존 기록을 보존하고 철회는 AI 결과를
삭제해 규칙 점수로 복원한다. [운영 구조와 PostgreSQL 전환 준비](docs/PRODUCTION.md)

## 배포

- Primary: Railway 단일 서비스(Dockerfile `standalone/Dockerfile`,
  replica 1) + `/data` 볼륨 + Supabase Auth + Vision API 키. 절차와
  필수 env, 백업/복원은 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) 참조.
  HTTPS는 플랫폼 TLS가 제공하며, 카메라(`getUserMedia`)와 MediaPipe
  모델 자산은 same-origin에서 동작한다.
- Vercel은 Preview staging(실기기 테스트) 전용이다. DB가 /tmp라
  기록이 비영속이며, JWT production 모드는 ephemeral 저장소를
  거부한다 ([docs/VERCEL-STAGING.md](docs/VERCEL-STAGING.md)).
- 상태 확인: `/healthz`(liveness), `/readyz`(env·DB·migration
  readiness). production env 검증 실패 시 서버는 기동을 거부한다.

## 구조

```
client/        React 클라이언트 (카메라, 얼굴 분석, 결과, 실험 대시보드)
server/        서버 액션 + 공유 스코어링 엔진(server/src/shared)
drizzle/       DB schema migration
tests/         자동화 테스트 (bun test)
standalone/    독립 런타임: HTTP API, 인증, 사용자별 DB, Vision, 빌드
docs/          알고리즘·카메라·마이그레이션 문서
.github/       CI 워크플로 (타입체크·테스트·빌드)
```

## 데이터

사용자별 SQLite 파일(`DATA_DIR/users/<sha256(userId)>.db`)에 기록·기준선·
실험 데이터가 분리 저장된다. 백업은 `bun run backup`, 복원은
`bash standalone/scripts/restore-data.sh <백업디렉터리>`, 소스
내보내기는 `bun run export-source` (DB·secret 제외).
