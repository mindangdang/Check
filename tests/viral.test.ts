import { describe, expect, test } from "bun:test";
import {
  LEGACY_CONTENT_SCHEMA_VERSION, PHRASE_REGISTRY, STYLE_REGISTRY, TAG_REGISTRY,
  adviceContext, adviceMetricContextHash, buildContentPrompt,
  canonicalAdviceMetricContext, challengeComparable, contentCacheKeyMaterial,
  deriveTopFixesStatus, monthlyWrapped, pickPhrase, selfGap, readStoredContent,
  validateContentAnalysis, validateContentSemantics, CONTENT_SCHEMA_VERSION, lunaContentSchema,
  salvageLunaContent, validateContentResult, projectContent, finalizeRecommendations, recommendationsFor,
  type AdviceMetricContext, applyContentExclusions, hasContent, scoreContent, allowedRecommendation,
  lunaProviderSchema, salvagedProviderSchema, materializeContent, salvageProviderContent, validateNewContent, ruleFixes, contentResultSchema, userAnalysis,
} from "../server/src/shared/viral";
import { faceFacts } from "../server/src/shared/faceFacts";
import { verdictTextFor, verdictPoolFor, reliableVerdictCapture, verdictState } from "../server/src/shared/verdict";
import { isUnsafeText } from "../server/src/shared/contentPolicy";
import { SHARE_CARD_SPECS } from "../server/src/shared/production";

function validateLegacy(...args: Parameters<typeof validateContentAnalysis>) {
  const value = validateContentAnalysis(...args);
  if (value && !("topFixes" in value)) throw new Error("Expected legacy analysis");
  return value;
}

function legacySemantics(...args: Parameters<typeof validateContentSemantics>) {
  const result = validateContentSemantics(...args);
  if (!("topFixes" in result.analysis)) throw new Error("Expected legacy analysis");
  return { ...result, analysis: result.analysis };
}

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

