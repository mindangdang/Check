"""느좋력 학습 파이프라인 (numpy만으로 동작, GPU 불필요 — head만 학습).

입력 dataset.json:
{
  "samples": [{"id","subjectGroupId","gender","aestheticTier",
               "embedding":[512], "localFeatures":{...}|null}],
  "pairs":   [{"aId","bId","label": 1|0.5|0}]
}

실행:
  python3 training/train.py --data dataset.json --arch linear --out model-artifact/
  python3 training/train.py --synthetic-smoke   # 합성 기능 테스트 (품질 검증 아님)

출력 model-artifact/: manifest.json, head.json, calibration.json,
feature-schema.json, normalization.json, evaluation.json
학습 이미지·embedding cache는 공개 저장소에 커밋하지 않는다.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys

import numpy as np

ENCODER_DIM = 512
LOCAL_KEYS = [
    "faceAspectRatio", "jawToCheekRatio", "eyeSpacingRatio", "midLowerFaceRatio",
    "rednessAreaRatio", "blemishAreaRatio", "skinTexture", "glossDeviation",
]
FUSION_DIM = ENCODER_DIM + 16
TIER_BANDS = {
    "exceptional": (95, 100), "high": (85, 94),
    "ordinary": (70, 84), "needs_styling": (0, 69),
}


def l2(v: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(v)
    return v / n if n > 0 else v


def fusion(emb, local, mean, std, embedding_only=False):
    e = l2(np.asarray(emb, dtype=float))
    if embedding_only:
        return np.concatenate([e, np.zeros(16)])
    vals, mask = [], []
    for j, k in enumerate(LOCAL_KEYS):
        v = (local or {}).get(k)
        if v is None or not np.isfinite(v):
            vals.append(0.0); mask.append(0.0)
        else:
            vals.append(float(np.clip((v - mean[j]) / (std[j] or 1), -5, 5)))
            mask.append(1.0)
    return np.concatenate([e, vals, mask])


def sigmoid(x):
    return 1 / (1 + np.exp(-np.clip(x, -30, 30)))


def build_prototype(samples):
    def proto(rows):
        if not rows:
            return None
        return l2(np.mean([l2(np.asarray(r["embedding"], float)) for r in rows], axis=0))
    pos = [s for s in samples if s["aestheticTier"] in ("exceptional", "high")]
    ords = [s for s in samples if s["aestheticTier"] in ("ordinary", "needs_styling")]
    out = {"positive": {}, "ordinary": {}, "counts": {"positive": len(pos), "ordinary": len(ords)}}
    for name, rows in (("positive", pos), ("ordinary", ords)):
        p = proto(rows)
        if p is not None:
            out[name]["common"] = p.tolist()
        for g in ("male", "female"):
            p = proto([r for r in rows if r["gender"] == g])
            if p is not None:
                out[name][g] = p.tolist()
    return out


def prototype_z(model, emb, gender):
    pos = model["positive"].get(gender) or model["positive"].get("common")
    ords = model["ordinary"].get(gender) or model["ordinary"].get("common")
    if pos is None or ords is None:
        return None
    e = l2(np.asarray(emb, float))
    return float(e @ l2(np.asarray(pos)) - e @ l2(np.asarray(ords)))


def train_linear(pairs_x, labels, lr=0.05, wd=1e-4, epochs=200):
    w = np.zeros(FUSION_DIM)
    best, best_loss = w.copy(), float("inf")
    for _ in range(epochs):
        grad = wd * w
        loss = 0.0
        for (xa, xb), label in zip(pairs_x, labels):
            d = float(w @ xa - w @ xb)
            loss += max(d, 0) - d * label + np.log1p(np.exp(-abs(d)))
            coeff = (sigmoid(d) - label) / max(1, len(labels))
            grad += coeff * (xa - xb)
        w = w - lr * grad
        loss = loss / max(1, len(labels))
        if loss < best_loss:
            best, best_loss = w.copy(), loss
    return best, best_loss


def init_mlp(seed=42):
    rng = np.random.default_rng(seed)
    def m(rows, cols):
        return rng.uniform(-1, 1, (rows, cols)) * np.sqrt(2 / cols)
    return {"w1": m(64, FUSION_DIM), "b1": np.zeros(64),
            "w2": m(16, 64), "b2": np.zeros(16),
            "w3": m(1, 16)[0], "b3": 0.0}


def mlp_forward(head, x):
    h1 = np.maximum(0, head["w1"] @ x + head["b1"])
    h2 = np.maximum(0, head["w2"] @ h1 + head["b2"])
    return float(head["w3"] @ h2 + head["b3"])


def train_mlp(pairs_x, labels, lr=0.01, wd=1e-4, epochs=200, seed=42):
    head = init_mlp(seed)
    rng = np.random.default_rng(seed + 1)
    best, best_loss = None, float("inf")
    for _ in range(epochs):
        grads = {k: np.zeros_like(v) if isinstance(v, np.ndarray) else 0.0
                 for k, v in head.items()}
        loss = 0.0
        for (xa, xb), label in zip(pairs_x, labels):
            cache = {}
            zs = {}
            for tag, x in (("a", xa), ("b", xb)):
                pre1 = head["w1"] @ x + head["b1"]
                h1 = np.maximum(0, pre1) * (rng.random(64) > 0.2) / 0.8
                pre2 = head["w2"] @ h1 + head["b2"]
                h2 = np.maximum(0, pre2) * (rng.random(16) > 0.2) / 0.8
                zs[tag] = float(head["w3"] @ h2 + head["b3"])
                cache[tag] = (x, pre1, h1, pre2, h2)
            d = zs["a"] - zs["b"]
            loss += max(d, 0) - d * label + np.log1p(np.exp(-abs(d)))
            coeff = (sigmoid(d) - label) / max(1, len(labels))
            for tag, sign in (("a", 1), ("b", -1)):
                x, pre1, h1, pre2, h2 = cache[tag]
                dz = sign * coeff
                grads["w3"] += dz * h2
                dh2 = np.where(pre2 > 0, dz * head["w3"], 0)
                grads["b2"] += dh2
                grads["w2"] += np.outer(dh2, h1)
                dh1 = head["w2"].T @ dh2
                dpre1 = np.where(pre1 > 0, dh1, 0)
                grads["b1"] += dpre1
                grads["w1"] += np.outer(dpre1, x)
        for k in ("w1", "b1", "w2", "b2", "w3"):
            head[k] = head[k] - lr * (grads[k] + (wd * head[k] if k.startswith("w") else 0))
        loss = loss / max(1, len(labels))
        if loss < best_loss:
            best_loss = loss
            best = {k: (v.copy() if isinstance(v, np.ndarray) else v)
                    for k, v in head.items()}
    return best, best_loss


def fit_calibration(rows):
    labeled = [(z, t) for z, t in rows if t in TIER_BANDS]
    if len(labeled) < 8:
        return {"kind": "sigmoid", "center": 0, "temperature": 1,
                "version": "calibration-default-1.0.0"}
    zs = [z for z, _ in labeled]
    best = (0, 1, float("inf"))
    for ci in range(21):
        center = min(zs) + (max(zs) - min(zs)) * ci / 20
        for temp in (0.1, 0.2, 0.35, 0.5, 0.75, 1, 1.5, 2.5):
            err = 0.0
            for z, tier in labeled:
                s = 100 * sigmoid((z - center) / temp)
                lo, hi = TIER_BANDS[tier]
                err += max(0, lo - s) ** 2 + max(0, s - hi) ** 2
            if err < best[2]:
                best = (center, temp, err)
    return {"kind": "sigmoid", "center": float(best[0]),
            "temperature": float(best[1]), "version": "calibration-fit-1.0.0"}


def pairwise_accuracy(rows):
    decisive = [(a, b, l) for a, b, l in rows if l != 0.5]
    if not decisive:
        return None
    correct = sum(1 if (a > b) == (l == 1) else 0.5 if a == b else 0
                  for a, b, l in decisive)
    return correct / len(decisive)


def run(data, arch, embedding_only, out_dir):
    samples = data["samples"]
    by_id = {s["id"]: s for s in samples}
    local_rows = [[(s.get("localFeatures") or {}).get(k) for k in LOCAL_KEYS]
                  for s in samples]
    mean, std = [], []
    for j in range(len(LOCAL_KEYS)):
        vals = [r[j] for r in local_rows if r[j] is not None]
        mean.append(float(np.mean(vals)) if vals else 0.0)
        std.append(float(np.std(vals)) if vals and np.std(vals) > 0 else 1.0)
    mean_a, std_a = np.array(mean), np.array(std)

    def fx(s):
        return fusion(s["embedding"], s.get("localFeatures"), mean_a, std_a,
                      embedding_only)

    pairs = [(by_id[p["aId"]], by_id[p["bId"]], p["label"])
             for p in data.get("pairs", [])
             if p["aId"] in by_id and p["bId"] in by_id]

    head_json, z_of = None, None
    if arch == "prototype":
        proto = build_prototype(samples)
        head_json = {"kind": "prototype", **proto}
        z_of = lambda s: prototype_z(proto, s["embedding"], s["gender"]) or 0.0
    elif arch == "linear":
        w, loss = train_linear([(fx(a), fx(b)) for a, b, _ in pairs],
                               [l for _, _, l in pairs])
        head_json = {"kind": "linear", "weights": w.tolist(), "bias": 0,
                     "trainLoss": loss}
        z_of = lambda s: float(w @ fx(s))
    else:
        head, loss = train_mlp([(fx(a), fx(b)) for a, b, _ in pairs],
                               [l for _, _, l in pairs])
        head_json = {"kind": "mlp", "trainLoss": loss,
                     **{k: (v.tolist() if isinstance(v, np.ndarray) else v)
                        for k, v in head.items()}}
        z_of = lambda s: mlp_forward(head, fx(s))

    calibration = fit_calibration([(z_of(s), s["aestheticTier"]) for s in samples])
    acc = pairwise_accuracy([(z_of(a), z_of(b), l) for a, b, l in pairs])
    evaluation = {"pairwiseAccuracyTrain": acc, "sampleCount": len(samples),
                  "pairCount": len(pairs),
                  "note": "train 지표 — 독립 검증 아님"}
    manifest = {
        "modelVersion": f"neujoh-learned-1.0.0-{arch}",
        "encoderId": "clip-vit-b-32", "encoderRevision": "unverified-local",
        "encoderChecksum": "unverified-local",
        "featureSchemaVersion": "learned-features-1.0.0",
        "preprocessingVersion": "learned-preprocess-1.0.0",
        "headArchitecture": arch, "embeddingOnly": embedding_only,
        "datasetVersion": "local-dataset",
        "calibrationVersion": calibration["version"],
        "evaluation": evaluation, "status": "MODEL_TRAINED",
    }
    os.makedirs(out_dir, exist_ok=True)
    files = {
        "manifest.json": manifest, "head.json": head_json,
        "calibration.json": calibration,
        "feature-schema.json": {"keys": LOCAL_KEYS, "fusionDim": FUSION_DIM},
        "normalization.json": {"mean": mean, "std": std},
        "evaluation.json": evaluation,
    }
    digest = hashlib.sha256()
    for name, payload in files.items():
        text = json.dumps(payload, ensure_ascii=False)
        digest.update(text.encode())
        with open(os.path.join(out_dir, name), "w", encoding="utf-8") as f:
            f.write(text)
    with open(os.path.join(out_dir, "checksum.txt"), "w") as f:
        f.write(digest.hexdigest())
    print(json.dumps({"arch": arch, "evaluation": evaluation,
                      "out": out_dir}, ensure_ascii=False))
    return evaluation


def synthetic():
    rng = np.random.default_rng(7)
    samples, pairs = [], []
    for i in range(40):
        signal = 2.0 if i % 2 == 0 else -1.0
        emb = rng.normal(0, 0.2, ENCODER_DIM)
        emb[:16] += signal
        samples.append({
            "id": f"s{i}", "subjectGroupId": f"g{i // 2}",
            "gender": "female" if i % 4 < 2 else "male",
            "aestheticTier": "high" if signal > 0 else "ordinary",
            "embedding": emb.tolist(), "localFeatures": None,
        })
    for i in range(0, 40, 2):
        pairs.append({"aId": f"s{i}", "bId": f"s{i + 1}", "label": 1})
    return {"samples": samples, "pairs": pairs}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data")
    ap.add_argument("--arch", choices=["prototype", "linear", "mlp"],
                    default="linear")
    ap.add_argument("--embedding-only", action="store_true")
    ap.add_argument("--out", default="model-artifact")
    ap.add_argument("--synthetic-smoke", action="store_true")
    args = ap.parse_args()
    if args.synthetic_smoke:
        data = synthetic()
        for arch in ("prototype", "linear", "mlp"):
            run(data, arch, True, os.path.join(args.out, arch))
        print("synthetic smoke OK (기능 테스트 — 품질 검증 아님)")
        return 0
    if not args.data:
        ap.error("--data 또는 --synthetic-smoke 필요")
    with open(args.data, encoding="utf-8") as f:
        data = json.load(f)
    run(data, args.arch, args.embedding_only, args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
