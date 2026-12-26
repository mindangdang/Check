// 학습형 느좋력 엔진 (neujoh-learned-1.0.0) — 순수 함수 모듈.
//
// 구조: Frozen Vision Encoder embedding (내부 artifact는 CLIP 512d,
// runtime canonical artifact는 Python worker가 encoder 계약으로 검증) +
// 512d embedding 단독 입력 위에 Prototype / Linear / MLP head를 비교한다.
// 하드코딩 외모 feature는 채점 입력에서 제외 (Advisor 용도로만 유지).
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
/** artifact 본문에 넣지 않는 canonical schema 식별자 (기존 artifact 호환). */
export const MODEL_ARTIFACT_SCHEMA_VERSION = "model-artifact-1.0.0";

/** 저차원 로컬 feature 8종. encoderContract가 단일 출처다. */
export { LOCAL_FEATURE_KEYS } from "./encoderContract";
import { LOCAL_FEATURE_KEYS } from "./encoderContract";
export type LocalFeatureKey = (typeof LOCAL_FEATURE_KEYS)[number];
export const LOCAL_FEATURE_DIM = LOCAL_FEATURE_KEYS.length; // 8
export const FUSION_DIM = ENCODER_DIM; // 512 — embedding 단독 (구 528 fusion 폐기)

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

/* ---------- embedding 검증 ---------- */

export type EmbeddingIssueCode =
  | "NOT_ARRAY"
  | "DIMENSION_MISMATCH"
  | "NON_FINITE"
  | "ZERO_VECTOR"
  | "NORM_OUT_OF_RANGE"
  | "INVALID_DEFINITION"
  | "DUPLICATE_KEY";

export interface EmbeddingValidationIssue {
  code: EmbeddingIssueCode;
  path: string;
  message: string;
}

export interface EmbeddingValidationOptions {
  expectedDim?: number;
  /** 사전계산 semantic 벡터처럼 단위 norm이 계약인 경우 true. */
  requireUnitNorm?: boolean;
  /** requireUnitNorm 허용 오차 (float16/양자화 오차 감안 기본 0.01). */
  normTolerance?: number;
  minNorm?: number;
  maxNorm?: number;
}

export type EmbeddingValidation =
  | { ok: true; embedding: number[]; norm: number; issues: [] }
  | {
      ok: false;
      embedding: null;
      norm: number | null;
      issues: EmbeddingValidationIssue[];
    };

/** overflow 없이 L2 norm을 계산한다 (최댓값으로 스케일링). */
export function embeddingNorm(v: readonly number[]): number {
  let scale = 0;
  for (const x of v) scale = Math.max(scale, Math.abs(x));
  if (scale === 0 || !Number.isFinite(scale)) return scale;
  let sum = 0;
  for (const x of v) {
    const scaled = x / scale;
    sum += scaled * scaled;
  }
  return scale * Math.sqrt(sum);
}

/**
 * embedding runtime 검증: 배열·차원·유한성·zero vector·norm 범위.
 * 통과하면 복사본을 돌려준다 (원본 참조 공유 금지).
 */
export function validateEmbedding(
  input: unknown,
  options: EmbeddingValidationOptions = {},
  path = "embedding",
): EmbeddingValidation {
  const issues: EmbeddingValidationIssue[] = [];
  const expectedDim = options.expectedDim ?? ENCODER_DIM;
  const values: unknown[] | null = Array.isArray(input)
    ? input
    : ArrayBuffer.isView(input) && !(input instanceof DataView)
      ? Array.from(input as unknown as ArrayLike<unknown>)
      : null;
  if (!values) {
    return {
      ok: false,
      embedding: null,
      norm: null,
      issues: [{ code: "NOT_ARRAY", path, message: "embedding은 배열이어야 합니다" }],
    };
  }
  if (values.length !== expectedDim) {
    issues.push({
      code: "DIMENSION_MISMATCH",
      path,
      message: `embedding은 ${expectedDim}d여야 합니다 (현재 ${values.length}d)`,
    });
  }
  let finite = true;
  for (let i = 0; i < values.length; i++) {
    const x: unknown = values[i];
    if (typeof x !== "number" || !Number.isFinite(x)) {
      finite = false;
      issues.push({
        code: "NON_FINITE",
        path: `${path}[${i}]`,
        message: "embedding 원소는 유한한 숫자여야 합니다",
      });
      break;
    }
  }
  if (!finite) return { ok: false, embedding: null, norm: null, issues };
  const embedding = [...(values as number[])];
  const norm = embeddingNorm(embedding);
  if (norm === 0) {
    issues.push({
      code: "ZERO_VECTOR",
      path,
      message: "zero vector embedding은 채점에 쓸 수 없습니다",
    });
  } else if (!Number.isFinite(norm)) {
    issues.push({
      code: "NORM_OUT_OF_RANGE",
      path,
      message: "embedding norm이 유한하지 않습니다",
    });
  } else {
    const tolerance = options.normTolerance ?? 0.01;
    if (options.requireUnitNorm && Math.abs(norm - 1) > tolerance) {
      issues.push({
        code: "NORM_OUT_OF_RANGE",
        path,
        message: `단위 norm이어야 합니다 (현재 ${norm})`,
      });
    }
    if (options.minNorm !== undefined && norm < options.minNorm) {
      issues.push({
        code: "NORM_OUT_OF_RANGE",
        path,
        message: `norm이 최소값 ${options.minNorm} 미만입니다`,
      });
    }
    if (options.maxNorm !== undefined && norm > options.maxNorm) {
      issues.push({
        code: "NORM_OUT_OF_RANGE",
        path,
        message: `norm이 최대값 ${options.maxNorm} 초과입니다`,
      });
    }
  }
  if (issues.length > 0) return { ok: false, embedding: null, norm, issues };
  return { ok: true, embedding, norm, issues: [] };
}

/** 타입 단언 대체용. 유효하지 않으면 null. */
export function parseEmbedding(
  input: unknown,
  options: EmbeddingValidationOptions = {},
): number[] | null {
  const result = validateEmbedding(input, options);
  return result.ok ? result.embedding : null;
}

export function isValidEmbedding(
  input: unknown,
  options: EmbeddingValidationOptions = {},
): input is number[] {
  return validateEmbedding(input, options).ok;
}

export function l2Normalize(v: readonly number[]): number[] {
  const norm = embeddingNorm(v);
  if (!Number.isFinite(norm) || norm === 0) return v.map(() => 0);
  return v.map((x) => x / norm);
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  if (!isFiniteVec(a) || !isFiniteVec(b)) return 0;
  const na = embeddingNorm(a);
  const nb = embeddingNorm(b);
  if (na === 0 || nb === 0 || !Number.isFinite(na) || !Number.isFinite(nb)) {
    return 0;
  }
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += (a[i]! / na) * (b[i]! / nb);
  return Math.max(-1, Math.min(1, dot));
}

/* ---------- semantic feature (사전계산 벡터 내적) ---------- */

export interface SemanticFeatureDefinition {
  key: string;
  /** text encoder 등으로 사전계산한 단위 norm 벡터. */
  vector: readonly number[];
  weight?: number;
}

export interface SemanticFeatureValue {
  key: string;
  /** 정규화된 embedding과 사전계산 벡터의 내적 = cosine (-1..1). */
  similarity: number;
  weight: number;
  weightedSimilarity: number;
}

export type SemanticFeatureResult =
  | {
      ok: true;
      features: Record<string, number>;
      values: SemanticFeatureValue[];
      issues: [];
    }
  | {
      ok: false;
      features: null;
      values: [];
      issues: EmbeddingValidationIssue[];
    };

