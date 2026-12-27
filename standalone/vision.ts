// 독립 Vision: OpenAI 호환 Chat Completions API 호출.
// ctx.inference.complete(prompt, {schema, system, images}) 계약을 그대로
// 구현하므로 analyzeStyleVision 액션 코드는 수정 없이 동작한다.
//
// 환경 변수 (서버에만 보관, 클라이언트 노출 금지):
//   VISION_API_KEY      필수. 없으면 Vision만 비활성화되고 로컬 분석은 정상.
//   VISION_API_BASE_URL 기본 https://api.openai.com/v1
//   VISION_MODEL        기본 gpt-4o-mini (이미지 입력 지원 모델이어야 함)
//   VISION_RATE_PER_MINUTE       사용자 분당 시도 상한 (기본 6, 재시도 포함)
//   VISION_DAILY_LIMIT           사용자 일일 시도 상한 (기본 30)
//   VISION_GLOBAL_DAILY_LIMIT    전역 일일 시도 상한 (기본 500)
//   VISION_TIMEOUT_MS            총시간 예산 (기본: Vercel 50초, 그 외 90초)
//   VISION_PROVIDER              openai | openai-compatible (기본: base URL로 추론)
//   VISION_STRUCTURED_OUTPUT     auto | json_schema | json_object
//                                auto 기본값: OpenAI는 native json_schema strict,
//                                그 외 호환 제공자는 json_object fallback.
//                                strict 미지원 제공자는 json_object로 명시한다.
//
// 정책: 촬영 전 명시적 동의는 기존 액션 스키마(consent: literal true)가
// 강제한다. 이미지는 ROI만 전송되고 서버에 저장하지 않는다.
// 개인화 맥락(StylingContext: occasion/desiredVibe·선호/제외·메이크업
// 선호·가용 시간)은 액션이 prompt 줄로 변환해 전달하며, 여기서
// 추가 개인정보를 덧붙이지 않는다. 응답은 액션이 넘긴 zod schema로
// 검증하고, measurementId 연결·중복 claim은 액션이 담당한다. 제공자 측
// 보존 정책은 선택한 제공자 계약으로 확인해야 한다 (docs/MIGRATION.md).
// measurementId 필수화와 동시 중복 claim은 액션이 담당하고, 여기서는
// 비용 캡(분당/일일/전역, 재시도 포함 카운트)과 총시간 예산을 강제한다
// (SEC-05/RT-03). 일일/전역 캡은 인메모리 sliding window와 영속 usage
// store(usage.ts, DATA_DIR/usage.db)를 병행한다: 둘 다 통과해야 시도할
// 수 있어 재시작 후에도 일일 상한이 유지되고, kill switch
// (USAGE_KILL_SWITCH=1 또는 usage DB 플래그)가 켜지면 즉시 거부한다.
// store가 주입되지 않은 환경(테스트 등)은 인메모리 캡만으로 동작한다.
// Vercel staging의 usage.db는 /tmp라 인스턴스별로 느슨해지는 한계가 있다.

import { z } from "zod";
import { SlidingWindowLimiter } from "./limits";
import type { UsageStore } from "./usage";
import type { InferenceOptions } from "./shims/space-sdk";
import {
  estimateCostUsd,
  LUNA_MODEL,
  type ModelPrice,
  type TokenUsage,
} from "../server/src/shared/vlmEngine";
import {
  AnalysisError,
  analysisErrorCodeForFinishReason,
  analysisErrorCodeForHttpStatus,
  validateAnalysisResult,
  type AnalysisErrorCode,
  type AnalysisValidationIssue,
} from "../server/src/shared/analysisContract";

export { AnalysisError as VisionInferenceError };
export type { AnalysisErrorCode as VisionErrorCode };

export interface VisionConfig {
  apiKey: string | null;
  baseUrl: string;
  model: string;
  reasoningEffort?: string;
  perMinuteLimit: number;
  dailyLimit: number;
  globalDailyLimit: number;
  /** 재시도를 포함한 총시간 예산. Vercel 함수 60초 한도 안에 둔다. */
  totalTimeoutMs: number;
  /**
   * 평가 엔진 선택. 기본 legacy(neujoh-4.0.0 rubric 결합).
   * vlm-lite는 경량 VLM 단일 호출 엔진(neujoh-vlm-1.0.0)으로,
   * 실측 비교 완료 전까지 명시 설정 시에만 활성화된다.
   */
  engine: "legacy" | "vlm-lite";
  /** 월 비용 상한(USD, 추정). 0이면 상한 없음. 초과 시 Vision만 거부. */
  monthlyCostLimitUsd: number;
  /** 모델 가격 override (가격표 변경 시). null이면 내장 표 사용. */
  priceOverride: ModelPrice | null;
  /** USAGE_KILL_SWITCH=1. store 주입 여부와 무관하게 Vision을 즉시 막는다. */
  usageKillSwitch?: boolean;
  /**
   * 제공자 capability 판정용. 미지정이면 baseUrl hostname으로 추론한다
   * (api.openai.com -> openai, 그 외 -> openai-compatible).
   */
  provider?: VisionProvider;
  /**
   * 구조화 출력 모드. 미지정/auto면 provider capability를 따른다:
   * openai는 native json_schema strict, 호환 제공자는 json_object.
   * strict 미지원 제공자는 "json_object"로 명시해 fallback한다.
   */
  structuredOutput?: VisionStructuredOutputMode;
}

export type VisionProvider = "openai" | "openai-compatible";
export type VisionStructuredOutputMode = "auto" | "json_schema" | "json_object";
export type ResolvedVisionStructuredOutput = "json_schema" | "json_object";

export interface VisionProviderCapability {
  provider: VisionProvider;
  structuredOutput: ResolvedVisionStructuredOutput;
  strict: boolean;
  source: "env" | "config" | "provider-default";
}

function normalizeVisionProvider(
  raw: string | undefined,
): VisionProvider | undefined {
  const value = raw?.trim().toLowerCase();
  if (value === "openai") return "openai";
  if (
    value === "openai-compatible" ||
    value === "openai_compatible" ||
    value === "compatible"
  ) {
    return "openai-compatible";
  }
  return undefined;
}

