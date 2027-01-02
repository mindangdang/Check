import { describe, expect, test } from "bun:test";
import { faceAnalysis } from "./fixtures/faceAnalysis";
import { faceFacts, type Fact } from "../server/src/shared/faceFacts";
import {
  faceRegions, interpretations, observationId,  resolveObservation, selectObservations,
  SCORE_CATEGORIES, scoreCandidates, scoreExcludedObservations, observationPermissions,
  relationScoreCategories,
} from "../server/src/shared/faceOntology";
import {
  adviceContext, ruleFixes, buildContentPrompt, finalizeRecommendations, hasContent, lunaFaceSchema, materializeFaceContent, projectContent,
  readStoredContent, salvageFaceContent, sanitizeExperimentalEvidence, userAnalysis, validateContentSemantics, validateNewContent,
  type AdviceMetricContext,
} from "../server/src/shared/viral";
import { verdictPoolFor } from "../server/src/shared/verdict";
import { buildVisionResponseFormat, visionConfigFromEnv } from "../standalone/vision";

const context: AdviceMetricContext = {
  features: {}, metrics: {}, faceSpans: { upper: 0.3, middle: 0.4, lower: 0.3 },
  photoQuality: { poseQuality: 0.95, lightingQuality: 0.95 },
};
const schema = lunaFaceSchema(context);
const high = (id: string) => ({ id, confidence: "high" });
const empty = { level: null, observationRef: null, scope: "mixed", limitation: "판단 근거가 부족해요.", improvement: null };

function save(input: unknown) {
  const raw = materializeFaceContent(schema.parse(input), context);
  const result = validateContentSemantics({ ...raw.analysis, status: "partial" }, context);
  expect(result.ok).toBe(true);
  const analysis = userAnalysis(result.analysis, null, context.faceSpans);
  if (!("recommendations" in analysis)) throw new Error("expected unified analysis");
  const removed: string[] = [];
  finalizeRecommendations(analysis, [], context, null, removed);
  const ranking = { generated: raw.analysis.recommendations.length, rules: 0, selected: analysis.recommendations.length, removed };
  const saved = validateNewContent({ analysis, experimental: raw.experimental, ranking }, context, [], null);
  expect(saved).not.toBeNull();
  expect(readStoredContent(saved, context)).toEqual(saved);
  return { ...saved!, analysis };
}

