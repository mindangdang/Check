import { clamp, isNum, reliabilityWeight, generalizedMean, SKIN_FUSION_P, NEUJOH_CATEGORY_WEIGHTS, type FaceScoreResult, type MeasuredFeature } from "./scoring";

export const VNEXT_VERSION = "scoring-vnext-1.1.0";
export const VNEXT_CALIBRATION_VERSION = "calib-vnext-experimental-1";
export const VNEXT_REFERENCE_SCORE = 70;
/** 총점 산출 최소 coverage (전체 가중치 대비 측정된 Metric 가중치 합). */
export const VNEXT_MIN_TOTAL_COVERAGE = 0.8;
/** 카테고리별 최소 coverage (카테고리 가중치 대비). 미달 시 총점 null. */
export const VNEXT_MIN_CATEGORY_COVERAGE = 0.5;
export const VNEXT_MIN_RELIABILITY = 0.15;
const EPS = 1e-9;

/**
 * 실행 모드. production(기본, fail-closed)은 status="available" Metric만
 * 점수화한다. experimental은 shadow를 명시한 경우에만 허용되며,
 * unavailable은 어떤 모드에서도 점수화하지 않는다.
 */
export type VNextMode = "production" | "shadow";

export type VNextCategoryId = "face" | "skin" | "hair" | "styling" | "vibe";
export type MetricSource = "geometry" | "image_statistics" | "semantic_embedding" | "learned_head";
export type MetricStatus = "available" | "experimental" | "unavailable";

export interface MetricDef {
  metricId: string; categoryId: VNextCategoryId; label: string; weight: number;
  source: MetricSource; requiredFeatures: string[]; visibilityRequirement: string;
  mapping: string; reliabilityPolicy: string; explanationTemplate: string;
  status: MetricStatus; excludes: string; version: string;
}
const M = (metricId: string, categoryId: VNextCategoryId, label: string, weight: number,
  source: MetricSource, requiredFeatures: string[], status: MetricStatus, excludes: string): MetricDef => ({
  metricId, categoryId, label, weight, source, requiredFeatures,
  visibilityRequirement: source === "learned_head"
    ? categoryId === "hair" ? "머리 위와 양옆이 포함된 얼굴 이미지" : "얼굴 이미지"
    : "해당 ROI가 프레임에 보이고 가려짐이 적을 것",
  mapping: source === "learned_head" ? "learned-regression" : source === "semantic_embedding" ? "unavailable"
    : requiredFeatures.length === 1 ? "indicatorScore" : "reliability-weighted-power-mean-0.5",
  reliabilityPolicy: "reliability<0.15면 unavailable, 가중 배율 [0.5,1] 제한",
  explanationTemplate: `${label} 측정 근거 기반 설명`, status, excludes, version: VNEXT_VERSION,
});

export const CATEGORY_WEIGHTS: Record<VNextCategoryId, number> = {
  face: 0.25, skin: 0.15, hair: 0.25, styling: 0.15, vibe: 0.20,
};
export const CATEGORY_LABELS: Record<VNextCategoryId, string> = {
  face: "이목구비 조화", skin: "피부 표현", hair: "헤어스타일", styling: "스타일링", vibe: "전체 분위기",
};

