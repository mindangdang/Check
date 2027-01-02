import { z } from "zod";
import { faceFacts, faceConflicts, factList, factSchema, salvageFacts, type Fact, type FactId } from "./faceFacts";
import { longerMiddle, type FaceSpans } from "./faceGeometry";

// ID 하나가 허용된 영역·특징·상태 조합을 가리킨다. 표시 문장과 행동은 faceFacts에서만 가져온다.
export const faceRegions = {
  face_proportion: ["얼굴 비율", "가로세로, 상·중·하안부, 중심축"],
  face_shape: ["얼굴형", "전체 윤곽, 좌우 배치"],
  forehead: ["이마", "폭, 노출 높이, 헤어라인"],
  eyebrows: ["눈썹", "아치, 각도, 굵기, 길이, 밀도, 눈과의 거리"],
  eyes: ["눈매", "가로세로, 눈꼬리, 눈 사이 간격, 눈꺼풀"],
  periocular: ["눈 주변", "눈 밑 그림자, 애교살, 눈두덩이"],
  nose: ["코", "정면 폭, 콧대의 명암, 코끝, 주변 조화"],
  cheeks: ["광대·볼", "윤곽, 볼륨 분포와 입체감"],
  lips_philtrum: ["입술·인중", "비율, 입술선, 입꼬리, 인중, 색, 표면"],
  jaw_chin: ["하관", "폭, 턱선, 턱끝, 입술과 턱 사이"],
  skin: ["피부 표현", "색 균일성, 붉은기, 결, 광택"],
  hair: ["헤어", "가르마, 앞머리, 볼륨, 길이, 얼굴 프레이밍"],
  grooming_makeup: ["그루밍·메이크업", "눈썹 정돈, 수염, 립, 아이라인, 베이스"],
  fashion_accessories: ["착장·액세서리", "안경, 액세서리, 넥라인, 의상 색상"],
  overall_aesthetic: ["전체 스타일", "시각적 인상, 스타일 일관성, 전체 조화"],
} as const;
type Region = keyof typeof faceRegions;
type State = readonly [Region, string, string];
const states = {
  middle: ["face_proportion", "세 구간", "중안부가 가장 김"],
  longFace: ["face_proportion", "가로세로", "세로가 김"],
  wideFace: ["face_proportion", "가로세로", "가로가 넓음"],
  axis: ["face_proportion", "중심축", "코끝과 턱끝이 나란함"],
  round: ["face_shape", "윤곽", "둥근 곡선"],
  angular: ["face_shape", "윤곽", "각진 하관"],
  balancedSides: ["face_shape", "좌우 배치", "볼의 굽은 높이가 비슷함"],
  forehead: ["forehead", "노출", "중앙 헤어라인이 보임"],
  fringe: ["forehead", "노출", "앞머리에 가림"],
  temple: ["forehead", "헤어라인", "양옆이 둥글게 이어짐"],
  broadForehead: ["forehead", "폭", "양옆까지 드러남"],
  arch: ["eyebrows", "모양", "높은 산과 가는 꼬리"],
  straight: ["eyebrows", "모양", "일자"],
  thickBrow: ["eyebrows", "굵기", "앞이 더 굵음"],
  thinBrow: ["eyebrows", "굵기", "끝까지 가늘음"],
  longBrow: ["eyebrows", "길이", "눈꼬리 밖까지"],
  shortBrow: ["eyebrows", "길이", "눈꼬리 안쪽까지"],
  browAngle: ["eyebrows", "각도", "꼬리가 높음"],
  denseBrow: ["eyebrows", "밀도", "앞쪽이 촘촘함"],
  browGap: ["eyebrows", "눈과의 거리", "좁아 보임"],
  browSpace: ["eyebrows", "눈과의 거리", "넓어 보임"],
  eyeUp: ["eyes", "눈꼬리", "위로 향함"],
  eyeDown: ["eyes", "눈꼬리", "아래로 향함"],
  eyeWide: ["eyes", "가로세로", "가로가 김"],
  eyeRound: ["eyes", "가로세로", "세로가 넓어 보임"],
  eyeGap: ["eyes", "눈 사이", "눈 폭보다 넓어 보임"],
  lid: ["eyes", "눈꺼풀", "눈꼬리까지 선이 이어짐"],
  eyeBalance: ["eyes", "눈썹과의 관계", "선이 나란함"],
  shadow: ["periocular", "눈 밑", "그림자"],
  lowerLid: ["periocular", "눈 밑", "가느다란 곡선"],
  upperLid: ["periocular", "눈두덩이", "중앙의 밝은 빛"],
  noseWidth: ["nose", "정면 폭", "눈 안쪽 간격과 비슷함"],
  bridge: ["nose", "콧대", "양옆에 가는 그림자"],
  tip: ["nose", "코끝", "둥근 윤곽"],
  noseLight: ["nose", "코 옆", "빛 반사"],
  cheekLine: ["cheeks", "광대", "턱보다 넓음"],
  cheeks: ["cheeks", "볼의 명암", "중앙이 밝음"],
  lipFull: ["lips_philtrum", "두께", "아래가 더 두꺼움"],
  lipLine: ["lips_philtrum", "입술선", "윗입술 중앙이 선명함"],
  corners: ["lips_philtrum", "입꼬리", "위로 향함"],
  philtrum: ["lips_philtrum", "인중", "짧아 보임"],
  lipPale: ["lips_philtrum", "색", "연함"],
  lipFlakes: ["lips_philtrum", "표면", "각질이 들뜸"],
  jawLine: ["jaw_chin", "턱선", "둥글게 이어짐"],
  chin: ["jaw_chin", "턱끝", "둥근 곡선"],
  jawWidth: ["jaw_chin", "하관 폭", "턱끝 쪽으로 좁아짐"],
  chinSpace: ["jaw_chin", "입술 아래", "여백이 넓음"],
  even: ["skin", "색 균일성", "양 볼 톤이 고름"],
  red: ["skin", "색", "볼의 붉은기"],
  texture: ["skin", "결", "볼이 거칠어 보임"],
  gloss: ["skin", "광택", "코 옆에 집중"],
  part: ["hair", "가르마", "한쪽으로 쏠림"],
  coveredBrow: ["hair", "앞머리", "눈썹 대부분을 덮음"],
  bangs: ["hair", "앞머리", "한쪽에 뭉침"],
  flat: ["hair", "볼륨", "볼에 붙음"],
  volume: ["hair", "볼륨", "볼 양옆에서 퍼짐"],
  length: ["hair", "길이", "턱선 아래까지"],
  neat: ["hair", "프레이밍", "턱선을 따라 정돈됨"],
  browLoose: ["grooming_makeup", "눈썹 결", "여러 방향으로 뻗음"],
  beard: ["grooming_makeup", "수염", "턱선을 따라 정돈됨"],
  liner: ["grooming_makeup", "아이라인", "눈꼬리까지 가늘게 이어짐"],
  base: ["grooming_makeup", "베이스", "볼에 얇게 펴짐"],
  lipstick: ["grooming_makeup", "립", "중앙이 진함"],
  frame: ["fashion_accessories", "안경테", "각진 형태"],
  wide: ["fashion_accessories", "안경 폭", "얼굴보다 넓음"],
  cover: ["fashion_accessories", "안경 윗선", "눈썹을 가림"],
  alignedFrame: ["fashion_accessories", "안경 윗선", "눈썹 아래로 나란함"],
  outfitColor: ["fashion_accessories", "색 조합", "셔츠와 안경이 어울림"],
  earrings: ["fashion_accessories", "귀걸이", "턱선 옆에서 반짝임"],
  neckline: ["fashion_accessories", "넥라인", "둥근 옷깃"],
  muted: ["fashion_accessories", "상의 색", "낮은 채도"],
  style: ["overall_aesthetic", "일관성", "헤어와 착장이 자연스럽게 이어짐"],
  mood: ["overall_aesthetic", "분위기", "차분함"],
  softStyle: ["overall_aesthetic", "전체 조화", "헤어와 옷깃에 둥근 선이 반복됨"],
} as const satisfies Record<Exclude<FactId, "glare">, State>;