function normalizeStructuredOutputMode(
  raw: string | undefined,
): VisionStructuredOutputMode | undefined {
  const value = raw?.trim().toLowerCase().replace(/-/g, "_");
  if (value === "auto") return "auto";
  if (value === "json_schema" || value === "strict") return "json_schema";
  if (value === "json_object" || value === "object") return "json_object";
  return undefined;
}

/** baseUrl hostname으로 provider를 추론한다. 파싱 실패 시 호환 제공자로 본다. */
export function inferVisionProvider(baseUrl: string): VisionProvider {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "api.openai.com" || host.endsWith(".openai.azure.com")) {
      return "openai";
    }
  } catch {
    /* 아래 fallback */
  }
  return "openai-compatible";
}

/**
 * provider capability 결정. 명시 설정이 항상 우선하고, auto에서는
 * OpenAI만 native strict를 기본으로 쓴다 (미지원 제공자는 env로
 * VISION_STRUCTURED_OUTPUT=json_object fallback).
 */
export function resolveVisionProviderCapability(
  config: Pick<VisionConfig, "baseUrl" | "provider" | "structuredOutput">,
): VisionProviderCapability {
  const provider = config.provider ?? inferVisionProvider(config.baseUrl);
  const requested = config.structuredOutput ?? "auto";
  if (requested !== "auto") {
    return {
      provider,
      structuredOutput: requested,
      strict: requested === "json_schema",
      source: "config",
    };
  }
  const structuredOutput: ResolvedVisionStructuredOutput =
    provider === "openai" ? "json_schema" : "json_object";
  return {
    provider,
    structuredOutput,
    strict: structuredOutput === "json_schema",
    source: "provider-default",
  };
}

function envInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const n = Number(env[name] ?? "");
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function visionConfigFromEnv(
  env: Record<string, string | undefined>,
): VisionConfig {
  const onVercel = Boolean(env.VERCEL);
  const timeoutMs = envInt(env, "VISION_TIMEOUT_MS", onVercel ? 50_000 : 90_000);
  const priceIn = Number(env.VISION_PRICE_INPUT_USD_PER_1M ?? "");
  const priceOut = Number(env.VISION_PRICE_OUTPUT_USD_PER_1M ?? "");
  const monthlyLimit = Number(env.VISION_MONTHLY_COST_LIMIT_USD ?? "");
  return {
    apiKey: env.VISION_API_KEY ?? null,
    baseUrl: (env.VISION_API_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
    model: env.VISION_MODEL ?? "gpt-4o-mini",
    reasoningEffort: env.VISION_REASONING_EFFORT?.trim(),
    perMinuteLimit: envInt(env, "VISION_RATE_PER_MINUTE", 6),
    dailyLimit: envInt(env, "VISION_DAILY_LIMIT", 30),
    globalDailyLimit: envInt(env, "VISION_GLOBAL_DAILY_LIMIT", 500),
    // Vercel에서는 함수 한도(60초)를 넘지 않게 강제 캡한다 (RT-03).
    totalTimeoutMs: onVercel ? Math.min(timeoutMs, 50_000) : Math.min(timeoutMs, 120_000),
    engine: env.VISION_ENGINE === "vlm-lite" ? "vlm-lite" : "legacy",
    monthlyCostLimitUsd:
      Number.isFinite(monthlyLimit) && monthlyLimit > 0 ? monthlyLimit : 0,
    priceOverride:
      env.VISION_MODEL !== LUNA_MODEL && Number.isFinite(priceIn) && priceIn >= 0 &&
      Number.isFinite(priceOut) && priceOut >= 0 &&
      (env.VISION_PRICE_INPUT_USD_PER_1M || env.VISION_PRICE_OUTPUT_USD_PER_1M)
        ? { inputUsdPer1M: priceIn, outputUsdPer1M: priceOut }
        : null,
    usageKillSwitch: env.USAGE_KILL_SWITCH === "1",
    provider: normalizeVisionProvider(env.VISION_PROVIDER),
    structuredOutput:
      normalizeStructuredOutputMode(env.VISION_STRUCTURED_OUTPUT) ?? "auto",
  };
}

/* 월 비용 추정 누적 (인메모리, 단일 프로세스 기준).
 * 제공자 usage 응답으로 추정하며 실제 청구액과 다를 수 있다.
 * Vercel staging에서는 인스턴스별로 느슨해진다. */
let monthlyCostUsd = 0;
let monthlyCostMonth = "";

export function recordVisionUsage(
  config: VisionConfig,
  usage: TokenUsage,
  now = new Date(),
): number | null {
  const month = `${now.getUTCFullYear()}-${now.getUTCMonth()}`;
  if (month !== monthlyCostMonth) {
    monthlyCostMonth = month;
    monthlyCostUsd = 0;
  }
  const cost = estimateCostUsd(config.model, usage, config.priceOverride);
  if (cost != null) monthlyCostUsd += cost;
  return cost;
}

export function monthlyCostExceeded(
  config: VisionConfig,
  now = new Date(),
): boolean {
  if (config.monthlyCostLimitUsd <= 0) return false;
  const month = `${now.getUTCFullYear()}-${now.getUTCMonth()}`;
  if (month !== monthlyCostMonth) return false;
  return monthlyCostUsd >= config.monthlyCostLimitUsd;
}

// 시도 단위 카운터. 설정값이 바뀌면 새 limiter로 교체한다 (테스트 포함).
let minuteLimiter: SlidingWindowLimiter | null = null;
let minuteLimitValue = 0;
let dailyLimiter: SlidingWindowLimiter | null = null;
let dailyLimitValue = 0;
let globalDailyLimiter: SlidingWindowLimiter | null = null;
let globalDailyLimitValue = 0;

function limiterFor(
  current: SlidingWindowLimiter | null,
  currentValue: number,
  limit: number,
  windowMs: number,
): SlidingWindowLimiter {
  return current && currentValue === limit
    ? current
    : new SlidingWindowLimiter(limit, windowMs);
}

/** 사용자 분당 상한 (기존 테스트/호출부 호환용). */
export function checkVisionRateLimit(
  userId: string,
  now = Date.now(),
  limit = 6,
): boolean {
  minuteLimiter = limiterFor(minuteLimiter, minuteLimitValue, limit, 60_000);
  minuteLimitValue = limit;
  return minuteLimiter.check(userId, now).allowed;
}

function visionLimiters(config: VisionConfig) {
  minuteLimiter = limiterFor(minuteLimiter, minuteLimitValue, config.perMinuteLimit, 60_000);
  minuteLimitValue = config.perMinuteLimit;
  dailyLimiter = limiterFor(dailyLimiter, dailyLimitValue, config.dailyLimit, 24 * 60 * 60_000);
  dailyLimitValue = config.dailyLimit;
  globalDailyLimiter = limiterFor(
    globalDailyLimiter,
    globalDailyLimitValue,
    config.globalDailyLimit,
    24 * 60 * 60_000,
  );
  globalDailyLimitValue = config.globalDailyLimit;
  return { minuteLimiter, dailyLimiter, globalDailyLimiter };
}

/** 인메모리 캡 허용 여부만 본다 (기록 없음). 영속 캡과 순서 조율용. */
export function peekVisionAttempt(
  config: VisionConfig,
  userId: string,
  now = Date.now(),
): boolean {
  const { minuteLimiter, dailyLimiter, globalDailyLimiter } = visionLimiters(config);
  return (
    minuteLimiter.peek(userId, now).allowed &&
    dailyLimiter.peek(userId, now).allowed &&
    globalDailyLimiter.peek("__global__", now).allowed
  );
}

/**
 * 제공자 시도 1회를 캡에 기록한다. 분당/일일/전역 중 하나라도
 * 초과하면 false. 재시도도 각각 기록되므로 재시도로 캡을 우회할 수 없다.
 */
export function consumeVisionAttempt(
  config: VisionConfig,
  userId: string,
  now = Date.now(),
): boolean {
  if (!peekVisionAttempt(config, userId, now)) return false;
  const { minuteLimiter, dailyLimiter, globalDailyLimiter } = visionLimiters(config);
  minuteLimiter.check(userId, now);
  dailyLimiter.check(userId, now);
  globalDailyLimiter.check("__global__", now);
  return true;
}

/**
 * 시도 1회의 최종 게이트: 인메모리 캡 peek → 영속 usage 캡 consume →
 * 인메모리 캡 consume. 전부 동기 구간이라 사이에 끼어들 수 없고,
 * 어느 쪽이 거부해도 반대쪽 카운터가 헛되이 오르지 않는다.
 * 거부 사유 문자열을, 허용이면 null을 반환한다.
 */
export function consumeVisionAttemptWithUsage(
  config: VisionConfig,
  userId: string,
  usageStore?: UsageStore | null,
): string | null {
  if (config.usageKillSwitch) return "kill_switch";
  if (!peekVisionAttempt(config, userId)) return "in_memory_limit";
  if (usageStore) {
    const decision = usageStore.tryConsume({ bucket: "vision", subjectId: userId });
    if (!decision.allowed) return decision.reason ?? "usage_limit";
  }
  // peek 직후 동기 consume이라 실패할 수 없지만, 방어적으로 사유를 남긴다.
  return consumeVisionAttempt(config, userId) ? null : "in_memory_limit";
}

/* ---------- native structured output (json_schema strict) ---------- */

type JsonSchemaObject = Record<string, unknown>;

function isSchemaRecord(v: unknown): v is JsonSchemaObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const STRICT_UNSUPPORTED_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "default",
  "examples",
  "readOnly",
  "writeOnly",
  "deprecated",
  "minLength",
  "maxLength",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "patternProperties",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",
]);

