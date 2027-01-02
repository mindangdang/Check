/* ================================================================
 * 스타일링 어드바이저 (advisor-2.2.0, 개인화 프로필·랭킹 포함)
 *
 * 로컬 조언과 개인화 문맥을 제공한다.
 * 로컬 어드바이저 (이 파일): 기기 안에서 측정한 정량 feature
 *    (개인 기준선 대비 z-score, reliability)와 색상 샘플(입술·피부·
 *    상의의 HSL)만으로 부위별 관찰과 지금 실행 가능한 수정안을
 *    만든다. 사진은 서버로 나가지 않는다.
 *
 * 원칙:
 * - 점수 계산은 서버의 규칙 평가와 Luna 분석이 담당한다. 어드바이저는
 *   점수를 바꾸지 않고, 측정값에 근거한 해석과 행동만 제공한다.
 * - confidence는 검증된 확률이 아니라 근거 충분성 heuristic이다.
 * - 측정되지 않은 사실(착장 색상, 메이크업 여부 등)은 추정하지 않고
 *   null/unavailable로 둔다. 시술·성형·다이어트·장기 관리는 제안하지
 *   않는다. 화장을 하지 않은 사용자에게 화장을 강요하지 않는다.
 * - 추천 우선순위는 priority = benefit * confidence * compatibility
 *   * feasibility / (1 + timeCost + effort) heuristic이며, 검증된
 *   기대 효과가 아니다.
 * ================================================================ */

export const ADVISOR_VERSION = "advisor-2.2.0";

/** 개인화 카테고리 키 (프론트와 공유하는 계약). */
export const STYLING_CATEGORY_KEYS = [
  "hair",
  "skin",
  "brow",
  "makeup",
  "lip",
  "grooming",
  "fashion",
] as const;
export type StylingCategoryKey = (typeof STYLING_CATEGORY_KEYS)[number];

/** 기존 AdviceRecommendation 카테고리. "outfit"은 구 기록·구 Vision
 * 응답 하위호환용이며, 새 추천은 "fashion"을 쓴다. */
export type AdviceCategory = StylingCategoryKey | "outfit";

export type GenderPreference = "male" | "female" | "custom" | "unspecified";
export type MakeupPreference = "none" | "minimal" | "regular" | "unspecified";

/** 개인화 프로필 (프론트와 공유하는 계약, 정확히 이 형태). */
export interface StylingProfile {
  genderPreference: GenderPreference;
  preferredVibes: string[];
  preferredCategories: string[];
  excludedCategories: string[];
  makeupPreference: MakeupPreference;
  availableTimeSeconds?: number | null;
  onboardingDone?: boolean;
  categoryFeedback?: Record<string, number>;
}

/** Vision/추천에 함께 전달하는 상황 맥락. 프로필 필드를 포함할 수
 * 있으나, 성별 선호는 점수 편향을 막기 위해 Vision prompt에 넣지
 * 않고 서버 추천 랭킹의 기본 카테고리 판단에만 쓴다. */
export interface StylingContext extends Partial<StylingProfile> {
  occasion?: string | null;
  desiredVibe?: string | null;
}

export type RecommendationFeedbackKind = "helpful" | "not_helpful" | "exclude";

export const STYLING_CATEGORY_LABELS: Record<StylingCategoryKey, string> = {
  hair: "헤어",
  skin: "피부",
  brow: "눈썹",
  makeup: "메이크업",
  lip: "립",
  grooming: "그루밍",
  fashion: "패션",
};

/** 성별 선호별 기본 추천 카테고리. 명시 선호와 상황·관찰 근거가
 * 항상 이 기본값보다 우선하며, 점수 가감점에는 쓰지 않는다. */
export const DEFAULT_STYLING_CATEGORIES: Record<
  GenderPreference,
  StylingCategoryKey[]
> = {
  male: ["hair", "brow", "grooming", "skin", "fashion"],
  female: ["makeup", "lip", "hair", "skin", "fashion"],
  custom: [],
  unspecified: [],
};

export function isStylingCategoryKey(v: unknown): v is StylingCategoryKey {
  return (
    typeof v === "string" &&
    (STYLING_CATEGORY_KEYS as readonly string[]).includes(v)
  );
}

/** 구 카테고리(outfit)를 개인화 카테고리(fashion)로 정규화한다. */
export function toStylingCategoryKey(
  category: AdviceCategory,
): StylingCategoryKey {
  return category === "outfit" ? "fashion" : category;
}

export function defaultStylingProfile(): StylingProfile {
  return {
    genderPreference: "unspecified",
    preferredVibes: [],
    preferredCategories: [],
    excludedCategories: [],
    makeupPreference: "unspecified",
    availableTimeSeconds: null,
    onboardingDone: false,
    categoryFeedback: {},
  };
}

const GENDER_PREFERENCES: GenderPreference[] = [
  "male",
  "female",
  "custom",
  "unspecified",
];
const MAKEUP_PREFERENCES: MakeupPreference[] = [
  "none",
  "minimal",
  "regular",
  "unspecified",
];

function cleanCategoryList(v: unknown): StylingCategoryKey[] {
  if (!Array.isArray(v)) return [];
  const out: StylingCategoryKey[] = [];
  for (const item of v) {
    if (isStylingCategoryKey(item) && !out.includes(item)) out.push(item);
  }
  return out;
}

function cleanStringList(v: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 저장된 JSON·외부 입력을 계약 형태로 정규화한다. 유효하지 않은
 * 값은 버리고, 선호와 제외가 겹치면 제외가 이긴다. 객체가 아니면
 * null (미설정). 액션 경계에서는 zod가 1차 검증한다.
 */
export function normalizeStylingProfile(v: unknown): StylingProfile | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const raw = v as Record<string, unknown>;
  const excluded = cleanCategoryList(raw.excludedCategories);
  const preferred = cleanCategoryList(raw.preferredCategories).filter(
    (c) => !excluded.includes(c),
  );
  const feedback: Record<string, number> = {};
  if (
    raw.categoryFeedback &&
    typeof raw.categoryFeedback === "object" &&
    !Array.isArray(raw.categoryFeedback)
  ) {
    for (const [key, value] of Object.entries(
      raw.categoryFeedback as Record<string, unknown>,
    )) {
      if (isStylingCategoryKey(key) && isFiniteNum(value)) {
        feedback[key] = Math.min(1, Math.max(-1, value));
      }
    }
  }
  const available = raw.availableTimeSeconds;
  return {
    genderPreference: GENDER_PREFERENCES.includes(
      raw.genderPreference as GenderPreference,
    )
      ? (raw.genderPreference as GenderPreference)
      : "unspecified",
    preferredVibes: cleanStringList(raw.preferredVibes, 10, 40),
    preferredCategories: preferred,
    excludedCategories: excluded,
    makeupPreference: MAKEUP_PREFERENCES.includes(
      raw.makeupPreference as MakeupPreference,
    )
      ? (raw.makeupPreference as MakeupPreference)
      : "unspecified",
    availableTimeSeconds:
      isFiniteNum(available) && available >= 0
        ? Math.min(7200, Math.floor(available))
        : null,
    onboardingDone: raw.onboardingDone === true,
    categoryFeedback: feedback,
  };
}

/** 프로필의 기본 카테고리. custom/unspecified/미설정은 중립(전부). */
export function defaultCategoriesForProfile(
  profile: StylingProfile | null | undefined,
): StylingCategoryKey[] {
  const gender = profile?.genderPreference ?? "unspecified";
  if (gender === "male" || gender === "female") {
    return [...DEFAULT_STYLING_CATEGORIES[gender]];
  }
  return [...STYLING_CATEGORY_KEYS];
}

/**
 * 추천 피드백 반영. exclude만 excludedCategories에 반영하고,
 * helpful/not_helpful은 categoryFeedback 가중(-1..1)만 조정한다.
 * 1회 거절(not_helpful)로 영구 차단하지 않는다.
 */
export function applyRecommendationFeedback(
  profile: StylingProfile | null | undefined,
  category: StylingCategoryKey,
  kind: RecommendationFeedbackKind,
): StylingProfile {
  const base = normalizeStylingProfile(profile) ?? defaultStylingProfile();
  if (kind === "exclude") {
    return {
      ...base,
      preferredCategories: base.preferredCategories.filter((c) => c !== category),
      excludedCategories: base.excludedCategories.includes(category)
        ? base.excludedCategories
        : [...base.excludedCategories, category],
    };
  }
  const delta = kind === "helpful" ? 0.2 : -0.2;
  const current = base.categoryFeedback?.[category] ?? 0;
  const next = Math.round(Math.min(1, Math.max(-1, current + delta)) * 1000) / 1000;
  return {
    ...base,
    categoryFeedback: { ...(base.categoryFeedback ?? {}), [category]: next },
  };
}

export interface ColorSwatch {
  name: string;
  hex: string;
}

export interface AdviceObservation {
  region: string;
  observation: string;
  baselineDifference: string | null;
  visualEffect: string;
  evidence: string[];
  /** 근거 충분성 heuristic 0..1 (검증된 확률 아님) */
  confidence: number;
}

