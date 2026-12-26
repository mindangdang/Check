#!/usr/bin/env python3
"""Encoder 자산 provisioning (CPU-only, git에 모델 금지).

고정 revision으로 Hugging Face에서 ONNX 자산을 내려받아
training/models/(gitignore)에 두고, manifest-<encoderId>.json에
파일별 SHA-256·크기·출처 revision·라이선스를 기록한다. 이미 있고
checksum이 manifest와 일치하면 다시 받지 않는다(--force로 강제).

사용:
  python training/provision_encoder.py --encoder siglip2-base-patch16-224
  python training/provision_encoder.py --encoder siglip2-base-patch16-224 --vision-only
  python training/provision_encoder.py --encoder clip-vit-b-32 --verify-only

다운로드 실패·checksum 불일치는 오류코드로 중단한다. 부분 파일은
.tmp로 받아 원자 교체하므로 깨진 자산이 남지 않는다.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from encoder_contract import ENCODERS, get_encoder  # noqa: E402

ROOT = Path(__file__).resolve().parent
MODELS = ROOT / "models"

# encoder별 원격 파일 매핑: 로컬 파일명 -> HF repo 내 경로
REMOTE_FILES = {
    "siglip2-base-patch16-224": {
        "siglip2-vision-fp32.onnx": "onnx/vision_model.onnx",
        "siglip2-text-fp32.onnx": "onnx/text_model.onnx",
        "siglip2-tokenizer.json": "tokenizer.json",
        "siglip2-config.json": "config.json",
        "siglip2-preprocessor_config.json": "preprocessor_config.json",
    },
    "clip-vit-b-32": {
        "clip-full-fp32.onnx": "onnx/model.onnx",
        "clip-full-int8.onnx": "onnx/model_int8.onnx",
    },
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: Path) -> dict:
    tmp = dest.with_suffix(dest.suffix + ".tmp")
    t0 = time.time()
    req = urllib.request.Request(url, headers={"User-Agent": "oemocekeu-provision/1"})
    h = hashlib.sha256()
    size = 0
    with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
        while True:
            chunk = resp.read(1 << 20)
            if not chunk:
                break
            out.write(chunk)
            h.update(chunk)
            size += len(chunk)
    if size == 0:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"empty download: {url}")
    os.replace(tmp, dest)
    return {"sha256": h.hexdigest(), "bytes": size,
            "downloadSeconds": round(time.time() - t0, 2)}


def manifest_path(encoder_id: str) -> Path:
    return MODELS / f"manifest-{encoder_id}.json"


def load_manifest(encoder_id: str) -> dict:
    p = manifest_path(encoder_id)
    if p.exists():
        try:
            return json.loads(p.read_text())
        except Exception:
            pass
    # CLIP 구 manifest.json 호환
    if encoder_id == "clip-vit-b-32" and (MODELS / "manifest.json").exists():
        try:
            return json.loads((MODELS / "manifest.json").read_text())
        except Exception:
            pass
    return {}


def provision(encoder_id: str, vision_only: bool, force: bool,
              verify_only: bool) -> dict:
    enc = get_encoder(encoder_id)
    MODELS.mkdir(parents=True, exist_ok=True)
    files = dict(REMOTE_FILES[encoder_id])
    if vision_only:
        files = {k: v for k, v in files.items()
                 if "vision" in k or "config" in k}
    existing = load_manifest(encoder_id)
    known = existing.get("files") or {}
    # 구 manifest는 파일명->sha 문자열, 신 manifest는 파일명->dict
    def known_sha(name):
        v = known.get(name)
        return v.get("sha256") if isinstance(v, dict) else v

    report = {"encoderId": encoder_id, "modelId": enc["modelId"],
              "revision": enc["revision"], "onnxSource": enc["onnxSource"],
              "onnxRevision": enc["onnxRevision"], "files": {}}
    for local_name, remote_path in files.items():
        dest = MODELS / local_name
        if dest.exists() and not force:
            sha = sha256_file(dest)
            expected = known_sha(local_name)
            status = "present-verified" if expected == sha else \
                "present-unpinned" if expected is None else "present-CHECKSUM-MISMATCH"
            report["files"][local_name] = {
                "sha256": sha, "bytes": dest.stat().st_size, "status": status,
                "remotePath": remote_path}
            if status == "present-CHECKSUM-MISMATCH" and not verify_only:
                raise RuntimeError(
                    f"[CHECKSUM_MISMATCH] {local_name}: manifest {expected} "
                    f"!= actual {sha}. --force로 다시 받거나 자산을 확인하세요")
            continue
        if verify_only:
            report["files"][local_name] = {"status": "missing",
                                           "remotePath": remote_path}
            continue
        url = (f"https://huggingface.co/{enc['onnxSource']}/resolve/"
               f"{enc['onnxRevision']}/{remote_path}")
        print(json.dumps({"event": "download_start", "file": local_name,
                          "url": url}), flush=True)
        info = download(url, dest)
        info["status"] = "downloaded"
        info["remotePath"] = remote_path
        report["files"][local_name] = info
        print(json.dumps({"event": "download_done", "file": local_name,
                          **info}), flush=True)

    if not verify_only:
        manifest = {
            "encoderId": encoder_id,
            "modelId": enc["modelId"],
            "revision": enc["revision"],
            "onnxSource": enc["onnxSource"],
            "onnxRevision": enc["onnxRevision"],
            "embeddingDim": enc["embeddingDim"],
            "preprocessing": enc["preprocessing"],
            "preprocessingVersion": enc["preprocessingVersion"],
            "license": enc["license"],
            "deploymentRestriction": enc["deploymentRestriction"],
            "files": {**{k: v for k, v in known.items()
                         if k not in report["files"]},
                      **report["files"]},
            "provisionedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        tmp = manifest_path(encoder_id).with_suffix(".json.tmp")
        tmp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
        os.replace(tmp, manifest_path(encoder_id))
        report["manifest"] = str(manifest_path(encoder_id))
    return report


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--encoder", default="siglip2-base-patch16-224",
                    choices=sorted(ENCODERS))
    ap.add_argument("--vision-only", action="store_true",
                    help="text tower 제외 (semantic bank 생성에는 text 필요)")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--verify-only", action="store_true")
    a = ap.parse_args(argv)
    try:
        report = provision(a.encoder, a.vision_only, a.force, a.verify_only)
    except Exception as e:
        print(json.dumps({"error": "PROVISION_FAILED", "message": str(e)},
                         ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
