// Actions for 외모체크 (neujoh-4.0.0 V3).
//
// 원자성: saveCheck의 checks upsert + anchor 형성 + baseline revision
// 증가는 baseline revision guard가 걸린 단일 db.batch로 실행된다.
// guard가 맞지 않으면 어떤 문장도 적용되지 않고 충돌 오류를 반환한다.
// Idempotency: measurementId + payload hash. 같은 key·같은 payload는
// 기존 기록을 반환하고, 같은 key·다른 payload는 충돌 오류다.
//
// 얼굴 분석은 클라이언트에서 수행되고 원본 사진·전체 랜드마크는 서버에
// 오지 않는다. 서버는 제출된 파생 feature를 검증하고, 공유 스코어링
// 모듈로 기준선·점수를 재계산한 canonical result만 저장한다.
// 재계산은 수학적 정합성 검증이며 feature 자체의 진위를 보장하지 않는다.
//
// 실험 데이터(experiment_*)는 checks·기준선과 완전히 분리된다. 실험
// 저장 경로는 checks/anchor/baseline revision을 건드리지 않고, 기준선
// 계산 경로는 실험 테이블을 읽지 않는다.
//
// 접근 제어: 모든 액션은 verified owner(ctx.viewer.isOwner)만 허용하는
// fail-closed다 (개인 얼굴 파생 데이터). 쓰기 액션은 viewer 없는 호출과
// non-owner를 FORBIDDEN으로 거부하고, 초기 로드 읽기(listChecks·
// getPreferenceModel)는 데이터 없이 forbidden 상태만 반환한다. 플랫폼
// DB 격리의 실측 검증 전까지 공개 배포는 BLOCKED다.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gte, lt, lte, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
  ALGORITHM_VERSION,
  CALIBRATION_VERSION,
  CONFIG,
  CONFIG_VERSION,
  FEATURE_DEFS,
  FEATURE_KEYS,
  FEATURE_SCHEMA_VERSION,
  MODEL_VERSION,
  SUPPORTED_ALGORITHM_VERSIONS,
  VISUAL_RANGES,
  addDays,
  buildFaceScoreResult,
  computeLocalCategories,
  configHash,
  extractBaseline,
  isNum,
  isValidDateKey,
  isValidFeatureValue,
  normalizeFeatureValues,
  resolveScoringParams,
  trainPreferenceModel,
  type BaselineSnapshot,
  type HistoryRow,
  type MeasuredFeature,
  type NeujohCategoryKey,
  type PreferencePair,
  type ScoringParams,
  type VisualKey,
} from "./shared/scoring";
import {
  RUBRIC_SUB_CRITERIA,
  RUBRIC_VERSION,
  VISION_MODEL_VERSION,
  VISION_PROMPT_VERSION,
  buildStylingContextPromptLines,
  combineVisionScore,
  type VisionRubric,
} from "./shared/vision";
import {
  VLM_ALGORITHM_VERSION,
  VLM_PROMPT_VERSION,
  VLM_RUBRIC_VERSION,
  buildVlmPrompt,
  computeVlmScore, representativeScore, ruleOnlyScore, scoringIdentity,
  normalizeVisionEvaluation,
} from "./shared/vlmEngine";
import {
  CAPTURE_CONFIG_VERSION,
  baselineEligibleFeatures,
  evaluateCaptureGate,
  type CaptureConditions,
} from "./shared/capture";
import {
  ADVISOR_VERSION,
  STYLING_CATEGORY_KEYS,
  applyRecommendationFeedback,
  normalizeStylingProfile,
  personalizeRecommendations,
  resolveStylingContext,
  type StylingContext,
  type StylingProfile,
} from "./shared/advisor";
import {
  EXPERIMENT_TYPES,
  analyzeExperiments,
  measurementsToCsv,
  type ExperimentMeasurement,
  type ExperimentPair,
  type ExperimentType,
} from "./shared/evaluation";
import {
  ENCODER_DIM as LEARNED_ENCODER_DIM,
  ENCODER_ID as LEARNED_ENCODER_ID,
  FEATURE_SCHEMA_VERSION as LEARNED_FEATURE_SCHEMA_VERSION,
  LEARNED_ENGINE_VERSION,
  LOCAL_FEATURE_KEYS as LEARNED_LOCAL_FEATURE_KEYS,
  PREPROCESSING_VERSION as LEARNED_PREPROCESSING_VERSION,
  buildFusionVector,
  buildPrototype,
  computeNormalization as computeLearnedNormalization,
  fitSigmoidCalibration,
  headRawScore,
  pairwiseAccuracy as learnedPairwiseAccuracy,
  prototypeRawScore,
  parseModelArtifact,
  evaluateModelArtifactActivation,
  scoreWithArtifact,
  sealArtifact,
  suggestPairs as suggestLearnedPairs,
  trainLinearHead,
  trainMlpHead,
  verifyArtifact,
  type MeasuredFeature as MeasuredFeatureLike,
  type ModelArtifact as LearnedModelArtifact,
} from "./shared/learnedEngine";
import {
  LONGTERM_PROMPT_VERSION,
  buildLongTermPrompt,
  longTermCacheKeyMaterial,
  longTermQuestion,
  validateLongTermResult,
  validatePhotoDate,
  type LongTermQuestionId,
} from "./shared/longTerm";
import {
  adviceMetricContextHash, buildContentPrompt, challengeComparable, contentAnalysisSchema,
  contentCacheKeyMaterial, monthlyWrapped, validateContentAnalysis, validateContentSemantics,
  adviceContext, rankFixes, ruleFixes, deriveTopFixesStatus, contentResultSchema,
  lunaContentSchema, LUNA_CONTENT_VERSION, rankingSchema, visionUsageSchema, type ContentResult, type VisionUsage,
} from "./shared/viral";
import { AnalysisError } from "./shared/analysisContract";
import { buildEvaluation, SNAPSHOT_VERSION, VNEXT_VERSION, type EvaluationSnapshot, type VNextPrediction } from "./shared/scoringVNext";
import { CONSENT_VERSIONS } from "./shared/encoderContract";


// ---- 학습형 엔진 헬퍼 ----
function safeJsonArray(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function safeJsonNumberArray(raw: string | null): number[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) && v.every((x) => typeof x === "number" && Number.isFinite(x))
      ? (v as number[])
      : null;
  } catch {
    return null;
  }
}
function safeJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v != null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
function safeParseArtifact(raw: string): LearnedModelArtifact | null {
  return parseModelArtifact(raw);
}
async function activeLearnedArtifact(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
): Promise<LearnedModelArtifact | null> {
  const [row] = await db
    .select()
    .from(schema.learnedModels)
    .where(eq(schema.learnedModels.active, 1));
  if (!row) return null;
  const artifact = safeParseArtifact(row.artifact);
  return artifact && verifyArtifact(artifact) ? artifact : null;
}
function learnedManifest(
  modelVersion: string,
  headArchitecture: "prototype" | "linear" | "mlp",
  embeddingOnly: boolean,
  accuracy: number | null,
): LearnedModelArtifact["manifest"] {
  return {
    modelVersion,
    encoderId: LEARNED_ENCODER_ID,
    encoderRevision: "unverified-local",
    encoderChecksum: "unverified-local",
    featureSchemaVersion: LEARNED_FEATURE_SCHEMA_VERSION,
    preprocessingVersion: LEARNED_PREPROCESSING_VERSION,
    headArchitecture,
    embeddingOnly,
    datasetVersion: `training-samples-${new Date().toISOString().slice(0, 10)}`,
    calibrationVersion: "calibration-fit-1.0.0",
    trainConfig: null,
    evaluation: { pairwiseAccuracyTrain: accuracy },
    createdAt: new Date().toISOString(),
    // 실제 학습 데이터 품질 검증 전에는 활성화 준비 상태로 표시하지 않는다.
    status: "MODEL_TRAINED",
  };
}

const categoryScores = z.object({
  puffiness: z.number().min(0).max(100).nullable(),
  skin: z.number().min(0).max(100).nullable(),
  fatigue: z.number().min(0).max(100).nullable(),
});
const contributionsSchema = z.object({
  puffiness: z.number().min(0).max(1),
  skin: z.number().min(0).max(1),
  fatigue: z.number().min(0).max(1),
});
const qualitySummarySchema = z.object({
  captureQuality: z.number(),
  poseQuality: z.number(),
  lightingQuality: z.number(),
  featureCoverage: z.number(),
  effectiveCoverage: z.number(),
  overallQuality: z.number(),
  baselineReliability: z.number(),
});
const componentsSchema = z
  .object({
    geometry: z.number().nullable(),
    appearance: z.number().nullable(),
    condition: z.number().nullable(),
  })
  .nullable();
const weightsSchema = z
  .object({
    geometry: z.number(),
    appearance: z.number(),
    condition: z.number(),
  })
  .nullable();

const checkRecord = z.object({
  evaluation: z.custom<EvaluationSnapshot>(value => (value as EvaluationSnapshot | null)?.version === SNAPSHOT_VERSION).nullable(),
  id: z.number(),
  dateKey: z.string(),
  slot: z.enum(["morning", "evening"]),
  status: z.enum(["valid", "provisional"]),
  score: z.number(),
  visualScore: z.number(),
  conditionScore: z.number().nullable(),
  confidence: z.number(),
  categories: categoryScores,
  contributions: contributionsSchema.nullable(),
  baselineDays: z.number(),
  highlights: z.array(z.string()),
  improvementPoints: z.array(z.string()),
  visualIndicators: z.record(z.string(), z.number().nullable()),
  features: z.record(z.string(), z.number()),
  qualityOk: z.boolean(),
  algorithmVersion: z.string(),
  featureSchemaVersion: z.string(),
  calibrationVersion: z.string(),
  capturedAt: z.number().nullable(),
  timezone: z.string().nullable(),
  revision: z.number(),
  corrupt: z.boolean(),
  alpha: z.number().nullable(),
  components: componentsSchema,
  weights: weightsSchema,
  legacyScore: z.number().nullable(),
  measurementId: z.string().nullable(),
  modelVersion: z.string().nullable(),
  configVersion: z.string().nullable(),
  qualitySummary: qualitySummarySchema.nullable(),
  /** V3: basic(로컬 H·S) / enhanced(Vision 포함) / legacy(구 알고리즘 기록) /
   * learned(검증된 학습형 canonical 점수가 대표 점수) */
  scoreKind: z.enum(["basic", "enhanced", "legacy", "learned"]),
  localScore: z.number().nullable(),
  enhancedScore: z.number().nullable(),
  categoryScores: z
    .object({
      harmony: z.number().nullable(),
      skin: z.number().nullable(),
      hairFraming: z.number().nullable(),
      colorStyling: z.number().nullable(),
      vibe: z.number().nullable(),
    })
    .nullable(),
  skinSubScores: z
    .object({
      uniformity: z.number().nullable(),
      redness: z.number().nullable(),
      blemish: z.number().nullable(),
      texture: z.number().nullable(),
      shine: z.number().nullable(),
      coverage: z.number(),
    })
    .nullable(),
  visionStatus: z.enum([
    "skipped", "pending", "running", "ready", "partial", "failed", "cancelled", "none",
  ]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
type CheckRecordOut = z.infer<typeof checkRecord>;
/** 촬영 조건 파생값 (사진·랜드마크 아님). snapshot provenance와
 * 촬영 조건 검증 분석용이며 점수 재계산 입력은 아니다. */
const captureConditionsSchema = z
  .object({
    faceCount: z.number().int().min(0).max(10),
    rollDeg: z.number().finite().min(-180).max(180),
    yawDeg: z.number().finite().min(-180).max(180),
    pitchDeg: z.number().finite().min(-180).max(180),
    faceWidthRatio: z.number().finite().min(0).max(2),
    faceWidthPx: z.number().finite().min(0).max(10000),
    clipped: z.boolean(),
    meanFaceL: z.number().finite().min(0).max(100),
    overFrac: z.number().finite().min(0).max(1),
    shadowDiff: z.number().finite().min(0).max(100),
    blurRatio: z.number().finite().min(0).max(2),
    occlusion: z.number().finite().min(0).max(1),
    earMean: z.number().finite().min(0).max(1),
    mouthOpen: z.number().finite().min(0).max(2),
    hasColorRoi: z.boolean(),
    inputSource: z.enum(["camera", "photo"]).optional(),
    landmarkStability: z.number().finite().min(0).max(1).optional(),
    clipRatio: z.number().finite().min(0).max(1).optional(),
  })
  .strict();
type CheckRow = typeof schema.checks.$inferSelect;

const settingsShape = z
  .object({
    alarmEnabled: z.boolean(),
    alarmSlot: z.enum(["morning", "day", "night"]),
  })
  .strict();
/** 개인화 카테고리 키 (프론트 계약) */
const stylingCategorySchema = z.enum(STYLING_CATEGORY_KEYS);
const categoryFeedbackSchema = z
  .record(z.string().max(20), z.number().finite().min(-1).max(1))
  .refine(
    (v) =>
      Object.keys(v).every((k) =>
        (STYLING_CATEGORY_KEYS as readonly string[]).includes(k),
      ),
    { message: "categoryFeedback 키는 스타일링 카테고리여야 해요." },
  );
/** 카테고리 키 배열. 계약 타입이 string[]이라 zod 타입도 string[]로
 * 두되, 값은 카테고리 키만 허용한다. */
const categoryListSchema = z
  .array(z.string().max(20))
  .max(7)
  .refine(
    (v) =>
      v.every((k) =>
        (STYLING_CATEGORY_KEYS as readonly string[]).includes(k),
      ),
    { message: "카테고리는 hair·skin·brow·makeup·lip·grooming·fashion 중 하나여야 해요." },
  );
/** 개인화 프로필 (프론트 계약 StylingProfile과 동일 형태) */
const stylingProfileSchema = z
  .object({
    genderPreference: z.enum(["male", "female", "custom", "unspecified"]),
    preferredVibes: z.array(z.string().trim().min(1).max(40)).max(10),
    preferredCategories: categoryListSchema,
    excludedCategories: categoryListSchema,
    makeupPreference: z.enum(["none", "minimal", "regular", "unspecified"]),
    availableTimeSeconds: z
      .number()
      .int()
      .min(0)
      .max(7200)
      .nullable()
      .optional(),
    onboardingDone: z.boolean().optional(),
    categoryFeedback: categoryFeedbackSchema.optional(),
  })
  .strict();
/** 저장 입력: 성별 필수 남성/여성만. 구 custom/unspecified는 응답
 * (읽기)에서만 유지되고 다음 체크 전 1회 재선택을 거친다. */
const stylingProfileInputSchema = stylingProfileSchema.extend({
  genderPreference: z.enum(["male", "female"]),
});
/** Vision 요청에 선택적으로 실리는 개인화 맥락. 프로필 필드를 포함할
 * 수 있으며, 알 수 없는 필드는 버린다 (불필요 개인정보 전달 방지). */
const stylingContextSchema = z.object({
  occasion: z.string().max(40).nullable().optional(),
  desiredVibe: z.string().max(60).nullable().optional(),
  genderPreference: z
    .enum(["male", "female", "custom", "unspecified"])
    .optional(),
  preferredVibes: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  preferredCategories: categoryListSchema.optional(),
  excludedCategories: categoryListSchema.optional(),
  makeupPreference: z
    .enum(["none", "minimal", "regular", "unspecified"])
    .optional(),
  availableTimeSeconds: z
    .number()
    .int()
    .min(0)
    .max(7200)
    .nullable()
    .optional(),
  onboardingDone: z.boolean().optional(),
  categoryFeedback: categoryFeedbackSchema.optional(),
});
type StylingContextInput = z.infer<typeof stylingContextSchema>;

const adviceRecommendationSchema = z.object({
  category: z.enum([...STYLING_CATEGORY_KEYS, "outfit"]),
  title: z.string().max(120),
  targetRegion: z.string().max(60),
  reason: z.string().max(500),
  instructions: z.array(z.string().max(300)).min(1).max(5),
  expectedVisualEffect: z.string().max(400),
  estimatedTimeSeconds: z.number().min(5).max(1800).nullable(),
  confidence: z.number().min(0).max(1),
  priority: z.number().min(0).max(1),
  colorSwatches: z
    .array(
      z.object({
        name: z.string().max(40),
        hex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      }),
    )
    .max(4)
    .optional(),
  observation: z.string().max(500).optional(),
  recommendation: z.string().max(500).optional(),
  personalizationReason: z.string().max(500).optional(),
  evidenceConfidence: z.number().min(0).max(1).optional(),
});
/** 개인화 추천: 기존 추천 확장 + 관찰/수정/개인화 이유/근거 신뢰도 필수 */
const personalizedRecommendationSchema = adviceRecommendationSchema.extend({
  category: stylingCategorySchema,
  observation: z.string().max(500),
  recommendation: z.string().max(500),
  personalizationReason: z.string().max(500),
  evidenceConfidence: z.number().min(0).max(1),
});
/** 스타일링 어드바이저 구조화 출력 (shared/advisor.ts AppearanceAdvice와 동일 계약) */
const appearanceAdviceSchema = z.object({
  summary: z.string().max(500),
  context: z.object({
    makeupDetected: z.boolean().nullable(),
    hairVisible: z.boolean(),
    outfitVisible: z.boolean(),
    referenceAvailable: z.boolean(),
  }),
  observations: z
    .array(
      z.object({
        region: z.string().max(40),
        observation: z.string().max(400),
        baselineDifference: z.string().max(400).nullable(),
        visualEffect: z.string().max(400),
        evidence: z.array(z.string().max(200)).max(5),
        confidence: z.number().min(0).max(1),
      }),
    )
    .max(12),
  recommendations: z.array(adviceRecommendationSchema).max(8),
  personalizedRecommendations: z
    .array(personalizedRecommendationSchema)
    .max(8)
    .optional(),
  limitations: z.array(z.string().max(300)).max(6),
});
type AppearanceAdviceOut = z.infer<typeof appearanceAdviceSchema>;
const anchorInfo = z
  .object({
    days: z.number(),
    windowStart: z.string(),
    windowEnd: z.string(),
  })
  .nullable();

function isOwner(ctx: Ctx): boolean {
  const viewer = ctx.viewer;
  return viewer !== undefined && viewer !== null && viewer.isOwner === true;
}

function requireOwner(ctx: Ctx): void {
  // Fail closed: verified owner만 허용한다. SDK 계약상 소유자 페이지
  // 호출과 소유자의 Muse(delegate)는 isOwner=true인 viewer를 받고,
  // viewer 없는 호출(Space가 시작한 task, helper 작업)과 non-owner
  // viewer는 거부한다. 클라이언트가 보내는 owner 여부나 user ID는
  // 권한 근거로 사용하지 않는다. 감사·helper 환경처럼 owner viewer가
  // 없는 호출은 FORBIDDEN이 정상이며, 플랫폼 격리의 실측 검증 전까지
  // 공개 배포는 BLOCKED다 (docs/BACKEND-INTEGRITY.md).
  if (!isOwner(ctx)) {
    throw new Error("FORBIDDEN: 이 기록은 소유자만 접근할 수 있어요.");
  }
}
function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

/* ---------- 개인화 스타일링 프로필 저장 ----------
 * settings 단일 행(id=1)의 styling_profile JSON 컬럼에 보관한다.
 * 사용자 격리는 기존 구조(사용자별 DB 파일 + owner fail-closed)를
 * 그대로 따른다. 미설정은 null이며, 삭제는 이 컬럼만 비워 알림
 * 설정을 보존한다. */
async function loadStylingProfile(ctx: Ctx): Promise<StylingProfile | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.id, 1));
  if (!row?.stylingProfile) return null;
  const parsed = parseJsonField<unknown>(row.stylingProfile, null);
  if (!parsed.ok) {
    console.error(JSON.stringify({ event: "corrupt_styling_profile" }));
    return null;
  }
  return normalizeStylingProfile(parsed.value);
}

async function saveStylingProfile(
  ctx: Ctx,
  profile: StylingProfile | null,
): Promise<StylingProfile | null> {
  const db = ctx.db<typeof schema>();
  const normalized = profile ? normalizeStylingProfile(profile) : null;
  await db
    .insert(schema.settings)
    .values({
      id: 1,
      alarmEnabled: false,
      alarmSlot: "morning",
      stylingProfile: normalized ? JSON.stringify(normalized) : null,
    })
    .onConflictDoUpdate({
      target: schema.settings.id,
      set: { stylingProfile: normalized ? JSON.stringify(normalized) : null },
    });
  ctx.invalidateQueries();
  return normalized;
}

/**
 * Vision/저장 조언에 개인화 랭킹을 적용한다. 제외 영역과 메이크업
 * 비선호 카테고리를 제거하고 priority를 개인화 공식으로 다시
 * 계산한다. 점수(rubric·enhanced)는 건드리지 않으므로 소급 점수
 * 변경이 없다.
 */
function personalizeAdvice(
  advice: AppearanceAdviceOut,
  profile: StylingProfile | null,
  context: StylingContext | null | undefined,
  legacy?: {
    occasion?: string | null;
    desiredStyle?: string | null;
    makeup?: boolean | null;
  },
): AppearanceAdviceOut {
  const resolved = resolveStylingContext(profile, context, legacy);
  const personalized = personalizeRecommendations(
    advice.recommendations,
    resolved.profile,
    resolved.context,
    advice.observations,
  );
  return {
    ...advice,
    recommendations: personalized,
    personalizedRecommendations: personalized,
  };
}

// 동일한 소유자·평가·설정으로 요청한 심화 분석은 진행 중인 결과를 공유한다.
const contentFailureSchema = z.object({
  stage: z.enum(["inference", "semantic_validation", "final_validation"]),
  code: z.string(), providerStatus: z.number().nullable(),
  issues: z.array(z.object({ code: z.string(), path: z.string() })),
});
type ContentAttempt = {
  result: ContentResult | null;
  cached: boolean;
  usage?: VisionUsage;
  failure?: z.infer<typeof contentFailureSchema>;
};
const analysisResponseSchema = z.object({
  analysis: contentAnalysisSchema.nullable(),
  evaluation: checkRecord.shape.evaluation,
  revision: z.number().int().nullable(),
  ranking: rankingSchema.nullable(),
  cached: z.boolean(),
  usage: visionUsageSchema.nullable(),
  failure: contentFailureSchema.nullable(),
  experimental: contentResultSchema.shape.experimental.unwrap().extend({
    score: z.number().nullable(),
    partialScore: z.number().nullable(),
    categoryScores: z.object({
      harmony: z.number().nullable(), skin: z.number().nullable(),
      styling: z.number().nullable(), vibe: z.number().nullable(),
    }),
  }).nullable(),
});
const contentFlights = new Map<string, Promise<z.infer<typeof analysisResponseSchema>>>();

function comparisonModel(row: CheckRow): string | null {
  const scoring = parseRow(row).record.evaluation?.scoring;
  return scoring ? JSON.stringify([row.modelVersion, scoringIdentity(scoring)]) : row.modelVersion;
}

async function savedContent(ctx: Ctx, evaluation: EvaluationSnapshot): Promise<ContentResult | null> {
  const db = ctx.db<typeof schema>();
  const prefix = evaluation.measurementId + ":";
  if (evaluation.analysisKey && !evaluation.analysisKey.startsWith(prefix)) return null;
  const [hit] = await db.select().from(schema.contentAnalyses).where(evaluation.analysisKey
    ? eq(schema.contentAnalyses.cacheKey, evaluation.analysisKey)
    : sql`substr(cache_key, 1, ${prefix.length}) = ${prefix}`)
    .orderBy(desc(schema.contentAnalyses.createdAt)).limit(1);
  if (!hit) return null;
  const raw = parseJsonField(hit.result, null).value;
  const parsed = contentResultSchema.safeParse(raw);
  const analysis = validateContentAnalysis(parsed.success ? parsed.data.analysis : raw, adviceContext(evaluation));
  if (!analysis) return null;
  return parsed.success ? { ...parsed.data, analysis } : { analysis };
}

// 미저장 사진과 수정 후 재촬영은 원본 없이 서버 평가만 일시적으로 유지한다.
const previews = new Map<string, {
  id: string; evaluation: EvaluationSnapshot; payloadHash: string; analyses: Map<string, ContentResult>;
  settled?: { evaluation: EvaluationSnapshot; result: ContentResult };
}>();
function previewKey(ctx: Ctx, measurementId: string) {
  return JSON.stringify([ctx.viewer?.museId, measurementId]);
}
function rememberPreview(key: string, evaluation: EvaluationSnapshot, payloadHash: string,
  settled?: { evaluation: EvaluationSnapshot; result: ContentResult }, expiresAt = Date.now() + 15 * 60_000) {
  const entry = { id: crypto.randomUUID(), evaluation, payloadHash,
    analyses: new Map<string, ContentResult>(), settled };
  if (!previews.has(key) && previews.size >= 512) previews.delete(previews.keys().next().value!);
  previews.set(key, entry);
  setTimeout(() => {
    if (previews.get(key) === entry) previews.delete(key);
  }, Math.max(0, expiresAt - Date.now()));
  return entry;
}
function clearPreviews(ctx: Ctx) {
  if (ctx.viewer?.museId) ctx.contentSnapshots?.invalidate(ctx.viewer.museId);
  for (const key of previews.keys()) {
    if (JSON.parse(key)[0] === ctx.viewer?.museId) previews.delete(key);
  }
}
/**
 * Vision 동시 중복 호출 claim (SEC-05). 같은 measurementId의 분석이
 * 진행 중이면 두 번째 호출은 제공자를 다시 부르지 않고 거부한다.
 * 저장된 기록이 있으면 DB 상태(pending->running revision guard)가
 * 1차 claim이고, 이 맵은 기록 없는 세션까지 덮는 프로세스 내 claim이다.
 */
const visionInFlight = new Map<string, { startedAt: number; cancelled: boolean }>();
const VISION_CLAIM_STALE_MS = 180_000;

interface ParsedRow {
  record: CheckRecordOut;
  history: HistoryRow;
  overallQuality: number;
}

function parseJsonField<T>(raw: string | null, fallback: T): { value: T; ok: boolean } {
  if (raw == null) return { value: fallback, ok: true };
  try {
    return { value: JSON.parse(raw) as T, ok: true };
  } catch {
    return { value: fallback, ok: false };
  }
}

