# Development Roadmap

근거: [REPOSITORY-AUDIT.md](REPOSITORY-AUDIT.md). 각 PR은 독립 병합 가능
단위, 동작 보존이 원칙. 병합은 사용자.

## Phase 개요

- P0 Audit and baseline — 본 문서 4종으로 완료, 사용자 검토 대기.
- P1 Standalone deployment stabilization
- P2 Security and backend integrity
- P3 Incremental architecture refactoring
- P4 Empirical scoring validation and optimization
- P5 Closed beta
- P6 Production release

## 다음 단일 PR 추천

**PR-1: staging 봉쇄 + 인증 모드 상호배타** (SEC-01, SEC-02, SEC-03)
공개 무인증 staging이 유일한 P0 보안 노출이며, 수정 범위가 작고 회귀
테스트가 명확하다. 실기기 테스트가 더 필요하면 protection 재활성 상태로
로그인 후 테스트하거나 게이트 비밀을 함께 넣는다.

## PR 목록

### PR-1 staging 봉쇄·인증 모드 정리 (P1)
- Goal: 무인증 공개 접근 제거, env 조합 footgun 제거.
- Scope: `runtime-config.ts`, `auth.ts`, `app.ts`(Origin/content-type),
  Vercel protection 재활성(운영 조치), docs 갱신.
- Out: Supabase 실계정 연결, 쿠키 인증.
- Tests: env 매트릭스, 무토큰 파괴적 액션 401/403, cross-origin 403.
- DoD: SEC-01/02/03 regression 통과. Rollback: env 되돌리기.

### PR-2 액션 characterization 테스트 하네스 (P2 전제)
- Goal: TEST-01/03 해소, 이후 분리의 안전망.
- Scope: `tests/` 임시 DB+가짜 Ctx, saveCheck 멱등/충돌/교체, delete/reset/
  export, experiment 격리, Vision 완료/철회, 동시 재전송.
- Out: 제품 코드 변경(테스트 진입점 최소 노출만 허용).
- DoD: 핵심 액션 케이스 고정, coverage 분모 재정의.

### PR-3 요청 상한·rate limit·Vision 캡 (P2)
- Scope: body 상한(SEC-04), IP/사용자 rate limit, DB 캐시 LRU, Vision
  measurementId 필수+claim+일일/전역 캡(SEC-05), timeout 예산(RT-03).
- Tests: 413, 동시 동일 ID provider 1회, 재시도 카운트.

### PR-4 DB 이전·백업·healthz (P1/P2)
- Scope: migration baseline marking+checksum(RT-01), healthz self-check
  (RT-04), Dockerfile frozen+.dockerignore+non-root(RT-05), 백업 오프사이트
  +복원 리허설(RT-07), export 제외 패턴 수정.
- Tests: 기존 DB fixture 이전, 복원 일치, Docker 스모크 CI.

### PR-5 카메라/모델 안정화 (P1)
- Scope: CAM-01 오류 분류·CSP 정합, CAM-02 패자 정리, CAM-03 generation
  토큰, CAM-04 진단 hot-path, CAM-05/06 상태·가드, CAM-07 입력 상한.
- Tests: fake mediaDevices/FaceMesh 경합 케이스. 실기기 체크리스트 병행.

### PR-6 JWT·세션·오류 체계 (P2)
- Scope: SEC-06(throw 수렴, JWKS timeout/rotation/https), SEC-07(refresh/
  logout/계정삭제, reset/export 범위), SEC-08/ARCH-09(오류 코드, no-store,
  감사 로그).
- Tests: 깨진 토큰 전부 401, rotation, 오류 계약.

### PR-7 CI·재현성 (P1)
- Scope: build:vercel+Docker 스모크, lint 도입 또는 주석 정리, 최소 권한/
  timeout, manifest 단일화, recharts 제거(TEST-06/ARCH-07).
- DoD: 배포 경로 깨짐이 CI에서 검출.

### PR-8 scoring 모듈 분리·self-test 이동 (P3)
- Scope: ARCH-03, registry/config/baseline/local/hybrid/preference 분리,
  barrel 호환, dead export 제거.
- Tests: 47케이스 동일 통과, golden 점수 불변.

### PR-9 evaluation 분리·파라미터 공간 정정 (P3/P4 전제)
- Scope: ARCH-04/05, SCORE-10(H/S 파라미터 편입, group split), 캐스트 제거,
  lazy 로딩.
- Tests: paramSpec 유효성, 누수 없는 split.

### PR-10 actions 서비스 분리·snapshot 스키마 (P3)
- Scope: ARCH-02, contracts/checks/experiments/vision, snapshot zod 버전.
- 전제: PR-2. Tests: 구버전/손상 fixture.

### PR-11 App 훅·섹션 분리 (P3)
- Scope: ARCH-01/10, pagination/Vision/camera/alarm/share 훅.
- Tests: 훅 상태 전이(Vision 늦은 결과·철회).

### PR-12 점수 결측·reliability·parity 정정 (P4 전제)
- Scope: SCORE-01/02/09/12, 입력 조립 단일화, NaN 게이트, configHash
  완전화(SCORE-11).
- 주의: 가중치 확정 아님, 구조 정정만. Tests: 상승폭 상한, parity 동일성.

### PR-13 실측 하네스·calibration (P4)
- Scope: 반복촬영/자세/거리/조명/피부톤·메이크업 실험, 분포 수집,
  quantile/isotonic calibration 후보, SCORE-03~08 판단 근거 확보.
- DoD: SD·민감도·공정성 수치 보고 후 가중치 결정은 Owner 승인.

### PR-14 Railway staging→closed beta (P5)
- Scope: Railway 단일+볼륨+Supabase Auth+Vision 키, allowlist 가입(OD-4),
  실기기 매트릭스, 백업/복원 운영.
- 전제: PR-1,3,4,6, RELEASE-GATES beta 항목.

### PR-15 Production release (P6)
- Scope: 도메인, 모니터링/알림, 데이터 삭제·export 정책 확정, RELEASE-GATES
  production 전 항목 통과 후 사용자 승인 배포.
