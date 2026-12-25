# AI Hardening — 서버 canonical inference 경로

상태 (2026-12-26): **구현 완료, 미배선(NOT_WIRED), production 사용 불가.**
이 문서와 함께 추가된 파일은 셋뿐이다. 기존 파일은 수정하지 않았다.

| 파일 | 역할 |
|---|---|
| `standalone/inference.ts` | TS supervisor: 동의·이미지 검증, bounded queue, 지속 worker 프로세스 관리, artifact snapshot 고정 |
| `training/inference_worker.py` | Python worker: ONNX vision session 1회 로딩, head crop, canonical 전처리, head/calibration 적용 |
| `docs/AI-HARDENING.md` | 이 문서 |

`app.ts`/`server.ts`/클라이언트/Dockerfile은 아직 이 경로를 호출하지
않는다. 사용자-facing 점수는 여전히 legacy(neujoh-4.0.0)이며, 학습형
엔진 활성화 게이트 G3([RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md))는
통과하지 않았다. 실데이터 학습 artifact도 아직 없다
(`TRAINING_DATA_REQUIRED`). 아래 smoke의 점수는 fixture head로 배관만
검증한 값으로, 품질 근거가 아니다.

## 1. 아키텍처

```text
(미래) 인증된 action
  -> standalone/inference.ts  createInferenceService()
       동의 확인 -> 이미지 검증 -> bounded queue (동시성/사용자별 캡/deadline)
       -> 지속 Python worker 1개 (stdin/stdout JSON lines, 요청별 spawn 금지)
            training/inference_worker.py
              ONNX vision session 1회 로딩 + warm-up
              head-aware crop -> CLIP 224 bicubic 전처리 -> embedding 검증
              artifact head (prototype/linear/mlp) -> calibration -> 0..100
       <- AnalysisResult (score 또는 score:null + status)
```

원칙:

- **가짜 점수 금지.** encoder/artifact/head/calibration 중 하나라도
  없거나 어긋나면 `status:"model_unavailable", score:null`이다. 기본
  calibration, 기본 prototype, legacy 점수 복사로 메우지 않는다.
- **사진 비저장.** 이미지는 메모리에서만 디코드되고, embedding 벡터는
  worker 밖으로 나가지 않는다(응답에는 dim/norm/SHA-256만). 로그에
  이미지·base64·embedding·subject id를 남기지 않는다.
- **동의는 새 목적이다.** 기존 Vision(외부 멀티모달) 동의가 서버
  canonical 채점 전송을 자동으로 커버하지 않는다. 배선 시 동의 문구와
  `consentVersion`을 새로 정하고, 서버는 `consent:true`(+ 설정 시
  버전 일치)를 큐잉 전에 확인한다. worker도 다시 확인한다.
- **점수 불가 시 사진 미처리.** scoring이 준비되지 않았으면 TS가
  이미지를 worker에 보내지 않고, worker도 디코드 전에 거부한다.

## 2. TS supervisor (`standalone/inference.ts`)

### 요청 검증 (큐잉 전, worker에서 재검증)

- `consent === true` 필수. `INFERENCE_CONSENT_VERSION` 설정 시
  `consentVersion` 일치 필수.
- 이미지: base64 길이 100..2,000,000자(기존 action 스키마와 동일),
  strict canonical base64(공백·data: 접두사·비표준 패딩 거부, 재인코딩
  일치 확인), 디코드 후 ≤1.5MB, MIME은 jpeg/png만 허용하고 **magic
  bytes가 선언 MIME과 일치**해야 한다. PNG IHDR/JPEG SOF에서 치수를
  읽어 32..4096px, ≤16.7Mpx를 worker 전에 강제한다.
- `headBbox`: EXIF 보정 후 표시 이미지 기준 정규화 좌표(0..1),
  최소 크기 0.03. 없으면 canonical crop을 만들 수 없어 거부한다
  (전체 이미지 center crop으로 조용히 대체하지 않는다).
- `gender`: `male|female|null`만. 이미지에서 추론하지 않는다.

