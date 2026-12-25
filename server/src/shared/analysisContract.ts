// 분석 결과 canonical contract (analysis-result-1.0.0).
//
// VLM/로컬 분석 결과를 status discriminated union으로 고정한다.
// complete/partial/not_assessable/failed가 score·category·추천·오류
// 필드의 허용 조합을 타입과 runtime 검증 양쪽에서 강제하므로,
// "부분 평가인데 대표 점수가 있는" 식의 모순된 결과를 만들 수 없다.
// 이 모듈은 순수 함수만 담는다 (DOM·Node·provider 의존 없음).

import {
  VLM_CATEGORY_WEIGHTS,
  type VlmCategoryKey,
} from "./vlmEngine";

export const ANALYSIS_RESULT_SCHEMA_VERSION = "analysis-result-1.0.0";

export const ANALYSIS_CATEGORY_KEYS = [
  "harmony",
  "skin",
  "styling",
  "vibe",
] as const satisfies readonly VlmCategoryKey[];
export type AnalysisCategoryKey = (typeof ANALYSIS_CATEGORY_KEYS)[number];
export type AnalysisCategoryScores = Record<AnalysisCategoryKey, number | null>;

export interface AnalysisRecommendation {
  category: string;
  observation: string;
  action: string;
  reason: string;
  estimatedSeconds: number | null;
  /** canonical 형태에서는 optional이 아니라 명시적 null을 쓴다. */
  colorHex: string | null;
}

export interface AnalysisObservations {
  strongestPoint: string | null;
  improvementPoint: string | null;
}

export interface AnalysisMetadata {
  algorithmVersion: string;
  promptVersion: string | null;
  rubricVersion: string | null;
  provider: string | null;
  model: string | null;
  measurementId: string | null;
  generatedAt: string | null;
}

/* ---------- 오류 분류 ---------- */

export const ANALYSIS_ERROR_CODES = [
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_AUTH_FAILED",
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_TIMEOUT",
  "PROVIDER_NETWORK_ERROR",
  "PROVIDER_SERVER_ERROR",
  "PROVIDER_REQUEST_REJECTED",
  "PROVIDER_STRUCTURED_OUTPUT_UNSUPPORTED",
  "PROVIDER_EMPTY_RESPONSE",
  "PROVIDER_INVALID_RESPONSE",
  "PROVIDER_REFUSAL",
  "PROVIDER_CONTENT_FILTERED",
  "OUTPUT_TRUNCATED",
  "INVALID_JSON",
  "SCHEMA_VALIDATION_FAILED",
  "SCHEMA_UNSUPPORTED",
  "SEMANTIC_VALIDATION_FAILED",
  "SEMANTIC_SCORE_MISMATCH",
  "COST_LIMIT_EXCEEDED",
  "COST_RATE_LIMIT_EXCEEDED",
  "COST_DAILY_LIMIT_EXCEEDED",
  "COST_MONTHLY_LIMIT_EXCEEDED",
  "COST_CONCURRENCY_LIMIT_EXCEEDED",
  "COST_KILL_SWITCH_ENABLED",
  "COST_PROVIDER_QUOTA_EXCEEDED",
] as const;
export type AnalysisErrorCode = (typeof ANALYSIS_ERROR_CODES)[number];

export type AnalysisErrorCategory =
  | "provider"
  | "output"
  | "schema"
  | "semantic"
  | "cost";

/** 기존 클라이언트 분류(classifyVisionFailure)와 호환되는 레거시 코드. */
export type LegacyVisionErrorCode =
  | "VISION_UNAVAILABLE"
  | "VISION_AUTH_FAILED"
  | "VISION_RATE_LIMITED"
  | "VISION_TIMEOUT"
  | "VISION_FAILED";

export interface AnalysisErrorClassification {
  code: AnalysisErrorCode;
  category: AnalysisErrorCategory;
  /** 사용자가 나중에 다시 시도하면 결과가 달라질 수 있는가. */
  retryable: boolean;
  legacyCode: LegacyVisionErrorCode;
}

