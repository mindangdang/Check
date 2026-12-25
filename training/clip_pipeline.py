"""단일 CLIP Encoder + Preference Head 파이프라인 (CPU-only).

모델: openai/clip-vit-base-patch32 (research model)
- 공식 모델 카드: "Any deployed use case ... is currently out of scope"
  → 공개 서비스 production 사용 금지. 연구/내부 검증용으로만 유지하고,
  production 전환 시 Owner 승인 후 호환 Encoder(예: LAION CLIP ViT-B-32
  laion2B, SigLIP Apache-2.0)로 교체한다. manifest에 명시.
- ONNX 변환본: onnx-community/clip-vit-base-patch32-ONNX (동일 가중치)
  에서 vision subgraph만 추출해 text encoder를 제외한다.
- 전처리: 공식 preprocessor_config (resize shortest 224 bicubic,
  center crop 224, mean/std 정규화). Head crop은 호출 측에서 수행.

명령:
  setup / download / validate / split / embed / prototype / train-linear /
  train-mlp / calibrate / evaluate / export / verify / label / all / smoke
"""
from __future__ import annotations
import argparse, hashlib, json, math, os, sys, time, urllib.request
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent
MODELS = ROOT / "models"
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

def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def cmd_download(_a):
    MODELS.mkdir(parents=True, exist_ok=True)
    for name, url in URLS.items():
        p = MODELS / name
        if not p.exists():
            print("download", name); urllib.request.urlretrieve(url, p)
        got = sha256(p)
        assert got == MANIFEST["files"][name], f"checksum mismatch {name}: {got}"
        print(name, p.stat().st_size, "checksum OK")
    # vision-only 추출 (text encoder 제외)
    from onnx.utils import extract_model
    for src, dst in [("clip-full-fp32", "clip-vision-fp32"),
                     ("clip-full-int8", "clip-vision-int8")]:
        p = MODELS / f"{dst}.onnx"
        if not p.exists():
            extract_model(str(MODELS / f"{src}.onnx"), str(p),
                          ["pixel_values"], ["image_embeds"])
        got = sha256(p)
        assert got == MANIFEST["files"][f"{dst}.onnx"], f"checksum mismatch {dst}: {got}"
        print(dst, p.stat().st_size, "vision-only OK")
    (MODELS / "manifest.json").write_text(json.dumps(MANIFEST, ensure_ascii=False, indent=2))
    print(json.dumps(MANIFEST, ensure_ascii=False))

def preprocess(img):
    from PIL import Image
    mean = np.array(MANIFEST["preprocessing"]["mean"], dtype=np.float32)
    std = np.array(MANIFEST["preprocessing"]["std"], dtype=np.float32)
    w, h = img.size; s = 224 / min(w, h)
    img = img.resize((round(w * s), round(h * s)), Image.BICUBIC)
    w, h = img.size; l, t = (w - 224) // 2, (h - 224) // 2
    a = np.asarray(img.crop((l, t, l + 224, t + 224)), dtype=np.float32) / 255.0
    return ((a - mean) / std).transpose(2, 0, 1)[None]

def load_session(quant="fp32"):
    import onnxruntime as ort
    p = MODELS / f"clip-vision-{quant}.onnx"
    if not p.exists():
        raise SystemExit("모델 없음: 먼저 `clip_pipeline.py download` 실행")
    return ort.InferenceSession(str(p), providers=["CPUExecutionProvider"])

def embed_images(paths, quant="fp32"):
    from PIL import Image, ImageOps
    sess = load_session(quant)
    cache_dir = ROOT / "data" / "embedding-cache"; cache_dir.mkdir(parents=True, exist_ok=True)
    out = []
    for path in paths:
        key = hashlib.sha256(Path(path).read_bytes() + quant.encode()
                             + MANIFEST["preprocessingVersion"].encode()).hexdigest()
        cf = cache_dir / f"{key}.npy"
        if cf.exists():
            out.append(np.load(cf)); continue
        img = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
        y = sess.run(None, {"pixel_values": preprocess(img)})[0][0]
        y = y / np.linalg.norm(y)
        np.save(cf, y); out.append(y)
    return out