const SEMANTIC_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/**
 * semantic feature 계산. embedding은 한 번만 정규화하고, 사전계산
 * 벡터는 단위 norm 계약을 검증한 뒤 내적한다. 어느 하나라도
 * 차원·유한성·zero·norm 검증을 통과하지 못하면 전체를 거부한다
 * (일부만 계산해 조용히 채점에 섞지 않는다).
 */
export function computeSemanticFeatures(
  embedding: unknown,
  definitions: readonly SemanticFeatureDefinition[],
  options: { expectedDim?: number; normTolerance?: number } = {},
): SemanticFeatureResult {
  const expectedDim = options.expectedDim ?? ENCODER_DIM;
  const issues: EmbeddingValidationIssue[] = [];
  const checked = validateEmbedding(embedding, { expectedDim });
  if (!checked.ok) issues.push(...checked.issues);
  if (!Array.isArray(definitions) || definitions.length === 0) {
    issues.push({
      code: "INVALID_DEFINITION",
      path: "definitions",
      message: "semantic feature 정의가 비어 있습니다",
    });
  } else if (definitions.length > 256) {
    issues.push({
      code: "INVALID_DEFINITION",
      path: "definitions",
      message: "semantic feature는 최대 256개입니다",
    });
  }
  const seen = new Set<string>();
  const prepared: { key: string; vector: number[]; weight: number }[] = [];
  if (Array.isArray(definitions)) {
    definitions.forEach((definition, i) => {
      const path = `definitions[${i}]`;
      if (!definition || typeof definition !== "object") {
        issues.push({ code: "INVALID_DEFINITION", path, message: "정의는 객체여야 합니다" });
        return;
      }
      const { key, vector, weight = 1 } = definition;
      if (typeof key !== "string" || !SEMANTIC_KEY_RE.test(key)) {
        issues.push({
          code: "INVALID_DEFINITION",
          path: `${path}.key`,
          message: "key 형식이 올바르지 않습니다",
        });
        return;
      }
      if (seen.has(key)) {
        issues.push({
          code: "DUPLICATE_KEY",
          path: `${path}.key`,
          message: `중복 key입니다: ${key}`,
        });
        return;
      }
      seen.add(key);
      if (typeof weight !== "number" || !Number.isFinite(weight)) {
        issues.push({
          code: "NON_FINITE",
          path: `${path}.weight`,
          message: "weight는 유한한 숫자여야 합니다",
        });
        return;
      }
      const checkedVector = validateEmbedding(
        vector,
        {
          expectedDim,
          requireUnitNorm: true,
          normTolerance: options.normTolerance,
        },
        `${path}.vector`,
      );
      if (!checkedVector.ok) {
        issues.push(...checkedVector.issues);
        return;
      }
      prepared.push({ key, vector: checkedVector.embedding, weight });
    });
  }
  if (issues.length > 0 || !checked.ok) {
    return { ok: false, features: null, values: [], issues };
  }
  const unit = l2Normalize(checked.embedding);
  const values = prepared.map(({ key, vector, weight }) => {
    let dot = 0;
    for (let i = 0; i < expectedDim; i++) dot += unit[i]! * vector[i]!;
    const similarity = Math.max(-1, Math.min(1, dot));
    return { key, similarity, weight, weightedSimilarity: similarity * weight };
  });
  const features: Record<string, number> = {};
  for (const value of values) features[value.key] = value.similarity;
  return { ok: true, features, values, issues: [] };
}

