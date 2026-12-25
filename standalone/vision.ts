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
  type ModelPrice,
} from "../server/src/shared/vlmEngine";

export interface VisionConfig {
  apiKey: string | null;
  baseUrl: string;
  model: string;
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
    perMinuteLimit: envInt(env, "VISION_RATE_PER_MINUTE", 6),
    dailyLimit: envInt(env, "VISION_DAILY_LIMIT", 30),
    globalDailyLimit: envInt(env, "VISION_GLOBAL_DAILY_LIMIT", 500),
    // Vercel에서는 함수 한도(60초)를 넘지 않게 강제 캡한다 (RT-03).
    totalTimeoutMs: onVercel ? Math.min(timeoutMs, 50_000) : Math.min(timeoutMs, 120_000),
    engine: env.VISION_ENGINE === "vlm-lite" ? "vlm-lite" : "legacy",
    monthlyCostLimitUsd:
      Number.isFinite(monthlyLimit) && monthlyLimit > 0 ? monthlyLimit : 0,
    priceOverride:
      Number.isFinite(priceIn) && priceIn >= 0 &&
      Number.isFinite(priceOut) && priceOut >= 0 &&
      (env.VISION_PRICE_INPUT_USD_PER_1M || env.VISION_PRICE_OUTPUT_USD_PER_1M)
        ? { inputUsdPer1M: priceIn, outputUsdPer1M: priceOut }
        : null,
    usageKillSwitch: env.USAGE_KILL_SWITCH === "1",
  };
}

/* 월 비용 추정 누적 (인메모리, 단일 프로세스 기준).
 * 제공자 usage 응답으로 추정하며 실제 청구액과 다를 수 있다.
 * Vercel staging에서는 인스턴스별로 느슨해진다. */
let monthlyCostUsd = 0;
let monthlyCostMonth = "";