const STRICT_SUPPORTED_FORMATS = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "ipv4",
  "ipv6",
  "uuid",
]);

function schemaUnsupported(path: string, detail: string): AnalysisError {
  return new AnalysisError(
    "SCHEMA_UNSUPPORTED",
    `strict JSON Schema로 변환할 수 없어요 (${path}: ${detail}). ` +
      "VISION_STRUCTURED_OUTPUT=json_object로 fallback하거나 스키마를 단순화해주세요.",
  );
}

/** optional 속성을 strict 모드의 required+nullable 형태로 바꾼다. */
function makeNullable(schema: JsonSchemaObject): JsonSchemaObject {
  if (schema.type === "null") return schema;
  if (Array.isArray(schema.type)) {
    return schema.type.includes("null")
      ? schema
      : { ...schema, type: [...schema.type, "null"] };
  }
  if (typeof schema.type === "string") {
    const { type, ...rest } = schema;
    // enum이 있으면 null을 값 목록에도 넣어야 한다.
    const enumValues = Array.isArray(rest.enum)
      ? rest.enum.includes(null)
        ? rest.enum
        : [...rest.enum, null]
      : undefined;
    return {
      ...rest,
      ...(enumValues ? { enum: enumValues } : {}),
      type: [type, "null"],
    };
  }
  if (Array.isArray(schema.anyOf)) {
    const hasNull = schema.anyOf.some(
      (branch) => isSchemaRecord(branch) && branch.type === "null",
    );
    return hasNull
      ? schema
      : { ...schema, anyOf: [...schema.anyOf, { type: "null" }] };
  }
  // $ref 등 타입이 드러나지 않는 스키마는 anyOf로 감싼다.
  return { anyOf: [schema, { type: "null" }] };
}

/**
 * JSON Schema를 OpenAI strict structured output 부분집합으로 변환한다.
 * - 모든 object: additionalProperties=false, 전 속성 required
 *   (optional 속성은 nullable로 승격하고, 응답의 null은 로컬 검증 전에 제거)
 * - 미지원 키워드(minLength 등)는 제거하고 로컬 zod 검증이 최종 강제
 * - record(동적 키)·not·조건부 스키마는 변환 불가 -> SCHEMA_UNSUPPORTED
 */