/** 단일 semantic feature 내적. 검증 실패 시 null. */
export function computeSemanticFeature(
  embedding: unknown,
  vector: readonly number[],
  options: { expectedDim?: number; normTolerance?: number } = {},
): number | null {
  const result = computeSemanticFeatures(
    embedding,
    [{ key: "semantic", vector }],
    options,
  );
  return result.ok ? result.values[0]!.similarity : null;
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
  const checked = validateEmbedding(embedding);
  if (!checked.ok) {
    throw new Error(
      `invalid embedding: ${checked.issues.map((i) => `${i.code} ${i.message}`).join("; ")}`,
    );
  }
  if (
    !stats ||
    !Array.isArray(stats.mean) ||
    !Array.isArray(stats.std) ||
    stats.mean.length !== LOCAL_FEATURE_DIM ||
    stats.std.length !== LOCAL_FEATURE_DIM ||
    !isFiniteVec(stats.mean) ||
    !isFiniteVec(stats.std) ||
    stats.std.some((s) => s <= 0)
  ) {
    throw new Error("invalid normalization stats");
  }
  void features; void opts;
  const x = l2Normalize(checked.embedding);
  if (!isFiniteVec(x) || embeddingNorm(x) === 0) {
    throw new Error("fusion vector contains non-finite or zero norm");
  }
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
  for (const [i, sample] of samples.entries()) {
    const checked = validateEmbedding(sample?.embedding, {}, `samples[${i}].embedding`);
    if (!checked.ok) {
      throw new Error(
        `invalid prototype sample embedding: ${checked.issues.map((issue) => issue.code).join(", ")}`,
      );
    }
  }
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
    const add = (
      key: Gender | "common",
      sub: readonly (typeof pos)[number][],
    ) => {
      if (sub.length === 0) return;
      const mean = meanVec(sub.map((s) => l2Normalize(s.embedding)));
      // 반대 방향 표본이 상쇄돼 방향이 사라지면 zero prototype을 만들지 않는다.
      if (embeddingNorm(mean) > 1e-12) out[key] = l2Normalize(mean);
    };
    add("common", list);
    for (const g of ["male", "female"] as Gender[]) {
      add(g, list.filter((s) => s.gender === g));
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
  if (!model || model.kind !== "prototype") return null;
  if (gender !== "male" && gender !== "female") return null;
  const checked = validateEmbedding(embedding);
  if (!checked.ok) return null;
  const pos = model.positive?.[gender] ?? model.positive?.common;
  const ord = model.ordinary?.[gender] ?? model.ordinary?.common;
  if (!pos || !ord) return null;
  const checkedPos = validateEmbedding(pos, { requireUnitNorm: true });
  const checkedOrd = validateEmbedding(ord, { requireUnitNorm: true });
  if (!checkedPos.ok || !checkedOrd.ok) return null;
  const e = l2Normalize(checked.embedding);
  const z = cosine(e, checkedPos.embedding) - cosine(e, checkedOrd.embedding);
  return Number.isFinite(z) ? z : null;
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
  if (!Array.isArray(x) || !isFiniteVec(x)) {
    throw new Error("head input must be a finite vector");
  }
  if (head.kind === "linear") {
    if (
      !Array.isArray(head.weights) ||
      head.weights.length === 0 ||
      head.weights.length !== x.length ||
      !isFiniteVec(head.weights) ||
      !Number.isFinite(head.bias)
    ) {
      throw new Error("linear head dimension/finite validation failed");
    }
    let z = head.bias;
    for (let i = 0; i < head.weights.length; i++)
      z += head.weights[i]! * x[i]!;
    if (!Number.isFinite(z)) throw new Error("head score is non-finite");
    return z;
  }
  if (
    head.kind !== "mlp" ||
    !Array.isArray(head.w1) ||
    head.w1.length !== 64 ||
    head.w1.some((row) => !Array.isArray(row) || row.length !== x.length || !isFiniteVec(row)) ||
    !Array.isArray(head.b1) ||
    head.b1.length !== 64 ||
    !isFiniteVec(head.b1) ||
    !Array.isArray(head.w2) ||
    head.w2.length !== 16 ||
    head.w2.some((row) => !Array.isArray(row) || row.length !== 64 || !isFiniteVec(row)) ||
    !Array.isArray(head.b2) ||
    head.b2.length !== 16 ||
    !isFiniteVec(head.b2) ||
    !Array.isArray(head.w3) ||
    head.w3.length !== 16 ||
    !isFiniteVec(head.w3) ||
    !Number.isFinite(head.b3)
  ) {
    throw new Error("mlp head dimension/finite validation failed");
  }
  const relu = (v: number) => Math.max(0, v);
  const h1 = head.w1.map((row, r) =>
    relu(head.b1[r]! + row.reduce((s, w, i) => s + w * x[i]!, 0)),
  );
  const h2 = head.w2.map((row, r) =>
    relu(head.b2[r]! + row.reduce((s, w, i) => s + w * h1[i]!, 0)),
  );
  const z = head.b3 + head.w3.reduce((s, w, i) => s + w * h2[i]!, 0);
  if (!Number.isFinite(z)) throw new Error("head score is non-finite");
  return z;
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

export const MODEL_ARTIFACT_STATUSES = [
  "IMPLEMENTATION_COMPLETE",
  "TRAINING_DATA_REQUIRED",
  "MODEL_TRAINED",
  "QUALITY_VALIDATED",
  "READY_FOR_ACTIVATION",
] as const;
export type ModelArtifactStatus = (typeof MODEL_ARTIFACT_STATUSES)[number];
export type HeadArchitecture = "prototype" | "linear" | "mlp";

export interface ModelArtifactManifest {
  modelVersion: string;
  encoderId: string;
  encoderRevision: string;
  encoderChecksum: string;
  featureSchemaVersion: string;
  preprocessingVersion: string;
  headArchitecture: HeadArchitecture;
  embeddingOnly: boolean;
  datasetVersion: string;
  calibrationVersion: string;
  trainConfig: TrainConfig | null;
  evaluation: Record<string, number | null>;
  createdAt: string;
  status: ModelArtifactStatus;
}

export interface ModelArtifact {
  manifest: ModelArtifactManifest;
  prototype?: PrototypeModel;
  head?: ScoringHead;
  calibration: Calibration;
  normalization: NormalizationStats;
  /**
   * 신규: `sha256:<64 hex>` (canonical JSON 기준).
   * 구 artifact의 8자 FNV-1a hex도 verify에서만 호환한다.
   */
  checksum: string;
}

export type UnsignedModelArtifact = Omit<ModelArtifact, "checksum">;

/* ---------- canonical JSON + SHA-256 (동기, 의존성 없음) ---------- */

/**
 * canonical JSON 직렬화: 객체 key를 사전순으로 정렬하고 배열 순서는
 * 유지한다. undefined·함수·symbol·bigint·비유한 숫자·순환 참조는
 * JSON.stringify처럼 조용히 버리지 않고 throw한다 (checksum 모호성 방지).
 */
export function canonicalJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  const encode = (v: unknown, path: string): string => {
    if (v === null) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") {
      if (!Number.isFinite(v)) {
        throw new TypeError(`canonical JSON: non-finite number at ${path}`);
      }
      return JSON.stringify(v === 0 ? 0 : v);
    }
    if (typeof v === "string") return JSON.stringify(v);
    if (Array.isArray(v)) {
      if (seen.has(v)) throw new TypeError(`canonical JSON: cycle at ${path}`);
      seen.add(v);
      try {
        return `[${v.map((item, i) => encode(item, `${path}[${i}]`)).join(",")}]`;
      } finally {
        seen.delete(v);
      }
    }
    if (typeof v === "object") {
      if (seen.has(v)) throw new TypeError(`canonical JSON: cycle at ${path}`);
      seen.add(v);
      try {
        const record = v as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        return `{${keys
          .map((key) => `${JSON.stringify(key)}:${encode(record[key], `${path}.${key}`)}`)
          .join(",")}}`;
      } finally {
        seen.delete(v);
      }
    }
    throw new TypeError(`canonical JSON: unsupported ${typeof v} at ${path}`);
  };
  return encode(value, "$");
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

/** 동기 SHA-256 hex. WebCrypto 비동기 없이 브라우저/서버 공용으로 쓴다. */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  // 2^53 미만의 길이를 전제로 64-bit big-endian bit length를 쓴다.
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let block = 0; block < paddedLength; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => x.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * 구 FNV-1a checksum. 기존 artifact 검증 호환 전용이며
 * 신규 seal에는 쓰지 않는다.
 */
export function artifactChecksum(payload: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** checksum 필드를 제외한 artifact 본문의 canonical SHA-256 checksum. */
export function canonicalArtifactChecksum(
  artifact: UnsignedModelArtifact,
): string {
  return `sha256:${sha256Hex(canonicalJsonStringify(artifact))}`;
}

export type ArtifactChecksumAlgorithm = "sha256" | "fnv1a-legacy";

/* ---------- artifact canonical schema runtime 검증 ---------- */

export interface ModelArtifactValidationIssue {
  code:
    | "SCHEMA_INVALID_TYPE"
    | "SCHEMA_MISSING_FIELD"
    | "SCHEMA_UNKNOWN_FIELD"
    | "SCHEMA_INVALID_VALUE"
    | "SCHEMA_DIMENSION_MISMATCH"
    | "SEMANTIC_ARTIFACT_INCONSISTENT"
    | "CHECKSUM_MISMATCH"
    | "CHECKSUM_UNSUPPORTED"
    | "INVALID_JSON";
  path: string;
  message: string;
}

export type ModelArtifactValidation =
  | {
      ok: true;
      artifact: ModelArtifact;
      checksumAlgorithm: ArtifactChecksumAlgorithm;
      issues: [];
    }
  | {
      ok: false;
      artifact: null;
      checksumAlgorithm: ArtifactChecksumAlgorithm | null;
      issues: ModelArtifactValidationIssue[];
    };

type ArtifactIssue = ModelArtifactValidationIssue;

function isArtifactRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function artifactIssue(
  issues: ArtifactIssue[],
  code: ArtifactIssue["code"],
  path: string,
  message: string,
): void {
  issues.push({ code, path, message });
}

function checkArtifactKeys(
  issues: ArtifactIssue[],
  obj: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      artifactIssue(issues, "SCHEMA_UNKNOWN_FIELD", `${path}.${key}`, "알 수 없는 필드입니다");
    }
  }
  for (const key of required) {
    if (!(key in obj)) {
      artifactIssue(issues, "SCHEMA_MISSING_FIELD", `${path}.${key}`, "필수 필드가 없습니다");
    }
  }
}

function parseArtifactString(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
  maxLen = 200,
): string {
  if (typeof v !== "string" || v.trim().length === 0) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", path, "비어 있지 않은 문자열이어야 합니다");
    return "";
  }
  if (v.length > maxLen) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", path, `${maxLen}자 이하여야 합니다`);
  }
  return v;
}

function parseArtifactFinite(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
  opts: { min?: number; max?: number; exclusiveMin?: boolean; integer?: boolean } = {},
): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", path, "유한한 숫자여야 합니다");
    return 0;
  }
  if (opts.integer && !Number.isInteger(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", path, "정수여야 합니다");
  }
  if (
    opts.min !== undefined &&
    (opts.exclusiveMin ? v <= opts.min : v < opts.min)
  ) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", path, `범위를 벗어났습니다 (min ${opts.min})`);
  }
  if (opts.max !== undefined && v > opts.max) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", path, `범위를 벗어났습니다 (max ${opts.max})`);
  }
  return v;
}

