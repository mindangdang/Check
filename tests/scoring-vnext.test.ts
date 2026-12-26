import { describe, expect, test } from "bun:test";
import {
  METRIC_REGISTRY, CATEGORY_WEIGHTS, aggregateVNext, calibrateVNext, metricById,
  VNEXT_REFERENCE_SCORE,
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
    // coverage 정책: 총점은 null, 카테고리 점수는 반환
    expect(r.rawScore).toBeNull();
    expect(r.calibratedScore).toBeNull();
    expect(r.categories.face.score).toBeCloseTo(90, 6);
  });
  test("contributions sum to weighted deviation from reference", () => {
    const inputs = Object.fromEntries(METRIC_REGISTRY.map((m) => [m.metricId, { score: 80, reliability: 1 }]));
    const r = aggregateVNext(inputs, { mode: "shadow" });
    expect(r.partial).toBe(false);
    expect(r.rawScore).toBeCloseTo(80, 6);
    const sum = r.evaluations.reduce((s, e) => s + (e.contribution ?? 0), 0);
    const alphaSum = r.evaluations.reduce((s, e) => s + e.alpha, 0);
    expect(alphaSum).toBeCloseTo(1, 9);
    expect(sum).toBeCloseTo(r.rawScore! - VNEXT_REFERENCE_SCORE, 9);
    // calibration scale 분배: sum(final) = calibrated - calibrate(reference)
    const finalSum = r.evaluations.reduce((s, e) => s + (e.finalContribution ?? 0), 0);
    expect(finalSum).toBeCloseTo(r.calibratedScore! - r.calibratedReferenceScore, 9);
    expect(r.calibrationScale).toBeGreaterThan(0);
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
        estimatedSeconds: 60, confidence: "medium", region: "hair", featureRefs: ["facialBalance"], actionability: "high", colorHex: null,
        metricRefs: ["hair_face_harmony"], type: "styling",
      })),
      limitations: [],
    };
    expect(validateContentAnalysis(base)).not.toBeNull();
    const bad = structuredClone(base); (bad.topFixes[0] as any).metricRefs = ["nope"];
    expect(validateContentAnalysis(bad)).toBeNull();
  });
});