export function recordVisionUsage(
  config: VisionConfig,
  usage: { inputTokens: number | null; outputTokens: number | null },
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

// 동시 실행 캡: 사용자 2, 전역 8. 초과는 큐잉하지 않고 즉시 거부한다.
const inFlightByUser = new Map<string, number>();
let inFlightGlobal = 0;
const MAX_CONCURRENT_PER_USER = 2;
const MAX_CONCURRENT_GLOBAL = 8;

export function createInference(
  config: VisionConfig,
  userId: string,
  usageStore?: UsageStore | null,
) {
  return {
    async complete<T>(prompt: string, options: InferenceOptions<T>): Promise<T> {
      if (!config.apiKey) {
        throw new Error(
          "VISION_UNAVAILABLE: Vision 분석이 이 서버에 설정되지 않았어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
        );
      }
      const userInFlight = inFlightByUser.get(userId) ?? 0;
      if (userInFlight >= MAX_CONCURRENT_PER_USER || inFlightGlobal >= MAX_CONCURRENT_GLOBAL) {
        throw new Error(
          "VISION_RATE_LIMITED: Vision 분석이 이미 진행 중이에요. 잠시 후 다시 시도해주세요.",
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

async function completeWithinBudget<T>(
  config: VisionConfig,
  userId: string,
  prompt: string,
  options: InferenceOptions<T>,
  usageStore?: UsageStore | null,
): Promise<T> {
  const jsonSchema = z.toJSONSchema(options.schema as z.ZodType);
  // 액션이 요청한 timeout과 서버 총예산 중 작은 쪽이 전체 상한이다.
  const requestedMs = (options.timeout_secs ?? 60) * 1000;
  const budgetMs = Math.min(requestedMs, config.totalTimeoutMs);
  const deadline = Date.now() + budgetMs;
  const content: unknown[] = [
    {
      type: "text",
      text: `${prompt}\n\n반드시 아래 JSON Schema를 만족하는 JSON 객체 하나만 반환하라. 코드 펜스나 설명 문장을 붙이지 마라.\n${JSON.stringify(jsonSchema)}`,
    },
    ...(options.images ?? []).map((img) => ({
      type: "image_url",
      image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
    })),
  ];
  const captions = (options.images ?? [])
    .map((img, i) => (img.caption ? `이미지 ${i + 1}: ${img.caption}` : null))
    .filter(Boolean)
    .join("\n");
  if (captions) content.push({ type: "text", text: captions });

  if (monthlyCostExceeded(config)) {
    throw new Error(
      "VISION_RATE_LIMITED: 이번 달 AI 맞춤 분석 사용 한도에 도달했어요. 기본 분석은 그대로예요.",
    );
  }
  let lastErrorKind = "unknown";
  // bounded retry: 네트워크/5xx/스키마 불일치 시 최대 2회 재시도하되,
  // 총시간 예산을 넘기지 않고 각 시도를 캡에 기록한다.
  for (let attempt = 0; attempt < 3; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 5_000) break;
    const denyReason = consumeVisionAttemptWithUsage(config, userId, usageStore);
    if (denyReason) {
      console.info(
        JSON.stringify({ event: "vision_usage_denied", reason: denyReason }),
      );
      throw new Error(
        denyReason === "kill_switch"
          ? "VISION_RATE_LIMITED: AI 맞춤 분석이 일시 중단됐어요. 기본 분석은 그대로예요."
          : "VISION_RATE_LIMITED: Vision 분석 요청이 많아요. 잠시 후 다시 시도해주세요.",
      );
    }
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
          response_format: { type: "json_object" },
          // 구조화 응답만 필요하므로 출력 상한으로 비용·latency를 제한한다.
          max_tokens: 1500,
        }),
        signal: AbortSignal.timeout(remainingMs),
      });
      if (!res.ok) {
        // 제공자 응답 본문은 클라이언트에 노출하지 않는다 (SEC-08).
        await res.text().catch(() => "");
        lastErrorKind = `provider_${res.status}`;
        // 인증 실패는 재시도해도 같으므로 즉시 구분해 중단한다.
        if (res.status === 401 || res.status === 403) {
          throw new Error(
            "VISION_AUTH_FAILED: AI 맞춤 분석 연결에 문제가 있어요.",
          );
        }
        if (res.status === 429) {
          throw new Error(
            "VISION_RATE_LIMITED: Vision 분석 요청이 많아요. 잠시 후 다시 시도해주세요.",
          );
        }
        // 그 외 4xx(요청 오류)는 재시도해도 같으므로 중단한다.
        if (res.status < 500) break;
        continue;
      }
      const body = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      // 실제 token usage·추정 비용 기록 (민감정보 없음).
      const usage = {
        inputTokens:
          typeof body.usage?.prompt_tokens === "number"
            ? body.usage.prompt_tokens
            : null,
        outputTokens:
          typeof body.usage?.completion_tokens === "number"
            ? body.usage.completion_tokens
            : null,
      };
      const costUsd = recordVisionUsage(config, usage);
      // 영속 전역 비용 카운터에도 실제 추정 비용을 쌓는다 (일일 비용 상한용).
      if (usageStore && costUsd != null && costUsd > 0) {
        try {
          usageStore.recordCost({ bucket: "vision", costUsd });
        } catch {
          /* 비용 기록 실패가 분석 결과를 버리게 하지 않는다 */
        }
      }
      console.info(
        JSON.stringify({
          event: "vision_usage",
          model: config.model,
          engine: config.engine,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          estimatedCostUsd: costUsd,
        }),
      );
      const raw = body.choices?.[0]?.message?.content;
      if (!raw) {
        lastErrorKind = "empty_response";
        continue;
      }
      const parsed: unknown = JSON.parse(raw);
      return options.schema.parse(parsed);
    } catch (e) {
      // 구분된 오류(인증/요청 상한)는 재시도 없이 그대로 전파한다.
      if (
        e instanceof Error &&
        (e.message.includes("VISION_AUTH_FAILED") ||
          e.message.includes("VISION_RATE_LIMITED"))
      ) {
        throw e;
      }
      lastErrorKind =
        e instanceof Error && e.name === "TimeoutError"
          ? "timeout"
          : "request_failed";
    }
    if (attempt < 2) {
      const backoff = 500 * (attempt + 1);
      if (deadline - Date.now() > backoff + 5_000) {
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }
  console.error(
    JSON.stringify({ event: "vision_failed", kind: lastErrorKind, model: config.model }),
  );
  if (lastErrorKind === "timeout") {
    throw new Error(
      "VISION_TIMEOUT: Vision 분석이 오래 걸려 중단했어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
    );
  }
  throw new Error(
    "VISION_FAILED: Vision 분석에 실패했어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
  );
}