const ERROR_CLASSIFICATION: Record<
  AnalysisErrorCode,
  Omit<AnalysisErrorClassification, "code">
> = {
  PROVIDER_UNAVAILABLE: { category: "provider", retryable: false, legacyCode: "VISION_UNAVAILABLE" },
  PROVIDER_AUTH_FAILED: { category: "provider", retryable: false, legacyCode: "VISION_AUTH_FAILED" },
  PROVIDER_RATE_LIMITED: { category: "provider", retryable: true, legacyCode: "VISION_RATE_LIMITED" },
  PROVIDER_TIMEOUT: { category: "provider", retryable: true, legacyCode: "VISION_TIMEOUT" },
  PROVIDER_NETWORK_ERROR: { category: "provider", retryable: true, legacyCode: "VISION_FAILED" },
  PROVIDER_SERVER_ERROR: { category: "provider", retryable: true, legacyCode: "VISION_FAILED" },
  PROVIDER_REQUEST_REJECTED: { category: "provider", retryable: false, legacyCode: "VISION_FAILED" },
  PROVIDER_STRUCTURED_OUTPUT_UNSUPPORTED: { category: "provider", retryable: false, legacyCode: "VISION_FAILED" },
  PROVIDER_EMPTY_RESPONSE: { category: "provider", retryable: true, legacyCode: "VISION_FAILED" },
  PROVIDER_INVALID_RESPONSE: { category: "provider", retryable: true, legacyCode: "VISION_FAILED" },
  PROVIDER_REFUSAL: { category: "provider", retryable: false, legacyCode: "VISION_FAILED" },
  PROVIDER_CONTENT_FILTERED: { category: "provider", retryable: false, legacyCode: "VISION_FAILED" },
  OUTPUT_TRUNCATED: { category: "output", retryable: true, legacyCode: "VISION_FAILED" },
  INVALID_JSON: { category: "output", retryable: true, legacyCode: "VISION_FAILED" },
  SCHEMA_VALIDATION_FAILED: { category: "schema", retryable: true, legacyCode: "VISION_FAILED" },
  SCHEMA_UNSUPPORTED: { category: "schema", retryable: false, legacyCode: "VISION_FAILED" },
  SEMANTIC_VALIDATION_FAILED: { category: "semantic", retryable: true, legacyCode: "VISION_FAILED" },
  SEMANTIC_SCORE_MISMATCH: { category: "semantic", retryable: true, legacyCode: "VISION_FAILED" },
  COST_LIMIT_EXCEEDED: { category: "cost", retryable: true, legacyCode: "VISION_RATE_LIMITED" },
  COST_RATE_LIMIT_EXCEEDED: { category: "cost", retryable: true, legacyCode: "VISION_RATE_LIMITED" },
  COST_DAILY_LIMIT_EXCEEDED: { category: "cost", retryable: true, legacyCode: "VISION_RATE_LIMITED" },
  COST_MONTHLY_LIMIT_EXCEEDED: { category: "cost", retryable: false, legacyCode: "VISION_RATE_LIMITED" },
  COST_CONCURRENCY_LIMIT_EXCEEDED: { category: "cost", retryable: true, legacyCode: "VISION_RATE_LIMITED" },
  COST_KILL_SWITCH_ENABLED: { category: "cost", retryable: false, legacyCode: "VISION_RATE_LIMITED" },
  COST_PROVIDER_QUOTA_EXCEEDED: { category: "cost", retryable: false, legacyCode: "VISION_RATE_LIMITED" },
};

export function classifyAnalysisErrorCode(
  code: AnalysisErrorCode,
): AnalysisErrorClassification {
  return { code, ...ERROR_CLASSIFICATION[code] };
}

export function isAnalysisErrorCode(v: unknown): v is AnalysisErrorCode {
  return (
    typeof v === "string" &&
    (ANALYSIS_ERROR_CODES as readonly string[]).includes(v)
  );
}

export interface AnalysisErrorInfo {
  code: AnalysisErrorCode;
  message: string;
  retryable: boolean;
  providerStatus: number | null;
  finishReason: string | null;
}