describe("Scoring VNext aggregate math / coverage / modes", () => {
  const allInputs = (score: number, reliability = 1) =>
    Object.fromEntries(METRIC_REGISTRY.map((m) => [m.metricId, { score, reliability }]));
  // 결정론적 PRNG (property 테스트 재현 가능)
  const rng = (seed: number) => () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  test("feature_definition source matches eyeVitality geometry basis", () => {
    const def = metricById("feature_definition")!;
    expect(def.requiredFeatures).toEqual(["eyeVitality"]);
    expect(def.source).toBe("geometry");
    const r = aggregateVNext(allInputs(80), { mode: "shadow" });
    const ev = r.evaluations.find((e) => e.metricId === "feature_definition")!;
    expect(ev.status).toBe("experimental");
    expect(explainMetric(ev)).toContain("정량 측정");
  });

  test("production blocks experimental, shadow allows, unavailable always blocked", () => {
    const prod = aggregateVNext(allInputs(80)); // 기본 production
    expect(prod.mode).toBe("production");
    for (const e of prod.evaluations) {
      if (e.status === "available") expect(e.score).toBe(80);
      else { expect(e.score).toBeNull(); expect(e.alpha).toBe(0); expect(e.rawContribution).toBeNull(); }
    }
    // available만으로는 hair/styling/vibe 카테고리가 비어 총점 null
    expect(prod.partial).toBe(true);
    expect(prod.rawScore).toBeNull();
    expect(prod.categories.face.score).toBeCloseTo(80, 6);

    const shadow = aggregateVNext(allInputs(80), { mode: "shadow" });
    expect(shadow.mode).toBe("shadow");
    expect(shadow.rawScore).toBeCloseTo(80, 6);
    const outfit = shadow.evaluations.find((e) => e.metricId === "outfit_accessory_harmony")!;
    expect(outfit.status).toBe("unavailable");
    expect(outfit.score).toBeNull();
    expect(outfit.alpha).toBe(0);
    expect(outfit.finalContribution).toBeNull();
  });

  test("missing category => partial + raw/calibrated null, other category scores kept", () => {
    const inputs = allInputs(75);
    for (const m of METRIC_REGISTRY.filter((m) => m.categoryId === "hair")) delete inputs[m.metricId];
    const r = aggregateVNext(inputs, { mode: "shadow" });
    expect(r.partial).toBe(true);
    expect(r.rawScore).toBeNull();
    expect(r.calibratedScore).toBeNull();
    expect(r.calibrationScale).toBeNull();
    expect(r.categories.hair.score).toBeNull();
    expect(r.categories.hair.coverage).toBe(0);
    expect(r.categories.face.score).toBeCloseTo(75, 6);
    // alpha 합 = 유효 카테고리 W 합 (1 - 0.25)
    expect(r.evaluations.reduce((s, e) => s + e.alpha, 0)).toBeCloseTo(0.75, 9);
    expect(r.evaluations.every((e) => e.finalContribution === null)).toBe(true);
  });

  test("skin only => raw null, skin category score returned", () => {
    const r = aggregateVNext({
      skin_tone_presentation: { score: 90, reliability: 1 },
      skin_texture_presentation: { score: 70, reliability: 1 },
    }, { mode: "shadow" });
    expect(r.partial).toBe(true);
    expect(r.rawScore).toBeNull();
    expect(r.calibratedScore).toBeNull();
    expect(r.categories.skin.score).toBeCloseTo(80, 6);
    expect(r.categories.face.score).toBeNull();
  });

  test("total coverage exactly 0.80 but category coverage < 0.50 => raw null", () => {
    const inputs = allInputs(80);
    delete inputs["hair_silhouette"];
    delete inputs["hair_texture_grooming"]; // hair coverage 0.10/0.25=0.40, 전체 0.80
    const r = aggregateVNext(inputs, { mode: "shadow" });
    expect(r.coverage).toBeCloseTo(0.8, 9);
    expect(r.categories.hair.coverage).toBeCloseTo(0.4, 9);
    expect(r.categories.hair.score).toBeCloseTo(80, 6);
    expect(r.partial).toBe(true);
    expect(r.rawScore).toBeNull();
    expect(r.partialReasons.some((x) => x.includes("hair"))).toBe(true);
  });

  test("calibration denominator zero (raw == reference) keeps finite contributions", () => {
    const r = aggregateVNext(allInputs(VNEXT_REFERENCE_SCORE), { mode: "shadow" });
    expect(r.rawScore).toBeCloseTo(VNEXT_REFERENCE_SCORE, 9);
    expect(r.calibrationScale).toBe(1);
    const finalSum = r.evaluations.reduce((s, e) => s + (e.finalContribution ?? 0), 0);
    expect(finalSum).toBeCloseTo(0, 9);
    expect(r.evaluations.every((e) => e.finalContribution === null || Number.isFinite(e.finalContribution))).toBe(true);
  });

  test("rank/explain maintained on contributions", () => {
    const inputs = allInputs(70);
    inputs["facial_balance"] = { score: 95, reliability: 1 };
    inputs["hair_silhouette"] = { score: 40, reliability: 1 };
    const r = aggregateVNext(inputs, { mode: "shadow" });
    expect(r.strengths[0]).toBe("facial_balance");
    expect(r.improvements[0]).toBe("hair_silhouette");
    expect(explainMetric(r.evaluations.find((e) => e.metricId === "facial_balance")!)).toContain("95점");
  });

  test("property: full shadow inputs => alpha/contribution identities, calibration monotonic", () => {
    const rand = rng(20261226);
    for (let iter = 0; iter < 200; iter++) {
      const inputs = Object.fromEntries(METRIC_REGISTRY.map((m) => [m.metricId, {
        score: rand() * 100, reliability: 0.15 + rand() * 0.85,
      }]));
      const r = aggregateVNext(inputs, { mode: "shadow" });
      expect(r.partial).toBe(false);
      expect(r.evaluations.reduce((s, e) => s + e.alpha, 0)).toBeCloseTo(1, 9);
      expect(r.evaluations.reduce((s, e) => s + e.effectiveWeight, 0)).toBeCloseTo(1, 9);
      const rawSum = r.evaluations.reduce((s, e) => s + (e.rawContribution ?? 0), 0);
      expect(rawSum).toBeCloseTo(r.rawScore! - VNEXT_REFERENCE_SCORE, 8);
      expect(r.evaluations.every((e) => e.contribution === e.rawContribution)).toBe(true);
      const finalSum = r.evaluations.reduce((s, e) => s + (e.finalContribution ?? 0), 0);
      expect(finalSum).toBeCloseTo(r.calibratedScore! - r.calibratedReferenceScore, 8);
      expect(r.calibrationScale!).toBeGreaterThanOrEqual(0);
      // 부호 유지: final과 raw 기여도 부호 동일 (scale >= 0)
      for (const e of r.evaluations) {
        if (e.rawContribution != null && e.finalContribution != null) {
          expect(Math.sign(e.finalContribution)).toBe(Math.sign(e.rawContribution));
        }
      }
      // 카테고리 점수는 구성 Metric 점수 범위 안
      for (const cat of Object.keys(CATEGORY_WEIGHTS)) {
        const scores = r.evaluations.filter((e) => e.categoryId === cat && e.score != null).map((e) => e.score!);
        expect(r.categories[cat as keyof typeof CATEGORY_WEIGHTS].score!).toBeGreaterThanOrEqual(Math.min(...scores) - 1e-9);
        expect(r.categories[cat as keyof typeof CATEGORY_WEIGHTS].score!).toBeLessThanOrEqual(Math.max(...scores) + 1e-9);
      }
    }
    // calibration 단조 (랜덤 정렬 입력)
    const xs = Array.from({ length: 200 }, () => rand() * 100).sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i++) {
      expect(calibrateVNext(xs[i]!)).toBeGreaterThanOrEqual(calibrateVNext(xs[i - 1]!));
    }
  });

  test("property: random subsets => partial implies raw/calibrated null", () => {
    const rand = rng(42);
    for (let iter = 0; iter < 200; iter++) {
      const inputs: Record<string, { score: number; reliability: number }> = {};
      for (const m of METRIC_REGISTRY) {
        if (rand() < 0.6) inputs[m.metricId] = { score: rand() * 100, reliability: rand() };
      }
      const mode = rand() < 0.5 ? "production" : "shadow";
      const r = aggregateVNext(inputs, { mode });
      if (r.partial) {
        expect(r.rawScore).toBeNull();
        expect(r.calibratedScore).toBeNull();
        expect(r.evaluations.every((e) => e.finalContribution === null)).toBe(true);
      } else {
        expect(r.coverage).toBeGreaterThanOrEqual(0.8 - 1e-9);
        expect(r.evaluations.reduce((s, e) => s + e.alpha, 0)).toBeCloseTo(1, 9);
        expect(r.evaluations.reduce((s, e) => s + (e.rawContribution ?? 0), 0))
          .toBeCloseTo(r.rawScore! - VNEXT_REFERENCE_SCORE, 8);
      }
      // alpha 합은 항상 유효 카테고리 W 합과 일치
      const validW = (Object.keys(CATEGORY_WEIGHTS) as (keyof typeof CATEGORY_WEIGHTS)[])
        .filter((c) => r.categories[c].score != null)
        .reduce((s, c) => s + CATEGORY_WEIGHTS[c], 0);
      expect(r.evaluations.reduce((s, e) => s + e.alpha, 0)).toBeCloseTo(validW, 9);
      // unavailable/experimental(production)은 어떤 랜덤 입력에서도 점수 없음
      for (const e of r.evaluations) {
        if (e.status === "unavailable" || (mode === "production" && e.status === "experimental")) {
          expect(e.score).toBeNull();
          expect(e.alpha).toBe(0);
        }
      }
    }
  });
});
