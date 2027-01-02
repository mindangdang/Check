import { FACE_CONTENT_VERSION, hasEvidenceText, recommendationsFor, type ContentAnalysis, type ContentRegion, type InsightRegion } from "./viral";
import { isUnsafeText, normalizeActionText } from "./contentPolicy";
import { STYLE_REACTIONS } from "./tone";
import { faceConflicts, faceFacts, factList, type Fact, type FactId } from "./faceFacts";
import type { StylingProfile } from "./advisor";
import { excludedActionCategories } from "./contentPolicy";
import { CONFIG } from "./scoring";

// 표현 구간만 바꾼다. 점수와 채점 근거는 호출자가 그대로 유지한다.
export type VerdictGender = "male" | "female";

export interface VerdictBand {
  key: string;
  min: number;
  max: number;
}

export const VERDICT_BANDS: VerdictBand[] = [
  { key: "85-100", min: 85, max: 100 },
  { key: "70-84", min: 70, max: 84 },
  { key: "55-69", min: 55, max: 69 },
  { key: "40-54", min: 40, max: 54 },
  { key: "0-39", min: 0, max: 39 },
];

export function verdictBandFor(score: number): VerdictBand {
  const s = Math.max(0, Math.min(100, Math.round(score)));
  return (
    VERDICT_BANDS.find((b) => s >= b.min && s <= b.max) ??
    (VERDICT_BANDS[VERDICT_BANDS.length - 1] as VerdictBand)
  );
}

interface VerdictPool {
  common: string[];
  male: string[];
  // PENDING_OWNER. 승인된 문구가 생길 때까지 공통 풀만 사용한다.
  female: string[];
}

// Owner 직접 예시 21개만 사용한다 (톤 가이드 교정 3회차, 2026-12-30).
// AI 생성 문구는 풀에 넣지 않는다. 여성 전용은 PENDING_OWNER라 비어 있고,
// 남성 지칭(헴·형·여사친·여친·존잘러·여자들)이 있는 문구는 남성 풀에만 둔다.
// 지칭이 없는 Owner 문구가 공통 fallback이다. 85-100 공통은 승인 문구가
// 없어 비어 있으며, 그 경우 문구를 만들지 않고 빈 문자열을 반환한다.
export const VERDICT_POOLS: Record<string, VerdictPool> = {
  "85-100": {
    common: [],
    male: [
      "헴 오늘 머리 잘됐노",
      "어 여사친 바로꼬셔~ ㄹㅈㄷ꾸안꾸",
      "요이~ 친구 오늘 와꾸 개씹상타치",
      "시술 함? 존잘러 뭔데;;",
      "넌 운동하지마라.. 오늘 여친 생기겠노",
    ],
    female: [],
  },
  "70-84": {
    common: [
      "앞머리 뭔데ㅋㅋㅋ 뭐 소가 핥음?",
      "안경 빼. 빼라고. 아니야. 빼.",
      "너 그 안경 진짜 좋아한다",
    ],
    male: [],
    female: [],
  },
  "55-69": {
    common: [
      "앞머리 개씹에바쌉구림",
      "물 좀 마셔;; 피부 개레전드 노안",
      "일본찐따 사각안경-이 부분 진짜 감동..",
    ],
    male: [
      "조명 세팅만 좀 해봐 하.. 형은 한끗이 없다니까?",
      "눈썹 정리 안 했노ㅋㅋㅋ 여자들 이런 거 바로 본다",
    ],
    female: [],
  },
  "40-54": {
    common: [
      "오늘 피부 에반데;; 꼭 나가야됨?",
      "개똥손이네 머리 연습 좀 해 좀 제발",
      "피부 뒤집어졌노;; 뭘 한거야 도대체 수습ㄱㄱ",
      "입술 각질 뭐노 립밤 바르셈 젭알",
    ],
    male: [],
    female: [],
  },
  "0-39": {
    common: [
      "ㅋㅋ오늘 걍 집에 있으셈 어딜 나가 감히",
      "카메라 억까 같은데 그래도 개쳐웃기노ㅋㅋㅋ다시 찍어 젭알",
      "조명 눈뽕 뭐노 얼굴이 안 보이잖아~!!!",
    ],
    male: ["머리 다시 해 아니 형 뭐하는데 진심;;"],
    female: [],
  },
};

