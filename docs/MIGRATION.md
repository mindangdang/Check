# Muse → 독립 웹 환경 마이그레이션

외모체크를 Muse 플랫폼 없이 일반 HTTPS 웹 환경에서 실행·배포하기 위한
구성과 절차. 기존 기능·알고리즘(neujoh-4.0.0)·데이터 정책은 보존하고,
플랫폼 종속 부분만 `standalone/` 런타임으로 대체했다. 기존
`client/`·`server/` 소스는 수정하지 않는다 (빌드 시 SDK import만 alias).

## 1. 소스코드 확보

- 전체 소스는 이 저장소 자체다. `bun run export-source`가 독립 실행
  가능한 tar.gz를 만든다 (frontend/backend/shared scoring/feature
  extraction/model loader/vision advisor/schema/migrations/tests/
  evaluation/docs 포함, DB·secret·node_modules·플랫폼 내부 상태 제외).
- 내보낸 패키지의 루트 `package.json`은 독립용 manifest
  (`standalone/package.json`)로 교체된다. Muse용 루트 manifest의
  `file:` 의존성은 포함되지 않는다.
- API key·플랫폼 secret은 소스에 없다. 전부 환경 변수다
  (`standalone/.env.example`).

## 2. 종속성 감사

| 분류 | 관련 파일 | 현재 역할 | 독립 대체 방식 | 난이도 | 영향 |
|---|---|---|---|---|---|
| 플랫폼 RPC | `client/src/api.ts`, `server/src/actions.ts`의 `defineAction` | 타입 안전 액션 호출 | `standalone/server.ts`의 `POST /api/actions/:name` + 요청/응답 zod 검증. 클라이언트는 `standalone/shims/client.tsx`의 fetch 프록시 | 중 | 액션 스키마·핸들러 무변경 |
| 인증/owner 계약 | `actions.ts`의 `ctx.viewer.isOwner` fail-closed | 소유자만 접근 | Supabase Auth JWT를 서버에서 JWKS 검증(`standalone/auth.ts`), 검증된 `sub`만 identity로 사용. 사용자별 DB 파일이라 `isOwner=true`가 동등 계약 | 중 | 클라이언트 userId 불신뢰 유지 |
| DB 연결 | `ctx.db`, `ctx.invalidateQueries` | Drizzle SQLite + 쿼리 무효화 | 사용자별 SQLite 파일 + drizzle-orm/bun-sqlite(`standalone/db.ts`). 동기 드라이버의 raw SQL 즉시 실행을 deferred thenable로 감싸고 `db.batch`를 transaction으로 구현해 revision guard 원자성 보존 | 중 | schema·migration·JSON 의미 무변경 |
| Vision 호출 | `ctx.inference.complete` (analyzeStyleVision) | 플랫폼 멀티모달 모델 | OpenAI 호환 Chat Completions(`standalone/vision.ts`). 스키마를 JSON Schema로 변환해 지시하고 응답을 zod로 검증, timeout·bounded retry(3회)·사용자별 rate limit(분당 6회) | 중 | 동의·멱등(measurementId)·비동기 UX 무변경. 키 없으면 Vision만 비활성, 로컬 분석 정상 |
| 정적 리소스 | `client/src/face/faceMesh.ts` 번들 자산 | MediaPipe WASM/graph/data same-origin | Bun.build가 동일 자산을 해시 파일로 출력, 서버가 `application/wasm` 등 MIME + immutable 캐시로 제공. CSP는 CDN fallback을 허용하지 않음(번들 자산만) | 하 | 모델 버전 0.4.1633559619 고정 유지 |
| 기기 권한 | 카메라 상태 머신(`client/src/camera.ts`) | getUserMedia + fallback | 표준 Web API 그대로. 서버가 `Permissions-Policy: camera=(self)` 전송, HTTPS는 배포 플랫폼 TLS. 카카오톡 WebView 제약은 사진 경로로 유지 | 하 | 호스트 iframe 정책 차단이 사라짐 |
| 플랫폼 UI | `SafeAreaTopScrim`, `spaceQueryClient`, fields macro | 호스트 chrome/공유 QueryClient/input 속성 | `standalone/shims/*`: CSS safe-area, 일반 QueryClient, 사용 필드만 명시한 macro shim | 하 | 화면·동작 무변경 |
| 배포 설정 | `space.json`, `client/build.mjs` | 플랫폼 빌드 | `standalone/build.ts`(Bun.build + tailwind), `standalone/Dockerfile`, `railway.toml` | 하 | — |
| 환경 변수 | 없음(플랫폼 주입) | — | `.env.example`에 전수 문서화 | 하 | secret은 서버에만 |

