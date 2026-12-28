/* ================================================================
 * 느좋력 스코어링 엔진 V3 (neujoh-4.0.0) — 클라이언트·서버 공유 순수 모듈
 *
 * 느좋력의 정의: 현재 촬영된 얼굴과 스타일링이 얼마나 매력적이고
 * 조화로우며 감각적인 인상을 전달하는가. 평소 대비 컨디션, 건강
 * 상태, 수학적 대칭성, 피부의 완벽함, 표정의 자연스러움과는 구분한다.
 *
 * 다섯 평가 영역: H 얼굴 조화 25% · S 피부 표현 15% ·
 * F 헤어·얼굴 프레이밍 20% · C 색상·스타일링 조화 15% ·
 * V 전체 분위기 25%. 로컬 분석은 H·S만 측정해 "기본 분석 점수"를
 * 만들고, F·C·V와 H·S 보완은 동의 기반 Vision rubric이 담당한다
 * (shared/vlmEngine.ts). 개인 컨디션(기준선 대비)은 최종 점수에 합산하지
 * 않고 별도 지표로만 제공한다. 표정 점수는 완전히 제거됐다 —
 * 표정 proxy는 측정 reliability 용도로만 남는다.
 *
 * 기존 Hybrid(G/V/C 융합, neujoh-3.0.0)와 neujoh-2.0.0 경로는
 * Evaluation Harness 비교·ablation용으로만 보존하며 최종 점수에
 * 쓰이지 않는다. Calibration은 identity (실측 데이터 없음).
 * 상세: docs/SCORING-V3.md
 *
 * 이미지 분석(extract.ts)과 분리된 결정론적 순수 함수만 포함한다.
 * 동일한 feature + 기준선 snapshot + 버전이 주어지면 항상 동일한 점수.
 * 서버는 이 모듈로 canonical score를 재계산한다(사진 분석은 하지 않음).
 *
 * 측정 타당성 주의: 모든 feature는 사진 기반 시각 proxy이며 부종·피로·
 * 피부 질환의 진단값이 아니다. Visual calibration은 검증 데이터셋이
 * 없는 experimental 임시값이며 인구 분포를 주장하지 않는다.
 * measurementNoiseFloor(epsilon)는 반복 촬영 실측이 아닌 초기 heuristic.
 *
 * 촬영 게이트·적응형 reliability는 shared/capture.ts가 담당한다
 * (hard gate만 차단, 허용 범위 안 차이는 reliability 감쇠).
 * ================================================================ */

import {
  CAPTURE_CONFIG,
  CAPTURE_CONFIG_VERSION,
} from "./capture";

export type CategoryKey = "puffiness" | "skin" | "fatigue";
export type VisualKey =
  | "skinUniformity"
  | "eyeVitality"
  | "facialBalance"
  | "contour"
  | "skinTexture"
  | "localVariation"
  | "glossOptimal"
  | "reflectionEvenness";
/** V3 다섯 평가 영역 */
export type NeujohCategoryKey =
  | "harmony"
  | "skin"
  | "hairFraming"
  | "colorStyling"
  | "vibe";
export const NEUJOH_CATEGORY_LABELS: Record<NeujohCategoryKey, string> = {
  harmony: "얼굴 조화",
  skin: "피부 표현",
  hairFraming: "헤어·프레이밍",
  colorStyling: "색상·스타일링",
  vibe: "전체 분위기",
};
export const NEUJOH_CATEGORY_WEIGHTS: Record<NeujohCategoryKey, number> = {
  harmony: 0.25,
  skin: 0.15,
  hairFraming: 0.2,
  colorStyling: 0.15,
  vibe: 0.25,
};
/** 피부 표현 하위 점수 (전역 균일도와 종합 점수를 구분한다) */
export interface SkinSubScores {
  uniformity: number | null; // U 전역 톤 균일도
  redness: number | null; // R 국소 붉은기 표현
  blemish: number | null; // B 국소 잡티 표현
  texture: number | null; // T 텍스처 표현
  shine: number | null; // L 광택·마무리 균형
  coverage: number; // 확보된 하위 가중치 비율 0..1
}
/** basic: 로컬 H·S / enhanced: Vision 포함 참고 구분 / legacy: 구 기록 /
 * learned: 검증된 학습형 모델 canonical 점수가 대표 점수인 기록 */
export type ScoreKind = "basic" | "enhanced" | "legacy" | "learned";
export type ComponentKey = "geometry" | "appearance" | "condition";
export type LegacyVisualKey =
  | "skinUniformity"
  | "eyeVitality"
  | "facialBalance"
  | "contour";
export type Slot = "morning" | "evening";

export interface MeasuredFeature {
  value: number | null;
  reliability: number; // 0..1, feature별 측정 신뢰도 (landmark confidence 아님)
  valid: boolean;
  reasons: string[];
}

export interface BaselineStat {
  median: number;
  sigma: number; // max(1.4826*MAD, noiseFloor)
  mad: number;
  n: number;
}

export interface BaselineSnapshot {
  adaptive: Partial<Record<string, BaselineStat>>;
  anchor: Partial<Record<string, BaselineStat>> | null;
  effectiveDays: number; // adaptive에 사용된 서로 다른 유효 날짜 수
  anchorDays: number;
  slotSplit: boolean;
  reliability: number; // baselineQuality 0..1
  anchorWindow: { start: string; end: string } | null;
}

export interface HistoryRow {
  dateKey: string;
  slot: Slot;
  qualityOk: boolean;
  features: Record<string, number | null>;
  featureReliability?: Record<string, number>;
  featureSchemaVersion?: string;
  corrupt?: boolean;
}

export interface QualitySummary {
  captureQuality: number;
  poseQuality: number;
  lightingQuality: number;
  featureCoverage: number;
  effectiveCoverage: number; // reliability 가중 커버리지
  overallQuality: number; // 통계적 신뢰구간/정확도 확률이 아님
  baselineReliability: number;
}

export interface FaceScoreResult {
  status: "valid" | "provisional" | "retake";
  score: number | null;
  visualImpressionScore: number | null;
  dailyConditionScore: number | null;
  confidence: number; // = overallQuality (하위 호환 이름)
  qualitySummary: QualitySummary;
  categories: Record<CategoryKey, number | null>;
  categoryCoverage: Record<CategoryKey, number>;
  contributions: Record<CategoryKey, number> | null;
  baselineDays: number;
  baseline: BaselineSnapshot | null;
  alpha: number; // legacy 컨디션 반영 비중 0..0.4 (비교용)
  components: Record<ComponentKey, number | null>;
  componentCoverage: Record<"geometry" | "appearance", number>;
  weights: Record<ComponentKey, number>;
  fusionParameter: number;
  rawScore: number | null; // calibration 전 융합값
  bonus: number;
  legacyScore: number | null; // neujoh-2.0.0 방식 비교 점수
  conditionUnavailableReason: "baseline_insufficient" | "coverage_insufficient" | null;
  shapley: Record<ComponentKey, number> | null; // 기준 75 대비 기여 (합 = raw+bonus-75 근사)
  measurementQuality: number;
  featureCoverage: number;
  baselineReliability: number;
  /** V3: 로컬 기본 분석 (H·S만, Vision 미포함) */
  localCategories: { harmony: number | null; skin: number | null };
  skinSubScores: SkinSubScores;
  /** 기본 분석 점수 (H·S 재정규화). enhanced와 동일 조건 점수가 아니다 */
  localScore: number | null;
  scoreKind: ScoreKind;
  highlights: string[];
  improvementPoints: string[];
  retakeReasons: string[];
  algorithmVersion: string;
  featureSchemaVersion: string;
  calibrationVersion: string;
  experimental: boolean;
  metricParts?: LocalCategoryResult["metricParts"];
  visualIndicators: Partial<Record<VisualKey, number | null>>;
  featureDetails: Record<
    string,
    | { excluded: true; reasons: string[] }
    | {
        value: number;
        mu: number;
        sigma: number;
        z: number;
        zAdaptive: number;
        zAnchor: number | null;
        score: number;
        reliability: number;
      }
  >;
}

// 버전명 주의: 기존 Hybrid가 이미 neujoh-3.0.0을 사용하므로 V3 개편은
// neujoh-4.0.0으로 구분한다. 기존 기록의 점수는 재계산·덮어쓰지 않는다.
export const ALGORITHM_VERSION = "neujoh-4.0.0";
export const LEGACY_ALGORITHM_VERSION = "neujoh-3.0.0";
export const FEATURE_SCHEMA_VERSION = "feature-4.0.0";
export const CALIBRATION_VERSION = "calib-experimental-4";
export const MODEL_VERSION = "mediapipe-face-mesh-0.4.1633559619";
// config-3.1.0: 촬영 게이트 완화(capture-1.0.0) + feature별 적응형
// reliability + 기준선 feature reliability 하한. 채점 가중치·mapping은
// config-3.0.0과 동일하다.
export const CONFIG_VERSION = "config-4.0.0";
export const SUPPORTED_ALGORITHM_VERSIONS = [ALGORITHM_VERSION] as const;
export const SUPPORTED_FEATURE_SCHEMAS = [
  FEATURE_SCHEMA_VERSION,
  "feature-3.0.0",
  "feature-2.0.0",
  "feature-1.0.0",
  "legacy-1.0.0",
] as const;

/* Feature 정의: 단위·유효범위·방향·noise floor·카테고리 소속.
 * eyeOpenness는 붓기·피로 양쪽에 속하지만 총 유효 가중치 상한으로
 * 중복 반영을 제한한다 (effectiveMemberships 참조). */
export type MappingKind =
  | "increasing"
  | "decreasing"
  | "optimal_range"
  | "personal_deviation";
/** Feature Registry 항목. 클라이언트·서버가 이 정의를 공유한다. */
export interface FeatureDef {
  label: string;
  unit: string;
  range: [number, number];
  direction: 1 | -1;
  noiseFloor: number;
  memberships: Partial<Record<CategoryKey, number>>;
  category: "geometry" | "appearance" | "condition";
  mapping: MappingKind;
  /** noise-aware soft threshold delta. 실측 오차 모델이 없어 기본 0. */
  noiseDelta: number;
  parameters: Record<string, number>;
  schemaVersion: string;
}
const F3 = FEATURE_SCHEMA_VERSION;
type FeatureDefBase = Omit<
  FeatureDef,
  "category" | "mapping" | "noiseDelta" | "parameters" | "schemaVersion"
>;
const FEATURE_DEFS_BASE: Record<string, FeatureDefBase> = {
  cheekWidthRatio: {
    label: "볼 너비 비율", unit: "볼너비/얼굴높이 (무차원)", range: [0.4, 1.2],
    direction: -1, noiseFloor: 0.008, memberships: { puffiness: 0.35 },
  },
  lowerFaceWidth: {
    label: "하안면 너비", unit: "턱너비/양안거리 (무차원)", range: [0.6, 2.6],
    direction: -1, noiseFloor: 0.02, memberships: { puffiness: 0.25 },
  },
  jawSharpness: {
    label: "턱선 선명도", unit: "정규화 gradient (무차원)", range: [0, 1.5],
    direction: 1, noiseFloor: 0.05, memberships: { puffiness: 0.2 },
  },
  eyeOpenness: {
    label: "눈 뜨임 비율", unit: "EAR (무차원)", range: [0.05, 0.55],
    direction: 1, noiseFloor: 0.012, memberships: { puffiness: 0.2, fatigue: 0.35 },
  },
  redness: {
    label: "볼 붉은기", unit: "CIELAB a* 상대값 (볼-이마)", range: [-25, 40],
    direction: -1, noiseFloor: 0.8, memberships: { skin: 0.2 },
  },
  skinUniformity: {
    label: "전역 피부톤 균일도", unit: "-robust dispersion (CIELAB)", range: [-40, 0],
    direction: 1, noiseFloor: 0.6, memberships: { skin: 0.2 },
  },
  // 국소 피부 표현 (shared/skin.ts): 전역 평균에서 희석되지 않는
  // patch 단위 local reference 대비 잔차 지표.
  rednessAreaRatio: {
    label: "국소 붉은 영역 비율", unit: "유효 피부 샘플 비율 (0..1)", range: [0, 1],
    direction: -1, noiseFloor: 0.01, memberships: { skin: 0.2 },
  },
  rednessIntensity: {
    label: "국소 붉은기 강도", unit: "a* 잔차 p95 (CIELAB)", range: [-10, 40],
    direction: -1, noiseFloor: 1.0, memberships: {},
  },
  blemishAreaRatio: {
    label: "국소 잡티 후보 비율", unit: "유효 피부 샘플 비율 (0..1)", range: [0, 1],
    direction: -1, noiseFloor: 0.01, memberships: { skin: 0.15 },
  },
  glossDeviation: {
    label: "피부 광택 편차", unit: "적정구간 이탈량 (L*)", range: [0, 60],
    direction: -1, noiseFloor: 0.8, memberships: { skin: 0.15 },
  },
  skinTexture: {
    label: "피부 텍스처 거칠기", unit: "정규화 Laplacian 응답 (무차원)", range: [0, 1.5],
    direction: -1, noiseFloor: 0.04, memberships: { skin: 0.1 },
  },
  symmetryError: {
    label: "좌우 반사 오차", unit: "정규화 거리 (양안거리=1)", range: [0, 0.5],
    direction: -1, noiseFloor: 0.008, memberships: {},
  },
  underEyeDiff: {
    label: "눈밑 명도 차이", unit: "CIELAB L* (볼-눈밑)", range: [-20, 45],
    direction: -1, noiseFloor: 1.2, memberships: { fatigue: 0.45 },
  },
  eyeContour: {
    label: "눈가 윤곽 그림자", unit: "정규화 gradient (무차원)", range: [0, 1.5],
    direction: -1, noiseFloor: 0.05, memberships: { fatigue: 0.2 },
  },
};
const FEATURE_META: Record<
  string,
  Pick<FeatureDef, "category" | "mapping" | "parameters">