function parseArtifactVector(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
  expectedDim: number,
  opts: { requireUnitNorm?: boolean; positive?: boolean } = {},
): number[] {
  if (!Array.isArray(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "배열이어야 합니다");
    return [];
  }
  if (v.length !== expectedDim) {
    artifactIssue(
      issues,
      "SCHEMA_DIMENSION_MISMATCH",
      path,
      `${expectedDim}d여야 합니다 (현재 ${v.length}d)`,
    );
  }
  const out: number[] = [];
  for (let i = 0; i < v.length; i++) {
    const x: unknown = v[i];
    if (typeof x !== "number" || !Number.isFinite(x)) {
      artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}[${i}]`, "유한한 숫자여야 합니다");
      out.push(0);
    } else {
      if (opts.positive && x <= 0) {
        artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}[${i}]`, "양수여야 합니다");
      }
      out.push(x);
    }
  }
  if (opts.requireUnitNorm && out.length === expectedDim) {
    const checked = validateEmbedding(out, { expectedDim, requireUnitNorm: true });
    if (!checked.ok) {
      for (const item of checked.issues) {
        artifactIssue(
          issues,
          item.code === "DIMENSION_MISMATCH"
            ? "SCHEMA_DIMENSION_MISMATCH"
            : "SCHEMA_INVALID_VALUE",
          path,
          item.message,
        );
      }
    }
  }
  return out;
}

function parseArtifactVariableVector(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
  maxDim = 8192,
): number[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > maxDim) {
    artifactIssue(
      issues,
      "SCHEMA_DIMENSION_MISMATCH",
      path,
      `1~${maxDim}d 벡터여야 합니다`,
    );
    return Array.isArray(v) ? parseArtifactVector(issues, v, path, v.length) : [];
  }
  return parseArtifactVector(issues, v, path, v.length);
}

function parseArtifactVariableMatrix(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
  rows: number,
): number[][] {
  if (!Array.isArray(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "배열이어야 합니다");
    return [];
  }
  if (v.length !== rows) {
    artifactIssue(
      issues,
      "SCHEMA_DIMENSION_MISMATCH",
      path,
      `${rows}행이어야 합니다 (현재 ${v.length}행)`,
    );
  }
  const first = v[0];
  const cols = Array.isArray(first) ? first.length : 0;
  if (cols === 0 || cols > 8192) {
    artifactIssue(
      issues,
      "SCHEMA_DIMENSION_MISMATCH",
      path,
      "열 수는 1~8192여야 합니다",
    );
  }
  return v.map((row, i) =>
    parseArtifactVector(issues, row, `${path}[${i}]`, cols),
  );
}

function parseArtifactMatrix(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
  rows: number,
  cols: number,
): number[][] {
  if (!Array.isArray(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "배열이어야 합니다");
    return [];
  }
  if (v.length !== rows) {
    artifactIssue(
      issues,
      "SCHEMA_DIMENSION_MISMATCH",
      path,
      `${rows}행이어야 합니다 (현재 ${v.length}행)`,
    );
  }
  return v.map((row, i) => parseArtifactVector(issues, row, `${path}[${i}]`, cols));
}

const ARTIFACT_ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const EVALUATION_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

function parseTrainConfig(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
): TrainConfig | null {
  if (v === null) return null;
  if (!isArtifactRecord(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "객체 또는 null이어야 합니다");
    return null;
  }
  const fields = [
    "learningRate",
    "weightDecay",
    "epochs",
    "seed",
    "lambdaAnchor",
    "earlyStoppingPatience",
  ] as const;
  checkArtifactKeys(issues, v, fields, fields, path);
  return {
    learningRate: parseArtifactFinite(issues, v.learningRate, `${path}.learningRate`, {
      min: 0,
      max: 10,
      exclusiveMin: true,
    }),
    weightDecay: parseArtifactFinite(issues, v.weightDecay, `${path}.weightDecay`, {
      min: 0,
      max: 10,
    }),
    epochs: parseArtifactFinite(issues, v.epochs, `${path}.epochs`, {
      min: 1,
      max: 1_000_000,
      integer: true,
    }),
    seed: parseArtifactFinite(issues, v.seed, `${path}.seed`, {
      min: -2_147_483_648,
      max: 2_147_483_647,
      integer: true,
    }),
    lambdaAnchor: parseArtifactFinite(issues, v.lambdaAnchor, `${path}.lambdaAnchor`, {
      min: 0,
      max: 1_000_000,
    }),
    earlyStoppingPatience: parseArtifactFinite(
      issues,
      v.earlyStoppingPatience,
      `${path}.earlyStoppingPatience`,
      { min: 1, max: 1_000_000, integer: true },
    ),
  };
}

function parseManifest(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
): ModelArtifactManifest | null {
  if (!isArtifactRecord(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "객체여야 합니다");
    return null;
  }
  const fields = [
    "modelVersion",
    "encoderId",
    "encoderRevision",
    "encoderChecksum",
    "featureSchemaVersion",
    "preprocessingVersion",
    "headArchitecture",
    "embeddingOnly",
    "datasetVersion",
    "calibrationVersion",
    "trainConfig",
    "evaluation",
    "createdAt",
    "status",
  ] as const;
  checkArtifactKeys(issues, v, fields, fields, path);

  const headArchitecture = v.headArchitecture;
  if (
    headArchitecture !== "prototype" &&
    headArchitecture !== "linear" &&
    headArchitecture !== "mlp"
  ) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.headArchitecture`, "prototype/linear/mlp 중 하나여야 합니다");
  }
  if (typeof v.embeddingOnly !== "boolean") {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", `${path}.embeddingOnly`, "boolean이어야 합니다");
  }
  const status = v.status;
  if (
    typeof status !== "string" ||
    !(MODEL_ARTIFACT_STATUSES as readonly string[]).includes(status)
  ) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.status`, "알 수 없는 lifecycle status입니다");
  }
  const createdAt = parseArtifactString(issues, v.createdAt, `${path}.createdAt`, 64);
  if (
    createdAt &&
    (!ARTIFACT_ISO_DATE_RE.test(createdAt) || Number.isNaN(Date.parse(createdAt)))
  ) {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.createdAt`, "ISO 날짜여야 합니다");
  }

  const evaluation: Record<string, number | null> = {};
  if (!isArtifactRecord(v.evaluation)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", `${path}.evaluation`, "객체여야 합니다");
  } else {
    const entries = Object.entries(v.evaluation);
    if (entries.length > 64) {
      artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.evaluation`, "최대 64개 지표입니다");
    }
    for (const [key, value] of entries) {
      if (!EVALUATION_KEY_RE.test(key)) {
        artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.evaluation.${key}`, "지표 key 형식이 올바르지 않습니다");
        continue;
      }
      if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
        artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.evaluation.${key}`, "유한한 숫자 또는 null이어야 합니다");
        continue;
      }
      evaluation[key] = value;
    }
  }

  return {
    modelVersion: parseArtifactString(issues, v.modelVersion, `${path}.modelVersion`),
    encoderId: parseArtifactString(issues, v.encoderId, `${path}.encoderId`, 100),
    encoderRevision: parseArtifactString(issues, v.encoderRevision, `${path}.encoderRevision`),
    encoderChecksum: parseArtifactString(issues, v.encoderChecksum, `${path}.encoderChecksum`),
    featureSchemaVersion: parseArtifactString(issues, v.featureSchemaVersion, `${path}.featureSchemaVersion`, 100),
    preprocessingVersion: parseArtifactString(issues, v.preprocessingVersion, `${path}.preprocessingVersion`, 100),
    headArchitecture:
      headArchitecture === "linear" || headArchitecture === "mlp"
        ? headArchitecture
        : "prototype",
    embeddingOnly: v.embeddingOnly === true,
    datasetVersion: parseArtifactString(issues, v.datasetVersion, `${path}.datasetVersion`),
    calibrationVersion: parseArtifactString(issues, v.calibrationVersion, `${path}.calibrationVersion`, 100),
    trainConfig: parseTrainConfig(issues, v.trainConfig, `${path}.trainConfig`),
    evaluation,
    createdAt,
    status: (MODEL_ARTIFACT_STATUSES as readonly string[]).includes(status as string)
      ? (status as ModelArtifactStatus)
      : "IMPLEMENTATION_COMPLETE",
  };
}

