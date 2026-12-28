# Hybrid Face Scoring Engine (neujoh-3.0.0)

이 문서는 과거 채점 계약의 기록이다. 현재 경로는 [PRODUCTION.md](PRODUCTION.md) 참조.

상태 구분: **IMPLEMENTED** / **AUTOMATED_TEST_PASS** (49/49) /
**EMPIRICALLY_VALIDATED 아님** — 실제 이미지 반복 측정, calibration,
점수 분포는 미검증이다. 느좋력은 주관적 시각 인상·컨디션에 관한
엔터테인먼트 지표이며 객관적 외모 등급이나 호감 확률이 아니다.

## 구조

```
Geometry G (목표 25%) ─┐
Appearance V (목표 45%) ├─ generalized mean(p=0.5) + bonus → calibration(identity) → 0–100
Condition C (목표 30%) ─┘   (기준선 확보 시에만 C 포함)
```

- 기준선 전환: `t=clip((effectiveDays−4)/10,0,1)`,
  `b=smoothstep(t)·baselineQuality`, `w_C=0.30·b`,
  `w_G=(1−w_C)·25/70`, `w_V=(1−w_C)·45/70`.
  5일 미만이면 `w_C=0`, provisional, 사유 `baseline_insufficient`.
  coverage 부족으로 C가 없으면 `coverage_insufficient`로 구분한다.
- 융합: `R=(Σ w_i·X_i^p)^(1/p)`, p=0.5 초기 실험값
  (0.3/0.5/0.7/1.0 비교는 ablation·테스트로 제공). p<1이라 낮은
  영역이 점수를 더 누른다. 가중치 0인 unavailable은 제외하되,
  G/V coverage 부족 시 재정규화로 정상 점수를 만들지 않고 retake다.
- 보너스: `Bonus=3·b·h(G)·h(V)·h(C)`, `h(x)=clip((x−85)/15,0,1)`.
- Calibration: 실측 데이터가 없어 identity. 단조성을 테스트로 고정.
  검증 후 empirical quantile / piecewise / isotonic 비교 예정.
- 100점 도달성: G=V=C=100, b=1이면 R=100, Bonus=3 → clamp 100.
  두 영역 100 + 한 영역 80이면 97 미만, 95/95/95도 100 미만
  (테스트 고정). 목표 분포(중앙값 70–75, 90+ 5–10%, 97+ ~1%)는
  제품 목표이며 실측 분포가 아니다. 백분위로 표시하지 않는다.
- Legacy: neujoh-2.0.0(A/C, alpha≤0.4) 점수를 매 측정마다 함께
  계산·저장해 비교·rollback 경로로 보존한다. 모드 플래그
  `CONFIG.hybrid.mode = "hybrid-experimental"`.

## 컴포넌트

### Geometry G
| 지표 | 가중치 | mapping |
|---|---|---|
| 얼굴 좌우 균형 (반사 오차) | 0.40 | increasing (로지스틱 CDF 근사 × p^0.45) |
| 턱선·윤곽 선명도 (gradient) | 0.35 | increasing |
| 표정 자연스러움 (적정구간 이탈) | 0.25 | optimal_range |

고정 구조(대칭)와 당일 변화(윤곽·표정)가 섞여 있다. 대칭은
yaw에 민감해 reliability를 pose²로 낮춘다. 특정 얼굴형을
우월 기준으로 삼는 항은 없다.

### Appearance V
| 지표 | 가중치 | 비고 |
|---|---|---|
| 피부 톤 균일도 | 0.30 | CIELAB robust dispersion |
| 눈가 생기 | 0.27 | EAR − 눈밑 명도차 보정 |
| 피부 텍스처 | 0.18 | 정규화 좌표 Laplacian robust median |
| 국소 색상 균일도 | 0.15 | 볼 ROI 4분면 median dispersion |
| 광택 적정도 | 0.10 | 적정구간 이탈의 음수 |

