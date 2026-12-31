import { z } from "zod";
import { ACTION_CATEGORIES, type ActionCategory } from "./contentPolicy";

// 한 가지 행동에 여러 제외 정책이 적용될 수 있다. 관찰 부위는 이 표에 관여하지 않는다.
const catalog = {
  sweepBangs: ["hair", "앞머리 옆으로 넘겨봐", "앞머리를 옆으로 넘겨봐.", "눈썹 위의 공간이 열려.", "눈매가 더 또렷해 보여."],
  liftBangs: ["hair", "앞머리 살짝 올려봐", "앞머리를 눈썹 위로 올려봐.", "이마가 살짝 드러나.", "이마가 더 넓어 보여."],
  tuckHair: ["hair", "옆머리 한쪽만 넘겨봐", "옆머리를 귀 뒤로 넘겨봐.", "볼 옆에 여백이 생겨.", "턱선이 더 또렷해 보여."],
  partHair: ["hair", "가르마 살짝 벌려봐", "가르마를 옆으로 살짝 벌려봐.", "이마에 세로선이 생겨.", "얼굴이 길어 보여."],
  combBrow: ["brow", "눈썹 결 정리해봐", "눈썹을 결 따라 빗어봐.", "흐트러진 결이 정돈돼.", "눈매가 한결 깔끔해 보여."],
  fillBrow: ["brow", "눈썹 산 낮춰봐", "눈썹 산 아래를 펜슬로 채워.", "눈썹과 안경 윗선이 나란해져.", "차분해 보일 수 있어.", "makeup"],
  wideFrame: ["fashion", "가로로 긴 테를 써봐", "안경 윗선이 눈썹과 나란한 테를 골라.", "눈 밑에 가로선이 생겨.", "세로로 긴 느낌이 줄어들 수 있어."],
  roundFrame: ["fashion", "둥근 테도 써봐.", "둥근 테를 골라.", "각진 선을 줄여줘.", "인상이 부드러워 보여."],
  collar: ["fashion", "목선에 색을 더해봐", "목선에 컬러 있는 액세서리나 옷을 더해봐.", "얼굴 근처에 색 대비가 생겨.", "시선이 얼굴로 모일 수 있어."],
  roseLip: ["lip", "뮤트 로즈 립 발라봐", "뮤트 로즈를 입술 중앙에 톡톡 찍어.", "셔츠의 차분한 색과 잘 맞아.", "입술에 은은하게 색이 돌아.", "makeup"],
  moisturize: ["skin", "볼에 보습 얹어봐", "볼에 수분 크림을 얹어봐.", "푸석한 볼에 윤기가 돌아.", "피부가 매끈해 보여."],
  conceal: ["makeup", "붉은 경계에만 컨실러 톡", "붉은 경계에 베이스나 컨실러를 톡 찍어 펴봐.", "붉은 부분만 살짝 가려져.", "볼 톤이 한결 고르게 보일 듯."],
  blush: ["makeup", "광대 바깥쪽에 블러셔", "블러셔는 광대 바깥쪽에만 살짝!", "볼 바깥쪽에 색이 돌아.", "얼굴에 생기가 돌아 보여."],
  coverSpot: ["makeup", "색이 튀는 곳만 가려봐", "색이 튀는 곳만 콕 집어 가려줘.", "부분적인 색 차이가 줄어.", "피부 톤이 고르게 보여."],
  coolTowel: ["skin", "붉은 부분에만 시원한 물수건", "붉은 부분에 시원한 물수건을 30초만 대봐.", "붉은 부분만 가볍게 식혀줘.", "볼 톤이 한결 고르게 보일 듯."],
  hydrate: ["skin", "건조한 곳에 보습제", "건조한 곳엔 보습제를 얇게 발라줘.", "건조한 곳에 윤기가 돌아.", "피부가 매끈해 보여."],
  gentle: ["skin", "피부 자극 줄이기", "문지르거나 짜는 건 금지!", "피부에 자극이 덜해.", "붉은기가 덜 도드라져 보여."],
  blot: ["grooming", "코 옆 광택만 눌러봐", "코 옆을 티슈로 가볍게 눌러봐.", "코 옆 반사가 줄어.", "피부가 한결 차분해 보여."],
} as const satisfies Record<string, readonly [ActionCategory, string, string, string, string, ActionCategory?]>;

type ActionType = keyof typeof catalog;
const types = Object.keys(catalog) as [ActionType, ...ActionType[]];
export const actionSchema = z.object({
  type: z.enum(types), category: z.enum(ACTION_CATEGORIES),
}).strict().refine(a => catalog[a.type][0] === a.category);
type Action = z.infer<typeof actionSchema>;
export const actionList = z.array(actionSchema).min(1).max(4)
  .refine(actions => new Set(actions.map(a => a.type)).size === actions.length);

