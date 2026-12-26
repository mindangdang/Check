# Scoring VNext & VLM Integration — 감사/설계

기준 main `7678c5f` (PR #18 병합 이후).

## 실행 경로 감사 분류

| 경로 | 분류 | 비고 |
|---|---|---|
| Capture → MediaPipe extract (roll/pose/reliability) | KEEP | `client/src/face/extract.ts` 재사용 |
| Feature → Local Score (neujoh-4.0.0) | KEEP (Canonical) | 검증 전 VNext로 교체 금지 |
| SigLIP2 → Learned Score → Canonical | KEEP | Activation Gate 유지, 미활성 |
| Vision → Advisor/TOP3 | CONSOLIDATE | `analyzeContent` 통합 VLM 1회로 수렴 |
| Viral 숨은 느좋력 + TOP3 | CONSOLIDATE | 동일 통합 분석 결과 재사용 |
| 규칙 기반 Advisor | KEEP (Fallback/후보) | VLM 실패 시 |
| 셀카 예측 (규칙 기반) | KEEP | VLM 미사용 |
| Legacy visual mapping | MIGRATION_ONLY | 비교용, 신규 노출 금지 |
| Metric Registry VNext | MODIFY (신규 SoT) | `server/src/shared/scoringVNext.ts` |

AI 라우팅: 기본 채점 VLM 0회. 심화(숨은 느좋력/TOP3) 명시 요청+동의 시
통합 VLM 1회, 사진해시+모델+프롬프트/스키마+추구미+metricContext 캐시.
VLM은 총점/Category/Metric/Calibration을 변경하지 않는다.

## 점수 60~80 집중 원인 (합성 계측, 실사용자 분포 아님)

합성 z~N(0,0.79) 2,000건, 기존 `featureScoreFromZ`(a=0.8, b=ln3):

- z=0 → 75점 (중심이 75로 고정)
- Metric 점수: 평균 72.9, SD 11.8, 60~80 비중 53.7%
- 8개 평균화 후: 평균 72.9, **SD 4.1, 60~80 비중 97.0%** ← 평균화에 의한 분산 감소가 주원인
- Calibration identity라 분산을 되돌리지 않음
- VNext piecewise calibration 적용 시 SD 5.6, 60~80 비중 90.9% (실험값)

결론: 보수적 sigmoid 중심(75) + 다항목 평균화 + identity calibration.
랜덤/강제 균등분포 없이, 실데이터 Calibration Set 확보 후 empirical
monotonic calibration으로 교체해야 한다. 현재 VNext calibration은
experimental이며 Production Canonical에 적용하지 않는다.

## VNext 계약

- 5 Category(25/15/25/15/20) × 15 Metric, 가중치 합 1.0 (테스트 고정)
- 미검증 Metric은 experimental/unavailable, 임의 점수 생성 금지, missing은
  0/70 대체 없이 제외 + coverage/partial 표시
- 모드: `production`(기본)은 available Metric만 점수화, experimental은
  `shadow` 명시 시에만 허용, unavailable은 항상 금지. 현재 available만으로는
  hair/styling/vibe가 비어 production 총점은 항상 null이다 (활성화 게이트)
- 집계 수학: q_i = w_i × (0.5+0.5·reliability_i), D_k = 카테고리 내 q 합,
  categoryScore_k = Σq_i·s_i/D_k, alpha_i = W_k·q_i/D_k
  (`effectiveWeight`는 alpha의 하위호환 별칭). 전 카테고리 유효 시
  Σα = 1, rawContribution_i = alpha_i·(s_i − 70),
  ΣrawContribution = rawScore − 70 (`contribution`은 rawContribution 별칭)
- Coverage 정책: 전체 ≥ 0.80, 전 카테고리 유효, 카테고리 coverage ≥ 0.50을
  모두 만족해야 총점 산출. 미달 시 partial + raw/calibrated null,
  카테고리 점수/coverage와 alpha/rawContribution은 반환
- Calibration 기여도: finalContribution = rawContribution × scale,
  scale = (calibrated − calibrate(70)) / (raw − 70) ≥ 0 (단조 calibration이라
  부호 유지), Σfinal = calibrated − calibrate(70). raw = 70이면 분모 0이라
  scale = 1로 고정. 총점 null이면 finalContribution도 null
- `feature_definition`은 eyeVitality(EAR 기하 측정) 기반이라 source=geometry
  (experimental 유지)
- 설명은 결정론적 템플릿, 정량 측정과 학습형 추정 구분
- Semantic feature = cosine 차분, 검증 없이 0~100 변환 금지
- Roll 정규화 canonical 좌표 헬퍼 + ±20° 불변성 테스트

## 학습/캘리브레이션 (Part D/E, `training/vnext_training.py`)

기존 `clip_pipeline.py`의 subjectGroup 4-split(train/val/calibration/test),
head, calibration, semantic primitive를 재사용한다. 기본 채점 VLM 0회,
학습형 출력은 검증 전까지 Canonical을 대체하지 않는다.

### Semantic Bank artifact (`semantic-bank-v2`)

- 개념 10종: neat_grooming, styled_hair, clear_skin_appearance,
  outfit_coordination, posture_confidence, expression_warmth,
  photo_lighting_quality, background_cleanliness, color_harmony,
  makeup_grooming. 각 개념 prompt ensemble positive 3 + negative 3
  (`semantic-prompts-v2`; 문구 변경 시 버전 올리고 재생성).
  lighting/background는 점수 shortcut이 아니라 품질/신뢰도 신호 전용.
- prototype = L2(mean(L2 prompt embedding)), direction = L2(pos−neg),
  runtime feature = cos(image,pos) − cos(image,neg) (0~100 변환 금지).
  표준화 mean/std는 train split에서만 추정해 artifact normalization에 둔다.
- artifact 필드: schemaVersion/promptVersion, encoder{encoderId, modelId,
  encoderRevision, onnxSource/Revision, textModelId, textRevision,
  textFile}, embeddingDim, normalization 규약, 개념별 prompts/prototype/
  direction, textEmbeddingsFingerprint, canonical JSON SHA-256 checksum.
- 생성: `vnext_training.py semantic-bank --generate`(SigLIP2 text tower)
  또는 `--text-embeddings F`. 기존 `clip_pipeline.py semantic-bank`도
  같은 artifact를 쓴다. text embedding 없으면 NOT_COMPUTED (지어내지 않음).
- Runtime 로딩 검증(`SemanticBankRuntime`): schema/prompt version,
  개념·prompt 일치, encoder/text revision·dim 계약 일치, prototype
  unit-norm, direction 정합, checksum을 fail-closed 검증한 뒤
  dot product 행렬로 feature를 계산한다.
- 실측(생성 검증만, 품질 아님): SigLIP2 text tower로 생성 성공,
  pos–neg prototype cosine 0.92~0.97로 높아 feature 차분이 작다 →
  train 표준화 없이는 신호가 묻힌다. 실사진 분리도는 NOT_VERIFIED.

### Lightweight multi-task head (`multitask-head-v1`)

- 대상 task 기본값: Metric Registry 중 semantic/learned source 9종
  (feature_definition, hair_*, color_harmony, makeup_grooming,
  aesthetic_coherence, visual_signature, overall_impression).
  geometry/image_statistics metric은 정량 측정이라 학습 대상이 아니다.
- label 형식: sample `taskLabels: {task: 0..100 | null}` (null=결측 mask).
- 후보: linear(ridge λ 후보를 val MAE로 선택) / MLP(shared trunk
  hidden 32, masked MSE, val early-stop). 입력 표준화는 train split만.
- train label이 최소치(기본 8) 미만인 task는 NOT_TRAINED로 표시하고
  예측을 만들지 않는다. split별 task MAE/RMSE/n과 checksum을 artifact에
  기록한다. calibration/test label은 학습에 쓰지 않는다.

### Calibration pipeline (`calibration-pipeline-v1`)

- 후보 3종: logistic(기존 grid 탐색 공유, temperature 범위는 raw score
  스케일에 적응) / piecewise(quantile knot + 단조화) / isotonic(PAVA).
  전부 단조, 출력 0..100 clamp.
- Leakage 방지: calibration split anchor만 사용하고, 그 안에서
  subjectGroup fit/select 분리로 후보를 고른 뒤 전체 calibration
  anchor로 refit한다. 다른 split anchor는 제외 건수만 보고하고
  test anchor는 fit/select에 쓰지 않는다. calibration 그룹이 1개뿐이면
  선택 검증 불가로 표시(`NOT_VERIFIED_SINGLE_GROUP`)하고 logistic 고정.
- anchor 부족 시 다른 split으로 메우지 않고
  `INSUFFICIENT_CALIBRATION_ANCHORS`로 중단한다.

### Ablation A–E (`ablation-ae-v1`)

| 구성 | 정의 |
|---|---|
| A | prototype (train split) [= 기존 F0] |
| B | linear head on embedding [= F1] |
| C | MLP head on embedding [= F2] |
| D | linear + 표준화 semantic feature [= F3] |
| E | multi-task head (+semantic) + calibration 후보 pipeline |

같은 split으로 학습 train / 선택 val / calibration / 평가 test.
실데이터(`--data`/`--embeddings`)가 없으면 A–E 전부 NOT_VERIFIED
보고서를 쓰고, 합성 데이터 실행도 `qualityStatus: NOT_VERIFIED`로
기록한다. 합성 수치로 실성능을 주장하지 않는다.

```bash
training/.venv/bin/python training/vnext_training.py smoke
training/.venv/bin/python training/vnext_training.py semantic-bank --generate --out training/data/semantic-bank.json
training/.venv/bin/python training/vnext_training.py multitask --data dataset.json --embeddings embeddings.json --semantic-bank training/data/semantic-bank.json --kind mlp --out head.json
training/.venv/bin/python training/vnext_training.py calibrate --data dataset.json --scores scores.json --out calibration.json
training/.venv/bin/python training/vnext_training.py ablation --data dataset.json --embeddings embeddings.json --semantic-bank training/data/semantic-bank.json --out ablation.json
# train.py --vnext smoke 형태로도 위임 가능
```

합성 smoke 결과(실성능 아님): bank 검증/tamper 탐지, multi-task
linear·MLP 9 task 학습, calibration 후보 선택(piecewise 선택,
fit/select 그룹 분리 확인), ablation A–E 전부 COMPLETED,
qualityStatus NOT_VERIFIED.

## NOT_VERIFIED

실사용자 점수 분포, Category/Metric 실라벨 품질, Semantic Bank 실성능,
multi-task head 실라벨 품질, calibration 실데이터 적합도,
ablation A–E 실데이터 비교, VLM 실응답 품질(키 없음), 실기기,
원근 보정 실사진 검증.
학습형 모델 Production Activation은 Owner 승인 + 품질 검증 전까지 차단.
