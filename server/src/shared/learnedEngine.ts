// 학습형 느좋력 엔진 (neujoh-learned-1.0.0) — 순수 함수 모듈.
//
// 구조: Frozen Vision Encoder(CLIP ViT-B/32, 512d) embedding +
// MediaPipe 저차원 feature 8 + validity mask 8 = 528d fusion 위에
// Prototype / Linear pairwise head / 경량 MLP head를 비교한다.
// 채점에 유료 VLM 호출은 없다. VLM은 Advisor 전용이다.
//
// 이 모듈은 학습·추론·평가·calibration의 수학만 담당한다. 실제
// 학습 사진이 없으면 어떤 성능 수치도 여기서 주장하지 않는다.
// 합성 데이터는 기능 테스트 전용이다.

export const LEARNED_ENGINE_VERSION = "neujoh-learned-1.0.0";
export const ENCODER_ID = "clip-vit-b-32";
export const ENCODER_DIM = 512;
export const FEATURE_SCHEMA_VERSION = "learned-features-1.0.0";
export const PREPROCESSING_VERSION = "learned-preprocess-1.0.0";

/** 저차원 로컬 feature 8종. 이상적 비율 하드코딩 없음 — 학습이 가중치를 정한다. */
export const LOCAL_FEATURE_KEYS = [
  "faceAspectRatio",
  "jawToCheekRatio",
  "eyeSpacingRatio",
  "midLowerFaceRatio",
  "rednessAreaRatio",
  "blemishAreaRatio",
  "skinTexture",
  "glossDeviation",
] as const;
export type LocalFeatureKey = (typeof LOCAL_FEATURE_KEYS)[number];
export const LOCAL_FEATURE_DIM = LOCAL_FEATURE_KEYS.length; // 8
export const FUSION_DIM = ENCODER_DIM + LOCAL_FEATURE_DIM * 2; // 528

export interface MeasuredFeature {
  value: number | null;
  reliability: number; // 0..1
  valid: boolean;
  reasons: string[];
}

export type Gender = "male" | "female";
export type AestheticTier =
  | "exceptional"
  | "high"
  | "ordinary"
  | "needs_styling"
  | "unlabeled";

export interface TrainingSample {
  id: string;
  imageRef: string;
  subjectGroupId: string;
  gender: Gender;
  aestheticTier: AestheticTier;
  styleTags: string[];
  sourceType: string;
  usagePermission: string;
  embeddingVersion: string | null;
  featureVersion: string | null;
  createdAt: string;
}

/** tier별 목표 점수 구간 (제품상 기준, 객관적 외모 등급 아님). */
export const TIER_BANDS: Record<
  Exclude<AestheticTier, "unlabeled">,
  { lower: number; upper: number }
> = {
  exceptional: { lower: 95, upper: 100 },
  high: { lower: 85, upper: 94 },
  ordinary: { lower: 70, upper: 84 },
  needs_styling: { lower: 0, upper: 69 },
};

export type EngineMode = "legacy" | "prototype" | "learned";
export function resolveEngineMode(raw: string | undefined): EngineMode {
  if (raw === "prototype" || raw === "learned") return raw;
  return "legacy";
}

// ---------- 기본 수학 ----------

export function isFiniteVec(v: readonly number[]): boolean {
  return v.every((x) => Number.isFinite(x));
}