describe("W6 사진 관찰과 참조", () => {
  test("실제 공급자 스키마와 프롬프트에서 15개 영역의 복수 특징을 선택할 수 있다", () => {
    const prompt = buildContentPrompt(null, context, true);
    const observations = observationId.options.map(id => resolveObservation({ id, confidence: "high" }, context.faceSpans)!);
    expect(Object.keys(faceRegions)).toHaveLength(15);
    for (const key of Object.keys(faceRegions)) {
      const features = observations.filter(item => item.region === key);
      expect(new Set(features.map(item => item.feature)).size).toBeGreaterThan(1);
      expect(prompt).toContain(key);
    }
    for (const item of observations) {
      expect(prompt).toContain(item.observationId + "/");
      expect(item.interpretation.observationRefs).toEqual([item.observationId]);
      expect(item.interpretation.visualImpression).toBeTruthy();
      expect(item.source === "measured").toBe(item.observationId === "middle");
    }
    for (const mode of ["json_schema", "json_object"] as const) {
      const config = visionConfigFromEnv({ VISION_API_KEY: "mock", VISION_STRUCTURED_OUTPUT: mode });
      const format = buildVisionResponseFormat(config, schema);
      expect(format.wrapped).toBe(false);
      expect(format.responseFormat.type).toBe(mode);
      expect(JSON.stringify(format.promptSchema)).toContain("browSpace");
    }
  });

  test("사진 근거가 없는 해석·행동·점수는 독립적인 관찰과 다른 항목을 건드리지 않는다", () => {
    const raw = faceAnalysis();
    raw.analysis.facts.push(high("unknown"), high("eyeDown"), { id: "cover", confidence: "medium" });
    raw.analysis.recommendations[0]!.action = "softArch";
    raw.analysis.recommendations[1]!.interpretationRef = "arch";
    raw.experimental.categories.skin.observationRef = "arch";
    raw.experimental.categories.harmony.scope = "mixed";
    raw.experimental.categories.styling.observationRef = "middle";
    expect(schema.safeParse(raw).success).toBe(false);
    const result = salvageFaceContent(raw, context)!;
    expect(result.analysis.relations).toEqual(["middleHair"]);
    expect(result.analysis.recommendations.map(c => c.observationRef)).toEqual(["arch", "lipFlakes"]);
    expect(result.analysis.facts).toContainEqual({ id: "cover", confidence: "medium" });
    expect(result.analysis.facts).toContainEqual({ id: "noseWidth", confidence: "high" });
    expect(result.analysis.facts.some(f => ["unknown", "eyeUp", "eyeDown"].includes(f.id))).toBe(false);
    expect(Object.values(result.experimental.categories).map(c => c.level)).toEqual([null, null, null, 7]);
    expect(save(result).experimental?.categories.skin.observationRef).toBeUndefined();
    expect(salvageFaceContent({ ...raw, analysis: { ...raw.analysis, schemaVersion: "unknown" } }, context)).toBeNull();
  });

  test("측정값 위조와 5% 미만 비교에서 중안부 및 종속 해석만 제외한다", () => {
    const raw = faceAnalysis();
    raw.analysis.recommendations.push({ observationRef: "middle", interpretationRef: "middle", action: "sideVolume", followUp: null, colorHex: null, timing: "now", estimatedSeconds: 30 });
    const saved = save(raw);
    expect(resolveObservation({ id: "middle", confidence: "high" }, context.faceSpans)?.measurementRefs)
      .toEqual(["faceSpans.upper", "faceSpans.middle", "faceSpans.lower"]);
    for (const faceSpans of [undefined, { upper: 0.33, middle: 0.37, lower: 0.3 }, { upper: 0.2, middle: 0.6, lower: 0.3 }]) {
      const invalid = { ...context, faceSpans };
      expect(lunaFaceSchema(invalid).safeParse(raw).success).toBe(false);
      const result = salvageFaceContent(raw, invalid)!;
      expect(result.analysis.relations).toEqual(["browEye", "frameBrow"]);
      expect(result.analysis.recommendations).toHaveLength(4);
      expect(result.analysis.facts).not.toContainEqual(high("middle"));
      expect(readStoredContent(saved, invalid)).toBeNull();
    }
    const visible = projectContent(saved, null, true);
    expect(visible.analysis).toMatchObject({ relations: ["browEye", "frameBrow"] });
    expect(visible.analysis).not.toMatchObject({ facts: expect.arrayContaining([high("middle")]) });
  });

  test("품질이 낮으면 시각 관찰을 강등하고 고신뢰 근거가 필요한 소비자를 차단한다", () => {
    const raw = faceAnalysis();
    raw.analysis.facts.push(high("round"));
    raw.analysis.cameraAnalysis.verdict = "camera_likely";
    raw.analysis.cameraAnalysis.observations = [high("glare")];
    const low = { ...context, photoQuality: { poseQuality: 0.49, lightingQuality: 0.9 } };
    const result = salvageFaceContent(raw, low)!;
    expect(result.analysis.cameraAnalysis.observations).toEqual([]);
    expect(result.analysis.relations).toEqual([]);
    expect(result.analysis.recommendations).toEqual([]);
    expect(result.analysis.facts).toContainEqual({ id: "arch", confidence: "medium" });
    expect(result.analysis.facts.some(f => f.id === "round")).toBe(false);
    expect(Object.values(result.experimental.categories).every(c => c.level === null)).toBe(true);
    expect(readStoredContent(save(faceAnalysis()), low)).toBeNull();
  });

  test("관찰만 있는 부분 기록은 복원하고 게스트 성공 조건은 유지한다", () => {
    const raw = faceAnalysis();
    raw.analysis.recommendations = [];
    const scored = save(raw);
    expect(hasContent(scored.analysis, scored.experimental)).toBe(true);
    const partial = { ...raw, experimental: { categories: Object.fromEntries(
      Object.keys(raw.experimental.categories).map(key => [key, empty])) } };
    const saved = save(partial);
    expect(saved.analysis.status).toBe("partial");
    expect(saved.analysis.facts).toEqual(schema.parse(raw).analysis.facts);
    expect(hasContent(saved.analysis, saved.experimental)).toBe(false);
    expect(readStoredContent({ ...saved, analysis: { ...saved.analysis, facts: [], relations: [] } }, context)).toBeNull();
  });

  test("저장된 참조·문장·해석·신뢰도 변조는 복원에서 거부한다", () => {
    const saved = save(faceAnalysis());
    const changes = [
      (v: typeof saved) => { v.experimental!.categories.skin.evidence = faceFacts.arch.observation; },
      (v: typeof saved) => { v.experimental!.categories.skin.observationRef = "arch"; },
      (v: typeof saved) => { v.analysis.facts!.find(f => f.id === "arch")!.confidence = "medium"; },
      (v: typeof saved) => { v.analysis.relations = ["lipOutfit"]; },
      (v: typeof saved) => { v.analysis.recommendations[0]!.observationRef = "arch"; },
      (v: typeof saved) => { v.analysis.currentStyle.evidence = [faceFacts.round.observation]; },
      (v: typeof saved) => { v.analysis.cameraAnalysis.observations = [faceFacts.glare.observation]; },
    ];
    for (const change of changes) {
      const altered = structuredClone(saved);
      change(altered);
      expect(readStoredContent(altered, context)).toBeNull();
    }
  });

  test("제외 설정은 행동만 제거하고 관찰과 해석을 유지하며 밈은 해당 관찰을 확인한다", () => {
    const saved = save(faceAnalysis());
    const profile = { genderPreference: "unspecified" as const, preferredVibes: [], preferredCategories: [],
      excludedCategories: ["hair", "fashion"], makeupPreference: "none" as const, availableTimeSeconds: null };
    const visible = projectContent(saved, { ...profile, excludedCategories: [...profile.excludedCategories] }, true, context.faceSpans);
    expect(visible.analysis).toMatchObject({ facts: saved.analysis.facts, relations: saved.analysis.relations, recommendations: [] });
    expect(verdictPoolFor(74, "male", saved.analysis)).not.toEqual([]);
    expect(verdictPoolFor(74, "male", visible.analysis, { ...profile, excludedCategories: [...profile.excludedCategories] })).toEqual([]);
    expect(verdictPoolFor(74, "male", { ...saved.analysis, facts: [] })).toEqual([]);
  });

  test("추천의 교차 해석은 해당 관찰을 포함하고 모든 참조가 유효해야 한다", () => {
    const raw = faceAnalysis();
    const stored = save(raw);
    expect(stored.analysis.recommendations.find(c => c.observationRef === "arch")?.interpretationRef).toBe("browEye");
    raw.analysis.recommendations[1]!.interpretationRef = "middleHair";
    expect(schema.safeParse(raw).success).toBe(false);
    expect(salvageFaceContent(raw, context)?.analysis.recommendations).toHaveLength(3);
    raw.analysis.recommendations[1]!.interpretationRef = "browEye";
    raw.analysis.facts = raw.analysis.facts.filter(f => f.id !== "eyeUp");
    expect(salvageFaceContent(raw, context)?.analysis.recommendations).toHaveLength(3);
    stored.analysis.recommendations.find(c => c.observationRef === "arch")!.interpretationRef = "middleHair";
    expect(readStoredContent(stored, context)).toBeNull();
  });

  test("상충하는 관찰은 순서에 관계없이 모두 제외하고 함께 성립할 수 있는 특징은 보존한다", () => {
    const ids = ["forehead", "fringe", "coveredBrow", "angular", "jawLine", "thinBrow", "thickBrow"];
    for (const order of [ids, [...ids].reverse()]) {
      const raw = faceAnalysis();
      raw.analysis.facts = order.map(high);
      expect(schema.safeParse(raw).success).toBe(false);
      const rescued = salvageFaceContent(raw, context)!;
      expect(rescued.analysis.facts.map(f => f.id).sort()).toEqual(["thickBrow", "thinBrow"]);
      expect(rescued.analysis.recommendations).toEqual([]);
    }
  });

  test("반사광 밈은 검증된 촬영 관찰의 신뢰도를 사용한다", () => {
    const raw = faceAnalysis();
    raw.analysis.cameraAnalysis.verdict = "camera_likely";
    raw.analysis.cameraAnalysis.observations = [high("glare")];
    const saved = save(raw);
    const pool = verdictPoolFor(60, "male", saved.analysis);
    expect(pool).not.toEqual(verdictPoolFor(60, "male"));
    raw.analysis.cameraAnalysis.observations.push({ id: "glare", confidence: "medium" });
    const rescued = salvageFaceContent(raw, context)!;
    const lower = save(rescued);
    expect(verdictPoolFor(60, "male", lower.analysis)).toEqual(verdictPoolFor(60, "male"));
    delete saved.analysis.cameraAnalysis.observationRef;
    expect(readStoredContent(saved, context)).toBeNull();
  });

  test("신뢰도와 영역 다양성을 먼저 확보하고 교차 해석 참조를 모두 요구한다", () => {
    const ids = ["arch", "thickBrow", "longBrow", "browAngle", "denseBrow", "browGap",
      "eyeUp", "eyeWide", "eyeGap", "lid", "noseWidth", "tip", "jawLine", "red", "frame", "mood"];
    const selected = selectObservations(ids.map(high), context.faceSpans);
    expect(selected).toHaveLength(12);
    expect(selected.slice(0, 7).map(f => f.id)).toEqual(["arch", "eyeUp", "noseWidth", "jawLine", "red", "frame", "mood"]);
    for (const [key, relation] of Object.entries(interpretations)) {
      const raw = faceAnalysis();
      raw.analysis.recommendations = [];
      raw.analysis.facts = relation.observationRefs.map(high);
      raw.analysis.relations = [key];
      expect(salvageFaceContent(raw, context)?.analysis.relations).toEqual([key as keyof typeof interpretations]);
      raw.analysis.facts.pop();
      expect(salvageFaceContent(raw, context)?.analysis.relations).toEqual([]);
    }
  });

  test("Rule 후보는 동일한 붉은기 관찰과 유효한 측정 지표에 연결될 때만 합류한다", () => {
    const metric = { score: 60, reliability: 0.9, status: "available", visibility: "observed" };
    const snapshot = {
      measurementId: "snap", modelVersion: "test", engine: "basic", limitations: [],
      photoQuality: context.photoQuality,
      adviceMetrics: [
        { ...metric, metricId: "skin_tone_presentation", featureRefs: ["rednessAreaRatio"] },
        { ...metric, metricId: "skin_texture_presentation", featureRefs: ["blemishAreaRatio"] },
      ],
      features: { rednessAreaRatio: { value: 0.13, reliability: 0.9 }, blemishAreaRatio: { value: 0.05, reliability: 0.9 } },
    } as unknown as Parameters<typeof ruleFixes>[0];
    const profile = { genderPreference: "unspecified" as const, preferredVibes: [], preferredCategories: [],
      excludedCategories: [], makeupPreference: "regular" as const, availableTimeSeconds: null };
    const rules = ruleFixes(snapshot, profile, 0.9);
    expect(rules).toHaveLength(1);
    const trusted = adviceContext(snapshot);
    const raw = faceAnalysis();
    raw.analysis.facts = [high("arch"), high("even"), high("style"), high("mood")];
    raw.analysis.relations = [];
    raw.analysis.recommendations = [];
    const finalize = () => {
      const result = materializeFaceContent(lunaFaceSchema(trusted).parse(raw), trusted);
      const analysis = { ...result.analysis, status: "partial" as const };
      finalizeRecommendations(analysis, rules, trusted, profile, []);
      return { ...result, analysis, ranking: { generated: 0, rules: 1, selected: analysis.recommendations.length, removed: [] } };
    };
    expect(finalize().analysis.recommendations).toEqual([]);
    raw.analysis.facts.push(high("red"));
    const result = finalize();
    expect(result.analysis.recommendations[0]).toMatchObject({ source: "rule", observationRef: "red" });
    const saved = validateNewContent(result, trusted, [], profile);
    expect(saved).toBeTruthy();
    expect(readStoredContent(saved, trusted)).toEqual(saved);
    expect(readStoredContent(saved, { ...trusted, features: {} })).toBeNull();
  });

  test("립 색상과 두 단계 행동은 관찰에 연결된 경우에만 보존한다", () => {
    const raw = faceAnalysis();
    raw.analysis.facts = [high("muted"), high("lipPale"), high("red"), high("arch"), high("even"), high("style"), high("mood")];
    raw.analysis.relations = [];
    raw.analysis.recommendations = [
      { ...raw.analysis.recommendations[0]!, observationRef: "lipPale", interpretationRef: "lipPale", action: "roseLip", colorHex: "#B4656F" },
      { ...raw.analysis.recommendations[1]!, observationRef: "red", interpretationRef: "red", action: "conceal", followUp: "blush" },
    ];
    const saved = save(raw);
    expect(saved.analysis.recommendations).toHaveLength(2);
    expect(saved.analysis.recommendations.find(c => c.observationRef === "lipPale")?.colorHex).toBe("#B4656F");
    expect(saved.analysis.recommendations.find(c => c.observationRef === "red")?.steps).toHaveLength(2);
    raw.analysis.recommendations[0]!.colorHex = "#FFFFFF";
    expect(schema.safeParse(raw).success).toBe(false);
    expect(salvageFaceContent(raw, context)?.analysis.recommendations[0]?.colorHex).toBeNull();
    raw.analysis.facts.shift();
    expect(salvageFaceContent(raw, context)?.analysis.recommendations.map(c => c.observationRef)).toEqual(["red"]);
  });

  test("P1-01 · registry 후보는 프롬프트·schema·level 확정이 같은 분류를 쓴다", () => {
    const prompt = buildContentPrompt(null, context, true);
    for (const key of SCORE_CATEGORIES) {
      expect(prompt).toContain(`${key} 근거 ID: ${scoreCandidates[key].join(",")}`);
      for (const id of scoreCandidates[key]) {
        const raw = faceAnalysis();
        raw.analysis.facts = [high(id)];
        raw.analysis.relations = [];
        raw.analysis.recommendations = [];
        raw.analysis.currentStyle = { styleIds: [], evidence: [] };
        for (const other of SCORE_CATEGORIES) (raw.experimental.categories as Record<string, unknown>)[other] = { ...empty };
        raw.experimental.categories[key] = { level: 7, scope: key, observationRef: id, limitation: null, improvement: null };
        expect(schema.safeParse(raw).success).toBe(true);
        expect(salvageFaceContent(raw, context)?.experimental.categories[key].level).toBe(7);
      }
    }
    expect(prompt).toContain("코끝·인중·눈썹-눈 거리·긴 얼굴형");
    expect(prompt).toContain("2000 토큰");
  });

  test("P1-02 · 금지 관찰은 관찰·추천만 허용하고 점수·라벨·관계 연결을 차단한다", () => {
    for (const id of scoreExcludedObservations) {
      expect(observationPermissions[id]).toMatchObject({ observe: true, expose: true, score: [] });
      expect((faceFacts[id] as Fact).point).toBeUndefined();
      for (const key of SCORE_CATEGORIES) {
        const raw = faceAnalysis();
        raw.analysis.facts = [high(id)];
        raw.analysis.relations = [];
        raw.analysis.recommendations = [];
        for (const other of SCORE_CATEGORIES) (raw.experimental.categories as Record<string, unknown>)[other] = { ...empty };
        raw.experimental.categories[key] = { level: 7, scope: key, observationRef: id, limitation: null, improvement: null };
        expect(schema.safeParse(raw).success).toBe(false);
        const rescued = salvageFaceContent(raw, context)!;
        expect(rescued.experimental.categories[key].level).toBeNull();
        // 허용된 사실 관찰 자체는 삭제하지 않는다.
        expect(rescued.analysis.facts.some(fact => fact.id === id)).toBe(true);
      }
    }
    // 관계 해석은 금지·측정 관찰을 포함하면 어떤 카테고리도 뒷받침하지 않는다.
    for (const [key, relation] of Object.entries(interpretations)) {
      if (relation.observationRefs.some(id => (scoreExcludedObservations as readonly string[]).includes(id))) {
        expect(relationScoreCategories(key as keyof typeof interpretations)).toEqual([]);
      }
    }
    // 긴 얼굴형·눈썹-눈 거리도 스타일링 추천 근거로는 유지한다.
    for (const id of ["longFace", "browGap"] as const) {
      const raw = faceAnalysis();
      raw.analysis.facts = [high(id)];
      raw.analysis.relations = [];
      raw.analysis.recommendations = [{ observationRef: id, interpretationRef: id,
        action: faceFacts[id].action!, followUp: null, colorHex: null, timing: "now", estimatedSeconds: 30 }];
      for (const key of SCORE_CATEGORIES) (raw.experimental.categories as Record<string, unknown>)[key] = { ...empty };
      expect(save(raw).analysis.recommendations[0]).toMatchObject({ observationRef: id });
    }
  });

  test("잔여 P1-01/02/03 · 동의 표현·분류 불일치·상충 근거의 level은 projection에서 제한된다", () => {
    const saved = save(faceAnalysis());
    // 금지 차원의 동의 표현(미등록 자유 문장)도 점수 근거가 되지 않는다.
    for (const evidence of [
      "얼굴 윤곽이 길어 보여.", "코와 입술 사이가 길어 보여.",
      "눈썹과 눈 간격이 좁아 보여.", "중안부가 길어 보여.",
    ]) {
      const mutated = structuredClone(saved);
      (mutated.experimental!.categories.harmony as Record<string, unknown>) =
        { level: 7, scope: "harmony", evidence, improvement: null };
      const visible = projectContent(mutated, null, true, context.faceSpans);
      expect(visible.experimental?.categories.harmony)
        .toMatchObject({ level: null, scope: "mixed", evidence: "판단 근거가 부족해요." });
      // 저장 원본은 projection이 바꾸지 않는다.
      expect(mutated.experimental?.categories.harmony.evidence).toBe(evidence);
    }
    // 상충 관찰(straight+arch)에 기댄 level도 표시 복사본에서 제한된다.
    const conflicted = structuredClone(saved);
    conflicted.analysis.facts = [high("straight"), high("arch")] as typeof conflicted.analysis.facts;
    (conflicted.experimental!.categories.styling as Record<string, unknown>) =
      { level: 7, scope: "styling", observationRef: "arch",
        evidence: faceFacts.arch.observation, improvement: null };
    const visible = projectContent(conflicted, null, true, context.faceSpans);
    expect(visible.experimental?.categories.styling)
      .toMatchObject({ level: null, scope: "mixed", evidence: "판단 근거가 부족해요." });
    expect(conflicted.experimental?.categories.styling.level).toBe(7);
    // scope!=key (mixed/타 카테고리)인 레거시 level도 projection에서 강등된다.
    for (const scope of ["mixed", "skin", "technical"]) {
      const legacy = structuredClone(saved);
      (legacy.experimental!.categories.harmony as Record<string, unknown>) =
        { level: 7, scope, evidence: "턱선이 또렷해 보여.", improvement: null };
      expect(projectContent(legacy, null, true, context.faceSpans)
        .experimental?.categories.harmony.level).toBeNull();
    }
  });

  test("P1-01 · level-null technical/mixed limitation은 scope 보존으로 저장 경계를 통과한다", () => {
    for (const scope of ["technical", "mixed"] as const) {
      const raw = faceAnalysis();
      (raw.experimental.categories as Record<string, unknown>).harmony = {
        level: null, observationRef: null, scope,
        limitation: "사진이 흐리거나 압축되면 달라져요.", improvement: null,
      };
      // wire 계약 통과 + materialize 후 projection 동일성(저장 경계) 유지.
      const saved = save(raw);
      expect(saved.experimental?.categories.harmony).toMatchObject({
        level: null, scope, evidence: "사진이 흐리거나 압축되면 달라져요.",
      });
      expect(projectContent(saved, null, true, context.faceSpans)
        .experimental?.categories.harmony.scope).toBe(scope);
    }
    // 카테고리 scope + level-null은 canonical 형태가 아니므로 wire에서 거부된다.
    const raw = faceAnalysis();
    (raw.experimental.categories as Record<string, unknown>).harmony = {
      level: null, observationRef: null, scope: "harmony",
      limitation: "사진이 흐리거나 압축되면 달라져요.", improvement: null,
    };
    expect(schema.safeParse(raw).success).toBe(false);
    const salvaged = salvageFaceContent(raw, context)!;
    // 부분 구제는 scope만 mixed로 정규화하고 limitation 문장은 보존한다.
    expect(salvaged.experimental.categories.harmony).toMatchObject({
      level: null, scope: "mixed", observationRef: null,
      limitation: "사진이 흐리거나 압축되면 달라져요.",
    });
    expect(save(salvaged).experimental?.categories.harmony).toMatchObject({
      level: null, scope: "mixed", evidence: "사진이 흐리거나 압축되면 달라져요.",
    });
  });

  test("P1-01 · 등록 근거의 등록 행동 improvement는 키워드 주제와 달라도 보존한다", () => {
    const raw = faceAnalysis();
    raw.analysis.facts = [high("cheekLine"), high("even"), high("style"), high("mood")];
    raw.analysis.relations = [];
    raw.analysis.recommendations = [];
    (raw.experimental.categories as Record<string, unknown>).harmony = {
      level: 7, scope: "harmony", observationRef: "cheekLine", limitation: null, improvement: "tuckHair",
    };
    const materialized = materializeFaceContent(schema.parse(raw), context);
    expect(materialized.experimental.categories.harmony.improvement).toBe("옆머리를 귀 뒤로 넘겨봐.");
    const sanitized = sanitizeExperimentalEvidence(materialized.experimental, null);
    expect(sanitized.categories.harmony.improvement).toBe("옆머리를 귀 뒤로 넘겨봐.");
    const saved = save({ ...raw, experimental: { categories: {
      ...raw.experimental.categories,
      harmony: { level: 7, scope: "harmony", observationRef: "cheekLine", limitation: null, improvement: "tuckHair" },
    } } });
    expect(saved.experimental?.categories.harmony.improvement).toBe("옆머리를 귀 뒤로 넘겨봐.");
  });

  test("등록된 행동은 실제 관찰·인상과 함께 검증을 통과하고 유지 제안도 지원한다", () => {
    for (const id of observationId.options) {
      const fact: Fact = faceFacts[id];
      if (!fact.action) continue;
      const raw = faceAnalysis();
      raw.analysis.facts = id === "lipPale" ? [high(id), high("muted")] : [high(id)];
      raw.analysis.relations = [];
      raw.analysis.recommendations = [{ observationRef: id, interpretationRef: id, action: fact.action, followUp: null, colorHex: null, timing: "now", estimatedSeconds: 30 }];
      const saved = save({ ...raw, experimental: { categories: Object.fromEntries(
        Object.keys(raw.experimental.categories).map(key => [key, empty])) } });
      expect(saved.analysis.recommendations[0]).toMatchObject({ observationRef: id, observation: fact.observation });
    }
    expect(faceFacts.neat.action).toBe("keepLine");
  });
});
