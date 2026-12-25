# Developer Evaluation 환경

상태: **실험 환경 구현 완료, 실측 검증 미완료**. 실제 이미지·선호도
데이터가 아직 없어 측정 안정성·선호도 타당성·calibration은 검증되지
않았다. Synthetic 데이터 테스트 통과를 실측 검증으로 주장하지 않는다.
검증 결과가 나오기 전까지 현재 Hybrid configuration(neujoh-3.0.0,
G 25 / V 45 / C 30, generalized mean p=0.5 등)이 기본값이며,
실험 parameter는 프로덕션에 적용되지 않는다.

## 구조

- UI: 앱 하단 "개발자 평가 모드 (Evaluation)" 카드
  (`client/src/Evaluation.tsx`). 기존 일회성 validation harness를
  대체·확장했다.
- 분석 엔진: `server/src/shared/evaluation.ts` (순수 함수, 클라이언트
  대시보드와 서버 export가 공유). 재계산은 공유 스코어링 모듈의
  `ScoringParams` 주입과 저장된 기준선 snapshot
  (`ScoreInput.baselineOverride`)을 사용하므로, 모든 비교가 동일
  입력·동일 기준선을 쓴다.
- 저장: migration 0005의 `experiment_measurements`,
  `experiment_pairs`, `experiment_configs`. 일일 대표 기록
  (`checks`)·anchor·`baseline_state`와 분리되어 있으며 실험 저장은
  기준선 revision을 증가시키지 않는다.
- 원본 사진은 기기 안에서만 분석하고 서버에는 파생 feature·품질·
  촬영 공변량(latency, 메모리, pose, 얼굴 너비 비율, 그림자 차이)만
  보낸다. 서버는 canonical score와 legacy score를 재계산해 저장한다.
  촬영 시각은 파일 수정 시각을 사용하므로 날짜 비교 실험은 그 전제를
  따른다.

## 실험 유형

| 유형 | 용도 |
|---|---|
| `same_image_repeat` | 동일 이미지 반복 분석 → 결정론 확인 |
| `same_environment_repeat` | 동일 환경 반복 촬영 → 측정 노이즈·noise floor 후보 |
| `lighting_variation` | 조명 변화 민감도 (조건 라벨/값 기록) |
| `distance_variation` | 촬영 거리 변화 민감도 |
| `pose_variation` | 자세 변화 민감도 |
| `expression_variation` | 표정 변화 민감도 |
| `cross_date_comparison` | 서로 다른 날짜 사진 비교 |
| `pairwise_preference` | 두 사진 중 선호 선택 (동의 필수) |

각 측정에 `sessionId`, `experimentType`, `measurementId`가 부여된다.
품질 게이트 실패(retake) 측정도 실험 기록으로 저장할 수 있다
(retake rate·실패 조건 분석용). 일반 기록 저장은 기존처럼 거부한다.

## Measurement Analysis 정의

- feature별 mean/median/SD/MAD, missing rate, reliability 분포
  (mean/median/p10/p90/min/max + 히스토그램).
- within-session variance: 세션 내 분산을 자유도로 가중한 pooled
  variance. between-session variance: 세션 평균 분산에서
  within/n̄를 뺀 조정값(음수면 0).
- noise floor 후보: `same_environment_repeat` 세션들의 pooled
  within-session SD. robust 후보는 1.4826 × pooled MAD. 현재
  registry noiseFloor와의 비율을 함께 표시한다. 후보일 뿐이며
  자동 적용하지 않는다.
- 일일 변화 비교: 일일 기록의 연속일 feature 차이 SD / √2
  (없으면 between-session SD)와 within-session SD를 비교해
  측정 오차가 일일 변화보다 큰 feature를 표시한다.
- 점수 민감도: feature를 noise floor 단위만큼 흔들었을 때 최종
  점수 변화(동일 입력·기준선 재계산).
- feature correlation matrix(Pearson)와 |r| ≥ 0.7 쌍.
- 조건 민감도: 조건 라벨별 점수 평균/SD, 첫 조건 대비 차이,
  retake rate. 촬영 공변량(roll/yaw/pitch, 얼굴 너비 비율, 그림자
  차이, conditionValue)과 점수의 상관.
- calibration: 10점 구간 histogram, median, p10–p99 quantiles,
  90+/97+ 빈도, 0점·100점 포화 빈도. 실험 측정과 일일 기록을
  분리해 표시한다.
- 운영 지표: latency p50/p95, 메모리 평균/최대(Chrome
  `performance.memory` 지원 시에만), retake rate, feature coverage.

## Algorithm Comparison