export function l2Normalize(v: readonly number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  if (!Number.isFinite(norm) || norm === 0) return v.map(() => 0);
  return v.map((x) => x / norm);
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function sigmoid(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

function meanVec(vecs: readonly (readonly number[])[]): number[] {
  if (vecs.length === 0) return [];
  const dim = vecs[0]!.length;
  const out = new Array(dim).fill(0);
  for (const v of vecs) for (let i = 0; i < dim; i++) out[i] += v[i] ?? 0;
  return out.map((x) => x / vecs.length);
}

// ---------- Feature Fusion ----------

export interface NormalizationStats {
  mean: number[]; // LOCAL_FEATURE_DIM
  std: number[];
}

export function computeNormalization(
  rows: readonly (readonly (number | null)[])[],
): NormalizationStats {
  const mean: number[] = [];
  const std: number[] = [];
  for (let j = 0; j < LOCAL_FEATURE_DIM; j++) {
    const vals = rows
      .map((r) => r[j])
      .filter((v): v is number => v != null && Number.isFinite(v));
    if (vals.length === 0) {
      mean.push(0);
      std.push(1);
      continue;
    }
    const m = vals.reduce((s, x) => s + x, 0) / vals.length;
    const varSum = vals.reduce((s, x) => s + (x - m) ** 2, 0) / vals.length;
    mean.push(m);
    std.push(Math.sqrt(varSum) || 1);
  }
  return { mean, std };
}

/**
 * x = concat(normalized embedding, standardized local features, validity mask)
 * 결측 feature는 표준화 공간 0(=평균)으로 채우고 mask 0으로 구분한다.
 * embedding 차원이 다르면 throw — 조용한 오채점 방지.
 */
export function buildFusionVector(
  embedding: readonly number[],
  features: Partial<Record<LocalFeatureKey, MeasuredFeature>>,
  stats: NormalizationStats,
  opts: { embeddingOnly?: boolean } = {},
): number[] {
  if (embedding.length !== ENCODER_DIM || !isFiniteVec(embedding)) {
    throw new Error(
      `embedding must be ${ENCODER_DIM}d finite, got ${embedding.length}`,
    );
  }
  const emb = l2Normalize(embedding);
  if (opts.embeddingOnly) {
    return [...emb, ...new Array(LOCAL_FEATURE_DIM * 2).fill(0)];
  }
  const local: number[] = [];
  const mask: number[] = [];
  LOCAL_FEATURE_KEYS.forEach((key, j) => {
    const f = features[key];
    const usable =
      f != null && f.valid && f.value != null && Number.isFinite(f.value);
    if (usable) {
      const z = (f.value! - (stats.mean[j] ?? 0)) / (stats.std[j] || 1);
      local.push(Math.max(-5, Math.min(5, z)) * clamp01(f.reliability));
      mask.push(1);
    } else {
      local.push(0);
      mask.push(0);
    }
  });
  const x = [...emb, ...local, ...mask];
  if (!isFiniteVec(x)) throw new Error("fusion vector contains non-finite");
  return x;
}

export function clamp01(x: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
}

// ---------- Prototype (Stage 1) ----------

export interface PrototypeModel {
  kind: "prototype";
  /** 성별별 prototype. 없으면 common 사용. */
  positive: Partial<Record<Gender, number[]>> & { common?: number[] };
  ordinary: Partial<Record<Gender, number[]>> & { common?: number[] };
  counts: { positive: number; ordinary: number };
}

export function buildPrototype(
  samples: readonly { gender: Gender; tier: AestheticTier; embedding: readonly number[] }[],
): PrototypeModel {
  const pos = samples.filter(
    (s) => s.tier === "exceptional" || s.tier === "high",
  );
  const ord = samples.filter(
    (s) => s.tier === "ordinary" || s.tier === "needs_styling",
  );
  const byGender = (
    list: typeof pos,
  ): PrototypeModel["positive"] => {
    const out: PrototypeModel["positive"] = {};
    if (list.length > 0)
      out.common = l2Normalize(meanVec(list.map((s) => l2Normalize(s.embedding))));
    for (const g of ["male", "female"] as Gender[]) {
      const sub = list.filter((s) => s.gender === g);
      if (sub.length > 0)
        out[g] = l2Normalize(meanVec(sub.map((s) => l2Normalize(s.embedding))));
    }
    return out;
  };
  return {
    kind: "prototype",
    positive: byGender(pos),
    ordinary: byGender(ord),
    counts: { positive: pos.length, ordinary: ord.length },
  };
}

/** z = cos(e, p_pos) - cos(e, p_ord). prototype 없으면 null. */
export function prototypeRawScore(
  model: PrototypeModel,
  embedding: readonly number[],
  gender: Gender,
): number | null {
  const pos = model.positive[gender] ?? model.positive.common;
  const ord = model.ordinary[gender] ?? model.ordinary.common;
  if (!pos || !ord) return null;
  const e = l2Normalize(embedding);
  return cosine(e, pos) - cosine(e, ord);
}

// ---------- Scoring Heads (Stage 2/3) ----------

export interface LinearHead {
  kind: "linear";
  weights: number[]; // FUSION_DIM
  bias: number; // pairwise에서는 상쇄 — calibration에서 절대 기준 결정
}

export interface MlpHead {
  kind: "mlp";
  w1: number[][]; // [64][input]
  b1: number[];
  w2: number[][]; // [16][64]
  b2: number[];
  w3: number[]; // [16]
  b3: number;
}

export type ScoringHead = LinearHead | MlpHead;

export function headRawScore(head: ScoringHead, x: readonly number[]): number {
  if (head.kind === "linear") {
    let z = head.bias;
    for (let i = 0; i < head.weights.length; i++)
      z += head.weights[i]! * (x[i] ?? 0);
    return z;
  }
  const relu = (v: number) => Math.max(0, v);
  const h1 = head.w1.map((row, r) =>
    relu(head.b1[r]! + row.reduce((s, w, i) => s + w * (x[i] ?? 0), 0)),
  );
  const h2 = head.w2.map((row, r) =>
    relu(head.b2[r]! + row.reduce((s, w, i) => s + w * (h1[i] ?? 0), 0)),
  );
  return head.b3 + head.w3.reduce((s, w, i) => s + w * (h2[i] ?? 0), 0);
}

export function headParamCount(head: ScoringHead): number {
  if (head.kind === "linear") return head.weights.length + 1;
  return (
    head.w1.length * (head.w1[0]?.length ?? 0) +
    head.b1.length +
    head.w2.length * (head.w2[0]?.length ?? 0) +
    head.b2.length +
    head.w3.length +
    1
  );
}

// ---------- Loss ----------

/** Pairwise BCEWithLogits. label 1=A 우세, 0.5=비슷, 0=B 우세. */
export function pairwiseLoss(zA: number, zB: number, label: number): number {
  const d = zA - zB;
  // 수치 안정형 BCE: max(d,0) - d*label + log(1+exp(-|d|))
  return Math.max(d, 0) - d * label + Math.log1p(Math.exp(-Math.abs(d)));
}

/** Anchor interval loss: 목표 구간 밖에서만 벌점. */
export function anchorLoss(score: number, tier: AestheticTier): number {
  if (tier === "unlabeled") return 0;
  const { lower, upper } = TIER_BANDS[tier];
  const below = Math.max(0, lower - score);
  const above = Math.max(0, score - upper);
  return below * below + above * above;
}

// ---------- Calibration ----------

export type Calibration =
  | { kind: "sigmoid"; center: number; temperature: number; version: string }
  | {
      kind: "piecewise";
      points: { z: number; score: number }[]; // z 오름차순, score 단조
      version: string;
    };

export const DEFAULT_CALIBRATION: Calibration = {
  kind: "sigmoid",
  center: 0,
  temperature: 1,
  version: "calibration-default-1.0.0",
};

export function calibrate(cal: Calibration, z: number): number {
  if (!Number.isFinite(z)) return 0;
  if (cal.kind === "sigmoid") {
    const t = cal.temperature > 0 ? cal.temperature : 1;
    return clampScore(100 * sigmoid((z - cal.center) / t));
  }
  const pts = cal.points;
  if (pts.length === 0) return 0;
  if (z <= pts[0]!.z) return clampScore(pts[0]!.score);
  for (let i = 1; i < pts.length; i++) {
    if (z <= pts[i]!.z) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const t = b.z === a.z ? 0 : (z - a.z) / (b.z - a.z);
      return clampScore(a.score + t * (b.score - a.score));
    }
  }
  return clampScore(pts[pts.length - 1]!.score);
}

export function clampScore(s: number): number {
  return Math.max(0, Math.min(100, Number.isFinite(s) ? s : 0));
}

/**
 * Calibration set(학습과 분리)에서 sigmoid center/temperature를
 * tier 구간 중심에 맞추는 단순 grid 탐색. 데이터 부족 시 기본값 유지.
 */
export function fitSigmoidCalibration(
  rows: readonly { z: number; tier: AestheticTier }[],
  version = "calibration-fit-1.0.0",
): Calibration {
  const labeled = rows.filter((r) => r.tier !== "unlabeled");
  if (labeled.length < 8) return { ...DEFAULT_CALIBRATION, version };
  let best = { center: 0, temperature: 1, err: Infinity };
  const zs = labeled.map((r) => r.z);
  const lo = Math.min(...zs);
  const hi = Math.max(...zs);
  for (let ci = 0; ci <= 20; ci++) {
    const center = lo + ((hi - lo) * ci) / 20;
    for (const temperature of [0.1, 0.2, 0.35, 0.5, 0.75, 1, 1.5, 2.5]) {
      let err = 0;
      for (const r of labeled) {
        const s = 100 * sigmoid((r.z - center) / temperature);
        err += anchorLoss(s, r.tier);
      }
      if (err < best.err) best = { center, temperature, err };
    }
  }
  return {
    kind: "sigmoid",
    center: best.center,
    temperature: best.temperature,
    version,
  };
}

// ---------- 학습 (Linear / MLP, 결정적) ----------

export interface TrainConfig {
  learningRate: number;
  weightDecay: number;
  epochs: number;
  seed: number;
  lambdaAnchor: number;
  earlyStoppingPatience: number;
}

export const DEFAULT_TRAIN_CONFIG: TrainConfig = {
  learningRate: 0.05,
  weightDecay: 1e-4,
  epochs: 200,
  seed: 42,
  lambdaAnchor: 0.01,
  earlyStoppingPatience: 30,
};

/** 결정적 PRNG (mulberry32) — 동일 seed 동일 결과. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PairExample {
  xA: number[];
  xB: number[];
  label: number; // 1 | 0.5 | 0
}
export interface AnchorExample {
  x: number[];
  tier: AestheticTier;
}

export interface TrainResult<H extends ScoringHead> {
  head: H;
  epochsRun: number;
  finalLoss: number;
  history: number[];
}

/**
 * Linear head pairwise 학습 (full-batch GD + L2 + anchor).
 * bias는 pairwise에서 상쇄되므로 0으로 고정한다.
 */
export function trainLinearHead(
  pairs: readonly PairExample[],
  anchors: readonly AnchorExample[],
  calibration: Calibration,
  config: TrainConfig = DEFAULT_TRAIN_CONFIG,
  inputDim: number = FUSION_DIM,
): TrainResult<LinearHead> {
  const w = new Array(inputDim).fill(0);
  const history: number[] = [];
  let bestLoss = Infinity;
  let bestW = [...w];
  let stale = 0;
  let epochsRun = 0;
  for (let epoch = 0; epoch < config.epochs; epoch++) {
    epochsRun = epoch + 1;
    const grad = new Array(inputDim).fill(0);
    let loss = 0;
    for (const p of pairs) {
      const zA = dot(w, p.xA);
      const zB = dot(w, p.xB);
      loss += pairwiseLoss(zA, zB, p.label);
      const d = sigmoid(zA - zB) - p.label; // dL/d(zA-zB)
      for (let i = 0; i < inputDim; i++)
        grad[i] += (d * ((p.xA[i] ?? 0) - (p.xB[i] ?? 0))) / Math.max(1, pairs.length);
    }
    if (pairs.length > 0) loss /= pairs.length;
    // anchor: score 공간 interval loss를 z 공간으로 근사 미분
    let anchorTotal = 0;
    for (const a of anchors) {
      if (a.tier === "unlabeled") continue;
      const z = dot(w, a.x);
      const score = calibrate(calibration, z);
      const l = anchorLoss(score, a.tier);
      anchorTotal += l;
      if (l > 0) {
        const { lower, upper } = TIER_BANDS[a.tier];
        const dScore = score < lower ? -2 * (lower - score) : 2 * (score - upper);
        const dCal =
          calibration.kind === "sigmoid"
            ? (score / 100) * (1 - score / 100) * (100 / Math.max(0.01, calibration.temperature))
            : 1;
        const coeff =
          (config.lambdaAnchor * dScore * dCal) / Math.max(1, anchors.length) / 100;
        for (let i = 0; i < inputDim; i++) grad[i] += coeff * (a.x[i] ?? 0);
      }
    }
    loss += config.lambdaAnchor * (anchorTotal / Math.max(1, anchors.length)) / 100;
    for (let i = 0; i < inputDim; i++) {
      grad[i] += config.weightDecay * w[i]!;
      w[i] -= config.learningRate * grad[i]!;
    }
    history.push(loss);
    if (loss < bestLoss - 1e-9) {
      bestLoss = loss;
      bestW = [...w];
      stale = 0;
    } else if (++stale >= config.earlyStoppingPatience) {
      break;
    }
  }
  return {
    head: { kind: "linear", weights: bestW, bias: 0 },
    epochsRun,
    finalLoss: bestLoss === Infinity ? 0 : bestLoss,
    history,
  };
}

function dot(w: readonly number[], x: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < w.length; i++) s += w[i]! * (x[i] ?? 0);
  return s;
}

