/* ================================================================
 * Developer Evaluation — 측정 안정성·선호도 타당성·calibration 검증
 *
 * 실험 측정은 일일 대표 기록(checks)과 완전히 분리된 테이블에 저장되며
 * 개인 기준선에 반영되지 않는다. 이 모듈은 저장된 파생 feature +
 * 기준선 snapshot만으로 통계·알고리즘 비교·파라미터 최적화를 수행하는
 * 순수 함수 모음이다 (원본 사진 없음, 클라이언트·서버 공유).
 *
 * 원칙:
 * - 모든 알고리즘 비교는 동일한 입력과 동일한 기준선 snapshot을 쓴다.
 * - 데이터가 부족하면 optimization을 실행하지 않는다.
 * - 최적화 후보는 프로덕션에 자동 적용하지 않는다 (applied=false 고정).
 * - synthetic 데이터 테스트 통과를 실측 타당성 검증으로 주장하지 않는다.
 * ================================================================ */

import {
  CONFIG,
  DEFAULT_SCORING_PARAMS,
  FEATURE_DEFS,
  FEATURE_KEYS,
  PREFERENCE_MIN_PAIRS,
  VISUAL_RANGES,
  buildFaceScoreResult,
  clamp,
  isNum,
  isValidFeatureValue,
  median,
  preferencePriorWeights,
  preferenceUtility,
  resolveScoringParams,
  trainPreferenceModel,
  type BaselineSnapshot,
  type CategoryKey,
  type ComponentKey,
  type MeasuredFeature,
  type PreferencePair,
  type QualitySummary,
  type ResolvedScoringParams,
  type ScoringParams,
  type Slot,
  type VisualKey,
} from "./scoring";
import {
  evaluateCaptureGate,
  type CaptureConditions,
} from "./capture";

export const EXPERIMENT_TYPES = [
  "same_image_repeat",
  "same_environment_repeat",
  "lighting_variation",
  "distance_variation",
  "pose_variation",
  "expression_variation",
  "cross_date_comparison",
  "pairwise_preference",
] as const;
export type ExperimentType = (typeof EXPERIMENT_TYPES)[number];

export const EXPERIMENT_TYPE_LABELS: Record<ExperimentType, string> = {
  same_image_repeat: "동일 이미지 반복 분석",
  same_environment_repeat: "동일 환경 반복 촬영",
  lighting_variation: "조명 변화",
  distance_variation: "촬영 거리 변화",
  pose_variation: "얼굴 자세 변화",
  expression_variation: "표정 변화",
  cross_date_comparison: "서로 다른 날짜 사진 비교",
  pairwise_preference: "Pairwise preference 평가",
};

export const EXPERIMENT_TYPE_GUIDE: Record<ExperimentType, string> = {
  same_image_repeat:
    "같은 사진 1장을 여러 번 분석해 결정론(동일 입력 → 동일 출력)을 확인합니다.",
  same_environment_repeat:
    "같은 환경·조명·거리에서 연속 촬영한 사진들로 측정 노이즈를 추정합니다. noise floor 후보 산출의 기준 데이터입니다.",
  lighting_variation:
    "조명 밝기·방향만 바꿔 촬영하고 조건 라벨(예: 밝음/어두움/측광)을 남깁니다.",
  distance_variation:
    "얼굴 너비 비율 35/45/55/65/80%를 조건 라벨(예: width-35)로 남기고 거리만 바꿔 촬영합니다. 실제 측정 비율은 captureConditions에 자동 기록됩니다.",
  pose_variation:
    "roll 0/±5/±10/±15/±20°, yaw·pitch 0/±10/±15/±20°를 조건 라벨(예: yaw+15)로 남기고 자세만 바꿔 촬영합니다. 허용 범위(±20°) 안에서는 retake 없이 점수 편차와 feature reliability 감쇠를 확인합니다 (docs/CAPTURE.md).",
  expression_variation:
    "무표정/자연스러운 미소/강한 미소 등 표정만 바꿔 비교합니다.",
  cross_date_comparison:
    "서로 다른 날짜에 찍은 사진을 파일 수정 시각 기준으로 분석합니다. 일일 기록·기준선에는 반영되지 않습니다.",
  pairwise_preference:
    "두 사진 중 인상이 더 좋은 쪽을 고릅니다. 사진은 기기 안에서만 비교하고 파생 측정값과 선택만 저장합니다.",
};

/** 실험 측정 1건 (파생값만; 원본 사진·랜드마크 없음) */
export interface ExperimentMeasurement {
  id?: number;
  sessionId: string;
  experimentType: ExperimentType;
  measurementId: string;
  capturedAt: number;
  dateKey: string;
  slot: Slot;
  conditionLabel: string | null;
  conditionValue: number | null;
  status: "valid" | "provisional" | "retake";
  score: number | null;
  legacyScore: number | null;
  components: Record<ComponentKey, number | null>;
  /** V3 로컬 카테고리 (구 측정에는 없을 수 있다) */
  localCategories?: { harmony: number | null; skin: number | null };
  skinSubScores?: {
    uniformity: number | null; redness: number | null; blemish: number | null;
    texture: number | null; shine: number | null; coverage: number;
  };
  categories: Record<CategoryKey, number | null>;
  features: Record<string, number | null>;
  featureReliability: Record<string, number>;
  visualRaw: Partial<Record<VisualKey, number | null>>;
  visualReliability: Partial<Record<VisualKey, number>>;
  quality: { capture: number; pose: number; lighting: number; retakeReasons: string[] };
  qualitySummary: QualitySummary | null;
  baselineSnapshot: BaselineSnapshot | null;
  pose: { roll: number; yaw: number; pitch: number } | null;
  faceWidthRatio: number | null;
  shadowDiff: number | null;
  /** 촬영 조건 파생값 (capture-1.0.0). 구 측정에는 없을 수 있다. */
  captureConditions?: CaptureConditions | null;
  latencyMs: number | null;
  memoryBytes: number | null;
  algorithmVersion: string;
  featureSchemaVersion: string;
  calibrationVersion: string;
  modelVersion: string;
  configVersion: string;
  configHash: string;
  createdAt?: string;
}

export interface ExperimentPair {
  id?: number;
  sessionId: string;
  measurementIdA: string;
  measurementIdB: string;
  choice: "a" | "b" | "tie";
  createdAt?: string;
}

export function emptyBaselineSnapshot(): BaselineSnapshot {
  return {
    adaptive: {},
    anchor: null,
    effectiveDays: 0,
    anchorDays: 0,
    slotSplit: false,
    reliability: 0,
    anchorWindow: null,
  };
}

/* ---------- 기본 통계 ---------- */
export interface NumericStats {
  n: number;
  mean: number | null;
  median: number | null;
  /** 표본 표준편차 (n-1). n<2이면 null */
  sd: number | null;
  mad: number | null;
  min: number | null;
  max: number | null;
}
export function numericStats(values: number[]): NumericStats {
  const vals = values.filter(isNum);
  if (!vals.length) {
    return { n: 0, mean: null, median: null, sd: null, mad: null, min: null, max: null };
  }
  const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
  const med = median(vals);
  const mad = median(vals.map((v) => Math.abs(v - med)));
  const sd =
    vals.length >= 2
      ? Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / (vals.length - 1))
      : null;
  return { n: vals.length, mean, median: med, sd, mad, min: Math.min(...vals), max: Math.max(...vals) };
}
export function quantile(values: number[], q: number): number | null {
  const vals = values.filter(isNum).slice().sort((a, b) => a - b);
  if (!vals.length) return null;
  const pos = clamp(q, 0, 1) * (vals.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = vals[lo];
  const b = vals[hi];
  if (a == null) return null;
  if (b == null || lo === hi) return a;
  return a + (b - a) * (pos - lo);
}
export function pearson(xs: number[], ys: number[]): number | null {
  const pairs = xs
    .map((x, i) => [x, ys[i]] as const)
    .filter(([x, y]) => isNum(x) && isNum(y));
  if (pairs.length < 3) return null;
  const mx = pairs.reduce((s, [x]) => s + x, 0) / pairs.length;
  const my = pairs.reduce((s, [, y]) => s + (y as number), 0) / pairs.length;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (const [x, y] of pairs) {
    num += (x - mx) * ((y as number) - my);
    dx += (x - mx) ** 2;
    dy += ((y as number) - my) ** 2;
  }
  if (dx <= 0 || dy <= 0) return null;
  return num / Math.sqrt(dx * dy);
}
function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const arr = out.get(k);
    if (arr) arr.push(item);
    else out.set(k, [item]);
  }
  return out;
}