export interface AnalysisValidationIssue {
  code:
    | "SCHEMA_INVALID_TYPE"
    | "SCHEMA_MISSING_FIELD"
    | "SCHEMA_UNKNOWN_FIELD"
    | "SCHEMA_INVALID_VALUE"
    | "SEMANTIC_VALIDATION_FAILED"
    | "SEMANTIC_SCORE_MISMATCH";
  path: string;
  message: string;
}

/**
 * 분류된 분석 오류. message는 `CODE (LEGACY_CODE): 설명` 형태라
 * 신규 코드로 분류하면서 기존 VISION_* 문자열 기반 분류도 유지된다.
 * provider 원문·응답 본문은 message에 넣지 않는다.
 */
export class AnalysisError extends Error {
  readonly code: AnalysisErrorCode;
  readonly category: AnalysisErrorCategory;
  readonly retryable: boolean;
  readonly legacyCode: LegacyVisionErrorCode;
  readonly providerStatus: number | null;
  readonly finishReason: string | null;
  readonly issues: readonly AnalysisValidationIssue[];

  constructor(
    code: AnalysisErrorCode,
    message: string,
    options: {
      retryable?: boolean;
      providerStatus?: number | null;
      finishReason?: string | null;
      issues?: readonly AnalysisValidationIssue[];
      cause?: unknown;
    } = {},
  ) {
    const classification = classifyAnalysisErrorCode(code);
    const detail = message.trim() || "분석을 완료하지 못했어요.";
    super(
      detail.includes(code)
        ? detail
        : `${code} (${classification.legacyCode}): ${detail}`,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "AnalysisError";
    this.code = code;
    this.category = classification.category;
    this.retryable = options.retryable ?? classification.retryable;
    this.legacyCode = classification.legacyCode;
    this.providerStatus = options.providerStatus ?? null;
    this.finishReason = options.finishReason ?? null;
    this.issues = options.issues ?? [];
  }

  toInfo(): AnalysisErrorInfo {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      providerStatus: this.providerStatus,
      finishReason: this.finishReason,
    };
  }
}

/** HTTP status(+provider 오류 코드 문자열)를 분류한다. 본문은 노출하지 않는다. */
export function analysisErrorCodeForHttpStatus(
  status: number,
  providerCode?: string | null,
): AnalysisErrorCode {
  const code = (providerCode ?? "").toLowerCase();
  if (
    code.includes("insufficient_quota") ||
    code.includes("billing") ||
    code.includes("quota_exceeded")
  ) {
    return "COST_PROVIDER_QUOTA_EXCEEDED";
  }
  if (
    code.includes("response_format") ||
    code.includes("json_schema") ||
    code.includes("structured_output")
  ) {
    return "PROVIDER_STRUCTURED_OUTPUT_UNSUPPORTED";
  }
  if (status === 402) return "COST_PROVIDER_QUOTA_EXCEEDED";
  if (status === 401 || status === 403) return "PROVIDER_AUTH_FAILED";
  if (status === 408) return "PROVIDER_TIMEOUT";
  if (status === 429) return "PROVIDER_RATE_LIMITED";
  if (status >= 500) return "PROVIDER_SERVER_ERROR";
  return "PROVIDER_REQUEST_REJECTED";
}

/**
 * finish_reason/refusal 분류. 정상 종료(stop)면 null.
 * refusal은 content보다 우선한다 (거부 응답의 content는 신뢰하지 않는다).
 */
export function analysisErrorCodeForFinishReason(
  finishReason: string | null | undefined,
  refusal?: string | null,
): AnalysisErrorCode | null {
  if (typeof refusal === "string" && refusal.trim().length > 0) {
    return "PROVIDER_REFUSAL";
  }
  switch (finishReason) {
    case undefined:
    case null:
    case "stop":
      return null;
    case "length":
      return "OUTPUT_TRUNCATED";
    case "content_filter":
      return "PROVIDER_CONTENT_FILTERED";
    default:
      return "PROVIDER_INVALID_RESPONSE";
  }
}