> = {
  cheekWidthRatio: { category: "geometry", mapping: "personal_deviation", parameters: {} },
  lowerFaceWidth: { category: "geometry", mapping: "personal_deviation", parameters: {} },
  jawSharpness: { category: "geometry", mapping: "personal_deviation", parameters: {} },
  eyeOpenness: { category: "geometry", mapping: "personal_deviation", parameters: {} },
  symmetryError: { category: "geometry", mapping: "decreasing", parameters: { center: 0.04, k: 40 } },
  rednessAreaRatio: { category: "appearance", mapping: "personal_deviation", parameters: {} },
  rednessIntensity: { category: "appearance", mapping: "personal_deviation", parameters: {} },
  blemishAreaRatio: { category: "appearance", mapping: "personal_deviation", parameters: {} },
  redness: { category: "appearance", mapping: "personal_deviation", parameters: {} },
  skinUniformity: { category: "appearance", mapping: "personal_deviation", parameters: {} },
  glossDeviation: { category: "appearance", mapping: "optimal_range", parameters: { optimalCenter: 0, tolerance: 8 } },
  skinTexture: { category: "appearance", mapping: "personal_deviation", parameters: {} },
  underEyeDiff: { category: "appearance", mapping: "personal_deviation", parameters: {} },
  eyeContour: { category: "appearance", mapping: "personal_deviation", parameters: {} },
};
/** 중앙 Feature Registry (클라이언트·서버 공유). */
export const FEATURE_REGISTRY: Record<string, FeatureDef> = Object.fromEntries(
  Object.entries(FEATURE_DEFS_BASE).map(([id, base]) => [
    id,
    {
      ...base,
      category: FEATURE_META[id]?.category ?? "condition",
      mapping: FEATURE_META[id]?.mapping ?? "personal_deviation",
      parameters: FEATURE_META[id]?.parameters ?? {},
      noiseDelta: 0, // 실측 오차 모델 없음 — 임의 확정 금지
      schemaVersion: F3,
    } satisfies FeatureDef,
  ]),
);
export const FEATURE_DEFS = FEATURE_REGISTRY;
export const FEATURE_KEYS = Object.keys(FEATURE_DEFS);
const LEGACY_KEY_MAP: Record<string, string> = {
  eyeOpennessF: "eyeOpenness",
  skinUniformityF: "skinUniformity",
};

/** 레거시(1.0.0) 키를 현재 스키마로 정규화. 알 수 없는 키는 버린다. */
export function normalizeFeatureValues(
  raw: Record<string, unknown> | null | undefined,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = FEATURE_DEFS[k] ? k : LEGACY_KEY_MAP[k];
    if (!key) continue;
    if (out[key] != null) continue; // 현재 키 우선
    out[key] = typeof v === "number" && Number.isFinite(v) ? v : null;
  }
  return out;
}

export function isValidFeatureValue(key: string, v: unknown): v is number {
  const def = FEATURE_DEFS[key];
  return (
    !!def &&
    typeof v === "number" &&
    Number.isFinite(v) &&
    v >= def.range[0] &&
    v <= def.range[1]
  );
}

/* 실험용 스코어링 파라미터. 기본값은 현재 프로덕션 CONFIG와 동일하며,
 * 평가 모드에서만 override한다. 검증되지 않은 값을 프로덕션 기본값으로
 * 승격하지 않는다 (docs/EVALUATION.md). featureWeightMultipliers는
 * registry membership/visual 지표 가중치에 곱해지는 상대 배율(1=현재)이다. */
export interface ScoringParams {
  featureWeightMultipliers?: Record<string, number>;
  componentWeights?: Partial<Record<ComponentKey, number>>;
  conditionWeights?: Partial<Record<CategoryKey, number>>;
  fusionParameter?: number; // generalized mean p
  noiseFloorScale?: number; // registry noiseFloor 배율
  mappingSlope?: number; // condition sigmoid a
  mappingCenter?: number; // condition sigmoid b (z=0 점수 결정)
  visualExponent?: number;
  visualCenterShift?: number; // visual mu 이동 (sigma 단위)
  visualSigmaScale?: number;
  optimalToleranceScale?: number; // optimal-range 지표 tolerance(sigma) 배율
  adaptiveWeight?: number; // anchor 가중치는 1-adaptiveWeight
  coverageThreshold?: number; // visual/category coverage 하한
  effectiveCoverageThreshold?: number;
  bonusEnabled?: boolean;
  bonusMax?: number;
}
export interface ResolvedScoringParams {
  featureWeightMultipliers: Record<string, number>;
  componentWeights: Record<ComponentKey, number>;
  conditionWeights: Record<CategoryKey, number>;
  fusionParameter: number;
  noiseFloorScale: number;
  mappingSlope: number;
  mappingCenter: number;
  visualExponent: number;
  visualCenterShift: number;
  visualSigmaScale: number;
  optimalToleranceScale: number;
  adaptiveWeight: number;
  coverageThreshold: number;
  effectiveCoverageThreshold: number;
  bonusEnabled: boolean;
  bonusMax: number;
}

export const CONFIG = {
  algorithmVersion: ALGORITHM_VERSION,
  featureSchemaVersion: FEATURE_SCHEMA_VERSION,
  calibrationVersion: CALIBRATION_VERSION,
  experimental: true,
  // 촬영 게이트는 shared/capture.ts의 CAPTURE_CONFIG가 canonical이다.
  // 아래 값은 하위 호환용 요약(허용 영역)이며 게이트 판정에 직접
  // 쓰지 않는다. 권장 영역은 차단 조건이 아니다.
  quality: {
    rollMaxDeg: CAPTURE_CONFIG.allowed.rollDeg,
    yawMaxDeg: CAPTURE_CONFIG.allowed.yawDeg,
    pitchMaxDeg: CAPTURE_CONFIG.allowed.pitchDeg,
    faceWidthMin: CAPTURE_CONFIG.allowed.faceWidthMin,
    faceWidthMax: CAPTURE_CONFIG.allowed.faceWidthMax,
    brightnessMinL: CAPTURE_CONFIG.hard.brightnessMinL,
    brightnessMaxL: CAPTURE_CONFIG.hard.brightnessMaxL,
    overexposedFracMax: CAPTURE_CONFIG.hard.overexposedFracMax,
    blurMinRatio: CAPTURE_CONFIG.hard.blurMinRatio,
    occlusionOutlierMax: CAPTURE_CONFIG.hard.occlusionOutlierMax,
    mouthOpenMax: CAPTURE_CONFIG.hard.mouthOpenMax,
    earMin: CAPTURE_CONFIG.hard.earMin,
  },
  /* Visual(legacy 비교용): bounded monotonic mapping (로지스틱 CDF 근사,
   * 인구 ECDF 아님). 표정 지표는 V3에서 완전히 제거됐다.
   * skinUniformity mapping은 기존(mu=-6.5)이 dispersion 약 2에서
   * 96점으로 포화돼 mu=-5.0으로 완화했다 (docs/SCORING-V3.md). */
  visual: {
    skinUniformity: { label: "전역 피부톤 균일도", weight: 0.35, mu: -5.0, sigma: 2.0, normalization: "bounded-monotonic" },
    eyeVitality: { label: "눈가 생기", weight: 0.3, mu: 0.255, sigma: 0.045, normalization: "bounded-monotonic" },
    facialBalance: { label: "얼굴 좌우 균형", weight: 0.15, mu: -0.04, sigma: 0.025, normalization: "bounded-monotonic" },
    contour: { label: "턱선·윤곽 선명도", weight: 0.2, mu: 0.45, sigma: 0.25, normalization: "bounded-monotonic" },
  } satisfies Record<LegacyVisualKey, { label: string; weight: number; mu: number; sigma: number; normalization: string }>,
  /* Hybrid 컴포넌트 지표 (raw feature → 비선형 mapping).
   * mu/sigma·optimal center는 검증 전 임시 calibration이다. 보편적
   * 얼굴 비율을 최적값으로 주장하지 않는다. */
  components: {
    geometry: {
      facialBalance: { label: "얼굴 좌우 균형", weight: 0.55, mapping: "increasing", mu: -0.04, sigma: 0.025 },
      contour: { label: "턱선·윤곽 선명도", weight: 0.45, mapping: "increasing", mu: 0.45, sigma: 0.25 },
    },
    appearance: {
      skinUniformity: { label: "전역 피부톤 균일도", weight: 0.3, mapping: "increasing", mu: -5.0, sigma: 2.0 },
      skinTexture: { label: "피부 텍스처", weight: 0.18, mapping: "increasing", mu: -0.35, sigma: 0.2 },
      eyeVitality: { label: "눈가 생기", weight: 0.27, mapping: "increasing", mu: 0.255, sigma: 0.045 },
      localVariation: { label: "국소 색상 균일도", weight: 0.15, mapping: "increasing", mu: -3.5, sigma: 2 },
      glossOptimal: { label: "광택 적정도", weight: 0.1, mapping: "increasing", mu: -4, sigma: 5 },
    },
  } satisfies Record<
    "geometry" | "appearance",
    Partial<Record<VisualKey, { label: string; weight: number; mapping: string; mu: number; sigma: number }>>
  >,
  hybrid: {
    weights: { geometry: 0.25, appearance: 0.45, condition: 0.3 },
    fusionParameter: 0.5, // 초기 실험값 (0.3/0.5/0.7/1.0 비교 대상)
    mode: "hybrid-experimental" as "legacy" | "hybrid-experimental" | "hybrid-validated",
  },
  /* Final calibration: 실측 데이터가 없어 identity. 검증 후 empirical
   * quantile / isotonic 등으로 교체한다. 단조 증가를 테스트로 고정. */
  calibration: {
    kind: "identity" as const,
    points: [
      [0, 0],
      [100, 100],
    ] as [number, number][],
  },
  visualExponent: 0.45,
  visualCoverageMin: 0.6,
  conditionWeights: { puffiness: 0.36, skin: 0.32, fatigue: 0.32 } satisfies Record<CategoryKey, number>,
  categoryLabels: { puffiness: "볼·윤곽", skin: "피부", fatigue: "눈가" } satisfies Record<CategoryKey, string>,
  categoryCoverageMin: 0.6,
  effectiveCoverageMin: 0.3, // reliability 가중 커버리지 하한 (초기값)
  featureReliabilityMin: 0.15,
  duplicateWeightCap: 0.15, // 한 feature의 C 내 총 유효 가중치 상한
  sigmoid: { a: 0.8, b: Math.log(3) },
  final: { maxAlpha: 0.4, bonusMax: 3, bonusStart: 85, bonusSpan: 15 },
  baseline: {
    requiredDays: 5,
    windowDays: 14,
    anchorWindowDays: 30,
    anchorMinDays: 10,
    slotSplitMinDays: 5,
    qualityOkThreshold: 0.75,
    adaptiveWeight: 0.7, // z 혼합 (검증 전 초기값)
    anchorWeight: 0.3,
  },
  // retake는 hard gate·coverage 부족이 주 트리거다. overallQuality는
  // soft 지표라 극단 조합에서만 재촬영을 요청한다 (capture-1.0.0).
  confidence: { normalMin: 0.85, retakeBelow: 0.5 },
  glossRange: { lo: 6, hi: 22 },
};

/** visual raw feature 유효 범위 (서버 검증용) */
export const VISUAL_RANGES: Record<VisualKey, [number, number]> = {
  skinUniformity: [-40, 0],
  eyeVitality: [-0.2, 0.6],
  facialBalance: [-0.5, 0],
  contour: [0, 1.5],
  skinTexture: [-1.5, 0],
  localVariation: [-40, 0],
  glossOptimal: [-60, 0],
  reflectionEvenness: [-100, 0],
};

/** 실험 파라미터를 안전한 범위로 정규화한다. 미지정 값은 현재 CONFIG. */
export function resolveScoringParams(
  params?: ScoringParams | null,
): ResolvedScoringParams {
  const num = (v: number | undefined, fallback: number, lo: number, hi: number) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(lo, Math.min(hi, v))
      : fallback;
  const multipliers: Record<string, number> = {};
  for (const [k, v] of Object.entries(params?.featureWeightMultipliers ?? {})) {
    if (typeof v === "number" && Number.isFinite(v)) {
      multipliers[k] = Math.max(0, Math.min(5, v));
    }
  }
  const componentWeights: Record<ComponentKey, number> = {
    geometry: num(params?.componentWeights?.geometry, CONFIG.hybrid.weights.geometry, 0, 2),
    appearance: num(params?.componentWeights?.appearance, CONFIG.hybrid.weights.appearance, 0, 2),
    condition: num(params?.componentWeights?.condition, CONFIG.hybrid.weights.condition, 0, 2),
  };
  const cwRaw: Record<CategoryKey, number> = {
    puffiness: num(params?.conditionWeights?.puffiness, CONFIG.conditionWeights.puffiness, 0, 2),
    skin: num(params?.conditionWeights?.skin, CONFIG.conditionWeights.skin, 0, 2),
    fatigue: num(params?.conditionWeights?.fatigue, CONFIG.conditionWeights.fatigue, 0, 2),
  };
  const cwSum = cwRaw.puffiness + cwRaw.skin + cwRaw.fatigue;
  const conditionWeights: Record<CategoryKey, number> =
    cwSum > 0
      ? {
          puffiness: cwRaw.puffiness / cwSum,
          skin: cwRaw.skin / cwSum,
          fatigue: cwRaw.fatigue / cwSum,
        }
      : { ...CONFIG.conditionWeights };
  return {
    featureWeightMultipliers: multipliers,
    componentWeights,
    conditionWeights,
    fusionParameter: num(params?.fusionParameter, CONFIG.hybrid.fusionParameter, 0.05, 2),
    noiseFloorScale: num(params?.noiseFloorScale, 1, 0.1, 10),
    mappingSlope: num(params?.mappingSlope, CONFIG.sigmoid.a, 0.05, 3),
    mappingCenter: num(params?.mappingCenter, CONFIG.sigmoid.b, -2, 3),
    visualExponent: num(params?.visualExponent, CONFIG.visualExponent, 0.05, 1.5),
    visualCenterShift: num(params?.visualCenterShift, 0, -2, 2),
    visualSigmaScale: num(params?.visualSigmaScale, 1, 0.2, 5),
    optimalToleranceScale: num(params?.optimalToleranceScale, 1, 0.2, 5),
    adaptiveWeight: num(params?.adaptiveWeight, CONFIG.baseline.adaptiveWeight, 0, 1),
    coverageThreshold: num(params?.coverageThreshold, CONFIG.categoryCoverageMin, 0, 1),
    effectiveCoverageThreshold: num(
      params?.effectiveCoverageThreshold,
      CONFIG.effectiveCoverageMin,
      0,
      1,
    ),
    bonusEnabled: params?.bonusEnabled ?? true,
    bonusMax: num(params?.bonusMax, CONFIG.final.bonusMax, 0, 10),
  };
}
export const DEFAULT_SCORING_PARAMS: ResolvedScoringParams = resolveScoringParams();
function featureWeightMultiplier(
  resolved: ResolvedScoringParams,
  key: string,
): number {
  return resolved.featureWeightMultipliers[key] ?? 1;
}