// 다양성 판정의 canonical 키. 표시 라벨(targetRegion)이 달라도 같은 부위·
// 같은 행동이면 같은 ID를 쓴다. 라벨 문자열로 다양성을 판정하지 않는다.
export const ADVICE_REGION_IDS = [
  "underEye", "cheek", "skin", "eye", "jaw", "lip", "hair", "outfit", "brow",
] as const;
export type AdviceRegionId = (typeof ADVICE_REGION_IDS)[number];
export const ADVICE_ACTION_IDS = [
  "conceal", "reduceBlush", "blotGloss", "liftLashes", "tuckHair",
  "lipTone", "outfitContrast", "combBrow",
] as const;
export type AdviceActionId = (typeof ADVICE_ACTION_IDS)[number];

export interface AdviceRecommendation {
  category: AdviceCategory;
  title: string;
  targetRegion: string;
  regionId?: AdviceRegionId;
  actionId?: AdviceActionId;
  reason: string;
  instructions: string[];
  expectedVisualEffect: string;
  estimatedTimeSeconds: number | null;
  confidence: number;
  priority: number;
  colorSwatches?: ColorSwatch[];
  /** 관찰 (개인화 추천 구조: 관찰→영향→수정→기대효과) */
  observation?: string;
  /** 수정 행동 요약 */
  recommendation?: string;
  /** 왜 이 사용자에게 이 순서인지 */
  personalizationReason?: string;
  /** 근거 충분성 heuristic 0..1 (confidence와 동일 값) */
  evidenceConfidence?: number;
}

/** 개인화 추천 (프론트 계약). 기존 AdviceRecommendation의 확장이며
 * category는 개인화 카테고리 키만 쓴다. */
export interface PersonalizedRecommendation
  extends Omit<AdviceRecommendation, "category"> {
  category: StylingCategoryKey;
  observation: string;
  recommendation: string;
  personalizationReason: string;
  evidenceConfidence: number;
}

export interface AppearanceAdvice {
  summary: string;
  context: {
    makeupDetected: boolean | null;
    hairVisible: boolean;
    outfitVisible: boolean;
    referenceAvailable: boolean;
  };
  observations: AdviceObservation[];
  recommendations: AdviceRecommendation[];
  /** 개인화 랭킹이 적용된 추천 (제외 영역·메이크업 비선호 반영) */
  personalizedRecommendations?: PersonalizedRecommendation[];
  limitations: string[];
}

/** 기기 내 색상 샘플 (HSL). 샘플링 실패 시 null. */
export interface HslSample {
  h: number; // 0..360
  s: number; // 0..1
  l: number; // 0..1
  hex: string;
}

export interface StyleColorContext {
  lip: HslSample | null;
  skin: HslSample | null;
  /** 상의 영역 샘플. 착장이 프레임에 없으면 null (추정 금지) */
  outfit: HslSample | null;
  outfitVisible: boolean;
  /** 얼굴 양옆에 머리카락으로 보이는 어두운 영역 비율 0..1 */
  hairSideCoverage: number | null;
  hairVisible: boolean;
}

export interface AdvisorFeatureInput {
  /** feature key -> 기준선 대비 z (양수 = 평소보다 좋음 방향) */
  zByFeature: Record<string, number | null>;
  reliabilityByFeature: Record<string, number>;
  categories: { puffiness: number | null; skin: number | null; fatigue: number | null };
  baselineDays: number;
  /** 촬영 조건: 조명·자세 영향 구분용 */
  lightingQuality: number; // 0..1
  shadowDiff: number | null;
  /** 현재 사진의 국소 피부 표현 (기준선 없이도 관찰 가능). 없으면 null */
  skinLocal?: {
    rednessAreaRatio: number | null;
    blemishAreaRatio: number | null;
    rednessScore: number | null;
    blemishScore: number | null;
  } | null;
}

export interface AdvisorUserContext {
  occasion: string | null;
  /** 사용자가 직접 알려준 메이크업 여부. 모르면 null */
  makeup: boolean | null;
  desiredStyle: string | null;
  referenceAvailable: boolean;
  /** 개인화 프로필. 없으면 중립 기준으로 추천한다. */
  profile?: StylingProfile | null;
  /** 상황 맥락 (occasion/desiredVibe 등). 레거시 필드보다 우선한다. */
  stylingContext?: StylingContext | null;
}

/**
 * 저장 프로필 + 요청 맥락을 하나의 유효 프로필/맥락으로 합친다.
 * 맥락에 실린 현재 UI 상태(선호·제외·메이크업·가용 시간)가 저장
 * 프로필보다 우선하고, 성별 선호는 저장 프로필을 우선한다.
 */
export function resolveStylingContext(
  profile: StylingProfile | null | undefined,
  context: StylingContext | null | undefined,
  legacy?: {
    occasion?: string | null;
    desiredStyle?: string | null;
    makeup?: boolean | null;
  },
): { profile: StylingProfile | null; context: StylingContext } {
  const stored = normalizeStylingProfile(profile);
  const ctx = context ?? {};
  const hasContextProfile =
    ctx.genderPreference !== undefined ||
    ctx.preferredCategories !== undefined ||
    ctx.excludedCategories !== undefined ||
    ctx.makeupPreference !== undefined ||
    ctx.preferredVibes !== undefined ||
    ctx.availableTimeSeconds !== undefined ||
    ctx.categoryFeedback !== undefined;
  const effectiveProfile =
    stored || hasContextProfile
      ? normalizeStylingProfile({
          ...(stored ?? defaultStylingProfile()),
          ...(ctx.preferredVibes !== undefined
            ? { preferredVibes: ctx.preferredVibes }
            : {}),
          ...(ctx.preferredCategories !== undefined
            ? { preferredCategories: ctx.preferredCategories }
            : {}),
          ...(ctx.excludedCategories !== undefined
            ? { excludedCategories: ctx.excludedCategories }
            : {}),
          ...(ctx.makeupPreference !== undefined
            ? { makeupPreference: ctx.makeupPreference }
            : {}),
          ...(ctx.availableTimeSeconds !== undefined
            ? { availableTimeSeconds: ctx.availableTimeSeconds }
            : {}),
          ...(ctx.categoryFeedback !== undefined
            ? { categoryFeedback: ctx.categoryFeedback }
            : {}),
          genderPreference:
            stored?.genderPreference ?? ctx.genderPreference ?? "unspecified",
        })
      : null;
  const makeupPreference =
    effectiveProfile?.makeupPreference ??
    (legacy?.makeup === false
      ? "none"
      : legacy?.makeup === true
        ? "regular"
        : "unspecified");
  return {
    profile: effectiveProfile,
    context: {
      occasion: ctx.occasion ?? legacy?.occasion ?? null,
      desiredVibe: ctx.desiredVibe ?? legacy?.desiredStyle ?? null,
      preferredVibes: effectiveProfile?.preferredVibes ?? ctx.preferredVibes ?? [],
      preferredCategories: effectiveProfile?.preferredCategories ?? [],
      excludedCategories: effectiveProfile?.excludedCategories ?? [],
      makeupPreference,
      availableTimeSeconds: effectiveProfile?.availableTimeSeconds ?? null,
    },
  };
}

const clamp01 = (v: number) =>
  Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
const isFiniteNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
/** 색상 샘플이 유효한 HSL 범위일 때만 사용한다 (NaN 추정 금지) */
function validHsl(c: HslSample | null | undefined): HslSample | null {
  if (!c) return null;
  return isFiniteNum(c.h) && c.h >= 0 && c.h <= 360 &&
    isFiniteNum(c.s) && c.s >= 0 && c.s <= 1 &&
    isFiniteNum(c.l) && c.l >= 0 && c.l <= 1 &&
    typeof c.hex === "string" && /^#[0-9a-fA-F]{6}$/.test(c.hex)
    ? c
    : null;
}

/**
 * 추천 우선순위 heuristic. 모든 입력 0..1로 정규화한다.
 * priority = benefit × confidence × preferenceMatch × context
 *            × feasibility / (1 + timeCost + effort)
 * preferenceMatch를 생략하면 1 (기존 호출 하위호환).
 */
export function recommendationPriority(input: {
  expectedVisualBenefit: number;
  evidenceConfidence: number;
  contextCompatibility: number;
  feasibility: number;
  timeCost: number;
  userEffort: number;
  preferenceMatch?: number;
}): number {
  const num =
    clamp01(input.expectedVisualBenefit) *
    clamp01(input.evidenceConfidence) *
    clamp01(input.preferenceMatch ?? 1) *
    clamp01(input.contextCompatibility) *
    clamp01(input.feasibility);
  return clamp01(
    num / (1 + clamp01(input.timeCost) + clamp01(input.userEffort)),
  );
}

const MAKEUP_CATEGORIES: StylingCategoryKey[] = ["makeup", "lip"];

/** 제외 영역인지 (프로필·맥락 어느 쪽이든 제외면 제외). */
export function isCategoryExcluded(
  category: StylingCategoryKey,
  profile: StylingProfile | null | undefined,
  context?: StylingContext | null,
): boolean {
  return (
    (profile?.excludedCategories ?? []).includes(category) ||
    (context?.excludedCategories ?? []).includes(category)
  );
}

