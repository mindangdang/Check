// 촬영 게이트·적응형 reliability·가이드 상태 synthetic 테스트.
// 실제 이미지 반복 측정 검증이 아니다 — 실측 절차는 docs/CAPTURE.md 참조.
import { describe, expect, test } from "bun:test";
import {
  CAPTURE_CONFIG,
  GuideStabilizer,
  baselineEligibleFeatures,
  captureReliabilityFactor,
  classifyGuideFrame,
  evaluateCaptureGate,
  lightingQualityOf,
  measurementReliabilityOf,
  rangeDecay,
  smoothstepDecay,
  type CaptureConditions,
} from "../server/src/shared/capture";
import {
  FEATURE_KEYS,
  buildFaceScoreResult,
  extractBaseline,
  measuredFromLegacy,
  visualFromLegacy,
  type HistoryRow,
} from "../server/src/shared/scoring";

const base: CaptureConditions = {
  faceCount: 1,
  rollDeg: 0,
  yawDeg: 0,
  pitchDeg: 0,
  faceWidthRatio: 0.58,
  faceWidthPx: 420,
  clipped: false,
  meanFaceL: 58,
  overFrac: 0.02,
  shadowDiff: 4,
  blurRatio: 0.04,
  occlusion: 0.15,
  earMean: 0.3,
  mouthOpen: 0.1,
  hasColorRoi: true,
};
const cond = (over: Partial<CaptureConditions>): CaptureConditions => ({
  ...base,
  ...over,
});

describe("hard gate: 허용 범위 안은 차단하지 않는다", () => {
  test("roll grid 0/±5/±10/±15/±20 허용, ±25 차단", () => {
    for (const deg of [0, 5, -5, 10, -10, 15, -15, 20, -20]) {
      expect(evaluateCaptureGate(cond({ rollDeg: deg })).captureAllowed).toBe(true);
    }
    expect(evaluateCaptureGate(cond({ rollDeg: 25 })).captureAllowed).toBe(false);
  });
  test("yaw/pitch grid ±10/±15/±20 허용, ±25 차단", () => {
    for (const deg of [10, -10, 15, -15, 20, -20]) {
      expect(evaluateCaptureGate(cond({ yawDeg: deg })).captureAllowed).toBe(true);
      expect(evaluateCaptureGate(cond({ pitchDeg: deg })).captureAllowed).toBe(true);
    }
    expect(evaluateCaptureGate(cond({ yawDeg: 25 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ pitchDeg: -25 })).captureAllowed).toBe(false);
  });
  test("얼굴 너비 35/45/55/65/80% 허용, 30/85% 차단", () => {
    for (const r of [0.35, 0.45, 0.55, 0.65, 0.8]) {
      expect(
        evaluateCaptureGate(cond({ faceWidthRatio: r, faceWidthPx: 420 }))
          .captureAllowed,
      ).toBe(true);
    }
    expect(evaluateCaptureGate(cond({ faceWidthRatio: 0.3 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ faceWidthRatio: 0.85 })).captureAllowed).toBe(false);
  });
  test("일반 실내 조명·그림자·자연스러운 미소는 차단 사유가 아니다", () => {
    // 그림자 차이 20 (구 게이트 15 초과), 어두운 실내 L=32, 미소 mouthOpen 0.35
    expect(
      evaluateCaptureGate(cond({ shadowDiff: 20, meanFaceL: 32, mouthOpen: 0.35 }))
        .captureAllowed,
    ).toBe(true);
  });
  test("hard gate: 무얼굴/다중얼굴/잘림/극단 노출/심각 블러/가림/해상도", () => {
    expect(evaluateCaptureGate(cond({ faceCount: 0 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ faceCount: 2 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ clipped: true })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ meanFaceL: 10 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ overFrac: 0.6 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ blurRatio: 0.003 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ occlusion: 0.85 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ faceWidthPx: 80 })).captureAllowed).toBe(false);
    expect(evaluateCaptureGate(cond({ earMean: 0.05 })).captureAllowed).toBe(false);
  });
  test("권장 영역은 안내일 뿐: 권장 밖이어도 허용 + inPreferredZone 분리", () => {
    const g = evaluateCaptureGate(cond({ yawDeg: 15, faceWidthRatio: 0.4 }));
    expect(g.captureAllowed).toBe(true);
    expect(g.inPreferredZone).toBe(false);
    expect(evaluateCaptureGate(base).inPreferredZone).toBe(true);
  });
});

