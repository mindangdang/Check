"""Multi-task MLP head (128-64) + aux heads + distillation loss. numpy 전용.

기존 train.py MLP(64-16, pairwise 전용)는 그대로 두고, 이 모듈은 확장안:
  fusion(D) -> 128 -> 64 -> main head(느좋력 z, 1)
                         -> aux tier head(4-class aestheticTier)
                         -> aux local head(저차원 feature 8개 회귀)
성별 aux head는 만들지 않는다 — 이미지에서 성별 추론 금지 (docs/LEARNED-ENGINE.md).

Loss 조합 (가중치는 LossWeights):
  pairwise BCE(label 1/0.5/0) + anchor interval(tier 밴드)
  + aux tier CE + aux local masked MSE
  + distillation: teacher soft pairwise BCE + teacher score MSE
teacher가 없으면 distillation 항은 0 (pipeline distill 단계가 skip을 결정).

torch 없이 numpy만으로 학습한다 (head만 학습, encoder freeze 전제).
predict_one_pure()는 numpy 없는 환경에서도 도는 순수 python forward.
"""
from __future__ import annotations

import math
import os
import sys
from dataclasses import dataclass, field

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import train as _train  # noqa: E402  FUSION_DIM/LOCAL_KEYS/TIER_BANDS 재사용

TIER_CLASSES = ["needs_styling", "ordinary", "high", "exceptional"]
HIDDEN = (128, 64)


@dataclass
class LossWeights:
    pairwise: float = 1.0
    anchor: float = 0.1
    aux_tier: float = 0.3
    aux_local: float = 0.1
    distill_pairwise: float = 0.5
    distill_score: float = 0.1


@dataclass
class MultiTaskHead:
    input_dim: int = _train.FUSION_DIM
    hidden: tuple = HIDDEN
    aux_tier: bool = True
    aux_local_dim: int = len(_train.LOCAL_KEYS)
    seed: int = 42
    params: dict = field(default_factory=dict)

    def __post_init__(self):
        if not self.params:
            rng = np.random.default_rng(self.seed)
            h1, h2 = self.hidden

            def m(rows, cols):
                return rng.uniform(-1, 1, (rows, cols)) * np.sqrt(2 / cols)

            self.params = {
                "w1": m(h1, self.input_dim), "b1": np.zeros(h1),
                "w2": m(h2, h1), "b2": np.zeros(h2),
                "wMain": m(1, h2)[0], "bMain": np.zeros(1),
            }
            if self.aux_tier:
                self.params["wTier"] = m(len(TIER_CLASSES), h2)
                self.params["bTier"] = np.zeros(len(TIER_CLASSES))
            if self.aux_local_dim:
                self.params["wLocal"] = m(self.aux_local_dim, h2)
                self.params["bLocal"] = np.zeros(self.aux_local_dim)

    # ------------------------------------------------------------ forward
    def forward(self, X: np.ndarray, dropout: float = 0.0,
                rng: np.random.Generator | None = None) -> dict:
        p = self.params
        pre1 = X @ p["w1"].T + p["b1"]
        h1 = np.maximum(0, pre1)
        mask1 = None
        if dropout > 0:
            mask1 = (rng.random(h1.shape) > dropout) / (1 - dropout)
            h1 = h1 * mask1
        pre2 = h1 @ p["w2"].T + p["b2"]
        h2 = np.maximum(0, pre2)
        mask2 = None
        if dropout > 0:
            mask2 = (rng.random(h2.shape) > dropout) / (1 - dropout)
            h2 = h2 * mask2
        out = {"z": h2 @ p["wMain"] + p["bMain"][0],
               "cache": (X, pre1, h1, mask1, pre2, h2, mask2)}
        if self.aux_tier:
            out["tierLogits"] = h2 @ p["wTier"].T + p["bTier"]
        if self.aux_local_dim:
            out["localPred"] = h2 @ p["wLocal"].T + p["bLocal"]
        return out

    def predict_z(self, X: np.ndarray) -> np.ndarray:
        return self.forward(np.atleast_2d(np.asarray(X, float)))["z"]

    # ------------------------------------------------------------- export
    def to_dict(self) -> dict:
        return {
            "kind": "multitask-mlp",
            "inputDim": self.input_dim,
            "hidden": list(self.hidden),
            "auxTierClasses": TIER_CLASSES if self.aux_tier else None,
            "auxLocalKeys": _train.LOCAL_KEYS if self.aux_local_dim else None,
            "params": {k: v.tolist() for k, v in self.params.items()},
        }

    @classmethod
    def from_dict(cls, data: dict) -> "MultiTaskHead":
        head = cls(input_dim=data["inputDim"], hidden=tuple(data["hidden"]),
                   aux_tier=bool(data.get("auxTierClasses")),
                   aux_local_dim=len(data.get("auxLocalKeys") or []),
                   params={k: np.asarray(v, float)
                           for k, v in data["params"].items()})
        return head