/* ---------- 저장된 측정 재계산 (동일 입력·동일 기준선 snapshot) ---------- */
export interface RescoreOptions {
  excludeFeatures?: string[];
  excludeVisualKeys?: string[];
}
export interface RescoreResult {
  status: "valid" | "provisional" | "retake";
  score: number | null;
  legacyScore: number | null;
  components: Record<ComponentKey, number | null>;
  categories: Record<CategoryKey, number | null>;
  rawScore: number | null;
  bonus: number;
}
export function rescoreMeasurement(
  m: ExperimentMeasurement,
  params?: ScoringParams | null,
  opts?: RescoreOptions,
): RescoreResult {
  const excluded = new Set(opts?.excludeFeatures ?? []);
  const excludedVisual = new Set(opts?.excludeVisualKeys ?? []);
  const measured: Record<string, MeasuredFeature> = {};
  for (const key of FEATURE_KEYS) {
    const v = m.features[key];
    const valid = !excluded.has(key) && isValidFeatureValue(key, v);
    measured[key] = {
      value: valid ? (v as number) : null,
      reliability: clamp(m.featureReliability[key] ?? 0, 0, 1),
      valid,
      reasons: valid ? [] : [excluded.has(key) ? "ablation 제외" : "측정값 없음"],
    };
  }
  const visual: Partial<Record<VisualKey, MeasuredFeature>> = {};
  for (const key of Object.keys(VISUAL_RANGES) as VisualKey[]) {
    const v = m.visualRaw[key];
    const range = VISUAL_RANGES[key];
    const valid =
      !excludedVisual.has(key) && isNum(v) && v >= range[0] && v <= range[1];
    visual[key] = {
      value: valid ? (v as number) : null,
      reliability: clamp(m.visualReliability[key] ?? 0, 0, 1),
      valid,
      reasons: valid ? [] : ["측정값 없음"],
    };
  }
  const result = buildFaceScoreResult(
    {
      visual,
      measured,
      quality: m.quality,
      history: [],
      todayKey: m.dateKey,
      slot: m.slot,
      baselineOverride: m.baselineSnapshot ?? emptyBaselineSnapshot(),
    },
    params,
  );
  return {
    status: result.status,
    score: result.score,
    legacyScore: result.legacyScore,
    components: result.components,
    categories: result.categories,
    rawScore: result.rawScore,
    bonus: result.bonus,
  };
}

/* ---------- 세션·개요 지표 ---------- */
export interface SessionSummary {
  sessionId: string;
  experimentType: ExperimentType;
  n: number;
  validN: number;
  retakeN: number;
  retakeRate: number;
  scoreMean: number | null;
  scoreSd: number | null;
  scoreMin: number | null;
  scoreMax: number | null;
  /** 세션 내 최대 점수 편차 (max-min) */
  scoreRange: number | null;
  legacyMean: number | null;
  latencyP50: number | null;
  latencyP95: number | null;
  coverageMean: number | null;
  firstCapturedAt: number | null;
  conditionLabels: string[];
}
export function summarizeSessions(
  measurements: ExperimentMeasurement[],
): SessionSummary[] {
  const sessions = groupBy(measurements, (m) => m.sessionId);
  return [...sessions.entries()]
    .map(([sessionId, rows]) => {
      const scores = rows.map((r) => r.score).filter(isNum);
      const legacy = rows.map((r) => r.legacyScore).filter(isNum);
      const lat = rows.map((r) => r.latencyMs).filter(isNum);
      const cov = rows
        .map((r) => r.qualitySummary?.featureCoverage)
        .filter(isNum);
      const st = numericStats(scores);
      return {
        sessionId,
        experimentType: rows[0]?.experimentType ?? "same_environment_repeat",
        n: rows.length,
        validN: rows.filter((r) => r.status !== "retake").length,
        retakeN: rows.filter((r) => r.status === "retake").length,
        retakeRate: rows.length
          ? rows.filter((r) => r.status === "retake").length / rows.length
          : 0,
        scoreMean: st.mean,
        scoreSd: st.sd,
        scoreMin: st.min,
        scoreMax: st.max,
        scoreRange: st.min != null && st.max != null ? st.max - st.min : null,
        legacyMean: numericStats(legacy).mean,
        latencyP50: quantile(lat, 0.5),
        latencyP95: quantile(lat, 0.95),
        coverageMean: numericStats(cov).mean,
        firstCapturedAt: rows.length
          ? Math.min(...rows.map((r) => r.capturedAt))
          : null,
        conditionLabels: [
          ...new Set(rows.map((r) => r.conditionLabel).filter((v): v is string => !!v)),
        ],
      } satisfies SessionSummary;
    })
    .sort((a, b) => (b.firstCapturedAt ?? 0) - (a.firstCapturedAt ?? 0));
}

export interface DeterminismReport {
  sessions: number;
  measurements: number;
  /** 동일 이미지 세션 내 점수 최대 편차 (0이어야 결정론) */
  maxScoreDeviation: number | null;
  maxFeatureDeviation: Record<string, number>;
  deterministic: boolean | null;
}
export function determinismReport(
  measurements: ExperimentMeasurement[],
): DeterminismReport {
  const rows = measurements.filter((m) => m.experimentType === "same_image_repeat");
  const sessions = groupBy(rows, (m) => m.sessionId);
  let maxScoreDeviation: number | null = null;
  const maxFeatureDeviation: Record<string, number> = {};
  for (const group of sessions.values()) {
    const scores = group.map((r) => r.score).filter(isNum);
    if (scores.length >= 2) {
      const dev = Math.max(...scores) - Math.min(...scores);
      maxScoreDeviation =
        maxScoreDeviation == null ? dev : Math.max(maxScoreDeviation, dev);
    }
    for (const key of FEATURE_KEYS) {
      const vals = group.map((r) => r.features[key]).filter(isNum);
      if (vals.length >= 2) {
        const dev = Math.max(...vals) - Math.min(...vals);
        maxFeatureDeviation[key] = Math.max(maxFeatureDeviation[key] ?? 0, dev);
      }
    }
  }
  return {
    sessions: sessions.size,
    measurements: rows.length,
    maxScoreDeviation,
    maxFeatureDeviation,
    deterministic: maxScoreDeviation == null ? null : maxScoreDeviation === 0,
  };
}

