# Repository Audit — mindangdang/Check

Audit & Planning Phase 산출물. 제품 코드 수정 없이 수행했다. 관련 문서:
[TARGET-ARCHITECTURE.md](TARGET-ARCHITECTURE.md) ·
[DEVELOPMENT-ROADMAP.md](DEVELOPMENT-ROADMAP.md) ·
[RELEASE-GATES.md](RELEASE-GATES.md) · 기존 [MIGRATION.md](MIGRATION.md)

## 1. Baseline (고정)

| 항목 | 값 |
|---|---|
| Repository | `mindangdang/Check` |
| Default branch | `main` |
| Baseline commit | `ff83545a35498ee6572bda8b00af657ca0e8ae1c` (Add Vercel staging deployment) |
| 직전 커밋 | `68f8bf9` CI workflow, `debd7e5` Initial import |
| 구조 | `client/` React · `server/` 액션 21개+`shared/` 순수 도메인 · `standalone/` 독립 런타임 · `drizzle/` migration 5개 · `tests/` 8파일 · `docs/` 13개 |
| 스택 | React 19.2.5, TypeScript strict, Bun 1.3.10 고정, Drizzle 0.45.2, SQLite, MediaPipe Face Mesh 0.4.1633559619, zod 4.4.3, 알고리즘 neujoh-4.0.0 |
| CI | push(main)/PR: `bun install --frozen-lockfile` → typecheck → `bun test` → `bun run build` |
| DB | 테이블 8개(checks/anchor_baseline/baseline_state/preference_pairs/experiment_* 3/settings), 사용자별 SQLite 파일 |
| 배포 경로 | ① Muse 플랫폼 ② Railway Docker+볼륨 ③ Vercel Build Output API v3(정적+Node 함수) |

### 실행 검증 (로컬 bun 1.4.4 — 고정 1.3.10과 다름)

| 명령 | 결과 |
|---|---|
| `bun install --frozen-lockfile` | PASS (기존 node_modules 있어 clean install 검증 아님) |
| `bun run typecheck` | PASS |
| `bun test` | **163 pass / 0 fail**, 433 expect, 8파일 |
| `bun run build` | PASS (client JS 1.2MB, MediaPipe 자산 포함 약 17MB) |
| `bun run build:vercel` | PASS (`.vercel/output` 약 18MB) |
| coverage(보조) | 로드된 파일 기준 lines 74.69% — 분모에서 핵심 파일 제외됨(TEST-01) |

실측 참고: Vercel Preview staging 배포 READY,
`check-git-staging-dearm1njn-5331s-projects.vercel.app`, `/healthz` 200
(staging/ephemeral), deployment protection 해제 상태.

**NOT_VERIFIED**: 실제 CI 실행, Docker 빌드, Railway 배포, Supabase Auth 왕복,
Vision 제공자 호출, iOS Safari/Chrome·KakaoTalk·Android 실기기, 알고리즘 실측
타당성, 로컬 스냅샷과 원격 main의 바이트 일치(.git 없는 스냅샷).

## 2. Findings 요약

총 **57건**: P0 2 · P1 19 · P2 24 · P3 12.
Status: CONFIRMED/PROBE_CONFIRMED 다수, SUSPECTED 1(RT-09),
NOT_VERIFIED는 실기기·실계정 항목에 병기.

