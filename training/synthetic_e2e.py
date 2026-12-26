"""실제 SigLIP2 encoder + 합성 fixture 전체 경로 검증 (기능 검증 전용).

합성 이미지(PIL 패턴, 사람 사진 아님) 80장 생성 → dataset.json
(subjectGroup 분리, split 내부 pair / calibration anchor는
clip_pipeline golden-fixture 방식) → clip_pipeline embed(실제
SigLIP2 ONNX) → train-linear → artifact export → evaluate/verify →
bun TypeScript 검증(validateArtifactForActivation 허용/거부) →
createInferenceService worker loading + 실제 합성 이미지 analyze
→ score 0..100 반환까지 한 명령으로 실행하고 결과 JSON을 출력한다.

합성 데이터이므로 점수·pair accuracy는 품질 주장이 아니다
(실데이터 품질 NOT_VERIFIED). artifact status는 MODEL_TRAINED로
남아 production(allowUnvalidated=false)에서는 거부되어야 한다.

생성물(이미지/dataset/embeddings/artifact/TS 검증 스크립트)은
/tmp 또는 gitignore된 training/data/ 아래에만 둔다. 그 외 경로는
커밋 대상 오염 방지를 위해 거부한다.

실행 (레포 루트에서):
  training/.venv/bin/python training/synthetic_e2e.py
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parent))
import clip_pipeline as cp  # noqa: E402  (split 규칙 재사용)

ROOT = Path(__file__).resolve().parent.parent
TRAINING = ROOT / "training"
ENCODER = "siglip2-base-patch16-224"
MODEL = TRAINING / "models" / "siglip2-vision-fp32.onnx"
MANIFEST = TRAINING / "models" / "manifest-siglip2-base-patch16-224.json"
SAMPLES = 80
SEED = 42
SIZE = 320


def fail(msg: str) -> "SystemExit":
    return SystemExit(json.dumps(
        {"ok": False, "synthetic": True, "error": msg}, ensure_ascii=False))


def check_out_dir(out: Path) -> Path:
    out = out.expanduser().resolve()
    allowed = (Path(tempfile.gettempdir()).resolve(),
               (TRAINING / "data").resolve())
    if not any(out == a or a in out.parents for a in allowed):
        raise fail(f"--out-dir는 /tmp 또는 training/data/ 아래만 허용: {out}")
    return out


def make_image(tier: str, rng: np.random.Generator) -> tuple[Image.Image, list]:
    """tier 신호가 있는 합성 패턴. 얼굴 bbox는 중앙 타원 위치다."""
    # 배경: positive=밝은 warm gradient, ordinary=어두운 cool + 사선 줄무늬
    yy = np.linspace(0, 1, SIZE, dtype=np.float32)[:, None]
    xx = np.linspace(0, 1, SIZE, dtype=np.float32)[None, :]
    if tier == "positive":
        top = np.array([255, 214, 170], np.float32) + rng.normal(0, 6, 3)
        bot = np.array([252, 158, 112], np.float32) + rng.normal(0, 6, 3)
        arr = top[None, None, :] * (1 - yy[:, :, None]) + bot[None, None, :] * yy[:, :, None]
        arr = np.broadcast_to(arr, (SIZE, SIZE, 3)).copy()
    else:
        top = np.array([52, 64, 92], np.float32) + rng.normal(0, 5, 3)
        bot = np.array([30, 38, 58], np.float32) + rng.normal(0, 5, 3)
        arr = top[None, None, :] * (1 - yy[:, :, None]) + bot[None, None, :] * yy[:, :, None]
        arr = np.broadcast_to(arr, (SIZE, SIZE, 3)).copy()
        phase = rng.uniform(0, 6.28)
        stripes = (np.sin((xx + yy) * 40 + phase) > 0.55).astype(np.float32)
        arr += stripes[:, :, None] * np.array([26, 30, 34], np.float32)
    arr += rng.normal(0, 5, (SIZE, SIZE, 1))
    img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
    d = ImageDraw.Draw(img)
    cx = SIZE / 2 + rng.normal(0, 8)
    cy = SIZE * 0.44 + rng.normal(0, 8)
    rx, ry = SIZE * 0.19 + rng.normal(0, 5), SIZE * 0.26 + rng.normal(0, 6)
    face = (255, 224, 196) if tier == "positive" else (150, 160, 178)
    d.ellipse([cx - rx, cy - ry, cx + rx, cy + ry], fill=face)
    eye = (40, 32, 28) if tier == "positive" else (24, 28, 36)
    for sgn in (-1, 1):
        ex = cx + sgn * rx * 0.38
        d.ellipse([ex - 7, cy - ry * 0.22 - 5, ex + 7, cy - ry * 0.22 + 5], fill=eye)
    if tier == "positive":
        d.arc([cx - rx * 0.42, cy + ry * 0.08, cx + rx * 0.42, cy + ry * 0.62],
              start=15, end=165, fill=(150, 80, 60), width=5)
    else:
        d.line([cx - rx * 0.38, cy + ry * 0.42, cx + rx * 0.38, cy + ry * 0.42],
               fill=(70, 76, 92), width=5)
    bbox = [round((cx - rx) / SIZE, 4), round((cy - ry) / SIZE, 4),
            round(2 * rx / SIZE, 4), round(2 * ry / SIZE, 4)]
    return img, bbox


def generate_dataset(out: Path) -> dict:
    """golden-fixture 방식: split 먼저, pair는 split 내부, anchor는 calibration만."""
    img_dir = out / "images"
    img_dir.mkdir(parents=True, exist_ok=True)
    stubs = [{"id": f"s{i:03d}", "subjectGroupId": f"g{i:03d}"}
             for i in range(SAMPLES)]
    sp = cp.split_groups(stubs, seed=SEED)
    split_of = cp._split_of_group(sp)
    pattern = [("positive", "male"), ("ordinary", "female"),
               ("positive", "female"), ("ordinary", "male")]
    rng = np.random.default_rng(SEED)
    samples = []
    for name in cp.SPLIT_NAMES:
        members = sorted((s for s in stubs
                          if split_of[s["subjectGroupId"]] == name),
                         key=lambda x: x["id"])
        for i, s in enumerate(members):
            tier, gender = pattern[i % len(pattern)]
            img, bbox = make_image(tier, rng)
            path = img_dir / f"{s['id']}.png"
            img.save(path, format="PNG")
            samples.append({
                "id": s["id"], "imageRef": str(path),
                "subjectGroupId": s["subjectGroupId"], "gender": gender,
                "tier": tier, "sourceType": "synthetic",
                "usagePermission": "synthetic-fixture", "faceBbox": bbox,
            })
    samples.sort(key=lambda s: s["id"])
    pairs, anchors = [], []
    for name in cp.SPLIT_NAMES:
        members = [s for s in samples if split_of[s["subjectGroupId"]] == name]
        positives = [s for s in members if s["tier"] == "positive"]
        ordinary = [s for s in members if s["tier"] == "ordinary"]
        for pos, ord_ in zip(positives, ordinary):
            pairs.append({"aId": pos["id"], "bId": ord_["id"], "label": 1})
        if name == "calibration":
            for s in members:
                anchors.append({"id": s["id"],
                                "score": 90 if s["tier"] == "positive" else 75})
    cp.validate_dataset(samples, pairs, anchors)
    report = cp.split_report(samples, pairs, anchors, sp, SEED)
    if report["crossSplitPairsExcluded"] != 0:
        raise fail("cross-split pair가 존재하면 안 됨")
    dataset = {"samples": samples, "pairs": pairs, "anchors": anchors}
    (out / "dataset.json").write_text(
        json.dumps(dataset, ensure_ascii=False, indent=1))
    return {"samples": samples, "pairs": pairs, "anchors": anchors,
            "split": report, "splitOf": split_of}


def run_json(cmd: list[str], env: dict, timeout: int = 600) -> dict:
    """하위 명령 실행, stdout 마지막 JSON 줄을 파싱해 반환."""
    proc = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True,
                          text=True, timeout=timeout)
    lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
    parsed = None
    for ln in reversed(lines):
        try:
            parsed = json.loads(ln)
            break
        except json.JSONDecodeError:
            continue
    if proc.returncode != 0 or not isinstance(parsed, dict):
        raise fail(f"명령 실패 rc={proc.returncode}: {' '.join(cmd)}\n"
                   f"stdout tail: {proc.stdout[-2000:]}\n"
                   f"stderr tail: {proc.stderr[-2000:]}")
    return parsed


TS_VERIFY = r"""
import { readFileSync } from "node:fs";
const [repo, artifactPath, pythonPath, posPath, posBbox, posGender,
       ordPath, ordBbox, ordGender] = process.argv.slice(2);