/* ---------- Feature 측정 분석 ---------- */
export interface FeatureAnalysis {
  key: string;
  label: string;
  unit: string;
  n: number;
  missingRate: number;
  mean: number | null;
  median: number | null;
  sd: number | null;
  mad: number | null;
  withinSessionVariance: number | null;
  betweenSessionVariance: number | null;
  withinSessionSd: number | null;
  reliability: {
    mean: number | null;
    median: number | null;
    p10: number | null;
    p90: number | null;
    min: number | null;
    max: number | null;
    /** 0-0.25/0.25-0.5/0.5-0.75/0.75-1 구간 비율 */
    histogram: [number, number, number, number];
  };
  /** noiseFloor만큼 feature를 바꿨을 때 최종 점수 변화량 평균 (점) */
  sensitivityPerNoiseFloor: number | null;
  currentNoiseFloor: number;
  /** 동일 환경 반복 촬영에서 산출한 noise floor 후보 (미적용) */
  noiseFloorCandidate: number | null;
  noiseFloorCandidateRobust: number | null;
  noiseFloorSampleN: number;
  candidateRatio: number | null;
  /** 일일 변화 규모 (일일 기록 day-to-day 차이/√2 또는 세션 간 SD) */
  dailyChangeSd: number | null;
  dailyChangeSource: "daily_checks" | "between_session" | null;
  /** 측정 오차(within SD)가 일일 변화보다 큰지 */
  noiseExceedsDailyChange: boolean | null;
}

function pooledWithinVariance(
  groups: number[][],
): { variance: number | null; n: number; df: number } {
  let ss = 0;
  let df = 0;
  let n = 0;
  for (const g of groups) {
    if (g.length < 2) continue;
    const mean = g.reduce((s, v) => s + v, 0) / g.length;
    ss += g.reduce((s, v) => s + (v - mean) ** 2, 0);
    df += g.length - 1;
    n += g.length;
  }
  return { variance: df > 0 ? ss / df : null, n, df };
}

export interface DailyFeatureRow {
  dateKey: string;
  features: Record<string, number | null>;
  score?: number | null;
}

function dailyChangeSd(
  daily: DailyFeatureRow[] | undefined,
  key: string,
): number | null {
  if (!daily?.length) return null;
  const rows = daily
    .filter((r) => isNum(r.features[key]))
    .slice()
    .sort((a, b) => (a.dateKey < b.dateKey ? -1 : 1));
  if (rows.length < 3) return null;
  const diffs: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]?.features[key];
    const b = rows[i]?.features[key];
    if (isNum(a) && isNum(b)) diffs.push(b - a);
  }
  const sd = numericStats(diffs).sd;
  return sd == null ? null : sd / Math.SQRT2;
}

/** feature 민감도: 저장된 측정에서 feature를 noiseFloor만큼 이동시켜 재계산 */
export function featureSensitivity(
  measurements: ExperimentMeasurement[],
  key: string,
  maxSamples = 30,
): number | null {
  const def = FEATURE_DEFS[key];
  if (!def) return null;
  const deltas: number[] = [];
  for (const m of measurements) {
    if (deltas.length >= maxSamples) break;
    if (m.status === "retake" || m.score == null) continue;
    const v = m.features[key];
    if (!isValidFeatureValue(key, v)) continue;
    const base = rescoreMeasurement(m).score;
    if (base == null) continue;
    let shifted = v + def.noiseFloor;
    let step = def.noiseFloor;
    if (shifted > def.range[1]) {
      shifted = v - def.noiseFloor;
      step = -def.noiseFloor;
    }
    if (shifted < def.range[0]) continue;
    const perturbed: ExperimentMeasurement = {
      ...m,
      features: { ...m.features, [key]: shifted },
    };
    const alt = rescoreMeasurement(perturbed).score;
    if (alt == null) continue;
    deltas.push(Math.abs(alt - base) / Math.abs(step / def.noiseFloor));
  }
  return deltas.length ? deltas.reduce((s, v) => s + v, 0) / deltas.length : null;
}

export function analyzeFeatures(
  measurements: ExperimentMeasurement[],
  daily?: DailyFeatureRow[],
): FeatureAnalysis[] {
  const sessions = groupBy(measurements, (m) => m.sessionId);
  const repeatSessions = [...sessions.values()].filter(
    (rows) => rows[0]?.experimentType === "same_environment_repeat",
  );
  return FEATURE_KEYS.map((key) => {
    const def = FEATURE_DEFS[key];
    const values = measurements
      .map((m) => m.features[key])
      .filter((v): v is number => isValidFeatureValue(key, v));
    const st = numericStats(values);
    const sessionGroups = [...sessions.values()].map((rows) =>
      rows
        .map((r) => r.features[key])
        .filter((v): v is number => isValidFeatureValue(key, v)),
    );
    const within = pooledWithinVariance(sessionGroups);
    const sessionMeans = sessionGroups
      .filter((g) => g.length >= 1)
      .map((g) => g.reduce((s, v) => s + v, 0) / g.length);
    const meanSessionSize = sessionGroups.filter((g) => g.length >= 2).length
      ? sessionGroups
          .filter((g) => g.length >= 2)
          .reduce((s, g) => s + g.length, 0) /
        sessionGroups.filter((g) => g.length >= 2).length
      : null;
    const rawBetween =
      sessionMeans.length >= 2
        ? numericStats(sessionMeans).sd != null
          ? (numericStats(sessionMeans).sd as number) ** 2
          : null
        : null;
    const between =
      rawBetween == null
        ? null
        : Math.max(
            0,
            rawBetween -
              (within.variance != null && meanSessionSize
                ? within.variance / meanSessionSize
                : 0),
          );
    const rels = measurements
      .map((m) => m.featureReliability[key])
      .filter(isNum);
    const relStats = numericStats(rels);
    const histogram: [number, number, number, number] = [0, 0, 0, 0];
    for (const r of rels) {
      const idx = r < 0.25 ? 0 : r < 0.5 ? 1 : r < 0.75 ? 2 : 3;
      histogram[idx] = (histogram[idx] ?? 0) + 1;
    }
    if (rels.length) {
      for (let i = 0; i < 4; i++) histogram[i] = (histogram[i] ?? 0) / rels.length;
    }
    // noise floor 후보: 동일 환경 반복 촬영 세션 내 변동만 사용
    const repeatGroups = repeatSessions.map((rows) =>
      rows
        .map((r) => r.features[key])
        .filter((v): v is number => isValidFeatureValue(key, v)),
    );
    const repeatWithin = pooledWithinVariance(repeatGroups);
    const deviations: number[] = [];
    for (const g of repeatGroups) {
      if (g.length < 2) continue;
      const med = median(g);
      for (const v of g) deviations.push(Math.abs(v - med));
    }
    const robustCandidate = deviations.length >= 5
      ? 1.4826 * median(deviations)
      : null;
    const sdCandidate =
      repeatWithin.variance != null ? Math.sqrt(repeatWithin.variance) : null;
    const candidate = robustCandidate ?? sdCandidate;
    const dailySd = dailyChangeSd(daily, key);
    const betweenSd = between != null ? Math.sqrt(between) : null;
    const changeSd = dailySd ?? betweenSd;
    const withinSd = within.variance != null ? Math.sqrt(within.variance) : null;
    return {
      key,
      label: def?.label ?? key,
      unit: def?.unit ?? "",
      n: values.length,
      missingRate: measurements.length
        ? 1 - values.length / measurements.length
        : 0,
      mean: st.mean,
      median: st.median,
      sd: st.sd,
      mad: st.mad,
      withinSessionVariance: within.variance,
      betweenSessionVariance: between,
      withinSessionSd: withinSd,
      reliability: {
        mean: relStats.mean,
        median: relStats.median,
        p10: quantile(rels, 0.1),
        p90: quantile(rels, 0.9),
        min: relStats.min,
        max: relStats.max,
        histogram,
      },
      sensitivityPerNoiseFloor: featureSensitivity(measurements, key),
      currentNoiseFloor: def?.noiseFloor ?? 0,
      noiseFloorCandidate: candidate,
      noiseFloorCandidateRobust: robustCandidate,
      noiseFloorSampleN: repeatWithin.n,
      candidateRatio:
        candidate != null && def && def.noiseFloor > 0
          ? candidate / def.noiseFloor
          : null,
      dailyChangeSd: changeSd,
      dailyChangeSource: dailySd != null ? "daily_checks" : betweenSd != null ? "between_session" : null,
      noiseExceedsDailyChange:
        withinSd != null && changeSd != null ? withinSd > changeSd : null,
    } satisfies FeatureAnalysis;
  });
}