function explicitlyPreferred(
  category: StylingCategoryKey,
  profile: StylingProfile | null | undefined,
  context?: StylingContext | null,
): boolean {
  return (
    (profile?.preferredCategories ?? []).includes(category) ||
    (context?.preferredCategories ?? []).includes(category)
  );
}

/**
 * 이 카테고리를 추천해도 되는지. 제외 영역은 항상 제외하고,
 * 메이크업 관심 없음(none)인 사용자에게 lip/makeup을 반복 추천하지
 * 않는다. 단, 해당 카테고리를 명시적으로 선호 선택했다면 그
 * 명시 선호가 이긴다.
 */
export function isCategoryRecommendable(
  category: StylingCategoryKey,
  profile: StylingProfile | null | undefined,
  context?: StylingContext | null,
): boolean {
  if (isCategoryExcluded(category, profile, context)) return false;
  const makeupPreference =
    context?.makeupPreference ?? profile?.makeupPreference ?? "unspecified";
  if (
    makeupPreference === "none" &&
    MAKEUP_CATEGORIES.includes(category) &&
    !explicitlyPreferred(category, profile, context)
  ) {
    return false;
  }
  return true;
}

/**
 * 선호 일치도 0..1. 우선순위: 명시 선호 > 메이크업 선호 >
 * 성별 기본 카테고리 > 중립. 피드백 가중을 곱해 조정한다.
 */
export function preferenceMatchForCategory(
  category: StylingCategoryKey,
  profile: StylingProfile | null | undefined,
  context?: StylingContext | null,
): number {
  if (isCategoryExcluded(category, profile, context)) return 0;
  const makeupPreference =
    context?.makeupPreference ?? profile?.makeupPreference ?? "unspecified";
  let base: number;
  if (explicitlyPreferred(category, profile, context)) {
    base = 0.95;
  } else if (MAKEUP_CATEGORIES.includes(category) && makeupPreference === "none") {
    base = 0;
  } else if (MAKEUP_CATEGORIES.includes(category) && makeupPreference === "minimal") {
    base = 0.5;
  } else if (MAKEUP_CATEGORIES.includes(category) && makeupPreference === "regular") {
    base = 0.9;
  } else if (
    profile?.genderPreference === "male" ||
    profile?.genderPreference === "female"
  ) {
    base = DEFAULT_STYLING_CATEGORIES[profile.genderPreference].includes(category)
      ? 0.82
      : 0.48;
  } else {
    base = 0.68; // custom/unspecified/미설정: 중립
  }
  const feedback = profile?.categoryFeedback?.[category];
  const multiplier = isFiniteNum(feedback)
    ? 1 + 0.35 * Math.min(1, Math.max(-1, feedback))
    : 1;
  return Math.min(1, Math.max(0, base * multiplier));
}

const CONTEXT_CATEGORY_WEIGHTS: {
  keywords: string[];
  weights: Partial<Record<StylingCategoryKey, number>>;
}[] = [
  {
    keywords: ["면접", "발표", "회의", "출근", "학교", "격식", "공식", "결혼식", "장례", "interview", "formal"],
    weights: { grooming: 0.98, hair: 0.95, fashion: 0.95, skin: 0.9, brow: 0.9, makeup: 0.75, lip: 0.7 },
  },
  {
    keywords: ["데이트", "소개팅", "친구", "약속", "사진", "파티", "date", "photo", "party"],
    weights: { lip: 0.98, makeup: 0.95, hair: 0.95, fashion: 0.92, skin: 0.88, brow: 0.85, grooming: 0.85 },
  },
  {
    keywords: ["운동", "산책", "편한", "일상", "gym", "casual"],
    weights: { skin: 0.95, hair: 0.9, grooming: 0.9, fashion: 0.8, brow: 0.8, lip: 0.6, makeup: 0.55 },
  },
  {
    keywords: ["깔끔", "단정", "정돈", "clean", "neat"],
    weights: { grooming: 0.97, brow: 0.97, hair: 0.97, skin: 0.95, fashion: 0.9, makeup: 0.7, lip: 0.7 },
  },
  {
    keywords: ["화사", "생기", "밝", "청순", "또렷", "차분", "fresh", "bright"],
    weights: { lip: 0.97, makeup: 0.97, skin: 0.95, hair: 0.9, fashion: 0.9, brow: 0.85, grooming: 0.85 },
  },
  {
    keywords: ["시크", "세련", "도시", "chic", "sleek"],
    weights: { hair: 0.97, fashion: 0.97, brow: 0.95, grooming: 0.9, lip: 0.85, makeup: 0.85, skin: 0.85 },
  },
  {
    keywords: ["부드러", "자연", "soft", "natural"],
    weights: { skin: 0.95, hair: 0.95, lip: 0.92, fashion: 0.85, makeup: 0.8, brow: 0.85, grooming: 0.85 },
  },
];

/** 상황(occasion)·원하는 분위기(desiredVibe)와의 일치도 0..1. */
export function contextMatchForCategory(
  category: StylingCategoryKey,
  context?: StylingContext | null,
): number {
  const texts = [context?.occasion, context?.desiredVibe]
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map((t) => t.toLowerCase());
  if (!texts.length) return 0.8; // 상황 정보 없음: 중립
  const factors: number[] = [];
  for (const text of texts) {
    let factor = 0.8;
    for (const rule of CONTEXT_CATEGORY_WEIGHTS) {
      if (rule.keywords.some((k) => text.includes(k))) {
        factor = Math.max(factor, rule.weights[category] ?? 0.8);
        // 명시적 상황과 어긋나는 카테고리는 낮춘다 (예: 운동+메이크업)
        const w = rule.weights[category];
        if (w !== undefined && w < 0.8) factor = Math.min(factor, w);
      }
    }
    factors.push(factor);
  }
  // occasion과 desiredVibe가 둘 다 있으면 기하평균으로 결합한다.
  return clamp01(
    Math.pow(factors.reduce((a, b) => a * b, 1), 1 / factors.length),
  );
}

/** 가용 시간 대비 실행 가능성 0..1. 시간 정보가 없으면 중립. */
export function timeFeasibility(
  estimatedTimeSeconds: number | null,
  availableTimeSeconds: number | null | undefined,
): number {
  if (!isFiniteNum(availableTimeSeconds) || availableTimeSeconds < 0) return 0.85;
  if (!isFiniteNum(estimatedTimeSeconds)) return 0.7;
  if (estimatedTimeSeconds <= availableTimeSeconds) return 1;
  if (availableTimeSeconds === 0) return 0.15;
  return Math.min(0.9, Math.max(0.15, availableTimeSeconds / estimatedTimeSeconds));
}

/** 왜 이 사용자에게 이 카테고리가 이 순서인지 한 문장으로 설명한다. */
export function personalizationReasonFor(
  category: StylingCategoryKey,
  profile: StylingProfile | null | undefined,
  context?: StylingContext | null,
  estimatedTimeSeconds?: number | null,
): string {
  const label = STYLING_CATEGORY_LABELS[category];
  const feedback = profile?.categoryFeedback?.[category];
  let reason: string;
  if (explicitlyPreferred(category, profile, context)) {
    reason = `취향에 맞춰 ${label}부터!`;
  } else if (isFiniteNum(feedback) && feedback > 0) {
    reason = `지난번에 잘 맞았던 ${label} 팁, 이번에도 챙겨봤어.`;
  } else if (contextMatchForCategory(category, context) >= 0.95) {
    const occasion = context?.occasion?.trim();
    const vibe = context?.desiredVibe?.trim();
    reason = occasion
      ? `${occasion}엔 ${label} 쪽이 포인트야.`
      : vibe
        ? `${vibe} 무드엔 ${label} 쪽이 딱이야.`
        : `오늘은 ${label} 쪽부터!`;
  } else if (
    MAKEUP_CATEGORIES.includes(category) &&
    (context?.makeupPreference ?? profile?.makeupPreference) === "regular"
  ) {
    reason = `메이크업 즐긴다길래 ${label} 팁도 챙겼어.`;
  } else if (
    (profile?.genderPreference === "male" ||
      profile?.genderPreference === "female") &&
    DEFAULT_STYLING_CATEGORIES[profile.genderPreference].includes(category)
  ) {
    reason = `평소 스타일에 맞춰 ${label}도 챙겼어.`;
  } else {
    reason = `사진에서 눈에 띈 ${label}부터!`;
  }
  const available = context?.availableTimeSeconds ?? profile?.availableTimeSeconds;
  if (
    isFiniteNum(available) &&
    isFiniteNum(estimatedTimeSeconds) &&
    estimatedTimeSeconds <= available
  ) {
    reason += ` 시간도 충분해!`;
  }
  return reason;
}

interface Candidate extends AdviceRecommendation {
  benefit: number;
  compatibility: number;
  feasibility: number;
  effort: number;
}