// 승인 원문만 참조한다. 일반 반응은 구간과 대상에 맞는 항목이 있을 때만 사용한다.
const conditional: Partial<Record<FactId, [string, "male" | "common", number]>> = {
  neat: ["85-100", "male", 0],
  bangs: ["70-84", "common", 0],
  wide: ["70-84", "common", 2],
  cover: ["70-84", "common", 1],
  glare: ["55-69", "male", 0],
  lipFlakes: ["40-54", "common", 3],
};

function eligibleFacts(analysis: ContentAnalysis | null | undefined, profile?: StylingProfile | null) {
  if (!analysis || !("facts" in analysis) || analysis.status === "unassessable" ||
      analysis.cameraAnalysis.verdict === "insufficient_evidence") return [];
  const excluded = excludedActionCategories(profile ?? null);
  const facts = factList.safeParse(analysis.facts).data ?? [];
  if (analysis.schemaVersion === FACE_CONTENT_VERSION && analysis.cameraAnalysis.verdict === "camera_likely" &&
      analysis.cameraAnalysis.observationRef && analysis.cameraAnalysis.observations.includes(faceFacts.glare.observation)) {
    facts.push(analysis.cameraAnalysis.observationRef);
  }
  const present = new Set(facts.map(({ id }) => id));
  return facts.filter(({ id, confidence }) => {
    const { reaction }: Fact = faceFacts[id];
    // 상충 관찰이 함께 있으면 신뢰도와 무관하게 전제가 충족되지 않은 것으로 본다.
    const conflicted = faceConflicts.some(([a, b]) =>
      (a === id && present.has(b)) || (b === id && present.has(a)));
    return confidence === "high" && reaction && !conflicted && !excluded.has(reaction.category) &&
      (reaction.category !== "capture" || analysis.cameraAnalysis.verdict === "camera_likely");
  });
}

export function verdictPoolFor(
  score: number, gender: VerdictGender | null | undefined,
  analysis?: ContentAnalysis | null, profile?: StylingProfile | null,
): string[] {
  const band = verdictBandFor(score).key;
  const matched = eligibleFacts(analysis, profile).flatMap(({ id }) => {
    const candidate = conditional[id];
    if (!candidate) return [];
    const [key, audience, index] = candidate;
    if (key !== band || (audience === "male" && gender !== "male")) return [];
    const text = VERDICT_POOLS[key]?.[audience][index];
    const { reaction }: Fact = faceFacts[id];
    return reaction?.direction === (band === "85-100" ? "positive" : "negative") && text ? [text] : [];
  });
  return matched.sort();
}

// 밈 이미지 전제는 문구 풀과 별도로 검증한다. 일반 반응 이미지는 점수 구간과
// 촬영 품질만으로 후보가 되지만, 외모 방향을 전제한 이미지는 그 방향과 직접
// 연결된 유효 관찰이 있을 때만 후보가 된다. 촬영(조명) 관찰은 외모 전제의
// 근거가 아니며, 긍정·부정 관찰이 함께 있으면 상충으로 보아 어느 쪽도 열지
// 않는다. 결측·저신뢰(medium)·상충·제외 카테고리는 eligibleFacts에서 이미
// 걸러진다.
export type VerdictPhotoPremise = "positiveAppearance" | "negativeAppearance";

export function verdictPhotoPremisesFor(
  analysis?: ContentAnalysis | null, profile?: StylingProfile | null,
): VerdictPhotoPremise[] {
  const directions = new Set(
    eligibleFacts(analysis, profile)
      .filter(({ id }) => (faceFacts[id] as Fact).reaction?.category !== "capture")
      .map(({ id }) => (faceFacts[id] as Fact).reaction?.direction),
  );
  if (directions.size !== 1) return [];
  return directions.has("positive") ? ["positiveAppearance"] : ["negativeAppearance"];
}

