import { z } from "zod";
import type { InsightRegion } from "./viral";
import type { ActionType } from "./styleActions";
import type { ActionCategory } from "./contentPolicy";

// 사진에서 확인한 상태만 선택한다. 인상과 행동은 모델의 자유 문장이 아닌 검토된 조합이다.
export type Fact = {
  region: InsightRegion | "capture";
  observation: string;
  impression?: string;
  action?: ActionType;
  reaction?: { direction: "positive" | "negative"; category: ActionCategory | "capture" };
};

export const faceFacts = {
  middle: { region: "midface", observation: "눈썹부터 코끝 아래까지의 간격이 다른 두 구간보다 길어.", impression: "얼굴 중앙의 세로선이 강조돼.", action: "sideVolume" },
  longFace: { region: "contour", observation: "얼굴 세로 길이가 가로 폭보다 길어 보여.", impression: "세로선이 먼저 눈에 들어와.", action: "sideVolume" },
  cheekLine: { region: "cheek", observation: "광대 쪽이 턱선보다 넓어 보여.", impression: "시선이 볼 바깥쪽으로 모여.", action: "tuckHair" },
  jawLine: { region: "jaw", observation: "턱선이 턱끝까지 둥글게 이어져.", impression: "하관 실루엣이 부드러워 보여.", action: "tuckHair" },
  arch: { region: "brow", observation: "눈썹 산이 높고 꼬리가 가늘어.", impression: "눈매가 선명하게 느껴져.", action: "softArch" },
  thickBrow: { region: "brow", observation: "눈썹 앞쪽이 꼬리보다 두꺼워 보여.", impression: "눈썹 앞쪽에 시선이 모여.", action: "combBrow" },
  longBrow: { region: "brow", observation: "눈썹 꼬리가 눈꼬리보다 바깥까지 이어져.", impression: "눈매의 가로선이 강조돼." },
  browAngle: { region: "brow", observation: "눈썹 꼬리가 눈썹 앞쪽보다 높아 보여.", impression: "눈매가 또렷해 보여.", action: "softArch" },
  browGap: { region: "brow", observation: "눈썹과 눈 사이가 좁아 보여.", impression: "눈과 눈썹이 한 선처럼 보여.", action: "combBrow" },
  browLoose: { region: "brow", observation: "눈썹 결이 여러 방향으로 뻗어 있어.", impression: "눈썹 선이 흐릿해 보여.", action: "combBrow", reaction: { direction: "negative", category: "brow" } },
  eyeWide: { region: "eye", observation: "눈매의 가로 폭이 위아래보다 길어 보여.", impression: "눈매가 길게 이어져 보여." },
  eyeUp: { region: "eye", observation: "눈꼬리가 눈 앞쪽보다 올라가 있어.", impression: "눈매가 또렷해 보여." },
  eyeDown: { region: "eye", observation: "눈꼬리가 눈 앞쪽보다 내려가 있어.", impression: "눈매가 차분해 보여." },
  noseWidth: { region: "nose", observation: "콧방울 너비가 눈 안쪽 사이와 비슷해 보여.", impression: "두 눈과 콧방울이 나란히 이어져 보여." },
  noseLight: { region: "nose", observation: "코 옆에 빛이 반사돼.", impression: "얼굴 중앙에 시선이 모여.", action: "blot" },
  lipFull: { region: "lip", observation: "아랫입술이 윗입술보다 두꺼워 보여.", impression: "입술 아래쪽에 시선이 모여." },
  lipLine: { region: "lip", observation: "윗입술 중앙의 입술선이 또렷해 보여.", impression: "입술 모양이 선명해 보여." },
  lipPale: { region: "lip", observation: "입술 색이 연하게 보여.", impression: "입술선이 은은해 보여." },
  lipFlakes: { region: "lip", observation: "입술 표면에 들뜬 각질이 보여.", impression: "빛이 입술 위에서 고르지 않게 반사돼.", action: "lipBalm", reaction: { direction: "negative", category: "lip" } },
  forehead: { region: "forehead", observation: "이마 중앙의 헤어라인이 드러나 있어.", impression: "이마 쪽 여백이 넓어 보여.", action: "sweepBangs" },
  fringe: { region: "forehead", observation: "앞머리가 이마를 가리고 있어.", impression: "눈매에 시선이 모여.", action: "liftBangs" },
  red: { region: "skin", observation: "볼에 붉은기가 보여.", impression: "볼에 색 대비가 생겨 보여.", action: "conceal" },
  texture: { region: "skin", observation: "볼 피부 결이 거칠어 보여.", impression: "볼에 작은 그림자가 보여.", action: "moisturize" },
  gloss: { region: "skin", observation: "피부 광택이 코 옆에 몰려 있어.", impression: "얼굴 중앙이 밝아 보여.", action: "blot" },
  even: { region: "skin", observation: "양 볼의 피부 톤이 고르게 보여.", impression: "전체적으로 차분해 보여." },
  part: { region: "hair", observation: "가르마가 한쪽으로 쏠려 있어.", impression: "한쪽에 볼륨이 더 커 보여.", action: "partHair" },
  flat: { region: "hair", observation: "옆머리가 양쪽 볼에 붙었네.", impression: "얼굴의 세로선이 강조돼.", action: "sideVolume" },
  bangs: { region: "hair", observation: "앞머리가 한쪽으로 뭉쳐 있어.", impression: "이마 한쪽만 가려져 보여.", action: "sweepBangs", reaction: { direction: "negative", category: "hair" } },
  neat: { region: "hair", observation: "옆머리가 턱선을 따라 깔끔하게 정리돼 있어.", impression: "얼굴 윤곽이 또렷해 보여.", reaction: { direction: "positive", category: "hair" } },
  frame: { region: "glasses", observation: "안경테가 각져 있어.", impression: "눈가의 직선이 강조돼.", action: "roundFrame" },
  wide: { region: "glasses", observation: "안경테가 얼굴 폭보다 넓어 보여.", impression: "얼굴 윤곽이 상대적으로 작아 보여.", action: "narrowFrame", reaction: { direction: "negative", category: "fashion" } },
  cover: { region: "glasses", observation: "안경 윗선이 눈썹을 가리고 있어.", impression: "눈썹 선이 묻혀 보여.", action: "lowerFrame", reaction: { direction: "negative", category: "fashion" } },
  glare: { region: "capture", observation: "빛이 한쪽에 몰려서 반짝임이 꽤 세네.", reaction: { direction: "negative", category: "capture" } },
} as const satisfies Record<string, Fact>;

export type FactId = keyof typeof faceFacts;
const ids = Object.keys(faceFacts) as [FactId, ...FactId[]];
export const factList = z.array(z.object({
  id: z.enum(ids), confidence: z.enum(["medium", "high"]),
}).strict()).max(8).refine(items => new Set(items.map(item => item.id)).size === items.length &&
  !(items.some(item => item.id === "eyeUp") && items.some(item => item.id === "eyeDown")) &&
  !(items.some(item => item.id === "neat") && items.some(item => item.id === "flat")));

export const factGuide = ids.map(id => {
  const fact: Fact = faceFacts[id];
  return [id, fact.observation, fact.action].filter(Boolean).join("/");
}).join("\n");

export function factFor(text: string): Fact | undefined {
  return Object.values(faceFacts).find(fact => fact.observation === text);
}
