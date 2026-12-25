"""평가 지표: pairwise accuracy / Spearman / Kendall / anchor MAE /
반복 측정 SD / ablation 틀.

- 순수 python/numpy. scipy 불필요 (rank/tau 직접 계산).
- train.py의 pairwise_accuracy / TIER_BANDS를 재사용한다.
- 합성 데이터 수치는 기능 테스트일 뿐 품질 검증이 아니다.
- 지표가 정의되지 않는 경우(표본 부족 등)는 None을 반환한다 — 0으로 위장 금지.
"""
from __future__ import annotations

import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import train as _train  # noqa: E402  pairwise_accuracy/TIER_BANDS 재사용

TIER_ORDER = {"needs_styling": 0, "ordinary": 1, "high": 2, "exceptional": 3}


def pairwise_accuracy(rows) -> float | None:
    """rows: [(scoreA, scoreB, label 1|0.5|0)] — train.py 구현 재사용."""
    return _train.pairwise_accuracy(list(rows))


def _ranks(values) -> np.ndarray:
    """평균 순위 (동점은 평균)."""
    values = np.asarray(values, dtype=float)
    order = np.argsort(values, kind="mergesort")
    ranks = np.empty(len(values), dtype=float)
    i = 0
    while i < len(values):
        j = i
        while j + 1 < len(values) and values[order[j + 1]] == values[order[i]]:
            j += 1
        ranks[order[i:j + 1]] = (i + j) / 2.0 + 1.0
        i = j + 1
    return ranks


def spearman(x, y) -> float | None:
    """Spearman rank correlation. 표본 <3 또는 분산 0이면 None."""
    x, y = np.asarray(x, float), np.asarray(y, float)
    if len(x) != len(y):
        raise ValueError("x/y 길이 불일치")
    if len(x) < 3:
        return None
    rx, ry = _ranks(x), _ranks(y)
    if rx.std() == 0 or ry.std() == 0:
        return None
    return float(np.corrcoef(rx, ry)[0, 1])


def kendall_tau_b(x, y) -> float | None:
    """Kendall tau-b (동점 보정). O(n^2) — 평가 표본 규모에서는 충분."""
    x, y = list(x), list(y)
    if len(x) != len(y):
        raise ValueError("x/y 길이 불일치")
    n = len(x)
    if n < 3:
        return None
    concordant = discordant = ties_x = ties_y = 0
    for i in range(n):
        for j in range(i + 1, n):
            dx = (x[i] > x[j]) - (x[i] < x[j])
            dy = (y[i] > y[j]) - (y[i] < y[j])
            if dx == 0 and dy == 0:
                continue
            if dx == 0:
                ties_x += 1
            elif dy == 0:
                ties_y += 1
            elif dx == dy:
                concordant += 1
            else:
                discordant += 1
    denom = np.sqrt((concordant + discordant + ties_x) *
                    (concordant + discordant + ties_y))
    if denom == 0:
        return None
    return float((concordant - discordant) / denom)


def anchor_mae(rows) -> dict:
    """rows: [(score0to100, aestheticTier)].

    intervalMae: tier 밴드 밖으로 벗어난 거리 평균 (밴드 안이면 0).
    midpointMae: 밴드 중간값과의 절대차 평균 (참고용 — 중간값이 정답은 아님).
    inBandRate: 밴드 안에 든 비율.
    """
    labeled = [(float(s), t) for s, t in rows if t in _train.TIER_BANDS]
    if not labeled:
        return {"count": 0, "intervalMae": None, "midpointMae": None,
                "inBandRate": None}
    interval, midpoint, in_band = [], [], 0
    for score, tier in labeled:
        lo, hi = _train.TIER_BANDS[tier]
        interval.append(max(0.0, lo - score) + max(0.0, score - hi))
        midpoint.append(abs(score - (lo + hi) / 2.0))
        in_band += 1 if lo <= score <= hi else 0
    return {"count": len(labeled),
            "intervalMae": float(np.mean(interval)),
            "midpointMae": float(np.mean(midpoint)),
            "inBandRate": in_band / len(labeled)}


def repeat_sd(repeats) -> dict:
    """repeats: {sampleId: [score, ...]} 또는 [[score,...], ...].

    같은 입력 반복 측정(재촬영/재추출 포함) 시 점수 흔들림.
    표본당 SD(ddof=1)의 평균/최대. 반복 2회 미만 샘플은 제외.
    """
    groups = repeats.values() if isinstance(repeats, dict) else repeats
    sds = [float(np.std(g, ddof=1)) for g in groups if len(g) >= 2]
    if not sds:
        return {"samples": 0, "meanSd": None, "maxSd": None}
    return {"samples": len(sds), "meanSd": float(np.mean(sds)),
            "maxSd": float(np.max(sds))}


