// Synthetic evaluation tests. 실제 이미지·선호도 데이터 기반 검증이
// 아니다 — 실험 환경의 통계·비교·최적화 로직 자체를 검증한다.
import { describe, expect, test } from "bun:test";
import {
  analyzeExperiments,
  calibrationReport,
  compareConfigurations,
  determinismReport,
  emptyBaselineSnapshot,
  experimentPairMetrics,
  featureAblationVariants,
  measurementsToCsv,
  numericStats,
  optimizeParameters,
  pearson,
  presetVariants,
  quantile,
  rescoreMeasurement,
  type ExperimentMeasurement,
  type ExperimentPair,
  type ExperimentType,
} from "../server/src/shared/evaluation";
import {
  ALGORITHM_VERSION,
  CALIBRATION_VERSION,
  CONFIG_VERSION,
  FEATURE_KEYS,
  FEATURE_SCHEMA_VERSION,
  MODEL_VERSION,
  addDays,
  buildFaceScoreResult,
  configHash,
  extractBaseline,
  measuredFromLegacy,
  visualFromLegacy,
  type HistoryRow,
} from "../server/src/shared/scoring";

const baseFeatures = {
  cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5,
  eyeOpenness: 0.3, redness: 2, skinUniformity: -6, glossDeviation: 0,
  underEyeDiff: 5, eyeContour: 0.3, skinTexture: 0.3,
  symmetryError: 0.035, rednessAreaRatio: 0.02, rednessIntensity: 3, blemishAreaRatio: 0.015,
};
const baseVisual = {
  skinUniformity: -4, eyeVitality: 0.29, facialBalance: -0.03,
  contour: 0.6, skinTexture: -0.25,
  localVariation: -2.5, glossOptimal: -2,
};
const history: HistoryRow[] = Array.from({ length: 14 }, (_, i) => ({
  dateKey: addDays("2026-12-24", -(i + 1)),
  slot: "morning",
  qualityOk: true,
  features: baseFeatures,
  featureSchemaVersion: FEATURE_SCHEMA_VERSION,
}));
const baseline = extractBaseline(history, {
  todayKey: "2026-12-24",
  slot: "morning",
});

let seq = 0;
function measurement(
  sessionId: string,
  experimentType: ExperimentType,
  over: Partial<typeof baseFeatures> = {},
  extra: Partial<ExperimentMeasurement> = {},
): ExperimentMeasurement {
  seq++;
  const features = { ...baseFeatures, ...over };
  const conf: Record<string, number> = {};
  FEATURE_KEYS.forEach((k) => { conf[k] = 0.9; });
  const result = buildFaceScoreResult({
    visual: visualFromLegacy(baseVisual),
    measured: measuredFromLegacy(features, conf),
    quality: { capture: 0.95, pose: 0.95, lighting: 0.95, retakeReasons: [] },
    history: [],
    todayKey: "2026-12-24",
    slot: "morning",
    baselineOverride: baseline,
  });
  return {
    sessionId,
    experimentType,
    measurementId: `synthetic-${seq}`,
    capturedAt: Date.UTC(2026, 11, 24, 0, seq),
    dateKey: "2026-12-24",
    slot: "morning",
    conditionLabel: null,
    conditionValue: null,
    status: result.status,
    score: result.score,
    legacyScore: result.legacyScore,
    components: result.components,
    categories: result.categories,
    features,
    featureReliability: conf,
    visualRaw: baseVisual,
    visualReliability: Object.fromEntries(
      Object.keys(baseVisual).map((k) => [k, 0.9]),
    ),
    quality: { capture: 0.95, pose: 0.95, lighting: 0.95, retakeReasons: [] },
    qualitySummary: result.qualitySummary,
    baselineSnapshot: baseline,
    pose: { roll: 0.5, yaw: 1, pitch: -1 },
    faceWidthRatio: 0.62,
    shadowDiff: 3,
    latencyMs: 120,
    memoryBytes: 50_000_000,
    algorithmVersion: ALGORITHM_VERSION,
    featureSchemaVersion: FEATURE_SCHEMA_VERSION,
    calibrationVersion: CALIBRATION_VERSION,
    modelVersion: MODEL_VERSION,
    configVersion: CONFIG_VERSION,
    configHash: configHash(),
    ...extra,
  };
}

