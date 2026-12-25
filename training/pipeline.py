"""학습 파이프라인 명령군 (resume 상태파일 포함).

명령: env-check / download / validate / split / embed / distill /
      train-prototype / train-linear / train-mlp / benchmark /
      calibrate / export / verify / smoke / all

- 기존 encoder.py / train.py를 재사용한다 (재작성 금지).
- 상태는 <workdir>/pipeline-state.json에 기록. 같은 입력(fingerprint)으로
  완료된 단계는 건너뛴다 (--force로 재실행). 실패/skip도 기록한다.
- teacher 키/점수가 없으면 distill은 skip한다 (가짜 teacher 점수 금지).
  키 값은 절대 출력/기록하지 않는다 — 존재 여부만 본다.
- head 학습은 numpy CPU. GPU/CUDA는 embedding 추출 환경 점검용으로 검사한다.
- 학습 이미지·embedding·artifact는 공개 저장소에 커밋하지 않는다.

예:
  python3 training/pipeline.py smoke
  python3 training/pipeline.py all --data training/data/dataset.json \
      --workdir training/data/run1
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dataset as ds  # noqa: E402
import encoders  # noqa: E402
import evaluate as ev  # noqa: E402
import multitask  # noqa: E402
import train as _train  # noqa: E402

TEACHER_KEY_NAMES = ("VISION_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY")
ARTIFACT_FILES = ["manifest.json", "head.json", "calibration.json",
                  "feature-schema.json", "normalization.json",
                  "evaluation.json"]


# ------------------------------------------------------------- 상태파일

class State:
    def __init__(self, workdir: str):
        self.workdir = workdir
        self.path = os.path.join(workdir, "pipeline-state.json")
        self.data = {"steps": {}}
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as f:
                self.data = json.load(f)

    def save(self):
        os.makedirs(self.workdir, exist_ok=True)
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(self.data, f, ensure_ascii=False, indent=2)

    def record(self, step: str, status: str, fingerprint: str,
               result: dict):
        self.data["steps"][step] = {
            "status": status, "fingerprint": fingerprint,
            "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "result": result,
        }
        self.save()

    def is_done(self, step: str, fingerprint: str) -> bool:
        entry = self.data["steps"].get(step, {})
        return (entry.get("status") in ("done", "skipped")
                and entry.get("fingerprint") == fingerprint)


def fingerprint(args, extra: str = "") -> str:
    payload = {k: v for k, v in vars(args).items()
               if k not in ("func", "force", "command")}
    data_path = payload.get("data")
    if data_path and os.path.exists(data_path):
        payload["dataSha256"] = ds.sha256_file(data_path)
    return hashlib.sha256(
        (json.dumps(payload, sort_keys=True, default=str) + extra).encode()
    ).hexdigest()


def run_step(state: State, step: str, args, fn) -> dict:
    fp = fingerprint(args, step)
    if not getattr(args, "force", False) and state.is_done(step, fp):
        print(f"[skip:resume] {step} (완료 기록 있음, --force로 재실행)")
        return state.data["steps"][step]["result"]
    try:
        result = fn()
    except Exception as e:
        state.record(step, "error", fp,
                     {"error": f"{type(e).__name__}: {e}"})
        raise
    status = result.pop("_status", "done") if isinstance(result, dict) else "done"
    state.record(step, status, fp, result)
    print(f"[{status}] {step}: {json.dumps(result, ensure_ascii=False)[:400]}")
    return result


# ---------------------------------------------------------------- helpers

def load_data(args) -> dict:
    """split/embed 단계 산출물이 있으면 그것을, 없으면 --data 원본을 읽는다."""
    for name in ("dataset-embedded.json", "dataset-split.json"):
        path = os.path.join(args.workdir, name)
        if os.path.exists(path):
            return ds.load_dataset(path)
    if not args.data:
        raise SystemExit("--data 필요 (또는 먼저 validate/split 실행)")
    return ds.load_dataset(args.data)


def train_subset(data: dict) -> tuple[list, list, str]:
    """split이 있으면 train split만, 없으면 전체 (그 사실을 라벨로 반환)."""
    if any(s.get("split") == "train" for s in data["samples"]):
        samples = [s for s in data["samples"] if s.get("split") == "train"]
        return samples, ds.pairs_for_split(data["pairs"], data["samples"],
                                           "train"), "train-split"
    return data["samples"], data["pairs"], "all-samples(no-split)"


def artifact_dir(args, arch: str) -> str:
    return os.path.join(args.workdir, "artifacts", arch)


def score_with_artifact(artifact: str, samples: list[dict]) -> dict[str, float]:
    """artifact head로 0~100 점수 계산 (benchmark/calibrate 공용)."""
    import numpy as np

    def read(name):
        with open(os.path.join(artifact, name), encoding="utf-8") as f:
            return json.load(f)

    head, calib, norm = read("head.json"), read("calibration.json"), \
        read("normalization.json")
    manifest = read("manifest.json")
    mean, std = np.array(norm["mean"]), np.array(norm["std"])
    embedding_only = bool(manifest.get("embeddingOnly"))

    def fx(s):
        return _train.fusion(s["embedding"], s.get("localFeatures"),
                             mean, std, embedding_only)

    z_of = {}
    for s in samples:
        if not s.get("embedding"):
            continue
        kind = head.get("kind")
        if kind == "prototype":
            z = _train.prototype_z(head, s["embedding"], s["gender"]) or 0.0
        elif kind == "linear":
            z = float(np.asarray(head["weights"]) @ fx(s))
        elif kind == "mlp":
            mlp_head = {k: (np.asarray(v) if isinstance(v, list) else v)
                        for k, v in head.items()
                        if k in ("w1", "b1", "w2", "b2", "w3", "b3")}
            z = _train.mlp_forward(mlp_head, fx(s))
        elif kind == "multitask-mlp":
            mt = multitask.MultiTaskHead.from_dict(head)
            z = float(mt.predict_z(fx(s))[0])
        else:
            raise ValueError(f"알 수 없는 head kind: {kind}")
        z_of[s["id"]] = z
    center, temp = calib.get("center", 0), calib.get("temperature", 1) or 1
    return {sid: float(100 * _train.sigmoid((z - center) / temp))
            for sid, z in z_of.items()}


def write_artifact(out_dir: str, manifest: dict, head: dict,
                   calibration: dict, evaluation: dict,
                   mean: list, std: list) -> None:
    """train.run과 같은 파일 구성/checksum 방식으로 artifact 기록."""
    os.makedirs(out_dir, exist_ok=True)
    files = {
        "manifest.json": manifest, "head.json": head,
        "calibration.json": calibration,
        "feature-schema.json": {"keys": _train.LOCAL_KEYS,
                                "fusionDim": _train.FUSION_DIM},
        "normalization.json": {"mean": mean, "std": std},
        "evaluation.json": evaluation,
    }
    digest = hashlib.sha256()
    for name in ARTIFACT_FILES:
        text = json.dumps(files[name], ensure_ascii=False)
        digest.update(text.encode())
        with open(os.path.join(out_dir, name), "w", encoding="utf-8") as f:
            f.write(text)
    with open(os.path.join(out_dir, "checksum.txt"), "w") as f:
        f.write(digest.hexdigest())


# ---------------------------------------------------------------- commands

def cmd_env_check(args) -> dict:
    def present(module):
        return importlib.util.find_spec(module) is not None

    gpu = {"cudaAvailable": False, "deviceCount": 0, "devices": []}
    if present("torch"):
        try:
            import torch  # type: ignore
            gpu["torchVersion"] = torch.__version__
            gpu["cudaAvailable"] = bool(torch.cuda.is_available())
            gpu["deviceCount"] = torch.cuda.device_count()
            gpu["devices"] = [torch.cuda.get_device_name(i)
                              for i in range(torch.cuda.device_count())]
        except Exception as e:
            gpu["error"] = f"{type(e).__name__}: {e}"
    nvidia_smi = shutil.which("nvidia-smi")
    if nvidia_smi:
        try:
            out = subprocess.run(
                [nvidia_smi, "--query-gpu=name,memory.total",
                 "--format=csv,noheader"],
                capture_output=True, text=True, timeout=10)
            gpu["nvidiaSmi"] = out.stdout.strip().splitlines()
        except Exception as e:
            gpu["nvidiaSmiError"] = str(e)
    result = {
        "python": platform.python_version(),
        "platform": platform.platform(),
        "modules": {m: present(m) for m in
                    ("numpy", "PIL", "torch", "open_clip", "transformers",
                     "huggingface_hub")},
        "gpu": gpu,
        "teacherKeysPresent": {k: bool(os.environ.get(k))
                               for k in TEACHER_KEY_NAMES},
        "headTrainingDevice": "cpu (numpy) — GPU 불필요",
        "embeddingExtraction": ("가능" if present("torch") and
                                (present("open_clip") or present("transformers"))
                                else "불가 — torch+open_clip/transformers 필요"),
    }
    return result


def cmd_download(args) -> dict:
    manifest = encoders.get_manifest(args.encoder)
    result = {"encoder": args.encoder, "modelId": manifest["modelId"],
              "revision": manifest["revision"],
              "license": manifest["license"],
              "unknownFields": encoders.unknown_fields(args.encoder)}
    if manifest["modelId"] == encoders.UNKNOWN:
        return {**result, "_status": "skipped",
                "reason": "modelId UNKNOWN — 다운로드 대상 미확정"}
    if not args.allow_download:
        return {**result, "_status": "skipped",
                "reason": "manifest 확인만 수행. 실제 다운로드는 "
                          "--allow-download 명시 시에만"}
    if importlib.util.find_spec("huggingface_hub") is None:
        return {**result, "_status": "skipped",
                "reason": "huggingface_hub 미설치: pip install huggingface_hub"}
    from huggingface_hub import snapshot_download  # type: ignore
    dest = os.path.join(args.workdir, "models", args.encoder)
    path = snapshot_download(manifest["modelId"], local_dir=dest)
    return {**result, "downloadedTo": path,
            "note": "다운로드 후 실제 revision/checksum을 manifest에 기록할 것"}


def cmd_validate(args) -> dict:
    if not args.data:
        raise SystemExit("--data 필요")
    data = ds.load_dataset(args.data)
    base = os.path.dirname(os.path.abspath(args.data))
    samples = ds.enrich_hashes(data["samples"], base_dir=base)
    report = ds.validate_dataset(samples, data["pairs"],
                                 expected_dim=args.expected_dim)
    manifest = ds.build_manifest(samples, data["pairs"],
                                 encoder_id=args.encoder)
    os.makedirs(args.workdir, exist_ok=True)
    with open(os.path.join(args.workdir, "dataset-manifest.json"), "w",
              encoding="utf-8") as f:
        json.dump({"manifest": manifest, "validation": report,
                   "duplicates": ds.find_duplicates(samples)},
                  f, ensure_ascii=False, indent=2)
    if not report["ok"]:
        raise SystemExit(f"validate 실패: {report['errors'][:5]}")
    return {"ok": True, "samples": len(samples), "pairs": len(data["pairs"]),
            "warnings": len(report["warnings"]),
            "exactDuplicateGroups": manifest["exactDuplicateGroups"],
            "nearDuplicatePairs": manifest["nearDuplicatePairs"]}


def cmd_split(args) -> dict:
    data = ds.load_dataset(args.data) if args.data else load_data(args)
    base = os.path.dirname(os.path.abspath(args.data)) if args.data else "."
    samples = ds.enrich_hashes(data["samples"], base_dir=base)
    ratios = {"train": args.train_ratio, "validation": args.validation_ratio,
              "calibration": args.calibration_ratio, "test": args.test_ratio}
    assignment = ds.group_split(samples, ratios=ratios, seed=args.seed)
    samples = ds.apply_split(samples, assignment)
    ds.assert_no_leakage(samples)  # 클러스터가 split을 넘으면 여기서 실패
    os.makedirs(args.workdir, exist_ok=True)
    ds.save_dataset({"samples": samples, "pairs": data["pairs"]},
                    os.path.join(args.workdir, "dataset-split.json"))
    return {"splits": ds.split_summary(samples),
            "leakageCheck": "passed (subjectGroup+exact/near 중복 클러스터)"}


def cmd_embed(args) -> dict:
    data = load_data(args)
    samples = data["samples"]
    todo = [s for s in samples if not s.get("embedding") and s.get("imagePath")]
    missing = [s["id"] for s in samples
               if not s.get("embedding") and not s.get("imagePath")]
    if missing:
        raise SystemExit(f"embedding도 imagePath도 없는 샘플: {missing[:5]}")
    if not todo:
        return {"_status": "skipped",
                "reason": "모든 샘플에 embedding 존재", "samples": len(samples)}
    base = os.path.dirname(os.path.abspath(args.data)) if args.data else "."
    paths = [s["imagePath"] if os.path.isabs(s["imagePath"])
             else os.path.join(base, s["imagePath"]) for s in todo]
    embeddings = encoders.extract_embeddings(args.encoder, paths)
    by_id = {s["id"]: emb for s, emb in zip(todo, embeddings)}
    samples = [{**s, "embedding": by_id.get(s["id"], s.get("embedding"))}
               for s in samples]
    os.makedirs(args.workdir, exist_ok=True)
    ds.save_dataset({"samples": samples, "pairs": data["pairs"]},
                    os.path.join(args.workdir, "dataset-embedded.json"))
    with open(os.path.join(args.workdir, "embeddings.json"), "w",
              encoding="utf-8") as f:
        json.dump({"encoderId": args.encoder,
                   "encoderManifest": encoders.get_manifest(args.encoder),
                   "items": [{"id": s["id"], "embedding": by_id[s["id"]]}
                             for s in todo]}, f)
    return {"embedded": len(todo), "encoder": args.encoder}


def cmd_distill(args) -> dict:
    """teacher 점수 확보 단계. 키/점수 없으면 skip — 가짜 점수 생성 금지.

    실제 VLM teacher 호출은 사진 전송 동의 정책이 걸려 있어 여기서 자동
    실행하지 않는다. 동의·정책이 확정된 뒤 별도 구현으로 teacher-scores
    파일을 만들어 --teacher-scores로 넘기는 것이 현재 경로다.
    """
    keys = {k: bool(os.environ.get(k)) for k in TEACHER_KEY_NAMES}
    if args.teacher_scores and os.path.exists(args.teacher_scores):
        with open(args.teacher_scores, encoding="utf-8") as f:
            scores = json.load(f)
        if not isinstance(scores, dict) or not scores:
            raise SystemExit("teacher-scores 형식 오류: {sampleId: score} 필요")
        os.makedirs(args.workdir, exist_ok=True)
        with open(os.path.join(args.workdir, "teacher-scores.json"), "w",
                  encoding="utf-8") as f:
            json.dump(scores, f)
        return {"teacherScores": len(scores), "source": args.teacher_scores}
    reason = ("teacher 키 없음" if not any(keys.values())
              else "키는 있으나 teacher-scores 없음 (VLM 호출은 동의 정책 확정 후 별도 구현)")
    return {"_status": "skipped", "reason": reason,
            "teacherKeysPresent": keys}


def _train_arch(args, arch: str) -> dict:
    data = load_data(args)
    samples, pairs, subset = train_subset(data)
    if any(not s.get("embedding") for s in samples):
        raise SystemExit("embedding 없는 샘플 존재 — 먼저 embed 실행")
    out = artifact_dir(args, arch)
    if arch == "mlp" and args.mlp_kind == "multitask":
        return _train_multitask(args, samples, pairs, subset, out)
    evaluation = _train.run({"samples": samples, "pairs": pairs}, arch,
                            args.embedding_only, out)
    return {"arch": arch, "subset": subset, "samples": len(samples),
            "pairs": len(pairs), "evaluation": evaluation, "artifact": out}


def _train_multitask(args, samples, pairs, subset, out) -> dict:
    teacher_scores = None
    teacher_path = os.path.join(args.workdir, "teacher-scores.json")
    if os.path.exists(teacher_path):
        with open(teacher_path, encoding="utf-8") as f:
            teacher_scores = json.load(f)
    inputs = multitask.prepare_inputs(samples, pairs, args.embedding_only,
                                      teacher_scores)
    head, info = multitask.train_multitask(
        inputs["X"], inputs["pairs"], tier_idx=inputs["tierIdx"],
        local_targets=inputs["localTargets"], local_mask=inputs["localMask"],
        teacher_z=inputs["teacherZ"], epochs=args.epochs)
    z = head.predict_z(inputs["X"])
    calibration = _train.fit_calibration(
        [(float(zi), s["aestheticTier"]) for zi, s in zip(z, samples)])
    index = {s["id"]: i for i, s in enumerate(samples)}
    acc = _train.pairwise_accuracy(
        [(float(z[index[p["aId"]]]), float(z[index[p["bId"]]]), p["label"])
         for p in pairs if p["aId"] in index and p["bId"] in index])
    evaluation = {"pairwiseAccuracyTrain": acc, "sampleCount": len(samples),
                  "pairCount": len(pairs), "multitask": info,
                  "note": "train 지표 — 독립 검증 아님"}
    manifest = {
        "modelVersion": "neujoh-learned-1.0.0-multitask-mlp",
        "encoderId": args.encoder, "encoderRevision": "UNKNOWN",
        "encoderChecksum": "UNKNOWN",
        "featureSchemaVersion": "learned-features-1.0.0",
        "preprocessingVersion": "learned-preprocess-1.0.0",
        "headArchitecture": "multitask-mlp-128-64",
        "embeddingOnly": args.embedding_only,
        "datasetVersion": "local-dataset",
        "calibrationVersion": calibration["version"],
        "evaluation": evaluation, "status": "MODEL_TRAINED",
    }
    write_artifact(out, manifest, head.to_dict(), calibration, evaluation,
                   inputs["mean"], inputs["std"])
    return {"arch": "mlp", "mlpKind": "multitask", "subset": subset,
            "samples": len(samples), "pairs": len(pairs),
            "distillation": info["distillation"],
            "evaluation": evaluation, "artifact": out}


def cmd_benchmark(args) -> dict:
    data = load_data(args)
    # 평가 split: test > validation > 전체(train 지표임을 명시)
    eval_split = next((sp for sp in ("test", "validation")
                       if any(s.get("split") == sp for s in data["samples"])),
                      None)
    if eval_split:
        samples = [s for s in data["samples"] if s.get("split") == eval_split]
        pairs = ds.pairs_for_split(data["pairs"], data["samples"], eval_split)
    else:
        samples, pairs = data["samples"], data["pairs"]
    results = {}
    for arch in ("prototype", "linear", "mlp"):
        artifact = artifact_dir(args, arch)
        if not os.path.exists(os.path.join(artifact, "head.json")):
            results[arch] = {"status": "missing-artifact"}
            continue
        start = time.perf_counter()
        scores = score_with_artifact(artifact, samples)
        elapsed = time.perf_counter() - start
        metrics = ev.score_metrics(samples, pairs, scores)
        metrics["scoreMsPerSample"] = (elapsed * 1000 / len(scores)
                                       if scores else None)
        results[arch] = {"status": "ok", "metrics": metrics}
    report = {"evalSplit": eval_split or "all(train 지표 — 독립 검증 아님)",
              "sampleCount": len(samples), "pairCount": len(pairs),
              "results": results,
              "note": "합성/소표본 수치는 품질 검증이 아니다"}
    if args.ablation:
        report["ablation"] = _run_ablation(args, data, samples, pairs)
    os.makedirs(args.workdir, exist_ok=True)
    with open(os.path.join(args.workdir, "benchmark.json"), "w",
              encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    return {"evalSplit": report["evalSplit"],
            "pairwiseAccuracy": {
                a: (r.get("metrics") or {}).get("pairwiseAccuracy")
                for a, r in results.items()}}


def _run_ablation(args, data, eval_samples, eval_pairs) -> dict:
    train_samples, train_pairs, _ = train_subset(data)
    configs = [
        {"name": "linear-fusion", "arch": "linear", "embeddingOnly": False},
        {"name": "linear-emb-only", "arch": "linear", "embeddingOnly": True},
        {"name": "mlp-fusion", "arch": "mlp", "embeddingOnly": False},
        {"name": "mlp-emb-only", "arch": "mlp", "embeddingOnly": True},
        {"name": "prototype", "arch": "prototype", "embeddingOnly": True},
    ]

    def run_fn(config):
        with tempfile.TemporaryDirectory() as tmp:
            _train.run({"samples": train_samples, "pairs": train_pairs},
                       config["arch"], config["embeddingOnly"], tmp)
            scores = score_with_artifact(tmp, eval_samples)
            return ev.score_metrics(eval_samples, eval_pairs, scores)

    result = ev.ablation_frame(configs, run_fn)
    result["table"] = ev.format_ablation_table(result)
    return result


def cmd_calibrate(args) -> dict:
    data = load_data(args)
    artifact = artifact_dir(args, args.arch)
    if not os.path.exists(os.path.join(artifact, "head.json")):
        raise SystemExit(f"artifact 없음: {artifact} — 먼저 train-{args.arch}")
    calib_samples = [s for s in data["samples"]
                     if s.get("split") == "calibration"]
    subset = "calibration-split"
    if len(calib_samples) < 8:
        calib_samples, subset = data["samples"], "all(분리된 calibration set 부족)"
    # z 복원: 기존 calibration을 역적용하지 않고 score를 logit으로 되돌린다
    import numpy as np
    scores = score_with_artifact(artifact, calib_samples)
    with open(os.path.join(artifact, "calibration.json"),
              encoding="utf-8") as f:
        old = json.load(f)
    center, temp = old.get("center", 0), old.get("temperature", 1) or 1
    rows = []
    for s in calib_samples:
        if s["id"] not in scores:
            continue
        p = min(max(scores[s["id"]] / 100.0, 1e-6), 1 - 1e-6)
        z = center + temp * float(np.log(p / (1 - p)))
        rows.append((z, s.get("aestheticTier")))
    calibration = _train.fit_calibration(rows)
    with open(os.path.join(artifact, "calibration.json"), "w",
              encoding="utf-8") as f:
        json.dump(calibration, f, ensure_ascii=False)
    # checksum 갱신 (calibration이 바뀌었으므로)
    digest = hashlib.sha256()
    for name in ARTIFACT_FILES:
        with open(os.path.join(artifact, name), "rb") as f:
            digest.update(f.read())
    with open(os.path.join(artifact, "checksum.txt"), "w") as f:
        f.write(digest.hexdigest())
    return {"arch": args.arch, "subset": subset, "samples": len(rows),
            "calibration": calibration}


def cmd_export(args) -> dict:
    artifact = artifact_dir(args, args.arch)
    if not os.path.exists(os.path.join(artifact, "manifest.json")):
        raise SystemExit(f"artifact 없음: {artifact}")
    dest = args.out or os.path.join(args.workdir, "export", args.arch)
    os.makedirs(dest, exist_ok=True)
    for name in ARTIFACT_FILES + ["checksum.txt"]:
        shutil.copyfile(os.path.join(artifact, name),
                        os.path.join(dest, name))
    with open(os.path.join(dest, "encoder-manifest.json"), "w",
              encoding="utf-8") as f:
        json.dump(encoders.get_manifest(args.encoder), f,
                  ensure_ascii=False, indent=2)
    verify = verify_artifact(dest)
    if not verify["ok"]:
        raise SystemExit(f"export 검증 실패: {verify}")
    return {"exportedTo": dest, "arch": args.arch, "verify": verify}


def verify_artifact(artifact: str) -> dict:
    problems = []
    for name in ARTIFACT_FILES + ["checksum.txt"]:
        if not os.path.exists(os.path.join(artifact, name)):
            problems.append(f"누락: {name}")
    if problems:
        return {"ok": False, "problems": problems}
    digest = hashlib.sha256()
    for name in ARTIFACT_FILES:
        with open(os.path.join(artifact, name), "rb") as f:
            digest.update(f.read())
    with open(os.path.join(artifact, "checksum.txt")) as f:
        recorded = f.read().strip()
    if digest.hexdigest() != recorded:
        problems.append("checksum 불일치")
    with open(os.path.join(artifact, "head.json"), encoding="utf-8") as f:
        head = json.load(f)
    with open(os.path.join(artifact, "feature-schema.json"),
              encoding="utf-8") as f:
        schema = json.load(f)
    if head.get("kind") == "linear" and \
            len(head.get("weights", [])) != schema.get("fusionDim"):
        problems.append("linear weights dim != fusionDim")
    if head.get("kind") == "multitask-mlp" and \
            head.get("inputDim") != schema.get("fusionDim"):
        problems.append("multitask inputDim != fusionDim")
    return {"ok": not problems, "problems": problems,
            "headKind": head.get("kind"), "checksum": recorded[:16] + "…"}


def cmd_verify(args) -> dict:
    artifact = args.artifact or artifact_dir(args, args.arch)
    result = verify_artifact(artifact)
    if not result["ok"]:
        raise SystemExit(f"verify 실패: {result}")
    return {"artifact": artifact, **result}


# ------------------------------------------------------------------- smoke

def cmd_smoke(args) -> dict:
    """합성 데이터 end-to-end 기능 테스트 (품질 검증 아님)."""
    import numpy as np
    from PIL import Image

    workdir = args.workdir
    os.makedirs(workdir, exist_ok=True)
    rng = np.random.default_rng(11)

    # 1) 합성 이미지로 hash/중복/누수 클러스터 검증
    img_dir = os.path.join(workdir, "synthetic-images")
    os.makedirs(img_dir, exist_ok=True)
    paths = []
    for i in range(3):
        arr = (rng.random((64, 64, 3)) * 255).astype("uint8")
        p = os.path.join(img_dir, f"img{i}.png")
        Image.fromarray(arr).save(p)
        paths.append(p)
    dup_path = os.path.join(img_dir, "img0-copy.jpg")  # 재압축 변형
    Image.open(paths[0]).save(dup_path, quality=70)
    assert ds.sha256_file(paths[0]) != ds.sha256_file(dup_path)
    assert ds.hamming_hex(ds.dhash(paths[0]), ds.dhash(dup_path)) <= 6, \
        "재압축 변형이 near-dup으로 잡히지 않음"
    assert ds.hamming_hex(ds.dhash(paths[0]), ds.dhash(paths[1])) > 6

    # 2) 합성 dataset (train.synthetic 재사용 + localFeatures/권한 필드)
    data = _train.synthetic()
    for s in data["samples"]:
        s["localFeatures"] = {k: float(rng.normal(0.5, 0.1))
                              for k in _train.LOCAL_KEYS}
        s["license"] = "synthetic-smoke"
        s["consent"] = "synthetic-smoke"
    # near-dup 쌍을 서로 다른 subjectGroup으로 넣어 클러스터 병합 확인
    data["samples"][0]["imagePath"] = paths[0]
    data["samples"][2]["imagePath"] = dup_path
    assert data["samples"][0]["subjectGroupId"] != \
        data["samples"][2]["subjectGroupId"]
    data_path = os.path.join(workdir, "dataset.json")
    ds.save_dataset(data, data_path)

    # CSV/JSONL roundtrip
    for ext in ("jsonl", "csv"):
        rt = os.path.join(workdir, f"roundtrip.{ext}")
        ds.save_dataset(data, rt)
        loaded = ds.load_dataset(rt)
        assert len(loaded["samples"]) == len(data["samples"]), ext
        assert len(loaded["pairs"]) == len(data["pairs"]), ext
        assert len(loaded["samples"][0]["embedding"]) == 512, ext

    # 3) 파이프라인 단계 실행 (distill: 키/점수 없이 skip -> teacher 주입)
    sub = argparse.Namespace(**vars(args))
    sub.data = data_path
    sub.teacher_scores = None
    state = State(workdir)
    results = {}
    results["env-check"] = run_step(state, "env-check", sub,
                                    lambda: cmd_env_check(sub))
    results["validate"] = run_step(state, "validate", sub,
                                   lambda: cmd_validate(sub))
    results["split"] = run_step(state, "split", sub, lambda: cmd_split(sub))
    split_data = ds.load_dataset(os.path.join(workdir, "dataset-split.json"))
    ds.assert_no_leakage(split_data["samples"])
    s0 = next(s for s in split_data["samples"] if s["id"] == "s0")
    s2 = next(s for s in split_data["samples"] if s["id"] == "s2")
    assert s0["split"] == s2["split"], "near-dup이 다른 split으로 갈라짐 (누수)"
    results["embed"] = run_step(state, "embed", sub, lambda: cmd_embed(sub))

    # distill skip: teacher 키를 환경에서 제거한 상태로 확인
    saved = {k: os.environ.pop(k, None) for k in TEACHER_KEY_NAMES}
    try:
        results["distill-skip"] = run_step(
            state, "distill", sub, lambda: cmd_distill(sub))
    finally:
        for k, v in saved.items():
            if v is not None:
                os.environ[k] = v
    assert state.data["steps"]["distill"]["status"] == "skipped"

    teacher = {s["id"]: (2.0 if s["aestheticTier"] == "high" else -1.0)
               for s in data["samples"]}
    teacher_path = os.path.join(workdir, "teacher-input.json")
    with open(teacher_path, "w", encoding="utf-8") as f:
        json.dump(teacher, f)
    sub.teacher_scores = teacher_path
    results["distill"] = run_step(state, "distill", sub,
                                  lambda: cmd_distill(sub))

    for arch in ("prototype", "linear"):
        results[f"train-{arch}"] = run_step(
            state, f"train-{arch}", sub,
            lambda a=arch: _train_arch(sub, a))
    sub.mlp_kind = "multitask"
    results["train-mlp"] = run_step(state, "train-mlp", sub,
                                    lambda: _train_arch(sub, "mlp"))
    assert results["train-mlp"]["distillation"] is True
    results["benchmark"] = run_step(state, "benchmark", sub,
                                    lambda: cmd_benchmark(sub))
    results["calibrate"] = run_step(state, "calibrate", sub,
                                    lambda: cmd_calibrate(sub))
    results["export"] = run_step(state, "export", sub,
                                 lambda: cmd_export(sub))
    sub.artifact = results["export"]["exportedTo"]
    results["verify"] = run_step(state, "verify", sub,
                                 lambda: cmd_verify(sub))

    # resume: 같은 입력(fingerprint) 재실행 시 건너뛰는지
    # (teacher_scores가 바뀐 validate는 fingerprint가 달라 재실행되는 게 맞다)
    calls = []
    again = run_step(state, "verify", sub,
                     lambda: calls.append(1) or cmd_verify(sub))
    assert again == results["verify"] and not calls, "resume skip 실패"

    # evaluate 지표 sanity
    assert ev.spearman([1, 2, 3, 4], [10, 20, 30, 40]) == 1.0
    assert ev.kendall_tau_b([1, 2, 3], [3, 2, 1]) == -1.0
    assert ev.anchor_mae([(90, "high"), (50, "high")])["intervalMae"] == 17.5
    assert ev.repeat_sd({"a": [80, 82, 84]})["meanSd"] == 2.0

    # multitask 순수 python forward == numpy forward
    with open(os.path.join(artifact_dir(sub, "mlp"), "head.json"),
              encoding="utf-8") as f:
        head_dict = json.load(f)
    assert head_dict["hidden"] == [128, 64]
    x = [0.01] * _train.FUSION_DIM
    pure = multitask.predict_one_pure(head_dict, x)
    numpy_z = float(multitask.MultiTaskHead.from_dict(head_dict)
                    .predict_z(np.array(x))[0])
    assert abs(pure - numpy_z) < 1e-6, (pure, numpy_z)

    summary = {
        "smoke": "OK (합성 기능 테스트 — 품질 검증 아님)",
        "workdir": workdir,
        "steps": {**{k: state.data["steps"].get(k, {}).get("status")
                     for k in results if k != "distill-skip"},
                  "distill-skip": "skipped(키 없음 확인 후 teacher 주입)"},
        "benchmarkPairwise": results["benchmark"]["pairwiseAccuracy"],
        "evalSplit": results["benchmark"]["evalSplit"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return summary


def cmd_all(args) -> dict:
    state = State(args.workdir)
    steps = [
        ("env-check", lambda: cmd_env_check(args)),
        ("download", lambda: cmd_download(args)),
        ("validate", lambda: cmd_validate(args)),
        ("split", lambda: cmd_split(args)),
        ("embed", lambda: cmd_embed(args)),
        ("distill", lambda: cmd_distill(args)),
        ("train-prototype", lambda: _train_arch(args, "prototype")),
        ("train-linear", lambda: _train_arch(args, "linear")),
        ("train-mlp", lambda: _train_arch(args, "mlp")),
        ("benchmark", lambda: cmd_benchmark(args)),
        ("calibrate", lambda: cmd_calibrate(args)),
        ("export", lambda: cmd_export(args)),
        ("verify", lambda: cmd_verify(args)),
    ]
    out = {}
    for name, fn in steps:
        out[name] = run_step(state, name, args, fn)
    return {"steps": {k: state.data["steps"][k]["status"] for k, _ in steps}}


# --------------------------------------------------------------------- CLI

def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--workdir", default="training/data/run")
    common.add_argument("--data", help="dataset.json/.jsonl/.csv")
    common.add_argument("--encoder", default="clip-vit-b-32",
                        choices=encoders.list_encoders())
    common.add_argument("--force", action="store_true",
                        help="resume 기록 무시하고 재실행")
    common.add_argument("--embedding-only", action="store_true")
    common.add_argument("--arch", default="linear",
                        choices=["prototype", "linear", "mlp"])
    common.add_argument("--mlp-kind", default="legacy",
                        choices=["legacy", "multitask"],
                        help="legacy=train.py 64-16, multitask=128-64+aux")
    common.add_argument("--epochs", type=int, default=200)
    common.add_argument("--expected-dim", type=int, default=512)
    common.add_argument("--teacher-scores",
                        help="{sampleId: score} JSON (distill teacher)")
    common.add_argument("--allow-download", action="store_true")
    common.add_argument("--ablation", action="store_true")
    common.add_argument("--out", help="export 목적지")
    common.add_argument("--artifact", help="verify 대상 artifact 경로")
    common.add_argument("--train-ratio", type=float, default=0.7)
    common.add_argument("--validation-ratio", type=float, default=0.1)
    common.add_argument("--calibration-ratio", type=float, default=0.1)
    common.add_argument("--test-ratio", type=float, default=0.1)
    common.add_argument("--seed", type=int, default=42)

    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command", required=True)
    commands = {
        "env-check": cmd_env_check, "download": cmd_download,
        "validate": cmd_validate, "split": cmd_split, "embed": cmd_embed,
        "distill": cmd_distill,
        "train-prototype": lambda a: _train_arch(a, "prototype"),
        "train-linear": lambda a: _train_arch(a, "linear"),
        "train-mlp": lambda a: _train_arch(a, "mlp"),
        "benchmark": cmd_benchmark, "calibrate": cmd_calibrate,
        "export": cmd_export, "verify": cmd_verify,
        "smoke": cmd_smoke, "all": cmd_all,
    }
    for name, fn in commands.items():
        p = sub.add_parser(name, parents=[common])
        p.set_defaults(func=fn)
    return ap


def main() -> int:
    args = build_parser().parse_args()
    if args.command == "smoke" and args.workdir == "training/data/run":
        args.workdir = tempfile.mkdtemp(prefix="neujoh-training-smoke-")
    if args.command in ("smoke", "all"):
        args.func(args)
        return 0
    state = State(args.workdir)
    run_step(state, args.command, args, lambda: args.func(args))
    return 0


if __name__ == "__main__":
    sys.exit(main())