텍스처는 ROI를 정규화 좌표계에서 고정 간격으로 샘플링해 해상도
의존을 줄이지만, 카메라 선명도·압축 노이즈와 실제 피부결을
완전히 분리하지 못한다. reliability 상한 0.85, sharpScore 연동.
피부 질환·피로·부종 진단으로 표현하지 않는다.

### Condition C
붓기 0.36 / 피부 0.32 / 피로 0.32. Dual baseline(adaptive 14일 +
anchor 초기 30일 창), `mu=median`, `sigma=max(1.4826·MAD, noiseFloor)`,
`z=clip(direction·(x−mu)/sigma,−3,3)`, anchor 있으면
`z=0.7·z_adaptive+0.3·z_anchor`, `s(z)=100·sigmoid(0.8z+ln3)`
(평소=75). noise-aware soft threshold delta는 실측 오차 모델이
없어 기본 0으로 유지한다(함수·테스트만 구현).

## Feature Registry

`server/src/shared/scoring.ts`의 `FEATURE_REGISTRY`가 중앙 정의다.
각 항목: id, category(geometry/appearance/condition), mapping
(increasing/decreasing/optimal_range/personal_deviation), weight
(카테고리 membership), validRange, noiseFloor, noiseDelta,
parameters, schemaVersion(feature-3.0.0). 클라이언트·서버 공유.
신규 feature: `skinTexture`, `symmetryError`, `expressionDeviation`.
기존 feature 정의·범위는 유지해 과거 기록과 기준선 호환.

Coverage: `Σ(w·valid)/Σw`, effective coverage `Σ(w·valid·r)/Σw`.
카테고리·컴포넌트 모두 coverage ≥0.6 그리고 effective ≥0.3일 때만
available. 중복 반영 총 유효 가중치는 `duplicateWeightReport()`로
분석하며 최대 0.25 이하를 테스트로 고정(eyeOpenness는 붓기·피로·
눈가 생기에 걸쳐 있으나 상한 적용).

## 설명 가능성

- 카테고리 하락 기여도(Loss 기반, 합=1)
- 3개 컴포넌트 Shapley attribution (기준 75 대비, 정확 계산,
  합 = raw+bonus−75를 테스트로 고정)
- Counterfactual category impact (카테고리를 75로 교체 시 변화)
- 설명 문구는 측정값 기반이며 수면·식습관·질환을 단정하지 않는다.

## Landmark 모델 결정 (Phase 2.1)

MediaPipe Face Mesh(478점, refineLandmarks) 유지, Tasks Vision
Face Landmarker(blendshape·transformation matrix) 전환 **보류**.

이유: 이 환경에서 모바일 Safari/Chrome 호환성, 추론 시간, 메모리,
blendshape 정확도를 실측할 수 없다. 검증 안 된 모델 교체는 동작
중인 경로를 깨뜨릴 수 있고, 현재 표정 proxy(미소 입꼬리 상승,
눈썹 거리, 턱 개구, 시선 편차, EAR)로 optimal-range penalty와
reliability 조정(강한 미소 시 eyeOpenness 신뢰도 하향)은 구현됐다.
전환 조건: 실기기에서 (1) 랜드마크 안정성, (2) blendshape 표정
정확도, (3) 로딩·추론 시간, (4) Safari 호환을 측정해 이득 확인.

## Vision Encoder 조사 (Phase 2.5) — 미채택