describe("기본 통계", () => {
  test("mean/median/sd/MAD/quantile/pearson", () => {
    const st = numericStats([1, 2, 3, 4, 100]);
    expect(st.median).toBe(3);
    expect(st.mad).toBe(1);
    expect(st.sd).toBeGreaterThan(40);
    expect(quantile([0, 10, 20, 30], 0.5)).toBe(15);
    expect(quantile([], 0.5)).toBeNull();
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 9);
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull();
  });
  test("calibration histogram/포화/고득점 비율", () => {
    const cal = calibrationReport([0, 50, 75, 90, 97, 100]);
    expect(cal.n).toBe(6);
    expect(cal.high90Rate).toBeCloseTo(0.5, 9);
    expect(cal.saturation100Rate).toBeCloseTo(1 / 6, 9);
    expect(cal.histogram.reduce((s, b) => s + b.count, 0)).toBe(6);
  });
});

describe("측정 분석 (synthetic)", () => {
  const repeat = [
    measurement("s-repeat-1", "same_environment_repeat", { underEyeDiff: 5.0 }),
    measurement("s-repeat-1", "same_environment_repeat", { underEyeDiff: 5.4 }),
    measurement("s-repeat-1", "same_environment_repeat", { underEyeDiff: 4.6 }),
    measurement("s-repeat-1", "same_environment_repeat", { underEyeDiff: 5.2 }),
    measurement("s-repeat-1", "same_environment_repeat", { underEyeDiff: 4.8 }),
    measurement("s-repeat-2", "same_environment_repeat", { underEyeDiff: 8.0 }),
    measurement("s-repeat-2", "same_environment_repeat", { underEyeDiff: 8.4 }),
    measurement("s-repeat-2", "same_environment_repeat", { underEyeDiff: 7.6 }),
    measurement("s-repeat-2", "same_environment_repeat", { underEyeDiff: 8.2 }),
    measurement("s-repeat-2", "same_environment_repeat", { underEyeDiff: 7.8 }),
  ];
  test("within/between variance와 noise floor 후보", () => {
    const analysis = analyzeExperiments(repeat);
    const f = analysis.features.find((x) => x.key === "underEyeDiff");
    expect(f).toBeDefined();
    expect(f?.withinSessionVariance).not.toBeNull();
    expect(f?.betweenSessionVariance).not.toBeNull();
    expect(f?.betweenSessionVariance ?? 0).toBeGreaterThan(
      f?.withinSessionVariance ?? 0,
    );
    expect(f?.noiseFloorCandidate).not.toBeNull();
    expect(f?.noiseFloorSampleN).toBe(10);
    expect(f?.missingRate).toBe(0);
    expect(f?.reliability.median).toBeCloseTo(0.9, 9);
    expect(f?.sensitivityPerNoiseFloor).not.toBeNull();
    expect(analysis.overview.repeatScoreSd).not.toBeNull();
    expect(analysis.sessions).toHaveLength(2);
  });
  test("동일 이미지 결정론 보고", () => {
    const same = [
      measurement("s-same", "same_image_repeat"),
      measurement("s-same", "same_image_repeat"),
      measurement("s-same", "same_image_repeat"),
    ];
    const report = determinismReport(same);
    expect(report.deterministic).toBe(true);
    expect(report.maxScoreDeviation).toBe(0);
  });
  test("결측·retake 처리", () => {
    const rows = [
      measurement("s-x", "lighting_variation", {}, {
        status: "retake",
        score: null,
        features: { ...baseFeatures, redness: null },
        conditionLabel: "어두움",
      }),
      measurement("s-x", "lighting_variation", {}, { conditionLabel: "밝음" }),
    ];
    const analysis = analyzeExperiments(rows);
    expect(analysis.overview.retakeRate).toBeCloseTo(0.5, 9);
    const redness = analysis.features.find((f) => f.key === "redness");
    expect(redness?.missingRate).toBeCloseTo(0.5, 9);
    expect(analysis.conditionSensitivity).toHaveLength(2);
  });
  test("상관 행렬 대각=1, 공변량 상관 계산", () => {
    const analysis = analyzeExperiments(repeat);
    expect(analysis.correlations.matrix[0]?.[0]).toBe(1);
    expect(analysis.covariateCorrelations.length).toBe(6);
  });
});