### 동시성 / 큐 / timeout

- 동시 실행 기본 1 (worker 자체가 직렬 처리), 대기 큐 기본 8,
  subject별 queued+running 기본 2. 초과는 `queue_full`/`rate_limited`
  로 즉시 반환한다(무한 큐잉 없음).
- deadline 기본 10초, **큐 대기 포함** 총시간이다. 큐에서 만료되면
  제거되고, 실행 중 만료되면 호출자는 `timeout`을 받되 슬롯은 worker
  응답까지 점유된다(ONNX 실행은 취소 불가). grace(기본 5초) 내 응답이
  없으면 worker를 kill/재시작한다.
- analyze는 자동 재시도하지 않는다(중복 처리/비용 방지). 재시도
  가능 여부는 `error.retryable`로 알린다.

### 지속 worker 관리

- lazy spawn 1회, hello handshake(프로토콜 버전 + snapshot 해시)에서
  warm-up 완료까지 확인한 뒤에야 readiness를 보고한다.
- health: `alive/encoderReady/scoringReady`를 구분한다. encoder만
  준비되고 artifact가 없으면 `ready:false`다. `/readyz` 배선 시
  liveness와 섞지 말 것 — inference 장애가 전체 API readiness를
  떨어뜨리면 안 되고, 반대로 inference가 죽었는데 ready로 보고해서도
  안 된다(별도 필드/엔드포인트 권장).
- crash 시 in-flight는 `inference_unavailable`, 재시작은 lazy +
  지수 backoff(250ms..5s), 분당 재시작 상한(기본 5) 초과 시 circuit
  breaker 30초. 프로토콜 desync(비JSON stdout, 과대 라인, 결과 검증
  실패)는 worker를 재시작한다.
- worker 환경변수는 최소 집합만 전달한다(서버 secret 비전파).

### Artifact snapshot 고정

- 서비스 생성 시 artifact 파일을 한 번 읽어 SHA-256 snapshot을 고정한다.
- worker는 `--expected-artifact-sha256`와 파일 해시가 다르면 로딩을
  거부하고, hello와 모든 결과에 같은 해시를 보고해야 한다. TS는
  불일치 시 worker를 내리고 자동 재시작하지 않는다.
- 디스크에서 artifact를 바꿔도 실행 중 서비스는 옛 snapshot으로 계속
  채점한다. 새 artifact 채택은 idle 상태에서 `reload()` 또는 새
  서비스 인스턴스로만 한다. 모델 파일도 manifest checksum(또는
  `INFERENCE_MODEL_SHA256`)으로 고정한다.

### 환경 변수 (`inferenceConfigFromEnv`)

`INFERENCE_ENABLED=1`이 없으면 비활성(`model_unavailable:
inference_disabled`)이다. 경로 기본값은 cwd 기준 repo 레이아웃이며
`INFERENCE_PYTHON/WORKER_PATH/MODEL_PATH/MANIFEST_PATH/ARTIFACT_PATH`로
덮을 수 있다. `INFERENCE_ALLOW_RESEARCH_ONLY=1`은 내부 연구/smoke
전용이며 production에서는 factory가 거부한다.

## 3. Python worker (`training/inference_worker.py`)

- 시작 시 1회: 모델 파일 SHA-256 검증(manifest `files` 대조) → ONNX
  session 로딩(CPU, intra-op 기본 2 thread, sequential) → artifact
  로딩/검증 → 합성 입력 warm-up. 이후 파일 변경은 재시작 전까지
  반영되지 않는다(snapshot).
- 모델/artifact가 없거나 깨져도 프로세스는 살아서 health로 사유를
  보고한다(crash loop 방지). `analyze`는 `model_unavailable`이다.
- 디코드 하드닝: 선언 MIME과 magic/format 일치, 멀티프레임 거부,
  치수/픽셀 상한, decompression bomb 상한, EXIF 회전 보정 후 메타데이터
  폐기, RGB 변환. 요청 라인 길이 상한(기본 4MB).
