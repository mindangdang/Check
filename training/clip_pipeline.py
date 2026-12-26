"""단일 Encoder + Preference Head 파이프라인 (CPU-only).

기본 모델: google/siglip2-base-patch16-224 (Apache-2.0, 768d,
production 후보). --encoder clip-vit-b-32를 명시하면 연구용
openai/clip-vit-base-patch32 (512d) 경로를 쓴다.
- 공식 모델 카드: "Any deployed use case ... is currently out of scope"
  → 공개 서비스 production 사용 금지. 연구/내부 검증용으로만 유지하고,
  production 전환 시 Owner 승인 후 호환 Encoder(예: LAION CLIP ViT-B-32
  laion2B, SigLIP Apache-2.0)로 교체한다. manifest에 명시.
- ONNX 변환본: onnx-community/clip-vit-base-patch32-ONNX (동일 가중치)
  에서 vision subgraph만 추출해 text encoder를 제외한다.
- 전처리: 이미지 검증(형식/크기/pixel/EXIF/투명도) → head-aware crop
  (face bbox가 있을 때) → 공식 preprocessor (resize shortest 224 bicubic,
  center crop 224, mean/std 정규화).

무결성 원칙 (fail-closed):
- 모든 검증 실패는 오류코드를 가진 PipelineError 예외로 보고한다.
- subjectGroup 단위 4 split (train/val/calibration/test) 분리. split을
  가로지르는 pair는 학습/평가에서 제외하고 제외 건수를 항상 보고한다.
- train pair / val pair / calibration anchor가 부족하면 대체 데이터로
  메우지 않고 INSUFFICIENT_* 오류로 중단한다.
- calibration은 calibration split anchor만 사용한다.
- embedding cache key는 imageSha256 + encoderId/revision/checksum +
  quant + preprocessing + crop + featureSchema를 모두 포함하고, cache
  hit는 sidecar metadata와 embedding 자체를 검증한 뒤에만 사용한다.

명령 (기존 CLI 호환 유지 + 신규):
  setup / download / validate / split / embed / prototype / train-linear /
  train-mlp / calibrate / evaluate / export / verify / label / all / smoke /
  bench / golden-fixture / semantic-bank / ablation / quant-compare

데이터 형식:
  dataset.json: {"samples": [{"id", "imageRef", "subjectGroupId", "gender",
    "tier", "sourceType", "usagePermission", "faceBbox"?}],
    "pairs": [{"aId", "bId", "label": 1|0.5|0|"skip"}],
    "anchors": [{"id", "score": 0..100}]}
  faceBbox: [x, y, width, height] (0..1 normalized) 또는
    {"x", "y", "width", "height", "coordinateSpace": "normalized"|"pixel"}
  embeddings.json: {"<sampleId>": [768 floats]} 또는 {"embeddings": {...}}
    (기본 SigLIP2 768d; clip-vit-b-32 명시 시 512d)
  text-embeddings.json: {"<prompt>": [768 floats]} 또는
    {"embeddings": {...}} 또는 [{"prompt", "embedding"}]
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import os
import sys
import tempfile
import time
import urllib.request
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from encoder_contract import (  # noqa: E402
    CROP_PAD, CROP_VERSION, ENCODERS, LOCAL_FEATURE_KEYS, get_encoder)

ROOT = Path(__file__).resolve().parent
MODELS = ROOT / "models"

SCHEMA_VERSION = "clip-artifact-v1"
FEATURE_SCHEMA_VERSION = "clip-feature-v1"
SEMANTIC_BANK_VERSION = "semantic-bank-v2"
SEMANTIC_PROMPT_VERSION = "semantic-prompts-v2"
ABLATION_VERSION = "ablation-v1"
GOLDEN_FIXTURE_VERSION = "golden-fixture-v1"
EMBEDDING_DIM = 768  # 기본 SigLIP2; set_encoder()가 계약 dim으로 교체
SPLIT_NAMES = ("train", "val", "calibration", "test")
SPLIT_RATIOS = {"train": 0.60, "val": 0.15, "calibration": 0.10, "test": 0.15}
MIN_TRAIN_PAIRS = 10
MIN_VAL_PAIRS = 1
MIN_CALIBRATION_ANCHORS = 5
MIN_TEST_PAIRS = 1
GENDERS = ("male", "female")
TIERS = ("positive", "ordinary", "unlabeled")
SOURCE_TYPES = ("real", "synthetic")

IMAGE_LIMITS = {
    "formats": ("JPEG", "PNG", "WEBP"),
    "maxBytes": 20 * 1024 * 1024,
    "minDimension": 32,
    "maxDimension": 8192,
    "maxPixels": 40_000_000,
    "alphaBackground": [255, 255, 255],
    "exifTranspose": True,
    "validationVersion": "image-validation-v1",
}
# head-crop-v1: inference_worker와 동일 패딩/반올림 (golden parity).
# 구 head-aware-v1(0.45/0.60/0.40)은 추론 crop과 달라 폐기했다.
CROP_CONFIG = {
    "mode": "auto",  # auto | head-aware | center
    "version": CROP_VERSION,
    "marginLeftRatio": CROP_PAD["left"],
    "marginRightRatio": CROP_PAD["right"],
    "marginTopRatio": CROP_PAD["top"],
    "marginBottomRatio": CROP_PAD["bottom"],
    "targetAspect": 1.0,
    "noFaceBboxMode": "center-square",
}

MANIFEST = {
    "modelId": "openai/clip-vit-base-patch32",
    "revision": "3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268",
    "onnxSource": "onnx-community/clip-vit-base-patch32-ONNX",
    "onnxRevision": "b318363e9c2fe791fd691d44862bb4cd4d7accc5",
    "embeddingDim": 512,
    "preprocessing": {"size": 224, "crop": "center", "resample": "bicubic",
                      "mean": [0.48145466, 0.4578275, 0.40821073],
                      "std": [0.26862954, 0.26130258, 0.27577711]},
    "preprocessingVersion": "clip-official-224-v1",
    "featureSchemaVersion": FEATURE_SCHEMA_VERSION,
    "license": "MIT (OpenAI CLIP code/weights repo); model card: deployed use out of scope",
    "deploymentRestriction": "RESEARCH_ONLY — production 사용 전 Owner 승인 + 호환 Encoder 교체 필요",
    "productionAlternativeCandidates": [
        "laion/CLIP-ViT-B-32-laion2B-s34B-b79K (OpenCLIP, 동일 512d)",
        "google/siglip-base-patch16-224 (Apache-2.0, 768d — head 재학습 필요)"],
    "runtime": "onnxruntime CPU (server). 브라우저는 INT8 89MB 다운로드 부담으로 제외",
    "files": {
        "clip-full-fp32.onnx": "42b5dac8f0a73e45b1626ae7a69b41a4bc111c6fe1edafcceda8c2a5506dc6db",
        "clip-full-int8.onnx": "e9e11b14846e5780951056dd1b7ce823157778442770d67b438d8b1d120daf7d",
        "clip-vision-fp32.onnx": "c165954d4cf2d9062a686a8e60042409a981d75dc523783cb8169275b6c73aa1",
        "clip-vision-int8.onnx": "e31d4bd3bd7146afab574da416f7dc9289101b10a10d1d4638a7c520ab408f32",
    },
}
URLS = {
    "clip-full-fp32.onnx": f"https://huggingface.co/{MANIFEST['onnxSource']}/resolve/{MANIFEST['onnxRevision']}/onnx/model.onnx",
    "clip-full-int8.onnx": f"https://huggingface.co/{MANIFEST['onnxSource']}/resolve/{MANIFEST['onnxRevision']}/onnx/model_int8.onnx",
}

# 기본 encoder는 production 후보 SigLIP2다. CLIP은 연구용으로
# --encoder clip-vit-b-32를 명시할 때만 쓴다 (RESEARCH_ONLY).
DEFAULT_ENCODER = "siglip2-base-patch16-224"
ENCODER_ID = DEFAULT_ENCODER
CONTRACT = ENCODERS[ENCODER_ID]
_CLIP_MANIFEST = MANIFEST


def _manifest_files(contract):
    """provision manifest에서 파일 checksum을 읽는다 (없으면 빈 dict)."""
    for name in (f"manifest-{contract['encoderId']}.json", "manifest.json"):
        path = MODELS / name
        if path.exists():
            try:
                data = json.loads(path.read_text())
            except Exception:
                continue
            if data.get("modelId") in (None, contract["modelId"]):
                out = {}
                for k, v in (data.get("files") or {}).items():
                    out[k] = v.get("sha256") if isinstance(v, dict) else v
                return out
    return {}


def set_encoder(encoder_id):
    """활성 encoder 계약 전환. dim/전처리/manifest가 함께 바뀐다.
    학습·추론·semantic·ablation이 같은 계약을 쓰도록 프로세스 전역으로 둔다."""
    global ENCODER_ID, CONTRACT, EMBEDDING_DIM, MANIFEST
    CONTRACT = get_encoder(encoder_id)
    ENCODER_ID = encoder_id
    EMBEDDING_DIM = CONTRACT["embeddingDim"]
    if encoder_id == "clip-vit-b-32":
        MANIFEST = _CLIP_MANIFEST
    else:
        MANIFEST = {
            "encoderId": CONTRACT["encoderId"],
            "modelId": CONTRACT["modelId"],
            "revision": CONTRACT["revision"],
            "onnxSource": CONTRACT["onnxSource"],
            "onnxRevision": CONTRACT["onnxRevision"],
            "embeddingDim": EMBEDDING_DIM,
            "preprocessing": CONTRACT["preprocessing"],
            "preprocessingVersion": CONTRACT["preprocessingVersion"],
            "cropVersion": CROP_VERSION,
            "license": CONTRACT["license"],
            "deploymentRestriction": CONTRACT["deploymentRestriction"],
            "files": _manifest_files(CONTRACT),
        }
    return CONTRACT


set_encoder(DEFAULT_ENCODER)


# ---------- 오류 (오류코드 명시 예외) ----------
class PipelineError(Exception):
    """오류코드를 가진 명시적 예외. code가 기계 판독 가능한 계약이다."""

    def __init__(self, code, message, details=None):
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.details = details or {}

    def to_dict(self):
        return {"error": self.code, "message": self.message,
                "details": to_jsonable(self.details)}


class DatasetIntegrityError(PipelineError):
    pass


class InsufficientDataError(PipelineError):
    pass


class ImageValidationError(PipelineError):
    pass


class CacheError(PipelineError):
    pass


class ArtifactError(PipelineError):
    pass


def _fail(cls, code, message, details=None):
    raise cls(code, message, details)


# ---------- canonical JSON / atomic write / hash ----------
def to_jsonable(obj):
    if obj is None or isinstance(obj, (str, bool, int)):
        return obj
    if isinstance(obj, float):
        if not math.isfinite(obj):
            _fail(ArtifactError, "NON_FINITE_VALUE", f"non-finite float: {obj}")
        return obj
    if isinstance(obj, dict):
        return {str(k): to_jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [to_jsonable(v) for v in obj]
    if isinstance(obj, (set, frozenset)):
        return sorted(to_jsonable(v) for v in obj)
    if isinstance(obj, Path):
        return str(obj)
    if isinstance(obj, np.ndarray):
        return to_jsonable(obj.tolist())
    if isinstance(obj, np.generic):
        return to_jsonable(obj.item())
    _fail(ArtifactError, "NOT_JSON_SERIALIZABLE", f"cannot canonicalize {type(obj).__name__}")


def canonical_json(obj) -> bytes:
    """sort-keys + 공백 없음 + UTF-8. checksum의 canonical 표현."""
    return json.dumps(to_jsonable(obj), sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False).encode("utf-8")


def canonical_sha256(obj) -> str:
    return hashlib.sha256(canonical_json(obj)).hexdigest()


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def atomic_write_bytes(path, data: bytes):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_json(path, obj):
    text = json.dumps(to_jsonable(obj), ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    atomic_write_bytes(path, text.encode("utf-8"))


def _read_json_file(path, *, not_found_code, invalid_code, what):
    p = Path(path)
    if not p.exists():
        _fail(PipelineError, not_found_code, f"{what} 없음: {path}", {"path": str(path)})
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError) as e:
        _fail(PipelineError, invalid_code, f"{what} 읽기 실패: {e}", {"path": str(path)})
    except json.JSONDecodeError as e:
        _fail(PipelineError, invalid_code, f"{what} JSON 파싱 실패: {e}", {"path": str(path)})


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def _sigmoid(x):
    if x >= 0:
        return 1.0 / (1.0 + math.exp(-x))
    e = math.exp(x)
    return e / (1.0 + e)


def l2(v):
    v = np.asarray(v, dtype=np.float64)
    n = np.linalg.norm(v)
    return v / n if n else v


# ---------- 이미지 검증 / head-aware crop / 전처리 ----------
def parse_face_bbox(value):
    """faceBbox를 정규화된 dict로 변환. 형식 오류는 오류코드 예외."""
    if value is None:
        return None
    space = "normalized"
    if isinstance(value, (list, tuple)):
        if len(value) != 4 or not all(_is_number(v) for v in value):
            _fail(DatasetIntegrityError, "INVALID_FACE_BBOX",
                  f"faceBbox list는 [x,y,width,height] 숫자 4개여야 함: {value!r}")
        x, y, w, h = (float(v) for v in value)
    elif isinstance(value, dict):
        space = value.get("coordinateSpace", "normalized")
        if space not in ("normalized", "pixel"):
            _fail(DatasetIntegrityError, "INVALID_FACE_BBOX",
                  f"coordinateSpace는 normalized|pixel: {space!r}")
        w = value.get("width", value.get("w"))
        h = value.get("height", value.get("h"))
        x, y = value.get("x"), value.get("y")
        if not all(_is_number(v) for v in (x, y, w, h)):
            _fail(DatasetIntegrityError, "INVALID_FACE_BBOX",
                  f"faceBbox dict는 x/y/width/height 숫자 필수: {value!r}")
        x, y, w, h = float(x), float(y), float(w), float(h)
    else:
        _fail(DatasetIntegrityError, "INVALID_FACE_BBOX", f"faceBbox 형식 오류: {value!r}")
    if w <= 0 or h <= 0 or x < 0 or y < 0:
        _fail(DatasetIntegrityError, "INVALID_FACE_BBOX",
              f"faceBbox는 x,y>=0, width,height>0 필수: {value!r}")
    if space == "normalized" and (x + w > 1.0 + 1e-6 or y + h > 1.0 + 1e-6):
        _fail(DatasetIntegrityError, "FACE_BBOX_OUT_OF_BOUNDS",
              f"normalized faceBbox가 이미지 범위를 벗어남: {value!r}")
    return {"x": x, "y": y, "width": w, "height": h, "coordinateSpace": space}


def validate_image_bytes(data: bytes, source="<bytes>"):
    """형식/크기/pixel/EXIF/RGB/투명도 검증 후 RGB PIL Image와 info 반환.

    투명 픽셀은 흰 배경에 합성한다 (alphaBackground가 preprocessing
    config와 cache key에 포함되므로 결정적이다)."""
    from PIL import Image, ImageOps

    if not data:
        _fail(ImageValidationError, "IMAGE_EMPTY", f"빈 이미지: {source}", {"source": str(source)})
    if len(data) > IMAGE_LIMITS["maxBytes"]:
        _fail(ImageValidationError, "IMAGE_TOO_LARGE_BYTES",
              f"이미지 {len(data)} bytes > 상한 {IMAGE_LIMITS['maxBytes']}: {source}",
              {"source": str(source), "sizeBytes": len(data)})
    try:
        probe = Image.open(io.BytesIO(data))
        fmt, (ow, oh), mode = probe.format, probe.size, probe.mode
    except Exception as e:
        _fail(ImageValidationError, "IMAGE_DECODE_FAILED",
              f"이미지 헤더를 읽을 수 없음: {source}: {e}", {"source": str(source)})
    if fmt not in IMAGE_LIMITS["formats"]:
        _fail(ImageValidationError, "IMAGE_FORMAT_UNSUPPORTED",
              f"지원 형식 {IMAGE_LIMITS['formats']} 아님: {fmt} ({source})",
              {"source": str(source), "format": fmt})
    if ow < IMAGE_LIMITS["minDimension"] or oh < IMAGE_LIMITS["minDimension"]:
        _fail(ImageValidationError, "IMAGE_DIMENSIONS_TOO_SMALL",
              f"이미지 {ow}x{oh} < 최소 {IMAGE_LIMITS['minDimension']}px: {source}",
              {"source": str(source), "width": ow, "height": oh})
    if ow > IMAGE_LIMITS["maxDimension"] or oh > IMAGE_LIMITS["maxDimension"]:
        _fail(ImageValidationError, "IMAGE_DIMENSIONS_TOO_LARGE",
              f"이미지 {ow}x{oh} > 최대 {IMAGE_LIMITS['maxDimension']}px: {source}",
              {"source": str(source), "width": ow, "height": oh})
    if ow * oh > IMAGE_LIMITS["maxPixels"]:
        _fail(ImageValidationError, "IMAGE_TOO_MANY_PIXELS",
              f"이미지 {ow}x{oh}={ow * oh} pixels > 상한 {IMAGE_LIMITS['maxPixels']}: {source}",
              {"source": str(source), "width": ow, "height": oh})
    try:
        probe.verify()
        img = Image.open(io.BytesIO(data))
        exif = img.getexif()
        orientation = exif.get(274) if exif else None
        img = ImageOps.exif_transpose(img)
        img.load()
    except PipelineError:
        raise
    except Exception as e:
        _fail(ImageValidationError, "IMAGE_DECODE_FAILED",
              f"이미지 디코드 실패 (손상/절단 의심): {source}: {e}", {"source": str(source)})
    has_alpha = img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info)
    transparent_ratio = 0.0
    composited = False
    if has_alpha:
        rgba = img.convert("RGBA")
        alpha = np.asarray(rgba)[:, :, 3]
        transparent_ratio = float(np.mean(alpha < 255))
        if transparent_ratio > 0:
            bg = Image.new("RGB", rgba.size, tuple(IMAGE_LIMITS["alphaBackground"]))
            bg.paste(rgba, mask=rgba.split()[3])
            img = bg
            composited = True
        else:
            img = rgba.convert("RGB")
    elif img.mode != "RGB":
        img = img.convert("RGB")
    if img.size[0] < IMAGE_LIMITS["minDimension"] or img.size[1] < IMAGE_LIMITS["minDimension"]:
        _fail(ImageValidationError, "IMAGE_DIMENSIONS_TOO_SMALL",
              f"EXIF 적용 후 이미지 {img.size} 가 최소 크기 미만: {source}",
              {"source": str(source), "width": img.size[0], "height": img.size[1]})
    info = {
        "source": str(source),
        "imageSha256": hashlib.sha256(data).hexdigest(),
        "sizeBytes": len(data),
        "format": fmt,
        "originalWidth": ow, "originalHeight": oh, "originalMode": mode,
        "width": img.size[0], "height": img.size[1], "mode": img.mode,
        "exifOrientation": orientation,
        "exifTransposed": orientation not in (None, 1),
        "hasAlpha": bool(has_alpha),
        "transparentPixelRatio": transparent_ratio,
        "alphaCompositedOnWhite": composited,
    }
    return img, info


def validate_image(path):
    p = Path(path)
    if not p.exists():
        _fail(ImageValidationError, "IMAGE_NOT_FOUND", f"이미지 없음: {path}", {"path": str(path)})
    try:
        data = p.read_bytes()
    except OSError as e:
        _fail(ImageValidationError, "IMAGE_READ_FAILED", f"이미지 읽기 실패: {path}: {e}",
              {"path": str(path)})
    return validate_image_bytes(data, source=str(path))


def _face_bbox_px(bbox, width, height):
    b = parse_face_bbox(bbox)
    if b is None:
        return None
    if b["coordinateSpace"] == "normalized":
        x, y = b["x"] * width, b["y"] * height
        w, h = b["width"] * width, b["height"] * height
    else:
        x, y, w, h = b["x"], b["y"], b["width"], b["height"]
        if x + w > width + 1e-6 or y + h > height + 1e-6:
            _fail(DatasetIntegrityError, "FACE_BBOX_OUT_OF_BOUNDS",
                  f"pixel faceBbox가 이미지 {width}x{height} 범위를 벗어남: {bbox!r}")
    return {"x": x, "y": y, "width": w, "height": h}


def head_aware_crop(img, face_bbox=None, crop_config=None):
    """face bbox 기반 head crop. 반환: (cropped RGB image, crop_info).

    얼굴 상자에서 좌우 marginXRatio, 위 marginTopRatio(머리카락),
    아래 marginBottomRatio(턱/목)만큼 확장한 뒤 정사각형으로 만들고
    이미지 안으로 shift-clamp한다. bbox가 없고 mode=auto이면 center
    square를 쓰되 appliedMode에 그 사실을 명시한다. mode=head-aware에서
    bbox가 없으면 FACE_BBOX_REQUIRED로 중단한다."""
    cfg = {**CROP_CONFIG, **(crop_config or {})}
    mode = cfg["mode"]
    if mode not in ("auto", "head-aware", "center"):
        _fail(PipelineError, "INVALID_CROP_MODE", f"crop mode는 auto|head-aware|center: {mode!r}")
    width, height = img.size
    face_px = _face_bbox_px(face_bbox, width, height) if face_bbox is not None else None
    if mode == "head-aware" and face_px is None:
        _fail(PipelineError, "FACE_BBOX_REQUIRED",
              "crop mode=head-aware 인데 faceBbox가 없음")
    if mode == "center" or face_px is None:
        side = min(width, height)
        left, top = (width - side) // 2, (height - side) // 2
        box = (left, top, left + side, top + side)
        applied = "center" if mode == "center" else "center-no-face-bbox"
    else:
        fx, fy, fw, fh = face_px["x"], face_px["y"], face_px["width"], face_px["height"]
        ex0 = fx - cfg.get("marginLeftRatio", CROP_PAD["left"]) * fw
        ex1 = fx + fw + cfg.get("marginRightRatio", CROP_PAD["right"]) * fw
        ey0 = fy - cfg["marginTopRatio"] * fh
        ey1 = fy + fh + cfg["marginBottomRatio"] * fh
        side = max(ex1 - ex0, ey1 - ey0)
        side = min(side, float(min(width, height)))
        # worker head_crop_box와 동일: ceil side + floor 중심, 정사각형 보장
        side_px = int(math.ceil(side))
        cx, cy = (ex0 + ex1) / 2, (ey0 + ey1) / 2
        left = int(min(max(math.floor(cx - side_px / 2), 0), width - side_px))
        top = int(min(max(math.floor(cy - side_px / 2), 0), height - side_px))
        box = (left, top, left + side_px, top + side_px)
        applied = "head-aware"
    cropped = img.crop(box)
    info = {
        "requestedMode": mode,
        "appliedMode": applied,
        "version": cfg["version"],
        "imageSize": [width, height],
        "faceBboxPx": face_px,
        "cropBoxPx": list(box),
        "cropSize": list(cropped.size),
        "faceWidthRatioInCrop": (face_px["width"] / cropped.size[0]) if face_px else None,
    }
    return cropped, info


def preprocess(img):
    """계약 전처리 (inference_worker.preprocess와 동일 수학, golden parity).
    CLIP: shortest 224 bicubic → center crop. SigLIP2: 224x224 bilinear."""
    from PIL import Image

    if img.mode != "RGB":
        _fail(ImageValidationError, "IMAGE_MODE_NOT_RGB",
              f"preprocess 입력은 RGB여야 함 (validate_image 경유): {img.mode}")
    pre = CONTRACT["preprocessing"]
    size = int(pre["size"])
    resample = Image.BICUBIC if pre["resample"] == "bicubic" else Image.BILINEAR
    mean = np.array(pre["mean"], dtype=np.float32)
    std = np.array(pre["std"], dtype=np.float32)
    w, h = img.size
    if min(w, h) < 1:
        _fail(ImageValidationError, "IMAGE_DIMENSIONS_TOO_SMALL", f"이미지 크기 오류: {img.size}")
    if pre["crop"] == "center":
        scale = size / min(w, h)
        img = img.resize((max(size, round(w * scale)),
                          max(size, round(h * scale))), resample)
        w, h = img.size
        l, t = (w - size) // 2, (h - size) // 2
        cropped = img.crop((l, t, l + size, t + size))
    else:
        cropped = img.resize((size, size), resample)
    a = np.asarray(cropped, dtype=np.float32) / 255.0
    return ((a - mean) / std).transpose(2, 0, 1)[None]


# ---------- feature config / embedding cache ----------
def feature_config(quant="fp32", crop_config=None, layout=None):
    if quant not in ("fp32", "int8"):
        _fail(PipelineError, "INVALID_QUANTIZATION", f"quant는 fp32|int8: {quant!r}")
    if ENCODER_ID == "clip-vit-b-32":
        model_file = f"clip-vision-{quant}.onnx"
    else:
        if quant != "fp32":
            _fail(PipelineError, "INVALID_QUANTIZATION",
                  f"{ENCODER_ID}는 fp32 자산만 provisioning됨: {quant!r}")
        model_file = CONTRACT["visionFile"]
    files = _manifest_files(CONTRACT) or MANIFEST.get("files") or {}
    return {
        "encoderId": ENCODER_ID,
        "modelId": MANIFEST["modelId"],
        "encoderRevision": MANIFEST["revision"],
        "onnxSource": MANIFEST["onnxSource"],
        "onnxRevision": MANIFEST["onnxRevision"],
        "modelFile": model_file,
        "modelChecksum": files.get(model_file),
        "quant": quant,
        "layout": layout or {"semantic": False, "local": False},
        "preprocessing": {
            **MANIFEST["preprocessing"],
            "version": MANIFEST["preprocessingVersion"],
            "exifTranspose": IMAGE_LIMITS["exifTranspose"],
            "alphaBackground": IMAGE_LIMITS["alphaBackground"],
            "imageValidationVersion": IMAGE_LIMITS["validationVersion"],
        },
        "crop": {**CROP_CONFIG, **(crop_config or {})},
        "featureSchemaVersion": FEATURE_SCHEMA_VERSION,
        "embeddingDim": EMBEDDING_DIM,
        "normalization": "l2",
    }


def cache_key_material(image_sha256, config, crop_info):
    """cache key 입력 전체. 어느 하나라도 바뀌면 다른 cache entry다."""
    return {
        "imageSha256": image_sha256,
        "encoderId": config["encoderId"],
        "encoderRevision": config["encoderRevision"],
        "onnxSource": config["onnxSource"],
        "onnxRevision": config["onnxRevision"],
        "modelChecksum": config["modelChecksum"],
        "quant": config["quant"],
        "preprocessing": config["preprocessing"],
        "crop": {"config": config["crop"],
                 "appliedMode": crop_info["appliedMode"],
                 "cropBoxPx": crop_info["cropBoxPx"],
                 "faceBboxPx": crop_info["faceBboxPx"]},
        "featureSchemaVersion": config["featureSchemaVersion"],
        "embeddingDim": config["embeddingDim"],
        "normalization": config["normalization"],
    }


def cache_key(image_sha256, config, crop_info):
    return canonical_sha256(cache_key_material(image_sha256, config, crop_info))


def _read_cache(cache_dir, key, material):
    """hit 검증: sidecar metadata 일치 + npy checksum + shape/finite/norm.

    반환 (embedding|None, status) — status: hit|miss|invalid:<사유>.
    invalid entry는 절대 사용하지 않고 호출 측이 재계산해 덮어쓴다."""
    npy_path = Path(cache_dir) / f"{key}.npy"
    meta_path = Path(cache_dir) / f"{key}.json"
    if not npy_path.exists() and not meta_path.exists():
        return None, "miss"
    if not npy_path.exists() or not meta_path.exists():
        return None, "invalid:incomplete-entry"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None, "invalid:metadata-unreadable"
    if meta.get("cacheKey") != key or canonical_json(meta.get("keyMaterial")) != canonical_json(material):
        return None, "invalid:key-material-mismatch"
    try:
        raw = npy_path.read_bytes()
    except OSError:
        return None, "invalid:embedding-unreadable"
    if hashlib.sha256(raw).hexdigest() != meta.get("embeddingSha256"):
        return None, "invalid:embedding-checksum-mismatch"
    try:
        arr = np.load(io.BytesIO(raw), allow_pickle=False)
    except Exception:
        return None, "invalid:embedding-decode-failed"
    if arr.shape != (EMBEDDING_DIM,) or not np.issubdtype(arr.dtype, np.floating):
        return None, "invalid:embedding-shape-or-dtype"
    arr = np.asarray(arr, dtype=np.float64)
    if not np.all(np.isfinite(arr)):
        return None, "invalid:embedding-non-finite"
    norm = float(np.linalg.norm(arr))
    if not (0.999 <= norm <= 1.001):
        return None, "invalid:embedding-norm"
    return arr / norm, "hit"


def _write_cache(cache_dir, key, material, embedding):
    buf = io.BytesIO()
    np.save(buf, np.asarray(embedding, dtype=np.float64))
    raw = buf.getvalue()
    atomic_write_bytes(Path(cache_dir) / f"{key}.npy", raw)
    meta = {"cacheKey": key, "keyMaterial": material,
            "embeddingSha256": hashlib.sha256(raw).hexdigest(),
            "shape": [EMBEDDING_DIM], "dtype": "float64",
            "norm": float(np.linalg.norm(embedding))}
    atomic_write_json(Path(cache_dir) / f"{key}.json", meta)


def load_session(quant="fp32", verify_checksum=True, model_file=None):
    import onnxruntime as ort

    if quant not in ("fp32", "int8"):
        _fail(PipelineError, "INVALID_QUANTIZATION", f"quant는 fp32|int8: {quant!r}")
    name = model_file or (
        f"clip-vision-{quant}.onnx" if ENCODER_ID == "clip-vit-b-32"
        else CONTRACT["visionFile"])
    p = MODELS / name
    if not p.exists():
        _fail(PipelineError, "MODEL_NOT_FOUND",
              "모델 없음: 먼저 `provision_encoder.py --encoder "
              f"{ENCODER_ID}` 실행", {"path": str(p)})
    if verify_checksum:
        files = _manifest_files(CONTRACT) or MANIFEST.get("files") or {}
        want = files.get(p.name)
        if want:
            got = sha256(p)
            if got != want:
                _fail(PipelineError, "MODEL_CHECKSUM_MISMATCH",
                      f"모델 checksum 불일치 {p.name}: {got} != {want}",
                      {"path": str(p)})
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    return ort.InferenceSession(str(p), sess_options=opts,
                                providers=["CPUExecutionProvider"])


def run_vision_session(sess, pixel_values):
    """pooler/image_embeds 2D 출력을 골라 embedding 1개를 반환한다."""
    outputs = sess.get_outputs()
    chosen = None
    for out in outputs:
        shape = out.shape or []
        if len(shape) == 2 and shape[-1] == EMBEDDING_DIM:
            chosen = out.name
            if out.name in ("pooler_output", "image_embeds"):
                break
    if chosen is None:
        chosen = outputs[0].name
    return sess.run([chosen], {"pixel_values": pixel_values})[0][0]


def _validate_encoder_output(y, source):
    arr = np.asarray(y, dtype=np.float64).reshape(-1)
    if arr.shape != (EMBEDDING_DIM,):
        _fail(PipelineError, "ENCODER_OUTPUT_INVALID",
              f"encoder 출력 shape {arr.shape} != ({EMBEDDING_DIM},): {source}")
    if not np.all(np.isfinite(arr)) or np.linalg.norm(arr) == 0:
        _fail(PipelineError, "ENCODER_OUTPUT_INVALID",
              f"encoder 출력이 non-finite 또는 zero-norm: {source}")
    return arr / np.linalg.norm(arr)


def embed_images(paths, quant="fp32", face_bboxes=None, crop_config=None,
                 cache_dir=None, encoder=None, return_report=False):
    """이미지 검증 → head-aware crop → cache(검증된 hit만) → encoder.

    encoder: PIL Image -> embedding vector callable (테스트 주입용). None이면
    ONNX session을 cache miss가 있을 때만 lazy load한다."""
    config = feature_config(quant, crop_config)
    cache_dir = Path(cache_dir) if cache_dir else ROOT / "data" / "embedding-cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    bboxes = list(face_bboxes) if face_bboxes is not None else [None] * len(paths)
    if len(bboxes) != len(paths):
        _fail(PipelineError, "FACE_BBOX_COUNT_MISMATCH",
              f"face_bboxes {len(bboxes)}개 != paths {len(paths)}개")
    sess = None
    out, details = [], []
    hits = misses = invalid = 0
    for path, bbox in zip(paths, bboxes):
        img, info = validate_image(path)
        cropped, crop_info = head_aware_crop(img, bbox, config["crop"])
        material = cache_key_material(info["imageSha256"], config, crop_info)
        key = canonical_sha256(material)
        cached, status = _read_cache(cache_dir, key, material)
        if cached is not None:
            hits += 1
            out.append(cached)
        else:
            if status == "miss":
                misses += 1
            else:
                invalid += 1
            if encoder is not None:
                y = encoder(cropped)
            else:
                if sess is None:
                    sess = load_session(quant)
                y = run_vision_session(sess, preprocess(cropped))
            emb = _validate_encoder_output(y, str(path))
            _write_cache(cache_dir, key, material, emb)
            out.append(emb)
        details.append({"path": str(path), "image": info, "crop": crop_info,
                        "cacheKey": key, "cacheStatus": status})
    report = {"cacheHits": hits, "cacheMisses": misses,
              "invalidCacheEntries": invalid, "featureConfig": config,
              "details": details}
    return (out, report) if return_report else out


def embed_samples(samples, quant="fp32", crop_config=None, cache_dir=None,
                  encoder=None, return_report=False):
    paths = [s["imageRef"] for s in samples]
    bboxes = [s.get("faceBbox") for s in samples]
    embs, report = embed_images(paths, quant, bboxes, crop_config,
                                cache_dir, encoder, return_report=True)
    by_id = {s["id"]: e for s, e in zip(samples, embs)}
    return (by_id, report) if return_report else by_id


# ---------- dataset 무결성 ----------
def load_dataset(path):
    d = _read_json_file(path, not_found_code="DATASET_NOT_FOUND",
                        invalid_code="DATASET_INVALID_JSON", what="dataset")
    if not isinstance(d, dict) or not isinstance(d.get("samples"), list):
        _fail(DatasetIntegrityError, "DATASET_SCHEMA_INVALID",
              "dataset은 {samples: [...], pairs: [...], anchors: [...]} 형식이어야 함",
              {"path": str(path)})
    pairs, anchors = d.get("pairs", []), d.get("anchors", [])
    if not isinstance(pairs, list) or not isinstance(anchors, list):
        _fail(DatasetIntegrityError, "DATASET_SCHEMA_INVALID",
              "pairs/anchors는 list여야 함", {"path": str(path)})
    return d["samples"], pairs, anchors


def validate_dataset(samples, pairs, anchors):
    """무결성 검증. 모든 문제를 수집해 오류코드 목록과 함께 예외를 던진다.

    반환: report dict (counts/byTier/byGender/synthetic/warnings)."""
    errors, warnings = [], []

    def err(code, where, message):
        errors.append({"code": code, "where": where, "message": message})

    if not isinstance(samples, list) or not samples:
        err("DATASET_EMPTY", "samples", "samples가 비어 있음")
        samples = samples if isinstance(samples, list) else []
    ids, seen_image_ref, seen_image_sha = {}, {}, {}
    for i, s in enumerate(samples):
        where = f"samples[{i}]"
        if not isinstance(s, dict):
            err("SAMPLE_SCHEMA_INVALID", where, "sample은 object여야 함")
            continue
        sid = s.get("id")
        if not isinstance(sid, str) or not sid.strip():
            err("INVALID_SAMPLE_ID", where, "id는 비어 있지 않은 문자열 필수")
            continue
        where = f"sample:{sid}"
        if sid in ids:
            err("DUPLICATE_SAMPLE_ID", where, f"중복 id: {sid}")
        ids[sid] = s
        if not isinstance(s.get("imageRef"), str) or not s["imageRef"].strip():
            err("INVALID_IMAGE_REF", where, "imageRef는 비어 있지 않은 문자열 필수")
        if not isinstance(s.get("subjectGroupId"), str) or not s["subjectGroupId"].strip():
            err("MISSING_SUBJECT_GROUP", where, "subjectGroupId 필수 (split leakage 방지)")
        if s.get("gender") not in GENDERS:
            err("INVALID_GENDER", where, f"gender는 {GENDERS}: {s.get('gender')!r}")
        if s.get("tier") not in TIERS:
            err("INVALID_TIER", where, f"tier는 {TIERS}: {s.get('tier')!r}")
        if s.get("sourceType") not in SOURCE_TYPES:
            err("INVALID_SOURCE_TYPE", where,
                f"sourceType은 {SOURCE_TYPES}: {s.get('sourceType')!r}")
        if not isinstance(s.get("usagePermission"), str) or not s["usagePermission"].strip():
            err("MISSING_USAGE_PERMISSION", where,
                "usagePermission 필수 (권한 없는 사진 금지)")
        if s.get("faceBbox") is not None:
            try:
                parse_face_bbox(s["faceBbox"])
            except PipelineError as e:
                err(e.code, where, e.message)
        ref, grp = s.get("imageRef"), s.get("subjectGroupId")
        if isinstance(ref, str) and isinstance(grp, str):
            if ref in seen_image_ref and seen_image_ref[ref] != grp:
                err("DUPLICATE_IMAGE_ACROSS_GROUPS", where,
                    f"같은 imageRef가 다른 subjectGroup에 존재 (leakage): {ref}")
            elif ref in seen_image_ref:
                warnings.append({"code": "DUPLICATE_IMAGE_REF_SAME_GROUP", "where": where,
                                 "message": f"같은 그룹 내 중복 imageRef: {ref}"})
            seen_image_ref[ref] = grp
        sha = s.get("imageSha256")
        if sha is not None:
            if not isinstance(sha, str) or len(sha) != 64:
                err("INVALID_IMAGE_SHA256", where, "imageSha256은 64자 hex여야 함")
            elif sha in seen_image_sha and seen_image_sha[sha] != grp:
                err("DUPLICATE_IMAGE_ACROSS_GROUPS", where,
                    "같은 imageSha256이 다른 subjectGroup에 존재 (leakage)")
            else:
                seen_image_sha[sha] = grp
    seen_pairs = set()
    for i, p in enumerate(pairs):
        where = f"pairs[{i}]"
        if not isinstance(p, dict):
            err("PAIR_SCHEMA_INVALID", where, "pair는 object여야 함")
            continue
        a, b, label = p.get("aId"), p.get("bId"), p.get("label")
        if a not in ids or b not in ids:
            err("PAIR_SAMPLE_NOT_FOUND", where, f"pair 참조 sample 없음: {a!r}, {b!r}")
            continue
        if a == b:
            err("SELF_PAIR", where, f"자기 자신과의 pair 금지: {a}")
        if isinstance(label, bool) or label not in (1, 1.0, 0.5, 0, 0.0, "skip"):
            err("INVALID_PAIR_LABEL", where, f"label은 1|0.5|0|skip: {label!r}")
        key = frozenset((a, b))
        if key in seen_pairs:
            err("DUPLICATE_PAIR", where, f"중복 pair (순서 무관): {a}, {b}")
        seen_pairs.add(key)
    seen_anchors = set()
    for i, a in enumerate(anchors):
        where = f"anchors[{i}]"
        if not isinstance(a, dict):
            err("ANCHOR_SCHEMA_INVALID", where, "anchor는 object여야 함")
            continue
        if a.get("id") not in ids:
            err("ANCHOR_SAMPLE_NOT_FOUND", where, f"anchor 참조 sample 없음: {a.get('id')!r}")
            continue
        if a["id"] in seen_anchors:
            err("DUPLICATE_ANCHOR", where, f"중복 anchor: {a['id']}")
        seen_anchors.add(a["id"])
        if not _is_number(a.get("score")) or not (0 <= float(a["score"]) <= 100):
            err("INVALID_ANCHOR_SCORE", where, f"anchor score는 0..100 숫자: {a.get('score')!r}")
    if errors:
        _fail(DatasetIntegrityError, "DATASET_INTEGRITY_FAILED",
              f"dataset 무결성 오류 {len(errors)}건: "
              + "; ".join(f"{e['code']}@{e['where']}" for e in errors[:10]),
              {"errors": errors, "warnings": warnings})
    valid = [s for s in samples if isinstance(s, dict)]
    return {
        "samples": len(samples), "pairs": len(pairs), "anchors": len(anchors),
        "subjectGroups": len({s["subjectGroupId"] for s in valid}),
        "byTier": {t: sum(1 for s in valid if s["tier"] == t) for t in TIERS},
        "byGender": {g: sum(1 for s in valid if s["gender"] == g) for g in GENDERS},
        "synthetic": sum(1 for s in valid if s["sourceType"] == "synthetic"),
        "withFaceBbox": sum(1 for s in valid if s.get("faceBbox") is not None),
        "warnings": warnings,
    }


def dataset_fingerprint(samples, pairs, anchors):
    return canonical_sha256({"samples": samples, "pairs": pairs, "anchors": anchors})


# ---------- 4 split (subjectGroup 분리) ----------
def split_groups(samples, seed=42, ratios=None):
    """subjectGroup 단위 train/val/calibration/test 분리.

    그룹이 4개 미만이면 어느 split이든 비게 되므로 fail-closed."""
    ratios = dict(ratios or SPLIT_RATIOS)
    if set(ratios) != set(SPLIT_NAMES) or any(r <= 0 for r in ratios.values()) \
            or abs(sum(ratios.values()) - 1.0) > 1e-9:
        _fail(PipelineError, "INVALID_SPLIT_RATIOS",
              f"split 비율은 {SPLIT_NAMES} 합 1.0 필수: {ratios}")
    groups = sorted({s["subjectGroupId"] for s in samples})
    n = len(groups)
    if n < len(SPLIT_NAMES):
        _fail(InsufficientDataError, "INSUFFICIENT_SUBJECT_GROUPS",
              f"4 split에는 subjectGroup 최소 {len(SPLIT_NAMES)}개 필요, 현재 {n}개",
              {"required": len(SPLIT_NAMES), "actual": n})
    rng = np.random.default_rng(seed)
    shuffled = [groups[i] for i in rng.permutation(n)]
    counts = {name: max(1, int(n * ratios[name])) for name in SPLIT_NAMES}
    while sum(counts.values()) > n:
        name = max((k for k in SPLIT_NAMES if counts[k] > 1),
                   key=lambda k: counts[k] - n * ratios[k])
        counts[name] -= 1
    while sum(counts.values()) < n:
        name = max(SPLIT_NAMES, key=lambda k: n * ratios[k] - counts[k])
        counts[name] += 1
    sp, start = {}, 0
    for name in SPLIT_NAMES:
        sp[name] = set(shuffled[start:start + counts[name]])
        start += counts[name]
    for i, a in enumerate(SPLIT_NAMES):
        for b in SPLIT_NAMES[i + 1:]:
            if sp[a] & sp[b]:
                _fail(DatasetIntegrityError, "SPLIT_GROUP_LEAKAGE",
                      f"subjectGroup이 {a}/{b} 양쪽에 존재: {sorted(sp[a] & sp[b])}")
    return sp


def _group_of(samples):
    return {s["id"]: s["subjectGroupId"] for s in samples}


def _split_of_group(sp):
    return {g: name for name in SPLIT_NAMES for g in sp[name]}


def partition_pairs(pairs, samples, sp):
    """split 내부 pair와 cross-split pair(제외 대상)를 분리한다."""
    grp, split_of = _group_of(samples), _split_of_group(sp)
    within = {name: [] for name in SPLIT_NAMES}
    cross = []
    for p in pairs:
        if p["aId"] not in grp or p["bId"] not in grp:
            _fail(DatasetIntegrityError, "PAIR_SAMPLE_NOT_FOUND",
                  f"pair 참조 sample 없음: {p}")
        sa, sb = split_of[grp[p["aId"]]], split_of[grp[p["bId"]]]
        if sa == sb:
            within[sa].append(p)
        else:
            cross.append(p)
    return within, cross


def partition_anchors(anchors, samples, sp):
    grp, split_of = _group_of(samples), _split_of_group(sp)
    within = {name: [] for name in SPLIT_NAMES}
    for a in anchors:
        if a["id"] not in grp:
            _fail(DatasetIntegrityError, "ANCHOR_SAMPLE_NOT_FOUND",
                  f"anchor 참조 sample 없음: {a}")
        within[split_of[grp[a["id"]]]].append(a)
    return within


def _usable_pairs(pairs):
    return [p for p in pairs if p["label"] != "skip"]


def split_report(samples, pairs, anchors, sp, seed=42):
    within, cross = partition_pairs(pairs, samples, sp)
    anchors_by = partition_anchors(anchors, samples, sp)
    grp, split_of = _group_of(samples), _split_of_group(sp)
    cross_by = Counter()
    for p in cross:
        sa, sb = split_of[grp[p["aId"]]], split_of[grp[p["bId"]]]
        key = "|".join(sorted((sa, sb), key=SPLIT_NAMES.index))
        cross_by[key] += 1
    return {
        "seed": seed,
        "ratios": SPLIT_RATIOS,
        "groups": {name: len(sp[name]) for name in SPLIT_NAMES},
        "samples": {name: sum(1 for s in samples if s["subjectGroupId"] in sp[name])
                    for name in SPLIT_NAMES},
        "pairsWithin": {name: len(within[name]) for name in SPLIT_NAMES},
        "usablePairsWithin": {name: len(_usable_pairs(within[name])) for name in SPLIT_NAMES},
        "anchors": {name: len(anchors_by[name]) for name in SPLIT_NAMES},
        "totalPairs": len(pairs),
        "crossSplitPairsExcluded": len(cross),
        "crossSplitPairsBySplitPair": dict(sorted(cross_by.items())),
        "groupLeakage": False,
    }


def _require_count(actual, minimum, code, what, extra=None):
    if actual < minimum:
        _fail(InsufficientDataError, code,
              f"{what} 부족: {actual}개 < 최소 {minimum}개 (대체 데이터로 메우지 않음)",
              {"actual": actual, "required": minimum, **(extra or {})})


# ---------- embeddings 입력 검증 ----------
def validate_embeddings(samples, embs, dim=None):
    """missing/extra/dim/finite/zero-norm 검증 후 L2 정규화 dict 반환."""
    if dim is None:
        dim = EMBEDDING_DIM  # 호출 시점 encoder dim (기본값 바인딩 금지)
    want = {s["id"] for s in samples}
    got = set(embs)
    if want - got:
        _fail(DatasetIntegrityError, "EMBEDDING_MISSING",
              f"embedding 없는 sample {len(want - got)}개: {sorted(want - got)[:10]}",
              {"missing": sorted(want - got)})
    if got - want:
        _fail(DatasetIntegrityError, "EMBEDDING_UNEXPECTED_SAMPLE",
              f"dataset에 없는 embedding {len(got - want)}개: {sorted(got - want)[:10]}",
              {"unexpected": sorted(got - want)})
    out = {}
    for sid in sorted(want):
        arr = np.asarray(embs[sid], dtype=np.float64).reshape(-1)
        if arr.shape != (dim,):
            _fail(DatasetIntegrityError, "EMBEDDING_DIM_MISMATCH",
                  f"{sid}: embedding dim {arr.shape} != ({dim},)", {"sampleId": sid})
        if not np.all(np.isfinite(arr)):
            _fail(DatasetIntegrityError, "EMBEDDING_NON_FINITE",
                  f"{sid}: embedding에 non-finite 값 존재", {"sampleId": sid})
        if np.linalg.norm(arr) == 0:
            _fail(DatasetIntegrityError, "EMBEDDING_ZERO_NORM",
                  f"{sid}: embedding zero-norm", {"sampleId": sid})
        out[sid] = arr / np.linalg.norm(arr)
    return out


def embeddings_fingerprint(embs):
    return canonical_sha256({k: [float(x) for x in np.asarray(v, dtype=np.float64).reshape(-1)]
                             for k, v in sorted(embs.items())})


def load_embeddings_file(path, samples):
    """embeddings.json 로드 + 검증. embed 명령이 쓴 sidecar가 있으면
    fingerprint까지 대조한다. 반환 (embs, provenance dict)."""
    raw = _read_json_file(path, not_found_code="EMBEDDINGS_NOT_FOUND",
                          invalid_code="EMBEDDINGS_INVALID_JSON", what="embeddings")
    if isinstance(raw, dict) and isinstance(raw.get("embeddings"), dict):
        raw = raw["embeddings"]
    if not isinstance(raw, dict):
        _fail(DatasetIntegrityError, "EMBEDDINGS_SCHEMA_INVALID",
              f"embeddings는 {{sampleId: [{EMBEDDING_DIM} floats]}} 형식이어야 함", {"path": str(path)})
    try:
        raw_embs = {k: np.asarray(v, dtype=np.float64) for k, v in raw.items()}
    except (TypeError, ValueError) as e:
        _fail(DatasetIntegrityError, "EMBEDDINGS_SCHEMA_INVALID",
              f"embedding 값이 숫자 배열이 아님: {e}", {"path": str(path)})
    embs = validate_embeddings(samples, raw_embs)
    # 경로는 provenance에 넣지 않는다 (canonical checksum 재현성)
    provenance = {"embeddingSource": "external-embeddings-file",
                  "embeddingsFingerprint": embeddings_fingerprint(raw_embs),
                  "provenanceStatus": "UNVERIFIED_EXTERNAL_EMBEDDINGS"}
    sidecar = Path(str(path) + ".meta.json")
    if sidecar.exists():
        meta = _read_json_file(sidecar, not_found_code="EMBEDDINGS_METADATA_NOT_FOUND",
                               invalid_code="EMBEDDINGS_METADATA_INVALID",
                               what="embeddings metadata")
        if meta.get("embeddingsFingerprint") != provenance["embeddingsFingerprint"]:
            _fail(DatasetIntegrityError, "EMBEDDINGS_METADATA_MISMATCH",
                  "embeddings 파일이 sidecar metadata의 fingerprint와 불일치",
                  {"path": str(path), "sidecar": str(sidecar)})
        provenance.update({"provenanceStatus": "VERIFIED_BY_SIDECAR",
                           "featureConfig": meta.get("featureConfig"),
                           "cache": {k: meta.get(k) for k in
                                     ("cacheHits", "cacheMisses", "invalidCacheEntries")}})
    return embs, provenance


def get_embs(a, samples):
    return get_embs_with_report(a, samples)[0]


def get_embs_with_report(a, samples):
    if getattr(a, "embeddings", None):
        return load_embeddings_file(a.embeddings, samples)
    crop_cfg = {**CROP_CONFIG, "mode": getattr(a, "crop_mode", "auto")}
    embs, report = embed_samples(samples, getattr(a, "quant", "fp32"), crop_cfg,
                                 getattr(a, "cache_dir", None), return_report=True)
    provenance = {"embeddingSource": "clip-encoder",
                  "embeddingsFingerprint": embeddings_fingerprint(embs),
                  "provenanceStatus": "COMPUTED_BY_PIPELINE",
                  "featureConfig": report["featureConfig"],
                  "cache": {k: report[k] for k in
                            ("cacheHits", "cacheMisses", "invalidCacheEntries")}}
    return validate_embeddings(samples, embs), provenance


# ---------- heads (embedding only; 기본 768d) ----------
def prototype(samples, embs):
    """train split sample만으로 만드는 prototype head (호출 측 책임)."""
    def proto(tier, gender=None):
        vs = [embs[s["id"]] for s in samples if s["tier"] == tier
              and (gender is None or s["gender"] == gender)]
        return l2(np.mean(vs, axis=0)).tolist() if vs else None

    head = {"kind": "prototype", "featureDim": EMBEDDING_DIM,
            "positive": {g: proto("positive", g) for g in ("male", "female", None)},
            "ordinary": {g: proto("ordinary", g) for g in ("male", "female", None)}}
    head["positive"]["all"] = head["positive"].pop(None)
    head["ordinary"]["all"] = head["ordinary"].pop(None)
    if head["positive"]["all"] is None or head["ordinary"]["all"] is None:
        _fail(InsufficientDataError, "INSUFFICIENT_PROTOTYPE_SAMPLES",
              "prototype에는 positive/ordinary sample이 모두 필요",
              {"positive": sum(1 for s in samples if s["tier"] == "positive"),
               "ordinary": sum(1 for s in samples if s["tier"] == "ordinary")})
    return head


def _proto_vec(head, tier, gender):
    table = head.get(tier) or {}
    for key in (gender, "all", "null", None):
        if key in table and table[key] is not None:
            return np.asarray(table[key], dtype=np.float64)
    _fail(ArtifactError, "HEAD_PROTOTYPE_MISSING", f"prototype 없음: tier={tier} gender={gender}")


def head_z(head, e, gender=None):
    e = np.asarray(e, dtype=np.float64).reshape(-1)
    kind = head.get("kind") if isinstance(head, dict) else None
    if kind == "linear":
        w = np.asarray(head["weights"], dtype=np.float64).reshape(-1)
        if w.shape != e.shape:
            _fail(ArtifactError, "HEAD_DIM_MISMATCH",
                  f"linear weights dim {w.shape} != embedding dim {e.shape}")
        return float(w @ l2(e))
    if kind == "mlp":
        w1 = np.asarray(head["w1"], dtype=np.float64)
        if w1.ndim != 2 or w1.shape[1] != e.shape[0]:
            _fail(ArtifactError, "HEAD_DIM_MISMATCH",
                  f"mlp w1 shape {w1.shape} != embedding dim {e.shape}")
        h = np.maximum(0, w1 @ l2(e) + np.asarray(head["b1"], dtype=np.float64))
        h = np.maximum(0, np.asarray(head["w2"], dtype=np.float64) @ h
                       + np.asarray(head["b2"], dtype=np.float64))
        return float(np.asarray(head["w3"], dtype=np.float64) @ h + float(head["b3"]))
    if kind == "prototype":
        e = l2(e)
        return float(e @ l2(_proto_vec(head, "positive", gender))
                     - e @ l2(_proto_vec(head, "ordinary", gender)))
    _fail(ArtifactError, "HEAD_KIND_UNSUPPORTED", f"지원하지 않는 head kind: {kind!r}")


def _emb(embs, sid):
    if sid not in embs:
        _fail(DatasetIntegrityError, "EMBEDDING_MISSING", f"embedding 없음: {sid}",
              {"sampleId": sid})
    return embs[sid]


def pair_accuracy(head, pairs, embs, gender_by_id=None):
    ok = tot = 0
    for p in pairs:
        if p["label"] == "skip" or p["label"] == 0.5:
            continue
        ga = (gender_by_id or {}).get(p["aId"])
        gb = (gender_by_id or {}).get(p["bId"])
        za = head_z(head, _emb(embs, p["aId"]), ga)
        zb = head_z(head, _emb(embs, p["bId"]), gb)
        ok += (za > zb) == (p["label"] == 1)
        tot += 1
    return ok / tot if tot else None


def train_head(kind, pairs, embs, val_pairs, epochs=300, lr=0.05, wd=1e-4,
               seed=42, min_train_pairs=1):
    """Bradley-Terry: L=softplus(-(z_pref-z_other)); tie는 label 0.5 BCE, skip 제외.

    usable train pair가 min_train_pairs 미만이면 INSUFFICIENT_TRAIN_PAIRS.
    다른 split pair로 메우는 경로는 없다."""
    if kind not in ("linear", "mlp"):
        _fail(PipelineError, "HEAD_KIND_UNSUPPORTED", f"train 가능한 head는 linear|mlp: {kind!r}")
    usable = _usable_pairs(pairs)
    _require_count(len(usable), min_train_pairs, "INSUFFICIENT_TRAIN_PAIRS",
                   "usable train pair")
    dim = int(np.asarray(_emb(embs, usable[0]["aId"])).reshape(-1).shape[0])
    for p in usable:
        for sid in (p["aId"], p["bId"]):
            if np.asarray(_emb(embs, sid)).reshape(-1).shape[0] != dim:
                _fail(DatasetIntegrityError, "EMBEDDING_DIM_MISMATCH",
                      f"{sid}: embedding dim 불일치 (기대 {dim})", {"sampleId": sid})
    rng = np.random.default_rng(seed)
    if kind == "linear":
        w = np.zeros(dim)
        params = [w]

        def z(e):
            return float(w @ l2(e))

        def grad(ea, eb, label):
            d = _sigmoid(z(ea) - z(eb)) - label
            return [d * (l2(ea) - l2(eb)) + wd * w]

        def snapshot():
            return {"kind": "linear", "featureDim": dim, "weights": w.tolist()}

        def restore(h):
            w[:] = h["weights"]
    else:
        W1 = rng.normal(0, .05, (64, dim)); b1 = np.zeros(64)
        W2 = rng.normal(0, .1, (16, 64)); b2 = np.zeros(16)
        w3 = rng.normal(0, .1, 16); b3 = np.zeros(1)
        params = [W1, b1, W2, b2, w3, b3]

        def fwd(e):
            e = l2(e)
            h1 = np.maximum(0, W1 @ e + b1)
            h2 = np.maximum(0, W2 @ h1 + b2)
            return float(w3 @ h2 + b3[0]), (e, h1, h2)

        def grad(ea, eb, label):
            za, ca = fwd(ea); zb, cb = fwd(eb)
            d = _sigmoid(za - zb) - label

            def back(c, s):
                e, h1, h2 = c
                g_w3 = s * h2
                g_h2 = s * w3 * (h2 > 0)
                g_W2 = np.outer(g_h2, h1)
                g_h1 = (W2.T @ g_h2) * (h1 > 0)
                return [np.outer(g_h1, e), g_h1, g_W2, g_h2, g_w3, np.array([s])]

            ga, gb = back(ca, d), back(cb, -d)
            return [x + y + wd * p for x, y, p in zip(ga, gb, params)]

        def snapshot():
            return {"kind": "mlp", "featureDim": dim, "w1": W1.tolist(), "b1": b1.tolist(),
                    "w2": W2.tolist(), "b2": b2.tolist(), "w3": w3.tolist(),
                    "b3": float(b3[0])}

        def restore(h):
            W1[:], b1[:], W2[:], b2[:], w3[:] = h["w1"], h["b1"], h["w2"], h["b2"], h["w3"]
            b3[0] = h["b3"]
    best, best_acc, patience = snapshot(), -1.0, 0
    for _ep in range(epochs):
        order = rng.permutation(len(usable))
        for idx in order:
            p = usable[idx]
            gs = grad(_emb(embs, p["aId"]), _emb(embs, p["bId"]), float(p["label"]))
            for par, g in zip(params, gs):
                par -= lr * g
        acc = pair_accuracy(snapshot(), val_pairs, embs) if val_pairs else None
        if acc is not None:
            if acc > best_acc:
                best_acc, best, patience = acc, snapshot(), 0
            else:
                patience += 1
                if patience >= 30:
                    break
    if val_pairs and best_acc >= 0:
        restore(best)
        return best, best_acc
    return snapshot(), None


def calibrate(head, anchors, embs, gender_by_id=None,
              min_anchors=MIN_CALIBRATION_ANCHORS):
    """score=100*sigmoid((z-center)/temperature), anchor MAE 최소 탐색.

    anchor가 부족하면 기본값으로 메우지 않고
    INSUFFICIENT_CALIBRATION_ANCHORS로 중단한다. 호출 측은 calibration
    split anchor만 넘겨야 한다."""
    _require_count(len(anchors), min_anchors, "INSUFFICIENT_CALIBRATION_ANCHORS",
                   "calibration anchor")
    for a in anchors:
        if not _is_number(a.get("score")) or not (0 <= float(a["score"]) <= 100):
            _fail(DatasetIntegrityError, "INVALID_ANCHOR_SCORE",
                  f"anchor score는 0..100 숫자: {a!r}")
    zs = np.array([head_z(head, _emb(embs, a["id"]), (gender_by_id or {}).get(a["id"]))
                   for a in anchors])
    ys = np.array([a["score"] for a in anchors], float)
    fit = fit_logistic_calibration(zs, ys)
    return {**fit, "anchorCount": len(anchors),
            "method": "grid-search anchor MAE (calibration split only)"}


def fit_logistic_calibration(zs, ys):
    """score=100*sigmoid((z-center)/temperature) grid 탐색 (anchor MAE 최소).

    calibrate()와 vnext_training calibration pipeline이 공유한다.
    입력이 calibration split anchor인지는 호출 측 책임이다."""
    zs = np.asarray(zs, dtype=np.float64).reshape(-1)
    ys = np.asarray(ys, dtype=np.float64).reshape(-1)
    if zs.shape != ys.shape or len(zs) == 0 or not np.all(np.isfinite(zs)) \
            or not np.all(np.isfinite(ys)):
        _fail(DatasetIntegrityError, "CALIBRATION_INPUT_INVALID",
              "logistic calibration 입력은 같은 길이의 finite z/score 배열 필수")
    # temperature 탐색 범위는 z 스케일에 적응한다 (head z~[-1,1]이면
    # 기존 .05..3 그대로, 0..100 raw score면 그만큼 넓어진다)
    scale = max(1.0, float(zs.std()))
    best = None
    for center in np.linspace(zs.min() - scale, zs.max() + scale, 81):
        for temp in np.geomspace(.05 * scale, 3 * scale, 60):
            pred = 100 / (1 + np.exp(-(zs - center) / temp))
            mae = float(np.mean(np.abs(pred - ys)))
            if best is None or mae < best[0]:
                best = (mae, float(center), float(temp))
    return {"center": best[1], "temperature": best[2], "anchorMAE": best[0]}


def score(head, calib, e, gender=None):
    z = head_z(head, e, gender)
    return 100 * _sigmoid((z - calib["center"]) / calib["temperature"])


def evaluate_head(head, calib, samples, pairs, anchors, embs, sp, seed=42):
    """split별 pair accuracy / anchor MAE + cross-split 제외 건수."""
    within, cross = partition_pairs(pairs, samples, sp)
    anchors_by = partition_anchors(anchors, samples, sp)
    gender_by_id = {s["id"]: s["gender"] for s in samples}
    per_split = {}
    for name in SPLIT_NAMES:
        split_anchors = anchors_by[name]
        mae = None
        if split_anchors:
            mae = float(np.mean([abs(score(head, calib, _emb(embs, a["id"]),
                                           gender_by_id.get(a["id"])) - float(a["score"]))
                                 for a in split_anchors]))
        per_split[name] = {
            "pairs": len(within[name]),
            "usablePairs": len(_usable_pairs(within[name])),
            "pairAccuracy": pair_accuracy(head, within[name], embs, gender_by_id),
            "anchors": len(split_anchors),
            "anchorMAE": mae,
        }
    return {"perSplit": per_split,
            "crossSplitPairsExcluded": len(cross),
            "split": split_report(samples, pairs, anchors, sp, seed)}


# ---------- semantic feature bank (사전계산 구조) ----------
# 개념 10종 x prompt ensemble (positive 3 + negative 3). prompt 문구를
# 바꾸면 SEMANTIC_PROMPT_VERSION을 올리고 bank를 재생성해야 한다.
# photo_lighting/background는 점수 shortcut이 아니라 품질/신뢰도 신호로만
# 쓴다 (배경·조명 자체로 점수를 올리지 않는다).
SEMANTIC_FEATURES = [
    {"name": "neat_grooming",
     "positive": ["a person with neat, well-groomed appearance",
                  "clean and tidy grooming, well-kept hair and skin",
                  "a clean, polished personal appearance"],
     "negative": ["a person with unkempt, messy grooming",
                  "disheveled appearance, untidy hair",
                  "an untidy, neglected personal appearance"]},
    {"name": "styled_hair",
     "positive": ["a person with deliberately styled hair",
                  "a fashionable, well-shaped hairstyle",
                  "hair styled with volume and a defined silhouette"],
     "negative": ["a person with flat, unstyled hair",
                  "hair with no styling or shape",
                  "limp hair with no volume or shape"]},
    {"name": "clear_skin_appearance",
     "positive": ["a person with clear, healthy-looking skin",
                  "smooth, even-toned skin",
                  "calm skin with an even complexion"],
     "negative": ["a person with visibly blemished skin",
                  "uneven, blotchy skin tone",
                  "red, irritated-looking skin with visible blemishes"]},
    {"name": "outfit_coordination",
     "positive": ["a person wearing a well-coordinated outfit",
                  "stylish, well-fitted clothing with matching colors",
                  "clothing colors and fit that work together harmoniously"],
     "negative": ["a person wearing a mismatched, ill-fitting outfit",
                  "clashing colors and sloppy clothing",
                  "an outfit with clashing colors and poor fit"]},
    {"name": "posture_confidence",
     "positive": ["a person with upright, confident posture",
                  "standing straight with open body language",
                  "a relaxed upright stance facing the camera"],
     "negative": ["a person with slouched, hunched posture",
                  "closed, shrinking body language",
                  "a slumped stance with shoulders rolled forward"]},
    {"name": "expression_warmth",
     "positive": ["a person with a warm, relaxed facial expression",
                  "a natural, friendly smile",
                  "a gentle natural expression with relaxed eyes"],
     "negative": ["a person with a tense, stiff facial expression",
                  "an awkward, forced expression",
                  "a tense expression with a strained mouth"]},
    {"name": "photo_lighting_quality",
     "positive": ["a portrait with soft, even lighting on the face",
                  "well-lit photo with clear facial detail",
                  "bright, balanced light illuminating the whole face"],
     "negative": ["a portrait with harsh shadows on the face",
                  "poorly lit, dark or blown-out photo",
                  "uneven light with deep shadows across the face"]},
    {"name": "background_cleanliness",
     "positive": ["a portrait with a clean, uncluttered background",
                  "simple background that does not distract",
                  "a plain wall background with nothing distracting"],
     "negative": ["a portrait with a cluttered, messy background",
                  "distracting objects behind the person",
                  "a busy background full of clutter"]},
    {"name": "color_harmony",
     "positive": ["colors in the photo that harmonize with skin tone and hair",
                  "a balanced, harmonious color palette in clothing and background",
                  "warm and cool tones combined in a pleasing balance"],
     "negative": ["colors that clash with skin tone and hair",
                  "a jarring, unbalanced color palette",
                  "harsh color contrasts that fight each other"]},
    {"name": "makeup_grooming",
     "positive": ["well-finished makeup or grooming that looks intentional",
                  "clean eyebrow and lip definition with a polished finish",
                  "grooming details that look carefully finished"],
     "negative": ["unfinished makeup or grooming that looks accidental",
                  "smudged or uneven makeup application",
                  "grooming details that look neglected"]},
]


def semantic_prompts():
    return [p for f in SEMANTIC_FEATURES for p in f["positive"] + f["negative"]]


def _normalize_text_embeddings(raw):
    if isinstance(raw, dict) and isinstance(raw.get("embeddings"), dict):
        raw = raw["embeddings"]
    if isinstance(raw, list):
        out = {}
        for i, item in enumerate(raw):
            if not isinstance(item, dict) or "prompt" not in item or "embedding" not in item:
                _fail(DatasetIntegrityError, "TEXT_EMBEDDINGS_SCHEMA_INVALID",
                      f"text embedding 항목은 {{prompt, embedding}} 형식: index {i}")
            out[item["prompt"]] = item["embedding"]
        return out
    if isinstance(raw, dict):
        return raw
    _fail(DatasetIntegrityError, "TEXT_EMBEDDINGS_SCHEMA_INVALID",
          f"text embeddings는 {{prompt: [{EMBEDDING_DIM} floats]}} 형식이어야 함")


def load_text_embeddings(path):
    raw = _read_json_file(path, not_found_code="TEXT_EMBEDDINGS_NOT_FOUND",
                          invalid_code="TEXT_EMBEDDINGS_INVALID_JSON",
                          what="text embeddings")
    return _normalize_text_embeddings(raw)


def semantic_bank_checksum(bank):
    """checksum 필드를 제외한 canonical JSON SHA-256."""
    return canonical_sha256({k: v for k, v in bank.items() if k != "checksum"})


def build_semantic_bank(text_embeddings=None):
    """Semantic Bank artifact (semantic-bank-v2) 사전계산.

    개념 10종 x prompt ensemble(positive 3 + negative 3). prototype은
    L2 정규화한 prompt embedding 평균을 다시 L2 정규화한 값이고,
    direction = L2(positivePrototype - negativePrototype)이다.
    runtime feature는 cos(image, positive) - cos(image, negative)이며
    검증 없이 0~100으로 변환하지 않는다.

    artifact에는 encoder/text revision, dim, prompt version,
    normalization 규약, canonical SHA-256 checksum이 포함된다.
    train split 표준화 통계(mean/std)는 bank가 아니라 artifact의
    normalization section(semantic_normalization)이 담당한다.

    text_embeddings가 없으면 prompt 목록만 담은 NOT_COMPUTED 구조를
    반환한다 (prototype을 지어내지 않는다). 누락 prompt는
    SEMANTIC_TEXT_EMBEDDING_MISSING."""
    bank = {
        "schemaVersion": SEMANTIC_BANK_VERSION,
        "version": SEMANTIC_BANK_VERSION,
        "promptVersion": SEMANTIC_PROMPT_VERSION,
        "featureSchemaVersion": FEATURE_SCHEMA_VERSION,
        "encoder": {
            "encoderId": ENCODER_ID,
            "modelId": CONTRACT["modelId"],
            "encoderRevision": CONTRACT["revision"],
            "onnxSource": CONTRACT["onnxSource"],
            "onnxRevision": CONTRACT["onnxRevision"],
            # text tower는 같은 모델/ONNX export에서 온다 (SigLIP2 text
            # 파일, CLIP full graph). 별도 text revision이 생기면 분리한다.
            "textModelId": CONTRACT["modelId"],
            "textRevision": CONTRACT["onnxRevision"],
            "textFile": CONTRACT.get("textFile") or CONTRACT.get("fullFile"),
            "license": CONTRACT["license"],
            "deploymentRestriction": CONTRACT["deploymentRestriction"],
        },
        "embeddingDim": EMBEDDING_DIM,
        "normalization": {
            "promptEmbedding": "l2",
            "prototype": "l2(mean of l2 prompt embeddings)",
            "direction": "l2(positivePrototype - negativePrototype)",
            "imageEmbedding": "l2",
            "feature": "cos(image, positivePrototype) - cos(image, negativePrototype)",
            "featureStandardization": "train split mean/std (artifact normalization section)",
        },
        "features": [{"name": f["name"], "positivePrompts": f["positive"],
                      "negativePrompts": f["negative"],
                      "promptEnsemble": {"positive": len(f["positive"]),
                                         "negative": len(f["negative"]),
                                         "aggregation": "mean then l2"},
                      "positivePrototype": None, "negativePrototype": None,
                      "direction": None} for f in SEMANTIC_FEATURES],
        "status": "NOT_COMPUTED",
        "note": "text embedding 파일 입력 시 prototype 사전계산",
    }
    if text_embeddings is None:
        bank["checksum"] = {"algorithm": "SHA-256",
                            "value": semantic_bank_checksum(bank)}
        return bank
    table = _normalize_text_embeddings(text_embeddings)
    missing = [p for p in semantic_prompts() if p not in table]
    if missing:
        _fail(DatasetIntegrityError, "SEMANTIC_TEXT_EMBEDDING_MISSING",
              f"semantic prompt text embedding 누락 {len(missing)}개: {missing[:5]}",
              {"missing": missing})
    extra = sorted(set(table) - set(semantic_prompts()))

    def vec(prompt):
        arr = np.asarray(table[prompt], dtype=np.float64).reshape(-1)
        if arr.shape != (EMBEDDING_DIM,) or not np.all(np.isfinite(arr)) \
                or np.linalg.norm(arr) == 0:
            _fail(DatasetIntegrityError, "SEMANTIC_TEXT_EMBEDDING_INVALID",
                  f"prompt embedding이 {EMBEDDING_DIM}d finite non-zero가 아님: {prompt!r}")
        return arr / np.linalg.norm(arr)

    for feat, spec in zip(bank["features"], SEMANTIC_FEATURES):
        pos = l2(np.mean([vec(p) for p in spec["positive"]], axis=0))
        neg = l2(np.mean([vec(p) for p in spec["negative"]], axis=0))
        feat["positivePrototype"] = pos.tolist()
        feat["negativePrototype"] = neg.tolist()
        feat["direction"] = l2(pos - neg).tolist()
    bank["status"] = "COMPUTED"
    bank["ignoredExtraPrompts"] = extra
    bank["textEmbeddingsFingerprint"] = canonical_sha256(
        {p: [float(x) for x in vec(p)] for p in semantic_prompts()})
    bank["checksum"] = {"algorithm": "SHA-256",
                        "value": semantic_bank_checksum(bank)}
    return bank


def semantic_features(embedding, bank):
    """cos(e, positivePrototype) - cos(e, negativePrototype) 벡터."""
    if not bank or bank.get("status") != "COMPUTED":
        _fail(PipelineError, "SEMANTIC_BANK_NOT_COMPUTED",
              "semantic bank가 사전계산되지 않음 (text embedding 파일 필요)")
    e = l2(np.asarray(embedding, dtype=np.float64).reshape(-1))
    if e.shape != (EMBEDDING_DIM,):
        _fail(DatasetIntegrityError, "EMBEDDING_DIM_MISMATCH",
              f"semantic feature 입력 dim {e.shape} != ({EMBEDDING_DIM},)")
    return np.array([float(e @ l2(f["positivePrototype"])
                           - e @ l2(f["negativePrototype"]))
                     for f in bank["features"]], dtype=np.float64)


def semantic_normalization(train_samples, embs, bank):
    """semantic feature mean/std는 train split에서만 추정한다."""
    if not bank or bank.get("status") != "COMPUTED":
        return {"status": "NOT_COMPUTED", "featureNames": [f["name"] for f in SEMANTIC_FEATURES],
                "mean": None, "std": None, "trainCount": 0}
    if not train_samples:
        _fail(InsufficientDataError, "INSUFFICIENT_TRAIN_SAMPLES",
              "semantic normalization에는 train sample 필요")
    feats = np.stack([semantic_features(_emb(embs, s["id"]), bank) for s in train_samples])
    return {"status": "COMPUTED",
            "featureNames": [f["name"] for f in bank["features"]],
            "mean": feats.mean(axis=0).tolist(),
            "std": feats.std(axis=0).tolist(),
            "stdFloor": 1e-6,
            "trainCount": len(train_samples),
            "estimatedOn": "train split only"}


# ---------- local feature (ablation F4/F5, layout local) ----------
def local_feature_row(sample):
    """sample.localFeatures dict -> (values, mask). 결측은 mask 0."""
    lf = sample.get("localFeatures") or {}
    values, mask = [], []
    for key in LOCAL_FEATURE_KEYS:
        v = lf.get(key)
        if isinstance(v, (int, float)) and not isinstance(v, bool) \
                and math.isfinite(float(v)):
            values.append(float(v)); mask.append(1.0)
        else:
            values.append(0.0); mask.append(0.0)
    return values, mask


def has_local_features(samples):
    return any(any(m == 1.0 for m in local_feature_row(s)[1])
               for s in samples)


def local_normalization(train_samples):
    """local feature mean/std는 train split에서만 추정한다."""
    if not train_samples or not has_local_features(train_samples):
        return {"status": "NOT_COMPUTED", "featureNames": list(LOCAL_FEATURE_KEYS),
                "mean": None, "std": None, "trainCount": 0}
    rows, masks = [], []
    for s in train_samples:
        v, m = local_feature_row(s)
        rows.append(v); masks.append(m)
    rows = np.array(rows); masks = np.array(masks)
    mean, std = [], []
    for j in range(len(LOCAL_FEATURE_KEYS)):
        vals = rows[masks[:, j] == 1.0, j]
        mean.append(float(vals.mean()) if len(vals) else 0.0)
        std.append(float(vals.std()) if len(vals) and vals.std() > 0 else 1.0)
    return {"status": "COMPUTED", "featureNames": list(LOCAL_FEATURE_KEYS),
            "mean": mean, "std": std, "stdFloor": 1e-6,
            "trainCount": len(train_samples),
            "estimatedOn": "train split only"}


def local_feature_vector(sample, norm):
    values, mask = local_feature_row(sample)
    mean = np.array(norm["mean"], dtype=np.float64)
    std = np.maximum(np.array(norm["std"], dtype=np.float64), 1e-6)
    standardized = (np.array(values) - mean) / std * np.array(mask)
    return np.concatenate([standardized, np.array(mask)])


def build_feature_vectors(samples, embs, layout, semantic_bank=None,
                          semantic_norm=None, local_norm=None):
    """layout대로 {sampleId: feature vector}. worker build_feature_vector와
    같은 순서: [embedding, semantic?, local value+mask?]."""
    out = {}
    for s in samples:
        parts = [np.asarray(embs[s["id"]], dtype=np.float64)]
        if layout.get("semantic"):
            vals = semantic_features(embs[s["id"]], semantic_bank)
            mean = np.array(semantic_norm["mean"], dtype=np.float64)
            std = np.maximum(np.array(semantic_norm["std"], dtype=np.float64), 1e-6)
            parts.append((vals - mean) / std)
        if layout.get("local"):
            parts.append(local_feature_vector(s, local_norm))
        out[s["id"]] = np.concatenate(parts)
    return out


def feature_dim_for_layout(layout, semantic_count=0):
    return (EMBEDDING_DIM
            + (semantic_count if layout.get("semantic") else 0)
            + (2 * len(LOCAL_FEATURE_KEYS) if layout.get("local") else 0))


LAYOUTS = {
    "embedding": {"semantic": False, "local": False},
    "embedding+semantic": {"semantic": True, "local": False},
    "embedding+local": {"semantic": False, "local": True},
    "embedding+semantic+local": {"semantic": True, "local": True},
}


# ---------- ablation F0-F6 ----------
def run_ablation(samples, pairs, anchors, embs, sp, semantic_bank=None,
                 epochs=300, seed=42, min_train_pairs=MIN_TRAIN_PAIRS,
                 min_val_pairs=MIN_VAL_PAIRS,
                 min_calibration_anchors=MIN_CALIBRATION_ANCHORS,
                 min_test_pairs=MIN_TEST_PAIRS):
    """F0 prototype / F1 linear / F2 MLP / F3 linear+semantic 평가 틀.

    네 구성 모두 같은 split을 쓴다: 학습 train, early-stop val,
    calibration calibration anchor, 최종 평가 test. semantic bank가
    없으면 F3는 지어내지 않고 NOT_RUN으로 보고한다."""
    within, cross = partition_pairs(pairs, samples, sp)
    anchors_by = partition_anchors(anchors, samples, sp)
    _require_count(len(_usable_pairs(within["train"])), min_train_pairs,
                   "INSUFFICIENT_TRAIN_PAIRS", "usable train pair",
                   {"crossSplitPairsExcluded": len(cross)})
    _require_count(len(_usable_pairs(within["val"])), min_val_pairs,
                   "INSUFFICIENT_VAL_PAIRS", "usable val pair",
                   {"crossSplitPairsExcluded": len(cross)})
    _require_count(len(anchors_by["calibration"]), min_calibration_anchors,
                   "INSUFFICIENT_CALIBRATION_ANCHORS", "calibration anchor")
    _require_count(len(_usable_pairs(within["test"])), min_test_pairs,
                   "INSUFFICIENT_TEST_PAIRS", "usable test pair",
                   {"crossSplitPairsExcluded": len(cross)})
    gender_by_id = {s["id"]: s["gender"] for s in samples}
    train_samples = [s for s in samples if s["subjectGroupId"] in sp["train"]]

    def evaluate_variant(head, feature_dim, eval_embs):
        calib = calibrate(head, anchors_by["calibration"], eval_embs,
                          gender_by_id, min_calibration_anchors)
        ev = evaluate_head(head, calib, samples, pairs, anchors, eval_embs, sp, seed)
        return {"status": "COMPLETED", "featureDim": feature_dim,
                "valPairAccuracy": ev["perSplit"]["val"]["pairAccuracy"],
                "testPairAccuracy": ev["perSplit"]["test"]["pairAccuracy"],
                "testPairs": ev["perSplit"]["test"]["usablePairs"],
                "calibration": calib,
                "testAnchorMAE": ev["perSplit"]["test"]["anchorMAE"],
                "testAnchors": ev["perSplit"]["test"]["anchors"]}

    results = {}
    f0_head = prototype(train_samples, embs)
    results["F0"] = {"definition": "prototype (positive-ordinary cosine, train split)",
                     **evaluate_variant(f0_head, EMBEDDING_DIM, embs)}
    for name, kind, definition in (
            ("F1", "linear", "linear head on CLIP embedding"),
            ("F2", "mlp", "MLP head 512-64-16-1 on CLIP embedding")):
        head, _ = train_head(kind, within["train"], embs, within["val"],
                             epochs=epochs, seed=seed, min_train_pairs=min_train_pairs)
        results[name] = {"definition": definition,
                         **evaluate_variant(head, EMBEDDING_DIM, embs)}
    if semantic_bank and semantic_bank.get("status") == "COMPUTED":
        norm = semantic_normalization(train_samples, embs, semantic_bank)
        mean = np.array(norm["mean"])
        std = np.maximum(np.array(norm["std"]), norm["stdFloor"])
        augmented = {s["id"]: np.concatenate(
            [embs[s["id"]], (semantic_features(embs[s["id"]], semantic_bank) - mean) / std])
            for s in samples}
        head, _ = train_head("linear", within["train"], augmented, within["val"],
                             epochs=epochs, seed=seed, min_train_pairs=min_train_pairs)
        results["F3"] = {
            "definition": "linear head on CLIP embedding + standardized semantic features",
            "semanticNormalization": norm,
            **evaluate_variant(head, EMBEDDING_DIM + len(semantic_bank["features"]),
                               augmented)}
    else:
        results["F3"] = {
            "definition": "linear head on CLIP embedding + standardized semantic features",
            "status": "NOT_RUN", "reason": "SEMANTIC_BANK_NOT_COMPUTED",
            "featureDim": EMBEDDING_DIM + len(SEMANTIC_FEATURES),
            "valPairAccuracy": None, "testPairAccuracy": None}
    # F4 local-only / F5 embedding+local / F6 embedding+semantic+local.
    # local feature가 없으면 지어내지 않고 NOT_RUN으로 보고한다.
    if has_local_features(train_samples):
        lnorm = local_normalization(train_samples)
        local_only = {s["id"]: local_feature_vector(s, lnorm) for s in samples}
        head, _ = train_head("linear", within["train"], local_only,
                             within["val"], epochs=epochs, seed=seed,
                             min_train_pairs=min_train_pairs)
        results["F4"] = {
            "definition": "linear head on local features only (value+mask)",
            "localNormalization": lnorm,
            **evaluate_variant(head, 2 * len(LOCAL_FEATURE_KEYS), local_only)}
        emb_local = build_feature_vectors(
            samples, embs, {"semantic": False, "local": True},
            local_norm=lnorm)
        head, _ = train_head("linear", within["train"], emb_local,
                             within["val"], epochs=epochs, seed=seed,
                             min_train_pairs=min_train_pairs)
        results["F5"] = {
            "definition": "linear head on embedding + local features",
            "localNormalization": lnorm,
            **evaluate_variant(
                head, EMBEDDING_DIM + 2 * len(LOCAL_FEATURE_KEYS), emb_local)}
        if semantic_bank and semantic_bank.get("status") == "COMPUTED":
            snorm = semantic_normalization(train_samples, embs, semantic_bank)
            full = build_feature_vectors(
                samples, embs, {"semantic": True, "local": True},
                semantic_bank, snorm, lnorm)
            head, _ = train_head("linear", within["train"], full,
                                 within["val"], epochs=epochs, seed=seed,
                                 min_train_pairs=min_train_pairs)
            results["F6"] = {
                "definition": "linear head on embedding + semantic + local",
                **evaluate_variant(
                    head,
                    EMBEDDING_DIM + len(semantic_bank["features"])
                    + 2 * len(LOCAL_FEATURE_KEYS), full)}
        else:
            results["F6"] = {"definition": "embedding + semantic + local",
                             "status": "NOT_RUN",
                             "reason": "SEMANTIC_BANK_NOT_COMPUTED",
                             "valPairAccuracy": None, "testPairAccuracy": None}
    else:
        for name, definition in (
                ("F4", "linear head on local features only (value+mask)"),
                ("F5", "linear head on embedding + local features"),
                ("F6", "linear head on embedding + semantic + local")):
            results[name] = {"definition": definition, "status": "NOT_RUN",
                             "reason": "LOCAL_FEATURES_MISSING",
                             "valPairAccuracy": None, "testPairAccuracy": None}
    return {"ablationVersion": ABLATION_VERSION,
            "encoderId": ENCODER_ID, "embeddingDim": EMBEDDING_DIM,
            "semanticStatus": (semantic_bank or {}).get("status", "NOT_COMPUTED"),
            "crossSplitPairsExcluded": len(cross),
            "split": split_report(samples, pairs, anchors, sp, seed),
            "results": results}


# ---------- quantization 비교 (점수 MAE / 순위역전) ----------
def _ranks(values):
    order = np.argsort(values, kind="stable")
    ranks = np.empty(len(values), dtype=np.float64)
    i = 0
    while i < len(values):
        j = i
        while j + 1 < len(values) and values[order[j + 1]] == values[order[i]]:
            j += 1
        ranks[order[i:j + 1]] = (i + j) / 2 + 1
        i = j + 1
    return ranks


def _pearson(x, y):
    if np.std(x) == 0 or np.std(y) == 0:
        return None
    return float(np.corrcoef(x, y)[0, 1])


def compare_quantization_scores(reference_scores, candidate_scores, ids=None):
    """기준(예: FP32) 점수 대비 후보(예: INT8) 점수의 MAE와 순위역전."""
    ref = np.asarray(reference_scores, dtype=np.float64).reshape(-1)
    cand = np.asarray(candidate_scores, dtype=np.float64).reshape(-1)
    if ref.shape != cand.shape:
        _fail(PipelineError, "QUANT_COMPARISON_SIZE_MISMATCH",
              f"점수 개수 불일치: {ref.shape} vs {cand.shape}")
    _require_count(len(ref), 2, "INSUFFICIENT_QUANT_COMPARISON_SAMPLES",
                   "quantization 비교 sample")
    if not (np.all(np.isfinite(ref)) and np.all(np.isfinite(cand))):
        _fail(PipelineError, "QUANT_COMPARISON_NON_FINITE", "점수에 non-finite 값 존재")
    if ids is not None and len(ids) != len(ref):
        _fail(PipelineError, "QUANT_COMPARISON_SIZE_MISMATCH", "ids 개수 불일치")
    inversions = comparable = candidate_ties = 0
    for i in range(len(ref)):
        for j in range(i + 1, len(ref)):
            d_ref, d_cand = ref[i] - ref[j], cand[i] - cand[j]
            if d_ref == 0:
                continue
            if d_cand == 0:
                candidate_ties += 1
                continue
            comparable += 1
            if (d_ref > 0) != (d_cand > 0):
                inversions += 1
    diff = cand - ref
    return {
        "samples": len(ref),
        "scoreMAE": float(np.mean(np.abs(diff))),
        "scoreRMSE": float(np.sqrt(np.mean(diff ** 2))),
        "scoreMaxAbsError": float(np.max(np.abs(diff))),
        "scoreMeanBias": float(np.mean(diff)),
        "pearson": _pearson(ref, cand),
        "spearman": _pearson(_ranks(ref), _ranks(cand)),
        "rankInversions": inversions,
        "comparablePairs": comparable,
        "candidateTiePairs": candidate_ties,
        "rankInversionRate": (inversions / comparable) if comparable else None,
    }


def compare_quantization_embeddings(head, calib, reference_embs, candidate_embs,
                                    gender_by_id=None):
    if set(reference_embs) != set(candidate_embs):
        _fail(PipelineError, "QUANT_COMPARISON_ID_MISMATCH",
              "기준/후보 embedding sample id 집합 불일치",
              {"onlyReference": sorted(set(reference_embs) - set(candidate_embs))[:10],
               "onlyCandidate": sorted(set(candidate_embs) - set(reference_embs))[:10]})
    ids = sorted(reference_embs)
    ref_scores = [score(head, calib, reference_embs[i], (gender_by_id or {}).get(i))
                  for i in ids]
    cand_scores = [score(head, calib, candidate_embs[i], (gender_by_id or {}).get(i))
                   for i in ids]
    cosines = [float(l2(reference_embs[i]) @ l2(candidate_embs[i])) for i in ids]
    return {**compare_quantization_scores(ref_scores, cand_scores, ids),
            "embeddingCosineMean": float(np.mean(cosines)),
            "embeddingCosineMin": float(np.min(cosines))}


# ---------- canonical artifact ----------
def artifact_checksum(artifact):
    body = {k: v for k, v in artifact.items() if k != "checksum"}
    return canonical_sha256(body)


def build_artifact(head, calibration, evaluation, semantic_bank, config,
                   normalization, dataset_info, provenance=None):
    """schemaVersion/manifest/featureConfig/normalization/semantic/head/
    calibration/evaluation + SHA256 canonical checksum을 갖춘 artifact."""
    layout = (config or {}).get("layout") or {"semantic": False, "local": False}
    manifest = {
        **MANIFEST,
        "encoderId": ENCODER_ID,
        "cropVersion": CROP_VERSION,
        "modelVersion": (provenance or {}).get("modelVersion")
        or f"{ENCODER_ID}-{(head or {}).get('kind', 'head')}",
        # 실데이터 품질 검증 전에는 READY_FOR_ACTIVATION으로 표시하지 않는다.
        "status": (provenance or {}).get("status", "MODEL_TRAINED"),
        "quantization": (config or {}).get("quant", "fp32"),
        "modelFile": (config or {}).get("modelFile"),
    }
    artifact = {
        "schemaVersion": SCHEMA_VERSION,
        "artifactKind": "preference-head",
        "manifest": manifest,
        "featureConfig": config,
        "normalization": normalization,
        "semantic": semantic_bank,
        "head": head,
        "calibration": calibration,
        "evaluation": evaluation,
        "dataset": dataset_info,
        "provenance": provenance or {},
    }
    artifact["checksum"] = {
        "algorithm": "SHA-256",
        "canonicalization": "json-sort-keys-utf8-no-whitespace-v1",
        "covers": "artifact 전체 (checksum 필드 제외)",
        "value": artifact_checksum(artifact),
    }
    return artifact


def verify_artifact(artifact):
    if not isinstance(artifact, dict):
        _fail(ArtifactError, "ARTIFACT_SCHEMA_INVALID", "artifact는 object여야 함")
    if artifact.get("schemaVersion") != SCHEMA_VERSION:
        _fail(ArtifactError, "ARTIFACT_SCHEMA_UNSUPPORTED",
              f"schemaVersion은 {SCHEMA_VERSION} 필수: {artifact.get('schemaVersion')!r} "
              "(구 artifact는 재학습/재export 필요)")
    for section in ("manifest", "featureConfig", "normalization", "semantic",
                    "head", "calibration", "evaluation", "checksum"):
        if section not in artifact:
            _fail(ArtifactError, "ARTIFACT_SECTION_MISSING",
                  f"artifact 필수 section 없음: {section}", {"section": section})
    manifest_dim = artifact["manifest"].get("embeddingDim")
    if not isinstance(manifest_dim, int) or manifest_dim <= 0:
        _fail(ArtifactError, "ARTIFACT_MANIFEST_INVALID",
              "manifest.embeddingDim 양의 정수 필수")
    # 검증은 artifact가 선언한 encoder 계약 기준으로 한다.
    declared = ENCODERS.get(artifact["manifest"].get("encoderId") or "")
    if declared and manifest_dim != declared["embeddingDim"]:
        _fail(ArtifactError, "ARTIFACT_MANIFEST_INVALID",
              f"manifest.embeddingDim {manifest_dim} != 계약 {declared['embeddingDim']}")
    config = artifact["featureConfig"]
    for key in ("encoderId", "encoderRevision", "modelChecksum", "quant",
                "preprocessing", "crop", "featureSchemaVersion", "embeddingDim"):
        if key not in config:
            _fail(ArtifactError, "ARTIFACT_FEATURE_CONFIG_INVALID",
                  f"featureConfig 필수 key 없음: {key}", {"key": key})
    head = artifact["head"]
    kind = head.get("kind") if isinstance(head, dict) else None
    layout = config.get("layout") or {"semantic": False, "local": False}
    semantic_count = len((artifact.get("semantic") or {}).get("features") or [])
    feature_dim = (manifest_dim
                   + (semantic_count if layout.get("semantic") else 0)
                   + (2 * len(LOCAL_FEATURE_KEYS) if layout.get("local") else 0))
    if layout.get("semantic") and \
            (artifact.get("semantic") or {}).get("status") != "COMPUTED":
        _fail(ArtifactError, "ARTIFACT_SEMANTIC_INVALID",
              "layout.semantic인데 semantic bank가 COMPUTED가 아님")
    if kind == "linear":
        if len(head.get("weights") or []) != feature_dim:
            _fail(ArtifactError, "ARTIFACT_HEAD_INVALID",
                  f"linear weights 길이는 layout featureDim {feature_dim} 필수")
    elif kind == "mlp":
        w1 = head.get("w1") or []
        if not w1 or len(w1[0]) != feature_dim:
            _fail(ArtifactError, "ARTIFACT_HEAD_INVALID",
                  f"mlp w1 입력 dim은 layout featureDim {feature_dim} 필수")
    elif kind == "prototype":
        if layout.get("semantic") or layout.get("local"):
            _fail(ArtifactError, "ARTIFACT_HEAD_INVALID",
                  "prototype head는 embedding layout만 지원")
        for tier in ("positive", "ordinary"):
            table = head.get(tier) or {}
            vec = table.get("all") or table.get("common") or table.get("null")
            if not vec or len(vec) != EMBEDDING_DIM:
                _fail(ArtifactError, "ARTIFACT_HEAD_INVALID",
                      f"prototype {tier} common 길이는 {EMBEDDING_DIM} 필수")
    else:
        _fail(ArtifactError, "HEAD_KIND_UNSUPPORTED", f"지원하지 않는 head kind: {kind!r}")
    calib = artifact["calibration"]
    if not _is_number(calib.get("center")) or not _is_number(calib.get("temperature")) \
            or float(calib["temperature"]) <= 0:
        _fail(ArtifactError, "ARTIFACT_CALIBRATION_INVALID",
              "calibration center/temperature(>0) 숫자 필수")
    semantic = artifact["semantic"]
    if semantic.get("status") == "COMPUTED":
        for feat in semantic.get("features", []):
            for key in ("positivePrototype", "negativePrototype", "direction"):
                if not feat.get(key) or len(feat[key]) != manifest_dim:
                    _fail(ArtifactError, "ARTIFACT_SEMANTIC_INVALID",
                          f"semantic {feat.get('name')}.{key} 길이는 {manifest_dim} 필수")
    checksum = artifact["checksum"]
    if checksum.get("algorithm") != "SHA-256" or not checksum.get("value"):
        _fail(ArtifactError, "ARTIFACT_CHECKSUM_INVALID", "checksum algorithm/value 필수")
    actual = artifact_checksum(artifact)
    if actual != checksum["value"]:
        _fail(ArtifactError, "ARTIFACT_CHECKSUM_MISMATCH",
              f"canonical checksum 불일치: {actual} != {checksum['value']}")
    return {"status": "OK", "schemaVersion": SCHEMA_VERSION, "headKind": kind,
            "checksum": checksum["value"],
            "deploymentRestriction": artifact["manifest"].get("deploymentRestriction")}


def write_artifact(path, artifact):
    verify_artifact(artifact)
    atomic_write_json(path, artifact)


def load_artifact(path, require_canonical=False):
    art = _read_json_file(path, not_found_code="ARTIFACT_NOT_FOUND",
                          invalid_code="ARTIFACT_INVALID_JSON", what="artifact")
    if not isinstance(art, dict) or "head" not in art or "calibration" not in art:
        _fail(ArtifactError, "ARTIFACT_SCHEMA_INVALID",
              "artifact에 head/calibration 필수", {"path": str(path)})
    if require_canonical or "schemaVersion" in art:
        verify_artifact(art)
    return art


# ---------- golden fixture ----------
def generate_golden_fixture(out_dir, seed=42):
    """결정적 합성 fixture: dataset.json + embeddings.json + expected.json.

    split을 먼저 정하고 pair는 split 내부에만, anchor는 calibration
    split에만 배치해 cross-split 제외 0건인 깨끗한 기준 fixture를 만든다.
    실제 성능 검증용이 아니다 (synthetic)."""
    rng = np.random.default_rng(seed)
    stubs = [{"id": f"s{i:03d}", "imageRef": f"fixture://s{i:03d}",
              "subjectGroupId": f"g{i:03d}", "gender": "male", "tier": "unlabeled",
              "sourceType": "synthetic", "usagePermission": "synthetic-fixture"}
             for i in range(80)]
    sp = split_groups(stubs, seed=seed)
    split_of = _split_of_group(sp)
    pattern = [("positive", "male"), ("ordinary", "female"),
               ("positive", "female"), ("ordinary", "male")]
    samples = []
    for name in SPLIT_NAMES:
        members = [s for s in stubs if split_of[s["subjectGroupId"]] == name]
        for i, s in enumerate(sorted(members, key=lambda x: x["id"])):
            tier, gender = pattern[i % len(pattern)]
            samples.append({**s, "tier": tier, "gender": gender})
    samples.sort(key=lambda s: s["id"])
    direction = l2(rng.normal(size=EMBEDDING_DIM))
    embs = {}
    for s in samples:
        strength = 0.85 if s["tier"] == "positive" else -0.25
        embs[s["id"]] = l2(direction * strength + rng.normal(0, 0.25, EMBEDDING_DIM))
    pairs, anchors = [], []
    for name in SPLIT_NAMES:
        members = [s for s in samples if split_of[s["subjectGroupId"]] == name]
        positives = [s for s in members if s["tier"] == "positive"]
        ordinary = [s for s in members if s["tier"] == "ordinary"]
        for pos, ord_ in zip(positives, ordinary):
            pairs.append({"aId": pos["id"], "bId": ord_["id"], "label": 1})
        if name == "calibration":
            for s in members:
                anchors.append({"id": s["id"],
                                "score": 90 if s["tier"] == "positive" else 75})
    validate_dataset(samples, pairs, anchors)
    report = split_report(samples, pairs, anchors, sp, seed)
    if report["crossSplitPairsExcluded"] != 0:
        _fail(DatasetIntegrityError, "GOLDEN_FIXTURE_INVALID",
              "golden fixture에 cross-split pair가 존재하면 안 됨")
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    atomic_write_json(out / "dataset.json",
                      {"samples": samples, "pairs": pairs, "anchors": anchors})
    atomic_write_json(out / "embeddings.json",
                      {k: v.tolist() for k, v in sorted(embs.items())})
    expected = {
        "goldenFixtureVersion": GOLDEN_FIXTURE_VERSION,
        "seed": seed,
        "synthetic": True,
        "note": "합성 fixture — 기능 검증용, 실제 성능 NOT_VERIFIED",
        "samples": len(samples), "pairs": len(pairs), "anchors": len(anchors),
        "split": report,
        "crossSplitPairsExcluded": 0,
        "datasetFingerprint": dataset_fingerprint(samples, pairs, anchors),
        "embeddingsFingerprint": embeddings_fingerprint(embs),
        "commands": [
            f"clip_pipeline.py validate --data {out}/dataset.json",
            f"clip_pipeline.py split --data {out}/dataset.json",
            f"clip_pipeline.py train-linear --data {out}/dataset.json "
            f"--embeddings {out}/embeddings.json --out {out}/artifact.json",
            f"clip_pipeline.py evaluate --data {out}/dataset.json "
            f"--embeddings {out}/embeddings.json --artifact {out}/artifact.json",
            f"clip_pipeline.py verify --artifact {out}/artifact.json",
        ],
    }
    atomic_write_json(out / "expected.json", expected)
    return expected


# ---------- CLI 명령 ----------
def cmd_download(_a):
    MODELS.mkdir(parents=True, exist_ok=True)
    for name, url in URLS.items():
        p = MODELS / name
        if not p.exists():
            print("download", name)
            fd, tmp = tempfile.mkstemp(dir=str(MODELS), prefix=name + ".", suffix=".tmp")
            os.close(fd)
            try:
                urllib.request.urlretrieve(url, tmp)
                got = sha256(Path(tmp))
                if got != MANIFEST["files"][name]:
                    _fail(PipelineError, "MODEL_CHECKSUM_MISMATCH",
                          f"checksum mismatch {name}: {got}")
                os.replace(tmp, p)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
        got = sha256(p)
        if got != MANIFEST["files"][name]:
            _fail(PipelineError, "MODEL_CHECKSUM_MISMATCH",
                  f"checksum mismatch {name}: {got}")
        print(name, p.stat().st_size, "checksum OK")
    from onnx.utils import extract_model

    for src, dst in [("clip-full-fp32", "clip-vision-fp32"),
                     ("clip-full-int8", "clip-vision-int8")]:
        p = MODELS / f"{dst}.onnx"
        if not p.exists():
            fd, tmp = tempfile.mkstemp(dir=str(MODELS), prefix=dst + ".", suffix=".onnx")
            os.close(fd)
            try:
                extract_model(str(MODELS / f"{src}.onnx"), tmp,
                              ["pixel_values"], ["image_embeds"])
                got = sha256(Path(tmp))
                if got != MANIFEST["files"][f"{dst}.onnx"]:
                    _fail(PipelineError, "MODEL_CHECKSUM_MISMATCH",
                          f"checksum mismatch {dst}: {got}")
                os.replace(tmp, p)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
        got = sha256(p)
        if got != MANIFEST["files"][f"{dst}.onnx"]:
            _fail(PipelineError, "MODEL_CHECKSUM_MISMATCH",
                  f"checksum mismatch {dst}: {got}")
        print(dst, p.stat().st_size, "vision-only OK")
    atomic_write_json(MODELS / "manifest.json", MANIFEST)
    print(json.dumps(MANIFEST, ensure_ascii=False))


def _prepare(a, need_embeddings=True):
    set_encoder(getattr(a, "encoder", None) or DEFAULT_ENCODER)
    samples, pairs, anchors = load_dataset(a.data)
    report = validate_dataset(samples, pairs, anchors)
    if getattr(a, "check_images", False):
        for s in samples:
            try:
                validate_image(s["imageRef"])
            except PipelineError as e:
                _fail(ImageValidationError, e.code,
                      f"sample {s['id']}: {e.message}",
                      {**e.details, "sampleId": s["id"]})
    seed = getattr(a, "seed", 42)
    sp = split_groups(samples, seed=seed)
    ctx = SimpleNamespace(samples=samples, pairs=pairs, anchors=anchors,
                          report=report, sp=sp, seed=seed,
                          split_report=split_report(samples, pairs, anchors, sp, seed),
                          gender_by_id={s["id"]: s["gender"] for s in samples})
    if need_embeddings:
        ctx.embs, ctx.provenance = get_embs_with_report(a, samples)
        crop_cfg = {**CROP_CONFIG, "mode": getattr(a, "crop_mode", "auto")}
        ctx.config = ctx.provenance.get("featureConfig") or feature_config(
            getattr(a, "quant", "fp32"), crop_cfg)
    text_path = getattr(a, "text_embeddings", None)
    if text_path:
        ctx.semantic_bank = build_semantic_bank(load_text_embeddings(text_path))
    elif getattr(a, "semantic_generate", False):
        ctx.semantic_bank = build_semantic_bank(
            generate_text_embeddings(semantic_prompts()))
    else:
        ctx.semantic_bank = build_semantic_bank(None)
    ctx.layout = LAYOUTS[getattr(a, "layout", None) or "embedding"]
    return ctx


def _normalization(ctx):
    train_samples = [s for s in ctx.samples if s["subjectGroupId"] in ctx.sp["train"]]
    return {"embedding": "l2",
            "semantic": semantic_normalization(train_samples, ctx.embs, ctx.semantic_bank),
            "local": local_normalization(train_samples),
            "score": "100*sigmoid((z-center)/temperature)"}


def _feature_vectors_for(ctx):
    """ctx.layout 기준 학습 feature. semantic/local 통계는 train split만."""
    layout = getattr(ctx, "layout", {"semantic": False, "local": False})
    if not layout.get("semantic") and not layout.get("local"):
        return ctx.embs
    train_samples = [s for s in ctx.samples
                     if s["subjectGroupId"] in ctx.sp["train"]]
    semantic_norm = local_norm = None
    if layout.get("semantic"):
        if ctx.semantic_bank.get("status") != "COMPUTED":
            _fail(PipelineError, "SEMANTIC_BANK_NOT_COMPUTED",
                  "layout에 semantic이 있는데 bank가 없음. "
                  "--semantic-generate 또는 --text-embeddings 필요")
        semantic_norm = semantic_normalization(
            train_samples, ctx.embs, ctx.semantic_bank)
    if layout.get("local"):
        if not has_local_features(train_samples):
            _fail(InsufficientDataError, "LOCAL_FEATURES_MISSING",
                  "layout에 local이 있는데 train sample localFeatures가 없음")
        local_norm = local_normalization(train_samples)
    return build_feature_vectors(ctx.samples, ctx.embs, layout,
                                 ctx.semantic_bank, semantic_norm, local_norm)


def _dataset_info(ctx):
    return {"counts": ctx.report,
            "fingerprint": dataset_fingerprint(ctx.samples, ctx.pairs, ctx.anchors),
            "split": ctx.split_report,
            "crossSplitPairsExcluded": ctx.split_report["crossSplitPairsExcluded"]}


def _calibration_anchors(ctx):
    anchors_by = partition_anchors(ctx.anchors, ctx.samples, ctx.sp)
    used = anchors_by["calibration"]
    excluded = len(ctx.anchors) - len(used)
    return used, excluded


def cmd_validate(a):
    samples, pairs, anchors = load_dataset(a.data)
    report = validate_dataset(samples, pairs, anchors)
    out = dict(report)
    if getattr(a, "check_images", False):
        infos = []
        for s in samples:
            try:
                _img, info = validate_image(s["imageRef"])
            except PipelineError as e:
                _fail(ImageValidationError, e.code, f"sample {s['id']}: {e.message}",
                      {**e.details, "sampleId": s["id"]})
            infos.append({"id": s["id"], **info})
        out["imagesChecked"] = len(infos)
        out["images"] = infos
    try:
        sp = split_groups(samples, seed=getattr(a, "seed", 42))
        out["split"] = split_report(samples, pairs, anchors, sp, getattr(a, "seed", 42))
    except InsufficientDataError as e:
        out["split"] = {"status": e.code, "message": e.message}
    print(json.dumps(to_jsonable(out), ensure_ascii=False))


def cmd_split(a):
    samples, pairs, anchors = load_dataset(a.data)
    validate_dataset(samples, pairs, anchors)
    sp = split_groups(samples, seed=a.seed)
    print(json.dumps(to_jsonable(split_report(samples, pairs, anchors, sp, a.seed)),
                     ensure_ascii=False))


def cmd_embed(a):
    samples, pairs, anchors = load_dataset(a.data)
    validate_dataset(samples, pairs, anchors)
    embs, provenance = get_embs_with_report(a, samples)
    atomic_write_json(a.out, {k: v.tolist() for k, v in sorted(embs.items())})
    meta = {"embeddingsFingerprint": embeddings_fingerprint(embs),
            "featureConfig": provenance.get("featureConfig"),
            "provenanceStatus": provenance.get("provenanceStatus"),
            **(provenance.get("cache") or {})}
    atomic_write_json(str(a.out) + ".meta.json", meta)
    dim = len(next(iter(embs.values()))) if embs else 0
    print(json.dumps(to_jsonable(
        {"embeddings": len(embs), "dim": dim, "out": a.out,
         "cache": provenance.get("cache"),
         "provenanceStatus": provenance.get("provenanceStatus")}), ensure_ascii=False))


def _train(a, kind):
    ctx = _prepare(a)
    within, cross = partition_pairs(ctx.pairs, ctx.samples, ctx.sp)
    _require_count(len(_usable_pairs(within["train"])), a.min_train_pairs,
                   "INSUFFICIENT_TRAIN_PAIRS", "usable train pair",
                   {"crossSplitPairsExcluded": len(cross),
                    "totalPairs": len(ctx.pairs)})
    _require_count(len(_usable_pairs(within["val"])), a.min_val_pairs,
                   "INSUFFICIENT_VAL_PAIRS", "usable val pair",
                   {"crossSplitPairsExcluded": len(cross)})
    calib_anchors, calib_excluded = _calibration_anchors(ctx)
    _require_count(len(calib_anchors), a.min_calibration_anchors,
                   "INSUFFICIENT_CALIBRATION_ANCHORS", "calibration anchor",
                   {"calibrationAnchorsExcludedOtherSplits": calib_excluded})
    feats = _feature_vectors_for(ctx)
    head, val_acc = train_head(kind, within["train"], feats, within["val"],
                               epochs=a.epochs, seed=ctx.seed,
                               min_train_pairs=a.min_train_pairs)
    calib = calibrate(head, calib_anchors, feats, ctx.gender_by_id,
                      a.min_calibration_anchors)
    evaluation = evaluate_head(head, calib, ctx.samples, ctx.pairs, ctx.anchors,
                               feats, ctx.sp, ctx.seed)
    config = {**ctx.config, "layout": ctx.layout}
    artifact = build_artifact(head, calib, evaluation, ctx.semantic_bank,
                              config, _normalization(ctx), _dataset_info(ctx),
                              ctx.provenance)
    write_artifact(a.out, artifact)
    print(json.dumps(to_jsonable(
        {"kind": kind, "encoderId": ENCODER_ID, "layout": ctx.layout,
         "valPairAccuracy": val_acc,
         "testPairAccuracy": evaluation["perSplit"]["test"]["pairAccuracy"],
         "trainedPairs": len(_usable_pairs(within["train"])),
         "crossSplitPairsExcluded": len(cross),
         "calibrationAnchorsUsed": len(calib_anchors),
         "calibrationAnchorsExcludedOtherSplits": calib_excluded,
         "calibration": calib, "semanticStatus": ctx.semantic_bank["status"],
         "checksum": artifact["checksum"]["value"], "out": a.out}),
        ensure_ascii=False))


def cmd_prototype(a):
    ctx = _prepare(a)
    if ctx.layout.get("semantic") or ctx.layout.get("local"):
        _fail(PipelineError, "LAYOUT_UNSUPPORTED_FOR_PROTOTYPE",
              "prototype head는 embedding layout만 지원")
    train_samples = [s for s in ctx.samples if s["subjectGroupId"] in ctx.sp["train"]]
    head = prototype(train_samples, ctx.embs)
    calib_anchors, calib_excluded = _calibration_anchors(ctx)
    _require_count(len(calib_anchors), a.min_calibration_anchors,
                   "INSUFFICIENT_CALIBRATION_ANCHORS", "calibration anchor",
                   {"calibrationAnchorsExcludedOtherSplits": calib_excluded})
    calib = calibrate(head, calib_anchors, ctx.embs, ctx.gender_by_id,
                      a.min_calibration_anchors)
    evaluation = evaluate_head(head, calib, ctx.samples, ctx.pairs, ctx.anchors,
                               ctx.embs, ctx.sp, ctx.seed)
    artifact = build_artifact(head, calib, evaluation, ctx.semantic_bank,
                              ctx.config, _normalization(ctx), _dataset_info(ctx),
                              ctx.provenance)
    write_artifact(a.out, artifact)
    print(json.dumps(to_jsonable(
        {"kind": "prototype", "prototypeTrainSamples": len(train_samples),
         "testPairAccuracy": evaluation["perSplit"]["test"]["pairAccuracy"],
         "crossSplitPairsExcluded": evaluation["crossSplitPairsExcluded"],
         "calibrationAnchorsUsed": len(calib_anchors),
         "calibrationAnchorsExcludedOtherSplits": calib_excluded,
         "checksum": artifact["checksum"]["value"], "out": a.out}),
        ensure_ascii=False))


def cmd_evaluate(a):
    ctx = _prepare(a)
    art = load_artifact(a.artifact)
    within, cross = partition_pairs(ctx.pairs, ctx.samples, ctx.sp)
    _require_count(len(_usable_pairs(within["test"])), a.min_test_pairs,
                   "INSUFFICIENT_TEST_PAIRS", "usable test pair",
                   {"crossSplitPairsExcluded": len(cross)})
    evaluation = evaluate_head(art["head"], art["calibration"], ctx.samples,
                               ctx.pairs, ctx.anchors, ctx.embs, ctx.sp, ctx.seed)
    print(json.dumps(to_jsonable(
        {"testPairAccuracy": evaluation["perSplit"]["test"]["pairAccuracy"],
         "testPairs": evaluation["perSplit"]["test"]["usablePairs"],
         "testAnchorMAE": evaluation["perSplit"]["test"]["anchorMAE"],
         "crossSplitPairsExcluded": len(cross),
         "perSplit": evaluation["perSplit"],
         "artifactSchemaVersion": art.get("schemaVersion", "LEGACY_UNVERIFIED"),
         "note": "실데이터 없으면 NOT_VERIFIED"}), ensure_ascii=False))


def cmd_ablation(a):
    ctx = _prepare(a)
    result = run_ablation(ctx.samples, ctx.pairs, ctx.anchors, ctx.embs, ctx.sp,
                          ctx.semantic_bank, epochs=a.epochs, seed=ctx.seed,
                          min_train_pairs=a.min_train_pairs,
                          min_val_pairs=a.min_val_pairs,
                          min_calibration_anchors=a.min_calibration_anchors,
                          min_test_pairs=a.min_test_pairs)
    if a.out:
        atomic_write_json(a.out, result)
    print(json.dumps(to_jsonable(result), ensure_ascii=False))


def generate_text_embeddings(prompts):
    """text tower ONNX로 semantic prompt embedding을 직접 생성한다.

    SigLIP2: lowercase + Gemma tokenizer(tokenizer.json) + <eos> +
    <pad>(0) 64 토큰 패딩. tokenizers 패키지가 없으면 오류코드로
    중단한다 (지어낸 embedding 금지). CLIP은 text tower 단독 자산이
    없어 --text-embeddings 파일 입력을 쓴다."""
    if ENCODER_ID != "siglip2-base-patch16-224":
        _fail(PipelineError, "TEXT_EMBEDDING_GENERATION_UNSUPPORTED",
              f"{ENCODER_ID}는 text embedding 자동 생성을 지원하지 않음. "
              "--text-embeddings 파일을 입력하세요")
    try:
        from tokenizers import Tokenizer
    except ImportError:
        _fail(PipelineError, "TOKENIZERS_NOT_INSTALLED",
              "tokenizers 패키지 필요: pip install -r training/requirements.txt")
    tokenizer_path = MODELS / CONTRACT["tokenizerFile"]
    text_path = MODELS / CONTRACT["textFile"]
    for path in (tokenizer_path, text_path):
        if not path.exists():
            _fail(PipelineError, "MODEL_NOT_FOUND",
                  f"자산 없음: {path.name}. provision_encoder.py 먼저 실행",
                  {"path": str(path)})
    tokenizer = Tokenizer.from_file(str(tokenizer_path))
    max_len = int(CONTRACT.get("textMaxLength", 64))
    # Gemma special token: <pad>=0, <eos>=1 (tokenizer.json 기준 조회 우선)
    eos_id = tokenizer.token_to_id("<eos>")
    pad_id = tokenizer.token_to_id("<pad>")
    if eos_id is None:
        eos_id = 1
    if pad_id is None:
        pad_id = 0
    sess = load_session(model_file=CONTRACT["textFile"])
    out_names = [o.name for o in sess.get_outputs()]
    chosen = "pooler_output" if "pooler_output" in out_names else out_names[-1]
    result = {}
    for prompt in prompts:
        text = prompt.lower() if CONTRACT.get("textLowercase") else prompt
        ids = tokenizer.encode(text, add_special_tokens=False).ids
        # tokenizer.json post-processor가 이미 pad로 채우므로 제거 후 eos 부착
        ids = [i for i in ids if i != pad_id]
        ids = (ids + [eos_id])[:max_len]
        ids = ids + [pad_id] * (max_len - len(ids))
        y = sess.run([chosen], {
            "input_ids": np.array([ids], dtype=np.int64)})[0][0]
        result[prompt] = _validate_encoder_output(y, f"text:{prompt!r}").tolist()
    return result


def cmd_semantic_bank(a):
    set_encoder(getattr(a, "encoder", DEFAULT_ENCODER) or DEFAULT_ENCODER)
    if getattr(a, "generate", False):
        text_embs = generate_text_embeddings(semantic_prompts())
        if getattr(a, "text_embeddings_out", None):
            atomic_write_json(a.text_embeddings_out, text_embs)
        bank = build_semantic_bank(text_embs)
    else:
        bank = build_semantic_bank(
            load_text_embeddings(a.text_embeddings) if a.text_embeddings else None)
    atomic_write_json(a.out, bank)
    print(json.dumps({"status": bank["status"], "version": bank["version"],
                      "encoderId": ENCODER_ID, "embeddingDim": EMBEDDING_DIM,
                      "features": [f["name"] for f in bank["features"]],
                      "prompts": len(semantic_prompts()), "out": a.out},
                     ensure_ascii=False))
    return



def cmd_quant_compare(a):
    if not a.candidate_embeddings:
        _fail(PipelineError, "QUANT_CANDIDATE_EMBEDDINGS_REQUIRED",
              "--candidate-embeddings (예: INT8 embedding 파일) 필수")
    ctx = _prepare(a)
    candidate, _prov = load_embeddings_file(a.candidate_embeddings, ctx.samples)
    art = load_artifact(a.artifact)
    result = compare_quantization_embeddings(art["head"], art["calibration"],
                                             ctx.embs, candidate, ctx.gender_by_id)
    result = {"reference": a.embeddings or f"encoder:{a.quant}",
              "candidate": a.candidate_embeddings, **result}
    if a.out:
        atomic_write_json(a.out, result)
    print(json.dumps(to_jsonable(result), ensure_ascii=False))


def cmd_golden_fixture(a):
    expected = generate_golden_fixture(a.out_dir, seed=a.seed)
    print(json.dumps(to_jsonable({"outDir": a.out_dir, **expected}), ensure_ascii=False))


def cmd_verify(a):
    art = _read_json_file(a.artifact, not_found_code="ARTIFACT_NOT_FOUND",
                          invalid_code="ARTIFACT_INVALID_JSON", what="artifact")
    print(json.dumps(to_jsonable(verify_artifact(art)), ensure_ascii=False))


def cmd_label(a):
    """최소 labeling: add/pair/anchor/list — dataset.json 직접 편집 (검증 후 atomic 저장)."""
    p = Path(a.data)
    d = _read_json_file(p, not_found_code="DATASET_NOT_FOUND",
                        invalid_code="DATASET_INVALID_JSON", what="dataset") \
        if p.exists() else {"samples": [], "pairs": [], "anchors": []}
    if not isinstance(d, dict):
        _fail(DatasetIntegrityError, "DATASET_SCHEMA_INVALID", "dataset은 object여야 함")
    for key in ("samples", "pairs", "anchors"):
        d.setdefault(key, [])
    if a.action == "list":
        print(json.dumps({k: len(d[k]) for k in ("samples", "pairs", "anchors")}))
        return
    if a.action == "add":
        sample = {"id": a.id, "imageRef": a.image, "subjectGroupId": a.group,
                  "gender": a.gender, "tier": a.tier, "sourceType": a.source,
                  "usagePermission": a.permission}
        if getattr(a, "face_bbox", None):
            try:
                sample["faceBbox"] = json.loads(a.face_bbox)
            except json.JSONDecodeError as e:
                _fail(DatasetIntegrityError, "INVALID_FACE_BBOX",
                      f"--face-bbox JSON 파싱 실패: {e}")
        d["samples"].append(sample)
    elif a.action == "pair":
        if a.label == "skip":
            label = "skip"
        else:
            try:
                label = float(a.label)
            except (TypeError, ValueError):
                _fail(DatasetIntegrityError, "INVALID_PAIR_LABEL",
                      f"label은 1|0.5|0|skip: {a.label!r}")
        d["pairs"].append({"aId": a.a, "bId": a.b, "label": label})
    elif a.action == "anchor":
        try:
            anchor_score = float(a.score)
        except (TypeError, ValueError):
            _fail(DatasetIntegrityError, "INVALID_ANCHOR_SCORE",
                  f"anchor score는 0..100 숫자: {a.score!r}")
        d["anchors"].append({"id": a.id, "score": anchor_score})
    validate_dataset(d["samples"], d["pairs"], d["anchors"])
    atomic_write_json(p, d)
    print("saved", a.data)


def cmd_bench(a):
    from PIL import Image

    set_encoder(getattr(a, "encoder", None) or DEFAULT_ENCODER)
    rng = np.random.default_rng(0)
    imgs = [Image.fromarray(rng.integers(0, 255, (400, 300, 3), dtype=np.uint8))
            for _ in range(10)]
    quants = ("fp32", "int8") if ENCODER_ID == "clip-vit-b-32" else ("fp32",)
    ref = None
    for quant in quants:
        t0 = time.time(); sess = load_session(quant); cold = time.time() - t0
        ts, outs = [], []
        for img in imgs:
            t0 = time.time()
            y = run_vision_session(sess, preprocess(img))
            ts.append((time.time() - t0) * 1000); outs.append(l2(y))
        if quant == "fp32":
            ref = outs
        cos = float(np.mean([float(x @ y) for x, y in zip(ref, outs)]))
        model_file = (f"clip-vision-{quant}.onnx"
                      if ENCODER_ID == "clip-vit-b-32" else CONTRACT["visionFile"])
        print(json.dumps({"encoderId": ENCODER_ID, "quant": quant,
                          "modelFile": model_file,
                          "sizeMB": round((MODELS / model_file).stat().st_size / 1e6, 1),
                          "coldLoadS": round(cold, 2),
                          "warmMsMean": round(float(np.mean(ts)), 1),
                          "warmMsP95": round(float(np.percentile(ts, 95)), 1),
                          "cosineVsFp32": round(cos, 4), "dim": EMBEDDING_DIM,
                          "note": "합성 이미지 latency 실측, 품질 아님"}))


def _default_args(**over):
    base = {"data": "training/data/dataset.json", "embeddings": None,
            "quant": "fp32", "out": "training/data/artifact.json",
            "artifact": "training/data/artifact.json", "seed": 42,
            "epochs": 300, "min_train_pairs": MIN_TRAIN_PAIRS,
            "min_val_pairs": MIN_VAL_PAIRS,
            "min_calibration_anchors": MIN_CALIBRATION_ANCHORS,
            "min_test_pairs": MIN_TEST_PAIRS, "text_embeddings": None,
            "candidate_embeddings": None, "cache_dir": None,
            "crop_mode": "auto", "check_images": False,
            "encoder": DEFAULT_ENCODER, "layout": "embedding",
            "semantic_generate": False}
    base.update(over)
    return SimpleNamespace(**base)


def cmd_smoke(_a):
    """합성 fixture로 pipeline 기능 검증 — 성능 검증 아님."""
    from PIL import Image

    def expect_code(code, fn):
        try:
            fn()
        except PipelineError as e:
            if e.code != code:
                raise
            return
        _fail(PipelineError, "SMOKE_FAILED", f"{code} 예외가 발생해야 하는데 통과함")

    # 1) golden fixture → validate/split/train/verify/evaluate/ablation
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        expected = generate_golden_fixture(td / "golden", seed=42)
        if expected["crossSplitPairsExcluded"] != 0:
            _fail(PipelineError, "SMOKE_FAILED", "golden cross-split pair는 0이어야 함")
        samples, pairs, anchors = load_dataset(td / "golden" / "dataset.json")
        validate_dataset(samples, pairs, anchors)
        sp = split_groups(samples, seed=42)
        if set(sp) != set(SPLIT_NAMES) or any(not sp[k] for k in SPLIT_NAMES):
            _fail(PipelineError, "SMOKE_FAILED", "4 split이 모두 비어 있지 않아야 함")
        # cross-split pair 제외 건수
        grp, split_of = _group_of(samples), _split_of_group(sp)
        train_id = next(s["id"] for s in samples if split_of[grp[s["id"]]] == "train")
        test_id = next(s["id"] for s in samples if split_of[grp[s["id"]]] == "test")
        _within, cross = partition_pairs(
            pairs + [{"aId": train_id, "bId": test_id, "label": 1}], samples, sp)
        if len(cross) != 1:
            _fail(PipelineError, "SMOKE_FAILED", "cross-split pair 1건이 제외되어야 함")
        args = _default_args(data=str(td / "golden" / "dataset.json"),
                             embeddings=str(td / "golden" / "embeddings.json"),
                             out=str(td / "artifact.json"), epochs=150)
        _train(args, "linear")
        art = load_artifact(td / "artifact.json", require_canonical=True)
        for section in ("schemaVersion", "manifest", "featureConfig", "normalization",
                        "semantic", "head", "calibration", "evaluation", "checksum"):
            if section not in art:
                _fail(PipelineError, "SMOKE_FAILED", f"artifact section 누락: {section}")
        tampered = json.loads(json.dumps(art))
        tampered["calibration"]["center"] += 1
        expect_code("ARTIFACT_CHECKSUM_MISMATCH", lambda: verify_artifact(tampered))
        # calibration anchor는 calibration split 것만 사용됐는지
        if art["calibration"]["anchorCount"] != len(anchors):
            _fail(PipelineError, "SMOKE_FAILED", "golden anchor는 전부 calibration split")
        embs, _prov = load_embeddings_file(td / "golden" / "embeddings.json", samples)
        # semantic bank: 미계산 상태와 text embedding 입력 시 prototype 계산
        bank_empty = build_semantic_bank()
        if bank_empty["status"] != "NOT_COMPUTED":
            _fail(PipelineError, "SMOKE_FAILED", "semantic bank 기본 상태는 NOT_COMPUTED")
        expect_code("SEMANTIC_BANK_NOT_COMPUTED",
                    lambda: semantic_features(embs[samples[0]["id"]], bank_empty))
        rng = np.random.default_rng(7)
        text_embs = {p: l2(rng.normal(size=EMBEDDING_DIM)).tolist()
                     for p in semantic_prompts()}
        bank = build_semantic_bank(text_embs)
        if bank["status"] != "COMPUTED" or \
                semantic_features(embs[samples[0]["id"]], bank).shape != (len(SEMANTIC_FEATURES),):
            _fail(PipelineError, "SMOKE_FAILED", "semantic prototype/feature 계산 실패")
        ablation = run_ablation(samples, pairs, anchors, embs, sp, bank, epochs=80)
        for name in ("F0", "F1", "F2", "F3"):
            if ablation["results"][name]["status"] != "COMPLETED":
                _fail(PipelineError, "SMOKE_FAILED", f"ablation {name} 미완료")
        for name in ("F4", "F5", "F6"):
            if ablation["results"][name]["status"] != "NOT_RUN":
                _fail(PipelineError, "SMOKE_FAILED",
                      f"local feature 없는데 {name}이 NOT_RUN이 아님")
        print("golden+artifact+ablation F0-F3 OK, F4-F6 NOT_RUN(local 없음)",
              {k: (round(v["testPairAccuracy"], 3)
                   if v.get("testPairAccuracy") is not None else v["status"])
               for k, v in ablation["results"].items()})
        # local feature가 있으면 F4-F6 완료 (합성 local 값)
        local_samples = []
        for s in samples:
            base = 1.0 if s["tier"] == "positive" else 0.0
            local_samples.append({**s, "localFeatures": {
                k: base + float(rng.normal(0, 0.1)) for k in LOCAL_FEATURE_KEYS}})
        ablation_local = run_ablation(
            local_samples, pairs, anchors, embs, sp, bank, epochs=80)
        for name in ("F4", "F5", "F6"):
            if ablation_local["results"][name]["status"] != "COMPLETED":
                _fail(PipelineError, "SMOKE_FAILED", f"ablation {name} 미완료")
        print("ablation F4-F6 local OK (합성)")
        # train pair 부족 fail-closed (대체 데이터 없음)
        small = {"samples": samples[:8], "pairs": pairs[:2], "anchors": []}
        atomic_write_json(td / "small.json", small)
        atomic_write_json(td / "small-embs.json",
                          {s["id"]: embs[s["id"]].tolist() for s in samples[:8]})
        expect_code("INSUFFICIENT_TRAIN_PAIRS", lambda: _train(
            _default_args(data=str(td / "small.json"),
                          embeddings=str(td / "small-embs.json"),
                          out=str(td / "small-artifact.json")), "linear"))

    # 2) dataset integrity 오류코드
    bad = [{"id": "x", "imageRef": "a.jpg", "subjectGroupId": "g1", "gender": "male",
            "tier": "positive", "sourceType": "real", "usagePermission": ""}]
    try:
        validate_dataset(bad, [], [])
        _fail(PipelineError, "SMOKE_FAILED", "usagePermission 누락이 통과함")
    except DatasetIntegrityError as e:
        codes = [err["code"] for err in e.details["errors"]]
        if "MISSING_USAGE_PERMISSION" not in codes:
            raise

    # 3) 이미지 검증 + head-aware crop + cache hit/무효화
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        rgba = Image.new("RGBA", (200, 160), (200, 150, 120, 255))
        for x in range(50):
            for y in range(160):
                rgba.putpixel((x, y), (0, 0, 0, 0))
        img_path = td / "face.png"
        rgba.save(img_path)
        img, info = validate_image(img_path)
        if img.mode != "RGB" or not info["alphaCompositedOnWhite"] \
                or info["transparentPixelRatio"] <= 0:
            _fail(PipelineError, "SMOKE_FAILED", "투명 PNG 검증/합성 실패")
        expect_code("IMAGE_DECODE_FAILED",
                    lambda: validate_image_bytes(b"not an image", "bad"))
        expect_code("IMAGE_DIMENSIONS_TOO_SMALL",
                    lambda: validate_image_bytes(_png_bytes(Image.new("RGB", (8, 8))), "tiny"))
        cropped, crop_info = head_aware_crop(
            img, [0.4, 0.25, 0.2, 0.3], {"mode": "head-aware"})
        # crop golden parity: inference_worker.head_crop_box와 같은 박스
        sys.path.insert(0, str(ROOT))
        import inference_worker as worker
        worker_box = worker.head_crop_box(
            {"x0": 0.4, "y0": 0.25, "x1": 0.6, "y1": 0.55}, 200, 160)
        if list(worker_box) != crop_info["cropBoxPx"]:
            _fail(PipelineError, "SMOKE_FAILED",
                  f"crop parity 불일치 worker={worker_box} pipeline={crop_info['cropBoxPx']}")
        # preprocess parity (양 encoder 계약)
        for enc_id in ENCODERS:
            set_encoder(enc_id)
            a_arr = preprocess(img)
            b_arr = worker.preprocess(img, ENCODERS[enc_id])
            if a_arr.shape != (1, 3, 224, 224) or not np.allclose(a_arr, b_arr):
                _fail(PipelineError, "SMOKE_FAILED",
                      f"preprocess parity 불일치: {enc_id}")
        set_encoder(DEFAULT_ENCODER)
        print("crop+preprocess golden parity OK (clip/siglip2)")
        if crop_info["appliedMode"] != "head-aware" or cropped.size[0] != cropped.size[1]:
            _fail(PipelineError, "SMOKE_FAILED", "head-aware crop 실패")
        expect_code("FACE_BBOX_REQUIRED",
                    lambda: head_aware_crop(img, None, {"mode": "head-aware"}))
        calls = {"n": 0}

        def fake_encoder(_img):
            calls["n"] += 1
            return np.ones(EMBEDDING_DIM)

        cache_dir = td / "cache"
        bbox = [0.4, 0.25, 0.2, 0.3]
        _e1, rep1 = embed_images([img_path], face_bboxes=[bbox], cache_dir=cache_dir,
                                 encoder=fake_encoder, return_report=True)
        _e2, rep2 = embed_images([img_path], face_bboxes=[bbox], cache_dir=cache_dir,
                                 encoder=fake_encoder, return_report=True)
        if calls["n"] != 1 or rep1["cacheMisses"] != 1 or rep2["cacheHits"] != 1:
            _fail(PipelineError, "SMOKE_FAILED", "cache hit 검증 실패")
        key = rep1["details"][0]["cacheKey"]
        (cache_dir / f"{key}.npy").write_bytes(b"corrupted")
        _e3, rep3 = embed_images([img_path], face_bboxes=[bbox], cache_dir=cache_dir,
                                 encoder=fake_encoder, return_report=True)
        if calls["n"] != 2 or rep3["invalidCacheEntries"] != 1:
            _fail(PipelineError, "SMOKE_FAILED", "손상 cache 재계산 실패")
        # cache key는 quant/crop/bbox가 바뀌면 달라진다
        # (기본 SigLIP2는 fp32만 provisioning되므로 quant 값만 바꿔 비교)
        cfg = feature_config("fp32")
        material = cache_key_material(info["imageSha256"], cfg, crop_info)
        if cache_key(info["imageSha256"], {**cfg, "quant": "int8"}, crop_info) == \
                canonical_sha256(material):
            _fail(PipelineError, "SMOKE_FAILED", "quant가 cache key에 반영되지 않음")
        print("image-validation+head-crop+cache OK")

    # 4) quantization 점수 MAE/순위역전
    qc = compare_quantization_scores([90, 80, 70, 60], [88, 82, 65, 75])
    if qc["rankInversions"] != 1 or abs(qc["scoreMAE"] - 6.0) > 1e-9:
        _fail(PipelineError, "SMOKE_FAILED", f"quant compare 오류: {qc}")
    print("quant-compare OK", qc)

    # 5) 기존 fixture 학습 경로 (linear/mlp/prototype/calibrate)
    rng = np.random.default_rng(0)
    pos = l2(rng.normal(size=EMBEDDING_DIM))
    samples, pairs, anchors, embs = [], [], [], {}
    for i in range(40):
        tier = "positive" if i < 20 else "ordinary"
        e = l2(pos * (0.8 if tier == "positive" else -0.2) + rng.normal(0, .3, EMBEDDING_DIM))
        sid = f"s{i}"; embs[sid] = e
        samples.append({"id": sid, "gender": "male" if i % 2 else "female", "tier": tier,
                        "subjectGroupId": f"g{i}", "sourceType": "synthetic",
                        "usagePermission": "fixture", "imageRef": f"fixture://{sid}"})
        anchors.append({"id": sid, "score": 90 if tier == "positive" else 75})
    for i in range(20):
        pairs.append({"aId": f"s{i}", "bId": f"s{i + 20}", "label": 1})
    for kind in ("linear", "mlp"):
        head, _ = train_head(kind, pairs, embs, [])
        calib = calibrate(head, anchors, embs)
        print(kind, "fixture pairAcc", pair_accuracy(head, pairs, embs),
              "score pos/ord", round(score(head, calib, embs["s0"]), 1),
              round(score(head, calib, embs["s39"]), 1))
    proto_head = prototype(samples, embs)
    print("prototype fixture pairAcc", pair_accuracy(proto_head, pairs, embs))
    expect_code("INSUFFICIENT_CALIBRATION_ANCHORS",
                lambda: calibrate(proto_head, anchors[:2], embs))
    print("smoke OK (합성 fixture, 실제 성능 NOT_VERIFIED)")


def _png_bytes(img):
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _add_common(p, out_default="training/data/artifact.json"):
    p.add_argument("--data", default="training/data/dataset.json")
    p.add_argument("--embeddings")
    p.add_argument("--quant", default="fp32", choices=["fp32", "int8"])
    p.add_argument("--out", default=out_default)
    p.add_argument("--artifact", default="training/data/artifact.json")
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--epochs", type=int, default=300)
    p.add_argument("--min-train-pairs", type=int, default=MIN_TRAIN_PAIRS)
    p.add_argument("--min-val-pairs", type=int, default=MIN_VAL_PAIRS)
    p.add_argument("--min-calibration-anchors", type=int,
                   default=MIN_CALIBRATION_ANCHORS)
    p.add_argument("--min-test-pairs", type=int, default=MIN_TEST_PAIRS)
    p.add_argument("--text-embeddings")
    p.add_argument("--candidate-embeddings")
    p.add_argument("--cache-dir")
    p.add_argument("--crop-mode", default="auto",
                   choices=["auto", "head-aware", "center"])
    p.add_argument("--check-images", action="store_true")
    p.add_argument("--encoder", default=DEFAULT_ENCODER,
                   choices=sorted(ENCODERS))
    p.add_argument("--layout", default="embedding", choices=sorted(LAYOUTS))
    p.add_argument("--semantic-generate", action="store_true",
                   help="text tower로 semantic bank 직접 생성 (SigLIP2)")


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("download", "smoke", "setup"):
        sub.add_parser(name)
    p = sub.add_parser("bench")
    p.add_argument("--encoder", default=DEFAULT_ENCODER, choices=sorted(ENCODERS))
    p = sub.add_parser("provision")
    p.add_argument("--encoder", default=DEFAULT_ENCODER,
                   choices=sorted(ENCODERS))
    p.add_argument("--vision-only", action="store_true")
    p.add_argument("--force", action="store_true")
    for name in ("validate", "split", "embed", "prototype", "train-linear",
                 "train-mlp", "calibrate", "evaluate", "export", "verify", "all"):
        _add_common(sub.add_parser(name))
    _add_common(sub.add_parser("ablation"), out_default=None)
    _add_common(sub.add_parser("quant-compare"), out_default=None)
    p = sub.add_parser("semantic-bank")
    p.add_argument("--text-embeddings")
    p.add_argument("--generate", action="store_true",
                   help="text tower ONNX로 prompt embedding 직접 생성")
    p.add_argument("--text-embeddings-out")
    p.add_argument("--encoder", default=DEFAULT_ENCODER, choices=sorted(ENCODERS))
    p.add_argument("--out", default="training/data/semantic-bank.json")
    p = sub.add_parser("golden-fixture")
    p.add_argument("--out-dir", "--out", dest="out_dir",
                   default="training/data/golden-fixture")
    p.add_argument("--seed", type=int, default=42)
    p = sub.add_parser("label")
    p.add_argument("action", choices=["add", "pair", "anchor", "list"])
    p.add_argument("--data", default="training/data/dataset.json")
    for f in ("--id", "--image", "--group", "--gender", "--tier", "--source",
              "--permission", "--a", "--b", "--label", "--score", "--face-bbox"):
        p.add_argument(f)
    a = ap.parse_args(argv)
    try:
        if a.cmd == "setup":
            print("python3 -m venv training/.venv && training/.venv/bin/pip install "
                  "-r training/requirements.txt  # CPU-only, torch 불필요")
        elif a.cmd == "download":
            cmd_download(a)
        elif a.cmd == "provision":
            import provision_encoder
            raise SystemExit(provision_encoder.main(
                ["--encoder", a.encoder]
                + (["--vision-only"] if a.vision_only else [])
                + (["--force"] if a.force else [])))
        elif a.cmd == "smoke":
            cmd_smoke(a)
        elif a.cmd == "bench":
            cmd_bench(a)
        elif a.cmd == "validate":
            cmd_validate(a)
        elif a.cmd == "split":
            cmd_split(a)
        elif a.cmd == "embed":
            cmd_embed(a)
        elif a.cmd == "label":
            cmd_label(a)
        elif a.cmd == "prototype":
            cmd_prototype(a)
        elif a.cmd in ("train-linear", "train-mlp", "calibrate", "export", "all"):
            _train(a, "mlp" if a.cmd == "train-mlp" else "linear")
        elif a.cmd == "evaluate":
            cmd_evaluate(a)
        elif a.cmd == "verify":
            cmd_verify(a)
        elif a.cmd == "ablation":
            cmd_ablation(a)
        elif a.cmd == "semantic-bank":
            cmd_semantic_bank(a)
        elif a.cmd == "quant-compare":
            cmd_quant_compare(a)
        elif a.cmd == "golden-fixture":
            cmd_golden_fixture(a)
    except PipelineError as e:
        print(json.dumps(e.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