export const METRIC_REGISTRY: MetricDef[] = [
  M("facial_balance", "face", "얼굴 배치 균형", 0.10, "geometry", ["facialBalance"], "available", "윤곽 형태(contour_harmony) 제외"),
  M("contour_harmony", "face", "윤곽 조화", 0.08, "geometry", ["contour"], "available", "헤어 실루엣 제외"),
  M("feature_definition", "face", "이목구비 표현", 0.07, "learned_head", ["embedding"], "experimental", "시각적 개성 제외"),
  M("skin_tone_presentation", "skin", "피부톤 표현", 0.05, "image_statistics", ["skinUniformity", "rednessAreaRatio", "rednessIntensity"], "available", "피부 밝기 자체 제외"),
  M("skin_texture_presentation", "skin", "피부 질감 표현", 0.05, "image_statistics", ["skinTexture", "blemishAreaRatio"], "available", "메이크업 완성도 제외"),
  M("skin_finish", "skin", "피부 표현 완성도", 0.05, "image_statistics", ["glossOptimal", "reflectionEvenness"], "experimental", "메이크업/그루밍 제외"),
  M("hair_face_harmony", "hair", "헤어와 얼굴의 조화", 0.10, "learned_head", ["embedding"], "experimental", "얼굴 윤곽 자체 제외"),
  M("hair_silhouette", "hair", "헤어 실루엣", 0.08, "learned_head", ["embedding"], "experimental", "얼굴 배치 제외"),
  M("hair_texture_grooming", "hair", "헤어 질감 및 정돈", 0.07, "learned_head", ["embedding"], "experimental", "피부 질감 제외"),
  M("color_harmony", "styling", "색감 조화", 0.05, "learned_head", ["embedding"], "experimental", "피부톤 제외"),
  M("makeup_grooming", "styling", "메이크업 및 그루밍", 0.05, "learned_head", ["embedding"], "experimental", "피부 반사광 제외"),
  M("outfit_accessory_harmony", "styling", "착장 및 액세서리 조화", 0.05, "semantic_embedding", [], "unavailable", "프레임 밖 착장 추정 제외"),
  M("aesthetic_coherence", "vibe", "스타일 일관성", 0.08, "learned_head", ["embedding"], "experimental", "전체 인상 총합 제외"),
  M("visual_signature", "vibe", "시각적 개성", 0.06, "learned_head", ["embedding"], "experimental", "이목구비 선명도 제외"),
  M("overall_impression", "vibe", "전체 인상", 0.06, "learned_head", ["embedding"], "experimental", "개별 Metric 중복 반영 제외"),
];
export const METRIC_IDS = METRIC_REGISTRY.map((m) => m.metricId);
export const metricById = (id: string) => METRIC_REGISTRY.find((m) => m.metricId === id) ?? null;

export interface MetricEvaluation {
  metricId: string; categoryId: VNextCategoryId; score: number | null;
  /** Registry status. production에서 차단된 experimental도 그대로 노출된다. */
  status: MetricStatus;
  mapping: string; visibility: "observed" | "estimated" | "unknown";
  provenance: "client-observed" | "worker" | null;
  source: MetricSource; featureRefs: string[]; reliability: number;
  /**
   * 최종 집계 가중치 alpha_i = W_k * q_i / D_k
   * (q_i = w_i * reliabilityMultiplier, D_k = 카테고리 내 q 합).
   * 모든 카테고리가 유효하면 sum(alpha) = 1. 측정 불가 Metric은 0.
   */
  alpha: number;
  /** 하위호환 별칭: effectiveWeight === alpha. */
  effectiveWeight: number; observations: string[]; limitations: string[];
  explanationKey: string | null;
  /** alpha_i * (score - reference). 측정 불가 시 null. */
  rawContribution: number | null;
  /**
   * rawContribution * calibrationScale. 총점이 산출된 경우에만 non-null이며
   * sum(finalContribution) = calibratedScore - calibrate(reference).
   */
  finalContribution: number | null;
  /** 하위호환 별칭: contribution === rawContribution. */
  contribution: number | null;
}
export type Calibration = { schemaVersion: string } & (
  | { kind: "logistic"; center: number; temperature: number }
  | { kind: "piecewise"; knotX: number[]; knotY: number[] }
  | { kind: "isotonic"; thresholds: number[]; values: number[] }
);
export interface VNextPrediction {
  registryVersion: string;
  headChecksum: string | null;
  bankChecksum: string | null;
  layout: "embedding" | "embedding+semantic" | null;
  scores: Record<string, number | null>;
  approved: boolean;
  calibration: Calibration | null;
  calibrationChecksum: string | null;
}

export interface MetricInput {
  score: number | null; reliability?: number; observations?: string[]; limitations?: string[];
  featureRefs?: string[]; mapping?: string;
}
export interface AggregateVNextOptions {
  mode?: VNextMode;
  calibration?: Calibration | null;
  approvedBundle?: VNextPrediction;
}
export interface VNextAggregateResult {
  version: string; calibrationVersion: string; mode: VNextMode;
  evaluations: MetricEvaluation[];
  categories: Record<VNextCategoryId, { score: number | null; coverage: number }>;
  coverage: number; partial: boolean; partialReasons: string[];
  rawScore: number | null; calibratedScore: number | null;
  /** (calibrated - calibrate(reference)) / (raw - reference). 총점 null이면 null. */
  calibrationScale: number | null;
  /** calibrate(reference): finalContribution 합의 기준점. */
  calibratedReferenceScore: number;
  strengths: string[]; improvements: string[];
}