describe("soft gate: 연속 reliability 감쇠", () => {
  test("smoothstepDecay: 권장 안 1, 경계 floor, 단조 감소", () => {
    expect(smoothstepDecay(5, 10, 20)).toBe(1);
    expect(smoothstepDecay(10, 10, 20)).toBe(1);
    expect(smoothstepDecay(20, 10, 20)).toBe(0);
    expect(smoothstepDecay(20, 10, 20, 0.3)).toBeCloseTo(0.3);
    const vals = [10, 12, 15, 18, 20].map((d) => smoothstepDecay(d, 10, 20));
    for (let i = 1; i < vals.length; i++) {
      expect(vals[i] ?? 0).toBeLessThan(vals[i - 1] ?? 0);
    }
  });
  test("rangeDecay: 권장 구간 1, 허용 경계 floor", () => {
    expect(rangeDecay(0.55, 0.45, 0.7, 0.35, 0.8)).toBe(1);
    expect(rangeDecay(0.35, 0.45, 0.7, 0.35, 0.8, 0.35)).toBeCloseTo(0.35);
    expect(rangeDecay(0.8, 0.45, 0.7, 0.35, 0.8, 0.25)).toBeCloseTo(0.25);
  });
  test("measurementReliability는 조건 악화에 따라 연속 감소, 0으로 떨어지지 않음", () => {
    const good = measurementReliabilityOf(base);
    const yaw15 = measurementReliabilityOf(cond({ yawDeg: 15 }));
    const extreme = measurementReliabilityOf(
      cond({ yawDeg: 20, pitchDeg: 20, rollDeg: 20, faceWidthRatio: 0.35, shadowDiff: 25 }),
    );
    expect(good).toBeGreaterThan(0.85);
    expect(yaw15).toBeLessThan(good);
    expect(extreme).toBeLessThan(yaw15);
    expect(extreme).toBeGreaterThan(0.3);
  });
});

describe("feature별 adaptive reliability", () => {
  test("권장 영역 안에서는 모든 feature factor = 1 (정상 촬영 불변)", () => {
    for (const key of FEATURE_KEYS) {
      expect(captureReliabilityFactor(key, base)).toBe(1);
    }
  });
  test("yaw 15°: 대칭성·윤곽이 색상 feature보다 더 감쇠", () => {
    const c = cond({ yawDeg: 15 });
    expect(captureReliabilityFactor("symmetryError", c)).toBeLessThan(
      captureReliabilityFactor("redness", c),
    );
    expect(captureReliabilityFactor("symmetryError", c)).toBeGreaterThan(0.4);
    expect(captureReliabilityFactor("symmetryError", c)).toBeLessThan(0.85);
  });
  test("pitch 15°: 하안면 비율 feature가 더 감쇠", () => {
    const c = cond({ pitchDeg: 15 });
    expect(captureReliabilityFactor("lowerFaceWidth", c)).toBeLessThan(
      captureReliabilityFactor("skinUniformity", c),
    );
  });
  test("roll 15°: 정규화 보정 후 잔여 감쇠만 (yaw보다 약함)", () => {
    const roll = captureReliabilityFactor("symmetryError", cond({ rollDeg: 15 }));
    const yaw = captureReliabilityFactor("symmetryError", cond({ yawDeg: 15 }));
    expect(roll).toBeGreaterThan(yaw);
    expect(roll).toBeGreaterThan(0.8);
  });
  test("얼굴 작음(35%): 피부 텍스처가 기하보다 더 감쇠, 그래도 0 아님", () => {
    const c = cond({ faceWidthRatio: 0.35, faceWidthPx: 200 });
    const texture = captureReliabilityFactor("skinTexture", c);
    expect(texture).toBeLessThan(captureReliabilityFactor("cheekWidthRatio", c));
    expect(texture).toBeGreaterThan(0.2);
  });
  test("허용 경계에서도 핵심 feature가 coverage 하한(0.15) 위에 남는다", () => {
    // 단일 조건 극단: yaw 20°만으로 전체 재촬영이 되지 않아야 한다
    const c = cond({ yawDeg: 20 });
    for (const key of ["cheekWidthRatio", "eyeOpenness", "redness", "skinTexture"]) {
      expect(captureReliabilityFactor(key, c)).toBeGreaterThan(0.15);
    }
  });
});

describe("가이드 상태 분류: 안내 하나만", () => {
  test("searching / ready / adjust 메시지", () => {
    expect(classifyGuideFrame(null).state).toBe("searching");
    expect(classifyGuideFrame(cond({ faceCount: 0 })).message).toContain("얼굴을 화면 안에");
    const ready = classifyGuideFrame(cond({ yawDeg: 15 }));
    expect(ready.state).toBe("ready");
    expect(ready.captureAllowed).toBe(true);
    expect(classifyGuideFrame(cond({ faceWidthRatio: 0.3 })).message).toContain("가까이");
    expect(classifyGuideFrame(cond({ clipped: true })).message).toContain("얼굴 전체");
    expect(classifyGuideFrame(cond({ meanFaceL: 10 })).message).toContain("밝은 곳");
  });
  test("복수 문제 시 가장 중요한 안내 하나 (잘림 > 크기)", () => {
    const f = classifyGuideFrame(cond({ clipped: true, faceWidthRatio: 0.3 }));
    expect(f.message).toContain("얼굴 전체");
  });
});