# ---------- dataset ----------
def load_dataset(path):
    d = json.loads(Path(path).read_text())
    return d["samples"], d.get("pairs", []), d.get("anchors", [])

def cmd_validate(a):
    samples, pairs, anchors = load_dataset(a.data)
    ids = {s["id"] for s in samples}
    assert len(ids) == len(samples), "duplicate id"
    for s in samples:
        assert s["gender"] in ("male", "female")
        assert s.get("usagePermission"), f"{s['id']}: usagePermission 필수 (권한 없는 사진 금지)"
        assert s.get("subjectGroupId"), f"{s['id']}: subjectGroupId 필수"
        assert s.get("sourceType") in ("real", "synthetic"), f"{s['id']}: sourceType real|synthetic"
    for p in pairs:
        assert p["aId"] in ids and p["bId"] in ids
        assert p["label"] in (1, 0.5, 0, "skip")
    print(json.dumps({"samples": len(samples), "pairs": len(pairs), "anchors": len(anchors),
                      "byTier": {t: sum(1 for s in samples if s["tier"] == t)
                                 for t in ("positive", "ordinary", "unlabeled")},
                      "synthetic": sum(1 for s in samples if s["sourceType"] == "synthetic")}))

def split_groups(samples, seed=42):
    groups = sorted({s["subjectGroupId"] for s in samples})
    rng = np.random.default_rng(seed); rng.shuffle(groups)
    n = len(groups)
    return {"train": set(groups[:int(n * .7)]), "val": set(groups[int(n * .7):int(n * .85)]),
            "test": set(groups[int(n * .85):])}

def cmd_split(a):
    samples, _, _ = load_dataset(a.data)
    sp = split_groups(samples)
    assert not (sp["train"] & sp["val"] or sp["train"] & sp["test"] or sp["val"] & sp["test"])
    print({k: len(v) for k, v in sp.items()}, "group leakage 없음")

# ---------- heads (512d embedding only) ----------
def l2(v):
    n = np.linalg.norm(v); return v / n if n else v

def prototype(samples, embs):
    def proto(tier, gender=None):
        vs = [embs[s["id"]] for s in samples if s["tier"] == tier
              and (gender is None or s["gender"] == gender)]
        return l2(np.mean(vs, axis=0)).tolist() if vs else None
    return {"kind": "prototype",
            "positive": {g: proto("positive", g) for g in ("male", "female", None)},
            "ordinary": {g: proto("ordinary", g) for g in ("male", "female", None)}}

def head_z(head, e):
    e = l2(np.asarray(e, float))
    if head["kind"] == "linear":
        return float(np.dot(head["weights"], e))
    if head["kind"] == "mlp":
        h = np.maximum(0, np.array(head["w1"]) @ e + head["b1"])
        h = np.maximum(0, np.array(head["w2"]) @ h + head["b2"])
        return float(np.dot(head["w3"], h) + head["b3"])
    raise ValueError(head["kind"])

def pair_accuracy(head, pairs, embs):
    ok = tot = 0
    for p in pairs:
        if p["label"] == "skip" or p["label"] == 0.5:
            continue
        za, zb = head_z(head, embs[p["aId"]]), head_z(head, embs[p["bId"]])
        ok += (za > zb) == (p["label"] == 1); tot += 1
    return ok / tot if tot else None