/** 경량 MLP (input→64→16→1, dropout은 학습 시에만 — 추론 결정적). */
export function initMlpHead(inputDim: number, seed: number): MlpHead {
  const rand = mulberry32(seed);
  const init = (fanIn: number) => () =>
    (rand() * 2 - 1) * Math.sqrt(2 / fanIn);
  const matrix = (rows: number, cols: number) =>
    Array.from({ length: rows }, () => Array.from({ length: cols }, init(cols)));
  return {
    kind: "mlp",
    w1: matrix(64, inputDim),
    b1: new Array(64).fill(0),
    w2: matrix(16, 64),
    b2: new Array(16).fill(0),
    w3: Array.from({ length: 16 }, init(16)),
    b3: 0,
  };
}

/**
 * MLP pairwise 학습 (full-batch backprop, dropout 0.2, L2).
 * 소규모 데이터 과적합 주의 — validation 개선 없으면 Linear 유지가 원칙.
 */
export function trainMlpHead(
  pairs: readonly PairExample[],
  config: TrainConfig = DEFAULT_TRAIN_CONFIG,
  inputDim: number = FUSION_DIM,
): TrainResult<MlpHead> {
  const head = initMlpHead(inputDim, config.seed);
  const rand = mulberry32(config.seed + 1);
  const history: number[] = [];
  let bestLoss = Infinity;
  let best = structuredClone(head);
  let stale = 0;
  let epochsRun = 0;

  const forward = (x: readonly number[], train: boolean) => {
    const drop = (v: number) =>
      train && rand() < 0.2 ? 0 : v / (train ? 0.8 : 1);
    const pre1 = head.w1.map(
      (row, r) => head.b1[r]! + row.reduce((s, w, i) => s + w * (x[i] ?? 0), 0),
    );
    const h1 = pre1.map((v) => drop(Math.max(0, v)));
    const pre2 = head.w2.map(
      (row, r) => head.b2[r]! + row.reduce((s, w, i) => s + w * h1[i]!, 0),
    );
    const h2 = pre2.map((v) => drop(Math.max(0, v)));
    const z = head.b3 + head.w3.reduce((s, w, i) => s + w * h2[i]!, 0);
    return { pre1, h1, pre2, h2, z };
  };

  for (let epoch = 0; epoch < config.epochs; epoch++) {
    epochsRun = epoch + 1;
    // gradient 누적 버퍼
    const gW1 = head.w1.map((r) => r.map(() => 0));
    const gB1 = head.b1.map(() => 0);
    const gW2 = head.w2.map((r) => r.map(() => 0));
    const gB2 = head.b2.map(() => 0);
    const gW3 = head.w3.map(() => 0);
    let loss = 0;

    const backward = (
      x: readonly number[],
      f: ReturnType<typeof forward>,
      dz: number,
    ) => {
      for (let i = 0; i < 16; i++) gW3[i]! += dz * f.h2[i]!;
      const dh2 = head.w3.map((w, i) => (f.pre2[i]! > 0 ? dz * w : 0));
      for (let r = 0; r < 16; r++) {
        gB2[r]! += dh2[r]!;
        for (let i = 0; i < 64; i++) gW2[r]![i]! += dh2[r]! * f.h1[i]!;
      }
      const dh1 = new Array(64).fill(0);
      for (let r = 0; r < 16; r++)
        for (let i = 0; i < 64; i++) dh1[i] += dh2[r]! * head.w2[r]![i]!;
      for (let r = 0; r < 64; r++) {
        const d = f.pre1[r]! > 0 ? dh1[r] : 0;
        gB1[r]! += d;
        for (let i = 0; i < inputDim; i++) gW1[r]![i]! += d * (x[i] ?? 0);
      }
    };

    for (const p of pairs) {
      const fA = forward(p.xA, true);
      const fB = forward(p.xB, true);
      loss += pairwiseLoss(fA.z, fB.z, p.label);
      const d = (sigmoid(fA.z - fB.z) - p.label) / Math.max(1, pairs.length);
      backward(p.xA, fA, d);
      backward(p.xB, fB, -d);
    }
    if (pairs.length > 0) loss /= pairs.length;

    const lr = config.learningRate;
    const wd = config.weightDecay;
    const upd = (w: number[][], g: number[][]) =>
      w.forEach((row, r) =>
        row.forEach((_, i) => {
          row[i] = row[i]! - lr * (g[r]![i]! + wd * row[i]!);
        }),
      );
    upd(head.w1, gW1);
    upd(head.w2, gW2);
    head.b1.forEach((_, i) => (head.b1[i]! -= lr * gB1[i]!));
    head.b2.forEach((_, i) => (head.b2[i]! -= lr * gB2[i]!));
    head.w3.forEach((_, i) => (head.w3[i] = head.w3[i]! - lr * (gW3[i]! + wd * head.w3[i]!)));
    history.push(loss);
    if (loss < bestLoss - 1e-9) {
      bestLoss = loss;
      best = structuredClone(head);
      stale = 0;
    } else if (++stale >= config.earlyStoppingPatience) break;
  }
  return {
    head: best,
    epochsRun,
    finalLoss: bestLoss === Infinity ? 0 : bestLoss,
    history,
  };
}