/**
 * Category/총점 집계.
 *
 * 수학 (카테고리 k, Metric i):
 *   reliabilityMultiplier_i = 0.5 + 0.5 * reliability_i   ([0.5, 1] 제한)
 *   q_i     = w_i * reliabilityMultiplier_i               (카테고리 내 비정규화 가중치)
 *   D_k     = sum_{i in k, usable} q_i
 *   categoryScore_k = sum(q_i * s_i) / D_k                (D_k = 0이면 null)
 *   alpha_i = W_k * q_i / D_k                             (W_k = 카테고리 가중치)
 *   rawContribution_i = alpha_i * (s_i - reference)
 * 모든 카테고리가 유효하면 sum(alpha) = sum(W_k) = 1이고
 * sum(rawContribution) = rawScore - reference 가 정확히 성립한다.
 * 일부 카테고리가 비면 sum(alpha)는 유효 카테고리의 W_k 합과 같고 총점은 null이다.
 *
 * Coverage 정책: 전체 coverage >= 0.80, 모든 카테고리 유효(score non-null),
 * 카테고리 coverage >= 0.50 을 모두 만족해야 총점을 산출한다. 하나라도
 * 미달이면 partial=true, rawScore/calibratedScore=null 이며, 카테고리
 * 점수/coverage와 Metric별 alpha/rawContribution은 그대로 반환한다.
 * missing은 0/70으로 대체하지 않는다.
 *
 * 모드: production(기본)은 available만, shadow 명시 시 experimental 허용,
 * unavailable은 항상 금지.
 */