function enrichRecommendation(
  rec: AdviceRecommendation,
  profile: StylingProfile | null,
  context: StylingContext,
  observationFallback?: string,
): AdviceRecommendation {
  const category = toStylingCategoryKey(rec.category);
  return {
    ...rec,
    observation: rec.observation ?? observationFallback ?? rec.reason,
    recommendation: rec.recommendation ?? rec.title,
    personalizationReason:
      rec.personalizationReason ??
      personalizationReasonFor(category, profile, context, rec.estimatedTimeSeconds),
    evidenceConfidence: rec.evidenceConfidence ?? clamp01(rec.confidence),
  };
}

function toPersonalized(rec: AdviceRecommendation): PersonalizedRecommendation {
  return {
    ...rec,
    category: toStylingCategoryKey(rec.category),
    observation: rec.observation ?? rec.reason,
    recommendation: rec.recommendation ?? rec.title,
    personalizationReason: rec.personalizationReason ?? "",
    evidenceConfidence: rec.evidenceConfidence ?? clamp01(rec.confidence),
  };
}

export function stylingTier(category: string | null, region: string): number {
  if (category === "hair") return 0;
  if (category === "brow" || category === "grooming") return 1;
  if (category === "makeup" || category === "lip") return 2;
  if (category === "fashion") return region === "outfit" || region === "neck" ? 4 : 3;
  return 5;
}

function localOrder(profile?: StylingProfile | null, context?: StylingContext) {
  const tier = (rec: AdviceRecommendation) => {
    const category = toStylingCategoryKey(rec.category);
    return explicitlyPreferred(category, profile, context) ? -1 : stylingTier(category, "outfit");
  };
  return (a: AdviceRecommendation, b: AdviceRecommendation) =>
    tier(a) - tier(b) || b.priority - a.priority;
}

function finalize(
  candidates: Candidate[],
  profile: StylingProfile | null,
  context: StylingContext,
): AdviceRecommendation[] {
  return candidates
    .filter((c) =>
      isCategoryRecommendable(toStylingCategoryKey(c.category), profile, context),
    )
    .map((c) => {
      const category = toStylingCategoryKey(c.category);
      const available =
        context.availableTimeSeconds ?? profile?.availableTimeSeconds;
      const rec: AdviceRecommendation = {
        category: c.category,
        title: c.title,
        targetRegion: c.targetRegion,
        ...(c.regionId ? { regionId: c.regionId } : {}),
        ...(c.actionId ? { actionId: c.actionId } : {}),
        reason: c.reason,
        instructions: c.instructions,
        expectedVisualEffect: c.expectedVisualEffect,
        estimatedTimeSeconds: c.estimatedTimeSeconds,
        confidence: clamp01(c.confidence),
        priority: recommendationPriority({
          expectedVisualBenefit: c.benefit,
          evidenceConfidence: c.confidence,
          preferenceMatch: preferenceMatchForCategory(category, profile, context),
          contextCompatibility: clamp01(
            contextMatchForCategory(category, context) *
              (0.7 + 0.3 * clamp01(c.compatibility)),
          ),
          feasibility: clamp01(
            c.feasibility *
              timeFeasibility(c.estimatedTimeSeconds, available),
          ),
          timeCost: clamp01((c.estimatedTimeSeconds ?? 180) / 300),
          userEffort: c.effort,
        }),
        ...(c.colorSwatches ? { colorSwatches: c.colorSwatches } : {}),
        ...(c.observation ? { observation: c.observation } : {}),
      };
      return enrichRecommendation(rec, profile, context);
    })
    .sort(localOrder(profile, context));
}

/**
 * 외부(Vision 등) 추천에 개인화 랭킹을 적용한다. 제외 영역과
 * 메이크업 비선호 카테고리를 제거하고, priority를 개인화 공식으로
 * 다시 계산해 정렬한다. 점수 자체는 바꾸지 않는다.
 */
export function personalizeRecommendations(
  recommendations: AdviceRecommendation[],
  profile: StylingProfile | null | undefined,
  context?: StylingContext | null,
  observations?: AdviceObservation[],
): PersonalizedRecommendation[] {
  const resolved = resolveStylingContext(profile, context);
  const effectiveProfile = resolved.profile;
  const effectiveContext = resolved.context;
  const available =
    effectiveContext.availableTimeSeconds ??
    effectiveProfile?.availableTimeSeconds;
  return recommendations
    .filter((rec) =>
      isCategoryRecommendable(
        toStylingCategoryKey(rec.category),
        effectiveProfile,
        effectiveContext,
      ),
    )
    .map((rec) => {
      const category = toStylingCategoryKey(rec.category);
      const matchedObservation = observations?.find(
        (o) =>
          o.region.includes(rec.targetRegion) ||
          rec.targetRegion.includes(o.region),
      );
      const enriched = enrichRecommendation(
        rec,
        effectiveProfile,
        effectiveContext,
        matchedObservation?.observation,
      );
      // 외부 추천은 benefit/effort 원값이 없어 priority·지시 수에서
      // 근사한다 (검증된 기대 효과가 아닌 랭킹 heuristic).
      const benefit = clamp01(0.4 + 0.6 * clamp01(rec.priority));
      const effort = clamp01(
        0.15 +
          Math.max(0, rec.instructions.length - 1) * 0.12 +
          clamp01((rec.estimatedTimeSeconds ?? 120) / 600) * 0.3,
      );
      return toPersonalized({
        ...enriched,
        category,
        confidence: clamp01(rec.confidence),
        evidenceConfidence: clamp01(rec.evidenceConfidence ?? rec.confidence),
        priority: recommendationPriority({
          expectedVisualBenefit: benefit,
          evidenceConfidence: rec.evidenceConfidence ?? rec.confidence,
          preferenceMatch: preferenceMatchForCategory(
            category,
            effectiveProfile,
            effectiveContext,
          ),
          contextCompatibility: contextMatchForCategory(
            category,
            effectiveContext,
          ),
          feasibility: timeFeasibility(rec.estimatedTimeSeconds, available),
          timeCost: clamp01((rec.estimatedTimeSeconds ?? 180) / 300),
          userEffort: effort,
        }),
      });
    })
    .sort((a, b) => b.priority - a.priority);
}

/**
 * 개인화 추천 상위 N개 (기본 TOP3). 제외 영역은 이미 제거돼 있다.
 * 같은 카테고리가 TOP3를 독점하지 않도록 카테고리 다양성을 먼저
 * 확보하고, 부족하면 남은 추천으로 채운다.
 */
export function topPersonalizedRecommendations(
  recommendations: PersonalizedRecommendation[],
  limit = 3,
): PersonalizedRecommendation[] {
  const sorted = [...recommendations].sort((a, b) => b.priority - a.priority);
  const top: PersonalizedRecommendation[] = [];
  const seenCategories = new Set<StylingCategoryKey>();
  for (const rec of sorted) {
    if (top.length >= limit) break;
    if (seenCategories.has(rec.category)) continue;
    seenCategories.add(rec.category);
    top.push(rec);
  }
  for (const rec of sorted) {
    if (top.length >= limit) break;
    if (!top.includes(rec)) top.push(rec);
  }
  return top;
}

export const LIP_SWATCHES = {
  mutedRose: [
    { name: "뮤트 로즈", hex: "#B4656F" },
    { name: "로즈 베이지", hex: "#C08A7E" },
    { name: "딥 로즈", hex: "#9E4A56" },
  ],
  coral: [
    { name: "소프트 코랄", hex: "#D97762" },
    { name: "테라코타", hex: "#B85C48" },
    { name: "코랄 베이지", hex: "#CE8B6D" },
  ],
  rosePink: [
    { name: "로즈 핑크", hex: "#C26D7C" },
    { name: "말린 장미", hex: "#A85D68" },
    { name: "핑크 베이지", hex: "#C48B84" },
  ],
};

/** 립 팔레트: 피부·상의 색상 맥락으로 고르는 참고용 후보.
 * 단일 사진으로 퍼스널 컬러를 확정하지 않으며, 조명·디스플레이에
 * 따라 실제 발색이 달라진다. */
export function lipPaletteFor(
  colors: StyleColorContext,
): { family: string; swatches: ColorSwatch[]; reason: string } {
  const outfit = colors.outfitVisible ? validHsl(colors.outfit) : null;
  const skin = validHsl(colors.skin);
  // 피부 샘플의 hue가 노란 쪽(>38°)이면 웜, 붉은 쪽이면 쿨 경향 (heuristic)
  const warmSkin = skin ? skin.h >= 34 : null;
  const coolDarkOutfit =
    outfit != null && outfit.l < 0.32 && outfit.h >= 190 && outfit.h <= 280;
  const warmOutfit =
    outfit != null && (outfit.h < 60 || outfit.h > 320) && outfit.s > 0.25;
  if (coolDarkOutfit) {
    return {
      family: "채도를 낮춘 로즈",
      swatches: LIP_SWATCHES.mutedRose.map(swatch => ({ ...swatch })),
      reason:
        "어두운 쿨톤 상의엔 차분한 로즈가 딱이야.",
    };
  }
  if (warmOutfit || warmSkin) {
    return {
      family: "코랄·테라코타",
      swatches: LIP_SWATCHES.coral.map(swatch => ({ ...swatch })),
      reason:
        "따뜻한 피부 톤과 상의엔 코랄이나 테라코타가 잘 맞아.",
    };
  }
  return {
    family: "로즈 핑크",
    swatches: LIP_SWATCHES.rosePink.map(swatch => ({ ...swatch })),
    reason:
      "로즈 핑크는 착장에 자연스럽게 녹아들면서 생기도 챙겨줘.",
  };
}