// ---------- 평가 ----------

export function pairwiseAccuracy(
  rows: readonly { zA: number; zB: number; label: number }[],
): number | null {
  const decisive = rows.filter((r) => r.label !== 0.5);
  if (decisive.length === 0) return null;
  let correct = 0;
  for (const r of decisive) {
    const pred = r.zA > r.zB ? 1 : r.zA < r.zB ? 0 : 0.5;
    if (pred === r.label) correct++;
    else if (pred === 0.5) correct += 0.5;
  }
  return correct / decisive.length;
}

function ranks(values: readonly number[]): number[] {
  const order = values
    .map((v, i) => ({ v, i }))
    .sort((a, b) => a.v - b.v);
  const out = new Array(values.length).fill(0);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1]!.v === order[i]!.v) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out[order[k]!.i] = avg;
    i = j + 1;
  }
  return out;
}

export function spearman(a: readonly number[], b: readonly number[]): number | null {
  if (a.length !== b.length || a.length < 3) return null;
  const ra = ranks(a);
  const rb = ranks(b);
  const ma = ra.reduce((s, x) => s + x, 0) / ra.length;
  const mb = rb.reduce((s, x) => s + x, 0) / rb.length;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    num += (ra[i]! - ma) * (rb[i]! - mb);
    da += (ra[i]! - ma) ** 2;
    db += (rb[i]! - mb) ** 2;
  }
  if (da === 0 || db === 0) return null;
  return num / Math.sqrt(da * db);
}