def train_head(kind, pairs, embs, val_pairs, epochs=300, lr=0.05, wd=1e-4, seed=42):
    """Bradley-Terry: L=softplus(-(z_pref-z_other)); tie는 label 0.5 BCE, skip 제외."""
    rng = np.random.default_rng(seed)
    usable = [p for p in pairs if p["label"] != "skip"]
    if kind == "linear":
        w = np.zeros(512)
        params = [w]
        def z(e): return float(w @ l2(e))
        def grad(ea, eb, label):
            za, zb = z(ea), z(eb); d = 1 / (1 + math.exp(-(za - zb))) - label
            return [d * (l2(ea) - l2(eb)) + wd * w]
        def snapshot(): return {"kind": "linear", "weights": w.tolist()}
        def restore(h): w[:] = h["weights"]
    else:
        W1 = rng.normal(0, .05, (64, 512)); b1 = np.zeros(64)
        W2 = rng.normal(0, .1, (16, 64)); b2 = np.zeros(16)
        w3 = rng.normal(0, .1, 16); b3 = np.zeros(1)
        params = [W1, b1, W2, b2, w3, b3]
        def fwd(e):
            e = l2(e); h1 = np.maximum(0, W1 @ e + b1); h2 = np.maximum(0, W2 @ h1 + b2)
            return float(w3 @ h2 + b3[0]), (e, h1, h2)
        def z(e): return fwd(e)[0]
        def grad(ea, eb, label):
            za, ca = fwd(ea); zb, cb = fwd(eb)
            d = 1 / (1 + math.exp(-(za - zb))) - label
            def back(c, s):
                e, h1, h2 = c
                g_w3 = s * h2; g_h2 = s * w3 * (h2 > 0)
                g_W2 = np.outer(g_h2, h1); g_h1 = (W2.T @ g_h2) * (h1 > 0)
                return [np.outer(g_h1, e), g_h1, g_W2, g_h2, g_w3, np.array([s])]
            ga, gb = back(ca, d), back(cb, -d)
            return [x + y + wd * p for x, y, p in zip(ga, gb, params)]
        def snapshot():
            return {"kind": "mlp", "w1": W1.tolist(), "b1": b1.tolist(),
                    "w2": W2.tolist(), "b2": b2.tolist(), "w3": w3.tolist(), "b3": float(b3[0])}
        def restore(h):
            W1[:], b1[:], W2[:], b2[:], w3[:] = h["w1"], h["b1"], h["w2"], h["b2"], h["w3"]; b3[0] = h["b3"]
    best, best_acc, patience = snapshot(), -1, 0
    for ep in range(epochs):
        rng.shuffle(usable)
        for p in usable:
            gs = grad(embs[p["aId"]], embs[p["bId"]], float(p["label"]))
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
    if val_pairs:
        restore(best); return best, best_acc
    return snapshot(), None

def calibrate(head, anchors, embs):
    """score=100*sigmoid((z-center)/temperature), anchor MAE 최소 탐색."""
    if not anchors:
        return {"center": 0.0, "temperature": 1.0, "note": "anchor 없음 — 기본값, NOT_VERIFIED"}
    zs = np.array([head_z(head, embs[a["id"]]) for a in anchors])
    ys = np.array([a["score"] for a in anchors], float)
    best = None
    for center in np.linspace(zs.min() - 1, zs.max() + 1, 81):
        for temp in np.geomspace(.05, 3, 60):
            pred = 100 / (1 + np.exp(-(zs - center) / temp))
            mae = float(np.mean(np.abs(pred - ys)))
            if best is None or mae < best[0]:
                best = (mae, float(center), float(temp))
    return {"center": best[1], "temperature": best[2], "anchorMAE": best[0]}

def score(head, calib, e):
    z = head_z(head, e)
    return 100 / (1 + math.exp(-(z - calib["center"]) / calib["temperature"]))

# ---------- CLI ----------
def get_embs(a, samples):
    if getattr(a, "embeddings", None):
        raw = json.loads(Path(a.embeddings).read_text())
        return {k: np.array(v) for k, v in raw.items()}
    paths = [s["imageRef"] for s in samples]
    return {s["id"]: e for s, e in zip(samples, embed_images(paths, a.quant))}