export function aggregateVNext(
  inputs: Record<string, MetricInput>,
  options?: AggregateVNextOptions,
): VNextAggregateResult {
  // shadow를 명시하지 않은 모든 값은 production으로 fail-closed.
  const mode: VNextMode = options?.mode === "shadow" ? "shadow" : "production";
  const approved = mode === "production" && options?.approvedBundle?.approved === true &&
    options.approvedBundle.registryVersion === VNEXT_VERSION && !!options.approvedBundle.calibrationChecksum &&
    !!options.approvedBundle.headChecksum && !!options.approvedBundle.bankChecksum &&
    options.approvedBundle.calibration === options.calibration && !!options.calibration;
  const evaluations: MetricEvaluation[] = [];
  const categories = {} as VNextAggregateResult["categories"];
  let coveredTotal = 0;

  for (const cat of Object.keys(CATEGORY_WEIGHTS) as VNextCategoryId[]) {
    const defs = METRIC_REGISTRY.filter((m) => m.categoryId === cat);
    const catWeight = CATEGORY_WEIGHTS[cat];
    // 1차: usable 판정과 q_i/D_k 계산 (alpha는 D_k 확정 후에만 정해진다).
    const rows = defs.map((def) => {
      const input = inputs[def.metricId];
      const statusAllowed = def.status === "available" ||
        ((mode === "shadow" || approved) && def.status === "experimental");
      const relRaw = input?.reliability ?? 1;
      const usable = statusAllowed && !!input && isNum(input.score) &&
        isNum(relRaw) && relRaw >= VNEXT_MIN_RELIABILITY;
      const reliability = usable ? clamp(relRaw, 0, 1) : 0;
      const q = usable ? def.weight * (0.5 + 0.5 * reliability) : 0;
      return { def, input, usable, reliability, q,
        score: usable ? clamp(input!.score!, 0, 100) : null };
    });
    const D = rows.reduce((sum, r) => sum + r.q, 0);
    const covered = rows.reduce((sum, r) => sum + (r.usable ? r.def.weight : 0), 0);
    coveredTotal += covered;
    const catScore = D > 0
      ? rows.reduce((sum, r) => sum + (r.score == null ? 0 : r.q * r.score), 0) / D
      : null;
    categories[cat] = { score: catScore, coverage: catWeight > 0 ? covered / catWeight : 0 };

    for (const r of rows) {
      const alpha = r.usable && D > 0 ? (catWeight * r.q) / D : 0;
      const rawContribution = r.score == null ? null : alpha * (r.score - VNEXT_REFERENCE_SCORE);
      evaluations.push({
        metricId: r.def.metricId, categoryId: cat, score: r.score,
        status: r.def.status,
        source: r.def.source, featureRefs: r.usable ? (r.input?.featureRefs ?? r.def.requiredFeatures) : [],
        mapping: r.input?.mapping ?? r.def.mapping,
        visibility: !r.usable ? "unknown" : r.def.source === "learned_head" ? "estimated" : "observed",
        provenance: !r.usable ? null : r.def.source === "learned_head" ? "worker" : "client-observed",
        reliability: r.reliability, alpha, effectiveWeight: alpha,
        observations: r.usable ? r.input?.observations ?? [] : [],
        limitations: r.usable ? (r.input?.limitations ?? [])
          : r.def.status === "unavailable"
            ? ["착장과 액세서리의 노출 범위를 확인하기 어려워요."]
            : r.def.status === "experimental" && mode === "production"
              ? ["experimental Metric은 production 모드에서 차단됨 (shadow 명시 시에만 허용)"]
              : r.input?.limitations ?? ["측정 불가 또는 신뢰도 부족"],
        explanationKey: r.score == null ? null
          : `${r.def.metricId}:${r.score >= 80 ? "high" : r.score >= 60 ? "mid" : "low"}`,
        rawContribution, finalContribution: null, contribution: rawContribution,
      });
    }
  }

  const coverage = coveredTotal; // 전체 Metric 가중치 합 = 1
  const partialReasons: string[] = [];
  if (coverage + EPS < VNEXT_MIN_TOTAL_COVERAGE) {
    partialReasons.push(`전체 coverage ${coverage.toFixed(3)} < ${VNEXT_MIN_TOTAL_COVERAGE}`);
  }
  for (const cat of Object.keys(CATEGORY_WEIGHTS) as VNextCategoryId[]) {
    const c = categories[cat];
    if (c.score == null) partialReasons.push(`${cat} 카테고리 측정 불가`);
    else if (c.coverage + EPS < VNEXT_MIN_CATEGORY_COVERAGE) {
      partialReasons.push(`${cat} coverage ${c.coverage.toFixed(3)} < ${VNEXT_MIN_CATEGORY_COVERAGE}`);
    }
  }
  const partial = partialReasons.length > 0;
  const rawScore = partial ? null
    : (Object.keys(CATEGORY_WEIGHTS) as VNextCategoryId[])
        .reduce((sum, cat) => sum + CATEGORY_WEIGHTS[cat] * categories[cat].score!, 0);
  const calibrate = (x: number) => options?.calibration
    ? applyCalibration(options.calibration, x) : calibrateVNext(x);
  const calibratedScore = rawScore == null || (mode === "production" && !approved) ? null : calibrate(rawScore);
  const calibratedReferenceScore = calibrate(VNEXT_REFERENCE_SCORE);

  // Calibration 기여도 분배: final = rawContribution * scale,
  // scale = (calibrated - calibrate(reference)) / (raw - reference).
  // calibrate가 단조이므로 분자/분모 부호가 같아 scale >= 0 (강점/개선 부호 유지),
  // sum(finalContribution) = calibrated - calibrate(reference).
  // 분모 0(raw == reference): calibrated == calibrate(reference)라 합은 0이어야
  // 하므로 scale=1로 두어 raw 기여도의 상대 구조를 그대로 유지한다.
  let calibrationScale: number | null = null;
  if (rawScore != null && calibratedScore != null) {
    const denom = rawScore - VNEXT_REFERENCE_SCORE;
    calibrationScale = Math.abs(denom) < EPS
      ? 1
      : (calibratedScore - calibratedReferenceScore) / denom;
    for (const e of evaluations) {
      e.finalContribution = e.rawContribution == null ? null : e.rawContribution * calibrationScale;
    }
  }

  return {
    version: VNEXT_VERSION, calibrationVersion: options?.calibration?.schemaVersion ?? VNEXT_CALIBRATION_VERSION, mode,
    evaluations, categories, coverage, partial, partialReasons,
    rawScore, calibratedScore, calibrationScale, calibratedReferenceScore,
    strengths: rankContributions(evaluations, "strength"),
    improvements: rankContributions(evaluations, "improvement"),
  };
}

