/* ================================================================
 * 스타일링 어드바이저 (advisor-2.1.0, 개인화 프로필·랭킹 포함)
 *
 * 두 계층으로 구성된다.
 * 1. 로컬 어드바이저 (이 파일): 기기 안에서 측정한 정량 feature
 *    (개인 기준선 대비 z-score, reliability)와 색상 샘플(입술·피부·
 *    상의의 HSL)만으로 부위별 관찰과 지금 실행 가능한 수정안을
 *    만든다. 사진은 서버로 나가지 않는다.
 * 2. Vision 어드바이저 (서버 액션 analyzeStyleVision): 사용자가
 *    명시적으로 동의한 경우에만 Style ROI 이미지를 플랫폼 멀티모달
 *    모델(ctx.inference)에 보내 메이크업·헤어·착장 맥락을 해석한다.
 *    출력은 아래 AppearanceAdvice 스키마로 검증된다.
 *
 * 원칙:
 * - 점수 계산은 기존 Hybrid Scoring Engine이 담당한다. 어드바이저는
 *   점수를 바꾸지 않고, 측정값에 근거한 해석과 행동만 제공한다.
 * - confidence는 검증된 확률이 아니라 근거 충분성 heuristic이다.
 * - 측정되지 않은 사실(착장 색상, 메이크업 여부 등)은 추정하지 않고
 *   null/unavailable로 둔다. 시술·성형·다이어트·장기 관리는 제안하지
 *   않는다. 화장을 하지 않은 사용자에게 화장을 강요하지 않는다.
 * - 추천 우선순위는 priority = benefit * confidence * compatibility
 *   * feasibility / (1 + timeCost + effort) heuristic이며, 검증된
 *   기대 효과가 아니다.
 * ================================================================ */

export const ADVISOR_VERSION = "advisor-2.1.0";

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

