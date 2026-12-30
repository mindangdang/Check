import { hasEvidenceText, type ContentAnalysis, type ContentRegion } from "./viral";
import { isUnsafeText, normalizeActionText } from "./contentPolicy";
import { STYLE_REACTIONS } from "./tone";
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

export const VERDICT_POOLS: Record<string, VerdictPool> = {
  "85-100": {
    common: [
      "사진 한 장만 달랬지 화보를 달랬냐고",
      "프사 바꿔. 바꾸라고. 지금.",
      "거울아 비켜. 나도 좀 보자.",
      "이거 셀카 맞음? 화보 아님?",
      "오늘 사진 분위기 제대로 잡혔네",
      "이 사진 삭제 버튼 누가 좀 치워",
      "잠깐만. 나 아직 보는 중.",
      "오늘 좀 느좋인데?",
      "이거 그냥 지나치기 아까운데",
      "아 이래서 다들 거울을 사는구나",
      "한 장 더 찍으면 앨범이 바빠지겠다",
      "앨범에 즐겨찾기부터 해놔",
      "이걸 혼자 보고 있었어?",
      "이거 혼자 보려고 찍음? 보내셈",
      "잠깐;; 사진 한 장만 더. 나도 갖게.",
    ],
    male: ["헴 오늘 존잘러 뭔데;;", "남친짤 바로ㄱㄱ", "요이~ 친구 오늘 와꾸 개씹상타치", "넌 셀카 그만 찍어라.. 앨범 터지겠노", "앞카메라 오늘 계탔노"],
    female: [],
  },
  "70-84": {
    common: [
      "오 오늘 좀 느좋인데?",
      "딱 이대로 가자",
      "한 장 더 찍어봐. 잘 나왔다.",
      "이걸 왜 이제 보여줌?",
      "거울 좀 빌려봐 나도 보게",
      "이 정도면 셀카 건졌다",
      "응. 이대로 나가도 됨.",
      "좋은데? 한번 더 봄",
      "오늘 분위기 괜찮은데?",
      "이거 프사 후보에 넣어놔",
      "한 장 더 찍으셈",
      "이 사진은 저장해둘 만하네",
      "이거 셀카임?",
      "오~ 오늘 좀 치네",
      "이 사진 저장ㄱㄱ",
    ],
    male: ["오늘 좀 잘생겼네", "이 사진 남친짤로 써도 됨?", "오늘 셀카 쌉가능", "프사 건졌노"],
    female: [],
  },
  "55-69": {
    common: [
      "괜찮은데? 이제 신발 신자",
      "딱 한 끗만 더 볼까",
      "오늘 이대로도 충분함",
      "거울은 이제 그만 봐도 됨",
      "응. 나가도 됨.",
      "무난하게 잘 나왔다",
      "더 손댈지 말지 고민 중? 난 여기서 끝.",
      "거울 몇 번 봄?",
      "신발 신어. 늦겠다.",
      "이대로 한 장 더 찍어봐",
      "한 끗만 보고 가셈",
      "지금 느낌 괜찮다",
      "아니 아직도 거울 봄?",
      "오늘은 이쯤에서 출발",
      "나갈 준비ㄱㄱ",
    ],
    male: ["형 이대로 가자"],
    female: [],
  },
  "40-54": {
    common: [
      "일단 사진은 봤고",
      "응. 다음은 거울.",
      "한 군데만 보고 끝내자",
      "너 거울 진짜 좋아한다",
      "봤음. 이제 출발 준비.",
      "거울 앞에서 회의 길어지겠다",
      "응. 거울 한 번 더.",
      "한 번 더 볼 거면 거울로",
      "이쯤에서 실물 확인",
      "일단 여기까진 봄",
      "약속 몇 시임?",
      "가방 챙겼음?",
      "잠깐. 지금 급함?",
      "일단 가방부터 챙겨",
      "잠깐만;;",
    ],
    male: ["형 거울 한 번만 봐봐"],
    female: [],
  },
  "0-39": {
    common: [
      "거울 봐봐. 지금.",
      "일단 거울 좀 보자. 지금.",
      "이 사진은 여기까지",
      "한 장 더. 빨리.",
      "잠깐. 거울로도 확인해 봐.",
      "거울 앞으로ㄱㄱ",
      "한 번만 더 체크하고 출발",
      "이거 한 장만 찍었음?",
      "잠깐;; 사진 한 장 더",
      "사진 다시 찍어봐. 빨리.",
      "일단 거울 앞으로 와봐",
      "거울 어딨음?",
      "딱 한 번만 더 보셈",
      "잠깐만. 딱 한 번 더.",
      "자, 이제 거울 차례",
    ],
    male: ["형 잠깐만. 한 장 더 찍어봐.", "사진 다시 찍어봐 젭알"],
    female: [],
  },
};

