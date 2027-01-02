/* Luna rubric
 * 점수: H(얼굴 조화) 25% · S(피부 표현) 15% ·
 *       T(헤어·메이크업·그루밍·착장 조화) 30% · V(분위기) 30%
 * 각 카테고리는 VLM이 0~10 rubric level + 관찰 근거로 평가하고
 * 서버가 0~100으로 변환한다 (level×10). 가중치·rubric은 초기
 * 실험값이며 객관적으로 검증된 외모 평가 공식이 아니다.
 * ================================================================ */
export const VLM_RUBRIC_VERSION = "vlm-rubric-1.1.0";
// 기존 대표 점수를 0~100 기준으로 사용한다. 가중치는 초기 실험 설정이다.
export const HYBRID_CONFIG = {
  version: "hybrid-1.0.0",
  weights: { rule: 0.3, vlm: 0.7 },
} as const;

export function ruleOnlyScore(ruleScore: number | null, configVersion: string,
  scoringVersion = HYBRID_CONFIG.version as string) {
  return {
    ruleScore, vlmScore: null, appliedWeights: { rule: 1, vlm: 0 },
    finalScore: ruleScore, scoringMode: "rule_only" as const,
    scoringVersion, configVersion,
    vlmModel: null, rubricVersion: null, promptVersion: null,
    vlmStatus: "not_requested" as const,
  };
}

export function representativeScore(ruleScore: number | null, configVersion: string,
  vlm?: { score: number | null; model: string; promptVersion?: string | null;
    status: "complete" | "partial" | "unassessable" }) {
  const base = ruleOnlyScore(ruleScore, configVersion + ":" + HYBRID_CONFIG.version);
  const vlmScore = vlm?.status === "complete" ? vlm.score : null;
  const hybrid = ruleScore != null && vlmScore != null && ruleScore >= 0 && ruleScore <= 100 &&
    vlmScore >= 0 && vlmScore <= 100;
  const appliedWeights = hybrid ? HYBRID_CONFIG.weights : base.appliedWeights;
  return {
    ...base, vlmScore, appliedWeights,
    finalScore: hybrid ? Math.round(ruleScore * appliedWeights.rule + vlmScore * appliedWeights.vlm) : ruleScore,
    scoringMode: hybrid ? "hybrid" as const : "rule_only" as const,
    vlmModel: vlm?.model ?? null,
    rubricVersion: vlm ? VLM_RUBRIC_VERSION : null,
    // 기록 생성 당시의 프롬프트 버전만 저장한다. 레거시 기록에 소급 지정하지 않는다.
    promptVersion: vlm?.promptVersion ?? null,
    vlmStatus: vlm?.status ?? "not_requested" as const,
  };
}

export type RepresentativeScore = ReturnType<typeof representativeScore>;

// 같은 모델이라도 대표 점수의 척도가 다른 기록은 집계·비교하지 않는다.
export function scoringIdentity(scoring?: RepresentativeScore): string {
  if (!scoring) return "legacy";
  return JSON.stringify([scoring.scoringMode, scoring.scoringVersion, scoring.configVersion,
    ...(scoring.scoringMode === "hybrid"
      ? [scoring.vlmModel, scoring.rubricVersion, scoring.promptVersion ?? null] : [])]);
}

export const LUNA_MODEL = "gpt-6-luna";

export type VlmCategoryKey = "harmony" | "skin" | "styling" | "vibe";

export const VLM_CATEGORY_WEIGHTS: Record<VlmCategoryKey, number> = {
  harmony: 0.25,
  skin: 0.15,
  styling: 0.3,
  vibe: 0.3,
};

export const VLM_CATEGORY_LABELS: Record<VlmCategoryKey, string> = {
  harmony: "얼굴 조화",
  skin: "피부 표현",
  styling: "헤어·메이크업·착장 조화",
  vibe: "전체 분위기",
};

export interface VisionEvaluation {
  assessable: boolean;
  /** 0~10 rubric level. 분석 불가 영역은 null (임의 채움 금지) */
  scores: Record<VlmCategoryKey, number | null>;
}

export interface VlmScoreResult {
  /** 카테고리별 0~100 변환 점수 */
  categoryScores: Record<VlmCategoryKey, number | null>;
  /** 4개 영역 모두 평가됐을 때만 완전한 느좋력 */
  score: number | null;
  complete: boolean;
  /**
   * 일부 영역만 평가된 경우의 참고값. 완전한 느좋력과 구분해
   * 표시해야 하며 기록의 대표 점수로 쓰지 않는다.
   */
  partialScore: number | null;
  assessedCategories: VlmCategoryKey[];
}

