import { describe, expect, test } from "bun:test";
import {
  PHRASE_REGISTRY, STYLE_REGISTRY, TAG_REGISTRY, cameraVerdict,
  challengeComparable, contentCacheKeyMaterial, monthlyWrapped, pickPhrase,
  selfGap, validateContentAnalysis,
} from "../server/src/shared/viral";
import { SHARE_CARD_SPECS } from "../server/src/shared/production";

describe("viral registries", () => {
  test("style 14종, tag registry", () => {
    expect(STYLE_REGISTRY.length).toBe(14);
    expect(TAG_REGISTRY.neujoh).toBe("#느좋");
  });
  test("문구 카테고리별 15개 이상, 안정 선택", () => {
    for (const cat of ["score","selfGap","styleGap","potential","camera","beforeAfter","challenge","wrapped"] as const) {
      expect(PHRASE_REGISTRY.filter((p) => p.category === cat).length).toBeGreaterThanOrEqual(15);
      expect(pickPhrase(cat, "m1").phraseId).toBe(pickPhrase(cat, "m1").phraseId);
    }
  });
});

describe("자기인식 갭", () => {
  test("입력 없으면 null (AI 생성 금지)", () => expect(selfGap(null, 78, "m")).toBeNull());
  test("갭 계산", () => expect(selfGap(62, 78, "m")?.gap).toBe(16));
});

describe("카메라 억까", () => {
  test("근거 부족", () => expect(cameraVerdict({}).verdict).toBe("insufficient_evidence"));
  test("복합 문제 camera_likely", () =>
    expect(cameraVerdict({ faceRatio: 0.7, lighting: 0.2 }).verdict).toBe("camera_likely"));
  test("정상 no_major_issue", () =>
    expect(cameraVerdict({ faceRatio: 0.3, lighting: 0.8, sharpness: 0.9 }).verdict).toBe("no_major_issue"));
});

describe("content analysis strict", () => {
  const valid = {
    schemaVersion: "content-1.1.0", status: "success",
    currentStyle: { styleIds: ["fresh"], evidence: ["밝은 톤"] }, tags: ["neujoh", "cheongryang"],
    styleRecommendations: [{ styleId: "nerd", reason: "단정함", actions: ["가르마 정리"], confidence: "medium" }],
    potentialUnlocks: [{ feature: "눈매", observation: "앞머리가 가림", action: "중앙 가르마", expectedVisualEffect: "선명해짐", estimatedSeconds: 30, confidence: "high" }],
    cameraAnalysis: { verdict: "mixed_factors", observations: ["조명 약함"], recommendations: ["빛 쪽으로"], limitations: [] },
    topFixes: [1,2,3].map((i) => ({ title: `고칠 것 ${i}`, observation: "관찰", steps: ["단계1", "단계2"], expectedVisualEffect: "또렷해짐", estimatedSeconds: 60, expectedScoreGain: { min: 1, max: 3 }, confidence: "medium" })),
    totalExpectedScoreGain: { min: 2, max: 6 },
    limitations: [],
  };
  test("유효 응답 통과", () => expect(validateContentAnalysis(valid)).not.toBeNull());
  test("topFixes 3개 아니면 거부", () =>
    expect(validateContentAnalysis({ ...valid, topFixes: valid.topFixes.slice(0, 1) })).toBeNull());
  test("허용 외 style/tag 거부", () => {
    expect(validateContentAnalysis({ ...valid, tags: ["unknown-tag"] })).toBeNull();
    expect(validateContentAnalysis({ ...valid, extra: 1 })).toBeNull();
  });
  test("cache key에 추구미 반영", () =>
    expect(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: "nerd" }))
      .not.toBe(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: null })));
});

describe("wrapped / challenge / share", () => {
  test("wrapped 모델버전 분리 집계", () => {
    const w = monthlyWrapped([
      { dateKey: "2026-12-01", score: 70, modelVersion: "a" },
      { dateKey: "2026-12-02", score: 90, modelVersion: "a" },
      { dateKey: "2026-12-03", score: 10, modelVersion: "b" },
    ], "2026-12");
    expect(w?.count).toBe(2); expect(w?.average).toBe(80); expect(w?.bestDate).toBe("2026-12-02");
  });
  test("데이터 없으면 null", () => expect(monthlyWrapped([], "2026-12")).toBeNull());
  test("비교 가능성", () => {
    expect(challengeComparable({ modelVersion: "a" }, { modelVersion: "a" })).toBe(true);
    expect(challengeComparable({ modelVersion: "a" }, { modelVersion: "b" })).toBe(false);
  });
  test("공유 카드 1080x1920", () => {
    expect(SHARE_CARD_SPECS["story-9x16"].width).toBe(1080);
    expect(SHARE_CARD_SPECS["story-9x16"].height).toBe(1920);
  });
});
