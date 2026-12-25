# Target Architecture — 외모체크 독립 웹 서비스

근거: [REPOSITORY-AUDIT.md](REPOSITORY-AUDIT.md) (baseline `ff83545`).
원칙: 기존 구현 최대 보존, 신규 인프라/프레임워크 최소화, 원본 사진 기본
로컬 처리, Vision은 사전 동의 시 ROI만 전송.

## 1. Primary deployment 추천: Railway 단일 서비스

| 기준 | Railway 단일(Docker+볼륨) | Vercel(현 구성) | 분리(Vercel FE+Railway API) |
|---|---|---|---|
| DB 영속성 | 볼륨 시 영속, 파일 격리 유지 | /tmp 비영속, split-brain(RT-02) | Railway 쪽 영속 |
| 인증 | Supabase JWT same-origin | staging 무인증/JWT | RT-06 미구현으로 불가 |
| 카메라/WASM/CSP | same-origin 현 CSP | same-origin 현 CSP | connect-src 수정 필요 |
| Vision | 자체 timeout 캡 | 60초 한도 충돌(RT-03) | 제약 없음 |
| 확장 | 단일 replica(SQLite), 수직만 | 함수는 확장, DB가 못 따라감 | FE만 이점 |
| 운영 | 볼륨/백업 수동(RT-05,07) | Preview 실기기 테스트 적합 | 이중 관리 |
| 현재 상태 | 미배포 NOT_VERIFIED | Preview READY, 실기기 NOT_VERIFIED | 코드상 불가 |

추천 근거: 현 아키텍처(사용자별 SQLite, same-origin 카메라/WASM, 긴 Vision
호출)를 코드 변경 없이 만족하는 유일한 구성. Vercel은 실기기 staging 전용
(protection 재활성 + Vision 키 제거/캡 + 종료 시 STAGING_MODE 제거 전제).
다중 인스턴스가 필요해지는 시점에 Postgres 전환(모든 테이블 user_id,
unique 재정의, revision guard 재검증)을 별도 Phase로.

## 2. 목표 구조 (incremental, 재작성 아님)

```text
client/            React UI (훅/섹션 분리, Evaluation lazy)
shared/            순수 도메인 (현 server/src/shared 이동)
  scoring/ capture/ skin/ vision/ advisor/ evaluation/ contracts(zod)
server/
  actions/         transport 어댑터 (계약 검증만)
  services/        checks / experiments / vision / preference
  persistence/     snapshot 스키마, migration 러너, DB 어댑터(Bun/Node 공통 계약)
standalone/        런타임 어댑터 (HTTP, auth, headers, build, shims 축소)
tests/             unit / integration(액션) / contract(HTTP) / browser smoke
```

- 계약 소유권: zod 스키마와 snapshot 버전 스키마를 `shared/contracts`에
  단일화. fields shim은 스키마에서 생성하거나 동기화 테스트로 강제.
- 오류: 코드 enum + 구조화 응답 + 요청 ID. 내부 원문 비노출(SEC-08/ARCH-09).
- 인증: Supabase JWT 단일 경로. 모드 상호배타(SEC-02), staging은 명시
  플래그+게이트, production 거부. refresh/logout/계정삭제(SEC-07).
- DB: 사용자별 SQLite 파일 유지(격리 강점). 캐시 LRU+close, migration
  checksum+baseline marking(RT-01), schema↔SQL 대조(ARCH-08).
- Vision: measurementId 필수+claim, 일일/전역 캡, 총시간 예산(SEC-05/RT-03).
- 카메라/모델: 패자 스트림 정리, 추론 generation 토큰, 진단 hot-path 제거,
  CDN fallback과 CSP 정합(CAM-01~04).
- 점수: 결측 처리·reliability 가중·parity 단일화 후 실측 calibration.
  가중치 확정은 empirical 데이터 이후(SCORE-01~03,09,10).
- 관측성: healthz에 DB/migration self-check, 감사 이벤트 로그(개인정보 제외),
  백업 오프사이트+복원 리허설(RT-04,07).

## 3. 유지할 것

순수 도메인 모듈, revision guard+batch 원자성, 멱등성, fail-closed owner,
동의 기반 Vision, evaluation 격리, preference/optimization 미적용 원칙,
experimental 표기, hard/soft gate 분리, 사진 보관 재시도.
