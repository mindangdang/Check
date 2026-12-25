# Release Checklist — G1~G5

기존 [RELEASE-GATES.md](RELEASE-GATES.md)의 Gate A/B/C를 G1~G5로
재편한 체크리스트다. A→G1, B→G2, C→G4에 대응하고, 학습형 엔진
활성화(G3)와 운영 지속(G5)을 분리했다. RELEASE-GATES.md의 세부
항목(SEC/RT/CAM/TEST ID)은 그 문서가 원본이며 여기서 중복하지 않는다.

원칙: 증거(실행 결과/실기기 기록) 없이 체크하지 않는다.
미검증은 `NOT_VERIFIED`로 남긴다. 병합·배포는 소유자 승인 후에만 한다.

## 현재 상태 (2026-12-26)

| 게이트 | 상태 | 근거 |
|---|---|---|
| G1 Staging 실기기 | **미통과** | 실기기 전 항목 NOT_VERIFIED |
| G2 Closed Beta | **미통과** | 코드·테스트 일부 완료, 실배포 NOT_VERIFIED |
| G3 학습형 엔진 활성화 | **미통과** | 구현 완료, 학습 데이터 없음 (`TRAINING_DATA_REQUIRED`) |
| G4 Production | **미통과** | G1~G3 선행 |
| G5 운영 지속 | **미시작** | 배포 전 |

## G1 — Staging (실기기 테스트) = 기존 Gate A

- [ ] staging 무인증 공개 접근 없음 (토큰 게이트 또는 protection)
- [ ] iPhone Safari: 카메라 권한→촬영→모델→결과
- [ ] iPhone Chrome: 동일
- [ ] KakaoTalk 인앱: 카메라 또는 촬영→결과, 실패 시 오류 분류 확인
- [ ] Android Chrome: 동일
- [ ] 사진 입력(HEIC 포함)→결과, 모델 실패 시 같은 사진 재시도
- [ ] 기록 비영속/공유 staging 한계가 UI에 표시됨

절차: [OWNER-SETUP.md](OWNER-SETUP.md) §8, [VERCEL-STAGING.md](VERCEL-STAGING.md).

## G2 — Closed Beta (Railway + Supabase) = 기존 Gate B

- [ ] 인증 모드 상호배타, Origin, 요청 상한, Vision 캡, JWT 견고성
      (코드+회귀 테스트 완료. 실배포 검증 NOT_VERIFIED)
- [ ] Supabase Auth 왕복(매직링크→JWT→기록 저장/조회), 사용자 격리 실측
- [ ] 기존 기록 이전 실측 (백업본 확보 후)
- [ ] frozen Docker 빌드, `/data` 볼륨 마운트 확인, 백업→복원 리허설
      (스크립트+테스트 완료. 실제 Docker/Railway NOT_VERIFIED)
- [ ] 가입 allowlist 확정, Vision 캡, 제공자 비용 알림 설정
- [x] healthz/readyz 분리, readiness가 env·DB·migration 이상 반영

절차: [OWNER-SETUP.md](OWNER-SETUP.md) §8~§9, [DEPLOYMENT.md](DEPLOYMENT.md).

## G3 — 학습형 엔진 활성화 (신규)

기본 엔진은 legacy다. 아래를 전부 통과하고 소유자가 승인하기 전에는
학습형 모델을 활성화하지 않는다. 구조는 [LEARNED-ENGINE.md](LEARNED-ENGINE.md),
수치는 [BENCHMARK-REPORT.md](BENCHMARK-REPORT.md) 기준.

- [ ] 학습 사진 사용 권한 근거 확보·기록 (`usagePermission` 전수)
- [ ] subjectGroupId split으로 held-out pairwise accuracy 실측
      (train 지표만으로 통과 금지)
- [ ] calibration 분리 set fit, 점수 분포 목표 대조
- [ ] shortcut 점검: 배경/조명/화질 변화에 점수 안정성
- [ ] 피부톤·메이크업·성별 구간 편향 점검
- [ ] encoder 라이선스/상업 이용 공식 확인, revision·checksum 고정
- [ ] 추론 경로 결정·구현 (브라우저 ONNX vs CPU 서버 —
      [PRODUCTION.md](PRODUCTION.md) §2. 현재는 embedding 입력 전제,
      일반 사용자 여정 미연결)
- [ ] 전역 모델 배포 구조 (현재 활성 모델은 관리자 DB에만 있음)
- [ ] rollback(legacy 복귀) 리허설

## G4 — Production = 기존 Gate C

- [ ] G1·G2 전 항목 + 실기기 매트릭스 재확인 (G3는 학습형 활성화 시)
- [ ] 실측 calibration 보고: 반복 SD, 민감도, 공정성, 분포 —
      가중치 확정은 소유자 승인
- [ ] 계정 삭제·데이터 export 범위 확정, 개인정보/보존 정책 문서
- [ ] 오류 코드·감사 로그·모니터링/알림
- [ ] 브라우저 E2E 스모크 CI, build:vercel/Docker CI
- [ ] 롤백 절차 문서화·리허설 (migration forward-only 한계 포함)
- [ ] 소유자 명시 승인 후 배포. 자동 병합/배포 금지

## G5 — 운영 지속 (배포 후 상시, 신규)

- [ ] 백업 오프사이트 보관 + 정기 복원 리허설 (주기 소유자 확정)
- [ ] Vision 사용량·비용 알림 수신 확인, 캡 카운터 재시작 초기화 인지
- [ ] `/readyz` 모니터링과 장애 시 legacy/비활성 fallback 확인
- [ ] analytics 도입 시 개인정보 검토 선행
      ([PRODUCTION.md](PRODUCTION.md) §5 — 현재 analytics 없음)
- [ ] 모델 재학습/교체 시 G3 재통과, 교체 이력과 checksum 보관
- [ ] staging 변수·토큰 회수, allowlist 주기 점검