export function toStrictJsonSchema(schema: unknown): JsonSchemaObject {
  const convert = (node: unknown, path: string): JsonSchemaObject => {
    if (node === true) return {};
    if (node === false) throw schemaUnsupported(path, "false 스키마");
    if (!isSchemaRecord(node)) {
      throw schemaUnsupported(path, "객체가 아닌 스키마");
    }
    if ("not" in node || "if" in node || "then" in node || "else" in node) {
      throw schemaUnsupported(path, "not/조건부 스키마");
    }
    if (Array.isArray(node.allOf)) {
      // object intersection은 properties/required를 합쳐야 strict 모드에서
      // 각 branch의 additionalProperties=false와 충돌하지 않는다.
      const extraKeys = Object.keys(node).filter(
        (key) => !["allOf", "title", "description", "$defs", "definitions"].includes(key),
      );
      if (extraKeys.length > 0) throw schemaUnsupported(path, "복합 allOf");
      const properties: JsonSchemaObject = {};
      const required = new Set<string>();
      for (const branch of node.allOf) {
        if (
          !isSchemaRecord(branch) ||
          (branch.type !== "object" && !isSchemaRecord(branch.properties)) ||
          "allOf" in branch ||
          "anyOf" in branch ||
          "oneOf" in branch ||
          "$ref" in branch
        ) {
          throw schemaUnsupported(path, "object가 아닌 allOf branch");
        }
        if (isSchemaRecord(branch.properties)) {
          for (const [name, child] of Object.entries(branch.properties)) {
            if (
              name in properties &&
              JSON.stringify(properties[name]) !== JSON.stringify(child)
            ) {
              throw schemaUnsupported(path, `allOf 속성 충돌: ${name}`);
            }
            properties[name] = child;
          }
        }
        if (Array.isArray(branch.required)) {
          for (const name of branch.required) {
            if (typeof name === "string") required.add(name);
          }
        }
      }
      return convert(
        {
          ...(typeof node.title === "string" ? { title: node.title } : {}),
          ...(typeof node.description === "string"
            ? { description: node.description }
            : {}),
          ...("$defs" in node ? { $defs: node.$defs } : {}),
          ...("definitions" in node ? { definitions: node.definitions } : {}),
          type: "object",
          properties,
          required: [...required],
          additionalProperties: false,
        },
        path,
      );
    }
    const out: JsonSchemaObject = {};
    for (const [key, value] of Object.entries(node)) {
      if (STRICT_UNSUPPORTED_KEYWORDS.has(key)) continue;
      switch (key) {
        case "properties": {
          if (!isSchemaRecord(value)) throw schemaUnsupported(path, "properties");
          const properties: JsonSchemaObject = {};
          for (const [name, child] of Object.entries(value)) {
            properties[name] = convert(child, `${path}.properties.${name}`);
          }
          out.properties = properties;
          break;
        }
        case "items":
          out.items = convert(value, `${path}.items`);
          break;
        case "prefixItems":
          throw schemaUnsupported(path, "tuple(prefixItems)");
        case "anyOf":
        case "oneOf": {
          if (!Array.isArray(value) || value.length === 0) {
            throw schemaUnsupported(path, key);
          }
          out.anyOf = value.map((branch, i) =>
            convert(branch, `${path}.anyOf[${i}]`),
          );
          break;
        }
        case "allOf":
          throw schemaUnsupported(path, key);
        case "$defs":
        case "definitions": {
          if (!isSchemaRecord(value)) throw schemaUnsupported(path, key);
          const defs: JsonSchemaObject = {};
          for (const [name, child] of Object.entries(value)) {
            defs[name] = convert(child, `${path}.${key}.${name}`);
          }
          out.$defs = defs;
          break;
        }
        case "additionalProperties": {
          if (isSchemaRecord(value) || value === true) {
            // 동적 키(record)는 strict 모드로 표현할 수 없다.
            // 단, 고정 properties가 있는 object의 passthrough는
            // additionalProperties=false로 좁혀도 응답 계약이 유지된다.
            if (!isSchemaRecord(node.properties)) {
              throw schemaUnsupported(path, "동적 키(record)");
            }
          }
          out.additionalProperties = false;
          break;
        }
        case "const":
          out.enum = [value];
          break;
        case "format":
          if (typeof value === "string" && STRICT_SUPPORTED_FORMATS.has(value)) {
            out.format = value;
          }
          break;
        case "required":
          // 아래 object 처리에서 전 속성 required로 다시 만든다.
          break;
        case "$ref":
          out.$ref =
            typeof value === "string"
              ? value.replace("#/definitions/", "#/$defs/")
              : value;
          break;
        default:
          out[key] = value;
      }
    }
    const isObjectSchema =
      out.type === "object" || isSchemaRecord(out.properties);
    if (isObjectSchema) {
      const properties = isSchemaRecord(out.properties) ? out.properties : {};
      const originallyRequired = new Set(
        Array.isArray(node.required)
          ? node.required.filter((v): v is string => typeof v === "string")
          : [],
      );
      for (const name of Object.keys(properties)) {
        if (!originallyRequired.has(name)) {
          const child = properties[name];
          if (isSchemaRecord(child)) properties[name] = makeNullable(child);
        }
      }
      out.type = "object";
      out.properties = properties;
      out.required = Object.keys(properties);
      out.additionalProperties = false;
    }
    if (
      !("type" in out) &&
      !("anyOf" in out) &&
      !("enum" in out) &&
      !("$ref" in out)
    ) {
      throw schemaUnsupported(path, "타입 없는 스키마(unknown/any)");
    }
    return out;
  };
  return convert(schema, "$");
}

export interface VisionResponseFormat {
  capability: VisionProviderCapability;
  responseFormat:
    | { type: "json_object" }
    | {
        type: "json_schema";
        json_schema: { name: string; strict: true; schema: JsonSchemaObject };
      };
  /** prompt에 넣을 스키마 (json_object fallback에서만 사용). */
  promptSchema: JsonSchemaObject;
  /** 루트가 object가 아니어서 {result: ...}로 감쌌는가. */
  wrapped: boolean;
  /** optional->nullable 승격으로 생긴 null을 제거할 때 쓰는 원본 스키마. */
  sourceSchema: JsonSchemaObject;
}

/**
 * zod 스키마에서 provider response_format을 만든다.
 * json_schema strict는 루트 object가 필수라 비-object 스키마는
 * {result: ...}로 감싸고 응답에서 벗겨낸다.
 */