describe("canonical content analysis (content-1.4.0)", () => {
  const fix = (i: number) => ({
    title: `고칠 것 ${i}`, observation: "관찰", steps: [`단계${i}-1`, `단계${i}-2`],
    expectedVisualEffect: "또렷해짐", estimatedSeconds: 60, confidence: "medium",
    region: "hair", metricRefs: ["hair_face_harmony"], featureRefs: ["skinTexture"],
  });
  const valid = {
    schemaVersion: LEGACY_CONTENT_SCHEMA_VERSION, status: "success", topFixesStatus: "complete",
    currentStyle: { styleIds: ["fresh"], evidence: ["밝은 톤"] }, tags: ["neujoh", "cheongryang"],
    styleRecommendations: [{ styleId: "nerd", reason: "단정함", actions: ["가르마 정리"], confidence: "medium" }],
    facialInsights: [], potentialUnlocks: [{ feature: "눈매", observation: "앞머리가 가림", action: "중앙 가르마", expectedVisualEffect: "선명해짐", estimatedSeconds: 30, confidence: "high", region: "eye" }],
    cameraAnalysis: { verdict: "mixed_factors", observations: ["조명 약함"], recommendations: ["빛 쪽으로"], limitations: [] },
    topFixes: [fix(1), fix(2), fix(3)],
    limitations: [],
  };
  const clone = () => structuredClone(valid) as any;
  const storedResult = (analysis: NonNullable<ReturnType<typeof validateLegacy>>) => ({
    analysis,
    ranking: { generated: analysis.topFixes.length, rules: 0, selected: analysis.topFixes.length, removed: [] },
    experimental: { categories: Object.fromEntries(["harmony", "skin", "styling", "vibe"]
      .map(key => [key, { level: 5, evidence: "사진에서 보이는 상태" }])) },
  });

  test("구 기록도 제외 후 같은 방법의 정상 후보를 보존한다", () => {
    const value = clone();
    const safe = { ...fix(1), category: "hair", title: "앞머리 넘겨봐", steps: ["앞머리를 옆으로 넘겨봐."] };
    value.topFixes = [{ ...safe, title: "볼에 색을 얹어봐", category: "makeup" },
      safe, { ...safe, steps: ["앞머리를 넘기고 볼에 색을 얹어봐."] }];
    const restored = readStoredContent(storedResult(validateLegacy(value)!))!;
    const projected = projectContent(restored, {
      genderPreference: "unspecified", preferredVibes: [], preferredCategories: [],
      excludedCategories: ["makeup"], makeupPreference: "unspecified",
    }, true);
    expect(recommendationsFor(projected.analysis).map(item => item.title)).toEqual([safe.title]);
    expect(projected.analysis.status).toBe("partial");
    expect(projected.analysis.styleRecommendations).toEqual([]);
    expect(projected.analysis.cameraAnalysis.recommendations).toEqual(["빛 쪽으로"]);
  });

  test("OD-02 관찰에 연결된 강한 한마디와 촬영 품질·신뢰도·점수 경계", () => {
    for (const [observation, region] of [
      // Owner 승인 반응이 있는 대상만 (렌즈 반사·립 번짐·화장·머리 가림은 승인 문구 없음)
      ["앞머리가 한쪽으로 쏠려요", "hair"], ["안경이 눈을 가려요", "eye"],
      ["입술에 각질이 보여요", "lip"],
    ]) {
      const v = clone();
      v.topFixes[0] = { ...fix(1), region, observation, confidence: "high" };
      const analysis = validateLegacy(v)!;
      const strong = verdictState(39, true, analysis);
      expect(strong.showLowMeme).toBe(true);
      expect(strong.summary).toBe(observation!);
      expect(strong.styleEvidence).toBe("밝은 톤");
      expect(strong.reaction).toBeTruthy();
      expect(verdictState(39, true, analysis, "female")).toEqual(strong);
      expect(verdictState(39, true, analysis, "male").reaction).toBeTruthy();
      // Owner 승인 문구가 대상당 1개뿐이라 구간별 반응이 같을 수 있다.
      const stored = storedResult(analysis);
      expect(verdictState(39, true, readStoredContent(stored)?.analysis ?? null)).toEqual(strong);
      const legacy = { ...v, schemaVersion: "content-1.3.0" };
      expect(verdictState(39, true, readStoredContent(legacy)?.analysis ?? null)).toEqual(strong);
      expect(verdictState(49, true, analysis).showLowMeme).toBe(true);
      expect(verdictState(50, true, analysis).showLowMeme).toBe(false);
      expect(verdictState(54, true, analysis).reaction).toEqual(verdictState(40, true, analysis).reaction);
      for (const score of [55, 64, 69, 70, 85]) expect(verdictState(score, true, analysis).reaction).toBeUndefined();
      expect(verdictState(20, false, analysis).showLowMeme).toBe(false);
      analysis.topFixes[0]!.confidence = "medium";
      expect(verdictState(20, true, analysis).showLowMeme).toBe(false);
    }
    const v = clone();
    v.cameraAnalysis = { ...v.cameraAnalysis, verdict: "camera_likely", observations: ["조명이 렌즈에 반사돼요"] };
    expect(verdictState(20, true, validateLegacy(v)).showLowMeme).toBe(true);
    expect(verdictState(20, true, null).showLowMeme).toBe(false);
    v.cameraAnalysis.verdict = "mixed_factors";
    v.topFixes[0] = { ...fix(1), observation: "안경 위로 앞머리가 겹쳐요", confidence: "high" };
    expect(verdictState(20, true, validateLegacy(v)).reaction).toBeUndefined(); // 승인 반응 없는 관찰은 만들지 않음
    for (const observation of [
      "안경", "립을 바르면 번져요", "앞머리가 가려진 듯해요", "안경에 빛이 반사되지 않아요",
      "앞머리 정리. 눈에 빛이 비쳐요", "조명이 눈을 가리지 않아요",
    ]) {
      v.topFixes[0] = { ...fix(1), observation, confidence: "high" };
      expect(verdictState(20, true, validateLegacy(v)).showLowMeme).toBe(false);
    }
  });

  test("F01 여성·미설정은 공통 반응, 남성은 기존 반응을 유지한다", () => {
    const v = clone();
    v.topFixes[0] = { ...fix(1), region: "lip", observation: "입술에 각질이 보여요", confidence: "high" };
    for (const count of [3, 1]) {
      v.topFixes = v.topFixes.slice(0, count);
      if (count === 1) v.status = v.topFixesStatus = "partial";
      const analysis = validateLegacy(v)!;
      const common = verdictState(20, true, analysis, null);
      expect(common.reaction).toContain("입술");
      expect(verdictState(20, true, analysis, "female")).toEqual(common);
      expect(verdictState(20, true, analysis)).toEqual(common);
      expect(verdictState(40, true, analysis, "female")).toEqual(verdictState(40, true, analysis, null));
      expect(verdictState(20, true, analysis, "male").reaction).toBe("입술 각질 뭐노 립밤 바르셈 젭알");
      const restored = readStoredContent(storedResult(analysis));
      expect(verdictState(20, true, restored?.analysis ?? null, "female")).toEqual(common);
      expect(verdictState(20, true, restored?.analysis ?? null, "male")).toEqual(verdictState(20, true, analysis, "male"));
    }
  });

  test("F02 관찰 주체와 판단을 함께 확인하고 선택한 근거를 그대로 요약한다", () => {
    const v = clone();
    const check = (observation: string, region = "hair") => {
      v.topFixes[0] = { ...fix(1), observation, region, confidence: "high" };
      return verdictState(20, true, validateLegacy(v), "male");
    };
    for (const text of [
      "앞머리는 단정하고 눈썹은 정리가 필요함", "앞머리는 단정하고 눈썹이 뭉쳐요",
      "앞머리가 단정하고 눈썹이 조금 정리되지 않았어요", "앞머리", "머리 세팅",
      "앞머리가 눈을 가려요 하지만 단정해요", "앞머리가 문제인지 모르겠어요",
    ]) {
      expect(check(text).reaction).toBeUndefined();
    }
    for (const text of ["안경 스타일이 자연스럽게 어울림", "안경에 빛이 자연스럽게 반사돼요",
      "안경이 잘 어울리고 조명이 반사돼요", "안경에 반사광이 있어요"]) {
      expect(check(text, "eye").reaction).toBeUndefined();
    }
    expect(check("앞머리가 눈을 가려요", "lip").reaction).toBeUndefined();
    expect(check("사진에서 앞머리 세팅 문제가 명확함").reaction).toContain("머리");
    const mixed = check("머리는 잘 정리됐지만 조명이 너무 밝음", "capture");
    expect(mixed.reaction).toContain("조명");
    expect(mixed.summary).toBe("조명이 너무 밝음");
    expect(check("조명이 부드럽게 비쳐요", "capture").reaction).toBeUndefined();
    expect(check("안경이 잘 어울리지만 조명이 너무 밝아요", "capture").summary).toBe("조명이 너무 밝아요");
    expect(check("앞머리가 단정하지만 눈썹이 뭉쳐요").reaction).toBeUndefined();
    expect(check("앞머리 세팅이 무너졌어요").reaction).toContain("머리");
    v.topFixes[1] = { ...fix(2), observation: "입술에 각질이 보여요", region: "lip", confidence: "high" };
    const selected = check("앞머리가 단정해요");
    expect(selected.reaction).toContain("입술");
    expect(selected.summary).toBe(v.topFixes[1].observation);
    expect(selected.styleEvidence).toBe("밝은 톤");
    expect(verdictState(20, true, null, "male").reaction).toBeUndefined();
    v.topFixes[1].confidence = "medium";
    v.cameraAnalysis = { ...v.cameraAnalysis, verdict: "camera_likely", observations: ["머리는 잘 정리됐지만 조명이 너무 밝음"] };
    expect(check("앞머리가 단정해요").summary).toBe("조명이 너무 밝음");
    v.cameraAnalysis.observations = ["조명이 부드럽게 비쳐요"];
    expect(check("앞머리가 단정해요").reaction).toBeUndefined();
  });

  test("F03 Rule-only와 Partial은 품질을 따르고 판독 불가·재촬영은 중립으로 표시한다", () => {
    const result = { score: 20, status: "provisional" as const, confidence: 0.85,
      lightingQuality: 0.45, poseQuality: 0.5, evaluation: null };
    expect(reliableVerdictCapture(result)).toBe(true);
    const v = clone();
    v.topFixes = [{ ...fix(1), observation: "앞머리가 한쪽으로 쏠려요", confidence: "high" }];
    v.status = v.topFixesStatus = "partial";
    const partial = validateLegacy(v)!;
    expect(reliableVerdictCapture(result, partial)).toBe(true);
    expect(verdictState(20, true, partial).showLowMeme).toBe(true);
    for (const changes of [
      { score: null }, { status: "retake" as const }, { confidence: 0.84 }, { lightingQuality: 0.44 },
      { poseQuality: 0.49 }, { lightingQuality: null }, { poseQuality: null },
      { evaluation: { scoring: { vlmStatus: "unassessable" } } },
    ]) {
      const reliable = reliableVerdictCapture({ ...result, ...changes }, partial);
      expect(reliable).toBe(false);
      expect(verdictState(20, reliable, partial).reaction).toBeUndefined();
    }
    const unavailable = { ...partial, status: "unassessable" as const, topFixesStatus: "unassessable" as const, topFixes: [] };
    expect(reliableVerdictCapture(result, unavailable)).toBe(false);
    expect(reliableVerdictCapture(result, { ...partial, topFixes: [],
      cameraAnalysis: { ...partial.cameraAnalysis, verdict: "insufficient_evidence" } })).toBe(false);
    expect(verdictState(20, true, unavailable).showLowMeme).toBe(false);
  });

  test("신규 분석의 구형 밈과 안전 위반은 항목 단위로 제거", () => {
    const v = clone();
    const banned = ["딸깍", "거제 야호", "야르", "밤티", "나가지 마", "집에 있으셈", "꼭 나가야됨?", "개똥손", "시술 함?", "아파 보여요"];
    for (const text of banned) {
      expect(isUnsafeText(text)).toBe(true);
      v.currentStyle.evidence = ["밝은 톤", text];
      expect(legacySemantics(v).analysis.currentStyle.evidence).toEqual(["밝은 톤"]);
    }
    for (const p of PHRASE_REGISTRY) expect(isUnsafeText(p.text)).toBe(false);
  });

  test("유효 응답 통과 (complete=3)", () => expect(validateLegacy(valid)).not.toBeNull());
  test("현재 버전의 topFixesStatus 누락 거부, 길이에서 파생", () => {
    const v = clone(); delete v.topFixesStatus;
    expect(validateLegacy(v)).toBeNull();
    expect(deriveTopFixesStatus(v.topFixes)).toBe("complete");
    expect(deriveTopFixesStatus([1])).toBe("partial");
    expect(deriveTopFixesStatus([])).toBe("unassessable");
  });
  test("partial 1~2개 허용, success+2개 거부, 상태-길이 불일치 거부", () => {
    const p = clone(); p.status = "partial"; p.topFixesStatus = "partial"; p.topFixes = p.topFixes.slice(0, 2);
    expect(validateLegacy(p)).not.toBeNull();
    const s = clone(); s.topFixes = s.topFixes.slice(0, 2); s.topFixesStatus = "partial";
    expect(validateLegacy(s)).toBeNull(); // success인데 2개
    const m = clone(); m.topFixesStatus = "partial";
    expect(validateLegacy(m)).toBeNull(); // complete 길이에 partial 표기
    const over = clone(); over.topFixes = [...over.topFixes, fix(4)];
    expect(validateLegacy(over)).toBeNull(); // 4개 초과
  });
  test("unassessable 0개 + 콘텐츠 배열 비움 강제", () => {
    const u = clone();
    u.status = "unassessable"; u.topFixesStatus = "unassessable"; u.topFixes = [];
    u.potentialUnlocks = []; u.styleRecommendations = []; u.tags = [];
    u.currentStyle = { styleIds: [], evidence: [] };
    u.limitations = ["얼굴이 프레임 밖"];
    expect(validateLegacy(u)).not.toBeNull();
    const bad = structuredClone(u); bad.topFixes = [fix(1)]; bad.topFixesStatus = "partial";
    expect(validateLegacy(bad)).toBeNull();
    const bad2 = structuredClone(u); bad2.tags = ["neujoh"];
    expect(validateLegacy(bad2)).toBeNull();
  });
  test("expectedScoreGain/totalExpectedScoreGain 필드 거부 (신규 계약)", () => {
    const a = clone(); a.topFixes[0].expectedScoreGain = { min: 1, max: 3 };
    expect(validateLegacy(a)).toBeNull();
    const b = clone(); b.totalExpectedScoreGain = { min: 2, max: 6 };
    expect(validateLegacy(b)).toBeNull();
  });
  test("허용 외 style/tag/region/metricRef/featureRef 거부", () => {
    expect(validateLegacy({ ...valid, tags: ["unknown-tag"] })).toBeNull();
    expect(validateLegacy({ ...valid, extra: 1 })).toBeNull();
    const r = clone(); r.topFixes[0].region = "이마";
    expect(validateLegacy(r)).toBeNull();
    const m = clone(); m.topFixes[0].metricRefs = ["nope"];
    expect(validateLegacy(m)).toBeNull();
    const f = clone(); f.topFixes[0].featureRefs = ["nope"];
    expect(validateLegacy(f)).toBeNull();
    const dup = clone(); dup.topFixes[0].metricRefs = ["hair_face_harmony", "hair_face_harmony"];
    expect(validateLegacy(dup)).toBeNull();
  });
  test("steps 1~4, estimatedSeconds 15~300, colorHex HEX, 중첩 additional 거부", () => {
    const one = clone(); one.topFixes[0].steps = ["하나만"];
    expect(validateLegacy(one)).not.toBeNull();
    const zero = clone(); zero.topFixes[0].steps = [];
    expect(validateLegacy(zero)).toBeNull();
    const five = clone(); five.topFixes[0].steps = ["1", "2", "3", "4", "5"];
    expect(validateLegacy(five)).toBeNull();
    for (const sec of [14, 301, 60.5]) {
      const v = clone(); v.topFixes[0].estimatedSeconds = sec;
      expect(validateLegacy(v)).toBeNull();
    }
    // colorHex는 region 라벨만으로는 유지되지 않는다(F10): 추천 문구에
    // 대응하는 구체적 색상명이 있어야 한다 (P1 R02).
    const hex = clone(); hex.topFixes[0].region = "outfit";
    hex.topFixes[0].title = "뮤트 로즈 상의 고르기"; hex.topFixes[0].colorHex = "#B4656F";
    expect(validateLegacy(hex)?.topFixes[0]?.colorHex).toBe("#B4656F");
    const ungroundedHex = clone(); ungroundedHex.topFixes[0].region = "outfit";
    ungroundedHex.topFixes[0].colorHex = "#B4656F";
    expect(legacySemantics(ungroundedHex).analysis.topFixes[0]?.colorHex).toBeUndefined();
    expect(validateLegacy(ungroundedHex)).toBeNull();
    const badHex = clone(); badHex.topFixes[0].colorHex = "red";
    expect(validateLegacy(badHex)).toBeNull();
    const nested = clone(); nested.topFixes[0].extra = 1;
    expect(validateLegacy(nested)).toBeNull();
    const blank = clone(); blank.topFixes[0].title = "   ";
    expect(validateLegacy(blank)).toBeNull();
  });
  test("cache key에 추구미·metricContextHash 반영", () => {
    expect(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: "nerd" }))
      .not.toBe(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: null }));
    expect(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: null, metricContextHash: "sha256:a" }))
      .not.toBe(contentCacheKeyMaterial({ photoHash: "h", modelIdentity: "m", desiredStyleId: null }));
  });
  test("프롬프트: 점수 상승 계약 없음, 상태 계약 명시", () => {
    const prompt = buildContentPrompt("nerd", null);
    for (const guest of [false, true]) {
      const userPrompt = buildContentPrompt("nerd", null, guest);
      expect(userPrompt).toContain("밈은 앱에서 따로 붙여");
      expect(userPrompt).toContain("헤어, 안경, 메이크업, 입술 표현, 조명");
      expect(userPrompt).toContain("주접, 속어, 농담");
      expect(userPrompt).not.toContain("개씹상타치");
      expect(userPrompt).not.toContain("립밤 하나면");
    }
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
    schemaVersion: LEGACY_CONTENT_SCHEMA_VERSION, status: "success", topFixesStatus: "complete",
    currentStyle: { styleIds: ["fresh"], evidence: ["밝은 톤"] }, tags: ["neujoh"],
    styleRecommendations: [], facialInsights: [], potentialUnlocks: [],
    cameraAnalysis: { verdict: "no_major_issue", observations: [], recommendations: [], limitations: [] },
    topFixes: [fix(1), fix(2), fix(3)], limitations: [],
  };
  const clone = () => structuredClone(valid) as any;
  test("snapshot에 없는 ref는 ref만 제거", () => {
    expect(validateLegacy(valid, context)).not.toBeNull();
    const badMetric = clone(); badMetric.topFixes[0].metricRefs = ["skin_finish"]; // 레지스트리엔 있으나 snapshot엔 없음
    expect(validateLegacy(badMetric, context)).toBeNull();
    expect(legacySemantics(badMetric, context).analysis.topFixes[0]?.metricRefs).toBeUndefined();
    expect(validateLegacy(badMetric)).not.toBeNull(); // context 없으면 레지스트리만
    const badFeature = clone(); badFeature.topFixes[0].featureRefs = ["redness"];
    expect(validateLegacy(badFeature, context)).toBeNull();
    expect(legacySemantics(badFeature, context).analysis.topFixes[0]?.featureRefs).toBeUndefined();
  });
  test("중복 행동 제거 + 상태 강등 (warning)", () => {
    const dup = clone(); dup.topFixes[2] = { ...fix(1) };
    const result = legacySemantics(dup as any, context);
    expect(result.ok).toBe(true);
    expect(result.analysis.topFixes.length).toBe(2);
    expect(result.analysis.topFixesStatus).toBe("partial");
    expect(result.analysis.status).toBe("partial");
    expect(result.issues.some((i) => i.code === "DUPLICATE_ACTION_REMOVED")).toBe(true);
    expect(validateLegacy(dup, context)).toBeNull();
  });
  test("근거 없는 점수 상승 문구는 해당 항목만 제거", () => {
    for (const phrase of ["고치면 +3점 예상", "점수가 5점 상승해요", "2~4점 올라갑니다", "점수 상승 보장"]) {
      const v = clone(); v.topFixes[0].expectedVisualEffect = phrase;
      expect(validateLegacy(v, context)).toBeNull();
      expect(legacySemantics(v, context).analysis.topFixes.length).toBe(2);
    }
    const ok = clone(); ok.topFixes[0].expectedVisualEffect = "윤곽이 또렷해 보이고 분위기가 정돈돼요";
    expect(validateLegacy(ok, context)).not.toBeNull();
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

describe("content-1.5.0 통합 추천", () => {
  const hair = {
    region: "hair", category: "hair", title: "앞머리 옆으로 넘겨봐",
    observation: "앞머리가 눈썹을 덮고 있어.", steps: ["앞머리를 옆으로 넘겨봐."],
    recommendationReason: "눈썹 위의 공간이 열려.", expectedVisualEffect: "눈매가 더 또렷해 보여.",
    timing: "now", estimatedSeconds: 30, confidence: "high", limitations: null, colorHex: null,
  };
  const brow = {
    ...hair, region: "brow", category: "brow", title: "눈썹 산 낮춰봐",
    observation: "눈썹 산이 높고 꼬리가 가늘어.", steps: ["눈썹 산 아래를 펜슬로 채워."],
    recommendationReason: "눈썹과 안경 윗선이 나란해져.", expectedVisualEffect: "차분해 보일 수 있어.",
    timing: "later", estimatedSeconds: null,
  };
  const frame = {
    ...brow, region: "glasses", category: "fashion", title: "가로로 긴 테를 써봐",
    observation: "눈썹과 안경 윗선이 나란해 보여.", steps: ["안경 윗선이 눈썹과 나란한 테를 골라."],
    recommendationReason: "눈 밑에 가로선이 생겨.", expectedVisualEffect: "세로로 긴 느낌이 줄어들 수 있어.",
    confidence: "medium", limitations: "정면 사진에서 보이는 인상이야.",
  };
  const lip = {
    ...hair, region: "lip", category: "lip", title: "뮤트 로즈 립 발라봐",
    observation: "입술 색이 연하게 보여.", steps: ["뮤트 로즈를 입술 중앙에 톡톡 찍어."],
    recommendationReason: "셔츠의 차분한 색과 잘 맞아.", expectedVisualEffect: "입술에 은은하게 색이 돌아.",
    colorHex: "#B4656F",
  };
  const score = { level: 7, evidence: "눈썹과 안경 윗선이 나란해 보여." };
  const input = {
    analysis: {
      schemaVersion: CONTENT_SCHEMA_VERSION, status: "assessable", recommendations: [hair, lip, brow, frame],
      currentStyle: { styleIds: [], evidence: [] }, styleRecommendations: [], tags: [], limitations: [],
      cameraAnalysis: { verdict: "no_major_issue", observations: [], recommendations: [], limitations: [] },
    },
    experimental: { categories: { harmony: { ...score, scope: "harmony", improvement: "둥근 테도 써봐." },
      skin: { level: 9, scope: "skin", evidence: "양 볼의 피부 톤이 고르게 보여." },
      styling: { ...score, scope: "styling" }, vibe: { level: 7, scope: "vibe", evidence: "전체 분위기가 차분해 보여." } } },
  };
  const profile = {
    genderPreference: "unspecified" as const, preferredVibes: [], preferredCategories: [],
    excludedCategories: ["brow"], makeupPreference: "none" as const, availableTimeSeconds: 20,
  };
  test("W1 · 실제 상태와 방향, 신뢰도, 제외 설정을 모두 만족한 문구만 선택한다", () => {
    const analysis = { ...lunaContentSchema.parse(input).analysis, status: "partial" as const };
    const general = verdictPoolFor(76, "male");
    expect(verdictPoolFor(76, "male", analysis)).toEqual(general);
    for (const id of ["frame", "neat", "eyeDown"] as const) {
      expect(verdictPoolFor(76, "male", { ...analysis, facts: [{ id, confidence: "high" }] })).toEqual(general);
    }
    const wide = { ...analysis, facts: [{ id: "wide", confidence: "high" }] } as const;
    const verified = { ...wide, facts: [...wide.facts] };
    const args = { measurementId: "m", score: 76, gender: "male" as const, analysis: verified };
    expect(verdictTextFor(args)).toBe("너 그 안경 진짜 좋아한다");
    expect(verdictTextFor({ ...args, reliableCapture: false })).toBe("");
    expect(verdictPoolFor(76, "male", verified, { ...profile, excludedCategories: ["fashion"] })).toEqual(general);
    expect(verdictPoolFor(76, "male", { ...analysis, facts: [{ id: "wide", confidence: "medium" }] })).toEqual(general);
    expect(verdictPoolFor(76, "male", { ...verified, cameraAnalysis: {
      ...verified.cameraAnalysis, verdict: "insufficient_evidence",
    } })).toEqual(general);
    expect(verdictPoolFor(60, "male", { ...analysis, facts: [{ id: "glare", confidence: "high" }] }))
      .toEqual(verdictPoolFor(60, "male"));
    expect(verdictPoolFor(45, "male", { ...analysis, facts: [{ id: "lipFlakes", confidence: "high" }] }, profile))
      .toEqual(verdictPoolFor(45, "male"));
  });

  test("1.5 저장본의 이마와 앞머리 관찰은 W6 충돌 규칙과 독립적으로 복원한다", () => {
    const raw = materializeContent(lunaProviderSchema.parse({ ...input, analysis: {
      ...input.analysis, recommendations: [], facts: [{ id: "forehead", confidence: "high" }, { id: "fringe", confidence: "high" }],
    } }));
    const saved = validateNewContent({ ...raw, analysis: { ...raw.analysis, status: "partial" },
      ranking: { generated: 0, selected: 0, rules: 0, removed: [] } }, { features: {}, metrics: {} }, [], null);
    expect(saved).toBeTruthy();
    expect(readStoredContent(saved)?.analysis).toMatchObject({ facts: raw.analysis.facts });
  });

  test("P1-03 · 1.5 저장본의 신규 충돌 쌍은 원본 그대로 복원하고 projection에서만 제한한다", () => {
    const raw = materializeContent(lunaProviderSchema.parse({ ...input, analysis: {
      ...input.analysis, recommendations: [],
    } }));
    const saved = validateNewContent({ ...raw, analysis: { ...raw.analysis, status: "partial" },
      ranking: { generated: 0, selected: 0, rules: 0, removed: [] } }, { features: {}, metrics: {} }, [], null)!;
    for (const pair of [["straight", "arch"], ["cover", "alignedFrame"]] as const) {
      const stored = structuredClone(saved) as typeof saved & { analysis: { facts?: unknown } };
      stored.analysis.facts = pair.map(id => ({ id, confidence: "high" }));
      stored.analysis.currentStyle.evidence = pair.map(id => faceFacts[id].observation);
      // 신규 입력·캐시 경계는 현재 충돌 규칙으로 거부한다.
      expect(validateContentResult(stored)).toBeNull();
      expect(validateNewContent(stored, { features: {}, metrics: {} }, [], null)).toBeNull();
      // 저장 당시 계약으로 원본·점수·provenance를 바꾸지 않고 복원한다.
      const restored = readStoredContent(stored)!;
      expect(restored.analysis).toEqual(stored.analysis);
      expect(restored.experimental).toEqual(stored.experimental);
      // 현재 노출 정책은 표시 복사본에서만 양쪽 관찰과 근거 문장을 제한한다.
      const projected = projectContent(restored, null);
      expect(projected.analysis).toMatchObject({ facts: [] });
      expect(projected.analysis.currentStyle.evidence).toEqual([]);
      expect(projected.experimental).toEqual(stored.experimental);
    }
    // 저장 당시에도 상충이던 쌍은 복구하지 않는다.
    const legacyConflict = structuredClone(saved) as typeof saved & { analysis: { facts?: unknown } };
    legacyConflict.analysis.facts = [{ id: "eyeUp", confidence: "high" }, { id: "eyeDown", confidence: "high" }];
    expect(readStoredContent(legacyConflict)).toBeNull();
    // 신규 provider 입력의 충돌 관찰은 부분 구제에서 양쪽 모두 제외한다.
    const provider = { ...input, analysis: { ...input.analysis, recommendations: [],
      facts: [{ id: "straight", confidence: "high" }, { id: "arch", confidence: "high" }] } };
    expect(lunaProviderSchema.safeParse(provider).success).toBe(false);
    expect(salvageProviderContent(provider, null)?.analysis.facts).toEqual([]);
  });

  test("P1-01/02 · 근거 분류는 registry를 따르고 금지 근거는 level·집계에서 차단한다", () => {
    // 프롬프트대로 고른 허용 근거는 문장 키워드 주제와 달라도 level을 유지한다.
    for (const [key, evidence] of [
      ["harmony", faceFacts.forehead.observation],
      ["harmony", faceFacts.lipPale.observation],
      ["styling", faceFacts.earrings.observation],
      ["vibe", faceFacts.style.observation],
      ["styling", faceFacts.mood.observation],
      // 중심축 관찰의 코끝 랜드마크 언급은 코끝 판단이 아니다.
      ["harmony", faceFacts.axis.observation],
    ] as const) {
      const salvaged = salvageLunaContent({ ...input, experimental: { categories: {
        ...input.experimental.categories, [key]: { level: 6, scope: key, evidence },
      } } })!;
      expect(salvaged.experimental.categories[key]).toMatchObject({ level: 6, scope: key, evidence });
    }
    // 금지 차원과 다른 카테고리로 분류된 등록 근거는 level을 만들지 않는다.
    for (const [key, evidence] of [
      ["harmony", faceFacts.tip.observation],
      ["harmony", faceFacts.philtrum.observation],
      ["harmony", faceFacts.browGap.observation],
      ["harmony", faceFacts.longFace.observation],
      ["harmony", "코끝이 둥글어 보여."],
      ["skin", faceFacts.arch.observation],
    ] as const) {
      const salvaged = salvageLunaContent({ ...input, experimental: { categories: {
        ...input.experimental.categories, [key]: { level: 6, scope: key, evidence },
      } } })!;
      expect(salvaged.experimental.categories[key]).toMatchObject({
        level: null, scope: "mixed", evidence: "판단 근거가 부족해요.",
      });
    }
    // 1.5 저장본의 금지 근거 level은 원본을 보존해 복원하고 projection과
    // 신규 집계에서만 점수 연결을 끊는다.
    const raw = materializeContent(lunaProviderSchema.parse({ ...input, analysis: {
      ...input.analysis, recommendations: [],
    } }));
    const saved = validateNewContent({ ...raw, analysis: { ...raw.analysis, status: "partial" },
      ranking: { generated: 0, selected: 0, rules: 0, removed: [] } }, { features: {}, metrics: {} }, [], null)!;
    const stored = structuredClone(saved);
    stored.experimental!.categories.harmony = {
      level: 3, scope: "harmony", evidence: faceFacts.longFace.observation, improvement: null,
    };
    expect(validateNewContent(stored, { features: {}, metrics: {} }, [], null)).toBeNull();
    const restored = readStoredContent(stored)!;
    expect(restored.experimental?.categories.harmony.level).toBe(3);
    expect(projectContent(restored, null).experimental?.categories.harmony).toMatchObject({
      level: null, scope: "mixed", evidence: "판단 근거가 부족해요.",
    });
    const scored = scoreContent({ score: 65 } as Parameters<typeof scoreContent>[0], stored, "test", "test");
    expect(scored.scored?.categoryScores.harmony).toBeNull();
    expect(scored.scored?.complete).toBe(false);
  });

  test("W4 · 측정과 사진 상태가 뒷받침하는 행동만 부분 구제·통합·저장·복원한다", () => {
    const context = { snapshotId: "m", modelVersion: "test", metrics: {}, features: {}, limitations: [],
      faceSpans: { upper: 0.3, middle: 0.4, lower: 0.3 } };
    const card = (id: "wide" | "arch" | "middle" | "lipFlakes") => {
      const fact = faceFacts[id];
      const category = { wide: "fashion", arch: "brow", middle: "hair", lipFlakes: "lip" }[id];
      const later = id === "wide";
      return { region: fact.region, category, observation: fact.observation, timing: later ? "later" : "now",
        estimatedSeconds: later ? null : 30, confidence: "high", limitations: id === "middle" ? "정면 사진에서 보이는 인상이야." : null,
        colorHex: null, actions: [{ type: fact.action, category }] };
    };
    const frameCard = { ...card("wide"), observation: faceFacts.frame.observation,
      actions: [{ type: "roundFrame", category: "fashion" }] };
    const withFrame = (facts: { id: string; confidence: string }[]) => validateContentSemantics(
      { ...materializeContent(lunaProviderSchema.parse({ ...input, analysis: {
        ...input.analysis, facts, recommendations: [frameCard],
      } })).analysis, status: "partial" }, context).analysis;
    expect(recommendationsFor(withFrame([{ id: "wide", confidence: "high" }]))).toHaveLength(0);
    expect(recommendationsFor(withFrame([{ id: "frame", confidence: "medium" }]))).toHaveLength(0);
    expect(recommendationsFor(withFrame([{ id: "frame", confidence: "high" }]))).toHaveLength(1);
    const ids = ["wide", "arch", "middle", "lipFlakes"] as const;
    const payload = { ...input, analysis: { ...input.analysis, recommendations: ids.map(card),
      facts: ids.map(id => ({ id, confidence: "high" })) } };
    const raw = materializeContent(lunaProviderSchema.parse(payload));
    const candidate = { ...raw.analysis, status: "partial" as const };
    const valid = validateContentSemantics(candidate, context).analysis;
    if (!("recommendations" in valid)) throw new Error("expected unified");
    expect(valid.recommendations.map(item => item.region)).toEqual(["glasses", "brow", "midface", "lip"]);
    const step = valid.recommendations[2]!.steps[0]!;
    const ungrounded = { ...candidate, styleRecommendations: [
      { styleId: "nerd", reason: "눈썹 산이 높고 꼬리가 가늘어.", actions: [step], confidence: "high" as const },
    ] };
    expect(validateContentSemantics(ungrounded, context).analysis.styleRecommendations).toEqual([]);
    const unmeasured = validateContentSemantics(candidate).analysis;
    expect(recommendationsFor(unmeasured).map(item => item.region)).toEqual(["glasses", "brow", "lip"]);
    const partial = salvageProviderContent({ ...payload, analysis: { ...payload.analysis, recommendations: [
      ...payload.analysis.recommendations, { ...card("arch"), observation: "눈썹이 안 보여." },
    ] } }, null, context)!;
    expect(partial.analysis.recommendations).toHaveLength(4);
    const removed: string[] = [];
    finalizeRecommendations(valid, [], context, null, removed);
    expect(valid.recommendations.at(-1)?.region).toBe("glasses");
    const saved = validateNewContent({ ...raw, analysis: valid,
      ranking: { generated: 4, selected: 4, rules: 0, removed } }, context, [], null)!;
    const restored = readStoredContent(saved, context)!;
    expect(restored.analysis).toEqual(saved.analysis);
    const projected = projectContent(restored, { ...profile, excludedCategories: ["hair", "fashion", "brow"] }, true, context.faceSpans);
    expect(recommendationsFor(projected.analysis)).toHaveLength(0);
    expect(projected.analysis).toMatchObject({ facts: payload.analysis.facts });
    expect(projected.experimental?.categories.harmony.level).toBe(7);
    const restoredWithoutMeasurement = readStoredContent(saved)!;
    expect(recommendationsFor(restoredWithoutMeasurement.analysis).map(item => item.region))
      .toEqual(valid.recommendations.filter(item => item.region !== "midface").map(item => item.region));
    expect(restoredWithoutMeasurement.experimental).toEqual(saved.experimental);
    expect(projectContent(saved, null).analysis).toEqual(restoredWithoutMeasurement.analysis);
    const altered = { ...valid, facts: [{ id: "wide", confidence: "medium" }] };
    expect(validateContentAnalysis(altered, context)).toBeNull();
  });

  test("신규 행동은 원문 전체를 검증하고 복원 시에도 현재 제외 정책을 다시 적용한다", () => {
    const prefs = { ...profile, excludedCategories: [], availableTimeSeconds: null };
    const context = { snapshotId: "snap", modelVersion: "test", metrics: {}, features: {}, limitations: [] };
    type ProviderCard = ReturnType<typeof lunaProviderSchema.parse>["analysis"]["recommendations"][number];
    const card: ProviderCard = {
      region: "hair", category: "hair", observation: hair.observation, timing: "now",
      estimatedSeconds: 30, confidence: "high", colorHex: null, limitations: null,
      actions: [{ type: "sweepBangs", category: "hair" }],
    };
    const lift: ProviderCard = { ...card, actions: [{ type: "liftBangs", category: "hair" }] };
    const mixed = { ...card, actions: [...card.actions, { type: "fillBrow", category: "brow" }] };
    const blocked = { ...input, analysis: { ...input.analysis, recommendations: [
      { ...card, recommendationReason: "앞머리를 넘긴 다음 그 자리에 색을 입혀." },
      { ...card, actions: [{ type: "roseLip", category: "hair" }] },
      { ...card, observation: "앞머리가 눈썹을 덮고 있어. 이어 볼에 색을 입혀." },
      { ...card, actions: [...card.actions, ...lift.actions, ...mixed.actions.slice(1)] },
      mixed, card, lift,
    ] } };
    expect(lunaProviderSchema.safeParse(blocked).success).toBe(false);
    const rescued = salvageProviderContent(blocked, prefs)!;
    expect(rescued.analysis.recommendations).toEqual([card, lift]);
    const raw = materializeContent(rescued);
    const analysis = applyContentExclusions(validateContentSemantics({ ...raw.analysis, status: "partial" }).analysis, prefs);
    if (!("recommendations" in analysis)) throw new Error("expected unified");
    finalizeRecommendations(analysis, [], context, prefs, []);
    const envelope = { ...raw, analysis, ranking: { generated: 2, selected: 2, rules: 0, removed: [] } };
    const saved = validateNewContent(envelope, context, [], prefs)!;
    expect(saved.analysis.status).toBe("partial");
    expect(recommendationsFor(saved.analysis).map(item => item.steps)).toEqual([hair.steps, ["앞머리를 눈썹 위로 올려봐."]]);
    for (const extra of [{ steps: ["앞머리를 넘기며 볼에 색을 입혀."] }, { actions: undefined },
      { expectedVisualEffect: "차분해 보이도록 볼에 색을 입혀." }, { observation: "눈썹 산이 높아 보여. confidence=0.91" }]) {
      expect(validateNewContent({ ...envelope, analysis: { ...analysis,
        recommendations: [{ ...analysis.recommendations[0], ...extra }, analysis.recommendations[1]] } }, context, [], prefs)).toBeNull();
    }
    for (const guest of [false, true]) {
      const visible = projectContent(readStoredContent(saved, context)!, { ...prefs, excludedCategories: ["hair"] }, guest);
      expect(recommendationsFor(visible.analysis)).toHaveLength(0);
      expect(visible.analysis.currentStyle.evidence).toContain(hair.observation);
      expect(visible.experimental?.categories.skin.level).toBe(9);
    }
  });

  test("신규 응답에서 기존 근거 5개와 제외 또는 부분 구제된 카드의 관찰을 함께 저장한다", () => {
    const context = { snapshotId: "snap", modelVersion: "test", metrics: {}, features: {}, limitations: [] };
    const prefs = { ...profile, excludedCategories: ["hair"], availableTimeSeconds: null };
    const evidence = [faceFacts.red, faceFacts.eyeUp, faceFacts.neat, faceFacts.noseWidth, faceFacts.frame]
      .map(fact => fact.observation);
    const card = { region: "hair", category: "hair", observation: hair.observation, timing: "now",
      estimatedSeconds: 30, confidence: "high", colorHex: null, limitations: null,
      actions: [{ type: "sweepBangs", category: "hair" }] };
    const payload = { ...input, analysis: { ...input.analysis, currentStyle: { styleIds: [], evidence },
      recommendations: [card] } };
    const invalid = { ...payload, analysis: { ...payload.analysis, recommendations: [{ ...card, actions: [] }] } };
    const mismatched = { ...payload, analysis: { ...payload.analysis, recommendations: [
      { ...card, observation: faceFacts.flat.observation },
    ] } };
    const overflow = [faceFacts.cover, faceFacts.style, faceFacts.eyeBalance, faceFacts.browGap, faceFacts.even, faceFacts.lipFull]
      .map(fact => fact.observation);
    const oversized = [1, 5, 6].map(count => ({ ...payload, analysis: {
      ...payload.analysis, currentStyle: { styleIds: [], evidence: [...evidence, ...overflow.slice(0, count)] },
    } }));
    const cases = [
      { provider: salvageProviderContent(invalid, prefs, context)!, profile: prefs, observation: hair.observation },
      { provider: lunaProviderSchema.parse(payload), profile: prefs, observation: hair.observation },
      { provider: lunaProviderSchema.parse(mismatched), profile: null, observation: faceFacts.flat.observation },
      ...oversized.map(raw => {
        expect(lunaProviderSchema.safeParse(raw).success).toBe(false);
        return { provider: salvageProviderContent(raw, prefs, context)!, profile: prefs, observation: hair.observation };
      }),
    ];
    for (const { provider, profile, observation } of cases) {
      const raw = materializeContent(salvagedProviderSchema.parse(provider));
      const semantic = validateContentSemantics({ ...raw.analysis, status: "partial" }, context);
      const analysis = userAnalysis(semantic.analysis, profile);
      if (!("recommendations" in analysis)) throw new Error("expected unified");
      expect(analysis.currentStyle.evidence).toEqual([...evidence, observation]);
      expect(analysis.recommendations).toHaveLength(0);
      const result = { ...raw, analysis,
        ranking: { generated: raw.analysis.recommendations.length, selected: 0, rules: 0, removed: [] } };
      const saved = validateNewContent(result, context, [], profile);
      expect(saved).not.toBeNull();
      expect(readStoredContent(saved, context)?.analysis).toEqual(analysis);
    }
    const rejected = { ...payload, analysis: { ...payload.analysis, recommendations:
      overflow.slice(0, 5).map(observation => ({ ...card, observation, actions: [] })),
    } };
    const salvaged = salvageProviderContent(rejected, prefs, context)!;
    expect(salvaged.analysis.currentStyle.evidence).toEqual([...evidence, ...overflow.slice(0, 5)]);
    expect(lunaProviderSchema.safeParse(salvaged).success).toBe(false);
    expect(salvagedProviderSchema.safeParse(salvaged).success).toBe(true);
    const raw = materializeContent(salvaged);
    const saved = validateNewContent({ ...raw, analysis: { ...raw.analysis, status: "partial" },
      ranking: { generated: 0, selected: 0, rules: 0, removed: [] } }, context, [], prefs);
    expect(readStoredContent(saved, context)?.analysis.currentStyle.evidence).toEqual(salvaged.analysis.currentStyle.evidence);
  });

  test("원시 근거는 신규 level을 구제하지 않으며 저장된 점수와 원본은 보존한다", () => {
    const evidence = "양 볼의 피부 톤이 고르게 보여. rednessAreaRatio=0.27";
    const raw = { ...input, analysis: { ...input.analysis, recommendations: [] },
      experimental: { categories: { ...input.experimental.categories, skin: { level: 9, scope: "skin", evidence } } } };
    expect(lunaProviderSchema.safeParse(raw).success).toBe(false);
    const rescued = salvageProviderContent(raw, null)!;
    expect(rescued.experimental.categories.skin.level).toBeNull();
    expect(rescued.experimental.categories.harmony.level).toBe(7);
    const vibe = { level: 7, scope: "vibe" as const, evidence: "턱선이 또렷해 보여." };
    const saved = readStoredContent({ ...raw, analysis: { ...raw.analysis, status: "partial" },
      experimental: { categories: { ...raw.experimental.categories, vibe } },
      ranking: { generated: 0, selected: 0, rules: 0, removed: [] } })!;
    for (const guest of [false, true]) {
      const visible = projectContent(saved, null, guest);
      expect(contentResultSchema.safeParse(visible).success).toBe(true);
      expect(visible.experimental?.categories.skin).toMatchObject({ level: null, scope: "mixed", evidence: "판단 근거가 부족해요." });
      expect(visible.experimental?.categories.harmony).toMatchObject({ ...score, scope: "harmony" });
      // 분류 불일치 근거의 level은 projection에서 유효하게 남지 않지만,
      // 유효한 관찰 문장 자체는 사실 관찰로 보존한다 (과잉 삭제 금지).
      expect(visible.experimental?.categories.vibe).toMatchObject({ level: null, scope: "mixed", evidence: "턱선이 또렷해 보여." });
    }
    expect(saved.experimental?.categories.skin.evidence).toBe(evidence);
    expect(saved.experimental?.categories.vibe).toEqual(vibe);
  });

  test("P1-01 · level-null limitation 문장은 교체되지 않고 유효한 결과가 거부되지 않는다", () => {
    const raw = materializeContent(lunaProviderSchema.parse({ ...input, analysis: {
      ...input.analysis, recommendations: [],
    } }));
    const saved = validateNewContent({ ...raw, analysis: { ...raw.analysis, status: "partial" },
      ranking: { generated: 0, selected: 0, rules: 0, removed: [] } },
      { features: {}, metrics: {} }, [], null)!;
    const limited = structuredClone(saved);
    limited.experimental!.categories.skin = {
      level: null, scope: "mixed", evidence: "조명 약함", improvement: null,
    };
    // projection이 limitation 문장을 바꾸면 저장 경계의 동일성 검사에서
    // 유효한 Luna 결과 전체가 거부된다. 문장은 그대로 보존돼야 한다.
    for (const guest of [false, true]) {
      expect(projectContent(limited, null, guest).experimental?.categories.skin)
        .toMatchObject({ level: null, scope: "mixed", evidence: "조명 약함" });
    }
    expect(validateNewContent(limited, { features: {}, metrics: {} }, [], null))
      .not.toBeNull();
    expect(readStoredContent(limited)?.experimental?.categories.skin.evidence)
      .toBe("조명 약함");
  });

  test("Rule 측정 근거는 확인한 지표로 설명하고 실행 시간은 보존한다", () => {
    const metric = { score: 60, reliability: 0.9, status: "available", visibility: "observed" };
    const snapshot = {
      measurementId: "snap", modelVersion: "test", engine: "basic", limitations: [],
      adviceMetrics: [
        { ...metric, metricId: "skin_tone_presentation", featureRefs: ["rednessAreaRatio"] },
        { ...metric, metricId: "skin_texture_presentation", featureRefs: ["blemishAreaRatio"] },
      ],
      features: { rednessAreaRatio: { value: 0.13, reliability: 0.9 }, blemishAreaRatio: { value: 0.05, reliability: 0.9 } },
    } as unknown as Parameters<typeof ruleFixes>[0];
    expect(ruleFixes(snapshot, { ...profile, availableTimeSeconds: null }, 0.9)).toEqual([]);
    const makeup = { ...profile, makeupPreference: "regular" as const, availableTimeSeconds: null };
    const rules = ruleFixes(snapshot, makeup, 0.9);
    expect(rules[0]?.observation).toBe("사진 속 붉은 영역이 넓어.");
    expect(rules[0]?.steps[0]).toContain("컨실러");
    expect(rules[0]?.estimatedSeconds).toBe(60);
    expect(rules[0]?.actions?.map(action => action.category)).toEqual(["makeup", "makeup", "makeup"]);
    const prefs = { ...makeup, excludedCategories: ["makeup"] };
    expect(allowedRecommendation(rules[0]!, prefs)).toBe(false);
    const context = adviceContext(snapshot);
    const provider = lunaProviderSchema.parse({ ...input, analysis: { ...input.analysis, recommendations: [{
      region: "hair", category: "hair", observation: hair.observation, timing: "now",
      estimatedSeconds: 30, confidence: "high", colorHex: null, limitations: null,
      actions: [{ type: "sweepBangs", category: "hair" }],
    }] } });
    const raw = materializeContent(provider);
    const analysis = applyContentExclusions(validateContentSemantics({ ...raw.analysis, status: "partial" }).analysis, prefs);
    if (!("recommendations" in analysis)) throw new Error("expected unified");
    const removed: string[] = [];
    finalizeRecommendations(analysis, rules, context, prefs, removed);
    expect(analysis.recommendations.map(item => item.category)).toEqual(["hair"]);
    const envelope = { ...raw, analysis, ranking: { generated: 1, selected: 1, rules: 1, removed } };
    expect(validateNewContent(envelope, context, [], prefs)).not.toBeNull();
    finalizeRecommendations(analysis, rules, context, { ...prefs, excludedCategories: [] }, []);
    expect(analysis.recommendations.map(item => item.category).sort()).toEqual(["hair", "makeup"]);
    const combined = { ...envelope, ranking: { ...envelope.ranking, selected: 2 } };
    expect(validateNewContent(combined, context, [], prefs)).toBeNull();
    expect(validateNewContent(combined, context, [], { ...prefs, excludedCategories: [] })).not.toBeNull();
  });

  test("단일 provider 배열 → 우선순위 → 저장·복원 → 표시용 필터", () => {
    const raw = lunaContentSchema.parse(input);
    expect(lunaContentSchema.safeParse({ ...input, analysis: { ...input.analysis, topFixes: [] } }).success).toBe(false);
    const { analysis } = validateContentSemantics({ ...raw.analysis, status: "partial" });
    if (!("recommendations" in analysis)) throw new Error("Expected unified analysis");
    finalizeRecommendations(analysis, [], {
      snapshotId: "snap", modelVersion: "test", metrics: {}, features: {}, limitations: [],
    }, null, []);
    const envelope = { analysis, experimental: raw.experimental,
      ranking: { generated: 4, rules: 0, selected: 4, removed: [] } };
    const saved = validateContentResult(envelope)!;
    expect(readStoredContent(saved)).toEqual(saved);
    expect(analysis.status).toBe("success");
    expect(analysis.recommendations.map(r => r.timing)).toEqual(["now", "now", "later", "later"]);
    expect(analysis.recommendations.find(r => r.region === "lip")?.colorHex).toBe("#B4656F");
    const projected = projectContent(saved, profile);
    expect(recommendationsFor(projected.analysis).map(r => r.region)).toEqual(["glasses"]);
    expect(projected.analysis.status).toBe("partial");
    expect(recommendationsFor(saved.analysis)).toHaveLength(4);
    expect(validateContentResult({ ...envelope, ranking: { ...envelope.ranking, selected: 3 } })).toBeNull();
    expect(validateContentAnalysis({ ...analysis, facialInsights: [] })).toBeNull();
  });

  test("제외와 시간 제한을 통과한 뒤에만 중복 처리하고 서로 다른 효과는 보존", () => {
    const short = { ...lunaContentSchema.parse(input).analysis.recommendations[0]!, estimatedSeconds: 15 };
    const distinct = { ...short, expectedVisualEffect: "이마가 더 넓어 보여." };
    const raw = { ...input, analysis: { ...input.analysis, recommendations: [
      { ...short, category: "brow" }, hair, short, { ...short, estimatedSeconds: null }, distinct,
    ] } };
    const result = salvageLunaContent(raw)!;
    const semantic = validateContentSemantics({ ...result.analysis, status: "partial" });
    const filtered = applyContentExclusions(semantic.analysis, profile);
    if (!("recommendations" in filtered)) throw new Error("expected unified");
    const context = { snapshotId: "snap", modelVersion: "test", metrics: {}, features: {}, limitations: [] };
    finalizeRecommendations(filtered, [], context, profile, []);
    expect(filtered.recommendations).toEqual([short, distinct]);
    expect(validateContentAnalysis({ ...filtered, recommendations: [short, short] })).toBeNull();
    const unknown = { ...short, estimatedSeconds: null };
    filtered.recommendations = [unknown, short];
    finalizeRecommendations(filtered, [], context, null, []);
    expect(filtered.recommendations).toEqual([short]);
  });

  test("단계별 제외는 관찰 부위와 분리하고 복합·오분류·미분류 행동을 보류한다", () => {
    const prefs = { ...profile, excludedCategories: [], availableTimeSeconds: null };
    const check = (item: unknown) => allowedRecommendation(
      lunaContentSchema.parse({ ...input, analysis: { ...input.analysis, recommendations: [item] } })
        .analysis.recommendations[0]!, prefs);
    const permitted = { ...hair, stepCategories: [["hair"]] };
    expect(check(permitted)).toBe(true);
    expect(check({ ...brow, steps: ["눈썹을 결 따라 빗어봐."], stepCategories: [["brow"]] })).toBe(true);
    expect(check({ ...brow, stepCategories: [["brow", "makeup"]] })).toBe(false);
    expect(check(brow)).toBe(false);
    expect(check({ ...hair, steps: [hair.steps[0], "볼에 핑크를 얹어봐."] })).toBe(false);
    expect(check({ ...hair, steps: ["앞머리를 넘기고 볼에 핑크를 얹어봐."] })).toBe(false);
    expect(check({ ...hair, steps: ["앞머리를 넘기고 그쪽에 살짝 찍어봐."] })).toBe(false);
    expect(check({ ...hair, steps: ["앞머리를 넘겨 볼에 핑크를 얹어봐."] })).toBe(false);
    expect(check({ ...hair, steps: ["앞머리 아래에 살짝 얹어봐."] })).toBe(false);
    expect(check({ ...hair, steps: ["앞머리를 눈썹 위로 올려봐."] })).toBe(true);
    expect(check({ ...permitted, steps: ["입술에 색을 더해봐."] })).toBe(false);
    expect(check({ ...permitted, steps: ["그쪽에 살짝 얹어봐."] })).toBe(false);
    expect(check({ ...permitted, steps: ["앞머리를 넘겨봐.", "눈썹을 빗어봐."],
      stepCategories: [["hair"], ["brow"]] })).toBe(true);
    expect(check({ ...permitted, steps: ["앞머리를 넘겨봐.", "눈썹을 빗어봐."],
      stepCategories: [["hair"], ["makeup"]] })).toBe(false);
    expect(check({ ...permitted, recommendationReason: "볼에 핑크를 얹어봐." })).toBe(false);
    expect(check({ ...permitted, observation: "볼에 핑크빛이 돌아." })).toBe(true);
    for (const stepCategories of [[], [["hair", "hair"]], [["unknown"]], [["brow"]], [["hair"], ["lip"]]]) {
      const malformed = { ...input, analysis: { ...input.analysis, recommendations: [{ ...hair, stepCategories }] } };
      expect(lunaContentSchema.safeParse(malformed).success).toBe(false);
      expect(salvageLunaContent(malformed, prefs)?.analysis.recommendations).toEqual([]);
    }
  });

  test("제외 전 원문 검증·Rule 통합·최종 저장·기록/게스트 투영에 같은 정책 적용", () => {
    const prefs = { ...profile, availableTimeSeconds: null };
    const raw = lunaContentSchema.parse(input);
    const blocked = { ...hair, steps: [hair.steps[0], "옆머리를 귀 뒤로 넘겨봐.", "볼에 핑크를 얹어봐."] };
    const salvaged = salvageLunaContent({ ...input, analysis: { ...input.analysis,
      recommendations: [blocked, frame] } }, prefs)!;
    expect(salvaged.analysis.recommendations).toEqual([raw.analysis.recommendations[3]!]);
    expect(salvaged.analysis.currentStyle.evidence).toContain(hair.observation);
    const structured = { ...blocked, stepCategories: [["hair"], ["hair"], ["makeup"]] };
    const withGroups = salvageLunaContent({ ...input, analysis: { ...input.analysis,
      recommendations: [structured, { ...structured, steps: [...blocked.steps.slice(0, 2), "잔머리를 정리해봐."],
        stepCategories: [["hair"], ["hair"], ["hair"]] }] } }, prefs)!;
    expect(withGroups.analysis.recommendations).toHaveLength(1);
    expect(withGroups.analysis.recommendations[0]!.stepCategories).toEqual([["hair"], ["hair"]]);
    const context: AdviceMetricContext = {
      snapshotId: "snap", modelVersion: "test", metrics: {
        skin_tone_presentation: { score: 60, reliability: 0.8, status: "available", featureRefs: ["rednessAreaRatio"] },
      }, features: { rednessAreaRatio: { value: 0.1, reliability: 0.8 } }, limitations: [],
    };
    const retiredRule: Parameters<typeof finalizeRecommendations>[1][number] = {
      title: "붉은 부분에만 시원한 물수건", observation: "사진 속 붉은 영역이 넓어.",
      steps: ["붉은 부분에 시원한 물수건을 30초만 대봐.", "건조한 곳엔 보습제를 얇게 발라줘.", "문지르거나 짜는 건 금지!"],
      expectedVisualEffect: "볼 톤이 한결 고르게 보일 듯.", estimatedSeconds: 45,
      confidence: "medium", region: "skin", category: "skin", type: "styling",
      metricRefs: ["skin_tone_presentation"], featureRefs: ["rednessAreaRatio"],
    };
    const analysis = applyContentExclusions(validateContentSemantics({ ...raw.analysis, status: "success" }).analysis, prefs);
    if (!("recommendations" in analysis)) throw new Error("expected unified");
    const removed: string[] = [];
    expect(allowedRecommendation(retiredRule, null)).toBe(false);
    const safeRule = { ...retiredRule, title: "붉은 경계에만 컨실러 톡",
      steps: ["붉은 경계에 베이스나 컨실러를 톡 찍어 펴봐."], category: "makeup" as const };
    const makeup = { ...prefs, makeupPreference: "regular" as const };
    finalizeRecommendations(analysis, [{ ...safeRule, steps: [...safeRule.steps, "볼에 핑크를 얹어봐."] }, safeRule],
      context, makeup, removed);
    expect(removed).toContain("excluded_or_time_limit");
    expect(analysis.recommendations.map(r => r.region).sort()).toEqual(["glasses", "hair", "skin"]);
    const envelope = { analysis, experimental: raw.experimental,
      ranking: { generated: 4, rules: 2, removed, selected: 3 } };
    const saved = validateContentResult(envelope, context, [], makeup)!;
    expect(saved).not.toBeNull();
    const bypass = { ...envelope, analysis: { ...analysis,
      recommendations: analysis.recommendations.map(r => r.region === "hair" ?
        { ...r, steps: [...r.steps, "그쪽에 살짝 얹어봐."] } : r) } };
    expect(validateContentResult(bypass, context)).not.toBeNull();
    expect(validateContentResult(bypass, context, [], prefs)).toBeNull();
    const restored = readStoredContent(saved, context)!;
    const all = { ...prefs, excludedCategories: ["skin", "hair", "fashion", "brow", "makeup"] };
    for (const guest of [false, true]) {
      const projected = projectContent(restored, all, guest);
      expect(recommendationsFor(projected.analysis)).toHaveLength(0);
      expect(projected.analysis.status).toBe("partial");
      expect(projected.analysis.currentStyle.evidence).toContain(hair.observation);
      expect(projected.experimental?.categories.harmony.improvement).toBeNull();
    }
    expect(recommendationsFor(restored.analysis)).toHaveLength(3);
    const evidence = [faceFacts.red, faceFacts.eyeUp, faceFacts.neat, faceFacts.noseWidth, faceFacts.frame]
      .map(fact => fact.observation);
    const full = { ...restored, analysis: { ...restored.analysis, currentStyle: { styleIds: [], evidence } } };
    const projected = projectContent(full, all, true);
    expect(projected.analysis.currentStyle.evidence).toEqual([
      ...evidence, ...recommendationsFor(restored.analysis).map(item => item.observation),
    ]);
    expect(contentResultSchema.safeParse(projected).success).toBe(true);
    const withCamera = { ...restored, analysis: { ...restored.analysis,
      cameraAnalysis: { ...restored.analysis.cameraAnalysis, recommendations: ["자연광에서 찍어봐."] } } };
    expect(projectContent(withCamera, prefs, true).analysis.cameraAnalysis.recommendations)
      .toEqual(["자연광에서 찍어봐."]);
  });

  test("관찰은 항목별로 구제하고 상충·미측정 항목과 중복 신뢰도는 보수적으로 처리한다", () => {
    const facts = [
      { id: "arch", confidence: "high" }, { id: "unknown", confidence: "high" },
      { id: "eyeUp", confidence: "medium" }, { id: "eyeDown", confidence: "high" },
      { id: "even", confidence: "high" }, { id: "middle", confidence: "high" },
      { id: "part", confidence: "low" }, { id: "arch", confidence: "medium" },
    ];
    const raw = { ...input, analysis: { ...input.analysis, recommendations: [], facts } };
    expect(lunaProviderSchema.safeParse(raw).success).toBe(false);
    const rescued = salvageProviderContent(raw, null)!;
    const accepted: typeof rescued.analysis.facts = [{ id: "arch", confidence: "medium" }, { id: "even", confidence: "high" }];
    expect(rescued.analysis.facts).toEqual(accepted);
    const content = materializeContent(rescued);
    const saved = validateContentResult({ ...content, analysis: { ...content.analysis, status: "partial" },
      ranking: { generated: 0, rules: 0, selected: 0, removed: [] } })!;
    expect(projectContent(readStoredContent(saved)!, profile, true).analysis).toMatchObject({ facts: accepted });
  });

  test("이전 관리 카드만 격리하고 관찰과 채점은 복원한다. 변조된 단계는 거부한다", () => {
    const raw = materializeContent(lunaProviderSchema.parse({ ...input, analysis: {
      ...input.analysis, recommendations: [], facts: [{ id: "red", confidence: "high" }],
    } }));
    const towel = { ...hair, region: "skin", category: "skin", title: "붉은 부분에만 시원한 물수건",
      steps: ["붉은 부분에 시원한 물수건을 30초만 대봐."], observation: "사진 속 붉은 영역이 넓어.",
      recommendationReason: "붉은 부분만 가볍게 식혀줘.", expectedVisualEffect: "볼 톤이 한결 고르게 보일 듯.",
      actions: [{ type: "coolTowel", category: "skin" }] };
    const old = { ...raw, analysis: { ...raw.analysis, status: "partial", recommendations: [towel] },
      ranking: { generated: 1, rules: 0, selected: 1, removed: [] } };
    expect(validateContentResult(old)).toBeNull();
    const restored = readStoredContent(old)!;
    expect(restored.analysis).toMatchObject({ recommendations: [], facts: raw.analysis.facts,
      currentStyle: { evidence: [towel.observation] } });
    expect(restored.experimental).toEqual(raw.experimental);
    const experimental = { categories: Object.fromEntries(Object.keys(input.experimental.categories)
      .map(key => [key, { level: null, evidence: "판단 근거가 부족해요.", scope: "mixed" }])) };
    const previous = { ...old, experimental };
    const observationOnly = readStoredContent(previous)!;
    expect(projectContent(observationOnly, null, true).analysis).toMatchObject({
      recommendations: [], facts: raw.analysis.facts, currentStyle: { evidence: [towel.observation] },
    });
    expect(validateContentResult(observationOnly)).toBeNull();
    expect(readStoredContent(observationOnly)).toBeNull();
    const evidence = [hair.observation, brow.observation, frame.observation, lip.observation, faceFacts.eyeUp.observation];
    const full = { ...old, analysis: { ...old.analysis, currentStyle: { styleIds: [], evidence } } };
    const projected = projectContent(readStoredContent(full)!, null, true);
    expect(projected.analysis.currentStyle.evidence).toEqual([...evidence, towel.observation]);
    expect(contentResultSchema.safeParse(projected).success).toBe(true);
    expect(validateContentResult(projected)).not.toBeNull();
    const tampered = { ...projected, analysis: { ...projected.analysis,
      currentStyle: { styleIds: [], evidence: [...evidence, "얼굴을 마사지해봐."] } } };
    expect(validateContentResult(tampered)).toBeNull();
    expect(full.analysis.currentStyle.evidence).toHaveLength(5);
    for (const invalid of [
      { ...towel, observation: faceFacts.red.observation },
      { ...towel, confidence: "low" },
      { ...towel, colorHex: "#B4656F" },
    ]) {
      expect(readStoredContent({ ...previous, analysis: { ...previous.analysis, recommendations: [invalid] } })).toBeNull();
    }
    expect(readStoredContent({ ...old, analysis: { ...old.analysis,
      recommendations: [{ ...towel, steps: ["얼굴을 마사지해봐."] }] } })).toBeNull();
  });

  test("추천 0개도 채점·관찰을 독립 보존하고 빈 응답은 거부", () => {
    const raw = lunaContentSchema.parse(input);
    const analysis = { ...raw.analysis, recommendations: [], status: "partial" as const };
    const ranking = { generated: 0, rules: 0, selected: 0, removed: [] };
    const result = validateContentResult({ ...raw, ranking, analysis })!;
    expect(readStoredContent(result)).toEqual(result);
    expect(scoreContent({ score: 65 } as Parameters<typeof scoreContent>[0], result, "test", "test").scoring.scoringMode).toBe("hybrid");
    expect(validateContentResult({ ...result, analysis: { ...analysis, status: "success" } })).toBeNull();
    const empty = { categories: Object.fromEntries(Object.keys(raw.experimental.categories)
      .map(key => [key, { level: null, evidence: "판단 근거가 부족해요.", scope: "mixed" }])) };
    expect(validateContentResult({ analysis, ranking, experimental: empty })).toBeNull();
    const observation = { ...empty, categories: { ...empty.categories,
      skin: { level: null, evidence: "양 볼의 피부 톤이 고르게 보여.", scope: "skin" } } };
    // 관찰만 있고 유효 추천·채점 level이 없으면 성공 저장하지 않는다 (게스트 실행권 보호).
    expect(validateContentResult({ analysis, ranking, experimental: observation })).toBeNull();
    expect(hasContent(analysis, result.experimental)).toBe(true);
  });

  test("잘못된 행동과 분리해 검증된 관찰을 보존하고 미검증 중안부는 제외한다", () => {
    const recommendations = [
      { ...hair, steps: [] },
      { ...brow, steps: ["안경을 바꿔 보세요."] },
      { ...frame, observation: faceFacts.middle.observation, steps: [] },
    ];
    const result = salvageLunaContent({ ...input, analysis: { ...input.analysis, recommendations } })!;
    expect(result.analysis.recommendations).toEqual([]);
    expect(result.analysis.currentStyle.evidence).toEqual([hair.observation, brow.observation]);
  });

  test("관찰·방법·시간·안전 위반은 항목 단위로 구제하고 확정본에서 거부", () => {
    const bad = [
      { ...frame, region: "midface", observation: "중안부가 길어 보여." },
      { ...frame, region: "midface", observation: "눈 밑과 코끝 사이가 이마보다 길어 보여." },
      { ...brow, observation: "눈썹이 매력적이야." },
      { ...hair, steps: ["안경을 바꿔 보세요."] },
      { ...hair, recommendationReason: "점수 상승 보장" },
      { ...brow, estimatedSeconds: 30 },
      { ...frame, region: "midface", observation: "눈 밑과 코끝 사이가 이마보다 2배 길어 보여." },
      { ...hair, steps: ["앞머리 옆으로 넘기기"] },
    ];
    const raw = { ...input, analysis: { ...input.analysis, recommendations: [hair, ...bad, brow] } };
    const salvaged = salvageLunaContent(raw)!;
    const valid = lunaContentSchema.parse(input).analysis.recommendations;
    expect(salvaged.analysis.recommendations).toEqual([valid[0]!, { ...valid[0]!, steps: ["앞머리 옆으로 넘기기"] }, valid[2]!]);
    for (const invalid of bad) {
      expect(validateContentAnalysis({ ...raw.analysis, status: "partial", recommendations: [hair, invalid] })).toBeNull();
    }
    expect(salvageLunaContent({ ...raw, analysis: { ...raw.analysis, schemaVersion: "unknown" } })).toBeNull();
    const categories = { ...input.experimental.categories, harmony: { ...score, evidence: "근거 없음", improvement: "둥근 테도 써봐." } };
    expect(salvageLunaContent({ ...raw, experimental: { categories } })?.experimental.categories.harmony.level).toBeNull();
  });

  test("감사 잔여 결함: scope 대조·improvement 관련성·salvage 절단·제외 관찰 보존·어휘", () => {
    // scope 자기신고가 근거 주제와 다르면 mixed로 강등, 무관 improvement 제거
    const mismatched = { ...input, experimental: { categories: {
      ...input.experimental.categories,
      skin: { level: 6, scope: "skin", evidence: "앞머리가 눈썹을 덮고 있어.", improvement: "앞머리를 옆으로 넘겨봐." },
      harmony: { level: 6, scope: "harmony", evidence: "양 볼의 피부 톤이 고르게 보여.", improvement: "앞머리를 옆으로 넘겨봐." },
    } } };
    const salvaged = salvageLunaContent(mismatched)!;
    expect(salvaged.experimental.categories.skin.scope).toBe("mixed");
    expect(salvaged.experimental.categories.harmony.scope).toBe("mixed");
    expect(salvaged.experimental.categories.harmony.improvement).toBeNull();
    // 제목 61자·steps 3개는 항목 전체를 버리지 않고 절단 구제
    const long = { ...hair, title: "앞".repeat(61), steps: ["앞머리를 옆으로 넘겨봐.", "옆머리를 귀 뒤로 넘겨봐.", "잔머리를 정리해봐."] };
    const rescued = salvageLunaContent({ ...input, analysis: { ...input.analysis, recommendations: [long] } })!;
    expect(rescued.analysis.recommendations).toHaveLength(1);
    expect(rescued.analysis.recommendations[0]!.title).toHaveLength(60);
    expect(rescued.analysis.recommendations[0]!.steps).toHaveLength(2);
    // 제외된 행동의 관찰은 근거 목록에 보존
    const raw = lunaContentSchema.parse(input);
    const semantic = validateContentSemantics({ ...raw.analysis, status: "partial" });
    const filtered = applyContentExclusions(semantic.analysis, profile);
    expect(filtered.currentStyle.evidence).toContain("눈썹 산이 높고 꼬리가 가늘어.");
    // 관찰은 남기고 생활 관리 행동은 제외한다.
    const skin = { ...hair, region: "skin", category: "skin", title: "볼에 보습 얹어봐",
      observation: "피부가 푸석해 보여.", steps: ["볼에 수분 크림을 얹어봐."],
      recommendationReason: "푸석한 볼에 윤기가 돌아.", expectedVisualEffect: "피부가 매끈해 보여." };
    const skinResult = salvageLunaContent({ ...input, analysis: { ...input.analysis, recommendations: [skin] } })!;
    expect(skinResult.analysis.recommendations).toHaveLength(0);
    expect(skinResult.analysis.currentStyle.evidence).toContain(skin.observation);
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
