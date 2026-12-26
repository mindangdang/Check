import { describe, expect, test } from "bun:test";
import {
  METRIC_REGISTRY, CATEGORY_WEIGHTS, aggregateVNext, calibrateVNext,
  semanticFeature, canonicalPoint, distributionStats, explainMetric,
} from "../server/src/shared/scoringVNext";
import { validateContentAnalysis, CONTENT_SCHEMA_VERSION } from "../server/src/shared/viral";

describe("Scoring VNext registry", () => {
  test("5 categories, 15 metrics, weights sum to 1", () => {
    expect(new Set(METRIC_REGISTRY.map((m) => m.categoryId)).size).toBe(5);
    expect(METRIC_REGISTRY.length).toBe(15);
    expect(METRIC_REGISTRY.reduce((s, m) => s + m.weight, 0)).toBeCloseTo(1, 6);
    expect(Object.values(CATEGORY_WEIGHTS).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    for (const [cat, w] of Object.entries(CATEGORY_WEIGHTS)) {
      expect(METRIC_REGISTRY.filter((m) => m.categoryId === cat).reduce((s, m) => s + m.weight, 0)).toBeCloseTo(w, 6);
    }
  });
  test("unavailable metric never gets a fabricated score; missing not replaced", () => {
    const r = aggregateVNext({ facial_balance: { score: 90, reliability: 1 }, outfit_accessory_harmony: { score: 100, reliability: 1 } });
    expect(r.evaluations.find((e) => e.metricId === "outfit_accessory_harmony")!.score).toBeNull();
    expect(r.evaluations.find((e) => e.metricId === "hair_silhouette")!.score).toBeNull();
    expect(r.partial).toBe(true);
    expect(r.rawScore).toBeCloseTo(90, 6);
  });
  test("contributions sum to weighted deviation from reference", () => {
    const inputs = Object.fromEntries(METRIC_REGISTRY.map((m) => [m.metricId, { score: 80, reliability: 1 }]));
    const r = aggregateVNext(inputs);
    const sum = r.evaluations.reduce((s, e) => s + (e.contribution ?? 0), 0);
    const wSum = r.evaluations.reduce((s, e) => s + e.effectiveWeight, 0);
    expect(sum).toBeCloseTo(wSum * (80 - 70), 4);
    expect(explainMetric(r.evaluations[0]!)).toContain("신뢰도");
  });
  test("calibration monotonic and spreads 60-80 band", () => {
    let prev = -1;
    for (let x = 0; x <= 100; x += 5) { const y = calibrateVNext(x); expect(y).toBeGreaterThan(prev); prev = y; }
    expect(calibrateVNext(90) - calibrateVNext(60)).toBeGreaterThan(30);
  });
  test("semantic feature and canonical point (roll invariance)", () => {
    expect(semanticFeature([1, 0], [1, 0], [0, 1])).toBeCloseTo(1, 6);
    expect(semanticFeature([1], [1, 0], [0, 1])).toBeNull();
    const a = canonicalPoint({ x: 1, y: 0 }, { x: 0, y: 0 }, 0, 1)!;
    const th = (20 * Math.PI) / 180;
    const b = canonicalPoint({ x: Math.cos(th), y: Math.sin(th) }, { x: 0, y: 0 }, 20, 1)!;
    expect(b.x).toBeCloseTo(a.x, 6); expect(b.y).toBeCloseTo(a.y, 6);
  });
  test("distribution stats", () => {
    const d = distributionStats([60, 70, 80, 90])!;
    expect(d.share60to80).toBe(0.75); expect(d.median).toBe(80);
  });
  test("unified VLM schema accepts metricRefs, rejects unknown metric", () => {
    const base = {
      schemaVersion: CONTENT_SCHEMA_VERSION, status: "success",
      currentStyle: { styleIds: ["fresh"], evidence: [] }, tags: [],
      styleRecommendations: [], potentialUnlocks: [],
      cameraAnalysis: { verdict: "no_major_issue", observations: [], recommendations: [], limitations: [] },
      topFixes: Array.from({ length: 3 }, () => ({
        title: "t", observation: "o", steps: ["a", "b"], expectedVisualEffect: "e",
        estimatedSeconds: 60, expectedScoreGain: { min: 1, max: 2 }, confidence: "medium",
        metricRefs: ["hair_face_harmony"], type: "styling",
      })),
      totalExpectedScoreGain: { min: 2, max: 4 }, limitations: [],
    };
    expect(validateContentAnalysis(base)).not.toBeNull();
    const bad = structuredClone(base); (bad.topFixes[0] as any).metricRefs = ["nope"];
    expect(validateContentAnalysis(bad)).toBeNull();
  });
});