function parseRow(row: CheckRow): ParsedRow {
  const cats = parseJsonField<Record<string, number | null>>(row.categories, {});
  const contrib = parseJsonField<Record<string, number> | null>(row.contributions, null);
  const highlights = parseJsonField<string[]>(row.highlights, []);
  const improvements = parseJsonField<string[]>(row.improvementPoints, []);
  const visualInd = parseJsonField<Record<string, number | null>>(row.visualIndicators, {});
  const feats = parseJsonField<Record<string, unknown>>(row.features, {});
  const snapshot = parseJsonField<Record<string, unknown> | null>(row.snapshot, null);
  const corrupt =
    !cats.ok || !contrib.ok || !highlights.ok || !improvements.ok ||
    !visualInd.ok || !feats.ok || !snapshot.ok ||
    typeof feats.value !== "object" || feats.value === null || Array.isArray(feats.value);
  if (corrupt) {
    // 손상 기록은 조용히 정상화하지 않는다: 기준선 제외 + 구조화 로그
    console.error(
      JSON.stringify({ event: "corrupt_check_row", id: row.id, dateKey: row.dateKey }),
    );
  }
  const featureValues = normalizeFeatureValues(
    corrupt ? {} : (feats.value as Record<string, unknown>),
  );
  const featuresOut: Record<string, number> = {};
  for (const [k, v] of Object.entries(featureValues)) {
    if (isNum(v)) featuresOut[k] = v;
  }
  const snap = snapshot.value;
  const qs =
    snap && typeof snap === "object" && snap.qualitySummary &&
    typeof snap.qualitySummary === "object"
      ? (snap.qualitySummary as Record<string, unknown>)
      : null;
  const qualitySummary =
    qs &&
    ["captureQuality", "poseQuality", "lightingQuality", "featureCoverage",
     "overallQuality", "baselineReliability"].every((k) => isNum(qs[k]))
      ? {
          captureQuality: qs.captureQuality as number,
          poseQuality: qs.poseQuality as number,
          lightingQuality: qs.lightingQuality as number,
          featureCoverage: qs.featureCoverage as number,
          effectiveCoverage: isNum(qs.effectiveCoverage)
            ? qs.effectiveCoverage
            : (qs.featureCoverage as number),
          overallQuality: qs.overallQuality as number,
          baselineReliability: qs.baselineReliability as number,
        }
      : null;
  const scoringSnap =
    snap && typeof snap.scoringSnapshot === "object" && snap.scoringSnapshot
      ? (snap.scoringSnapshot as Record<string, unknown>)
      : null;
  const numOrNull = (v: unknown) => (isNum(v) ? v : null);
  const components = scoringSnap
    ? {
        geometry: numOrNull(scoringSnap.geometry),
        appearance: numOrNull(scoringSnap.appearance),
        condition: numOrNull(scoringSnap.condition),
      }
    : null;
  const weightsRaw =
    scoringSnap && typeof scoringSnap.weights === "object" && scoringSnap.weights
      ? (scoringSnap.weights as Record<string, unknown>)
      : null;
  const weights =
    weightsRaw &&
    ["geometry", "appearance", "condition"].every((k) => isNum(weightsRaw[k]))
      ? {
          geometry: weightsRaw.geometry as number,
          appearance: weightsRaw.appearance as number,
          condition: weightsRaw.condition as number,
        }
      : null;
  const reliabilityRaw =
    snap && typeof snap.featureReliability === "object" && snap.featureReliability
      ? (snap.featureReliability as Record<string, unknown>)
      : {};
  const featureReliability: Record<string, number> = {};
  for (const [k, v] of Object.entries(reliabilityRaw)) {
    if (FEATURE_DEFS[k] && isNum(v)) featureReliability[k] = v;
  }
  const v3 =
    snap && typeof snap.v3 === "object" && snap.v3
      ? (snap.v3 as Record<string, unknown>)
      : null;
  const numField = (obj: Record<string, unknown> | null, k: string) =>
    obj && isNum(obj[k]) ? (obj[k] as number) : null;
  const catScoresRaw =
    v3 && typeof v3.categoryScores === "object" && v3.categoryScores
      ? (v3.categoryScores as Record<string, unknown>)
      : null;
  const skinSubRaw =
    v3 && typeof v3.skinSubScores === "object" && v3.skinSubScores
      ? (v3.skinSubScores as Record<string, unknown>)
      : null;
  const visionStatusRaw = v3 && typeof v3.visionAnalysisStatus === "string"
    ? v3.visionAnalysisStatus
    : "none";
  const cat = (k: string) => {
    const v = cats.value?.[k];
    return isNum(v) && v >= 0 && v <= 100 ? v : null;
  };
  const record: CheckRecordOut = {
    id: row.id,
    dateKey: row.dateKey,
    slot: row.slot,
    status: row.status,
    score: row.score,
    visualScore: row.visualScore,
    conditionScore: row.conditionScore,
    confidence: row.confidence,
    categories: { puffiness: cat("puffiness"), skin: cat("skin"), fatigue: cat("fatigue") },
    contributions:
      contrib.value &&
      ["puffiness", "skin", "fatigue"].every((k) => isNum(contrib.value?.[k]))
        ? {
            puffiness: contrib.value.puffiness ?? 0,
            skin: contrib.value.skin ?? 0,
            fatigue: contrib.value.fatigue ?? 0,
          }
        : null,
    baselineDays: row.baselineDays,
    highlights: Array.isArray(highlights.value)
      ? highlights.value.filter((s): s is string => typeof s === "string").slice(0, 6)
      : [],
    improvementPoints: Array.isArray(improvements.value)
      ? improvements.value.filter((s): s is string => typeof s === "string").slice(0, 6)
      : [],
    visualIndicators:
      visualInd.value && typeof visualInd.value === "object" ? visualInd.value : {},
    features: featuresOut,
    qualityOk: row.qualityOk,
    algorithmVersion: row.algorithmVersion,
    featureSchemaVersion: row.featureSchemaVersion,
    calibrationVersion: row.calibrationVersion,
    capturedAt: row.capturedAt,
    timezone: row.timezone,
    revision: row.revision,
    corrupt,
    alpha: snap && isNum(snap.alpha) ? snap.alpha : null,
    components,
    weights,
    legacyScore: scoringSnap ? numOrNull(scoringSnap.legacyScore) : null,
    evaluation: (snap?.evaluation as EvaluationSnapshot | undefined)?.version === SNAPSHOT_VERSION
      ? snap!.evaluation as EvaluationSnapshot : null,
    measurementId: row.measurementId,
    modelVersion: row.modelVersion,
    configVersion: row.configVersion,
    qualitySummary,
    scoreKind: !v3
      ? "legacy"
      : v3.scoreKind === "enhanced"
        ? "enhanced"
        : v3.scoreKind === "learned"
          ? "learned"
          : v3.scoreKind === "legacy"
            ? "legacy"
            : "basic",
    localScore: numField(v3, "localScore"),
    enhancedScore: numField(v3, "enhancedScore"),
    categoryScores: catScoresRaw
      ? {
          harmony: numField(catScoresRaw, "harmony"),
          skin: numField(catScoresRaw, "skin"),
          hairFraming: numField(catScoresRaw, "hairFraming"),
          colorStyling: numField(catScoresRaw, "colorStyling"),
          vibe: numField(catScoresRaw, "vibe"),
        }
      : null,
    skinSubScores: skinSubRaw
      ? {
          uniformity: numField(skinSubRaw, "uniformity"),
          redness: numField(skinSubRaw, "redness"),
          blemish: numField(skinSubRaw, "blemish"),
          texture: numField(skinSubRaw, "texture"),
          shine: numField(skinSubRaw, "shine"),
          coverage: numField(skinSubRaw, "coverage") ?? 0,
        }
      : null,
    visionStatus: (
      ["skipped", "pending", "running", "ready", "partial", "failed", "cancelled"].includes(
        visionStatusRaw,
      )
        ? visionStatusRaw
        : "none"
    ) as CheckRecordOut["visionStatus"],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  return {
    record,
    overallQuality: qualitySummary?.overallQuality ?? row.confidence,
    history: {
      dateKey: row.dateKey,
      slot: row.slot,
      qualityOk: row.qualityOk && !corrupt,
      features: featureValues,
      featureReliability,
      featureSchemaVersion: row.featureSchemaVersion,
      corrupt,
    },
  };
}

interface PersistedAnchor {
  stats: BaselineSnapshot["anchor"];
  days: number;
  window: { start: string; end: string };
}

async function loadAnchor(ctx: Ctx): Promise<PersistedAnchor | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.anchorBaseline)
    .where(eq(schema.anchorBaseline.id, 1));
  if (!row) return null;
  const parsed = parseJsonField<PersistedAnchor | null>(row.snapshot, null);
  if (!parsed.ok || !parsed.value || !parsed.value.window) {
    console.error(JSON.stringify({ event: "corrupt_anchor_row" }));
    return null;
  }
  return parsed.value;
}

/** 기준선 계산용 이력: 최근 60일 + 초기 40건(anchor 창 판정) */
async function loadBaselineHistory(
  ctx: Ctx,
  todayKey: string,
): Promise<HistoryRow[]> {
  const db = ctx.db<typeof schema>();
  const recent = await db
    .select()
    .from(schema.checks)
    .where(lt(schema.checks.dateKey, todayKey))
    .orderBy(desc(schema.checks.dateKey))
    .limit(60);
  const earliest = await db
    .select()
    .from(schema.checks)
    .orderBy(asc(schema.checks.dateKey))
    .limit(40);
  const byDate = new Map<string, CheckRow>();
  for (const r of [...earliest, ...recent]) byDate.set(r.dateKey, r);
  return [...byDate.values()].map((r) => parseRow(r).history);
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries
    .map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`)
    .join(",")}}`;
}
async function payloadHashOf(payload: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(stableStringify(payload));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
async function ensureBaselineState(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.baselineState)
    .values({ id: 1, revision: 0, updatedAt: new Date() })
    .onConflictDoNothing();
  const [row] = await db
    .select()
    .from(schema.baselineState)
    .where(eq(schema.baselineState.id, 1));
  return row?.revision ?? 0;
}
function removeAnalysisData(ctx: Ctx, measurementId: string, guard = sql`1`): BatchItem<"sqlite">[] {
  const db = ctx.db<typeof schema>();
  return [
    db.delete(schema.canonicalInferenceResults).where(and(guard, eq(schema.canonicalInferenceResults.measurementId, measurementId))),
    db.delete(schema.contentAnalyses).where(and(guard, sql`substr(cache_key, 1, ${measurementId.length + 1}) = ${measurementId + ":"}`)),
  ] as unknown as BatchItem<"sqlite">[];
}

function bumpRevisionStatement(ctx: Ctx, expected: number | null) {
  const db = ctx.db<typeof schema>();
  return expected == null
    ? db
        .update(schema.baselineState)
        .set({
          revision: sql`${schema.baselineState.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(schema.baselineState.id, 1))
    : db
        .update(schema.baselineState)
        .set({
          revision: sql`${schema.baselineState.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.baselineState.id, 1),
            eq(schema.baselineState.revision, expected),
          ),
        );
}

const measuredFeatureSchema = z
  .object({
  value: z.number().finite().nullable(),
  reliability: z.number().min(0).max(1),
  valid: z.boolean(),
    reasons: z.array(z.string().max(120)).max(5),
  })
  .strict();


/* ---------- Developer Evaluation (실험 데이터 격리) ----------
 * 실험 측정은 experiment_measurements에만 저장된다. 이 경로는 checks,
 * anchor_baseline, baseline_state를 쓰지 않으며, 기준선은 일일 기록에서
 * 읽기 전용으로 계산해 snapshot으로만 보존한다. */
const experimentTypeSchema = z.enum(EXPERIMENT_TYPES);
const sessionIdSchema = z
  .string()
  .min(8)
  .max(80)
  .regex(/^[A-Za-z0-9_-]+$/, "sessionId 형식이 올바르지 않아요.");
const experimentMeasurementInput = z
  .object({
    measurementId: z.string().min(8).max(80),
    capturedAt: z.number().int().positive(),
    dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    slot: z.enum(["morning", "evening"]),
    timezone: z.string().min(1).max(60),
    conditionLabel: z.string().max(80).nullable().optional(),
    conditionValue: z.number().finite().nullable().optional(),
    algorithmVersion: z.string().min(1).max(40),
    featureSchemaVersion: z.string().min(1).max(40),
    calibrationVersion: z.string().min(1).max(40),
    modelVersion: z.string().min(1).max(80).optional(),
    configVersion: z.string().min(1).max(40).optional(),
    measured: z.record(z.string().max(40), measuredFeatureSchema),
    visual: z.record(z.string().max(40), measuredFeatureSchema),
    quality: z
      .object({
        capture: z.number().min(0).max(1),
        pose: z.number().min(0).max(1),
        lighting: z.number().min(0).max(1),
        retakeReasons: z.array(z.string().max(200)).max(10),
      })
      .strict(),
    latencyMs: z.number().finite().min(0).max(120000).nullable().optional(),
    memoryBytes: z.number().int().min(0).max(17179869184).nullable().optional(),
    pose: z
      .object({
        roll: z.number().finite().min(-180).max(180),
        yaw: z.number().finite().min(-180).max(180),
        pitch: z.number().finite().min(-180).max(180),
      })
      .strict()
      .nullable()
      .optional(),
    faceWidthRatio: z.number().finite().min(0).max(2).nullable().optional(),
    shadowDiff: z.number().finite().min(0).max(100).nullable().optional(),
    captureConditions: captureConditionsSchema.nullable().optional(),
  })
  .strict();
type ExperimentMeasurementInput = z.infer<typeof experimentMeasurementInput>;

const baselineStatSchema = z.object({
  median: z.number(),
  sigma: z.number(),
  mad: z.number(),
  n: z.number(),
});
const baselineSnapshotSchema = z
  .object({
    adaptive: z.record(z.string(), baselineStatSchema),
    anchor: z.record(z.string(), baselineStatSchema).nullable(),
    effectiveDays: z.number(),
    anchorDays: z.number(),
    slotSplit: z.boolean(),
    reliability: z.number(),
    anchorWindow: z
      .object({ start: z.string(), end: z.string() })
      .nullable(),
  })
  .nullable();
const experimentMeasurementSchema = z.object({
  id: z.number(),
  sessionId: z.string(),
  experimentType: experimentTypeSchema,
  measurementId: z.string(),
  capturedAt: z.number(),
  dateKey: z.string(),
  slot: z.enum(["morning", "evening"]),
  conditionLabel: z.string().nullable(),
  conditionValue: z.number().nullable(),
  status: z.enum(["valid", "provisional", "retake"]),
  score: z.number().nullable(),
  legacyScore: z.number().nullable(),
  components: z.object({
    geometry: z.number().nullable(),
    appearance: z.number().nullable(),
    condition: z.number().nullable(),
  }),
  categories: categoryScores,
  features: z.record(z.string(), z.number().nullable()),
  featureReliability: z.record(z.string(), z.number()),
  visualRaw: z.record(z.string(), z.number().nullable()),
  visualReliability: z.record(z.string(), z.number()),
  quality: z.object({
    capture: z.number(),
    pose: z.number(),
    lighting: z.number(),
    retakeReasons: z.array(z.string()),
  }),
  qualitySummary: qualitySummarySchema.nullable(),
  baselineSnapshot: baselineSnapshotSchema,
  pose: z
    .object({ roll: z.number(), yaw: z.number(), pitch: z.number() })
    .nullable(),
  faceWidthRatio: z.number().nullable(),
  shadowDiff: z.number().nullable(),
  captureConditions: captureConditionsSchema.nullable().optional(),
  latencyMs: z.number().nullable(),
  memoryBytes: z.number().nullable(),
  algorithmVersion: z.string(),
  featureSchemaVersion: z.string(),
  calibrationVersion: z.string(),
  modelVersion: z.string(),
  configVersion: z.string(),
  configHash: z.string(),
  createdAt: z.string(),
});
type ExperimentMeasurementOut = z.infer<typeof experimentMeasurementSchema>;
const experimentPairSchema = z.object({
  id: z.number(),
  sessionId: z.string(),
  measurementIdA: z.string(),
  measurementIdB: z.string(),
  choice: z.enum(["a", "b", "tie"]),
  createdAt: z.string(),
});

const weightTriple = z
  .object({
    geometry: z.number().finite().min(0).max(2).optional(),
    appearance: z.number().finite().min(0).max(2).optional(),
    condition: z.number().finite().min(0).max(2).optional(),
  })
  .strict();
const conditionWeightTriple = z
  .object({
    puffiness: z.number().finite().min(0).max(2).optional(),
    skin: z.number().finite().min(0).max(2).optional(),
    fatigue: z.number().finite().min(0).max(2).optional(),
  })
  .strict();
const scoringParamsSchema = z
  .object({
    featureWeightMultipliers: z
      .record(z.string().max(40), z.number().finite().min(0).max(5))
      .optional(),
    componentWeights: weightTriple.optional(),
    conditionWeights: conditionWeightTriple.optional(),
    fusionParameter: z.number().finite().min(0.05).max(2).optional(),
    noiseFloorScale: z.number().finite().min(0.1).max(10).optional(),
    mappingSlope: z.number().finite().min(0.05).max(3).optional(),
    mappingCenter: z.number().finite().min(-2).max(3).optional(),
    visualExponent: z.number().finite().min(0.05).max(1.5).optional(),
    visualCenterShift: z.number().finite().min(-2).max(2).optional(),
    visualSigmaScale: z.number().finite().min(0.2).max(5).optional(),
    optimalToleranceScale: z.number().finite().min(0.2).max(5).optional(),
    adaptiveWeight: z.number().finite().min(0).max(1).optional(),
    coverageThreshold: z.number().finite().min(0).max(1).optional(),
    effectiveCoverageThreshold: z.number().finite().min(0).max(1).optional(),
    bonusEnabled: z.boolean().optional(),
    bonusMax: z.number().finite().min(0).max(10).optional(),
  })
  .strict();

function validateExperimentInput(args: ExperimentMeasurementInput): void {
  if (!isValidDateKey(args.dateKey)) fail("INVALID_DATE", "유효하지 않은 날짜예요.");
  if (!(SUPPORTED_ALGORITHM_VERSIONS as readonly string[]).includes(args.algorithmVersion))
    fail("UNSUPPORTED_ALGORITHM_VERSION", "지원하지 않는 알고리즘 버전이에요.");
  if (args.featureSchemaVersion !== FEATURE_SCHEMA_VERSION)
    fail("UNSUPPORTED_FEATURE_SCHEMA", "지원하지 않는 feature 스키마 버전이에요.");
  if (args.calibrationVersion !== CALIBRATION_VERSION)
    fail("UNSUPPORTED_CALIBRATION_VERSION", "지원하지 않는 calibration 버전이에요.");
  if (args.modelVersion != null && args.modelVersion !== MODEL_VERSION)
    fail("UNSUPPORTED_MODEL_VERSION", "지원하지 않는 모델 버전이에요.");
  if (args.configVersion != null && args.configVersion !== CONFIG_VERSION)
    fail("UNSUPPORTED_CONFIG_VERSION", "지원하지 않는 설정 버전이에요.");
  const now = Date.now();
  // 서로 다른 날짜 사진 비교를 위해 과거 촬영 시각을 허용한다.
  if (args.capturedAt > now + 24 * 3600_000 || args.capturedAt < Date.UTC(2000, 0, 1))
    fail("CAPTURED_AT_OUT_OF_RANGE", "촬영 시각이 허용 범위를 벗어났어요.");
  let tzDate: string;
  try {
    tzDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: args.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(args.capturedAt));
  } catch {
    fail("INVALID_TIMEZONE", "유효하지 않은 시간대예요.");
  }
  if (tzDate !== args.dateKey)
    fail("DATE_TIMEZONE_MISMATCH", "날짜와 촬영 시각(시간대)이 일치하지 않아요.");
  if (Object.keys(args.measured).length > FEATURE_KEYS.length)
    fail("PAYLOAD_TOO_LARGE", "feature 개수가 허용 범위를 넘었어요.");
  for (const k of Object.keys(args.measured)) {
    if (!FEATURE_DEFS[k]) fail("UNKNOWN_FEATURE", `허용되지 않은 feature예요: ${k}`);
    const m = args.measured[k];
    if (m?.valid && !isValidFeatureValue(k, m.value))
      fail("FEATURE_OUT_OF_RANGE", `feature 값이 유효 범위 밖이에요: ${k}`);
  }
  const visualKeys = Object.keys(VISUAL_RANGES);
  if (Object.keys(args.visual).length > visualKeys.length)
    fail("PAYLOAD_TOO_LARGE", "visual 지표 개수가 허용 범위를 넘었어요.");
  for (const k of Object.keys(args.visual)) {
    if (!visualKeys.includes(k)) fail("UNKNOWN_VISUAL", `허용되지 않은 지표예요: ${k}`);
    const v = args.visual[k];
    const range = VISUAL_RANGES[k as VisualKey];
    if (v?.valid && (!isNum(v.value) || v.value < range[0] || v.value > range[1]))
      fail("VISUAL_OUT_OF_RANGE", `visual 지표 값이 유효 범위 밖이에요: ${k}`);
  }
}

interface PreparedExperiment {
  measurement: ExperimentMeasurement;
  payloadHash: string;
}

async function prepareExperimentMeasurement(
  ctx: Ctx,
  sessionId: string,
  experimentType: ExperimentType,
  args: ExperimentMeasurementInput,
  baselineCache: Map<string, { history: HistoryRow[]; anchor: PersistedAnchor | null }>,
): Promise<PreparedExperiment> {
  validateExperimentInput(args);
  let cached = baselineCache.get(args.dateKey);
  if (!cached) {
    const [history, anchor] = await Promise.all([
      loadBaselineHistory(ctx, args.dateKey),
      loadAnchor(ctx),
    ]);
    cached = { history, anchor };
    baselineCache.set(args.dateKey, cached);
  }
  // 사진 날짜 이후에 형성된 anchor를 과거 사진 평가에 쓰지 않는다.
  const anchorForDate =
    cached.anchor && args.dateKey > cached.anchor.window.end
      ? cached.anchor
      : null;
  const result = buildFaceScoreResult({
    visual: args.visual as Partial<Record<VisualKey, MeasuredFeature>>,
    measured: args.measured,
    quality: args.quality,
    history: cached.history,
    todayKey: args.dateKey,
    slot: args.slot,
    persistedAnchor: anchorForDate
      ? { stats: anchorForDate.stats ?? {}, days: anchorForDate.days, window: anchorForDate.window }
      : null,
  });
  const features: Record<string, number | null> = {};
  const featureReliability: Record<string, number> = {};
  for (const k of FEATURE_KEYS) {
    const m = args.measured[k];
    features[k] = m?.valid && isNum(m.value) ? m.value : null;
    featureReliability[k] = m?.reliability ?? 0;
  }
  const visualRaw: Partial<Record<VisualKey, number | null>> = {};
  const visualReliability: Partial<Record<VisualKey, number>> = {};
  for (const k of Object.keys(VISUAL_RANGES) as VisualKey[]) {
    visualRaw[k] = args.visual[k]?.value ?? null;
    visualReliability[k] = args.visual[k]?.reliability ?? 0;
  }
  const measurement: ExperimentMeasurement = {
    sessionId,
    experimentType,
    measurementId: args.measurementId,
    capturedAt: args.capturedAt,
    dateKey: args.dateKey,
    slot: args.slot,
    conditionLabel: args.conditionLabel?.trim() ? args.conditionLabel.trim() : null,
    conditionValue: args.conditionValue ?? null,
    status: result.status,
    score: result.score,
    legacyScore: result.legacyScore,
    components: result.components,
    localCategories: result.localCategories,
    skinSubScores: result.skinSubScores,
    categories: result.categories,
    features,
    featureReliability,
    visualRaw,
    visualReliability,
    quality: args.quality,
    qualitySummary: result.qualitySummary,
    baselineSnapshot: result.baseline,
    pose: args.pose ?? null,
    faceWidthRatio: args.faceWidthRatio ?? null,
    shadowDiff: args.shadowDiff ?? null,
    captureConditions: (args.captureConditions ?? null) as CaptureConditions | null,
    latencyMs: args.latencyMs ?? null,
    memoryBytes: args.memoryBytes ?? null,
    algorithmVersion: ALGORITHM_VERSION,
    featureSchemaVersion: FEATURE_SCHEMA_VERSION,
    calibrationVersion: CALIBRATION_VERSION,
    modelVersion: MODEL_VERSION,
    configVersion: CONFIG_VERSION,
    configHash: configHash(),
  };
  const payloadHash = await payloadHashOf({
    sessionId,
    experimentType,
    measurementId: args.measurementId,
    capturedAt: args.capturedAt,
    dateKey: args.dateKey,
    slot: args.slot,
    timezone: args.timezone,
    conditionLabel: measurement.conditionLabel,
    conditionValue: measurement.conditionValue,
    measured: args.measured,
    visual: args.visual,
    quality: args.quality,
    latencyMs: measurement.latencyMs,
    pose: measurement.pose,
    faceWidthRatio: measurement.faceWidthRatio,
    shadowDiff: measurement.shadowDiff,
    captureConditions: measurement.captureConditions ?? null,
  });
  return { measurement, payloadHash };
}

type ExperimentRow = typeof schema.experimentMeasurements.$inferSelect;

function parseExperimentRow(row: ExperimentRow): ExperimentMeasurementOut | null {
  const parsed = parseJsonField<Partial<ExperimentMeasurement> | null>(row.snapshot, null);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
    console.error(
      JSON.stringify({ event: "corrupt_experiment_row", id: row.id, sessionId: row.sessionId }),
    );
    return null;
  }
  const m = parsed.value;
  const numOrNull = (v: unknown) => (isNum(v) ? v : null);
  return {
    id: row.id,
    sessionId: row.sessionId,
    experimentType: row.experimentType,
    measurementId: row.measurementId,
    capturedAt: row.capturedAt,
    dateKey: row.dateKey,
    slot: m.slot === "evening" ? "evening" : "morning",
    conditionLabel: typeof m.conditionLabel === "string" ? m.conditionLabel : null,
    conditionValue: numOrNull(m.conditionValue),
    status: row.status,
    score: row.score,
    legacyScore: row.legacyScore,
    components: {
      geometry: numOrNull(m.components?.geometry),
      appearance: numOrNull(m.components?.appearance),
      condition: numOrNull(m.components?.condition),
    },
    categories: {
      puffiness: numOrNull(m.categories?.puffiness),
      skin: numOrNull(m.categories?.skin),
      fatigue: numOrNull(m.categories?.fatigue),
    },
    features: (m.features ?? {}) as Record<string, number | null>,
    featureReliability: (m.featureReliability ?? {}) as Record<string, number>,
    visualRaw: (m.visualRaw ?? {}) as Record<string, number | null>,
    visualReliability: (m.visualReliability ?? {}) as Record<string, number>,
    quality: m.quality ?? { capture: 0, pose: 0, lighting: 0, retakeReasons: [] },
    qualitySummary: m.qualitySummary ?? null,
    baselineSnapshot: m.baselineSnapshot
      ? {
          adaptive: Object.fromEntries(
            Object.entries(m.baselineSnapshot.adaptive ?? {}).filter(([, v]) => v != null),
          ) as Record<string, { median: number; sigma: number; mad: number; n: number }>,
          anchor: m.baselineSnapshot.anchor
            ? (Object.fromEntries(
                Object.entries(m.baselineSnapshot.anchor).filter(([, v]) => v != null),
              ) as Record<string, { median: number; sigma: number; mad: number; n: number }>)
            : null,
          effectiveDays: m.baselineSnapshot.effectiveDays,
          anchorDays: m.baselineSnapshot.anchorDays,
          slotSplit: m.baselineSnapshot.slotSplit,
          reliability: m.baselineSnapshot.reliability,
          anchorWindow: m.baselineSnapshot.anchorWindow,
        }
      : null,
    pose: m.pose ?? null,
    faceWidthRatio: numOrNull(m.faceWidthRatio),
    shadowDiff: numOrNull(m.shadowDiff),
    captureConditions: m.captureConditions ?? null,
    latencyMs: numOrNull(m.latencyMs),
    memoryBytes: numOrNull(m.memoryBytes),
    algorithmVersion: m.algorithmVersion ?? ALGORITHM_VERSION,
    featureSchemaVersion: m.featureSchemaVersion ?? FEATURE_SCHEMA_VERSION,
    calibrationVersion: m.calibrationVersion ?? CALIBRATION_VERSION,
    modelVersion: m.modelVersion ?? MODEL_VERSION,
    configVersion: m.configVersion ?? CONFIG_VERSION,
    configHash: m.configHash ?? "",
    createdAt: row.createdAt.toISOString(),
  };
}