- **Head crop `head-crop-v1`**: 얼굴 박스를 Style ROI와 같은 패딩
  (좌우 0.55, 상 0.45, 하 0.85 × 얼굴 크기)으로 확장한 뒤 중심 기준
  정사각형으로 자른다(이미지 경계 안으로 이동). 정사각형이라 canonical
  resize+center-crop에서 이마/턱이 잘리지 않는다. **학습 crop도 같은
  버전을 써야 한다.** artifact manifest에 다른 `cropVersion`이 명시되면
  거부하고, 미명시면 warning을 남긴다.
- **전처리 `clip-official-224-v1`** (`clip_pipeline.preprocess`와 동일):
  shortest side 224 bicubic resize → center crop 224×224 → [0,1] →
  mean `(0.48145466, 0.4578275, 0.40821073)` / std
  `(0.26862954, 0.26130258, 0.27577711)` 정규화 → NCHW float32.
- **Embedding 검증**: shape `(512,)`, finite, norm 범위 확인 후 L2
  정규화 재확인. 벡터는 반환하지 않는다.
- **Head/calibration**: prototype(`z=cos(pos)-cos(ord)`, 성별 없으면
  common), linear, mlp(64-16) 지원. calibration은 sigmoid
  center/temperature 또는 piecewise(단조 검증). calibration 없는
  artifact(예: `clip_pipeline prototype` export)는 절대 점수 척도를
  지어내지 않으므로 `model_unavailable`이다.
- **Artifact 형식 2종**을 모두 읽는다: `clip_pipeline.py` export
  (`head+calibration+manifest`)와 `learnedEngine.ts` ModelArtifact
  (`manifest+prototype/head+calibration`). 단, 후자는
  `preprocessingVersion:"learned-preprocess-1.0.0"`이라 canonical
  전처리와 달라 **거부된다**. Training Studio에서 만든 artifact를
  쓰려면 canonical 전처리로 재-embedding/재학습/재-export가 필요하다
  (수동 붙여넣기 embedding의 출처를 신뢰하지 않는 것이 의도다).
- 양자화 고정: artifact manifest의 `modelFile/quantization`이 로딩된
  모델과 다르면 거부한다. FP32로 학습한 head를 INT8 embedding에
  조용히 적용하지 않는다(기본 모델은 FP32 canonical, INT8은 artifact가
  INT8로 학습됐음을 명시할 때만).
- RESEARCH_ONLY 게이트: manifest `deploymentRestriction`에
  `RESEARCH_ONLY`가 있으면 `--allow-research-only` 없이는 채점하지
  않는다. 현재 OpenAI CLIP이 여기 해당한다(§5).

### AnalysisResult

```jsonc
{
  "requestId": "...",
  "status": "ok | model_unavailable | consent_required | invalid_request
             | queue_full | rate_limited | timeout
             | inference_failed | inference_unavailable",
  "score": 0,            // ok일 때만 정수 0..100, 그 외 항상 null
  "rawScore": 0.0, "z": 0.0,
  "model": { "encoderId": "...", "encoderRevision": "...",
             "modelVersion": "...", "modelFile": "...",
             "modelSha256": "...", "artifactSha256": "...",
             "headKind": "linear", "preprocessingVersion": "clip-official-224-v1",
             "cropVersion": "head-crop-v1", "deploymentRestriction": "..." },
  "embedding": { "dim": 512, "normBeforeNormalization": 1.0, "sha256": "..." },
  "crop": { "source": "head_bbox", "bboxNormalized": {}, "cropBoxPixels": {},
            "imageSize": {}, "inputSize": [224, 224] },
  "warnings": [], "error": null,
  "timing": { "queueMs": 0, "inferenceMs": 0, "totalMs": 0 }
}
```

기록 저장 시 최소 `modelSha256/artifactSha256/preprocessingVersion/
cropVersion/score`를 snapshot에 남겨야 재현 가능하다. 기존 기록 점수는
덮어쓰지 않는다.