/* ---------- 상관 행렬·조건 민감도 ---------- */
export interface CorrelationReport {
  keys: string[];
  matrix: (number | null)[][];
  topPairs: { a: string; b: string; r: number; n: number }[];
}
export function featureCorrelations(
  measurements: ExperimentMeasurement[],
): CorrelationReport {
  const keys = FEATURE_KEYS.slice();
  const columns = keys.map((key) =>
    measurements.map((m) => {
      const v = m.features[key];
      return isValidFeatureValue(key, v) ? (v as number) : NaN;
    }),
  );
  const matrix: (number | null)[][] = keys.map((_, i) =>
    keys.map((_, j) => (i === j ? 1 : pearson(columns[i] ?? [], columns[j] ?? []))),
  );
  const topPairs: CorrelationReport["topPairs"] = [];
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const r = matrix[i]?.[j];
      if (r == null) continue;
      const n = measurements.filter(
        (m) =>
          isValidFeatureValue(keys[i] ?? "", m.features[keys[i] ?? ""]) &&
          isValidFeatureValue(keys[j] ?? "", m.features[keys[j] ?? ""]),
      ).length;
      topPairs.push({ a: keys[i] ?? "", b: keys[j] ?? "", r, n });
    }
  }
  topPairs.sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
  return { keys, matrix, topPairs: topPairs.slice(0, 12) };
}

export interface ConditionSensitivityRow {
  experimentType: ExperimentType;
  conditionLabel: string;
  n: number;
  scoreMean: number | null;
  scoreSd: number | null;
  /** 같은 실험 유형 내 첫 조건(라벨 정렬) 대비 평균 차이 */
  deltaVsFirst: number | null;
  retakeRate: number;
  featureMeans: Record<string, number | null>;
}
export function conditionSensitivity(
  measurements: ExperimentMeasurement[],
): ConditionSensitivityRow[] {
  const relevant = measurements.filter((m) =>
    [
      "lighting_variation",
      "distance_variation",
      "pose_variation",
      "expression_variation",
      "cross_date_comparison",
    ].includes(m.experimentType),
  );
  const groups = groupBy(
    relevant,
    (m) => `${m.experimentType}::${m.conditionLabel ?? "(라벨 없음)"}`,
  );
  const rows: ConditionSensitivityRow[] = [...groups.entries()].map(([k, group]) => {
    const [experimentType, conditionLabel] = k.split("::") as [ExperimentType, string];
    const scores = group.map((r) => r.score).filter(isNum);
    const featureMeans: Record<string, number | null> = {};
    for (const key of FEATURE_KEYS) {
      featureMeans[key] = numericStats(
        group
          .map((r) => r.features[key])
          .filter((v): v is number => isValidFeatureValue(key, v)),
      ).mean;
    }
    return {
      experimentType,
      conditionLabel,
      n: group.length,
      scoreMean: numericStats(scores).mean,
      scoreSd: numericStats(scores).sd,
      deltaVsFirst: null,
      retakeRate: group.length
        ? group.filter((r) => r.status === "retake").length / group.length
        : 0,
      featureMeans,
    };
  });
  const byType = groupBy(rows, (r) => r.experimentType);
  for (const group of byType.values()) {
    group.sort((a, b) => a.conditionLabel.localeCompare(b.conditionLabel));
    const first = group[0]?.scoreMean;
    for (const row of group) {
      row.deltaVsFirst =
        row.scoreMean != null && first != null ? row.scoreMean - first : null;
    }
  }
  return rows.sort(
    (a, b) =>
      a.experimentType.localeCompare(b.experimentType) ||
      a.conditionLabel.localeCompare(b.conditionLabel),
  );
}

export interface CovariateCorrelation {
  covariate: string;
  label: string;
  scoreR: number | null;
  n: number;
  featureR: Record<string, number | null>;
}
export function covariateCorrelations(
  measurements: ExperimentMeasurement[],
): CovariateCorrelation[] {
  const covariates: {
    key: string;
    label: string;
    get: (m: ExperimentMeasurement) => number | null;
  }[] = [
    { key: "roll", label: "roll (°)", get: (m) => m.pose?.roll ?? null },
    { key: "yaw", label: "yaw (°)", get: (m) => m.pose?.yaw ?? null },
    { key: "pitch", label: "pitch (°)", get: (m) => m.pose?.pitch ?? null },
    { key: "faceWidthRatio", label: "얼굴 너비 비율", get: (m) => m.faceWidthRatio },
    { key: "shadowDiff", label: "좌우 그림자 차이", get: (m) => m.shadowDiff },
    { key: "conditionValue", label: "조건값", get: (m) => m.conditionValue },
  ];
  return covariates.map((cov) => {
    const xs = measurements.map((m) => cov.get(m) ?? NaN);
    const featureR: Record<string, number | null> = {};
    for (const key of FEATURE_KEYS) {
      featureR[key] = pearson(
        xs,
        measurements.map((m) => {
          const v = m.features[key];
          return isValidFeatureValue(key, v) ? (v as number) : NaN;
        }),
      );
    }
    return {
      covariate: cov.key,
      label: cov.label,
      scoreR: pearson(xs, measurements.map((m) => m.score ?? NaN)),
      n: xs.filter(isNum).length,
      featureR,
    };
  });
}

/* ---------- Calibration 분포 ---------- */
export interface CalibrationReport {
  n: number;
  median: number | null;
  quantiles: Record<string, number | null>;
  histogram: { binStart: number; count: number; rate: number }[];
  high90Rate: number | null;
  high97Rate: number | null;
  saturation0Rate: number | null;
  saturation100Rate: number | null;
  mean: number | null;
  sd: number | null;
}
export function calibrationReport(scores: number[]): CalibrationReport {
  const vals = scores.filter(isNum);
  const histogram = Array.from({ length: 10 }, (_, i) => {
    const binStart = i * 10;
    const count = vals.filter(
      (v) => v >= binStart && (i === 9 ? v <= 100 : v < binStart + 10),
    ).length;
    return { binStart, count, rate: vals.length ? count / vals.length : 0 };
  });
  const rate = (pred: (v: number) => boolean) =>
    vals.length ? vals.filter(pred).length / vals.length : null;
  const st = numericStats(vals);
  return {
    n: vals.length,
    median: st.median,
    quantiles: {
      p10: quantile(vals, 0.1),
      p25: quantile(vals, 0.25),
      p50: quantile(vals, 0.5),
      p75: quantile(vals, 0.75),
      p90: quantile(vals, 0.9),
      p95: quantile(vals, 0.95),
      p99: quantile(vals, 0.99),
    },
    histogram,
    high90Rate: rate((v) => v >= 90),
    high97Rate: rate((v) => v >= 97),
    saturation0Rate: rate((v) => v <= 0),
    saturation100Rate: rate((v) => v >= 100),
    mean: st.mean,
    sd: st.sd,
  };
}

