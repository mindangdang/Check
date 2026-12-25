"""후보 frozen encoder manifest + lazy 로더.

기존 encoder.py(CLIP ViT-B/32, 512d)는 그대로 재사용하고, 비교 후보
(DINOv2 ViT-S/14, MobileCLIP, aesthetic baseline)를 manifest로 관리한다.

원칙:
- 확인되지 않은 model id/revision/license/전처리는 "UNKNOWN"으로 둔다.
  추측한 revision을 고정(pin)한 것처럼 쓰지 않는다.
- 실제 가중치 다운로드/추출은 torch 등 의존성이 있는 환경에서만 된다.
  없으면 명확한 오류 — 가짜 embedding을 만들지 않는다 (encoder.py와 동일).
- encoder를 바꾸면 embedding dim/공간이 바뀌므로 head를 다시 학습해야 한다.
  train.py의 FUSION_DIM(512+16)은 CLIP ViT-B/32 전제다.
"""
from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import encoder as _clip  # noqa: E402  기존 CLIP 추출 재사용 (재작성 금지)

UNKNOWN = "UNKNOWN"

# revision은 전부 미고정(UNKNOWN): 실제 다운로드 시점에 확인한 revision을
# manifest 사본에 기록하고 checksum과 함께 고정할 것.
ENCODERS: dict[str, dict] = {
    "clip-vit-b-32": {
        "encoderId": "clip-vit-b-32",
        "family": "CLIP",
        "variant": "ViT-B/32",
        "modelId": "openai/clip-vit-base-patch32",  # encoder.py transformers 경로
        "openClipModel": "ViT-B-32",
        "openClipPretrained": "openai",
        "revision": UNKNOWN,
        "license": UNKNOWN,  # 코드 MIT로 알려졌으나 가중치 상업 조건 배포 전 공식 확인 필요 (docs/LEARNED-ENGINE.md)
        "licenseNote": "상업 이용 조건 미확인 — 배포 전 공식 확인 필수",
        "embeddingDim": _clip.ENCODER_DIM,  # 512
        "preprocessing": {
            "version": _clip.PREPROCESSING_VERSION,
            "steps": ["EXIF 회전 보정 후 메타데이터 제거",
                      "중앙 crop (얼굴 검출 없으면 fallback)",
                      "모델 기본 transform (open_clip/transformers processor)",
                      "L2 정규화"],
            "inputSize": 224,
        },
        "status": "current-default",
        "loader": "encoder.extract_embeddings (기존 구현 재사용)",
    },
    "dinov2-vit-s-14": {
        "encoderId": "dinov2-vit-s-14",
        "family": "DINOv2",
        "variant": "ViT-S/14",
        "modelId": "facebook/dinov2-small",
        "revision": UNKNOWN,
        "license": "Apache-2.0",  # Meta 모델 카드 기준
        "licenseNote": "다운로드 시점 모델 카드로 재확인",
        "embeddingDim": 384,  # ViT-S CLS token
        "preprocessing": {
            "version": UNKNOWN,
            "steps": ["EXIF 회전 보정 후 메타데이터 제거",
                      "짧은 변 256 resize + 224 중앙 crop (모델 카드 관례)",
                      "ImageNet mean/std 정규화",
                      "CLS token, L2 정규화"],
            "inputSize": 224,
        },
        "status": "candidate",
        "loader": "transformers AutoModel (lazy, 아래 extract_embeddings)",
        "note": "텍스트 정렬 없음 — 순수 시각 feature. dim 384라 head 재학습 필요",
    },
    "mobileclip-s2": {
        "encoderId": "mobileclip-s2",
        "family": "MobileCLIP",
        "variant": "MobileCLIP-S2",
        "modelId": "apple/MobileCLIP-S2-OpenCLIP",
        "revision": UNKNOWN,
        "license": "apple-amlr",
        "licenseNote": "Apple ML Research 라이선스 — 연구 목적 제한, 상업 이용 불가로 알려짐. 제품 적용 전 법무 확인 필수, 사실상 연구 비교용",
        "embeddingDim": 512,
        "preprocessing": {
            "version": UNKNOWN,
            "steps": ["EXIF 회전 보정 후 메타데이터 제거",
                      "256x256 resize/중앙 crop (S 계열 관례)",
                      "모델 기본 transform", "L2 정규화"],
            "inputSize": 256,
        },
        "status": "candidate-research-only",
        "loader": "open_clip (lazy, 아래 extract_embeddings)",
        "note": "dim 512로 CLIP과 같지만 embedding 공간은 다름 — head 재학습 필요",
    },
    "laion-aesthetic-baseline": {
        "encoderId": "laion-aesthetic-baseline",
        "family": "aesthetic-predictor",
        "variant": "LAION aesthetic predictor (CLIP ViT-L/14 + linear/MLP head)",
        "modelId": UNKNOWN,  # 가중치 파일 단위 배포 (sa_0_4_vit_l_14_linear.pth 등)
        "revision": UNKNOWN,
        "license": UNKNOWN,  # repo MIT로 알려졌으나 가중치/학습데이터 조건 미확인
        "licenseNote": "가중치·학습데이터(AVA/SAC/LAION) 조건 배포 전 공식 확인 필수",
        "embeddingDim": 768,  # 입력 CLIP ViT-L/14 embedding dim (출력은 scalar score)
        "outputKind": "scalar-aesthetic-score (embedding 아님)",
        "preprocessing": {
            "version": UNKNOWN,
            "steps": ["CLIP ViT-L/14 embedding 추출", "L2 정규화",
                      "aesthetic head 적용"],
            "inputSize": 224,
        },
        "status": "baseline-only",
        "loader": UNKNOWN,
        "note": "학습용 encoder가 아니라 비교 baseline 점수. 느좋력(인물 스타일링)과 "
                "일반 미학 점수는 다른 개념 — 그대로 채점에 쓰지 않는다",
    },
}