function parsePrototypeModel(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
): PrototypeModel | null {
  if (!isArtifactRecord(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "객체여야 합니다");
    return null;
  }
  checkArtifactKeys(issues, v, ["kind", "positive", "ordinary", "counts"], ["kind", "positive", "ordinary", "counts"], path);
  if (v.kind !== "prototype") {
    artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.kind`, "prototype이어야 합니다");
  }
  const parseSide = (
    side: unknown,
    sidePath: string,
  ): PrototypeModel["positive"] => {
    const out: PrototypeModel["positive"] = {};
    if (!isArtifactRecord(side)) {
      artifactIssue(issues, "SCHEMA_INVALID_TYPE", sidePath, "객체여야 합니다");
      return out;
    }
    checkArtifactKeys(issues, side, ["male", "female", "common"], [], sidePath);
    for (const key of ["male", "female", "common"] as const) {
      if (key in side) {
        out[key] = parseArtifactVector(issues, side[key], `${sidePath}.${key}`, ENCODER_DIM, {
          requireUnitNorm: true,
        });
      }
    }
    return out;
  };
  const positive = parseSide(v.positive, `${path}.positive`);
  const ordinary = parseSide(v.ordinary, `${path}.ordinary`);
  let counts = { positive: 0, ordinary: 0 };
  if (!isArtifactRecord(v.counts)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", `${path}.counts`, "객체여야 합니다");
  } else {
    checkArtifactKeys(issues, v.counts, ["positive", "ordinary"], ["positive", "ordinary"], `${path}.counts`);
    counts = {
      positive: parseArtifactFinite(issues, v.counts.positive, `${path}.counts.positive`, {
        min: 0,
        max: 1_000_000_000,
        integer: true,
      }),
      ordinary: parseArtifactFinite(issues, v.counts.ordinary, `${path}.counts.ordinary`, {
        min: 0,
        max: 1_000_000_000,
        integer: true,
      }),
    };
  }
  const hasVector = (side: PrototypeModel["positive"]) =>
    side.male !== undefined || side.female !== undefined || side.common !== undefined;
  if ((counts.positive > 0) !== hasVector(positive)) {
    artifactIssue(issues, "SEMANTIC_ARTIFACT_INCONSISTENT", `${path}.positive`, "counts.positive와 prototype 벡터 존재가 일치하지 않습니다");
  }
  if ((counts.ordinary > 0) !== hasVector(ordinary)) {
    artifactIssue(issues, "SEMANTIC_ARTIFACT_INCONSISTENT", `${path}.ordinary`, "counts.ordinary와 prototype 벡터 존재가 일치하지 않습니다");
  }
  return { kind: "prototype", positive, ordinary, counts };
}

function parseScoringHead(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
  architecture: "linear" | "mlp",
): ScoringHead | null {
  if (!isArtifactRecord(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "객체여야 합니다");
    return null;
  }
  if (v.kind !== architecture) {
    artifactIssue(
      issues,
      "SEMANTIC_ARTIFACT_INCONSISTENT",
      `${path}.kind`,
      `manifest.headArchitecture(${architecture})와 일치해야 합니다`,
    );
  }
  if (architecture === "linear") {
    checkArtifactKeys(issues, v, ["kind", "weights", "bias"], ["kind", "weights", "bias"], path);
    return {
      kind: "linear",
      // 입력 차원은 weights 길이가 기록한다. 현재 encoder(FUSION_DIM)와의
      // 일치는 활성화 검증에서 강제한다 (소형 fixture/실험 head 호환).
      weights: parseArtifactVariableVector(issues, v.weights, `${path}.weights`),
      bias: parseArtifactFinite(issues, v.bias, `${path}.bias`, { min: -1e9, max: 1e9 }),
    };
  }
  const fields = ["kind", "w1", "b1", "w2", "b2", "w3", "b3"] as const;
  checkArtifactKeys(issues, v, fields, fields, path);
  return {
    kind: "mlp",
    w1: parseArtifactVariableMatrix(issues, v.w1, `${path}.w1`, 64),
    b1: parseArtifactVector(issues, v.b1, `${path}.b1`, 64),
    w2: parseArtifactMatrix(issues, v.w2, `${path}.w2`, 16, 64),
    b2: parseArtifactVector(issues, v.b2, `${path}.b2`, 16),
    w3: parseArtifactVector(issues, v.w3, `${path}.w3`, 16),
    b3: parseArtifactFinite(issues, v.b3, `${path}.b3`, { min: -1e9, max: 1e9 }),
  };
}

function parseCalibration(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
): Calibration | null {
  if (!isArtifactRecord(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "객체여야 합니다");
    return null;
  }
  if (v.kind === "sigmoid") {
    checkArtifactKeys(issues, v, ["kind", "center", "temperature", "version"], ["kind", "center", "temperature", "version"], path);
    return {
      kind: "sigmoid",
      center: parseArtifactFinite(issues, v.center, `${path}.center`, { min: -1e9, max: 1e9 }),
      temperature: parseArtifactFinite(issues, v.temperature, `${path}.temperature`, {
        min: 0,
        max: 1000,
        exclusiveMin: true,
      }),
      version: parseArtifactString(issues, v.version, `${path}.version`, 100),
    };
  }
  if (v.kind === "piecewise") {
    checkArtifactKeys(issues, v, ["kind", "points", "version"], ["kind", "points", "version"], path);
    const points: { z: number; score: number }[] = [];
    if (!Array.isArray(v.points) || v.points.length < 2 || v.points.length > 1024) {
      artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.points`, "2~1024개 point가 필요합니다");
    } else {
      v.points.forEach((point, i) => {
        const pointPath = `${path}.points[${i}]`;
        if (!isArtifactRecord(point)) {
          artifactIssue(issues, "SCHEMA_INVALID_TYPE", pointPath, "객체여야 합니다");
          return;
        }
        checkArtifactKeys(issues, point, ["z", "score"], ["z", "score"], pointPath);
        points.push({
          z: parseArtifactFinite(issues, point.z, `${pointPath}.z`, { min: -1e9, max: 1e9 }),
          score: parseArtifactFinite(issues, point.score, `${pointPath}.score`, { min: 0, max: 100 }),
        });
      });
      for (let i = 1; i < points.length; i++) {
        if (points[i]!.z <= points[i - 1]!.z) {
          artifactIssue(issues, "SEMANTIC_ARTIFACT_INCONSISTENT", `${path}.points[${i}].z`, "z는 엄격히 증가해야 합니다");
        }
        if (points[i]!.score < points[i - 1]!.score) {
          artifactIssue(issues, "SEMANTIC_ARTIFACT_INCONSISTENT", `${path}.points[${i}].score`, "score는 단조 비감소여야 합니다");
        }
      }
    }
    return {
      kind: "piecewise",
      points,
      version: parseArtifactString(issues, v.version, `${path}.version`, 100),
    };
  }
  artifactIssue(issues, "SCHEMA_INVALID_VALUE", `${path}.kind`, "sigmoid/piecewise 중 하나여야 합니다");
  return null;
}