/* ---------- Preference 타당성 ---------- */
/** 점수 차이를 선호 확률로 바꾸는 평가용 온도 (프로덕션 파라미터 아님) */
export const PREFERENCE_SCORE_TAU = 5;
export interface PreferenceMetrics {
  pairs: number;
  usablePairs: number;
  tiePairs: number;
  accuracy: number | null;
  logLoss: number | null;
  agreementRate: number | null;
}
function metricsFromProbabilities(
  items: { probA: number; choice: "a" | "b" | "tie" }[],
): PreferenceMetrics {
  const usable = items.filter((i) => i.choice !== "tie");
  if (!usable.length) {
    return {
      pairs: items.length,
      usablePairs: 0,
      tiePairs: items.length,
      accuracy: null,
      logLoss: null,
      agreementRate: null,
    };
  }
  let correct = 0;
  let loss = 0;
  for (const item of usable) {
    const p = clamp(item.probA, 1e-9, 1 - 1e-9);
    const y = item.choice === "a" ? 1 : 0;
    if ((p > 0.5 && y === 1) || (p < 0.5 && y === 0)) correct++;
    else if (p === 0.5) correct += 0.5;
    loss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
  }
  const accuracy = correct / usable.length;
  return {
    pairs: items.length,
    usablePairs: usable.length,
    tiePairs: items.length - usable.length,
    accuracy,
    logLoss: loss / usable.length,
    agreementRate: accuracy,
  };
}
const sigmoidLocal = (t: number) => 1 / (1 + Math.exp(-t));

export function experimentPairMetrics(
  measurements: ExperimentMeasurement[],
  pairs: ExperimentPair[],
  params?: ScoringParams | null,
  scoreKind: "hybrid" | "legacy" = "hybrid",
): PreferenceMetrics {
  const byId = new Map(measurements.map((m) => [m.measurementId, m]));
  const items: { probA: number; choice: "a" | "b" | "tie" }[] = [];
  for (const pair of pairs) {
    const a = byId.get(pair.measurementIdA);
    const b = byId.get(pair.measurementIdB);
    if (!a || !b) continue;
    const ra = rescoreMeasurement(a, params);
    const rb = rescoreMeasurement(b, params);
    const sa = scoreKind === "legacy" ? ra.legacyScore : ra.score;
    const sb = scoreKind === "legacy" ? rb.legacyScore : rb.score;
    if (sa == null || sb == null) continue;
    items.push({
      probA: sigmoidLocal((sa - sb) / PREFERENCE_SCORE_TAU),
      choice: pair.choice,
    });
  }
  return metricsFromProbabilities(items);
}

export interface LegacyPreferenceReport {
  prior: PreferenceMetrics;
  trainedInSample: PreferenceMetrics;
  /** 결정론적 절반 분리 held-out (학습 절반이 최소 쌍 수 미만이면 null) */
  heldOut: PreferenceMetrics | null;
  model: ReturnType<typeof trainPreferenceModel>;
}
export function legacyPreferenceReport(pairs: PreferencePair[]): LegacyPreferenceReport {
  const priorWeights = preferencePriorWeights();
  const evalWith = (weights: Record<string, number>, subset: PreferencePair[]) =>
    metricsFromProbabilities(
      subset.map((p) => ({
        probA: sigmoidLocal(
          preferenceUtility(p.featuresA, weights) -
            preferenceUtility(p.featuresB, weights),
        ),
        choice: p.choice,
      })),
    );
  const model = trainPreferenceModel(pairs);
  const usable = pairs.filter((p) => p.choice !== "tie");
  let heldOut: PreferenceMetrics | null = null;
  if (usable.length >= PREFERENCE_MIN_PAIRS * 2) {
    const train = usable.filter((_, i) => i % 2 === 0);
    const test = usable.filter((_, i) => i % 2 === 1);
    const halfModel = trainPreferenceModel(train);
    heldOut = evalWith(halfModel.weights, test);
  }
  return {
    prior: evalWith(priorWeights, pairs),
    trainedInSample: evalWith(model.weights, pairs),
    heldOut,
    model,
  };
}

/* ---------- 알고리즘 비교 ---------- */
export interface ConfigVariant {
  name: string;
  params?: ScoringParams;
  /** legacy(neujoh-2.0.0) 점수로 비교 */
  legacy?: boolean;
  excludeFeatures?: string[];
}
export interface VariantResult {
  name: string;
  n: number;
  unavailable: number;
  mean: number | null;
  median: number | null;
  sd: number | null;
  min: number | null;
  max: number | null;
  high90Rate: number | null;
  high97Rate: number | null;
  saturation0Rate: number | null;
  saturation100Rate: number | null;
  meanDiffVsCurrent: number | null;
  preferenceAccuracy: number | null;
  preferenceLogLoss: number | null;
  /** 동일 환경 반복 세션 내 점수 분산 평균 (측정 노이즈) */
  noiseVariance: number | null;
  scores: (number | null)[];
}
export function variantScores(
  measurements: ExperimentMeasurement[],
  variant: ConfigVariant,
): (number | null)[] {
  return measurements.map((m) => {
    if (m.status === "retake") return null;
    const r = rescoreMeasurement(m, variant.params, {
      excludeFeatures: variant.excludeFeatures,
    });
    return variant.legacy ? r.legacyScore : r.score;
  });
}
function noiseVarianceOf(
  measurements: ExperimentMeasurement[],
  scores: (number | null)[],
): number | null {
  const bySession = new Map<string, number[]>();
  measurements.forEach((m, i) => {
    if (m.experimentType !== "same_environment_repeat") return;
    const s = scores[i];
    if (s == null) return;
    const arr = bySession.get(m.sessionId) ?? [];
    arr.push(s);
    bySession.set(m.sessionId, arr);
  });
  const pooled = pooledWithinVariance([...bySession.values()]);
  return pooled.variance;
}
export function compareConfigurations(
  measurements: ExperimentMeasurement[],
  pairs: ExperimentPair[],
  variants: ConfigVariant[],
): VariantResult[] {
  const currentScores = variantScores(measurements, { name: "current" });
  return variants.map((variant) => {
    const scores = variantScores(measurements, variant);
    const vals = scores.filter(isNum);
    const st = numericStats(vals);
    const diffs: number[] = [];
    scores.forEach((s, i) => {
      const c = currentScores[i];
      if (s != null && c != null) diffs.push(s - c);
    });
    const pref = pairs.length
      ? experimentPairMetrics(
          measurements,
          pairs,
          variant.params,
          variant.legacy ? "legacy" : "hybrid",
        )
      : null;
    const cal = calibrationReport(vals);
    return {
      name: variant.name,
      n: vals.length,
      unavailable: measurements.filter((m) => m.status !== "retake").length - vals.length,
      mean: st.mean,
      median: st.median,
      sd: st.sd,
      min: st.min,
      max: st.max,
      high90Rate: cal.high90Rate,
      high97Rate: cal.high97Rate,
      saturation0Rate: cal.saturation0Rate,
      saturation100Rate: cal.saturation100Rate,
      meanDiffVsCurrent: numericStats(diffs).mean,
      preferenceAccuracy: pref?.accuracy ?? null,
      preferenceLogLoss: pref?.logLoss ?? null,
      noiseVariance: noiseVarianceOf(measurements, scores),
      scores,
    } satisfies VariantResult;
  });
}

