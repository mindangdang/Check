/* ================================================================
 * Vision-enhanced 느좋력 (vision-rubric-1.0.0) — 순수 모듈
 *
 * Vision 모델의 자유 형식 전체 점수를 그대로 쓰지 않는다. 모델은
 * 영역별 세부 기준(sub-criteria)에 0~4 rubric level과 관찰 근거만
 * 반환하고, 0~100 변환과 로컬 점수와의 결합은 이 모듈의 결정론적
 * 함수가 담당한다. 정보가 부족하면 0점이 아니라 unavailable(null).
 *
 * rubric level 의미:
 * 0 관찰된 조화가 매우 제한적 · 1 개선 여지가 큼 ·
 * 2 일반적으로 조화로움 · 3 높은 수준의 시각적 조화 ·
 * 4 해당 스타일에서 매우 뛰어난 시각적 조화 (희소해야 한다)
 *
 * 점수 포화 방지: level 2(일반적으로 조화로움)는 약 54점, level 3은
 * 약 75점, level 4가 모두 모여야 96점에 도달한다. 세부 기준 평균을
 * 쓰므로 중간값도 표현된다. 실측 calibration 전 초기 실험값이다.
 *
 * 결합 (초기 실험값):
 * H = 0.70·H_local + 0.30·H_vision
 * S = 0.80·S_local + 0.20·S_vision (로컬 국소 붉은기·잡티를
 *     Vision이 근거 없이 무시할 수 없도록 로컬 비중을 높게 둔다)
 * F = F_vision, C = C_vision, V = V_vision
 * 최종 = 0.25H + 0.15S + 0.20F + 0.15C + 0.25V (arithmetic mean)
 * ================================================================ */

import {
  clamp,
  computeNeujohScore,
  isNum,
  type NeujohCategoryKey,
} from "./scoring";
import {
  STYLING_CATEGORY_LABELS,
  isStylingCategoryKey,
  resolveStylingContext,
  type StylingCategoryKey,
  type StylingContext,
  type StylingProfile,
} from "./advisor";

export type { StylingContext, StylingProfile } from "./advisor";

export const RUBRIC_VERSION = "vision-rubric-1.0.0";
export const VISION_PROMPT_VERSION = "vision-prompt-1.1.0";
/** 플랫폼 멀티모달 모델 식별자 (ctx.inference 경유, 버전 고정 불가 시 이 값으로 기록) */
export const VISION_MODEL_VERSION = "platform-multimodal-ctx-inference";

export type RubricLevel = 0 | 1 | 2 | 3 | 4;

export interface RubricSubCriterion {
  key: string;
  label: string;
  /** 정보 부족 시 null (unavailable) */
  level: RubricLevel | null;
  evidence: string;
}

export interface RubricCategory {
  subCriteria: RubricSubCriterion[];
  /** 근거 충분성 heuristic 0..1 (검증된 확률 아님) */
  confidence: number;
  limitations: string[];
}

export type VisionRubric = Record<NeujohCategoryKey, RubricCategory>;

/** 영역별 세부 기준 정의 (프롬프트와 스키마가 공유) */
export const RUBRIC_SUB_CRITERIA: Record<
  NeujohCategoryKey,
  { key: string; label: string }[]
> = {
  harmony: [
    { key: "feature_balance", label: "눈·코·입의 시각적 균형" },
    { key: "contour_harmony", label: "얼굴 윤곽과 이목구비의 조화" },
    { key: "center_composition", label: "얼굴 중심부 구성과 개성 있는 특징의 효과" },
  ],
  skin: [
    { key: "redness_blemish", label: "붉은 영역·잡티가 눈에 띄는 정도 (적을수록 높음)" },
    { key: "tone_finish", label: "피부톤·베이스 표현의 균일성" },
    { key: "texture_shine", label: "피부 텍스처와 광택의 균형" },
  ],
  hairFraming: [
    { key: "bangs_part", label: "앞머리·가르마와 이목구비의 관계" },
    { key: "side_volume", label: "얼굴 주변 볼륨과 윤곽을 감싸는 형태" },
    { key: "hair_balance", label: "헤어와 얼굴의 전체 시각적 균형" },
  ],
  colorStyling: [
    { key: "makeup_balance", label: "립·눈썹·아이 메이크업의 균형" },
    { key: "color_harmony", label: "헤어 컬러와 전체 색감의 조화" },
    { key: "outfit_harmony", label: "상의·액세서리와의 조화 (보일 때만)" },
  ],
  vibe: [
    { key: "sensibility", label: "감각적인 인상" },
    { key: "style_consistency", label: "스타일의 일관성" },
    { key: "individuality", label: "개성과 세련된 느낌" },
  ],
};