플랫폼 독립 모듈(스코어링 엔진, feature extraction, 카메라 상태 머신,
어드바이저, 평가 harness)은 수정하지 않았다.

## 3. 프론트엔드

Vite 대신 Bun.build를 쓴다. 이유: 기존 빌드가 이미 Bun 기반이고,
MediaPipe 로더의 `with { type: "text" }`/`"file"` import와 fields macro를
Bun이 네이티브로 처리해 코드 변경이 0이다. 산출물은 정적 파일이라
Vercel 등 어디에도 올릴 수 있지만, 초기 권장은 API와 same-origin인
Railway 단일 서비스다 (카메라 권한·모델 자산·쿠키 없는 Bearer 인증이
단순해진다). 분리 시 `CORS_ORIGINS`와 클라이언트 `apiBaseUrl` 설정이
필요하다.

## 4. 카메라·모델 런타임

- `navigator.mediaDevices.getUserMedia` 전면 카메라, 기존 상태 머신·
  오류 복구·capture fallback 그대로.
- MediaPipe JS runtime/WASM loader/binary/graph/model data 전부 앱과
  함께 배포 (same-origin, 버전 고정). 외부 CDN 런타임 의존 제거 —
  CSP `connect-src 'self'`라 CDN fallback은 독립 배포에서 동작하지
  않으며, 번들 자산이 1순위라 필요 없다.
- CSP: `script-src 'self' blob: 'wasm-unsafe-eval' 'unsafe-eval'`
  (로더 blob URL + WASM 컴파일 + Emscripten embind의 Function 생성자
  invoker — 없으면 모델 초기화가 script-src/eval 위반으로 실패함을
  2026-12-25 헤드리스 Chrome으로 재현·확정), `worker-src 'self' blob:`,
  `frame-ancestors 'none'`. CDN fallback은 제거됨(번들 자산만).
- 카카오톡 WebView 자체 제약은 남을 수 있어 사진 기반 경로 유지.

## 5. 백엔드

Hono 대신 Bun.serve 단일 프로세스. 액션 21개를 스키마 그대로 HTTP로
노출한다. 보존 항목: server canonical scoring, baseline revision guard,
atomic batch(transaction), idempotency(measurementId+payload hash),
strict schema validation, measurement snapshot, config hash, experiment
isolation, preference learning, JSON/CSV export, record deletion/reset.
공유 스코어링 엔진은 pure TypeScript 모듈 그대로 프론트/백엔드 공유.

## 6. 데이터베이스: A(SQLite 유지) 선택

| 기준 | A. 사용자별 SQLite 파일 (선택) | B. PostgreSQL |
|---|---|---|
| 운영 비용 | 볼륨 하나, 추가 서비스 없음 | 관리형 DB 비용·연결 관리 |
| 동시성 | 단일 프로세스 동기 쓰기 직렬화, revision guard 유지 | 다중 인스턴스 확장 가능 |
| 격리 | 파일 단위 물리 격리 | user_id 컬럼 + 모든 쿼리 ownership 검사 필요(스키마 변경) |
| 백업 | 파일 스냅샷(VACUUM INTO) | pg_dump/PITR |
| 기존 데이터 이전 | app.db 파일 복사로 무손실 | 행 단위 ETL + 검증 필요 |
| 확장성 | 수천 사용자·단일 인스턴스까지 | 그 이상 |

초기 소규모 서비스에서는 A가 비용·격리·이전 안전성에서 우위다.
다중 인스턴스/수평 확장이 필요해지면 B로 이전한다. 그때는 모든 테이블에
`user_id` 추가, unique 제약을 `(user_id, date_key)` 등으로 변경,
revision guard를 행 잠금/조건부 UPDATE로 재검증해야 한다.

### 기존 데이터 이전 절차 (삭제·재계산 없음)