export type ObservationId = keyof typeof states;
export const observationId = z.enum(Object.keys(states) as [ObservationId, ...ObservationId[]]);
export const observationSchema = factSchema.extend({ id: observationId });
export type Observation = z.infer<typeof observationSchema>;
export const observationList = z.array(observationSchema).max(12).refine(items => {
  const ids = new Set<FactId>(items.map(item => item.id));
  return factList.safeParse(items).success && !faceConflicts.some(([a, b]) => ids.has(a) && ids.has(b));
});
export const glareObservation = factSchema.extend({ id: z.literal("glare") });

/* ---------- 점수 근거 canonical registry ----------
 * vibe/harmony/styling/skin 근거 분류의 단일 출처다. Luna 프롬프트의
 * 후보 목록, 공급자 schema의 observationRef enum, 근거 선택, 주제 검증,
 * level 확정, 최종 집계가 모두 이 registry를 참조한다. 관찰 문장의
 * 키워드 주제 검사가 이 분류를 뒤집지 않는다.
 *
 * 권한은 분리한다: 모든 관찰은 관찰·노출할 수 있고, 등록 행동이 있는
 * 관찰은 스타일링 추천 근거가 될 수 있지만, 점수 반영은 score에 열거된
 * 카테고리에서만 허용한다. 코끝(tip)·인중(philtrum)·눈썹-눈 거리
 * (browGap/browSpace)·긴 얼굴형(longFace, 같은 가로세로 차원의
 * wideFace 포함)과 측정 관찰(middle)은 어떤 카테고리의 점수 근거도
 * 될 수 없다. 관계 해석도 점수 근거가 아니며, 금지 관찰을 포함한
 * 관계로 간접 연결하지 않는다. */
