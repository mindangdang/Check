# 단일 CLIP + Preference Head 엔진

## 모델 (실제 다운로드·CPU 실행 검증 2026-12-26)

- Primary research model: `openai/clip-vit-base-patch32`
  revision `3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268`
- ONNX 변환본: `onnx-community/clip-vit-base-patch32-ONNX`
  revision `b318363e9c2fe791fd691d44862bb4cd4d7accc5` (동일 가중치)
- vision subgraph만 추출해 text encoder 제외. 입력 pixel_values
  224×224 공식 전처리, 출력 image_embeds 512d, L2 정규화.
- checksum은 `training/clip_pipeline.py` MANIFEST에 고정, download 시 검증.
- 모델 파일은 `training/models/` (gitignore, 커밋 금지).

## 라이선스/배포 제한 — RESEARCH_ONLY

공식 모델 카드: "Any deployed use case of the model - whether
commercial or not - is currently out of scope."
→ 공개 서비스 production 사용 불가. 연구/내부 검증용으로만 유지한다.
Production 전환 시 Owner 승인 후 호환 Encoder로 교체:
`laion/CLIP-ViT-B-32-laion2B-s34B-b79K`(동일 512d, head 재사용 가능성은
재검증 필요) 또는 `google/siglip-base-patch16-224`(Apache-2.0, 768d).

## 실측 (CPU 4코어 VM, 합성 이미지 10장)

| variant | 크기 | cold load | warm mean | warm p95 | FP32 대비 cosine |
|---|---|---|---|---|---|
| vision FP32 | 351.6MB | 1.63s | 171.5ms | 211.5ms | 1.0 |
| vision INT8 | 89.1MB | 0.51s | 68.9ms | 98.5ms | 0.9745 |

- 동일 이미지 반복 cosine 1.0 (결정적).
- Runtime 선정: ONNX Runtime CPU 서버. 브라우저는 INT8 89MB
  다운로드가 모바일에 과해 제외. 서버 추론 시 사진 전송 동의·비저장
  정책 적용 필요 (기존 동의 흐름 재사용).
- 실제 얼굴 사진 품질/선호 정확도: NOT_VERIFIED (학습 데이터 없음).

## 파이프라인

Image → MediaPipe(검출/가이드/ROI) → Head Crop → CLIP → Preference
Head(Prototype/Linear/MLP 512-64-16-1) → Calibration → 0~100.
하드코딩 외모 feature는 채점 입력 제외. VLM은 Advisor 전용.
legacy 엔진은 검증 전 rollback 경로로 유지, 기본값 legacy.

## 명령 (CPU-only, torch/GPU 불필요)

```bash
python3 -m venv training/.venv
training/.venv/bin/pip install -r training/requirements.txt
training/.venv/bin/python training/clip_pipeline.py download
training/.venv/bin/python training/clip_pipeline.py bench
training/.venv/bin/python training/clip_pipeline.py smoke
# 데이터 등록 (권한 확보 사진만, sourceType real|synthetic 구분)
training/.venv/bin/python training/clip_pipeline.py label add --id m1 \
  --image training/data/m1.jpg --group person1 --gender male \
  --tier positive --source real --permission "본인 동의 2026-12-26"
training/.venv/bin/python training/clip_pipeline.py label pair --a m1 --b m2 --label 1
training/.venv/bin/python training/clip_pipeline.py label anchor --id m1 --score 92
training/.venv/bin/python training/clip_pipeline.py validate
training/.venv/bin/python training/clip_pipeline.py split
training/.venv/bin/python training/clip_pipeline.py embed --out training/data/embeddings.json
training/.venv/bin/python training/clip_pipeline.py train-linear --embeddings training/data/embeddings.json
training/.venv/bin/python training/clip_pipeline.py evaluate --embeddings training/data/embeddings.json
training/.venv/bin/python training/clip_pipeline.py verify
```

데이터 목표: 남/여 positive·ordinary 각 50, 동일인 전후 30쌍, anchor 40.
무단 다운로드/크롤링 금지. 합성 데이터만으로 성능 검증 주장 금지.
