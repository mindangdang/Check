#!/usr/bin/env python3
"""Canonical server inference worker (persistent, JSON-lines over stdin/stdout).

One process loads the ONNX vision session and the scoring artifact exactly
once at startup (snapshot-pinned by SHA-256) and then serves requests until
shutdown. It is spawned and supervised by ``standalone/inference.ts``; it is
never spawned per request.

Protocol (one JSON object per line, stdout is protocol-only, logs go to
stderr):

  -> {"id": "...", "op": "health"|"warmup"|"analyze"|"shutdown", ...}
  <- {"type": "hello", "protocolVersion": 1, "health": {...}}   (once, at start)
  <- {"id": "...", "ok": true,  "result": {...}}
  <- {"id": "...", "ok": false, "error": {"code": ..., "message": ...,
                                           "retryable": bool}}

``analyze`` payload::

  {"consent": true,
   "image": {"dataBase64": "...", "mimeType": "image/jpeg"|"image/png"},
   "headBbox": {"x0": 0..1, "y0": 0..1, "x1": 0..1, "y1": 0..1},
   "gender": "male"|"female"|null}          # optional, never inferred

``headBbox`` is the face/head box in normalized coordinates of the
EXIF-transposed image as displayed to the user (MediaPipe box / image size).

Fail-closed rules (no fake scores, ever):

- Encoder file missing/corrupt/checksum mismatch, artifact missing,
  head/calibration missing or malformed, preprocessing/crop version
  mismatch, or a RESEARCH_ONLY encoder without ``--allow-research-only``
  all yield ``status: "model_unavailable"`` with ``score: null``.
- The image is decoded in memory only. Nothing (image, embedding, EXIF)
  is written to disk or logged.

Canonical preprocessing (``clip-official-224-v1``, identical to
``clip_pipeline.preprocess``): head-aware square crop (``head-crop-v1``,
see ``head_crop_box``), resize shortest side to 224 with bicubic, center
crop 224x224, scale to [0,1], normalize with the official CLIP mean/std,
NCHW float32.

Artifact formats accepted (both existing producers):

1. ``clip_pipeline.py`` export: ``{head, calibration:{center,temperature},
   manifest:{modelId, revision, embeddingDim, preprocessingVersion, ...}}``
   where head is linear/mlp/prototype. A prototype export without
   calibration is incomplete and stays ``model_unavailable``.
2. ``learnedEngine.ts`` ModelArtifact: ``{manifest, prototype?, head?,
   calibration:{kind:"sigmoid"|"piecewise", ...}, normalization, checksum}``.
   Its FNV checksum is not re-verified here; integrity is the SHA-256
   snapshot pinned by the supervisor (``--expected-artifact-sha256``).

Switching encoder family (e.g. SigLIP 768d, mean/std 0.5) is NOT a file
swap: preprocessing constants, embedding dim and the head all change.
That requires a new preprocessingVersion and code change here; see
docs/AI-HARDENING.md.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import io
import json
import math
import os
import signal
import sys
import time
from pathlib import Path

import numpy as np

PROTOCOL_VERSION = 1
PREPROCESSING_VERSION = "clip-official-224-v1"
CROP_VERSION = "head-crop-v1"
INPUT_SIZE = 224
CLIP_MEAN = (0.48145466, 0.4578275, 0.40821073)
CLIP_STD = (0.26862954, 0.26130258, 0.27577711)
# Head-crop expansion relative to the face box. Matches the client Style
# ROI padding (client/src/face/styleContext.ts) so training crops and
# inference crops frame hair/neck/shoulders the same way.
PAD_LEFT = PAD_RIGHT = 0.55
PAD_TOP = 0.45
PAD_BOTTOM = 0.85

ROOT = Path(__file__).resolve().parent
DEFAULT_MODEL = ROOT / "models" / "clip-vision-fp32.onnx"
DEFAULT_MANIFEST = ROOT / "models" / "manifest.json"


def log(event: str, **fields) -> None:
    """Structured log to stderr. Never log image data or embeddings."""
    print(json.dumps({"event": event, **fields}, ensure_ascii=False),
          file=sys.stderr, flush=True)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class WorkerError(Exception):
    def __init__(self, code: str, message: str, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable


# --------------------------------------------------------------------------
# Artifact snapshot: loaded once, validated, immutable for process lifetime.
# --------------------------------------------------------------------------

def _finite_vec(value, length: int | None, what: str) -> list[float]:
    if not isinstance(value, (list, tuple)):
        raise WorkerError("model_unavailable", f"artifact {what} is not an array")
    if length is not None and len(value) != length:
        raise WorkerError(
            "model_unavailable",
            f"artifact {what} length {len(value)} != {length}")
    out = []
    for x in value:
        if isinstance(x, bool) or not isinstance(x, (int, float)) \
                or not math.isfinite(float(x)):
            raise WorkerError("model_unavailable",
                              f"artifact {what} contains non-finite value")
        out.append(float(x))
    return out


def _finite_matrix(value, rows: int, cols: int, what: str) -> list[list[float]]:
    if not isinstance(value, (list, tuple)) or len(value) != rows:
        raise WorkerError("model_unavailable",
                          f"artifact {what} must be {rows}x{cols}")
    return [_finite_vec(row, cols, what) for row in value]


def normalize_artifact(raw: dict, embedding_dim: int) -> dict:
    """Validate + normalize either artifact format. Raises WorkerError
    with code model_unavailable on any incompleteness (fail-closed)."""
    if not isinstance(raw, dict):
        raise WorkerError("model_unavailable", "artifact is not a JSON object")
    manifest = raw.get("manifest") if isinstance(raw.get("manifest"), dict) else {}
    warnings: list[str] = []

    preprocessing = manifest.get("preprocessingVersion")
    if preprocessing is None:
        warnings.append("preprocessing_version_undeclared")
    elif preprocessing != PREPROCESSING_VERSION:
        raise WorkerError(
            "model_unavailable",
            f"artifact preprocessingVersion {preprocessing!r} != "
            f"{PREPROCESSING_VERSION!r}; re-embed/re-export canonically")

    crop_version = manifest.get("cropVersion")
    if crop_version is None:
        warnings.append("crop_version_undeclared")
    elif crop_version != CROP_VERSION:
        raise WorkerError("model_unavailable",
                          f"artifact cropVersion {crop_version!r} != {CROP_VERSION!r}")

    declared_dim = manifest.get("embeddingDim")
    if declared_dim is not None and int(declared_dim) != embedding_dim:
        raise WorkerError(
            "model_unavailable",
            f"artifact embeddingDim {declared_dim} != encoder dim {embedding_dim}")

    status = manifest.get("status")
    if status in ("IMPLEMENTATION_COMPLETE", "TRAINING_DATA_REQUIRED"):
        raise WorkerError("model_unavailable",
                          f"artifact status {status} is not trained/validated")
    if status is None:
        warnings.append("artifact_status_undeclared")

    head = raw.get("head")
    if head is None and isinstance(raw.get("prototype"), dict):
        head = raw["prototype"]
    if not isinstance(head, dict) or "kind" not in head:
        raise WorkerError("model_unavailable", "artifact head missing")
    kind = head["kind"]
    norm_head: dict = {"kind": kind}
    if kind == "linear":
        norm_head["weights"] = _finite_vec(head.get("weights"), embedding_dim,
                                           "linear weights")
        bias = head.get("bias", 0.0)
        if isinstance(bias, bool) or not isinstance(bias, (int, float)) \
                or not math.isfinite(float(bias)):
            raise WorkerError("model_unavailable", "artifact linear bias invalid")
        norm_head["bias"] = float(bias)
    elif kind == "mlp":
        w1 = head.get("w1")
        if not isinstance(w1, (list, tuple)) or not w1:
            raise WorkerError("model_unavailable", "artifact mlp w1 missing")
        hidden1 = len(w1)
        norm_head["w1"] = _finite_matrix(w1, hidden1, embedding_dim, "mlp w1")
        norm_head["b1"] = _finite_vec(head.get("b1"), hidden1, "mlp b1")
        w2 = head.get("w2")
        if not isinstance(w2, (list, tuple)) or not w2:
            raise WorkerError("model_unavailable", "artifact mlp w2 missing")
        hidden2 = len(w2)
        norm_head["w2"] = _finite_matrix(w2, hidden2, hidden1, "mlp w2")
        norm_head["b2"] = _finite_vec(head.get("b2"), hidden2, "mlp b2")
        norm_head["w3"] = _finite_vec(head.get("w3"), hidden2, "mlp w3")
        b3 = head.get("b3", 0.0)
        if isinstance(b3, bool) or not isinstance(b3, (int, float)) \
                or not math.isfinite(float(b3)):
            raise WorkerError("model_unavailable", "artifact mlp b3 invalid")
        norm_head["b3"] = float(b3)
    elif kind == "prototype":
        for side in ("positive", "ordinary"):
            table = head.get(side)
            if not isinstance(table, dict):
                raise WorkerError("model_unavailable",
                                  f"artifact prototype {side} missing")
            cleaned = {}
            for key, vec in table.items():
                # clip_pipeline serializes the common prototype under the
                # JSON key "null" (Python None key); learnedEngine uses
                # "common". Normalize both.
                norm_key = "common" if key in ("null", "common", None) else key
                if norm_key not in ("male", "female", "common"):
                    continue
                if vec is None:
                    continue
                cleaned[norm_key] = _finite_vec(vec, embedding_dim,
                                                f"prototype {side}.{key}")
            if not cleaned:
                raise WorkerError("model_unavailable",
                                  f"artifact prototype {side} has no vectors")
            norm_head[side] = cleaned
    else:
        raise WorkerError("model_unavailable", f"unknown head kind {kind!r}")

    calibration = raw.get("calibration")
    if not isinstance(calibration, dict):
        # e.g. clip_pipeline prototype export. A default calibration would
        # fabricate the absolute score scale, so this stays unavailable.
        raise WorkerError("model_unavailable",
                          "artifact calibration missing; refusing default scale")
    cal_kind = calibration.get("kind", "sigmoid")
    if cal_kind == "sigmoid":
        center = calibration.get("center")
        temperature = calibration.get("temperature")
        if not all(isinstance(v, (int, float)) and not isinstance(v, bool)
                   and math.isfinite(float(v)) for v in (center, temperature)):
            raise WorkerError("model_unavailable", "calibration center/temperature invalid")
        if float(temperature) <= 0:
            raise WorkerError("model_unavailable", "calibration temperature must be > 0")
        norm_cal = {"kind": "sigmoid", "center": float(center),
                    "temperature": float(temperature),
                    "version": calibration.get("version")}
        if calibration.get("note"):
            warnings.append("calibration_default_unverified")
    elif cal_kind == "piecewise":
        points = calibration.get("points")
        if not isinstance(points, (list, tuple)) or len(points) < 2:
            raise WorkerError("model_unavailable", "piecewise calibration needs >=2 points")
        pts = []
        for p in points:
            if not isinstance(p, dict):
                raise WorkerError("model_unavailable", "piecewise point invalid")
            z, s = p.get("z"), p.get("score")
            if not all(isinstance(v, (int, float)) and not isinstance(v, bool)
                       and math.isfinite(float(v)) for v in (z, s)):
                raise WorkerError("model_unavailable", "piecewise point non-finite")
            pts.append({"z": float(z), "score": float(s)})
        if any(pts[i]["z"] <= pts[i - 1]["z"] for i in range(1, len(pts))):
            raise WorkerError("model_unavailable", "piecewise z must increase")
        if any(pts[i]["score"] < pts[i - 1]["score"] for i in range(1, len(pts))):
            raise WorkerError("model_unavailable", "piecewise score must be monotonic")
        norm_cal = {"kind": "piecewise", "points": pts,
                    "version": calibration.get("version")}
    else:
        raise WorkerError("model_unavailable", f"unknown calibration kind {cal_kind!r}")

    return {
        "head": norm_head,
        "calibration": norm_cal,
        "warnings": warnings,
        "encoderId": manifest.get("modelId") or manifest.get("encoderId"),
        "encoderRevision": manifest.get("revision") or manifest.get("encoderRevision"),
        "modelVersion": manifest.get("modelVersion"),
        "deploymentRestriction": manifest.get("deploymentRestriction"),
        "quantization": manifest.get("quantization"),
        "modelFile": manifest.get("modelFile"),
    }


def head_z(head: dict, embedding: np.ndarray, gender: str | None) -> float:
    e = embedding.astype(np.float64)
    kind = head["kind"]
    if kind == "linear":
        return float(np.dot(head["weights"], e) + head["bias"])
    if kind == "mlp":
        h1 = np.maximum(0.0, np.array(head["w1"]) @ e + np.array(head["b1"]))
        h2 = np.maximum(0.0, np.array(head["w2"]) @ h1 + np.array(head["b2"]))
        return float(np.dot(head["w3"], h2) + head["b3"])
    # prototype: z = cos(e, p_pos) - cos(e, p_ord)
    def pick(side: str) -> np.ndarray:
        table = head[side]
        vec = table.get(gender) if gender else None
        if vec is None:
            vec = table.get("common")
        if vec is None:
            raise WorkerError(
                "model_unavailable",
                f"prototype {side} has no vector for gender={gender!r} or common")
        v = np.array(vec, dtype=np.float64)
        n = float(np.linalg.norm(v))
        if not math.isfinite(n) or n <= 1e-12:
            raise WorkerError("model_unavailable", f"prototype {side} norm invalid")
        return v / n
    return float(e @ pick("positive") - e @ pick("ordinary"))


def calibrate(calibration: dict, z: float) -> float:
    if calibration["kind"] == "sigmoid":
        x = (z - calibration["center"]) / calibration["temperature"]
        # Numerically stable sigmoid.
        s = 1.0 / (1.0 + math.exp(-x)) if x >= 0 else math.exp(x) / (1.0 + math.exp(x))
        return 100.0 * s
    pts = calibration["points"]
    if z <= pts[0]["z"]:
        return pts[0]["score"]
    for i in range(1, len(pts)):
        if z <= pts[i]["z"]:
            a, b = pts[i - 1], pts[i]
            t = (z - a["z"]) / (b["z"] - a["z"])
            return a["score"] + t * (b["score"] - a["score"])
    return pts[-1]["score"]


# --------------------------------------------------------------------------
# Image decode + canonical preprocessing
# --------------------------------------------------------------------------

def decode_image(data_base64: str, mime_type: str, max_bytes: int,
                 max_pixels: int, max_dimension: int):
    """Strict decode. Returns an EXIF-transposed RGB PIL image."""
    from PIL import Image, ImageOps

    if mime_type not in ("image/jpeg", "image/png"):
        raise WorkerError("invalid_request", f"unsupported mimeType {mime_type!r}")
    if not isinstance(data_base64, str) or not data_base64:
        raise WorkerError("invalid_request", "image.dataBase64 missing")
    # Reject before allocating: base64 expands bytes by ~4/3.
    if len(data_base64) > (max_bytes * 4 // 3) + 8:
        raise WorkerError("invalid_request", "image payload too large")
    try:
        raw = base64.b64decode(data_base64, validate=True)
    except (binascii.Error, ValueError):
        raise WorkerError("invalid_request", "image.dataBase64 is not valid base64")
    if len(raw) > max_bytes:
        raise WorkerError("invalid_request", "decoded image too large")
    if len(raw) < 100:
        raise WorkerError("invalid_request", "decoded image too small")
    # Magic bytes must match the declared MIME (declared type is untrusted).
    if mime_type == "image/jpeg" and not raw.startswith(b"\xff\xd8\xff"):
        raise WorkerError("invalid_request", "declared jpeg but magic bytes differ")
    if mime_type == "image/png" and not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise WorkerError("invalid_request", "declared png but magic bytes differ")

    Image.MAX_IMAGE_PIXELS = max_pixels
    try:
        with Image.open(io.BytesIO(raw)) as probe:
            fmt = probe.format
            width, height = probe.size
            frames = getattr(probe, "n_frames", 1)
            probe.verify()
        if fmt not in ("JPEG", "PNG"):
            raise WorkerError("invalid_request", f"unsupported image format {fmt!r}")
        if (fmt == "JPEG") != (mime_type == "image/jpeg"):
            raise WorkerError("invalid_request", "image format does not match mimeType")
        if frames and frames > 1:
            raise WorkerError("invalid_request", "animated/multi-frame image rejected")
        if width < 32 or height < 32:
            raise WorkerError("invalid_request", "image dimensions too small")
        if width > max_dimension or height > max_dimension \
                or width * height > max_pixels:
            raise WorkerError("invalid_request", "image dimensions too large")
        with Image.open(io.BytesIO(raw)) as img:
            # EXIF orientation applied, metadata dropped with the source.
            oriented = ImageOps.exif_transpose(img)
            return oriented.convert("RGB")
    except WorkerError:
        raise
    except Exception as exc:  # PIL decode errors, decompression bomb, ...
        raise WorkerError("invalid_request", f"image decode failed: {type(exc).__name__}")


def head_crop_box(bbox: dict, width: int, height: int) -> tuple[int, int, int, int]:
    """head-crop-v1: expand face box (Style-ROI padding), then take the
    square around its center, shifted to stay inside the image. A square
    crop makes the canonical resize+center-crop lossless (no forehead/chin
    cut by the long side)."""
    if not isinstance(bbox, dict):
        raise WorkerError("invalid_request", "headBbox required for canonical crop")
    try:
        x0, y0, x1, y1 = (float(bbox[k]) for k in ("x0", "y0", "x1", "y1"))
    except (KeyError, TypeError, ValueError):
        raise WorkerError("invalid_request", "headBbox must have numeric x0/y0/x1/y1")
    if not all(math.isfinite(v) for v in (x0, y0, x1, y1)):
        raise WorkerError("invalid_request", "headBbox must be finite")
    eps = 1e-6
    if x0 < -eps or y0 < -eps or x1 > 1 + eps or y1 > 1 + eps \
            or x1 <= x0 or y1 <= y0:
        raise WorkerError("invalid_request", "headBbox out of normalized range")
    if (x1 - x0) < 0.03 or (y1 - y0) < 0.03:
        raise WorkerError("invalid_request", "headBbox too small")
    fx0, fy0, fx1, fy1 = x0 * width, y0 * height, x1 * width, y1 * height
    face_w, face_h = fx1 - fx0, fy1 - fy0
    ex0 = fx0 - PAD_LEFT * face_w
    ex1 = fx1 + PAD_RIGHT * face_w
    ey0 = fy0 - PAD_TOP * face_h
    ey1 = fy1 + PAD_BOTTOM * face_h
    side = max(ex1 - ex0, ey1 - ey0)
    side = min(side, float(width), float(height))
    if side < 32:
        raise WorkerError("invalid_request", "head crop too small in pixels")
    cx, cy = (ex0 + ex1) / 2.0, (ey0 + ey1) / 2.0
    left = min(max(cx - side / 2.0, 0.0), width - side)
    top = min(max(cy - side / 2.0, 0.0), height - side)
    box = (int(math.floor(left)), int(math.floor(top)),
           int(math.ceil(left + side)), int(math.ceil(top + side)))
    box = (max(0, box[0]), max(0, box[1]),
           min(width, box[2]), min(height, box[3]))
    if box[2] - box[0] < 32 or box[3] - box[1] < 32:
        raise WorkerError("invalid_request", "head crop too small in pixels")
    return box


def preprocess(img) -> np.ndarray:
    """clip-official-224-v1. Identical math to clip_pipeline.preprocess."""
    from PIL import Image

    w, h = img.size
    scale = INPUT_SIZE / min(w, h)
    resized = img.resize((round(w * scale), round(h * scale)), Image.BICUBIC)
    rw, rh = resized.size
    left, top = (rw - INPUT_SIZE) // 2, (rh - INPUT_SIZE) // 2
    cropped = resized.crop((left, top, left + INPUT_SIZE, top + INPUT_SIZE))
    arr = np.asarray(cropped, dtype=np.float32) / 255.0
    mean = np.array(CLIP_MEAN, dtype=np.float32)
    std = np.array(CLIP_STD, dtype=np.float32)
    chw = ((arr - mean) / std).transpose(2, 0, 1)[None]
    return np.ascontiguousarray(chw, dtype=np.float32)


# --------------------------------------------------------------------------
# Worker state
# --------------------------------------------------------------------------

class Worker:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.started_at = time.time()
        self.session = None
        self.input_name: str | None = None
        self.embedding_dim: int | None = None
        self.model_path = Path(args.model)
        self.model_sha256: str | None = None
        self.encoder_id: str | None = None
        self.encoder_revision: str | None = None
        self.deployment_restriction: str | None = None
        self.artifact: dict | None = None
        self.artifact_sha256: str | None = None
        self.warmed_up = False
        self.warmup_ms: float | None = None
        self.reasons: list[str] = []      # why scoring is unavailable
        self.warnings: list[str] = []
        self.requests_served = 0
        self._load()

    # -- startup loading (once; file changes need a process restart) --
    def _load(self) -> None:
        manifest: dict = {}
        manifest_path = Path(self.args.manifest) if self.args.manifest else None
        if manifest_path and manifest_path.exists():
            try:
                manifest = json.loads(manifest_path.read_text())
            except Exception:
                self.reasons.append("model_manifest_unparseable")
                manifest = {}
        if manifest:
            self.encoder_id = manifest.get("modelId")
            self.encoder_revision = manifest.get("revision")
            self.deployment_restriction = manifest.get("deploymentRestriction")
            pre = manifest.get("preprocessing") or {}
            if pre:
                mean_ok = tuple(pre.get("mean") or ()) == CLIP_MEAN
                std_ok = tuple(pre.get("std") or ()) == CLIP_STD
                if pre.get("size") != INPUT_SIZE or not mean_ok or not std_ok \
                        or pre.get("resample") != "bicubic":
                    self.reasons.append("model_manifest_preprocessing_mismatch")
            if manifest.get("preprocessingVersion") not in (None, PREPROCESSING_VERSION):
                self.reasons.append("model_manifest_preprocessing_version_mismatch")

        if not self.model_path.exists():
            self.reasons.append(f"encoder_model_missing:{self.model_path.name}")
        else:
            try:
                self.model_sha256 = sha256_file(self.model_path)
            except OSError:
                self.reasons.append("encoder_model_unreadable")
            expected = self.args.expected_model_sha256
            if not expected and manifest:
                expected = (manifest.get("files") or {}).get(self.model_path.name)
            if expected and self.model_sha256 and expected != self.model_sha256:
                self.reasons.append("encoder_model_checksum_mismatch")
            if not expected:
                self.warnings.append("encoder_model_checksum_unpinned")

        if not any(r.startswith("encoder_model") or "manifest" in r
                   for r in self.reasons) and self.model_path.exists():
            try:
                import onnxruntime as ort

                opts = ort.SessionOptions()
                opts.intra_op_num_threads = max(1, self.args.intra_op_threads)
                opts.inter_op_num_threads = 1
                opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                self.session = ort.InferenceSession(
                    str(self.model_path), sess_options=opts,
                    providers=["CPUExecutionProvider"])
                inputs = self.session.get_inputs()
                outputs = self.session.get_outputs()
                if len(inputs) != 1 or len(outputs) != 1:
                    raise ValueError("expected single-input single-output vision graph")
                self.input_name = inputs[0].name
                out_shape = outputs[0].shape
                dim = out_shape[-1] if out_shape else None
                if not isinstance(dim, int) or dim <= 0:
                    raise ValueError("cannot determine embedding dim from graph")
                self.embedding_dim = dim
            except Exception as exc:
                self.session = None
                self.reasons.append(f"encoder_load_failed:{type(exc).__name__}")

        # Artifact snapshot.
        if not self.args.artifact:
            self.reasons.append("artifact_not_configured")
        elif self.embedding_dim is None:
            self.reasons.append("artifact_not_loaded_encoder_unavailable")
        else:
            artifact_path = Path(self.args.artifact)
            if not artifact_path.exists():
                self.reasons.append("artifact_missing")
            else:
                try:
                    self.artifact_sha256 = sha256_file(artifact_path)
                    if self.args.expected_artifact_sha256 and \
                            self.args.expected_artifact_sha256 != self.artifact_sha256:
                        raise WorkerError(
                            "model_unavailable",
                            "artifact checksum differs from pinned snapshot")
                    raw = json.loads(artifact_path.read_text())
                    self.artifact = normalize_artifact(raw, self.embedding_dim)
                    self.warnings.extend(self.artifact["warnings"])
                    restriction = self.artifact.get("deploymentRestriction") \
                        or self.deployment_restriction
                    if restriction and "RESEARCH_ONLY" in str(restriction) \
                            and not self.args.allow_research_only:
                        self.reasons.append("research_only_encoder")
                    quant = self.artifact.get("quantization")
                    model_file = self.artifact.get("modelFile")
                    if model_file and Path(str(model_file)).name != self.model_path.name:
                        self.reasons.append("artifact_model_file_mismatch")
                    elif quant and str(quant).lower() not in self.model_path.name.lower():
                        self.reasons.append("artifact_quantization_mismatch")
                    elif not quant and not model_file:
                        self.warnings.append("artifact_quantization_undeclared")
                except WorkerError as exc:
                    self.artifact = None
                    self.reasons.append(f"artifact_invalid:{exc.message}")
                except Exception as exc:
                    self.artifact = None
                    self.reasons.append(f"artifact_unparseable:{type(exc).__name__}")

        if self.session is not None:
            try:
                self._warmup()
            except Exception as exc:
                self.warmed_up = False
                self.reasons.append(f"warmup_failed:{type(exc).__name__}")

    def _run_encoder(self, pixel_values: np.ndarray) -> tuple[np.ndarray, float, float]:
        """Returns (L2-normalized embedding, norm_before, inference_ms)."""
        t0 = time.perf_counter()
        outputs = self.session.run(None, {self.input_name: pixel_values})
        inference_ms = (time.perf_counter() - t0) * 1000.0
        y = np.asarray(outputs[0], dtype=np.float64)
        if y.shape == (1, self.embedding_dim):
            y = y[0]
        if y.shape != (self.embedding_dim,):
            raise WorkerError("inference_failed",
                              f"embedding shape {y.shape} != ({self.embedding_dim},)")
        if not np.all(np.isfinite(y)):
            raise WorkerError("inference_failed", "embedding contains non-finite values")
        norm = float(np.linalg.norm(y))
        if not math.isfinite(norm) or norm <= 1e-6 or norm > 1e4:
            raise WorkerError("inference_failed", f"embedding norm invalid: {norm}")
        normalized = (y / norm).astype(np.float32)
        check = float(np.linalg.norm(normalized.astype(np.float64)))
        if abs(check - 1.0) > 1e-3:
            raise WorkerError("inference_failed", "embedding normalization failed")
        return normalized, norm, inference_ms

    def _warmup(self) -> None:
        # Deterministic synthetic input; proves session+graph execute and
        # pays first-run cost before readiness is reported.
        gradient = np.linspace(-2.0, 2.0, INPUT_SIZE, dtype=np.float32)
        pixel_values = np.broadcast_to(
            gradient[None, None, None, :],
            (1, 3, INPUT_SIZE, INPUT_SIZE)).copy()
        _, _, ms = self._run_encoder(pixel_values)
        self.warmed_up = True
        self.warmup_ms = round(ms, 3)

    @property
    def encoder_ready(self) -> bool:
        return self.session is not None and self.warmed_up

    @property
    def scoring_ready(self) -> bool:
        return self.encoder_ready and self.artifact is not None and not self.reasons

    def health(self) -> dict:
        return {
            "alive": True,
            "ready": self.scoring_ready,
            "encoderReady": self.encoder_ready,
            "scoringReady": self.scoring_ready,
            "warmedUp": self.warmed_up,
            "warmupMs": self.warmup_ms,
            "reasons": list(self.reasons),
            "warnings": list(self.warnings),
            "encoderId": (self.artifact or {}).get("encoderId") or self.encoder_id,
            "encoderRevision": (self.artifact or {}).get("encoderRevision")
                or self.encoder_revision,
            "modelFile": self.model_path.name,
            "modelSha256": self.model_sha256,
            "artifactSha256": self.artifact_sha256,
            "headKind": (self.artifact or {}).get("head", {}).get("kind"),
            "embeddingDim": self.embedding_dim,
            "preprocessingVersion": PREPROCESSING_VERSION,
            "cropVersion": CROP_VERSION,
            "deploymentRestriction": self.deployment_restriction,
            "allowResearchOnly": bool(self.args.allow_research_only),
            "requestsServed": self.requests_served,
            "uptimeMs": int((time.time() - self.started_at) * 1000),
            "pid": os.getpid(),
        }

    def _model_info(self) -> dict:
        art = self.artifact or {}
        return {
            "encoderId": art.get("encoderId") or self.encoder_id,
            "encoderRevision": art.get("encoderRevision") or self.encoder_revision,
            "modelVersion": art.get("modelVersion"),
            "modelFile": self.model_path.name,
            "modelSha256": self.model_sha256,
            "artifactSha256": self.artifact_sha256,
            "headKind": art.get("head", {}).get("kind"),
            "preprocessingVersion": PREPROCESSING_VERSION,
            "cropVersion": CROP_VERSION,
            "deploymentRestriction": art.get("deploymentRestriction")
                or self.deployment_restriction,
        }

    def analyze(self, request_id: str, payload: dict) -> dict:
        t0 = time.perf_counter()
        base = {
            "requestId": request_id,
            "status": "model_unavailable",
            "score": None,
            "rawScore": None,
            "z": None,
            "model": self._model_info(),
            "embedding": None,
            "crop": None,
            "warnings": list(self.warnings),
            "error": None,
            "timing": {"queueMs": None, "inferenceMs": None, "totalMs": None},
        }

        def finish(result: dict) -> dict:
            result["timing"]["totalMs"] = round((time.perf_counter() - t0) * 1000.0, 3)
            return result

        # Consent is checked before any image handling, and again here even
        # though the TS supervisor checks it (defense in depth).
        if payload.get("consent") is not True:
            base["status"] = "consent_required"
            base["error"] = {"code": "consent_required",
                             "message": "explicit server-inference consent required"}
            return finish(base)

        if not self.scoring_ready:
            # Do not decode/process a photo we cannot score.
            base["error"] = {
                "code": "model_unavailable",
                "message": "; ".join(self.reasons) or "scoring model unavailable",
            }
            return finish(base)

        gender = payload.get("gender")
        if gender not in (None, "male", "female"):
            raise WorkerError("invalid_request", "gender must be male|female|null")
        image = payload.get("image") or {}
        img = decode_image(image.get("dataBase64"), image.get("mimeType"),
                           self.args.max_image_bytes, self.args.max_pixels,
                           self.args.max_dimension)
        width, height = img.size
        box = head_crop_box(payload.get("headBbox"), width, height)
        cropped = img.crop(box)
        pixel_values = preprocess(cropped)
        embedding, norm_before, inference_ms = self._run_encoder(pixel_values)
        z = head_z(self.artifact["head"], embedding, gender)
        if not math.isfinite(z):
            raise WorkerError("inference_failed", "head output non-finite")
        raw_score = calibrate(self.artifact["calibration"], z)
        if not math.isfinite(raw_score):
            raise WorkerError("inference_failed", "calibrated score non-finite")
        raw_score = min(100.0, max(0.0, raw_score))
        self.requests_served += 1
        base.update({
            "status": "ok",
            # JS Math.round semantics (half up), matching learnedEngine.
            "score": int(math.floor(raw_score + 0.5)),
            "rawScore": round(raw_score, 4),
            "z": round(z, 6),
            "embedding": {
                "dim": int(self.embedding_dim),
                "normBeforeNormalization": round(norm_before, 6),
                # Hash only: the vector itself never leaves the worker.
                "sha256": hashlib.sha256(
                    embedding.astype("<f4").tobytes()).hexdigest(),
            },
            "crop": {
                "source": "head_bbox",
                "bboxNormalized": payload.get("headBbox"),
                "cropBoxPixels": {"x0": box[0], "y0": box[1],
                                  "x1": box[2], "y1": box[3]},
                "imageSize": {"width": width, "height": height},
                "inputSize": [INPUT_SIZE, INPUT_SIZE],
            },
        })
        base["timing"]["inferenceMs"] = round(inference_ms, 3)
        return finish(base)


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> int:
    parser = argparse.ArgumentParser(description="Canonical inference worker")
    parser.add_argument("--model", default=str(DEFAULT_MODEL))
    parser.add_argument("--manifest", default=str(DEFAULT_MANIFEST))
    parser.add_argument("--artifact", default=None)
    parser.add_argument("--expected-model-sha256", default=None)
    parser.add_argument("--expected-artifact-sha256", default=None)
    parser.add_argument("--allow-research-only", action="store_true",
                        help="internal research/smoke only; never in production")
    parser.add_argument("--max-image-bytes", type=int, default=1_500_000)
    parser.add_argument("--max-pixels", type=int, default=16_777_216)
    parser.add_argument("--max-dimension", type=int, default=4096)
    parser.add_argument("--max-line-bytes", type=int, default=4_000_000)
    parser.add_argument("--intra-op-threads", type=int, default=2)
    args = parser.parse_args()

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))

    worker = Worker(args)
    log("inference_worker_started", ready=worker.scoring_ready,
        encoderReady=worker.encoder_ready, reasons=worker.reasons,
        modelFile=worker.model_path.name)
    emit({"type": "hello", "protocolVersion": PROTOCOL_VERSION,
          "health": worker.health()})

    stdin = sys.stdin.buffer
    while True:
        line = stdin.readline()
        if not line:
            break  # supervisor closed stdin
        if len(line) > args.max_line_bytes:
            emit({"id": None, "ok": False, "error": {
                "code": "invalid_request", "message": "request line too large",
                "retryable": False}})
            continue
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except Exception:
            emit({"id": None, "ok": False, "error": {
                "code": "invalid_request", "message": "request is not JSON",
                "retryable": False}})
            continue
        request_id = request.get("id")
        op = request.get("op")
        try:
            if op == "health":
                emit({"id": request_id, "ok": True, "result": worker.health()})
            elif op == "warmup":
                if worker.session is None:
                    raise WorkerError("model_unavailable",
                                      "; ".join(worker.reasons) or "encoder unavailable")
                worker._warmup()
                emit({"id": request_id, "ok": True, "result": worker.health()})
            elif op == "analyze":
                result = worker.analyze(str(request_id), request)
                log("inference_analyze", requestId=request_id,
                    status=result["status"], score=result["score"],
                    totalMs=result["timing"]["totalMs"])
                emit({"id": request_id, "ok": True, "result": result})
            elif op == "shutdown":
                emit({"id": request_id, "ok": True, "result": {"shutdown": True}})
                break
            else:
                raise WorkerError("invalid_request", f"unknown op {op!r}")
        except WorkerError as exc:
            emit({"id": request_id, "ok": False, "error": {
                "code": exc.code, "message": exc.message,
                "retryable": exc.retryable}})
        except Exception as exc:  # keep the persistent process alive
            log("inference_worker_error", requestId=request_id,
                errorType=type(exc).__name__)
            emit({"id": request_id, "ok": False, "error": {
                "code": "inference_failed",
                "message": f"worker error: {type(exc).__name__}",
                "retryable": True}})
    log("inference_worker_stopped", requestsServed=worker.requests_served)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