| 후보 | 학습 목적 | 라이선스(가중치) | 크기 | 판단 |
|---|---|---|---|---|
| MobileNetV3 | ImageNet 분류 | Apache-2.0 (일반적) | ~5–20MB | 분류 임베딩, 인상 scoring head 없음 |
| MobileCLIP | 이미지-텍스트 대조 | Apple ML Research Model License — 연구 전용, 상업·제품 사용 금지 (확인: huggingface.co/apple/MobileCLIP-B-LT-OpenCLIP LICENSE) | S0 11.4M params | 라이선스로 제품 채택 불가 |
| OpenCLIP 계열 | 이미지-텍스트 대조 | MIT 가중치 다수 | 수십 MB | head 없음, 편향 검증 필요 |
| DINOv2 ViT-S/14 | 자기지도 시각 특징 (LVD-142M) | Apache-2.0 (github.com/facebookresearch/dinov2) | 21M params, 임베딩 384 | 후보 중 유일하게 라이선스 적합하나 ONNX Web 변환·모바일 지연 미실측, 서구 편향 명시됨 |
| 미적 평가 모델(NIMA 등) | 사진 미학 점수 | 모델별 상이, 데이터셋 편향 | 다양 | 얼굴 인상·개인 컨디션과 목적 불일치 |

결론: 검증된 scoring head가 없고, 사전학습 임베딩을 외모 점수로
해석할 수 없으며, preference 데이터도 아직 없어 **프로덕션에
추가하지 않는다**. preference 쌍이 충분히 쌓이면 DINOv2 임베딩을
experimental feature extractor로 ablation 비교하는 것이 다음 단계다.
임베딩은 서버에 저장하지 않는 원칙을 유지한다.

## Preference Learning (Phase 5)

- 수집: 최근 사진 2장 비교(A/B/비슷함/건너뛰기), 기기 내 비교,
  명시적 동의 시 파생 feature 쌍 + 선택만 서버 저장.
- 모델: Bradley–Terry `u(x)=wᵀx+b`, prior(heuristic 방향) L2
  정규화, tie 제외, 결정론적 경사하강. 20쌍 미만이면 학습 안 함.
- 개인화: beta 후보를 계산하되 held-out 검증 전에는 **점수에
  적용하지 않는다** (`applied=false`). in-sample 정확도는 검증
  성능이 아니다. 동일 사용자 비교로 사람 간 순위를 학습하지 않는다.
- 삭제: preference 전용 삭제 + 전체 초기화 시 함께 삭제.

## 버전

algorithm `neujoh-3.0.0` / feature schema `feature-3.0.0` /
calibration `calib-experimental-3` / model
`mediapipe-face-mesh-0.4.1633559619` / config `config-3.0.0` +
config hash를 snapshot에 보존. 과거 점수는 당시 결과로 보존하고,
재계산값(legacy 비교)은 별도 필드로 구분한다.

## 상태 구분 (Definition of Done)

| 항목 | 상태 |
|---|---|
| Hybrid G/V/C 엔진, registry, 비선형 mapping, generalized mean | IMPLEMENTED + AUTOMATED_TEST_PASS |
| Legacy 비교·rollback, ablation | IMPLEMENTED + AUTOMATED_TEST_PASS |
| 서버 canonical 재계산, 원자적 저장, idempotency | IMPLEMENTED + sandbox 통합 확인 |
| 접근 제어 (verified owner 전용 fail-closed) | IMPLEMENTED; viewer 없는 호출 거부 실측, non-owner·공유 환경 실측은 BLOCKED |
| 플랫폼 DB 격리 계약 | BLOCKED (확인 수단 없음, 공개 배포 gate) |
| Snapshot 재현, config hash | IMPLEMENTED + AUTOMATED_TEST_PASS |
| 이미지 검증 harness | IMPLEMENTED (실측 미실행) |
| 실제 이미지 반복 측정·calibration·점수 분포 | NOT_IMPLEMENTED (데이터 없음) — EMPIRICALLY_VALIDATED 아님 |
| Face Landmarker 전환 | NOT_IMPLEMENTED (실기기 검증 후 결정) |
| Vision encoder | NOT_IMPLEMENTED (미채택, 근거 위 표) |
| Preference 수집·BT 학습 | IMPLEMENTED (점수 미적용) |
| 개인화 적용 | NOT_IMPLEMENTED (held-out 검증 전) |
| 모바일 성능 p95 | NOT_IMPLEMENTED (실기기 미측정) |