export function kendallTau(a: readonly number[], b: readonly number[]): number | null {
  if (a.length !== b.length || a.length < 3) return null;
  let conc = 0;
  let disc = 0;
  for (let i = 0; i < a.length; i++)
    for (let j = i + 1; j < a.length; j++) {
      const s = Math.sign(a[i]! - a[j]!) * Math.sign(b[i]! - b[j]!);
      if (s > 0) conc++;
      else if (s < 0) disc++;
    }
  if (conc + disc === 0) return null;
  return (conc - disc) / (conc + disc);
}

/** subjectGroupId 단위 split — 동일 인물 누수 방지. 결정적(seed). */
export function splitBySubject<T extends { subjectGroupId: string }>(
  samples: readonly T[],
  seed = 42,
  ratios = { train: 0.6, validation: 0.15, calibration: 0.15, test: 0.1 },
): { train: T[]; validation: T[]; calibration: T[]; test: T[] } {
  const groups = [...new Set(samples.map((s) => s.subjectGroupId))];
  const rand = mulberry32(seed);
  for (let i = groups.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [groups[i], groups[j]] = [groups[j]!, groups[i]!];
  }
  const n = groups.length;
  const nTrain = Math.floor(n * ratios.train);
  const nVal = Math.floor(n * ratios.validation);
  const nCal = Math.floor(n * ratios.calibration);
  const assign = new Map<string, keyof typeof ratios>();
  groups.forEach((g, i) => {
    assign.set(
      g,
      i < nTrain
        ? "train"
        : i < nTrain + nVal
          ? "validation"
          : i < nTrain + nVal + nCal
            ? "calibration"
            : "test",
    );
  });
  const out = { train: [] as T[], validation: [] as T[], calibration: [] as T[], test: [] as T[] };
  for (const s of samples) out[assign.get(s.subjectGroupId)!].push(s);
  return out;
}