export function buildVisionResponseFormat(
  config: Pick<VisionConfig, "baseUrl" | "provider" | "structuredOutput">,
  schema: z.ZodType,
): VisionResponseFormat {
  const capability = resolveVisionProviderCapability(config);
  let jsonSchema: unknown;
  try {
    jsonSchema = z.toJSONSchema(schema);
  } catch (e) {
    throw new AnalysisError(
      "SCHEMA_UNSUPPORTED",
      "요청 스키마를 JSON Schema로 변환할 수 없어요.",
      { cause: e },
    );
  }
  if (!isSchemaRecord(jsonSchema)) {
    throw schemaUnsupported("$", "루트 스키마");
  }
  const { $schema: _ignored, ...rootSchema } = jsonSchema;
  const wrapped = rootSchema.type !== "object";
  const sourceSchema: JsonSchemaObject = wrapped
    ? {
        type: "object",
        properties: { result: rootSchema },
        required: ["result"],
        additionalProperties: false,
      }
    : rootSchema;
  if (capability.structuredOutput === "json_object") {
    return {
      capability,
      responseFormat: { type: "json_object" },
      promptSchema: sourceSchema,
      wrapped,
      sourceSchema,
    };
  }
  return {
    capability,
    responseFormat: {
      type: "json_schema",
      json_schema: {
        name: "vision_response",
        strict: true,
        schema: toStrictJsonSchema(sourceSchema),
      },
    },
    promptSchema: sourceSchema,
    wrapped,
    sourceSchema,
  };
}

function resolveSchemaRef(
  schema: JsonSchemaObject,
  root: JsonSchemaObject,
): JsonSchemaObject {
  let current = schema;
  for (let depth = 0; depth < 16; depth++) {
    const ref = current.$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/")) return current;
    let node: unknown = root;
    for (const part of ref.slice(2).split("/")) {
      if (!isSchemaRecord(node)) return current;
      node = node[part.replace(/~1/g, "/").replace(/~0/g, "~")];
    }
    if (!isSchemaRecord(node)) return current;
    const { $ref: _ref, ...siblings } = current;
    current = { ...node, ...siblings };
  }
  return current;
}

function schemaAllowsNull(
  schema: JsonSchemaObject,
  root: JsonSchemaObject,
): boolean {
  const resolved = resolveSchemaRef(schema, root);
  if (resolved.type === "null") return true;
  if (Array.isArray(resolved.type) && resolved.type.includes("null")) {
    return true;
  }
  if (Array.isArray(resolved.enum) && resolved.enum.includes(null)) return true;
  if (Array.isArray(resolved.anyOf)) {
    return resolved.anyOf.some(
      (branch) => isSchemaRecord(branch) && schemaAllowsNull(branch, root),
    );
  }
  return false;
}

/**
 * strict 모드에서 optional 속성이 required+nullable로 승격되어
 * null로 돌아온 값을 제거해 원래 zod 계약(optional)으로 되돌린다.
 * 원래 nullable인 속성의 null은 유지한다.
 */
export function stripOptionalNulls(
  value: unknown,
  schema: JsonSchemaObject,
  root: JsonSchemaObject = schema,
): unknown {
  const resolved = resolveSchemaRef(schema, root);
  if (Array.isArray(resolved.anyOf) || Array.isArray(resolved.oneOf)) {
    const branches = (resolved.anyOf ?? resolved.oneOf) as unknown[];
    for (const branch of branches) {
      if (!isSchemaRecord(branch)) continue;
      const branchResolved = resolveSchemaRef(branch, root);
      const branchType = branchResolved.type;
      const matches =
        (branchType === "object" && isSchemaRecord(value)) ||
        (branchType === "array" && Array.isArray(value)) ||
        (branchType === "null" && value === null) ||
        (typeof branchType === "string" && typeof value === branchType) ||
        branchType === undefined;
      if (matches) return stripOptionalNulls(value, branch, root);
    }
    return value;
  }
  if (Array.isArray(resolved.allOf)) {
    let current = value;
    for (const branch of resolved.allOf) {
      if (isSchemaRecord(branch)) {
        current = stripOptionalNulls(current, branch, root);
      }
    }
    return current;
  }
  if (Array.isArray(value) && isSchemaRecord(resolved.items)) {
    return value.map((item) => stripOptionalNulls(item, resolved.items as JsonSchemaObject, root));
  }
  if (isSchemaRecord(value) && isSchemaRecord(resolved.properties)) {
    const required = new Set(
      Array.isArray(resolved.required)
        ? resolved.required.filter((v): v is string => typeof v === "string")
        : [],
    );
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const childSchema = resolved.properties[key];
      if (!isSchemaRecord(childSchema)) {
        out[key] = item;
        continue;
      }
      if (
        item === null &&
        !required.has(key) &&
        !schemaAllowsNull(childSchema, root)
      ) {
        continue;
      }
      out[key] = stripOptionalNulls(item, childSchema, root);
    }
    return out;
  }
  return value;
}

/**
 * zod 스키마를 통과한 응답의 의미 일관성 검사.
 * canonical AnalysisResult 형태면 analysisContract 검증을,
 * VLM 평가 형태면 assessable/score 일관성을 본다.
 * 문제가 있으면 SEMANTIC_* 이슈 목록을 돌려준다.
 */
export function validateVisionSemanticOutput(
  value: unknown,
): AnalysisValidationIssue[] {
  if (!isSchemaRecord(value)) return [];
  if (value.schemaVersion === "analysis-result-1.0.0" || "status" in value && "categoryScores" in value) {
    const result = validateAnalysisResult(value);
    return result.ok
      ? []
      : result.issues.filter((item) => item.code.startsWith("SEMANTIC_"));
  }
  const issues: AnalysisValidationIssue[] = [];
  if (typeof value.assessable === "boolean" && isSchemaRecord(value.scores)) {
    const assessed = Object.values(value.scores).filter(
      (score) => typeof score === "number",
    ).length;
    if (value.assessable && assessed === 0) {
      issues.push({
        code: "SEMANTIC_VALIDATION_FAILED",
        path: "$.scores",
        message: "assessable=true인데 평가된 카테고리가 없습니다",
      });
    }
    if (!value.assessable && assessed > 0) {
      issues.push({
        code: "SEMANTIC_VALIDATION_FAILED",
        path: "$.scores",
        message: "assessable=false인데 카테고리 점수가 있습니다",
      });
    }
  }
  return issues;
}