const REGION_LABEL: Record<string, string> = {
  underEye: "눈가·눈 밑",
  eye: "눈매",
  cheek: "볼·광대",
  jaw: "턱·하관",
  contour: "얼굴 윤곽",
  skin: "피부 표현",
  lip: "입술",
  hair: "헤어스타일",
  outfit: "착장 조화",
};

/**
 * 로컬 어드바이저: 정량 feature z-score와 색상 샘플만으로 구조화된
 * 조언을 만든다. 기준선이 없으면(z 없음) 절대값 기반 관찰은 하지
 * 않고 색상·촬영 조건에서 확인 가능한 것만 말한다.
 */
export function buildLocalAdvice(
  features: AdvisorFeatureInput,
  colors: StyleColorContext,
  user: AdvisorUserContext,
): AppearanceAdvice {
  // 기준선이 충분할 때만 평소 대비 변화(z)를 말한다. 기준선 없이
  // z가 들어와도 변화량을 생성하지 않는다.
  const baselineDays = isFiniteNum(features.baselineDays)
    ? Math.max(0, Math.floor(features.baselineDays))
    : 0;
  const hasBaseline = baselineDays >= 5;
  const z = (k: string) => {
    if (!hasBaseline) return null;
    const v = features.zByFeature[k];
    return isFiniteNum(v) ? Math.max(-3, Math.min(3, v)) : null;
  };
  const rel = (k: string) => {
    const v = features.reliabilityByFeature[k];
    return isFiniteNum(v) ? clamp01(v) : 0;
  };
  const lightingQuality = isFiniteNum(features.lightingQuality)
    ? clamp01(features.lightingQuality)
    : 0;
  const lipSample = validHsl(colors.lip);
  const skinSample = validHsl(colors.skin);
  const outfitSample = colors.outfitVisible ? validHsl(colors.outfit) : null;
  const outfitVisible = outfitSample != null;
  const hairSideCoverage =
    isFiniteNum(colors.hairSideCoverage) &&
    colors.hairSideCoverage >= 0 && colors.hairSideCoverage <= 1
      ? colors.hairSideCoverage
      : null;
  const observations: AdviceObservation[] = [];
  const candidates: Candidate[] = [];
  const limitations: string[] = [
    "오늘 사진에서 보이는 색과 모양 기준이야.",
    "근거 표시는 사진에서 얼마나 잘 보였는지 알려줘.",
  ];
  if (!hasBaseline) {
    limitations.push(
      `기준선이 ${baselineDays}일치라 평소랑 비교하긴 아직 일러.`,
    );
  }
  if (lightingQuality < 0.55) {
    limitations.push(
      "빛이 고르지 않아 색이 달라 보일 수도 있어.",
    );
  }
  if (!outfitVisible) {
    limitations.push("착장이 안 보여서 옷 색은 패스!");
  }

  const makeupKnown = user.makeup;
  const resolved = resolveStylingContext(user.profile, user.stylingContext, {
    occasion: user.occasion,
    desiredStyle: user.desiredStyle,
    makeup: user.makeup,
  });
  const profile = resolved.profile;
  const stylingContext = resolved.context;
  const makeupPreference = stylingContext.makeupPreference ?? "unspecified";
  // 메이크업 카테고리 허용 여부: 관심 없음(none)이면 lip/makeup을
  // 만들지 않되, 해당 카테고리를 명시 선호했으면 그 선호가 이긴다.
  // 현재 메이크업 여부(makeupKnown=false)도 강요 금지 신호다.
  const makeupCategoryAllowed = (category: "makeup" | "lip") => {
    if (makeupKnown === false) return false;
    if (!isCategoryRecommendable(category, profile, stylingContext)) return false;
    if (
      explicitlyPreferred(category, profile, stylingContext) ||
      makeupPreference === "regular" ||
      makeupPreference === "minimal" ||
      makeupKnown === true
    ) {
      return true;
    }
    // 메이크업 선호 미설정 + 남성 기본값이면 메이크업 후보를 만들지
    // 않는다. 명시 선호/관심 표시는 위에서 이긴다.
    if (makeupPreference === "unspecified" && profile?.genderPreference === "male") {
      return false;
    }
    return true;
  };
  if (!profile) {
    limitations.push("오늘 사진만 보고 골랐어.");
  }
  if (makeupPreference === "none" || makeupKnown === false) {
    limitations.push("취향에 맞춰 메이크업 팁은 뺐어.");
  }
  const excludedLabels = (profile?.excludedCategories ?? [])
    .filter(isStylingCategoryKey)
    .map((c) => STYLING_CATEGORY_LABELS[c]);
  if (excludedLabels.length) {
    limitations.push(`제외한 영역(${excludedLabels.join("·")})은 추천에서 뺐어.`);
  }

  // --- 눈 밑 명암 (underEyeDiff: z 음수 = 평소보다 어두움) ---
  const underEyeZ = z("underEyeDiff");
  if (underEyeZ != null && underEyeZ < -0.6) {
    observations.push({
      region: REGION_LABEL.underEye ?? "눈 밑",
      observation: "오늘은 눈 밑 그림자가 평소보다 진해.",
      baselineDifference: `눈밑 명도 차이 쪽이 평소와 꽤 달라.`,
      visualEffect: "눈 밑 그림자가 먼저 보여서 살짝 피곤해 보여.",
      evidence: ["underEyeDiff z-score", "볼-눈밑 CIELAB L* 차이"],
      confidence: clamp01(0.45 + 0.4 * rel("underEyeDiff")),
    });
    if (makeupCategoryAllowed("makeup")) {
      candidates.push({
        category: "makeup",
        observation: "오늘은 눈 밑 그림자가 평소보다 진해.",
        title: "컨실러는 눈 밑 경계에만 톡",
        targetRegion: "눈 밑",
        regionId: "underEye",
        actionId: "conceal",
        reason: "눈 밑 그림자가 눈매를 가리고 있어.",
        instructions: [
          "어두운 경계에만 컨실러를 톡 찍어봐.",
          "손끝으로 경계만 살살 펴줘.",
          "파우더는 주름에 끼지 않게 얇게!",
        ],
        expectedVisualEffect: "눈가가 한결 환해질 듯.",
        estimatedTimeSeconds: 60,
        confidence: clamp01(0.45 + 0.4 * rel("underEyeDiff")),
        priority: 0,
        benefit: clamp01(0.5 + Math.abs(underEyeZ) * 0.25),
        compatibility: makeupKnown ? 1 : 0.7,
        feasibility: 0.9,
        effort: 0.3,
      });
    }
  }

  // --- 볼 붉은기 (redness z 음수 = 평소보다 붉음) ---
  const rednessZ = z("redness");
  if (rednessZ != null && rednessZ < -0.6) {
    observations.push({
      region: REGION_LABEL.cheek ?? "볼",
      observation: "오늘 볼에 평소보다 컬러가 많이 올라왔네.",
      baselineDifference: `붉은기 쪽이 평소와 꽤 달라.`,
      visualEffect: "블러셔까지 더하면 볼만 보일 수도!",
      evidence: ["redness z-score", "볼-이마 CIELAB a* 차이"],
      confidence: clamp01(0.4 + 0.4 * rel("redness")),
    });
    if (makeupCategoryAllowed("makeup")) {
      candidates.push({
        category: "makeup",
        observation: "오늘 볼에 평소보다 컬러가 많이 올라왔네.",
        title: "블러셔는 평소의 반만!",
        targetRegion: "볼",
        regionId: "cheek",
        actionId: "reduceBlush",
        reason: "볼에 이미 색이 꽤 올라왔어.",
        instructions: [
          "광대 바깥쪽에만 옅게 올려봐.",
          "붉은 경계에만 베이스를 살짝 덧발라줘.",
        ],
        expectedVisualEffect: "볼 톤이 한결 차분해질 듯.",
        estimatedTimeSeconds: 60,
        confidence: clamp01(0.4 + 0.4 * rel("redness")),
        priority: 0,
        benefit: 0.6,
        compatibility: makeupKnown ? 1 : 0.65,
        feasibility: 0.9,
        effort: 0.3,
      });
    }
  }

  // --- 국소 붉은 영역·잡티 (현재 사진 절대 지표, 기준선 불필요) ---
  const skinLocalRaw = features.skinLocal;
  const ratioOrNull = (v: number | null | undefined) =>
    isFiniteNum(v) && v >= 0 && v <= 1 ? v : null;
  const skinLocal = skinLocalRaw
    ? {
        rednessAreaRatio: ratioOrNull(skinLocalRaw.rednessAreaRatio),
        blemishAreaRatio: ratioOrNull(skinLocalRaw.blemishAreaRatio),
      }
    : null;
  if (
    skinLocal &&
    ((skinLocal.rednessAreaRatio ?? 0) >= 0.045 ||
      (skinLocal.blemishAreaRatio ?? 0) >= 0.035)
  ) {
    const redPct = Math.round((skinLocal.rednessAreaRatio ?? 0) * 100);
    const blemishPct = Math.round((skinLocal.blemishAreaRatio ?? 0) * 100);
    observations.push({
      region: REGION_LABEL.skin ?? "피부",
      observation:
        `사진 속 붉은 영역은 약 ${redPct}%, 색이 튀는 부분은 약 ${blemishPct}%야. ` +
        "전체 톤은 고른데 일부만 튈 수도 있어.",
      baselineDifference: null,
      visualEffect: "볼 쪽 색 차이가 먼저 눈에 들어와.",
      evidence: ["국소 a* 잔차 면적 비율", "국소 색상 잔차 면적 비율"],
      confidence: clamp01(
        0.35 + 0.4 * Math.max(rel("rednessAreaRatio"), rel("blemishAreaRatio")),
      ),
    });
    if (makeupCategoryAllowed("makeup")) {
      candidates.push({
        category: "makeup",
        observation: (skinLocal.rednessAreaRatio ?? 0) >= 0.045 ? "사진 속 붉은 영역이 넓어." : "볼에 색 차이가 보여.",
        title: "붉은 경계에만 컨실러 톡",
        targetRegion: "볼·코 주변",
        regionId: "cheek",
        actionId: "conceal",
        reason: "붉은 경계만 살짝 잡으면 자연스러워.",
        instructions: [
          "붉은 경계에 베이스나 컨실러를 톡 찍어 펴봐.",
          "블러셔는 광대 바깥쪽에만 살짝!",
          "색이 튀는 곳만 콕 집어 가려줘.",
        ],
        expectedVisualEffect: "볼 톤이 한결 고르게 보일 듯.",
        estimatedTimeSeconds: 60,
        confidence: clamp01(
          0.35 + 0.4 * Math.max(rel("rednessAreaRatio"), rel("blemishAreaRatio")),
        ),
        priority: 0,
        benefit: 0.62,
        compatibility: makeupKnown ? 1 : 0.6,
        feasibility: 0.9,
        effort: 0.3,
      });
    }
    limitations.push(
      "볼 색은 블러셔나 혈색, 조명 때문일 수도 있어.",
    );
  }

  // --- 광택 편차 (glossDeviation 절대 지표) ---
  const glossZ = z("glossDeviation");
  if (glossZ != null && glossZ < -0.8) {
    observations.push({
      region: REGION_LABEL.skin ?? "피부",
      observation: "빛이 한쪽에 몰려서 반짝임이 꽤 세네.",
      baselineDifference: `광택 편차 쪽이 평소와 꽤 달라.`,
      visualEffect: "사진에선 반짝임이 먼저 눈에 들어와.",
      evidence: ["glossDeviation z-score"],
      confidence: clamp01(0.35 + 0.4 * rel("glossDeviation")),
    });
    const glossMakeup = makeupCategoryAllowed("makeup");
    candidates.push({
      category: glossMakeup ? "makeup" : "skin",
      observation: "빛이 한쪽에 몰려서 반짝임이 꽤 세네.",
      title: "T존·코 옆 광택만 눌러주기",
      targetRegion: "이마·코",
        regionId: "skin",
        actionId: "blotGloss",
      reason: "빛이 튀는 곳만 잡아도 충분해.",
      instructions: glossMakeup
        ? [
            "기름종이나 티슈로 이마랑 코 옆만 톡톡.",
            "파우더는 반짝이는 곳에만 얇게. 볼 광은 살려줘.",
          ]
        : [
            "기름종이나 티슈로 이마랑 코 옆만 톡톡.",
            "볼 광은 살려줘.",
          ],
      expectedVisualEffect: "윤곽이 한결 또렷해질 듯.",
      estimatedTimeSeconds: 30,
      confidence: clamp01(0.35 + 0.4 * rel("glossDeviation")),
      priority: 0,
      benefit: 0.55,
      compatibility: makeupKnown ? 1 : 0.6,
      feasibility: 1,
      effort: 0.15,
    });
  }

  // --- 눈 뜨임 (eyeOpenness z 음수 = 평소보다 눈이 덜 떠짐/부음) ---
  const eyeZ = z("eyeOpenness");
  if (eyeZ != null && eyeZ < -0.7) {
    observations.push({
      region: REGION_LABEL.eye ?? "눈매",
      observation: "오늘은 눈이 평소보다 살짝 덜 떠졌네.",
      baselineDifference: `눈 뜨임 쪽이 평소와 꽤 달라.`,
      visualEffect: "눈매가 평소보다 나른해 보여.",
      evidence: ["eyeOpenness (EAR) z-score"],
      confidence: clamp01(0.4 + 0.4 * rel("eyeOpenness")),
    });
    const eyeMakeup =
      makeupKnown === true ||
      (makeupPreference === "regular" && makeupCategoryAllowed("makeup"));
    if (eyeMakeup && makeupCategoryAllowed("makeup")) candidates.push({
      category: "makeup",
      observation: "오늘은 눈이 평소보다 살짝 덜 떠졌네.",
      title: "속눈썹 뿌리만 올려 눈매 열기",
      targetRegion: "눈매",
        regionId: "eye",
        actionId: "liftLashes",
      reason: "눈매만 살짝 열어도 분위기가 달라질 듯.",
      instructions: [
        "뷰러로 속눈썹 뿌리만 살짝 올려봐.",
        "라인은 빈틈만 채우고 꼬리는 짧게!",
      ],
      expectedVisualEffect: "눈매가 한결 또렷해질 듯.",
      estimatedTimeSeconds: 45,
      confidence: clamp01(0.4 + 0.4 * rel("eyeOpenness")),
      priority: 0,
      benefit: 0.65,
      compatibility: 0.9,
      feasibility: 0.85,
      effort: 0.3,
    });
  }

  // --- 볼 너비/턱선 (붓기 방향) ---
  const cheekZ = z("cheekWidthRatio");
  const jawZ = z("jawSharpness");
  if ((cheekZ != null && cheekZ < -0.7) || (jawZ != null && jawZ < -0.7)) {
    observations.push({
      region: REGION_LABEL.jaw ?? "턱·하관",
      observation: "사진에선 볼이 평소보다 넓고 턱선이 흐릿해 보여.",
      baselineDifference:
        cheekZ != null
          ? `볼 너비가 평소보다 넓어 보여.`
          : `턱선 쪽이 평소와 꽤 달라.`,
      visualEffect: "턱선이 살짝 묻혔네.",
      evidence: ["cheekWidthRatio / jawSharpness z-score"],
      confidence: clamp01(0.4 + 0.35 * Math.max(rel("cheekWidthRatio"), rel("jawSharpness"))),
    });
    if (colors.hairVisible) {
      candidates.push({
        category: "hair",
        observation: "사진에선 볼이 평소보다 넓고 턱선이 흐릿해 보여.",
        title: "옆머리 한쪽만 귀 뒤로!",
        targetRegion: "옆머리·턱선",
        regionId: "jaw",
        actionId: "tuckHair",
        reason: "옆머리가 양 볼에 붙으면 턱선이 묻혀.",
        instructions: [
          "한쪽 귀 뒤로 머리를 넘겨 턱선을 보여줘.",
          "반대쪽은 자연스럽게 내려둬.",
          "정수리도 손끝으로 살짝 띄워봐.",
        ],
        expectedVisualEffect: "턱선이 살아나서 훨씬 가벼워 보여.",
        estimatedTimeSeconds: 30,
        confidence: 0.55,
        priority: 0,
        benefit: 0.6,
        compatibility: 0.85,
        feasibility: 0.95,
        effort: 0.15,
      });
    }
  }

  // --- 립 색상 (색상 샘플 기반) ---
  if (lipSample) {
    const palette = lipPaletteFor({ ...colors, lip: lipSample, skin: skinSample, outfit: outfitSample, outfitVisible });
    const pale = lipSample.s < 0.22 || lipSample.l > 0.62;
    const strong = lipSample.s > 0.55;
    observations.push({
      region: REGION_LABEL.lip ?? "입술",
      observation: pale
        ? "오늘은 입술색이 살짝 묻혔네."
        : strong
          ? "립 컬러가 진해서 입술이 먼저 보여."
          : "립 컬러는 적당해.",
      baselineDifference: null,
      visualEffect: pale
        ? "입술색이 옅어서 눈 밑 그림자가 더 보여."
        : strong
          ? "눈이나 상의에도 힘을 주면 포인트가 겹칠 수 있어."
          : "다른 색들과 잘 어울려.",
      evidence: [
        `입술 샘플 HSL h${Math.round(lipSample.h)} s${lipSample.s.toFixed(2)} l${lipSample.l.toFixed(2)}`,
        ...(outfitSample
          ? [`상의 샘플 HSL h${Math.round(outfitSample.h)} s${outfitSample.s.toFixed(2)} l${outfitSample.l.toFixed(2)}`]
          : []),
      ],
      confidence: 0.6,
    });
    if (makeupCategoryAllowed("lip") && (pale || strong)) {
      candidates.push({
        category: "lip",
        observation: pale
          ? "오늘은 입술색이 살짝 묻혔네."
          : "립 컬러가 진해서 입술이 먼저 보여.",
        title: pale
          ? `${palette.family} 계열로 입술 중앙에 톡`
          : "립 컬러 한 톤만 낮춰봐",
        targetRegion: "입술",
        regionId: "lip",
        actionId: "lipTone",
        reason: `${palette.reason} 오늘 사진 기준이야.`,
        instructions: pale
          ? [
              "입술 중앙에만 톡 찍고 바깥으로 펴봐.",
              "티슈로 한 번 눌러 경계를 풀어줘.",
            ]
          : [
              "티슈로 한 번 누르고 중앙에 베이지를 살짝 얹어봐.",
              "입술 선은 또렷하게 살려줘.",
            ],
        expectedVisualEffect: pale
          ? "립 하나면 오늘 분위기 살아날 듯."
          : "립과 눈매가 같이 살아날 듯.",
        estimatedTimeSeconds: 45,
        confidence: 0.6,
        priority: 0,
        benefit: pale ? 0.7 : 0.5,
        compatibility: makeupKnown ? 1 : 0.55,
        feasibility: 0.9,
        effort: 0.25,
        colorSwatches: palette.swatches,
      });
    }
  }

  // --- 헤어 옆 볼륨 ---
  if (
    colors.hairVisible &&
    hairSideCoverage != null &&
    hairSideCoverage > 0.55 &&
    !candidates.some((c) => c.category === "hair")
  ) {
    observations.push({
      region: REGION_LABEL.hair ?? "헤어스타일",
      observation: "옆머리가 양쪽 볼에 붙었네.",
      baselineDifference: null,
      visualEffect: "목선이 가려져서 살짝 답답해 보여.",
      evidence: [`얼굴 양옆 머리카락 추정 비율 ${Math.round(hairSideCoverage * 100)}%`],
      confidence: 0.5,
    });
    candidates.push({
      category: "hair",
      observation: "옆머리가 양쪽 볼에 붙었네.",
      title: "옆머리 한쪽만 귀 뒤로 넘기기",
      targetRegion: "옆머리",
        regionId: "hair",
        actionId: "tuckHair",
      reason: "한쪽만 넘겨도 목선이랑 턱선이 살아나.",
      instructions: [
        "더 무거워 보이는 쪽만 귀 뒤로 넘겨봐.",
        "잔머리는 물 묻힌 손끝으로 슥.",
      ],
      expectedVisualEffect: "목선이 보이니 분위기도 가벼워질 듯.",
      estimatedTimeSeconds: 20,
      confidence: 0.5,
      priority: 0,
      benefit: 0.5,
      compatibility: 0.85,
      feasibility: 0.95,
      effort: 0.1,
    });
  }

  // --- 착장 조화 (보이는 경우만, 대비가 뚜렷할 때만 후보 생성) ---
  if (
    outfitVisible &&
    outfitSample &&
    skinSample &&
    (Math.abs(outfitSample.l - skinSample.l) > 0.45 ||
      Math.abs(outfitSample.l - skinSample.l) < 0.12)
  ) {
    const contrast = Math.abs(outfitSample.l - skinSample.l);
    observations.push({
      region: REGION_LABEL.outfit ?? "착장",
      observation:
        contrast > 0.45
          ? "상의랑 얼굴 밝기 차이가 확 나네."
          : "상의랑 얼굴 밝기가 비슷해.",
      baselineDifference: null,
      visualEffect:
        contrast > 0.45
          ? "얼굴은 또렷한데 립이 옅으면 옷이 먼저 보일 수도!"
          : "부드러운 무드라 포인트 하나만 더해도 좋겠어.",
      evidence: [`상의-피부 명도 차이 ${contrast.toFixed(2)}`],
      confidence: 0.55,
    });
    candidates.push({
      category: "fashion",
      observation:
        contrast > 0.45
          ? "상의랑 얼굴 밝기 차이가 확 나네."
          : "상의랑 얼굴 밝기가 비슷해.",
      title:
        contrast > 0.45
          ? "목선에 중간 톤 하나 더하기"
          : "얼굴 근처에 포인트 색 하나 더하기",
      targetRegion: "착장·목선",
        regionId: "outfit",
        actionId: "outfitContrast",
      reason:
        contrast > 0.45
          ? "중간 톤 하나면 옷이랑 얼굴이 자연스럽게 이어져."
          : "얼굴 근처에 포인트 하나면 인상이 확 살아나.",
      instructions:
        contrast > 0.45
          ? [
              "중간 톤 옷이나 액세서리를 목선에 더해봐.",
              "없으면 옷깃만 살짝 정리해도 돼.",
            ]
          : [
              "목선에 컬러 있는 액세서리나 옷을 더해봐.",
              "포인트는 딱 하나만!",
            ],
      expectedVisualEffect:
        contrast > 0.45
          ? "얼굴이랑 착장이 자연스럽게 이어질 듯."
          : "시선이 얼굴로 딱 모일 듯.",
      estimatedTimeSeconds: 60,
      confidence: 0.5,
      priority: 0,
      benefit: 0.48,
      compatibility: 0.85,
      feasibility: 0.8,
      effort: 0.35,
    });
  }

  // --- 눈썹 결 (조건부 점검 제안) ---
  // 눈썹 결·방향은 정량 측정하지 않으므로 특징을 단정하지 않는다.
  // 선호/기본 카테고리에 brow가 있고 눈매·헤어 맥락이 있을 때만,
  // 거울에서 확인되는 경우에 한해 정리하라는 조건부 제안으로 둔다.
  const browRelevant =
    explicitlyPreferred("brow", profile, stylingContext) ||
    (profile != null &&
      (profile.genderPreference === "male" ||
        profile.genderPreference === "female") &&
      DEFAULT_STYLING_CATEGORIES[profile.genderPreference].includes("brow"));
  if (
    browRelevant &&
    isCategoryRecommendable("brow", profile, stylingContext) &&
    (explicitlyPreferred("brow", profile, stylingContext) ||
      colors.hairVisible ||
      (eyeZ != null && eyeZ < -0.7))
  ) {
    candidates.push({
      category: "brow",
      observation: "눈썹 결은 거울로 한번 체크해봐.",
      title: "눈썹 결만 빗어 방향 정리하기",
      targetRegion: "눈썹",
        regionId: "brow",
        actionId: "combBrow",
      reason: "흐트러진 결만 잡아도 눈매가 살아나.",
      instructions: [
        "거울로 삐친 눈썹이 있는지 봐줘.",
        "삐친 부분만 브러시나 손끝으로 결 따라 쓱.",
        "깎거나 뽑을 필요 없어.",
      ],
      expectedVisualEffect: "눈매가 한결 깔끔해질 듯.",
      estimatedTimeSeconds: 30,
      confidence: 0.35,
      priority: 0,
      benefit: 0.42,
      compatibility: 0.85,
      feasibility: 0.95,
      effort: 0.15,
    });
  }

  const recommendations = finalize(candidates, profile, stylingContext);
  const personalizedRecommendations = recommendations.map(toPersonalized);
  const top = recommendations[0];
  const summary = top
    ? `오늘은 ${top.targetRegion}부터! ${top.title}`
    : observations.length > 0
      ? "오늘은 지금 스타일 그대로 가도 좋겠어."
      : "기준선이랑 색 정보가 아직 부족해. 사진이 더 쌓이면 평소랑 비교해볼게.";

  return {
    summary,
    context: {
      makeupDetected: makeupKnown,
      hairVisible: colors.hairVisible,
      outfitVisible,
      referenceAvailable: user.referenceAvailable,
    },
    observations,
    recommendations,
    personalizedRecommendations,
    limitations,
  };
}