describe("알고리즘 비교 (동일 입력·동일 기준선)", () => {
  const rows = [
    measurement("s-cmp", "cross_date_comparison", { underEyeDiff: 2 }),
    measurement("s-cmp", "cross_date_comparison", { underEyeDiff: 12 }),
    measurement("s-cmp", "cross_date_comparison", { cheekWidthRatio: 0.85 }),
  ];
  test("현재 설정 재계산이 저장 점수와 일치", () => {
    for (const m of rows) {
      expect(rescoreMeasurement(m).score).toBe(m.score);
      expect(rescoreMeasurement(m).legacyScore).toBe(m.legacyScore);
    }
  });
  test("preset 비교와 feature ablation", () => {
    const results = compareConfigurations(rows, [], presetVariants());
    const current = results.find((r) => r.name.startsWith("Current"));
    const legacy = results.find((r) => r.name.startsWith("Legacy"));
    expect(current?.meanDiffVsCurrent).toBeCloseTo(0, 9);
    expect(legacy?.n).toBe(3);
    // preset은 현행 점수에 유효한 파라미터만 탐색한다 (SCORE-10)
    const names = presetVariants().map((v) => v.name).join(" ");
    expect(names).not.toContain("bonus");
    expect(names).not.toContain("Arithmetic");
    const exponent = results.find((r) => r.name.includes("Visual exponent 0.35"));
    expect(exponent?.meanDiffVsCurrent).not.toBeCloseTo(0, 9);
    const ablation = compareConfigurations(rows, [], featureAblationVariants());
    expect(ablation).toHaveLength(FEATURE_KEYS.length);
    expect(ablation.every((r) => r.n >= 0)).toBe(true);
  });
  test("기준선 없는 측정도 provisional로 재계산", () => {
    const m = measurement("s-nobase", "cross_date_comparison", {}, {
      baselineSnapshot: emptyBaselineSnapshot(),
    });
    const r = rescoreMeasurement(m);
    expect(r.status).toBe("provisional");
    expect(r.score).not.toBeNull();
  });
});

describe("preference 지표와 최적화 게이트", () => {
  function pairData(count: number, sharedSession = false) {
    const measurements: ExperimentMeasurement[] = [];
    const pairs: ExperimentPair[] = [];
    for (let i = 0; i < count; i++) {
      const sessionId = sharedSession ? "s-pair" : `s-pair-${i}`;
      // V3 기본 점수는 컨디션(눈밑·눈 뜨임)이 아니라 현재 피부 표현을
      // 반영하므로, 선호 쌍도 국소 피부 지표 차이로 구성한다.
      const good = measurement(sessionId, "pairwise_preference", {
        underEyeDiff: 1,
        eyeOpenness: 0.36,
        rednessAreaRatio: 0.01,
        blemishAreaRatio: 0.005,
      });
      const bad = measurement(sessionId, "pairwise_preference", {
        underEyeDiff: 14,
        eyeOpenness: 0.22,
        rednessAreaRatio: 0.09,
        rednessIntensity: 12,
        blemishAreaRatio: 0.05,
      });
      measurements.push(good, bad);
      pairs.push({
        sessionId,
        measurementIdA: good.measurementId,
        measurementIdB: bad.measurementId,
        choice: "a",
      });
    }
    return { measurements, pairs };
  }
  test("선호도 정확도·log loss", () => {
    const { measurements, pairs } = pairData(5);
    const metrics = experimentPairMetrics(measurements, pairs);
    expect(metrics.usablePairs).toBe(5);
    expect(metrics.accuracy).toBe(1);
    expect(metrics.logLoss).not.toBeNull();
    expect(metrics.logLoss ?? 1).toBeLessThan(0.69);
  });
  test("데이터 부족 시 최적화 미실행", () => {
    const { measurements, pairs } = pairData(3);
    const result = optimizeParameters({ measurements, pairs });
    expect(result.ran).toBe(false);
    expect(result.applied).toBe(false);
    expect(result.reason).toContain("선호도 쌍 부족");
  });
  test("충분한 synthetic 데이터에서 최적화 실행, 미적용 고정", () => {
    const { measurements, pairs } = pairData(30);
    const repeat: ExperimentMeasurement[] = [];
    for (const session of ["s-opt-repeat-1", "s-opt-repeat-2"]) {
      for (let i = 0; i < 6; i++) {
        repeat.push(
          measurement(session, "same_environment_repeat", {
            underEyeDiff: 5 + (i % 3) * 0.3,
          }),
        );
      }
    }
    const result = optimizeParameters({
      measurements: [...measurements, ...repeat],
      pairs,
      lambdaNoise: 0.5,
      lambdaReg: 0.01,
    });
    expect(result.ran).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.candidateParams).not.toBeNull();
    expect(result.finalLoss?.total ?? Infinity).toBeLessThanOrEqual(
      (result.initialLoss?.total ?? 0) + 1e-9,
    );
    expect(result.counts.trainPairs + result.counts.heldOutPairs).toBe(30);
    expect(result.heldOutFinal).not.toBeNull();
  });
});