export function presetVariants(): ConfigVariant[] {
  return [
    { name: "Current Hybrid (기본값)" },
    { name: "Legacy neujoh-2.0.0", legacy: true },
    { name: "Arithmetic mean (p=1)", params: { fusionParameter: 1 } },
    { name: "Generalized mean p=0.3", params: { fusionParameter: 0.3 } },
    { name: "Generalized mean p=0.7", params: { fusionParameter: 0.7 } },
    { name: "고득점 보너스 없음", params: { bonusEnabled: false } },
    { name: "Noise floor ×0.5", params: { noiseFloorScale: 0.5 } },
    { name: "Noise floor ×2", params: { noiseFloorScale: 2 } },
    { name: "Mapping slope 0.6", params: { mappingSlope: 0.6 } },
    { name: "Mapping slope 1.0", params: { mappingSlope: 1.0 } },
    { name: "Mapping center ln3→0.7", params: { mappingCenter: 0.7 } },
    { name: "Adaptive:Anchor 0.5:0.5", params: { adaptiveWeight: 0.5 } },
    { name: "Adaptive만 (1:0)", params: { adaptiveWeight: 1 } },
    { name: "Coverage threshold 0.8", params: { coverageThreshold: 0.8 } },
    {
      name: "G:V:C 균등",
      params: { componentWeights: { geometry: 1 / 3, appearance: 1 / 3, condition: 1 / 3 } },
    },
    {
      name: "외형 중심 G15:V60:C25",
      params: { componentWeights: { geometry: 0.15, appearance: 0.6, condition: 0.25 } },
    },
    {
      name: "컨디션 중심 G20:V35:C45",
      params: { componentWeights: { geometry: 0.2, appearance: 0.35, condition: 0.45 } },
    },
    { name: "Visual exponent 0.35", params: { visualExponent: 0.35 } },
    { name: "Visual exponent 0.55", params: { visualExponent: 0.55 } },
    { name: "Optimal tolerance ×1.5", params: { optimalToleranceScale: 1.5 } },
  ];
}
export function featureAblationVariants(): ConfigVariant[] {
  return FEATURE_KEYS.map((key) => ({
    name: `${FEATURE_DEFS[key]?.label ?? key} 제외`,
    excludeFeatures: [key],
  }));
}

/* ---------- 파라미터 최적화 ----------
 * Loss = PreferenceLoss + λnoise·MeasurementNoiseLoss + λreg·RegularizationLoss
 * - PreferenceLoss: pairwise 선택에 대한 BCE (점수 차이/tau)
 * - MeasurementNoiseLoss: 동일 환경 반복 세션 내 점수 분산 / 25 (SD 5점 = 1.0)
 * - RegularizationLoss: Σ ((θ-θ0)/scaleθ)²
 * 데이터 부족 시 실행하지 않고, 후보는 프로덕션에 적용하지 않는다. */
export const OPTIMIZATION_MIN_PREFERENCE_PAIRS = 20;
export const OPTIMIZATION_MIN_REPEAT_MEASUREMENTS = 10;
export const OPTIMIZATION_MIN_REPEAT_SESSIONS = 2;
export const OPTIMIZATION_MIN_VALID_MEASUREMENTS = 20;

export interface LossBreakdown {
  preference: number | null;
  noise: number | null;
  regularization: number;
  total: number | null;
}
export interface OptimizationResult {
  ran: boolean;
  reason: string | null;
  counts: {
    usablePreferencePairs: number;
    repeatMeasurements: number;
    repeatSessions: number;
    validMeasurements: number;
    trainPairs: number;
    heldOutPairs: number;
  };
  lambdaNoise: number;
  lambdaReg: number;
  initialLoss: LossBreakdown | null;
  finalLoss: LossBreakdown | null;
  heldOutInitial: LossBreakdown | null;
  heldOutFinal: LossBreakdown | null;
  candidateParams: ResolvedScoringParams | null;
  paramDiffs: { name: string; from: number; to: number }[];
  /** 항상 false: 검증 전 프로덕션 적용 금지 */
  applied: false;
  note: string;
}

interface ParamSpec {
  name: string;
  get: (p: ResolvedScoringParams) => number;
  set: (p: ResolvedScoringParams, v: number) => void;
  min: number;
  max: number;
  step: number;
  regScale: number;
}
function paramSpecs(): ParamSpec[] {
  const specs: ParamSpec[] = [
    {
      name: "componentWeights.geometry",
      get: (p) => p.componentWeights.geometry,
      set: (p, v) => { p.componentWeights.geometry = v; },
      min: 0.05, max: 0.8, step: 0.05, regScale: 0.1,
    },
    {
      name: "componentWeights.appearance",
      get: (p) => p.componentWeights.appearance,
      set: (p, v) => { p.componentWeights.appearance = v; },
      min: 0.05, max: 0.85, step: 0.05, regScale: 0.1,
    },
    {
      name: "componentWeights.condition",
      get: (p) => p.componentWeights.condition,
      set: (p, v) => { p.componentWeights.condition = v; },
      min: 0.05, max: 0.8, step: 0.05, regScale: 0.1,
    },
    {
      name: "conditionWeights.puffiness",
      get: (p) => p.conditionWeights.puffiness,
      set: (p, v) => { p.conditionWeights.puffiness = v; },
      min: 0.05, max: 0.8, step: 0.04, regScale: 0.1,
    },
    {
      name: "conditionWeights.skin",
      get: (p) => p.conditionWeights.skin,
      set: (p, v) => { p.conditionWeights.skin = v; },
      min: 0.05, max: 0.8, step: 0.04, regScale: 0.1,
    },
    {
      name: "conditionWeights.fatigue",
      get: (p) => p.conditionWeights.fatigue,
      set: (p, v) => { p.conditionWeights.fatigue = v; },
      min: 0.05, max: 0.8, step: 0.04, regScale: 0.1,
    },
    {
      name: "fusionParameter",
      get: (p) => p.fusionParameter,
      set: (p, v) => { p.fusionParameter = v; },
      min: 0.2, max: 1.2, step: 0.1, regScale: 0.2,
    },
    {
      name: "noiseFloorScale",
      get: (p) => p.noiseFloorScale,
      set: (p, v) => { p.noiseFloorScale = v; },
      min: 0.3, max: 3, step: 0.25, regScale: 0.5,
    },
    {
      name: "mappingSlope",
      get: (p) => p.mappingSlope,
      set: (p, v) => { p.mappingSlope = v; },
      min: 0.4, max: 1.4, step: 0.1, regScale: 0.2,
    },
    {
      name: "mappingCenter",
      get: (p) => p.mappingCenter,
      set: (p, v) => { p.mappingCenter = v; },
      min: 0.4, max: 1.8, step: 0.15, regScale: 0.3,
    },
    {
      name: "visualExponent",
      get: (p) => p.visualExponent,
      set: (p, v) => { p.visualExponent = v; },
      min: 0.25, max: 0.7, step: 0.05, regScale: 0.15,
    },
    {
      name: "visualCenterShift",
      get: (p) => p.visualCenterShift,
      set: (p, v) => { p.visualCenterShift = v; },
      min: -0.5, max: 0.5, step: 0.1, regScale: 0.25,
    },
    {
      name: "optimalToleranceScale",
      get: (p) => p.optimalToleranceScale,
      set: (p, v) => { p.optimalToleranceScale = v; },
      min: 0.5, max: 2, step: 0.25, regScale: 0.5,
    },
    {
      name: "adaptiveWeight",
      get: (p) => p.adaptiveWeight,
      set: (p, v) => { p.adaptiveWeight = v; },
      min: 0.3, max: 1, step: 0.1, regScale: 0.2,
    },
    {
      name: "coverageThreshold",
      get: (p) => p.coverageThreshold,
      set: (p, v) => { p.coverageThreshold = v; },
      min: 0.4, max: 0.9, step: 0.1, regScale: 0.2,
    },
    {
      name: "bonusMax",
      get: (p) => p.bonusMax,
      set: (p, v) => { p.bonusMax = v; p.bonusEnabled = v > 0; },
      min: 0, max: 6, step: 1, regScale: 3,
    },
  ];
  for (const key of FEATURE_KEYS) {
    specs.push({
      name: `featureWeightMultipliers.${key}`,
      get: (p) => p.featureWeightMultipliers[key] ?? 1,
      set: (p, v) => { p.featureWeightMultipliers[key] = v; },
      min: 0.2, max: 2.5, step: 0.25, regScale: 0.5,
    });
  }
  return specs;
}