def score_metrics(samples: list[dict], pairs: list[dict],
                  score_of: dict[str, float],
                  repeats: dict | None = None) -> dict:
    """score_of: {sampleId: 0~100 점수}. 전체 지표 묶음."""
    by_id = {s["id"]: s for s in samples}
    pair_rows = [(score_of[p["aId"]], score_of[p["bId"]], p["label"])
                 for p in pairs
                 if p["aId"] in score_of and p["bId"] in score_of]
    tier_rows = [(score_of[s["id"]], s.get("aestheticTier"))
                 for s in samples if s["id"] in score_of]
    tier_ranked = [(score_of[s["id"]], TIER_ORDER[s["aestheticTier"]])
                   for s in samples
                   if s["id"] in score_of and s.get("aestheticTier") in TIER_ORDER]
    return {
        "sampleCount": len([s for s in samples if s["id"] in score_of]),
        "pairCount": len(pair_rows),
        "pairwiseAccuracy": pairwise_accuracy(pair_rows),
        "spearmanVsTier": spearman([a for a, _ in tier_ranked],
                                   [b for _, b in tier_ranked]),
        "kendallVsTier": kendall_tau_b([a for a, _ in tier_ranked],
                                       [b for _, b in tier_ranked]),
        "anchor": anchor_mae(tier_rows),
        "repeatSd": repeat_sd(repeats) if repeats else None,
        "byGender": {
            g: {
                "pairwiseAccuracy": pairwise_accuracy(
                    [(score_of[p["aId"]], score_of[p["bId"]], p["label"])
                     for p in pairs
                     if p["aId"] in score_of and p["bId"] in score_of
                     and by_id[p["aId"]].get("gender") == g
                     and by_id[p["bId"]].get("gender") == g]),
            } for g in ("male", "female")
        },
    }


def bootstrap_pairwise_ci(rows, n_boot: int = 1000, seed: int = 42,
                          alpha: float = 0.05) -> dict:
    """pairwise accuracy 부트스트랩 신뢰구간 (pair 재표집)."""
    rows = [r for r in rows if r[2] != 0.5]
    if len(rows) < 10:
        return {"count": len(rows), "ci": None,
                "note": "pair 10개 미만 — CI 추정 불가"}
    rng = np.random.default_rng(seed)
    stats = []
    arr = list(rows)
    for _ in range(n_boot):
        idx = rng.integers(0, len(arr), len(arr))
        stats.append(pairwise_accuracy([arr[i] for i in idx]))
    lo, hi = np.quantile(stats, [alpha / 2, 1 - alpha / 2])
    return {"count": len(rows), "point": pairwise_accuracy(rows),
            "ci": [float(lo), float(hi)], "nBoot": n_boot}


# ------------------------------------------------------------- ablation

def ablation_frame(configs: list[dict], run_fn) -> dict:
    """ablation 틀: config 목록을 run_fn(config)->metrics dict 로 실행해 표로.

    예) configs=[{"name":"linear-fusion","arch":"linear","embeddingOnly":False},
                 {"name":"linear-emb-only","arch":"linear","embeddingOnly":True},
                 {"name":"mlp-fusion","arch":"mlp","embeddingOnly":False}]
    run_fn이 예외를 내면 해당 행은 error로 기록하고 나머지는 계속한다.
    """
    rows = []
    for config in configs:
        row = {"config": config}
        try:
            row["metrics"] = run_fn(config)
            row["status"] = "ok"
        except Exception as e:  # ablation 한 행 실패가 전체를 막지 않게
            row["status"] = "error"
            row["error"] = f"{type(e).__name__}: {e}"
        rows.append(row)
    return {"rows": rows,
            "note": "같은 split/같은 평가 pair로 비교할 것. train 지표로 "
                    "ablation 결론을 내지 말 것 (validation/test 사용)."}


def format_ablation_table(result: dict) -> str:
    lines = ["| config | status | pairwiseAcc | spearman | anchorIntervalMae |",
             "|---|---|---|---|---|"]
    for row in result["rows"]:
        name = row["config"].get("name", str(row["config"]))
        if row["status"] != "ok":
            lines.append(f"| {name} | error: {row.get('error','')} | - | - | - |")
            continue
        m = row["metrics"]
        def fmt(v):
            return "-" if v is None else f"{v:.4f}"
        anchor = (m.get("anchor") or {}).get("intervalMae")
        lines.append(f"| {name} | ok | {fmt(m.get('pairwiseAccuracy'))} | "
                     f"{fmt(m.get('spearmanVsTier'))} | {fmt(anchor)} |")
    return "\n".join(lines)