/** rubric 평균 level → 0~100 결정론적 변환 */
export function rubricLevelToScore(meanLevel: number): number {
  if (!isNum(meanLevel)) return 0;
  return clamp(12 + 21 * clamp(meanLevel, 0, 4), 0, 100);
}

/**
 * 영역 rubric → 점수. 세부 기준 3개 중 2개 이상 평가 가능해야
 * 점수를 만든다. 부족하면 unavailable(null) — 0점으로 처리하지 않는다.
 */
export function rubricCategoryScore(
  category: RubricCategory,
  expectedKeys?: readonly string[],
): number | null {
  // confidence가 유효하지 않거나 0이면 근거 없는 점수를 만들지 않는다
  if (
    !category || !Array.isArray(category.subCriteria) ||
    !isNum(category.confidence) ||
    category.confidence <= 0 || category.confidence > 1
  ) {
    return null;
  }
  // 중복·미지 세부 기준은 한 번만/제외하고, level은 0..4 정수만 인정한다
  const seen = new Set<string>();
  const levels: RubricLevel[] = [];
  for (const sub of category.subCriteria) {
    if (!sub || typeof sub.key !== "string" || seen.has(sub.key)) continue;
    if (expectedKeys && !expectedKeys.includes(sub.key)) continue;
    seen.add(sub.key);
    if (
      sub.level != null && Number.isInteger(sub.level) &&
      sub.level >= 0 && sub.level <= 4
    ) {
      levels.push(sub.level);
    }
  }
  if (levels.length < 2) return null;
  const mean = levels.reduce<number>((sum, l) => sum + l, 0) / levels.length;
  const expected = expectedKeys?.length ?? Math.max(3, seen.size);
  const coverage = Math.min(1, levels.length / expected);
  // 결측 상한 (SCORE-01): 나쁜 세부 기준이 null이라는 이유로
  // 재정규화 점수가 만점 근처까지 오르지 못하게 한다.
  return Math.min(
    rubricLevelToScore(mean),
    rubricLevelToScore(4 * coverage),
  );
}

export interface EnhancedScoreResult {
  /** 다섯 영역 최종 카테고리 점수 (unavailable은 null) */
  categories: Record<NeujohCategoryKey, number | null>;
  /** Vision rubric에서 변환된 영역 점수 */
  visionCategories: Record<NeujohCategoryKey, number | null>;
  /** 완전한 Vision-enhanced 점수. 핵심 영역 누락 시 null */
  enhancedScore: number | null;
  /** F·C·V가 모두 확보됐는가 */
  complete: boolean;
  /** generalized mean 비교값 (Evaluation Harness용) */
  generalizedScore: number | null;
}