/** Active learning: 모델 점수 차가 작은 쌍 우선 (uncertainty sampling). */
export function suggestPairs<T extends { id: string; z: number }>(
  items: readonly T[],
  existing: ReadonlySet<string>,
  limit = 20,
): { aId: string; bId: string; gap: number }[] {
  const out: { aId: string; bId: string; gap: number }[] = [];
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++) {
      const key = `${items[i]!.id}|${items[j]!.id}`;
      const rev = `${items[j]!.id}|${items[i]!.id}`;
      if (existing.has(key) || existing.has(rev)) continue;
      out.push({
        aId: items[i]!.id,
        bId: items[j]!.id,
        gap: Math.abs(items[i]!.z - items[j]!.z),
      });
    }
  return out.sort((a, b) => a.gap - b.gap).slice(0, limit);
}

// ---------- 모델 Artifact ----------

export interface ModelArtifact {
  manifest: {
    modelVersion: string;
    encoderId: string;
    encoderRevision: string;
    encoderChecksum: string;
    featureSchemaVersion: string;
    preprocessingVersion: string;
    headArchitecture: "prototype" | "linear" | "mlp";
    embeddingOnly: boolean;
    datasetVersion: string;
    calibrationVersion: string;
    trainConfig: TrainConfig | null;
    evaluation: Record<string, number | null>;
    createdAt: string;
    status:
      | "IMPLEMENTATION_COMPLETE"
      | "TRAINING_DATA_REQUIRED"
      | "MODEL_TRAINED"
      | "QUALITY_VALIDATED"
      | "READY_FOR_ACTIVATION";
  };
  prototype?: PrototypeModel;
  head?: ScoringHead;
  calibration: Calibration;
  normalization: NormalizationStats;
  checksum: string;
}

