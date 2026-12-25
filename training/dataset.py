"""학습 데이터셋 manifest / hash / 중복 탐지 / group split (누수 방지).

train.py 입력 형식과 호환:
  {"samples": [{"id","subjectGroupId","gender","aestheticTier",
                "embedding":[512]|null, "localFeatures":{...}|null, ...}],
   "pairs":   [{"aId","bId","label": 1|0.5|0}]}

추가 필드(선택): imagePath, sha256, phash, dhash, split, source,
license, consent (학습 이용 권한 근거 — 없으면 validate가 경고).
원본 이미지·embedding cache는 공개 저장소에 커밋하지 않는다 (.gitignore).

누수 방지 원칙:
- 같은 subjectGroupId(동일 인물/촬영 세션)는 절대 다른 split에 가지 않는다.
- exact 중복(sha256)뿐 아니라 perceptual hash 근접 중복(같은 사진의
  재압축/크롭 변형)도 union-find로 한 클러스터로 묶어 같은 split에 둔다.
- split 후 assert_no_leakage()로 검증한다.

CSV/JSONL import-export: samples와 pairs를 각각 파일로 주고받는다.
embedding/localFeatures 같은 중첩 값은 CSV 셀에 JSON 문자열로 넣는다.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import random
from collections import defaultdict

SPLITS = ("train", "validation", "calibration", "test")
TIERS = ("exceptional", "high", "ordinary", "needs_styling")
GENDERS = ("male", "female")
# dHash(64bit) 해밍 거리 기본 임계값: <=6 이면 근접 중복으로 본다.
DEFAULT_NEAR_DUP_THRESHOLD = 6


# ---------------------------------------------------------------- hash

def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            block = f.read(chunk)
            if not block:
                break
            h.update(block)
    return h.hexdigest()


def _gray_grid(image_path: str, w: int, h: int):
    """EXIF 보정 후 w x h grayscale 픽셀 행렬(list[list[int]]). PIL 필요."""
    import sys
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from encoder import load_image_exif_corrected  # 기존 전처리 재사용
    from PIL import Image

    img = load_image_exif_corrected(image_path).convert("L")
    img = img.resize((w, h), Image.LANCZOS)
    px = list(img.getdata())
    return [px[r * w:(r + 1) * w] for r in range(h)]


def dhash(image_path: str, hash_size: int = 8) -> str:
    """difference hash (기본 64bit, hex 16자). 크롭/재압축에 비교적 강함."""
    grid = _gray_grid(image_path, hash_size + 1, hash_size)
    bits = 0
    for row in grid:
        for c in range(hash_size):
            bits = (bits << 1) | (1 if row[c] > row[c + 1] else 0)
    return f"{bits:0{hash_size * hash_size // 4}x}"


def ahash(image_path: str, hash_size: int = 8) -> str:
    """average hash (기본 64bit, hex)."""
    grid = _gray_grid(image_path, hash_size, hash_size)
    flat = [v for row in grid for v in row]
    mean = sum(flat) / len(flat)
    bits = 0
    for v in flat:
        bits = (bits << 1) | (1 if v > mean else 0)
    return f"{bits:0{hash_size * hash_size // 4}x}"


def hamming_hex(a: str, b: str) -> int:
    if len(a) != len(b):
        raise ValueError(f"hash 길이 불일치: {len(a)} vs {len(b)}")
    return bin(int(a, 16) ^ int(b, 16)).count("1")


def enrich_hashes(samples: list[dict], base_dir: str = ".") -> list[dict]:
    """imagePath가 있는 샘플에 sha256/dhash/ahash를 채운다 (원본 수정 없음)."""
    out = []
    for s in samples:
        s = dict(s)
        path = s.get("imagePath")
        if path:
            full = path if os.path.isabs(path) else os.path.join(base_dir, path)
            if os.path.exists(full):
                s.setdefault("sha256", sha256_file(full))
                s.setdefault("dhash", dhash(full))
                s.setdefault("ahash", ahash(full))
        out.append(s)
    return out


# ------------------------------------------------------------ 중복 탐지

def find_duplicates(samples: list[dict],
                    near_threshold: int = DEFAULT_NEAR_DUP_THRESHOLD) -> dict:
    """exact(sha256) / near(dhash 해밍) 중복 쌍과 클러스터를 반환."""
    exact: dict[str, list[str]] = defaultdict(list)
    for s in samples:
        if s.get("sha256"):
            exact[s["sha256"]].append(s["id"])
    exact_groups = [ids for ids in exact.values() if len(ids) > 1]

    hashed = [s for s in samples if s.get("dhash")]
    near_pairs = []
    for i in range(len(hashed)):
        for j in range(i + 1, len(hashed)):
            d = hamming_hex(hashed[i]["dhash"], hashed[j]["dhash"])
            if d <= near_threshold:
                near_pairs.append({"aId": hashed[i]["id"],
                                   "bId": hashed[j]["id"], "hamming": d})
    return {"exactGroups": exact_groups, "nearPairs": near_pairs,
            "nearThreshold": near_threshold}


class _UnionFind:
    def __init__(self):
        self.parent: dict[str, str] = {}

    def find(self, x: str) -> str:
        self.parent.setdefault(x, x)
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a: str, b: str) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[rb] = ra


def leakage_clusters(samples: list[dict],
                     near_threshold: int = DEFAULT_NEAR_DUP_THRESHOLD
                     ) -> list[list[str]]:
    """함께 움직여야 하는 샘플 클러스터: 같은 subjectGroupId ∪ exact/near 중복."""
    uf = _UnionFind()
    by_group: dict[str, list[str]] = defaultdict(list)
    for s in samples:
        uf.find(s["id"])
        if s.get("subjectGroupId"):
            by_group[s["subjectGroupId"]].append(s["id"])
    for ids in by_group.values():
        for other in ids[1:]:
            uf.union(ids[0], other)
    dup = find_duplicates(samples, near_threshold)
    for group in dup["exactGroups"]:
        for other in group[1:]:
            uf.union(group[0], other)
    for pair in dup["nearPairs"]:
        uf.union(pair["aId"], pair["bId"])
    clusters: dict[str, list[str]] = defaultdict(list)
    for s in samples:
        clusters[uf.find(s["id"])].append(s["id"])
    return sorted((sorted(v) for v in clusters.values()),
                  key=lambda v: (-len(v), v))


# ---------------------------------------------------------------- split

def group_split(samples: list[dict],
                ratios: dict[str, float] | None = None,
                seed: int = 42,
                near_threshold: int = DEFAULT_NEAR_DUP_THRESHOLD
                ) -> dict[str, str]:
    """클러스터 단위 split 배정 {sampleId: split}. 비율은 샘플 수 기준 근사.

    큰 클러스터부터 부족분이 가장 큰 split에 greedy 배정한다.
    """
    ratios = ratios or {"train": 0.7, "validation": 0.1,
                        "calibration": 0.1, "test": 0.1}
    unknown = set(ratios) - set(SPLITS)
    if unknown:
        raise ValueError(f"알 수 없는 split: {sorted(unknown)}")
    total_ratio = sum(ratios.values())
    if total_ratio <= 0:
        raise ValueError("ratios 합이 0 이하")
    ratios = {k: v / total_ratio for k, v in ratios.items() if v > 0}

    clusters = leakage_clusters(samples, near_threshold)
    rng = random.Random(seed)
    # 같은 크기 클러스터끼리는 seed로 섞어 결정적이되 편향을 줄인다.
    rng.shuffle(clusters)
    clusters.sort(key=len, reverse=True)

    n = len(samples)
    target = {k: ratios[k] * n for k in ratios}
    assigned = {k: 0 for k in ratios}
    out: dict[str, str] = {}
    for cluster in clusters:
        split = max(ratios, key=lambda k: target[k] - assigned[k])
        for sid in cluster:
            out[sid] = split
        assigned[split] += len(cluster)
    return out


def apply_split(samples: list[dict], assignment: dict[str, str]) -> list[dict]:
    return [{**s, "split": assignment[s["id"]]} for s in samples]


def assert_no_leakage(samples: list[dict],
                      near_threshold: int = DEFAULT_NEAR_DUP_THRESHOLD
                      ) -> None:
    """split이 배정된 샘플에서 클러스터가 split을 넘나들면 AssertionError."""
    split_of = {s["id"]: s.get("split") for s in samples}
    for cluster in leakage_clusters(samples, near_threshold):
        splits = {split_of[sid] for sid in cluster if split_of[sid]}
        if len(splits) > 1:
            raise AssertionError(
                f"누수: 클러스터 {cluster}가 split {sorted(splits)}에 분산됨")


def split_summary(samples: list[dict]) -> dict:
    counts: dict[str, int] = defaultdict(int)
    groups: dict[str, set] = defaultdict(set)
    for s in samples:
        counts[s.get("split") or "unassigned"] += 1
        if s.get("subjectGroupId"):
            groups[s.get("split") or "unassigned"].add(s["subjectGroupId"])
    return {k: {"samples": counts[k], "subjectGroups": len(groups[k])}
            for k in sorted(counts)}


def pairs_for_split(pairs: list[dict], samples: list[dict],
                    split: str) -> list[dict]:
    """양쪽 모두 해당 split인 pair만 (split 경계를 넘는 pair는 학습 제외)."""
    ids = {s["id"] for s in samples if s.get("split") == split}
    return [p for p in pairs if p["aId"] in ids and p["bId"] in ids]


# ------------------------------------------------------------- manifest

def build_manifest(samples: list[dict], pairs: list[dict],
                   dataset_version: str = "local-dataset",
                   encoder_id: str = "UNKNOWN") -> dict:
    dup = find_duplicates(samples)
    dims = sorted({len(s["embedding"]) for s in samples if s.get("embedding")})
    return {
        "datasetVersion": dataset_version,
        "encoderId": encoder_id,
        "sampleCount": len(samples),
        "pairCount": len(pairs),
        "subjectGroupCount": len({s.get("subjectGroupId") for s in samples
                                  if s.get("subjectGroupId")}),
        "embeddingDims": dims,
        "withEmbedding": sum(1 for s in samples if s.get("embedding")),
        "withImagePath": sum(1 for s in samples if s.get("imagePath")),
        "tierCounts": {t: sum(1 for s in samples
                              if s.get("aestheticTier") == t) for t in TIERS},
        "genderCounts": {g: sum(1 for s in samples if s.get("gender") == g)
                         for g in GENDERS},
        "splits": split_summary(samples),
        "exactDuplicateGroups": len(dup["exactGroups"]),
        "nearDuplicatePairs": len(dup["nearPairs"]),
        "samplesSha256": sha256_bytes(json.dumps(
            [{k: v for k, v in s.items() if k != "embedding"}
             for s in samples], sort_keys=True, ensure_ascii=False
        ).encode()),
    }


def validate_dataset(samples: list[dict], pairs: list[dict],
                     expected_dim: int | None = 512,
                     require_embedding: bool = False) -> dict:
    """오류(errors)와 경고(warnings) 분리. 오류가 있으면 학습 불가."""
    errors, warnings = [], []
    ids = [s.get("id") for s in samples]
    if len(ids) != len(set(ids)):
        errors.append("중복 sample id 존재")
    id_set = set(ids)
    for s in samples:
        sid = s.get("id", "?")
        if not s.get("subjectGroupId"):
            errors.append(f"{sid}: subjectGroupId 없음 (누수 방지 불가)")
        if s.get("gender") not in GENDERS:
            warnings.append(f"{sid}: gender={s.get('gender')!r} (male/female 아님)")
        if s.get("aestheticTier") not in TIERS:
            warnings.append(f"{sid}: aestheticTier={s.get('aestheticTier')!r}")
        emb = s.get("embedding")
        if emb is None:
            if require_embedding:
                errors.append(f"{sid}: embedding 없음")
        elif expected_dim is not None and len(emb) != expected_dim:
            errors.append(f"{sid}: embedding dim {len(emb)} != {expected_dim}")
        elif any(not isinstance(x, (int, float)) or x != x or
                 x in (float("inf"), float("-inf")) for x in emb):
            errors.append(f"{sid}: embedding에 NaN/Inf/비숫자")
        if not (s.get("consent") or s.get("license")):
            warnings.append(f"{sid}: 학습 이용 권한(consent/license) 미기록")
    for p in pairs:
        if p.get("aId") not in id_set or p.get("bId") not in id_set:
            errors.append(f"pair {p}: 존재하지 않는 sample 참조")
        if p.get("aId") == p.get("bId"):
            errors.append(f"pair {p}: 자기 자신과의 비교")
        if p.get("label") not in (0, 0.5, 1):
            errors.append(f"pair {p}: label은 0/0.5/1")
    # split 누수는 오류로 승격
    if any(s.get("split") for s in samples):
        try:
            assert_no_leakage(samples)
        except AssertionError as e:
            errors.append(str(e))
    return {"ok": not errors, "errors": errors, "warnings": warnings,
            "sampleCount": len(samples), "pairCount": len(pairs)}


# --------------------------------------------------------- CSV / JSONL

_SAMPLE_COLUMNS = ["id", "subjectGroupId", "gender", "aestheticTier",
                   "split", "imagePath", "sha256", "dhash", "ahash",
                   "source", "license", "consent", "embedding",
                   "localFeatures"]
_PAIR_COLUMNS = ["aId", "bId", "label"]


def _csv_cell(value):
    if value is None:
        return ""
    if isinstance(value, (list, dict)):
        return json.dumps(value)
    return value


def _parse_cell(text: str):
    if text == "":
        return None
    if text[0] in "[{":
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return text
    return text


def export_csv(rows: list[dict], path: str, kind: str = "samples") -> None:
    base = _SAMPLE_COLUMNS if kind == "samples" else _PAIR_COLUMNS
    extra = sorted({k for r in rows for k in r} - set(base))
    columns = base + extra
    with open(path, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=columns)
        writer.writeheader()
        for r in rows:
            writer.writerow({c: _csv_cell(r.get(c)) for c in columns})


def import_csv(path: str, kind: str = "samples") -> list[dict]:
    with open(path, encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    out = []
    for r in rows:
        row = {k: _parse_cell(v) for k, v in r.items() if v not in (None, "")}
        if kind == "pairs" and "label" in row:
            row["label"] = float(row["label"])
            if row["label"] in (0.0, 1.0):
                row["label"] = int(row["label"])
        out.append(row)
    return out


def export_jsonl(rows: list[dict], path: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def import_jsonl(path: str) -> list[dict]:
    rows = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def load_dataset(path: str) -> dict:
    """dataset.json / samples.jsonl(+같은 폴더 pairs.jsonl) / samples.csv 로드."""
    if path.endswith(".json"):
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return {"samples": data.get("samples", []),
                "pairs": data.get("pairs", [])}
    if path.endswith(".jsonl"):
        samples = import_jsonl(path)
        pairs_path = os.path.join(os.path.dirname(path), "pairs.jsonl")
        pairs = import_jsonl(pairs_path) if os.path.exists(pairs_path) else []
        return {"samples": samples, "pairs": pairs}
    if path.endswith(".csv"):
        samples = import_csv(path, "samples")
        pairs_path = os.path.join(os.path.dirname(path), "pairs.csv")
        pairs = (import_csv(pairs_path, "pairs")
                 if os.path.exists(pairs_path) else [])
        return {"samples": samples, "pairs": pairs}
    raise ValueError(f"지원하지 않는 dataset 형식: {path} (.json/.jsonl/.csv)")


def save_dataset(data: dict, path: str) -> None:
    if path.endswith(".json"):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        return
    if path.endswith(".jsonl"):
        export_jsonl(data["samples"], path)
        export_jsonl(data.get("pairs", []),
                     os.path.join(os.path.dirname(path), "pairs.jsonl"))
        return
    if path.endswith(".csv"):
        export_csv(data["samples"], path, "samples")
        export_csv(data.get("pairs", []),
                   os.path.join(os.path.dirname(path), "pairs.csv"), "pairs")
        return
    raise ValueError(f"지원하지 않는 dataset 형식: {path}")


def dataset_to_csv_text(rows: list[dict], kind: str = "samples") -> str:
    buf = io.StringIO()
    base = _SAMPLE_COLUMNS if kind == "samples" else _PAIR_COLUMNS
    writer = csv.DictWriter(buf, fieldnames=base)
    writer.writeheader()
    for r in rows:
        writer.writerow({c: _csv_cell(r.get(c)) for c in base})
    return buf.getvalue()