function parseNormalization(
  issues: ArtifactIssue[],
  v: unknown,
  path: string,
): NormalizationStats | null {
  if (!isArtifactRecord(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", path, "객체여야 합니다");
    return null;
  }
  checkArtifactKeys(issues, v, ["mean", "std"], ["mean", "std"], path);
  return {
    mean: parseArtifactVector(issues, v.mean, `${path}.mean`, LOCAL_FEATURE_DIM),
    std: parseArtifactVector(issues, v.std, `${path}.std`, LOCAL_FEATURE_DIM, {
      positive: true,
    }),
  };
}

function parseUnsignedArtifact(
  issues: ArtifactIssue[],
  v: unknown,
): UnsignedModelArtifact | null {
  if (!isArtifactRecord(v)) {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", "$", "객체여야 합니다");
    return null;
  }
  checkArtifactKeys(
    issues,
    v,
    ["manifest", "prototype", "head", "calibration", "normalization"],
    ["manifest", "calibration", "normalization"],
    "$",
  );
  const manifest = parseManifest(issues, v.manifest, "$.manifest");
  const calibration = parseCalibration(issues, v.calibration, "$.calibration");
  const normalization = parseNormalization(issues, v.normalization, "$.normalization");
  if (!manifest || !calibration || !normalization) return null;

  // architecture별 본체는 정확히 하나만 존재해야 한다.
  let prototype: PrototypeModel | undefined;
  let head: ScoringHead | undefined;
  if (manifest.headArchitecture === "prototype") {
    if (v.prototype === undefined) {
      artifactIssue(issues, "SCHEMA_MISSING_FIELD", "$.prototype", "prototype 본체가 필요합니다");
    } else {
      prototype = parsePrototypeModel(issues, v.prototype, "$.prototype") ?? undefined;
    }
    if (v.head !== undefined) {
      artifactIssue(issues, "SEMANTIC_ARTIFACT_INCONSISTENT", "$.head", "prototype artifact에는 head가 없어야 합니다");
    }
  } else {
    if (v.head === undefined) {
      artifactIssue(issues, "SCHEMA_MISSING_FIELD", "$.head", "head 본체가 필요합니다");
    } else {
      head =
        parseScoringHead(issues, v.head, "$.head", manifest.headArchitecture) ??
        undefined;
    }
    if (v.prototype !== undefined) {
      artifactIssue(issues, "SEMANTIC_ARTIFACT_INCONSISTENT", "$.prototype", "head artifact에는 prototype이 없어야 합니다");
    }
  }
  return {
    manifest,
    ...(prototype ? { prototype } : {}),
    ...(head ? { head } : {}),
    calibration,
    normalization,
  };
}

export interface ParseModelArtifactOptions {
  /** 기본 true. false면 schema만 검증하고 checksum 값은 형식만 본다. */
  verifyChecksum?: boolean;
  /** 기본 true. 구 FNV-1a artifact를 읽을 수 있게 유지한다. */
  allowLegacyChecksum?: boolean;
}

const SHA256_CHECKSUM_RE = /^sha256:[0-9a-f]{64}$/;
const LEGACY_CHECKSUM_RE = /^[0-9a-f]{8}$/;

/**
 * artifact canonical schema + checksum 상세 검증.
 * 입력은 객체 또는 JSON 문자열. 성공하면 깊은 복사된 canonical
 * artifact를 돌려주므로 원본 참조·알 수 없는 필드가 새지 않는다.
 */
export function validateModelArtifact(
  input: unknown,
  options: ParseModelArtifactOptions = {},
): ModelArtifactValidation {
  const issues: ArtifactIssue[] = [];
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input) as unknown;
    } catch {
      return {
        ok: false,
        artifact: null,
        checksumAlgorithm: null,
        issues: [
          { code: "INVALID_JSON", path: "$", message: "artifact JSON을 해석할 수 없습니다" },
        ],
      };
    }
  }
  if (!isArtifactRecord(raw)) {
    return {
      ok: false,
      artifact: null,
      checksumAlgorithm: null,
      issues: [
        { code: "SCHEMA_INVALID_TYPE", path: "$", message: "객체여야 합니다" },
      ],
    };
  }
  checkArtifactKeys(
    issues,
    raw,
    ["manifest", "prototype", "head", "calibration", "normalization", "checksum"],
    ["manifest", "calibration", "normalization", "checksum"],
    "$",
  );
  const { checksum, ...rawUnsigned } = raw;
  const unsigned = parseUnsignedArtifact(issues, rawUnsigned);

  let checksumAlgorithm: ArtifactChecksumAlgorithm | null = null;
  if (typeof checksum !== "string") {
    artifactIssue(issues, "SCHEMA_INVALID_TYPE", "$.checksum", "문자열이어야 합니다");
  } else if (SHA256_CHECKSUM_RE.test(checksum)) {
    checksumAlgorithm = "sha256";
  } else if (LEGACY_CHECKSUM_RE.test(checksum)) {
    checksumAlgorithm = "fnv1a-legacy";
    if (options.allowLegacyChecksum === false) {
      artifactIssue(issues, "CHECKSUM_UNSUPPORTED", "$.checksum", "legacy FNV checksum은 허용되지 않습니다");
    }
  } else {
    artifactIssue(
      issues,
      "CHECKSUM_UNSUPPORTED",
      "$.checksum",
      "sha256:<64 hex> 또는 구 8자 hex 형식이어야 합니다",
    );
  }

  if (
    unsigned &&
    typeof checksum === "string" &&
    checksumAlgorithm &&
    options.verifyChecksum !== false &&
    !(checksumAlgorithm === "fnv1a-legacy" && options.allowLegacyChecksum === false)
  ) {
    const matches =
      checksumAlgorithm === "sha256"
        ? canonicalArtifactChecksum(unsigned) === checksum
        : artifactChecksum(JSON.stringify(rawUnsigned)) === checksum;
    if (!matches) {
      artifactIssue(
        issues,
        "CHECKSUM_MISMATCH",
        "$.checksum",
        "checksum이 artifact 본문과 일치하지 않습니다",
      );
    }
  }

  if (issues.length > 0 || !unsigned || typeof checksum !== "string" || !checksumAlgorithm) {
    return { ok: false, artifact: null, checksumAlgorithm, issues };
  }
  return {
    ok: true,
    artifact: { ...unsigned, checksum },
    checksumAlgorithm,
    issues: [],
  };
}

/**
 * 타입 단언(`JSON.parse(raw) as ModelArtifact`) 대체용 파서.
 * canonical schema와 checksum을 모두 통과해야 artifact를 돌려준다.
 */
export function parseModelArtifact(
  input: unknown,
  options: ParseModelArtifactOptions = {},
): ModelArtifact | null {
  const result = validateModelArtifact(input, options);
  return result.ok ? result.artifact : null;
}

export function isModelArtifact(input: unknown): input is ModelArtifact {
  return validateModelArtifact(input).ok;
}

/**
 * 신규 artifact를 canonical SHA-256 checksum으로 seal한다.
 * schema를 통과하지 못한 본문은 seal하지 않고 throw한다.
 */
export function sealArtifact(
  artifact: UnsignedModelArtifact,
): ModelArtifact {
  const issues: ArtifactIssue[] = [];
  const unsigned = parseUnsignedArtifact(issues, artifact);
  if (!unsigned || issues.length > 0) {
    throw new Error(
      `invalid model artifact: ${issues
        .map((item) => `${item.code} ${item.path}: ${item.message}`)
        .join("; ")}`,
    );
  }
  return { ...unsigned, checksum: canonicalArtifactChecksum(unsigned) };
}

/** schema + checksum 검증. 구 FNV artifact도 호환 검증한다. */
export function verifyArtifact(artifact: unknown): boolean {
  return validateModelArtifact(artifact).ok;
}

