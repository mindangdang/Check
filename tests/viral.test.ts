import { describe, expect, test } from "bun:test";
import {
  CONTENT_SCHEMA_VERSION, PHRASE_REGISTRY, STYLE_REGISTRY, TAG_REGISTRY,
  adviceMetricContextHash, buildContentPrompt,
  canonicalAdviceMetricContext, challengeComparable, contentCacheKeyMaterial,
  deriveTopFixesStatus, monthlyWrapped, pickPhrase, selfGap,
  validateContentAnalysis, validateContentSemantics,
  type AdviceMetricContext,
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

describe("content analysis salvage (content-1.4.0)", () => {
  const fix = (i: number) => ({
    title: `고칠 것 ${i}`, observation: "관찰", steps: [`단계${i}-1`, `단계${i}-2`],
    expectedVisualEffect: "또렷해짐", estimatedSeconds: 60, confidence: "medium",
    region: "hair", metricRefs: ["hair_face_harmony"], featureRefs: ["skinTexture"],
  });
  const valid = {
    schemaVersion: CONTENT_SCHEMA_VERSION, status: "success", topFixesStatus: "complete",
    currentStyle: { styleIds: ["fresh"], evidence: ["밝은 톤"] }, tags: ["neujoh", "cheongryang"],
    styleRecommendations: [{ styleId: "nerd", reason: "단정함", actions: ["가르마 정리"], confidence: "medium" }],
    potentialUnlocks: [{ feature: "눈매", observation: "앞머리가 가림", action: "중앙 가르마", expectedVisualEffect: "선명해짐", estimatedSeconds: 30, confidence: "high", region: "eye" }],
    cameraAnalysis: { verdict: "mixed_factors", observations: ["조명 약함"], recommendations: ["빛 쪽으로"], limitations: [] },
    topFixes: [fix(1), fix(2), fix(3)],
    limitations: [],
  };
  const clone = () => structuredClone(valid) as any;

  test("유효 응답 통과 (complete=3)", () => expect(validateContentAnalysis(valid)).not.toBeNull());
  test("topFixesStatus 생략 가능 (하위호환, 길이에서 파생)", () => {
    const v = clone(); delete v.topFixesStatus;
    expect(validateContentAnalysis(v)).not.toBeNull();
    expect(deriveTopFixesStatus(v.topFixes)).toBe("complete");
    expect(deriveTopFixesStatus([1])).toBe("partial");
    expect(deriveTopFixesStatus([])).toBe("unassessable");
  });
  test("partial 1~2개 허용, 상태는 길이로 재파생, 초과분은 잘라냄", () => {
    const p = clone(); p.status = "partial"; p.topFixesStatus = "partial"; p.topFixes = p.topFixes.slice(0, 2);
    expect(validateContentAnalysis(p)).not.toBeNull();
    const s = clone(); s.topFixes = s.topFixes.slice(0, 2); s.topFixesStatus = "partial";
    expect(validateContentAnalysis(s)?.status).toBe("partial"); // success 표기는 강등
    const m = clone(); m.topFixesStatus = "partial";
    expect(validateContentAnalysis(m)?.topFixesStatus).toBe("complete"); // 길이 기준 재파생
    const over = clone(); over.topFixes = [...over.topFixes, fix(4)];
    expect(validateContentAnalysis(over)?.topFixes.length).toBe(3); // 초과 항목만 제거
  });
  test("unassessable 0개 + 콘텐츠 배열 비움 강제", () => {
    const u = clone();
    u.status = "unassessable"; u.topFixesStatus = "unassessable"; u.topFixes = [];
    u.potentialUnlocks = []; u.styleRecommendations = []; u.tags = [];
    u.currentStyle = { styleIds: [], evidence: [] };
    u.limitations = ["얼굴이 프레임 밖"];
    expect(validateContentAnalysis(u)).not.toBeNull();
    const bad = structuredClone(u); bad.topFixes = [fix(1)]; bad.topFixesStatus = "partial";
    expect(validateContentAnalysis(bad)?.topFixes.length).toBe(0); // 콘텐츠 단위만 비움
    const bad2 = structuredClone(u); bad2.tags = ["neujoh"];
    expect(validateContentAnalysis(bad2)?.tags.length).toBe(0);
  });
  test("expectedScoreGain/totalExpectedScoreGain 필드는 버려짐 (신규 계약)", () => {
    const a = clone(); a.topFixes[0].expectedScoreGain = { min: 1, max: 3 };
    expect(validateContentAnalysis(a)?.topFixes[0]).not.toHaveProperty("expectedScoreGain");
    const b = clone(); b.totalExpectedScoreGain = { min: 2, max: 6 };
    expect(validateContentAnalysis(b)).not.toHaveProperty("totalExpectedScoreGain");
  });
  test("허용 외 style/tag/region/metricRef/featureRef는 단위만 제거", () => {
    expect(validateContentAnalysis({ ...valid, tags: ["unknown-tag"] })?.tags).toEqual([]);
    expect(validateContentAnalysis({ ...valid, extra: 1 })).not.toHaveProperty("extra");
    const r = clone(); r.topFixes[0].region = "이마";
    expect(validateContentAnalysis(r)?.topFixes[0]?.region).toBeUndefined();
    const m = clone(); m.topFixes[0].metricRefs = ["nope"];
    expect(validateContentAnalysis(m)?.topFixes[0]?.metricRefs).toBeUndefined();
    const f = clone(); f.topFixes[0].featureRefs = ["nope"];
    expect(validateContentAnalysis(f)?.topFixes[0]?.featureRefs).toBeUndefined();
    const dup = clone(); dup.topFixes[0].metricRefs = ["hair_face_harmony", "hair_face_harmony"];
    expect(validateContentAnalysis(dup)?.topFixes[0]?.metricRefs).toEqual(["hair_face_harmony"]);
  });
  test("steps/estimatedSeconds/colorHex 오류는 항목·필드 단위 격리", () => {
    const one = clone(); one.topFixes[0].steps = ["하나만"];
    expect(validateContentAnalysis(one)).not.toBeNull();
    const zero = clone(); zero.topFixes[0].steps = [];
    expect(validateContentAnalysis(zero)?.topFixes.length).toBe(2); // 깨진 항목만 제거
    const five = clone(); five.topFixes[0].steps = ["1", "2", "3", "4", "5"];
    expect(validateContentAnalysis(five)?.topFixes[0]?.steps.length).toBe(4);
    for (const sec of [14, 301, 60.5]) {
      const v = clone(); v.topFixes[0].estimatedSeconds = sec;
      expect(validateContentAnalysis(v)?.topFixes.length).toBe(2);
    }
    // colorHex는 region 라벨만으로는 유지되지 않는다(F10): 추천 문구에
    // 실제 색상 언급이 있어야 한다.
    const hex = clone(); hex.topFixes[0].region = "outfit";
    hex.topFixes[0].title = "상의 색상 고르기"; hex.topFixes[0].colorHex = "#B4656F";
    expect(validateContentAnalysis(hex)?.topFixes[0]?.colorHex).toBe("#B4656F");
    const ungroundedHex = clone(); ungroundedHex.topFixes[0].region = "outfit";
    ungroundedHex.topFixes[0].colorHex = "#B4656F";
    expect(validateContentAnalysis(ungroundedHex)?.topFixes[0]?.colorHex).toBeUndefined();
    const badHex = clone(); badHex.topFixes[0].colorHex = "red";
    expect(validateContentAnalysis(badHex)?.topFixes[0]?.colorHex).toBeUndefined();
    const nested = clone(); nested.topFixes[0].extra = 1;
    expect(validateContentAnalysis(nested)?.topFixes[0]).not.toHaveProperty("extra");
    const blank = clone(); blank.topFixes[0].title = "   ";
    expect(validateContentAnalysis(blank)?.topFixes.length).toBe(2);
  });
  test("cache key에 추구미·metricContextHash 반영", () => {
    expect(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: "nerd" }))
      .not.toBe(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: null }));
    expect(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: null, metricContextHash: "sha256:a" }))
      .not.toBe(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: null }));
  });
  test("프롬프트: 점수 상승 계약 없음, 상태 계약 명시", () => {
    const prompt = buildContentPrompt("nerd", null);
    expect(prompt).not.toContain("expectedScoreGain");
    expect(prompt).not.toContain("totalExpectedScoreGain");
    expect(prompt).toContain("analysis.status는 assessable");
    expect(prompt).toContain("unassessable");
  });
});