preset 20종(Legacy, arithmetic mean, p=0.3/0.7, 보너스 없음,
noise floor ×0.5/×2, mapping slope/center, adaptive/anchor 비율,
coverage threshold, G/V/C 가중치, visual exponent, optimal
tolerance)과 feature별 ablation, 사용자 parameter를 동일 입력·동일
기준선 snapshot으로 재계산해 비교한다. 지표: 평균/SD/중앙값, 현재
대비 차이, 고득점·포화 비율, 선호도 정확도/log loss, 반복 노이즈
분산. 비교 대상은 최근 300건으로 제한되며 UI에 표시된다.

## Parameter Optimization

목적함수:

```
Loss = PreferenceLoss
     + lambda_noise * MeasurementNoiseLoss
     + lambda_reg * RegularizationLoss
```

- PreferenceLoss: pairwise 선택에 대한 binary cross entropy.
  점수 차이를 tau=5점 척도의 sigmoid로 선호 확률로 변환한다
  (평가용 임시 척도, 검증 전).
- MeasurementNoiseLoss: 동일 환경 반복 측정 점수 분산 / 25.
- RegularizationLoss: Σ((θ − θ0)/scale)² — 현재 parameter에서의
  이탈 페널티.
- 탐색: 결정론적 coordinate descent, parameter 경계 안에서만.
  feature weight multiplier 포함.
- 데이터 게이트: usable preference 쌍 ≥20, 동일 환경 반복 측정
  ≥10건·≥2세션, 유효 측정 ≥20건. 부족하면 실행하지 않고 이유를
  반환한다.
- 70/30 train/held-out 분리로 과적합을 드러낸다. 결과는
  `applied: false` 고정 — 후보를 실험 configuration으로 저장할 수
  있을 뿐 프로덕션 기본값은 바뀌지 않는다.

## Backend Verification 결과 (sandbox, 2026-12-24)

- 자동화 테스트 68/68 (`bun test tests/`; scoring self-test 6개와
  evaluation 테스트 13개 추가). Synthetic 데이터 기반이며 실측
  검증이 아니다.
- 격리: 실험 측정 2건 저장 후에도 일일 기록 0건,
  `baselineRevision` 0으로 불변 확인.
- idempotency: 같은 `measurementId` + 같은 payload 재전송 →
  `saved: 0, replayed: 1`; 다른 payload → `IDEMPOTENCY_CONFLICT`.
- 동시성(병렬 액션 호출):
  - 같은 `expectedBaselineRevision`으로 `saveCheck` 2건 병렬 →
    한 건만 성공(revision 1→2), 다른 한 건
    `BASELINE_REVISION_CONFLICT`. stale baseline 결과는 저장되지
    않는다.
  - 같은 `measurementId` + payload `saveCheck` 병렬 재전송 →
    한 건 쓰기(revision 2→3), 다른 한 건 idempotent replay로
    수렴.
  - 실험 측정 병렬 저장 4건(중복 1건 포함) → 고유 3건 저장,
    중복은 replay, 중복 행 없음.
  - 단, 병렬 호출이 런타임에서 직렬화됐을 가능성을 배제할 수
    없으므로, 원자성의 근거는 revision guard가 걸린 단일
    `db.batch` 구조와 위 결과의 조합이다.
- `saveCheck`는 `expectedBaselineRevision`을 생략해도 계산 전에
  읽은 revision을 guard로 사용한다(guard 없는 저장 경로 제거).
- pair 저장(동의 필수), configuration 저장/삭제, 세션 삭제,
  JSON/CSV export(분석 요약 포함) 확인.
- **접근 제어는 verified owner 전용 fail-closed로 전환했다**
  (2026-12-24 감사 high finding 반영). viewer 없는 호출과
  non-owner viewer는 모든 액션에서 `FORBIDDEN`으로 거부된다.
  단, 플랫폼 DB 격리와 non-owner·signed-out 공유 환경에서의
  거부는 실측 수단이 없어 여전히 미확인이며, 공개 배포는
  **BLOCKED** 상태다.

## 미검증 항목

- 실제 이미지 반복 촬영 점수 SD(목표 ≤3점), feature별 실측 오차,
  noise floor 후보의 타당성.
- 선호도 데이터 기반 ranking accuracy/log loss, 최적화 결과의
  held-out 성능.
- 점수 분포·calibration 목표(중앙값 70~75, 90+ 약 5~10%,
  97+ 약 1%) 달성 여부.
- 모바일 실기기 latency/메모리, MediaPipe CDN 실환경 동작.
- 플랫폼 DB 격리 계약 (공개 배포 BLOCKED).