/** 설정 해시: 버전 식별자만으로 재현이 안 되는 경우를 대비해 snapshot에 보존 */
export function configHash(): string {
  const s = JSON.stringify({
    v: CONFIG_VERSION,
    // 결측 상한·reliability 가중 상한·붉은기 하한 등 점수 동작 변경을
    // snapshot hash로 구분한다 (버전명 승격은 별도 결정).
    scoringBehavior: "coverage-cap+bounded-reliability+redness-floor-1",
    neujohWeights: NEUJOH_CATEGORY_WEIGHTS,
    captureVersion: CAPTURE_CONFIG_VERSION,
    capture: CAPTURE_CONFIG,
    visual: CONFIG.visual,
    components: CONFIG.components,
    hybrid: CONFIG.hybrid,
    conditionWeights: CONFIG.conditionWeights,
    sigmoid: CONFIG.sigmoid,
    final: CONFIG.final,
    baseline: CONFIG.baseline,
    calibration: CONFIG.calibration,
    features: Object.fromEntries(
      Object.entries(FEATURE_REGISTRY).map(([k, d]) => [
        k,
        [d.range, d.direction, d.noiseFloor, d.memberships, d.mapping],
      ]),
    ),
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

/* ---------- 순수 수학 ---------- */
export function clamp(v: number, lo: number, hi: number): number {
  // NaN은 하한으로 fail-closed 한다. NaN이 점수·reliability로 전파돼
  // 비교 연산(>= 하한 등)을 우회하는 것을 막기 위함이다.
  if (Number.isNaN(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}
/** 결측·저신뢰 재정규화 상한 (SCORE-01): 측정되지 않은 가중치만큼은
 * 점수를 얻을 수 없다. coverage=1이면 상한 100으로 기존 점수 불변,
 * coverage<1이면 재정규화 점수가 100*coverage를 넘지 못한다.
 * 낮은 점수를 추가로 깎는 페널티가 아니라 상한만 적용한다. */
export function coverageCappedScore(score: number, coverage: number): number {
  return clamp(Math.min(score, 100 * clamp(coverage, 0, 1)), 0, 100);
}
/** reliability 가중의 영향 상한 (SCORE-01/02): reliability는 검증된
 * 역분산이 아닌 heuristic이므로, 나쁜 항목의 reliability를 낮추는
 * 것만으로 그 항목이 사실상 제거되지 않게 가중 배율을 [0.5, 1]로
 * 제한한다. 모든 항목 reliability가 같으면 재정규화 결과는 불변이다. */
export function reliabilityWeight(reliability: number): number {
  return 0.5 + 0.5 * clamp(reliability, 0, 1);
}
function validReliability(
  m: MeasuredFeature | undefined,
): m is MeasuredFeature & { value: number } {
  return !!m && m.valid && isNum(m.value) && isNum(m.reliability) &&
    m.reliability >= CONFIG.featureReliabilityMin;
}
export function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}
function sigmoid(t: number): number {
  return 1 / (1 + Math.exp(-t));
}
export function median(arr: number[]): number {
  const s = arr.filter(isNum).slice().sort((a, b) => a - b);
  const n = s.length;
  if (!n) return NaN;
  if (n % 2) return s[(n - 1) / 2] ?? NaN;
  const a = s[n / 2 - 1];
  const b = s[n / 2];
  return a != null && b != null ? (a + b) / 2 : NaN;
}
export function baselineStat(values: number[], noiseFloor: number): BaselineStat {
  const vals = values.filter(isNum);
  const mu = median(vals);
  const mad = median(vals.map((v) => Math.abs(v - mu)));
  const floor = isNum(noiseFloor) && noiseFloor > 0 ? noiseFloor : 1e-9;
  return {
    median: mu,
    mad,
    sigma: Math.max(isNum(mad) ? 1.4826 * mad : 0, floor),
    n: vals.length,
  };
}
export function zOf(x: number, stat: BaselineStat, direction: number): number {
  if (!isNum(x) || !isNum(stat.median) || !isNum(stat.sigma) || stat.sigma <= 0) return 0;
  return clamp((direction * (x - stat.median)) / stat.sigma, -3, 3);
}
export function featureScoreFromZ(z: number, params?: ScoringParams | null): number {
  if (!isNum(z)) return 0;
  const p = resolveScoringParams(params);
  return clamp(100 * sigmoid(p.mappingSlope * clamp(z, -3, 3) + p.mappingCenter), 0, 100);
}
/** Monotonic mapping: s(x)=100·sigmoid(k·direction·(x−center)) */
export function monotonicScore(
  x: number,
  center: number,
  k: number,
  direction: 1 | -1 = 1,
): number {
  if (!isNum(x) || !isNum(center) || !isNum(k)) return 0;
  return clamp(100 * sigmoid(k * direction * (x - center)), 0, 100);
}
/** Optimal-range mapping: s(x)=100·exp(−0.5·((x−optimalCenter)/tolerance)²) */
export function optimalRangeScore(
  x: number,
  optimalCenter: number,
  tolerance: number,
): number {
  if (!isNum(x) || !isNum(optimalCenter) || !isNum(tolerance)) return 0;
  const t = Math.max(1e-9, tolerance);
  return clamp(100 * Math.exp(-0.5 * ((x - optimalCenter) / t) ** 2), 0, 100);
}
/** Noise-aware soft threshold. delta 기본 0 (실측 오차 모델 없음). */
export function noiseSuppressZ(z: number, delta: number): number {
  if (!isNum(z)) return 0;
  if (!isNum(delta) || delta <= 0) return z;
  return Math.sign(z) * Math.max(Math.abs(z) - delta, 0);
}
/** Generalized mean 융합. 가중치 0인 unavailable score는 제외한다. */
export function generalizedMean(
  entries: { value: number; weight: number }[],
  p: number,
): number | null {
  if (!isNum(p) || p <= 0) return null;
  const usable = entries
    .filter((e) => isNum(e.weight) && e.weight > 0 && isNum(e.value))
    .map((e) => ({ value: clamp(e.value, 0, 100), weight: e.weight }));
  if (!usable.length) return null;
  const wSum = usable.reduce((s, e) => s + e.weight, 0);
  if (p === 1) {
    return usable.reduce((s, e) => s + (e.weight / wSum) * e.value, 0);
  }
  const inner = usable.reduce(
    (s, e) => s + (e.weight / wSum) * Math.pow(e.value, p),
    0,
  );
  const out = Math.pow(inner, 1 / p);
  return isNum(out) ? clamp(out, 0, 100) : null;
}
/** 단조 calibration (현재 identity). 구간 선형 보간. */
export function calibrate(x: number): number {
  const pts = CONFIG.calibration.points;
  const v = clamp(x, 0, 100);
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    if (!prev || !cur) continue;
    if (v <= cur[0]) {
      const span = cur[0] - prev[0];
      return span <= 0 ? cur[1] : prev[1] + ((v - prev[0]) / span) * (cur[1] - prev[1]);
    }
  }
  return v;
}
export function highScoreGate(x: number): number {
  return clamp((x - CONFIG.final.bonusStart) / CONFIG.final.bonusSpan, 0, 1);
}
export function dateKeyOf(d: Date): string {
  return (
    d.getFullYear() + "-" +
    String(d.getMonth() + 1).padStart(2, "0") + "-" +
    String(d.getDate()).padStart(2, "0")
  );
}
/** 실제 달력상 유효한 YYYY-MM-DD인지 검사 */
export function isValidDateKey(key: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const d = new Date(`${key}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === key;
}
export function dayDiff(aKey: string, bKey: string): number {
  return Math.round((Date.parse(`${bKey}T00:00:00Z`) - Date.parse(`${aKey}T00:00:00Z`)) / 86400000);
}
export function addDays(key: string, days: number): string {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/* ---------- 기준선 ---------- */
function eligibleRows(history: HistoryRow[]): HistoryRow[] {
  const seen = new Set<string>();
  const rows: HistoryRow[] = [];
  // 최신 우선 입력을 가정하되 날짜 내림차순으로 정렬해 결정론 보장
  const sorted = history
    .filter((h) => h && isValidDateKey(h.dateKey) && !h.corrupt && h.qualityOk)
    .filter(
      (h) =>
        !h.featureSchemaVersion ||
        (SUPPORTED_FEATURE_SCHEMAS as readonly string[]).includes(h.featureSchemaVersion),
    )
    .slice()
    .sort((a, b) => (a.dateKey < b.dateKey ? 1 : a.dateKey > b.dateKey ? -1 : 0));
  for (const h of sorted) {
    if (seen.has(h.dateKey)) continue; // 하루 대표 1개
    seen.add(h.dateKey);
    rows.push({ ...h, features: normalizeFeatureValues(h.features) });
  }
  return rows;
}

function statsFor(rows: HistoryRow[]): Partial<Record<string, BaselineStat>> {
  const out: Partial<Record<string, BaselineStat>> = {};
  for (const key of FEATURE_KEYS) {
    const def = FEATURE_DEFS[key];
    if (!def) continue;
    // 기준선 반영 분리: 촬영·당일 점수는 가능해도 reliability가 낮은
    // feature 값은 기준선 통계에서 제외한다. reliability가 저장되지
    // 않은 레거시 행은 기존 정책대로 포함한다 (임의 제외 금지).
    const vals = rows
      .filter((r) => {
        const rel = r.featureReliability?.[key];
        return (
          rel == null ||
          rel >= CAPTURE_CONFIG.baseline.featureReliabilityMin
        );
      })
      .map((r) => r.features[key])
      .filter((v): v is number => isValidFeatureValue(key, v));
    if (vals.length >= 3) out[key] = baselineStat(vals, def.noiseFloor);
  }
  return out;
}

export interface BaselineContext {
  todayKey: string;
  slot: Slot;
  /** 서버에 영속화된 anchor snapshot (있으면 재계산하지 않음) */
  persistedAnchor?: {
    stats: Partial<Record<string, BaselineStat>>;
    days: number;
    window: { start: string; end: string };
  } | null;
}

export function extractBaseline(
  history: HistoryRow[],
  ctx: BaselineContext,
): BaselineSnapshot {
  const eligible = eligibleRows(history).filter((h) => h.dateKey < ctx.todayKey);
  // Adaptive: 오늘 제외 최근 14일
  const recent = eligible.filter((h) => {
    const diff = dayDiff(h.dateKey, ctx.todayKey);
    return diff >= 1 && diff <= CONFIG.baseline.windowDays;
  });
  const sameSlot = recent.filter((h) => h.slot === ctx.slot);
  const slotSplit = sameSlot.length >= CONFIG.baseline.slotSplitMinDays;
  const adaptiveRows = slotSplit ? sameSlot : recent;
  const effectiveDays = adaptiveRows.length;

  // Anchor: 초기 30일 창(첫 유효 기록일 기준 고정) — 이후 기록으로 갱신 안 됨
  let anchor: Partial<Record<string, BaselineStat>> | null = null;
  let anchorDays = 0;
  let anchorWindow: { start: string; end: string } | null = null;
  if (ctx.persistedAnchor && ctx.persistedAnchor.days >= CONFIG.baseline.anchorMinDays) {
    anchor = ctx.persistedAnchor.stats;
    anchorDays = ctx.persistedAnchor.days;
    anchorWindow = ctx.persistedAnchor.window;
  } else if (eligible.length) {
    const first = eligible[eligible.length - 1];
    if (first) {
      const start = first.dateKey;
      const end = addDays(start, CONFIG.baseline.anchorWindowDays - 1);
      const inWindow = eligible.filter((h) => h.dateKey >= start && h.dateKey <= end);
      if (inWindow.length >= CONFIG.baseline.anchorMinDays) {
        anchor = statsFor(inWindow);
        anchorDays = inWindow.length;
        anchorWindow = { start, end };
      }
    }
  }

  const relVals = adaptiveRows
    .flatMap((r) => Object.values(r.featureReliability ?? {}))
    .filter(isNum);
  const meanRel = relVals.length
    ? relVals.reduce((s, v) => s + clamp(v, 0, 1), 0) / relVals.length
    : 0.85; // 레거시 기록: reliability 미저장 → 중립 가정 (문서화)
  const reliability = clamp(
    (0.6 * Math.min(1, effectiveDays / CONFIG.baseline.windowDays) + 0.4 * meanRel) *
      (slotSplit || effectiveDays === 0 ? 1 : 0.92),
    0,
    1,
  );
  return {
    adaptive: statsFor(adaptiveRows),
    anchor,
    effectiveDays,
    anchorDays,
    slotSplit,
    reliability,
    anchorWindow,
  };
}

/** 하위 호환: adaptive 후보 행 선택 */
export function selectBaselineHistory(
  history: HistoryRow[],
  todayKey: string,
  slot: Slot,
): HistoryRow[] {
  const eligible = eligibleRows(history).filter((h) => {
    const diff = dayDiff(h.dateKey, todayKey);
    return diff >= 1 && diff <= CONFIG.baseline.windowDays;
  });
  const sameSlot = eligible.filter((h) => h.slot === slot);
  return sameSlot.length >= CONFIG.baseline.slotSplitMinDays ? sameSlot : eligible;
}

/* ---------- Visual Score ---------- */
export function computeVisualScore(
  visual: Partial<Record<VisualKey, MeasuredFeature>>,
  params?: ScoringParams | null,
): { score: number | null; indicators: Partial<Record<VisualKey, number | null>>; coverage: number } {
  const resolved = resolveScoringParams(params);
  const indicators: Partial<Record<VisualKey, number | null>> = {};
  let sum = 0;
  let weight = 0;
  let coverageWeight = 0;
  let totalWeight = 0;
  (Object.keys(CONFIG.visual) as LegacyVisualKey[]).forEach((k) => {
    const c = CONFIG.visual[k];
    const m = visual[k];
    const w = c.weight * featureWeightMultiplier(resolved, k);
    totalWeight += w;
    const range = VISUAL_RANGES[k];
    if (!validReliability(m) || m.value < range[0] || m.value > range[1]) {
      indicators[k] = null;
      return;
    }
    const sigma =
      c.sigma *
      resolved.visualSigmaScale *
      (c.normalization === "optimal-range" ? resolved.optimalToleranceScale : 1);
    const p = sigmoid((m.value - (c.mu + resolved.visualCenterShift * c.sigma)) / sigma);
    const s = clamp(100 * Math.pow(p, resolved.visualExponent), 0, 100);
    indicators[k] = s;
    sum += w * reliabilityWeight(m.reliability) * s;
    weight += w * reliabilityWeight(m.reliability);
    coverageWeight += w;
  });
  const coverage = totalWeight > 0 ? coverageWeight / totalWeight : 0;
  if (coverage < resolved.coverageThreshold || weight <= 0) {
    return { score: null, indicators, coverage };
  }
  return { score: coverageCappedScore(sum / weight, coverage), indicators, coverage };
}

/* ---------- Hybrid 컴포넌트 (Geometry / Appearance) ---------- */
export interface ComponentResult {
  score: number | null;
  coverage: number;
  effectiveCoverage: number;
  indicators: Partial<Record<VisualKey, number | null>>;
}
export function computeComponentScore(
  component: "geometry" | "appearance",
  visual: Partial<Record<VisualKey, MeasuredFeature>>,
  params?: ScoringParams | null,
): ComponentResult {
  const resolved = resolveScoringParams(params);
  const defs = CONFIG.components[component];
  const indicators: Partial<Record<VisualKey, number | null>> = {};
  let sum = 0;
  let weight = 0;
  let coverageWeight = 0;
  let effectiveWeight = 0;
  let totalWeight = 0;
  (Object.entries(defs) as [VisualKey, { weight: number; mapping: string; mu: number; sigma: number }][]).forEach(
    ([k, c]) => {
      const m = visual[k];
      const w = c.weight * featureWeightMultiplier(resolved, k);
      totalWeight += w;
      const range = VISUAL_RANGES[k];
      if (!validReliability(m) || m.value < range[0] || m.value > range[1]) {
        indicators[k] = null;
        return;
      }
      // 비선형 mapping: 로지스틱 CDF 근사 후 p^0.45 (legacy와 동일 계열)
      const sigma =
        c.sigma *
        resolved.visualSigmaScale *
        (c.mapping === "optimal_range" ? resolved.optimalToleranceScale : 1);
      const p = sigmoid((m.value - (c.mu + resolved.visualCenterShift * c.sigma)) / sigma);
      const s = clamp(100 * Math.pow(p, resolved.visualExponent), 0, 100);
      indicators[k] = s;
      sum += w * reliabilityWeight(m.reliability) * s;
      weight += w * reliabilityWeight(m.reliability);
      coverageWeight += w;
      effectiveWeight += w * clamp(m.reliability, 0, 1);
    },
  );
  const coverage = totalWeight > 0 ? coverageWeight / totalWeight : 0;
  const effective = totalWeight > 0 ? effectiveWeight / totalWeight : 0;
  const available =
    coverage >= resolved.coverageThreshold &&
    effective >= resolved.effectiveCoverageThreshold &&
    weight > 0;
  return {
    score: available ? coverageCappedScore(sum / weight, coverage) : null,
    coverage,
    effectiveCoverage: effective,
    indicators,
  };
}

/* ---------- V3 로컬 카테고리 (H·S) ----------
 * 로컬 분석은 얼굴 조화(H)와 피부 표현(S)만 측정한다. 헤어(F),
 * 색상·스타일링(C), 전체 분위기(V)는 측정할 수 없으므로 임의로
 * 생성하지 않고 unavailable로 둔다 (Vision rubric이 보완).
 * 개인 기준선은 이 계산에 들어가지 않는다 — 같은 사진이면 기준선
 * 확보 여부와 무관하게 같은 기본 점수가 나온다. */
export const SKIN_SUBSCORE_WEIGHTS = {
  uniformity: 0.15,
  redness: 0.25,
  blemish: 0.25,
  texture: 0.2,
  shine: 0.15,
} as const;
/** 피부 하위 점수 결합 generalized mean p (초기 실험값) */
export const SKIN_FUSION_P = 0.5;

function indicatorScore(
  m: MeasuredFeature | undefined,
  mu: number,
  sigma: number,
  params?: ScoringParams | null,
  key?: VisualKey,
): number | null {
  const resolved = resolveScoringParams(params);
  if (!validReliability(m)) return null;
  // client 산출값이 서버 허용 범위 밖이면 포화시켜 쓰지 않고 결측으로
  // 처리한다 (client/server parity: extract도 같은 범위로 검증한다).
  if (key) {
    const range = VISUAL_RANGES[key];
    if (m.value < range[0] || m.value > range[1]) return null;
  }
  const p = sigmoid(
    (m.value - (mu + resolved.visualCenterShift * sigma)) /
      (sigma * resolved.visualSigmaScale),
  );
  return clamp(100 * Math.pow(p, resolved.visualExponent), 0, 100);
}

/** 국소 붉은기 표현 점수 R. 면적 비율이 주 지표, 강도(p95 잔차)가
 * 보조 감쇠. 노이즈 하한(1.5%) 이하는 감점하지 않는다. 초기 실험값. */
export function rednessPresentationScore(
  areaRatio: number | null,
  intensityP95: number | null,
): number | null {
  if (!isNum(areaRatio)) return null;
  const eff = Math.max(0, clamp(areaRatio, 0, 1) - 0.015);
  let score = 100 * Math.exp(-eff / 0.07);
  if (isNum(intensityP95) && intensityP95 > 10) {
    score *= Math.exp(-(intensityP95 - 10) / 25);
  }
  // 하한 완화 (SCORE-03): 블러셔·혈색·조명 색상과 구분할 수 없는
  // 신호가 피부 하위점수를 0점 근처까지 붕괴시키지 않게 한다.
  // 실측 calibration 전까지의 보수적 하한이며 상한 98은 유지한다.
  return clamp(score, 25, 98);
}
/** 국소 잡티 표현 점수 B. 노이즈 하한(1%) 이하 감점 없음. 초기 실험값. */
export function blemishPresentationScore(areaRatio: number | null): number | null {
  if (!isNum(areaRatio)) return null;
  const eff = Math.max(0, clamp(areaRatio, 0, 1) - 0.01);
  return clamp(100 * Math.exp(-eff / 0.06), 0, 98);
}

export interface LocalCategoryResult {
  metricParts: Record<string, { score: number | null; reliability: number; weight: number }>;
  harmony: number | null;
  skin: number | null;
  skinSubScores: SkinSubScores;
  /** H·S만으로 재정규화한 기본 분석 점수 (enhanced와 혼용 금지) */
  localScore: number | null;
  harmonyCoverage: number;
}

export function computeLocalCategories(
  visual: Partial<Record<VisualKey, MeasuredFeature>>,
  measured: Record<string, MeasuredFeature>,
  params?: ScoringParams | null,
): LocalCategoryResult {
  const resolved = resolveScoringParams(params);
  // 평가 파라미터(featureWeightMultipliers·coverageThreshold·
  // effectiveCoverageThreshold)가 현행 기본 점수에 실제로 연결되도록
  // H·S 가중치와 coverage 게이트에 반영한다 (SCORE-10). 기본값에서는
  // 기존 가중치·0.6/0.3 게이트와 동일하다.
  const mult = (key: string) => featureWeightMultiplier(resolved, key);
  // H_local: 눈 개방도와 표정은 일일 컨디션에서만 사용한다.
  const harmonyParts: { score: number | null; weight: number; reliability: number }[] = [
    { score: indicatorScore(visual.facialBalance, -0.04, 0.025, resolved, "facialBalance"), weight: 0.3 * mult("facialBalance"), reliability: visual.facialBalance?.reliability ?? 0 },
    { score: indicatorScore(visual.contour, 0.45, 0.25, resolved, "contour"), weight: 0.35 * mult("contour"), reliability: visual.contour?.reliability ?? 0 },
  ];
  let hSum = 0;
  let hWeight = 0;
  let hCoverageWeight = 0;
  let hEffectiveWeight = 0;
  const hTotalWeight = harmonyParts.reduce((sum, part) => sum + part.weight, 0);
  for (const part of harmonyParts) {
    if (part.score == null || part.weight <= 0) continue;
    const rw = reliabilityWeight(part.reliability);
    hSum += part.weight * rw * part.score;
    hWeight += part.weight * rw;
    hCoverageWeight += part.weight;
    hEffectiveWeight += part.weight * clamp(part.reliability, 0, 1);
  }
  const hCoverage = hTotalWeight > 0 ? hCoverageWeight / hTotalWeight : 0;
  const hEffective = hTotalWeight > 0 ? hEffectiveWeight / hTotalWeight : 0;
  const harmony =
    hCoverage >= resolved.coverageThreshold - 1e-9 &&
    hEffective >= resolved.effectiveCoverageThreshold &&
    hWeight > 0
      ? coverageCappedScore(hSum / hWeight, hCoverage)
      : null;

  // S_local: U/R/B/T/L 하위 점수. 측정 불가 항목은 100점 처리하지
  // 않고 coverage로 드러내며, 확보 가중치가 coverage 하한 미만이면
  // S 자체를 unavailable로 둔다. R·B가 모두 없으면 국소 평가가
  // 불가능하므로 역시 unavailable (전역 균일도만으로 피부 점수를
  // 만들지 않는다). 각 하위점수는 원천 feature reliability로 가중한다
  // (SCORE-02: 블러 등으로 reliability가 낮은 항목이 무가중으로
  // 점수를 끌어올리지 못하게, 단 가중 영향은 reliabilityWeight로 제한).
  const measuredValue = (key: string): number | null => {
    const m = measured[key];
    return validReliability(m) && isValidFeatureValue(key, m.value) ? m.value : null;
  };
  const relOf = (m: MeasuredFeature | undefined): number =>
    m && isNum(m.reliability) ? clamp(m.reliability, 0, 1) : 0;
  const sub: SkinSubScores = {
    uniformity: indicatorScore(visual.skinUniformity, -5.0, 2.0, resolved, "skinUniformity"),
    redness: rednessPresentationScore(
      measuredValue("rednessAreaRatio"),
      measuredValue("rednessIntensity"),
    ),
    blemish: blemishPresentationScore(measuredValue("blemishAreaRatio")),
    texture: indicatorScore(visual.skinTexture, -0.35, 0.2, resolved, "skinTexture"),
    shine: indicatorScore(visual.glossOptimal, -4, 5, resolved, "glossOptimal"),
    coverage: 0,
  };
  const subReliability: Record<keyof typeof SKIN_SUBSCORE_WEIGHTS, number> = {
    uniformity: relOf(visual.skinUniformity),
    // 강도(p95)가 함께 쓰인 경우 더 낮은 쪽 reliability를 따른다
    redness: Math.min(
      relOf(measured.rednessAreaRatio),
      measuredValue("rednessIntensity") != null
        ? relOf(measured.rednessIntensity)
        : 1,
    ),
    blemish: relOf(measured.blemishAreaRatio),
    texture: relOf(visual.skinTexture),
    shine: relOf(visual.glossOptimal),
  };
  const subMultiplierKey: Record<keyof typeof SKIN_SUBSCORE_WEIGHTS, string> = {
    uniformity: "skinUniformity",
    redness: "rednessAreaRatio",
    blemish: "blemishAreaRatio",
    texture: "skinTexture",
    shine: "glossOptimal",
  };
  const entries: { value: number; weight: number }[] = [];
  let skinTotalWeight = 0;
  let skinEffectiveWeight = 0;
  (Object.keys(SKIN_SUBSCORE_WEIGHTS) as (keyof typeof SKIN_SUBSCORE_WEIGHTS)[]).forEach(
    (k) => {
      const w = SKIN_SUBSCORE_WEIGHTS[k] * mult(subMultiplierKey[k]);
      skinTotalWeight += w;
      const v = sub[k];
      if (isNum(v) && w > 0) {
        entries.push({ value: v, weight: w * reliabilityWeight(subReliability[k]) });
        sub.coverage += w;
        skinEffectiveWeight += w * subReliability[k];
      }
    },
  );
  sub.coverage = skinTotalWeight > 0 ? sub.coverage / skinTotalWeight : 0;
  const skinEffective =
    skinTotalWeight > 0 ? skinEffectiveWeight / skinTotalWeight : 0;
  const skinRaw =
    sub.coverage >= resolved.coverageThreshold - 1e-9 &&
    skinEffective >= resolved.effectiveCoverageThreshold &&
    (sub.redness != null || sub.blemish != null)
      ? generalizedMean(entries, SKIN_FUSION_P)
      : null;
  const skin = skinRaw == null ? null : coverageCappedScore(skinRaw, sub.coverage);

  const localScore =
    harmony != null && skin != null
      ? Math.round(
          clamp(
            calibrate(
              (NEUJOH_CATEGORY_WEIGHTS.harmony * harmony +
                NEUJOH_CATEGORY_WEIGHTS.skin * skin) /
                (NEUJOH_CATEGORY_WEIGHTS.harmony + NEUJOH_CATEGORY_WEIGHTS.skin),
            ),
            0,
            100,
          ),
        )
      : null;
  const metricParts: LocalCategoryResult["metricParts"] = {
    facialBalance: harmonyParts[0]!,
    contour: harmonyParts[1]!,
    reflectionEvenness: {
      score: indicatorScore(visual.reflectionEvenness, -4, 5, resolved, "reflectionEvenness"),
      reliability: relOf(visual.reflectionEvenness), weight: SKIN_SUBSCORE_WEIGHTS.shine,
    },
  };
  for (const key of Object.keys(SKIN_SUBSCORE_WEIGHTS) as (keyof typeof SKIN_SUBSCORE_WEIGHTS)[]) {
    metricParts[subMultiplierKey[key]] = {
      score: sub[key], reliability: subReliability[key], weight: SKIN_SUBSCORE_WEIGHTS[key] * mult(subMultiplierKey[key]),
    };
  }
  return { harmony, skin, skinSubScores: sub, localScore, harmonyCoverage: hCoverage, metricParts };
}

/** V3 최종 점수: 다섯 영역 weighted arithmetic mean + identity calibration.
 * 핵심 영역(F·C·V) 중 하나라도 unavailable이면 완전한 Vision-enhanced
 * 점수로 표시하지 않으므로 null을 반환한다. */
export function computeNeujohScore(
  categories: Record<NeujohCategoryKey, number | null>,
  fusion: "arithmetic" | "generalized" = "arithmetic",
): number | null {
  const keys = Object.keys(NEUJOH_CATEGORY_WEIGHTS) as NeujohCategoryKey[];
  if (keys.some((k) => !isNum(categories[k]))) return null;
  const entries = keys.map((k) => ({
    value: clamp(categories[k] as number, 0, 100),
    weight: NEUJOH_CATEGORY_WEIGHTS[k],
  }));
  const raw =
    fusion === "arithmetic"
      ? entries.reduce((sum, e) => sum + e.weight * e.value, 0)
      : generalizedMean(entries, 0.5);
  return raw == null ? null : Math.round(clamp(calibrate(raw), 0, 100));
}

/** 기준선 전환에 따른 Hybrid 가중치: 기본값 확보 시 25:45:30 */
export function hybridWeights(
  blend: number,
  params?: ScoringParams | null,
): Record<ComponentKey, number> {
  const cw = resolveScoringParams(params).componentWeights;
  const total = cw.geometry + cw.appearance + cw.condition;
  const norm =
    total > 0
      ? {
          geometry: cw.geometry / total,
          appearance: cw.appearance / total,
          condition: cw.condition / total,
        }
      : { ...CONFIG.hybrid.weights };
  const wC = norm.condition * clamp(blend, 0, 1);
  const rest = 1 - wC;
  const gv = norm.geometry + norm.appearance;
  return {
    geometry: gv > 0 ? (rest * norm.geometry) / gv : rest / 2,
    appearance: gv > 0 ? (rest * norm.appearance) / gv : rest / 2,
    condition: wC,
  };
}

export interface HybridResult {
  score: number;
  rawScore: number;
  bonus: number;
  weights: Record<ComponentKey, number>;
  provisional: boolean;
}
export function computeHybridScore(
  geometry: number,
  appearance: number,
  condition: number | null,
  baseline: BaselineSnapshot,
  p?: number,
  params?: ScoringParams | null,
): HybridResult {
  const resolved = resolveScoringParams(params);
  const fusionP = p ?? resolved.fusionParameter;
  if (!isNum(geometry) || !isNum(appearance)) {
    return {
      score: 0, rawScore: 0, bonus: 0,
      weights: hybridWeights(0, resolved), provisional: true,
    };
  }
  geometry = clamp(geometry, 0, 100);
  appearance = clamp(appearance, 0, 100);
  condition = isNum(condition) ? clamp(condition, 0, 100) : null;
  const provisional =
    condition == null || baseline.effectiveDays < CONFIG.baseline.requiredDays;
  const blend = provisional
    ? 0
    : baselineBlend(baseline.effectiveDays, baseline.reliability);
  const weights = hybridWeights(blend, resolved);
  const raw =
    generalizedMean(
      [
        { value: geometry, weight: weights.geometry },
        { value: appearance, weight: weights.appearance },
        ...(condition != null && weights.condition > 0
          ? [{ value: condition, weight: weights.condition }]
          : []),
      ],
      fusionP,
    ) ?? 0;
  const bonus =
    condition != null && !provisional && resolved.bonusEnabled
      ? resolved.bonusMax *
        blend *
        highScoreGate(geometry) *
        highScoreGate(appearance) *
        highScoreGate(condition)
      : 0;
  return {
    score: Math.round(clamp(calibrate(raw + bonus), 0, 100)),
    rawScore: raw,
    bonus,
    weights,
    provisional,
  };
}

/** 3개 컴포넌트 Shapley attribution (기준값 75 대비, 정확 계산 2^3) */
export function shapleyAttribution(
  components: Record<ComponentKey, number | null>,
  weights: Record<ComponentKey, number>,
  blend: number,
  p: number = CONFIG.hybrid.fusionParameter,
  reference = 75,
  params?: ScoringParams | null,
): Record<ComponentKey, number> | null {
  const resolved = resolveScoringParams(params);
  const keys = (Object.keys(weights) as ComponentKey[]).filter(
    (k) => weights[k] > 0 && isNum(components[k]),
  );
  if (!keys.length) return null;
  const valueOf = (subset: Set<ComponentKey>): number => {
    const entries = keys.map((k) => ({
      value: subset.has(k) ? (components[k] as number) : reference,
      weight: weights[k],
    }));
    const raw = generalizedMean(entries, p) ?? reference;
    const bonus =
      keys.length === 3 && resolved.bonusEnabled
        ? resolved.bonusMax *
          blend *
          keys.reduce(
            (acc, k) =>
              acc * highScoreGate(subset.has(k) ? (components[k] as number) : reference),
            1,
          )
        : 0;
    return raw + bonus;
  };
  const out: Record<ComponentKey, number> = { geometry: 0, appearance: 0, condition: 0 };
  const n = keys.length;
  const factorial = (x: number): number => (x <= 1 ? 1 : x * factorial(x - 1));
  for (const k of keys) {
    const others = keys.filter((o) => o !== k);
    for (let mask = 0; mask < 1 << others.length; mask++) {
      const subset = new Set<ComponentKey>();
      others.forEach((o, i) => {
        if (mask & (1 << i)) subset.add(o);
      });
      const s = subset.size;
      const coef = (factorial(s) * factorial(n - s - 1)) / factorial(n);
      const withK = new Set(subset);
      withK.add(k);
      out[k] += coef * (valueOf(withK) - valueOf(subset));
    }
  }
  return out;
}

/** Ablation 비교: 동일 컴포넌트에서 모델별 점수 (검증·비교용) */
export function ablationScores(
  geometry: number | null,
  appearance: number | null,
  condition: number | null,
  legacyVisual: number | null,
  baseline: BaselineSnapshot,
  params?: ScoringParams | null,
  localCategories?: { harmony: number | null; skin: number | null },
  visionCategories?: Record<NeujohCategoryKey, number | null> | null,
): Record<string, number | null> {
  const resolved = resolveScoringParams(params);
  const blend =
    condition != null && baseline.effectiveDays >= CONFIG.baseline.requiredDays
      ? baselineBlend(baseline.effectiveDays, baseline.reliability)
      : 0;
  const hybrid =
    geometry != null && appearance != null
      ? computeHybridScore(geometry, appearance, condition, baseline, undefined, resolved).score
      : null;
  const arithmetic =
    geometry != null && appearance != null
      ? computeHybridScore(geometry, appearance, condition, baseline, 1, resolved).score
      : null;
  const noBonus =
    geometry != null && appearance != null
      ? computeHybridScore(geometry, appearance, condition, baseline, undefined, {
          ...resolved,
          bonusEnabled: false,
        }).score
      : null;
  const legacy =
    legacyVisual != null
      ? computeFinalScore(legacyVisual, condition, baseline, resolved).score
      : null;
  void blend;
  return {
    legacy_neujoh2: legacy,
    geometry_only: geometry != null ? Math.round(geometry) : null,
    geometry_appearance:
      geometry != null && appearance != null
        ? Math.round(
            generalizedMean(
              [
                { value: geometry, weight: 25 },
                { value: appearance, weight: 45 },
              ],
              resolved.fusionParameter,
            ) ?? 0,
          )
        : null,
    hybrid_generalized_mean: hybrid,
    hybrid_arithmetic_mean: arithmetic,
    hybrid_no_bonus: noBonus,
    // V3: 기본 분석(H·S)과 Vision-enhanced(arithmetic vs generalized 비교)
    neujoh_v3_local_basic:
      localCategories?.harmony != null && localCategories?.skin != null
        ? Math.round(
            (NEUJOH_CATEGORY_WEIGHTS.harmony * localCategories.harmony +
              NEUJOH_CATEGORY_WEIGHTS.skin * localCategories.skin) /
              (NEUJOH_CATEGORY_WEIGHTS.harmony + NEUJOH_CATEGORY_WEIGHTS.skin),
          )
        : null,
    neujoh_v3_enhanced_arithmetic: visionCategories
      ? computeNeujohScore(visionCategories, "arithmetic")
      : null,
    neujoh_v3_enhanced_generalized: visionCategories
      ? computeNeujohScore(visionCategories, "generalized")
      : null,
    vision_encoder: null, // 미채택: 검증된 scoring head 없음
    preference_head: null, // 데이터 확보 전 미적용
  };
}

/* 중복 feature 총 유효 가중치 상한 적용 후 카테고리 내 가중치 */
export function effectiveMemberships(
  params?: ScoringParams | null,
): Record<string, Partial<Record<CategoryKey, number>>> {
  const resolved = resolveScoringParams(params);
  const out: Record<string, Partial<Record<CategoryKey, number>>> = {};
  for (const key of FEATURE_KEYS) {
    const def = FEATURE_DEFS[key];
    if (!def) continue;
    const multiplier = featureWeightMultiplier(resolved, key);
    const total = (Object.entries(def.memberships) as [CategoryKey, number][]).reduce(
      (s, [cat, w]) => s + resolved.conditionWeights[cat] * w * multiplier,
      0,
    );
    const scale = total > CONFIG.duplicateWeightCap ? CONFIG.duplicateWeightCap / total : 1;
    const m: Partial<Record<CategoryKey, number>> = {};
    for (const [cat, w] of Object.entries(def.memberships) as [CategoryKey, number][]) {
      m[cat] = w * multiplier * scale;
    }
    out[key] = m;
  }
  return out;
}

/* ---------- Condition Score ---------- */
export interface ConditionResult {
  score: number | null; // 핵심 카테고리 unavailable이면 null
  categories: Record<CategoryKey, number | null>;
  coverage: Record<CategoryKey, number>;
  effectiveCoverage: Record<CategoryKey, number>;
  featureDetails: FaceScoreResult["featureDetails"];
  highlights: string[];
  improvementPoints: string[];
}

const FEATURE_MESSAGES: Record<string, { good: string; bad: string }> = {
  cheekWidthRatio: { good: "볼 너비가 평소보다 좁게 측정됐어요.", bad: "볼 너비가 평소보다 넓게 측정됐어요." },
  lowerFaceWidth: { good: "하안면 너비가 평소보다 좁게 측정됐어요.", bad: "하안면 너비가 평소보다 넓게 측정됐어요." },
  jawSharpness: { good: "볼과 턱 주변의 윤곽이 평소보다 선명하게 측정됐어요.", bad: "턱 주변 윤곽이 평소보다 흐릿하게 측정됐어요." },
  eyeOpenness: { good: "눈 뜨임 비율이 평소보다 커서 눈가가 또렷해 보여요.", bad: "눈 뜨임 비율이 평소보다 작게 측정됐어요." },
  redness: { good: "볼 붉은기가 평소보다 옅게 측정됐어요.", bad: "볼 붉은기가 평소보다 진하게 측정됐어요." },
  skinUniformity: { good: "피부 톤이 평소보다 균일하게 측정됐어요.", bad: "피부 톤의 공간적 차이가 평소보다 크게 측정됐어요." },
  glossDeviation: { good: "피부 광택이 적정 구간에 가깝게 측정됐어요.", bad: "피부 광택이 적정 구간에서 벗어나게 측정됐어요." },
  underEyeDiff: { good: "눈밑과 볼의 명도 차이가 평소보다 작아졌어요.", bad: "눈밑 명도 차이가 평소보다 커졌어요." },
  eyeContour: { good: "눈가 윤곽 그림자가 평소보다 옅게 측정됐어요.", bad: "눈가 윤곽 그림자가 평소보다 진하게 측정됐어요." },
  skinTexture: { good: "피부 텍스처가 평소보다 매끄럽게 측정됐어요.", bad: "피부 텍스처가 평소보다 거칠게 측정됐어요." },
  rednessAreaRatio: { good: "국소 붉은 영역이 평소보다 적게 측정됐어요.", bad: "국소 붉은 영역이 평소보다 넓게 측정됐어요." },
  blemishAreaRatio: { good: "국소 색상 차이가 평소보다 적게 측정됐어요.", bad: "잡티처럼 보이는 국소 색상 차이가 평소보다 많이 측정됐어요." },
};

/** feature가 G/V/C에 중복 반영되는 총 유효 가중치 분석 (상한 검증용) */
export function duplicateWeightReport(
  params?: ScoringParams | null,
): Record<string, number> {
  const resolved = resolveScoringParams(params);
  const memberships = effectiveMemberships(resolved);
  const report: Record<string, number> = {};
  const add = (key: string, w: number) => {
    report[key] = (report[key] ?? 0) + w;
  };
  for (const key of FEATURE_KEYS) {
    for (const [cat, w] of Object.entries(memberships[key] ?? {}) as [CategoryKey, number][]) {
      add(key, resolved.componentWeights.condition * resolved.conditionWeights[cat] * w);
    }
  }
  // 컴포넌트 지표가 같은 원천 feature를 쓰는 경우
  const mult = (k: string) => featureWeightMultiplier(resolved, k);
  add("skinUniformity", resolved.componentWeights.appearance * 0.3 * mult("skinUniformity"));
  add("skinTexture", resolved.componentWeights.appearance * 0.18 * mult("skinTexture"));
  add("eyeOpenness", resolved.componentWeights.appearance * 0.27 * 0.7 * mult("eyeVitality"));
  add("underEyeDiff", resolved.componentWeights.appearance * 0.27 * 0.3 * mult("eyeVitality"));
  add("glossDeviation", resolved.componentWeights.appearance * 0.1 * mult("glossOptimal"));
  add("symmetryError", resolved.componentWeights.geometry * 0.55 * mult("facialBalance"));
  add("jawSharpness", resolved.componentWeights.geometry * 0.45 * mult("contour"));
  return report;
}

export function computeConditionScore(
  measured: Record<string, MeasuredFeature>,
  baseline: BaselineSnapshot,
  params?: ScoringParams | null,
): ConditionResult {
  const resolved = resolveScoringParams(params);
  const memberships = effectiveMemberships(resolved);
  // 동일 기준선 snapshot에서 noise floor만 바꿔 비교할 수 있도록
  // 저장된 MAD로 sigma를 재계산한다: sigma=max(1.4826*MAD, floor*scale)
  const sigmaOf = (stat: BaselineStat, noiseFloor: number): number => {
    const floor = isNum(noiseFloor) && noiseFloor > 0 ? noiseFloor : 1e-9;
    const fromMad = isNum(stat.mad)
      ? Math.max(1.4826 * stat.mad, floor * resolved.noiseFloorScale)
      : stat.sigma;
    return isNum(fromMad) && fromMad > 0 ? fromMad : floor;
  };
  const zWithFloor = (x: number, stat: BaselineStat, direction: number, noiseFloor: number) =>
    clamp((direction * (x - stat.median)) / sigmaOf(stat, noiseFloor), -3, 3);
  const catSum: Record<CategoryKey, number> = { puffiness: 0, skin: 0, fatigue: 0 };
  const catWeight: Record<CategoryKey, number> = { puffiness: 0, skin: 0, fatigue: 0 };
  const catRelWeight: Record<CategoryKey, number> = { puffiness: 0, skin: 0, fatigue: 0 };
  const catCoverageWeight: Record<CategoryKey, number> = { puffiness: 0, skin: 0, fatigue: 0 };
  const catTotalWeight: Record<CategoryKey, number> = { puffiness: 0, skin: 0, fatigue: 0 };
  for (const key of FEATURE_KEYS) {
    for (const [cat, w] of Object.entries(memberships[key] ?? {}) as [CategoryKey, number][]) {
      catTotalWeight[cat] += w;
    }
  }
  const details: FaceScoreResult["featureDetails"] = {};
  const highlights: string[] = [];
  const improvementPoints: string[] = [];

  for (const key of FEATURE_KEYS) {
    const def = FEATURE_DEFS[key];
    const m = measured[key];
    if (!def) continue;
    if (!m || !m.valid || !isNum(m.value)) {
      details[key] = { excluded: true, reasons: m?.reasons ?? ["측정값 없음"] };
      continue;
    }
    if (!isValidFeatureValue(key, m.value)) {
      details[key] = { excluded: true, reasons: ["유효 범위 밖 값"] };
      continue;
    }
    const reliability = clamp(m.reliability, 0, 1);
    if (reliability < CONFIG.featureReliabilityMin) {
      details[key] = { excluded: true, reasons: ["feature reliability 부족", ...m.reasons] };
      continue;
    }
    const adaptiveStat = baseline.adaptive[key];
    if (
      !adaptiveStat || adaptiveStat.n < 3 ||
      !isNum(adaptiveStat.median) || !isNum(adaptiveStat.sigma) ||
      adaptiveStat.sigma <= 0
    ) {
      details[key] = { excluded: true, reasons: ["기준선 표본 부족"] };
      continue;
    }
    const zAdaptive = zWithFloor(m.value, adaptiveStat, def.direction, def.noiseFloor);
    const anchorStat = baseline.anchor?.[key];
    const zAnchor =
      anchorStat && anchorStat.n >= 3
        ? zWithFloor(m.value, anchorStat, def.direction, def.noiseFloor)
        : null;
    const z =
      zAnchor == null
        ? zAdaptive
        : clamp(
            resolved.adaptiveWeight * zAdaptive +
              (1 - resolved.adaptiveWeight) * zAnchor,
            -3,
            3,
          );
    const fs = featureScoreFromZ(noiseSuppressZ(z, def.noiseDelta), resolved);
    details[key] = {
      value: m.value,
      mu: adaptiveStat.median,
      sigma: sigmaOf(adaptiveStat, def.noiseFloor),
      z,
      zAdaptive,
      zAnchor,
      score: fs,
      reliability,
    };
    for (const [cat, w] of Object.entries(memberships[key] ?? {}) as [CategoryKey, number][]) {
      catSum[cat] += w * reliabilityWeight(reliability) * fs;
      catWeight[cat] += w * reliabilityWeight(reliability);
      catRelWeight[cat] += w * reliability;
      catCoverageWeight[cat] += w;
    }
    const msg = FEATURE_MESSAGES[key];
    if (msg && z >= 0.7 && !highlights.includes(msg.good)) highlights.push(msg.good);
    else if (msg && z <= -0.7 && !improvementPoints.includes(msg.bad))
      improvementPoints.push(msg.bad);
  }

  const categories: Record<CategoryKey, number | null> = {
    puffiness: null, skin: null, fatigue: null,
  };
  const coverage: Record<CategoryKey, number> = { puffiness: 0, skin: 0, fatigue: 0 };
  const effectiveCoverage: Record<CategoryKey, number> = {
    puffiness: 0, skin: 0, fatigue: 0,
  };
  let allAvailable = true;
  (Object.keys(CONFIG.conditionWeights) as CategoryKey[]).forEach((k) => {
    coverage[k] = catTotalWeight[k] > 0 ? catCoverageWeight[k] / catTotalWeight[k] : 0;
    effectiveCoverage[k] =
      catTotalWeight[k] > 0 ? catRelWeight[k] / catTotalWeight[k] : 0;
    if (
      coverage[k] >= resolved.coverageThreshold - 1e-9 &&
      effectiveCoverage[k] >= resolved.effectiveCoverageThreshold &&
      catWeight[k] > 0
    ) {
      categories[k] = coverageCappedScore(catSum[k] / catWeight[k], coverage[k]);
    } else {
      allAvailable = false;
    }
  });
  const score = allAvailable
    ? (Object.keys(CONFIG.conditionWeights) as CategoryKey[]).reduce(
        (s, k) => s + resolved.conditionWeights[k] * (categories[k] ?? 0),
        0,
      )
    : null;
  return {
    score, categories, coverage, effectiveCoverage,
    featureDetails: details, highlights, improvementPoints,
  };
}

/* ---------- Final Score (smooth baseline transition) ---------- */
export function baselineBlend(effectiveDays: number, baselineQuality: number): number {
  if (effectiveDays < CONFIG.baseline.requiredDays) return 0;
  const t = clamp((effectiveDays - 4) / 10, 0, 1);
  return t * t * (3 - 2 * t) * clamp(baselineQuality, 0, 1);
}
export function computeFinalScore(
  visual: number,
  condition: number | null,
  baseline: BaselineSnapshot,
  params?: ScoringParams | null,
): { score: number; alpha: number; blend: number; provisional: boolean } {
  const resolved = resolveScoringParams(params);
  if (condition == null || baseline.effectiveDays < CONFIG.baseline.requiredDays) {
    return { score: Math.round(clamp(visual, 0, 100)), alpha: 0, blend: 0, provisional: true };
  }
  const b = baselineBlend(baseline.effectiveDays, baseline.reliability);
  const alpha = CONFIG.final.maxAlpha * b;
  const R = (1 - alpha) * visual + alpha * condition;
  const h = (x: number) => clamp((x - CONFIG.final.bonusStart) / CONFIG.final.bonusSpan, 0, 1);
  const bonus = resolved.bonusEnabled ? resolved.bonusMax * b * h(visual) * h(condition) : 0;
  return {
    score: Math.round(clamp(R + bonus, 0, 100)),
    alpha,
    blend: b,
    provisional: false,
  };
}

export function computeContributions(
  categories: Record<CategoryKey, number | null>,
  params?: ScoringParams | null,
): Record<CategoryKey, number> | null {
  const resolved = resolveScoringParams(params);
  const losses: Record<CategoryKey, number> = { puffiness: 0, skin: 0, fatigue: 0 };
  let total = 0;
  (Object.keys(CONFIG.conditionWeights) as CategoryKey[]).forEach((k) => {
    const s = categories[k];
    losses[k] = isNum(s) ? resolved.conditionWeights[k] * Math.max(0, 75 - s) : 0;
    total += losses[k];
  });
  if (total <= 0) return null;
  return {
    puffiness: losses.puffiness / total,
    skin: losses.skin / total,
    fatigue: losses.fatigue / total,
  };
}

export function reflectionError(
  pairs: [{ x: number; y: number }, { x: number; y: number }][],
): number {
  const valid = pairs.filter((p) =>
    [p[0].x, p[0].y, p[1].x, p[1].y].every(isNum),
  );
  if (!valid.length) return NaN;
  let sum = 0;
  valid.forEach((p) => {
    const dx = p[0].x + p[1].x;
    const dy = p[0].y - p[1].y;
    sum += Math.sqrt(dx * dx + dy * dy);
  });
  return sum / valid.length;
}

/* ---------- 통합 ---------- */
export interface ScoreInput {
  visual: Partial<Record<VisualKey, MeasuredFeature>>;
  measured: Record<string, MeasuredFeature>;
  quality: {
    capture: number;
    pose: number;
    lighting: number;
    retakeReasons: string[];
  };
  history: HistoryRow[];
  todayKey: string;
  slot: Slot;
  persistedAnchor?: BaselineContext["persistedAnchor"];
  /** 평가 비교용: 저장된 기준선 snapshot을 그대로 사용한다.
   * 모든 비교 설정이 동일한 입력·동일한 기준선을 쓰도록 보장한다. */
  baselineOverride?: BaselineSnapshot | null;
}

export function buildFaceScoreResult(
  input: ScoreInput,
  params?: ScoringParams | null,
): FaceScoreResult {
  const resolved = resolveScoringParams(params);
  const rawBaseline =
    input.baselineOverride ??
    extractBaseline(input.history ?? [], {
      todayKey: input.todayKey,
      slot: input.slot,
      persistedAnchor: input.persistedAnchor ?? null,
    });
  // 저장 snapshot이 손상돼 NaN이 들어와도 점수·품질 지표로 전파하지 않는다
  const baseline: BaselineSnapshot = {
    ...rawBaseline,
    effectiveDays: isNum(rawBaseline.effectiveDays)
      ? Math.max(0, Math.floor(rawBaseline.effectiveDays))
      : 0,
    anchorDays: isNum(rawBaseline.anchorDays)
      ? Math.max(0, Math.floor(rawBaseline.anchorDays))
      : 0,
    reliability: clamp(rawBaseline.reliability, 0, 1),
  };
  const validMeasured = FEATURE_KEYS.filter((k) =>
    validReliability(input.measured[k]),
  );
  const featureCoverage = validMeasured.length / FEATURE_KEYS.length;
  const effectiveCoverage =
    FEATURE_KEYS.reduce((s, k) => {
      const m = input.measured[k];
      return s + (m?.valid && isNum(m.value) && isNum(m.reliability)
        ? clamp(m.reliability, 0, 1)
        : 0);
    }, 0) / FEATURE_KEYS.length;
  const captureQuality = clamp(input.quality.capture, 0, 1);
  const poseQuality = clamp(input.quality.pose, 0, 1);
  const lightingQuality = clamp(input.quality.lighting, 0, 1);
  const overallQuality = clamp(
    (0.4 * captureQuality + 0.3 * poseQuality + 0.3 * lightingQuality) *
      (0.7 + 0.3 * featureCoverage),
    0,
    1,
  );
  const qualitySummary: QualitySummary = {
    captureQuality,
    poseQuality,
    lightingQuality,
    featureCoverage,
    effectiveCoverage,
    overallQuality,
    baselineReliability: baseline.reliability,
  };
  const retakeReasons = (input.quality.retakeReasons ?? []).slice();
  if (!retakeReasons.length && overallQuality < CONFIG.confidence.retakeBelow) {
    retakeReasons.push("측정 품질이 낮아요. 조금 더 밝은 곳에서 다시 촬영해주세요.");
  }
  const result: FaceScoreResult = {
    status: "retake",
    score: null,
    visualImpressionScore: null,
    dailyConditionScore: null,
    confidence: overallQuality,
    qualitySummary,
    categories: { puffiness: null, skin: null, fatigue: null },
    categoryCoverage: { puffiness: 0, skin: 0, fatigue: 0 },
    contributions: null,
    baselineDays: baseline.effectiveDays,
    baseline,
    alpha: 0,
    components: { geometry: null, appearance: null, condition: null },
    componentCoverage: { geometry: 0, appearance: 0 },
    weights: hybridWeights(0, resolved),
    fusionParameter: resolved.fusionParameter,
    rawScore: null,
    bonus: 0,
    legacyScore: null,
    conditionUnavailableReason: null,
    shapley: null,
    measurementQuality: overallQuality,
    featureCoverage,
    baselineReliability: baseline.reliability,
    localCategories: { harmony: null, skin: null },
    skinSubScores: {
      uniformity: null, redness: null, blemish: null,
      texture: null, shine: null, coverage: 0,
    },
    localScore: null,
    scoreKind: "basic",
    highlights: [],
    improvementPoints: [],
    retakeReasons,
    algorithmVersion: ALGORITHM_VERSION,
    featureSchemaVersion: FEATURE_SCHEMA_VERSION,
    calibrationVersion: CALIBRATION_VERSION,
    experimental: CONFIG.experimental,
    visualIndicators: {},
    featureDetails: {},
  };
  if (retakeReasons.length) return result;

  const visual = computeVisualScore(input.visual, resolved); // legacy 비교용
  const geometry = computeComponentScore("geometry", input.visual, resolved);
  const appearance = computeComponentScore("appearance", input.visual, resolved);
  result.visualIndicators = {
    ...visual.indicators,
    ...geometry.indicators,
    ...appearance.indicators,
  };
  result.componentCoverage = {
    geometry: geometry.coverage,
    appearance: appearance.coverage,
  };

  // V3 로컬 기본 분석: H·S만으로 첫날부터 점수를 제공한다.
  // 개인 기준선 확보 여부가 이 점수를 바꾸지 않는다.
  const local = computeLocalCategories(input.visual, input.measured, resolved);
  result.localCategories = { harmony: local.harmony, skin: local.skin };
  result.skinSubScores = local.skinSubScores;
  result.metricParts = local.metricParts;
  result.localScore = local.localScore;
  if (local.localScore == null) {
    result.retakeReasons = [
      "얼굴 조화·피부 표현을 충분히 측정하지 못했어요. 정면 사진으로 다시 촬영해주세요.",
    ];
    return result;
  }
  result.score = local.localScore;
  result.rawScore =
    (NEUJOH_CATEGORY_WEIGHTS.harmony * (local.harmony ?? 0) +
      NEUJOH_CATEGORY_WEIGHTS.skin * (local.skin ?? 0)) /
    (NEUJOH_CATEGORY_WEIGHTS.harmony + NEUJOH_CATEGORY_WEIGHTS.skin);
  result.bonus = 0;
  result.scoreKind = "basic";
  // status provisional = 기본 분석 점수 (Vision-enhanced 아님).
  // 기준선 부족을 뜻하지 않는다.
  result.status = "provisional";
  // 필드 의미 정정 (SCORE-09): visualImpressionScore는 피부 점수가
  // 아니라 legacy visual 점수다. 피부 점수는 localCategories.skin.
  result.visualImpressionScore = visual.score;

  // 개인 컨디션: 기준선 대비 변화. 최종 느좋력에 합산하지 않는다.
  const condition = computeConditionScore(input.measured, baseline, resolved);
  result.categories = condition.categories;
  result.categoryCoverage = condition.coverage;
  result.featureDetails = condition.featureDetails;
  result.contributions = condition.score == null ? null : computeContributions(condition.categories, resolved);
  result.components = {
    geometry: geometry.score,
    appearance: appearance.score,
    condition: condition.score,
  };
  const baselineSufficient = baseline.effectiveDays >= CONFIG.baseline.requiredDays;
  result.dailyConditionScore = baselineSufficient ? condition.score : null;
  if (!baselineSufficient) result.components.condition = null;
  result.conditionUnavailableReason = !baselineSufficient
    ? "baseline_insufficient"
    : condition.score == null
      ? "coverage_insufficient"
      : null;
  result.highlights = baselineSufficient ? condition.highlights : [];
  result.improvementPoints = baselineSufficient ? condition.improvementPoints : [];
  if (!result.highlights.length && !result.improvementPoints.length) {
    // 기준선이 없을 때는 현재 사진에서 관찰되는 것만 말한다.
    const sub = local.skinSubScores;
    if (isNum(sub.redness) && sub.redness <= 55) {
      result.improvementPoints.push(
        "국소 붉은 영역이 눈에 띄게 측정됐어요. 베이스를 얇게 정리하면 인상이 차분해져요.",
      );
    }
    if (isNum(sub.blemish) && sub.blemish <= 55) {
      result.improvementPoints.push(
        "잡티처럼 보이는 국소 색상 차이가 측정됐어요. 부분 커버로 정리할 수 있어요.",
      );
    }
    if (isNum(local.harmony) && local.harmony >= 85) {
      result.highlights.push("이목구비와 윤곽의 조화가 높게 측정됐어요.");
    }
    if (isNum(local.skin) && local.skin >= 85) {
      result.highlights.push("피부 표현이 균일하게 측정됐어요.");
    }
  }

  // 구 방식(Hybrid G/V/C) 비교 점수 — Evaluation/ablation 전용이며
  // 최종 점수가 아니다.
  if (geometry.score != null && appearance.score != null) {
    const hybrid = computeHybridScore(
      geometry.score,
      appearance.score,
      baselineSufficient ? condition.score : null,
      baseline,
      undefined,
      resolved,
    );
    result.legacyScore = hybrid.score;
    result.weights = hybrid.weights;
    result.alpha = hybrid.weights.condition;
    // shapley는 legacy hybrid 컴포넌트가 모두 있을 때만 계산한다
    // (항상 null이던 필드 정정). 컨디션이 없으면 null이 정당하다.
    result.shapley =
      baselineSufficient && condition.score != null
        ? shapleyAttribution(
            {
              geometry: geometry.score,
              appearance: appearance.score,
              condition: condition.score,
            },
            hybrid.weights,
            baselineBlend(baseline.effectiveDays, baseline.reliability),
            resolved.fusionParameter,
            75,
            resolved,
          )
        : null;
  }
  return result;
}

/** 레거시 입력(features+confidence 숫자 맵) → MeasuredFeature 변환 (테스트/호환용) */
export function measuredFromLegacy(
  features: Record<string, number>,
  confidence: Record<string, number>,
): Record<string, MeasuredFeature> {
  const values = normalizeFeatureValues(features);
  const out: Record<string, MeasuredFeature> = {};
  for (const key of FEATURE_KEYS) {
    const v = values[key];
    const rel = clamp(confidence[key] ?? confidence[key + "F"] ?? 0, 0, 1);
    out[key] = {
      value: isNum(v) ? v : null,
      reliability: rel,
      valid: isNum(v) && isValidFeatureValue(key, v),
      reasons: isNum(v) ? [] : ["측정값 없음"],
    };
  }
  return out;
}
export function visualFromLegacy(
  raw: Partial<Record<VisualKey, number>>,
  reliability = 0.9,
): Partial<Record<VisualKey, MeasuredFeature>> {
  const out: Partial<Record<VisualKey, MeasuredFeature>> = {};
  (Object.keys(VISUAL_RANGES) as VisualKey[]).forEach((k) => {
    const v = raw[k];
    const range = VISUAL_RANGES[k];
    const valid = isNum(v) && v >= range[0] && v <= range[1];
    out[k] = {
      value: valid ? v : null,
      reliability: clamp(reliability, 0, 1),
      valid,
      reasons: valid ? [] : [isNum(v) ? "유효 범위 밖 값" : "측정값 없음"],
    };
  });
  return out;
}

/* ---------- Preference learning (Bradley–Terry) ----------
 * 동일 사용자의 사진 비교만으로 사람 간 절대 순위를 학습하지 않는다.
 * 데이터가 충분하고 검증 성능이 확인되기 전에는 점수에 적용하지 않는다
 * (applied=false). tie는 초기 학습에서 제외한다. */
export interface PreferencePair {
  choice: "a" | "b" | "tie";
  featuresA: Record<string, number>;
  featuresB: Record<string, number>;
}
export interface PreferenceModel {
  pairCount: number;
  usablePairs: number;
  weights: Record<string, number>;
  beta: number; // 개인화 혼합 비율 후보 (미적용)
  applied: boolean;
  inSampleAccuracy: number | null;
  reason: string;
}
export const PREFERENCE_MIN_PAIRS = 20;
/** preference feature 표준화: registry 범위 중앙/폭 기준 */
export function preferenceFeatureNorm(key: string, v: number | undefined): number {
  const def = FEATURE_DEFS[key];
  if (!def || !isNum(v)) return 0;
  const mid = (def.range[0] + def.range[1]) / 2;
  const half = Math.max(1e-9, (def.range[1] - def.range[0]) / 2);
  return clamp((v - mid) / half, -2, 2);
}
/** Bradley–Terry utility u(x)=w^T x (표준화 feature 공간) */
export function preferenceUtility(
  features: Record<string, number>,
  weights: Record<string, number>,
): number {
  return FEATURE_KEYS.reduce(
    (sum, key) => sum + (weights[key] ?? 0) * preferenceFeatureNorm(key, features[key]),
    0,
  );
}
export function preferencePriorWeights(): Record<string, number> {
  const prior: Record<string, number> = {};
  for (const key of FEATURE_KEYS) {
    const def = FEATURE_DEFS[key];
    if (def) prior[key] = def.direction * 0.5;
  }
  return prior;
}
export function trainPreferenceModel(pairs: PreferencePair[]): PreferenceModel {
  const usable = pairs.filter((p) => p.choice === "a" || p.choice === "b");
  const prior = preferencePriorWeights();
  if (usable.length < PREFERENCE_MIN_PAIRS) {
    return {
      pairCount: pairs.length,
      usablePairs: usable.length,
      weights: prior,
      beta: 0,
      applied: false,
      inSampleAccuracy: null,
      reason: `선호도 데이터 부족 (${usable.length}/${PREFERENCE_MIN_PAIRS}쌍). global heuristic 유지.`,
    };
  }
  const norm = preferenceFeatureNorm;
  const w: Record<string, number> = { ...prior };
  const lambda = 1.0; // prior 정규화
  const lr = 0.1;
  for (let iter = 0; iter < 300; iter++) {
    const grad: Record<string, number> = {};
    for (const key of FEATURE_KEYS) grad[key] = lambda * ((w[key] ?? 0) - (prior[key] ?? 0));
    for (const p of usable) {
      let diff = 0;
      const delta: Record<string, number> = {};
      for (const key of FEATURE_KEYS) {
        delta[key] = norm(key, p.featuresA[key]) - norm(key, p.featuresB[key]);
        diff += (w[key] ?? 0) * (delta[key] ?? 0);
      }
      const prob = sigmoid(diff); // P(A preferred)
      const y = p.choice === "a" ? 1 : 0;
      for (const key of FEATURE_KEYS) {
        grad[key] = (grad[key] ?? 0) + (prob - y) * (delta[key] ?? 0);
      }
    }
    for (const key of FEATURE_KEYS) {
      w[key] = (w[key] ?? 0) - (lr / usable.length) * (grad[key] ?? 0);
    }
  }
  let correct = 0;
  for (const p of usable) {
    let diff = 0;
    for (const key of FEATURE_KEYS) {
      diff += (w[key] ?? 0) * (norm(key, p.featuresA[key]) - norm(key, p.featuresB[key]));
    }
    if ((diff > 0 && p.choice === "a") || (diff < 0 && p.choice === "b")) correct++;
  }
  const accuracy = correct / usable.length;
  // beta: 데이터 수·검증 성능 기반 후보. held-out 검증 전에는 적용하지 않는다.
  const beta = clamp((usable.length - PREFERENCE_MIN_PAIRS) / 100, 0, 0.5) *
    clamp((accuracy - 0.5) * 2, 0, 1);
  return {
    pairCount: pairs.length,
    usablePairs: usable.length,
    weights: w,
    beta,
    applied: false,
    inSampleAccuracy: accuracy,
    reason:
      "held-out 검증 전이라 개인화 가중치를 점수에 적용하지 않아요 (in-sample 정확도는 검증 성능이 아님).",
  };
}

/** Counterfactual category impact: 카테고리를 기준 75로 바꿨을 때 최종점수 변화 */
export function counterfactualCategoryImpact(
  result: FaceScoreResult,
  params?: ScoringParams | null,
): Record<CategoryKey, number> | null {
  const resolved = resolveScoringParams(params);
  const { geometry, appearance, condition } = result.components;
  if (geometry == null || appearance == null || condition == null || !result.baseline) {
    return null;
  }
  const out = {} as Record<CategoryKey, number>;
  (Object.keys(CONFIG.conditionWeights) as CategoryKey[]).forEach((k) => {
    const cats = { ...result.categories, [k]: 75 };
    const c2 = (Object.keys(CONFIG.conditionWeights) as CategoryKey[]).reduce(
      (s, key) => s + resolved.conditionWeights[key] * (cats[key] ?? 75),
      0,
    );
    const alt = computeHybridScore(geometry, appearance, c2, result.baseline as BaselineSnapshot, undefined, resolved);
    const baseHybrid = computeHybridScore(geometry, appearance, condition, result.baseline as BaselineSnapshot, undefined, resolved);
    out[k] = alt.rawScore + alt.bonus - (baseHybrid.rawScore + baseHybrid.bonus);
  });
  return out;
}

/* ---------- 자체 검증 (synthetic feature test — 이미지 검증 아님) ---------- */
export function runSelfTests(): { name: string; pass: boolean }[] {
  const tests: { name: string; pass: boolean }[] = [];
  const t = (name: string, fn: () => boolean) => {
    try {
      tests.push({ name, pass: !!fn() });
    } catch {
      tests.push({ name, pass: false });
    }
  };
  const approx = (a: number, b: number, tol = 0.6) => Math.abs(a - b) <= tol;
  const goodQuality = { capture: 0.95, pose: 0.95, lighting: 0.95, retakeReasons: [] as string[] };
  const visualRaw = {
    skinUniformity: -4, eyeVitality: 0.29, facialBalance: -0.03, contour: 0.6,
    skinTexture: -0.25, localVariation: -2.5, glossOptimal: -2,
  };
  const featureSet = (over?: Record<string, number>): Record<string, number> => ({
    cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5, eyeOpenness: 0.3,
    redness: 2, skinUniformity: -6, glossDeviation: 0, underEyeDiff: 5, eyeContour: 0.3,
    skinTexture: 0.3, symmetryError: 0.035,
    rednessAreaRatio: 0.02, rednessIntensity: 3, blemishAreaRatio: 0.015,
    ...(over ?? {}),
  });
  const confSet = (v: number): Record<string, number> => {
    const c: Record<string, number> = {};
    FEATURE_KEYS.forEach((k) => { c[k] = v; });
    return c;
  };
  const history = (days: number, feats?: Record<string, number>, startDay = 24): HistoryRow[] => {
    const rows: HistoryRow[] = [];
    for (let i = 1; i <= days; i++) {
      rows.push({
        dateKey: addDays("2026-12-24", -i) ,
        slot: "morning",
        qualityOk: true,
        features: feats ?? featureSet(),
        featureSchemaVersion: FEATURE_SCHEMA_VERSION,
      });
      void startDay;
    }
    return rows;
  };
  const input = (over?: Partial<ScoreInput>): ScoreInput => ({
    visual: visualFromLegacy(visualRaw),
    measured: measuredFromLegacy(featureSet(), confSet(0.9)),
    quality: goodQuality,
    history: [],
    todayKey: "2026-12-24",
    slot: "morning",
    ...(over ?? {}),
  });

  t("sigmoid 매핑 z=0→75, +3→97.1, -3→21.4, +1→87", () =>
    approx(featureScoreFromZ(0), 75) && approx(featureScoreFromZ(3), 97.1) &&
    approx(featureScoreFromZ(-3), 21.4) && approx(featureScoreFromZ(1), 87.0));
  t("동일 입력 반복 시 동일 점수 (결정론)", () => {
    const a = buildFaceScoreResult(input({ history: history(14) }));
    const b = buildFaceScoreResult(input({ history: history(14) }));
    return a.score === b.score && a.scoreKind === "basic" && a.alpha === b.alpha;
  });
  t("첫날에도 기본 점수 제공, 컨디션만 수집 중", () => {
    const r = buildFaceScoreResult(input({ history: [] }));
    return r.score != null && r.status === "provisional" &&
      r.dailyConditionScore === null &&
      r.conditionUnavailableReason === "baseline_insufficient" &&
      r.localCategories.harmony != null && r.localCategories.skin != null;
  });
  t("기준선 확보 여부가 기본 점수를 바꾸지 않음 (V3 분리)", () => {
    const r0 = buildFaceScoreResult(input({ history: [] }));
    const r14 = buildFaceScoreResult(input({ history: history(14) }));
    return r0.score === r14.score && r14.dailyConditionScore != null &&
      r0.dailyConditionScore === null;
  });
  t("국소 붉은기·잡티가 종합 피부 점수를 낮춤 (전역 균일도와 분리)", () => {
    const clean = buildFaceScoreResult(input());
    const red = buildFaceScoreResult(input({
      measured: measuredFromLegacy(
        featureSet({ rednessAreaRatio: 0.09, rednessIntensity: 12, blemishAreaRatio: 0.05 }),
        confSet(0.9),
      ),
    }));
    return (red.skinSubScores.uniformity ?? 0) === (clean.skinSubScores.uniformity ?? 0) &&
      (red.skinSubScores.redness ?? 100) < (clean.skinSubScores.redness ?? 0) - 30 &&
      (red.localCategories.skin ?? 100) < (clean.localCategories.skin ?? 0) - 15 &&
      (red.score ?? 100) < (clean.score ?? 0);
  });
  t("피부 하위 항목 측정 불가 시 100점 처리하지 않음", () => {
    const conf = confSet(0.9);
    conf.rednessAreaRatio = 0; conf.blemishAreaRatio = 0; conf.rednessIntensity = 0;
    const r = buildFaceScoreResult(input({
      measured: measuredFromLegacy(featureSet(), conf),
    }));
    return r.skinSubScores.redness === null && r.localCategories.skin === null &&
      r.status === "retake";
  });
  t("특징 개선 시 카테고리 단조 증가", () => {
    const base = buildFaceScoreResult(input({ history: history(14) }));
    const better = buildFaceScoreResult(input({
      history: history(14),
      measured: measuredFromLegacy(featureSet({ underEyeDiff: 1, eyeOpenness: 0.36 }), confSet(0.9)),
    }));
    return (better.categories.fatigue ?? 0) > (base.categories.fatigue ?? 0) &&
      (better.score ?? 0) >= (base.score ?? 0);
  });
  t("극단 입력에서도 최종 점수 0~100", () => {
    const hi = buildFaceScoreResult(input({
      history: history(14),
      visual: visualFromLegacy({ skinUniformity: 0, eyeVitality: 0.45, facialBalance: 0, contour: 1.5, skinTexture: 0, localVariation: 0, glossOptimal: 0 }),
      measured: measuredFromLegacy(featureSet({ cheekWidthRatio: 0.4, underEyeDiff: -5, eyeOpenness: 0.45 }), confSet(0.9)),
    }));
    const lo = buildFaceScoreResult(input({
      history: history(14),
      visual: visualFromLegacy({ skinUniformity: -30, eyeVitality: 0.05, facialBalance: -0.3, contour: 0, skinTexture: -1.4, localVariation: -30, glossOptimal: -50 }),
      measured: measuredFromLegacy(featureSet({ cheekWidthRatio: 1.1, underEyeDiff: 30, eyeOpenness: 0.1 }), confSet(0.9)),
    }));
    return (hi.score ?? -1) <= 100 && (lo.score ?? 101) >= 0 && (hi.score ?? 0) > (lo.score ?? 0);
  });
  t("MAD=0이면 sigma=noiseFloor", () => {
    const s = baselineStat([1, 1, 1, 1, 1], 0.01);
    return s.sigma === 0.01 && s.mad === 0;
  });
  t("NaN·누락·범위밖 feature 제외, 결과 NaN 없음", () => {
    const feats = featureSet({ redness: NaN, cheekWidthRatio: 99 });
    delete feats.underEyeDiff;
    const r = buildFaceScoreResult(input({ history: history(14), measured: measuredFromLegacy(feats, confSet(0.9)) }));
    return Number.isFinite(r.score) && r.featureDetails.cheekWidthRatio != null &&
      "excluded" in (r.featureDetails.cheekWidthRatio ?? {});
  });
  t("reliability 0인 feature 제외 (컨디션만 unavailable, 기본 점수 유지)", () => {
    const conf = confSet(0.9);
    conf.redness = 0; conf.skinUniformity = 0; conf.glossDeviation = 0;
    const r = buildFaceScoreResult(input({ history: history(14), measured: measuredFromLegacy(featureSet(), conf) }));
    return r.categories.skin === null && r.dailyConditionScore === null &&
      r.score != null && r.scoreKind === "basic";
  });
  t("카테고리 coverage 부족 시 컨디션 unavailable", () => {
    const conf = confSet(0.9);
    conf.redness = 0; conf.skinUniformity = 0; // skin coverage 0.6 경계 → available
    const r1 = buildFaceScoreResult(input({ history: history(14), measured: measuredFromLegacy(featureSet(), conf) }));
    conf.rednessAreaRatio = 0; // coverage 0.4 → unavailable
    const r2 = buildFaceScoreResult(input({ history: history(14), measured: measuredFromLegacy(featureSet(), conf) }));
    return r1.categories.skin != null && r2.categories.skin === null &&
      r2.dailyConditionScore === null && r2.score != null;
  });
  t("좌우 반전 시 반사 오차 동일", () => {
    const pairs: [{ x: number; y: number }, { x: number; y: number }][] = [
      [{ x: -0.5, y: 0 }, { x: 0.52, y: 0.01 }],
      [{ x: -0.4, y: 1.1 }, { x: 0.41, y: 1.09 }],
    ];
    const flipped = pairs.map((p) =>
      [{ x: -p[1].x, y: p[1].y }, { x: -p[0].x, y: p[0].y }] as typeof pairs[number]);
    return approx(reflectionError(pairs), reflectionError(flipped), 1e-9);
  });
  t("보너스 경계: A=C=85이면 보너스 0, 100/100+충분한 기준선이면 100", () => {
    const full: BaselineSnapshot = {
      adaptive: {}, anchor: null, effectiveDays: 14, anchorDays: 0,
      slotSplit: true, reliability: 1, anchorWindow: null,
    };
    return computeFinalScore(85, 85, full).score === 85 &&
      computeFinalScore(100, 100, full).score === 100 &&
      computeFinalScore(100, 70, full).score === 88;
  });
  t("기여도 합=1, 하락 없으면 null", () => {
    const c = computeContributions({ puffiness: 50, skin: 60, fatigue: 75 });
    return !!c && approx(c.puffiness + c.skin + c.fatigue, 1, 1e-9) &&
      computeContributions({ puffiness: 80, skin: 90, fatigue: 75 }) === null;
  });
  t("품질 게이트 실패 시 retake", () => {
    const r = buildFaceScoreResult(input({
      quality: { capture: 0.4, pose: 0.9, lighting: 0.9, retakeReasons: ["얼굴이 기울어졌어요."] },
    }));
    return r.status === "retake" && r.score === null;
  });
  t("측정 품질 0.5 미만이면 retake", () => {
    const r = buildFaceScoreResult(input({
      quality: { capture: 0.2, pose: 0.2, lighting: 0.2, retakeReasons: [] },
    }));
    return r.status === "retake" && r.qualitySummary.overallQuality < 0.65;
  });
  t("오늘·14일 밖·저품질·손상 기록은 adaptive에서 제외", () => {
    const rows = history(6);
    rows.push({ dateKey: "2026-12-24", slot: "morning", qualityOk: true, features: featureSet() });
    rows.push({ dateKey: "2026-12-01", slot: "morning", qualityOk: true, features: featureSet() });
    rows.push({ dateKey: "2026-12-20", slot: "morning", qualityOk: false, features: featureSet() });
    rows.push({ dateKey: "2026-12-19", slot: "morning", qualityOk: true, features: featureSet(), corrupt: true });
    return extractBaseline(rows, { todayKey: "2026-12-24", slot: "morning" }).effectiveDays === 6;
  });
  t("anchor: 초기 30일 창 고정, 이후 악화에도 z_anchor 반응", () => {
    const rows: HistoryRow[] = [];
    // 초기 12일 (2026-10-01..12) 좋은 상태, 최근 14일 나쁜 상태로 적응
    for (let i = 0; i < 12; i++) {
      rows.push({ dateKey: addDays("2026-10-01", i), slot: "morning", qualityOk: true, features: featureSet({ underEyeDiff: 3 }) });
    }
    for (let i = 1; i <= 14; i++) {
      rows.push({ dateKey: addDays("2026-12-24", -i), slot: "morning", qualityOk: true, features: featureSet({ underEyeDiff: 9 }) });
    }
    const base = extractBaseline(rows, { todayKey: "2026-12-24", slot: "morning" });
    const cond = computeConditionScore(
      measuredFromLegacy(featureSet({ underEyeDiff: 9 }), confSet(0.9)), base);
    const d = cond.featureDetails.underEyeDiff;
    return base.anchor != null && base.anchorDays === 12 && !!d && !("excluded" in d) &&
      approx(d.zAdaptive, 0, 0.01) && (d.zAnchor ?? 0) < -1 && d.z < 0;
  });
  t("anchor 최소 일수 미달이면 adaptive만 사용", () => {
    const base = extractBaseline(history(9), { todayKey: "2026-12-24", slot: "morning" });
    return base.anchor === null;
  });
  t("중복 feature 총 유효 가중치 상한", () => {
    const m = effectiveMemberships();
    const eye = m.eyeOpenness ?? {};
    const total = CONFIG.conditionWeights.puffiness * (eye.puffiness ?? 0) +
      CONFIG.conditionWeights.fatigue * (eye.fatigue ?? 0);
    return total <= CONFIG.duplicateWeightCap + 1e-9 && total > 0.1;
  });
  t("버전 불일치 기록은 기준선 제외, 레거시 키 정규화", () => {
    const rows = history(6);
    rows.forEach((r) => { r.featureSchemaVersion = "feature-99.0.0"; });
    const excluded = extractBaseline(rows, { todayKey: "2026-12-24", slot: "morning" }).effectiveDays === 0;
    const legacy = normalizeFeatureValues({ eyeOpennessF: 0.3, skinUniformityF: -6, bogus: 1 });
    return excluded && legacy.eyeOpenness === 0.3 && legacy.skinUniformity === -6 && !("bogus" in legacy);
  });
  t("dateKey 달력 유효성", () =>
    isValidDateKey("2026-02-28") && !isValidDateKey("2026-02-30") &&
    !isValidDateKey("2026-13-01") && !isValidDateKey("2026-1-1"));
  t("visual coverage 부족 시 A null", () => {
    const v = visualFromLegacy({ skinUniformity: -4 });
    return computeVisualScore(v).score === null;
  });
  t("아침/저녁 분리 fallback 시 reliability 하향", () => {
    const rows = history(8);
    rows.forEach((r, i) => { r.slot = i % 2 ? "evening" : "morning"; });
    const pooled = extractBaseline(rows, { todayKey: "2026-12-24", slot: "morning" });
    const split = extractBaseline(history(8), { todayKey: "2026-12-24", slot: "morning" });
    return !pooled.slotSplit && split.slotSplit && pooled.reliability < split.reliability;
  });
  /* --- Hybrid (neujoh-3.0.0) --- */
  t("monotonic/optimal-range mapping 경계", () =>
    approx(monotonicScore(0, 0, 1), 50, 1e-9) &&
    monotonicScore(2, 0, 1) > monotonicScore(0, 0, 1) &&
    monotonicScore(2, 0, 1, -1) < 50 &&
    approx(optimalRangeScore(0.05, 0.05, 0.05), 100, 1e-9) &&
    optimalRangeScore(0.2, 0.05, 0.05) < optimalRangeScore(0.1, 0.05, 0.05));
  t("noise suppression delta=0이면 항등, delta>0이면 축소", () =>
    noiseSuppressZ(1.5, 0) === 1.5 && noiseSuppressZ(1.5, 0.5) === 1 &&
    noiseSuppressZ(-0.3, 0.5) === 0 &&
    FEATURE_KEYS.every((k) => FEATURE_REGISTRY[k]?.noiseDelta === 0));
  t("generalized mean: p=1 산술평균, p<1이면 낮은 항목에 민감", () => {
    const e = [{ value: 100, weight: 0.5 }, { value: 40, weight: 0.5 }];
    return approx(generalizedMean(e, 1) ?? NaN, 70, 1e-9) &&
      (generalizedMean(e, 0.5) ?? 99) < 70 &&
      (generalizedMean(e, 0.3) ?? 99) < (generalizedMean(e, 0.5) ?? 0) &&
      generalizedMean([{ value: 80, weight: 0 }], 0.5) === null;
  });
  t("hybrid 가중치: 기준선 확보 시 25:45:30, 부족 시 wC=0", () => {
    const full = hybridWeights(1);
    const none = hybridWeights(0);
    return approx(full.geometry, 0.25, 1e-9) && approx(full.appearance, 0.45, 1e-9) &&
      approx(full.condition, 0.3, 1e-9) && none.condition === 0 &&
      approx(none.geometry + none.appearance, 1, 1e-9);
  });
  t("100점 도달 가능, 한 영역만 높으면 100 불가 (포화 분석)", () => {
    const base: BaselineSnapshot = {
      adaptive: {}, anchor: null, effectiveDays: 14, anchorDays: 0,
      slotSplit: true, reliability: 1, anchorWindow: null,
    };
    return computeHybridScore(100, 100, 100, base).score === 100 &&
      computeHybridScore(100, 100, 75, base).score < 97 &&
      computeHybridScore(85, 85, 85, base).bonus === 0 &&
      computeHybridScore(100, 100, 100, base).bonus === 3;
  });
  t("calibration 단조 증가 + identity", () =>
    [0, 25, 50, 75, 100].every((x, i, a) => i === 0 || calibrate(x) > calibrate(a[i - 1] ?? 0)) &&
    calibrate(73.5) === 73.5);
  t("effective coverage 부족 시 컴포넌트 unavailable", () => {
    const low = visualFromLegacy(visualRaw, 0.16);
    const g = computeComponentScore("geometry", low);
    return g.coverage >= 0.6 && g.effectiveCoverage < CONFIG.effectiveCoverageMin &&
      g.score === null;
  });
  t("shapley 합 = raw+bonus−75 (legacy hybrid)", () => {
    const components = { geometry: 80, appearance: 70, condition: 60 };
    const weights = hybridWeights(1);
    const shapley = shapleyAttribution(components, weights, 1);
    const hybrid = computeHybridScore(80, 70, 60, {
      adaptive: {}, anchor: null, effectiveDays: 14, anchorDays: 0,
      slotSplit: true, reliability: 1, anchorWindow: null,
    });
    if (!shapley) return false;
    const sum = shapley.geometry + shapley.appearance + shapley.condition;
    return approx(sum, hybrid.rawScore + hybrid.bonus - 75, 0.01);
  });
  t("counterfactual: 나쁜 카테고리를 75로 바꾸면 점수 상승", () => {
    const r = buildFaceScoreResult(input({
      history: history(14),
      measured: measuredFromLegacy(featureSet({ underEyeDiff: 12 }), confSet(0.9)),
    }));
    const impact = counterfactualCategoryImpact(r);
    return !!impact && impact.fatigue > 0;
  });
  t("legacy 비교 점수 동시 산출 (ablation 전용)", () => {
    const r = buildFaceScoreResult(input({ history: history(14) }));
    return r.legacyScore != null && r.score != null;
  });
  t("V3 최종 점수: arithmetic 가중합, 핵심 영역 누락 시 null", () => {
    const full = { harmony: 80, skin: 60, hairFraming: 70, colorStyling: 90, vibe: 85 };
    const expected = Math.round(0.25 * 80 + 0.15 * 60 + 0.2 * 70 + 0.15 * 90 + 0.25 * 85);
    return computeNeujohScore(full) === expected &&
      computeNeujohScore({ ...full, vibe: null }) === null &&
      (computeNeujohScore(full, "generalized") ?? 101) <= expected;
  });
  t("중복 feature 총 유효 가중치 상한 분석", () => {
    const report = duplicateWeightReport();
    return Object.values(report).every((w) => w <= 0.25) &&
      (report.eyeOpenness ?? 0) > 0;
  });
  t("registry 완전성: mapping/category/schemaVersion", () =>
    FEATURE_KEYS.every((k) => {
      const d = FEATURE_REGISTRY[k];
      return !!d && !!d.mapping && !!d.category && d.schemaVersion === FEATURE_SCHEMA_VERSION;
    }));
  t("preference: 데이터 부족 시 미적용, 충분하면 학습 (synthetic)", () => {
    const few = trainPreferenceModel([]);
    const pairs: PreferencePair[] = Array.from({ length: 40 }, (_, i) => ({
      choice: i % 2 ? "b" : "a",
      featuresA: featureSet({ underEyeDiff: i % 2 ? 12 : 2 }),
      featuresB: featureSet({ underEyeDiff: i % 2 ? 2 : 12 }),
    }));
    const model = trainPreferenceModel(pairs);
    return !few.applied && few.beta === 0 && model.usablePairs === 40 &&
      (model.inSampleAccuracy ?? 0) > 0.8 && !model.applied;
  });
  t("ablation: 모델별 점수 비교, vision/preference는 null", () => {
    const r = buildFaceScoreResult(input({ history: history(14) }));
    const ab = ablationScores(
      r.components.geometry, r.components.appearance, r.components.condition,
      r.visualImpressionScore, r.baseline as BaselineSnapshot,
    );
    return ab.hybrid_generalized_mean === r.legacyScore && ab.vision_encoder === null &&
      ab.preference_head === null && ab.legacy_neujoh2 != null;
  });
  t("config hash 결정론", () => configHash() === configHash() && configHash().length === 16);
  /* --- 실험 파라미터 (기본값 = 프로덕션) --- */
  t("실험 파라미터 기본값은 프로덕션과 동일", () => {
    const a = buildFaceScoreResult(input({ history: history(14) }));
    const b = buildFaceScoreResult(input({ history: history(14) }), {});
    const c = buildFaceScoreResult(input({ history: history(14) }), DEFAULT_SCORING_PARAMS);
    return a.score === b.score && a.score === c.score &&
      JSON.stringify(a.components) === JSON.stringify(b.components);
  });
  t("baselineOverride로 동일 snapshot 재현", () => {
    const a = buildFaceScoreResult(input({ history: history(14) }));
    const b = buildFaceScoreResult(
      input({ history: [], baselineOverride: a.baseline }),
    );
    return a.score === b.score && b.baselineDays === 14;
  });
  t("bonus off / p=1 산술평균 파라미터", () => {
    const base: BaselineSnapshot = {
      adaptive: {}, anchor: null, effectiveDays: 14, anchorDays: 0,
      slotSplit: true, reliability: 1, anchorWindow: null,
    };
    const withBonus = computeHybridScore(100, 100, 100, base);
    const noBonus = computeHybridScore(100, 100, 100, base, undefined, { bonusEnabled: false });
    const arith = computeHybridScore(100, 40, 40, base, undefined, { fusionParameter: 1 });
    const gen = computeHybridScore(100, 40, 40, base);
    return withBonus.bonus === 3 && noBonus.bonus === 0 && arith.rawScore > gen.rawScore;
  });
  t("noise floor scale이 z를 축소", () => {
    const measured = measuredFromLegacy(featureSet({ underEyeDiff: 12 }), confSet(0.9));
    const base = extractBaseline(history(14), { todayKey: "2026-12-24", slot: "morning" });
    const normal = computeConditionScore(measured, base);
    const scaled = computeConditionScore(measured, base, { noiseFloorScale: 4 });
    const d1 = normal.featureDetails.underEyeDiff;
    const d2 = scaled.featureDetails.underEyeDiff;
    return !!d1 && !!d2 && !("excluded" in d1) && !("excluded" in d2) &&
      Math.abs(d2.z) < Math.abs(d1.z) && d2.sigma > d1.sigma;
  });
  t("mapping slope/center 파라미터", () =>
    featureScoreFromZ(0, { mappingCenter: 0 }) === 50 &&
    featureScoreFromZ(1, { mappingSlope: 0.4 }) < featureScoreFromZ(1) &&
    featureScoreFromZ(0) > 74 && featureScoreFromZ(0) < 76);
  t("coverage threshold 상향 시 카테고리 unavailable", () => {
    const conf = confSet(0.9);
    conf.redness = 0;
    const base = extractBaseline(history(14), { todayKey: "2026-12-24", slot: "morning" });
    const measured = measuredFromLegacy(featureSet(), conf);
    return computeConditionScore(measured, base).categories.skin != null &&
      computeConditionScore(measured, base, { coverageThreshold: 0.9 }).categories.skin === null;
  });
  return tests;
}