export function combineVisionScore(
  local: { harmony: number | null; skin: number | null },
  rubric: VisionRubric,
): EnhancedScoreResult {
  const visionCategories = {
    harmony: rubricCategoryScore(rubric.harmony, RUBRIC_SUB_CRITERIA.harmony.map((c) => c.key)),
    skin: rubricCategoryScore(rubric.skin, RUBRIC_SUB_CRITERIA.skin.map((c) => c.key)),
    hairFraming: rubricCategoryScore(rubric.hairFraming, RUBRIC_SUB_CRITERIA.hairFraming.map((c) => c.key)),
    colorStyling: rubricCategoryScore(rubric.colorStyling, RUBRIC_SUB_CRITERIA.colorStyling.map((c) => c.key)),
    vibe: rubricCategoryScore(rubric.vibe, RUBRIC_SUB_CRITERIA.vibe.map((c) => c.key)),
  } satisfies Record<NeujohCategoryKey, number | null>;

  const blend = (
    localScore: number | null,
    visionScore: number | null,
    localWeight: number,
  ): number | null => {
    const local = isNum(localScore) ? clamp(localScore, 0, 100) : null;
    const vision = isNum(visionScore) ? clamp(visionScore, 0, 100) : null;
    if (local != null && vision != null) {
      return localWeight * local + (1 - localWeight) * vision;
    }
    return local ?? vision;
  };

  const categories: Record<NeujohCategoryKey, number | null> = {
    harmony: blend(local.harmony, visionCategories.harmony, 0.7),
    skin: blend(local.skin, visionCategories.skin, 0.8),
    hairFraming: visionCategories.hairFraming,
    colorStyling: visionCategories.colorStyling,
    vibe: visionCategories.vibe,
  };
  const complete =
    isNum(categories.hairFraming) &&
    isNum(categories.colorStyling) &&
    isNum(categories.vibe) &&
    isNum(categories.harmony) &&
    isNum(categories.skin);
  return {
    categories,
    visionCategories,
    enhancedScore: complete ? computeNeujohScore(categories, "arithmetic") : null,
    complete,
    generalizedScore: complete
      ? computeNeujohScore(categories, "generalized")
      : null,
  };
}

/* ---------- 비동기 Vision 상태 머신 ----------
 * LOCAL_ANALYZING → LOCAL_READY → (동의 시) VISION_PENDING →
 * VISION_RUNNING → VISION_READY / VISION_FAILED
 * 동의하지 않으면 VISION_SKIPPED. measurementId가 다른 늦은 결과는
 * 적용하지 않는다. */
export type AnalysisPhase =
  | "LOCAL_ANALYZING"
  | "LOCAL_READY"
  | "VISION_PENDING"
  | "VISION_RUNNING"
  | "VISION_READY"
  | "VISION_PARTIAL"
  | "VISION_FAILED"
  | "VISION_SKIPPED"
  | "VISION_CANCELLED";

export interface VisionJobState {
  phase: AnalysisPhase;
  measurementId: string | null;
  /** 동일 measurementId 중복 요청 방지 */
  dispatchedIds: string[];
  attempts: number;
}

export const initialVisionJobState: VisionJobState = {
  phase: "LOCAL_ANALYZING",
  measurementId: null,
  dispatchedIds: [],
  attempts: 0,
};

export type VisionJobEvent =
  | { type: "local_started"; measurementId: string }
  | { type: "local_ready"; consent: boolean }
  | { type: "vision_dispatched"; measurementId: string }
  | { type: "vision_ready"; measurementId: string; complete: boolean }
  | { type: "vision_failed"; measurementId: string }
  | { type: "vision_retry"; measurementId: string; manual?: boolean }
  | { type: "vision_cancelled"; measurementId: string };

/** 최대 자동 재시도 포함 시도 횟수 (bounded retry) */
export const VISION_MAX_ATTEMPTS = 2;

