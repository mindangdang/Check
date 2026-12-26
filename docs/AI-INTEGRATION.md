# AI Integration — 학습형 채점 배선 + 장기기록 비교

상태 (2026-12-26): **코드 배선 완료, production 활성화 불가.**
실데이터 학습 artifact가 없어 `TRAINING_DATA_REQUIRED`이며, 학습형
점수는 artifact가 활성화되기 전까지 `model_unavailable + score:null`이다.
legacy 점수(neujoh-4.0.0)가 사용자-facing 기본값으로 그대로 유지된다.
합성 fixture 점수는 배관 검증용이며 품질 근거가 아니다.

## 1. 최종 아키텍처

```text
[일반 채점] VLM 호출 0회
클라이언트 (카메라/갤러리/네이티브 캡처)
  -> 로컬 legacy 분석 (기기 내, 즉시 표시)
  -> [채점 전송 동의 ON + INFERENCE_ENABLED] POST /api/inference/analyze
       standalone/app.ts: 인증·origin·allowlist, canonical 결과 저장
         (measurementId 멱등: 같은 payload replay / 다른 payload 409)
       standalone/inference.ts: 동의·이미지 검증, bounded queue
       training/inference_worker.py: 지속 프로세스, ONNX 1회 로딩
         head-crop-v1 -> encoder 전처리 -> embedding
         feature = [embedding, semantic?, local value+mask?]
         head (linear/mlp/prototype) -> calibration -> 0..100 | null
  -> 별도 "학습형 점수" 카드 (legacy 점수 대체 없음, stale 응답 폐기)

[장기기록 비교] 질문당 VLM 논리 호출 1회
기록 탭 LongTermSection
  -> registerLongTermPhoto (저장 동의 필수, 학습 동의 별도 기본 꺼짐)
  -> compareLongTerm (VLM 동의 필수)
       cache hit -> 저장 결과 replay (VLM 0회)
       동시 중복 -> single-flight로 1회만 호출
       strict zod schema + semantic validation 통과분만 저장·표시
  -> 핵심답변 -> 변화 TOP3 -> 개선 -> 촬영 조건 차이
```

원칙:

- **가짜 점수 금지.** encoder/artifact/head/calibration 불일치 시
  `model_unavailable, score:null`. legacy 복사·기본값으로 메우지 않는다.
- **동의 분리 (4목적).** 채점 전송 `scoring-transmission-v1` /
  사진 저장 `longterm-photo-storage-v1` / VLM 비교
  `longterm-vlm-comparison-v1` / 학습 사용 `training-use-v1`.
  어느 동의도 다른 목적을 커버하지 않는다.
- **일반 채점 사진 비저장.** analyze 이미지는 메모리에서만 처리되고
  canonical 저장에는 결과 JSON만 남는다(사진·embedding 없음).
  장기기록만 예외로, 저장 동의 하에 다운스케일 JPEG(긴 변 1024)와
  썸네일을 사용자별 DB에 보관한다. 삭제 시 파생 비교 결과도 삭제.
- **장기기록 격리.** 과거 사진은 `longterm_*` 테이블만 쓰며 일일
  통계·baseline·checks에 반영되지 않는다. 사용자별 DB 파일로 격리.
- **개인 baseline은 절대 점수를 바꾸지 않는다.** 설명용으로만 쓴다.

## 2. Encoder 계약 (단일 출처)

`training/encoder_contract.py` ↔ `server/src/shared/encoderContract.ts`
미러. 테스트가 양쪽 상수 일치를 검증한다.