const { validateArtifactForActivation } = await import(repo + "/standalone/app.ts");
const { createInferenceService } = await import(repo + "/standalone/inference.ts");

const raw = readFileSync(artifactPath, "utf8");
const artifact = JSON.parse(raw);
const allow = validateArtifactForActivation(artifact, true, raw);
const deny = validateArtifactForActivation(artifact, false, raw);

const service = createInferenceService({
  enabled: true,
  pythonPath,
  workerPath: repo + "/training/inference_worker.py",
  modelPath: repo + "/training/models/siglip2-vision-fp32.onnx",
  manifestPath: repo + "/training/models/manifest-siglip2-base-patch16-224.json",
  artifactPath,
  allowUnvalidatedArtifact: true, // 비production 연구용 override
  startupTimeoutMs: 120000,
  requestTimeoutMs: 60000,
  onEvent: () => {},
});
const toBbox = (s: string) => {
  const [x, y, w, h] = JSON.parse(s);
  return { x0: x, y0: y, x1: x + w, y1: y + h };
};
try {
  const health = await service.start();
  const analyze = async (path: string, bbox: string, gender: string) => {
    const r = await service.analyze({
      consent: true,
      image: { dataBase64: readFileSync(path).toString("base64"),
               mimeType: "image/png" },
      headBbox: toBbox(bbox),
      gender: gender as "male" | "female",
      subjectId: "synthetic-e2e",
    });
    return { status: r.status, score: r.score, rawScore: r.rawScore,
             encoderId: r.model.encoderId, headKind: r.model.headKind,
             embeddingDim: r.embedding?.dim ?? null,
             error: r.error, timing: r.timing };
  };
  const positive = await analyze(posPath, posBbox, posGender);
  const ordinary = await analyze(ordPath, ordBbox, ordGender);
  console.log(JSON.stringify({
    validateAllowUnvalidated: allow,
    validateProduction: deny,
    health: { ready: health.ready, encoderReady: health.encoderReady,
              scoringReady: health.scoringReady, encoderId: health.encoderId,
              embeddingDim: health.embeddingDim, reasons: health.reasons },
    positive, ordinary,
  }));
} finally {
  await service.close();
}
// inference.ts startup timeout timer가 프로세스를 붙잡으므로 명시 종료
process.exit(0);
"""


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir",
                    help="생성물 위치 (/tmp 또는 training/data/ 아래). "
                         "생략 시 /tmp 임시 디렉터리 신규 생성")
    ap.add_argument("--bun", default=shutil.which("bun") or "bun")
    a = ap.parse_args(argv)

    if not MODEL.exists() or not MANIFEST.exists():
        raise fail(f"SigLIP2 자산 없음: {MODEL} / {MANIFEST} — "
                   "provision_encoder.py --encoder "
                   "siglip2-base-patch16-224 먼저 실행")
    out = check_out_dir(Path(a.out_dir)) if a.out_dir else Path(
        tempfile.mkdtemp(prefix="oemocekeu-synthetic-e2e-"))
    out.mkdir(parents=True, exist_ok=True)

    env = {**os.environ, "NODE_ENV": "development"}
    env.pop("VERCEL_ENV", None)  # 비production 명시 (override 허용 조건)
    py = sys.executable
    pipe = [py, str(TRAINING / "clip_pipeline.py")]
    stages: dict[str, float] = {}
    t_all = time.time()

    def timed(name, fn):
        t0 = time.time()
        result = fn()
        stages[name] = round(time.time() - t0, 2)
        return result

    data = timed("generateImages", lambda: generate_dataset(out))
    dataset = str(out / "dataset.json")
    embeddings = str(out / "embeddings.json")
    artifact = str(out / "artifact.json")
    cache = str(out / "embedding-cache")

    validate = timed("validate", lambda: run_json(
        pipe + ["validate", "--data", dataset, "--check-images",
                "--encoder", ENCODER], env))
    embed = timed("embedSiglip2", lambda: run_json(
        pipe + ["embed", "--data", dataset, "--out", embeddings,
                "--cache-dir", cache, "--encoder", ENCODER], env))
    train = timed("trainLinear", lambda: run_json(
        pipe + ["train-linear", "--data", dataset,
                "--embeddings", embeddings, "--out", artifact,
                "--encoder", ENCODER], env))
    evaluate = timed("evaluate", lambda: run_json(
        pipe + ["evaluate", "--data", dataset,
                "--embeddings", embeddings, "--artifact", artifact,
                "--encoder", ENCODER], env))
    verify = timed("verifyArtifact", lambda: run_json(
        pipe + ["verify", "--artifact", artifact, "--encoder", ENCODER], env))

    # TS 검증 + worker loading: test split 합성 이미지 2장(positive/ordinary)
    split_of = data["splitOf"]
    test = [s for s in data["samples"]
            if split_of.get(s["subjectGroupId"]) == "test"] or data["samples"]
    pos = next(s for s in test if s["tier"] == "positive")
    ord_ = next(s for s in test if s["tier"] == "ordinary")
    ts_path = out / "verify.ts"
    ts_path.write_text(TS_VERIFY)
    # --tsconfig-override: @hatch/space-sdk를 standalone/shims로 alias하는
    # 기존 standalone 설정을 그대로 쓴다 (app.ts import에 필요).
    ts = timed("tsValidateAndWorkerAnalyze", lambda: run_json(
        [a.bun, "run",
         f"--tsconfig-override={ROOT / 'tsconfig.standalone.json'}",
         str(ts_path), str(ROOT), artifact, py,
         pos["imageRef"], json.dumps(pos["faceBbox"]), pos["gender"],
         ord_["imageRef"], json.dumps(ord_["faceBbox"]), ord_["gender"]],
        env, timeout=300))

    checks = {
        "embedDim768": embed.get("dim") == 768
                       and embed.get("embeddings") == SAMPLES,
        "crossSplitPairsExcluded0":
            train.get("crossSplitPairsExcluded") == 0,
        "artifactVerifyOk": verify.get("status") == "OK",
        "tsAllowUnvalidatedOk":
            ts["validateAllowUnvalidated"].get("ok") is True,
        "tsProductionDeniedFailClosed":
            ts["validateProduction"].get("ok") is False
            and ts["validateProduction"].get("code")
            == "ARTIFACT_NOT_VALIDATED",
        "workerReady": ts["health"].get("ready") is True
                       and ts["health"].get("scoringReady") is True,
        "positiveScoreOk": ts["positive"].get("status") == "ok"
                           and isinstance(ts["positive"].get("score"), int)
                           and 0 <= ts["positive"]["score"] <= 100,
        "ordinaryScoreOk": ts["ordinary"].get("status") == "ok"
                           and isinstance(ts["ordinary"].get("score"), int)
                           and 0 <= ts["ordinary"]["score"] <= 100,
    }
    result = {
        "ok": all(checks.values()),
        "synthetic": True,
        "note": "합성 이미지 fixture 기능 검증 — 실제 성능/품질 NOT_VERIFIED, "
                "artifact는 MODEL_TRAINED라 production 활성화 거부됨",
        "encoder": ENCODER,
        "outDir": str(out),
        "dataset": {"samples": len(data["samples"]),
                    "pairs": len(data["pairs"]),
                    "anchors": len(data["anchors"]),
                    "split": data["split"]},
        "validateImagesChecked": validate.get("imagesChecked"),
        "embed": embed,
        "train": {k: train.get(k) for k in (
            "kind", "encoderId", "valPairAccuracy", "testPairAccuracy",
            "trainedPairs", "crossSplitPairsExcluded",
            "calibrationAnchorsUsed", "checksum")},
        "evaluate": {k: evaluate.get(k) for k in (
            "testPairAccuracy", "testPairs", "crossSplitPairsExcluded")},
        "verify": verify,
        "typescript": ts,
        "checks": checks,
        "stageSeconds": stages,
        "totalSeconds": round(time.time() - t_all, 2),
    }
    print(json.dumps(result, ensure_ascii=False, indent=1))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
