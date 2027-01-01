import { reliabilityWeight, generalizedMean, SKIN_FUSION_P, NEUJOH_CATEGORY_WEIGHTS, type FaceScoreResult, type MeasuredFeature } from "./scoring";

export const VNEXT_VERSION = "scoring-vnext-1.1.0";
export const VNEXT_REFERENCE_SCORE = 70;
export const VNEXT_MIN_RELIABILITY = 0.15;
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
import type { FaceSpans } from "./faceGeometry";

export interface EvaluationSnapshot {
  photoQuality?: Pick<FaceScoreResult["qualitySummary"], "poseQuality" | "lightingQuality">;
  faceSpans?: FaceSpans;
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
  rules: import("./viral").StoredAnalysis["topFixes"];
  features: Record<string, { value: number | null; reliability: number; provenance: "client-observed" | "worker" }>;
  canonical: VNextAggregateResult | null;
  shadow: VNextAggregateResult | null;
  explanation: string[];
  limitations: string[];
}

export function buildEvaluation(args: {
  measurementId?: string; imageSha256?: string;
  result: FaceScoreResult; measured: Record<string, MeasuredFeature>; visual: Record<string, MeasuredFeature>;
}): EvaluationSnapshot {
  const { result } = args;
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
    const metric = {
      score: complete ? generalizedMean(entries, SKIN_FUSION_P) : null, reliability, featureRefs: refs,
      mapping: metricById(id)!.mapping,
      observations: [label + " " + evidence], limitations: [complete ? limitation : "이 사진에선 잘 안 보여요."],
    };
    // 기본 점수에는 기존 H/S 입력만 포함한다. 반사광 좌우 차이는 VNext 전용이다.
    if (!complete || id === "skin_finish" || reliability < VNEXT_MIN_RELIABILITY) return;
    const def = metricById(id)!;
    const weight = entries.reduce((sum, part) => sum + part.weight, 0);
    basic.push({
      metricId: id, categoryId: def.categoryId, score: metric.score, status: def.status,
      mapping: metric.mapping!, source: def.source, visibility: "observed", provenance: "client-observed",
      featureRefs: refs, reliability, effectiveWeight: weight, alpha: weight, observations: metric.observations!,
      limitations: [limitation], explanationKey: null, rawContribution: null, contribution: null, finalContribution: null,
    });
  };
  local("facial_balance", ["facialBalance"], "눈꼬리와 볼, 턱의 좌우 배치 오차", "고개 방향에 따라 달라져요.");
  local("contour_harmony", ["contour"], "턱선 안팎의 밝기 대비", "그림자와 배경에 영향을 받아요.");
  local("skin_tone_presentation", ["skinUniformity", "rednessAreaRatio"], "양 볼의 색 편차 / 붉은 영역 비율", "빛과 메이크업에 따라 달라져요.");
  local("skin_texture_presentation", ["skinTexture", "blemishAreaRatio"], "피부 미세 대비 / 국소 색상 차이 비율", "사진이 흐리거나 압축되면 달라져요.");
  local("skin_finish", ["glossOptimal", "reflectionEvenness"], "반사광 편차 / 좌우 차이", "빛의 방향에 따라 달라져요.");
  const explanation: string[] = [];
  const limitations: string[] = [];
  const { harmony, skin } = result.localCategories;
  const h = NEUJOH_CATEGORY_WEIGHTS.harmony;
  const t = NEUJOH_CATEGORY_WEIGHTS.skin;
  if (harmony != null && skin != null) {
    const areas = [{ name: "이목구비 조화", score: harmony, weight: h / (h + t) },
      { name: "피부 표현", score: skin, weight: t / (h + t) }];
    areas.sort((a, b) => (b.score - 70) * b.weight - (a.score - 70) * a.weight);
    const [best, other] = areas;
    if (best!.score > 70) explanation.push(`${best!.name} ${Math.round(best!.score)}점이 오늘의 주인공! 비중은 ${Math.round(best!.weight * 100)}%예요.`);
    if (other!.score < 70) explanation.push(`개선 여지 · ${other!.name} ${Math.round(other!.score)}점`);
  }
  limitations.push("얼굴 배치, 윤곽, 피부 표현을 봤어요. 빛과 자세에 따라 달라져요.");
  const adviceMetrics = basic.map(e => {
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
  const best = adviceMetrics.filter(e => e.score! > VNEXT_REFERENCE_SCORE)
    .sort((a, b) => (b.score! - 70) * b.alpha - (a.score! - 70) * a.alpha)[0];
  if (best) explanation.unshift(explainMetric(best)!);
  const improve = adviceMetrics.filter(e => e.score! < VNEXT_REFERENCE_SCORE)
    .sort((a, b) => (a.score! - 70) * a.alpha - (b.score! - 70) * b.alpha)[0];
  if (improve) explanation.push("개선 여지 · " + explainMetric(improve)!);
  return {
    adviceMetrics, rules: [],
    engine: "basic", modelVersion: result.algorithmVersion, calibrationVersion: result.calibrationVersion,
    score: result.score, headChecksum: null, bankChecksum: null, calibrationChecksum: null, embeddingSha256: null,
    features, canonical: null, shadow: null, explanation, limitations,
    version: SNAPSHOT_VERSION, measurementId: args.measurementId ?? null, imageSha256: args.imageSha256 ?? null,
  };
}