| 항목 | CLIP (연구용) | SigLIP2 (production 후보) |
|---|---|---|
| encoderId | `clip-vit-b-32` | `siglip2-base-patch16-224` |
| modelId | `openai/clip-vit-base-patch32` | `google/siglip2-base-patch16-224` |
| revision | `3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268` | `75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2` |
| ONNX 출처 | `onnx-community/clip-vit-base-patch32-ONNX` @ `b318363e…` | `onnx-community/siglip2-base-patch16-224-ONNX` @ `dedd1e35…` |
| dim | 512 | 768 |
| 전처리 | `clip-official-224-v1` bicubic resize+center crop, CLIP mean/std | `siglip2-official-224-v1` bilinear 224 resize(크롭 없음), mean/std 0.5 |
| 라이선스 | 모델카드상 배포 사용 범위 밖 (RESEARCH_ONLY) | Apache-2.0 (모델카드) |
| production 후보 | 아니오 | 예 (단, 활성화는 품질 검증+Owner 승인 후) |

- crop: `head-crop-v1` (pad 좌우 0.55 / 상 0.45 / 하 0.85, 정사각형).
  pipeline과 worker가 동일 구현이며 golden parity 테스트가 있다.
- local feature 8종: 클라이언트 measured 키와 동일
  (`cheekWidthRatio, lowerFaceWidth, jawSharpness, eyeOpenness,
  rednessAreaRatio, blemishAreaRatio, skinTexture, glossDeviation`).
  feature 벡터는 `[embedding, semantic 표준화?, local 값+mask 16d?]`
  순서이며, 표준화 통계는 train split에서만 추정해 artifact에 넣는다.
- semantic feature 8종: text tower로 prompt embedding을 생성해
  artifact에 사전계산 bank로 넣는다(runtime text tower 불필요).
  주의: `photo_lighting_quality`, `background_cleanliness`는 배경·조명
  shortcut 학습 위험이 있어 활성화 전 ablation·편향 검토가 필수다.
- 라이선스 표기는 법률 자문이 아니다. Apache-2.0이어도 편향·공정성
  검증과 사용 제한 검토는 별도로 필요하다. 얼굴 인식·신원 확인 용도로
  쓰지 않는다.

### Provisioning

```bash
training/.venv/bin/python training/provision_encoder.py \
  --encoder siglip2-base-patch16-224            # vision+text+tokenizer
training/.venv/bin/python training/provision_encoder.py \
  --encoder siglip2-base-patch16-224 --vision-only   # Docker 이미지용
```

고정 revision에서 다운로드하고 SHA-256 manifest를 남긴다. 모델 파일은
git에 넣지 않는다(`training/models/` gitignore). 자체 ONNX export
(torch)는 수행하지 않았다 — onnx-community export를 고정 revision으로
사용한다. 자체 export가 필요해지면 별도 작업으로 검증할 것.

## 3. Canonical artifact (단일 형식)

`clip_pipeline.py` export가 유일한 runtime artifact다. manifest에
`encoderId/cropVersion/modelVersion/status/quantization/modelFile`,
`featureConfig.layout={semantic,local}`, canonical SHA-256 checksum을
포함한다. worker는 checksum·전처리·crop·dim·layout을 모두 검증하고
어긋나면 `model_unavailable`이다. prototype head는 embedding 단독
layout만 지원한다.

Training Studio 내부 TS artifact(registry)는 별개이며, Python 연결은
`exportTrainingDataset`(dataset/embeddings JSON) →
`clip_pipeline.py train` → `importCanonicalArtifact`(registry 등록) →
`/api/inference/activate`(runtime 배치) 순서다.

### 활성화 / rollback

- `GET /api/inference/health` (인증 필요): enabled/ready/scoringReady/reasons.
- `POST /api/inference/activate` (관리자): artifact를
  `DATA_DIR/model-artifact/active.json`에 원자 배치하고 worker reload.
  이전 artifact는 `previous.json`에 보관. `{"rollback": true}`로 복원
  또는 비활성화. status가 `QUALITY_VALIDATED` 미만이면 기본 거부
  (연구용은 `INFERENCE_ALLOW_UNVALIDATED_ARTIFACT=1` 명시 시에만).
- Docker 이미지는 빌드 시 vision tower만 provisioning하고
  `INFERENCE_ENABLED=1`, artifact 경로는 `/data` 볼륨을 가리킨다.
  artifact가 없으면 graceful하게 `model_unavailable`이다.

## 4. 장기기록