| ID | Sev | 제목 |
|---|---|---|
| SEC-01 | P0 | 공개 staging 무인증 공유 계정으로 전 액션 개방 |
| CAM-01 | P0(조건부) | 모델 로딩 실패 시 분석 단일 경로, CDN fallback과 CSP 불일치 |
| SEC-02 | P1 | 인증 모드 조합 footgun(JWT+dev 우회, staging Railway 개방) |
| SEC-03 | P1 | Origin/CSRF/content-type 검사 전무(staging/dev) |
| SEC-04 | P1 | body/rate limit 없음, 공개 가입 DB 파일 무한 생성 |
| SEC-05 | P1 | Vision 비용 남용(멱등 optional, 동시 중복 호출, 캡 없음) |
| RT-01 | P1 | app.db 복사 이전이 migration 충돌로 실패 |
| RT-02 | P1 | Vercel DB 비영속 + 인스턴스 split-brain |
| RT-03 | P1 | Vision timeout이 Vercel 60초 한도와 불일치 |
| CAM-02 | P1 | getUserMedia 타임아웃 후 고아 스트림·병렬 권한 요청 |
| CAM-03 | P1 | 추론 타임아웃 시 stale onResults 오귀속 |
| CAM-04 | P1 | 가이드 루프마다 localStorage 쓰기+WebGL 컨텍스트 생성 |
| SCORE-01 | P1 | 결측·저신뢰 재정규화로 점수 상승 |
| SCORE-02 | P1 | 피부 점수 reliability 무가중, 블러가 점수 개선 |
| SCORE-03 | P1 | 블러셔·메이크업·피부색·조명 confounding |
| SCORE-09 | P1 | client/server parity 불일치(입력 구성·범위·필드 의미) |
| SCORE-10 | P1 | evaluation 최적화가 현행 점수에 무효인 파라미터 탐색, split 누수 |
| ARCH-01 | P1 | App.tsx 상태 소유권 집중(3521줄, useState 42) |
| ARCH-02 | P1 | actions.ts 계약+도메인+영속 혼재, snapshot 무스키마 |
| TEST-01 | P1 | 핵심 서버/UI 파일 테스트 미로드, coverage 분모 왜곡 |

긍정 확인: 사용자별 DB 파일 격리(IDOR 방어), zod strict+응답 재검증,
requireOwner fail-closed, Vision 동의 literal, revision guard+batch 원자성,
measurementId 멱등, JWT alg/iss/aud/exp 검사, CSP/Permissions-Policy,
순수 도메인 모듈 공유, evaluation 데이터 격리, preference/optimization
미적용 원칙, experimental 표기.

## 3. Findings 상세

형식: ID · Severity · Status · File:line · Evidence · Root cause · Impact ·
Reproduction · Proposed fix · Regression test · Dependencies · Acceptance.
공통 Dependencies/Acceptance는 §5 로드맵 PR과 RELEASE-GATES 참조.

### SEC-01 · P0 · CONFIRMED — 공개 staging 무인증 전 액션 개방
- File: `standalone/runtime-config.ts:44-60`, `app.ts:74-80,111-120`
- Evidence: staging은 토큰 없이 고정 사용자 DB를 `isOwner:true`로 연다.
  protection 해제 상태면 URL 아는 누구나 list/export/reset/delete/Vision 호출.
- Root cause: 접근 통제를 플랫폼 protection에만 위임했고 그게 꺼짐.
- Impact: 공유 기록 열람·삭제, Vision 비용. 개인 기록 투입 시 유출.
- Reproduction: 로컬 staging 무토큰 listChecks/resetChecks → 200.
- Fix: protection 재활성화 또는 staging 게이트 비밀; 최소 파괴적 액션 차단;
  테스트 종료 즉시 STAGING_MODE 제거.
- Regression: 무토큰 staging 파괴적 액션 401/403.

### CAM-01 · P0(조건부) · USER_REPORTED+코드 확인, 실기기 NOT_VERIFIED
- File: `client/src/App.tsx:798`, `face/faceMesh.ts:374-437`, `standalone/headers.ts:11-12`
- Evidence: 카메라 앱 촬영·사진 선택도 같은 MediaPipe 로딩 의존. 독립 CSP가
  CDN fallback(jsdelivr/unpkg)을 차단해 fallback은 사문, 최종 오류는 마지막
  시도 기준으로 덮여 1차 실패 원인 은폐. 서버 분석 fallback 없음.
- Impact: blob/WASM 차단 환경(KakaoTalk 등 기존 보고)에서는 check 불가.
- Fix: fallback 제거 또는 CSP 정합 + 1차 실패 기준 오류 분류; 서버 분석 vs
  미지원 선언은 Owner Decision(OD-3).
- Regression: bundled 실패 시 오류 kind가 1차 원인으로 보고.

### SEC-02 · P1 · CONFIRMED — 인증 모드 조합 footgun
- File: `runtime-config.ts:36-69`, `auth.ts:20-30,100`
- Evidence: JWKS+issuer+`AUTH_MODE=dev`면 healthz는 jwt 표시, 실제는 무토큰
  dev 사용자. staging 차단은 `VERCEL_ENV=production`뿐이라 Railway production
  에서도 열림. dev+production은 503이 아닌 throw로 기동 실패.
