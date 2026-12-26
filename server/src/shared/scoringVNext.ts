// Scoring VNext — Metric Registry(단일 SoT) + 결정론적 집계/Calibration/설명.
// 검증 전 Metric은 experimental/unavailable로 두고 임의 점수를 만들지 않는다.
// Canonical Score는 기존 검증 엔진이 담당하며, 이 모듈은 검증 완료 전까지
// 상세보기·VLM 입력 컨텍스트·분포 계측용이다 (Production Activation Gate 유지).
import { clamp, isNum } from "./scoring";

export const VNEXT_VERSION = "scoring-vnext-1.0.0";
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
  visibilityRequirement: "해당 ROI가 프레임에 보이고 가려짐이 적을 것",
  mapping: source === "geometry" || source === "image_statistics" ? "empirical-monotonic" : "learned-regression",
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
  // eyeVitality는 EAR(눈 종횡비) 기하 측정 기반이므로 source는 geometry다
  // (semantic_embedding 아님). Metric 자체는 미검증이라 experimental 유지.
  M("feature_definition", "face", "이목구비 선명도", 0.07, "geometry", ["eyeVitality"], "experimental", "시각적 개성(visual_signature) 제외"),
  M("skin_tone_presentation", "skin", "피부톤 표현", 0.05, "image_statistics", ["skinUniformity", "localVariation"], "available", "피부 밝기 자체 제외"),
  M("skin_texture_presentation", "skin", "피부 질감 표현", 0.05, "image_statistics", ["skinTexture"], "available", "메이크업 완성도 제외"),
  M("skin_finish", "skin", "피부 표현 완성도", 0.05, "image_statistics", ["glossOptimal"], "experimental", "메이크업/그루밍 제외"),
  M("hair_face_harmony", "hair", "헤어-얼굴 조화", 0.10, "semantic_embedding", [], "experimental", "얼굴 윤곽 자체 제외"),
  M("hair_silhouette", "hair", "헤어 실루엣", 0.08, "semantic_embedding", [], "experimental", "얼굴 배치 제외"),
  M("hair_texture_grooming", "hair", "헤어 질감·정돈", 0.07, "semantic_embedding", [], "experimental", "피부 질감 제외"),
  M("color_harmony", "styling", "색감 조화", 0.05, "semantic_embedding", [], "experimental", "피부톤 제외"),
  M("makeup_grooming", "styling", "메이크업·그루밍", 0.05, "semantic_embedding", [], "experimental", "피부 반사광 제외"),
  M("outfit_accessory_harmony", "styling", "착장·액세서리 조화", 0.05, "semantic_embedding", [], "unavailable", "프레임 밖 착장 추정 제외"),
  M("aesthetic_coherence", "vibe", "스타일 일관성", 0.08, "semantic_embedding", [], "experimental", "전체 인상 총합 제외"),
  M("visual_signature", "vibe", "시각적 개성", 0.06, "semantic_embedding", [], "experimental", "이목구비 선명도 제외"),
  M("overall_impression", "vibe", "전체 인상", 0.06, "learned_head", [], "experimental", "개별 Metric 중복 반영 제외"),
];
export const METRIC_IDS = METRIC_REGISTRY.map((m) => m.metricId);
export const metricById = (id: string) => METRIC_REGISTRY.find((m) => m.metricId === id) ?? null;

export interface MetricEvaluation {
  metricId: string; categoryId: VNextCategoryId; score: number | null;
  /** Registry status. production에서 차단된 experimental도 그대로 노출된다. */
  status: MetricStatus;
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
export interface MetricInput { score: number | null; reliability?: number; observations?: string[]; limitations?: string[]; }
export interface AggregateVNextOptions { mode?: VNextMode; }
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
        (mode === "shadow" && def.status === "experimental");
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
        source: r.def.source, featureRefs: r.def.requiredFeatures,
        reliability: r.reliability, alpha, effectiveWeight: alpha,
        observations: r.input?.observations ?? [],
        limitations: r.usable ? (r.input?.limitations ?? [])
          : r.def.status === "unavailable"
            ? ["unavailable Metric은 어떤 모드에서도 점수화하지 않음"]
            : r.def.status === "experimental" && mode === "production"
              ? ["experimental Metric은 production 모드에서 차단됨 (shadow 명시 시에만 허용)"]
              : ["측정 불가 또는 신뢰도 부족"],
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
  const calibratedScore = rawScore == null ? null : calibrateVNext(rawScore);
  const calibratedReferenceScore = calibrateVNext(VNEXT_REFERENCE_SCORE);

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
    version: VNEXT_VERSION, calibrationVersion: VNEXT_CALIBRATION_VERSION, mode,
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
  const kind = e.source === "learned_head" || e.source === "semantic_embedding" ? "학습형 추정" : "정량 측정";
  const obs = e.observations[0] ? ` ${e.observations[0]}` : "";
  return `${def.label}: ${Math.round(e.score)}점 (${kind}, 신뢰도 ${e.reliability.toFixed(2)}).${obs}`;
}