export function visionJobReducer(
  state: VisionJobState,
  event: VisionJobEvent,
): VisionJobState {
  switch (event.type) {
    case "local_started":
      return {
        phase: "LOCAL_ANALYZING",
        measurementId: event.measurementId,
        dispatchedIds: state.dispatchedIds,
        attempts: 0,
      };
    case "local_ready":
      if (state.phase !== "LOCAL_ANALYZING") return state;
      return {
        ...state,
        phase: event.consent ? "VISION_PENDING" : "VISION_SKIPPED",
      };
    case "vision_dispatched": {
      if (event.measurementId !== state.measurementId) return state;
      if (state.dispatchedIds.includes(event.measurementId) && state.attempts > 0) {
        return state; // 중복 요청 방지
      }
      if (state.phase !== "VISION_PENDING" && state.phase !== "VISION_FAILED") {
        return state;
      }
      return {
        ...state,
        phase: "VISION_RUNNING",
        // 무한 누적 방지: 최근 dispatch만 보관한다
        dispatchedIds: [...state.dispatchedIds, event.measurementId].slice(-20),
        attempts: state.attempts + 1,
      };
    }
    case "vision_ready":
      // 이전 촬영의 늦은 결과는 새 촬영에 적용하지 않는다
      if (event.measurementId !== state.measurementId) return state;
      if (state.phase !== "VISION_RUNNING") return state;
      return { ...state, phase: event.complete ? "VISION_READY" : "VISION_PARTIAL" };
    case "vision_failed":
      if (event.measurementId !== state.measurementId) return state;
      if (state.phase !== "VISION_RUNNING") return state;
      return { ...state, phase: "VISION_FAILED" };
    case "vision_retry":
      if (event.measurementId !== state.measurementId) return state;
      if (state.phase !== "VISION_FAILED" && state.phase !== "VISION_PARTIAL") {
        return state;
      }
      // 자동 재시도는 상한을 지키되, 사용자가 직접 누른 재시도는 허용한다
      if (state.attempts >= VISION_MAX_ATTEMPTS && !event.manual) return state;
      return {
        ...state,
        attempts: event.manual ? 0 : state.attempts,
        phase: "VISION_PENDING",
        dispatchedIds: state.dispatchedIds.filter((id) => id !== event.measurementId),
      };
    case "vision_cancelled":
      if (event.measurementId !== state.measurementId) return state;
      if (
        state.phase === "VISION_READY" ||
        state.phase === "VISION_SKIPPED"
      ) {
        return state;
      }
      return { ...state, phase: "VISION_CANCELLED" };
    default:
      return state;
  }
}

/* ---------- 개인화 맥락(StylingContext) 프롬프트 반영 ----------
 * occasion/desiredVibe와 선호·제외 카테고리, 메이크업 선호, 가용
 * 시간만 prompt에 넣는다. 성별 선호는 점수 편향을 막기 위해 넣지
 * 않으며(추천 기본 카테고리 판단은 서버 랭킹이 담당), 이름·연락처
 * 같은 불필요한 개인정보는 어떤 경우에도 포함하지 않는다.
 * 사용자 입력 문자열은 줄바꿈·제어문자를 제거하고 길이를 제한해
 * prompt 구조를 깨지 못하게 한다. */
function sanitizePromptText(v: string | null | undefined, maxLen: number): string | null {
  if (typeof v !== "string") return null;
  const cleaned = v
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
  return cleaned.length ? cleaned : null;
}

function categoryLabels(categories: string[] | undefined): string | null {
  if (!Array.isArray(categories)) return null;
  const labels = categories
    .filter(isStylingCategoryKey)
    .map((c: StylingCategoryKey) => STYLING_CATEGORY_LABELS[c]);
  return labels.length ? [...new Set(labels)].join("·") : null;
}

/**
 * StylingContext를 Vision prompt 줄로 변환한다. 맥락이 없으면 빈
 * 배열. measurementId 연결과 응답 schema 검증은 액션/standalone이
 * 기존대로 담당한다.
 */