- Fix: 모드 상호배타 검증, staging은 production 일반 거부, dev 거부는
  unconfigured로. Regression: env 조합 매트릭스 전수 테스트.

### SEC-03 · P1 · CONFIRMED(staging/dev) — Origin/CSRF 검사 전무
- File: `app.ts:82-99,138-183`
- Evidence: cross-origin `text/plain` simple request로 resetChecks 200 재현.
  JWT 모드는 Bearer라 CSRF 불성립; 쿠키 전환 시 재발.
- Fix: 상태변경 액션 Origin allowlist + `application/json` 강제.

### SEC-04 · P1 · CONFIRMED — body/rate limit 없음, DB 파일 무한 생성
- File: `app.ts:93-99`, `vercel-entry.ts:55-62`, `login.js:83-87`, `db.ts:110-121`
- Evidence: 12MB JSON도 413 없이 파싱. 매직링크 공개 가입 → 계정마다 DB
  파일+migration, 캐시 Map/핸들 무한 누적, close/evict 없음.
- Fix: 액션별 body 상한, IP/사용자 rate limit, 가입 allowlist, DB 캐시 LRU.

### SEC-05 · P1 · CONFIRMED — Vision 비용 남용
- File: `actions.ts:2429,2500-2546,2628-2664`, `vision.ts:32-45,76-115`
- Evidence: measurementId optional(생략 시 매번 유료), 동시 동일 ID 중복
  호출(pending claim 없음), rate limit 인메모리·인스턴스별, 재시도 3회가
  카운트 1, 일일/전역 캡 없음.
- Fix: ID 필수+원자적 claim, 재시도 포함 카운트, 일일+전역 캡.

### RT-01 · P1 · CONFIRMED — app.db 복사 이전 실패
- File: `db.ts:29-55`, `db-node.ts:32-66`, `docs/MIGRATION.md:86-92`
- Evidence: migration 추적 테이블 없는 기존 DB 복사 시 0002에서
  `table checks already exists` 재현. checksum 없어 drift 미감지.
- Fix: 기존 스키마 감지 시 baseline marking, checksum 저장.
- Regression: 추적 테이블 없는 fixture 오픈+기록 보존.

### RT-02 · P1 · CONFIRMED(설계) — Vercel 비영속/split-brain
- File: `vercel-entry.ts:33-43`, `db-node.ts:10-13`
- Evidence: /tmp SQLite, 재배포 시 소멸, 동시 인스턴스마다 다른 DB.
- Fix: Vercel은 staging 전용 명시; 영속은 Railway 또는 외부 DB(OD-1).

### RT-03 · P1 · CONFIRMED — Vision timeout vs Vercel 한도
- File: `build-vercel.ts:57-58`(60s), `actions.ts:2662`(120s), `vision.ts:59,78`
- Evidence: 1회 시도만으로 60초 초과 가능, 재시도 시 확정 초과→kill,
  비용은 발생 가능.
- Fix: 환경별 총시간 예산, 이미지 총량 축소.

### CAM-02 · P1 · CONFIRMED_CODE — 고아 스트림
- File: `App.tsx:1248-1295`, `camera.ts:282-294`
- Evidence: 60초 race 타임아웃이 getUserMedia를 취소 못 함. AbortError는
  재요청으로 이어져 최대 3개 병렬, 늦게 허용된 스트림 stop 경로 없음.
- Fix: 패자 정리 핸들러, 타임아웃 시 재요청 제한.
- Regression: fake mediaDevices 지연 resolve 후 track.stop 검증.

### CAM-03 · P1 · CONFIRMED_CODE — stale onResults 오귀속
- File: `faceMesh.ts:443-485,272-287`
- Evidence: 요청 ID 없는 단일 pendingResolve. 타임아웃 후 늦은 결과가 다음
  분석을 resolve하거나 resolver를 지워 30초 hang. 가이드/최종 분석 큐 공유.
- Fix: 타임아웃 시 인스턴스 재생성 또는 generation 토큰, 최종 분석 우선순위.

### CAM-04 · P1 · CONFIRMED_CODE — 진단 저장이 hot path
- File: `faceMesh.ts:185-214,472`, `App.tsx:1405-1480`
- Evidence: 가이드 추론마다 localStorage 직렬화+WebGL probe 반복, 배열 무한 증가.
- Fix: 상태 전이/실패 시에만 저장, probe 캐시, 배열 상한.