describe("content semantic validation + trusted context", () => {
  const context: AdviceMetricContext = {
    snapshotId: "snap-1", modelVersion: "m1",
    metrics: { hair_face_harmony: { score: 62.1234567, reliability: 0.8, status: "experimental" } },
    features: { skinTexture: { value: 0.42, reliability: 0.9 } },
    limitations: ["조명 약함"],
  };
  const fix = (i: number) => ({
    title: `고칠 것 ${i}`, observation: "관찰", steps: [`단계${i}`],
    expectedVisualEffect: "또렷해짐", estimatedSeconds: 60, confidence: "medium",
    region: "hair", metricRefs: ["hair_face_harmony"], featureRefs: ["skinTexture"],
  });
  const valid = {
    schemaVersion: CONTENT_SCHEMA_VERSION, status: "success", topFixesStatus: "complete",
    currentStyle: { styleIds: ["fresh"], evidence: ["밝은 톤"] }, tags: ["neujoh"],
    styleRecommendations: [], potentialUnlocks: [],
    cameraAnalysis: { verdict: "no_major_issue", observations: [], recommendations: [], limitations: [] },
    topFixes: [fix(1), fix(2), fix(3)], limitations: [],
  };
  const clone = () => structuredClone(valid) as any;

  test("snapshot에 없는 ref는 ref만 제거", () => {
    expect(validateContentAnalysis(valid, context)).not.toBeNull();
    const badMetric = clone(); badMetric.topFixes[0].metricRefs = ["skin_finish"]; // 레지스트리엔 있으나 snapshot엔 없음
    expect(validateContentAnalysis(badMetric, context)?.topFixes[0]?.metricRefs).toBeUndefined();
    expect(validateContentAnalysis(badMetric)).not.toBeNull(); // context 없으면 레지스트리만
    const badFeature = clone(); badFeature.topFixes[0].featureRefs = ["redness"];
    expect(validateContentAnalysis(badFeature, context)?.topFixes[0]?.featureRefs).toBeUndefined();
  });
  test("중복 행동 제거 + 상태 강등 (warning)", () => {
    const dup = clone(); dup.topFixes[2] = { ...fix(1) };
    const result = validateContentSemantics(dup as any, context);
    expect(result.ok).toBe(true);
    expect(result.analysis.topFixes.length).toBe(2);
    expect(result.analysis.topFixesStatus).toBe("partial");
    expect(result.analysis.status).toBe("partial");
    expect(result.issues.some((i) => i.code === "DUPLICATE_ACTION_REMOVED")).toBe(true);
    expect(validateContentAnalysis(dup, context)?.topFixes.length).toBe(2);
  });
  test("근거 없는 점수 상승 문구는 해당 항목만 제거", () => {
    for (const phrase of ["고치면 +3점 예상", "점수가 5점 상승해요", "2~4점 올라갑니다", "점수 상승 보장"]) {
      const v = clone(); v.topFixes[0].expectedVisualEffect = phrase;
      expect(validateContentAnalysis(v, context)?.topFixes.length).toBe(2);
    }
    const ok = clone(); ok.topFixes[0].expectedVisualEffect = "윤곽이 또렷해 보이고 분위기가 정돈돼요";
    expect(validateContentAnalysis(ok, context)).not.toBeNull();
  });
  test("canonical 직렬화/해시: key 순서·반올림에 안정, 값 변경 시 해시 변경", () => {
    const reordered: AdviceMetricContext = {
      features: { skinTexture: { reliability: 0.9, value: 0.42000001 } },
      metrics: { hair_face_harmony: { status: "experimental", reliability: 0.8, score: 62.1234567 } },
      modelVersion: "m1", snapshotId: "snap-1", limitations: ["조명 약함"],
    };
    expect(canonicalAdviceMetricContext(reordered)).toBe(canonicalAdviceMetricContext(context));
    expect(adviceMetricContextHash(context)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(adviceMetricContextHash(reordered)).toBe(adviceMetricContextHash(context));
    const changed = structuredClone(context);
    changed.metrics.hair_face_harmony!.score = 63;
    expect(adviceMetricContextHash(changed)).not.toBe(adviceMetricContextHash(context));
  });
  test("trusted context 검증: 알 수 없는 id/범위 밖 throw", () => {
    expect(() => canonicalAdviceMetricContext({ metrics: { nope: { score: 1 } }, features: {} })).toThrow();
    expect(() => canonicalAdviceMetricContext({ metrics: {}, features: { nope: { value: 1 } } })).toThrow();
    expect(() => canonicalAdviceMetricContext({ metrics: { hair_face_harmony: { score: 101 } }, features: {} })).toThrow();
  });
  test("프롬프트에 trusted context canonical + snapshot ref 제한 포함", () => {
    const prompt = buildContentPrompt(null, context);
    expect(prompt).toContain(canonicalAdviceMetricContext(context));
    expect(prompt).toContain("서버 snapshot, 재추정 금지, 해석에만 사용");
  });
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
