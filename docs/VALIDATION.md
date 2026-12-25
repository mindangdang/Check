# 검증 절차 (image-level validation)

상태: **실측 미완료**. 동의받은 실제 테스트 이미지가 없어 아래 절차는
실행되지 않았다. Synthetic feature test(`bun test tests/`, 92/92)
통과를 이미지 검증 결과로 주장하지 않는다.

## Developer Evaluation Mode (구현됨)

기존 일회성 harness는 앱 하단 "개발자 평가 모드 (Evaluation)"로
대체·확장됐다. 상세 정의와 통계·최적화·백엔드 검증 결과는
`docs/EVALUATION.md` 참조.

- 8개 실험 유형(동일 이미지 반복, 동일 환경 반복, 조명/거리/자세/
  표정 변화, 날짜 비교, pairwise preference), 각 측정에
  sessionId/experimentType/measurementId 부여.
- 실험 측정은 `experiment_measurements`에 저장되며 일일 대표 기록·
  개인 기준선과 격리된다. 원본 사진은 서버에 전송하지 않는다.
- 대시보드: 세션별 결과, feature 오차·noise floor 후보, 조건
  민감도, correlation matrix, calibration 분포, 선호도 일치율,
  Legacy/Hybrid·ablation·parameter 비교, JSON/CSV export.
- parameter 최적화는 데이터 게이트(preference 쌍 ≥20, 동일 환경
  반복 ≥10건·≥2세션, 유효 측정 ≥20건)를 통과해야 실행되며,
  결과는 프로덕션에 적용되지 않는다.

## 실행 방법

1. 동일 인물·동일 환경·동일 조명에서 5회 연속 촬영 →
   `same_environment_repeat` 세션으로 점수 표준편차 ≤3 확인.
   feature별 noise floor 후보를 실측 기반으로 검토한다(자동 적용
   없음).
2. 동일 이미지 재업로드 3회 → `same_image_repeat`로 점수 완전
   일치(결정론) 확인.
3. 좌우 반전 이미지 → 점수 차이 ≤1점.
4. 허용 범위 내 자세(roll/yaw/pitch ±20°)·거리(얼굴 너비
   35–80%) 변화에서 촬영 허용률·점수 편차·feature coverage·
   기준선 반영 비율, gate 밖 retake 확인 (`pose_variation`,
   `distance_variation`). 상세 grid와 지표는 docs/CAPTURE.md.
5. 조명 밝기·방향 변화에서 피부·피로·텍스처 feature 편차와
   ROI reliability 감쇠 확인 (`lighting_variation`). 텍스처는
   카메라 선명도·압축 변화도 함께 측정.
6. 표정 변화(무표정/자연스러운 미소/강한 미소)에서 eyeOpenness·
   expression 간섭과 reliability 조정 확인
   (`expression_variation`).
7. 해상도·압축 변화에서 텍스처 feature 안정성 확인.
8. 다양한 피부색·얼굴형에서 측정 실패율과 체계적 편향 확인
   (동의받은 참여자 필요).
9. preference 쌍 20개 이상 수집 후 held-out pairwise accuracy로
   개인화·최적화 적용 여부 결정. 세션 단위 분리로 누수 방지.

## 백엔드 통합 검증 (sandbox에서 수행, 2026-12-24)

- 정상 저장(canonical 재계산, legacy 동시 산출, mismatch 플래그)
- idempotent replay(revision 불변), 같은 ID 다른 payload 충돌
- 알 수 없는 필드 거부(strict), preference 저장·모델·삭제
- CSV/JSON export, 전체 초기화 시 preference 함께 삭제
- migration 0004·0005 적용 후 기존 구조 보존
- 실험 격리: 실험 저장 후 일일 기록·baselineRevision 불변
- 동시성: 같은 revision 병렬 saveCheck는 한 건만 성공하고 다른
  건은 `BASELINE_REVISION_CONFLICT`; 동일 요청 병렬 재전송은
  replay로 수렴; 실험 병렬 저장 중복 행 없음
  (상세: `docs/EVALUATION.md`)

미검증: 실제 이미지 반복 측정, 400건 이상 실데이터 조회, 모바일
Safari/Chrome 실기기 성능(p95 목표: 분석 1.5초, canonical
200ms — 목표일 뿐 실측 아님), 플랫폼 DB 격리 계약(공개 배포
BLOCKED).