/** Vision/외부 입력으로 들어온 조언의 구조 검증 (스키마 위반 시 null).
 * 서버 액션은 zod 스키마로 1차 검증하고, 이 함수는 클라이언트 표시 전
 * 방어 검증과 테스트에 쓴다. */
export function validateAppearanceAdvice(v: unknown): AppearanceAdvice | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const a = v as Record<string, unknown>;
  const nonEmptyString = (x: unknown): x is string =>
    typeof x === "string" && x.trim().length > 0 && x.length <= 2000;
  const stringArray = (x: unknown): x is string[] =>
    Array.isArray(x) && x.length <= 50 && x.every(nonEmptyString);
  const unitInterval = (x: unknown): x is number =>
    isFiniteNum(x) && x >= 0 && x <= 1;
  if (!nonEmptyString(a.summary)) return null;
  const ctx = a.context as Record<string, unknown> | undefined;
  if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) return null;
  if (!(ctx.makeupDetected === null || typeof ctx.makeupDetected === "boolean")) return null;
  if (typeof ctx.hairVisible !== "boolean" || typeof ctx.outfitVisible !== "boolean") return null;
  if (typeof ctx.referenceAvailable !== "boolean") return null;
  if (!Array.isArray(a.observations) || a.observations.length > 50) return null;
  if (!Array.isArray(a.recommendations) || a.recommendations.length > 50) return null;
  if (!stringArray(a.limitations)) return null;
  const cats: string[] = [...STYLING_CATEGORY_KEYS, "outfit"];
  for (const o of a.observations as unknown[]) {
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    const obs = o as Record<string, unknown>;
    if (!nonEmptyString(obs.region) || !nonEmptyString(obs.observation)) return null;
    if (!(obs.baselineDifference === null || nonEmptyString(obs.baselineDifference))) return null;
    if (!nonEmptyString(obs.visualEffect) || !stringArray(obs.evidence)) return null;
    if (!unitInterval(obs.confidence)) return null;
  }
  const validRecommendation = (r: unknown, personalized: boolean): boolean => {
    if (!r || typeof r !== "object" || Array.isArray(r)) return false;
    const rec = r as Record<string, unknown>;
    if (typeof rec.category !== "string" || !cats.includes(rec.category)) return false;
    if (personalized && !isStylingCategoryKey(rec.category)) return false;
    if (!nonEmptyString(rec.title) || !nonEmptyString(rec.targetRegion)) return false;
    if (rec.regionId !== undefined &&
        !(ADVICE_REGION_IDS as readonly unknown[]).includes(rec.regionId)) return false;
    if (rec.actionId !== undefined &&
        !(ADVICE_ACTION_IDS as readonly unknown[]).includes(rec.actionId)) return false;
    if (!nonEmptyString(rec.reason) || !stringArray(rec.instructions)) return false;
    if (rec.instructions.length === 0) return false;
    if (!nonEmptyString(rec.expectedVisualEffect)) return false;
    if (
      !(rec.estimatedTimeSeconds === null ||
        (isFiniteNum(rec.estimatedTimeSeconds) &&
          rec.estimatedTimeSeconds >= 0 && rec.estimatedTimeSeconds <= 3600))
    ) return false;
    if (!unitInterval(rec.confidence)) return false;
    if (!unitInterval(rec.priority)) return false;
    if (rec.colorSwatches !== undefined) {
      if (!Array.isArray(rec.colorSwatches) || rec.colorSwatches.length > 12) return false;
      for (const sw of rec.colorSwatches as unknown[]) {
        if (!sw || typeof sw !== "object" || Array.isArray(sw)) return false;
        const swatch = sw as Record<string, unknown>;
        if (!nonEmptyString(swatch.name) || typeof swatch.hex !== "string") return false;
        if (!/^#[0-9a-fA-F]{6}$/.test(swatch.hex)) return false;
      }
    }
    if (rec.observation !== undefined && !nonEmptyString(rec.observation)) return false;
    if (rec.recommendation !== undefined && !nonEmptyString(rec.recommendation)) return false;
    if (
      rec.personalizationReason !== undefined &&
      !nonEmptyString(rec.personalizationReason)
    ) return false;
    if (
      rec.evidenceConfidence !== undefined &&
      !unitInterval(rec.evidenceConfidence)
    ) return false;
    if (personalized) {
      if (!nonEmptyString(rec.observation)) return false;
      if (!nonEmptyString(rec.recommendation)) return false;
      if (!nonEmptyString(rec.personalizationReason)) return false;
      if (!unitInterval(rec.evidenceConfidence)) return false;
    }
    return true;
  };
  if (
    !(a.recommendations as unknown[]).every((r) => validRecommendation(r, false))
  ) return null;
  if (a.personalizedRecommendations !== undefined) {
    if (
      !Array.isArray(a.personalizedRecommendations) ||
      a.personalizedRecommendations.length > 50 ||
      !a.personalizedRecommendations.every((r) => validRecommendation(r, true))
    ) return null;
  }
  return v as AppearanceAdvice;
}

