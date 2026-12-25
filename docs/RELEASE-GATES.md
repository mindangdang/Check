# Release Gates

근거: [REPOSITORY-AUDIT.md](REPOSITORY-AUDIT.md). 미검증 항목을 PASS로
보고하지 않는다. 각 게이트는 증거(실행 결과/실기기 기록)로만 통과.

## Gate A — Staging (실기기 테스트)

- [ ] SEC-01: staging 무인증 공개 접근 없음(protection 또는 게이트)
- [ ] iPhone Safari: 카메라 권한→촬영→모델→결과
- [ ] iPhone Chrome: 동일
- [ ] KakaoTalk 인앱: 카메라 또는 카메라 앱 촬영→결과, 실패 시 오류 분류 확인
- [ ] Android Chrome: 동일
- [ ] 사진 입력(HEIC 포함) → 결과, 모델 실패 시 같은 사진 재시도
- [ ] 기록 비영속/공유 staging 한계가 UI에 표시됨

## Gate B — Closed Beta (Railway 단일 + Supabase)

- [ ] SEC-02/03/04/05/06: 인증 모드, Origin, 상한, Vision 캡, JWT 견고성
      (코드 구현+회귀 테스트 완료: body/rate limit, Vision 일일·전역 캡과
      중복 claim, allowlist. 실배포 검증은 NOT_VERIFIED)
- [ ] Supabase Auth 왕복(매직링크→JWT→기록 저장/조회), 사용자 격리 실측
- [ ] RT-01: 기존 기록 이전 실측(백업본 확보 후)
      (baseline marking+checksum 구현, fixture 테스트 완료. 실기록 이전은 NOT_VERIFIED)
- [ ] RT-05/07: frozen Docker 빌드, 볼륨 마운트 확인, 백업→복원 리허설
      (Dockerfile frozen/non-root/healthcheck, 백업·복원 스크립트+테스트 완료.
      실제 Docker 빌드·Railway 볼륨은 NOT_VERIFIED)
- [ ] CAM-02/03/04: 고아 스트림/stale 결과/hot-path 수정 + 회귀 테스트
- [ ] TEST-01/02/03: 액션 하네스, HTTP 계약, 동시성 테스트 CI 통과
- [ ] 가입 allowlist(OD-4), Vision 일일/전역 캡, 비용 알림
      (ALLOWED_USER_IDS와 캡 구현 완료. OD-4 정책 확정과 제공자 비용 알림은 미완)
- [x] healthz/readyz 분리, readiness가 env·DB·migration 이상을 반영(RT-04)

## Gate C — Production

- [ ] Gate B 전 항목 + 실기기 매트릭스 재확인
- [ ] SCORE-01/02/09/12 구조 정정, parity 동일성 테스트
- [ ] 실측 calibration 보고(PR-13): 반복 SD, 자세/거리/조명 민감도,
      피부톤·메이크업 공정성, 점수 분포 — 가중치 확정은 Owner 승인
- [ ] 계정 삭제·데이터 export 범위 확정(SEC-07), 개인정보/보존 정책 문서
- [ ] 오류 코드·감사 로그·모니터링/알림(SEC-08)
- [ ] 브라우저 E2E 스모크 CI(TEST-04), build:vercel/Docker CI(TEST-06)
- [ ] 롤백 절차(migration forward-only 한계 포함) 문서화·리허설
- [ ] 사용자 명시 승인 후 배포. 자동 병합/배포 금지

## 현재 상태 (baseline ff83545)

Gate A 미통과: SEC-01 공개 staging, 실기기 전 항목 NOT_VERIFIED.
Gate B/C 미통과: Supabase/Vision 실계정, Railway 배포, 실측 전부 NOT_VERIFIED.