def list_encoders() -> list[str]:
    return list(ENCODERS)


def get_manifest(encoder_id: str) -> dict:
    if encoder_id not in ENCODERS:
        raise KeyError(f"알 수 없는 encoder: {encoder_id} "
                       f"(후보: {', '.join(ENCODERS)})")
    return dict(ENCODERS[encoder_id])


def all_manifests() -> dict:
    return {k: dict(v) for k, v in ENCODERS.items()}


def unknown_fields(encoder_id: str) -> list[str]:
    """아직 UNKNOWN인 필드 목록 — 배포/고정 전 해소해야 할 항목."""
    manifest = get_manifest(encoder_id)
    out = []
    for key, value in manifest.items():
        if value == UNKNOWN:
            out.append(key)
        elif isinstance(value, dict):
            out += [f"{key}.{k}" for k, v in value.items() if v == UNKNOWN]
    return out


def extract_embeddings(encoder_id: str, paths: list[str]) -> list[list[float]]:
    """후보 encoder로 embedding 추출. 의존성 없으면 명확히 실패한다."""
    manifest = get_manifest(encoder_id)
    if encoder_id == "clip-vit-b-32":
        return _clip.extract_embeddings(paths)  # 기존 구현 재사용
    if encoder_id == "laion-aesthetic-baseline":
        raise SystemExit(
            "aesthetic baseline은 embedding encoder가 아닙니다 "
            "(scalar 점수, loader UNKNOWN). benchmark 비교용으로만 사용하세요.")
    if encoder_id == "dinov2-vit-s-14":
        return _extract_dinov2(paths, manifest)
    if encoder_id == "mobileclip-s2":
        return _extract_mobileclip(paths, manifest)
    raise SystemExit(f"loader 미구현 encoder: {encoder_id}")


def _extract_dinov2(paths, manifest):
    try:
        import torch  # type: ignore
        from transformers import AutoImageProcessor, AutoModel  # type: ignore
    except ImportError:
        raise SystemExit(
            "DINOv2 추출에는 torch+transformers가 필요합니다. "
            "GPU 서버에서: pip install torch transformers pillow")
    model = AutoModel.from_pretrained(manifest["modelId"])
    processor = AutoImageProcessor.from_pretrained(manifest["modelId"])
    model.eval()
    out = []
    with torch.no_grad():
        for path in paths:
            img = _clip.center_crop(_clip.load_image_exif_corrected(path))
            inputs = processor(images=img, return_tensors="pt")
            cls = model(**inputs).last_hidden_state[0, 0]
            cls = cls / cls.norm()
            out.append([float(x) for x in cls])
    _assert_dim(out, manifest)
    return out


def _extract_mobileclip(paths, manifest):
    try:
        import open_clip  # type: ignore
        import torch  # type: ignore
    except ImportError:
        raise SystemExit(
            "MobileCLIP 추출에는 open-clip-torch+torch가 필요합니다. "
            "주의: apple-amlr 라이선스(연구용) — 상업 적용 전 확인 필수.")
    model, _, preprocess = open_clip.create_model_and_transforms(
        "hf-hub:" + manifest["modelId"])
    model.eval()
    out = []
    with torch.no_grad():
        for path in paths:
            img = _clip.center_crop(_clip.load_image_exif_corrected(path))
            emb = model.encode_image(preprocess(img).unsqueeze(0))[0]
            emb = emb / emb.norm()
            out.append([float(x) for x in emb])
    _assert_dim(out, manifest)
    return out


def _assert_dim(embeddings, manifest) -> None:
    expected = manifest["embeddingDim"]
    for emb in embeddings:
        assert len(emb) == expected, (
            f"{manifest['encoderId']} embedding dim {len(emb)} != {expected}")


if __name__ == "__main__":
    import json
    print(json.dumps(all_manifests(), ensure_ascii=False, indent=2))