export function buildStylingContextPromptLines(
  context?: StylingContext | null,
  profile?: StylingProfile | null,
  legacy?: {
    occasion?: string | null;
    desiredStyle?: string | null;
    makeup?: boolean | null;
  },
): string[] {
  const resolved = resolveStylingContext(profile, context, legacy);
  const ctx = resolved.context;
  const lines: string[] = [];
  const occasion = sanitizePromptText(ctx.occasion, 40);
  const desiredVibe = sanitizePromptText(ctx.desiredVibe, 60);
  const preferredVibes = (ctx.preferredVibes ?? [])
    .map((v) => sanitizePromptText(v, 40))
    .filter((v): v is string => v != null)
    .slice(0, 5);
  const preferred = categoryLabels(ctx.preferredCategories);
  const excluded = categoryLabels(ctx.excludedCategories);
  if (occasion) lines.push(`외출 목적: ${occasion}`);
  if (desiredVibe) lines.push(`원하는 분위기: ${desiredVibe}`);
  if (preferredVibes.length) {
    lines.push(`선호하는 분위기: ${preferredVibes.join("·")}`);
  }
  if (preferred) lines.push(`선호 카테고리: ${preferred}`);
  if (excluded) {
    lines.push(`제외 카테고리: ${excluded} (이 영역은 추천하지 말 것)`);
  }
  if (ctx.makeupPreference === "none") {
    lines.push(
      "메이크업 선호: 관심 없음 (립·메이크업 추천을 만들지 말고 피부·헤어·그루밍·패션 대안을 쓸 것)",
    );
  } else if (ctx.makeupPreference === "minimal") {
    lines.push("메이크업 선호: 최소한만 (얇고 자연스러운 수정만 제안할 것)");
  } else if (ctx.makeupPreference === "regular") {
    lines.push("메이크업 선호: 즐기는 편 (립·메이크업 수정을 포함해도 됨)");
  }
  if (
    typeof ctx.availableTimeSeconds === "number" &&
    Number.isFinite(ctx.availableTimeSeconds) &&
    ctx.availableTimeSeconds >= 0
  ) {
    lines.push(
      `가용 시간: 약 ${Math.floor(ctx.availableTimeSeconds)}초 안에 끝낼 수 있는 수정을 우선할 것`,
    );
  }
  if (lines.length) {
    lines.push(
      "개인화 규칙: 명시 선호 > 상황·관찰 근거 > 기본값 순으로 반영하라. " +
        "제외 카테고리는 상위 추천에 넣지 말고, 확인되지 않은 특징이나 기준선 없는 평소 대비 변화를 만들지 마라. " +
        "단일 사진으로 퍼스널컬러를 확정하지 말고, 립 추천에는 HEX 스와치를 포함하라. " +
        "성별을 추정하거나 성별 표현을 점수 가감점 기준으로 쓰지 마라.",
    );
  }
  return lines;
}

/* ---------- Vision 실패 분류 (사용자 문구·재시도 가능 여부) ----------
 * 서버 오류 코드(VISION_*)를 기술 용어 없는 문구로 바꾸고, 재시도해도
 * 결과가 달라질 수 있는 실패만 retryable로 표시한다. 미설정/인증 실패는
 * 재시도 버튼을 노출하지 않는다. */
export type VisionFailureKind =
  | "unavailable"
  | "auth"
  | "rate_limited"
  | "timeout"
  | "forbidden"
  | "cancelled"
  | "failed";

export interface VisionFailure {
  kind: VisionFailureKind;
  retryable: boolean;
  userMessage: string;
}

export function classifyVisionFailure(message: string): VisionFailure {
  if (message.includes("VISION_UNAVAILABLE")) {
    return {
      kind: "unavailable",
      retryable: false,
      userMessage:
        "지금은 AI 맞춤 분석을 준비 중이에요. 기본 분석 점수와 로컬 조언은 그대로예요.",
    };
  }
  if (message.includes("VISION_AUTH_FAILED")) {
    return {
      kind: "auth",
      retryable: false,
      userMessage:
        "AI 맞춤 분석 연결에 문제가 있어요. 기본 분석 점수와 로컬 조언은 그대로예요.",
    };
  }
  if (message.includes("VISION_RATE_LIMITED") || message.includes("RATE_LIMITED")) {
    return {
      kind: "rate_limited",
      retryable: true,
      userMessage:
        "AI 맞춤 분석 요청이 잠시 몰렸어요. 조금 뒤에 다시 시도할 수 있어요. 기본 분석은 그대로예요.",
    };
  }
  if (message.includes("VISION_TIMEOUT")) {
    return {
      kind: "timeout",
      retryable: true,
      userMessage:
        "AI 맞춤 분석이 오래 걸려 중단했어요. 기본 분석 점수는 그대로예요.",
    };
  }
  if (message.includes("FORBIDDEN")) {
    return {
      kind: "forbidden",
      retryable: false,
      userMessage:
        "이 계정에서는 AI 맞춤 분석을 쓸 수 없어요. 기본 분석 점수는 그대로예요.",
    };
  }
  if (message.includes("VISION_CANCELLED")) {
    return {
      kind: "cancelled",
      retryable: false,
      userMessage: "AI 맞춤 분석을 중단했어요. 기본 분석 점수는 그대로예요.",
    };
  }
  return {
    kind: "failed",
    retryable: true,
    userMessage:
      "AI 맞춤 분석을 완료하지 못했어요. 기본 분석 점수와 로컬 조언은 그대로예요.",
  };
}