주의: 이 `AnalysisResult`(inference.ts)는 VLM 카테고리 계약인
`server/src/shared/analysisContract.ts`의 `AnalysisResult`
(complete/partial/not_assessable/failed + 카테고리 점수)와 다른 형태다.
CLIP head는 단일 점수만 내고 카테고리가 없으므로, 그 계약의 `complete`에
끼워 넣으면 카테고리를 지어내는 셈이 된다. 배선 시 학습 점수용 variant를
계약에 추가하거나 두 결과를 분리해서 다룬다.

## 4. Smoke 실측 (2026-12-26, 로컬 sandbox 4코어)

실제 모델 파일(`training/models/`, manifest checksum 일치 확인)로
worker와 TS supervisor를 각각 실행했다. 이미지는 합성 비얼굴 JPEG
640×800, head는 난수 fixture linear head + sigmoid calibration이다.
**배관 검증이며 점수 품질·실사진 성능 근거가 아니다.**

| 케이스 | 결과 |
|---|---|
| FP32 + fixture artifact (`--allow-research-only`) | hello 3.7s(해시+로딩+warm-up 176ms), analyze 2회 모두 `ok`, score 50(raw 49.8903), embedding 512d norm 1.0, 해시 동일(결정적), inference 95/100ms, total 293/108ms |
| INT8 + FP32 artifact | `model_unavailable: artifact_model_file_mismatch`, score null |
| INT8, artifact 없음 | encoderReady true, scoringReady false, `model_unavailable: artifact_not_configured` |
| 모델 파일 없음 | `model_unavailable: encoder_model_missing`, score null |
| RESEARCH_ONLY 게이트 (flag 없음) | `model_unavailable: research_only_encoder` |
| 동의 없음 / bbox 역전 | `consent_required` / `invalid_request`, score null |
| TS 경유 동시 3건 (큐 2) | 3건 `ok`(queueMs 2/177ms 등), 동의/이미지 오류 분리 |
| TS queue_full (큐 1, 동시 3건) | 2건 `ok`, 1건 `queue_full` |
| TS timeout 100ms | `timeout` 반환, 이후 요청 정상 `ok` |
| worker SIGKILL 후 재요청 | lazy 재시작(backoff 포함 total 846ms) 후 `ok`, 새 pid |
| artifact 디스크 변경 | snapshot 고정으로 점수 불변 → `reload()` 후 새 calibration 반영 |
| MIME magic 불일치 (jpeg를 png로 선언) | TS 검증에서 거부 |
| `tsc --noEmit -p tsconfig.standalone.json` | 통과 |

미검증(NOT_VERIFIED): 실사진 점수 품질/반복성, 실기기 업로드 경로,
Railway/Docker에서의 Python worker 기동, 동시 부하 p95, 메모리 상한.

## 5. Encoder 후보: 라이선스 vs 모델카드

라이선스(법적 사용 허가)와 모델카드(제작자의 의도/검증 범위)는
다르다. 둘 다 봐야 하며, 아래는 법률 자문이 아니다. 채택 시점에
고정 revision의 라이선스 파일과 모델카드를 다시 확인한다. 학습
데이터 권리는 별개 문제다.