export const SCORE_CATEGORIES = ["harmony", "skin", "styling", "vibe"] as const;
export type ScoreCategory = (typeof SCORE_CATEGORIES)[number];

const scoreByRegion: Record<Region, readonly ScoreCategory[]> = {
  face_proportion: ["harmony"],
  face_shape: ["harmony"],
  forehead: ["harmony"],
  eyebrows: ["harmony"],
  eyes: ["harmony"],
  periocular: ["harmony"],
  nose: ["harmony"],
  cheeks: ["harmony"],
  lips_philtrum: ["harmony"],
  jaw_chin: ["harmony"],
  skin: ["skin"],
  hair: ["styling"],
  grooming_makeup: ["styling"],
  fashion_accessories: ["styling"],
  overall_aesthetic: ["styling", "vibe"],
};

// 관찰·인상·스타일링 추천은 허용하되 점수 반영만 차단하는 관찰이다.
export const scoreExcludedObservations = [
  "middle", "tip", "philtrum", "browGap", "browSpace", "longFace", "wideFace",
] as const satisfies readonly ObservationId[];
const scoreExcluded = new Set<ObservationId>(scoreExcludedObservations);

export interface ObservationPermissions {
  /** 사진 관찰로 선택할 수 있다. */
  observe: boolean;
  /** 관찰·인상 문장을 노출할 수 있다. 잘된 점/개선 여지 라벨은 별도다. */
  expose: boolean;
  /** 등록 행동이 있어 스타일링 추천 근거가 될 수 있다. */
  recommend: boolean;
  /** level을 뒷받침할 수 있는 점수 카테고리. 빈 배열이면 점수 반영 금지. */
  score: readonly ScoreCategory[];
}

export const observationPermissions = Object.fromEntries(
  (Object.keys(states) as ObservationId[]).map(id => {
    const fact: Fact = faceFacts[id];
    return [id, {
      observe: true,
      expose: true,
      recommend: !!fact.action,
      score: scoreExcluded.has(id) ? [] : scoreByRegion[states[id][0]],
    } satisfies ObservationPermissions];
  }),
) as Record<ObservationId, ObservationPermissions>;

export function scoreCategoriesFor(id: ObservationId): readonly ScoreCategory[] {
  return observationPermissions[id].score;
}
export function canScore(id: ObservationId, key: ScoreCategory): boolean {
  return scoreCategoriesFor(id).includes(key);
}
export const scoreCandidates = Object.fromEntries(
  SCORE_CATEGORIES.map(key => [key,
    (Object.keys(states) as ObservationId[]).filter(id => canScore(id, key))]),
) as Record<ScoreCategory, ObservationId[]>;

// 등록 관찰 문장 → ID. 자유 문장 근거가 등록 관찰과 정확히 같으면
// 키워드 주제가 아니라 registry 분류로 판정한다.
const observationIdByText = new Map<string, ObservationId>(
  (Object.keys(states) as ObservationId[]).map(id => [faceFacts[id].observation, id]),
);
export function registeredObservationId(text: string): ObservationId | undefined {
  return observationIdByText.get(text);
}

// 프롬프트의 카테고리별 후보와 금지 지시는 registry에서 생성한다.
export const scoreGuide = [
  ...SCORE_CATEGORIES.map(key => `${key} 근거 ID: ${scoreCandidates[key].join(",")}`),
  `점수 근거 금지 ID(관찰·스타일링 추천만 가능): ${scoreExcludedObservations.join(",")}`,
].join("\n");

export function resolveObservation(item: Observation, spans?: FaceSpans) {
  const { id, confidence } = item;
  const [region, feature, observedState] = states[id];
  const fact: Fact = faceFacts[id];
  const measured = id === "middle";
  if (measured && !longerMiddle(spans)) return;
  return {
    observationId: id, region, feature, observedState, confidence,
    source: measured ? "measured" as const : "visual" as const,
    measurementRefs: measured ? ["faceSpans.upper", "faceSpans.middle", "faceSpans.lower"] : [],
    limitations: measured ? ["정면 사진에서 보이는 인상이야."] :
      confidence === "medium" ? ["사진에서 일부만 보여."] : [],
    observation: fact.observation,
    interpretation: { observationRefs: [id], regions: [region], visualImpression: fact.impression },
  };
}