def predict_one_pure(head_dict: dict, x: list[float]) -> float:
    """numpy 없는 순수 python forward (main z만). 이식/검증용."""
    p = head_dict["params"]

    def linear(W, b, v):
        return [sum(w * vi for w, vi in zip(row, v)) + bi
                for row, bi in zip(W, b)]

    h1 = [max(0.0, v) for v in linear(p["w1"], p["b1"], x)]
    h2 = [max(0.0, v) for v in linear(p["w2"], p["b2"], h1)]
    return sum(w * v for w, v in zip(p["wMain"], h2)) + p["bMain"][0]


# ------------------------------------------------------- distillation loss

def _bce_with_logits(d: np.ndarray, target: np.ndarray) -> float:
    return float(np.mean(np.maximum(d, 0) - d * target +
                         np.log1p(np.exp(-np.abs(d)))))


def distillation_pairwise_loss(z_a, z_b, teacher_a, teacher_b,
                               temperature: float = 1.0) -> float:
    """teacher 점수 차이를 soft label로 한 pairwise BCE."""
    soft = _train.sigmoid((np.asarray(teacher_a, float) -
                           np.asarray(teacher_b, float)) / temperature)
    return _bce_with_logits(np.asarray(z_a, float) - np.asarray(z_b, float),
                            soft)


def distillation_score_loss(z, teacher_z) -> float:
    """teacher z와의 MSE (같은 scale 전제 — 다르면 호출 전에 정규화)."""
    return float(np.mean((np.asarray(z, float) -
                          np.asarray(teacher_z, float)) ** 2))


def combined_loss(parts: dict[str, float], weights: LossWeights) -> float:
    return sum(getattr(weights, k) * v for k, v in parts.items())


# ----------------------------------------------------------------- train