def cmd_embed(a):
    samples, _, _ = load_dataset(a.data)
    embs = get_embs(a, samples)
    Path(a.out).write_text(json.dumps({k: v.tolist() for k, v in embs.items()}))
    print(f"{len(embs)} embeddings dim={len(next(iter(embs.values())))} -> {a.out}")

def _train(a, kind):
    samples, pairs, anchors = load_dataset(a.data)
    embs = get_embs(a, samples)
    sp = split_groups(samples)
    grp = {s["id"]: s["subjectGroupId"] for s in samples}
    tr = [p for p in pairs if grp[p["aId"]] in sp["train"] and grp[p["bId"]] in sp["train"]]
    va = [p for p in pairs if grp[p["aId"]] in sp["val"] and grp[p["bId"]] in sp["val"]]
    head, val_acc = train_head(kind, tr or pairs, embs, va)
    calib = calibrate(head, anchors, embs)
    art = {"head": head, "calibration": calib, "manifest": MANIFEST,
           "valPairAccuracy": val_acc, "trainedPairs": len(tr or pairs)}
    Path(a.out).write_text(json.dumps(art))
    print(json.dumps({"kind": kind, "valPairAccuracy": val_acc,
                      "calibration": calib, "out": a.out}))

def cmd_evaluate(a):
    samples, pairs, anchors = load_dataset(a.data)
    embs = get_embs(a, samples)
    art = json.loads(Path(a.artifact).read_text())
    head, calib = art["head"], art["calibration"]
    sp = split_groups(samples); grp = {s["id"]: s["subjectGroupId"] for s in samples}
    te = [p for p in pairs if grp[p["aId"]] in sp["test"] and grp[p["bId"]] in sp["test"]]
    print(json.dumps({"testPairAccuracy": pair_accuracy(head, te, embs),
                      "testPairs": len(te),
                      "note": "실데이터 없으면 NOT_VERIFIED"}))

def cmd_label(a):
    """최소 labeling: add/pair/anchor/list — dataset.json 직접 편집."""
    p = Path(a.data)
    d = json.loads(p.read_text()) if p.exists() else {"samples": [], "pairs": [], "anchors": []}
    if a.action == "add":
        d["samples"].append({"id": a.id, "imageRef": a.image, "subjectGroupId": a.group,
                             "gender": a.gender, "tier": a.tier, "sourceType": a.source,
                             "usagePermission": a.permission})
    elif a.action == "pair":
        d["pairs"].append({"aId": a.a, "bId": a.b,
                           "label": "skip" if a.label == "skip" else float(a.label)})
    elif a.action == "anchor":
        d["anchors"].append({"id": a.id, "score": float(a.score)})
    elif a.action == "list":
        print(json.dumps({k: len(v) for k, v in d.items()})); return
    p.write_text(json.dumps(d, ensure_ascii=False, indent=2)); print("saved", a.data)

def cmd_smoke(_a):
    """fixture(합성 embedding)로 pipeline 기능 검증 — 성능 검증 아님."""
    rng = np.random.default_rng(0)
    pos = l2(rng.normal(size=512)); samples, pairs, anchors, embs = [], [], [], {}
    for i in range(40):
        tier = "positive" if i < 20 else "ordinary"
        e = l2(pos * (0.8 if tier == "positive" else -0.2) + rng.normal(0, .3, 512))
        sid = f"s{i}"; embs[sid] = e
        samples.append({"id": sid, "gender": "male" if i % 2 else "female", "tier": tier,
                        "subjectGroupId": f"g{i}", "sourceType": "synthetic",
                        "usagePermission": "fixture", "imageRef": ""})
        anchors.append({"id": sid, "score": 90 if tier == "positive" else 75})
    for i in range(20):
        pairs.append({"aId": f"s{i}", "bId": f"s{i+20}", "label": 1})
    for kind in ("linear", "mlp"):
        head, _ = train_head(kind, pairs, embs, [])
        calib = calibrate(head, anchors, embs)
        print(kind, "fixture pairAcc", pair_accuracy(head, pairs, embs),
              "score pos/ord", round(score(head, calib, embs["s0"]), 1),
              round(score(head, calib, embs["s39"]), 1))
    print("smoke OK (합성 fixture, 실제 성능 NOT_VERIFIED)")

