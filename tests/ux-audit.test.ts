// UX 감사 회귀 테스트 (synthetic). 실제 사진·실기기 검증이 아니다.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildLocalAdvice,
  contextMatchForCategory,
  tierRecommendations,
  type AdvisorFeatureInput,
  type StyleColorContext,
  type StylingProfile,
} from "../server/src/shared/advisor";
import {
  initialVisionJobState,
  visionJobReducer,
} from "../server/src/shared/vision";

const features = (): AdvisorFeatureInput => ({
  zByFeature: { underEyeDiff: -1.5, redness: -1.2, eyeOpenness: -1.1 },
  reliabilityByFeature: { underEyeDiff: 0.9, redness: 0.9, eyeOpenness: 0.9 },
  categories: { puffiness: null, skin: null, fatigue: null },
  baselineDays: 10,
  lightingQuality: 0.9,
  shadowDiff: 1,
  skinLocal: {
    rednessAreaRatio: 0.08,
    blemishAreaRatio: 0.05,
    rednessScore: 40,
    blemishScore: 45,
  },
});
const colors = (): StyleColorContext => ({
  lip: { h: 355, s: 0.12, l: 0.58, hex: "#BE9A9E" },
  skin: { h: 25, s: 0.35, l: 0.62, hex: "#D9A184" },
  outfit: { h: 225, s: 0.45, l: 0.18, hex: "#1B2A4A" },
  outfitVisible: true,
  hairSideCoverage: 0.7,
  hairVisible: true,
});
const user = {
  occasion: null,
  makeup: null,
  desiredStyle: null,
  referenceAvailable: false,
};
const profile = (over: Partial<StylingProfile>): StylingProfile =>
  ({
    genderPreference: "unspecified",
    preferredVibes: [],
    preferredCategories: [],
    excludedCategories: [],
    makeupPreference: "unspecified",
    availableTimeSeconds: null,
    onboardingDone: true,
    ...over,
  }) as StylingProfile;

describe("UX audit regressions", () => {
  test("남성 기본 프로필이면 로컬 추천에 립·메이크업 후보가 없다", () => {
    const advice = buildLocalAdvice(features(), colors(), {
      ...user,
      profile: profile({ genderPreference: "male" }),
    });
    expect(
      advice.recommendations.every(
        (r) => r.category !== "lip" && r.category !== "makeup",
      ),
    ).toBe(true);
    expect(
      advice.limitations.some((l) => l.includes("개인화 프로필이 없어")),
    ).toBe(false);
  });

  test("메이크업 관심 남성(명시 선호)은 립 후보를 받을 수 있다", () => {
    const advice = buildLocalAdvice(features(), colors(), {
      ...user,
      makeup: true,
      profile: profile({
        genderPreference: "male",
        preferredCategories: ["lip"],
        makeupPreference: "regular",
      }),
    });
    expect(advice.recommendations.some((r) => r.category === "lip")).toBe(true);
  });

  test("제외 영역은 로컬 추천에서 빠진다", () => {
    const advice = buildLocalAdvice(features(), colors(), {
      ...user,
      profile: profile({ excludedCategories: ["skin", "hair"] }),
    });
    expect(
      advice.recommendations.every(
        (r) => r.category !== "skin" && r.category !== "hair",
      ),
    ).toBe(true);
  });

  test("홈 상황 칩 문자열이 맥락 가중치와 매칭된다", () => {
    expect(
      contextMatchForCategory("grooming", { occasion: "학교" }),
    ).toBeGreaterThan(0.8);
    expect(
      contextMatchForCategory("lip", { occasion: "친구와 약속" }),
    ).toBeGreaterThan(0.8);
    expect(
      contextMatchForCategory("makeup", { desiredVibe: "청순하게" }),
    ).toBeGreaterThan(0.8);
  });

  test("TOP3 티어는 같은 카테고리 독점을 피한다", () => {
    const advice = buildLocalAdvice(features(), colors(), {
      ...user,
      makeup: true,
    });
    const { now } = tierRecommendations(advice.recommendations);
    const cats = now.map((r) => r.category);
    if (cats.length === 3) expect(new Set(cats).size).toBeGreaterThan(1);
  });

  test("수동 Vision 재시도는 자동 상한 이후에도 허용된다", () => {
    let s = visionJobReducer(initialVisionJobState, {
      type: "local_started",
      measurementId: "m-test-1234",
    });
    s = visionJobReducer(s, { type: "local_ready", consent: true });
    for (let i = 0; i < 2; i++) {
      s = visionJobReducer(s, {
        type: "vision_dispatched",
        measurementId: "m-test-1234",
      });
      s = visionJobReducer(s, {
        type: "vision_failed",
        measurementId: "m-test-1234",
      });
      s = visionJobReducer(s, {
        type: "vision_retry",
        measurementId: "m-test-1234",
      });
    }
    // 자동 재시도 상한 도달 상태에서도 수동 재시도는 pending으로 간다
    const manual = visionJobReducer(
      { ...s, phase: "VISION_FAILED" },
      { type: "vision_retry", measurementId: "m-test-1234", manual: true },
    );
    expect(manual.phase).toBe("VISION_PENDING");
  });

  test("원인 확정 문구가 일반 화면 소스에 없다", () => {
    const app = readFileSync(
      join(import.meta.dir, "..", "client/src/App.tsx"),
      "utf8",
    );
    for (const banned of [
      "각도·붓기 탓임",
      "늙은 게 아니라",
      "일찍 자는 게 답",
      "붓기 관리부터",
    ]) {
      expect(app.includes(banned)).toBe(false);
    }
  });
});
