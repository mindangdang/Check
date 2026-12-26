// Synthetic feature tests (bun test). 실제 이미지 기반 검증이 아니다 —
// image-level validation 절차는 docs/VALIDATION.md 참조.
import { describe, expect, test } from "bun:test";
import {
  FEATURE_KEYS,
  buildFaceScoreResult,
  computeLocalCategories,
  coverageCappedScore,
  rednessPresentationScore,
  computeFinalScore,
  computeHybridScore,
  extractBaseline,
  generalizedMean,
  measuredFromLegacy,
  runSelfTests,
  trainPreferenceModel,
  visualFromLegacy,
  type BaselineSnapshot,
  type HistoryRow,
} from "../server/src/shared/scoring";
import { srgbToLab } from "../client/src/face/extract";

describe("self tests", () => {
  for (const t of runSelfTests()) {
    test(t.name, () => expect(t.pass).toBe(true));
  }
});

describe("CIELAB conversion (sRGB linearization 포함)", () => {
  test("white → L≈100, a≈b≈0", () => {
    const lab = srgbToLab(255, 255, 255);
    expect(lab.L).toBeGreaterThan(99);
    expect(Math.abs(lab.a)).toBeLessThan(0.1);
    expect(Math.abs(lab.b)).toBeLessThan(0.1);
  });
  test("black → L=0", () => {
    expect(srgbToLab(0, 0, 0).L).toBeCloseTo(0, 5);
  });
  test("mid gray 128 → L≈53.6 (linearization 없으면 크게 어긋남)", () => {
    expect(srgbToLab(128, 128, 128).L).toBeCloseTo(53.6, 0);
  });
  test("pure red → a* 양수 큼", () => {
    expect(srgbToLab(255, 0, 0).a).toBeGreaterThan(70);
  });
});

describe("client/server 동일 입력 동일 결과", () => {
  test("같은 순수 함수를 두 번 호출하면 완전히 동일", () => {
    const feats = {
      cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5,
      eyeOpenness: 0.3, redness: 2, skinUniformity: -6, glossDeviation: 0,
      underEyeDiff: 5, eyeContour: 0.3, skinTexture: 0.3,
      symmetryError: 0.035, rednessAreaRatio: 0.02, rednessIntensity: 3, blemishAreaRatio: 0.015,
    };
    const conf: Record<string, number> = {};
    Object.keys(feats).forEach((k) => { conf[k] = 0.9; });
    const history: HistoryRow[] = Array.from({ length: 14 }, (_, i) => ({
      dateKey: `2026-12-${String(23 - i).padStart(2, "0")}`,
      slot: "morning" as const,
      qualityOk: true,
      features: feats,
    }));
    const mk = () =>
      buildFaceScoreResult({
        visual: visualFromLegacy({
          skinUniformity: -4, eyeVitality: 0.29, facialBalance: -0.03,
          contour: 0.6, skinTexture: -0.25,
          localVariation: -2.5, glossOptimal: -2,
        }),
        measured: measuredFromLegacy(feats, conf),
        quality: { capture: 0.95, pose: 0.95, lighting: 0.95, retakeReasons: [] },
        history,
        todayKey: "2026-12-24",
        slot: "morning",
      });
    expect(JSON.stringify(mk())).toBe(JSON.stringify(mk()));
  });

  test("baseline transition 단조 증가", () => {
    const alphas = [4, 5, 7, 10, 14].map((days) => {
      const history: HistoryRow[] = Array.from({ length: days }, (_, i) => ({
        dateKey: `2026-12-${String(23 - i).padStart(2, "0")}`,
        slot: "morning" as const,
        qualityOk: true,
        features: { underEyeDiff: 5 },
      }));
      const base = extractBaseline(history, { todayKey: "2026-12-24", slot: "morning" });
      return computeFinalScore(80, 60, base).alpha;
    });
    for (let i = 1; i < alphas.length; i++) {
      expect(alphas[i] ?? 0).toBeGreaterThanOrEqual(alphas[i - 1] ?? 0);
    }
    expect(alphas[0]).toBe(0);
  });
});