// 기존 공개 레지스트리도 같은 중립 문구를 참조한다.
export const MEME_VERDICTS: Record<string, string[]> = Object.fromEntries(
  Object.entries(VERDICT_POOLS).map(([key, pool]) => [key, pool.common]),
);

/** 구간·성별 풀 (공통 + 성별 전용). 성별 미확정이면 공통만. */
export function verdictPoolFor(
  score: number,
  gender: VerdictGender | null | undefined,
): string[] {
  const pool = VERDICT_POOLS[verdictBandFor(score).key] as VerdictPool;
  return gender === "male" || gender === "female" ? [...pool.common, ...pool[gender]] : [...pool.common];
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
      !analysis.topFixes.some(f => f.confidence === "high" && hasEvidenceText(f.observation) &&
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
}

/**
 * 한 문장 평가 선택. measurementId+구간+성별 해시로 고정되므로
 * 같은 측정은 re-render·재조회·공유 카드에서 항상 같은 문구이고,
 * 촬영 품질과 점수 구간이 같으면 같은 풀을 쓴다.
 */
export function verdictTextFor(input: VerdictInput): string {
  const band = verdictBandFor(input.score);
  const pool = input.reliableCapture === false
    ? ["잠깐. 한 장만 더 볼까?", "이 사진으론 잘 모르겠어", "거울로도 한 번 봐봐", "사진 한 장으로 결론 내리진 말자"]
    : verdictPoolFor(input.score, input.gender);
  const seed = `${input.measurementId ?? "legacy"}|${band.key}|${input.gender === "male" ? "male" : "common"}`;
  let idx = hashIndex(seed, pool.length);
  if (input.previousText && pool[idx] === input.previousText && pool.length > 1) {
    idx = (idx + 1) % pool.length;
  }
  return pool[idx] as string;
}

// 단일 관찰 문장에서 조절 가능한 대상과 상태가 함께 확인되는 경우만 쓴다.
// 문맥이 불확실하거나 여러 판단이 섞이면 원래 분석만 남긴다.
function styleReaction(observation: string, region?: ContentRegion) {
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
    (!region || region === "overall" || regions.some(target => target === region)) && match.test(clause));
  return reaction && { reaction, evidence };
}

// 반응과 요약은 같은 관찰을 쓰고, 기존 스타일 근거도 별도로 보존한다.
export function verdictState(
  score: number, reliableCapture: boolean, analysis: ContentAnalysis | null, gender?: VerdictGender | null,
): { summary: string; reaction?: string; styleEvidence?: string; showLowMeme: boolean } {
  const observation = analysis?.currentStyle.evidence.find(text => hasEvidenceText(text) && !isUnsafeText(text));
  if (!reliableCapture || analysis?.status === "unassessable") {
    return {
      summary: "사진으로는 잘 모르겠어. 빛이랑 각도부터 확인해 봐.",
      styleEvidence: analysis?.status === "unassessable" ? undefined : observation,
      showLowMeme: false,
    };
  }
  const neutral = { summary: observation ?? "오늘은 여기까지. 점수 상세도 봐봐.", showLowMeme: false };
  const band = verdictBandFor(score);
  if (!analysis || band.min >= 55) return neutral;

  const camera = analysis.cameraAnalysis;
  const candidates = analysis.topFixes.filter(f => f.confidence === "high").map(f => ({
    observation: f.observation, region: f.type === "capture" ? "capture" as const : f.region,
  }));
  if (camera.verdict === "camera_likely") {
    candidates.push(...camera.observations.map(observation => ({ observation, region: "capture" as const })));
  }
  for (const candidate of candidates) {
    const match = styleReaction(candidate.observation, candidate.region);
    if (!match) continue;
    const { reaction, evidence } = match;
    const strong = gender === "male" && "maleStrong" in reaction ? reaction.maleStrong : reaction.strong;
    return {
      summary: evidence,
      styleEvidence: observation === evidence ? undefined : observation,
      reaction: band.min === 0 ? strong : reaction.deadpan,
      showLowMeme: Math.round(score) < 50,
    };
  }
  return neutral;
}