function cloneParams(p: ResolvedScoringParams): ResolvedScoringParams {
  return JSON.parse(JSON.stringify(p)) as ResolvedScoringParams;
}

export function optimizationLoss(
  measurements: ExperimentMeasurement[],
  pairs: ExperimentPair[],
  params: ScoringParams,
  lambdaNoise: number,
  lambdaReg: number,
  prior: ResolvedScoringParams = DEFAULT_SCORING_PARAMS,
): LossBreakdown {
  const resolved = resolveScoringParams(params);
  const pref = experimentPairMetrics(measurements, pairs, resolved);
  // 노이즈 항은 동일 환경 반복 측정만 필요하므로 그 부분집합만 재계산한다
  const repeatMeasurements = measurements.filter(
    (m) => m.experimentType === "same_environment_repeat",
  );
  const scores = variantScores(repeatMeasurements, { name: "opt", params: resolved });
  const noiseVar = noiseVarianceOf(repeatMeasurements, scores);
  const noise = noiseVar == null ? null : noiseVar / 25;
  let reg = 0;
  for (const spec of paramSpecs()) {
    reg += ((spec.get(resolved) - spec.get(prior)) / spec.regScale) ** 2;
  }
  const preference = pref.logLoss;
  const total =
    preference == null || noise == null
      ? null
      : preference + lambdaNoise * noise + lambdaReg * reg;
  return { preference, noise, regularization: reg, total };
}