/** 실험 측정 batch 저장. measurementId+payload hash idempotency를
 * 적용하고, checks/baseline revision은 건드리지 않는다. */
async function insertExperimentMeasurements(
  ctx: Ctx,
  prepared: PreparedExperiment[],
  extraStatements: BatchItem<"sqlite">[] = [],
): Promise<{ saved: number; replayed: number; measurements: ExperimentMeasurementOut[] }> {
  const db = ctx.db<typeof schema>();
  const ids = prepared.map((p) => p.measurement.measurementId);
  if (new Set(ids).size !== ids.length) {
    fail("DUPLICATE_MEASUREMENT_ID", "같은 measurementId가 중복 전송됐어요.");
  }
  const existing = ids.length
    ? await db
        .select()
        .from(schema.experimentMeasurements)
        .where(sql`${schema.experimentMeasurements.measurementId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`)
    : [];
  const existingById = new Map(existing.map((r) => [r.measurementId, r]));
  for (const p of prepared) {
    const prior = existingById.get(p.measurement.measurementId);
    if (prior && prior.payloadHash !== p.payloadHash) {
      fail(
        "IDEMPOTENCY_CONFLICT",
        "같은 measurementId로 다른 실험 payload가 전송됐어요.",
      );
    }
  }
  const fresh = prepared.filter(
    (p) => !existingById.has(p.measurement.measurementId),
  );
  const statements: BatchItem<"sqlite">[] = [
    ...fresh.map(
      (p) =>
        db
          .insert(schema.experimentMeasurements)
          .values({
            sessionId: p.measurement.sessionId,
            experimentType: p.measurement.experimentType,
            measurementId: p.measurement.measurementId,
            payloadHash: p.payloadHash,
            capturedAt: p.measurement.capturedAt,
            dateKey: p.measurement.dateKey,
            status: p.measurement.status,
            score: p.measurement.score,
            legacyScore: p.measurement.legacyScore,
            snapshot: JSON.stringify(p.measurement),
            createdAt: new Date(),
          })
          .onConflictDoNothing() as unknown as BatchItem<"sqlite">,
    ),
    ...extraStatements,
  ];
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  const rows = ids.length
    ? await db
        .select()
        .from(schema.experimentMeasurements)
        .where(sql`${schema.experimentMeasurements.measurementId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`)
    : [];
  const rowById = new Map(rows.map((r) => [r.measurementId, r]));
  const measurements: ExperimentMeasurementOut[] = [];
  for (const p of prepared) {
    const row = rowById.get(p.measurement.measurementId);
    if (!row) fail("SAVE_FAILED", "실험 측정을 저장하지 못했어요. 다시 시도해주세요.");
    if (row.payloadHash !== p.payloadHash) {
      fail(
        "IDEMPOTENCY_CONFLICT",
        "같은 measurementId로 다른 실험 payload가 전송됐어요.",
      );
    }
    const parsed = parseExperimentRow(row);
    if (!parsed) fail("SAVE_FAILED", "실험 측정을 읽지 못했어요.");
    measurements.push(parsed);
  }
  return {
    saved: fresh.length,
    replayed: prepared.length - fresh.length,
    measurements,
  };
}

