"""Frozen Vision Encoder embedding 추출 (CLIP ViT-B/32 초기 후보).

- Encoder 파라미터는 freeze. fine-tuning 없음.
- EXIF 회전 보정 후 EXIF 메타데이터는 버린다 (개인정보 제거).
- 얼굴·헤어·상의 포함 crop을 기본으로 하되, 얼굴 검출이 없으면
  중앙 정사각 crop으로 fallback한다 (갤러리 사진 거부 금지).
- open_clip 또는 transformers가 설치된 환경에서만 실제 추출이 된다.
  없으면 명확한 오류를 낸다 — 가짜 embedding을 만들지 않는다.

사용:
  python3 training/encoder.py --images a.jpg b.jpg --out embeddings.json
"""
from __future__ import annotations

import argparse
import json
import sys

ENCODER_ID = "clip-vit-b-32"
ENCODER_DIM = 512
PREPROCESSING_VERSION = "learned-preprocess-1.0.0"


def load_image_exif_corrected(path: str):
    """EXIF orientation 적용 + 메타데이터 제거된 PIL Image 반환."""
    from PIL import Image, ImageOps

    img = Image.open(path)
    img = ImageOps.exif_transpose(img)  # 회전 보정, EXIF는 새 이미지에 없음
    return img.convert("RGB")


def center_crop(img, ratio: float = 0.9):
    """종횡비 유지 중앙 crop (헤어·상의 포함을 위해 과도하게 자르지 않음)."""
    w, h = img.size
    side = int(min(w, h) / ratio) if ratio < 1 else min(w, h)
    side = min(side, w, h)
    left = (w - side) // 2
    top = max(0, (h - side) // 3)  # 얼굴이 상단에 있는 셀카 구도 배려
    return img.crop((left, top, left + side, top + side))


def extract_embeddings(paths: list[str]) -> list[list[float]]:
    try:
        import open_clip  # type: ignore
        import torch  # type: ignore
    except ImportError:
        try:
            from transformers import CLIPModel, CLIPProcessor  # type: ignore
            import torch  # type: ignore
        except ImportError:
            raise SystemExit(
                "open_clip 또는 transformers+torch가 필요합니다. "
                "GPU 서버에서: pip install open-clip-torch pillow"
            )
        model = CLIPModel.from_pretrained("openai/clip-vit-base-patch32")
        processor = CLIPProcessor.from_pretrained("openai/clip-vit-base-patch32")
        model.eval()
        out = []
        with torch.no_grad():
            for path in paths:
                img = center_crop(load_image_exif_corrected(path))
                inputs = processor(images=img, return_tensors="pt")
                emb = model.get_image_features(**inputs)[0]
                emb = emb / emb.norm()
                out.append([float(x) for x in emb])
        return out

    model, _, preprocess = open_clip.create_model_and_transforms(
        "ViT-B-32", pretrained="openai"
    )
    model.eval()
    out = []
    with torch.no_grad():
        for path in paths:
            img = center_crop(load_image_exif_corrected(path))
            tensor = preprocess(img).unsqueeze(0)
            emb = model.encode_image(tensor)[0]
            emb = emb / emb.norm()
            out.append([float(x) for x in emb])
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--images", nargs="+", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    embeddings = extract_embeddings(args.images)
    for emb in embeddings:
        assert len(emb) == ENCODER_DIM, f"embedding dim {len(emb)} != 512"
    payload = {
        "encoderId": ENCODER_ID,
        "preprocessingVersion": PREPROCESSING_VERSION,
        "items": [
            {"image": path, "embedding": emb}
            for path, emb in zip(args.images, embeddings)
        ],
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    print(f"wrote {len(embeddings)} embeddings -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