// 동시 실행 캡: 사용자 2, 전역 8. 초과는 큐잉하지 않고 즉시 거부한다.
const inFlightByUser = new Map<string, number>();
let inFlightGlobal = 0;
const MAX_CONCURRENT_PER_USER = 2;
const MAX_CONCURRENT_GLOBAL = 8;

function costErrorForDenyReason(reason: string): AnalysisError {
  switch (reason) {
    case "kill_switch":
      return new AnalysisError(
        "COST_KILL_SWITCH_ENABLED",
        "AI 맞춤 분석이 일시 중단됐어요. 기본 분석은 그대로예요.",
      );
    case "subject_daily_limit":
    case "global_daily_limit":
    case "global_cost_limit":
      return new AnalysisError(
        "COST_DAILY_LIMIT_EXCEEDED",
        "오늘 AI 맞춤 분석 사용 한도에 도달했어요. 기본 분석은 그대로예요.",
      );
    case "store_unavailable":
      return new AnalysisError(
        "COST_LIMIT_EXCEEDED",
        "AI 맞춤 분석 사용량을 확인할 수 없어 일시 중단했어요. 기본 분석은 그대로예요.",
      );
    default:
      return new AnalysisError(
        "COST_RATE_LIMIT_EXCEEDED",
        "Vision 분석 요청이 많아요. 잠시 후 다시 시도해주세요.",
      );
  }
}

function lunaEffort(config: VisionConfig): string {
  const effort = config.reasoningEffort;
  return effort && ["none", "low", "medium", "high", "xhigh", "max"].includes(effort)
    ? effort : "none";
}

export function createInference(
  config: VisionConfig,
  userId: string,
  usageStore?: UsageStore | null,
) {
  return {
    // cache key·기록에 실제 provider/model을 반영하기 위한 식별자.
    luna: config.model === LUNA_MODEL,
    modelIdentity: [
      config.provider ?? inferVisionProvider(config.baseUrl), config.baseUrl, config.model,
      ...(config.model === LUNA_MODEL ? [lunaEffort(config), resolveVisionProviderCapability(config).structuredOutput] : []),
    ].join(":"),
    async complete<T>(prompt: string, options: InferenceOptions<T>): Promise<T> {
      if (!config.apiKey) {
        throw new AnalysisError(
          "PROVIDER_UNAVAILABLE",
          "Vision 분석이 이 서버에 설정되지 않았어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
        );
      }
      const userInFlight = inFlightByUser.get(userId) ?? 0;
      if (userInFlight >= MAX_CONCURRENT_PER_USER || inFlightGlobal >= MAX_CONCURRENT_GLOBAL) {
        throw new AnalysisError(
          "COST_CONCURRENCY_LIMIT_EXCEEDED",
          "Vision 분석이 이미 진행 중이에요. 잠시 후 다시 시도해주세요.",
        );
      }
      inFlightByUser.set(userId, userInFlight + 1);
      inFlightGlobal += 1;
      try {
        return await completeWithinBudget(config, userId, prompt, options, usageStore);
      } finally {
        const remaining = (inFlightByUser.get(userId) ?? 1) - 1;
        if (remaining <= 0) inFlightByUser.delete(userId);
        else inFlightByUser.set(userId, remaining);
        inFlightGlobal -= 1;
      }
    },
  };
}

/** 내부 재시도 대상인가. 사용자 재시도 가능(retryable)과 구분한다. */
function isInternallyRetryable(code: AnalysisErrorCode): boolean {
  switch (code) {
    case "PROVIDER_TIMEOUT":
    case "PROVIDER_NETWORK_ERROR":
    case "PROVIDER_SERVER_ERROR":
    case "PROVIDER_EMPTY_RESPONSE":
    case "PROVIDER_INVALID_RESPONSE":
    case "OUTPUT_TRUNCATED":
    case "INVALID_JSON":
    case "SCHEMA_VALIDATION_FAILED":
    case "SEMANTIC_VALIDATION_FAILED":
    case "SEMANTIC_SCORE_MISMATCH":
      return true;
    default:
      // 인증·요청 거부·refusal·content filter·rate limit·비용 상한은
      // 같은 요청을 즉시 반복해도 결과가 같거나 비용만 늘어난다.
      return false;
  }
}

function providerErrorDetail(bodyText: string): string | null {
  try {
    const parsed = JSON.parse(bodyText.slice(0, 8192)) as {
      error?: { code?: unknown; type?: unknown; param?: unknown };
    };
    const parts = [parsed.error?.code, parsed.error?.type, parsed.error?.param]
      .filter((v): v is string => typeof v === "string")
      .join(" ");
    return parts || null;
  } catch {
    return null;
  }
}

function extractMessageContent(message: unknown): {
  content: string | null;
  refusal: string | null;
} {
  if (!isSchemaRecord(message)) return { content: null, refusal: null };
  const refusal =
    typeof message.refusal === "string" && message.refusal.trim()
      ? message.refusal
      : null;
  if (typeof message.content === "string") {
    return { content: message.content, refusal };
  }
  if (Array.isArray(message.content)) {
    const texts: string[] = [];
    let partRefusal: string | null = null;
    for (const part of message.content) {
      if (!isSchemaRecord(part)) continue;
      if (part.type === "refusal" && typeof part.refusal === "string") {
        partRefusal = part.refusal;
      } else if (
        (part.type === "text" || part.type === "output_text") &&
        typeof part.text === "string"
      ) {
        texts.push(part.text);
      }
    }
    return {
      content: texts.length > 0 ? texts.join("") : null,
      refusal: refusal ?? partRefusal,
    };
  }
  return { content: null, refusal };
}

function sanitizedTokenCount(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Math.floor(v)
    : null;
}

/** 서버 Vision 총 시도 횟수 상한 (최초 1회 + 재시도 최대 1회). */
export const VISION_SERVER_MAX_ATTEMPTS = 2;

