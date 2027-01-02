// 스타일링 어드바이저·카메라 오류 분류 synthetic 테스트.
// 실제 사진·실기기 검증이 아니다 — 절차는 docs/ADVISOR.md, docs/CAMERA.md 참조.
import { describe, expect, test } from "bun:test";
import {
  buildLocalAdvice,
  lipPaletteFor,
  recommendationPriority,
  tierRecommendations,
  validateAppearanceAdvice,
  type AdvisorFeatureInput,
  type StyleColorContext,
} from "../server/src/shared/advisor";
import {
  classifyCameraError,
  type CameraEnvironment,
} from "../client/src/camera";

const features = (over: Partial<AdvisorFeatureInput> = {}): AdvisorFeatureInput => ({
  zByFeature: {},
  reliabilityByFeature: {},
  categories: { puffiness: null, skin: null, fatigue: null },
  baselineDays: 10,
  lightingQuality: 0.9,
  shadowDiff: 1,
  ...over,
});

const colors = (over: Partial<StyleColorContext> = {}): StyleColorContext => ({
  lip: null,
  skin: { h: 25, s: 0.35, l: 0.62, hex: "#D9A184" },
  outfit: null,
  outfitVisible: false,
  hairSideCoverage: null,
  hairVisible: false,
  ...over,
});

const user = {
  occasion: null,
  makeup: null,
  desiredStyle: null,
  referenceAvailable: false,
};