/** 임의 오류를 분류로 환원한다. 알 수 없으면 PROVIDER_INVALID_RESPONSE. */
export function classifyAnalysisError(
  error: unknown,
): AnalysisErrorClassification {
  if (error instanceof AnalysisError) {
    return {
      code: error.code,
      category: error.category,
      retryable: error.retryable,
      legacyCode: error.legacyCode,
    };
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  for (const code of ANALYSIS_ERROR_CODES) {
    if (message.includes(code)) return classifyAnalysisErrorCode(code);
  }
  if (message.includes("VISION_UNAVAILABLE"))
    return classifyAnalysisErrorCode("PROVIDER_UNAVAILABLE");
  if (message.includes("VISION_AUTH_FAILED"))
    return classifyAnalysisErrorCode("PROVIDER_AUTH_FAILED");
  if (message.includes("VISION_TIMEOUT"))
    return classifyAnalysisErrorCode("PROVIDER_TIMEOUT");
  if (message.includes("VISION_RATE_LIMITED"))
    return classifyAnalysisErrorCode("COST_RATE_LIMIT_EXCEEDED");
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return classifyAnalysisErrorCode("PROVIDER_TIMEOUT");
  }
  if (error instanceof SyntaxError) {
    return classifyAnalysisErrorCode("INVALID_JSON");
  }
  return classifyAnalysisErrorCode("PROVIDER_INVALID_RESPONSE");
}

/* ---------- AnalysisResult discriminated union ---------- */

interface AnalysisResultBase {
  schemaVersion: typeof ANALYSIS_RESULT_SCHEMA_VERSION;
  categoryScores: AnalysisCategoryScores;
  observations: AnalysisObservations;
  recommendations: AnalysisRecommendation[];
  limitations: string[];
  metadata: AnalysisMetadata;
}

export interface CompleteAnalysisResult extends AnalysisResultBase {
  status: "complete";
  /** 4개 카테고리 가중합과 일치해야 하는 대표 점수 (0~100). */
  score: number;
  partialScore: null;
  error: null;
}

export interface PartialAnalysisResult extends AnalysisResultBase {
  status: "partial";
  score: null;
  /** 평가된 카테고리만으로 재정규화한 참고값. 대표 점수가 아니다. */
  partialScore: number;
  error: null;
}

export interface NotAssessableAnalysisResult extends AnalysisResultBase {
  status: "not_assessable";
  score: null;
  partialScore: null;
  error: null;
}

export interface FailedAnalysisResult extends AnalysisResultBase {
  status: "failed";
  score: null;
  partialScore: null;
  error: AnalysisErrorInfo;
}

export type AnalysisResult =
  | CompleteAnalysisResult
  | PartialAnalysisResult
  | NotAssessableAnalysisResult
  | FailedAnalysisResult;

export type AnalysisResultStatus = AnalysisResult["status"];

/* ---------- runtime 검증 ---------- */

type Issue = AnalysisValidationIssue;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function issue(
  issues: Issue[],
  code: Issue["code"],
  path: string,
  message: string,
): void {
  issues.push({ code, path, message });
}

function checkKeys(
  issues: Issue[],
  obj: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issue(issues, "SCHEMA_UNKNOWN_FIELD", `${path}.${key}`, "알 수 없는 필드입니다");
    }
  }
  for (const key of required) {
    if (!(key in obj)) {
      issue(issues, "SCHEMA_MISSING_FIELD", `${path}.${key}`, "필수 필드가 없습니다");
    }
  }
}

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function parseText(
  issues: Issue[],
  v: unknown,
  path: string,
  maxLen: number,
  opts: { nullable: boolean; nonEmpty?: boolean },
): string | null {
  if (v === null) {
    if (!opts.nullable) {
      issue(issues, "SCHEMA_INVALID_TYPE", path, "null일 수 없습니다");
    }
    return null;
  }
  if (typeof v !== "string") {
    issue(issues, "SCHEMA_INVALID_TYPE", path, "문자열이어야 합니다");
    return null;
  }
  const trimmed = v.trim();
  if (CONTROL_RE.test(v)) {
    issue(issues, "SCHEMA_INVALID_VALUE", path, "제어 문자를 포함할 수 없습니다");
  }
  if (trimmed.length > maxLen) {
    issue(issues, "SCHEMA_INVALID_VALUE", path, `${maxLen}자 이하여야 합니다`);
  }
  if (opts.nonEmpty && trimmed.length === 0) {
    issue(issues, "SCHEMA_INVALID_VALUE", path, "비어 있을 수 없습니다");
  }
  return trimmed.length === 0 && opts.nullable ? null : trimmed;
}

