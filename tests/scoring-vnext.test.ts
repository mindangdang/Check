import { describe, expect, test } from "bun:test";
import {
  METRIC_REGISTRY, CATEGORY_WEIGHTS, metricById,
} from "../server/src/shared/scoringVNext";
import { validateContentAnalysis, LEGACY_CONTENT_SCHEMA_VERSION } from "../server/src/shared/viral";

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
  test("unified VLM schema accepts metricRefs, rejects unknown metric", () => {
    const base = {
      schemaVersion: LEGACY_CONTENT_SCHEMA_VERSION, status: "success", topFixesStatus: "complete", facialInsights: [],
      currentStyle: { styleIds: ["fresh"], evidence: [] }, tags: [],
      styleRecommendations: [], potentialUnlocks: [],
      cameraAnalysis: { verdict: "no_major_issue", observations: [], recommendations: [], limitations: [] },
      topFixes: Array.from({ length: 3 }, (_, i) => ({
        title: "t" + i, observation: "o", steps: ["a" + i, "b"], expectedVisualEffect: "e",
        estimatedSeconds: 60, confidence: "medium", region: "hair", featureRefs: ["facialBalance"], actionability: "high", colorHex: null,
        metricRefs: ["hair_face_harmony"], type: "styling",
      })),
      limitations: [],
    };
    expect(validateContentAnalysis(base)).not.toBeNull();
    const bad = structuredClone(base); (bad.topFixes[0] as any).metricRefs = ["nope"];
    expect(validateContentAnalysis(bad)).toBeNull();
  });
  test("feature_definition retains its historical metadata", () => {
    const def = metricById("feature_definition")!;
    expect(def.requiredFeatures).toEqual(["embedding"]);
    expect(def.source).toBe("learned_head");
  });

});