def cmd_bench(a):
    from PIL import Image
    rng = np.random.default_rng(0)
    imgs = [Image.fromarray(rng.integers(0, 255, (400, 300, 3), dtype=np.uint8))
            for _ in range(10)]
    for quant in ("fp32", "int8"):
        t0 = time.time(); sess = load_session(quant); cold = time.time() - t0
        ts, outs = [], []
        for img in imgs:
            t0 = time.time()
            y = sess.run(None, {"pixel_values": preprocess(img)})[0][0]
            ts.append((time.time() - t0) * 1000); outs.append(l2(y))
        if quant == "fp32":
            ref = outs
        cos = float(np.mean([float(x @ y) for x, y in zip(ref, outs)]))
        print(json.dumps({"quant": quant, "sizeMB": round((MODELS / f"clip-vision-{quant}.onnx").stat().st_size / 1e6, 1),
                          "coldLoadS": round(cold, 2), "warmMsMean": round(float(np.mean(ts)), 1),
                          "warmMsP95": round(float(np.percentile(ts, 95)), 1),
                          "cosineVsFp32": round(cos, 4), "dim": 512}))

def main():
    ap = argparse.ArgumentParser(); sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("download", "smoke", "bench"):
        sub.add_parser(name)
    for name in ("validate", "split", "embed", "prototype", "train-linear",
                 "train-mlp", "calibrate", "evaluate", "export", "verify", "all"):
        p = sub.add_parser(name); p.add_argument("--data", default="training/data/dataset.json")
        p.add_argument("--embeddings"); p.add_argument("--quant", default="fp32")
        p.add_argument("--out", default="training/data/artifact.json")
        p.add_argument("--artifact", default="training/data/artifact.json")
    p = sub.add_parser("label"); p.add_argument("action", choices=["add", "pair", "anchor", "list"])
    p.add_argument("--data", default="training/data/dataset.json")
    for f in ("--id", "--image", "--group", "--gender", "--tier", "--source",
              "--permission", "--a", "--b", "--label", "--score"):
        p.add_argument(f)
    sub.add_parser("setup")
    a = ap.parse_args()
    if a.cmd == "setup":
        print("python3 -m venv training/.venv && training/.venv/bin/pip install "
              "onnxruntime onnx numpy pillow  # CPU-only, torch 불필요")
    elif a.cmd == "download": cmd_download(a)
    elif a.cmd == "smoke": cmd_smoke(a)
    elif a.cmd == "bench": cmd_bench(a)
    elif a.cmd == "validate": cmd_validate(a)
    elif a.cmd == "split": cmd_split(a)
    elif a.cmd == "embed": cmd_embed(a)
    elif a.cmd == "label": cmd_label(a)
    elif a.cmd in ("prototype", "train-linear", "train-mlp", "calibrate", "export", "all"):
        if a.cmd == "prototype":
            samples, _, _ = load_dataset(a.data); embs = get_embs(a, samples)
            Path(a.out).write_text(json.dumps({"head": prototype(samples, embs),
                                               "manifest": MANIFEST}))
            print("prototype ->", a.out)
        else:
            _train(a, "mlp" if a.cmd == "train-mlp" else "linear")
    elif a.cmd == "evaluate": cmd_evaluate(a)
    elif a.cmd == "verify":
        art = json.loads(Path(a.artifact).read_text())
        assert art["manifest"]["embeddingDim"] == 512
        print("artifact OK", art["head"]["kind"], art["manifest"]["deploymentRestriction"])

if __name__ == "__main__":
    main()