function parseScore(
  issues: Issue[],
  v: unknown,
  path: string,
  nullable: boolean,
): number | null {
  if (v === null) {
    if (!nullable) issue(issues, "SCHEMA_INVALID_TYPE", path, "null일 수 없습니다");
    return null;
  }
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) {
    issue(issues, "SCHEMA_INVALID_VALUE", path, "0~100 유한 숫자여야 합니다");
    return null;
  }
  return v;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

function parseRecommendation(
  issues: Issue[],
  v: unknown,
  path: string,
): AnalysisRecommendation | null {
  if (!isRecord(v)) {
    issue(issues, "SCHEMA_INVALID_TYPE", path, "객체여야 합니다");
    return null;
  }
  checkKeys(
    issues,
    v,
    ["category", "observation", "action", "reason", "estimatedSeconds", "colorHex"],
    ["category", "observation", "action", "reason", "estimatedSeconds"],
    path,
  );
  const estimated = v.estimatedSeconds;
  let estimatedSeconds: number | null = null;
  if (estimated !== null) {
    if (
      typeof estimated !== "number" ||
      !Number.isInteger(estimated) ||
      estimated < 0 ||
      estimated > 3600
    ) {
      issue(issues, "SCHEMA_INVALID_VALUE", `${path}.estimatedSeconds`, "0~3600 정수 또는 null이어야 합니다");
    } else {
      estimatedSeconds = estimated;
    }
  }
  let colorHex: string | null = null;
  if (v.colorHex !== undefined && v.colorHex !== null) {
    if (typeof v.colorHex !== "string" || !HEX_RE.test(v.colorHex)) {
      issue(issues, "SCHEMA_INVALID_VALUE", `${path}.colorHex`, "#RRGGBB 형식이어야 합니다");
    } else {
      colorHex = v.colorHex.toUpperCase();
    }
  }
  return {
    category: parseText(issues, v.category, `${path}.category`, 40, { nullable: false, nonEmpty: true }) ?? "",
    observation: parseText(issues, v.observation, `${path}.observation`, 300, { nullable: false }) ?? "",
    action: parseText(issues, v.action, `${path}.action`, 300, { nullable: false, nonEmpty: true }) ?? "",
    reason: parseText(issues, v.reason, `${path}.reason`, 300, { nullable: false }) ?? "",
    estimatedSeconds,
    colorHex,
  };
}

function parseMetadata(
  issues: Issue[],
  v: unknown,
  path: string,
): AnalysisMetadata | null {
  if (!isRecord(v)) {
    issue(issues, "SCHEMA_INVALID_TYPE", path, "객체여야 합니다");
    return null;
  }
  const fields = [
    "algorithmVersion",
    "promptVersion",
    "rubricVersion",
    "provider",
    "model",
    "measurementId",
    "generatedAt",
  ] as const;
  checkKeys(issues, v, fields, fields, path);
  const generatedAt = parseText(issues, v.generatedAt, `${path}.generatedAt`, 64, { nullable: true });
  if (
    generatedAt !== null &&
    (!ISO_DATE_RE.test(generatedAt) || Number.isNaN(Date.parse(generatedAt)))
  ) {
    issue(issues, "SCHEMA_INVALID_VALUE", `${path}.generatedAt`, "ISO 날짜여야 합니다");
  }
  return {
    algorithmVersion:
      parseText(issues, v.algorithmVersion, `${path}.algorithmVersion`, 100, { nullable: false, nonEmpty: true }) ?? "",
    promptVersion: parseText(issues, v.promptVersion, `${path}.promptVersion`, 100, { nullable: true }),
    rubricVersion: parseText(issues, v.rubricVersion, `${path}.rubricVersion`, 100, { nullable: true }),
    provider: parseText(issues, v.provider, `${path}.provider`, 100, { nullable: true }),
    model: parseText(issues, v.model, `${path}.model`, 200, { nullable: true }),
    measurementId: parseText(issues, v.measurementId, `${path}.measurementId`, 200, { nullable: true }),
    generatedAt,
  };
}