async function completeWithinBudget<T>(
  config: VisionConfig,
  userId: string,
  prompt: string,
  options: InferenceOptions<T>,
  usageStore?: UsageStore | null,
): Promise<T> {
  // 스키마 변환 실패(SCHEMA_UNSUPPORTED)는 제공자 호출·비용 기록 전에 거부한다.
  const format = buildVisionResponseFormat(config, options.schema as z.ZodType);
  const luna = config.model === LUNA_MODEL;
  const requestedMs = (options.timeout_secs ?? 60) * 1000;
  const budgetMs = Math.min(requestedMs, config.totalTimeoutMs);
  const deadline = Date.now() + budgetMs;
  const schemaInstruction =
    format.capability.structuredOutput === "json_schema"
      ? "반드시 지정된 JSON Schema를 만족하는 JSON 객체 하나만 반환하라. 코드 펜스나 설명 문장을 붙이지 마라."
      : `반드시 아래 JSON Schema를 만족하는 JSON 객체 하나만 반환하라. 코드 펜스나 설명 문장을 붙이지 마라.\n${JSON.stringify(format.promptSchema)}`;
  const content: unknown[] = [
    { type: "text", text: `${prompt}\n\n${schemaInstruction}` },
    ...(options.images ?? []).map((img) => ({
      type: "image_url",
      image_url: {
        url: `data:${img.mimeType};base64,${img.dataBase64}`,
        ...(luna ? { detail: "auto" } : {}),
      },
    })),
  ];
  const captions = (options.images ?? [])
    .map((img, i) => (img.caption ? `이미지 ${i + 1}: ${img.caption}` : null))
    .filter(Boolean)
    .join("\n");
  if (captions) content.push({ type: "text", text: captions });

  let lastError: AnalysisError | null = null;
  // bounded retry: 분류상 재시도 가치가 있는 실패만 총 2회까지 시도하되
  // (재시도 최대 1회), 총시간 예산을 넘기지 않고 각 시도를 비용 캡에 기록한다.
  const maxAttempts = luna ? 1 : Math.max(
    1,
    Math.min(options.maxAttempts ?? VISION_SERVER_MAX_ATTEMPTS, VISION_SERVER_MAX_ATTEMPTS),
  );
  for (let attempt = 0; attempt < VISION_SERVER_MAX_ATTEMPTS && attempt < maxAttempts; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 5_000) {
      lastError ??= new AnalysisError(
        "PROVIDER_TIMEOUT",
        "Vision 분석이 오래 걸려 중단했어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
      );
      break;
    }
    if (monthlyCostExceeded(config)) {
      throw new AnalysisError(
        "COST_MONTHLY_LIMIT_EXCEEDED",
        "이번 달 AI 맞춤 분석 사용 한도에 도달했어요. 기본 분석은 그대로예요.",
      );
    }
    const denyReason = consumeVisionAttemptWithUsage(config, userId, usageStore);
    if (denyReason) {
      console.info(
        JSON.stringify({ event: "vision_usage_denied", reason: denyReason }),
      );
      throw costErrorForDenyReason(denyReason);
    }
    const startedAt = performance.now();
    let apiMs: number | null = null;
    let providerStatus: number | undefined;
    let reported = false;
    try {
      const res = await fetch(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          messages: [
            ...(options.system ? [{ role: "system", content: options.system }] : []),
            { role: "user", content },
          ],
          response_format: format.responseFormat,
          // 구조화 응답만 필요하므로 출력 상한으로 비용·latency를 제한한다.
          ...(luna
            ? { max_completion_tokens: 2000, reasoning_effort: lunaEffort(config) }
            : { max_tokens: 1500 }),
        }),
        signal: AbortSignal.timeout(remainingMs),
      });
      providerStatus = res.status;
      if (!res.ok) {
        // 제공자 응답 본문은 클라이언트에 노출하지 않는다 (SEC-08).
        // 분류에 필요한 code/type/param만 읽고 버린다.
        const bodyText = await res.text().catch(() => "");
        apiMs = Math.round(performance.now() - startedAt);
        const detail = providerErrorDetail(bodyText);
        const code = analysisErrorCodeForHttpStatus(res.status, detail);
        throw new AnalysisError(
          code,
          code === "PROVIDER_AUTH_FAILED"
            ? "AI 맞춤 분석 연결에 문제가 있어요."
            : code === "PROVIDER_RATE_LIMITED"
              ? "Vision 분석 요청이 많아요. 잠시 후 다시 시도해주세요."
              : code === "COST_PROVIDER_QUOTA_EXCEEDED"
                ? "AI 맞춤 분석 제공자 사용 한도에 도달했어요. 기본 분석은 그대로예요."
                : code === "PROVIDER_STRUCTURED_OUTPUT_UNSUPPORTED"
                  ? "제공자가 native structured output을 지원하지 않아요. VISION_STRUCTURED_OUTPUT=json_object로 설정해주세요."
                  : "Vision 분석에 실패했어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
          { providerStatus: res.status },
        );
      }
      const bodyText = await res.text();
      apiMs = Math.round(performance.now() - startedAt);
      let body: {
        model?: unknown;
        choices?: { message?: unknown; finish_reason?: unknown }[];
        usage?: {
          prompt_tokens?: unknown; completion_tokens?: unknown;
          prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
          completion_tokens_details?: { reasoning_tokens?: unknown };
        };
      };
      try {
        body = JSON.parse(bodyText) as typeof body;
      } catch (e) {
        throw new AnalysisError(
          "PROVIDER_INVALID_RESPONSE",
          "Vision 분석 응답을 해석할 수 없어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
          { cause: e },
        );
      }
      // 실제 token usage·추정 비용 기록 (민감정보 없음).
      // refusal/잘림/스키마 실패여도 발생한 비용은 기록한다.
      const usage = {
        inputTokens: sanitizedTokenCount(body.usage?.prompt_tokens),
        outputTokens: sanitizedTokenCount(body.usage?.completion_tokens),
        reasoningTokens: sanitizedTokenCount(body.usage?.completion_tokens_details?.reasoning_tokens),
        cachedTokens: sanitizedTokenCount(body.usage?.prompt_tokens_details?.cached_tokens),
        cacheWriteTokens: sanitizedTokenCount(body.usage?.prompt_tokens_details?.cache_write_tokens),
      };
      const model = typeof body.model === "string" && /^[\w.:-]{1,128}$/.test(body.model)
        ? body.model : null;
      const costUsd = recordVisionUsage(config, usage);
      options.onUsage?.({
        model, apiMs, providerStatus, ...usage,
        estimatedCostUsd: model === config.model ? costUsd : null,
      });
      reported = true;
      if (usageStore && costUsd != null && costUsd > 0) {
        try {
          usageStore.recordCost({ bucket: "vision", costUsd });
        } catch {
          /* 비용 기록 실패가 분석 결과를 버리게 하지 않는다 */
        }
      }
      const choice = Array.isArray(body.choices) ? body.choices[0] : undefined;
      const finishReason =
        typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
      console.info(
        JSON.stringify({
          event: "vision_usage",
          providerStatus,
          model,
          apiMs,
          engine: config.engine,
          provider: format.capability.provider,
          structuredOutput: format.capability.structuredOutput,
          finishReason,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.reasoningTokens,
          estimatedCostUsd: costUsd,
        }),
      );
      if (!choice) {
        throw new AnalysisError(
          "PROVIDER_EMPTY_RESPONSE",
          "Vision 분석 응답이 비어 있어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
        );
      }
      const { content: raw, refusal } = extractMessageContent(choice.message);
      const finishError = analysisErrorCodeForFinishReason(finishReason, refusal);
      if (finishError) {
        throw new AnalysisError(
          finishError,
          finishError === "PROVIDER_REFUSAL"
            ? "AI 맞춤 분석이 이 사진을 분석할 수 없다고 응답했어요. 기본 분석은 그대로예요."
            : finishError === "OUTPUT_TRUNCATED"
              ? "Vision 분석 응답이 중간에 잘렸어요. 기본 분석 결과는 그대로 사용할 수 있어요."
              : finishError === "PROVIDER_CONTENT_FILTERED"
                ? "AI 맞춤 분석이 콘텐츠 정책으로 중단됐어요. 기본 분석은 그대로예요."
                : "Vision 분석 응답을 해석할 수 없어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
          { finishReason },
        );
      }
      if (!raw || !raw.trim()) {
        throw new AnalysisError(
          "PROVIDER_EMPTY_RESPONSE",
          "Vision 분석 응답이 비어 있어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
          { finishReason },
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch (e) {
        throw new AnalysisError(
          "INVALID_JSON",
          "Vision 분석 응답이 올바른 JSON이 아니에요. 기본 분석 결과는 그대로 사용할 수 있어요.",
          { finishReason, cause: e },
        );
      }
      const stripped = stripOptionalNulls(parsed, format.sourceSchema);
      const unwrapped = format.wrapped
        ? isSchemaRecord(stripped)
          ? stripped.result
          : undefined
        : stripped;
      const validated = options.schema.safeParse(unwrapped);
      if (!validated.success) {
        const zodIssues = validated.error.issues;
        const semanticOnly =
          zodIssues.length > 0 &&
          zodIssues.every((item) => item.code === "custom");
        const issues: AnalysisValidationIssue[] = zodIssues.slice(0, 20).map((item) => ({
          code: item.code === "custom" ? "SEMANTIC_VALIDATION_FAILED"
            : item.code === "invalid_type" ? "SCHEMA_INVALID_TYPE"
            : item.code === "unrecognized_keys" ? "SCHEMA_UNKNOWN_FIELD"
            : "SCHEMA_INVALID_VALUE",
          path: `$${item.path.map((part) => `.${String(part)}`).join("")}`,
          message: item.message,
        }));
        throw new AnalysisError(
          semanticOnly ? "SEMANTIC_VALIDATION_FAILED" : "SCHEMA_VALIDATION_FAILED",
          "Vision 분석 응답이 요청 스키마와 맞지 않아요. 기본 분석 결과는 그대로 사용할 수 있어요.",
          { finishReason, issues },
        );
      }
      const semanticIssues = validateVisionSemanticOutput(validated.data);
      if (semanticIssues.length > 0) {
        throw new AnalysisError(
          semanticIssues[0]!.code === "SEMANTIC_SCORE_MISMATCH"
            ? "SEMANTIC_SCORE_MISMATCH"
            : "SEMANTIC_VALIDATION_FAILED",
          "Vision 분석 응답의 의미 일관성이 맞지 않아요. 기본 분석 결과는 그대로 사용할 수 있어요.",
          { finishReason, issues: semanticIssues },
        );
      }
      return validated.data;
    } catch (e) {
      if (!reported) {
        options.onUsage?.({
          providerStatus,
          model: null, apiMs: apiMs ?? Math.round(performance.now() - startedAt),
          inputTokens: null, outputTokens: null, reasoningTokens: null,
          cachedTokens: null, cacheWriteTokens: null, estimatedCostUsd: null,
        });
      }
      lastError =
        e instanceof AnalysisError
          ? e
          : e instanceof Error &&
              (e.name === "TimeoutError" || e.name === "AbortError")
            ? new AnalysisError(
                "PROVIDER_TIMEOUT",
                "Vision 분석이 오래 걸려 중단했어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
                { cause: e },
              )
            : new AnalysisError(
                "PROVIDER_NETWORK_ERROR",
                "Vision 분석 연결에 실패했어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
                { cause: e },
              );
      if (!isInternallyRetryable(lastError.code) || attempt >= maxAttempts - 1) break;
      const backoff = 500 * (attempt + 1);
      if (deadline - Date.now() <= backoff + 5_000) break;
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  const failure =
    lastError ??
    new AnalysisError(
      "PROVIDER_INVALID_RESPONSE",
      "Vision 분석에 실패했어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
    );
  console.error(
    JSON.stringify({
      event: "vision_failed",
      code: failure.code,
      category: failure.category,
      retryable: failure.retryable,
      providerStatus: failure.providerStatus,
      finishReason: failure.finishReason,
      model: config.model,
      provider: format.capability.provider,
      structuredOutput: format.capability.structuredOutput,
    }),
  );
  throw failure;
}