def train_multitask(X, pairs, tier_idx=None, local_targets=None,
                    local_mask=None, teacher_z=None,
                    weights: LossWeights | None = None,
                    epochs: int = 200, lr: float = 0.005, wd: float = 1e-4,
                    dropout: float = 0.2, seed: int = 42,
                    head: MultiTaskHead | None = None) -> tuple[MultiTaskHead, dict]:
    """full-batch Adam.

    X: (N, D) fusion feature (train.fusion 결과)
    pairs: [(aIdx, bIdx, label)] — label 1/0.5/0
    tier_idx: (N,) TIER_CLASSES 인덱스 또는 -1(없음)
    local_targets/local_mask: (N, 8) 정규화 feature와 관측 mask
    teacher_z: (N,) teacher 점수 또는 None (distillation skip)
    """
    weights = weights or LossWeights()
    X = np.asarray(X, float)
    n = len(X)
    head = head or MultiTaskHead(input_dim=X.shape[1], seed=seed)
    rng = np.random.default_rng(seed + 1)
    pair_a = np.array([p[0] for p in pairs], dtype=int)
    pair_b = np.array([p[1] for p in pairs], dtype=int)
    pair_label = np.array([p[2] for p in pairs], dtype=float)
    tier_idx = (np.full(n, -1) if tier_idx is None
                else np.asarray(tier_idx, dtype=int))
    teacher = None if teacher_z is None else np.asarray(teacher_z, float)

    # Adam 상태
    m_adam = {k: np.zeros_like(v) for k, v in head.params.items()}
    v_adam = {k: np.zeros_like(v) for k, v in head.params.items()}
    best, best_loss = None, float("inf")
    history = []

    for epoch in range(1, epochs + 1):
        out = head.forward(X, dropout=dropout, rng=rng)
        z, cache = out["z"], out["cache"]
        Xc, pre1, h1, mask1, pre2, h2, mask2 = cache
        dz = np.zeros(n)
        parts: dict[str, float] = {}

        if len(pairs):
            d = z[pair_a] - z[pair_b]
            parts["pairwise"] = _bce_with_logits(d, pair_label)
            coeff = weights.pairwise * (_train.sigmoid(d) - pair_label) / len(d)
            np.add.at(dz, pair_a, coeff)
            np.add.at(dz, pair_b, -coeff)
            if teacher is not None:
                soft = _train.sigmoid(teacher[pair_a] - teacher[pair_b])
                parts["distill_pairwise"] = _bce_with_logits(d, soft)
                coeff = (weights.distill_pairwise *
                         (_train.sigmoid(d) - soft) / len(d))
                np.add.at(dz, pair_a, coeff)
                np.add.at(dz, pair_b, -coeff)

        # anchor interval: score=100*sigmoid(z)가 tier 밴드 밖이면 제곱 hinge
        labeled = tier_idx >= 0
        if labeled.any():
            score = 100 * _train.sigmoid(z[labeled])
            bands = np.array([_train.TIER_BANDS[TIER_CLASSES[i]]
                              for i in tier_idx[labeled]], float)
            below = np.maximum(0, bands[:, 0] - score)
            above = np.maximum(0, score - bands[:, 1])
            parts["anchor"] = float(np.mean(below ** 2 + above ** 2)) / 100.0
            dscore = (2 * (above - below) / max(1, labeled.sum())) / 100.0
            sig = _train.sigmoid(z[labeled])
            dz[labeled] += weights.anchor * dscore * 100 * sig * (1 - sig)

        if teacher is not None:
            parts["distill_score"] = distillation_score_loss(z, teacher)
            dz += weights.distill_score * 2 * (z - teacher) / n

        grads = {k: np.zeros_like(v) for k, v in head.params.items()}
        dh2 = np.outer(dz, head.params["wMain"])
        grads["wMain"] = dz @ h2
        grads["bMain"] = np.array([dz.sum()])

        if head.aux_tier and labeled.any():
            logits = out["tierLogits"][labeled]
            shifted = logits - logits.max(axis=1, keepdims=True)
            probs = np.exp(shifted)
            probs /= probs.sum(axis=1, keepdims=True)
            targets = tier_idx[labeled]
            parts["aux_tier"] = float(
                -np.mean(np.log(probs[np.arange(len(targets)), targets] + 1e-12)))
            dlogits = probs.copy()
            dlogits[np.arange(len(targets)), targets] -= 1
            dlogits *= weights.aux_tier / len(targets)
            grads["wTier"] = dlogits.T @ h2[labeled]
            grads["bTier"] = dlogits.sum(axis=0)
            dh2[labeled] += dlogits @ head.params["wTier"]

        if head.aux_local_dim and local_targets is not None:
            targets = np.asarray(local_targets, float)
            mask = (np.ones_like(targets) if local_mask is None
                    else np.asarray(local_mask, float))
            diff = (out["localPred"] - targets) * mask
            denom = max(1.0, mask.sum())
            parts["aux_local"] = float((diff ** 2).sum() / denom)
            dpred = weights.aux_local * 2 * diff / denom
            grads["wLocal"] = dpred.T @ h2
            grads["bLocal"] = dpred.sum(axis=0)
            dh2 += dpred @ head.params["wLocal"]

        if mask2 is not None:
            dh2 = dh2 * mask2
        dpre2 = np.where(pre2 > 0, dh2, 0)
        grads["w2"] = dpre2.T @ h1
        grads["b2"] = dpre2.sum(axis=0)
        dh1 = dpre2 @ head.params["w2"]
        if mask1 is not None:
            dh1 = dh1 * mask1
        dpre1 = np.where(pre1 > 0, dh1, 0)
        grads["w1"] = dpre1.T @ Xc
        grads["b1"] = dpre1.sum(axis=0)

        total = combined_loss(parts, weights)
        history.append({"epoch": epoch, "loss": total, **parts})
        if total < best_loss:
            best_loss = total
            best = {k: v.copy() for k, v in head.params.items()}

        for k, param in head.params.items():
            grad = grads[k] + (wd * param if k.startswith("w") else 0)
            m_adam[k] = 0.9 * m_adam[k] + 0.1 * grad
            v_adam[k] = 0.999 * v_adam[k] + 0.001 * grad ** 2
            m_hat = m_adam[k] / (1 - 0.9 ** epoch)
            v_hat = v_adam[k] / (1 - 0.999 ** epoch)
            head.params[k] = param - lr * m_hat / (np.sqrt(v_hat) + 1e-8)

    if best is not None:
        head.params = best
    return head, {"bestLoss": best_loss, "epochs": epochs,
                  "finalParts": history[-1] if history else {},
                  "distillation": teacher is not None,
                  "weights": vars(weights)}