/** 기여도 기반 강점/개선 선정 (단순 최저점 아님: 기여도·신뢰도 반영). */
export function rankContributions(evals: MetricEvaluation[], kind: "strength" | "improvement", limit = 3) {
  return evals.filter((e) => e.contribution != null && e.score != null)
    .filter((e) => kind === "strength" ? e.contribution! > 0 : e.contribution! < 0)
    .sort((a, b) => kind === "strength"
      ? b.contribution! * b.reliability - a.contribution! * a.reliability
      : a.contribution! * a.reliability - b.contribution! * b.reliability)
    .slice(0, limit).map((e) => e.metricId);
}

export function applyCalibration(cal: Calibration, x: number): number {
  if (cal.kind === "logistic") return 100 / (1 + Math.exp(-(x - cal.center) / cal.temperature));
  const xs = cal.kind === "isotonic" ? cal.thresholds : cal.knotX;
  const ys = cal.kind === "isotonic" ? cal.values : cal.knotY;
  const i = xs.findIndex(t => x <= t);
  if (i < 0) return ys[ys.length - 1]!;
  if (i === 0 || cal.kind === "isotonic") return ys[i]!;
  return ys[i - 1]! + (ys[i]! - ys[i - 1]!) * (x - xs[i - 1]!) / (xs[i]! - xs[i - 1]!);
}

/** 단조 piecewise calibration (실험값, 실데이터 검증 전 Production 미적용). */
export const VNEXT_CALIBRATION_POINTS: [number, number][] = [[0, 0], [40, 32], [60, 55], [70, 68], [80, 82], [90, 93], [100, 100]];
export function calibrateVNext(x: number): number {
  const v = clamp(x, 0, 100); const pts = VNEXT_CALIBRATION_POINTS;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]!; const [x1, y1] = pts[i]!;
    if (v <= x1) return x1 === x0 ? y1 : y0 + ((v - x0) / (x1 - x0)) * (y1 - y0);
  }
  return v;
}

/** Semantic feature: cosine 차분. 검증 없이 0~100 변환 금지. */
export function semanticFeature(imageEmb: number[], pos: number[], neg: number[]): number | null {
  const cos = (a: number[], b: number[]) => {
    if (a.length !== b.length || !a.length) return null;
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { if (!isNum(a[i]) || !isNum(b[i])) return null; dot += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
    return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : null;
  };
  const p = cos(imageEmb, pos); const n = cos(imageEmb, neg);
  return p == null || n == null ? null : p - n;
}

/** Roll 정규화 canonical 좌표: inverseRotation(point-translation)/scale. */
export function canonicalPoint(p: { x: number; y: number }, t: { x: number; y: number }, rollDeg: number, scale: number) {
  if (!isNum(scale) || scale <= 0) return null;
  const r = (-rollDeg * Math.PI) / 180; const dx = p.x - t.x; const dy = p.y - t.y;
  return { x: (dx * Math.cos(r) - dy * Math.sin(r)) / scale, y: (dx * Math.sin(r) + dy * Math.cos(r)) / scale };
}

/** 분포 계측: 단계별 평균/표준편차/분위수 (합성·실데이터 구분은 호출자 책임). */
export function distributionStats(values: number[]) {
  const v = values.filter(isNum).slice().sort((a, b) => a - b);
  if (!v.length) return null;
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / v.length);
  const q = (p: number) => v[Math.min(v.length - 1, Math.floor(p * v.length))]!;
  return { n: v.length, mean, sd, min: v[0]!, p25: q(0.25), median: q(0.5), p75: q(0.75), max: v[v.length - 1]!,
    share60to80: v.filter((x) => x >= 60 && x <= 80).length / v.length };
}