| 후보 | dim / 전처리 | 라이선스 | 모델카드 의도 | 판정 |
|---|---|---|---|---|
| `openai/clip-vit-base-patch32` (현재) | 512 / CLIP mean·std 224 | 코드 repo MIT. HF 가중치 repo에는 라이선스 파일이 없어 가중치 허가가 명확하지 않음 | 연구 출력. **"any deployed use case" out of scope**, 감시/얼굴인식 항상 out of scope | **연구/내부 검증 전용.** production 채점 금지 (worker 게이트로 강제 중) |
| `laion/CLIP-ViT-B-32-laion2B-s34B-b79K` | 512 / CLIP 동일 | MIT 표기 | OpenAI 카드를 인용해 동일하게 deployed use out of scope. LAION-2B는 비정제 웹 크롤 | **교체해도 해결 안 됨.** manifest의 기존 후보 표기는 이 점을 놓쳤다. 512d라 head 재사용이 쉬워 보여도 의도 제한이 남는다 |
| `google/siglip-base-patch16-224` | 768 / mean·std 0.5 | Apache-2.0 | zero-shot 분류·검색 등 사용 명시, deployed out-of-scope 문구 없음 | production 후보. 단 768d+전처리 변경이라 재-embedding·head 재학습·calibration 필수 |
| `google/siglip2-base-patch16-224` | 768 / mean·std 0.5 | Apache-2.0 | zero-shot 분류, image-text retrieval, VLM vision encoder 등 intended use 명시 | **1순위 후보.** SigLIP 후속, 다국어. 동일하게 재학습 필수 |
| DINOv2 ViT-B (`facebook/dinov2-base`) | 768 / ImageNet mean·std, patch14 | Apache-2.0 | downstream backbone 용도 명시(분류/검색/분할). 서구·부유층 편향 경고 | 대안 후보. 텍스트 없음이 오히려 단순. 외모 선호 신호는 실데이터로 검증 필요 |
| MobileCLIP (Apple) | 512 / 256 입력 | 코드 MIT, **가중치는 Apple ML Research Model License(연구 전용, 상업/제품 사용 금지)** | 연구 목적 명시 | **탈락.** 가볍고 빨라도 제품 사용 불가 |

주의:

- Apache-2.0/MIT가 외모 점수 서비스의 공정성·편향 검증을 대신하지
  않는다. 피부톤·메이크업·성별 구간 편향 점검(G3)은 encoder와 무관하게
  소유자 책임이다.
- 얼굴인식/신원 확인 용도가 아니다. embedding을 신원 식별에 쓰거나
  저장해 대조하는 확장은 모델카드 out-of-scope와 충돌하므로 금지한다.
- encoder 교체는 파일 교체가 아니다: 전처리 상수/버전, embedding dim,
  head, calibration, crop 검증, checksum 고정을 함께 바꾸는 코드
  변경이다. 현재 worker는 CLIP 전처리를 canonical로 고정하고 있어
  SigLIP/DINOv2를 넣으면 manifest 검증에서 거부된다(의도된 동작).

## 6. Dead code / 중복 경로 분류

삭제는 이 변경 범위 밖이다. 분류와 처분만 정한다. "export됐지만 외부
참조 0"인 내부 전용 export가 다수 있으나(특히 `scoring.ts`,
`evaluation.ts`) 내부에서 쓰이면 dead가 아니라 과잉 export다.

| 대상 | 분류 | 처분 |
|---|---|---|
| legacy 채점 neujoh-4.0.0 + MediaPipe 로컬 분석 | **유지 (기본/rollback)** | 학습형 G3 통과 전까지 유일한 사용자 점수 |
| Vision rubric Advisor (`analyzeStyleVision`) | 유지 (Advisor 전용) | 채점 canonical 아님. 점수 결합은 legacy enhanced 경로로만 |
| `VISION_ENGINE=vlm-lite` (`vlmEngine.ts`, `analyzeVlmLite`) | 실험 flag-off | 실측 비교 후 승격 또는 제거 결정. 채점 경로 2벌 유지 비용 인지 |
| `scoreLearned` action (embedding 입력) | **미배선 dead path** | 클라이언트가 호출하지 않고 embedding 생산자도 없다. 이 문서의 inference 경로로 대체 후 제거 후보. Training Studio 데이터 registry와 분리해 판단 |
| Training Studio artifact (관리자 DB 저장) | 미배선 | 전역 배포 구조 없음. canonical artifact 파일 export 경로가 생기기 전에는 일반 사용자 채점과 무관 |
| `learnedEngine.ts` 로컬 feature fusion 8종 | dead input | `buildFusionVector`가 feature를 버리고 512d만 쓴다. 문서의 528d 서술은 stale. 제거 또는 실제 fusion 재설계 중 택일 |
| prototype/linear/mlp head 3종 | 유지 (비교 중) | 실데이터로 결정. 단 calibration 없는 prototype export는 채점 불가(§3) |
| `training/encoder.py`, `pipeline.py`, `train.py` | 중복 wrapper | canonical은 `clip_pipeline.py` 하나. wrapper는 호환용으로만 유지하고 새 기능 추가 금지 |
| `clip_pipeline.py`의 `calibrate/export/all/setup` 명령 | 오해 유발 stub | calibrate/export/all이 사실상 linear 학습 alias, setup은 안내 출력뿐. 정리 후보 |
| `training/__init__.py` docstring | stale | 존재하지 않는 `encoders.py/dataset.py/multitask.py/evaluate.py`를 설명한다 |
| `docs/LEARNED-ENGINE.md` 528d, `OWNER-SETUP/PRODUCTION`의 "NEUJOH_ENGINE 미배선" | stale 문서 | 실제로는 `app.ts`가 읽어 config.js로 노출한다. 문서 수정은 별도 변경 |
| `client/src/face/scoring.ts` re-export shim | 유지 (호환) | import 경로 유지 목적 명시됨 |
| `recharts` 의존성 | 미사용 의심 | 소스 참조 없음(기존 감사 ARCH-07). 제거 전 빌드 확인 필요 |
| 과잉 export (`scoring/evaluation/production` 내부 전용) | 정리 후보 | dead 아님. unexport로 표면 축소 가능하나 우선순위 낮음 |