describe("가이드 안정화: hysteresis + grace + 자동 촬영", () => {
  test("ready 진입 즉시, 순간 실패는 grace 동안 ready 유지", () => {
    const st = new GuideStabilizer();
    expect(st.push(base, 0).state).toBe("ready");
    // 100ms 뒤 얼굴 소실 → grace(350ms) 안이라 ready 유지
    expect(st.push(cond({ faceCount: 0 }), 100).state).toBe("ready");
    expect(st.push(cond({ faceCount: 0 }), 300).state).toBe("ready");
    // grace 초과 → searching
    expect(st.push(cond({ faceCount: 0 }), 500).state).toBe("searching");
  });
  test("자동 촬영: ready 400ms 안정 유지 후에만 due", () => {
    const st = new GuideStabilizer();
    st.push(base, 1000);
    expect(st.autoCaptureDue(1200)).toBe(false);
    st.push(base, 1350);
    expect(st.autoCaptureDue(1399)).toBe(false);
    expect(st.autoCaptureDue(1400)).toBe(true);
  });
  test("경계 떨림: yaw 19↔21 반복에도 ready가 깜빡이지 않음", () => {
    const st = new GuideStabilizer();
    let t = 0;
    const states: string[] = [];
    for (let i = 0; i < 12; i++) {
      states.push(st.push(cond({ yawDeg: i % 2 === 0 ? 19 : 21 }), t).state);
      t += 80;
    }
    // EMA + grace로 ready 유지 (최대 1회 전환 허용)
    const transitions = states.filter((v, i) => i > 0 && v !== states[i - 1]).length;
    expect(transitions).toBeLessThanOrEqual(1);
    expect(states[0]).toBe("ready");
  });
});

describe("기준선 반영 분리", () => {
  test("baselineEligibleFeatures: 저신뢰 feature만 제외", () => {
    const measured: Record<string, { value: number; reliability: number; valid: boolean }> = {};
    for (const k of FEATURE_KEYS) {
      measured[k] = { value: 1, reliability: 0.9, valid: true };
    }
    const sym = measured["symmetryError"];
    if (sym) sym.reliability = 0.3;
    const { eligible, excluded } = baselineEligibleFeatures(measured, FEATURE_KEYS);
    expect(excluded).toContain("symmetryError");
    expect(eligible.length).toBe(FEATURE_KEYS.length - 1);
  });
  test("extractBaseline: reliability 낮은 날의 값은 feature 통계에서 제외", () => {
    const feats = {
      cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5,
      eyeOpenness: 0.3, redness: 2, skinUniformity: -6, glossDeviation: 0,
      underEyeDiff: 5, eyeContour: 0.3, skinTexture: 0.3,
      symmetryError: 0.035, rednessAreaRatio: 0.02, rednessIntensity: 3, blemishAreaRatio: 0.015,
    };
    const mkRow = (dateKey: string, symValue: number, symRel: number): HistoryRow => {
      const rel: Record<string, number> = {};
      for (const k of FEATURE_KEYS) rel[k] = 0.9;
      rel["symmetryError"] = symRel;
      return {
        dateKey,
        slot: "morning",
        qualityOk: true,
        features: { ...feats, symmetryError: symValue },
        featureReliability: rel,
      };
    };
    const history: HistoryRow[] = [
      mkRow("2026-12-23", 0.035, 0.9),
      mkRow("2026-12-22", 0.036, 0.9),
      mkRow("2026-12-21", 0.034, 0.9),
      mkRow("2026-12-20", 0.09, 0.25), // yaw 큰 날: 대칭 오차 오염
      mkRow("2026-12-19", 0.095, 0.2),
    ];
    const baseline = extractBaseline(history, {
      todayKey: "2026-12-24",
      slot: "morning",
    });
    // 오염된 2일은 symmetryError 통계에서 제외 (n=3), 다른 feature는 n=5
    expect(baseline.adaptive["symmetryError"]?.n).toBe(3);
    expect(baseline.adaptive["symmetryError"]?.median).toBeCloseTo(0.035, 3);
    expect(baseline.adaptive["underEyeDiff"]?.n).toBe(5);
    expect(baseline.effectiveDays).toBe(5);
  });
});