/** 결정론적 설명 문장 (LLM 호출 없음, 정량/학습 추정 구분). */
export function explainMetric(e: MetricEvaluation): string | null {
  const def = metricById(e.metricId); if (!def || e.score == null) return null;
  const kind = e.source === "learned_head" || e.source === "semantic_embedding" ? "학습형 추정" : "기기 측정";
  const obs = e.observations[0] ? ` ${e.observations[0]}` : "";
  const contribution = e.finalContribution == null ? "" :
    ` · 기준 대비 ${e.finalContribution > 0 ? "+" : ""}${e.finalContribution.toFixed(1)}점`;
  return `${def.label} ${Math.round(e.score)}점 · ${kind} · 신뢰도 ${e.reliability.toFixed(2)} · 비중 ${(e.effectiveWeight * 100).toFixed(1)}%${contribution}.${obs}`;
}

export const SNAPSHOT_VERSION = "evaluation-1.0.0";
export interface EvaluationSnapshot {
  version: typeof SNAPSHOT_VERSION;
  scoring?: import("./vlmEngine").RepresentativeScore;
  analysisKey?: string;
  measurementId: string | null;
  imageSha256: string | null;
  /** VLM용 축소본의 검증 해시. 채점 입력은 imageSha256을 사용한다. */
  visionImageSha256?: string;
  engine: "basic" | "learned" | "vnext";
  modelVersion: string;
  calibrationVersion: string;
  score: number | null;
  headChecksum: string | null;
  bankChecksum: string | null;
  calibrationChecksum: string | null;
  embeddingSha256: string | null;
  adviceMetrics: MetricEvaluation[];
  rules: import("./viral").ContentAnalysis["topFixes"];
  features: Record<string, { value: number | null; reliability: number; provenance: "client-observed" | "worker" }>;
  canonical: VNextAggregateResult | null;
  shadow: VNextAggregateResult | null;
  explanation: string[];
  limitations: string[];
}