function parseErrorInfo(
  issues: Issue[],
  v: unknown,
  path: string,
): AnalysisErrorInfo | null {
  if (!isRecord(v)) {
    issue(issues, "SCHEMA_INVALID_TYPE", path, "객체여야 합니다");
    return null;
  }
  const fields = ["code", "message", "retryable", "providerStatus", "finishReason"] as const;
  checkKeys(issues, v, fields, fields, path);
  if (!isAnalysisErrorCode(v.code)) {
    issue(issues, "SCHEMA_INVALID_VALUE", `${path}.code`, "알 수 없는 오류 코드입니다");
    return null;
  }
  if (typeof v.retryable !== "boolean") {
    issue(issues, "SCHEMA_INVALID_TYPE", `${path}.retryable`, "boolean이어야 합니다");
  }
  const providerStatus = v.providerStatus;
  if (
    providerStatus !== null &&
    (typeof providerStatus !== "number" ||
      !Number.isInteger(providerStatus) ||
      providerStatus < 100 ||
      providerStatus > 599)
  ) {
    issue(issues, "SCHEMA_INVALID_VALUE", `${path}.providerStatus`, "100~599 정수 또는 null이어야 합니다");
  }
  const classification = classifyAnalysisErrorCode(v.code);
  if (v.retryable === true && !classification.retryable) {
    issue(
      issues,
      "SEMANTIC_VALIDATION_FAILED",
      `${path}.retryable`,
      `${v.code}는 재시도 가능으로 표시할 수 없습니다`,
    );
  }
  return {
    code: v.code,
    message:
      parseText(issues, v.message, `${path}.message`, 500, { nullable: false, nonEmpty: true }) ?? "",
    retryable: v.retryable === true,
    providerStatus: typeof providerStatus === "number" ? providerStatus : null,
    finishReason: parseText(issues, v.finishReason, `${path}.finishReason`, 64, { nullable: true }),
  };
}

/** 카테고리 가중합 (평가된 카테고리만 재정규화). 평가된 것이 없으면 null. */
export function weightedCategoryScore(
  categoryScores: AnalysisCategoryScores,
): number | null {
  let weightSum = 0;
  let total = 0;
  for (const key of ANALYSIS_CATEGORY_KEYS) {
    const value = categoryScores[key];
    if (value === null) continue;
    weightSum += VLM_CATEGORY_WEIGHTS[key];
    total += VLM_CATEGORY_WEIGHTS[key] * value;
  }
  if (weightSum <= 0) return null;
  return Math.round((total / weightSum) * 10) / 10;
}

export type AnalysisResultValidation =
  | { ok: true; value: AnalysisResult; issues: [] }
  | { ok: false; value: null; issues: AnalysisValidationIssue[] };

/**
 * canonical schema + 의미 일관성 검증.
 * - complete: 전 카테고리 평가 + score가 가중합과 일치(±0.15)
 * - partial: 일부만 평가 + partialScore가 재정규화 가중합과 일치
 * - not_assessable/failed: 점수·카테고리·추천이 비어 있어야 한다
 */