describe("hybrid fusion (neujoh-3.0.0)", () => {
  const fullBaseline: BaselineSnapshot = {
    adaptive: {}, anchor: null, effectiveDays: 14, anchorDays: 0,
    slotSplit: true, reliability: 1, anchorWindow: null,
  };
  test("p 후보 비교: 낮은 항목 민감도 순서", () => {
    const e = [
      { value: 95, weight: 0.25 },
      { value: 90, weight: 0.45 },
      { value: 40, weight: 0.3 },
    ];
    const vals = [0.3, 0.5, 0.7, 1.0].map((p) => generalizedMean(e, p) ?? NaN);
    for (let i = 1; i < vals.length; i++) {
      expect(vals[i] ?? 0).toBeGreaterThan(vals[i - 1] ?? 0);
    }
  });
  test("100점 희소성: 두 영역 최고 + 한 영역 보통이면 97 미만", () => {
    expect(computeHybridScore(100, 100, 100, fullBaseline).score).toBe(100);
    expect(computeHybridScore(100, 100, 80, fullBaseline).score).toBeLessThan(97);
    expect(computeHybridScore(95, 95, 95, fullBaseline).score).toBeLessThan(100);
  });
  test("snapshot 재현: 동일 feature+기준선으로 동일 점수", () => {
    const feats = {
      cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5,
      eyeOpenness: 0.3, redness: 2, skinUniformity: -6, glossDeviation: 0,
      underEyeDiff: 5, eyeContour: 0.3, skinTexture: 0.3,
      symmetryError: 0.035, rednessAreaRatio: 0.02, rednessIntensity: 3, blemishAreaRatio: 0.015,
    };
    const conf: Record<string, number> = {};
    Object.keys(feats).forEach((k) => { conf[k] = 0.9; });
    const history: HistoryRow[] = Array.from({ length: 14 }, (_, i) => ({
      dateKey: `2026-12-${String(23 - i).padStart(2, "0")}`,
      slot: "morning" as const, qualityOk: true, features: feats,
    }));
    const mk = () => buildFaceScoreResult({
      visual: visualFromLegacy({
        skinUniformity: -4, eyeVitality: 0.29, facialBalance: -0.03,
        contour: 0.6, skinTexture: -0.25,
        localVariation: -2.5, glossOptimal: -2,
      }),
      measured: measuredFromLegacy(feats, conf),
      quality: { capture: 0.95, pose: 0.95, lighting: 0.95, retakeReasons: [] },
      history, todayKey: "2026-12-24", slot: "morning",
    });
    const a = mk();
    const b = mk();
    expect(a.score).toBe(b.score);
    expect(a.components).toEqual(b.components);
    expect(a.weights.condition).toBeGreaterThan(0.2);
  });
  test("preference tie 제외 + 미적용", () => {
    const model = trainPreferenceModel([
      { choice: "tie", featuresA: { underEyeDiff: 2 }, featuresB: { underEyeDiff: 9 } },
    ]);
    expect(model.usablePairs).toBe(0);
    expect(model.applied).toBe(false);
  });
});