const CATEGORY_KEYS = Object.keys(VLM_CATEGORY_WEIGHTS) as VlmCategoryKey[];

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** 0~10 rubric level 검증. 범위 밖·비수치는 null(unavailable)로 떨어뜨린다. */
export function normalizeRubricLevel(v: unknown): number | null {
  if (!isFiniteNum(v)) return null;
  if (v < 0 || v > 10) return null;
  return Math.round(v * 10) / 10;
}

/** rubric level(0~10) → 0~100. level 5(보통 조화로움)=50점 기준 선형. */
export function rubricLevelTo100(level: number): number {
  return Math.max(0, Math.min(100, level * 10));
}

export function computeVlmScore(evaluation: Pick<VisionEvaluation, "assessable" | "scores">): VlmScoreResult {
  const categoryScores = Object.fromEntries(
    CATEGORY_KEYS.map((k) => {
      const level = normalizeRubricLevel(evaluation.scores[k]);
      return [k, level == null ? null : rubricLevelTo100(level)];
    }),
  ) as Record<VlmCategoryKey, number | null>;
  const assessedCategories = CATEGORY_KEYS.filter(
    (k) => categoryScores[k] != null,
  );
  const complete = evaluation.assessable && assessedCategories.length === 4;
  const weighted = (keys: VlmCategoryKey[]) => {
    const weightSum = keys.reduce((s, k) => s + VLM_CATEGORY_WEIGHTS[k], 0);
    if (weightSum <= 0) return null;
    const total = keys.reduce(
      (s, k) => s + VLM_CATEGORY_WEIGHTS[k] * (categoryScores[k] as number),
      0,
    );
    return Math.round((total / weightSum) * 10) / 10;
  };
  return {
    categoryScores,
    score: complete ? weighted(CATEGORY_KEYS) : null,
    complete,
    partialScore:
      !complete && assessedCategories.length > 0
        ? weighted(assessedCategories)
        : null,
    assessedCategories,
  };
}

/* ---------- 프롬프트 ---------- */

export const VLM_RUBRIC = [
  "평가 카테고리 (각 0~10 rubric level, 분석 불가면 null):",
  "- harmony: 얼굴 조화 (이목구비와 윤곽의 시각적 균형. 수학적 대칭·특정 얼굴형 선호 금지)",
  "- skin: 피부 표현 (붉은기·잡티·결·광택. 베이스·메이크업은 styling 근거이며 피부색 밝기 자체는 기준 아님)",
  "- styling: 헤어·메이크업·그루밍·착장의 조화 (보이는 범위만)",
  "- vibe: 전체 분위기와 스타일 완성도 (감각·일관성·개성)",
  "level 기준: 0~2 조화가 매우 제한적, 3~4 개선 여지 큼, 5~6 일반적으로 조화로움, 7~8 높은 조화, 9~10 매우 뛰어난 조화(희소해야 한다). 보통의 좋은 상태는 5~6이다.",
].join("\n");

export const VLM_RUBRIC_RULES = [
  "- 표정(무표정·미소·시크함), 피부색 밝기, 화장 여부, 특정 스타일 자체를 가산·감점하지 않는다.",
  "- 배경·고가 의류·필터·카메라 성능이 점수를 지배하지 않게 한다.",
].join("\n");


/* ---------- 비용 추정 ----------
 * 공식 가격표 기준 초기값 (2026-12-25 확인, 출처는 docs/VLM-ENGINE.md).
 * 실제 비용은 제공자 usage 응답으로 기록하며, 이 표는 상한 관리용
 * 추정에만 쓴다.  */
export interface ModelPrice {
  inputUsdPer1M: number;
  outputUsdPer1M: number;
}

export const KNOWN_MODEL_PRICES: Record<string, ModelPrice> = {
  // https://developers.openai.com/api/docs/models/gpt-6-luna (Standard)
  [LUNA_MODEL]: { inputUsdPer1M: 0.10, outputUsdPer1M: 0.50 },
};

export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens?: number | null;
  cacheWriteTokens?: number | null;
}

export function estimateCostUsd(
  model: string,
  usage: TokenUsage,
  priceOverride?: ModelPrice | null,
): number | null {
  const price = priceOverride ?? KNOWN_MODEL_PRICES[model];
  if (!price) return null;
  if (usage.inputTokens == null || usage.outputTokens == null) return null;
  const cached = model === LUNA_MODEL ? usage.cachedTokens ?? 0 : 0;
  const writes = model === LUNA_MODEL ? usage.cacheWriteTokens ?? 0 : 0;
  if (cached + writes > usage.inputTokens) return null;
  const input = (usage.inputTokens - cached - writes + cached * 0.1 + writes * 1.25) * price.inputUsdPer1M;
  // completion_tokens에 추론 토큰이 이미 포함된다.
  return (input + usage.outputTokens * price.outputUsdPer1M) / 1_000_000;
}