describe("점수 안정성 (synthetic): 조건 변화가 점수를 과도하게 바꾸지 않음", () => {
  const feats = {
    cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5,
    eyeOpenness: 0.3, redness: 2, skinUniformity: -6, glossDeviation: 0,
    underEyeDiff: 5, eyeContour: 0.3, skinTexture: 0.3,
    symmetryError: 0.035, rednessAreaRatio: 0.02, rednessIntensity: 3, blemishAreaRatio: 0.015,
  };
  const visualRaw = {
    skinUniformity: -4, eyeVitality: 0.29, facialBalance: -0.03,
    contour: 0.6, skinTexture: -0.25,
    localVariation: -2.5, glossOptimal: -2,
  };
  const scoreWith = (c: CaptureConditions) => {
    const conf: Record<string, number> = {};
    for (const k of FEATURE_KEYS) {
      conf[k] = 0.9 * captureReliabilityFactor(k, c);
    }
    const gate = evaluateCaptureGate(c);
    return buildFaceScoreResult({
      visual: visualFromLegacy(visualRaw, 0.9),
      measured: measuredFromLegacy(feats, conf),
      quality: {
        capture: 0.9,
        pose: 0.85,
        lighting: 0.9,
        retakeReasons: gate.hardReasons.map((r) => r.message),
      },
      history: [],
      todayKey: "2026-12-24",
      slot: "morning",
    });
  };
  test("동일 feature에서 yaw 15°/roll 15°/너비 40%여도 점수 산출 + 편차 제한", () => {
    const ref = scoreWith(base);
    expect(ref.score).not.toBeNull();
    for (const c of [
      cond({ yawDeg: 15 }),
      cond({ rollDeg: 15 }),
      cond({ pitchDeg: -15 }),
      cond({ faceWidthRatio: 0.4, faceWidthPx: 260 }),
      cond({ faceWidthRatio: 0.75, faceWidthPx: 560 }),
    ]) {
      const r = scoreWith(c);
      expect(r.status).not.toBe("retake");
      expect(Math.abs((r.score ?? 0) - (ref.score ?? 0))).toBeLessThanOrEqual(6);
    }
  });
});

describe("개선 전후 촬영 허용률 (synthetic grid 비교)", () => {
  test("구 게이트(roll±3/yaw·pitch±8/너비55~70%) 대비 허용률 대폭 상승", () => {
    // 구 게이트 임계값 (config-3.0.0)
    const oldAllowed = (c: CaptureConditions) =>
      Math.abs(c.rollDeg) <= 3 &&
      Math.abs(c.yawDeg) <= 8 &&
      Math.abs(c.pitchDeg) <= 8 &&
      c.faceWidthRatio >= 0.55 &&
      c.faceWidthRatio <= 0.7 &&
      c.shadowDiff <= 15;
    let total = 0;
    let oldPass = 0;
    let newPass = 0;
    for (const roll of [0, 5, 10, 15, 20]) {
      for (const yaw of [0, 10, 15, 20]) {
        for (const pitch of [0, 10, 15, 20]) {
          for (const width of [0.35, 0.45, 0.55, 0.65, 0.8]) {
            const c = cond({
              rollDeg: roll,
              yawDeg: yaw,
              pitchDeg: pitch,
              faceWidthRatio: width,
              faceWidthPx: 420,
            });
            total++;
            if (oldAllowed(c)) oldPass++;
            if (evaluateCaptureGate(c).captureAllowed) newPass++;
          }
        }
      }
    }
    // 검증 grid 전체가 새 허용 범위 안이므로 전부 허용
    expect(newPass).toBe(total);
    // 구 게이트는 grid의 작은 부분만 허용 (개선 폭 기록)
    expect(oldPass / total).toBeLessThan(0.1);
    expect(CAPTURE_CONFIG.allowed.rollDeg).toBe(20);
  });
});

describe("release readiness: NaN 게이트·밝기 plateau", () => {
  test("NaN 조건은 hard gate를 통과하지 못한다", () => {
    for (const over of [
      { rollDeg: NaN }, { yawDeg: Infinity }, { meanFaceL: NaN },
      { faceWidthRatio: NaN }, { earMean: NaN }, { faceCount: NaN },
    ]) {
      const gate = evaluateCaptureGate(cond(over));
      expect(gate.captureAllowed).toBe(false);
      expect(gate.measurementReliability).toBe(0);
    }
  });
  test("NaN 가이드 프레임이 이후 정상 프레임을 오염시키지 않는다", () => {
    const stabilizer = new GuideStabilizer();
    expect(stabilizer.push(cond({}), 0).state).toBe("ready");
    expect(stabilizer.push(cond({ yawDeg: NaN }), 100).state).toBe("searching");
    expect(stabilizer.push(cond({}), 200).state).toBe("ready");
  });
  test("어두운 피부톤 L* 자체는 조명 품질 감쇠 사유가 아니다", () => {
    const dark = lightingQualityOf(cond({ meanFaceL: 32 }));
    const mid = lightingQualityOf(cond({ meanFaceL: 58 }));
    expect(dark).toBeCloseTo(mid, 9);
    expect(lightingQualityOf(cond({ meanFaceL: 10 }))).toBeLessThan(mid);
  });
});
