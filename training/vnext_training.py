"""Scoring VNext 학습/캘리브레이션 (Part D/E, CPU-only, numpy만 사용).

clip_pipeline의 split/head/calibration/semantic primitive를 재사용한다
(중복 구현 금지). 이 모듈이 추가하는 것:

1. Semantic Bank runtime 로딩 검증: artifact schema/prompt version/
   encoder·text revision/dim/prototype unit-norm/direction 정합/
   SHA-256 checksum을 fail-closed로 검증한 뒤 dot product 행렬을 만든다.
2. Lightweight multi-task head: linear(ridge 후보 선택) / MLP(shared
   trunk) 후보. subjectGroup 4-split(train/val/calibration/test)을
   그대로 쓰고, 결측 task label은 mask한다. label 부족 task는 지어내지
   않고 NOT_TRAINED로 표시한다.
3. Calibration pipeline: logistic/piecewise/isotonic 후보를 calibration
   split anchor만으로 fit하고, calibration 내부 subjectGroup fit/select
   분리로 후보를 고른 뒤 전체 calibration anchor로 refit한다.
   test anchor는 fit/select에 절대 쓰지 않는다.
4. Ablation A-E harness: A prototype / B linear / C MLP /
   D linear+semantic / E multi-task(+semantic). A-D는 기존
   run_ablation(F0-F3)을 재사용한다. 실데이터가 없거나 합성 데이터면
   품질 판정은 NOT_VERIFIED로 기록한다 (합성 수치로 실성능 주장 금지).

명령:
  smoke         합성 데이터 end-to-end smoke (실성능 NOT_VERIFIED)
  semantic-bank [--generate | --text-embeddings F] --out F
  multitask     --data dataset.json --embeddings embeddings.json
                [--semantic-bank F] [--kind linear|mlp] --out F
  calibrate     --data dataset.json --scores scores.json --out F
                (scores.json: {sampleId: rawScore})
  ablation      [--data dataset.json --embeddings embeddings.json
                [--semantic-bank F]] [--out F]
                데이터가 없으면 A-E 전부 NOT_VERIFIED 보고서를 쓴다.

dataset sample의 task label 형식:
  "taskLabels": {"overall_impression": 72.0, "color_harmony": null, ...}
  (0..100, null/누락 = 결측 mask)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import clip_pipeline as cp  # noqa: E402
from clip_pipeline import (  # noqa: E402
    ArtifactError, DatasetIntegrityError, InsufficientDataError, PipelineError,
    _fail, atomic_write_json, build_semantic_bank, canonical_sha256,
    fit_logistic_calibration, generate_text_embeddings, l2, load_dataset,
    load_embeddings_file, load_text_embeddings, partition_anchors,
    partition_pairs, run_ablation, semantic_bank_checksum, semantic_features,
    semantic_normalization, semantic_prompts, set_encoder, split_groups,
    split_report, to_jsonable, validate_dataset)
from encoder_contract import get_encoder  # noqa: E402

REGISTRY_VERSION = "scoring-vnext-1.1.0"
MULTITASK_SCHEMA_VERSION = "multitask-head-v1"
CALIBRATION_SCHEMA_VERSION = "calibration-pipeline-v1"
ABLATION_AE_VERSION = "ablation-ae-v1"
MIN_TASK_TRAIN_LABELS = 8
MIN_CALIBRATION_ANCHORS_PIPELINE = 10

# server/src/shared/scoringVNext.ts METRIC_REGISTRY 중
# semantic_embedding/learned_head source metric (읽기 전용 미러).
# geometry/image_statistics metric은 정량 측정이라 학습 head 대상이 아니다.
DEFAULT_TASKS = [
    "feature_definition", "hair_face_harmony", "hair_silhouette",
    "hair_texture_grooming", "color_harmony", "makeup_grooming",
    "aesthetic_coherence", "visual_signature", "overall_impression",
]


# ---------- 1. Semantic Bank runtime 로딩 검증 ----------
def verify_semantic_bank(bank, expected_encoder_id=None, require_computed=True):
    """bank artifact 검증. 실패는 오류코드 예외 (fail-closed).

    검증: schema/prompt version, 개념 10종 이름·순서·prompt ensemble이
    현재 SEMANTIC_FEATURES와 일치, encoder/text revision이 계약과 일치,
    dim, prototype/direction finite·unit-norm, direction이
    l2(pos-neg)와 정합, canonical SHA-256 checksum."""
    if not isinstance(bank, dict):
        _fail(ArtifactError, "SEMANTIC_BANK_SCHEMA_INVALID", "semantic bank는 object 필수")
    if bank.get("schemaVersion") != cp.SEMANTIC_BANK_VERSION:
        _fail(ArtifactError, "SEMANTIC_BANK_SCHEMA_INVALID",
              f"schemaVersion은 {cp.SEMANTIC_BANK_VERSION} 필수: {bank.get('schemaVersion')!r}")
    if bank.get("promptVersion") != cp.SEMANTIC_PROMPT_VERSION:
        _fail(ArtifactError, "SEMANTIC_BANK_PROMPT_VERSION_MISMATCH",
              f"promptVersion 불일치: {bank.get('promptVersion')!r} != "
              f"{cp.SEMANTIC_PROMPT_VERSION} (bank 재생성 필요)")
    enc = bank.get("encoder") or {}
    encoder_id = expected_encoder_id or enc.get("encoderId")
    try:
        contract = get_encoder(encoder_id)
    except (ValueError, TypeError):
        _fail(ArtifactError, "SEMANTIC_BANK_ENCODER_UNKNOWN",
              f"알 수 없는 encoderId: {encoder_id!r}")
    for field, want in (("encoderId", contract["encoderId"]),
                        ("modelId", contract["modelId"]),
                        ("encoderRevision", contract["revision"]),
                        ("onnxRevision", contract["onnxRevision"]),
                        ("textRevision", contract["onnxRevision"])):
        if enc.get(field) != want:
            _fail(ArtifactError, "SEMANTIC_BANK_ENCODER_MISMATCH",
                  f"encoder.{field} 불일치: {enc.get(field)!r} != {want!r} "
                  "(다른 encoder로 만든 bank를 섞지 않는다)")
    dim = contract["embeddingDim"]
    if bank.get("embeddingDim") != dim:
        _fail(ArtifactError, "SEMANTIC_BANK_DIM_MISMATCH",
              f"embeddingDim 불일치: {bank.get('embeddingDim')!r} != {dim}")
    feats = bank.get("features")
    if not isinstance(feats, list) or len(feats) != len(cp.SEMANTIC_FEATURES):
        _fail(ArtifactError, "SEMANTIC_BANK_SCHEMA_INVALID",
              f"개념은 {len(cp.SEMANTIC_FEATURES)}종 필수: "
              f"{len(feats) if isinstance(feats, list) else feats!r}")
    for feat, spec in zip(feats, cp.SEMANTIC_FEATURES):
        if feat.get("name") != spec["name"] \
                or feat.get("positivePrompts") != spec["positive"] \
                or feat.get("negativePrompts") != spec["negative"]:
            _fail(ArtifactError, "SEMANTIC_BANK_PROMPT_MISMATCH",
                  f"개념/prompt ensemble 불일치: {feat.get('name')!r} "
                  f"(기대 {spec['name']}, promptVersion {cp.SEMANTIC_PROMPT_VERSION})")
    status = bank.get("status")
    if status not in ("COMPUTED", "NOT_COMPUTED"):
        _fail(ArtifactError, "SEMANTIC_BANK_SCHEMA_INVALID", f"status 오류: {status!r}")
    if require_computed and status != "COMPUTED":
        _fail(PipelineError, "SEMANTIC_BANK_NOT_COMPUTED",
              "semantic bank가 사전계산되지 않음 (text embedding으로 생성 필요)")
    if status == "COMPUTED":
        for feat in feats:
            vecs = {}
            for key in ("positivePrototype", "negativePrototype", "direction"):
                arr = np.asarray(feat.get(key), dtype=np.float64).reshape(-1) \
                    if feat.get(key) is not None else np.array([])
                if arr.shape != (dim,) or not np.all(np.isfinite(arr)):
                    _fail(ArtifactError, "SEMANTIC_BANK_PROTOTYPE_INVALID",
                          f"{feat['name']}.{key}는 {dim}d finite 벡터 필수")
                norm = float(np.linalg.norm(arr))
                if not (0.999 <= norm <= 1.001):
                    _fail(ArtifactError, "SEMANTIC_BANK_PROTOTYPE_INVALID",
                          f"{feat['name']}.{key} unit-norm 아님: norm={norm:.6f}")
                vecs[key] = arr / norm
            want_dir = l2(vecs["positivePrototype"] - vecs["negativePrototype"])
            if float(want_dir @ vecs["direction"]) < 0.999:
                _fail(ArtifactError, "SEMANTIC_BANK_DIRECTION_MISMATCH",
                      f"{feat['name']}.direction이 l2(pos-neg)와 불일치")
    checksum = bank.get("checksum") or {}
    if checksum.get("algorithm") != "SHA-256" or not checksum.get("value"):
        _fail(ArtifactError, "SEMANTIC_BANK_CHECKSUM_INVALID",
              "checksum algorithm/value 필수")
    actual = semantic_bank_checksum(bank)
    if actual != checksum["value"]:
        _fail(ArtifactError, "SEMANTIC_BANK_CHECKSUM_MISMATCH",
              f"canonical checksum 불일치: {actual} != {checksum['value']}")
    return {"status": "OK", "schemaVersion": bank["schemaVersion"],
            "promptVersion": bank["promptVersion"], "encoderId": encoder_id,
            "embeddingDim": dim, "concepts": [f["name"] for f in feats],
            "bankStatus": status, "checksum": checksum["value"]}


class SemanticBankRuntime:
    """검증된 bank의 dot product 행렬. 생성 시 1회 검증하고,
    features()는 행렬 내적만 한다 (runtime 경로)."""

    def __init__(self, bank, expected_encoder_id=None):
        self.verification = verify_semantic_bank(bank, expected_encoder_id)
        self.bank = bank
        self.names = [f["name"] for f in bank["features"]]
        self.dim = bank["embeddingDim"]
        self.pos = np.stack([l2(f["positivePrototype"]) for f in bank["features"]])
        self.neg = np.stack([l2(f["negativePrototype"]) for f in bank["features"]])
        self.direction = np.stack([l2(f["direction"]) for f in bank["features"]])

    def features(self, embedding):
        """cos(e,pos)-cos(e,neg) 벡터 (개념 10종 순서). 0~100 변환 없음."""
        e = np.asarray(embedding, dtype=np.float64).reshape(-1)
        if e.shape != (self.dim,) or not np.all(np.isfinite(e)) \
                or np.linalg.norm(e) == 0:
            _fail(DatasetIntegrityError, "EMBEDDING_DIM_MISMATCH",
                  f"semantic 입력은 {self.dim}d finite non-zero 필수: shape={e.shape}")
        e = e / np.linalg.norm(e)
        return self.pos @ e - self.neg @ e

    def features_by_name(self, embedding):
        return dict(zip(self.names, (float(v) for v in self.features(embedding))))


def load_semantic_bank(path, expected_encoder_id=None):
    raw = cp._read_json_file(path, not_found_code="SEMANTIC_BANK_NOT_FOUND",
                             invalid_code="SEMANTIC_BANK_INVALID_JSON",
                             what="semantic bank")
    return SemanticBankRuntime(raw, expected_encoder_id)


# ---------- 2. Lightweight multi-task head ----------
def _task_labels(samples, tasks):
    """{sampleId: {task: float|None}} + 검증. 범위 밖 label은 오류."""
    out = {}
    for s in samples:
        raw = s.get("taskLabels") or {}
        if not isinstance(raw, dict):
            _fail(DatasetIntegrityError, "TASK_LABELS_INVALID",
                  f"{s['id']}: taskLabels는 object 필수")
        row = {}
        for task in tasks:
            v = raw.get(task)
            if v is None:
                row[task] = None
            elif isinstance(v, (int, float)) and not isinstance(v, bool) \
                    and math.isfinite(float(v)) and 0 <= float(v) <= 100:
                row[task] = float(v)
            else:
                _fail(DatasetIntegrityError, "TASK_LABEL_INVALID",
                      f"{s['id']}.{task}: label은 0..100 숫자 또는 null: {v!r}")
        out[s["id"]] = row
    return out


def _split_samples(samples, sp):
    return {name: [s for s in samples if s["subjectGroupId"] in sp[name]]
            for name in cp.SPLIT_NAMES}


def _mae_rmse(pred, ys):
    if not len(ys):
        return {"n": 0, "mae": None, "rmse": None}
    err = np.asarray(pred, float) - np.asarray(ys, float)
    return {"n": int(len(ys)), "mae": float(np.mean(np.abs(err))),
            "rmse": float(np.sqrt(np.mean(err ** 2)))}


def train_multitask_head(samples, features, sp, tasks=None, kind="linear",
                         epochs=300, seed=42, hidden=32,
                         min_train_labels=MIN_TASK_TRAIN_LABELS):
    """multi-task head 학습. features: {sampleId: vector}.

    train split label만 학습, val은 후보/early-stop 선택, calibration/test
    label은 학습에 쓰지 않는다 (test는 평가 보고만). label 부족 task는
    NOT_TRAINED로 남기고 예측은 None이다."""
    tasks = list(tasks or DEFAULT_TASKS)
    if kind not in ("linear", "mlp"):
        _fail(PipelineError, "HEAD_KIND_UNSUPPORTED",
              f"multi-task head는 linear|mlp: {kind!r}")
    if not tasks or len(set(tasks)) != len(tasks):
        _fail(PipelineError, "TASK_LIST_INVALID", f"tasks 중복/빈 목록: {tasks}")
    labels = _task_labels(samples, tasks)
    by_split = _split_samples(samples, sp)
    for s in samples:
        if s["id"] not in features:
            _fail(DatasetIntegrityError, "EMBEDDING_MISSING",
                  f"feature 없음: {s['id']}", {"sampleId": s["id"]})
    dim = int(np.asarray(features[samples[0]["id"]]).reshape(-1).shape[0])
    X = {s["id"]: np.asarray(features[s["id"]], dtype=np.float64).reshape(-1)
         for s in samples}
    for sid, v in X.items():
        if v.shape != (dim,) or not np.all(np.isfinite(v)):
            _fail(DatasetIntegrityError, "EMBEDDING_DIM_MISMATCH",
                  f"{sid}: feature dim/finite 오류 (기대 {dim})")
    train_ids = [s["id"] for s in by_split["train"]]
    if not train_ids:
        _fail(InsufficientDataError, "INSUFFICIENT_TRAIN_SAMPLES",
              "multi-task 학습에는 train split sample 필요")
    # 입력 표준화 통계는 train split만 (leakage 방지)
    Xtr = np.stack([X[i] for i in train_ids])
    mean, std = Xtr.mean(axis=0), np.maximum(Xtr.std(axis=0), 1e-6)

    def Z(ids):
        return (np.stack([X[i] for i in ids]) - mean) / std if ids \
            else np.zeros((0, dim))

    label_counts = {name: {t: sum(1 for s in by_split[name]
                                   if labels[s["id"]][t] is not None)
                           for t in tasks} for name in cp.SPLIT_NAMES}
    trained = [t for t in tasks
               if label_counts["train"][t] >= min_train_labels]
    untrained = {t: {"status": "NOT_TRAINED",
                     "reason": "INSUFFICIENT_TASK_LABELS",
                     "trainLabels": label_counts["train"][t],
                     "required": min_train_labels}
                 for t in tasks if t not in trained}
    if not trained:
        _fail(InsufficientDataError, "INSUFFICIENT_TASK_LABELS",
              f"학습 가능한 task 없음 (train label >= {min_train_labels} 필요): "
              f"{label_counts['train']}",
              {"labelCounts": label_counts, "required": min_train_labels})

    def rows(split, task):
        ids = [s["id"] for s in by_split[split] if labels[s["id"]][task] is not None]
        return ids, np.array([labels[i][task] for i in ids], float)

    head = {"schemaVersion": MULTITASK_SCHEMA_VERSION, "kind": kind,
            "inputDim": dim, "tasks": tasks, "trainedTasks": trained,
            "untrainedTasks": untrained,
            "inputNormalization": {"mean": mean.tolist(), "std": std.tolist(),
                                   "estimatedOn": "train split only"},
            "labelScale": "0..100", "seed": seed}
    if kind == "linear":
        # ridge 후보를 val MAE로 선택 (val label 없으면 중간 후보 고정)
        weights, biases, chosen = {}, {}, {}
        for task in trained:
            ids, ys = rows("train", task)
            A = np.column_stack([Z(ids), np.ones(len(ids))])
            vids, vys = rows("val", task)
            best = None
            for lam in (0.1, 1.0, 10.0, 100.0):
                reg = lam * np.eye(dim + 1); reg[-1, -1] = 0.0  # bias 무벌점
                coef = np.linalg.solve(A.T @ A + reg, A.T @ ys)
                if len(vids):
                    mae = float(np.mean(np.abs(
                        np.column_stack([Z(vids), np.ones(len(vids))]) @ coef - vys)))
                else:
                    mae = 0.0 if lam == 1.0 else 1.0
                if best is None or mae < best[0]:
                    best = (mae, lam, coef)
            chosen[task] = best[1]
            weights[task] = best[2][:-1].tolist()
            biases[task] = float(best[2][-1])
        head.update({"weights": weights, "biases": biases,
                     "ridgeLambda": chosen,
                     "selection": "val MAE over lambda candidates"})
    else:
        rng = np.random.default_rng(seed)
        W1 = rng.normal(0, 1.0 / math.sqrt(dim), (hidden, dim)); b1 = np.zeros(hidden)
        W2 = rng.normal(0, 0.1, (len(trained), hidden)); b2 = np.zeros(len(trained))
        params = [W1, b1, W2, b2]
        ids = train_ids
        Ztr = Z(ids)
        Y = np.full((len(ids), len(trained)), np.nan)
        for j, task in enumerate(trained):
            for i, sid in enumerate(ids):
                if labels[sid][task] is not None:
                    Y[i, j] = (labels[sid][task] - 50.0) / 50.0
        mask = np.isfinite(Y); Yf = np.where(mask, Y, 0.0)
        vids = [s["id"] for s in by_split["val"]
                if any(labels[s["id"]][t] is not None for t in trained)]
        m_adam = [np.zeros_like(p) for p in params]
        v_adam = [np.zeros_like(p) for p in params]

        def fwd(Zin):
            H = np.maximum(0, Zin @ W1.T + b1)
            return H @ W2.T + b2, H

        def val_mae():
            if not vids:
                return None
            pred = fwd(Z(vids))[0] * 50.0 + 50.0
            errs = [abs(pred[i, j] - labels[sid][task])
                    for i, sid in enumerate(vids)
                    for j, task in enumerate(trained)
                    if labels[sid][task] is not None]
            return float(np.mean(errs)) if errs else None

        best, best_mae, patience = None, None, 0
        for epoch in range(1, epochs + 1):
            out, H = fwd(Ztr)
            d = np.where(mask, 2.0 * (out - Yf) / max(mask.sum(), 1), 0.0)
            gW2 = d.T @ H + 1e-4 * W2; gb2 = d.sum(axis=0)
            dH = (d @ W2) * (H > 0)
            grads = [dH.T @ Ztr + 1e-4 * W1, dH.sum(axis=0), gW2, gb2]
            for i, (par, g) in enumerate(zip(params, grads)):
                m_adam[i] = 0.9 * m_adam[i] + 0.1 * g
                v_adam[i] = 0.999 * v_adam[i] + 0.001 * g * g
                mh = m_adam[i] / (1 - 0.9 ** epoch)
                vh = v_adam[i] / (1 - 0.999 ** epoch)
                par -= 0.01 * mh / (np.sqrt(vh) + 1e-8)
            mae = val_mae()
            if mae is not None:
                if best_mae is None or mae < best_mae:
                    best_mae, patience = mae, 0
                    best = [p.copy() for p in params]
                else:
                    patience += 1
                    if patience >= 40:
                        break
        if best is not None:
            for par, saved in zip(params, best):
                par[:] = saved
        head.update({"hidden": hidden, "w1": W1.tolist(), "b1": b1.tolist(),
                     "w2": W2.tolist(), "b2": b2.tolist(),
                     "outputScale": "score = 50 + 50 * raw",
                     "selection": "val MAE early-stop" if vids else "fixed epochs (val label 없음)",
                     "valMAE": best_mae})
    head["evaluation"] = {
        name: {task: _mae_rmse(
            [predict_multitask(head, X[s["id"]])[task]
             for s in by_split[name] if labels[s["id"]][task] is not None],
            [labels[s["id"]][task] for s in by_split[name]
             if labels[s["id"]][task] is not None])
            if task in trained else {"n": label_counts[name][task],
                                     "mae": None, "rmse": None,
                                     "status": "NOT_TRAINED"}
            for task in tasks}
        for name in cp.SPLIT_NAMES}
    head["labelCounts"] = label_counts
    head["split"] = {"groups": {n: len(sp[n]) for n in cp.SPLIT_NAMES},
                     "groupLeakage": False}
    head["checksum"] = {"algorithm": "SHA-256",
                        "value": canonical_sha256(
                            {k: v for k, v in head.items() if k != "checksum"})}
    return head


def predict_multitask(head, feature):
    """{task: 0..100 score | None(NOT_TRAINED)}. checksum은 검증하지
    않는다 (로딩 시 verify_multitask_head 사용)."""
    x = np.asarray(feature, dtype=np.float64).reshape(-1)
    if x.shape != (head["inputDim"],) or not np.all(np.isfinite(x)):
        _fail(ArtifactError, "HEAD_DIM_MISMATCH",
              f"multi-task 입력 dim {x.shape} != ({head['inputDim']},)")
    norm = head["inputNormalization"]
    z = (x - np.asarray(norm["mean"])) / np.maximum(np.asarray(norm["std"]), 1e-6)
    if not np.all(np.isfinite(z)):
        raise ValueError("non-finite normalized input")
    out = {t: None for t in head["tasks"]}
    if head["kind"] == "linear":
        for task in head["trainedTasks"]:
            value = np.asarray(head["weights"][task]) @ z + head["biases"][task]
            if not np.isfinite(value):
                raise ValueError("non-finite linear prediction")
            out[task] = float(np.clip(value, 0, 100))
    elif head["kind"] == "mlp":
        h = np.maximum(0, np.asarray(head["w1"]) @ z + np.asarray(head["b1"]))
        raw = np.asarray(head["w2"]) @ h + np.asarray(head["b2"])
        if not np.all(np.isfinite(h)) or not np.all(np.isfinite(raw)):
            raise ValueError("non-finite MLP prediction")
        for j, task in enumerate(head["trainedTasks"]):
            out[task] = float(np.clip(50.0 + 50.0 * raw[j], 0, 100))
    else:
        _fail(ArtifactError, "HEAD_KIND_UNSUPPORTED",
              f"지원하지 않는 multi-task kind: {head['kind']!r}")
    return out


def verify_multitask_head(head):
    if not isinstance(head, dict) \
            or head.get("schemaVersion") != MULTITASK_SCHEMA_VERSION:
        _fail(ArtifactError, "MULTITASK_SCHEMA_INVALID",
              f"schemaVersion은 {MULTITASK_SCHEMA_VERSION} 필수")
    checksum = head.get("checksum") or {}
    actual = canonical_sha256({k: v for k, v in head.items() if k != "checksum"})
    if checksum.get("algorithm") != "SHA-256" or actual != checksum.get("value"):
        _fail(ArtifactError, "MULTITASK_CHECKSUM_MISMATCH",
              "multi-task head canonical checksum 불일치")
    # 차원 정합: zero feature 예측이 통과해야 한다
    predict_multitask(head, np.zeros(head["inputDim"]))
    return {"status": "OK", "kind": head["kind"], "inputDim": head["inputDim"],
            "trainedTasks": head["trainedTasks"], "checksum": actual}


# ---------- 3. Calibration pipeline (후보 3종, leakage 방지) ----------
def _pava(ys, ws):
    """isotonic regression (pool adjacent violators), 가중 평균 블록."""
    blocks = []  # [weight, weighted_y_sum, count]
    for y, w in zip(ys, ws):
        blocks.append([float(w), float(w) * float(y), 1])
        while len(blocks) >= 2 and \
                blocks[-2][1] / blocks[-2][0] > blocks[-1][1] / blocks[-1][0]:
            b = blocks.pop(); a = blocks.pop()
            blocks.append([a[0] + b[0], a[1] + b[1], a[2] + b[2]])
    return blocks


def fit_calibration_candidate(kind, zs, ys):
    """후보 1종 fit. zs=raw score, ys=0..100 anchor score."""
    zs = np.asarray(zs, dtype=np.float64).reshape(-1)
    ys = np.asarray(ys, dtype=np.float64).reshape(-1)
    if zs.shape != ys.shape or len(zs) < 3 or not np.all(np.isfinite(zs)) \
            or not np.all(np.isfinite(ys)) or np.any((ys < 0) | (ys > 100)):
        _fail(DatasetIntegrityError, "CALIBRATION_INPUT_INVALID",
              "calibration 입력은 같은 길이(>=3)의 finite raw/0..100 score 필수")
    order = np.argsort(zs, kind="stable")
    zs_s, ys_s = zs[order], ys[order]
    if kind == "logistic":
        return {"kind": "logistic", **fit_logistic_calibration(zs, ys)}
    if kind == "isotonic":
        # Identical raw scores must share one threshold, independent of row order.
        unique_x, first, counts = np.unique(zs_s, return_index=True, return_counts=True)
        blocks = _pava(np.add.reduceat(ys_s, first) / counts, counts)
        thresholds, values, idx = [], [], 0
        for w, wy, count in blocks:
            idx += count
            thresholds.append(float(unique_x[idx - 1]))
            values.append(float(np.clip(wy / w, 0, 100)))
        return {"kind": "isotonic", "thresholds": thresholds, "values": values}
    if kind == "piecewise":
        n_bins = min(7, max(2, len(zs) // 5))
        bins = np.array_split(np.arange(len(zs_s)), n_bins)
        knot_x = [float(np.median(zs_s[b])) for b in bins if len(b)]
        knot_y_raw = [float(np.mean(ys_s[b])) for b in bins if len(b)]
        blocks = _pava(knot_y_raw, [len(b) for b in bins if len(b)])
        knot_y, idx = [], 0
        for w, wy, count in blocks:
            knot_y.extend([float(np.clip(wy / w, 0, 100))] * count)
            idx += count
        # 중복 x 제거 (interp 요구), y 단조 유지
        xs, ys_out = [], []
        for x, y in zip(knot_x, knot_y):
            if xs and x <= xs[-1]:
                ys_out[-1] = max(ys_out[-1], y)
            else:
                xs.append(x); ys_out.append(y)
        if len(xs) < 2:
            xs = [float(zs_s[0]), float(zs_s[-1]) + 1e-9]
            ys_out = [ys_out[0], ys_out[0]]
        return {"kind": "piecewise", "knotX": xs, "knotY": ys_out}
    _fail(PipelineError, "CALIBRATION_KIND_UNSUPPORTED",
          f"calibration 후보는 logistic|piecewise|isotonic: {kind!r}")


def apply_calibration(cal, z):
    """단조 calibration 적용. 결과는 0..100으로 clamp."""
    kind = cal.get("kind")
    if kind == "logistic":
        return float(100.0 * cp._sigmoid((float(z) - cal["center"])
                                          / cal["temperature"]))
    if kind == "piecewise":
        return float(np.clip(np.interp(float(z), cal["knotX"], cal["knotY"]),
                             0, 100))
    if kind == "isotonic":
        i = int(np.searchsorted(np.asarray(cal["thresholds"]), float(z),
                                side="left"))
        return float(cal["values"][min(i, len(cal["values"]) - 1)])
    _fail(ArtifactError, "CALIBRATION_KIND_UNSUPPORTED",
          f"지원하지 않는 calibration kind: {kind!r}")


def _calibration_mae(cal, zs, ys):
    return float(np.mean([abs(apply_calibration(cal, z) - y)
                          for z, y in zip(zs, ys)])) if len(ys) else None


def run_calibration_pipeline(samples, anchors, raw_scores, sp, seed=42,
                             min_anchors=MIN_CALIBRATION_ANCHORS_PIPELINE):
    """calibration split anchor만으로 후보 fit/select/refit.

    - fit/select는 calibration 내부 subjectGroup 분리 (그룹 겹침 없음)
    - 다른 split anchor는 제외하고 건수만 보고 (fit/select 미사용)
    - test anchor는 이 함수가 평가조차 하지 않는다 (호출 측 평가 전용)
    반환 (calibration dict, report dict)."""
    anchors_by = partition_anchors(anchors, samples, sp)
    cal_anchors = anchors_by["calibration"]
    excluded = {n: len(anchors_by[n]) for n in cp.SPLIT_NAMES if n != "calibration"}
    if len(cal_anchors) < min_anchors:
        _fail(InsufficientDataError, "INSUFFICIENT_CALIBRATION_ANCHORS",
              f"calibration anchor 부족: {len(cal_anchors)}개 < 최소 {min_anchors}개 "
              "(다른 split anchor로 메우지 않음)",
              {"actual": len(cal_anchors), "required": min_anchors,
               "excludedNonCalibrationAnchors": excluded})
    group_of = {s["id"]: s["subjectGroupId"] for s in samples}
    for a in cal_anchors:
        if a["id"] not in raw_scores or not math.isfinite(float(raw_scores[a["id"]])):
            _fail(DatasetIntegrityError, "CALIBRATION_SCORE_MISSING",
                  f"raw score 없음/non-finite: {a['id']}")
    groups = sorted({group_of[a["id"]] for a in cal_anchors},
                    key=lambda g: hashlib.sha256(f"{seed}:{g}".encode()).hexdigest())
    if len(groups) >= 2:
        half = max(1, len(groups) // 2)
        fit_groups, select_groups = set(groups[:half]), set(groups[half:])
        selection_status = "GROUP_DISJOINT_SELECT"
    else:
        fit_groups = select_groups = set(groups)
        selection_status = "NOT_VERIFIED_SINGLE_GROUP"
    fit_a = [a for a in cal_anchors if group_of[a["id"]] in fit_groups]
    sel_a = [a for a in cal_anchors if group_of[a["id"]] in select_groups]
    if selection_status == "GROUP_DISJOINT_SELECT" and (len(fit_a) < 3 or not sel_a):
        _fail(InsufficientDataError, "INSUFFICIENT_CALIBRATION_ANCHORS",
              "calibration fit/select 분리 후 anchor 부족",
              {"fit": len(fit_a), "select": len(sel_a)})
    assert not (fit_groups & select_groups) or \
        selection_status == "NOT_VERIFIED_SINGLE_GROUP"
    assert fit_groups <= sp["calibration"] and select_groups <= sp["calibration"]
    candidates = {}
    for kind in ("logistic", "piecewise", "isotonic"):
        cand = fit_calibration_candidate(
            kind, [raw_scores[a["id"]] for a in fit_a],
            [a["score"] for a in fit_a])
        candidates[kind] = {
            "fitAnchorMAE": _calibration_mae(
                cand, [raw_scores[a["id"]] for a in fit_a],
                [a["score"] for a in fit_a]),
            "selectAnchorMAE": _calibration_mae(
                cand, [raw_scores[a["id"]] for a in sel_a],
                [a["score"] for a in sel_a]) if sel_a else None}
    if selection_status == "GROUP_DISJOINT_SELECT":
        chosen = min(candidates, key=lambda k: candidates[k]["selectAnchorMAE"])
    else:
        chosen = "logistic"  # 선택 검증 불가 시 가장 단순한 후보 고정
    final = fit_calibration_candidate(
        chosen, [raw_scores[a["id"]] for a in cal_anchors],
        [a["score"] for a in cal_anchors])
    calibration = {"schemaVersion": CALIBRATION_SCHEMA_VERSION, **final,
                   "anchorCount": len(cal_anchors),
                   "fitSplit": "calibration only",
                   "selectionStatus": selection_status}
    report = {"candidates": candidates, "chosen": chosen,
              "selectionStatus": selection_status,
              "calibrationAnchors": len(cal_anchors),
              "fitAnchors": len(fit_a), "selectAnchors": len(sel_a),
              "fitGroups": len(fit_groups), "selectGroups": len(select_groups),
              "groupDisjoint": not (fit_groups & select_groups),
              "excludedNonCalibrationAnchors": excluded,
              "testAnchorsUsedForFitOrSelect": 0,
              "refitOnFullCalibration": True,
              "finalCalibrationAnchorMAE": _calibration_mae(
                  final, [raw_scores[a["id"]] for a in cal_anchors],
                  [a["score"] for a in cal_anchors])}
    return calibration, report


# ---------- 4. Ablation A-E ----------
ABLATION_AE_DEFINITIONS = {
    "A": "prototype (positive-ordinary cosine, train split) [=F0]",
    "B": "linear head on embedding [=F1]",
    "C": "MLP head on embedding [=F2]",
    "D": "linear head on embedding + standardized semantic features [=F3]",
    "E": "multi-task head on embedding (+semantic if bank computed) "
         "+ calibration candidate pipeline",
}


def not_verified_ablation_report(reason):
    return {"ablationVersion": ABLATION_AE_VERSION,
            "qualityStatus": "NOT_VERIFIED", "reason": reason,
            "definitions": ABLATION_AE_DEFINITIONS,
            "results": {k: {"definition": v, "status": "NOT_VERIFIED",
                            "reason": reason}
                        for k, v in ABLATION_AE_DEFINITIONS.items()}}


def run_ablation_ae(samples, pairs, anchors, embs, sp, semantic_bank=None,
                    epochs=300, seed=42, multitask_kind="mlp", tasks=None):
    """A-E 실행. 합성 데이터면 수치는 smoke용이고 qualityStatus는
    NOT_VERIFIED다. 실데이터여도 Production 활성화 판정이 아니다."""
    synthetic = all(s.get("sourceType") == "synthetic" for s in samples)
    base = run_ablation(samples, pairs, anchors, embs, sp, semantic_bank,
                        epochs=epochs, seed=seed)
    results = {}
    for ae, f in (("A", "F0"), ("B", "F1"), ("C", "F2"), ("D", "F3")):
        results[ae] = {"definition": ABLATION_AE_DEFINITIONS[ae],
                       **base["results"][f]}
    # E: multi-task + calibration pipeline
    by_split = _split_samples(samples, sp)
    if semantic_bank and semantic_bank.get("status") == "COMPUTED":
        runtime = SemanticBankRuntime(semantic_bank)
        norm = semantic_normalization(by_split["train"], embs, semantic_bank)
        mean = np.asarray(norm["mean"])
        std = np.maximum(np.asarray(norm["std"]), norm["stdFloor"])
        features = {s["id"]: np.concatenate(
            [embs[s["id"]], (runtime.features(embs[s["id"]]) - mean) / std])
            for s in samples}
        feature_desc = "embedding+semantic"
    else:
        features = {s["id"]: np.asarray(embs[s["id"]], float) for s in samples}
        feature_desc = "embedding (semantic bank NOT_COMPUTED)"
    try:
        head = train_multitask_head(samples, features, sp, tasks=tasks,
                                    kind=multitask_kind, epochs=epochs,
                                    seed=seed)
    except InsufficientDataError as e:
        results["E"] = {"definition": ABLATION_AE_DEFINITIONS["E"],
                        "status": "NOT_RUN", "reason": e.code,
                        "featureLayout": feature_desc,
                        "qualityStatus": "NOT_VERIFIED"}
    else:
        def overall(sid):
            pred = predict_multitask(head, features[sid])
            if pred.get("overall_impression") is not None:
                return pred["overall_impression"]
            vals = [v for v in pred.values() if v is not None]
            return float(np.mean(vals)) if vals else None

        raw = {s["id"]: overall(s["id"]) for s in samples}
        calibration, cal_report = run_calibration_pipeline(
            samples, anchors, raw, sp, seed=seed)
        within, cross = partition_pairs(pairs, samples, sp)
        test_pairs = [p for p in within["test"]
                      if p["label"] not in ("skip", 0.5)]
        acc = (float(np.mean([(raw[p["aId"]] > raw[p["bId"]])
                               == (p["label"] == 1) for p in test_pairs]))
               if test_pairs else None)
        anchors_by = partition_anchors(anchors, samples, sp)
        test_anchors = anchors_by["test"]
        results["E"] = {
            "definition": ABLATION_AE_DEFINITIONS["E"],
            "status": "COMPLETED", "featureLayout": feature_desc,
            "featureDim": head["inputDim"], "multitaskKind": multitask_kind,
            "trainedTasks": head["trainedTasks"],
            "untrainedTasks": head["untrainedTasks"],
            "testPairAccuracy": acc, "testPairs": len(test_pairs),
            "calibration": calibration, "calibrationReport": cal_report,
            "testAnchorMAE": _calibration_mae(
                calibration, [raw[a["id"]] for a in test_anchors],
                [a["score"] for a in test_anchors]) if test_anchors else None,
            "testAnchors": len(test_anchors),
            "testTaskMAE": {t: head["evaluation"]["test"][t]["mae"]
                            for t in head["tasks"]},
            "note": "pair accuracy는 단조 calibration 전 raw score 기준 "
                    "(순위 불변), anchor MAE는 calibration 적용 후"}
    return {"ablationVersion": ABLATION_AE_VERSION,
            "encoderId": cp.ENCODER_ID, "embeddingDim": cp.EMBEDDING_DIM,
            "dataProvenance": "synthetic" if synthetic else "real-or-mixed",
            "qualityStatus": "NOT_VERIFIED" if synthetic else
                             "REAL_DATA_EVALUATED_NOT_PRODUCTION_APPROVED",
            "semanticStatus": (semantic_bank or {}).get("status", "NOT_COMPUTED"),
            "crossSplitPairsExcluded": base["crossSplitPairsExcluded"],
            "split": split_report(samples, pairs, anchors, sp, seed),
            "results": results}


# ---------- 합성 smoke ----------
def make_synthetic_vnext(seed=42, n_groups=80, dim=None):
    """결정적 합성 fixture. 실성능 검증이 아니다."""
    dim = dim or cp.EMBEDDING_DIM
    rng = np.random.default_rng(seed)
    concept_dirs = {f["name"]: l2(rng.normal(size=dim))
                    for f in cp.SEMANTIC_FEATURES}
    text_embs = {}
    for spec in cp.SEMANTIC_FEATURES:
        d = concept_dirs[spec["name"]]
        for p in spec["positive"]:
            text_embs[p] = l2(d + 0.25 * rng.normal(size=dim)).tolist()
        for p in spec["negative"]:
            text_embs[p] = l2(-d + 0.25 * rng.normal(size=dim)).tolist()
    overall_dir = l2(rng.normal(size=dim))
    task_dirs = {t: l2(rng.normal(size=dim)) for t in DEFAULT_TASKS}
    samples, embs, anchors, quality = [], {}, [], {}
    for g in range(n_groups):
        for k in range(2):
            sid = f"syn-{g:03d}-{k}"
            q = float(np.clip(rng.normal(0, 0.9), -1.8, 1.8))
            quality[sid] = q
            vec = (1.1 * q * overall_dir + 0.55 * rng.normal(size=dim)
                   + sum(0.10 * q * d for d in concept_dirs.values()))
            task_labels = {}
            for t in DEFAULT_TASKS:
                qt = 0.75 * q + 0.45 * float(rng.normal())
                vec = vec + 0.18 * qt * task_dirs[t]
                # 일부 결측 label (mask 경로 검증)
                task_labels[t] = None if rng.random() < 0.1 else float(
                    np.clip(62 + 15 * qt + rng.normal(0, 4), 0, 100))
            embs[sid] = l2(vec)
            samples.append({
                "id": sid, "imageRef": f"synthetic://{sid}",
                "subjectGroupId": f"group-{g:03d}",
                "gender": "male" if (g + k) % 2 == 0 else "female",
                "tier": "positive" if q > 0.45 else
                        "ordinary" if q < -0.45 else "unlabeled",
                "sourceType": "synthetic",
                "usagePermission": "synthetic-fixture",
                "taskLabels": task_labels})
            anchors.append({"id": sid, "score": float(
                np.clip(62 + 16 * q + rng.normal(0, 4), 0, 100))})
    ids = [s["id"] for s in samples]
    pairs, seen = [], set()
    while len(pairs) < 900:
        a, b = rng.choice(ids, size=2, replace=False)
        if frozenset((a, b)) in seen or abs(quality[a] - quality[b]) < 0.15:
            continue
        seen.add(frozenset((a, b)))
        pairs.append({"aId": str(a), "bId": str(b),
                      "label": 1 if quality[a] > quality[b] else 0})
    return samples, pairs, anchors, embs, text_embs


def cmd_smoke(_a):
    samples, pairs, anchors, embs, text_embs = make_synthetic_vnext()
    validate_dataset(samples, pairs, anchors)
    sp = split_groups(samples, seed=42)
    # 1) Semantic Bank artifact + runtime 검증 + tamper 탐지
    bank = build_semantic_bank(text_embs)
    runtime = SemanticBankRuntime(bank)
    e0 = embs[samples[0]["id"]]
    if not np.allclose(runtime.features(e0), semantic_features(e0, bank)):
        _fail(PipelineError, "SMOKE_FAILED", "runtime dot != semantic_features")
    tampered = json.loads(json.dumps(bank))
    tampered["features"][0]["positivePrototype"][0] += 0.01
    try:
        verify_semantic_bank(tampered)
        _fail(PipelineError, "SMOKE_FAILED", "tampered bank가 통과함")
    except ArtifactError as exc:
        if exc.code not in ("SEMANTIC_BANK_CHECKSUM_MISMATCH",
                            "SEMANTIC_BANK_PROTOTYPE_INVALID",
                            "SEMANTIC_BANK_DIRECTION_MISMATCH"):
            raise
    # 2) multi-task linear/MLP
    by_split = _split_samples(samples, sp)
    norm = semantic_normalization(by_split["train"], embs, bank)
    mean, std = np.asarray(norm["mean"]), np.maximum(
        np.asarray(norm["std"]), norm["stdFloor"])
    features = {s["id"]: np.concatenate(
        [embs[s["id"]], (runtime.features(embs[s["id"]]) - mean) / std])
        for s in samples}
    heads = {}
    for kind in ("linear", "mlp"):
        head = train_multitask_head(samples, features, sp, kind=kind, epochs=150)
        verify_multitask_head(head)
        if len(head["trainedTasks"]) != len(DEFAULT_TASKS):
            _fail(PipelineError, "SMOKE_FAILED", f"{kind} trained task 부족")
        heads[kind] = head
    # 3) calibration pipeline (leakage 방지 확인)
    raw = {s["id"]: predict_multitask(heads["mlp"], features[s["id"]])
           ["overall_impression"] for s in samples}
    calibration, cal_report = run_calibration_pipeline(samples, anchors, raw, sp)
    if not cal_report["groupDisjoint"] or cal_report["testAnchorsUsedForFitOrSelect"]:
        _fail(PipelineError, "SMOKE_FAILED", "calibration leakage 방지 실패")
    grid = [apply_calibration(calibration, z) for z in np.linspace(0, 100, 21)]
    if any(b < a - 1e-9 for a, b in zip(grid, grid[1:])):
        _fail(PipelineError, "SMOKE_FAILED", "calibration 단조성 위반")
    # 4) ablation A-E
    ablation = run_ablation_ae(samples, pairs, anchors, embs, sp, bank,
                               epochs=80)
    for name in "ABCDE":
        if ablation["results"][name]["status"] != "COMPLETED":
            _fail(PipelineError, "SMOKE_FAILED",
                  f"ablation {name} 미완료: {ablation['results'][name]}")
    if ablation["qualityStatus"] != "NOT_VERIFIED":
        _fail(PipelineError, "SMOKE_FAILED", "합성 ablation은 NOT_VERIFIED여야 함")
    summary = {
        "smoke": "OK (합성 fixture, 실제 성능 NOT_VERIFIED)",
        "semanticBank": runtime.verification,
        "multitask": {k: {"trainedTasks": len(h["trainedTasks"]),
                          "testOverallMAE":
                              h["evaluation"]["test"]["overall_impression"]["mae"]}
                      for k, h in heads.items()},
        "calibration": {"chosen": cal_report["chosen"],
                        "candidatesSelectMAE": {
                            k: v["selectAnchorMAE"]
                            for k, v in cal_report["candidates"].items()},
                        "groupDisjoint": cal_report["groupDisjoint"],
                        "excludedNonCalibrationAnchors":
                            cal_report["excludedNonCalibrationAnchors"]},
        "ablationAE": {k: {"status": v["status"],
                           "testPairAccuracy": v.get("testPairAccuracy"),
                           "testAnchorMAE": v.get("testAnchorMAE")}
                       for k, v in ablation["results"].items()},
        "qualityStatus": ablation["qualityStatus"],
    }
    print(json.dumps(to_jsonable(summary), ensure_ascii=False, indent=2))
    return summary


# ---------- CLI ----------
def _load_ctx(a):
    set_encoder(getattr(a, "encoder", None) or cp.DEFAULT_ENCODER)
    samples, pairs, anchors = load_dataset(a.data)
    validate_dataset(samples, pairs, anchors)
    sp = split_groups(samples, seed=a.seed)
    embs, _prov = load_embeddings_file(a.embeddings, samples)
    bank = None
    if getattr(a, "semantic_bank", None):
        bank = load_semantic_bank(a.semantic_bank, cp.ENCODER_ID).bank
    return samples, pairs, anchors, embs, sp, bank


def _features(samples, embs, sp, bank):
    if bank is None:
        return {s["id"]: np.asarray(embs[s["id"]], float) for s in samples}, \
            "embedding"
    runtime = SemanticBankRuntime(bank)
    train = _split_samples(samples, sp)["train"]
    norm = semantic_normalization(train, embs, bank)
    mean = np.asarray(norm["mean"])
    std = np.maximum(np.asarray(norm["std"]), norm["stdFloor"])
    return {s["id"]: np.concatenate(
        [embs[s["id"]], (runtime.features(embs[s["id"]]) - mean) / std])
        for s in samples}, "embedding+semantic"


def _require(valid, field):
    if not valid:
        raise ValueError("VNext contract: " + field)


def _tensor(value, shape):
    arr = np.asarray(value)
    _require(arr.shape == shape and arr.dtype.kind in "iuf"
             and np.all(np.isfinite(arr)), "tensor")
    return arr


def _normalization(norm, dim):
    _require(norm["estimatedOn"] == "train split only", "normalization split")
    mean = _tensor(norm["mean"], (dim,))
    std = _tensor(norm["std"], (dim,))
    _require(np.all(std >= 0), "std")
    return mean, np.maximum(std, 1e-6)


def _checked_json(path):
    data = json.loads(Path(path).read_bytes())
    digest = canonical_sha256({k: v for k, v in data.items() if k != "checksum"})
    _require(data["checksum"] == {"algorithm": "SHA-256", "value": digest}, "checksum")
    return data


def _load_calibration(path, head):
    data = _checked_json(path)
    cal, report = data["calibration"], data["report"]
    _require(data["registryVersion"] == REGISTRY_VERSION
             and data["headChecksum"] == head["checksum"]["value"]
             and data["datasetSha256"] == head["provenance"]["datasetSha256"]
             and data["encoderId"] == head["encoderId"] and data["seed"] == head["seed"]
             and data["input"] == "weighted-raw-0..100" and len(data["scoresSha256"]) == 64
             and cal["schemaVersion"] == CALIBRATION_SCHEMA_VERSION
             and cal["fitSplit"] == "calibration only"
             and cal["anchorCount"] == report["calibrationAnchors"] >= MIN_CALIBRATION_ANCHORS_PIPELINE
             and report["testAnchorsUsedForFitOrSelect"] == 0
             and report["chosen"] == cal["kind"]
             and report["selectionStatus"] == cal["selectionStatus"], "calibration provenance")
    if cal["kind"] == "logistic":
        _tensor([cal["center"], cal["temperature"]], (2,))
        _require(cal["temperature"] > 0, "temperature")
    else:
        _require(cal["kind"] in ("piecewise", "isotonic"), "calibration kind")
        x, y = (("knotX", "knotY") if cal["kind"] == "piecewise" else ("thresholds", "values"))
        n = len(cal[x])
        xs, ys = _tensor(cal[x], (n,)), _tensor(cal[y], (n,))
        _require(n >= 1 and np.all(np.diff(xs) > 0) and np.all(np.diff(ys) >= 0)
                 and np.all((ys >= 0) & (ys <= 100)), "calibration knots")
    return data


class VNextRuntime:
    """Snapshot the bank/head/calibration once. Only predictions leave the worker."""

    def __init__(self, args, contract, manifest, model_sha):
        encoder = contract["encoderId"]
        _require(encoder == "siglip2-base-patch16-224"
                 and all(manifest.get(k) == contract[k] for k in
                         ("encoderId", "revision", "onnxRevision", "modelId",
                          "preprocessing", "preprocessingVersion", "embeddingDim"))
                 and model_sha and Path(args.model).name == contract["visionFile"], "encoder")
        set_encoder(encoder)
        self.bank = load_semantic_bank(args.vnext_bank, encoder) if args.vnext_bank else None
        self.head = None
        self.calibration = None
        self.approved = False
        self.warning = None
        if not args.vnext_head:
            return
        head = _checked_json(args.vnext_head)
        prov = head["provenance"]
        expected = cp.feature_config()
        expected["modelChecksum"] = model_sha
        if prov["featureConfig"]["crop"]["mode"] == "head-aware":
            expected["crop"]["mode"] = "head-aware"
        _require(head["registryVersion"] == REGISTRY_VERSION and head["encoderId"] == encoder
                 and prov["status"] == "VERIFIED_BY_SIDECAR" and prov["allHeadCrops"] is True
                 and prov["featureConfig"] == expected
                 and all(len(prov[k]) == 64 for k in ("datasetSha256", "embeddingsFingerprint"))
                 and head["labelScale"] == "0..100" and head["split"]["groupLeakage"] is False,
                 "training provenance")
        tasks, trained = head["tasks"], head["trainedTasks"]
        _require(len(set(tasks)) == len(tasks) and set(tasks) <= set(DEFAULT_TASKS)
                 and trained and len(set(trained)) == len(trained)
                 and set(trained) == set(tasks) - set(head["untrainedTasks"])
                 and set(head["untrainedTasks"]) <= set(tasks)
                 and all(head["labelCounts"]["train"][t] >= MIN_TASK_TRAIN_LABELS
                         for t in trained), "task mapping")
        dim = contract["embeddingDim"]
        if head["featureLayout"] == "embedding+semantic":
            norm = head["semanticNormalization"]
            _require(self.bank and head["bankChecksum"] == self.bank.verification["checksum"]
                     and norm["featureNames"] == self.bank.names and norm["stdFloor"] == 1e-6
                     and norm["trainCount"] > 0, "bank layout")
            self.mean, self.std = _normalization(norm, len(self.bank.names))
            dim += len(self.bank.names)
        else:
            _require(head["featureLayout"] == "embedding" and "bankChecksum" not in head,
                     "feature layout")
        _require(dim == head["inputDim"], "input dimension")
        _normalization(head["inputNormalization"], dim)
        if head["kind"] == "linear":
            for task in trained:
                _tensor(head["weights"][task], (dim,))
                _tensor(head["biases"][task], ())
        else:
            hidden = head["hidden"]
            _require(head["kind"] == "mlp" and type(hidden) is int and hidden > 0
                     and head["outputScale"] == "score = 50 + 50 * raw", "architecture")
            _tensor(head["w1"], (hidden, dim))
            _tensor(head["b1"], (hidden,))
            _tensor(head["w2"], (len(trained), hidden))
            _tensor(head["b2"], (len(trained),))
        verify_multitask_head(head)
        self.head = head
        if args.vnext_calibration:
            try:
                self.calibration = _load_calibration(args.vnext_calibration, head)
                report = self.calibration["report"]
                # Only an operator-approved, independently validated bundle may be promoted.
                self.approved = bool(args.vnext_approved_sha256
                    and args.vnext_approved_sha256 == self.calibration["checksum"]["value"]
                    and report["selectionStatus"] == "GROUP_DISJOINT_SELECT"
                    and report["groupDisjoint"] is True and self.bank
                    and head["featureLayout"] == "embedding+semantic"
                    and all(head["evaluation"]["test"][t]["n"] > 0
                            and math.isfinite(head["evaluation"]["test"][t]["mae"])
                            for t in trained))
            except Exception:
                self.warning = "vnext_calibration_invalid"

    def predict(self, embedding):
        semantic = self.bank.features(embedding) if self.bank else None
        scores = {}
        if self.head:
            features = embedding
            if self.head["featureLayout"] == "embedding+semantic":
                features = np.concatenate([embedding, (semantic - self.mean) / self.std])
            scores = predict_multitask(self.head, features)
        return {"registryVersion": REGISTRY_VERSION,
                "headChecksum": self.head["checksum"]["value"] if self.head else None,
                "bankChecksum": self.bank.verification["checksum"] if self.bank else None,
                "layout": self.head["featureLayout"] if self.head else None,
                "scores": scores, "approved": self.approved,
                "calibration": self.calibration["calibration"] if self.calibration else None,
                "calibrationChecksum": self.calibration["checksum"]["value"] if self.calibration else None}


def cmd_semantic_bank(a):
    set_encoder(a.encoder or cp.DEFAULT_ENCODER)
    if a.generate:
        bank = build_semantic_bank(generate_text_embeddings(semantic_prompts()))
    elif a.text_embeddings:
        bank = build_semantic_bank(load_text_embeddings(a.text_embeddings))
    else:
        bank = build_semantic_bank(None)
    verification = verify_semantic_bank(
        bank, cp.ENCODER_ID, require_computed=bank["status"] == "COMPUTED")
    atomic_write_json(a.out, bank)
    print(json.dumps({"out": a.out, **verification}, ensure_ascii=False))


def cmd_multitask(a):
    samples, _pairs, _anchors, embs, sp, bank = _load_ctx(a)
    features, layout = _features(samples, embs, sp, bank)
    head = train_multitask_head(samples, features, sp, kind=a.kind,
                                epochs=a.epochs, seed=a.seed)
    _, provenance = load_embeddings_file(a.embeddings, samples)
    head["registryVersion"] = REGISTRY_VERSION
    head["provenance"] = {
        "datasetSha256": canonical_sha256(samples),
        "embeddingsFingerprint": provenance["embeddingsFingerprint"],
        "status": provenance["provenanceStatus"],
        "featureConfig": provenance.get("featureConfig"),
        "allHeadCrops": all(s.get("faceBbox") is not None for s in samples),
    }
    if bank is not None:
        head["bankChecksum"] = bank["checksum"]["value"]
        head["semanticNormalization"] = semantic_normalization(
            _split_samples(samples, sp)["train"], embs, bank)
    head["featureLayout"] = layout
    head["encoderId"] = cp.ENCODER_ID
    head["checksum"] = {"algorithm": "SHA-256", "value": canonical_sha256(
        {k: v for k, v in head.items() if k != "checksum"})}
    verify_multitask_head(head)
    atomic_write_json(a.out, head)
    print(json.dumps({"out": a.out, "kind": a.kind, "featureLayout": layout,
                      "trainedTasks": head["trainedTasks"],
                      "untrainedTasks": list(head["untrainedTasks"])},
                     ensure_ascii=False))


def cmd_calibrate(a):
    set_encoder(a.encoder or cp.DEFAULT_ENCODER)
    samples, _pairs, anchors = load_dataset(a.data)
    validate_dataset(samples, _pairs, anchors)
    sp = split_groups(samples, seed=a.seed)
    raw = cp._read_json_file(a.scores, not_found_code="SCORES_NOT_FOUND",
                             invalid_code="SCORES_INVALID_JSON", what="scores")
    if isinstance(raw, dict) and isinstance(raw.get("scores"), dict):
        raw = raw["scores"]
    calibration, report = run_calibration_pipeline(samples, anchors, raw, sp,
                                                   seed=a.seed)
    artifact = {"calibration": calibration, "report": report,
                "registryVersion": REGISTRY_VERSION, "encoderId": cp.ENCODER_ID,
                "datasetSha256": canonical_sha256(samples), "seed": a.seed,
                "scoresSha256": canonical_sha256(raw)}
    if a.head:
        head = cp._read_json_file(a.head, what="head", not_found_code="HEAD_MISSING",
                                  invalid_code="HEAD_INVALID")
        verify_multitask_head(head)
        if (head.get("registryVersion") != REGISTRY_VERSION
                or head.get("encoderId") != cp.ENCODER_ID
                or head.get("seed") != a.seed
                or head.get("provenance", {}).get("datasetSha256") != artifact["datasetSha256"]
                or any(not 0 <= v <= 100 for v in raw.values())):
            _fail(ArtifactError, "CALIBRATION_INPUT_INVALID", "VNext weighted raw score contract")
        artifact["headChecksum"] = head["checksum"]["value"]
        artifact["input"] = "weighted-raw-0..100"
    artifact["checksum"] = {"algorithm": "SHA-256", "value": canonical_sha256(artifact)}
    atomic_write_json(a.out, artifact)
    print(json.dumps({"out": a.out, "chosen": report["chosen"],
                      "selectionStatus": report["selectionStatus"]},
                     ensure_ascii=False))


def cmd_ablation(a):
    if not a.data or not a.embeddings \
            or not Path(a.data).exists() or not Path(a.embeddings).exists():
        report = not_verified_ablation_report(
            "REAL_DATA_MISSING: --data/--embeddings 실데이터 없음")
    else:
        try:
            samples, pairs, anchors, embs, sp, bank = _load_ctx(a)
            report = run_ablation_ae(samples, pairs, anchors, embs, sp, bank,
                                     epochs=a.epochs, seed=a.seed,
                                     multitask_kind=a.kind)
        except PipelineError as e:
            report = not_verified_ablation_report(f"{e.code}: {e.message}")
    if a.out:
        atomic_write_json(a.out, report)
    print(json.dumps(to_jsonable(report), ensure_ascii=False))


def main(argv=None):
    parser = argparse.ArgumentParser(prog="vnext_training")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("smoke")
    p = sub.add_parser("semantic-bank")
    p.add_argument("--encoder", default=None)
    p.add_argument("--generate", action="store_true",
                   help="text tower ONNX로 prompt embedding 생성 (SigLIP2)")
    p.add_argument("--text-embeddings", default=None)
    p.add_argument("--out", default="training/data/semantic-bank.json")
    for name in ("multitask", "ablation"):
        p = sub.add_parser(name)
        p.add_argument("--data", default=None)
        p.add_argument("--embeddings", default=None)
        p.add_argument("--semantic-bank", default=None)
        p.add_argument("--encoder", default=None)
        p.add_argument("--kind", default="mlp", choices=("linear", "mlp"))
        p.add_argument("--epochs", type=int, default=300)
        p.add_argument("--seed", type=int, default=42)
        p.add_argument("--out", default=None)
    p = sub.add_parser("calibrate")
    p.add_argument("--data", required=True)
    p.add_argument("--scores", required=True)
    p.add_argument("--head", help="Bind weighted raw scores to this VNext head")
    p.add_argument("--encoder", default=None)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--out", default="training/data/calibration.json")
    a = parser.parse_args(argv)
    try:
        {"smoke": cmd_smoke, "semantic-bank": cmd_semantic_bank,
         "multitask": cmd_multitask, "calibrate": cmd_calibrate,
         "ablation": cmd_ablation}[a.cmd](a)
    except PipelineError as e:
        print(json.dumps(e.to_dict(), ensure_ascii=False), file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