describe("release readiness: 결측 상한·reliability·NaN (SCORE-01/02/09)", () => {
  const feats = {
    cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5,
    eyeOpenness: 0.3, redness: 2, skinUniformity: -6, glossDeviation: 0,
    underEyeDiff: 5, eyeContour: 0.3, skinTexture: 0.3,
    symmetryError: 0.035, rednessAreaRatio: 0.02, rednessIntensity: 3,
    blemishAreaRatio: 0.015,
  };
  const conf = Object.fromEntries(FEATURE_KEYS.map((k) => [k, 0.9]));
  const meas = measuredFromLegacy(feats, conf);
  const vis = (over: Record<string, number> = {}, rel = 0.9) =>
    visualFromLegacy({
      skinUniformity: -4, eyeVitality: 0.29, facialBalance: -0.03,
      contour: 0.6, skinTexture: -0.25, localVariation: -2.5,
      glossOptimal: -2, ...over,
    }, rel);
  const missing = { value: null, reliability: 0, valid: false, reasons: ["결측"] };

  test("나쁜 contour 결측 시 H가 오르지 않고 coverage 게이트로 null이다", () => {
    // eyeVitality(표정·눈 개방도)를 H에서 제외한 뒤 H는 facialBalance·
    // contour 2개 항목이라 한 항목 결측 시 coverage=0.3/0.65<0.6 게이트에
    // 걸린다. 상한 점수를 만들지 않고 unavailable(null)이 계약이다.
    const full = computeLocalCategories(vis({ contour: 0 }), meas).harmony ?? 0;
    const v = vis({ contour: 0 });
    v.contour = missing;
    const dropped = computeLocalCategories(v, meas);
    expect(dropped.harmonyCoverage).toBeCloseTo(0.3 / 0.65, 9);
    expect(dropped.harmony).toBeNull();
    expect(full).toBeGreaterThanOrEqual(0);
  });

  test("나쁜 텍스처·광택 결측 시 S 상승폭이 상한으로 제한된다", () => {
    const full = computeLocalCategories(
      vis({ skinTexture: -1.4, glossOptimal: -50 }), meas,
    ).skin ?? 0;
    const v = vis();
    v.skinTexture = missing;
    v.glossOptimal = missing;
    const dropped = computeLocalCategories(v, meas);
    expect(dropped.skinSubScores.coverage).toBeCloseTo(0.65, 9);
    expect(dropped.skin ?? 100).toBeLessThanOrEqual(65);
    expect((dropped.skin ?? 100) - full).toBeLessThan(20);
  });

  test("coverage 상한은 낮은 점수를 추가로 깎지 않는다", () => {
    expect(coverageCappedScore(40, 0.65)).toBe(40);
    expect(coverageCappedScore(92, 0.65)).toBe(65);
    expect(coverageCappedScore(92, 1)).toBe(92);
    expect(coverageCappedScore(NaN, 1)).toBe(0);
  });

  test("피부 reliability 가중: 나쁜 붉은기의 저신뢰화가 점수를 크게 올리지 못한다", () => {
    const bad = { ...feats, rednessAreaRatio: 0.12, rednessIntensity: 13 };
    const highRel = computeLocalCategories(vis(), measuredFromLegacy(bad, conf)).skin ?? 0;
    const lowConf = { ...conf, rednessAreaRatio: 0.16, rednessIntensity: 0.16 };
    const lowRel = computeLocalCategories(
      vis(), measuredFromLegacy(bad, lowConf),
    ).skin ?? 0;
    // 가중은 반영되되(차이 존재) 영향 상한으로 상승폭이 제한된다
    expect(lowRel).toBeGreaterThan(highRel);
    expect(lowRel - highRel).toBeLessThan(8);
  });

  test("모든 피부 reliability가 균일하게 낮아도 S는 변하지 않는다", () => {
    const confLow = Object.fromEntries(FEATURE_KEYS.map((k) => [k, 0.5]));
    const a = computeLocalCategories(vis({}, 0.9), meas).skin ?? 0;
    const b = computeLocalCategories(
      vis({}, 0.5), measuredFromLegacy(feats, confLow),
    ).skin ?? 0;
    expect(b).toBeCloseTo(a, 9);
  });

  test("NaN/Infinity reliability·값은 전파되지 않고 결측 처리된다", () => {
    const v = vis();
    v.contour = { value: 0.6, reliability: NaN, valid: true, reasons: [] };
    v.eyeVitality = { value: Infinity, reliability: 0.9, valid: true, reasons: [] };
    const r = computeLocalCategories(v, meas);
    expect(r.harmony).toBeNull();
    const result = buildFaceScoreResult({
      visual: vis(),
      measured: meas,
      quality: { capture: NaN, pose: NaN, lighting: NaN, retakeReasons: [] },
      history: [],
      todayKey: "2026-12-25",
      slot: "morning",
    });
    expect(result.status).toBe("retake");
    expect(Number.isFinite(result.confidence)).toBe(true);
  });

  test("범위 밖 visual 값은 포화되지 않고 결측이다 (client/server parity)", () => {
    const v = vis({ contour: 99 });
    expect(v.contour?.valid).toBe(false);
    const r = computeLocalCategories(v, meas);
    expect(r.harmonyCoverage).toBeCloseTo(0.3 / 0.65, 9);
    expect(r.harmony).toBeNull();
  });

  test("블러셔 모사 면적에서도 붉은기 하위점수가 붕괴하지 않는다 (하한)", () => {
    expect(rednessPresentationScore(0.339, 12)).toBe(25);
    expect(rednessPresentationScore(0, 0)).toBe(98);
  });

  test("visualImpressionScore는 피부 점수가 아니라 legacy visual이다", () => {
    const history: HistoryRow[] = Array.from({ length: 14 }, (_, i) => ({
      dateKey: `2026-12-${String(24 - i).padStart(2, "0")}`,
      slot: "morning",
      qualityOk: true,
      features: feats,
    }));
    const r = buildFaceScoreResult({
      visual: vis(),
      measured: meas,
      quality: { capture: 0.95, pose: 0.95, lighting: 0.95, retakeReasons: [] },
      history,
      todayKey: "2026-12-25",
      slot: "morning",
    });
    expect(r.visualImpressionScore).not.toBeNull();
    expect(r.visualImpressionScore).not.toBeCloseTo(r.localCategories.skin ?? -1, 5);
    expect(r.shapley).not.toBeNull();
  });
});
