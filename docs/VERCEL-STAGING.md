# Vercel staging 배포

외모체크를 Vercel 독립 HTTPS 환경에 올려 실기기(카메라/사진 → 모델 →
분석 결과)를 테스트하기 위한 구성. 기존 액션·스코어링·스타일링
어드바이저는 그대로 재사용하고, 실행 환경만 Vercel에 맞췄다.

## 구조

- 빌드: `bun run build:vercel` (`standalone/build-vercel.ts`)가
  Build Output API v3 산출물 `.vercel/output`을 만든다.
  - `static/` — 정적 클라이언트. MediaPipe WASM/graph/data 자산이
    same-origin 해시 파일로 포함된다 (외부 CDN 의존 없음).
  - `functions/server.func/` — Node 24 런타임 함수. 액션 API 번들
    (`index.mjs`)과 DB migration(`drizzle/*.sql`) 포함.
  - `config.json` — 라우팅과 보안 헤더. 모든 응답에 CSP
    (`script-src 'self' blob: 'wasm-unsafe-eval'` 등)와
    `Permissions-Policy: camera=(self)`가 적용된다.
- API: `POST /api/actions/:name`, `GET /healthz`, `GET /config.js`.
  핸들러는 standalone Bun 서버와 공용(`standalone/app.ts`)이다.
- DB: `standalone/db-node.ts`가 `node:sqlite` + drizzle sqlite-proxy로
  사용자별 SQLite 파일을 연다. schema·migration·batch 원자성
  (revision guard)은 Bun 버전과 동일하다.

## Vercel 프로젝트 설정

| 항목 | 값 |
|---|---|
| Framework Preset | Other |
| Install Command | `bun install --frozen-lockfile` (vercel.json) |
| Build Command | `bun run build:vercel` (vercel.json) |
| Output Directory | 지정하지 않음 (`.vercel/output` 자동 해석) |
| Node.js Version | 24.x (`engines` 고정, `node:sqlite` 필요) |
| Root Directory | 레포 루트 |

## 환경 변수

staging 실기기 테스트 (Preview 배포):

```
STAGING_MODE=1
```

선택:

```
VISION_API_KEY=            # 없으면 Vision만 비활성, 로컬 분석 정상
VISION_API_BASE_URL=https://api.openai.com/v1
VISION_MODEL=gpt-4o-mini
STAGING_USER_ID=staging-user
```

Supabase 연결 시 (staging 플래그보다 우선하며 production 가능):

```
AUTH_JWKS_URL=https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json
AUTH_ISSUER=https://<project-ref>.supabase.co/auth/v1
AUTH_AUDIENCE=authenticated
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_ANON_KEY=<anon public key>
```

Supabase Auth의 redirect URL에 `https://<도메인>/login`을 등록해야
매직링크 로그인이 복귀한다.

## staging 모드의 한계 (중요)

- **Preview/Development 전용.** `VERCEL_ENV=production` 배포에서는
  `STAGING_MODE=1`이어도 API가 503으로 닫힌다 (fail-closed).
  실기기 테스트는 Preview 배포 URL로 한다.
- **단일 사용자.** 로그인 없이 staging 사용자 하나로 동작하므로
  URL을 아는 누구나 같은 기록을 읽고 쓸 수 있다. 개인 기록·실사용자
  데이터를 넣지 않는다. 원본 사진은 기존 정책대로 서버에 전송·저장
  되지 않고 파생 측정값만 남는다.
- **기록 비영속.** DB 파일이 `/tmp`에 있어 함수 인스턴스가 재시작
  되면 기록·기준선이 사라진다. 홈 화면과 `/healthz`에 이 상태가
  표시된다 (`persistentRecords: false`).
- Vision rate limit은 인메모리라 인스턴스별로 따로 센다.

영속화가 필요해지면 다음 중 하나로 전환한다. 호출부 인터페이스
(`openDb(userId)`)는 유지된다.

1. Supabase Auth + 외부 DB(Postgres 등)로 `db-node.ts` 교체.
2. 영속 볼륨이 있는 호스트(Railway 등, `docs/MIGRATION.md`)로 이전.

## 검증 상태

로컬 검증됨 (2026-12-25):

- `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`,
  `bun run build`(standalone), `bun run build:vercel` 산출물 구조.
- 빌드된 함수를 Node로 직접 실행한 API 스모크: `/healthz`,
  `/config.js`, staging 액션 호출(기록 저장/조회), production
  staging 거부, 정적 자산 목록(MediaPipe 자산 포함).

NOT_VERIFIED:

- 실제 Vercel 배포와 Preview URL에서의 동작.
- iPhone Safari/Chrome, 카카오톡 인앱, Android 실기기 카메라·모델·분석.
- Supabase 실계정 로그인 왕복, Vision 제공자 실응답.
