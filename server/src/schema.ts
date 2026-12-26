// Drizzle schema for 외모체크 (neujoh-3.0.0 hybrid).
//
// checks: 하루 대표 기록 1개 (date_key UNIQUE). 원본 사진·전체 랜드마크는
// 저장하지 않고, 점수 재현에 필요한 최소 파생값(MeasurementSnapshot JSON)만
// 저장한다. 과거 기록은 당시 알고리즘 결과로 보존되며, snapshot이 없는
// 레거시 행은 legacy 상태로 취급한다 (누락값 임의 생성 금지).
// anchor_baseline: 초기 30일 창으로 형성된 장기 기준선 snapshot (단일 행).
// settings: 알림 설정 단일 행.

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const checks = sqliteTable("checks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  dateKey: text("date_key").notNull().unique(),
  slot: text("slot", { enum: ["morning", "evening"] }).notNull(),
  status: text("status", { enum: ["valid", "provisional"] }).notNull(),
  score: integer("score").notNull(),
  visualScore: real("visual_score").notNull(),
  conditionScore: real("condition_score"),
  confidence: real("confidence").notNull(),
  categories: text("categories").notNull(),
  contributions: text("contributions"),
  baselineDays: integer("baseline_days").notNull(),
  highlights: text("highlights").notNull(),
  improvementPoints: text("improvement_points").notNull(),
  visualIndicators: text("visual_indicators").notNull(),
  features: text("features").notNull(),
  qualityOk: integer("quality_ok", { mode: "boolean" }).notNull(),
  algorithmVersion: text("algorithm_version").notNull(),
  featureSchemaVersion: text("feature_schema_version")
    .notNull()
    .default("legacy-1.0.0"),
  calibrationVersion: text("calibration_version")
    .notNull()
    .default("legacy-1.0.0"),
  capturedAt: integer("captured_at"),
  timezone: text("timezone"),
  snapshot: text("snapshot"),
  measurementId: text("measurement_id"),
  payloadHash: text("payload_hash"),
  modelVersion: text("model_version"),
  configVersion: text("config_version"),
  revision: integer("revision").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const anchorBaseline = sqliteTable("anchor_baseline", {
  id: integer("id").primaryKey(),
  snapshot: text("snapshot").notNull(),
  formedAt: integer("formed_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** 기준선 전역 revision (optimistic concurrency). 모든 기록 변경이
 * 같은 batch에서 이 값을 증가시켜 읽기-계산-쓰기 경쟁을 감지한다. */
export const baselineState = sqliteTable("baseline_state", {
  id: integer("id").primaryKey(),
  revision: integer("revision").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Pairwise preference: 동의 기반 파생 feature 쌍 + 선택만 저장.
 * 사진·랜드마크·임베딩은 저장하지 않는다. */
export const preferencePairs = sqliteTable("preference_pairs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  choice: text("choice", { enum: ["a", "b", "tie"] }).notNull(),
  featuresA: text("features_a").notNull(),
  featuresB: text("features_b").notNull(),
  algorithmVersion: text("algorithm_version").notNull(),
  featureSchemaVersion: text("feature_schema_version").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Developer Evaluation 실험 측정. 일일 대표 기록(checks)·기준선과
 * 완전히 분리되며, 어떤 기준선 계산도 이 테이블을 읽지 않는다.
 * snapshot JSON에 파생 feature·기준선 snapshot·점수를 보존한다. */
export const experimentMeasurements = sqliteTable("experiment_measurements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: text("session_id").notNull(),
  experimentType: text("experiment_type", {
    enum: [
      "same_image_repeat",
      "same_environment_repeat",
      "lighting_variation",
      "distance_variation",
      "pose_variation",
      "expression_variation",
      "cross_date_comparison",
      "pairwise_preference",
    ],
  }).notNull(),
  measurementId: text("measurement_id").notNull().unique(),
  payloadHash: text("payload_hash").notNull(),
  capturedAt: integer("captured_at").notNull(),
  dateKey: text("date_key").notNull(),
  status: text("status", { enum: ["valid", "provisional", "retake"] }).notNull(),
  score: integer("score"),
  legacyScore: integer("legacy_score"),
  snapshot: text("snapshot").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Pairwise preference 실험 선택 (측정 2건 참조). */
export const experimentPairs = sqliteTable("experiment_pairs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: text("session_id").notNull(),
  measurementIdA: text("measurement_id_a").notNull(),
  measurementIdB: text("measurement_id_b").notNull(),
  choice: text("choice", { enum: ["a", "b", "tie"] }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** 실험용 파라미터 configuration (프로덕션 기본값과 분리). */
export const experimentConfigs = sqliteTable("experiment_configs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  params: text("params").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  alarmEnabled: integer("alarm_enabled", { mode: "boolean" })
    .notNull()
    .default(false),
  alarmSlot: text("alarm_slot", { enum: ["morning", "day", "night"] })
    .notNull()
    .default("morning"),
  /** 개인화 스타일링 프로필 JSON (StylingProfile). 미설정이면 null.
   * 사용자별 DB 파일 격리 안에서 단일 행(id=1)에 보관한다. */
  stylingProfile: text("styling_profile"),
});

/** 학습형 엔진 관리자 학습 샘플. 원본 이미지 미저장 — 참조+embedding만. */
export const trainingSamples = sqliteTable("training_samples", {
  id: text("id").primaryKey(),
  imageRef: text("image_ref").notNull(),
  subjectGroupId: text("subject_group_id").notNull(),
  gender: text("gender", { enum: ["male", "female"] }).notNull(),
  aestheticTier: text("aesthetic_tier", {
    enum: ["exceptional", "high", "ordinary", "needs_styling", "unlabeled"],
  }).notNull(),
  styleTags: text("style_tags").notNull().default("[]"),
  sourceType: text("source_type").notNull(),
  usagePermission: text("usage_permission").notNull(),
  embedding: text("embedding"),
  localFeatures: text("local_features"),
  embeddingVersion: text("embedding_version"),
  featureVersion: text("feature_version"),
  createdAt: integer("created_at").notNull(),
});

/** 관리자 pairwise 라벨 (1=A 우세, 0.5=비슷, 0=B 우세). */
export const trainingPairs = sqliteTable("training_pairs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sampleAId: text("sample_a_id").notNull(),
  sampleBId: text("sample_b_id").notNull(),
  label: real("label").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** 학습 모델 artifact registry. active=1인 행이 최대 1개(원자 교체). */
export const learnedModels = sqliteTable("learned_models", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  modelVersion: text("model_version").notNull().unique(),
  artifact: text("artifact").notNull(),
  status: text("status").notNull(),
  active: integer("active").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

/** 장기기록 사진 (과거/현재). 일일 checks·baseline과 완전히 분리되며
 * 어떤 기준선 계산도 이 테이블을 읽지 않는다 (baseline 오염 금지).
 * 사진은 저장 동의(photoStorage) 후에만, 다운스케일 JPEG로만 보관한다.
 * 학습 이용은 별도 동의(trainingConsent) 없이는 금지다. */
export const longtermPhotos = sqliteTable("longterm_photos", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["past", "current"] }).notNull(),
  datePrecision: text("date_precision", {
    enum: ["exact", "month", "unknown"],
  }).notNull(),
  dateKey: text("date_key"),
  exifDateKey: text("exif_date_key"),
  imageBase64: text("image_base64").notNull(),
  thumbBase64: text("thumb_base64").notNull(),
  mimeType: text("mime_type").notNull().default("image/jpeg"),
  sha256: text("sha256").notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  storageConsentVersion: text("storage_consent_version").notNull(),
  trainingConsent: integer("training_consent", { mode: "boolean" })
    .notNull()
    .default(false),
  trainingConsentVersion: text("training_consent_version"),
  revision: integer("revision").notNull().default(1),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** 장기기록 VLM 비교 결과 cache. 사진 삭제 시 파생 결과도 함께 삭제한다.
 * cache_key는 사진 해시·날짜·질문·프롬프트·모델 버전을 모두 포함한다. */
export const longtermComparisons = sqliteTable("longterm_comparisons", {
  id: text("id").primaryKey(),
  cacheKey: text("cache_key").notNull().unique(),
  questionId: text("question_id").notNull(),
  pastPhotoId: text("past_photo_id").notNull(),
  currentPhotoId: text("current_photo_id").notNull(),
  pastSha256: text("past_sha256").notNull(),
  currentSha256: text("current_sha256").notNull(),
  promptVersion: text("prompt_version").notNull(),
  modelVersion: text("model_version").notNull(),
  result: text("result").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** canonical inference 결과 저장 (멱등성). measurement_id가 키이며
 * 같은 키·다른 payload는 충돌, 같은 payload는 저장 결과 replay다.
 * 사진·embedding 원본은 저장하지 않는다 (해시·점수·모델 snapshot만). */
export const canonicalInferenceResults = sqliteTable(
  "canonical_inference_results",
  {
    measurementId: text("measurement_id").primaryKey(),
    payloadHash: text("payload_hash").notNull(),
    status: text("status").notNull(),
    score: integer("score"),
    result: text("result").notNull(),
    modelSha256: text("model_sha256"),
    artifactSha256: text("artifact_sha256"),
    createdAt: integer("created_at").notNull(),
  },
);

/** 친구 대결: 토큰 해시만 저장, allowlist 정보만 공개. 원본 사진 없음. */
export const viralChallenges = sqliteTable("viral_challenges", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  ownerScore: integer("owner_score").notNull(),
  ownerTags: text("owner_tags").notNull().default("[]"),
  ownerStyleId: text("owner_style_id"),
  ownerSelfEstimate: integer("owner_self_estimate"),
  modelVersion: text("model_version"),
  calibrationVersion: text("calibration_version"),
  shareConsent: integer("share_consent", { mode: "boolean" }).notNull().default(false),
  challengerScore: integer("challenger_score"),
  challengerTags: text("challenger_tags"),
  challengerStyleId: text("challenger_style_id"),
  challengerSelfEstimate: integer("challenger_self_estimate"),
  challengerModelVersion: text("challenger_model_version"),
  challengerCalibrationVersion: text("challenger_calibration_version"),
  challengerConsent: integer("challenger_consent", { mode: "boolean" }).notNull().default(false),
  expiresAt: integer("expires_at").notNull(),
  revokedAt: integer("revoked_at"),
  createdAt: integer("created_at").notNull(),
});

/** 친구 평가 요청: 사진 공유 동의 후에만, 실제 친구 입력만 저장. */
export const viralFriendEvals = sqliteTable("viral_friend_evals", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  photoShareConsent: integer("photo_share_consent", { mode: "boolean" }).notNull().default(false),
  scores: text("scores").notNull().default("[]"),
  expiresAt: integer("expires_at").notNull(),
  revokedAt: integer("revoked_at"),
  createdAt: integer("created_at").notNull(),
});

/** 콘텐츠 분석 cache: 사진 해시+모델+프롬프트+스키마+추구미 키. 실패 미저장. */
export const contentAnalyses = sqliteTable("content_analyses", {
  cacheKey: text("cache_key").primaryKey(),
  result: text("result").notNull(),
  createdAt: integer("created_at").notNull(),
});