export function validateAnalysisResult(input: unknown): AnalysisResultValidation {
  const issues: Issue[] = [];
  if (!isRecord(input)) {
    issue(issues, "SCHEMA_INVALID_TYPE", "$", "객체여야 합니다");
    return { ok: false, value: null, issues };
  }
  const fields = [
    "schemaVersion",
    "status",
    "score",
    "partialScore",
    "categoryScores",
    "observations",
    "recommendations",
    "limitations",
    "metadata",
    "error",
  ] as const;
  checkKeys(issues, input, fields, fields, "$");
  if (input.schemaVersion !== ANALYSIS_RESULT_SCHEMA_VERSION) {
    issue(issues, "SCHEMA_INVALID_VALUE", "$.schemaVersion", `${ANALYSIS_RESULT_SCHEMA_VERSION}이어야 합니다`);
  }
  const status = input.status;
  if (
    status !== "complete" &&
    status !== "partial" &&
    status !== "not_assessable" &&
    status !== "failed"
  ) {
    issue(issues, "SCHEMA_INVALID_VALUE", "$.status", "알 수 없는 status입니다");
    return { ok: false, value: null, issues };
  }

  // categoryScores
  const categoryScores = {
    harmony: null,
    skin: null,
    styling: null,
    vibe: null,
  } as AnalysisCategoryScores;
  if (!isRecord(input.categoryScores)) {
    issue(issues, "SCHEMA_INVALID_TYPE", "$.categoryScores", "객체여야 합니다");
  } else {
    checkKeys(issues, input.categoryScores, ANALYSIS_CATEGORY_KEYS, ANALYSIS_CATEGORY_KEYS, "$.categoryScores");
    for (const key of ANALYSIS_CATEGORY_KEYS) {
      categoryScores[key] = parseScore(
        issues,
        input.categoryScores[key],
        `$.categoryScores.${key}`,
        true,
      );
    }
  }
  const assessed = ANALYSIS_CATEGORY_KEYS.filter((k) => categoryScores[k] !== null);

  // observations
  let observations: AnalysisObservations = { strongestPoint: null, improvementPoint: null };
  if (!isRecord(input.observations)) {
    issue(issues, "SCHEMA_INVALID_TYPE", "$.observations", "객체여야 합니다");
  } else {
    checkKeys(issues, input.observations, ["strongestPoint", "improvementPoint"], ["strongestPoint", "improvementPoint"], "$.observations");
    observations = {
      strongestPoint: parseText(issues, input.observations.strongestPoint, "$.observations.strongestPoint", 300, { nullable: true }),
      improvementPoint: parseText(issues, input.observations.improvementPoint, "$.observations.improvementPoint", 300, { nullable: true }),
    };
  }

  // recommendations / limitations
  const recommendations: AnalysisRecommendation[] = [];
  if (!Array.isArray(input.recommendations)) {
    issue(issues, "SCHEMA_INVALID_TYPE", "$.recommendations", "배열이어야 합니다");
  } else {
    if (input.recommendations.length > 3) {
      issue(issues, "SCHEMA_INVALID_VALUE", "$.recommendations", "최대 3개여야 합니다");
    }
    input.recommendations.forEach((rec, i) => {
      const parsed = parseRecommendation(issues, rec, `$.recommendations[${i}]`);
      if (parsed) recommendations.push(parsed);
    });
  }
  const limitations: string[] = [];
  if (!Array.isArray(input.limitations)) {
    issue(issues, "SCHEMA_INVALID_TYPE", "$.limitations", "배열이어야 합니다");
  } else {
    if (input.limitations.length > 6) {
      issue(issues, "SCHEMA_INVALID_VALUE", "$.limitations", "최대 6개여야 합니다");
    }
    input.limitations.forEach((item, i) => {
      const parsed = parseText(issues, item, `$.limitations[${i}]`, 300, { nullable: false, nonEmpty: true });
      if (parsed) limitations.push(parsed);
    });
  }

  const metadata = parseMetadata(issues, input.metadata, "$.metadata");
  const score = parseScore(issues, input.score, "$.score", true);
  const partialScore = parseScore(issues, input.partialScore, "$.partialScore", true);
  const error =
    input.error === null ? null : parseErrorInfo(issues, input.error, "$.error");

  // status별 의미 일관성
  const expected = weightedCategoryScore(categoryScores);
  const scoreMismatch = (actual: number | null, path: string) => {
    if (actual !== null && expected !== null && Math.abs(actual - expected) > 0.15) {
      issue(
        issues,
        "SEMANTIC_SCORE_MISMATCH",
        path,
        `카테고리 가중합 ${expected}와 일치하지 않습니다`,
      );
    }
  };
  if (status === "complete") {
    if (assessed.length !== ANALYSIS_CATEGORY_KEYS.length) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.categoryScores", "complete는 전 카테고리가 평가되어야 합니다");
    }
    if (score === null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.score", "complete는 대표 점수가 필요합니다");
    }
    if (partialScore !== null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.partialScore", "complete의 partialScore는 null이어야 합니다");
    }
    if (error !== null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.error", "complete의 error는 null이어야 합니다");
    }
    if (!observations.strongestPoint) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.observations.strongestPoint", "complete는 관찰 근거가 필요합니다");
    }
    scoreMismatch(score, "$.score");
  } else if (status === "partial") {
    if (assessed.length === 0 || assessed.length === ANALYSIS_CATEGORY_KEYS.length) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.categoryScores", "partial은 일부 카테고리만 평가되어야 합니다");
    }
    if (score !== null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.score", "partial의 대표 점수는 null이어야 합니다");
    }
    if (partialScore === null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.partialScore", "partial은 참고값이 필요합니다");
    }
    if (error !== null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.error", "partial의 error는 null이어야 합니다");
    }
    scoreMismatch(partialScore, "$.partialScore");
  } else {
    // not_assessable / failed
    if (assessed.length > 0) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.categoryScores", `${status}는 카테고리 점수가 비어 있어야 합니다`);
    }
    if (score !== null || partialScore !== null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.score", `${status}는 점수가 null이어야 합니다`);
    }
    if (recommendations.length > 0) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.recommendations", `${status}는 추천이 비어 있어야 합니다`);
    }
    if (observations.strongestPoint !== null || observations.improvementPoint !== null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.observations", `${status}는 관찰이 비어 있어야 합니다`);
    }
    if (status === "not_assessable") {
      if (error !== null) {
        issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.error", "not_assessable의 error는 null이어야 합니다");
      }
      if (limitations.length === 0) {
        issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.limitations", "not_assessable은 사유가 필요합니다");
      }
    } else if (error === null) {
      issue(issues, "SEMANTIC_VALIDATION_FAILED", "$.error", "failed는 오류 정보가 필요합니다");
    }
  }

  if (issues.length > 0 || !metadata) {
    return { ok: false, value: null, issues };
  }
  const base: AnalysisResultBase = {
    schemaVersion: ANALYSIS_RESULT_SCHEMA_VERSION,
    categoryScores,
    observations,
    recommendations,
    limitations,
    metadata,
  };
  const value: AnalysisResult =
    status === "complete"
      ? { ...base, status, score: score!, partialScore: null, error: null }
      : status === "partial"
        ? { ...base, status, score: null, partialScore: partialScore!, error: null }
        : status === "not_assessable"
          ? { ...base, status, score: null, partialScore: null, error: null }
          : { ...base, status, score: null, partialScore: null, error: error! };
  return { ok: true, value, issues: [] };
}

/** 타입 단언 대체용 파서. 유효하지 않으면 null. */
export function parseAnalysisResult(input: unknown): AnalysisResult | null {
  const result = validateAnalysisResult(input);
  return result.ok ? result.value : null;
}

export function isAnalysisResult(input: unknown): input is AnalysisResult {
  return validateAnalysisResult(input).ok;
}

/** 실패 결과를 canonical 형태로 만든다 (점수·추천은 비운다). */
export function failedAnalysisResult(
  error: AnalysisError | AnalysisErrorInfo,
  metadata: AnalysisMetadata,
  limitations: string[] = [],
): FailedAnalysisResult {
  return {
    schemaVersion: ANALYSIS_RESULT_SCHEMA_VERSION,
    status: "failed",
    score: null,
    partialScore: null,
    categoryScores: { harmony: null, skin: null, styling: null, vibe: null },
    observations: { strongestPoint: null, improvementPoint: null },
    recommendations: [],
    limitations: limitations.slice(0, 6),
    metadata,
    error: error instanceof AnalysisError ? error.toInfo() : error,
  };
}
