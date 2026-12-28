// Neujoh Scoring V3 (neujoh-4.0.0) synthetic tests.
// 실제 사진·Vision 모델 기반 검증이 아니다 — 피부 국소 지표, rubric
// 변환, 결합 규칙, 비동기 상태 머신의 로직 자체를 검증한다.
import { describe, expect, test } from "bun:test";
import {
  analyzeSkinSamples,
  type SkinSample,
} from "../server/src/shared/skin";
import {
  FEATURE_KEYS,
  CONFIG,
  blemishPresentationScore,
  buildFaceScoreResult,
  computeLocalCategories,
  computeNeujohScore,
  measuredFromLegacy,
  rednessPresentationScore,
  visualFromLegacy,
} from "../server/src/shared/scoring";
import { classifyModelFailure } from "../client/src/face/modelCore";

/** 균일한 피부 격자 + 선택적 국소 붉은 패치 */
function skinGrid(opts: {
  baseA?: number;
  redPatch?: { x0: number; x1: number; y0: number; y1: number; da: number };
  blemishPatch?: { x0: number; x1: number; y0: number; y1: number };
}): SkinSample[] {
  const samples: SkinSample[] = [];
  for (let y = 0; y < 1; y += 0.02) {
    for (let x = -0.5; x < 0.5; x += 0.02) {
      let L = 65;
      let a = opts.baseA ?? 12;
      const b = 18;
      const rp = opts.redPatch;
      if (rp && x >= rp.x0 && x < rp.x1 && y >= rp.y0 && y < rp.y1) {
        a += rp.da;
      }
      const bp = opts.blemishPatch;
      if (bp && x >= bp.x0 && x < bp.x1 && y >= bp.y0 && y < bp.y1) {
        L -= 14;
        a += 8;
      }
      samples.push({
        x,
        y,
        L,
        a,
        b,
        region: x < 0 ? "leftCheek" : "rightCheek",
      });
    }
  }
  return samples;
}

describe("국소 붉은기·잡티 검출 (96점 문제 회귀)", () => {
  test("균일한 피부는 붉은기 면적이 거의 0", () => {
    const m = analyzeSkinSamples(skinGrid({}));
    expect(m).not.toBeNull();
    expect(m?.rednessAreaRatio ?? 1).toBeLessThan(0.01);
    expect(m?.blemishAreaRatio ?? 1).toBeLessThan(0.01);
  });

  test("국소 붉은 패치는 전역 평균에 희석되지 않고 면적 비율로 잡힌다", () => {
    const m = analyzeSkinSamples(
      skinGrid({ redPatch: { x0: 0.05, x1: 0.35, y0: 0.3, y1: 0.6, da: 10 } }),
    );
    expect(m).not.toBeNull();
    // 패치 면적 비율 ≈ 0.3*0.3 = 0.09
    expect(m?.rednessAreaRatio ?? 0).toBeGreaterThan(0.05);
    expect(m?.rednessIntensityP95 ?? 0).toBeGreaterThan(6);
    const right = m?.perRegion.find((r) => r.region === "rightCheek");
    const left = m?.perRegion.find((r) => r.region === "leftCheek");
    expect(right?.rednessAreaRatio ?? 0).toBeGreaterThan(
      left?.rednessAreaRatio ?? 0,
    );
  });

  test("전역 톤 이동(화이트밸런스)은 국소 잔차를 만들지 않는다", () => {
    const m = analyzeSkinSamples(skinGrid({ baseA: 22 }));
    expect(m?.rednessAreaRatio ?? 1).toBeLessThan(0.01);
  });

  test("국소 잡티 패치는 연결 요소로 잡힌다", () => {
    const m = analyzeSkinSamples(
      skinGrid({ blemishPatch: { x0: -0.3, x1: -0.1, y0: 0.4, y1: 0.6 } }),
    );
    expect(m?.blemishAreaRatio ?? 0).toBeGreaterThan(0.02);
    expect(m?.largestBlemishComponentRatio ?? 0).toBeGreaterThan(0.01);
  });

  test("샘플 부족이면 null (100점 처리 금지)", () => {
    expect(analyzeSkinSamples(skinGrid({}).slice(0, 40))).toBeNull();
  });

  test("붉은기·잡티 하위점수는 면적이 클수록 단조 감소, 상한 98", () => {
    expect(rednessPresentationScore(0, 0)).toBe(98);
    expect(rednessPresentationScore(0.05, 8)).toBeLessThan(
      rednessPresentationScore(0.02, 5) ?? 0,
    );
    expect(rednessPresentationScore(0.15, 14)).toBeLessThan(45);
    expect(blemishPresentationScore(0)).toBe(98);
    expect(blemishPresentationScore(0.08)).toBeLessThan(45);
    expect(rednessPresentationScore(null, null)).toBeNull();
    expect(blemishPresentationScore(null)).toBeNull();
  });
});

const baseFeatures = {
  cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5,
  eyeOpenness: 0.3, redness: 2, skinUniformity: -6, glossDeviation: 0,
  underEyeDiff: 5, eyeContour: 0.3, skinTexture: 0.3,
  symmetryError: 0.035, rednessAreaRatio: 0.02, rednessIntensity: 3,
  blemishAreaRatio: 0.015,
};
const baseVisual = {
  skinUniformity: -4, eyeVitality: 0.29, facialBalance: -0.03,
  contour: 0.6, skinTexture: -0.25, localVariation: -2.5, glossOptimal: -2,
};
const conf = Object.fromEntries(FEATURE_KEYS.map((k) => [k, 0.9]));