describe("export", () => {
  test("CSV 헤더와 행 수", () => {
    const rows = [measurement("s-csv", "same_environment_repeat")];
    const csv = measurementsToCsv(rows);
    const lines = csv.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("feature.underEyeDiff");
    expect(lines[1]).toContain("same_environment_repeat");
  });
});

describe("release readiness: evaluation 누수·무효 파라미터 (SCORE-10)", () => {
  test("한 세션으로 연결된 쌍은 group split 불가로 최적화를 실행하지 않는다", () => {
    const measurements: ExperimentMeasurement[] = [];
    const pairs: ExperimentPair[] = [];
    for (let i = 0; i < 25; i++) {
      const good = measurement("s-shared", "pairwise_preference", {
        rednessAreaRatio: 0.01, blemishAreaRatio: 0.005,
      });
      const bad = measurement("s-shared", "pairwise_preference", {
        rednessAreaRatio: 0.09, rednessIntensity: 12, blemishAreaRatio: 0.05,
      });
      measurements.push(good, bad);
      pairs.push({
        sessionId: "s-shared",
        measurementIdA: good.measurementId,
        measurementIdB: bad.measurementId,
        choice: "a",
      });
    }
    const repeat: ExperimentMeasurement[] = [];
    for (const session of ["s-leak-repeat-1", "s-leak-repeat-2"]) {
      for (let i = 0; i < 6; i++) {
        repeat.push(measurement(session, "same_environment_repeat", {}));
      }
    }
    const result = optimizeParameters({
      measurements: [...measurements, ...repeat],
      pairs,
    });
    expect(result.ran).toBe(false);
    expect(result.reason).toContain("분리");
  });

  test("최적화 후보 파라미터는 현행 점수 유효 항목만 바꾼다", () => {
    const measurements: ExperimentMeasurement[] = [];
    const pairs: ExperimentPair[] = [];
    for (let i = 0; i < 30; i++) {
      const good = measurement(`s-opt-${i}`, "pairwise_preference", {
        rednessAreaRatio: 0.01, blemishAreaRatio: 0.005,
      });
      const bad = measurement(`s-opt-${i}`, "pairwise_preference", {
        rednessAreaRatio: 0.09, rednessIntensity: 12, blemishAreaRatio: 0.05,
      });
      measurements.push(good, bad);
      pairs.push({
        sessionId: `s-opt-${i}`,
        measurementIdA: good.measurementId,
        measurementIdB: bad.measurementId,
        choice: "a",
      });
    }
    const repeat: ExperimentMeasurement[] = [];
    for (const session of ["s-opt2-repeat-1", "s-opt2-repeat-2"]) {
      for (let i = 0; i < 6; i++) {
        repeat.push(measurement(session, "same_environment_repeat", {
          underEyeDiff: 5 + (i % 3) * 0.3,
        }));
      }
    }
    const result = optimizeParameters({
      measurements: [...measurements, ...repeat],
      pairs,
    });
    expect(result.ran).toBe(true);
    expect(result.counts.trainPairs).toBeGreaterThan(0);
    expect(result.counts.heldOutPairs).toBeGreaterThan(0);
    expect(result.counts.trainPairs + result.counts.heldOutPairs).toBe(30);
    for (const diff of result.paramDiffs) {
      expect(diff.name).not.toContain("componentWeights");
      expect(diff.name).not.toContain("conditionWeights");
      expect(diff.name).not.toContain("fusionParameter");
      expect(diff.name).not.toContain("bonus");
      expect(diff.name).not.toContain("mapping");
      expect(diff.name).not.toContain("coverageThreshold");
    }
  });

  test("CSV 수식 주입 셀은 텍스트로 고정된다", () => {
    const rows = [
      measurement("=2+5", "same_environment_repeat"),
    ];
    const csv = measurementsToCsv(rows);
    expect(csv).toContain("'=2+5");
  });
});
