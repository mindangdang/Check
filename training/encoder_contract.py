"""Encoder 계약 단일 출처 (Python 측).

TS 미러: server/src/shared/encoderContract.ts — tests/integration.test.ts와
training smoke의 golden 검사가 두 쪽 상수 일치를 강제한다.

원칙:
- encoder 교체는 파일 교체가 아니다. dim/전처리/crop/head/calibration/
  semantic bank/checksum이 함께 바뀌는 계약 변경이다.
- OpenAI CLIP은 모델카드가 deployed use를 out-of-scope로 명시해
  RESEARCH_ONLY다. production 후보는 SigLIP2(Apache-2.0)이며, 실제
  production 활성화는 실데이터 학습·품질 검증·Owner 승인 후에만 한다.
- 모델 가중치는 git에 넣지 않는다. training/provision_encoder.py가
  고정 revision으로 내려받아 training/models/(gitignore)에 두고
  manifest에 SHA-256을 기록한다.
"""
from __future__ import annotations

# head-crop-v1: 얼굴 박스 확장 패딩 (얼굴 크기 비율). 학습 crop과
# 추론 crop이 반드시 같은 값을 쓴다 (golden parity test).
CROP_VERSION = "head-crop-v1"
CROP_PAD = {"left": 0.55, "right": 0.55, "top": 0.45, "bottom": 0.85}

# 클라이언트 measured feature 키와 동일해야 한다 (extract.ts).
LOCAL_FEATURE_KEYS = [
    "cheekWidthRatio", "lowerFaceWidth", "jawSharpness",
    "eyeOpenness", "rednessAreaRatio", "blemishAreaRatio",
    "skinTexture", "glossDeviation",
]

ENCODERS = {
    "clip-vit-b-32": {
        "encoderId": "clip-vit-b-32",
        "modelId": "openai/clip-vit-base-patch32",
        "revision": "3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268",
        "onnxSource": "onnx-community/clip-vit-base-patch32-ONNX",
        "onnxRevision": "b318363e9c2fe791fd691d44862bb4cd4d7accc5",
        "embeddingDim": 512,
        "preprocessingVersion": "clip-official-224-v1",
        "preprocessing": {
            "size": 224, "crop": "center", "resample": "bicubic",
            "mean": [0.48145466, 0.4578275, 0.40821073],
            "std": [0.26862954, 0.26130258, 0.27577711],
        },
        "visionFile": "clip-vision-fp32.onnx",
        "visionFileInt8": "clip-vision-int8.onnx",
        "fullFile": "clip-full-fp32.onnx",
        "textFile": None,  # full graph에 text tower 포함
        "license": "MIT (code); weights repo에 라이선스 파일 없음",
        "deploymentRestriction": (
            "RESEARCH_ONLY — 모델카드가 deployed use를 out-of-scope로 명시. "
            "production 채점 금지, 내부 연구/smoke 전용"),
        "productionCandidate": False,
    },
    "siglip2-base-patch16-224": {
        "encoderId": "siglip2-base-patch16-224",
        "modelId": "google/siglip2-base-patch16-224",
        # HF 고정 revision (2026-12-26 확인). 자동 다운로드도 이 값만 쓴다.
        "revision": "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2",
        "onnxSource": "onnx-community/siglip2-base-patch16-224-ONNX",
        # ONNX export 고정 revision. provision 후 manifest checksum으로 고정한다.
        "onnxRevision": "dedd1e35000301332db9d8d769b3c0f9d5af72ad",
        "embeddingDim": 768,
        "preprocessingVersion": "siglip2-official-224-v1",
        "preprocessing": {
            # 공식 preprocessor: 224x224 bilinear resize(종횡비 미유지,
            # center crop 없음) + rescale + mean/std 0.5. 입력이
            # head-crop-v1 정사각형이라 종횡비 왜곡은 발생하지 않는다.
            "size": 224, "crop": "none", "resample": "bilinear",
            "mean": [0.5, 0.5, 0.5], "std": [0.5, 0.5, 0.5],
        },
        "visionFile": "siglip2-vision-fp32.onnx",
        "visionFileInt8": None,
        "fullFile": None,
        "textFile": "siglip2-text-fp32.onnx",
        "tokenizerFile": "siglip2-tokenizer.json",
        "license": "Apache-2.0 (모델카드 license: apache-2.0)",
        "deploymentRestriction": None,
        "productionCandidate": True,
        # text tower 입력 계약: lowercase + Gemma tokenizer + <eos> +
        # <pad>(0)으로 64 토큰 패딩 (Siglip2Tokenizer 규칙).
        "textMaxLength": 64,
        "textLowercase": True,
    },
}

DEFAULT_RESEARCH_ENCODER = "clip-vit-b-32"
PRODUCTION_CANDIDATE_ENCODER = "siglip2-base-patch16-224"

# 동의 버전 (목적별 분리). 문구가 바뀌면 버전을 올리고 재동의를 받는다.
CONSENT_VERSIONS = {
    "scoringTransmission": "scoring-transmission-v1",
    "photoStorage": "longterm-photo-storage-v1",
    "vlmComparison": "longterm-vlm-comparison-v1",
    "trainingUse": "training-use-v1",
}


def get_encoder(encoder_id: str) -> dict:
    if encoder_id not in ENCODERS:
        raise ValueError(
            f"unknown encoderId {encoder_id!r}; known: {sorted(ENCODERS)}")
    return ENCODERS[encoder_id]


def encoder_for_model_id(model_id: str | None) -> dict | None:
    for enc in ENCODERS.values():
        if enc["modelId"] == model_id:
            return enc
    return None