// 구 기록·외부 추천처럼 canonical ID가 없을 때만 알려진 로컬 라벨을 ID로
// 옮긴다. 모르는 라벨은 중복 여부를 확정할 수 없으므로 키를 만들지
// 않는다(null). 카테고리를 region/action 키로 대용하면 서로 다른 추천이
// 과잉 제거되고 canonical region ID와 충돌한다. 불확실하면 고유 정보를
// 보존한다(AGENTS.md 보수적 휴리스틱). 동의어 중복은 ID를 공급하는
// 생산자 경계에서 막아야 하며 라벨 추론으로 동일시하지 않는다.
const LEGACY_REGION_ID: Record<string, AdviceRegionId> = {
  "눈 밑": "underEye", "볼": "cheek", "볼·코 주변": "cheek",
  "이마·코": "skin", "눈매": "eye", "옆머리·턱선": "jaw",
  "입술": "lip", "옆머리": "hair", "착장·목선": "outfit", "눈썹": "brow",
};
const LEGACY_ACTION_ID: Record<string, AdviceActionId> = {
  "컨실러는 눈 밑 경계에만 톡": "conceal",
  "붉은 경계에만 컨실러 톡": "conceal",
  "블러셔는 평소의 반만!": "reduceBlush",
  "T존·코 옆 광택만 눌러주기": "blotGloss",
  "속눈썹 뿌리만 올려 눈매 열기": "liftLashes",
  "옆머리 한쪽만 귀 뒤로!": "tuckHair",
  "옆머리 한쪽만 귀 뒤로 넘기기": "tuckHair",
  "립 컬러 한 톤만 낮춰봐": "lipTone",
  "목선에 중간 톤 하나 더하기": "outfitContrast",
  "얼굴 근처에 포인트 색 하나 더하기": "outfitContrast",
  "눈썹 결만 빗어 방향 정리하기": "combBrow",
};