export function optimizeParameters(input: {
  measurements: ExperimentMeasurement[];
  pairs: ExperimentPair[];
  initialParams?: ScoringParams;
  lambdaNoise?: number;
  lambdaReg?: number;
}): OptimizationResult {
  const lambdaNoise = input.lambdaNoise ?? 0.5;
  const lambdaReg = input.lambdaReg ?? 0.01;
  const measurements = input.measurements;
  const byId = new Map(measurements.map((m) => [m.measurementId, m]));
  const usablePairs = input.pairs.filter(
    (p) =>
      p.choice !== "tie" &&
      byId.get(p.measurementIdA)?.score != null &&
      byId.get(p.measurementIdB)?.score != null,
  );
  const repeat = measurements.filter(
    (m) => m.experimentType === "same_environment_repeat" && m.score != null,
  );
  const repeatSessions = new Set(repeat.map((m) => m.sessionId)).size;
  const validMeasurements = measurements.filter((m) => m.score != null).length;
  const counts = {
    usablePreferencePairs: usablePairs.length,
    repeatMeasurements: repeat.length,
    repeatSessions,
    validMeasurements,
    trainPairs: 0,
    heldOutPairs: 0,
  };
  const notRun = (reason: string): OptimizationResult => ({
    ran: false,
    reason,
    counts,
    lambdaNoise,
    lambdaReg,
    initialLoss: null,
    finalLoss: null,
    heldOutInitial: null,
    heldOutFinal: null,
    candidateParams: null,
    paramDiffs: [],
    applied: false,
    note: "실제 데이터가 부족해 optimization을 실행하지 않았고, 현재 Hybrid configuration을 기본값으로 유지합니다.",
  });
  if (usablePairs.length < OPTIMIZATION_MIN_PREFERENCE_PAIRS) {
    return notRun(
      `선호도 쌍 부족 (${usablePairs.length}/${OPTIMIZATION_MIN_PREFERENCE_PAIRS}쌍). Pairwise preference 실험을 더 수집하세요.`,
    );
  }
  if (
    repeat.length < OPTIMIZATION_MIN_REPEAT_MEASUREMENTS ||
    repeatSessions < OPTIMIZATION_MIN_REPEAT_SESSIONS
  ) {
    return notRun(
      `동일 환경 반복 촬영 부족 (${repeat.length}건/${repeatSessions}세션, 필요 ${OPTIMIZATION_MIN_REPEAT_MEASUREMENTS}건/${OPTIMIZATION_MIN_REPEAT_SESSIONS}세션).`,
    );
  }
  if (validMeasurements < OPTIMIZATION_MIN_VALID_MEASUREMENTS) {
    return notRun(
      `유효 측정 부족 (${validMeasurements}/${OPTIMIZATION_MIN_VALID_MEASUREMENTS}건).`,
    );
  }
  // 결정론적 70/30 분리 (쌍 순서 기준). 후보는 train으로만 학습하고
  // held-out으로 검증한다. 같은 사진·세션 누수는 쌍 단위 분리로 줄인다.
  const trainPairs = usablePairs.filter((_, i) => i % 10 < 7);
  const heldOutPairs = usablePairs.filter((_, i) => i % 10 >= 7);
  counts.trainPairs = trainPairs.length;
  counts.heldOutPairs = heldOutPairs.length;
  const prior = resolveScoringParams(input.initialParams);
  const lossOf = (p: ResolvedScoringParams, pairs: ExperimentPair[]) =>
    optimizationLoss(measurements, pairs, p, lambdaNoise, lambdaReg, prior);
  const initialLoss = lossOf(prior, trainPairs);
  if (initialLoss.total == null) {
    return notRun("초기 파라미터에서 loss를 계산할 수 없습니다 (선호도/노이즈 데이터 확인).");
  }
  // Coordinate descent (결정론적, 경계 내 탐색)
  let current = cloneParams(prior);
  let currentLoss = initialLoss.total;
  const specs = paramSpecs();
  for (let round = 0; round < 3; round++) {
    let improved = false;
    for (const spec of specs) {
      const step = spec.step / 2 ** round;
      for (const dir of [1, -1]) {
        const candidate = cloneParams(current);
        const next = clamp(spec.get(candidate) + dir * step, spec.min, spec.max);
        if (next === spec.get(candidate)) continue;
        spec.set(candidate, next);
        const loss = lossOf(candidate, trainPairs).total;
        if (loss != null && loss < currentLoss - 1e-9) {
          current = candidate;
          currentLoss = loss;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  const finalLoss = lossOf(current, trainPairs);
  const heldOutInitial = heldOutPairs.length ? lossOf(prior, heldOutPairs) : null;
  const heldOutFinal = heldOutPairs.length ? lossOf(current, heldOutPairs) : null;
  const paramDiffs = specs
    .map((spec) => ({
      name: spec.name,
      from: spec.get(prior),
      to: spec.get(current),
    }))
    .filter((d) => Math.abs(d.to - d.from) > 1e-9);
  return {
    ran: true,
    reason: null,
    counts,
    lambdaNoise,
    lambdaReg,
    initialLoss,
    finalLoss,
    heldOutInitial,
    heldOutFinal,
    candidateParams: current,
    paramDiffs,
    applied: false,
    note:
      "후보 파라미터는 실험 configuration으로만 저장할 수 있으며 프로덕션 기본값에 적용되지 않았습니다. " +
      "held-out 개선이 확인되고 전향적 검증이 끝나기 전에는 최적값으로 확정하지 마세요.",
  };
}

/* ---------- 전체 분석 ---------- */
export interface ExperimentAnalysis {
  overview: {
    measurements: number;
    sessions: number;
    valid: number;
    provisional: number;
    retake: number;
    retakeRate: number;
    latencyP50: number | null;
    latencyP95: number | null;
    memoryMeanBytes: number | null;
    memoryMaxBytes: number | null;
    coverageMean: number | null;
    effectiveCoverageMean: number | null;
    repeatScoreSd: number | null;
    repeatMaxDeviation: number | null;
    withinBetweenRatio: number | null;
  };
  sessions: SessionSummary[];
  determinism: DeterminismReport;
  features: FeatureAnalysis[];
  correlations: CorrelationReport;
  conditionSensitivity: ConditionSensitivityRow[];
  covariateCorrelations: CovariateCorrelation[];
  calibration: CalibrationReport;
  dailyCalibration: CalibrationReport | null;
  legacyComparison: {
    n: number;
    hybridMean: number | null;
    legacyMean: number | null;
    meanDiff: number | null;
    correlation: number | null;
  };
  preference: {
    experimentHybrid: PreferenceMetrics;
    experimentLegacy: PreferenceMetrics;
    legacyPairs: LegacyPreferenceReport | null;
  };
}
export function analyzeExperiments(
  measurements: ExperimentMeasurement[],
  opts?: {
    daily?: DailyFeatureRow[];
    pairs?: ExperimentPair[];
    preferencePairs?: PreferencePair[];
  },
): ExperimentAnalysis {
  const pairs = opts?.pairs ?? [];
  const sessions = summarizeSessions(measurements);
  const scores = measurements.map((m) => m.score).filter(isNum);
  const lat = measurements.map((m) => m.latencyMs).filter(isNum);
  const mem = measurements.map((m) => m.memoryBytes).filter(isNum);
  const cov = measurements
    .map((m) => m.qualitySummary?.featureCoverage)
    .filter(isNum);
  const effCov = measurements
    .map((m) => m.qualitySummary?.effectiveCoverage)
    .filter(isNum);
  const repeatRows = measurements.filter(
    (m) => m.experimentType === "same_environment_repeat" && m.score != null,
  );
  const repeatGroups = [...groupBy(repeatRows, (m) => m.sessionId).values()].map(
    (rows) => rows.map((r) => r.score).filter(isNum),
  );
  const repeatWithin = pooledWithinVariance(repeatGroups);
  const repeatMaxDeviation = repeatGroups.length
    ? Math.max(
        ...repeatGroups.map((g) =>
          g.length >= 2 ? Math.max(...g) - Math.min(...g) : 0,
        ),
      )
    : null;
  // within vs between (점수): 세션 간 분산 대비 세션 내 분산
  const allGroups = [...groupBy(
    measurements.filter((m) => m.score != null),
    (m) => m.sessionId,
  ).values()].map((rows) => rows.map((r) => r.score).filter(isNum));
  const withinAll = pooledWithinVariance(allGroups);
  const sessionMeans = allGroups
    .filter((g) => g.length)
    .map((g) => g.reduce((s, v) => s + v, 0) / g.length);
  const betweenVar =
    sessionMeans.length >= 2
      ? (numericStats(sessionMeans).sd ?? 0) ** 2
      : null;
  const legacyPairsRows = measurements.filter(
    (m) => m.score != null && m.legacyScore != null,
  );
  const dailyScores = (opts?.daily ?? [])
    .map((r) => r.score)
    .filter(isNum);
  return {
    overview: {
      measurements: measurements.length,
      sessions: sessions.length,
      valid: measurements.filter((m) => m.status === "valid").length,
      provisional: measurements.filter((m) => m.status === "provisional").length,
      retake: measurements.filter((m) => m.status === "retake").length,
      retakeRate: measurements.length
        ? measurements.filter((m) => m.status === "retake").length /
          measurements.length
        : 0,
      latencyP50: quantile(lat, 0.5),
      latencyP95: quantile(lat, 0.95),
      memoryMeanBytes: numericStats(mem).mean,
      memoryMaxBytes: numericStats(mem).max,
      coverageMean: numericStats(cov).mean,
      effectiveCoverageMean: numericStats(effCov).mean,
      repeatScoreSd:
        repeatWithin.variance != null ? Math.sqrt(repeatWithin.variance) : null,
      repeatMaxDeviation,
      withinBetweenRatio:
        withinAll.variance != null && betweenVar != null && betweenVar > 0
          ? withinAll.variance / betweenVar
          : null,
    },
    sessions,
    determinism: determinismReport(measurements),
    features: analyzeFeatures(measurements, opts?.daily),
    correlations: featureCorrelations(measurements),
    conditionSensitivity: conditionSensitivity(measurements),
    covariateCorrelations: covariateCorrelations(measurements),
    calibration: calibrationReport(scores),
    dailyCalibration: dailyScores.length ? calibrationReport(dailyScores) : null,
    legacyComparison: {
      n: legacyPairsRows.length,
      hybridMean: numericStats(legacyPairsRows.map((m) => m.score as number)).mean,
      legacyMean: numericStats(
        legacyPairsRows.map((m) => m.legacyScore as number),
      ).mean,
      meanDiff: numericStats(
        legacyPairsRows.map((m) => (m.score as number) - (m.legacyScore as number)),
      ).mean,
      correlation: pearson(
        legacyPairsRows.map((m) => m.score as number),
        legacyPairsRows.map((m) => m.legacyScore as number),
      ),
    },
    preference: {
      experimentHybrid: experimentPairMetrics(measurements, pairs),
      experimentLegacy: experimentPairMetrics(measurements, pairs, null, "legacy"),
      legacyPairs: opts?.preferencePairs
        ? legacyPreferenceReport(opts.preferencePairs)
        : null,
    },
  };
}

/* ---------- Export ---------- */
export function measurementsToCsv(measurements: ExperimentMeasurement[]): string {
  const cols = [
    "sessionId", "experimentType", "measurementId", "capturedAt", "dateKey",
    "slot", "conditionLabel", "conditionValue", "status", "score",
    "legacyScore", "geometry", "appearance", "condition",
    "puffiness", "skin", "fatigue", "latencyMs", "memoryBytes",
    "faceWidthRatio", "shadowDiff", "roll", "yaw", "pitch",
    "captureAllowed", "measurementReliability", "meanFaceL", "blurRatio", "occlusion",
    "featureCoverage", "effectiveCoverage", "overallQuality",
    "algorithmVersion", "featureSchemaVersion", "calibrationVersion",
    "modelVersion", "configVersion", "configHash",
    ...FEATURE_KEYS.map((k) => `feature.${k}`),
    ...FEATURE_KEYS.map((k) => `reliability.${k}`),
  ];
  const esc = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const valueOf = (m: ExperimentMeasurement, col: string): unknown => {
    if (col.startsWith("feature.")) return m.features[col.slice(8)];
    if (col.startsWith("reliability.")) return m.featureReliability[col.slice(12)];
    switch (col) {
      case "geometry": return m.components.geometry;
      case "appearance": return m.components.appearance;
      case "condition": return m.components.condition;
      case "puffiness": return m.categories.puffiness;
      case "skin": return m.categories.skin;
      case "fatigue": return m.categories.fatigue;
      case "roll": return m.pose?.roll;
      case "yaw": return m.pose?.yaw;
      case "pitch": return m.pose?.pitch;
      case "captureAllowed":
        return m.captureConditions
          ? evaluateCaptureGate(m.captureConditions).captureAllowed
          : undefined;
      case "measurementReliability":
        return m.captureConditions
          ? evaluateCaptureGate(m.captureConditions).measurementReliability
          : undefined;
      case "meanFaceL": return m.captureConditions?.meanFaceL;
      case "blurRatio": return m.captureConditions?.blurRatio;
      case "occlusion": return m.captureConditions?.occlusion;
      case "featureCoverage": return m.qualitySummary?.featureCoverage;
      case "effectiveCoverage": return m.qualitySummary?.effectiveCoverage;
      case "overallQuality": return m.qualitySummary?.overallQuality;
      default: return m[col as keyof ExperimentMeasurement];
    }
  };
  const lines = [cols.join(",")];
  for (const m of measurements) {
    lines.push(cols.map((col) => esc(valueOf(m, col))).join(","));
  }
  return lines.join("\n");
}

export { CONFIG as EVALUATION_CONFIG_REFERENCE };
