import { z } from "zod";
import type { InsightRegion } from "./viral";
import type { ActionType } from "./styleActions";
import type { ActionCategory } from "./contentPolicy";

// 사진에서 확인한 상태만 선택한다. 인상과 행동은 모델의 자유 문장이 아닌 검토된 조합이다.
export type Fact = {
  region: InsightRegion | "capture";
  observation: string;
  impression?: string;
  point?: readonly ["잘된 점" | "개선 여지", string];
  action?: ActionType;
  reaction?: { direction: "positive" | "negative"; category: ActionCategory | "capture" };
};

function visual(region: InsightRegion, observation: string, impression: string, point: string, action?: ActionType): Fact {
  return { region, observation, impression, point: ["잘된 점", point], action };
}

// 코끝·인중·눈썹-눈 거리·긴 얼굴형(및 같은 차원의 반대 상태)은 사실 관찰과
// 시각적 인상, 스타일링 행동까지만 허용한다. 잘된 점/개선 여지 라벨은
// 등급·감점 연결이므로 두지 않으며 점수 근거 자격은 faceOntology의
// canonical registry에서 별도로 차단한다.
function observed(region: InsightRegion, observation: string, impression: string, action?: ActionType): Fact {
  return { region, observation, impression, action };
}

export const faceFacts = {
  wideFace: observed("contour", "얼굴의 가로 폭이 세로에 비해 넓어 보여.", "가로선이 먼저 눈에 들어와."),
  axis: visual("contour", "코끝과 턱끝이 얼굴 중앙에 나란히 보여.", "얼굴 중심선이 또렷해 보여.", "코와 턱의 방향이 자연스럽게 이어져."),
  round: visual("contour", "볼에서 턱으로 둥근 윤곽이 이어져.", "얼굴선이 부드러워 보여.", "볼과 턱의 곡선이 자연스럽게 이어져."),
  angular: visual("contour", "광대 아래에서 턱선이 각져 보여.", "윤곽이 선명해 보여.", "볼과 턱의 경계가 또렷해."),
  balancedSides: visual("contour", "양쪽 볼의 윤곽이 비슷한 높이에서 굽어.", "좌우 배치가 안정적으로 보여.", "양쪽 볼의 곡선이 고르게 이어져."),
  temple: visual("forehead", "이마 양옆의 헤어라인이 둥글게 이어져.", "얼굴 윗부분이 부드럽게 보여.", "관자놀이 쪽 곡선이 자연스러워."),
  broadForehead: visual("forehead", "이마 양옆까지 넓게 드러나 있어.", "얼굴 위쪽이 시원해 보여.", "눈썹 위 여백이 잘 보여."),
  denseBrow: visual("brow", "눈썹 앞쪽의 결이 촘촘해 보여.", "눈가가 선명해 보여.", "눈썹 앞쪽의 윤곽이 또렷해."),
  thinBrow: visual("brow", "눈썹이 끝까지 가늘게 이어져.", "눈가가 가볍게 보여.", "눈썹 꼬리까지 선이 고르게 이어져."),
  shortBrow: visual("brow", "눈썹 꼬리가 눈꼬리 안쪽에서 끝나.", "눈가의 여백이 넓어 보여.", "눈꼬리의 방향이 잘 드러나."),
  browSpace: observed("brow", "눈과 눈썹 사이에 여백이 넓어 보여.", "눈매가 시원해 보여."),
  eyeGap: visual("eye", "두 눈 사이가 한쪽 눈의 폭보다 넓어 보여.", "눈매가 여유롭게 느껴져.", "눈 안쪽의 여백이 잘 드러나."),
  eyeRound: visual("eye", "눈매의 위아래 폭이 가로에 비해 넓어 보여.", "눈매가 둥글게 느껴져.", "눈동자 주변의 곡선이 또렷해."),
  lid: visual("eye", "눈꺼풀 선이 눈꼬리까지 이어져.", "눈매의 윤곽이 뚜렷해 보여.", "눈꺼풀과 눈꼬리의 선이 자연스럽게 이어져."),
  shadow: visual("underEye", "눈 밑에 그림자가 보여.", "눈 아래쪽에 명암이 생겨 보여.", "눈 밑의 경계가 잘 드러나."),
  lowerLid: visual("underEye", "눈 바로 아래에 가느다란 곡선이 보여.", "눈매가 부드럽게 느껴져.", "눈 밑의 선이 눈매를 따라 이어져."),
  upperLid: visual("eye", "눈두덩이 중앙에 빛이 더 밝게 비쳐.", "눈가에 입체감이 느껴져.", "눈꺼풀을 따라 빛이 자연스럽게 이어져."),
  bridge: visual("nose", "콧대 양옆에 가느다란 그림자가 보여.", "코의 세로선이 또렷해 보여.", "얼굴 중앙의 명암이 잘 드러나."),
  tip: observed("nose", "코끝의 윤곽이 둥글게 보여.", "얼굴 중앙이 부드럽게 느껴져."),
  cheeks: visual("cheek", "볼 중앙이 볼 바깥쪽보다 밝게 보여.", "볼에 입체감이 느껴져.", "볼의 명암이 자연스럽게 이어져."),
  corners: visual("lip", "입꼬리가 입술 중앙보다 살짝 올라가 있어.", "입매가 밝게 느껴져.", "입술선의 방향이 또렷해."),
  philtrum: observed("lip", "코끝과 입술 사이가 짧아 보여.", "코와 입술이 가까워 보여."),
  chin: visual("jaw", "턱끝이 둥글게 이어져.", "하관이 부드럽게 보여.", "턱끝의 곡선이 자연스러워."),
  jawWidth: visual("jaw", "하관이 턱끝 쪽으로 갈수록 좁아 보여.", "턱끝으로 시선이 모여.", "턱선의 방향이 또렷해."),
  chinSpace: visual("jaw", "아랫입술과 턱끝 사이에 여백이 넓어 보여.", "하관의 세로선이 강조돼.", "입술과 턱끝의 경계가 또렷해."),
  volume: visual("hair", "옆머리가 볼 양옆에서 둥글게 퍼져 있어.", "얼굴 양옆에 볼륨이 느껴져.", "옆머리의 곡선이 얼굴을 감싸 줘."),
  length: visual("hair", "머리카락 끝이 턱선 아래까지 내려와.", "얼굴 양옆의 세로선이 길게 보여.", "옆머리가 턱선을 따라 이어져."),
  beard: visual("jaw", "턱선을 따라 수염이 짧게 정돈돼 있어.", "하관이 선명해 보여.", "수염의 경계가 턱선을 따라 이어져."),
  liner: visual("eye", "아이라인이 눈꼬리까지 가늘게 이어져.", "눈매가 선명하게 느껴져.", "눈매를 따라 선이 고르게 이어져."),
  base: visual("skin", "볼에 베이스가 얇게 펴져 보여.", "피부 표현이 자연스러워 보여.", "볼의 색이 고르게 이어져."),
  lipstick: visual("lip", "립 컬러가 입술선 안쪽에 진하게 보여.", "입술에 시선이 모여.", "입술 중앙의 색이 또렷해."),
  neckline: visual("neck", "목선에 둥근 옷깃이 보여.", "턱 아래에 부드러운 곡선이 생겨.", "목선과 옷깃의 곡선이 자연스러워."),
  earrings: visual("outfit", "귀걸이가 턱선 옆에서 반짝여.", "얼굴 양옆에 시선이 모여.", "귀걸이가 윤곽을 살려 줘."),
  muted: visual("outfit", "셔츠에 채도가 낮은 색이 보여.", "얼굴 쪽에 시선이 모여.", "상의 색이 은은하게 이어져."),
  softStyle: visual("overall", "헤어와 옷깃에 둥근 선이 반복돼.", "전체 인상이 부드러워 보여.", "헤어와 착장의 선이 자연스럽게 이어져."),
  middle: { point: ["개선 여지", "앞머리와 옆머리의 볼륨에 따라 세로선이 다르게 보여."], region: "midface", observation: "눈썹부터 코끝 아래까지의 간격이 다른 두 구간보다 길어.", impression: "얼굴 중앙의 세로선이 강조돼.", action: "sideVolume" },
  longFace: { region: "contour", observation: "얼굴 세로 길이가 가로 폭보다 길어 보여.", impression: "세로선이 먼저 눈에 들어와.", action: "sideVolume" },
  cheekLine: { point: ["개선 여지", "옆머리가 광대를 얼마나 덮는지에 따라 볼의 폭이 달라 보여."], region: "cheek", observation: "광대 쪽이 턱선보다 넓어 보여.", impression: "시선이 볼 바깥쪽으로 모여.", action: "tuckHair" },
  jawLine: { point: ["잘된 점", "턱선의 곡선이 끊기지 않고 이어져."], region: "jaw", observation: "턱선이 턱끝까지 둥글게 이어져.", impression: "하관 실루엣이 부드러워 보여.", action: "tuckHair" },
  straight: { point: ["잘된 점", "눈썹의 수평선이 눈매와 자연스럽게 이어져."], region: "brow", observation: "눈썹이 일자로 이어져 보여.", impression: "눈매의 가로선이 강조돼." },
  arch: { point: ["개선 여지", "눈썹 산의 각도에 따라 눈매가 부드럽게 보일 수도 있어."], region: "brow", observation: "눈썹 산이 높고 꼬리가 가늘어.", impression: "눈매가 선명하게 느껴져.", action: "softArch" },
  thickBrow: { point: ["개선 여지", "눈썹 앞쪽과 꼬리의 굵기 차이가 눈에 띄어."], region: "brow", observation: "눈썹 앞쪽이 꼬리보다 두꺼워 보여.", impression: "눈썹 앞쪽에 시선이 모여.", action: "combBrow" },
  longBrow: { point: ["잘된 점", "눈썹 꼬리가 눈매의 가로선을 이어 줘."], region: "brow", observation: "눈썹 꼬리가 눈꼬리보다 바깥까지 이어져.", impression: "눈매의 가로선이 강조돼." },
  browAngle: { point: ["개선 여지", "눈썹 꼬리의 각도에 따라 눈매의 방향이 달라 보여."], region: "brow", observation: "눈썹 꼬리가 눈썹 앞쪽보다 높아 보여.", impression: "눈매가 또렷해 보여.", action: "softArch" },
  browGap: { region: "brow", observation: "눈썹과 눈 사이가 좁아 보여.", impression: "눈과 눈썹이 한 선처럼 보여.", action: "combBrow" },
  browLoose: { point: ["개선 여지", "눈썹 결의 방향이 달라 윤곽이 흐려 보여."], region: "brow", observation: "눈썹 결이 여러 방향으로 뻗어 있어.", impression: "눈썹 선이 흐릿해 보여.", action: "combBrow", reaction: { direction: "negative", category: "brow" } },
  eyeBalance: { point: ["잘된 점", "눈매와 눈썹이 같은 방향으로 이어져."], region: "eye", observation: "눈매와 눈썹 선이 나란해 보여.", impression: "눈가의 선이 자연스럽게 이어져." },
  eyeWide: { point: ["잘된 점", "눈의 가로선이 길게 이어져 눈매가 또렷해."], region: "eye", observation: "눈매의 가로 폭이 위아래보다 길어 보여.", impression: "눈매가 길게 이어져 보여." },
  eyeUp: { point: ["잘된 점", "눈꼬리의 방향이 눈매를 선명하게 살려 줘."], region: "eye", observation: "눈꼬리가 눈 앞쪽보다 올라가 있어.", impression: "눈매가 또렷해 보여." },
  eyeDown: { point: ["잘된 점", "눈꼬리의 완만한 선이 차분한 인상을 살려 줘."], region: "eye", observation: "눈꼬리가 눈 앞쪽보다 내려가 있어.", impression: "눈매가 차분해 보여." },
  noseWidth: { point: ["잘된 점", "눈 안쪽과 콧방울의 폭이 어울려."], region: "nose", observation: "콧방울 너비가 눈 안쪽 사이와 비슷해 보여.", impression: "두 눈과 콧방울이 나란히 이어져 보여." },
  noseLight: { point: ["개선 여지", "코 옆 광택이 주변보다 눈에 띄어."], region: "nose", observation: "코 옆에 빛이 반사돼.", impression: "얼굴 중앙에 시선이 모여.", action: "blot" },
  lipFull: { point: ["잘된 점", "위아래 입술의 두께 차이가 입술 모양을 살려 줘."], region: "lip", observation: "아랫입술이 윗입술보다 두꺼워 보여.", impression: "입술 아래쪽에 시선이 모여." },
  lipLine: { point: ["잘된 점", "윗입술의 윤곽이 잘 드러나."], region: "lip", observation: "윗입술 중앙의 입술선이 또렷해 보여.", impression: "입술 모양이 선명해 보여." },
  lipPale: { point: ["개선 여지", "옷 색에 따라 입술선이 더 옅게 보일 수 있어."], region: "lip", observation: "입술 색이 연하게 보여.", impression: "입술선이 은은해 보여.", action: "roseLip" },
  lipFlakes: { point: ["개선 여지", "들뜬 부분에서 광택이 고르지 않아."], region: "lip", observation: "입술 표면에 들뜬 각질이 보여.", impression: "빛이 입술 위에서 고르지 않게 반사돼.", action: "lipBalm", reaction: { direction: "negative", category: "lip" } },
  forehead: { point: ["개선 여지", "앞머리 방향에 따라 이마의 여백이 달라 보여."], region: "forehead", observation: "이마 중앙의 헤어라인이 드러나 있어.", impression: "이마 쪽 여백이 넓어 보여.", action: "sweepBangs" },
  fringe: { point: ["잘된 점", "앞머리가 이마 쪽 여백을 줄여 눈매가 잘 보여."], region: "forehead", observation: "앞머리가 이마를 가리고 있어.", impression: "눈매에 시선이 모여.", action: "liftBangs" },
  red: { point: ["개선 여지", "볼과 주변 피부의 색 차이가 눈에 띄어."], region: "skin", observation: "볼에 붉은기가 보여.", impression: "볼에 색 대비가 생겨 보여.", action: "conceal" },
  texture: { point: ["개선 여지", "볼의 작은 그림자가 피부 결을 강조해."], region: "skin", observation: "볼 피부 결이 거칠어 보여.", impression: "볼에 작은 그림자가 보여." },
  gloss: { point: ["개선 여지", "코 옆과 볼의 광택 차이가 눈에 띄어."], region: "skin", observation: "피부 광택이 코 옆에 몰려 있어.", impression: "얼굴 중앙이 밝아 보여.", action: "blot" },
  even: { point: ["잘된 점", "양 볼 사이에 색 차이가 적어."], region: "skin", observation: "양 볼의 피부 톤이 고르게 보여.", impression: "전체적으로 차분해 보여." },
  coveredBrow: { point: ["개선 여지", "가르마 방향에 따라 눈썹 선이 더 드러날 수 있어."], region: "hair", observation: "앞머리가 눈썹을 대부분 덮고 있어.", impression: "눈썹 선이 가려져 눈매에 시선이 모여.", action: "sweepBangs" },
  part: { point: ["개선 여지", "가르마 위치에 따라 양쪽 볼륨이 달라 보여."], region: "hair", observation: "가르마가 한쪽으로 쏠려 있어.", impression: "한쪽에 볼륨이 더 커 보여.", action: "partHair" },
  flat: { point: ["개선 여지", "볼 옆 여백이 좁아 세로선이 강조돼."], region: "hair", observation: "옆머리가 양쪽 볼에 붙었네.", impression: "얼굴의 세로선이 강조돼.", action: "sideVolume" },
  bangs: { point: ["개선 여지", "앞머리 사이의 간격이 한쪽에 몰려 있어."], region: "hair", observation: "앞머리가 한쪽으로 뭉쳐 있어.", impression: "이마 한쪽만 가려져 보여.", action: "sweepBangs", reaction: { direction: "negative", category: "hair" } },
  neat: { action: "keepLine", point: ["잘된 점", "옆머리와 턱선이 자연스럽게 이어져."], region: "hair", observation: "옆머리가 턱선을 따라 깔끔하게 정리돼 있어.", impression: "얼굴 윤곽이 또렷해 보여.", reaction: { direction: "positive", category: "hair" } },
  frame: { point: ["잘된 점", "각진 테가 눈가의 직선을 살려 줘."], region: "glasses", observation: "안경테가 각져 있어.", impression: "눈가의 직선이 강조돼.", action: "roundFrame" },
  wide: { point: ["개선 여지", "테 양끝이 얼굴 윤곽보다 바깥에 있어."], region: "glasses", observation: "안경테가 얼굴 폭보다 넓어 보여.", impression: "얼굴 윤곽이 상대적으로 작아 보여.", action: "narrowFrame", reaction: { direction: "negative", category: "fashion" } },
  cover: { point: ["개선 여지", "테와 눈썹 사이에 여백이 적어."], region: "glasses", observation: "안경 윗선이 눈썹을 가리고 있어.", impression: "눈썹 선이 묻혀 보여.", action: "lowerFrame", reaction: { direction: "negative", category: "fashion" } },
  alignedFrame: { point: ["잘된 점", "테와 눈썹이 같은 방향으로 이어져."], region: "glasses", observation: "안경 윗선이 눈썹 아래로 나란히 이어져.", impression: "눈가의 선이 정돈돼 보여." },
  outfitColor: { point: ["잘된 점", "셔츠와 안경의 색 조합이 자연스러워."], region: "outfit", observation: "셔츠와 안경의 색이 잘 어울려.", impression: "얼굴과 착장이 자연스럽게 이어져 보여." },
  style: { point: ["잘된 점", "헤어와 착장의 조합이 자연스러워."], region: "overall", observation: "헤어와 착장이 자연스럽게 이어져.", impression: "전체 스타일에 통일감이 느껴져." },
  mood: { point: ["잘된 점", "전체 스타일에서 차분한 분위기가 느껴져."], region: "overall", observation: "전체 분위기가 차분해 보여.", impression: "스타일이 은은하게 느껴져." },
  glare: { region: "capture", observation: "빛이 한쪽에 몰려서 반짝임이 꽤 세네.", reaction: { direction: "negative", category: "capture" } },
} as const satisfies Record<string, Fact>;