1. Muse 환경에서 기록 export(JSON)로 백업본을 먼저 확보한다.
2. 소유자 계정으로 독립 서비스에 한 번 로그인해 사용자 DB 파일을
   생성한다 (`DATA_DIR/users/<sha256(sub)>.db`).
3. 서버를 멈추고 기존 `app.db`를 그 파일로 교체한다. schema가 동일해
   migration이 그대로 적용되고 기록·알고리즘 버전이 보존된다.
4. 재기동 후 기록 조회·기준선·export로 검증한다.
5. 이후 백업은 `bun run backup` (VACUUM INTO 스냅샷).

주의: app.db 파일 자체의 반출은 Muse 플랫폼 정책/도구 범위라 이
문서로 보장하지 않는다. 반출이 안 되면 export JSON이 복구 근거다.

## 7. 인증

Supabase Auth 이메일 매직링크(`/login` 페이지) + 서버 JWT 검증
(JWKS, iss/aud/exp/nbf, RS256/ES256). 클라이언트 전달 userId는
사용하지 않는다. 모든 액션은 검증된 identity의 DB 파일만 연다.
로그인 없는 기본 분석은 현재 제공하지 않는다 — 분석 자체는 로컬이지만
기록·기준선이 계정 단위라, 비로그인 모드는 기록 없는 체험으로 분리
설계가 필요하다 (후속 과제). `AUTH_MODE=dev`는 로컬 전용이며
production에서는 기동 거부(fail-closed).

## 8. Vision API

OpenAI 호환 API (기본 `gpt-4o-mini`, `VISION_MODEL`로 교체 가능).
키 서버 보관, 촬영 전 동의(기존 스키마 강제), ROI만 전송, 서버 저장
없음, rate limit, timeout, bounded retry, measurementId 멱등(기존
액션), 비동기 UX(기존) 유지. 제공자 측 이미지 보존 정책은 계약 시
확인해야 한다. Vision 실패 시 로컬 결과 유지.

## 9. 배포 절차 (사용자 계정 필요)

필요한 외부 계정·키: Railway(또는 컨테이너 호스트), Supabase 프로젝트,
Vision API 키(OpenAI 등). 이 빌드에서는 실제 배포하지 않았다.

1. Supabase 프로젝트 생성 → Auth에서 이메일 로그인 활성화, redirect URL에
   `https://<도메인>/login` 등록.
2. Railway 서비스 생성 → 이 저장소 연결, `/data` 볼륨 마운트.
3. 환경 변수 설정 (`.env.example` 참조): `AUTH_JWKS_URL`, `AUTH_ISSUER`,
   `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `VISION_API_KEY`.
4. 배포 후 `/healthz` 확인 → 로그인 → 카메라/사진 분석 → 기록 저장 확인.
5. 기존 데이터 이전은 6절 절차.

## 10. 검증 상태

검증됨 (로컬, 2026-12-25):

- 독립 빌드: 클라이언트 번들 + MediaPipe 자산(WASM/graph/data) +
  서버 번들 생성.
- 독립 서버 스모크: `/healthz`, listChecks, saveSettings, saveCheck
  (서버 canonical 재계산·원자 저장), 같은 payload 멱등 재생
  (`idempotentReplay=true`), 동시 5회 재전송 시 기록 1건 유지,
  resetChecks(batch), exportChecks JSON, Vision 키 없을 때
  `VISION_UNAVAILABLE`로 로컬 경로와 분리, CSP/Permissions-Policy
  헤더, WASM `application/wasm` MIME + immutable 캐시, 로그인 페이지.
- 자동화 테스트: 기존 전체 + `tests/standalone.test.ts` 7건
  (인증 fail-closed, 사용자 DB 격리, batch 롤백/returning, rate limit).

NOT_VERIFIED:

- 실제 HTTPS staging 배포, Railway/Supabase/Vision 실계정 연결.
- iPhone Safari/Chrome, 카카오톡 인앱, Android 실기기 카메라·모델·분석.
- 실제 Supabase JWT 로그인 왕복, 실제 Vision 제공자 응답 품질·지연.
- Docker 이미지 빌드 (이 환경에 Docker 없음).
- 기존 app.db 파일 반출·이전 실측.
- 다중 사용자 동시 부하, PostgreSQL 이전.