## 7. Owner actions (배선/활성화 전 필수)

1. **Encoder 결정**: SigLIP2(1순위)/SigLIP/DINOv2 중 택일, 고정
   revision의 라이선스+모델카드 재확인, ONNX export와 checksum 고정,
   worker 전처리 버전 신설. OpenAI/LAION CLIP으로 production 채점하지
   않는다.
2. **학습 데이터**: 권한 확보 사진, `head-crop-v1`과 동일한 crop으로
   embedding 추출, subjectGroup split, head 비교, 분리 calibration,
   held-out 지표와 편향/shortcut 점검(G3). artifact manifest에
   `cropVersion/quantization/modelFile/status`를 명시해 export한다.
3. **동의/개인정보**: 서버 전송 동의 문구와 `consentVersion` 확정,
   사진 비저장·embedding 비저장 정책 문구, 계정 삭제/export 범위.
4. **배선 코드** (기존 파일 수정이 필요한 별도 변경): 인증된 action에서
   `createInferenceService` 호출, MediaPipe bbox 전달, AnalysisResult를
   기록 snapshot에 저장, legacy fallback 규칙(점수 null이면 legacy
   유지, 가짜 점수 금지), rate limit/usage 캡 연동, health를
   `/readyz`와 분리해 노출.
5. **배포 이미지**: 현재 Dockerfile에는 Python/onnxruntime/Pillow/
   worker/모델이 없다. Railway 이미지에 Python 런타임과 모델·artifact
   배치(볼륨 또는 이미지), 메모리 상한(FP32 모델 352MB + session),
   replica 1 전제에서의 큐 용량을 정한다. Vercel staging에서는 지속
   worker를 띄울 수 없으므로 inference 비활성이 기본이다.
6. **운영**: worker 재시작/circuit/queue_full/timeout 알림, 모델 교체
   시 `reload()` 절차와 rollback(legacy 복귀) 리허설, 비용은 CPU
   시간으로 산정(Vision 캡과 별개).

## 8. Release status

| 항목 | 상태 |
|---|---|
| canonical inference 코드 (TS+worker) | 구현 완료, 로컬 smoke 통과 (§4) |
| 앱 배선 (action/client/Docker) | **미배선** — 기존 파일 무수정 |
| 학습 artifact (실데이터) | 없음 (`TRAINING_DATA_REQUIRED`) |
| encoder production 적합성 | 현재 CLIP은 RESEARCH_ONLY, 교체 결정 필요 (§5) |
| G3 학습형 활성화 | 미통과 |
| 기본 엔진 | legacy 유지, 변경 없음 |
