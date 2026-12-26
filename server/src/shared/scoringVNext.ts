// Scoring VNext — Metric Registry(단일 SoT) + 결정론적 집계/Calibration/설명.
// 검증 전 Metric은 experimental/unavailable로 두고 임의 점수를 만들지 않는다.
// Canonical Score는 기존 검증 엔진이 담당하며, 이 모듈은 검증 완료 전까지
// 상세보기·VLM 입력 컨텍스트·분포 계측용이다 (Production Activation Gate 유지).
import { clamp, isNum } from "./scoring";

export const VNEXT_VERSION = "scoring-vnext-1.0.0";
export const VNEXT_CALIBRATION_VERSION = "calib-vnext-experimental-1";
export const VNEXT_REFERENCE_SCORE = 70;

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
  M("feature_definition", "face", "이목구비 선명도", 0.07, "semantic_embedding", ["eyeVitality"], "experimental", "시각적 개성(visual_signature) 제외"),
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
  source: MetricSource; featureRefs: string[]; reliability: number;
  effectiveWeight: number; observations: string[]; limitations: string[];
  explanationKey: string | null; contribution: number | null;
}
export interface MetricInput { score: number | null; reliability?: number; observations?: string[]; limitations?: string[]; }

/** Category 집계: reliability 가중, missing은 0/70 대체 없이 제외, coverage 별도. */
export function aggregateVNext(inputs: Record<string, MetricInput>) {
  const evaluations: MetricEvaluation[] = [];
  const categories: Record<string, { score: number | null; coverage: number }> = {};
  let rawWeighted = 0; let rawWeightSum = 0;
  for (const cat of Object.keys(CATEGORY_WEIGHTS) as VNextCategoryId[]) {
    const defs = METRIC_REGISTRY.filter((m) => m.categoryId === cat);
    const catWeight = defs.reduce((s, m) => s + m.weight, 0);
    let num = 0; let den = 0; let covered = 0;
    for (const def of defs) {
      const input = inputs[def.metricId];
      const usable = def.status !== "unavailable" && input && isNum(input.score) &&
        (input.reliability ?? 1) >= 0.15;
      const reliability = usable ? clamp(input!.reliability ?? 1, 0, 1) : 0;
      const relWeight = 0.5 + 0.5 * reliability;
      const effW = usable ? def.weight * relWeight : 0;
      if (usable) { num += effW * clamp(input!.score!, 0, 100); den += effW; covered += def.weight; }
      evaluations.push({
        metricId: def.metricId, categoryId: cat,
        score: usable ? clamp(input!.score!, 0, 100) : null,
        source: def.source, featureRefs: def.requiredFeatures, reliability,
        effectiveWeight: effW, observations: input?.observations ?? [],
        limitations: usable ? (input?.limitations ?? []) : ["측정 불가 또는 미검증 Metric"],
        explanationKey: usable ? `${def.metricId}:${(input!.score! >= 80 ? "high" : input!.score! >= 60 ? "mid" : "low")}` : null,
        contribution: usable ? effW * (clamp(input!.score!, 0, 100) - VNEXT_REFERENCE_SCORE) : null,
      });
    }
    const score = den > 0 ? num / den : null;
    categories[cat] = { score, coverage: catWeight > 0 ? covered / catWeight : 0 };
    if (score != null) { rawWeighted += CATEGORY_WEIGHTS[cat] * score; rawWeightSum += CATEGORY_WEIGHTS[cat]; }
  }
  const coverage = evaluations.reduce((s, e) => s + (e.score != null ? (metricById(e.metricId)?.weight ?? 0) : 0), 0);
  const rawScore = rawWeightSum > 0 ? rawWeighted / rawWeightSum : null;
  return {
    version: VNEXT_VERSION, calibrationVersion: VNEXT_CALIBRATION_VERSION,
    evaluations, categories, coverage,
    partial: coverage < 0.6,
    rawScore, calibratedScore: rawScore == null ? null : calibrateVNext(rawScore),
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
