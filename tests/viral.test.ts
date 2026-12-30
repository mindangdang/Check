import { describe, expect, test } from "bun:test";
import {
  CONTENT_SCHEMA_VERSION, PHRASE_REGISTRY, STYLE_REGISTRY, TAG_REGISTRY,
  adviceMetricContextHash, buildContentPrompt,
  canonicalAdviceMetricContext, challengeComparable, contentCacheKeyMaterial,
  deriveTopFixesStatus, monthlyWrapped, pickPhrase, selfGap, readStoredContent,
  validateContentAnalysis, validateContentSemantics,
  type AdviceMetricContext,
} from "../server/src/shared/viral";
import { reliableVerdictCapture, verdictState } from "../server/src/shared/verdict";
import { isUnsafeText } from "../server/src/shared/contentPolicy";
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

describe("canonical content analysis (content-1.4.0)", () => {
  const fix = (i: number) => ({
    title: `고칠 것 ${i}`, observation: "관찰", steps: [`단계${i}-1`, `단계${i}-2`],
    expectedVisualEffect: "또렷해짐", estimatedSeconds: 60, confidence: "medium",
    region: "hair", metricRefs: ["hair_face_harmony"], featureRefs: ["skinTexture"],
  });
  const valid = {
    schemaVersion: CONTENT_SCHEMA_VERSION, status: "success", topFixesStatus: "complete",
    currentStyle: { styleIds: ["fresh"], evidence: ["밝은 톤"] }, tags: ["neujoh", "cheongryang"],
    styleRecommendations: [{ styleId: "nerd", reason: "단정함", actions: ["가르마 정리"], confidence: "medium" }],
    facialInsights: [], potentialUnlocks: [{ feature: "눈매", observation: "앞머리가 가림", action: "중앙 가르마", expectedVisualEffect: "선명해짐", estimatedSeconds: 30, confidence: "high", region: "eye" }],
    cameraAnalysis: { verdict: "mixed_factors", observations: ["조명 약함"], recommendations: ["빛 쪽으로"], limitations: [] },
    topFixes: [fix(1), fix(2), fix(3)],
    limitations: [],
  };
  const clone = () => structuredClone(valid) as any;
  const storedResult = (analysis: NonNullable<ReturnType<typeof validateContentAnalysis>>) => ({
    analysis,
    ranking: { generated: analysis.topFixes.length, rules: 0, selected: analysis.topFixes.length, removed: [] },
    experimental: { categories: Object.fromEntries(["harmony", "skin", "styling", "vibe"]
      .map(key => [key, { level: 5, evidence: "사진에서 보이는 상태" }])) },
  });

  test("OD-02 관찰에 연결된 강한 한마디와 촬영 품질·신뢰도·점수 경계", () => {
    for (const [observation, region] of [
      ["앞머리가 눈을 가려요", "hair"], ["앞머리가 한쪽으로 쏠려요", "hair"], ["안경이 눈을 가려요", "eye"],
      ["안경에 빛이 반사돼요", "eye"], ["입술에 각질이 보여요", "lip"], ["립이 입술 밖으로 번져요", "lip"],
      ["파운데이션이 한쪽에 뭉쳐요", "skin"],
    ]) {
      const v = clone();
      v.topFixes[0] = { ...fix(1), region, observation, confidence: "high" };
      const analysis = validateContentAnalysis(v)!;
      const strong = verdictState(39, true, analysis);
      expect(strong.showLowMeme).toBe(true);
      expect(strong.summary).toBe(observation!);
      expect(strong.styleEvidence).toBe("밝은 톤");
      expect(strong.reaction).toBeTruthy();
      expect(verdictState(39, true, analysis, "female")).toEqual(strong);
      expect(strong.reaction).not.toMatch(/뭐노|찍혔노|젭알|헴|남친|개씹|ㅋㅋ/);
      expect(verdictState(39, true, analysis, "male").reaction).toBeTruthy();
      expect(strong.reaction).not.toEqual(verdictState(40, true, analysis).reaction);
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
    expect(verdictState(20, true, validateContentAnalysis(v)).showLowMeme).toBe(true);
    expect(verdictState(20, true, null).showLowMeme).toBe(false);
    v.cameraAnalysis.verdict = "mixed_factors";
    v.topFixes[0] = { ...fix(1), observation: "안경 위로 앞머리가 겹쳐요", confidence: "high" };
    expect(verdictState(20, true, validateContentAnalysis(v)).reaction).toContain("머리");
    for (const observation of [
      "안경", "립을 바르면 번져요", "앞머리가 가려진 듯해요", "안경에 빛이 반사되지 않아요",
      "앞머리 정리. 눈에 빛이 비쳐요", "조명이 눈을 가리지 않아요",
    ]) {
      v.topFixes[0] = { ...fix(1), observation, confidence: "high" };
      expect(verdictState(20, true, validateContentAnalysis(v)).showLowMeme).toBe(false);
    }
  });

  test("F01 여성·미설정은 공통 반응, 남성은 기존 반응을 유지한다", () => {
    const v = clone();
    v.topFixes[0] = { ...fix(1), region: "lip", observation: "입술에 각질이 보여요", confidence: "high" };
    for (const count of [3, 1]) {
      v.topFixes = v.topFixes.slice(0, count);
      if (count === 1) v.status = v.topFixesStatus = "partial";
      const analysis = validateContentAnalysis(v)!;
      const common = verdictState(20, true, analysis, null);
      expect(common.reaction).toContain("입술");
      expect(common.reaction).not.toMatch(/뭐노|젭알|형|헴|남친/);
      expect(verdictState(20, true, analysis, "female")).toEqual(common);
      expect(verdictState(20, true, analysis)).toEqual(common);
      expect(verdictState(40, true, analysis, "female")).toEqual(verdictState(40, true, analysis, null));
      expect(verdictState(20, true, analysis, "male").reaction).toBe("입술 이거 뭐노;; 거울 한번 봐봐");
      const restored = readStoredContent(storedResult(analysis));
      expect(verdictState(20, true, restored?.analysis ?? null, "female")).toEqual(common);
      expect(verdictState(20, true, restored?.analysis ?? null, "male")).toEqual(verdictState(20, true, analysis, "male"));
    }
  });

  test("F02 관찰 주체와 판단을 함께 확인하고 선택한 근거를 그대로 요약한다", () => {
    const v = clone();
    const check = (observation: string, region = "hair") => {
      v.topFixes[0] = { ...fix(1), observation, region, confidence: "high" };
      return verdictState(20, true, validateContentAnalysis(v), "male");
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
    v.topFixes[1] = { ...fix(2), observation: "립이 입술 밖으로 번져요", region: "lip", confidence: "high" };
    const selected = check("앞머리가 단정해요");
    expect(selected.reaction).toContain("립");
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
    v.topFixes = [{ ...fix(1), observation: "앞머리가 눈을 가려요", confidence: "high" }];
    v.status = v.topFixesStatus = "partial";
    const partial = validateContentAnalysis(v)!;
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
      expect(validateContentSemantics(v).analysis.currentStyle.evidence).toEqual(["밝은 톤"]);
    }
    for (const p of PHRASE_REGISTRY) expect(isUnsafeText(p.text)).toBe(false);
  });

  test("유효 응답 통과 (complete=3)", () => expect(validateContentAnalysis(valid)).not.toBeNull());
  test("현재 버전의 topFixesStatus 누락 거부, 길이에서 파생", () => {
    const v = clone(); delete v.topFixesStatus;
    expect(validateContentAnalysis(v)).toBeNull();
    expect(deriveTopFixesStatus(v.topFixes)).toBe("complete");
    expect(deriveTopFixesStatus([1])).toBe("partial");
    expect(deriveTopFixesStatus([])).toBe("unassessable");
  });
  test("partial 1~2개 허용, success+2개 거부, 상태-길이 불일치 거부", () => {
    const p = clone(); p.status = "partial"; p.topFixesStatus = "partial"; p.topFixes = p.topFixes.slice(0, 2);
    expect(validateContentAnalysis(p)).not.toBeNull();
    const s = clone(); s.topFixes = s.topFixes.slice(0, 2); s.topFixesStatus = "partial";
    expect(validateContentAnalysis(s)).toBeNull(); // success인데 2개
    const m = clone(); m.topFixesStatus = "partial";
    expect(validateContentAnalysis(m)).toBeNull(); // complete 길이에 partial 표기
    const over = clone(); over.topFixes = [...over.topFixes, fix(4)];
    expect(validateContentAnalysis(over)).toBeNull(); // 4개 초과
  });
  test("unassessable 0개 + 콘텐츠 배열 비움 강제", () => {
    const u = clone();
    u.status = "unassessable"; u.topFixesStatus = "unassessable"; u.topFixes = [];
    u.potentialUnlocks = []; u.styleRecommendations = []; u.tags = [];
    u.currentStyle = { styleIds: [], evidence: [] };
    u.limitations = ["얼굴이 프레임 밖"];
    expect(validateContentAnalysis(u)).not.toBeNull();
    const bad = structuredClone(u); bad.topFixes = [fix(1)]; bad.topFixesStatus = "partial";
    expect(validateContentAnalysis(bad)).toBeNull();
    const bad2 = structuredClone(u); bad2.tags = ["neujoh"];
    expect(validateContentAnalysis(bad2)).toBeNull();
  });
  test("expectedScoreGain/totalExpectedScoreGain 필드 거부 (신규 계약)", () => {
    const a = clone(); a.topFixes[0].expectedScoreGain = { min: 1, max: 3 };
    expect(validateContentAnalysis(a)).toBeNull();
    const b = clone(); b.totalExpectedScoreGain = { min: 2, max: 6 };
    expect(validateContentAnalysis(b)).toBeNull();
  });
  test("허용 외 style/tag/region/metricRef/featureRef 거부", () => {
    expect(validateContentAnalysis({ ...valid, tags: ["unknown-tag"] })).toBeNull();
    expect(validateContentAnalysis({ ...valid, extra: 1 })).toBeNull();
    const r = clone(); r.topFixes[0].region = "이마";
    expect(validateContentAnalysis(r)).toBeNull();
    const m = clone(); m.topFixes[0].metricRefs = ["nope"];
    expect(validateContentAnalysis(m)).toBeNull();
    const f = clone(); f.topFixes[0].featureRefs = ["nope"];
    expect(validateContentAnalysis(f)).toBeNull();
    const dup = clone(); dup.topFixes[0].metricRefs = ["hair_face_harmony", "hair_face_harmony"];
    expect(validateContentAnalysis(dup)).toBeNull();
  });
  test("steps 1~4, estimatedSeconds 15~300, colorHex HEX, 중첩 additional 거부", () => {
    const one = clone(); one.topFixes[0].steps = ["하나만"];
    expect(validateContentAnalysis(one)).not.toBeNull();
    const zero = clone(); zero.topFixes[0].steps = [];
    expect(validateContentAnalysis(zero)).toBeNull();
    const five = clone(); five.topFixes[0].steps = ["1", "2", "3", "4", "5"];
    expect(validateContentAnalysis(five)).toBeNull();
    for (const sec of [14, 301, 60.5]) {
      const v = clone(); v.topFixes[0].estimatedSeconds = sec;
      expect(validateContentAnalysis(v)).toBeNull();
    }
    // colorHex는 region 라벨만으로는 유지되지 않는다(F10): 추천 문구에
    // 대응하는 구체적 색상명이 있어야 한다 (P1 R02).
    const hex = clone(); hex.topFixes[0].region = "outfit";
    hex.topFixes[0].title = "뮤트 로즈 상의 고르기"; hex.topFixes[0].colorHex = "#B4656F";
    expect(validateContentAnalysis(hex)?.topFixes[0]?.colorHex).toBe("#B4656F");
    const ungroundedHex = clone(); ungroundedHex.topFixes[0].region = "outfit";
    ungroundedHex.topFixes[0].colorHex = "#B4656F";
    expect(validateContentSemantics(ungroundedHex).analysis.topFixes[0]?.colorHex).toBeUndefined();
    expect(validateContentAnalysis(ungroundedHex)).toBeNull();
    const badHex = clone(); badHex.topFixes[0].colorHex = "red";
    expect(validateContentAnalysis(badHex)).toBeNull();
    const nested = clone(); nested.topFixes[0].extra = 1;
    expect(validateContentAnalysis(nested)).toBeNull();
    const blank = clone(); blank.topFixes[0].title = "   ";
    expect(validateContentAnalysis(blank)).toBeNull();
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
    schemaVersion: CONTENT_SCHEMA_VERSION, status: "success", topFixesStatus: "complete",
    currentStyle: { styleIds: ["fresh"], evidence: ["밝은 톤"] }, tags: ["neujoh"],
    styleRecommendations: [], facialInsights: [], potentialUnlocks: [],
    cameraAnalysis: { verdict: "no_major_issue", observations: [], recommendations: [], limitations: [] },
    topFixes: [fix(1), fix(2), fix(3)], limitations: [],
  };
  const clone = () => structuredClone(valid) as any;
  test("snapshot에 없는 ref는 ref만 제거", () => {
    expect(validateContentAnalysis(valid, context)).not.toBeNull();
    const badMetric = clone(); badMetric.topFixes[0].metricRefs = ["skin_finish"]; // 레지스트리엔 있으나 snapshot엔 없음
    expect(validateContentAnalysis(badMetric, context)).toBeNull();
    expect(validateContentSemantics(badMetric, context).analysis.topFixes[0]?.metricRefs).toBeUndefined();
    expect(validateContentAnalysis(badMetric)).not.toBeNull(); // context 없으면 레지스트리만
    const badFeature = clone(); badFeature.topFixes[0].featureRefs = ["redness"];
    expect(validateContentAnalysis(badFeature, context)).toBeNull();
    expect(validateContentSemantics(badFeature, context).analysis.topFixes[0]?.featureRefs).toBeUndefined();
  });
  test("중복 행동 제거 + 상태 강등 (warning)", () => {
    const dup = clone(); dup.topFixes[2] = { ...fix(1) };
    const result = validateContentSemantics(dup as any, context);
    expect(result.ok).toBe(true);
    expect(result.analysis.topFixes.length).toBe(2);
    expect(result.analysis.topFixesStatus).toBe("partial");
    expect(result.analysis.status).toBe("partial");
    expect(result.issues.some((i) => i.code === "DUPLICATE_ACTION_REMOVED")).toBe(true);
    expect(validateContentAnalysis(dup, context)).toBeNull();
  });
  test("근거 없는 점수 상승 문구는 해당 항목만 제거", () => {
    for (const phrase of ["고치면 +3점 예상", "점수가 5점 상승해요", "2~4점 올라갑니다", "점수 상승 보장"]) {
      const v = clone(); v.topFixes[0].expectedVisualEffect = phrase;
      expect(validateContentAnalysis(v, context)).toBeNull();
      expect(validateContentSemantics(v, context).analysis.topFixes.length).toBe(2);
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