/** checksum 알고리즘까지 필요한 경우의 상세 검증. */
export function verifyModelArtifactChecksum(
  artifact: unknown,
  options: ParseModelArtifactOptions = {},
): ModelArtifactValidation {
  return validateModelArtifact(artifact, options);
}

/* ---------- lifecycle / 활성화 조건 ---------- */

export const MODEL_ARTIFACT_STATUS_RANK: Record<ModelArtifactStatus, number> = {
  IMPLEMENTATION_COMPLETE: 0,
  TRAINING_DATA_REQUIRED: 1,
  MODEL_TRAINED: 2,
  QUALITY_VALIDATED: 3,
  READY_FOR_ACTIVATION: 4,
};

export interface ModelArtifactTransitionEvidence {
  /** 평가 지표 개수 (QUALITY_VALIDATED 이상 전이에 필요). */
  evaluationMetricCount?: number;
  encoderVerified?: boolean;
  checksumVerified?: boolean;
}

export interface ModelArtifactTransitionResult {
  allowed: boolean;
  from: ModelArtifactStatus;
  to: ModelArtifactStatus;
  issues: string[];
  warnings: string[];
}

/**
 * lifecycle 전이 규칙.
 * - 전진은 한 단계씩만 (품질 검증 단계를 건너뛰지 않는다).
 * - QUALITY_VALIDATED 이상은 평가 지표가, READY_FOR_ACTIVATION은
 *   encoder 검증 + checksum 검증 증거가 필요하다.
 * - 후퇴(강등)는 안전 조치로 항상 허용하되 경고를 남긴다.
 * status 변경은 artifact 본문 변경이므로 재-seal이 필요하다.
 */
export function canTransitionModelArtifactStatus(
  from: ModelArtifactStatus,
  to: ModelArtifactStatus,
  evidence: ModelArtifactTransitionEvidence = {},
): ModelArtifactTransitionResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  const fromRank = MODEL_ARTIFACT_STATUS_RANK[from];
  const toRank = MODEL_ARTIFACT_STATUS_RANK[to];
  if (fromRank === undefined || toRank === undefined) {
    issues.push("알 수 없는 lifecycle status입니다");
  } else if (toRank === fromRank) {
    // 동일 상태 유지
  } else if (toRank < fromRank) {
    warnings.push(`status 강등: ${from} -> ${to} (재-seal 필요)`);
  } else if (toRank > fromRank + 1) {
    issues.push(`status 전진은 한 단계씩만 가능합니다: ${from} -> ${to}`);
  } else {
    if (
      toRank >= MODEL_ARTIFACT_STATUS_RANK.QUALITY_VALIDATED &&
      (evidence.evaluationMetricCount ?? 0) < 1
    ) {
      issues.push("QUALITY_VALIDATED 이상은 평가 지표가 필요합니다");
    }
    if (to === "READY_FOR_ACTIVATION") {
      if (!evidence.encoderVerified) {
        issues.push("READY_FOR_ACTIVATION은 encoder 검증이 필요합니다");
      }
      if (!evidence.checksumVerified) {
        issues.push("READY_FOR_ACTIVATION은 checksum 검증이 필요합니다");
      }
    }
  }
  return { allowed: issues.length === 0, from, to, issues, warnings };
}

export interface ModelArtifactActivationOptions {
  minStatus?: ModelArtifactStatus;
  expectedEncoderId?: string;
  /** head 입력 차원 기대값 (기본 FUSION_DIM=512 CLIP 내부 artifact) */
  expectedDim?: number;
  expectedFeatureSchemaVersion?: string;
  expectedPreprocessingVersion?: string;
  /** 기본 true: encoderRevision/checksum placeholder를 거부한다. */
  requireVerifiedEncoder?: boolean;
  /** 기본 true: 유한한 평가 지표가 최소 1개 필요하다. */
  requireEvaluation?: boolean;
  minPairwiseAccuracy?: number;
  allowLegacyChecksum?: boolean;
  now?: Date;
}

export interface ModelArtifactActivationResult {
  eligible: boolean;
  artifact: ModelArtifact | null;
  status: ModelArtifactStatus | null;
  checksumAlgorithm: ArtifactChecksumAlgorithm | null;
  checks: {
    schema: boolean;
    checksum: boolean;
    compatibility: boolean;
    lifecycle: boolean;
    encoderVerified: boolean;
    evaluation: boolean;
    body: boolean;
  };
  issues: string[];
  warnings: string[];
}

const ENCODER_PLACEHOLDERS = new Set([
  "unverified-local",
  "unverified",
  "unknown",
  "test",
  "none",
  "null",
]);

function isVerifiedEncoder(manifest: ModelArtifactManifest): boolean {
  if (ENCODER_PLACEHOLDERS.has(manifest.encoderRevision.trim().toLowerCase())) {
    return false;
  }
  const checksum = manifest.encoderChecksum.trim().toLowerCase();
  if (ENCODER_PLACEHOLDERS.has(checksum)) return false;
  // encoder 자산 checksum은 SHA-256 hex(선택적 sha256: 접두사)여야 한다.
  return /^(sha256:)?[0-9a-f]{64}$/.test(checksum);
}

function finiteEvaluationEntries(
  manifest: ModelArtifactManifest,
): [string, number][] {
  return Object.entries(manifest.evaluation).filter(
    (entry): entry is [string, number] =>
      typeof entry[1] === "number" && Number.isFinite(entry[1]),
  );
}

/**
 * 활성화 조건 평가. schema/checksum만으로는 부족하므로 호환성
 * (encoder/feature/preprocessing), lifecycle 상태, encoder 검증,
 * 평가 지표, 본체(차원·non-zero·성별 prototype 해소)를 함께 본다.
 * eligible=false면 활성화하지 말고 legacy로 fallback해야 한다.
 */