### SCORE-01 · P1 · PROBE_CONFIRMED — 결측 재정규화 점수 상승
- File: `scoring.ts:1005-1022,1047-1063,841-940,1452-1473`
- Evidence: 나쁜 contour 결측 시 H 53.9→73.2; 텍스처·광택 결측 시 S
  49.5→92.0(coverage 0.65 통과). 저신뢰화만으로도 H 52.5→68.4.
- Root cause: coverage 하한만 넘으면 재정규화, 결측-조건 상관 미반영.
- Fix: 중립값 대입+coverage 페널티 또는 구간 표시. 가중치는 실측 후.
- Regression: 항목 제거 시 상승폭 상한 속성 테스트.

### SCORE-02 · P1 · PROBE_CONFIRMED — 피부 reliability 무가중
- File: `scoring.ts:1031-1063`, `extract.ts:615-636`, `skin.ts:201-216`
- Evidence: reliability 1과 0.16의 S 동일. 블러가 Laplacian/잔차를 줄여
  T·R·B 개선. H는 가중, S는 무가중 설계 불일치.
- Fix: S도 reliability 가중/shrinkage.

### SCORE-03 · P1 · PROBE_CONFIRMED(합성) — confounding
- File: `skin.ts:201-204`, `extract.ts:564-582,689,738-745`
- Evidence: 양 볼 a* +8(블러셔 모사) 시 redArea 0.339, R≈1점 붕괴.
  밝기 기준 L=58 중심, L 필터가 어두운 피부톤에 구조적 불리 가능.
  redness는 이마 결측 시 상대→절대 정의 전환 불연속.
- Fix: 실측 calibration 전 하한 완화 검토, 밝기 개인 상대화. 공정성 데이터 필요.

### SCORE-09 · P1 · PROBE_CONFIRMED — client/server parity
- File: `App.tsx:332,808-817,899`, `actions.ts:518-538,1313-1377`, `scoring.ts:493-501,1640,1698`
- Evidence: history 구성 차이로 기준선 median/σ가 크게 달라짐(0.835/0.170
  vs 0.720/0.008). client 산출값이 서버 범위 밖이면 저장 거부 가능.
  `visualImpressionScore`에 실제 피부 점수, `shapley` 항상 null.
- Fix: 입력 조립 단일화 또는 "저장 후 확정" 표시, 범위검사 공통화, 필드 정정.

### SCORE-10 · P1 · PROBE_CONFIRMED — evaluation 파라미터 무효
- File: `evaluation.ts:236-290,868-1030,1121-1230,1327-1330`
- Evidence: 가중/fusion/bonus 등 극단 변경에도 현행 기본점수 불변(legacy
  파라미터 탐색). 순서 기반 split으로 session 누수, variant 선택 과적합.
- Fix: H/S 파라미터 탐색 공간 편입, group split.

### ARCH-01/02 · P1 · CONFIRMED — 대형 모듈 책임 집중
- File: `App.tsx:328-3521`, `actions.ts:82-2925`
- Evidence: App 상태 42개+ref 미러링 수동 경합 방어. actions는 계약+인증+
  canonical+raw SQL+snapshot JSON+CSV+Vision 프롬프트, snapshot은 무스키마
  캐스트 파싱. 서비스 계층 없어 단위 테스트 진입점 부재.
- Fix: 훅/섹션 분리, contracts/checks/experiments/vision 서비스+snapshot
  zod 버전 스키마. 전제: TEST-01 characterization 테스트.

### TEST-01 · P1 · CONFIRMED — 핵심 경로 무테스트
- File: `tests/` 전체
- Evidence: actions/App/Evaluation/faceMesh/app.ts/db-node 미로드.
  unit/synthetic 150, integration 3, security/config 10, contract/E2E/
  real-device/empirical 0.
- Fix: 임시 DB+가짜 Ctx 액션 하네스, coverage 분모 재정의.

## 4. P2/P3 findings (요약 표)