function localResult(features: typeof baseFeatures, history: never[] = []) {
  return buildFaceScoreResult({
    visual: visualFromLegacy(baseVisual),
    measured: measuredFromLegacy(features, conf),
    quality: { capture: 0.95, pose: 0.95, lighting: 0.95, retakeReasons: [] },
    history,
    todayKey: "2026-12-25",
    slot: "morning",
  });
}

describe("V3 점수 의미", () => {
  test("표정 지표가 registry·시각 지표에서 제거됐다", () => {
    expect(FEATURE_KEYS).not.toContain("expressionDeviation" as never);
    expect(Object.keys(CONFIG.visual)).not.toContain("expression");
  });

  test("첫날(기준선 없음)에도 기본 점수가 나오고 컨디션은 분리된다", () => {
    const r = localResult(baseFeatures);
    expect(r.score).not.toBeNull();
    expect(r.scoreKind).toBe("basic");
    expect(r.dailyConditionScore).toBeNull();
    expect(r.localCategories.harmony).not.toBeNull();
    expect(r.localCategories.skin).not.toBeNull();
  });

  test("국소 붉은기·잡티가 크면 전역 균일도가 높아도 종합 피부 점수가 내려간다", () => {
    const clean = localResult(baseFeatures);
    const red = localResult({
      ...baseFeatures,
      rednessAreaRatio: 0.12,
      rednessIntensity: 13,
      blemishAreaRatio: 0.06,
    });
    // 전역 균일도(U)는 그대로, 종합 S와 기본 점수는 하락
    expect(red.skinSubScores.uniformity).toBe(clean.skinSubScores.uniformity);
    expect(red.skinSubScores.redness ?? 100).toBeLessThan(50);
    expect(red.localCategories.skin ?? 100).toBeLessThan(
      (clean.localCategories.skin ?? 0) - 15,
    );
    expect(red.score ?? 100).toBeLessThan(clean.score ?? 0);
  });

  test("피부 하위 지표가 없으면 S를 만들지 않는다 (100점 금지)", () => {
    const { skin, skinSubScores } = computeLocalCategories(
      visualFromLegacy({}),
      measuredFromLegacy({}, {}),
    );
    expect(skin).toBeNull();
    expect(skinSubScores.redness).toBeNull();
  });

  test("최종 점수는 가중 산술평균, 핵심 항목 누락 시 null", () => {
    const full = {
      harmony: 80, skin: 60, hairFraming: 90, colorStyling: 70, vibe: 95,
    };
    // 가중 산술평균 81.25 → 반올림 81 (identity calibration)
    expect(computeNeujohScore(full, "arithmetic")).toBe(81);
    const generalized = computeNeujohScore(full, "generalized");
    expect(generalized).not.toBeNull();
    expect(generalized ?? 100).toBeLessThanOrEqual(
      computeNeujohScore(full) ?? 0,
    );
    // 편차가 큰 경우 generalized mean이 더 눌린다 (ablation 비교용)
    const spread = { harmony: 95, skin: 30, hairFraming: 95, colorStyling: 95, vibe: 95 };
    expect(computeNeujohScore(spread, "generalized") ?? 100).toBeLessThan(
      computeNeujohScore(spread, "arithmetic") ?? 0,
    );
    expect(computeNeujohScore({ ...full, vibe: null })).toBeNull();
    expect(computeNeujohScore({ ...full, hairFraming: null })).toBeNull();
  });

  test("피부가 완벽하지 않아도 스타일링이 뛰어나면 높은 점수 가능", () => {
    const score = computeNeujohScore({
      harmony: 88, skin: 55, hairFraming: 95, colorStyling: 92, vibe: 96,
    });
    expect(score ?? 0).toBeGreaterThanOrEqual(85);
  });
});

describe("모델 실패 분류 (policy 단정 금지)", () => {
  const base = {
    stage: "graph" as const,
    message: "Load failed",
    timedOut: false,
    cspViolationObserved: false,
    wasmSupported: true,
  };
  test('"Load failed"만으로 policy로 분류하지 않는다', () => {
    expect(classifyModelFailure(base)).not.toBe("policy");
  });
  test("무관한 CSP directive(img-src)는 정책 근거가 아니다", () => {
    expect(
      classifyModelFailure({
        ...base,
        cspViolationObserved: true,
        cspDirectives: ["img-src"],
      }),
    ).not.toBe("policy");
  });
  test("관련 CSP directive(connect-src)는 policy", () => {
    expect(
      classifyModelFailure({
        ...base,
        cspViolationObserved: true,
        cspDirectives: ["connect-src"],
      }),
    ).toBe("policy");
  });
});

describe("release readiness: 피부 샘플 검증", () => {
  test("NaN 피부 샘플은 제외되고 결과에 전파되지 않는다", () => {
    const samples = skinGrid({});
    samples.push({ x: NaN, y: 0, L: NaN, a: Infinity, b: 0, region: "x" });
    const m = analyzeSkinSamples(samples);
    expect(m).not.toBeNull();
    expect(Number.isFinite(m?.rednessAreaRatio)).toBe(true);
    expect(Number.isFinite(m?.rednessIntensityP95)).toBe(true);
  });
});
