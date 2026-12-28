import { describe, expect, test } from "bun:test";
import {
  computeVlmScore,
  estimateCostUsd,
  normalizeRubricLevel,
} from "../server/src/shared/vlmEngine";
import {
  monthlyCostExceeded,
  recordVisionUsage,
  visionConfigFromEnv,
} from "../standalone/vision";

const full = {
  assessable: true,
  scores: { harmony: 8, skin: 6, styling: 7, vibe: 9 },
};

describe("vlm engine scoring", () => {
  test("weighted score H25 S15 T30 V30", () => {
    const ev = full;
    const r = computeVlmScore(ev);
    // 80*.25 + 60*.15 + 70*.30 + 90*.30 = 20+9+21+27 = 77
    expect(r.score).toBe(77);
    expect(r.complete).toBe(true);
    expect(r.partialScore).toBeNull();
  });

  test("partial evaluation is distinguished, never filled", () => {
    const ev = { ...full, scores: { harmony: 8, skin: null, styling: null, vibe: 6 } };
    const r = computeVlmScore(ev);
    expect(r.score).toBeNull();
    expect(r.complete).toBe(false);
    expect(r.partialScore).toBe(69.1); // (80*.25+60*.30)/.55
    expect(r.categoryScores.skin).toBeNull();
  });

  test("out-of-range rubric levels become unavailable", () => {
    expect(normalizeRubricLevel(11)).toBeNull();
    expect(normalizeRubricLevel(-1)).toBeNull();
    expect(normalizeRubricLevel("7")).toBeNull();
    expect(normalizeRubricLevel(5)).toBe(5);
  });

  test("not assessable returns no score", () => {
    const ev = { assessable: false, scores: full.scores };
    expect(ev.assessable).toBe(false);
    expect(computeVlmScore(ev).score).toBeNull();
  });

});

describe("cost", () => {
  test("cost estimate from known price table", () => {
    expect(
      estimateCostUsd("gpt-6-luna", { inputTokens: 2000, outputTokens: 500 }),
    ).toBeCloseTo(0.00045, 10);
    expect(estimateCostUsd("unknown-model", { inputTokens: 1, outputTokens: 1 })).toBeNull();
  });

  test("Luna monthly cap enforced", () => {
    const cfg = visionConfigFromEnv({
      VISION_MONTHLY_COST_LIMIT_USD: "0.0001",
    });
    recordVisionUsage(cfg, { inputTokens: 100000, outputTokens: 100000 });
    expect(monthlyCostExceeded(cfg)).toBe(true);
  });
});