/** FNV-1a 기반 경량 checksum (무결성 확인용, 보안 서명 아님). */
export function artifactChecksum(payload: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function sealArtifact(
  artifact: Omit<ModelArtifact, "checksum">,
): ModelArtifact {
  const payload = JSON.stringify(artifact);
  return { ...artifact, checksum: artifactChecksum(payload) };
}

export function verifyArtifact(artifact: ModelArtifact): boolean {
  const { checksum, ...rest } = artifact;
  return artifactChecksum(JSON.stringify(rest)) === checksum;
}

/** 활성 artifact로 채점. 호환 불가/손상 시 null (legacy fallback). */
export function scoreWithArtifact(
  artifact: ModelArtifact,
  embedding: readonly number[],
  features: Partial<Record<LocalFeatureKey, MeasuredFeature>>,
  gender: Gender,
): { score: number; z: number; modelVersion: string } | null {
  if (!verifyArtifact(artifact)) return null;
  if (artifact.manifest.encoderId !== ENCODER_ID) return null;
  if (artifact.manifest.featureSchemaVersion !== FEATURE_SCHEMA_VERSION)
    return null;
  try {
    let z: number | null = null;
    if (artifact.manifest.headArchitecture === "prototype") {
      if (!artifact.prototype) return null;
      z = prototypeRawScore(artifact.prototype, embedding, gender);
    } else {
      if (!artifact.head) return null;
      const x = buildFusionVector(embedding, features, artifact.normalization, {
        embeddingOnly: artifact.manifest.embeddingOnly,
      });
      z = headRawScore(artifact.head, x);
    }
    if (z == null || !Number.isFinite(z)) return null;
    return {
      score: Math.round(calibrate(artifact.calibration, z)),
      z,
      modelVersion: artifact.manifest.modelVersion,
    };
  } catch {
    return null;
  }
}