export interface AdviceRecommendation {
  category: AdviceCategory;
  title: string;
  targetRegion: string;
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
    reason = `선호 카테고리로 선택한 ${label} 영역이라 우선했어요.`;
  } else if (isFiniteNum(feedback) && feedback > 0) {
    reason = `이전에 ${label} 추천이 도움이 됐다고 알려줘서 순위를 올렸어요.`;
  } else if (contextMatchForCategory(category, context) >= 0.95) {
    const occasion = context?.occasion?.trim();
    const vibe = context?.desiredVibe?.trim();
    reason = occasion
      ? `${occasion} 상황에서는 ${label} 정리가 인상에 크게 작용해요.`
      : vibe
        ? `원하는 ${vibe} 분위기와 ${label} 영역이 잘 맞아요.`
        : `${label} 영역이 지금 상황과 잘 맞아요.`;
  } else if (
    MAKEUP_CATEGORIES.includes(category) &&
    (context?.makeupPreference ?? profile?.makeupPreference) === "regular"
  ) {
    reason = `메이크업을 즐기는 편이라고 알려줘서 ${label} 수정을 포함했어요.`;
  } else if (
    (profile?.genderPreference === "male" ||
      profile?.genderPreference === "female") &&
    DEFAULT_STYLING_CATEGORIES[profile.genderPreference].includes(category)
  ) {
    reason = `${label} 영역이 선택한 스타일링 기본 영역에 포함돼요.`;
  } else if (!profile || profile.genderPreference === "unspecified") {
    reason = `성별 기본값 없이 관찰 근거 중심으로 ${label} 영역을 골랐어요.`;
  } else {
    reason = `관찰 근거가 뚜렷해 ${label} 영역을 포함했어요.`;
  }
  const available = context?.availableTimeSeconds ?? profile?.availableTimeSeconds;
  if (
    isFiniteNum(available) &&
    isFiniteNum(estimatedTimeSeconds) &&
    estimatedTimeSeconds <= available
  ) {
    reason += ` 가용 시간 안에 끝낼 수 있어요.`;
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
    .sort((a, b) => b.priority - a.priority);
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
      swatches: [
        { name: "뮤트 로즈", hex: "#B4656F" },
        { name: "로즈 베이지", hex: "#C08A7E" },
        { name: "딥 로즈", hex: "#9E4A56" },
      ],
      reason:
        "어두운 쿨톤 상의에는 밝은 오렌지보다 채도를 낮춘 로즈 계열이 얼굴과 상의 사이의 색 대비를 부드럽게 이어줘요.",
    };
  }
  if (warmOutfit || warmSkin) {
    return {
      family: "코랄·테라코타",
      swatches: [
        { name: "소프트 코랄", hex: "#D97762" },
        { name: "테라코타", hex: "#B85C48" },
        { name: "코랄 베이지", hex: "#CE8B6D" },
      ],
      reason:
        "사진상 피부·상의가 따뜻한 색 방향이라 코랄·테라코타 계열이 얼굴 중앙의 생기를 자연스럽게 살려줘요.",
    };
  }
  return {
    family: "로즈 핑크",
    swatches: [
      { name: "로즈 핑크", hex: "#C26D7C" },
      { name: "말린 장미", hex: "#A85D68" },
      { name: "핑크 베이지", hex: "#C48B84" },
    ],
    reason:
      "과하지 않은 로즈 핑크 계열은 대부분의 착장과 무난하게 어울리고 얼굴 중앙에 생기를 더해줘요.",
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
    "로컬 분석은 정량 측정값과 색상 샘플만 사용해요. 메이크업·헤어스타일의 세부 맥락은 사진만으로 확정하지 않아요.",
    "추천 근거 표시는 정확도 확률이 아니에요.",
  ];
  if (!hasBaseline) {
    limitations.push(
      `개인 기준선이 ${baselineDays}일분이라 평소 대비 차이는 아직 제한적으로만 설명할 수 있어요.`,
    );
  }
  if (lightingQuality < 0.55) {
    limitations.push(
      "촬영 조명이 고르지 않아 명암·색상 차이가 실제 얼굴 변화가 아니라 조명 영향일 수 있어요.",
    );
  }
  if (!outfitVisible) {
    limitations.push("착장이 프레임에 충분히 보이지 않아 옷 색상은 분석하지 않았어요.");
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
    // 않고 피부·그루밍 대안을 쓴다. 명시 선호/관심 표시는 위에서 이긴다.
    if (makeupPreference === "unspecified" && profile?.genderPreference === "male") {
      return false;
    }
    return true;
  };
  if (!profile) {
    limitations.push("개인화 프로필이 없어 성별 기본값 없이 중립 기준으로 추천했어요.");
  }
  if (makeupPreference === "none" || makeupKnown === false) {
    limitations.push("메이크업 관심 없음으로 설정돼 립·메이크업 추천은 제외했어요.");
  }
  const excludedLabels = (profile?.excludedCategories ?? [])
    .filter(isStylingCategoryKey)
    .map((c) => STYLING_CATEGORY_LABELS[c]);
  if (excludedLabels.length) {
    limitations.push(`제외한 영역(${excludedLabels.join("·")})은 추천에서 뺐어요.`);
  }

  // --- 눈 밑 명암 (underEyeDiff: z 음수 = 평소보다 어두움) ---
  const underEyeZ = z("underEyeDiff");
  if (underEyeZ != null && underEyeZ < -0.6) {
    observations.push({
      region: REGION_LABEL.underEye ?? "눈 밑",
      observation: "눈 밑 명암 대비가 평소보다 강하게 나타나요.",
      baselineDifference: `눈밑 명도 차이 지표가 평소보다 눈에 띄게 달라요.`,
      visualEffect: "얼굴 중앙의 생기가 약해 보이고 피곤한 인상이 먼저 읽혀요.",
      evidence: ["underEyeDiff z-score", "볼-눈밑 CIELAB L* 차이"],
      confidence: clamp01(0.45 + 0.4 * rel("underEyeDiff")),
    });
    if (makeupCategoryAllowed("makeup")) {
      candidates.push({
        category: "makeup",
        observation: "눈 밑 명암 대비가 평소보다 강하게 나타나요.",
        title: "눈 밑 삼각존만 얇게 정리하기",
        targetRegion: "눈 밑",
        reason: "눈 밑 명암이 오늘 인상 하락의 핵심 요인 중 하나예요.",
        instructions: [
          "컨실러를 눈 밑 전체가 아닌 어두운 경계선에만 소량 찍어요.",
          "손가락 열로 경계만 풀어 두껍게 쌓이지 않게 해요.",
          "파우더는 아주 얇게, 주름에 끼지 않게 눌러요.",
        ],
        expectedVisualEffect: "눈가 명암 대비가 줄고 얼굴 중앙이 밝아 보여요.",
        estimatedTimeSeconds: 60,
        confidence: clamp01(0.45 + 0.4 * rel("underEyeDiff")),
        priority: 0,
        benefit: clamp01(0.5 + Math.abs(underEyeZ) * 0.25),
        compatibility: makeupKnown ? 1 : 0.7,
        feasibility: 0.9,
        effort: 0.3,
      });
    } else {
      candidates.push({
        category: "skin",
        observation: "눈 밑 명암 대비가 평소보다 강하게 나타나요.",
        title: "눈 밑을 차갑게 눌러 명암 완화하기",
        targetRegion: "눈 밑",
        reason: "메이크업 없이도 눈 밑 명암 대비를 줄이는 쪽이 인상에 작용해요.",
        instructions: [
          "차가운 물수건이나 손가락으로 눈 밑을 30초 가볍게 눌러요.",
          "눈을 비비지 말고, 보습제를 얇게 발라 건조한 경계를 풀어요.",
        ],
        expectedVisualEffect: "눈가 명암 대비가 줄고 피곤한 인상이 완화돼 보여요.",
        estimatedTimeSeconds: 45,
        confidence: clamp01(0.45 + 0.4 * rel("underEyeDiff")),
        priority: 0,
        benefit: clamp01(0.42 + Math.abs(underEyeZ) * 0.2),
        compatibility: 0.9,
        feasibility: 0.9,
        effort: 0.25,
      });
    }
  }

  // --- 볼 붉은기 (redness z 음수 = 평소보다 붉음) ---
  const rednessZ = z("redness");
  if (rednessZ != null && rednessZ < -0.6) {
    observations.push({
      region: REGION_LABEL.cheek ?? "볼",
      observation: "볼 붉은기가 평소보다 강하게 측정돼요.",
      baselineDifference: `붉은기 지표가 평소보다 눈에 띄게 달라요.`,
      visualEffect: "피부 표현이 얼룩져 보이고 블러셔를 더하면 과해 보일 수 있어요.",
      evidence: ["redness z-score", "볼-이마 CIELAB a* 차이"],
      confidence: clamp01(0.4 + 0.4 * rel("redness")),
    });
    if (makeupCategoryAllowed("makeup")) {
      candidates.push({
        category: "makeup",
        observation: "볼 붉은기가 평소보다 강하게 측정돼요.",
        title: "블러셔는 줄이고 붉은기만 눌러주기",
        targetRegion: "볼",
        reason: "오늘은 볼 붉은기가 이미 강해서 색을 더하면 인상이 무거워져요.",
        instructions: [
          "블러셔는 평소의 절반 이하로, 광대 바깥쪽에만 옅게 올려요.",
          "붉은 경계가 도드라지는 부분만 베이스를 얇게 덧발라 균일하게 맞춰요.",
        ],
        expectedVisualEffect: "피부 표현이 균일해지고 얼굴이 차분해 보여요.",
        estimatedTimeSeconds: 60,
        confidence: clamp01(0.4 + 0.4 * rel("redness")),
        priority: 0,
        benefit: 0.6,
        compatibility: makeupKnown ? 1 : 0.65,
        feasibility: 0.9,
        effort: 0.3,
      });
    } else {
      candidates.push({
        category: "skin",
        observation: "볼 붉은기가 평소보다 강하게 측정돼요.",
        title: "볼을 차갑게 눌러 붉은기 가라앉히기",
        targetRegion: "볼",
        reason: "색을 더하지 않고 붉은 경계만 가라앉히는 편이 차분해 보여요.",
        instructions: [
          "차가운 물수건을 볼에 30초 대고 가볍게 눌러요.",
          "문지르지 말고, 보습제를 얇게 발라 건조함을 줄여요.",
        ],
        expectedVisualEffect: "피부 표현이 균일해지고 얼굴이 차분해 보여요.",
        estimatedTimeSeconds: 45,
        confidence: clamp01(0.4 + 0.4 * rel("redness")),
        priority: 0,
        benefit: 0.52,
        compatibility: 0.9,
        feasibility: 0.9,
        effort: 0.25,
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
        `피부 영역 중 붉은 영역이 약 ${redPct}%, 잡티처럼 보이는 국소 색상 차이가 약 ${blemishPct}%로 측정돼요. ` +
        "전역 톤이 균일해도 국소 영역은 따로 눈에 띌 수 있어요.",
      baselineDifference: null,
      visualEffect: "피부 표현이 부분적으로 얼룩져 보여 전체 인상이 덜 정돈돼 보일 수 있어요.",
      evidence: ["국소 a* 잔차 면적 비율", "국소 색상 잔차 면적 비율"],
      confidence: clamp01(
        0.35 + 0.4 * Math.max(rel("rednessAreaRatio"), rel("blemishAreaRatio")),
      ),
    });
    if (makeupCategoryAllowed("makeup")) {
      candidates.push({
        category: "makeup",
        observation: `피부 영역 중 붉은 영역이 약 ${redPct}%, 잡티처럼 보이는 국소 색상 차이가 약 ${blemishPct}%로 측정돼요.`,
        title: "붉은 부분만 얇게 눌러 균일하게 맞추기",
        targetRegion: "볼·코 주변",
        reason: "전체 베이스를 두껍게 올리는 것보다 붉은 경계만 정리하는 편이 자연스러워요.",
        instructions: [
          "붉은 영역 경계에만 베이스나 컨실러를 소량 찍어 얇게 펴요.",
          "블러셔는 붉은기와 겹치지 않게 광대 바깥쪽에 옅게만 올려요.",
          "잡티처럼 보이는 부분은 점 단위로만 커버하고 주변은 건드리지 않아요.",
        ],
        expectedVisualEffect: "피부 표현이 균일해지고 얼굴이 차분하게 정돈돼 보여요.",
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
    } else {
      candidates.push({
        category: "skin",
        observation: `피부 영역 중 붉은 영역이 약 ${redPct}%, 잡티처럼 보이는 국소 색상 차이가 약 ${blemishPct}%로 측정돼요.`,
        title: "붉은 부분만 차갑게 눌러 균일하게 맞추기",
        targetRegion: "볼·코 주변",
        reason: "전체를 덮지 않고 붉은 경계만 가라앉히는 편이 자연스러워요.",
        instructions: [
          "붉은 영역에 차가운 물수건을 30초 가볍게 대요.",
          "보습제를 얇게 발라 건조한 부분의 경계를 풀어요.",
          "잡티처럼 보이는 부분은 문지르거나 짜지 않아요.",
        ],
        expectedVisualEffect: "피부 표현이 균일해지고 얼굴이 차분하게 정돈돼 보여요.",
        estimatedTimeSeconds: 45,
        confidence: clamp01(
          0.35 + 0.4 * Math.max(rel("rednessAreaRatio"), rel("blemishAreaRatio")),
        ),
        priority: 0,
        benefit: 0.55,
        compatibility: 0.9,
        feasibility: 0.9,
        effort: 0.25,
      });
    }
    limitations.push(
      "붉은 영역 측정은 블러셔·자연스러운 혈색·조명 색상과 완전히 구분되지 않아요.",
    );
  }

  // --- 광택 편차 (glossDeviation 절대 지표) ---
  const glossZ = z("glossDeviation");
  if (glossZ != null && glossZ < -0.8) {
    observations.push({
      region: REGION_LABEL.skin ?? "피부",
      observation: "특정 부위의 광택이 적정 구간을 벗어나 강하게 반사돼요.",
      baselineDifference: `광택 편차 지표가 평소보다 눈에 띄게 달라요.`,
      visualEffect: "사진에서 번들거림이 먼저 보여 피부 표현이 무너져 보일 수 있어요.",
      evidence: ["glossDeviation z-score"],
      confidence: clamp01(0.35 + 0.4 * rel("glossDeviation")),
    });
    const glossMakeup = makeupCategoryAllowed("makeup");
    candidates.push({
      category: glossMakeup ? "makeup" : "skin",
      observation: "특정 부위의 광택이 적정 구간을 벗어나 강하게 반사돼요.",
      title: "T존·코 옆 광택만 눌러주기",
      targetRegion: "이마·코",
      reason: "광택이 강한 부위만 정리하면 전체를 다시 손보지 않아도 돼요.",
      instructions: glossMakeup
        ? [
            "기름종이 또는 티슈로 이마·코 옆을 가볍게 눌러요.",
            "파우더는 광택 부위에만 얇게, 볼 광택은 남겨둬요.",
          ]
        : [
            "기름종이 또는 티슈로 이마·코 옆을 가볍게 눌러요.",
            "볼의 자연스러운 광택은 남겨둬요.",
          ],
      expectedVisualEffect: "피부 표현이 정돈되고 윤곽이 또렷해 보여요.",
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
      observation: "눈 뜨임 비율이 평소보다 작게 측정돼요.",
      baselineDifference: `눈 뜨임 지표가 평소보다 눈에 띄게 달라요.`,
      visualEffect: "눈매가 처져 보여 졸려 보이거나 부어 보이는 인상이 강해져요.",
      evidence: ["eyeOpenness (EAR) z-score"],
      confidence: clamp01(0.4 + 0.4 * rel("eyeOpenness")),
    });
    const eyeMakeup =
      makeupKnown === true ||
      (makeupPreference === "regular" && makeupCategoryAllowed("makeup"));
    candidates.push({
      category: eyeMakeup ? "makeup" : "grooming",
      observation: "눈 뜨임 비율이 평소보다 작게 측정돼요.",
      title: eyeMakeup ? "속눈썹 뿌리만 올려 눈매 열기" : "눈가를 차갑게 눌러 눈매 열기",
      targetRegion: "눈매",
      reason: "눈 뜨임이 줄어든 날은 눈매를 여는 작은 수정이 인상에 크게 작용해요.",
      instructions: eyeMakeup
        ? [
            "뷰러로 속눈썹 뿌리만 가볍게 집어 올려요.",
            "아이라인은 점막 빈틈만 채우고 꼬리는 짧게 유지해요.",
          ]
        : [
            "차가운 물수건이나 손가락 지압으로 눈가를 30초 눌러줘요.",
            "고개를 살짝 들고 시선을 위로 두면 눈매가 열려 보여요.",
          ],
      expectedVisualEffect: "눈이 또렷해 보이고 피곤한 인상이 줄어요.",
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
      observation: "볼 너비·턱선 지표가 평소보다 넓고 흐릿하게 측정돼요.",
      baselineDifference:
        cheekZ != null
          ? `볼 너비 비율이 평소보다 눈에 띄게 달라요.`
          : `턱선 선명도가 평소보다 눈에 띄게 달라요.`,
      visualEffect: "하관이 무겁게 읽혀 얼굴이 커 보이거나 둔해 보일 수 있어요.",
      evidence: ["cheekWidthRatio / jawSharpness z-score"],
      confidence: clamp01(0.4 + 0.35 * Math.max(rel("cheekWidthRatio"), rel("jawSharpness"))),
    });
    if (colors.hairVisible) {
      candidates.push({
        category: "hair",
        observation: "볼 너비·턱선 지표가 평소보다 넓고 흐릿하게 측정돼요.",
        title: "한쪽 옆머리만 귀 뒤로 넘겨 턱선 드러내기",
        targetRegion: "옆머리·턱선",
        reason: "양쪽 옆머리가 볼 옆에 붙으면 하관이 더 넓어 보여요.",
        instructions: [
          "한쪽 옆머리만 귀 뒤로 넘겨 턱선 한쪽을 드러내요.",
          "반대쪽은 자연스럽게 두어 비대칭으로 시선을 분산해요.",
          "정수리 볼륨을 손가락으로 살짝 띄우면 얼굴 비율이 길어 보여요.",
        ],
        expectedVisualEffect: "턱선이 드러나 하관이 가볍고 정돈돼 보여요.",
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
        ? "입술 색이 옅게 표현돼 얼굴 중앙의 색 대비가 약해요."
        : strong
          ? "입술 색 채도가 강해 시선이 입술에 먼저 모여요."
          : "입술 색 채도는 중간 정도로 표현돼 있어요.",
      baselineDifference: null,
      visualEffect: pale
        ? "생기가 약해 보이고 눈 밑 명암이 상대적으로 더 도드라져 보여요."
        : strong
          ? "아이 메이크업·상의와 균형이 맞으면 포인트가 되지만, 과하면 인상이 무거워져요."
          : "얼굴 전체 색 균형을 크게 해치지 않는 수준이에요.",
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
          ? "입술 색이 옅게 표현돼 얼굴 중앙의 색 대비가 약해요."
          : "입술 색 채도가 강해 시선이 입술에 먼저 모여요.",
        title: pale
          ? `${palette.family} 계열로 입술 중앙에 색 더하기`
          : "립 채도를 한 단계 낮춰 균형 맞추기",
        targetRegion: "입술",
        reason: `${palette.reason} 단일 사진으로 퍼스널컬러를 확정한 것은 아니에요.`,
        instructions: pale
          ? [
              "입술 전체를 진하게 채우지 말고 중앙에 색을 찍어 바깥쪽으로 펴 발라요.",
              "한 번 바르고 티슈로 눌러 경계를 부드럽게 해요.",
            ]
          : [
              "티슈로 한 번 눌러 채도를 낮추고, 베이지 계열을 중앙에 얹어 톤을 눌러요.",
              "입술 경계는 또렷하게 유지해 인상이 흐려지지 않게 해요.",
            ],
        expectedVisualEffect: pale
          ? "얼굴 중앙에 생기가 돌아 눈 밑 명암이 상대적으로 덜 도드라져 보여요."
          : "시선이 얼굴 전체로 분산돼 인상이 차분해져요.",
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
      observation: "양쪽 옆머리가 얼굴 옆에 붙어 볼륨이 얼굴 주변에 집중돼 있어요.",
      baselineDifference: null,
      visualEffect: "얼굴 폭이 넓어 보이고 목선이 가려져 답답해 보일 수 있어요.",
      evidence: [`얼굴 양옆 머리카락 추정 비율 ${Math.round(hairSideCoverage * 100)}%`],
      confidence: 0.5,
    });
    candidates.push({
      category: "hair",
      observation: "양쪽 옆머리가 얼굴 옆에 붙어 볼륨이 얼굴 주변에 집중돼 있어요.",
      title: "옆머리 한쪽만 귀 뒤로 넘기기",
      targetRegion: "옆머리",
      reason: "한쪽만 넘겨도 목선과 턱선이 드러나 인상이 정돈돼요.",
      instructions: [
        "더 무겁게 보이는 쪽 옆머리를 귀 뒤로 넘겨요.",
        "잔머리는 손가락에 물을 묻혀 가볍게 정리해요.",
      ],
      expectedVisualEffect: "얼굴 주변 볼륨이 줄고 목선이 드러나 가벼워 보여요.",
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
          ? "상의와 얼굴 사이의 명도 대비가 강한 편이에요."
          : "상의와 얼굴 사이의 명도 대비는 부드러운 편이에요.",
      baselineDifference: null,
      visualEffect:
        contrast > 0.45
          ? "얼굴이 또렷해 보이는 대신 메이크업이 옅으면 얼굴이 비어 보일 수 있어요."
          : "전체 인상이 부드럽지만 립·눈매 포인트가 없으면 흐릿해 보일 수 있어요.",
      evidence: [`상의-피부 명도 차이 ${contrast.toFixed(2)}`],
      confidence: 0.55,
    });
    candidates.push({
      category: "fashion",
      observation:
        contrast > 0.45
          ? "상의와 얼굴 사이의 명도 대비가 강한 편이에요."
          : "상의와 얼굴 사이의 명도 대비는 부드러운 편이에요.",
      title:
        contrast > 0.45
          ? "목선 근처 중간톤으로 명도 대비 완화하기"
          : "얼굴 근처에 포인트 색 하나 더하기",
      targetRegion: "착장·목선",
      reason:
        contrast > 0.45
          ? "얼굴과 상의 사이의 명도 차이를 중간톤이 이어주면 인상이 덜 비어 보여요."
          : "명도 대비가 부드러울 때는 얼굴 근처 포인트가 인상을 또렷하게 해요.",
      instructions:
        contrast > 0.45
          ? [
              "가지고 있는 중간톤 레이어나 액세서리가 있다면 목선 근처에 더해요.",
              "없다면 상의 목선을 살짝 정리해 목선이 드러나게 해요.",
            ]
          : [
              "가지고 있는 액세서리나 레이어 중 얼굴 근처에 포인트가 되는 것을 하나만 더해요.",
              "포인트는 하나만 유지해 시선이 분산되지 않게 해요.",
            ],
      expectedVisualEffect:
        contrast > 0.45
          ? "얼굴과 착장이 자연스럽게 이어져 전체 인상이 정돈돼 보여요."
          : "얼굴 근처에 시선이 모여 인상이 또렷해 보여요.",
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
      observation: "눈썹 결·방향은 정량 측정으로 확인하지 않았어요.",
      title: "눈썹 결만 빗어 방향 정리하기",
      targetRegion: "눈썹",
      reason: "눈썹 결이 흐트러져 보일 때만 정리해도 눈매 인상이 정돈돼요.",
      instructions: [
        "거울에서 눈썹 결이 흐트러진 부분이 보이는지 먼저 확인해요.",
        "보이는 부분만 브러시나 손가락으로 결 방향대로 빗어 정리해요.",
        "깎거나 뽑는 수정은 하지 않아요.",
      ],
      expectedVisualEffect: "눈매 주변 인상이 깔끔하게 정돈돼 보여요.",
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
    ? `오늘은 ${top.targetRegion} 쪽 수정이 가장 효과가 커 보여요. ${top.title}부터 해보세요.`
    : observations.length > 0
      ? "측정값상 크게 손볼 부분은 없어요. 지금 스타일을 유지해도 좋아요."
      : "기준선과 색상 정보가 아직 부족해 구체적인 수정안은 제한적이에요. 기록이 쌓이면 평소 대비 분석이 정밀해져요.";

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

/** 추천을 시간대별 티어로 나눈다: 지금 바로(≤60초) / 시간이 조금 있다면. */
export function tierRecommendations(recs: AdviceRecommendation[]): {
  now: AdviceRecommendation[];
  later: AdviceRecommendation[];
} {
  const sorted = recs
    .filter((r) => isFiniteNum(r.priority))
    .sort((a, b) => b.priority - a.priority);
  // 같은 카테고리가 TOP 3를 독점하지 않게 카테고리당 1개 우선
  const quick = sorted.filter((r) => (r.estimatedTimeSeconds ?? 999) <= 60);
  const now: AdviceRecommendation[] = [];
  for (const r of quick) {
    if (now.length >= 3) break;
    if (!now.some((n) => n.category === r.category)) now.push(r);
  }
  for (const r of quick) {
    if (now.length >= 3) break;
    if (!now.includes(r)) now.push(r);
  }
  const nowSet = new Set(now);
  const later = sorted.filter((r) => !nowSet.has(r)).slice(0, 4);
  return { now, later };
}