export type FactId = keyof typeof faceFacts;
const ids = Object.keys(faceFacts) as [FactId, ...FactId[]];
export const factSchema = z.object({
  id: z.enum(ids), confidence: z.enum(["medium", "high"]),
}).strict();
// 충돌 규칙은 버전 계약이다. content-1.5 저장 당시에는 eyeUp/eyeDown,
// neat/flat만 상충으로 거부했고 straight/arch, cover/alignedFrame은 함께
// 저장될 수 있었다. 신규 입력과 content-1.6은 아래 currentConflicts를
// 모두 적용하되, 1.5 저장본 복원에 신규 쌍을 소급해 전체를 버리지 않는다.
// 현재 노출 정책에서 신규 쌍을 제한하는 일은 projection이 담당한다.
export const content15Conflicts: [FactId, FactId][] = [
  ["eyeUp", "eyeDown"], ["neat", "flat"],
];
export const currentConflicts: [FactId, FactId][] = [
  ...content15Conflicts, ["straight", "arch"], ["cover", "alignedFrame"],
];
export const faceConflicts: [FactId, FactId][] = [
  ...currentConflicts, ["wideFace", "longFace"], ["round", "angular"], ["angular", "jawLine"], ["shortBrow", "longBrow"],
  ["browGap", "browSpace"], ["eyeRound", "eyeWide"], ["volume", "flat"],
  ["lipPale", "lipstick"], ["forehead", "fringe"], ["forehead", "coveredBrow"],
];
const maxFacts = 12;
function factListFor(conflicts: [FactId, FactId][]) {
  return z.array(factSchema).max(maxFacts).refine(items => {
    const seen = new Set(items.map(item => item.id));
    return seen.size === items.length && !conflicts.some(([a, b]) => seen.has(a) && seen.has(b));
  });
}
// 신규 입력·현재 버전 계약. 1.5 저장본 읽기는 legacyFactList를 쓴다.
export const factList = factListFor(currentConflicts);
export const legacyFactList = factListFor(content15Conflicts);
export function conflictingIds(
  facts: readonly { id: FactId }[] | undefined,
  conflicts: readonly (readonly [FactId, FactId])[],
): Set<FactId> {
  const seen = new Set((facts ?? []).map(item => item.id));
  const rejected = new Set<FactId>();
  for (const [a, b] of conflicts) {
    if (seen.has(a) && seen.has(b)) {
      rejected.add(a);
      rejected.add(b);
    }
  }
  return rejected;
}

// provider 부분 구제 전용. 중복되는 신뢰도는 낮은 쪽을 쓰고 상충하는 쌍은 모두 제외한다.
export function salvageFacts(raw: unknown, limit = maxFacts, incompatible = currentConflicts) {
  if (!Array.isArray(raw)) return;
  const facts = new Map<FactId, z.infer<typeof factSchema>>();
  for (const entry of raw) {
    const parsed = factSchema.safeParse(entry);
    if (!parsed.success) continue;
    const fact = parsed.data;
    if (facts.get(fact.id)?.confidence !== "medium") facts.set(fact.id, fact);
  }
  const rejected = new Set<FactId>();
  for (const [a, b] of incompatible) {
    if (facts.has(a) && facts.has(b)) {
      rejected.add(a);
      rejected.add(b);
    }
  }
  for (const id of rejected) facts.delete(id);
  return [...facts.values()].slice(0, limit);
}

export const factGuide = ids.map(id => {
  const fact: Fact = faceFacts[id];
  return [id, fact.observation, fact.action].filter(Boolean).join("/");
}).join("\n");

export function factFor(text: string): Fact | undefined {
  return Object.values(faceFacts).find(fact => fact.observation === text);
}