export function buildEvaluation(args: {
  measurementId?: string; imageSha256?: string; embeddingSha256?: string;
  prediction?: VNextPrediction; hairInFrame: boolean;
  result: FaceScoreResult; measured: Record<string, MeasuredFeature>; visual: Record<string, MeasuredFeature>;
  quality: { capture: number; pose: number; lighting: number };
  legacy: { score: number; modelVersion: string | null; artifactSha256: string | null } | null;
}): EvaluationSnapshot {
  const { result, prediction, legacy, quality } = args;
  const inputs: Record<string, MetricInput> = {};
  const features: EvaluationSnapshot["features"] = {};
  const parts = result.metricParts ?? {};
  const basic: MetricEvaluation[] = [];
  const local = (id: string, keys: string[], label: string, limitation: string) => {
    const used = keys.filter(k => parts[k]?.score != null && parts[k]!.weight > 0);
    const entries = used.map(k => {
      const part = parts[k]!;
      const feature = args.visual[k] ?? args.measured[k]!;
      features[k] = { value: feature.value, reliability: feature.reliability, provenance: "client-observed" };
      return { value: part.score!, weight: part.weight * reliabilityWeight(part.reliability) };
    });
    const total = keys.reduce((n, k) => n + (parts[k]?.weight ?? 0), 0);
    const reliability = total ? used.reduce((n, k) => n + parts[k]!.weight * parts[k]!.reliability, 0) / total : 0;
    const refs = [...used];
    const intensity = args.measured.rednessIntensity;
    if (used.includes("rednessAreaRatio") && intensity?.valid &&
        intensity.reliability >= VNEXT_MIN_RELIABILITY && (intensity.value ?? 0) > 10) {
      label += " / 붉은기 강도";
      features.rednessIntensity = { value: intensity.value, reliability: intensity.reliability, provenance: "client-observed" };
      refs.push("rednessIntensity");
    }
    const evidence = refs.map(k => {
      const v = features[k]!.value!;
      if (k.endsWith("AreaRatio")) return (v * 100).toFixed(1) + "%";
      return Math.abs(v).toFixed(3);
    }).join(" / ");
    const complete = used.length === keys.length && used.every(k => parts[k]!.reliability >= VNEXT_MIN_RELIABILITY);
    inputs[id] = {
      score: complete ? generalizedMean(entries, SKIN_FUSION_P) : null, reliability, featureRefs: refs,
      mapping: metricById(id)!.mapping,
      observations: [label + " " + evidence], limitations: [complete ? limitation : "필요한 측정값이 부족해요."],
    };
    // 기본 점수에는 기존 H/S 입력만 포함한다. 반사광 좌우 차이는 VNext 전용이다.
    if (legacy || !complete || id === "skin_finish" || reliability < VNEXT_MIN_RELIABILITY) return;
    const def = metricById(id)!;
    const weight = entries.reduce((sum, part) => sum + part.weight, 0);
    basic.push({
      metricId: id, categoryId: def.categoryId, score: inputs[id]!.score, status: def.status,
      mapping: inputs[id]!.mapping!, source: def.source, visibility: "observed", provenance: "client-observed",
      featureRefs: refs, reliability, effectiveWeight: weight, alpha: weight, observations: inputs[id]!.observations!,
      limitations: [limitation], explanationKey: null, rawContribution: null, contribution: null, finalContribution: null,
    });
  };
  local("facial_balance", ["facialBalance"], "눈꼬리와 볼, 턱의 좌우 배치 오차", "고개 방향에 따라 달라져요.");
  local("contour_harmony", ["contour"], "턱선 안팎의 밝기 대비", "그림자와 배경에 영향을 받아요.");
  local("skin_tone_presentation", ["skinUniformity", "rednessAreaRatio"], "양 볼의 색 편차 / 붉은 영역 비율", "조명과 메이크업의 영향이 있어요.");
  local("skin_texture_presentation", ["skinTexture", "blemishAreaRatio"], "피부 미세 대비 / 국소 색상 차이 비율", "흐림과 사진 압축에 영향을 받아요.");
  local("skin_finish", ["glossOptimal", "reflectionEvenness"], "반사광 편차 / 좌우 차이", "빛의 방향에 따라 달라져요.");
  const pred = prediction?.registryVersion === VNEXT_VERSION ? prediction : undefined;
  for (const def of METRIC_REGISTRY) {
    if (def.source !== "learned_head") continue;
    const visible = def.categoryId !== "hair" || args.hairInFrame;
    const score = visible && pred?.headChecksum ? pred.scores[def.metricId] ?? null : null;
    const refs = pred?.layout === "embedding+semantic" ? ["embedding", "semanticBank"] : ["embedding"];
    const reliability = Math.min(quality.capture, quality.lighting, quality.pose);
    if (score != null) for (const key of refs) {
      features[key] = { value: null, reliability, provenance: "worker" };
    }
    inputs[def.metricId] = {
      score, reliability, featureRefs: refs, mapping: def.mapping,
      observations: [pred?.layout === "embedding+semantic" ? "얼굴 이미지와 의미 특징 기반 추정" : "얼굴 이미지 기반 추정"],
      limitations: [!visible ? "머리 영역이 프레임에 충분히 들어오지 않았어요."
        : score == null ? "이 항목의 학습 모델이 없어요." : "개별 부위나 가림 여부를 직접 확인하기 어려워요."],
    };
  }
  const active = pred?.approved && pred.calibration && pred.calibrationChecksum && pred.headChecksum &&
    pred.bankChecksum && pred.layout === "embedding+semantic" && args.imageSha256 && args.embeddingSha256;
  const aggregate = aggregateVNext(inputs, {
    mode: active ? "production" : "shadow", calibration: pred?.calibration,
    approvedBundle: active ? pred : undefined,
  });
  const engine = active ? "vnext" : legacy ? "learned" : "basic";
  const explanation: string[] = [];
  const limitations: string[] = [];
  if (active) {
    const best = aggregate.strengths[0];
    const improve = aggregate.improvements[0];
    if (best) explanation.push("강점 · " + explainMetric(aggregate.evaluations.find(e => e.metricId === best)!)!);
    const totals = Object.keys(CATEGORY_WEIGHTS) as VNextCategoryId[];
    const contribution = (cat: VNextCategoryId) => aggregate.evaluations
      .filter(e => e.categoryId === cat).reduce((n, e) => n + (e.finalContribution ?? 0), 0);
    const area = totals.sort((a, b) => contribution(b) - contribution(a))[0]!;
    if (contribution(area) > 0) explanation.push(`${CATEGORY_LABELS[area]}의 기여가 가장 커요. 기준 대비 +${contribution(area).toFixed(1)}점이에요.`);
    if (improve) explanation.push(`개선 여지 · ${explainMetric(aggregate.evaluations.find(e => e.metricId === improve)!)}`);
    if (aggregate.partial) limitations.push("평가 범위가 부족해 종합 점수를 산출할 수 없어요.");
  } else if (legacy) {
    limitations.push("학습형 총점에서 개별 영역의 기여도를 분리하기 어려워요.");
  } else {
    const { harmony, skin } = result.localCategories;
    const h = NEUJOH_CATEGORY_WEIGHTS.harmony;
    const t = NEUJOH_CATEGORY_WEIGHTS.skin;
    if (harmony != null && skin != null) {
      const areas = [{ name: "이목구비 조화", score: harmony, weight: h / (h + t) },
        { name: "피부 표현", score: skin, weight: t / (h + t) }];
      areas.sort((a, b) => (b.score - 70) * b.weight - (a.score - 70) * a.weight);
      const [best, other] = areas;
      if (best!.score > 70) explanation.push(`${best!.name} ${Math.round(best!.score)}점이 가장 크게 기여했어요. 반영 비중은 ${Math.round(best!.weight * 100)}%예요.`);
      if (other!.score < 70) explanation.push(`개선 여지 · ${other!.name} ${Math.round(other!.score)}점`);
    }
    limitations.push("기기에서 측정한 얼굴 배치와 윤곽, 피부 표현을 반영해요. 조명과 자세의 영향이 있어요.");
  }
  const adviceMetrics = active ? aggregate.evaluations : legacy ? [] : basic.map(e => {
    const skin = e.categoryId === "skin";
    const group = skin ? ["skinUniformity", "rednessAreaRatio", "blemishAreaRatio", "skinTexture", "glossOptimal"]
      : ["facialBalance", "contour"];
    const total = group.reduce((sum, key) => {
      const part = parts[key];
      return part?.score == null ? sum : sum + part.weight * reliabilityWeight(part.reliability);
    }, 0);
    const weights = NEUJOH_CATEGORY_WEIGHTS;
    const effectiveWeight = e.effectiveWeight / total * (skin ? weights.skin : weights.harmony) / (weights.skin + weights.harmony);
    return { ...e, effectiveWeight, alpha: effectiveWeight };
  });
  if (active) {
    limitations.push(...aggregate.evaluations.filter(e => e.score == null).map(e =>
      `${metricById(e.metricId)!.label} · ${e.limitations[0]}`));
  }
  if (engine === "basic") {
    const best = adviceMetrics.filter(e => e.score! > VNEXT_REFERENCE_SCORE)
      .sort((a, b) => (b.score! - 70) * b.alpha - (a.score! - 70) * a.alpha)[0];
    if (best) explanation.unshift(explainMetric(best)!);
    const improve = adviceMetrics.filter(e => e.score! < VNEXT_REFERENCE_SCORE)
      .sort((a, b) => (a.score! - 70) * a.alpha - (b.score! - 70) * b.alpha)[0];
    if (improve) explanation.push("개선 여지 · " + explainMetric(improve)!);
  }
  return {
    adviceMetrics, rules: [],
    version: SNAPSHOT_VERSION, measurementId: args.measurementId ?? null, imageSha256: args.imageSha256 ?? null,
    engine, modelVersion: active ? "vnext:" + pred.calibrationChecksum : legacy?.modelVersion ?? result.algorithmVersion,
    calibrationVersion: active ? aggregate.calibrationVersion : result.calibrationVersion,
    score: active ? aggregate.calibratedScore == null ? null : Math.round(aggregate.calibratedScore) : legacy?.score ?? result.score,
    headChecksum: pred?.headChecksum ?? legacy?.artifactSha256 ?? null, bankChecksum: pred?.bankChecksum ?? null,
    calibrationChecksum: pred?.calibrationChecksum ?? null, embeddingSha256: args.embeddingSha256 ?? null,
    features, canonical: active ? aggregate : null, shadow: active ? null : aggregate, explanation, limitations,
  };
}