function diversityKeys(rec: AdviceRecommendation): { region: string | null; action: string | null; category: StylingCategoryKey } {
  const category = toStylingCategoryKey(rec.category);
  return {
    category,
    region: rec.regionId ?? LEGACY_REGION_ID[rec.targetRegion] ?? null,
    action: rec.actionId ?? LEGACY_ACTION_ID[rec.title] ?? null,
  };
}

/** 추천을 시간대별 티어로 나눈다: 지금 바로(≤60초) / 시간이 조금 있다면.
 * 최대 5개, 동일 부위 또는 동일 행동은 하나만 남긴다. 카테고리 다양성을
 * 먼저 확보해 메이크업 변형이 슬롯을 채워 fashion이 탈락하지 않게 하되,
 * 제외된 fashion을 되살리거나 근거 없는 추천을 만들지는 않는다. */
export function tierRecommendations(recs: AdviceRecommendation[], profile?: StylingProfile | null): {
  now: AdviceRecommendation[];
  later: AdviceRecommendation[];
} {
  const sorted = recs
    .filter((r) => isFiniteNum(r.priority) &&
      (!profile || isCategoryRecommendable(toStylingCategoryKey(r.category), profile)))
    .sort(localOrder(profile));
  const seenRegions = new Set<string>();
  const seenActions = new Set<string>();
  const deduped: AdviceRecommendation[] = [];
  for (const rec of sorted) {
    const { region, action } = diversityKeys(rec);
    if ((region && seenRegions.has(region)) || (action && seenActions.has(action))) continue;
    if (region) seenRegions.add(region);
    if (action) seenActions.add(action);
    deduped.push(rec);
  }
  // 카테고리당 1개를 먼저 고르고, 남은 슬롯은 원래 순서로 채운다.
  const selected: AdviceRecommendation[] = [];
  const seenCategories = new Set<StylingCategoryKey>();
  for (const rec of deduped) {
    if (selected.length >= 5) break;
    const { category } = diversityKeys(rec);
    if (seenCategories.has(category)) continue;
    seenCategories.add(category);
    selected.push(rec);
  }
  // 카테고리가 5개를 넘어 fashion이 순서상 밀렸으면, 제외 설정이 없을 때만
  // 마지막 슬롯과 교체해 탈락을 막는다 (후보 자체는 근거가 있어 생성된 것).
  const fashion = deduped.find((r) => diversityKeys(r).category === "fashion");
  if (fashion && !selected.includes(fashion) &&
      !(profile?.excludedCategories ?? []).includes("fashion")) {
    if (selected.length < 5) selected.push(fashion);
    else {
      // 명시 선호 카테고리를 밀어내면서까지 fashion을 넣지는 않는다.
      for (let i = selected.length - 1; i >= 0; i--) {
        const candidate = selected[i]!;
        if (!explicitlyPreferred(diversityKeys(candidate).category, profile)) {
          selected[i] = fashion;
          break;
        }
      }
    }
  }
  for (const rec of deduped) {
    if (selected.length >= 5) break;
    if (!selected.includes(rec)) selected.push(rec);
  }
  // 표시 순서는 원래 우선순위 순서를 유지한다.
  selected.sort(localOrder(profile));
  // 같은 카테고리가 TOP 3를 독점하지 않게 카테고리당 1개 우선
  const quick = selected.filter((r) => (r.estimatedTimeSeconds ?? 999) <= 60);
  const now: AdviceRecommendation[] = [];
  for (const r of quick) {
    if (now.length >= 3) break;
    if (!now.some((n) => diversityKeys(n).category === diversityKeys(r).category)) now.push(r);
  }
  for (const r of quick) {
    if (now.length >= 3) break;
    if (!now.includes(r)) now.push(r);
  }
  const nowSet = new Set(now);
  const later = selected.filter((r) => !nowSet.has(r));
  return { now, later };
}