/** FNV-1a 해시 — 같은 입력이면 항상 같은 인덱스 */
function hashIndex(seed: string, modulo: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % modulo;
}

// Rule-only의 provisional은 유효한 측정일 수 있다. 판독 불가와 촬영 품질은 별도로 확인한다.
export function reliableVerdictCapture(
  result: {
    score: number | null;
    status: "valid" | "provisional" | "retake";
    confidence: number;
    lightingQuality: number | null;
    poseQuality: number | null;
    evaluation: { scoring?: { vlmStatus: string } | null } | null;
  },
  analysis?: ContentAnalysis | null,
): boolean {
  if (result.score == null || result.status === "retake" ||
      result.evaluation?.scoring?.vlmStatus === "unassessable" || analysis?.status === "unassessable") return false;
  if (analysis?.cameraAnalysis.verdict === "insufficient_evidence" &&
      !recommendationsFor(analysis).some(f => f.confidence === "high" && hasEvidenceText(f.observation) &&
        !isUnsafeText(f.observation))) return false;
  return result.confidence >= CONFIG.confidence.normalMin &&
    (result.lightingQuality ?? 0) >= 0.45 && (result.poseQuality ?? 0) >= 0.5;
}

export interface VerdictInput {
  score: number;
  gender: VerdictGender | null | undefined;
  /** 저장·복원 모두에 있는 촬영 신뢰도. 부족하면 주접도 낮춘다. */
  reliableCapture?: boolean;
  /** 측정 식별자. 없으면 점수·구간만으로 고정한다 (구 기록). */
  measurementId?: string | null;
  /** 직전 측정의 문구. 같으면 다음 후보로 밀어 반복을 피한다. */
  previousText?: string | null;
  analysis?: ContentAnalysis | null;
  profile?: StylingProfile | null;
}

/**
 * 한 문장 평가 선택. measurementId+구간+성별 해시로 고정되므로
 * 같은 측정은 re-render·재조회·공유 카드에서 항상 같은 문구이고,
 * 촬영 품질과 점수 구간이 같으면 같은 풀을 쓴다.
 */
export function verdictTextFor(input: VerdictInput): string {
  const band = verdictBandFor(input.score);
  // 촬영 신뢰도가 부족하면 밈 문구를 붙이지 않는다 (AI 중립 문구도 만들지 않음).
  if (input.reliableCapture === false) return "";
  const pool = verdictPoolFor(input.score, input.gender, input.analysis, input.profile);
  // 승인된 Owner 문구가 없는 구간·성별은 빈 문자열 (PENDING_OWNER).
  if (pool.length === 0) return "";
  const seed = `${input.measurementId ?? "legacy"}|${band.key}|${input.gender === "male" ? "male" : "common"}`;
  let idx = hashIndex(seed, pool.length);
  if (input.previousText && pool[idx] === input.previousText && pool.length > 1) {
    idx = (idx + 1) % pool.length;
  }
  return pool[idx] as string;
}