describe("local advisor", () => {
  test("눈 밑 명암이 나쁘면 부위 관찰과 실행 가능한 수정안을 만든다", () => {
    const advice = buildLocalAdvice(
      features({
        zByFeature: { underEyeDiff: -1.4 },
        reliabilityByFeature: { underEyeDiff: 0.9 },
      }),
      colors(),
      user,
    );
    expect(advice.observations.some((o) => o.region.includes("눈"))).toBe(true);
    expect(advice.recommendations.length).toBeGreaterThan(0);
    expect(advice.recommendations[0]?.instructions.length).toBeGreaterThan(0);
    expect(validateAppearanceAdvice(advice)).not.toBeNull();
  });

  test("메이크업 안 한 사용자에게 메이크업 수정을 강요하지 않는다", () => {
    const advice = buildLocalAdvice(
      features({ zByFeature: { underEyeDiff: -1.5, redness: -1.2 } }),
      colors({ lip: { h: 350, s: 0.1, l: 0.6, hex: "#C9A0A0" } }),
      { ...user, makeup: false },
    );
    expect(advice.recommendations.every((r) => r.category !== "makeup")).toBe(true);
    expect(advice.recommendations.every((r) => r.category !== "lip")).toBe(true);
    expect(advice.context.makeupDetected).toBe(false);
  });

  test("착장이 안 보이면 옷 색상을 지어내지 않고 한계에 명시한다", () => {
    const advice = buildLocalAdvice(features(), colors(), user);
    expect(advice.context.outfitVisible).toBe(false);
    expect(advice.observations.some((o) => o.region.includes("착장"))).toBe(false);
    expect(advice.limitations.some((l) => l.includes("착장"))).toBe(true);
  });

  test("옅은 립 + 네이비 상의면 뮤트 로즈 스와치를 추천한다", () => {
    const c = colors({
      lip: { h: 355, s: 0.12, l: 0.58, hex: "#BE9A9E" },
      outfit: { h: 225, s: 0.45, l: 0.18, hex: "#1B2A4A" },
      outfitVisible: true,
    });
    const advice = buildLocalAdvice(features(), c, { ...user, makeup: true });
    const lip = advice.recommendations.find((r) => r.category === "lip");
    expect(lip?.colorSwatches?.length).toBeGreaterThan(0);
    expect(lip?.colorSwatches?.[0]?.hex).toMatch(/^#[0-9A-F]{6}$/);
    expect(lipPaletteFor(c).family).toContain("로즈");
  });

  test("기준선이 부족하면 한계에 명시하고 평소 대비를 단정하지 않는다", () => {
    const advice = buildLocalAdvice(features({ baselineDays: 2 }), colors(), user);
    expect(advice.limitations.some((l) => l.includes("기준선"))).toBe(true);
  });

  test("priority 공식: 근거·효과가 클수록, 시간이 길수록 순위가 갈린다", () => {
    const fast = recommendationPriority({
      expectedVisualBenefit: 0.8,
      evidenceConfidence: 0.9,
      contextCompatibility: 1,
      feasibility: 1,
      timeCost: 0.1,
      userEffort: 0.1,
    });
    const slow = recommendationPriority({
      expectedVisualBenefit: 0.8,
      evidenceConfidence: 0.9,
      contextCompatibility: 1,
      feasibility: 1,
      timeCost: 1,
      userEffort: 1,
    });
    expect(fast).toBeGreaterThan(slow);
  });

  test("티어 분리: 60초 이내는 지금 바로, 최대 3개", () => {
    const advice = buildLocalAdvice(
      features({
        zByFeature: {
          underEyeDiff: -1.5,
          redness: -1.2,
          eyeOpenness: -1.1,
          cheekWidthRatio: -1.0,
        },
      }),
      colors({ hairVisible: true, hairSideCoverage: 0.7 }),
      { ...user, makeup: true },
    );
    const { now, later } = tierRecommendations(advice.recommendations);
    expect(now.length).toBeLessThanOrEqual(3);
    expect(now.every((r) => (r.estimatedTimeSeconds ?? 999) <= 60)).toBe(true);
    expect(now.length + later.length).toBeLessThanOrEqual(advice.recommendations.length);
  });

  test("Rule 추천은 부위 다양성과 스타일 우선순위에 따라 최대 5개를 표시한다", () => {
    const base = buildLocalAdvice(features(), colors(), user).recommendations[0]!;
    const categories = ["fashion", "lip", "makeup", "brow", "hair", "hair"] as const;
    const { now, later } = tierRecommendations(categories.map((category, index) => ({
      ...base, category, targetRegion: category, priority: 1 - index / 10, estimatedTimeSeconds: 30,
    })));
    expect([...now, ...later].map(r => r.category)).toEqual(["hair", "brow", "lip", "makeup", "fashion"]);
  });

  test("다양성 키는 라벨이 아니라 canonical region/action ID다", () => {
    const rec = (over: Record<string, unknown>) => ({
      category: "makeup", title: "x", targetRegion: "x", reason: "x",
      instructions: ["x"], expectedVisualEffect: "x",
      estimatedTimeSeconds: 30, confidence: 0.5, priority: 0.5, ...over,
    }) as Parameters<typeof tierRecommendations>[0][number];
    const { now, later } = tierRecommendations([
      rec({ category: "hair", title: "hair", targetRegion: "옆머리",
        regionId: "hair", actionId: "tuckHair", priority: 0.9 }),
      rec({ title: "cheek-conceal", targetRegion: "볼·코 주변",
        regionId: "cheek", actionId: "conceal", priority: 0.8 }),
      // 같은 부위(cheek), 다른 라벨·행동 -> 중복
      rec({ title: "cheek-blush", targetRegion: "볼",
        regionId: "cheek", actionId: "reduceBlush", priority: 0.7 }),
      // 다른 부위, 같은 행동(conceal) -> 중복
      rec({ title: "under-conceal", targetRegion: "눈 밑",
        regionId: "underEye", actionId: "conceal", priority: 0.6 }),
      rec({ category: "fashion", title: "fashion", targetRegion: "착장·목선",
        regionId: "outfit", actionId: "outfitContrast", priority: 0.5 }),
    ]);
    expect([...now, ...later].map((r) => r.title))
      .toEqual(["hair", "cheek-conceal", "fashion"]);
    // 중복만 있으면 근거 없는 추천으로 채우지 않는다.
    const onlyDup = tierRecommendations([
      rec({ title: "a", regionId: "cheek", actionId: "conceal", priority: 0.9 }),
      rec({ title: "b", targetRegion: "다른 라벨", regionId: "cheek",
        actionId: "reduceBlush", priority: 0.8 }),
    ]);
    expect([...onlyDup.now, ...onlyDup.later]).toHaveLength(1);
    // ID 없는 구 기록도 알려진 라벨은 canonical ID로 접힌다.
    const legacy = tierRecommendations([
      rec({ title: "붉은 경계에만 컨실러 톡", targetRegion: "볼·코 주변", priority: 0.9 }),
      rec({ title: "블러셔는 평소의 반만!", targetRegion: "볼", priority: 0.8 }),
      rec({ title: "unknown-a", targetRegion: "라벨A", priority: 0.7 }),
      rec({ title: "unknown-b", targetRegion: "라벨B", priority: 0.6 }),
    ]);
    // 알려진 볼 중복은 하나로 접히지만, 모르는 라벨끼리는 중복 여부를
    // 확정할 수 없어 고유 정보를 보존한다(카테고리 키 대용 금지).
    expect([...legacy.now, ...legacy.later].map((r) => r.title))
      .toEqual(["붉은 경계에만 컨실러 톡", "unknown-a", "unknown-b"]);
    // 부분 ID: regionId만 알려진 추천이 ID 없는 같은 카테고리 추천에
    // 카테고리 키 충돌로 제거되지 않는다.
    const partial = tierRecommendations([
      rec({ title: "unknown-a", targetRegion: "라벨A", priority: 0.9 }),
      rec({ title: "cheek-known", targetRegion: "뺨", regionId: "cheek", priority: 0.8 }),
      rec({ category: "hair", title: "hair-unknown", targetRegion: "앞머리", priority: 0.7 }),
      rec({ category: "hair", title: "hair-known", targetRegion: "옆머리",
        regionId: "hair", actionId: "tuckHair", priority: 0.6 }),
    ]);
    expect([...partial.now, ...partial.later].map((r) => r.title))
      .toEqual(expect.arrayContaining(["unknown-a", "cheek-known", "hair-unknown", "hair-known"]));
  });

  test("카테고리가 많아도 fashion이 탈락하지 않고 제외 설정은 유지된다", () => {
    const rec = (over: Record<string, unknown>) => ({
      category: "makeup", title: "x", targetRegion: "x", reason: "x",
      instructions: ["x"], expectedVisualEffect: "x",
      estimatedTimeSeconds: 30, confidence: 0.5, priority: 0.5, ...over,
    }) as Parameters<typeof tierRecommendations>[0][number];
    const recs = [
      rec({ category: "hair", title: "hair", regionId: "hair", actionId: "tuckHair", priority: 0.95 }),
      rec({ category: "brow", title: "brow", regionId: "brow", actionId: "combBrow", priority: 0.9 }),
      rec({ category: "grooming", title: "grooming", regionId: "jaw", actionId: "blotGloss", priority: 0.85 }),
      rec({ category: "makeup", title: "makeup", regionId: "eye", actionId: "liftLashes", priority: 0.8 }),
      rec({ category: "lip", title: "lip", regionId: "lip", actionId: "lipTone", priority: 0.75 }),
      rec({ category: "skin", title: "skin", regionId: "skin", actionId: "conceal", priority: 0.7 }),
      rec({ category: "fashion", title: "fashion", regionId: "outfit", actionId: "outfitContrast", priority: 0.1 }),
    ];
    const { now, later } = tierRecommendations(recs);
    expect(now.length + later.length).toBe(5);
    expect([...now, ...later].map((r) => r.category)).toContain("fashion");
    const profile = {
      genderPreference: "unspecified" as const, preferredVibes: [],
      preferredCategories: [], excludedCategories: ["fashion"],
      makeupPreference: "unspecified" as const, availableTimeSeconds: null,
      onboardingDone: false, categoryFeedback: {},
    };
    const excluded = tierRecommendations(recs, profile);
    expect([...excluded.now, ...excluded.later].map((r) => r.category))
      .not.toContain("fashion");
    expect(excluded.now.length + excluded.later.length).toBeLessThanOrEqual(5);
  });

  test("스키마 검증은 잘못된 hex·category를 거부한다", () => {
    const advice = buildLocalAdvice(features(), colors(), user);
    const bad = JSON.parse(JSON.stringify(advice)) as Record<string, unknown>;
    bad.recommendations = [
      {
        category: "surgery",
        title: "x",
        targetRegion: "x",
        reason: "x",
        instructions: ["x"],
        expectedVisualEffect: "x",
        estimatedTimeSeconds: 60,
        confidence: 0.5,
        priority: 0.5,
        colorSwatches: [{ name: "x", hex: "red" }],
      },
    ];
    expect(validateAppearanceAdvice(bad)).toBeNull();
  });
});

const env = (over: Partial<CameraEnvironment> = {}): CameraEnvironment => ({
  browser: "Chrome",
  os: "macOS",
  isKakaoInApp: false,
  isIOS: false,
  coarsePointer: false,
  secureContext: true,
  inIframe: true,
  mediaDevicesSupported: true,
  permissionsApiSupported: true,
  policyAllowsCamera: true,
  ...over,
});

describe("camera error classification", () => {
  test("정책 차단이면 권한 안내가 아니라 우회 경로를 제시한다", () => {
    const info = classifyCameraError(
      "NotAllowedError",
      env({ policyAllowsCamera: false }),
      "granted",
    );
    expect(info.state).toBe("HOST_POLICY_BLOCKED");
    expect(info.policyBlocked).toBe(true);
    expect(info.retryable).toBe(false);
  });

  test("권한 granted인데 차단되면 시스템 권한·재시작을 안내한다", () => {
    const info = classifyCameraError("NotAllowedError", env(), "granted");
    expect(info.title).toContain("권한은 켜져 있는데");
    expect(info.retryable).toBe(true);
  });

  test("카카오톡 인앱에서는 외부 브라우저 안내를 포함한다", () => {
    const info = classifyCameraError(
      "NotAllowedError",
      env({ isKakaoInApp: true, browser: "KakaoTalk in-app", os: "iOS", isIOS: true }),
      null,
    );
    expect(info.body).toContain("다른 브라우저");
  });

  test("mediaDevices 미지원은 UNSUPPORTED_BROWSER", () => {
    const info = classifyCameraError(
      "",
      env({ mediaDevicesSupported: false, isKakaoInApp: true }),
      null,
    );
    expect(info.state).toBe("UNSUPPORTED_BROWSER");
    expect(info.body).toContain("카카오톡");
  });

  test("NotReadableError는 다른 앱 점유를 안내한다", () => {
    const info = classifyCameraError("NotReadableError", env(), null);
    expect(info.state).toBe("CAMERA_UNAVAILABLE");
    expect(info.body).toContain("다른 앱");
  });
});

describe("release readiness: 기준선·NaN·스키마", () => {
  test("기준선이 부족하면 z가 있어도 평소 대비 변화량을 만들지 않는다", () => {
    const advice = buildLocalAdvice(
      features({
        baselineDays: 2,
        zByFeature: { underEyeDiff: -2, redness: -2, eyeOpenness: -2 },
      }),
      colors(),
      user,
    );
    expect(
      advice.observations.every((o) => o.baselineDifference === null),
    ).toBe(true);
    expect(
      advice.observations.some((o) => o.observation.includes("평소보다")),
    ).toBe(false);
  });
  test("NaN 색상·피부 지표는 추정하지 않는다", () => {
    const advice = buildLocalAdvice(
      features({
        lightingQuality: NaN,
        skinLocal: {
          rednessAreaRatio: NaN, blemishAreaRatio: Infinity,
          rednessScore: null, blemishScore: null,
        },
      }),
      colors({
        lip: { h: NaN, s: NaN, l: NaN, hex: "#ZZZZZZ" },
        outfit: { h: 220, s: 0.4, l: 0.2, hex: "#1B2A4A" },
        outfitVisible: false,
        hairVisible: true,
        hairSideCoverage: NaN,
      }),
      user,
    );
    expect(advice.context.outfitVisible).toBe(false);
    expect(advice.observations.some((o) => o.region.includes("입술"))).toBe(false);
    expect(validateAppearanceAdvice(advice)).not.toBeNull();
    expect(JSON.stringify(advice)).not.toContain("NaN");
  });
  test("스키마 검증은 NaN confidence/priority와 비문자열 지시를 거부한다", () => {
    const advice = buildLocalAdvice(
      features({ zByFeature: { underEyeDiff: -1.5 } }),
      colors(),
      user,
    );
    const clone = () => JSON.parse(JSON.stringify(advice)) as Record<string, any>;
    const nanConf = clone();
    nanConf.recommendations[0].confidence = NaN;
    expect(validateAppearanceAdvice(nanConf)).toBeNull();
    const nanPriority = clone();
    nanPriority.recommendations[0].priority = Infinity;
    expect(validateAppearanceAdvice(nanPriority)).toBeNull();
    const badInstructions = clone();
    badInstructions.recommendations[0].instructions = [42];
    expect(validateAppearanceAdvice(badInstructions)).toBeNull();
    const nullObs = clone();
    nullObs.observations = [null];
    expect(validateAppearanceAdvice(nullObs)).toBeNull();
    const emptyInstructions = clone();
    emptyInstructions.recommendations[0].instructions = [];
    expect(validateAppearanceAdvice(emptyInstructions)).toBeNull();
  });
  test("모든 추천은 관찰→영향→수정→기대변화 구조를 갖춘다", () => {
    const advice = buildLocalAdvice(
      features({
        zByFeature: { underEyeDiff: -1.5, redness: -1.2 },
        skinLocal: {
          rednessAreaRatio: 0.08, blemishAreaRatio: 0.05,
          rednessScore: 40, blemishScore: 45,
        },
      }),
      colors({ lip: { h: 355, s: 0.12, l: 0.58, hex: "#BE9A9E" } }),
      { ...user, makeup: true },
    );
    for (const o of advice.observations) {
      expect(o.observation.length).toBeGreaterThan(0);
      expect(o.visualEffect.length).toBeGreaterThan(0);
      expect(o.evidence.length).toBeGreaterThan(0);
    }
    for (const r of advice.recommendations) {
      expect(r.reason.length).toBeGreaterThan(0);
      expect(r.instructions.length).toBeGreaterThan(0);
      expect(r.expectedVisualEffect.length).toBeGreaterThan(0);
    }
  });
});