export function evaluateModelArtifactActivation(
  input: unknown,
  options: ModelArtifactActivationOptions = {},
): ModelArtifactActivationResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  const checks = {
    schema: false,
    checksum: false,
    compatibility: false,
    lifecycle: false,
    encoderVerified: false,
    evaluation: false,
    body: false,
  };
  const validation = validateModelArtifact(input, {
    allowLegacyChecksum: options.allowLegacyChecksum,
  });
  if (!validation.ok) {
    for (const item of validation.issues) {
      issues.push(`${item.code} ${item.path}: ${item.message}`);
    }
    checks.schema = !validation.issues.some((item) =>
      item.code.startsWith("SCHEMA_"),
    );
    checks.checksum = !validation.issues.some((item) =>
      item.code.startsWith("CHECKSUM_"),
    );
    return {
      eligible: false,
      artifact: null,
      status: null,
      checksumAlgorithm: validation.checksumAlgorithm,
      checks,
      issues,
      warnings,
    };
  }
  checks.schema = true;
  checks.checksum = true;
  const artifact = validation.artifact;
  const { manifest } = artifact;
  if (validation.checksumAlgorithm === "fnv1a-legacy") {
    warnings.push("legacy FNV checksum artifact입니다. SHA-256으로 재-seal을 권장합니다");
  }

  // 호환성
  const expectedEncoderId = options.expectedEncoderId ?? ENCODER_ID;
  const expectedSchema =
    options.expectedFeatureSchemaVersion ?? FEATURE_SCHEMA_VERSION;
  const expectedPreprocess =
    options.expectedPreprocessingVersion ?? PREPROCESSING_VERSION;
  let compatible = true;
  if (manifest.encoderId !== expectedEncoderId) {
    compatible = false;
    issues.push(`encoderId 불일치: ${manifest.encoderId} != ${expectedEncoderId}`);
  }
  if (manifest.featureSchemaVersion !== expectedSchema) {
    compatible = false;
    issues.push(
      `featureSchemaVersion 불일치: ${manifest.featureSchemaVersion} != ${expectedSchema}`,
    );
  }
  if (manifest.preprocessingVersion !== expectedPreprocess) {
    compatible = false;
    issues.push(
      `preprocessingVersion 불일치: ${manifest.preprocessingVersion} != ${expectedPreprocess}`,
    );
  }
  if (!manifest.embeddingOnly) {
    compatible = false;
    issues.push("embeddingOnly=false artifact는 현재 512d embedding 단독 엔진과 호환되지 않습니다");
  }
  if (manifest.calibrationVersion !== artifact.calibration.version) {
    warnings.push(
      `calibrationVersion 불일치: manifest=${manifest.calibrationVersion}, calibration=${artifact.calibration.version}`,
    );
  }
  const now = options.now ?? new Date();
  if (Date.parse(manifest.createdAt) > now.getTime() + 5 * 60_000) {
    compatible = false;
    issues.push("createdAt이 미래입니다");
  }
  checks.compatibility = compatible;

  // lifecycle
  const minStatus = options.minStatus ?? "QUALITY_VALIDATED";
  checks.lifecycle =
    MODEL_ARTIFACT_STATUS_RANK[manifest.status] >=
    MODEL_ARTIFACT_STATUS_RANK[minStatus];
  if (!checks.lifecycle) {
    issues.push(`status ${manifest.status}는 활성화 기준 ${minStatus} 미만입니다`);
  }

  // encoder 검증
  checks.encoderVerified = isVerifiedEncoder(manifest);
  if (!checks.encoderVerified) {
    const message = "encoderRevision/encoderChecksum이 검증된 자산 정보가 아닙니다";
    if (options.requireVerifiedEncoder === false) warnings.push(message);
    else issues.push(message);
  }

  // 평가 지표
  const metrics = finiteEvaluationEntries(manifest);
  let evaluationOk = metrics.length > 0;
  if (options.requireEvaluation === false && metrics.length === 0) {
    evaluationOk = true;
    warnings.push("평가 지표가 없습니다");
  } else if (metrics.length === 0) {
    issues.push("유한한 평가 지표가 최소 1개 필요합니다");
  }
  for (const [key, value] of metrics) {
    const lower = key.toLowerCase();
    if (
      (lower.includes("accuracy") || lower.includes("agreement")) &&
      (value < 0 || value > 1)
    ) {
      evaluationOk = false;
      issues.push(`evaluation.${key}는 0~1 범위여야 합니다`);
    }
    if (
      (lower.includes("spearman") || lower.includes("kendall")) &&
      (value < -1 || value > 1)
    ) {
      evaluationOk = false;
      issues.push(`evaluation.${key}는 -1~1 범위여야 합니다`);
    }
  }
  if (options.minPairwiseAccuracy !== undefined) {
    const accuracy = metrics.find(([key]) =>
      key.toLowerCase().includes("pairwiseaccuracy"),
    )?.[1];
    if (accuracy === undefined || accuracy < options.minPairwiseAccuracy) {
      evaluationOk = false;
      issues.push(
        `pairwiseAccuracy가 기준 ${options.minPairwiseAccuracy} 이상이어야 합니다`,
      );
    }
  }
  if (/synthetic/i.test(manifest.datasetVersion)) {
    warnings.push("datasetVersion이 synthetic으로 표시되어 있습니다");
  }
  checks.evaluation = evaluationOk;

  // 본체
  let bodyOk = true;
  if (manifest.headArchitecture === "prototype") {
    const prototype = artifact.prototype!;
    if (prototype.counts.positive <= 0 || prototype.counts.ordinary <= 0) {
      bodyOk = false;
      issues.push("prototype 표본 수가 positive/ordinary 모두 양수여야 합니다");
    }
    for (const gender of ["male", "female"] as Gender[]) {
      const pos = prototype.positive[gender] ?? prototype.positive.common;
      const ord = prototype.ordinary[gender] ?? prototype.ordinary.common;
      if (!pos || !ord) {
        bodyOk = false;
        issues.push(`${gender} prototype을 해소할 수 없습니다`);
      }
    }
  } else if (artifact.head?.kind === "linear") {
    const expectedDim = options.expectedDim ?? FUSION_DIM;
    if (artifact.head.weights.length !== expectedDim) {
      bodyOk = false;
      issues.push(
        `linear head 입력 차원 ${artifact.head.weights.length} != ${expectedDim}`,
      );
    }
    if (embeddingNorm(artifact.head.weights) === 0) {
      bodyOk = false;
      issues.push("linear head weights가 zero vector입니다");
    }
    if (!manifest.trainConfig) warnings.push("trainConfig가 기록되지 않았습니다");
  } else if (artifact.head?.kind === "mlp") {
    const inputDim = artifact.head.w1[0]?.length ?? 0;
    const expectedDim = options.expectedDim ?? FUSION_DIM;
    if (inputDim !== expectedDim) {
      bodyOk = false;
      issues.push(`mlp head 입력 차원 ${inputDim} != ${expectedDim}`);
    }
    if (
      embeddingNorm(artifact.head.w3) === 0 ||
      artifact.head.w1.every((row) => embeddingNorm(row) === 0) ||
      artifact.head.w2.every((row) => embeddingNorm(row) === 0)
    ) {
      bodyOk = false;
      issues.push("mlp head 가중치가 zero입니다");
    }
    if (!manifest.trainConfig) warnings.push("trainConfig가 기록되지 않았습니다");
  } else {
    bodyOk = false;
    issues.push("head 본체가 없습니다");
  }
  checks.body = bodyOk;

  return {
    eligible: issues.length === 0,
    artifact,
    status: manifest.status,
    checksumAlgorithm: validation.checksumAlgorithm,
    checks,
    issues,
    warnings,
  };
}

export function isModelArtifactActivatable(
  input: unknown,
  options: ModelArtifactActivationOptions = {},
): boolean {
  return evaluateModelArtifactActivation(input, options).eligible;
}

/**
 * artifact로 채점. canonical schema/checksum/호환성/embedding 검증을
 * 통과하지 못하면 null (legacy fallback). lifecycle 활성화 게이트는
 * evaluateModelArtifactActivation이 담당하며, 여기서는 강제하지 않는다
 * (학습 직후 MODEL_TRAINED artifact의 오프라인 평가를 허용).
 */
export function scoreWithArtifact(
  artifact: ModelArtifact,
  embedding: readonly number[],
  features: Partial<Record<LocalFeatureKey, MeasuredFeature>>,
  gender: Gender,
): { score: number; z: number; modelVersion: string } | null {
  const parsed = parseModelArtifact(artifact);
  if (!parsed) return null;
  if (parsed.manifest.encoderId !== ENCODER_ID) return null;
  if (parsed.manifest.featureSchemaVersion !== FEATURE_SCHEMA_VERSION) return null;
  if (parsed.manifest.preprocessingVersion !== PREPROCESSING_VERSION) return null;
  const checked = validateEmbedding(embedding);
  if (!checked.ok) return null;
  try {
    let z: number | null = null;
    if (parsed.manifest.headArchitecture === "prototype") {
      if (!parsed.prototype) return null;
      z = prototypeRawScore(parsed.prototype, checked.embedding, gender);
    } else {
      if (!parsed.head) return null;
      const x = buildFusionVector(checked.embedding, features, parsed.normalization, {
        embeddingOnly: parsed.manifest.embeddingOnly,
      });
      z = headRawScore(parsed.head, x);
    }
    if (z == null || !Number.isFinite(z)) return null;
    return {
      score: Math.round(calibrate(parsed.calibration, z)),
      z,
      modelVersion: parsed.manifest.modelVersion,
    };
  } catch {
    return null;
  }
}