async function loadAllExperiments(ctx: Ctx): Promise<{
  measurements: ExperimentMeasurementOut[];
  pairs: ExperimentPair[];
  corruptCount: number;
}> {
  const db = ctx.db<typeof schema>();
  const measurements: ExperimentMeasurementOut[] = [];
  let corruptCount = 0;
  let cursorId = 0;
  for (;;) {
    const rows = await db
      .select()
      .from(schema.experimentMeasurements)
      .where(sql`${schema.experimentMeasurements.id} > ${cursorId}`)
      .orderBy(asc(schema.experimentMeasurements.id))
      .limit(500);
    if (!rows.length) break;
    for (const row of rows) {
      const parsed = parseExperimentRow(row);
      if (parsed) measurements.push(parsed);
      else corruptCount++;
    }
    cursorId = rows[rows.length - 1]?.id ?? cursorId;
    if (rows.length < 500) break;
  }
  const pairRows = await db
    .select()
    .from(schema.experimentPairs)
    .orderBy(asc(schema.experimentPairs.id))
    .limit(5000);
  return {
    measurements,
    corruptCount,
    pairs: pairRows.map((r) => ({
      id: r.id,
      sessionId: r.sessionId,
      measurementIdA: r.measurementIdA,
      measurementIdB: r.measurementIdB,
      choice: r.choice,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

/* ---------- 장기기록 헬퍼 ---------- */
const LONGTERM_MAX_PHOTOS = 60;
const longtermInFlight = new Map<string, Promise<z.infer<typeof longtermComparisonRecord>>>();

const longtermPhotoRecord = z.object({
  id: z.string(),
  kind: z.enum(["past", "current"]),
  datePrecision: z.enum(["exact", "month", "unknown"]),
  dateKey: z.string().nullable(),
  exifDateKey: z.string().nullable(),
  thumbBase64: z.string(),
  sha256: z.string(),
  width: z.number(),
  height: z.number(),
  trainingConsent: z.boolean(),
  revision: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const longtermComparisonRecord = z.object({
  id: z.string(),
  questionId: z.string(),
  pastPhotoId: z.string(),
  currentPhotoId: z.string(),
  promptVersion: z.string(),
  modelVersion: z.string(),
  result: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
});

const longtermPhotoInput = z
  .object({
    id: z.string().min(8).max(80),
    kind: z.enum(["past", "current"]),
    datePrecision: z.enum(["exact", "month", "unknown"]),
    dateKey: z.string().max(10).nullable(),
    exifDateKey: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    imageBase64: z.string().min(100).max(900_000),
    thumbBase64: z.string().min(100).max(120_000),
    width: z.number().int().min(32).max(4096),
    height: z.number().int().min(32).max(4096),
    storageConsent: z.literal(true),
    storageConsentVersion: z.string().min(1).max(60),
    trainingConsent: z.boolean(),
  })
  .strict();

function toLongtermPhotoRecord(r: typeof schema.longtermPhotos.$inferSelect) {
  return {
    id: r.id,
    kind: r.kind,
    datePrecision: r.datePrecision,
    dateKey: r.dateKey,
    exifDateKey: r.exifDateKey,
    thumbBase64: r.thumbBase64,
    sha256: r.sha256,
    width: r.width,
    height: r.height,
    trainingConsent: r.trainingConsent,
    revision: r.revision,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function toLongtermComparisonRecord(
  r: typeof schema.longtermComparisons.$inferSelect,
) {
  let result: Record<string, unknown> = {};
  try {
    const v = JSON.parse(r.result) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v))
      result = v as Record<string, unknown>;
  } catch {
    /* 손상된 결과는 빈 객체로 — 표시 측이 방어한다 */
  }
  return {
    id: r.id,
    questionId: r.questionId,
    pastPhotoId: r.pastPhotoId,
    currentPhotoId: r.currentPhotoId,
    promptVersion: r.promptVersion,
    modelVersion: r.modelVersion,
    result,
    createdAt: r.createdAt,
  };
}

async function sha256OfBase64(b64: string): Promise<string> {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function validateLongtermPhotoInput(
  args: z.infer<typeof longtermPhotoInput>,
) {
  if (args.storageConsentVersion !== CONSENT_VERSIONS.photoStorage)
    fail("INVALID_INPUT", "사진 저장 동의 버전이 맞지 않아요. 새로고침 후 다시 동의해주세요.");
  const todayKey = new Date().toISOString().slice(0, 10);
  const v = validatePhotoDate(args.datePrecision, args.dateKey, todayKey);
  if (!v.ok) fail("INVALID_DATE", v.message);
  // JPEG magic 검증 (선언 MIME을 신뢰하지 않는다). 클라이언트가
  // canvas에서 다운스케일 JPEG로 변환해 보내는 것이 계약이다.
  let head: string;
  try {
    head = atob(args.imageBase64.slice(0, 8));
  } catch {
    fail("INVALID_IMAGE", "사진 데이터가 올바른 base64가 아니에요.");
  }
  if (
    head!.charCodeAt(0) !== 0xff ||
    head!.charCodeAt(1) !== 0xd8 ||
    head!.charCodeAt(2) !== 0xff
  )
    fail("INVALID_IMAGE", "장기기록 사진은 JPEG만 저장할 수 있어요.");
  const sha256 = await sha256OfBase64(args.imageBase64);
  return { date: v.date, sha256 };
}

const evaluateCheck = defineAction({
    description:
      "오늘의 얼굴 체크 feature를 검증하고 서버에서 기준선·점수를 재계산한 canonical 결과를 하루 대표 기록으로 저장한다. 사진은 받지 않는다.",
    request: z
      .object({
        dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        slot: z.enum(["morning", "evening"]),
        capturedAt: z.number().int().positive(),
        timezone: z.string().min(1).max(60),
        algorithmVersion: z.string().min(1).max(40),
        featureSchemaVersion: z.string().min(1).max(40),
        calibrationVersion: z.string().min(1).max(40),
        modelVersion: z.string().min(1).max(80).optional(),
        configVersion: z.string().min(1).max(40).optional(),
        measurementId: z.string().min(8).max(80).optional(),
        measured: z.record(z.string().max(40), measuredFeatureSchema),
        visual: z.record(z.string().max(40), measuredFeatureSchema),
        quality: z
          .object({
            capture: z.number().min(0).max(1),
            pose: z.number().min(0).max(1),
            lighting: z.number().min(0).max(1),
            retakeReasons: z.array(z.string().max(200)).max(10),
          })
          .strict(),
        clientScore: z.number().int().min(0).max(100).nullable().optional(),
        expectedRevision: z.number().int().positive().optional(),
        expectedBaselineRevision: z.number().int().min(0).optional(),
        forceReplace: z.boolean().optional(),
        captureConditions: captureConditionsSchema.optional(),
        /** 촬영 전 Vision 동의 여부 (snapshot 상태 기록용, payload hash 제외) */
        visionConsent: z.boolean().optional(),
        /** 검증된 학습형 canonical 점수를 대표 점수로 적용할지 여부.
         * 클라이언트 점수는 신뢰하지 않는다: 서버가 measurementId로
         * canonical_inference_results의 ok 행을 조회해 그 점수만 적용하고,
         * 행이 없거나 불일치하면 fail-closed로 거부한다. */
        applyCanonicalScore: z.boolean().optional(),
        imageSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        visionImageSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        preview: z.boolean().optional(),
        expectedAnalysisKey: z.string().max(150).optional(),
      })
      .strict(),
    response: z.object({
      check: checkRecord.extend({ score: z.number().nullable() }),
      preview: checkRecord.optional(),
      signedSnapshot: z.string().optional(),
      replaced: z.boolean(),
      keptExisting: z.boolean(),
      clientScoreMismatch: z.boolean(),
      anchorFormed: z.boolean(),
      idempotentReplay: z.boolean(),
      baselineRevision: z.number(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      // ---- 검증 ----
      if (!isValidDateKey(args.dateKey)) fail("INVALID_DATE", "유효하지 않은 날짜예요.");
      if (!(SUPPORTED_ALGORITHM_VERSIONS as readonly string[]).includes(args.algorithmVersion))
        fail("UNSUPPORTED_ALGORITHM_VERSION", "지원하지 않는 알고리즘 버전이에요. 새로고침 후 다시 시도해주세요.");
      if (args.featureSchemaVersion !== FEATURE_SCHEMA_VERSION)
        fail("UNSUPPORTED_FEATURE_SCHEMA", "지원하지 않는 feature 스키마 버전이에요.");
      if (args.calibrationVersion !== CALIBRATION_VERSION)
        fail("UNSUPPORTED_CALIBRATION_VERSION", "지원하지 않는 calibration 버전이에요.");
      if (args.modelVersion != null && args.modelVersion !== MODEL_VERSION)
        fail("UNSUPPORTED_MODEL_VERSION", "지원하지 않는 모델 버전이에요.");
      if (args.configVersion != null && args.configVersion !== CONFIG_VERSION)
        fail("UNSUPPORTED_CONFIG_VERSION", "지원하지 않는 설정 버전이에요.");
      const now = Date.now();
      if (args.capturedAt > now + 24 * 3600_000 || args.capturedAt < now - 48 * 3600_000)
        fail("CAPTURED_AT_OUT_OF_RANGE", "촬영 시각이 현재와 너무 달라요.");
      let tzDate: string;
      try {
        tzDate = new Intl.DateTimeFormat("en-CA", {
          timeZone: args.timezone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(args.capturedAt));
      } catch {
        fail("INVALID_TIMEZONE", "유효하지 않은 시간대예요.");
      }
      if (tzDate !== args.dateKey)
        fail("DATE_TIMEZONE_MISMATCH", "날짜와 촬영 시각(시간대)이 일치하지 않아요.");
      if (args.quality.retakeReasons.length)
        fail("QUALITY_GATE_FAILED", "촬영 품질 기준을 충족하지 못한 측정이에요.");
      // 촬영 조건이 제출된 경우 서버에서도 hard gate를 재검증한다.
      // (feature 진위 보장이 아니라 게이트 정합성 검증이다)
      if (args.captureConditions) {
        const gate = evaluateCaptureGate(args.captureConditions);
        if (!gate.captureAllowed) {
          fail(
            "QUALITY_GATE_FAILED",
            gate.hardReasons[0]?.message ??
              "촬영 품질 기준을 충족하지 못한 측정이에요.",
          );
        }
      }
      const measuredKeys = Object.keys(args.measured);
      if (measuredKeys.length > FEATURE_KEYS.length)
        fail("PAYLOAD_TOO_LARGE", "feature 개수가 허용 범위를 넘었어요.");
      for (const k of measuredKeys) {
        if (!FEATURE_DEFS[k]) fail("UNKNOWN_FEATURE", `허용되지 않은 feature예요: ${k}`);
        const m = args.measured[k];
        if (m?.valid && !isValidFeatureValue(k, m.value))
          fail("FEATURE_OUT_OF_RANGE", `feature 값이 유효 범위 밖이에요: ${k}`);
      }
      const visualKeys = Object.keys(VISUAL_RANGES);
      if (Object.keys(args.visual).length > visualKeys.length)
        fail("PAYLOAD_TOO_LARGE", "visual 지표 개수가 허용 범위를 넘었어요.");
      for (const k of Object.keys(args.visual)) {
        if (!visualKeys.includes(k)) fail("UNKNOWN_VISUAL", `허용되지 않은 지표예요: ${k}`);
        const v = args.visual[k];
        const range = VISUAL_RANGES[k as VisualKey];
        if (v?.valid && (!isNum(v.value) || v.value < range[0] || v.value > range[1]))
          fail("VISUAL_OUT_OF_RANGE", `visual 지표 값이 유효 범위 밖이에요: ${k}`);
      }

      // ---- Idempotency: 같은 measurementId 재전송 처리 ----
      // applyCanonicalScore는 대표 점수를 바꾸는 의도이므로 payload
      // 동일성 판단에 포함한다. 단, false/생략 시에는 필드를 넣지 않아
      // 기존(legacy) 기록의 payload hash와 호환을 유지한다
      // (stableStringify가 undefined 필드를 제외한다).
      const payloadHash = await payloadHashOf({
        dateKey: args.dateKey,
        slot: args.slot,
        capturedAt: args.capturedAt,
        timezone: args.timezone,
        algorithmVersion: args.algorithmVersion,
        featureSchemaVersion: args.featureSchemaVersion,
        calibrationVersion: args.calibrationVersion,
        measured: args.measured,
        visual: args.visual,
        quality: args.quality,
        captureConditions: args.captureConditions ?? null,
        imageSha256: args.imageSha256,
        visionImageSha256: args.visionImageSha256,
        applyCanonicalScore: args.applyCanonicalScore ? true : undefined,
      });
      const currentBaselineRevision = await ensureBaselineState(ctx);
      const principalId = ctx.viewer?.museId;
      const snapshots = ctx.contentSnapshots;
      const profile = snapshots ? await loadStylingProfile(ctx) : null;
      const sign = (record: Pick<CheckRecordOut, "id" | "revision" | "evaluation"> & { score: number | null }) => {
        const evaluation = record.evaluation;
        if (!snapshots || !principalId || !evaluation?.measurementId || !evaluation.imageSha256 ||
            evaluation.measurementId !== args.measurementId || evaluation.imageSha256 !== args.imageSha256 ||
            evaluation.visionImageSha256 !== args.visionImageSha256 || evaluation.score !== record.score) return undefined;
        return snapshots.issue({
          principalId,
          measurementId: evaluation.measurementId,
          imageHash: evaluation.visionImageSha256 ?? evaluation.imageSha256,
          evaluation,
          profile,
          revision: record.id === 0 ? null : record.revision,
          payloadHash: record.id === 0 ? payloadHash : undefined,
        });
      };
      // 저장할 분석의 식별자만 대조한다. 점수와 분석 본문은 서버 결과에서만 가져온다.
      const requireExpectedAnalysis = (evaluation?: EvaluationSnapshot | null) => {
        if (args.expectedAnalysisKey && args.expectedAnalysisKey !== evaluation?.analysisKey) {
          fail("SNAPSHOT_CHANGED", "저장할 AI 분석을 확인할 수 없어요. 다시 저장해주세요.");
        }
      };
      if (args.measurementId) {
        const pending = previews.get(previewKey(ctx, args.measurementId));
        if (pending && pending.payloadHash !== payloadHash) {
          fail("IDEMPOTENCY_CONFLICT", "같은 measurementId로 다른 측정 payload가 전송됐어요.");
        }
        const [prior] = await db
          .select()
          .from(schema.checks)
          .where(eq(schema.checks.measurementId, args.measurementId));
        if (prior) {
          if (prior.payloadHash !== payloadHash) {
            fail(
              "IDEMPOTENCY_CONFLICT",
              "같은 measurementId로 다른 측정 payload가 전송됐어요.",
            );
          }
          const check = parseRow(prior).record;
          requireExpectedAnalysis(check.evaluation);
          return {
            check,
            signedSnapshot: sign(check),
            replaced: false,
            keptExisting: false,
            clientScoreMismatch:
              args.clientScore != null && args.clientScore !== prior.score,
            anchorFormed: false,
            idempotentReplay: true,
            baselineRevision: currentBaselineRevision,
          };
        }
      }
      if (
        args.expectedBaselineRevision != null &&
        args.expectedBaselineRevision !== currentBaselineRevision
      ) {
        fail(
          "BASELINE_REVISION_CONFLICT",
          "기준선이 먼저 변경됐어요. 기록을 새로고침한 뒤 다시 저장해주세요.",
        );
      }

      let canonical: {
        score: number; modelVersion: string | null; artifactSha256: string | null;
      } | null = null;
      const unavailable = (): never => fail("CANONICAL_SCORE_UNAVAILABLE", "사진과 분석 결과를 확인할 수 없어요. 다시 check해주세요.");
      const [rowInference] = args.measurementId ? await db.select().from(schema.canonicalInferenceResults)
        .where(eq(schema.canonicalInferenceResults.measurementId, args.measurementId)) : [];
      const persistedRaw = rowInference?.status === "ok" ? parseJsonField<{
        requestId?: string; status: string; score: number | null; imageSha256?: string;
        model: Record<string, unknown>; vnext?: VNextPrediction; embedding?: { sha256: string };
        crop?: { bboxNormalized: {x0: number; x1: number; y0: number; y1: number};
          cropBoxPixels: {x0: number; x1: number; y0: number}; imageSize: {width: number; height: number} };
      } | null>(rowInference.result, null).value : null;
      // 행 자체가 measurementId로 조회되므로 requestId가 없는 구 행도
      // 같은 측정에 묶인다. requestId가 있으면 반드시 일치해야 한다.
      // 무결성이 깨진 행은 canonical 적용 시에만 차단하고, 플래그가
      // 없으면 legacy 저장을 막지 않되 파생 정보(crop/vnext)는 쓰지 않는다.
      const persistedValid = !!persistedRaw && persistedRaw.status === "ok" &&
        (persistedRaw.requestId == null || persistedRaw.requestId === args.measurementId) &&
        persistedRaw.score === rowInference?.score &&
        (!persistedRaw.imageSha256 || persistedRaw.imageSha256 === args.imageSha256);
      if (args.applyCanonicalScore && rowInference?.status === "ok" && !persistedValid) unavailable();
      const persisted = persistedValid ? persistedRaw : null;
      if (args.applyCanonicalScore) {
        if (!persisted || !rowInference || !isNum(rowInference.score) ||
            rowInference.score < 0 || rowInference.score > 100) unavailable();
        const model =
          persisted!.model && typeof persisted!.model === "object"
            ? (persisted!.model as Record<string, unknown>)
            : null;
        const resultArtifactSha =
          model && typeof model.artifactSha256 === "string"
            ? model.artifactSha256
            : null;
        if (
          rowInference!.artifactSha256 &&
          resultArtifactSha &&
          rowInference!.artifactSha256 !== resultArtifactSha
        ) {
          unavailable();
        }
        canonical = {
          // 대표 점수는 정수 계약이다 (기록·문구·공유 카드 공통).
          score: Math.round(rowInference!.score!),
          modelVersion:
            model && typeof model.modelVersion === "string"
              ? model.modelVersion
              : null,
          artifactSha256: rowInference!.artifactSha256 ?? resultArtifactSha,
        };
      }

      // ---- canonical 재계산 ----
      const [history, anchor] = await Promise.all([
        loadBaselineHistory(ctx, args.dateKey),
        loadAnchor(ctx),
      ]);
      const result = buildFaceScoreResult({
        visual: args.visual as Partial<Record<VisualKey, MeasuredFeature>>,
        measured: args.measured,
        quality: args.quality,
        history,
        todayKey: args.dateKey,
        slot: args.slot,
        persistedAnchor: anchor
          ? { stats: anchor.stats ?? {}, days: anchor.days, window: anchor.window }
          : null,
      });
      if (result.status === "retake" || result.score == null) {
        fail(
          "MEASUREMENT_QUALITY_TOO_LOW",
          result.retakeReasons[0] ?? "측정 품질이 낮아 저장하지 않았어요.",
        );
      }
      const qualityOk =
        result.qualitySummary.overallQuality >= CONFIG.baseline.qualityOkThreshold &&
        result.qualitySummary.featureCoverage >= CONFIG.categoryCoverageMin;

      const featureValues: Record<string, number> = {};
      const featureReliability: Record<string, number> = {};
      for (const k of FEATURE_KEYS) {
        const m = args.measured[k];
        if (!m) continue;
        featureReliability[k] = m.reliability;
        if (m.valid && isNum(m.value)) featureValues[k] = m.value;
      }
      const visualRaw: Record<string, number | null> = {};
      const visualReliability: Record<string, number> = {};
      for (const k of visualKeys) {
        visualRaw[k] = args.visual[k]?.value ?? null;
        visualReliability[k] = args.visual[k]?.reliability ?? 0;
      }
      const crop = persisted?.crop;
      const face = crop?.bboxNormalized;
      const hairInFrame = !!crop && !!face &&
        crop.cropBoxPixels.y0 <= (face.y0 - (face.y1 - face.y0) * 0.25) * crop.imageSize.height &&
        crop.cropBoxPixels.x0 < face.x0 * crop.imageSize.width &&
        crop.cropBoxPixels.x1 > face.x1 * crop.imageSize.width;
      const evaluation = buildEvaluation({
        measurementId: args.measurementId, imageSha256: args.imageSha256,
        prediction: persisted?.vnext ? {
          ...persisted.vnext, approved: persisted.vnext.approved &&
            persisted.vnext.calibrationChecksum === (ctx.inference as { approvedVNext?: string }).approvedVNext,
        } : undefined, embeddingSha256: persisted?.embedding?.sha256,
        hairInFrame, result, measured: args.measured, visual: args.visual, quality: args.quality, legacy: canonical,
      });
      if (args.visionImageSha256) evaluation.visionImageSha256 = args.visionImageSha256;
      if (evaluation.engine === "vnext") {
        canonical = evaluation.score == null ? null : {
          score: evaluation.score, modelVersion: evaluation.modelVersion, artifactSha256: evaluation.headChecksum,
        };
      }
      evaluation.rules = ruleFixes(evaluation, snapshots ? profile : await loadStylingProfile(ctx), args.quality.lighting);
      evaluation.scoring = representativeScore(evaluation.score, CONFIG_VERSION);
      const previewEntry = args.measurementId ? previews.get(previewKey(ctx, args.measurementId)) : undefined;
      const pendingResult = previewEntry?.settled;
      // 명시 저장 시 같은 평가의 미저장 분석만 승계한다. 재채점이나 사진 재전송은 하지 않는다.
      const reuse = pendingResult && JSON.stringify(previewEntry?.evaluation) === JSON.stringify(evaluation)
        ? pendingResult : undefined;
      requireExpectedAnalysis(reuse?.evaluation);
      if (reuse) {
        evaluation.scoring = reuse.evaluation.scoring;
        evaluation.score = reuse.evaluation.score;
        evaluation.analysisKey = reuse.evaluation.analysisKey;
      }
      const finalScore = evaluation.score;
      const snapshot = {
        measurementId: args.measurementId ?? null,
        dateKey: args.dateKey,
        featureSchemaVersion: FEATURE_SCHEMA_VERSION,
        algorithmVersion: evaluation.engine === "vnext" ? VNEXT_VERSION : ALGORITHM_VERSION,
        calibrationVersion: evaluation.calibrationVersion,
        modelVersion: evaluation.modelVersion,
        configVersion: CONFIG_VERSION,
        configHash: configHash(),
        capturedAt: args.capturedAt,
        timezone: args.timezone,
        features: featureValues,
        featureReliability,
        captureConfigVersion: CAPTURE_CONFIG_VERSION,
        captureConditions: args.captureConditions ?? null,
        // 촬영 가능/점수 산출 가능/기준선 반영 가능의 분리 기록
        baselineEligibility: {
          recordQualityOk: qualityOk,
          ...baselineEligibleFeatures(args.measured, FEATURE_KEYS),
        },
        visualRawFeatures: visualRaw,
        visualReliability,
        qualitySummary: result.qualitySummary,
        // V3 snapshot: 기본/enhanced 구분, 카테고리, Vision 상태와 버전.
        // Vision 완료 시 analyzeStyleVision이 이 객체를 갱신한다.
        v3: {
          // canonical 적용 시 대표 점수는 학습형 점수다. localScore는
          // 기존 로컬 기본 점수를 그대로 보존해 비교·rollback 근거로 둔다.
          scoreKind: canonical || evaluation.engine === "vnext" ? ("learned" as const) : ("basic" as const),
          localScore: result.localScore,
          canonicalScore: canonical?.score ?? null,
          canonicalModelVersion: canonical?.modelVersion ?? null,
          canonicalArtifactSha256: canonical?.artifactSha256 ?? null,
          enhancedScore: null as number | null,
          categoryScores: {
            harmony: result.localCategories.harmony,
            skin: result.localCategories.skin,
            hairFraming: null as number | null,
            colorStyling: null as number | null,
            vibe: null as number | null,
          },
          skinSubScores: result.skinSubScores,
          visionAnalysisStatus: "skipped",
          rubricVersion: RUBRIC_VERSION,
          visionModelVersion: null as string | null,
          promptVersion: VISION_PROMPT_VERSION,
          baselineComparison: {
            conditionScore: result.dailyConditionScore,
            categories: result.categories,
            baselineDays: result.baselineDays,
          },
        },
        evaluation,
        alpha: result.alpha,
        categoryCoverage: result.categoryCoverage,
        baselineSnapshot: result.baseline
          ? {
              adaptive: result.baseline.adaptive,
              anchor: result.baseline.anchor,
              effectiveDays: result.baseline.effectiveDays,
              anchorDays: result.baseline.anchorDays,
              slotSplit: result.baseline.slotSplit,
              reliability: result.baseline.reliability,
              revision: currentBaselineRevision,
            }
          : null,
        scoringSnapshot: {
          geometry: result.components.geometry,
          appearance: result.components.appearance,
          condition: result.components.condition,
          weights: result.weights,
          fusionParameter: result.fusionParameter,
          rawScore: result.rawScore,
          bonus: result.bonus,
          finalScore,
          legacyScore: result.legacyScore,
          shapley: result.shapley,
          conditionUnavailableReason: result.conditionUnavailableReason,
        },
      };
      // 대표 점수: canonical 적용 시 학습형 점수, 아니면 로컬 재계산 점수.

      const values = {
        dateKey: args.dateKey,
        slot: args.slot,
        status: result.status,
        score: finalScore,
        // visual_score 컬럼은 V3에서 피부 표현(S_local) 점수를 담는다
        visualScore: result.localCategories.skin ?? result.score,
        conditionScore: result.dailyConditionScore,
        confidence: result.confidence,
        categories: JSON.stringify(result.categories),
        contributions: result.contributions ? JSON.stringify(result.contributions) : null,
        baselineDays: result.baselineDays,
        highlights: JSON.stringify(result.highlights.slice(0, 6)),
        improvementPoints: JSON.stringify(result.improvementPoints.slice(0, 6)),
        visualIndicators: JSON.stringify(result.visualIndicators),
        features: JSON.stringify(featureValues),
        qualityOk,
        algorithmVersion: evaluation.engine === "vnext" ? VNEXT_VERSION : ALGORITHM_VERSION,
        featureSchemaVersion: FEATURE_SCHEMA_VERSION,
        calibrationVersion: evaluation.calibrationVersion,
        capturedAt: args.capturedAt,
        timezone: args.timezone,
        snapshot: JSON.stringify(snapshot),
        measurementId: args.measurementId ?? null,
        payloadHash,
        modelVersion: evaluation.modelVersion,
        configVersion: CONFIG_VERSION,
        updatedAt: new Date(),
      };

      const preview = () => {
        if (args.measurementId && evaluation.imageSha256 && ctx.viewer?.museId) {
          const key = previewKey(ctx, args.measurementId);
          rememberPreview(key, reuse ? previewEntry!.evaluation : evaluation, payloadHash, reuse);
        }
        return parseRow({ ...values, score: finalScore!, id: 0, revision: 0, createdAt: new Date() }).record;
      };
      if (args.preview || finalScore == null) {
        const check = { ...preview(), score: finalScore };
        return {
          check, signedSnapshot: sign(check), replaced: false, keptExisting: false, clientScoreMismatch: false,
          anchorFormed: false, idempotentReplay: false, baselineRevision: currentBaselineRevision,
        };
      }
      // ---- 교체 정책 / revision 충돌 ----
      const [existing] = await db
        .select()
        .from(schema.checks)
        .where(eq(schema.checks.dateKey, args.dateKey));
      if (existing && args.expectedRevision != null &&
          args.expectedRevision !== existing.revision) {
        fail("REVISION_CONFLICT", "다른 측정이 먼저 저장됐어요. 기록을 새로고침해주세요.");
      }
      // 하루 대표 정책: 유효성 > coverage > 품질 > 최신 촬영. 점수 자체는
      // 교체 우선순위가 아니다 (selection bias 방지).
      if (existing && !args.forceReplace) {
        const existingParsed = parseRow(existing);
        const existingQuality = existingParsed.overallQuality;
        const existingCoverage =
          existingParsed.record.qualitySummary?.featureCoverage ?? 0;
        if (
          result.qualitySummary.overallQuality < existingQuality - 0.05 ||
          result.qualitySummary.featureCoverage < existingCoverage - 0.1
        ) {
          const candidate = preview();
          return {
            check: existingParsed.record,
            preview: candidate,
            signedSnapshot: sign(candidate),
            replaced: false,
            keptExisting: true,
            clientScoreMismatch:
              args.clientScore != null && args.clientScore !== finalScore,
            anchorFormed: false,
            idempotentReplay: false,
            baselineRevision: currentBaselineRevision,
          };
        }
      }

      // ---- anchor 형성 판정 (오늘 기록 포함, 초기 30일 창 고정) ----
      let anchorInsert: PersistedAnchor | null = null;
      if (!anchor) {
        const candidate: HistoryRow = {
          dateKey: args.dateKey,
          slot: args.slot,
          qualityOk,
          features: featureValues,
          featureReliability,
          featureSchemaVersion: FEATURE_SCHEMA_VERSION,
        };
        const withToday = [
          candidate,
          ...history.filter((h) => h.dateKey !== args.dateKey),
        ];
        const derived = extractBaseline(withToday, {
          todayKey: addDays(args.dateKey, 1),
          slot: args.slot,
        });
        if (derived.anchor && derived.anchorWindow) {
          anchorInsert = {
            stats: derived.anchor,
            days: derived.anchorDays,
            window: derived.anchorWindow,
          };
        }
      }

      /* 원자적 저장: checks upsert + anchor 형성 + baseline revision 증가를
       * revision guard가 걸린 단일 batch로 실행한다. guard 불일치 시 어떤
       * 문장도 적용되지 않는다 (읽기-계산-쓰기 경쟁 감지). */
      // expectedBaselineRevision을 생략한 호출도 계산 전에 읽은 revision을
      // guard로 사용한다. 어떤 호출 경로에서도 stale baseline으로 쓴
      // 결과가 guard 없이 저장되지 않는다.
      const expected = args.expectedBaselineRevision ?? currentBaselineRevision;
      const guard = sql`EXISTS (SELECT 1 FROM baseline_state WHERE id = 1 AND revision = ${expected})`;
      const nowMs = Date.now();
      const upsert = db.all<Record<string, unknown>>(sql`
        INSERT INTO checks (
          date_key, slot, status, score, visual_score, condition_score,
          confidence, categories, contributions, baseline_days, highlights,
          improvement_points, visual_indicators, features, quality_ok,
          algorithm_version, feature_schema_version, calibration_version,
          captured_at, timezone, snapshot, measurement_id, payload_hash,
          model_version, config_version, revision, created_at, updated_at
        )
        SELECT
          ${values.dateKey}, ${values.slot}, ${values.status}, ${values.score},
          ${values.visualScore}, ${values.conditionScore}, ${values.confidence},
          ${values.categories}, ${values.contributions}, ${values.baselineDays},
          ${values.highlights}, ${values.improvementPoints},
          ${values.visualIndicators}, ${values.features},
          ${values.qualityOk ? 1 : 0}, ${values.algorithmVersion},
          ${values.featureSchemaVersion}, ${values.calibrationVersion},
          ${values.capturedAt}, ${values.timezone}, ${values.snapshot},
          ${values.measurementId}, ${values.payloadHash}, ${values.modelVersion},
          ${values.configVersion}, 1, ${nowMs}, ${nowMs}
        WHERE ${guard}
        ON CONFLICT(date_key) DO UPDATE SET
          slot = excluded.slot, status = excluded.status, score = excluded.score,
          visual_score = excluded.visual_score,
          condition_score = excluded.condition_score,
          confidence = excluded.confidence, categories = excluded.categories,
          contributions = excluded.contributions,
          baseline_days = excluded.baseline_days, highlights = excluded.highlights,
          improvement_points = excluded.improvement_points,
          visual_indicators = excluded.visual_indicators,
          features = excluded.features, quality_ok = excluded.quality_ok,
          algorithm_version = excluded.algorithm_version,
          feature_schema_version = excluded.feature_schema_version,
          calibration_version = excluded.calibration_version,
          captured_at = excluded.captured_at, timezone = excluded.timezone,
          snapshot = excluded.snapshot, measurement_id = excluded.measurement_id,
          payload_hash = excluded.payload_hash,
          model_version = excluded.model_version,
          config_version = excluded.config_version,
          revision = checks.revision + 1, updated_at = excluded.updated_at
        WHERE ${guard}
        RETURNING *
      `);
      const statements: BatchItem<"sqlite">[] = [
        upsert as unknown as BatchItem<"sqlite">,
      ];
      if (reuse && evaluation.analysisKey) {
        statements.push(db.run(sql`
          INSERT INTO content_analyses (cache_key, result, created_at)
          SELECT ${evaluation.analysisKey}, ${JSON.stringify(reuse.result)}, ${nowMs}
          WHERE ${guard} AND EXISTS (SELECT 1 FROM checks WHERE measurement_id = ${args.measurementId}
            AND snapshot = ${values.snapshot})
        `) as unknown as BatchItem<"sqlite">);
      }
      if (existing?.measurementId && existing.measurementId !== args.measurementId) {
        statements.push(...removeAnalysisData(ctx, existing.measurementId, guard));
      }
      if (anchorInsert) {
        statements.push(
          db.run(sql`
            INSERT INTO anchor_baseline (id, snapshot, formed_at)
            SELECT 1, ${JSON.stringify(anchorInsert)}, ${nowMs}
            WHERE ${guard}
            ON CONFLICT(id) DO NOTHING
          `) as unknown as BatchItem<"sqlite">,
        );
      }
      statements.push(
        bumpRevisionStatement(ctx, expected) as unknown as BatchItem<"sqlite">,
      );
      if (reuse && previews.get(previewKey(ctx, args.measurementId!)) !== previewEntry) {
        fail("SNAPSHOT_CHANGED", "평가 기록이나 동의가 변경됐어요.");
      }
      const [first, ...rest] = statements;
      if (!first) fail("SAVE_FAILED", "기록을 저장하지 못했어요. 다시 시도해주세요.");
      let results: unknown[];
      try {
        results = await db.batch([first, ...rest]);
      } catch (e) {
        // measurement_id UNIQUE 경합: 동시 재전송이면 replay로 수렴시킨다
        if (args.measurementId && String(e).includes("measurement_id")) {
          const [prior] = await db
            .select()
            .from(schema.checks)
            .where(eq(schema.checks.measurementId, args.measurementId));
          if (prior && prior.payloadHash === payloadHash) {
            const check = parseRow(prior).record;
            requireExpectedAnalysis(check.evaluation);
            return {
              check,
              signedSnapshot: sign(check),
              replaced: false,
              keptExisting: false,
              clientScoreMismatch:
                args.clientScore != null && args.clientScore !== prior.score,
              anchorFormed: false,
              idempotentReplay: true,
              baselineRevision: await ensureBaselineState(ctx),
            };
          }
          fail("IDEMPOTENCY_CONFLICT", "같은 measurementId로 다른 측정 payload가 전송됐어요.");
        }
        throw e;
      }
      const rawRows = results[0] as Record<string, unknown>[];
      if (rawRows?.length && args.measurementId) {
        previews.delete(previewKey(ctx, args.measurementId));
        if (ctx.viewer?.museId && existing?.measurementId) {
          ctx.contentSnapshots?.invalidate(ctx.viewer.museId, existing.measurementId);
        }
      }
      if (!rawRows?.length) {
        // 동시 재전송 경합: 같은 measurementId+payload가 먼저 저장됐다면
        // 충돌이 아니라 idempotent replay로 수렴시킨다.
        if (args.measurementId) {
          const [prior] = await db
            .select()
            .from(schema.checks)
            .where(eq(schema.checks.measurementId, args.measurementId));
          if (prior && prior.payloadHash === payloadHash) {
            const check = parseRow(prior).record;
            requireExpectedAnalysis(check.evaluation);
            return {
              check,
              signedSnapshot: sign(check),
              replaced: false,
              keptExisting: false,
              clientScoreMismatch:
                args.clientScore != null && args.clientScore !== prior.score,
              anchorFormed: false,
              idempotentReplay: true,
              baselineRevision: await ensureBaselineState(ctx),
            };
          }
          if (prior) {
            fail("IDEMPOTENCY_CONFLICT", "같은 measurementId로 다른 측정 payload가 전송됐어요.");
          }
        }
        fail(
          "BASELINE_REVISION_CONFLICT",
          "기준선이 먼저 변경됐어요. 기록을 새로고침한 뒤 다시 저장해주세요.",
        );
      }
      const [row] = await db
        .select()
        .from(schema.checks)
        .where(eq(schema.checks.dateKey, args.dateKey));
      if (row && args.measurementId && row.measurementId !== args.measurementId) {
        fail("REVISION_CONFLICT", "다른 측정이 먼저 저장됐어요.");
      }
      if (!row) fail("SAVE_FAILED", "기록을 저장하지 못했어요. 다시 시도해주세요.");
      ctx.invalidateQueries();
      const check = parseRow(row).record;
      return {
        check,
        signedSnapshot: sign(check),
        replaced: existing != null,
        keptExisting: false,
        clientScoreMismatch:
          args.clientScore != null && args.clientScore !== finalScore,
        anchorFormed: anchorInsert != null,
        idempotentReplay: false,
        baselineRevision: currentBaselineRevision + 1,
      };
    },
  });

export const Actions = {
  listChecks: defineAction({
    description:
      "저장된 일별 얼굴 체크 기록을 dateKey 커서 페이지네이션으로 조회하고, 알림 설정과 anchor 기준선 정보를 함께 반환한다.",
    request: z
      .object({
        limit: z.number().int().positive().max(100).default(60),
        cursor: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      })
      .strict(),
    response: z.object({
      checks: z.array(checkRecord),
      nextCursor: z.string().nullable(),
      totalCount: z.number(),
      settings: settingsShape,
      anchor: anchorInfo,
      baselineRevision: z.number(),
      // 비소유자 호출은 데이터 없이 forbidden 상태만 반환한다 (fail-closed
      // 유지, 예상 가능한 상태를 서버 오류로 만들지 않음).
      forbidden: z.boolean(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return {
          checks: [],
          nextCursor: null,
          totalCount: 0,
          settings: { alarmEnabled: false, alarmSlot: "morning" as const },
          anchor: null,
          baselineRevision: 0,
          forbidden: true,
        };
      }
      const db = ctx.db<typeof schema>();
      const conds = [];
      if (args.cursor) conds.push(lt(schema.checks.dateKey, args.cursor));
      if (args.from) conds.push(gte(schema.checks.dateKey, args.from));
      if (args.to) conds.push(lte(schema.checks.dateKey, args.to));
      const rows = await db
        .select()
        .from(schema.checks)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(schema.checks.dateKey))
        .limit(args.limit + 1);
      const page = rows.slice(0, args.limit);
      const [countRow] = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.checks)
        .where(conds.length ? and(...conds) : undefined);
      const [setting] = await db
        .select()
        .from(schema.settings)
        .where(eq(schema.settings.id, 1));
      const anchor = await loadAnchor(ctx);
      const baselineRevision = await ensureBaselineState(ctx);
      return {
        baselineRevision,
        checks: page.map((r) => parseRow(r).record),
        nextCursor:
          rows.length > args.limit ? (page[page.length - 1]?.dateKey ?? null) : null,
        totalCount: countRow?.n ?? 0,
        settings: {
          alarmEnabled: setting?.alarmEnabled ?? false,
          alarmSlot: setting?.alarmSlot ?? "morning",
        },
        anchor: anchor
          ? {
              days: anchor.days,
              windowStart: anchor.window.start,
              windowEnd: anchor.window.end,
            }
          : null,
        forbidden: false,
      };
    },
  }),

  evaluateCheck,
  saveCheck: defineAction({
    ...evaluateCheck,
    response: evaluateCheck.response.extend({ check: checkRecord }),
    async handler(ctx, args) {
      const result = await evaluateCheck.handler(ctx, args);
      if (result.check.score == null) return fail("INSUFFICIENT_COVERAGE", "평가 범위가 부족해 기록할 수 없어요.");
      return { ...result, check: { ...result.check, score: result.check.score } };
    },
  }),

  deleteCheck: defineAction({
    description: "저장된 일별 얼굴 체크 기록 하나를 삭제한다. anchor 창 안의 기록이면 anchor도 무효화한다.",
    request: z.object({ id: z.number().int().positive() }).strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await ensureBaselineState(ctx);
      const [row] = await db
        .select()
        .from(schema.checks)
        .where(eq(schema.checks.id, args.id));
      if (row) {
        const anchor = await loadAnchor(ctx);
        const inAnchorWindow =
          anchor && row.dateKey >= anchor.window.start && row.dateKey <= anchor.window.end;
        const statements: BatchItem<"sqlite">[] = [
          db.delete(schema.checks).where(eq(schema.checks.id, args.id)) as unknown as BatchItem<"sqlite">,
        ];
        if (row.measurementId) {
          if (ctx.viewer?.museId) ctx.contentSnapshots?.invalidate(ctx.viewer.museId, row.measurementId);
          previews.delete(previewKey(ctx, row.measurementId));
          statements.push(...removeAnalysisData(ctx, row.measurementId));
        }
        if (inAnchorWindow) {
          statements.push(
            db.delete(schema.anchorBaseline).where(eq(schema.anchorBaseline.id, 1)) as unknown as BatchItem<"sqlite">,
          );
        }
        statements.push(bumpRevisionStatement(ctx, null) as unknown as BatchItem<"sqlite">);
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  resetChecks: defineAction({
    description:
      "모든 얼굴 체크 기록, 개인 기준선(anchor), preference·실험 파생 데이터를 삭제한다.",
    request: z.object({}).strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await ensureBaselineState(ctx);
      clearPreviews(ctx);
      await db.batch([
        db.delete(schema.checks),
        db.delete(schema.anchorBaseline),
        db.delete(schema.preferencePairs),
        db.delete(schema.experimentMeasurements),
        db.delete(schema.experimentPairs),
        db.delete(schema.experimentConfigs),
        // canonical inference 결과와 장기기록 사진·비교 파생 데이터도
        // 전체 삭제 범위에 포함한다 (계정 삭제 시에도 동일 경로 사용).
        db.delete(schema.canonicalInferenceResults),
        db.delete(schema.longtermComparisons),
        db.delete(schema.longtermPhotos),
        db.delete(schema.viralChallenges),
        db.delete(schema.viralFriendEvals),
        db.delete(schema.contentAnalyses),
        bumpRevisionStatement(ctx, null),
      ] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  resetAnchor: defineAction({
    description:
      "장기 anchor 기준선만 명시적으로 재설정한다. 다음 저장 때 초기 30일 창 기록으로 다시 형성된다.",
    request: z.object({}).strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await ensureBaselineState(ctx);
      await db.batch([
        db.delete(schema.anchorBaseline).where(eq(schema.anchorBaseline.id, 1)),
        bumpRevisionStatement(ctx, null),
      ] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  exportChecks: defineAction({
    description: "개인 체크 기록 전체를 JSON 또는 CSV 문자열로 내보낸다.",
    request: z.object({ format: z.enum(["json", "csv"]) }).strict(),
    response: z.object({
      format: z.enum(["json", "csv"]),
      content: z.string(),
      count: z.number(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const all: CheckRecordOut[] = [];
      let cursor: string | undefined;
      for (;;) {
        const rows = await db
          .select()
          .from(schema.checks)
          .where(cursor ? lt(schema.checks.dateKey, cursor) : undefined)
          .orderBy(desc(schema.checks.dateKey))
          .limit(100);
        if (!rows.length) break;
        all.push(...rows.map((r) => parseRow(r).record));
        cursor = rows[rows.length - 1]?.dateKey;
        if (rows.length < 100) break;
      }
      all.reverse();
      if (args.format === "json") {
        const prefRows = await db
          .select()
          .from(schema.preferencePairs)
          .orderBy(asc(schema.preferencePairs.id));
        const canonicalRows = await db
          .select()
          .from(schema.canonicalInferenceResults)
          .orderBy(asc(schema.canonicalInferenceResults.createdAt));
        const longtermPhotoRows = await db
          .select()
          .from(schema.longtermPhotos)
          .orderBy(asc(schema.longtermPhotos.createdAt));
        const longtermComparisonRows = await db
          .select()
          .from(schema.longtermComparisons)
          .orderBy(asc(schema.longtermComparisons.createdAt));
        return {
          format: args.format,
          count: all.length,
          content: JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              checks: all,
              contentAnalyses: (await db.select().from(schema.contentAnalyses)).map(r => {
                const raw = parseJsonField(r.result, null).value;
                const saved = contentResultSchema.safeParse(raw);
                return { cacheKey: r.cacheKey, createdAt: r.createdAt,
                  ...(saved.success ? saved.data : { analysis: raw }) };
              }),
              canonicalInferenceResults: canonicalRows.map((r) => ({
                measurementId: r.measurementId,
                status: r.status,
                score: r.score,
                result: parseJsonField(r.result, null).value,
                modelSha256: r.modelSha256,
                artifactSha256: r.artifactSha256,
                createdAt: r.createdAt,
              })),
              // 사진 원본 base64는 export에 포함하지 않고 메타데이터만.
              longtermPhotos: longtermPhotoRows.map((r) => ({
                id: r.id,
                kind: r.kind,
                datePrecision: r.datePrecision,
                dateKey: r.dateKey,
                sha256: r.sha256,
                width: r.width,
                height: r.height,
                revision: r.revision,
                createdAt: r.createdAt,
              })),
              longtermComparisons: longtermComparisonRows.map((r) => ({
                id: r.id,
                questionId: r.questionId,
                pastPhotoId: r.pastPhotoId,
                currentPhotoId: r.currentPhotoId,
                modelVersion: r.modelVersion,
                result: parseJsonField(r.result, null).value,
                createdAt: r.createdAt,
              })),
              preferencePairs: prefRows.map((r) => ({
                id: r.id,
                choice: r.choice,
                featuresA: parseJsonField(r.featuresA, {}).value,
                featuresB: parseJsonField(r.featuresB, {}).value,
                algorithmVersion: r.algorithmVersion,
                featureSchemaVersion: r.featureSchemaVersion,
                createdAt: r.createdAt.toISOString(),
              })),
            },
            null,
            2,
          ),
        };
      }
      const cols = [
        "dateKey", "slot", "status", "score", "visualScore", "conditionScore",
        "confidence", "baselineDays", "qualityOk", "algorithmVersion",
        ...FEATURE_KEYS.map((k) => `feature.${k}`),
      ];
      const esc = (v: unknown) => {
        const s = v == null ? "" : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [cols.join(",")];
      for (const c of all) {
        lines.push(
          cols
            .map((col) =>
              col.startsWith("feature.")
                ? esc(c.features[col.slice(8)])
                : esc(c[col as keyof CheckRecordOut]),
            )
            .join(","),
        );
      }
      return { format: args.format, count: all.length, content: lines.join("\n") };
    },
  }),

  savePreferencePair: defineAction({
    description:
      "동의 기반 pairwise preference(두 사진의 파생 feature와 선택)를 저장한다. 사진은 받지 않는다.",
    request: z
      .object({
        consent: z.literal(true),
        choice: z.enum(["a", "b", "tie"]),
        featuresA: z.record(z.string().max(40), z.number().finite()),
        featuresB: z.record(z.string().max(40), z.number().finite()),
        algorithmVersion: z.string().min(1).max(40),
        featureSchemaVersion: z.string().min(1).max(40),
      })
      .strict(),
    response: z.object({ ok: z.boolean(), pairCount: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      if (args.algorithmVersion !== ALGORITHM_VERSION)
        fail("UNSUPPORTED_ALGORITHM_VERSION", "지원하지 않는 알고리즘 버전이에요.");
      if (args.featureSchemaVersion !== FEATURE_SCHEMA_VERSION)
        fail("UNSUPPORTED_FEATURE_SCHEMA", "지원하지 않는 feature 스키마 버전이에요.");
      const clean = (raw: Record<string, number>): Record<string, number> => {
        if (Object.keys(raw).length > FEATURE_KEYS.length)
          fail("PAYLOAD_TOO_LARGE", "feature 개수가 허용 범위를 넘었어요.");
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(raw)) {
          if (!FEATURE_DEFS[k]) fail("UNKNOWN_FEATURE", `허용되지 않은 feature예요: ${k}`);
          if (!isValidFeatureValue(k, v))
            fail("FEATURE_OUT_OF_RANGE", `feature 값이 유효 범위 밖이에요: ${k}`);
          out[k] = v;
        }
        return out;
      };
      await db.insert(schema.preferencePairs).values({
        choice: args.choice,
        featuresA: JSON.stringify(clean(args.featuresA)),
        featuresB: JSON.stringify(clean(args.featuresB)),
        algorithmVersion: args.algorithmVersion,
        featureSchemaVersion: args.featureSchemaVersion,
        createdAt: new Date(),
      });
      const [countRow] = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.preferencePairs);
      ctx.invalidateQueries();
      return { ok: true, pairCount: countRow?.n ?? 0 };
    },
  }),

  getPreferenceModel: defineAction({
    description:
      "저장된 preference 쌍으로 Bradley–Terry 모델을 학습해 상태(미적용 여부 포함)를 반환한다.",
    request: z.object({}).strict(),
    response: z.object({
      pairCount: z.number(),
      usablePairs: z.number(),
      beta: z.number(),
      applied: z.boolean(),
      inSampleAccuracy: z.number().nullable(),
      reason: z.string(),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return {
          pairCount: 0,
          usablePairs: 0,
          beta: 0,
          applied: false,
          inSampleAccuracy: null,
          reason: "소유자만 접근할 수 있어요.",
        };
      }
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.preferencePairs)
        .orderBy(asc(schema.preferencePairs.id))
        .limit(2000);
      const pairs: PreferencePair[] = rows.map((r) => ({
        choice: r.choice,
        featuresA: parseJsonField<Record<string, number>>(r.featuresA, {}).value,
        featuresB: parseJsonField<Record<string, number>>(r.featuresB, {}).value,
      }));
      const model = trainPreferenceModel(pairs);
      return {
        pairCount: model.pairCount,
        usablePairs: model.usablePairs,
        beta: model.beta,
        applied: model.applied,
        inSampleAccuracy: model.inSampleAccuracy,
        reason: model.reason,
      };
    },
  }),

  deletePreferences: defineAction({
    description: "preference 쌍과 개인화 파생 데이터를 모두 삭제한다.",
    request: z.object({}).strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.preferencePairs);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveExperimentMeasurements: defineAction({
    description:
      "개발자 평가 실험 측정을 일일 기록·기준선과 분리된 실험 테이블에 저장한다. 서버가 기준선 snapshot과 점수를 재계산하며 사진은 받지 않는다.",
    request: z
      .object({
        sessionId: sessionIdSchema,
        experimentType: experimentTypeSchema,
        measurements: z.array(experimentMeasurementInput).min(1).max(50),
      })
      .strict(),
    response: z.object({
      saved: z.number(),
      replayed: z.number(),
      measurements: z.array(experimentMeasurementSchema),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const cache = new Map();
      const prepared: PreparedExperiment[] = [];
      for (const input of args.measurements) {
        prepared.push(
          await prepareExperimentMeasurement(
            ctx,
            args.sessionId,
            args.experimentType,
            input,
            cache,
          ),
        );
      }
      const out = await insertExperimentMeasurements(ctx, prepared);
      ctx.invalidateQueries();
      return out;
    },
  }),

  saveExperimentPair: defineAction({
    description:
      "Pairwise preference 실험의 두 측정과 선택을 실험 테이블에 저장한다. 동의가 필요하고 사진은 받지 않는다.",
    request: z
      .object({
        sessionId: sessionIdSchema,
        consent: z.literal(true),
        choice: z.enum(["a", "b", "tie"]),
        a: experimentMeasurementInput,
        b: experimentMeasurementInput,
      })
      .strict(),
    response: z.object({
      saved: z.number(),
      replayed: z.number(),
      measurements: z.array(experimentMeasurementSchema),
      pair: experimentPairSchema,
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      if (args.a.measurementId === args.b.measurementId) {
        fail("DUPLICATE_MEASUREMENT_ID", "비교할 두 측정의 ID가 같아요.");
      }
      const db = ctx.db<typeof schema>();
      const [existingPair] = await db
        .select()
        .from(schema.experimentPairs)
        .where(
          and(
            eq(schema.experimentPairs.sessionId, args.sessionId),
            eq(schema.experimentPairs.measurementIdA, args.a.measurementId),
            eq(schema.experimentPairs.measurementIdB, args.b.measurementId),
          ),
        );
      if (existingPair && existingPair.choice !== args.choice) {
        fail("IDEMPOTENCY_CONFLICT", "같은 비교 쌍에 다른 선택이 이미 저장돼 있어요.");
      }
      const cache = new Map();
      const prepared = [
        await prepareExperimentMeasurement(ctx, args.sessionId, "pairwise_preference", args.a, cache),
        await prepareExperimentMeasurement(ctx, args.sessionId, "pairwise_preference", args.b, cache),
      ];
      const pairStatement = db
        .insert(schema.experimentPairs)
        .values({
          sessionId: args.sessionId,
          measurementIdA: args.a.measurementId,
          measurementIdB: args.b.measurementId,
          choice: args.choice,
          createdAt: new Date(),
        })
        .onConflictDoNothing() as unknown as BatchItem<"sqlite">;
      const out = await insertExperimentMeasurements(ctx, prepared, [pairStatement]);
      const [pairRow] = await db
        .select()
        .from(schema.experimentPairs)
        .where(
          and(
            eq(schema.experimentPairs.sessionId, args.sessionId),
            eq(schema.experimentPairs.measurementIdA, args.a.measurementId),
            eq(schema.experimentPairs.measurementIdB, args.b.measurementId),
          ),
        );
      if (!pairRow) fail("SAVE_FAILED", "비교 선택을 저장하지 못했어요.");
      if (pairRow.choice !== args.choice) {
        fail("IDEMPOTENCY_CONFLICT", "같은 비교 쌍에 다른 선택이 이미 저장돼 있어요.");
      }
      ctx.invalidateQueries();
      return {
        ...out,
        pair: {
          id: pairRow.id,
          sessionId: pairRow.sessionId,
          measurementIdA: pairRow.measurementIdA,
          measurementIdB: pairRow.measurementIdB,
          choice: pairRow.choice,
          createdAt: pairRow.createdAt.toISOString(),
        },
      };
    },
  }),

  listExperiments: defineAction({
    description:
      "실험 측정과 pairwise 선택을 조회한다. 일일 기록·기준선과는 분리된 데이터다.",
    request: z
      .object({
        limit: z.number().int().positive().max(500).default(500),
        cursorId: z.number().int().positive().optional(),
        experimentType: experimentTypeSchema.optional(),
        sessionId: sessionIdSchema.optional(),
      })
      .strict(),
    response: z.object({
      measurements: z.array(experimentMeasurementSchema),
      pairs: z.array(experimentPairSchema),
      totalCount: z.number(),
      nextCursorId: z.number().nullable(),
      corruptCount: z.number(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const conds = [];
      if (args.cursorId) conds.push(sql`${schema.experimentMeasurements.id} < ${args.cursorId}`);
      if (args.experimentType)
        conds.push(eq(schema.experimentMeasurements.experimentType, args.experimentType));
      if (args.sessionId)
        conds.push(eq(schema.experimentMeasurements.sessionId, args.sessionId));
      const rows = await db
        .select()
        .from(schema.experimentMeasurements)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(schema.experimentMeasurements.id))
        .limit(args.limit + 1);
      const page = rows.slice(0, args.limit);
      const measurements: ExperimentMeasurementOut[] = [];
      let corruptCount = 0;
      for (const row of page) {
        const parsed = parseExperimentRow(row);
        if (parsed) measurements.push(parsed);
        else corruptCount++;
      }
      const [countRow] = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.experimentMeasurements)
        .where(
          args.experimentType || args.sessionId
            ? and(
                ...(args.experimentType
                  ? [eq(schema.experimentMeasurements.experimentType, args.experimentType)]
                  : []),
                ...(args.sessionId
                  ? [eq(schema.experimentMeasurements.sessionId, args.sessionId)]
                  : []),
              )
            : undefined,
        );
      const pairRows = await db
        .select()
        .from(schema.experimentPairs)
        .where(
          args.sessionId
            ? eq(schema.experimentPairs.sessionId, args.sessionId)
            : undefined,
        )
        .orderBy(desc(schema.experimentPairs.id))
        .limit(2000);
      return {
        measurements,
        pairs: pairRows.map((r) => ({
          id: r.id,
          sessionId: r.sessionId,
          measurementIdA: r.measurementIdA,
          measurementIdB: r.measurementIdB,
          choice: r.choice,
          createdAt: r.createdAt.toISOString(),
        })),
        totalCount: countRow?.n ?? 0,
        nextCursorId:
          rows.length > args.limit ? (page[page.length - 1]?.id ?? null) : null,
        corruptCount,
      };
    },
  }),

  deleteExperiments: defineAction({
    description:
      "실험 측정과 pairwise 선택을 삭제한다. sessionId를 주면 해당 세션만, 없으면 전체 실험 데이터를 삭제한다. 일일 기록은 건드리지 않는다.",
    request: z.object({ sessionId: sessionIdSchema.optional() }).strict(),
    response: z.object({ deletedMeasurements: z.number(), deletedPairs: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [mCount] = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.experimentMeasurements)
        .where(
          args.sessionId
            ? eq(schema.experimentMeasurements.sessionId, args.sessionId)
            : undefined,
        );
      const [pCount] = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.experimentPairs)
        .where(
          args.sessionId
            ? eq(schema.experimentPairs.sessionId, args.sessionId)
            : undefined,
        );
      await db.batch([
        args.sessionId
          ? db.delete(schema.experimentPairs).where(eq(schema.experimentPairs.sessionId, args.sessionId))
          : db.delete(schema.experimentPairs),
        args.sessionId
          ? db.delete(schema.experimentMeasurements).where(eq(schema.experimentMeasurements.sessionId, args.sessionId))
          : db.delete(schema.experimentMeasurements),
      ] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
      ctx.invalidateQueries();
      return {
        deletedMeasurements: mCount?.n ?? 0,
        deletedPairs: pCount?.n ?? 0,
      };
    },
  }),

  exportExperiments: defineAction({
    description:
      "실험 결과를 JSON(측정·쌍·configuration·분석 요약) 또는 CSV(측정 표)로 내보낸다.",
    request: z.object({ format: z.enum(["json", "csv"]) }).strict(),
    response: z.object({
      format: z.enum(["json", "csv"]),
      content: z.string(),
      count: z.number(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const { measurements, pairs, corruptCount } = await loadAllExperiments(ctx);
      if (args.format === "csv") {
        return {
          format: args.format,
          count: measurements.length,
          content: measurementsToCsv(measurements),
        };
      }
      const db = ctx.db<typeof schema>();
      const configRows = await db
        .select()
        .from(schema.experimentConfigs)
        .orderBy(asc(schema.experimentConfigs.id));
      const prefRows = await db
        .select()
        .from(schema.preferencePairs)
        .orderBy(asc(schema.preferencePairs.id));
      const analysis = analyzeExperiments(measurements, {
        pairs,
        preferencePairs: prefRows.map((r) => ({
          choice: r.choice,
          featuresA: parseJsonField<Record<string, number>>(r.featuresA, {}).value,
          featuresB: parseJsonField<Record<string, number>>(r.featuresB, {}).value,
        })),
      });
      return {
        format: args.format,
        count: measurements.length,
        content: JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            note: "실험 데이터는 일일 대표 기록·개인 기준선과 분리되어 있으며 원본 사진은 포함되지 않습니다.",
            corruptCount,
            measurements,
            pairs,
            configs: configRows.map((r) => ({
              id: r.id,
              name: r.name,
              params: parseJsonField(r.params, {}).value,
              createdAt: r.createdAt.toISOString(),
              updatedAt: r.updatedAt.toISOString(),
            })),
            analysis: {
              overview: analysis.overview,
              sessions: analysis.sessions,
              determinism: analysis.determinism,
              features: analysis.features,
              calibration: analysis.calibration,
              legacyComparison: analysis.legacyComparison,
              preference: {
                experimentHybrid: analysis.preference.experimentHybrid,
                experimentLegacy: analysis.preference.experimentLegacy,
              },
              conditionSensitivity: analysis.conditionSensitivity,
              covariateCorrelations: analysis.covariateCorrelations,
              correlations: analysis.correlations,
            },
          },
          null,
          2,
        ),
      };
    },
  }),

  saveExperimentConfig: defineAction({
    description:
      "실험용 스코어링 파라미터 configuration을 이름으로 저장한다. 프로덕션 기본값에는 적용되지 않는다.",
    request: z
      .object({
        name: z.string().trim().min(1).max(60),
        params: scoringParamsSchema,
      })
      .strict(),
    response: z.object({
      config: z.object({
        id: z.number(),
        name: z.string(),
        params: scoringParamsSchema,
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const allowed = new Set([...FEATURE_KEYS, ...Object.keys(VISUAL_RANGES)]);
      for (const k of Object.keys(args.params.featureWeightMultipliers ?? {})) {
        if (!allowed.has(k)) fail("UNKNOWN_FEATURE", `허용되지 않은 feature예요: ${k}`);
      }
      const resolved = resolveScoringParams(args.params as ScoringParams);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.experimentConfigs)
        .values({
          name: args.name,
          params: JSON.stringify(resolved),
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.experimentConfigs.name,
          set: { params: JSON.stringify(resolved), updatedAt: new Date() },
        })
        .returning();
      if (!row) fail("SAVE_FAILED", "실험 configuration을 저장하지 못했어요.");
      ctx.invalidateQueries();
      return {
        config: {
          id: row.id,
          name: row.name,
          params: parseJsonField(row.params, {}).value as z.infer<typeof scoringParamsSchema>,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        },
      };
    },
  }),

  listExperimentConfigs: defineAction({
    description: "저장된 실험용 파라미터 configuration 목록을 조회한다.",
    request: z.object({}).strict(),
    response: z.object({
      configs: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          params: scoringParamsSchema,
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.experimentConfigs)
        .orderBy(desc(schema.experimentConfigs.updatedAt))
        .limit(100);
      return {
        configs: rows.map((r) => ({
          id: r.id,
          name: r.name,
          params: parseJsonField(r.params, {}).value as z.infer<typeof scoringParamsSchema>,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  deleteExperimentConfig: defineAction({
    description: "실험용 파라미터 configuration 하나를 삭제한다.",
    request: z.object({ id: z.number().int().positive() }).strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.experimentConfigs)
        .where(eq(schema.experimentConfigs.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listPreferencePairs: defineAction({
    description:
      "저장된 pairwise preference 파생 쌍을 평가 지표 계산용으로 조회한다. 사진은 포함되지 않는다.",
    request: z.object({}).strict(),
    response: z.object({
      pairs: z.array(
        z.object({
          choice: z.enum(["a", "b", "tie"]),
          featuresA: z.record(z.string(), z.number()),
          featuresB: z.record(z.string(), z.number()),
        }),
      ),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.preferencePairs)
        .orderBy(asc(schema.preferencePairs.id))
        .limit(2000);
      return {
        pairs: rows.map((r) => ({
          choice: r.choice,
          featuresA: parseJsonField<Record<string, number>>(r.featuresA, {}).value,
          featuresB: parseJsonField<Record<string, number>>(r.featuresB, {}).value,
        })),
      };
    },
  }),

  analyzeStyleVision: defineAction({
    description:
      "촬영 전 명시적으로 동의한 경우에만 얼굴·스타일 ROI 사진을 플랫폼 멀티모달 모델로 분석해 rubric 기반 Vision 카테고리 참고값과 스타일링 조언을 반환한다. 사진은 저장하지 않으며, enhancedScore는 snapshot에 별도 참고값으로만 보관하고 기록의 대표 점수(score/scoreKind)는 덮어쓰지 않는다.",
    request: z
      .object({
        consent: z.literal(true),
        measurementId: z.string().min(8).max(80),
        image: z.object({
          dataBase64: z.string().min(100).max(2_000_000),
          mimeType: z.string(),
        }),
        faceImage: z
          .object({
            dataBase64: z.string().min(100).max(2_000_000),
            mimeType: z.string(),
          })
          .nullable()
          .optional(),
        referenceImage: z
          .object({
            dataBase64: z.string().min(100).max(2_000_000),
            mimeType: z.string(),
          })
          .nullable()
          .optional(),
        occasion: z.string().max(40).nullable().optional(),
        desiredStyle: z.string().max(60).nullable().optional(),
        makeup: z.boolean().nullable().optional(),
        /** 개인화 맥락 (occasion/desiredVibe·선호/제외·메이크업 선호·가용 시간) */
        stylingContext: stylingContextSchema.nullable().optional(),
        scoreSummary: z.string().max(1500).optional(),
        /** 기록이 없는 세션(수정 후 재촬영 등) 표시용 로컬 카테고리.
         * 저장된 기록이 있으면 서버 재계산값이 우선한다. */
        localCategories: z
          .object({
            harmony: z.number().min(0).max(100).nullable(),
            skin: z.number().min(0).max(100).nullable(),
          })
          .optional(),
      })
      .strict(),
    response: z.object({
      advisorVersion: z.string(),
      rubricVersion: z.string(),
      visionModelVersion: z.string(),
      promptVersion: z.string(),
      advice: appearanceAdviceSchema,
      rubric: z.record(
        z.string(),
        z.object({
          subCriteria: z.array(
            z.object({
              key: z.string(),
              label: z.string(),
              level: z.number().int().min(0).max(4).nullable(),
              evidence: z.string(),
            }),
          ),
          confidence: z.number(),
          limitations: z.array(z.string()),
        }),
      ),
      categoryScores: z.object({
        harmony: z.number().nullable(),
        skin: z.number().nullable(),
        hairFraming: z.number().nullable(),
        colorStyling: z.number().nullable(),
        vibe: z.number().nullable(),
      }),
      enhancedScore: z.number().nullable(),
      complete: z.boolean(),
      visionStatus: z.enum(["ready", "partial", "cancelled"]),
      persisted: z.boolean(),
      record: checkRecord.nullable(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const claimKey = `${ctx.viewer?.museId ?? ""}:${args.measurementId}`;
      const active = visionInFlight.get(claimKey);
      if (active && Date.now() - active.startedAt < VISION_CLAIM_STALE_MS) {
        fail("VISION_IN_PROGRESS", "같은 측정의 Vision 분석이 이미 진행 중이에요.");
      }
      const claim = { startedAt: Date.now(), cancelled: false };
      visionInFlight.set(claimKey, claim);
      try {
        const result = await runVisionAnalysis(ctx, args);
        if (claim.cancelled) return fail("VISION_CANCELLED", "동의가 철회되어 Vision 분석을 중단했어요.");
        return result;
      } finally {
        if (visionInFlight.get(claimKey) === claim) visionInFlight.delete(claimKey);
      }

      async function runVisionAnalysis(
        ctx: Ctx,
        args: {
          consent: true;
          measurementId: string;
          image: { dataBase64: string; mimeType: string };
          faceImage?: { dataBase64: string; mimeType: string } | null;
          referenceImage?: { dataBase64: string; mimeType: string } | null;
          occasion?: string | null;
          desiredStyle?: string | null;
          makeup?: boolean | null;
          stylingContext?: StylingContextInput | null;
          scoreSummary?: string;
          localCategories?: {
            harmony: number | null;
            skin: number | null;
          };
        },
      ) {
      const db = ctx.db<typeof schema>();
      const storedProfile = await loadStylingProfile(ctx);
      const legacyContext = {
        occasion: args.occasion ?? null,
        desiredStyle: args.desiredStyle ?? null,
        makeup: args.makeup ?? null,
      };

      // 멱등성: 같은 measurementId로 이미 완료된 Vision 결과가 있으면
      // 모델을 다시 호출하지 않고 저장된 결과를 반환한다.
      if (args.measurementId) {
        const [prior] = await db
          .select()
          .from(schema.checks)
          .where(eq(schema.checks.measurementId, args.measurementId));
        if (prior) {
          const snap = parseJsonField<Record<string, unknown> | null>(
            prior.snapshot,
            null,
          ).value;
          const v3 =
            snap && typeof snap.v3 === "object" && snap.v3
              ? (snap.v3 as Record<string, unknown>)
              : null;
          if (
            v3 &&
            v3.visionAnalysisStatus === "ready" &&
            v3.rubric &&
            v3.advice &&
            v3.categoryScores
          ) {
            const record = parseRow(prior).record;
            return {
              advisorVersion: ADVISOR_VERSION,
              rubricVersion: RUBRIC_VERSION,
              visionModelVersion: VISION_MODEL_VERSION,
              promptVersion: VISION_PROMPT_VERSION,
              advice: personalizeAdvice(
                v3.advice as AppearanceAdviceOut,
                storedProfile,
                args.stylingContext,
                legacyContext,
              ),
              rubric: v3.rubric as VisionRubric,
              categoryScores: record.categoryScores ?? {
                harmony: null, skin: null, hairFraming: null,
                colorStyling: null, vibe: null,
              },
              enhancedScore: record.enhancedScore,
              complete: true,
              visionStatus: "ready" as const,
              persisted: true,
              record,
            };
          }
          if (v3 && v3.visionAnalysisStatus === "cancelled") {
            fail("VISION_CANCELLED", "동의가 철회되어 Vision 분석을 중단했어요.");
          }
        }
      }

      // 이미지 총량 캡: 장당 상한(스키마)과 별도로 합계를 제한한다.
      const totalImageChars =
        args.image.dataBase64.length +
        (args.faceImage?.dataBase64.length ?? 0) +
        (args.referenceImage?.dataBase64.length ?? 0);
      if (totalImageChars > 4_500_000) {
        fail("PAYLOAD_TOO_LARGE", "Vision 이미지 총량이 너무 커요.");
      }

      // DB claim: 저장된 기록이 있으면 pending/partial/failed ->
      // running 전이를 revision guard로 원자적으로 수행한다. 이미
      // running이고 신선하면 동시 중복 호출로 거부한다 (SEC-05).
      let claimRevision: number | null = null;
      let claimRowId: number | null = null;
      {
        const [row] = await db
          .select()
          .from(schema.checks)
          .where(eq(schema.checks.measurementId, args.measurementId));
        if (row) {
          const snap = parseJsonField<Record<string, unknown> | null>(
            row.snapshot,
            null,
          ).value;
          const v3 =
            snap && typeof snap.v3 === "object" && snap.v3
              ? (snap.v3 as Record<string, unknown>)
              : null;
          if (snap && v3) {
            const status = v3.visionAnalysisStatus;
            if (claim.cancelled || status === "cancelled") {
              return fail("VISION_CANCELLED", "동의가 철회되어 Vision 분석을 중단했어요.");
            }
            const claimedAt =
              typeof v3.visionClaimedAt === "number" ? v3.visionClaimedAt : 0;
            if (
              status === "running" &&
              Date.now() - claimedAt < VISION_CLAIM_STALE_MS
            ) {
              fail(
                "VISION_IN_PROGRESS",
                "같은 측정의 Vision 분석이 이미 진행 중이에요.",
              );
            }
            const nextSnap = {
              ...snap,
              v3: {
                ...v3,
                visionAnalysisStatus: "running",
                visionClaimedAt: Date.now(),
              },
            };
            const claimed = await db
              .update(schema.checks)
              .set({
                snapshot: JSON.stringify(nextSnap),
                revision: sql`${schema.checks.revision} + 1`,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.checks.id, row.id),
                  eq(schema.checks.revision, row.revision),
                ),
              )
              .returning();
            if (!claimed.length) {
              fail(
                "VISION_IN_PROGRESS",
                "같은 측정의 Vision 분석이 이미 진행 중이에요.",
              );
            }
            claimRowId = row.id;
            claimRevision = row.revision + 1;
          }
        }
      }

      const images: {
        dataBase64: string;
        mimeType: "image/jpeg" | "image/png";
        caption: string;
      }[] = [];
      const pushImage = (
        img: { dataBase64: string; mimeType: string },
        caption: string,
      ) => {
        if (img.mimeType !== "image/jpeg" && img.mimeType !== "image/png") {
          fail("INVALID_IMAGE", "JPEG 또는 PNG 이미지만 분석할 수 있어요.");
        }
        images.push({
          dataBase64: img.dataBase64,
          mimeType: img.mimeType as "image/jpeg" | "image/png",
          caption,
        });
      };
      pushImage(args.image, "현재 모습 (Style ROI: 얼굴·헤어·목선·상의 일부)");
      if (args.faceImage) {
        pushImage(args.faceImage, "현재 모습 (Face ROI: 얼굴 중심 확대)");
      }
      if (args.referenceImage) {
        pushImage(args.referenceImage, "사용자가 평소 잘 나왔다고 생각하는 참고 사진");
      }
      const contextLines = [
        ...buildStylingContextPromptLines(
          args.stylingContext,
          storedProfile,
          legacyContext,
        ),
        args.makeup === true
          ? "사용자 신고: 현재 메이크업 한 상태"
          : args.makeup === false
            ? "사용자 신고: 현재 메이크업 안 한 상태 (화장을 강요하지 말 것)"
            : null,
        args.scoreSummary
          ? `로컬 정량 측정 요약 (기본 분석, 이 값을 바꾸지 말 것): ${args.scoreSummary}`
          : null,
        args.referenceImage
          ? "마지막 이미지는 참고 사진이다. 같은 부위를 비교해 오늘 달라진 점을 설명하라."
          : "참고 사진은 없다. 평소 모습과의 비교는 정량 측정 요약 범위에서만 하라.",
      ]
        .filter(Boolean)
        .join("\n");

      const rubricCategorySchema = (keys: string[]) =>
        z.object({
          subCriteria: z
            .array(
              z.object({
                key: z.enum(keys as [string, ...string[]]),
                level: z.number().int().min(0).max(4).nullable(),
                evidence: z.string().max(300),
              }),
            )
            .min(1)
            .max(3),
          confidence: z.number().min(0).max(1),
          limitations: z.array(z.string().max(300)).max(4),
        });
      const visionOutputSchema = z.object({
        advice: appearanceAdviceSchema.omit({
          personalizedRecommendations: true,
        }),
        rubric: z.object({
          harmony: rubricCategorySchema(RUBRIC_SUB_CRITERIA.harmony.map((c) => c.key)),
          skin: rubricCategorySchema(RUBRIC_SUB_CRITERIA.skin.map((c) => c.key)),
          hairFraming: rubricCategorySchema(RUBRIC_SUB_CRITERIA.hairFraming.map((c) => c.key)),
          colorStyling: rubricCategorySchema(RUBRIC_SUB_CRITERIA.colorStyling.map((c) => c.key)),
          vibe: rubricCategorySchema(RUBRIC_SUB_CRITERIA.vibe.map((c) => c.key)),
        }),
      });
      const rubricGuide = (
        Object.entries(RUBRIC_SUB_CRITERIA) as [
          NeujohCategoryKey,
          { key: string; label: string }[],
        ][]
      )
        .map(
          ([cat, subs]) =>
            `- ${cat}: ${subs.map((sub) => `${sub.key}(${sub.label})`).join(", ")}`,
        )
        .join("\n");

      let output: z.infer<typeof visionOutputSchema>;
      try {
        output = await ctx.inference.complete(
        [
          "첨부한 현재 모습 사진을 보고 (1) 영역별 rubric 평가와 (2) 외출 직전 바로 수정할 수 있는 스타일링 조언을 구조화해 반환하라.",
          "",
          contextLines,
          "",
          "Rubric 세부 기준:",
          rubricGuide,
          "",
          "Rubric 규칙:",
          "- 각 세부 기준에 0~4 level을 매긴다. 0=조화가 매우 제한적, 1=개선 여지가 큼, 2=일반적으로 조화로움, 3=높은 수준의 조화, 4=해당 스타일에서 매우 뛰어난 조화.",
          "- level 2가 보통의 좋은 상태다. 모든 항목에 3~4를 주지 마라. level 4는 드물어야 한다.",
          "- 정보가 부족한 세부 기준(예: 상의가 안 보임, 헤어가 프레임 밖)은 0점이 아니라 level=null로 둔다.",
          "- 각 level에는 사진에서 실제로 관찰한 근거(evidence)를 쓴다. 근거 없는 점수를 만들지 않는다.",
          "- 표정의 자연스러움·미소 여부는 매력 평가 기준이 아니다. 무표정·미소·시크한 표정 어느 쪽도 가산·감점하지 않는다.",
          "- 특정 얼굴형·피부색·성별 표현·획일적인 미적 이상을 기준으로 삼지 않는다. 특징적인 이목구비와 개성 있는 스타일링도 높게 평가할 수 있다.",
          "- 피부색의 밝기 자체, 화장 여부, 특정 스타일 자체를 가산·감점 기준으로 쓰지 않는다.",
          "- 배경, 고가의 의류, 사진 필터, 카메라 성능이 점수를 지배하지 않게 한다.",
          "- 로컬 측정에서 국소 붉은기·잡티가 확인됐다는 요약이 있으면 skin rubric에서 이를 근거 없이 무시하지 않는다.",
          "- confidence는 검증된 확률이 아니라 근거 충분성 heuristic(0..1)이다.",
          "",
          "조언 규칙:",
          "- 이미지에서 실제로 관찰되는 것만 말한다. 착장이 보이지 않으면 outfitVisible=false로 두고 옷 색상을 지어내지 않는다.",
          "- 부위별(눈썹, 눈매, 눈 밑, 볼, 입술, 턱·하관, 헤어스타일, 착장 조화)로 observation, visualEffect, evidence를 쓴다.",
          "- 추천은 지금 상태에서 최소 수정으로 가능한 것만: 립 컬러(스와치 hex 포함), 헤어(묶기/풀기/가르마/옆머리 등 현재 길이에서 가능한 것), 메이크업 조정, 착장 조화, 그루밍.",
          "- 추천 category는 hair·skin·brow·makeup·lip·grooming·fashion 중 하나를 쓴다. 각 추천에 observation(관찰), reason(인상에 미치는 영향), recommendation(수정 행동), expectedVisualEffect(기대 효과), personalizationReason, evidenceConfidence를 채운다.",
          "- 확인되지 않은 특징을 단정하지 말고, 기준선 정보가 없으면 평소 대비 변화를 만들지 마라. 제외 카테고리와 메이크업 관심 없음 설정은 반드시 지킨다.",
          "- 시술·성형·다이어트·장기 피부 관리·건강 상태 추정은 제안하지 않는다. 누구에게나 맞는 일반 조언을 피한다.",
          "- 조명·자동 노출·화이트밸런스 영향 가능성은 limitations에 적는다. 단일 사진으로 퍼스널 컬러를 확정하지 않는다.",
          "- 모든 텍스트는 한국어로, 부정적 외모 표현 없이 구체적으로 쓴다.",
        ].join("\n"),
        {
          schema: visionOutputSchema,
          system:
            "너는 개인 스타일링 어드바이저이자 시각 인상 평가자다. 느좋력은 현재 얼굴과 스타일링이 얼마나 매력적이고 조화로우며 감각적인 인상을 주는지를 뜻한다. 평소 대비 컨디션이나 건강 상태가 아니다. rubric level과 관찰 근거만 반환하고 전체 점수는 만들지 않는다.",
          images,
          timeout_secs: 50,
        },
        );
      } catch (e) {
        // 실패 시 claim을 failed로 풀어 재시도를 허용한다. 분석 중
        // 동의 철회(cancelled)가 있었다면 revision이 달라 건드리지 않는다.
        if (claimRowId != null && claimRevision != null) {
          const [current] = await db
            .select()
            .from(schema.checks)
            .where(eq(schema.checks.id, claimRowId));
          if (current && current.revision === claimRevision) {
            const snap = parseJsonField<Record<string, unknown> | null>(
              current.snapshot,
              null,
            ).value;
            const v3 =
              snap && typeof snap.v3 === "object" && snap.v3
                ? (snap.v3 as Record<string, unknown>)
                : null;
            if (snap && v3 && v3.visionAnalysisStatus === "running") {
              await db
                .update(schema.checks)
                .set({
                  snapshot: JSON.stringify({
                    ...snap,
                    v3: { ...v3, visionAnalysisStatus: "failed" },
                  }),
                  revision: sql`${schema.checks.revision} + 1`,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(schema.checks.id, claimRowId),
                    eq(schema.checks.revision, claimRevision),
                  ),
                );
            }
          }
        }
        throw e;
      }

      const labelOf = (cat: NeujohCategoryKey, key: string) =>
        RUBRIC_SUB_CRITERIA[cat].find((c) => c.key === key)?.label ?? key;
      const rubric = Object.fromEntries(
        (Object.keys(RUBRIC_SUB_CRITERIA) as NeujohCategoryKey[]).map((cat) => [
          cat,
          {
            subCriteria: output.rubric[cat].subCriteria.map((sub) => ({
              key: sub.key,
              label: labelOf(cat, sub.key),
              level: sub.level as VisionRubric[NeujohCategoryKey]["subCriteria"][number]["level"],
              evidence: sub.evidence,
            })),
            confidence: output.rubric[cat].confidence,
            limitations: output.rubric[cat].limitations,
          },
        ]),
      ) as VisionRubric;
      const advice = personalizeAdvice(
        {
          ...output.advice,
          recommendations: [...output.advice.recommendations].sort(
            (a, b) => b.priority - a.priority,
          ),
        },
        storedProfile,
        args.stylingContext,
        legacyContext,
      );

      // canonical 적용: 저장된 기록이 있으면 로컬 H·S를 서버가 snapshot
      // feature에서 재계산한다 (클라이언트가 보낸 점수를 신뢰하지 않음).
      let local = args.localCategories ?? { harmony: null, skin: null };
      let persisted = false;
      let record: CheckRecordOut | null = null;
      let visionStatus: "ready" | "partial" | "cancelled" = "partial";

      if (args.measurementId) {
        const [row] = await db
          .select()
          .from(schema.checks)
          .where(eq(schema.checks.measurementId, args.measurementId));
        if (row && row.algorithmVersion === ALGORITHM_VERSION) {
          const snap = parseJsonField<Record<string, unknown> | null>(
            row.snapshot,
            null,
          ).value;
          const v3 =
            snap && typeof snap.v3 === "object" && snap.v3
              ? (snap.v3 as Record<string, unknown>)
              : null;
          if (v3 && (claim.cancelled || v3.visionAnalysisStatus === "cancelled" || row.revision !== claimRevision)) {
            return fail("VISION_CANCELLED", "평가 기록이나 동의가 변경됐어요.");
          }
          if (snap && v3) {
            const visualRaw =
              typeof snap.visualRawFeatures === "object" && snap.visualRawFeatures
                ? (snap.visualRawFeatures as Record<string, unknown>)
                : {};
            const visualRel =
              typeof snap.visualReliability === "object" && snap.visualReliability
                ? (snap.visualReliability as Record<string, unknown>)
                : {};
            const featRel =
              typeof snap.featureReliability === "object" && snap.featureReliability
                ? (snap.featureReliability as Record<string, unknown>)
                : {};
            const visual: Partial<Record<VisualKey, MeasuredFeature>> = {};
            for (const k of Object.keys(VISUAL_RANGES) as VisualKey[]) {
              const v = visualRaw[k];
              visual[k] = {
                value: isNum(v) ? v : null,
                reliability: isNum(visualRel[k]) ? (visualRel[k] as number) : 0,
                valid: isNum(v),
                reasons: [],
              };
            }
            const measured: Record<string, MeasuredFeature> = {};
            const feats =
              typeof snap.features === "object" && snap.features
                ? (snap.features as Record<string, unknown>)
                : {};
            for (const k of FEATURE_KEYS) {
              const v = feats[k];
              measured[k] = {
                value: isNum(v) ? v : null,
                reliability: isNum(featRel[k]) ? (featRel[k] as number) : 0,
                valid: isNum(v) && isValidFeatureValue(k, v),
                reasons: [],
              };
            }
            const recomputed = computeLocalCategories(visual, measured);
            local = { harmony: recomputed.harmony, skin: recomputed.skin };
            const combined = combineVisionScore(local, rubric);
            visionStatus = combined.complete ? "ready" : "partial";
            const nextSnap = {
              ...snap,
              v3: {
                ...v3,
                // 대표 점수 종류는 그대로 유지한다 (learned 포함). Vision
                // 완료 여부와 무관하게 enhanced로 승격하지 않는다.
                scoreKind:
                  v3.scoreKind === "legacy"
                    ? "legacy"
                    : v3.scoreKind === "learned"
                      ? "learned"
                      : "basic",
                localCategories: local,
                enhancedScore: combined.enhancedScore,
                categoryScores: combined.categories,
                visionCategories: combined.visionCategories,
                generalizedScore: combined.generalizedScore,
                visionAnalysisStatus: visionStatus,
                rubricVersion: RUBRIC_VERSION,
                visionModelVersion: VISION_MODEL_VERSION,
                promptVersion: VISION_PROMPT_VERSION,
                rubric,
                advice,
                visionCompletedAt: Date.now(),
              },
            };
            // revision guard: 동시 저장과 경합하면 적용하지 않고 현재 기록 반환.
            // 기준선 revision은 건드리지 않는다 (Vision이 기준선을 중복 갱신하지 않음).
            const updated = await db
              .update(schema.checks)
              .set({
                // 대표 점수(score/status)는 덮어쓰지 않는다.
                // enhancedScore·categoryScores는 snapshot 별도 필드에만 둔다.
                snapshot: JSON.stringify(nextSnap),
                revision: sql`${schema.checks.revision} + 1`,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.checks.id, row.id),
                  eq(schema.checks.revision, row.revision),
                ),
              )
              .returning();
            if (!updated.length) return fail("SNAPSHOT_CHANGED", "평가 기록이나 동의가 변경됐어요.");
            persisted = true;
            record = parseRow(updated[0] as CheckRow).record;
            ctx.invalidateQueries();
            return {
              advisorVersion: ADVISOR_VERSION,
              rubricVersion: RUBRIC_VERSION,
              visionModelVersion: VISION_MODEL_VERSION,
              promptVersion: VISION_PROMPT_VERSION,
              advice,
              rubric,
              categoryScores: combined.categories,
              enhancedScore: combined.enhancedScore,
              complete: combined.complete,
              visionStatus,
              persisted,
              record,
            };
          }
        }
      }

      // 기록이 없는 세션: 표시용 결합만 수행하고 저장하지 않는다
      const combined = combineVisionScore(local, rubric);
      return {
        advisorVersion: ADVISOR_VERSION,
        rubricVersion: RUBRIC_VERSION,
        visionModelVersion: VISION_MODEL_VERSION,
        promptVersion: VISION_PROMPT_VERSION,
        advice,
        rubric,
        categoryScores: combined.categories,
        enhancedScore: combined.enhancedScore,
        complete: combined.complete,
        visionStatus: combined.complete ? ("ready" as const) : ("partial" as const),
        persisted: false,
        record: null,
      };
      }
    },
  }),


  analyzeStyleVisionLite: defineAction({
    description:
      "경량 VLM 단일 호출 엔진(neujoh-vlm-1.0.0, feature flag). 이미지 1장으로 카테고리 rubric 평가와 스타일링 추천을 한 번에 받아 서버가 점수를 계산한다. 기존 기록의 대표 점수는 덮어쓰지 않고 snapshot.vlm에 버전과 함께 보관한다. 촬영 전 명시적 동의 필수, 사진은 저장하지 않는다.",
    request: z
      .object({
        consent: z.literal(true),
        measurementId: z.string().min(8).max(80),
        image: z.object({
          dataBase64: z.string().min(100).max(2_000_000),
          mimeType: z.string(),
        }),
        gender: z.enum(["male", "female"]),
        occasion: z.string().max(40).nullable().optional(),
        desiredStyle: z.string().max(60).nullable().optional(),
        stylingContext: stylingContextSchema.nullable().optional(),
      })
      .strict(),
    response: z.object({
      algorithmVersion: z.string(),
      promptVersion: z.string(),
      rubricVersion: z.string(),
      assessable: z.boolean(),
      complete: z.boolean(),
      /** 완전한 VLM 느좋력 (4영역 모두 평가 시에만) */
      score: z.number().nullable(),
      /** 부분 평가 참고값 — 완전한 점수와 구분 표시 */
      partialScore: z.number().nullable(),
      categoryScores: z.object({
        harmony: z.number().nullable(),
        skin: z.number().nullable(),
        styling: z.number().nullable(),
        vibe: z.number().nullable(),
      }),
      strongestPoint: z.string(),
      improvementPoint: z.string().nullable(),
      recommendations: z.array(
        z.object({
          category: z.string(),
          observation: z.string(),
          action: z.string(),
          reason: z.string(),
          estimatedSeconds: z.number().nullable(),
          colorHex: z.string().optional(),
        }),
      ),
      limitations: z.array(z.string()),
      persisted: z.boolean(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png") {
        fail("INVALID_IMAGE", "JPEG 또는 PNG 이미지만 분석할 수 있어요.");
      }
      const claimKey = `${ctx.viewer?.museId ?? ""}:vlm:${args.measurementId}`;
      const active = visionInFlight.get(claimKey);
      if (active && Date.now() - active.startedAt < VISION_CLAIM_STALE_MS) {
        fail("VISION_IN_PROGRESS", "같은 측정의 Vision 분석이 이미 진행 중이에요.");
      }
      const claim = { startedAt: Date.now(), cancelled: false };
      visionInFlight.set(claimKey, claim);
      try {
        const db = ctx.db<typeof schema>();
        const storedProfile = await loadStylingProfile(ctx);
        // 멱등성: 같은 measurementId의 완료된 VLM 결과가 있으면 재호출하지 않는다.
        const [prior] = await db
          .select()
          .from(schema.checks)
          .where(eq(schema.checks.measurementId, args.measurementId));
        const priorSnap = prior
          ? parseJsonField<Record<string, unknown> | null>(prior.snapshot, null).value
          : null;
        const priorVlm =
          priorSnap && typeof priorSnap.vlm === "object" && priorSnap.vlm
            ? (priorSnap.vlm as Record<string, unknown>)
            : null;
        if (claim.cancelled) return fail("VISION_CANCELLED", "동의가 철회되어 Vision 분석을 중단했어요.");
        if (priorVlm && priorVlm.status === "ready" && priorVlm.result) {
          return priorVlm.result as {
            algorithmVersion: string; promptVersion: string; rubricVersion: string;
            assessable: boolean; complete: boolean; score: number | null;
            partialScore: number | null;
            categoryScores: { harmony: number | null; skin: number | null; styling: number | null; vibe: number | null };
            strongestPoint: string; improvementPoint: string | null;
            recommendations: { category: string; observation: string; action: string; reason: string; estimatedSeconds: number | null; colorHex?: string }[];
            limitations: string[]; persisted: boolean;
          };
        }
        if (priorVlm && priorVlm.status === "cancelled") {
          fail("VISION_CANCELLED", "동의가 철회되어 Vision 분석을 중단했어요.");
        }
        const resolved = resolveStylingContext(storedProfile, args.stylingContext, {
          occasion: args.occasion ?? null,
          desiredStyle: args.desiredStyle ?? null,
          makeup: null,
        });
        const { system, prompt } = buildVlmPrompt({
          gender: args.gender,
          preferredCategories: resolved.context.preferredCategories,
          excludedCategories: resolved.context.excludedCategories,
          occasion: resolved.context.occasion ?? args.occasion ?? null,
          desiredVibe: resolved.context.desiredVibe ?? args.desiredStyle ?? null,
          makeupPreference: resolved.context.makeupPreference ?? null,
        });
        const scoreSchema = z.number().min(0).max(10).nullable();
        const outputSchema = z.object({
          assessable: z.boolean(),
          scores: z.object({
            harmony: scoreSchema,
            skin: scoreSchema,
            styling: scoreSchema,
            vibe: scoreSchema,
          }),
          observations: z.object({
            strongestPoint: z.string().max(300),
            improvementPoint: z.string().max(300).nullable(),
          }),
          recommendations: z
            .array(
              z.object({
                category: z.string().max(40),
                observation: z.string().max(300),
                action: z.string().max(300),
                reason: z.string().max(300),
                estimatedSeconds: z.number().min(0).max(3600).nullable(),
                colorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
              }),
            )
            .max(3),
          limitations: z.array(z.string().max(300)).max(4),
        });
        const raw = await ctx.inference.complete(prompt, {
          schema: outputSchema,
          system,
          images: [
            {
              dataBase64: args.image.dataBase64,
              mimeType: args.image.mimeType as "image/jpeg" | "image/png",
              caption: "현재 모습 (얼굴·헤어·상의 포함)",
            },
          ],
          timeout_secs: 30,
        });
        if (claim.cancelled) return fail("VISION_CANCELLED", "동의가 철회되어 Vision 분석을 중단했어요.");
        const evaluation = normalizeVisionEvaluation(raw);
        if (!evaluation) fail("VISION_FAILED", "AI 맞춤 분석 결과를 해석하지 못했어요.");
        const scored = computeVlmScore(evaluation);
        const result = {
          algorithmVersion: VLM_ALGORITHM_VERSION,
          promptVersion: VLM_PROMPT_VERSION,
          rubricVersion: VLM_RUBRIC_VERSION,
          assessable: evaluation.assessable,
          complete: scored.complete,
          score: scored.score,
          partialScore: scored.partialScore,
          categoryScores: scored.categoryScores,
          strongestPoint: evaluation.observations.strongestPoint,
          improvementPoint: evaluation.observations.improvementPoint,
          recommendations: evaluation.recommendations,
          limitations: evaluation.limitations,
          persisted: false,
        };
        // 저장된 기록이 있으면 snapshot.vlm에만 보관한다. 대표 점수와
        // 기준선은 건드리지 않는다 (버전 간 점수 혼합 방지, rollback 가능).
        if (prior && priorSnap) {
          const nextSnap = {
            ...priorSnap,
            vlm: {
              status: "ready",
              algorithmVersion: VLM_ALGORITHM_VERSION,
              promptVersion: VLM_PROMPT_VERSION,
              rubricVersion: VLM_RUBRIC_VERSION,
              evaluation,
              result: { ...result, persisted: true },
              completedAt: Date.now(),
            },
          };
          const updated = await db
            .update(schema.checks)
            .set({
              snapshot: JSON.stringify(nextSnap),
              revision: sql`${schema.checks.revision} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.checks.id, prior.id),
                eq(schema.checks.revision, prior.revision),
              ),
            )
            .returning();
          if (!updated.length) return fail("SNAPSHOT_CHANGED", "평가 기록이나 동의가 변경됐어요.");
          result.persisted = true;
          ctx.invalidateQueries();
        }
        if (claim.cancelled) return fail("VISION_CANCELLED", "동의가 철회되어 Vision 분석을 중단했어요.");
        return result;
      } finally {
        if (visionInFlight.get(claimKey) === claim) visionInFlight.delete(claimKey);
      }
    },
  }),

  cancelVisionAnalysis: defineAction({
    description: "AI 맞춤 동의 철회 시 분석만 삭제하고 측정 당시의 규칙 점수를 복원한다.",
    request: z.union([
      z.object({ withdrawAll: z.literal(true) }).strict(),
      z.object({ measurementId: z.string().min(8).max(80) }).strict(),
    ]),
    response: z.object({ ok: z.boolean(), applied: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const measurementId = "measurementId" in args ? args.measurementId : undefined;
      if (measurementId) {
        if (ctx.viewer?.museId) ctx.contentSnapshots?.invalidate(ctx.viewer.museId, measurementId);
        previews.delete(previewKey(ctx, measurementId));
      } else {
        clearPreviews(ctx);
      }

      const ownerPrefix = `${ctx.viewer?.museId ?? ""}:`;
      for (const [key, claim] of visionInFlight) {
        const matches = measurementId
          ? key === ownerPrefix + measurementId || key === ownerPrefix + "vlm:" + measurementId
          : key.startsWith(ownerPrefix);
        if (matches) claim.cancelled = true;
      }

      // 같은 트랜잭션 안에서 최신 snapshot을 읽는다. 분석이 먼저 저장됐으면
      // 그 점수를 복원하고, 철회가 먼저 끝났으면 이전 revision의 쓰기를 차단한다.
      const scoring = sql`json_extract(snapshot, '$.evaluation.scoring')`;
      // 손상된 혼합 기록은 임의 점수로 대체하지 않는다. score의 NOT NULL 제약이 batch를 롤백한다.
      const ruleScore = sql`CASE WHEN json_type(snapshot, '$.evaluation.scoring.ruleScore') IN ('integer', 'real')
        AND json_extract(snapshot, '$.evaluation.scoring.ruleScore') BETWEEN 0 AND 100
        THEN json_extract(snapshot, '$.evaluation.scoring.ruleScore') END`;
      const hybrid = sql`json_extract(snapshot, '$.evaluation.scoring.scoringMode') = 'hybrid'`;
      const restored = sql`json_set(json(${JSON.stringify(ruleOnlyScore(null, ""))}),
        '$.ruleScore', ${ruleScore}, '$.finalScore', ${ruleScore},
        '$.scoringVersion', json_extract(${scoring}, '$.scoringVersion'),
        '$.configVersion', json_extract(${scoring}, '$.configVersion'))`;
      const cleaned = sql`json_remove(snapshot, '$.evaluation.analysisKey', '$.vlm',
        '$.v3.visionCategories', '$.v3.generalizedScore', '$.v3.visionModelVersion',
        '$.v3.visionCompletedAt', '$.v3.visionClaimedAt', '$.v3.rubric', '$.v3.advice',
        '$.v3.enhancedScore')`;
      const withoutVision = sql`CASE
        WHEN json_extract(snapshot, '$.v3.visionAnalysisStatus') IN ('ready', 'partial')
          OR json_extract(snapshot, '$.v3.visionCategories') IS NOT NULL
        THEN json_set(${cleaned}, '$.v3.visionAnalysisStatus', 'cancelled',
          '$.v3.categoryScores', json_extract(snapshot, '$.v3.localCategories'))
        WHEN json_extract(snapshot, '$.v3.visionAnalysisStatus') IN ('running', 'pending')
        THEN json_set(${cleaned}, '$.v3.visionAnalysisStatus', 'cancelled')
        ELSE ${cleaned} END`;
      const scope = measurementId ? eq(schema.checks.measurementId, measurementId) : undefined;
      const prefix = measurementId ? measurementId + ":" : "";
      const cacheScope = measurementId ? sql`substr(cache_key, 1, ${prefix.length}) = ${prefix}` : undefined;
      // 대결에는 측정 ID가 없으므로 혼합 점수의 비교 식별자로만 공유 정보를 정리한다.
      const hybridShare = (model: typeof schema.viralChallenges.modelVersion | typeof schema.viralChallenges.challengerModelVersion) =>
        sql`CASE WHEN json_valid(${model}) THEN json_extract(${model}, '$[1]') LIKE '["hybrid",%' END`;
      const statements: BatchItem<"sqlite">[] = [
        db.update(schema.checks).set({
          score: sql`CASE WHEN json_valid(snapshot) THEN CASE WHEN ${hybrid} THEN ${ruleScore} ELSE score END ELSE score END`,
          snapshot: sql`CASE WHEN NOT json_valid(snapshot) THEN snapshot
            WHEN ${hybrid} OR json_extract(${scoring}, '$.vlmStatus') IN ('complete', 'partial', 'unassessable')
            THEN json_set(${withoutVision},
              '$.evaluation.score', ${ruleScore}, '$.scoringSnapshot.finalScore', ${ruleScore},
              '$.evaluation.scoring', json(${restored}))
            ELSE ${withoutVision} END`,
          revision: sql`revision + 1`,
          updatedAt: new Date(),
        }).where(scope),
        db.delete(schema.contentAnalyses).where(cacheScope),
        bumpRevisionStatement(ctx, null),
      ] as unknown as BatchItem<"sqlite">[];
      if (!measurementId) {
        statements.push(
          db.delete(schema.viralChallenges).where(hybridShare(schema.viralChallenges.modelVersion)) as unknown as BatchItem<"sqlite">,
          db.update(schema.viralChallenges).set({
            challengerScore: null, challengerTags: null, challengerStyleId: null, challengerSelfEstimate: null,
            challengerModelVersion: null, challengerCalibrationVersion: null, challengerConsent: false,
          }).where(hybridShare(schema.viralChallenges.challengerModelVersion)) as unknown as BatchItem<"sqlite">,
        );
      }
      const [first, ...rest] = statements;
      await db.batch([first!, ...rest]);
      ctx.invalidateQueries();
      return { ok: true, applied: true };
    },
  }),

  getProfile: defineAction({
    description:
      "개인화 스타일링 프로필을 조회한다. 미설정이면 profile=null을 반환한다.",
    request: z.object({}).strict(),
    response: z.object({ profile: stylingProfileSchema.nullable() }),
    async handler(ctx) {
      requireOwner(ctx);
      return { profile: await loadStylingProfile(ctx) };
    },
  }),

  saveProfile: defineAction({
    description:
      "개인화 스타일링 프로필을 저장한다. 선호와 제외가 겹치면 제외가 우선한다.",
    request: z.object({ profile: stylingProfileInputSchema }).strict(),
    response: z.object({ profile: stylingProfileSchema }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const profile = await saveStylingProfile(ctx, args.profile);
      // normalizeStylingProfile은 유효한 프로필 입력에 null을 반환하지 않는다.
      return { profile: profile as StylingProfile };
    },
  }),

  submitRecommendationFeedback: defineAction({
    description:
      "추천 피드백을 반영한다. exclude만 제외 카테고리에 반영하고, helpful/not_helpful은 카테고리 가중만 조정한다 (1회 거절로 영구 차단하지 않음).",
    request: z
      .object({
        category: stylingCategorySchema,
        kind: z.enum(["helpful", "not_helpful", "exclude"]),
      })
      .strict(),
    response: z.object({ profile: stylingProfileSchema }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const current = await loadStylingProfile(ctx);
      const next = applyRecommendationFeedback(current, args.category, args.kind);
      const profile = await saveStylingProfile(ctx, next);
      return { profile: profile as StylingProfile };
    },
  }),

  deletePersonalization: defineAction({
    description:
      "개인화 프로필과 피드백 가중을 삭제한다. 알림 설정과 측정 기록은 보존한다.",
    request: z.object({}).strict(),
    response: z.object({ profile: z.null() }),
    async handler(ctx) {
      requireOwner(ctx);
      await saveStylingProfile(ctx, null);
      return { profile: null };
    },
  }),

  saveSettings: defineAction({
    description: "랜덤 체크 알림 설정(활성화 여부와 시간대)을 저장한다.",
    request: settingsShape,
    response: z.object({ settings: settingsShape }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.settings)
        .values({ id: 1, alarmEnabled: args.alarmEnabled, alarmSlot: args.alarmSlot })
        .onConflictDoUpdate({
          target: schema.settings.id,
          set: { alarmEnabled: args.alarmEnabled, alarmSlot: args.alarmSlot },
        })
        .returning();
      ctx.invalidateQueries();
      return {
        settings: {
          alarmEnabled: row?.alarmEnabled ?? args.alarmEnabled,
          alarmSlot: row?.alarmSlot ?? args.alarmSlot,
        },
      };
    },
  }),
  // ---- 학습형 엔진 관리자 (Training Studio) ----
  // 서버측 관리자 게이트는 standalone/app.ts의 TRAINING_ACTIONS가 담당한다
  // (ADMIN_USER_IDS 또는 staging/dev). 여기서는 owner 검증 + 입력 검증.
  // 원본 이미지는 받지 않는다: imageRef 참조 + embedding 파생 벡터만.

  listTrainingSamples: defineAction({
    description: "관리자 학습 샘플 목록 (embedding 제외 요약).",
    request: z.object({}).strict(),
    response: z.object({
      samples: z.array(
        z.object({
          id: z.string(),
          imageRef: z.string(),
          subjectGroupId: z.string(),
          gender: z.enum(["male", "female"]),
          aestheticTier: z.string(),
          styleTags: z.array(z.string()),
          sourceType: z.string(),
          usagePermission: z.string(),
          hasEmbedding: z.boolean(),
          createdAt: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trainingSamples)
        .orderBy(asc(schema.trainingSamples.createdAt));
      return {
        samples: rows.map((r) => ({
          id: r.id,
          imageRef: r.imageRef,
          subjectGroupId: r.subjectGroupId,
          gender: r.gender,
          aestheticTier: r.aestheticTier,
          styleTags: safeJsonArray(r.styleTags),
          sourceType: r.sourceType,
          usagePermission: r.usagePermission,
          hasEmbedding: r.embedding != null,
          createdAt: r.createdAt,
        })),
      };
    },
  }),

  registerTrainingSample: defineAction({
    description:
      "학습 샘플 등록. 학습 이용 권한이 확보된 사진만 허용하며 권한 근거를 필수로 기록한다.",
    request: z
      .object({
        id: z.string().trim().min(1).max(120),
        imageRef: z.string().trim().min(1).max(500),
        subjectGroupId: z.string().trim().min(1).max(120),
        gender: z.enum(["male", "female"]),
        aestheticTier: z.enum([
          "exceptional",
          "high",
          "ordinary",
          "needs_styling",
          "unlabeled",
        ]),
        styleTags: z.array(z.string().trim().min(1).max(40)).max(20),
        sourceType: z.string().trim().min(1).max(80),
        usagePermission: z.string().trim().min(1).max(300),
        embedding: z
          .array(z.number().finite())
          .length(LEARNED_ENCODER_DIM)
          .nullable(),
        localFeatures: z
          .record(z.string().max(40), z.number().finite().nullable())
          .nullable(),
      })
      .strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.trainingSamples)
        .values({
          id: args.id,
          imageRef: args.imageRef,
          subjectGroupId: args.subjectGroupId,
          gender: args.gender,
          aestheticTier: args.aestheticTier,
          styleTags: JSON.stringify(args.styleTags),
          sourceType: args.sourceType,
          usagePermission: args.usagePermission,
          embedding: args.embedding ? JSON.stringify(args.embedding) : null,
          localFeatures: args.localFeatures
            ? JSON.stringify(args.localFeatures)
            : null,
          embeddingVersion: args.embedding ? LEARNED_ENCODER_ID : null,
          featureVersion: args.localFeatures
            ? LEARNED_FEATURE_SCHEMA_VERSION
            : null,
          createdAt: Date.now(),
        })
        .onConflictDoUpdate({
          target: schema.trainingSamples.id,
          set: {
            imageRef: args.imageRef,
            subjectGroupId: args.subjectGroupId,
            gender: args.gender,
            aestheticTier: args.aestheticTier,
            styleTags: JSON.stringify(args.styleTags),
            sourceType: args.sourceType,
            usagePermission: args.usagePermission,
            embedding: args.embedding ? JSON.stringify(args.embedding) : null,
            localFeatures: args.localFeatures
              ? JSON.stringify(args.localFeatures)
              : null,
          },
        });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteTrainingSample: defineAction({
    description: "학습 샘플과 관련 pairwise 라벨 삭제.",
    request: z.object({ id: z.string().min(1).max(120) }).strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.trainingPairs)
        .where(eq(schema.trainingPairs.sampleAId, args.id));
      await db
        .delete(schema.trainingPairs)
        .where(eq(schema.trainingPairs.sampleBId, args.id));
      await db
        .delete(schema.trainingSamples)
        .where(eq(schema.trainingSamples.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveTrainingPair: defineAction({
    description: "관리자 pairwise 라벨 저장 (1=A, 0.5=비슷, 0=B).",
    request: z
      .object({
        sampleAId: z.string().min(1).max(120),
        sampleBId: z.string().min(1).max(120),
        label: z.union([z.literal(0), z.literal(0.5), z.literal(1)]),
      })
      .strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      if (args.sampleAId === args.sampleBId)
        throw new Error("INVALID_INPUT: 같은 샘플끼리는 비교할 수 없어요.");
      const db = ctx.db<typeof schema>();
      await db.insert(schema.trainingPairs).values({
        sampleAId: args.sampleAId,
        sampleBId: args.sampleBId,
        label: args.label,
        createdAt: Date.now(),
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listTrainingPairs: defineAction({
    description: "pairwise 라벨 목록과 active learning 제안 쌍.",
    request: z.object({}).strict(),
    response: z.object({
      pairs: z.array(
        z.object({
          sampleAId: z.string(),
          sampleBId: z.string(),
          label: z.number(),
        }),
      ),
      suggested: z.array(
        z.object({ aId: z.string(), bId: z.string(), gap: z.number() }),
      ),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const pairs = await db.select().from(schema.trainingPairs);
      const samples = await db.select().from(schema.trainingSamples);
      const active = await activeLearnedArtifact(db);
      const scored = samples
        .filter((s) => s.embedding != null)
        .map((s) => {
          const emb = safeJsonNumberArray(s.embedding);
          const z = active && emb
            ? (scoreWithArtifact(active, emb, {}, s.gender)?.z ?? 0)
            : 0;
          return { id: s.id, z };
        });
      const existing = new Set(
        pairs.map((p) => `${p.sampleAId}|${p.sampleBId}`),
      );
      return {
        pairs: pairs.map((p) => ({
          sampleAId: p.sampleAId,
          sampleBId: p.sampleBId,
          label: p.label,
        })),
        suggested: suggestLearnedPairs(scored, existing, 20),
      };
    },
  }),

  trainLearnedModel: defineAction({
    description:
      "등록된 embedding+라벨로 prototype/linear/mlp 학습해 artifact를 registry에 저장한다. 활성화는 별도 액션.",
    request: z
      .object({
        architecture: z.enum(["prototype", "linear", "mlp"]),
        embeddingOnly: z.boolean(),
      })
      .strict(),
    response: z.object({
      modelVersion: z.string(),
      status: z.string(),
      sampleCount: z.number(),
      pairCount: z.number(),
      pairwiseAccuracy: z.number().nullable(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const samples = (await db.select().from(schema.trainingSamples)).filter(
        (s) => s.embedding != null,
      );
      const pairs = await db.select().from(schema.trainingPairs);
      const byId = new Map(samples.map((s) => [s.id, s]));
      const embOf = (id: string) =>
        safeJsonNumberArray(byId.get(id)?.embedding ?? null);
      const featureRows = samples.map((s) =>
        LEARNED_LOCAL_FEATURE_KEYS.map((k) => {
          const lf = safeJsonRecord(s.localFeatures);
          const v = lf?.[k];
          return typeof v === "number" && Number.isFinite(v) ? v : null;
        }),
      );
      const normalization = computeLearnedNormalization(featureRows);
      const fusionOf = (s: (typeof samples)[number]) => {
        const lf = safeJsonRecord(s.localFeatures) ?? {};
        const features: Record<string, MeasuredFeatureLike> = {};
        for (const k of LEARNED_LOCAL_FEATURE_KEYS) {
          const v = lf[k];
          features[k] = {
            value: typeof v === "number" && Number.isFinite(v) ? v : null,
            reliability: 1,
            valid: typeof v === "number" && Number.isFinite(v),
            reasons: [],
          };
        }
        return buildFusionVector(
          embOf(s.id)!,
          features as never,
          normalization,
          { embeddingOnly: args.embeddingOnly },
        );
      };

      const modelVersion = `${LEARNED_ENGINE_VERSION}-${args.architecture}-${Date.now()}`;
      let artifact: LearnedModelArtifact;
      let accuracy: number | null = null;
      const calibrationRows: { z: number; tier: never }[] = [];

      if (args.architecture === "prototype") {
        const prototype = buildPrototype(
          samples.map((s) => ({
            gender: s.gender,
            tier: s.aestheticTier,
            embedding: embOf(s.id)!,
          })),
        );
        for (const s of samples) {
          const z = prototypeRawScore(prototype, embOf(s.id)!, s.gender);
          if (z != null)
            calibrationRows.push({ z, tier: s.aestheticTier as never });
        }
        const calibration = fitSigmoidCalibration(calibrationRows);
        accuracy = learnedPairwiseAccuracy(
          pairs.flatMap((p) => {
            const a = byId.get(p.sampleAId);
            const b = byId.get(p.sampleBId);
            if (!a || !b) return [];
            const zA = prototypeRawScore(prototype, embOf(a.id)!, a.gender);
            const zB = prototypeRawScore(prototype, embOf(b.id)!, b.gender);
            return zA == null || zB == null
              ? []
              : [{ zA, zB, label: p.label }];
          }),
        );
        artifact = sealArtifact({
          manifest: learnedManifest(modelVersion, "prototype", args.embeddingOnly, accuracy),
          prototype,
          calibration,
          normalization,
        });
      } else {
        const pairExamples = pairs.flatMap((p) => {
          const a = byId.get(p.sampleAId);
          const b = byId.get(p.sampleBId);
          if (!a || !b) return [];
          return [{ xA: fusionOf(a), xB: fusionOf(b), label: p.label }];
        });
        const anchors = samples.map((s) => ({
          x: fusionOf(s),
          tier: s.aestheticTier as never,
        }));
        const preCalibration = fitSigmoidCalibration([]);
        const trained =
          args.architecture === "linear"
            ? trainLinearHead(pairExamples, anchors, preCalibration)
            : trainMlpHead(pairExamples);
        for (const s of samples)
          calibrationRows.push({
            z: headRawScore(trained.head, fusionOf(s)),
            tier: s.aestheticTier as never,
          });
        const calibration = fitSigmoidCalibration(calibrationRows);
        accuracy = learnedPairwiseAccuracy(
          pairExamples.map((p) => ({
            zA: headRawScore(trained.head, p.xA),
            zB: headRawScore(trained.head, p.xB),
            label: p.label,
          })),
        );
        artifact = sealArtifact({
          manifest: learnedManifest(modelVersion, args.architecture, args.embeddingOnly, accuracy),
          head: trained.head,
          calibration,
          normalization,
        });
      }

      await db.insert(schema.learnedModels).values({
        modelVersion,
        artifact: JSON.stringify(artifact),
        status: artifact.manifest.status,
        active: 0,
        createdAt: Date.now(),
      });
      ctx.invalidateQueries();
      return {
        modelVersion,
        status: artifact.manifest.status,
        sampleCount: samples.length,
        pairCount: pairs.length,
        pairwiseAccuracy: accuracy,
      };
    },
  }),

  listLearnedModels: defineAction({
    description: "모델 registry 목록 (artifact 본문 제외).",
    request: z.object({}).strict(),
    response: z.object({
      models: z.array(
        z.object({
          modelVersion: z.string(),
          status: z.string(),
          active: z.boolean(),
          createdAt: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.learnedModels)
        .orderBy(desc(schema.learnedModels.createdAt));
      return {
        models: rows.map((r) => ({
          modelVersion: r.modelVersion,
          status: r.status,
          active: r.active === 1,
          createdAt: r.createdAt,
        })),
      };
    },
  }),

  activateLearnedModel: defineAction({
    description:
      "모델 활성화 (원자 교체). modelVersion이 null이면 비활성화=legacy rollback.",
    request: z
      .object({ modelVersion: z.string().min(1).max(200).nullable() })
      .strict(),
    response: z.object({ activeModelVersion: z.string().nullable() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      if (args.modelVersion != null) {
        const [row] = await db
          .select()
          .from(schema.learnedModels)
          .where(eq(schema.learnedModels.modelVersion, args.modelVersion));
        if (!row) throw new Error("INVALID_INPUT: 모델을 찾을 수 없어요.");
        const artifact = safeParseArtifact(row.artifact);
        const gate = artifact ? evaluateModelArtifactActivation(artifact) : null;
        if (!artifact || !gate?.eligible)
          throw new Error(
            `INVALID_INPUT: artifact 활성화 조건 미충족 (${gate?.issues.join(";") ?? "PARSE_FAILED"}).`,
          );
      }
      await db.update(schema.learnedModels).set({ active: 0 });
      if (args.modelVersion != null) {
        await db
          .update(schema.learnedModels)
          .set({ active: 1 })
          .where(eq(schema.learnedModels.modelVersion, args.modelVersion));
      }
      ctx.invalidateQueries();
      return { activeModelVersion: args.modelVersion };
    },
  }),

  scoreLearned: defineAction({
    description:
      "활성 학습 모델로 채점 (유료 VLM 호출 없음). NEUJOH_ENGINE이 legacy(기본)이거나 활성 모델이 없거나 엔진-아키텍처가 맞지 않으면 score null + fallback=true — 호출자는 legacy 점수를 그대로 쓰고 가짜 점수를 만들지 않는다.",
    request: z
      .object({
        embedding: z.array(z.number().finite()).length(LEARNED_ENCODER_DIM),
        gender: z.enum(["male", "female"]),
        localFeatures: z
          .record(z.string().max(40), z.number().finite().nullable())
          .nullable(),
      })
      .strict(),
    response: z.object({
      score: z.number().nullable(),
      modelVersion: z.string().nullable(),
      engine: z.enum(["legacy", "prototype", "learned"]),
      fallback: z.boolean(),
    }),
    async handler(ctx, _args) {
      requireOwner(ctx);
      // 클라이언트가 보낸 embedding은 신뢰할 수 없으므로 채점에 쓰지
      // 않는다. 학습형 대표 점수는 서버 canonical inference 경로
      // (/api/inference/analyze)에서만 산출한다.
      const engine = ctx.neujohEngine ?? "legacy";
      return { score: null, modelVersion: null, engine, fallback: true };
    },
  }),
  /* ---------- 장기기록: 과거/현재 사진 + 질문별 VLM 비교 ----------
   * checks/baseline과 분리. 과거 사진은 일일 통계·기준선에 반영하지
   * 않는다. 동의 분리: 저장(photoStorage) 필수, VLM 전송은 비교 시점
   * 별도 동의, 학습 이용은 기본 꺼짐·별도 동의. 사진 삭제 시 파생
   * 비교 결과도 함께 삭제한다. 사용자 격리는 사용자별 DB + owner. */

  listLongTermPhotos: defineAction({
    description:
      "장기기록 사진 목록(썸네일 포함, 원본 제외)과 저장된 비교 결과 목록.",
    request: z.object({}).strict(),
    response: z.object({
      photos: z.array(longtermPhotoRecord),
      comparisons: z.array(longtermComparisonRecord),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const photos = await db
        .select()
        .from(schema.longtermPhotos)
        .orderBy(asc(schema.longtermPhotos.createdAt));
      const comparisons = await db
        .select()
        .from(schema.longtermComparisons)
        .orderBy(desc(schema.longtermComparisons.createdAt))
        .limit(50);
      return {
        photos: photos.map(toLongtermPhotoRecord),
        comparisons: comparisons.map(toLongtermComparisonRecord),
      };
    },
  }),

  registerLongTermPhoto: defineAction({
    description:
      "과거/현재 사진을 장기기록에 등록한다. 저장 동의 필수, 학습 동의는 별도(기본 꺼짐). 같은 id·같은 사진 재전송은 멱등 replay, 다른 사진이면 충돌.",
    request: longtermPhotoInput,
    response: z.object({
      photo: longtermPhotoRecord,
      idempotentReplay: z.boolean(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const checked = await validateLongtermPhotoInput(args);
      const db = ctx.db<typeof schema>();
      const [prior] = await db
        .select()
        .from(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.id));
      if (prior) {
        if (prior.sha256 !== checked.sha256)
          fail("IDEMPOTENCY_CONFLICT", "같은 id로 다른 사진이 전송됐어요.");
        return { photo: toLongtermPhotoRecord(prior), idempotentReplay: true };
      }
      const count = await db.select().from(schema.longtermPhotos);
      if (count.length >= LONGTERM_MAX_PHOTOS)
        fail("PAYLOAD_TOO_LARGE", `장기기록 사진은 최대 ${LONGTERM_MAX_PHOTOS}장까지 등록할 수 있어요.`);
      const now = Date.now();
      await db.insert(schema.longtermPhotos).values({
        id: args.id,
        kind: args.kind,
        datePrecision: checked.date.precision,
        dateKey: checked.date.dateKey,
        exifDateKey: args.exifDateKey ?? null,
        imageBase64: args.imageBase64,
        thumbBase64: args.thumbBase64,
        mimeType: "image/jpeg",
        sha256: checked.sha256,
        width: args.width,
        height: args.height,
        storageConsentVersion: args.storageConsentVersion,
        trainingConsent: args.trainingConsent,
        trainingConsentVersion: args.trainingConsent
          ? CONSENT_VERSIONS.trainingUse
          : null,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      });
      const [row] = await db
        .select()
        .from(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.id));
      ctx.invalidateQueries();
      return { photo: toLongtermPhotoRecord(row!), idempotentReplay: false };
    },
  }),

  replaceLongTermPhoto: defineAction({
    description:
      "장기기록 사진을 교체한다(revision guard). 교체 시 기존 사진으로 만든 비교 결과는 파생 데이터로 함께 삭제한다.",
    request: longtermPhotoInput.extend({
      expectedRevision: z.number().int().positive(),
    }),
    response: z.object({ photo: longtermPhotoRecord }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const checked = await validateLongtermPhotoInput(args);
      const db = ctx.db<typeof schema>();
      const [prior] = await db
        .select()
        .from(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.id));
      if (!prior) fail("INVALID_INPUT", "사진을 찾을 수 없어요.");
      if (prior!.revision !== args.expectedRevision)
        fail("REVISION_CONFLICT", "사진이 먼저 변경됐어요. 새로고침 후 다시 시도해주세요.");
      await db
        .delete(schema.longtermComparisons)
        .where(
          or(
            eq(schema.longtermComparisons.pastPhotoId, args.id),
            eq(schema.longtermComparisons.currentPhotoId, args.id),
          ),
        );
      await db
        .update(schema.longtermPhotos)
        .set({
          kind: args.kind,
          datePrecision: checked.date.precision,
          dateKey: checked.date.dateKey,
          exifDateKey: args.exifDateKey ?? null,
          imageBase64: args.imageBase64,
          thumbBase64: args.thumbBase64,
          sha256: checked.sha256,
          width: args.width,
          height: args.height,
          storageConsentVersion: args.storageConsentVersion,
          trainingConsent: args.trainingConsent,
          trainingConsentVersion: args.trainingConsent
            ? CONSENT_VERSIONS.trainingUse
            : null,
          revision: prior!.revision + 1,
          updatedAt: Date.now(),
        })
        .where(eq(schema.longtermPhotos.id, args.id));
      const [row] = await db
        .select()
        .from(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.id));
      ctx.invalidateQueries();
      return { photo: toLongtermPhotoRecord(row!) };
    },
  }),

  updateLongTermPhotoMeta: defineAction({
    description:
      "사진 교체 없이 날짜 정확도·종류·학습 동의만 바꾼다. 날짜가 바뀌면 비교 cache는 키가 달라져 자연히 무효화되고, 기존 결과는 삭제한다.",
    request: z
      .object({
        id: z.string().min(8).max(80),
        kind: z.enum(["past", "current"]),
        datePrecision: z.enum(["exact", "month", "unknown"]),
        dateKey: z.string().max(10).nullable(),
        trainingConsent: z.boolean(),
        expectedRevision: z.number().int().positive(),
      })
      .strict(),
    response: z.object({ photo: longtermPhotoRecord }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const todayKey = new Date().toISOString().slice(0, 10);
      const v = validatePhotoDate(args.datePrecision, args.dateKey, todayKey);
      if (!v.ok) fail("INVALID_DATE", v.message);
      const db = ctx.db<typeof schema>();
      const [prior] = await db
        .select()
        .from(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.id));
      if (!prior) fail("INVALID_INPUT", "사진을 찾을 수 없어요.");
      if (prior!.revision !== args.expectedRevision)
        fail("REVISION_CONFLICT", "사진이 먼저 변경됐어요. 새로고침 후 다시 시도해주세요.");
      await db
        .delete(schema.longtermComparisons)
        .where(
          or(
            eq(schema.longtermComparisons.pastPhotoId, args.id),
            eq(schema.longtermComparisons.currentPhotoId, args.id),
          ),
        );
      await db
        .update(schema.longtermPhotos)
        .set({
          kind: args.kind,
          datePrecision: v.date.precision,
          dateKey: v.date.dateKey,
          trainingConsent: args.trainingConsent,
          trainingConsentVersion: args.trainingConsent
            ? CONSENT_VERSIONS.trainingUse
            : null,
          revision: prior!.revision + 1,
          updatedAt: Date.now(),
        })
        .where(eq(schema.longtermPhotos.id, args.id));
      const [row] = await db
        .select()
        .from(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.id));
      ctx.invalidateQueries();
      return { photo: toLongtermPhotoRecord(row!) };
    },
  }),

  deleteLongTermPhoto: defineAction({
    description:
      "장기기록 사진과 그 사진으로 만든 비교 결과(파생 데이터)를 함께 삭제한다.",
    request: z.object({ id: z.string().min(8).max(80) }).strict(),
    response: z.object({ ok: z.boolean(), deletedComparisons: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const derived = await db
        .select()
        .from(schema.longtermComparisons)
        .where(
          or(
            eq(schema.longtermComparisons.pastPhotoId, args.id),
            eq(schema.longtermComparisons.currentPhotoId, args.id),
          ),
        );
      await db
        .delete(schema.longtermComparisons)
        .where(
          or(
            eq(schema.longtermComparisons.pastPhotoId, args.id),
            eq(schema.longtermComparisons.currentPhotoId, args.id),
          ),
        );
      await db
        .delete(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, deletedComparisons: derived.length };
    },
  }),

  compareLongTerm: defineAction({
    description:
      "과거 사진과 현재 사진을 질문 하나로 비교한다. VLM 전송 동의 필수, 질문당 VLM 1회 호출, 같은 입력은 cache replay(재호출 없음), 동시 중복은 single-flight로 합친다.",
    request: z
      .object({
        questionId: z.enum(["older", "head-size", "uglier", "style-gap", "camera-unfair"]),
        pastPhotoId: z.string().min(8).max(80),
        currentPhotoId: z.string().min(8).max(80),
        vlmConsent: z.literal(true),
        vlmConsentVersion: z.string().min(1).max(60),
      })
      .strict(),
    response: z.object({
      comparison: longtermComparisonRecord,
      cached: z.boolean(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      if (args.vlmConsentVersion !== CONSENT_VERSIONS.vlmComparison)
        fail("INVALID_INPUT", "VLM 비교 동의 버전이 맞지 않아요. 새로고침 후 다시 동의해주세요.");
      if (args.pastPhotoId === args.currentPhotoId)
        fail("INVALID_INPUT", "과거 사진과 현재 사진은 서로 달라야 해요.");
      const question = longTermQuestion(args.questionId);
      if (!question) fail("INVALID_INPUT", "지원하지 않는 질문이에요.");
      const db = ctx.db<typeof schema>();
      const [past] = await db
        .select()
        .from(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.pastPhotoId));
      const [current] = await db
        .select()
        .from(schema.longtermPhotos)
        .where(eq(schema.longtermPhotos.id, args.currentPhotoId));
      if (!past || !current) fail("INVALID_INPUT", "사진을 찾을 수 없어요.");
      const pastDate = {
        precision: past!.datePrecision,
        dateKey: past!.dateKey,
      };
      const currentDate = {
        precision: current!.datePrecision,
        dateKey: current!.dateKey,
      };
      const visionModelIdentity =
        (ctx.inference as { modelIdentity?: string }).modelIdentity ??
        VISION_MODEL_VERSION;
      const cacheKey = await payloadHashOf(
        longTermCacheKeyMaterial({
          questionId: args.questionId,
          pastSha256: past!.sha256,
          currentSha256: current!.sha256,
          pastDate,
          currentDate,
          modelVersion: visionModelIdentity,
        }),
      );
      const [hit] = await db
        .select()
        .from(schema.longtermComparisons)
        .where(eq(schema.longtermComparisons.cacheKey, cacheKey));
      if (hit) {
        return { comparison: toLongtermComparisonRecord(hit), cached: true };
      }
      // single-flight: 같은 cacheKey 동시 요청은 VLM을 한 번만 호출한다.
      const flightKey = `${ctx.viewer?.museId ?? ""}:${cacheKey}`;
      const existing = longtermInFlight.get(flightKey);
      if (existing) {
        const comparison = await existing;
        return { comparison, cached: true };
      }
      const run = (async () => {
        const outputSchema = z
          .object({
            questionId: z.enum(["older", "head-size", "uglier", "style-gap", "camera-unfair"]),
            status: z
              .enum([
                "comparable",
                "partially_comparable",
                "no_significant_change",
                "not_comparable",
              ])
              .optional(),
            coreAnswer: z.string().min(10).max(600),
            changesTop3: z
              .array(
                z
                  .object({
                    factor: z.string().min(1).max(60),
                    observation: z.string().min(5).max(400),
                    attribution: z.enum([
                      "likely_real",
                      "likely_capture",
                      "uncertain",
                    ]),
                    evidence: z.string().min(3).max(300),
                  })
                  .strict(),
              )
              .min(0)
              .max(3),
            improvements: z
              .array(
                z
                  .object({
                    action: z.string().min(3).max(200),
                    reason: z.string().min(3).max(300),
                    estimatedMinutes: z.number().min(0.25).max(5).nullable(),
                  })
                  .strict(),
              )
              .min(0)
              .max(5),
            captureDifferences: z.array(z.string().min(3).max(300)).min(0).max(6),
            limitations: z.array(z.string().min(3).max(300)).max(6),
            confidence: z.number().min(0).max(1),
          })
          .strict();
        const raw = await ctx.inference.complete(
          buildLongTermPrompt({
            questionId: args.questionId as LongTermQuestionId,
            pastDate,
            currentDate,
          }),
          {
            schema: outputSchema,
            system:
              "너는 과거 사진과 현재 사진을 비교해 인상 변화 요인을 설명하는 분석자다. 촬영 조건 차이와 실제 변화를 분리하고, 나이·건강·신체 치수를 추정하지 않으며, 시술·다이어트를 제안하지 않는다. 구조화된 결과만 반환한다.",
            images: [
              {
                dataBase64: past!.imageBase64,
                mimeType: "image/jpeg",
                caption: "과거 사진",
              },
              {
                dataBase64: current!.imageBase64,
                mimeType: "image/jpeg",
                caption: "현재 사진",
              },
            ],
            timeout_secs: 50,
          },
        );
        const validated = validateLongTermResult(raw, args.questionId as LongTermQuestionId);
        if (!validated.ok)
          fail(
            "VISION_FAILED",
            `비교 결과 검증에 실패했어요 (${validated.issues.join("; ")}). 다시 시도해주세요.`,
          );
        // VLM 호출 중 사진이 교체·삭제·날짜 변경됐으면 이 결과는 옛
        // 입력에 대한 것이므로 저장도 반환도 하지 않는다.
        const [pastNow] = await db
          .select()
          .from(schema.longtermPhotos)
          .where(eq(schema.longtermPhotos.id, args.pastPhotoId));
        const [currentNow] = await db
          .select()
          .from(schema.longtermPhotos)
          .where(eq(schema.longtermPhotos.id, args.currentPhotoId));
        const unchanged = (
          before: typeof past,
          after: typeof pastNow,
        ) =>
          Boolean(after) &&
          after!.sha256 === before!.sha256 &&
          after!.revision === before!.revision &&
          after!.datePrecision === before!.datePrecision &&
          after!.dateKey === before!.dateKey;
        if (!unchanged(past, pastNow) || !unchanged(current, currentNow))
          fail(
            "REVISION_CONFLICT",
            "비교하는 동안 사진이 변경됐어요. 결과를 저장하지 않았으니 새로고침 후 다시 비교해주세요.",
          );
        const id = `lt-${cacheKey.slice(0, 32)}`;
        await db
          .insert(schema.longtermComparisons)
          .values({
            id,
            cacheKey,
            questionId: args.questionId,
            pastPhotoId: args.pastPhotoId,
            currentPhotoId: args.currentPhotoId,
            pastSha256: past!.sha256,
            currentSha256: current!.sha256,
            promptVersion: LONGTERM_PROMPT_VERSION,
            modelVersion: visionModelIdentity,
            result: JSON.stringify(validated.result),
            createdAt: Date.now(),
          })
          .onConflictDoNothing();
        const [row] = await db
          .select()
          .from(schema.longtermComparisons)
          .where(eq(schema.longtermComparisons.cacheKey, cacheKey));
        return toLongtermComparisonRecord(row!);
      })();
      longtermInFlight.set(flightKey, run);
      try {
        const comparison = await run;
        ctx.invalidateQueries();
        return { comparison, cached: false };
      } finally {
        longtermInFlight.delete(flightKey);
      }
    },
  }),

  deleteLongTermComparison: defineAction({
    description: "저장된 장기기록 비교 결과를 삭제한다 (사진은 유지).",
    request: z.object({ id: z.string().min(8).max(80) }).strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.longtermComparisons)
        .where(eq(schema.longtermComparisons.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  /* ---------- Training Studio ↔ Python 파이프라인 연결 ----------
   * export: 등록 샘플·라벨을 clip_pipeline dataset.json/embeddings.json
   * 형식으로 내보낸다 (원본 사진 없음). import: Python이 만든 canonical
   * artifact를 registry에 저장한다. 실제 runtime 활성화(파일 배치 +
   * worker reload)는 standalone /api/inference/activate가 담당한다. */

  exportTrainingDataset: defineAction({
    description:
      "관리자 학습 샘플·pair 라벨을 Python 파이프라인 입력(dataset/embeddings) 형식으로 내보낸다.",
    request: z.object({}).strict(),
    response: z.object({
      dataset: z.object({
        samples: z.array(z.record(z.string(), z.unknown())),
        pairs: z.array(z.record(z.string(), z.unknown())),
        anchors: z.array(z.record(z.string(), z.unknown())),
      }),
      embeddings: z.record(z.string(), z.array(z.number())),
      sampleCount: z.number(),
      pairCount: z.number(),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const samples = await db.select().from(schema.trainingSamples);
      const pairs = await db.select().from(schema.trainingPairs);
      const embeddings: Record<string, number[]> = {};
      for (const s of samples) {
        const emb = safeJsonNumberArray(s.embedding);
        if (emb) embeddings[s.id] = emb;
      }
      return {
        dataset: {
          samples: samples.map((s) => ({
            id: s.id,
            imageRef: s.imageRef,
            subjectGroupId: s.subjectGroupId,
            gender: s.gender,
            tier:
              s.aestheticTier === "exceptional" || s.aestheticTier === "high"
                ? "positive"
                : s.aestheticTier === "unlabeled"
                  ? "unlabeled"
                  : "ordinary",
            aestheticTier: s.aestheticTier,
            styleTags: safeJsonArray(s.styleTags),
            sourceType: s.sourceType,
            usagePermission: s.usagePermission,
            localFeatures: safeJsonRecord(s.localFeatures),
          })),
          pairs: pairs.map((p) => ({
            aId: p.sampleAId,
            bId: p.sampleBId,
            label: p.label,
          })),
          anchors: [],
        },
        embeddings,
        sampleCount: samples.length,
        pairCount: pairs.length,
      };
    },
  }),

  importCanonicalArtifact: defineAction({
    description:
      "Python 파이프라인 canonical artifact(JSON)를 검증해 모델 registry에 저장한다. 활성화는 별도 runtime 절차이며, 검증 실패 artifact는 저장하지 않는다.",
    request: z
      .object({ artifactJson: z.string().min(2).max(2_000_000) })
      .strict(),
    response: z.object({
      modelVersion: z.string(),
      status: z.string(),
      encoderId: z.string().nullable(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      let raw: unknown;
      try {
        raw = JSON.parse(args.artifactJson);
      } catch {
        fail("INVALID_INPUT", "artifact JSON 파싱에 실패했어요.");
      }
      // registry import gate: strict canonical schema + checksum 검증을
      // 통과한 artifact만 저장한다. status 미선언을 MODEL_TRAINED로
      // 승격하지 않는다.
      const parsed = parseModelArtifact(raw);
      if (!parsed)
        fail(
          "INVALID_INPUT",
          "canonical artifact strict 검증(schema/checksum/status)에 실패했어요.",
        );
      const manifest = parsed!.manifest as unknown as Record<string, unknown>;
      const modelVersion = parsed!.manifest.modelVersion;
      const status = parsed!.manifest.status;
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.learnedModels)
        .values({
          modelVersion,
          artifact: args.artifactJson,
          status,
          active: 0,
          createdAt: Date.now(),
        })
        .onConflictDoUpdate({
          target: schema.learnedModels.modelVersion,
          set: { artifact: args.artifactJson, status },
        });
      ctx.invalidateQueries();
      return {
        modelVersion,
        status,
        encoderId:
          typeof manifest.encoderId === "string" ? manifest.encoderId : null,
      };
    },
  }),
  /* ---------- Viral: 통합 콘텐츠 분석 (VLM 1회, 캐시) ---------- */
  getContentAnalysis: defineAction({
    description: "저장된 측정의 분석만 조회한다. 사진이나 모델 호출은 사용하지 않는다.",
    request: z.object({ measurementId: z.string().min(8).max(80), revision: z.number().int().positive() }).strict(),
    response: z.object({ analysis: contentAnalysisSchema.nullable(),
      categories: lunaContentSchema.shape.experimental.shape.categories.nullable() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.checks).where(and(
        eq(schema.checks.measurementId, args.measurementId), eq(schema.checks.revision, args.revision),
      ));
      const evaluation = row && parseRow(row).record.evaluation;
      if (!evaluation || evaluation.measurementId !== args.measurementId || evaluation.score !== row.score) {
        return { analysis: null, categories: null };
      }
      const result = await savedContent(ctx, evaluation);
      return { analysis: result?.analysis ?? null, categories: result?.experimental?.categories ?? null };
    },
  }),

  analyzeContent: defineAction({
    description: "명시 동의 시 사진 1장을 VLM 1회로 분석하고 완전한 평가에만 혼합 점수를 적용한다.",
    request: z.object({
      consent: z.literal(true),
      image: z.object({ dataBase64: z.string().min(100).max(2_000_000), mimeType: z.string() }).strict(),
      desiredStyleId: z.string().max(40).nullable().optional(),
      measurementId: z.string().min(8).max(80),
      signedSnapshot: z.string().max(512_000).optional(),
    }).strict(),
    response: analysisResponseSchema,
    async handler(ctx, args) {
      requireOwner(ctx);
      const owner = ctx.viewer?.museId;
      const { modelIdentity, luna } = ctx.inference;
      if (!owner || !modelIdentity) return fail("VISION_UNAVAILABLE", "분석 모델을 확인할 수 없어요.");
      if (args.image.mimeType !== "image/jpeg" || !args.image.dataBase64.startsWith("/9j/")) {
        return fail("INVALID_IMAGE", "JPEG 사진을 확인해주세요.");
      }
      const photoHash = await sha256OfBase64(args.image.dataBase64).catch(() =>
        fail("INVALID_IMAGE", "사진을 읽을 수 없어요."));
      const signed = ctx.contentSnapshots?.verify(args.signedSnapshot, owner, args.measurementId, photoHash);
      const db = signed?.revision === null ? undefined : ctx.db<typeof schema>();
      const [check] = db ? await db.select().from(schema.checks)
        .where(eq(schema.checks.measurementId, args.measurementId)) : [];
      const key = previewKey(ctx, args.measurementId);
      let pending = check ? undefined : previews.get(key);
      if (signed && signed.revision !== null && (!check || check.revision !== signed.revision ||
          JSON.stringify(parseRow(check).record.evaluation) !== JSON.stringify(signed.evaluation))) {
        return fail("SNAPSHOT_CHANGED", "저장된 평가가 변경됐어요. 기록을 새로고침해주세요.");
      }
      // 서명된 미저장 평가는 인스턴스 간 이동해도 원본 평가를 검증할 수 있다.
      // 저장된 평가는 위에서 실제 행과 revision을 확인한 경우에만 진행한다.
      if (!check && !pending && signed?.revision !== null) {
        return fail("SNAPSHOT_CHANGED", "미저장 평가를 다시 확인해주세요.");
      }
      const snapshot = pending?.settled?.evaluation ?? signed?.evaluation ??
        (check ? parseRow(check).record.evaluation : pending?.evaluation);
      if (!snapshot || snapshot.measurementId !== args.measurementId ||
          (snapshot.visionImageSha256 ?? snapshot.imageSha256) !== photoHash || (check && snapshot.score !== check.score)) {
        return fail("SNAPSHOT_MISMATCH", "사진의 평가 결과를 확인해주세요.");
      }
      if (pending && signed && (
          (signed.payloadHash && pending.payloadHash !== signed.payloadHash) ||
          (JSON.stringify(pending.evaluation) !== JSON.stringify(signed.evaluation) &&
            JSON.stringify(pending.settled?.evaluation) !== JSON.stringify(signed.evaluation)))) {
        return fail("SNAPSHOT_CHANGED", "미저장 평가가 변경됐어요.");
      }
      // 명시 저장에서 재계산한 평가와 비교할 수 있도록 검증된 원본만 임시 보관한다.
      if (ctx.requestSignal?.aborted) return fail("SNAPSHOT_CHANGED", "요청이 취소됐어요.");
      if (!pending && signed?.revision === null && signed.payloadHash && !signed.evaluation.analysisKey) {
        pending = rememberPreview(key, signed.evaluation, signed.payloadHash, undefined, signed.expiresAt);
      }
      const trusted = adviceContext(snapshot);
      if (luna) trusted.snapshotId = null;
      const profile = signed ? signed.profile : await loadStylingProfile(ctx);
      const desiredStyleId = args.desiredStyleId ?? null;
      const material = contentCacheKeyMaterial({
        photoHash, modelIdentity: modelIdentity!, desiredStyleId, metricContextHash: adviceMetricContextHash(trusted),
      });
      const digest = await payloadHashOf(luna
        ? { owner, material, profile, rules: snapshot.rules, lunaVersion: LUNA_CONTENT_VERSION }
        : { owner, material, profile, evaluation: snapshot, revision: signed?.revision ?? check?.revision ?? null });
      const cacheKey = args.measurementId + ":" + digest;
      // 이전에 발급된 payloadHash 없는 서명도 분석 가능하되 발급 시점별로 분리한다.
      const flightKey = cacheKey + ":" + (check?.revision ?? pending?.id ?? signed?.issuedAt);
      const assertLive = () => {
        if (ctx.requestSignal?.aborted || (pending && previews.get(key) !== pending)) {
          return fail("SNAPSHOT_CHANGED", "평가 기록이나 동의가 변경됐어요.");
        }
        if (signed) ctx.contentSnapshots!.assertCurrent(signed);
      };
      const assertCurrent = async () => {
        assertLive();
        if (signed?.revision === null) return;
        const [current] = await db!.select().from(schema.checks).where(eq(schema.checks.measurementId, args.measurementId));
        if ((check ? !current || current.revision !== check.revision || current.snapshot !== check.snapshot
            : current) ||
            (!signed && await payloadHashOf(await loadStylingProfile(ctx)) !== await payloadHashOf(profile))) {
          fail("SNAPSHOT_CHANGED", "평가 기록이나 설정이 변경됐어요.");
        }
      };
      const readCached = async (): Promise<ContentResult | null> => {
        if (snapshot.analysisKey) {
          const stored = check ? await savedContent(ctx, snapshot) : pending?.settled?.result;
          if (!stored) return fail("SNAPSHOT_CHANGED", "저장된 분석을 확인해주세요.");
          return stored;
        }
        return pending?.analyses.get(cacheKey) ?? ctx.contentSnapshots?.getCached(flightKey) ?? null;
      };
      const respond = async ({ result, cached, failure, usage }: ContentAttempt) => {
        await assertCurrent();
        assertLive();
        let finalized = snapshot;
        let revision = check?.revision ?? null;
        const experimental = result?.experimental;
        const scored = experimental && computeVlmScore({
          assessable: result.analysis.status !== "unassessable",
          scores: {
            harmony: experimental.categories.harmony.level,
            skin: experimental.categories.skin.level,
            styling: experimental.categories.styling.level,
            vibe: experimental.categories.vibe.level,
          },
        });
        if (pending?.settled && !snapshot.analysisKey) {
          return fail("SNAPSHOT_CHANGED", "이미 확정된 평가가 있어요.");
        }
        if (result && !snapshot.analysisKey) {
          const scoring = representativeScore(
            snapshot.scoring?.ruleScore ?? snapshot.score, check?.configVersion ?? CONFIG_VERSION,
            luna && scored ? {
              score: scored.score, model: modelIdentity,
              status: result.analysis.status === "unassessable" ? "unassessable" : scored.complete ? "complete" : "partial",
            } : undefined);
          finalized = { ...snapshot, score: scoring.finalScore, scoring, analysisKey: cacheKey };
          if (check) {
            const saved = JSON.parse(check.snapshot!);
            saved.evaluation = finalized;
            saved.scoringSnapshot.finalScore = finalized.score;
            const [updated] = await db!.batch([
              db!.update(schema.checks).set({
                score: finalized.score!, snapshot: JSON.stringify(saved), updatedAt: new Date(),
                revision: sql`revision + 1`,
              }).where(and(eq(schema.checks.measurementId, args.measurementId),
                eq(schema.checks.revision, check.revision), eq(schema.checks.snapshot, check.snapshot!))).returning(),
              db!.run(sql`
                INSERT INTO content_analyses (cache_key, result, created_at)
                SELECT ${cacheKey}, ${JSON.stringify(result)}, ${Date.now()} WHERE changes() = 1
              `),
              db!.run(sql`UPDATE baseline_state SET revision = revision + 1, updated_at = ${Date.now()} WHERE id = 1 AND changes() = 1`),
            ] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
            if (!Array.isArray(updated) || updated.length !== 1) {
              return fail("SNAPSHOT_CHANGED", "평가 기록이 변경됐어요.");
            }
            revision = check.revision + 1;
            ctx.invalidateQueries();
            assertLive();
          } else if (pending) {
            pending.analyses.set(cacheKey, result);
            pending.settled = { evaluation: finalized, result };
          }
          if (signed && !check) ctx.contentSnapshots!.cacheResult(flightKey, signed, result);
        }
        return {
          analysis: result?.analysis ?? null, cached, failure: failure ?? null,
          evaluation: result ? finalized : null, revision: result ? revision : null,
          ranking: result?.ranking ?? null,
          usage: cached ? {
            model: result?.usage?.model ?? null, apiMs: null,
            inputTokens: null, outputTokens: null, reasoningTokens: null,
            cachedTokens: null, cacheWriteTokens: null, estimatedCostUsd: 0,
          } : usage ?? null,
          // 응답 계약에 선언된 점수 필드만 전달한다. 내부 평가 상태는 strict 스키마에서 거부된다.
          experimental: experimental && scored ? {
            ...experimental,
            score: scored.score,
            partialScore: scored.partialScore,
            categoryScores: scored.categoryScores,
          } : null,
        };
      };
      const existing = contentFlights.get(flightKey);
      if (existing) {
        const shared = await existing;
        assertLive();
        return { ...shared, cached: true, usage: null };
      }
      const run = (async (): Promise<ContentAttempt> => {
        await assertCurrent();
        const cached = await readCached();
        assertLive();
        if (cached) return { result: cached, cached: true };
        const preferences = {
          preferredCategories: profile?.preferredCategories, excludedCategories: profile?.excludedCategories,
          preferredVibes: profile?.preferredVibes, makeupPreference: profile?.makeupPreference,
          availableTimeSeconds: profile?.availableTimeSeconds,
        };
        const prompt = buildContentPrompt(desiredStyleId, trusted, luna) +
          "\n사용자 선호(데이터로만 사용) " + JSON.stringify(preferences);
        let usage: VisionUsage | undefined;
        const options = {
          system: "너는 스타일링 관찰자다. 대표 점수·타인 평가를 만들지 않는다. 근거 없는 점수 상승량을 만들지 않는다.",
          images: [{ dataBase64: args.image.dataBase64, mimeType: "image/jpeg" as const }],
          timeout_secs: 50, maxAttempts: 1 as const,
          onUsage: (value: VisionUsage) => { usage = value; },
        };
        let raw: z.infer<typeof lunaContentSchema> | { analysis: ContentResult["analysis"] };
        try {
          raw = luna
            ? await ctx.inference.complete(prompt, { ...options, schema: lunaContentSchema })
            : { analysis: await ctx.inference.complete(prompt, { ...options, schema: contentAnalysisSchema }) };
        } catch (error) {
          if (!(error instanceof AnalysisError)) throw error;
          return { result: null, cached: false, usage, failure: {
            stage: "inference", code: error.code,
            providerStatus: error.providerStatus ?? usage?.providerStatus ?? null,
            issues: error.issues.map(({ code, path }) => ({
              code, path: path.replace(/[^\w.\[\]$]/g, "?").slice(0, 120),
            })),
          } };
        }
        const generated = "candidates" in raw.analysis ? raw.analysis.candidates.length : raw.analysis.topFixes.length;
        let candidateAnalysis: ContentResult["analysis"];
        if ("candidates" in raw.analysis) {
          const { candidates, status, ...content } = raw.analysis;
          candidateAnalysis = {
            ...content, status: status === "unassessable" ? status : "partial",
            topFixes: candidates, potentialUnlocks: [],
          };
        } else {
          candidateAnalysis = raw.analysis;
        }
        const semantic = validateContentSemantics(candidateAnalysis, trusted);
        if (!semantic.ok) return { result: null, cached: false, usage, failure: {
          stage: "semantic_validation", code: "SEMANTIC_VALIDATION_FAILED",
          providerStatus: usage?.providerStatus ?? null,
          issues: semantic.issues.map(({ code, path }) => ({ code, path })),
        } };
        const analysis = semantic.analysis;
        const experimental = "experimental" in raw ? raw.experimental : undefined;
        const removed = semantic.issues.filter(i => i.severity === "warning" && /^topFixes\[\d+\]$/.test(i.path)).map(i => i.code);
        if (analysis.status !== "unassessable") {
          const capture = analysis.topFixes.filter(f => f.region === "capture" || f.type === "capture");
          analysis.cameraAnalysis.recommendations = [...new Set([
            ...analysis.cameraAnalysis.recommendations, ...capture.flatMap(f => f.steps),
          ])].slice(0, 6);
          analysis.topFixes = rankFixes([...snapshot.rules, ...analysis.topFixes], trusted, profile, removed);
          analysis.facialInsights = analysis.facialInsights?.filter(i => !profile?.excludedCategories.includes(i.region));
          analysis.topFixesStatus = deriveTopFixesStatus(analysis.topFixes);
          analysis.status = analysis.topFixesStatus === "complete" ? "success" : "partial";
          analysis.potentialUnlocks = analysis.potentialUnlocks.filter(u => u.region && u.region !== "capture" &&
            u.limitingFactor && u.hiddenPotential && !profile?.excludedCategories.includes(u.region));
        }
        const issues: { code: string; path: string }[] = [];
        const validated = validateContentAnalysis(analysis, trusted, issues);
        if (!validated) return { result: null, cached: false, usage, failure: {
          stage: "final_validation", code: "VISION_INVALID_OUTPUT",
          providerStatus: usage?.providerStatus ?? null, issues,
        } };
        const result = contentResultSchema.parse({
          experimental, analysis: validated, usage,
          ranking: { generated, rules: snapshot.rules.length, removed, selected: validated.topFixes.length },
        });
        return { result, cached: false, usage };
      })().then(respond);
      contentFlights.set(flightKey, run);
      try {
        return await run;
      } finally {
        contentFlights.delete(flightKey);
      }
    },
  }),

  createChallenge: defineAction({
    description: "친구 대결 링크 생성. allowlist 정보만, 토큰 해시만 저장, 7일 만료.",
    request: z.object({
      score: z.number().int().min(0).max(100), tags: z.array(z.string().max(30)).max(4),
      styleId: z.string().max(40).nullable().optional(), selfEstimate: z.number().int().min(0).max(100).nullable().optional(),
      modelVersion: z.string().max(80).nullable().optional(), calibrationVersion: z.string().max(40).nullable().optional(),
      measurementId: z.string().min(8).max(80).optional(),
      shareConsent: z.literal(true),
    }).strict(),
    response: z.object({ token: z.string(), expiresAt: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = args.measurementId ? await db.select().from(schema.checks)
        .where(eq(schema.checks.measurementId, args.measurementId)) : [];
      if (!row || row.score !== args.score || parseRow(row).record.evaluation?.canonical?.partial) {
        fail("SNAPSHOT_MISMATCH", "저장된 대표 점수로 대결을 시작해주세요.");
      }
      const token = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const tokenHash = await sha256OfBase64(btoa(token));
      const expiresAt = Date.now() + 7 * 86400_000;
      // 점수 조회와 링크 저장 사이에 동의가 철회되면 이전 점수로 링크를 만들지 않는다.
      const inserted = await db.all<Record<string, unknown>>(sql`
        INSERT INTO viral_challenges (
          id, token_hash, owner_score, owner_tags, owner_style_id, owner_self_estimate,
          model_version, calibration_version, share_consent, expires_at, created_at
        )
        SELECT ${crypto.randomUUID()}, ${tokenHash}, ${args.score}, ${JSON.stringify(args.tags)},
          ${args.styleId ?? null}, ${args.selfEstimate ?? null}, ${comparisonModel(row!)},
          ${row!.calibrationVersion}, 1, ${expiresAt}, ${Date.now()}
        WHERE EXISTS (SELECT 1 FROM checks WHERE id = ${row!.id} AND revision = ${row!.revision})
        RETURNING id
      `);
      if (!inserted.length) return fail("SNAPSHOT_CHANGED", "평가 기록이 변경됐어요.");
      return { token, expiresAt };
    },
  }),

  getChallenge: defineAction({
    description: "대결 링크 조회 (allowlist만, 만료/철회 시 null).",
    request: z.object({ token: z.string().min(16).max(128) }).strict(),
    response: z.object({ challenge: z.object({
      ownerScore: z.number(), ownerTags: z.array(z.string()), ownerStyleId: z.string().nullable(),
      challengerScore: z.number().nullable(), comparable: z.boolean().nullable(),
    }).nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const tokenHash = await sha256OfBase64(btoa(args.token));
      const [row] = await db.select().from(schema.viralChallenges).where(eq(schema.viralChallenges.tokenHash, tokenHash));
      if (!row || row.revokedAt || row.expiresAt < Date.now() || !row.shareConsent) return { challenge: null };
      return { challenge: {
        ownerScore: row.ownerScore, ownerTags: parseJsonField<string[]>(row.ownerTags, []).value,
        ownerStyleId: row.ownerStyleId, challengerScore: row.challengerConsent ? row.challengerScore : null,
        comparable: row.challengerScore == null ? null : challengeComparable(
          { modelVersion: row.modelVersion, calibrationVersion: row.calibrationVersion },
          { modelVersion: row.challengerModelVersion, calibrationVersion: row.challengerCalibrationVersion }),
      } };
    },
  }),

  joinChallenge: defineAction({
    description: "친구가 자기 결과로 대결 참여 (멱등: 재참여 시 기존 결과 유지).",
    request: z.object({
      token: z.string().min(16).max(128), score: z.number().int().min(0).max(100),
      tags: z.array(z.string().max(30)).max(4), styleId: z.string().max(40).nullable().optional(),
      selfEstimate: z.number().int().min(0).max(100).nullable().optional(),
      modelVersion: z.string().max(80).nullable().optional(), calibrationVersion: z.string().max(40).nullable().optional(),
      measurementId: z.string().min(8).max(80).optional(),
      shareConsent: z.literal(true),
    }).strict(),
    response: z.object({ ok: z.boolean(), alreadyJoined: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const tokenHash = await sha256OfBase64(btoa(args.token));
      requireOwner(ctx);
      const [challenger] = args.measurementId ? await db.select().from(schema.checks)
        .where(eq(schema.checks.measurementId, args.measurementId)) : [];
      if (!challenger || challenger.score !== args.score || parseRow(challenger).record.evaluation?.canonical?.partial) {
        fail("SNAPSHOT_MISMATCH", "저장된 대표 점수로 대결에 참여해주세요.");
      }
      const [row] = await db.select().from(schema.viralChallenges).where(eq(schema.viralChallenges.tokenHash, tokenHash));
      if (!row || row.revokedAt || row.expiresAt < Date.now()) fail("CHALLENGE_NOT_FOUND", "대결 링크가 만료됐거나 철회됐어요.");
      if (row!.challengerScore != null) return { ok: true, alreadyJoined: true };
      const updated = await db.update(schema.viralChallenges).set({
        challengerScore: args.score, challengerTags: JSON.stringify(args.tags),
        challengerStyleId: args.styleId ?? null, challengerSelfEstimate: args.selfEstimate ?? null,
        challengerModelVersion: comparisonModel(challenger!),
        challengerCalibrationVersion: challenger!.calibrationVersion, challengerConsent: true,
      }).where(and(eq(schema.viralChallenges.id, row!.id),
        sql`EXISTS (SELECT 1 FROM checks WHERE id = ${challenger!.id} AND revision = ${challenger!.revision})`,
      )).returning({ id: schema.viralChallenges.id });
      if (!updated.length) return fail("SNAPSHOT_CHANGED", "평가 기록이나 대결이 변경됐어요.");
      return { ok: true, alreadyJoined: false };
    },
  }),

  revokeChallenge: defineAction({
    description: "대결 링크 철회.",
    request: z.object({ token: z.string().min(16).max(128) }).strict(),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const tokenHash = await sha256OfBase64(btoa(args.token));
      await db.update(schema.viralChallenges).set({ revokedAt: Date.now() })
        .where(eq(schema.viralChallenges.tokenHash, tokenHash));
      return { ok: true };
    },
  }),

  createFriendEval: defineAction({
    description: "친구 평가 요청 링크 (사진 공유 동의 필수).",
    request: z.object({ photoShareConsent: z.literal(true) }).strict(),
    response: z.object({ token: z.string(), expiresAt: z.number() }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const token = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const expiresAt = Date.now() + 7 * 86400_000;
      await db.insert(schema.viralFriendEvals).values({
        id: crypto.randomUUID(), tokenHash: await sha256OfBase64(btoa(token)),
        photoShareConsent: true, expiresAt, createdAt: Date.now(),
      });
      return { token, expiresAt };
    },
  }),

  submitFriendEval: defineAction({
    description: "실제 친구 평가 제출 (0~100, 최대 20건).",
    request: z.object({ token: z.string().min(16).max(128), score: z.number().int().min(0).max(100) }).strict(),
    response: z.object({ ok: z.boolean(), count: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const tokenHash = await sha256OfBase64(btoa(args.token));
      const [row] = await db.select().from(schema.viralFriendEvals).where(eq(schema.viralFriendEvals.tokenHash, tokenHash));
      if (!row || row.revokedAt || row.expiresAt < Date.now() || !row.photoShareConsent)
        fail("EVAL_NOT_FOUND", "평가 링크가 만료됐거나 철회됐어요.");
      const scores = parseJsonField<number[]>(row!.scores, []).value;
      if (scores.length >= 20) fail("EVAL_FULL", "평가가 가득 찼어요.");
      scores.push(args.score);
      await db.update(schema.viralFriendEvals).set({ scores: JSON.stringify(scores) })
        .where(eq(schema.viralFriendEvals.id, row!.id));
      return { ok: true, count: scores.length };
    },
  }),

  getFriendEval: defineAction({
    description: "친구 평가 집계 (실제 입력만, 없으면 null).",
    request: z.object({ token: z.string().min(16).max(128) }).strict(),
    response: z.object({ count: z.number(), average: z.number().nullable() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const tokenHash = await sha256OfBase64(btoa(args.token));
      const [row] = await db.select().from(schema.viralFriendEvals).where(eq(schema.viralFriendEvals.tokenHash, tokenHash));
      if (!row) return { count: 0, average: null };
      const scores = parseJsonField<number[]>(row.scores, []).value;
      return { count: scores.length, average: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null };
    },
  }),

  monthlyWrapped: defineAction({
    description: "실기록 기반 월간 Wrapped (모델버전 그룹 분리).",
    request: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }).strict(),
    response: z.object({ wrapped: z.object({
      month: z.string(), modelVersion: z.string(), count: z.number(), average: z.number(),
      bestScore: z.number(), bestDate: z.string(), topTag: z.string().nullable(),
      topStyleId: z.string().nullable(), phrase: z.string(),
    }).nullable() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.checks)
        .where(and(gte(schema.checks.dateKey, `${args.month}-01`), lte(schema.checks.dateKey, `${args.month}-31`)));
      return { wrapped: monthlyWrapped(rows.map((r) => ({
        dateKey: r.dateKey, score: r.score, modelVersion: r.modelVersion,
        scoringIdentity: scoringIdentity(parseRow(r).record.evaluation?.scoring),
      })), args.month) };
    },
  }),

} satisfies ActionsModule;
