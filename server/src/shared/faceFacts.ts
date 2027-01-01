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

export const faceFacts = {
  middle: { point: ["개선 여지", "앞머리와 옆머리의 볼륨에 따라 세로선이 다르게 보여."], region: "midface", observation: "눈썹부터 코끝 아래까지의 간격이 다른 두 구간보다 길어.", impression: "얼굴 중앙의 세로선이 강조돼.", action: "sideVolume" },
  longFace: { point: ["개선 여지", "옆머리 볼륨에 따라 가로 폭이 다르게 보여."], region: "contour", observation: "얼굴 세로 길이가 가로 폭보다 길어 보여.", impression: "세로선이 먼저 눈에 들어와.", action: "sideVolume" },
  cheekLine: { point: ["개선 여지", "옆머리가 광대를 얼마나 덮는지에 따라 볼의 폭이 달라 보여."], region: "cheek", observation: "광대 쪽이 턱선보다 넓어 보여.", impression: "시선이 볼 바깥쪽으로 모여.", action: "tuckHair" },
  jawLine: { point: ["잘된 점", "턱선의 곡선이 끊기지 않고 이어져."], region: "jaw", observation: "턱선이 턱끝까지 둥글게 이어져.", impression: "하관 실루엣이 부드러워 보여.", action: "tuckHair" },
  straight: { point: ["잘된 점", "눈썹의 수평선이 눈매와 자연스럽게 이어져."], region: "brow", observation: "눈썹이 일자로 이어져 보여.", impression: "눈매의 가로선이 강조돼." },
  arch: { point: ["개선 여지", "눈썹 산의 각도에 따라 눈매가 부드럽게 보일 수도 있어."], region: "brow", observation: "눈썹 산이 높고 꼬리가 가늘어.", impression: "눈매가 선명하게 느껴져.", action: "softArch" },
  thickBrow: { point: ["개선 여지", "눈썹 앞쪽과 꼬리의 굵기 차이가 눈에 띄어."], region: "brow", observation: "눈썹 앞쪽이 꼬리보다 두꺼워 보여.", impression: "눈썹 앞쪽에 시선이 모여.", action: "combBrow" },
  longBrow: { point: ["잘된 점", "눈썹 꼬리가 눈매의 가로선을 이어 줘."], region: "brow", observation: "눈썹 꼬리가 눈꼬리보다 바깥까지 이어져.", impression: "눈매의 가로선이 강조돼." },
  browAngle: { point: ["개선 여지", "눈썹 꼬리의 각도에 따라 눈매의 방향이 달라 보여."], region: "brow", observation: "눈썹 꼬리가 눈썹 앞쪽보다 높아 보여.", impression: "눈매가 또렷해 보여.", action: "softArch" },
  browGap: { point: ["개선 여지", "눈과 눈썹 사이의 여백이 작아 눈썹 결이 더 잘 보여."], region: "brow", observation: "눈썹과 눈 사이가 좁아 보여.", impression: "눈과 눈썹이 한 선처럼 보여.", action: "combBrow" },
  browLoose: { point: ["개선 여지", "눈썹 결의 방향이 달라 윤곽이 흐려 보여."], region: "brow", observation: "눈썹 결이 여러 방향으로 뻗어 있어.", impression: "눈썹 선이 흐릿해 보여.", action: "combBrow", reaction: { direction: "negative", category: "brow" } },
  eyeBalance: { point: ["잘된 점", "눈매와 눈썹이 같은 방향으로 이어져."], region: "eye", observation: "눈매와 눈썹 선이 나란해 보여.", impression: "눈가의 선이 자연스럽게 이어져." },
  eyeWide: { point: ["잘된 점", "눈의 가로선이 길게 이어져 눈매가 또렷해."], region: "eye", observation: "눈매의 가로 폭이 위아래보다 길어 보여.", impression: "눈매가 길게 이어져 보여." },
  eyeUp: { point: ["잘된 점", "눈꼬리의 방향이 눈매를 선명하게 살려 줘."], region: "eye", observation: "눈꼬리가 눈 앞쪽보다 올라가 있어.", impression: "눈매가 또렷해 보여." },
  eyeDown: { point: ["잘된 점", "눈꼬리의 완만한 선이 차분한 인상을 살려 줘."], region: "eye", observation: "눈꼬리가 눈 앞쪽보다 내려가 있어.", impression: "눈매가 차분해 보여." },
  noseWidth: { point: ["잘된 점", "눈 안쪽과 콧방울의 폭이 어울려."], region: "nose", observation: "콧방울 너비가 눈 안쪽 사이와 비슷해 보여.", impression: "두 눈과 콧방울이 나란히 이어져 보여." },
  noseLight: { point: ["개선 여지", "코 옆 광택이 주변보다 눈에 띄어."], region: "nose", observation: "코 옆에 빛이 반사돼.", impression: "얼굴 중앙에 시선이 모여.", action: "blot" },
  lipFull: { point: ["잘된 점", "위아래 입술의 두께 차이가 입술 모양을 살려 줘."], region: "lip", observation: "아랫입술이 윗입술보다 두꺼워 보여.", impression: "입술 아래쪽에 시선이 모여." },
  lipLine: { point: ["잘된 점", "윗입술의 윤곽이 잘 드러나."], region: "lip", observation: "윗입술 중앙의 입술선이 또렷해 보여.", impression: "입술 모양이 선명해 보여." },
  lipPale: { point: ["개선 여지", "옷 색에 따라 입술선이 더 옅게 보일 수 있어."], region: "lip", observation: "입술 색이 연하게 보여.", impression: "입술선이 은은해 보여." },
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
  neat: { point: ["잘된 점", "옆머리와 턱선이 자연스럽게 이어져."], region: "hair", observation: "옆머리가 턱선을 따라 깔끔하게 정리돼 있어.", impression: "얼굴 윤곽이 또렷해 보여.", reaction: { direction: "positive", category: "hair" } },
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
const factSchema = z.object({
  id: z.enum(ids), confidence: z.enum(["medium", "high"]),
}).strict();
const conflicts: [FactId, FactId][] = [
  ["eyeUp", "eyeDown"], ["neat", "flat"], ["straight", "arch"], ["cover", "alignedFrame"],
];
const maxFacts = 12;
export const factList = z.array(factSchema).max(maxFacts).refine(items => {
  const seen = new Set(items.map(item => item.id));
  return seen.size === items.length && !conflicts.some(([a, b]) => seen.has(a) && seen.has(b));
});

// provider 부분 구제 전용. 중복되는 신뢰도는 낮은 쪽을 쓰고 상충하는 쌍은 모두 제외한다.
export function salvageFacts(raw: unknown) {
  if (!Array.isArray(raw)) return;
  const facts = new Map<FactId, z.infer<typeof factSchema>>();
  for (const entry of raw) {
    const parsed = factSchema.safeParse(entry);
    if (!parsed.success) continue;
    const fact = parsed.data;
    if (facts.get(fact.id)?.confidence !== "medium") facts.set(fact.id, fact);
  }
  for (const [a, b] of conflicts) {
    if (facts.has(a) && facts.has(b)) {
      facts.delete(a);
      facts.delete(b);
    }
  }
  return [...facts.values()].slice(0, maxFacts);
}

export const factGuide = ids.map(id => {
  const fact: Fact = faceFacts[id];
  return [id, fact.observation, fact.action].filter(Boolean).join("/");
}).join("\n");

export function factFor(text: string): Fact | undefined {
  return Object.values(faceFacts).find(fact => fact.observation === text);
}
