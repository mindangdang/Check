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