| ID | Sev | Status | File:line | 요지 / Fix |
|---|---|---|---|---|
| SEC-06 | P2 | CONFIRMED | `auth.ts:69-80,127-131` | malformed 서명 throw→500, JWKS timeout/rotation/https 미강제 |
| SEC-07 | P2 | CONFIRMED | `login.js:46-54`, `actions.ts:1745-1862` | 토큰 localStorage, refresh/logout/계정삭제 없음, reset/export 범위 불완전 |
| SEC-08 | P2 | CONFIRMED | `app.ts:131-176`, `vision.ts:96-115` | 오류 원문·provider 본문 반환, API no-store/HSTS/감사로그 없음 |
| RT-04 | P2 | CONFIRMED | `app.ts:143-156`, `server.ts:50-103` | healthz가 DB/migration 미검사, lazy migration, 디렉터리 500 |
| RT-05 | P2 | CONFIRMED | `Dockerfile:3-26`, `railway.toml` | lockfile 미복사·non-frozen, .dockerignore 없음, root 실행, 볼륨 수동 |
| RT-06 | P2 | CONFIRMED | `app.ts:157-165`, `headers.ts:13` | 분리 배포 apiBaseUrl/CSP 미구현으로 동작 불가 |
| RT-07 | P2 | CONFIRMED | `scripts/backup-data.sh`, `export-source.sh` | 백업 이미지 미포함·복원 리허설 없음, export에 .env.* 포함 가능 |
| CAM-05 | P2 | CONFIRMED_CODE | `App.tsx:1130-1142,1277-1358` | play 실패 무시, track.onended/visibility 미감지 |
| CAM-06 | P2 | CONFIRMED_CODE | `App.tsx:718-724,1053-1179` | busy state race, 동시 분석/사진 유실 |
| CAM-07 | P2 | CONFIRMED_CODE | `imageFile.ts:85,118-165` | 크기 상한 없음, EXIF fallback, 색공간 미지정 |
| CAM-08 | P2 | CONFIRMED_CODE | `faceMesh.ts:83-85,289-437` | init 최악 195초, backoff 없음, script 누적, SRI 없음 |
| SCORE-04 | P2 | CONFIRMED_CODE | `capture.ts:248-483` | ±20°/너비35% 자동촬영, 값 보정 없이 reliability만 감쇠 |
| SCORE-05 | P2 | PROBE | `scoring.ts:234-311` | 중복/공통원인 과가중, 방향 가정 보편성 |
| SCORE-06 | P2 | PROBE | `scoring.ts:459-466,951-988` | 포화·비대칭 mapping, calibration identity |
| SCORE-07 | P2 | PROBE | `scoring.ts:618-838` | slot 전환 불연속, anchor 영구 고정, 소표본 σ |
| SCORE-08 | P2 | CONFIRMED_CODE | `actions.ts:1518-1567` | 재촬영 선택 편향, 횟수 미기록 |
| SCORE-11 | P2 | CONFIRMED_CODE | `scoring.ts:197-204,569-597` | 구 schema 무변환, configHash 누락 항목 |
| SCORE-12 | P2 | PROBE | `capture.ts:248-321`, `vision.ts:100-159` | NaN 게이트 통과, rubric confidence 무시 |
| ARCH-03 | P2 | CONFIRMED | `scoring.ts:1928-2317` | self-test 프로덕션 동거, dead export 3, 과잉 export |
| ARCH-04 | P2 | CONFIRMED | `evaluation.ts`, `Evaluation.tsx:397-502` | 모듈 다책임, 메인 스레드 동기 계산 |
| ARCH-05 | P2 | CONFIRMED | `Evaluation.tsx:157,418-437` | 계약 캐스트 우회, 기본값 하드코딩, lazy 아님 |
| ARCH-06 | P2 | CONFIRMED | `client-build.ts:22-36`, `shims/fields.ts` | alias/정규식 치환, fields 수동 동기화, 도메인 위치 |
| ARCH-07 | P2 | CONFIRMED | `Dockerfile:5-6`, 중복 manifest | manifest/env 2벌 drift, recharts 미사용 |
| ARCH-08 | P2 | CONFIRMED | `schema.ts`, `drizzle/0003-0005` | 제약 SQL에만 존재, schema 재생성 불가 |
| ARCH-09 | P2 | CONFIRMED | `actions.ts:280-282`, `app.ts:131-135` | 문자열 오류, 상태 매핑 빈약, 요청 ID 없음 |
| TEST-02 | P2 | CONFIRMED | `tests/standalone.test.ts` | 유효 JWT/HTTP 계약/db-node/Vision 경로 무검증 |
| TEST-03 | P2 | CONFIRMED | `actions.ts:1313-1711` | 동시성 경합 테스트 없음 |
| TEST-04 | P2 | CONFIRMED | `docs/RUNTIME-COMPAT.md` | E2E/실기기/실측 0, 수동 의존 |
| TEST-06 | P2 | CONFIRMED | `.github/workflows/ci.yml` | build:vercel/Docker/lint/감사 CI 없음 |
| RT-08 | P3 | CONFIRMED | `shims/*`, `faceMesh.ts:84-396` | Hatch 종속 잔재, CDN fallback 사문, 자산 17MB |
| RT-09 | P3 | SUSPECTED | `actions.ts:1712-2212` | batch 밖 read-compute-write 경합 |
| CAM-09 | P3 | CONFIRMED_CODE | `theme.css:770`, `skin.ts` | 미러링 좌우 라벨 불일치 |
| SCORE-13 | P3 | CONFIRMED_CODE | `scoring.ts:1439-1541` | 설명이 컨디션 기준, basic/enhanced 혼용 |
| SCORE-14 | P3 | CONFIRMED_CODE | `scoring.ts:1816-1902` | preference 과적합 구조(미적용이라 영향 제한) |
| ARCH-10 | P3 | CONFIRMED | `App.tsx:333-365` 등 | 페이지네이션 복제, 실패 무시 |
| ARCH-11 | P3 | CONFIRMED | `docs/BACKEND-INTEGRITY.md:5` 등 | 문서 수치 stale(액션 19 vs 21, 92 vs 163) |
| TEST-05 | P3 | CONFIRMED | `scoring.ts:1928-1936` | self-test boolean만 반환 |

