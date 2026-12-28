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
    (`script-src 'self' blob: 'wasm-unsafe-eval' 'unsafe-eval'` 등)와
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
STAGING_ACCESS_TOKEN=<16자 이상 임의의 긴 비밀>
```

토큰이 없거나 짧으면 staging은 열리지 않는다 (SEC-01, fail-closed).
실기기 테스트 링크는 fragment로 토큰을 전달한다:
`https://<preview-domain>/#staging_token=<token>` — fragment는
서버로 전송되지 않으며, 앱이 localStorage에 저장한 뒤 주소창에서
제거한다. 토큰 없이 열면 첫 액션에서 입력 프롬프트가 뜬다.
카카오톡 인앱에서도 같은 링크로 테스트할 수 있다.

선택:

```
VISION_API_KEY=            # 없으면 Vision만 비활성, 로컬 분석 정상
VLM_SNAPSHOT_SECRET=       # AI 맞춤 분석에 필수인 서버 전용 64자리 hex
VISION_API_BASE_URL=https://api.openai.com/v1
VISION_MODEL=gpt-4o-mini
STAGING_USER_ID=staging-user
```

Preview에서 AI 맞춤 분석을 사용하려면 기존 staging 인증 설정과 함께
`VISION_API_KEY`와 `VLM_SNAPSHOT_SECRET`을 설정한다. 서명 키는 암호학적
난수 32바이트를 16진수로 인코딩한 값으로, 같은 배포의 모든 함수가 공유한다.
키가 없거나 형식이 잘못되면 `visionConfigured`가 false이고 `analyzeContent`는
`VISION_UNAVAILABLE`(503)을 반환한다. 키를 교체하면 이전 키로 발급한 서명은 무효다.

인증된 `evaluateCheck`는 저장·미리보기·동일 요청 재전송에 대해 서버 평가와
스타일 프로필, 기록 revision, 인증 주체, 측정 ID, 사진 SHA-256, 스키마 버전,
발급·만료 시각을 HMAC-SHA256으로 서명한다. 본문은 읽을 수 있으므로 사진과
인증 토큰을 넣지 않는다. 클라이언트는 현재 측정 세션에서만 서명을 보관한다.
`analyzeContent`는 인증과 동의를 확인하고 사진 해시를 다시 계산한 뒤 서명을
검증한다. 15분이 지나면 새 평가가 필요하다. 미저장 평가(revision이 null)는
서명만으로 다른 인스턴스에서 분석할 수 있다. 명시 저장 시에는 분석을 보관한
인스턴스에서 측정 payload 해시와 재계산한 평가, 분석 식별자를 대조한다.
저장된 평가는 해당 인스턴스의 SQLite에 같은 측정과 revision이 있어야 한다.
일치하는 분석이나 기록이 없으면 `SNAPSHOT_CHANGED`를 반환한다.

Supabase 연결 시 (production 가능. 단, staging/dev와 동시 설정하면
모드 상호배타 규칙으로 API가 닫힌다 — 하나만 설정):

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

- **Preview/Development 전용.** production 환경에서는
  `STAGING_MODE=1`이어도 API가 503으로 닫힌다 (fail-closed).
  실기기 테스트는 Preview 배포 URL로 한다.
- **토큰 게이트 단일 사용자.** `STAGING_ACCESS_TOKEN`을 아는 사람만
  같은 staging 기록을 읽고 쓸 수 있다. 토큰은 테스터에게만 전달하고,
  개인 기록·실사용자 데이터를 넣지 않는다. `evaluateCheck`는 파생 측정값만
  받는다. AI 맞춤 분석에 동의하면 `analyzeContent`가 분석용 JPEG를 받아
  제공자에게 전달하며, 서명이나 분석 캐시에는 사진을 넣지 않는다.
- 상태변경 액션은 `application/json` + same-origin(또는 CORS
  allowlist)만 허용한다 (SEC-03).
- **기록 비영속.** DB 파일이 `/tmp`에 있어 함수 인스턴스가 재시작
  되면 기록·기준선이 사라진다. 홈 화면과 `/healthz`에 이 상태가
  표시된다 (`persistentRecords: false`).
- **동의 철회와 삭제.** 클라이언트는 예약된 재시도와 진행 중인 요청을 취소하고
  늦은 응답을 버린다. 서버는 철회나 삭제를 처리한 프로세스에서만 기존 서명을
  무효화한다. 다른 인스턴스에서는 만료 전까지 서명이 유효할 수 있다. 이미
  제공자에게 전달된 요청의 실행이나 과금 취소는 보장되지 않는다.
- **VLM 캐시와 중복 요청.** `contentFlights`는 같은 프로세스의 동일 캐시 키 요청만
  합친다. 서명 기반 분석의 결과는 해당 프로세스에서 서명 만료 시각까지 최대 512건
  재사용한다. 일치하는 저장 기록이 있는 경우에만 로컬 SQLite에도 분석 결과를
  기록한다. 다른 인스턴스에서 같은 요청을 받으면 제공자 호출과 과금이 중복될 수 있다.
  클라이언트 자동 재시도는 액션 실행 전 `DB_UNAVAILABLE`(503)에만 1회 허용한다.
- **사용량 제한.** IP·사용자별 요청 제한, Vision 동시 실행 수와 메모리 카운터는
  프로세스별로 집계한다. `usage.db`의 일일 호출·비용 한도도 해당 인스턴스의
  파일에만 적용된다. 인스턴스 증설이나 재시작을 포함한 배포 전체 상한은 보장되지 않는다.
- **멱등성.** 측정 ID와 payload 해시를 비교하는 저장·재전송 검사는 해당
  인스턴스에 남아 있는 기록과 미리보기에 한정된다. 인스턴스 간 충돌 검출이나
  정확히 한 번의 저장·과금은 보장되지 않는다.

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