export const actionGuide = types.map(type =>
  [type, catalog[type][0], catalog[type][2]].join("/")).join("\n");

export function describeActions(actions: Action[]) {
  const [, title, , recommendationReason, expectedVisualEffect] = catalog[actions[0]!.type];
  return { title, recommendationReason, expectedVisualEffect, steps: actions.map(a => catalog[a.type][2]) };
}

function categories(type: ActionType): readonly ActionCategory[] {
  const [primary, , , , , extra] = catalog[type];
  return extra ? [primary, extra] : [primary];
}

export function actionForStep(step: string): Action | undefined {
  const type = types.find(key => catalog[key][2] === step);
  return type && { type, category: catalog[type][0] };
}

export function allowedStep(step: string, excluded: Set<string>) {
  const action = actionForStep(step);
  return !!action && categories(action.type).every(key => !excluded.has(key));
}

export function allowedImprovement(text: string, excluded: Set<string>) {
  return types.some(type => (catalog[type][1] === text || catalog[type][2] === text) &&
    categories(type).every(key => !excluded.has(key)));
}

interface ActionCard {
  category?: string;
  title: string;
  steps: string[];
  actions?: Action[];
  stepCategories?: ActionCategory[][];
  recommendationReason?: string;
  expectedVisualEffect: string;
}

// 실행 지시는 단계별로 검증한다. 제목·이유·효과에 별도의 명령을 끼워 넣을 수 없다.
export function validActions(card: ActionCard, excluded = new Set<string>()) {
  const parsed = actionList.safeParse(card.actions);
  if (!parsed.success || parsed.data.length !== card.steps.length) return false;
  const first = catalog[parsed.data[0]!.type];
  if (card.category !== first[0] || card.title !== first[1] || card.expectedVisualEffect !== first[4] ||
      (card.recommendationReason !== undefined && card.recommendationReason !== first[3])) return false;
  return parsed.data.every(({ type }, i) => {
    const required = categories(type);
    const declared = card.stepCategories?.[i];
    return card.steps[i] === catalog[type][2] && required.every(key => !excluded.has(key)) &&
      (!card.stepCategories || (declared?.length === required.length && required.every(key => declared.includes(key))));
  });
}

// 기존 저장본은 완전히 일치하는 문구만 행동으로 복원한다. 일부 단어의 일치로 권한을 부여하지 않는다.
const legacySteps: Record<string, ActionType> = {
  "앞머리를 넘겨봐.": "sweepBangs", "앞머리 옆으로 넘기기": "sweepBangs",
  "잔머리를 정리해봐.": "tuckHair", "눈썹을 빗어봐.": "combBrow",
  "가르마 벌리기": "partHair", "중앙에 톡톡 찍어.": "roseLip",
};
function legacyType(step: string) {
  return actionForStep(step)?.type ?? (Object.hasOwn(legacySteps, step) ? legacySteps[step] : undefined);
}

export function legacyActions(card: ActionCard, excluded: Set<string>) {
  const actions = card.steps.map(legacyType);
  if (!actions.length || actions.some(type => !type)) return false;
  const primary = actions[0]!;
  const titleType = types.find(type => catalog[type][1] === card.title);
  if (titleType && catalog[titleType][0] !== catalog[primary][0]) return false;
  const previousTitles: Record<string, ActionType> = {
    "뮤트 로즈 립": "roseLip", "앞머리 정리": "partHair", "가로로 긴 테": "roundFrame", "앞머리 넘겨봐": "sweepBangs",
  };
  if (Object.hasOwn(previousTitles, card.title) && previousTitles[card.title] !== primary) return false;
  return (!card.category || catalog[primary][0] === card.category) && actions.every((type, i) => {
    const required = categories(type!);
    const declared = card.stepCategories?.[i];
    return required.every(key => !excluded.has(key)) &&
      (!card.stepCategories || (declared?.length === required.length && required.every(key => declared.includes(key))));
  });
}

const descriptions = new Set<string>(types.flatMap(type => catalog[type].slice(3, 5) as string[]));
export function legacyDisplay(card: ActionCard, excluded: Set<string>) {
  const primary = legacyType(card.steps[0] ?? "");
  return !!primary && legacyActions(card, excluded) && (catalog[primary][1] === card.title ||
    ["앞머리 정리", "뮤트 로즈 립", "가로로 긴 테", "앞머리 넘겨봐"].includes(card.title)) &&
    (!card.recommendationReason || descriptions.has(card.recommendationReason) || card.recommendationReason === "셔츠와 잘 어울려.") &&
    (descriptions.has(card.expectedVisualEffect) || ["선명함", "또렷해짐", "입술에 생기가 돌아."].includes(card.expectedVisualEffect));
}