## 5. 점수함수 복원 요약

- Feature 14개(기하/색상/국소피부), 양안거리=1 similarity transform, CIELAB.
  Reliability: 기하 base 0.95, 색상 lighting/shadow/exposure, 조건별 decay 곱.
  Hard gate ±20°, 얼굴너비 35–80% 등(`capture.ts:248-321`).
- 기본점수 neujoh-4.0.0: `s(x)=100·sigmoid((x−μ)/σ)^0.45` (μ=73.2점).
  H=reliability 가중평균(balance .30/contour .35/eyeVitality .35),
  S=generalized mean p=0.5(U.15/R.25/B.25/T.20/L.15), coverage≥0.6.
  localScore=round(0.625H+0.375S), calibration identity, 기준선/bonus 미반영.
- Vision-enhanced: 영역=12+21·level평균(level2=54,3=75,4=96),
  H=0.7local+0.3vision, S=0.8+0.2, F/C/V=Vision 단독,
  최종 0.25H+0.15S+0.20F+0.15C+0.25V.
- 개인 컨디션(별도): adaptive 14일+anchor 30일, z=0.7/0.3 혼합,
  `100·sigmoid(0.8z+ln3)` 평소=75.0, 컨디션=0.36붓기+0.32피부+0.32피로.
- Legacy hybrid/preference는 비교 전용, preference applied=false.
- 모든 가중치·μ/σ는 실측 전 실험값(`calib-experimental-4`). 확정 금지.

## 6. 테스트 분류

unit/synthetic 150 · integration 3 · security/config 10 ·
contract 0 · browser E2E 0 · real-device 0 · empirical 0.
163개는 수학·분류 로직 검증이며, 사진→feature, 모바일 런타임, 측정
타당성은 검증하지 않는다.

## 7. Owner Decision 필요 사항

| ID | 결정 | 대안 | 추천 |
|---|---|---|---|
| OD-1 | Primary 배포 | Railway 단일 / Vercel+외부DB / 분리 | Railway 단일(TARGET-ARCHITECTURE) |
| OD-2 | staging 공개 유지 여부 | protection 재활성 / 게이트 비밀 / 종료 | 즉시 protection 재활성 |
| OD-3 | 모델 불가 환경 | 서버 분석 / 미지원 선언 | 실기기 실측 후 결정 |
| OD-4 | 가입 정책 | 공개 매직링크 / allowlist / 초대제 | closed beta까지 allowlist |
| OD-5 | 대표 기록 정책 | 마지막 수용 / 첫 유효 고정 | 재촬영 횟수 기록 후 결정 |
| OD-6 | anchor 갱신 | 영구 고정 / 만료·재형성 | 실측 후 결정 |