- 과거 사진 여러 장 등록, 날짜 정확일/연월/미상 구분, EXIF 날짜 제안
  (자동 확정 아님), 삭제·교체(revision guard), 교체·메타 수정 시
  파생 비교 삭제.
- 현재 사진은 등록 사진 선택 또는 추가·촬영(`capture="user"`).
- 질문은 정확히 세 가지:
  "나 요즘 왜 이렇게 늙어 보이지?" / "나 요즘 왜 이렇게 머리가 커보이지?" /
  "나 요즘 왜 이렇게 못생겼지?"
- 결과는 strict schema + semantic validation(질문 일치, TOP3 중복 금지,
  시술·다이어트·진단·비하·나이 추정 금지, 촬영조건 분리 필수)을
  통과해야 저장·표시된다. 검증 실패 결과는 캐시하지 않는다.
- cache key: schema/prompt 버전 + 질문 + 과거/현재 사진 SHA-256 +
  날짜 + 모델 버전. VLM 제공자 장애 시 bounded retry는 기존 Vision
  예산 정책을 따르며, 논리 호출은 질문당 1회다.
- 기록 그래프는 `<details>`로 접혀 있다.

## 5. 실측 (2026-12-26, 이 VM CPU, 합성 이미지)

| 항목 | 실측 | 비고 |
|---|---|---|
| SigLIP2 vision 파일 | 371,807,752 bytes | SHA-256 `c0573e3f…63bcad` |
| SigLIP2 text 파일 | 1,129,469,657 bytes | 학습/생성 전용, runtime 미포함 |
| tokenizer.json | 34,363,039 bytes | |
| SigLIP2 cold load | 5.23s | bench |
| SigLIP2 warm latency | mean 273.7ms / p95 335.1ms | 합성 이미지, 품질 아님 |
| CLIP fp32 warm | mean 80.0ms / p95 102.3ms | 351.6MB, 연구용 |
| CLIP int8 warm | mean 44.6ms / p95 68.5ms | 89.1MB, cosine vs fp32 0.9745 |
| semantic bank 생성 | 32 prompts, 총 44.6s | text tower 로딩 포함, status COMPUTED |
| worker analyze (semantic+local fixture) | 326ms / 283ms | 합성 artifact, 점수 품질 아님 |
| worker artifact 없음 | `model_unavailable, score:null` | fail-closed 확인 |

목표(미검증): warm p95 < 500ms (이 VM에서는 충족, 운영 하드웨어
미검증). 품질 지표는 실데이터가 없어 전부 미검증이다.

## 6. Dead code 분류

- 유지(검증 전 삭제 금지): legacy 채점, Vision rubric/vlm-lite flag
  경로, `scoreLearned` 액션(클라이언트 미호출이나 내부 artifact 경로),
  Training Studio 내부 학습.
- 정리 완료: local feature 키 단일 출처화(encoderContract),
  crop 버전 통일(`head-crop-v1`), semantic-bank legacy 함수
  (legacy semantic-bank 함수 삭제 완료).
- 삭제 후보(후속): 위 legacy 함수, CLIP 전용 자산 provisioning 경로
  (SigLIP2 확정 후).

## 7. Release status

| 항목 | 상태 |
|---|---|
| CODE_IMPLEMENTATION | 완료 (프론트·백엔드·worker·Docker 배선) |
| ENCODER_PROVISIONING | 완료 (고정 revision 다운로드+checksum, git 미포함) |
| TRAINING_DATA | `TRAINING_DATA_REQUIRED` (권리 확보 실사진·라벨 없음) |
| MODEL_TRAINING | 미수행 (합성 fixture만) |
| QUALITY_VALIDATION | 미검증 |
| RUNTIME_VALIDATION | 부분 (로컬 worker smoke·테스트; Docker build·실기기·Preview 미검증) |
| LONG_TERM_HISTORY | 코드 완료 (실 VLM 품질 미검증) |
| PRODUCTION_ACTIVATION | 불가 (Owner 승인+품질 검증 전) |