// 단일 관찰 문장에서 조절 가능한 대상과 상태가 함께 확인되는 경우만 쓴다.
// 문맥이 불확실하거나 여러 판단이 섞이면 원래 분석만 남긴다.
function styleReaction(observation: string, region?: ContentRegion | InsightRegion) {
  if (!hasEvidenceText(observation) || isUnsafeText(observation)) return undefined;
  if (/[.!?。,\n;:]/.test(observation.trim().replace(/[.。]$/, ""))) return undefined;
  const text = normalizeActionText(observation);
  if (/없|않|아니|아닌|아님|아닐|안보|안가|안겹|안번|안뭉|안들|안비|안돼|안됨|못|불가|어려|불명|보이지|전혀/.test(text)) return undefined;
  if (/줄어|해결|개선|사라|방지|막아|정돈|잘잡|벗어나|잡아|잡힌|반사광을|반사를|바로잡|가려주|가려줌|가려진|가려져/.test(text)) return undefined;
  if (/약간|살짝|미세|조금|거의|희미|일부러|의도|예시|가정|면|경우|듯|같|추정|불확실|가능|수있|보일|흐릿/.test(text)) return undefined;
  if (/추천|해봐|하세요|해야|때문|만들|걸까|건지|바르|바꿔|바꾸|정리해|고쳐/.test(text)) return undefined;
  // 앞 절이 다른 대상의 긍정 평가로 끝날 때만 독립된 뒤 절을 검사한다.
  const contrast = observation.trim().match(
    /^(?:앞머리|머리|안경|눈썹|입술|화장)(?:는|가|은|이)?\s*(?:잘\s*|자연스럽게\s*)?(?:정리됐|정리되었|단정하|어울리|깔끔하)(?:지만|고)\s*((?:빛|조명).+)$/,
  );
  const evidence = contrast?.[1] ?? observation;
  const clause = normalizeActionText(evidence).replace(/^사진에서/, "").replace(/(?:요|보입니다|보임|습니다)$/, "");
  const reaction = STYLE_REACTIONS.find(({ regions, match }) =>
    (!region || region === "overall" || regions.some(target =>
      target === region || (region === "glasses" && (target === "eye" || target === "brow")))) && match.test(clause));
  return reaction && { reaction, evidence };
}

// 반응과 요약은 같은 관찰을 쓰고, 기존 스타일 근거도 별도로 보존한다.
export function verdictState(
  score: number, reliableCapture: boolean, analysis: ContentAnalysis | null, gender?: VerdictGender | null,
  policy?: { profile: StylingProfile | null },
): { summary: string; reaction?: string; styleEvidence?: string; showLowMeme: boolean } {
  const observation = analysis?.currentStyle.evidence.find(text => hasEvidenceText(text) && !isUnsafeText(text));
  if (!reliableCapture || analysis?.status === "unassessable") {
    return {
      summary: "사진으로는 잘 모르겠어. 빛이랑 각도부터 확인해 봐.",
      styleEvidence: analysis?.status === "unassessable" ? undefined : observation,
      showLowMeme: false,
    };
  }
  const neutral = { summary: observation ?? "", showLowMeme: false };
  const band = verdictBandFor(score);
  if (!analysis || band.min >= 55) return neutral;

  // 결과 화면에서는 구조화된 관찰만 쓴다. 종전 반응 분석은 구 기록 호환용이다.
  if (policy || "facts" in analysis) {
    const facts = eligibleFacts(analysis, policy?.profile);
    const issue = facts.find(({ id }) => (faceFacts[id] as Fact).reaction?.direction === "negative");
    if (!issue) return neutral;
    const evidence = faceFacts[issue.id].observation;
    return { summary: evidence, styleEvidence: observation === evidence ? undefined : observation,
      showLowMeme: Math.round(score) < 50 };
  }
  const camera = analysis.cameraAnalysis;
  const candidates = recommendationsFor(analysis).filter(f => f.confidence === "high").map(f => ({
    observation: f.observation, region: "type" in f && f.type === "capture" ? "capture" as const : f.region,
  }));
  if (camera.verdict === "camera_likely") {
    candidates.push(...camera.observations.map(observation => ({ observation, region: "capture" as const })));
  }
  for (const candidate of candidates) {
    const match = styleReaction(candidate.observation, candidate.region);
    if (!match) continue;
    const { reaction, evidence } = match;
    const strong = gender === "male" && "maleStrong" in reaction ? reaction.maleStrong : reaction.strong;
    const text = band.min === 0 ? strong : reaction.deadpan;
    const approved = Object.values(VERDICT_POOLS).some(pool =>
      pool.common.includes(text) || (gender === "male" && pool.male.includes(text)));
    if (!approved) continue;
    return {
      summary: evidence,
      styleEvidence: observation === evidence ? undefined : observation,
      reaction: text,
      showLowMeme: Math.round(score) < 50,
    };
  }
  return neutral;
}