function relation(observationRefs: ObservationId[], visualImpression: string) {
  return {
    observationRefs, visualImpression,
    regions: [...new Set(observationRefs.map(id => states[id][0]))],
    // 각 관찰이 명확한 현재 사진에서만 해석한다.
    limitations: ["정면 사진에서 보이는 인상이야."],
  };
}
export const interpretations = {
  browEye: relation(["arch", "eyeUp"], "눈썹 산과 올라간 눈꼬리가 눈매의 방향을 또렷하게 살려 줘."),
  softEye: relation(["straight", "eyeDown"], "일자 눈썹 아래로 눈꼬리가 내려가 차분한 인상이 느껴져."),
  shapeHair: relation(["round", "volume"], "볼과 옆머리의 곡선이 이어져 윤곽이 부드러워 보여."),
  foreheadHair: relation(["broadForehead", "bangs"], "앞머리가 모인 쪽과 반대쪽의 이마 여백이 다르게 느껴져."),
  middleHair: relation(["middle", "flat"], "볼에 붙은 옆머리가 얼굴 중앙의 세로선을 더 강조해."),
  frameBrow: relation(["wide", "cover", "arch"], "얼굴 폭보다 넓은 테와 눈썹에 겹친 윗선이 눈가의 가로선을 강조해."),
  lipOutfit: relation(["lipLine", "lipstick", "muted"], "차분한 상의 위로 입술선과 립 컬러가 더 선명하게 보여."),
  cheekHair: relation(["cheekLine", "neat", "jawLine"], "옆머리가 볼에서 턱까지 이어지는 곡선을 따라 하관을 감싸 줘."),
  faceStyle: relation(["round", "softStyle"], "둥근 얼굴선이 헤어와 옷깃의 곡선으로 이어져 부드러운 인상이 느껴져."),
};
type RelationId = keyof typeof interpretations;
export const relationId = z.enum(Object.keys(interpretations) as [RelationId, ...RelationId[]]);
export const interpretationId = z.union([observationId, relationId]);
export function linkedInterpretation(id: ObservationId, ref: z.infer<typeof interpretationId>, relations: RelationId[]) {
  return id === ref || relations.some(key => key === ref && interpretations[key].observationRefs.includes(id));
}
export const relationList = z.array(relationId).max(3).refine(items => new Set(items).size === items.length);
export function groundedRelations(ids: RelationId[], observations: Observation[]) {
  const high = new Set(observations.filter(item => item.confidence === "high").map(item => item.id));
  return ids.filter(id => interpretations[id].observationRefs.every(ref => high.has(ref)));
}
// 관계 해석은 점수 근거가 아니다. 금지·측정 관찰을 포함한 관계는
// 해석 노출과 무관하게 어떤 카테고리의 level도 뒷받침할 수 없다.
export function relationScoreCategories(id: RelationId): readonly ScoreCategory[] {
  const refs = interpretations[id].observationRefs;
  if (refs.some(ref => scoreExcluded.has(ref))) return [];
  return SCORE_CATEGORIES.filter(key => refs.every(ref => canScore(ref, key)));
}

export const ontologyGuide = [
  ...Object.entries(faceRegions).map(([key, [name, features]]) =>
    key + " " + name + "(" + features + ") " + Object.entries(states)
      .filter(([, state]) => state[0] === key)
      .map(([id, [, feature, state]]) => id + "/" + feature + "/" + state).join(" ")),
  "relations " + Object.entries(interpretations).map(([id, value]) =>
    id + "=" + value.observationRefs.join("+")).join(" "),
].join("\n");

export function selectObservations(raw: unknown, spans?: FaceSpans) {
  const candidates = (salvageFacts(raw, observationId.options.length, faceConflicts) ?? []).flatMap(item => {
    const parsed = observationSchema.safeParse(item);
    return parsed.success && resolveObservation(parsed.data, spans) ? [parsed.data] : [];
  });
  const selected: Observation[] = [];
  const seen = new Set<Region>();
  // 신뢰도 안에서 모델의 정보 가치 순서를 유지하며 서로 다른 영역을 먼저 고른다.
  for (const confidence of ["high", "medium"]) {
    const group = candidates.filter(item => item.confidence === confidence);
    const rest: Observation[] = [];
    for (const item of group) {
      const region = states[item.id][0];
      if (seen.has(region)) rest.push(item);
      else selected.push(item);
      seen.add(region);
    }
    selected.push(...rest);
  }
  return selected.slice(0, 12);
}