def prepare_inputs(samples: list[dict], pairs: list[dict],
                   embedding_only: bool = False,
                   teacher_scores: dict | None = None) -> dict:
    """train.py fusion/정규화를 재사용해 multitask 입력 행렬을 만든다."""
    local_rows = [[(s.get("localFeatures") or {}).get(k)
                   for k in _train.LOCAL_KEYS] for s in samples]
    mean, std = [], []
    for j in range(len(_train.LOCAL_KEYS)):
        vals = [r[j] for r in local_rows if r[j] is not None]
        mean.append(float(np.mean(vals)) if vals else 0.0)
        std.append(float(np.std(vals)) if vals and np.std(vals) > 0 else 1.0)
    mean_a, std_a = np.array(mean), np.array(std)
    X = np.array([_train.fusion(s["embedding"], s.get("localFeatures"),
                                mean_a, std_a, embedding_only)
                  for s in samples])
    index = {s["id"]: i for i, s in enumerate(samples)}
    pair_idx = [(index[p["aId"]], index[p["bId"]], p["label"]) for p in pairs
                if p["aId"] in index and p["bId"] in index]
    tier_idx = np.array([TIER_CLASSES.index(s["aestheticTier"])
                         if s.get("aestheticTier") in TIER_CLASSES else -1
                         for s in samples])
    # aux local target은 fusion에 들어간 정규화 값과 같은 scale
    local_targets = np.zeros((len(samples), len(_train.LOCAL_KEYS)))
    local_mask = np.zeros_like(local_targets)
    for i, s in enumerate(samples):
        for j, k in enumerate(_train.LOCAL_KEYS):
            v = (s.get("localFeatures") or {}).get(k)
            if v is not None and math.isfinite(v):
                local_targets[i, j] = float(np.clip((v - mean[j]) / std[j],
                                                    -5, 5))
                local_mask[i, j] = 1.0
    teacher_z = None
    if teacher_scores:
        if all(s["id"] in teacher_scores for s in samples):
            teacher_z = np.array([float(teacher_scores[s["id"]])
                                  for s in samples])
    return {"X": X, "pairs": pair_idx, "tierIdx": tier_idx,
            "localTargets": local_targets, "localMask": local_mask,
            "teacherZ": teacher_z, "mean": mean, "std": std}
