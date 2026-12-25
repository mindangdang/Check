// 공용 HTTP 앱 핸들러: standalone Bun 서버(server.ts)와 Vercel
// Function(vercel-entry.ts)이 같은 액션 API를 노출한다.
//
//   POST /api/actions/:name   body { args }  ->  { result } | { error, code, requestId }
//   POST /api/analytics       sanitize된 이벤트만 구조화 로그 (PII 금지)
//   GET  /healthz             liveness (프로세스 생존만)
//   GET  /readyz              readiness (인증·env·DB/migration 상태)
//   GET  /config.js           공개 런타임 설정 (Supabase URL/anon key,
//                             staging 여부 등. secret 아님)
// 그 외 경로는 null을 반환해 호출자(정적 파일 서빙/플랫폼 라우팅)가
// 처리한다.
//
// 인증은 runtime-config.ts의 모드 결정을 따른다: jwt(Supabase 등) >
// staging(명시 플래그, Preview 전용) > dev(로컬) > unconfigured(503).
// production env 검증(validateRuntimeEnv)에 실패하면 액션은 503으로
// 닫히고 /readyz가 실패한다 (fail-closed).

import { Actions } from "../server/src/actions";
import { verifyBearerToken } from "./auth";
import { securityHeaders } from "./headers";

export { CSP, securityHeaders } from "./headers";
import {
  SlidingWindowLimiter,
  clientIp,
  limitsForAction,
  readBodyWithLimit,
} from "./limits";
import {
  adminUserIds,
  allowedUserIds,
  evaluationEnabled,
  recordsArePersistent,
  resolveRuntimeAuth,
  stagingTokenMatches,
  validateRuntimeEnv,
  type RuntimeAuth,
} from "./runtime-config";
import { createInference, visionConfigFromEnv, type VisionConfig } from "./vision";
import { createInferenceService, inferenceConfigFromEnv, type InferenceService } from "./inference";
import type { UsageStore } from "./usage";
import {
  resolveEngineMode,
  type EngineMode,
} from "../server/src/shared/learnedEngine";
import { sanitizeAnalyticsEvent } from "../server/src/shared/production";
import type { ActionDef, Ctx } from "./shims/space-sdk";
import type { z } from "zod";

export interface AppDeps {
  env: Record<string, string | undefined>;
  /** 검증된 identity의 DB를 연다 (Bun: db.ts, Node: db-node.ts) */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  openDb: (userId: string) => { db: any };
  /** readiness용 DB/migration probe. 없으면 env 검증까지만 본다. */
  checkDbReady?: () => boolean;
  /**
   * 영속 usage store (Vision 일일 상한·kill switch). 진입점이 런타임별
   * SQLite(Bun/Node)로 열어 주입한다. 없으면 인메모리 캡만 동작한다.
   */
  usageStore?: UsageStore | null;
}

export interface App {
  auth: RuntimeAuth;
  visionConfig: VisionConfig;
  /** NEUJOH_ENGINE으로 선택된 채점 엔진 (기본 legacy) */
  neujohEngine: EngineMode;
  usageStore: UsageStore | null;
  /** env 검증 문제 목록 (비어 있으면 정상) */
  envIssues: string[];
  /** 처리한 경로면 Response, 아니면 null (정적 서빙으로 fallthrough) */
  handle: (req: Request) => Promise<Response | null>;
}

/** production에서 기본 차단되는 Developer Evaluation 액션. */
export const EVALUATION_ACTIONS = new Set([
  "saveExperimentMeasurements",
  "saveExperimentPair",
  "listExperiments",
  "deleteExperiments",
  "exportExperiments",
  "saveExperimentConfig",
  "listExperimentConfigs",
  "deleteExperimentConfig",
  "listPreferencePairs",
]);

/** 관리자 전용 Training Studio 액션. scoreLearned는 일반 채점이라 제외. */
export const TRAINING_ACTIONS = new Set([
  "listTrainingSamples",
  "registerTrainingSample",
  "deleteTrainingSample",
  "saveTrainingPair",
  "listTrainingPairs",
  "trainLearnedModel",
  "listLearnedModels",
  "activateLearnedModel",
]);

const ERROR_STATUS: Record<string, number> = {
  FORBIDDEN: 403,
  VISION_RATE_LIMITED: 429,
  RATE_LIMITED: 429,
  VISION_IN_PROGRESS: 409,
  IDEMPOTENCY_CONFLICT: 409,
  DUPLICATE_MEASUREMENT_ID: 409,
  REVISION_CONFLICT: 409,
  VISION_UNAVAILABLE: 503,
  USER_DB_LIMIT: 503,
  VISION_FAILED: 502,
  VISION_AUTH_FAILED: 502,
  VISION_TIMEOUT: 504,
  PAYLOAD_TOO_LARGE: 413,
};

/** 클라이언트에 메시지를 그대로 보여줘도 되는 알려진 오류 코드. */
const KNOWN_CODES = new Set([
  ...Object.keys(ERROR_STATUS),
  "CAPTURED_AT_OUT_OF_RANGE",
  "DATE_TIMEZONE_MISMATCH",
  "FEATURE_OUT_OF_RANGE",
  "INVALID_DATE",
  "INVALID_IMAGE",
  "INVALID_TIMEZONE",
  "QUALITY_GATE_FAILED",
  "SAVE_FAILED",
  "UNKNOWN_FEATURE",
  "UNKNOWN_VISUAL",
  "UNSUPPORTED_ALGORITHM_VERSION",
  "UNSUPPORTED_CALIBRATION_VERSION",
  "UNSUPPORTED_CONFIG_VERSION",
  "UNSUPPORTED_FEATURE_SCHEMA",
  "UNSUPPORTED_MODEL_VERSION",
  "VISION_CANCELLED",
  "VISUAL_OUT_OF_RANGE",
]);

function newRequestId(req: Request): string {
  const incoming = req.headers.get("x-request-id");
  if (incoming && /^[A-Za-z0-9-]{8,64}$/.test(incoming)) return incoming;
  return crypto.randomUUID();
}

/** 민감정보(토큰·본문·사용자 id 원문) 없는 구조화 로그. */
function logEvent(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

export function createApp(deps: AppDeps): App {
  const { env } = deps;
  const auth = resolveRuntimeAuth(env);
  const envIssues = validateRuntimeEnv(env, auth);
  const visionConfig = visionConfigFromEnv(env);
  // 채점 엔진 선택: 기본 legacy. learned/prototype이어도 활성 모델이
  // 없으면 scoreLearned가 score null을 반환해 legacy 점수를 그대로 쓴다
  // (가짜 점수 금지). config.js로 클라이언트에도 노출한다.
  const neujohEngine = resolveEngineMode(env.NEUJOH_ENGINE);
  const usageStore = deps.usageStore ?? null;
  // 학습형 채점 inference (opt-in INFERENCE_ENABLED=1). 비활성/모델 없음이면
  // model_unavailable + score null — legacy 점수를 대체하지 않는다.
  let inferenceService: InferenceService | null = null;
  try {
    const cfg = inferenceConfigFromEnv(env);
    if (cfg.enabled) inferenceService = createInferenceService(cfg);
  } catch (e) {
    logEvent({ event: "inference_config_invalid", code: e instanceof Error ? e.message.split(":")[0] : "unknown" });
  }
  const analyticsEnabled = env.ANALYTICS_ENABLED !== "0";
  const corsOrigins = (env.CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const persistent = recordsArePersistent(env);
  const allowlist = allowedUserIds(env);
  const evalEnabled = evaluationEnabled(env);
  const admins = adminUserIds(env);

  // 버킷별 rate limiter (사용자/IP 분리). Vision은 더 엄격하다.
  const userLimiters = new Map<string, SlidingWindowLimiter>();
  const ipLimiters = new Map<string, SlidingWindowLimiter>();
  function limiter(
    map: Map<string, SlidingWindowLimiter>,
    bucket: string,
    limit: number,
  ): SlidingWindowLimiter {
    const key = `${bucket}:${limit}`;
    let existing = map.get(key);
    if (!existing) {
      existing = new SlidingWindowLimiter(limit, 60_000);
      map.set(key, existing);
    }
    return existing;
  }

  function corsHeaders(req: Request): Record<string, string> {
    const origin = req.headers.get("origin");
    if (!origin || !corsOrigins.includes(origin)) return {};
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-headers":
        "authorization, content-type, x-staging-token, x-request-id",
      "access-control-allow-methods": "POST, GET, OPTIONS",
      vary: "Origin",
    };
  }

  function json(
    body: unknown,
    status: number,
    req: Request,
    requestId: string,
    extraHeaders: Record<string, string> = {},
  ): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-request-id": requestId,
        ...securityHeaders(),
        ...corsHeaders(req),
        ...extraHeaders,
      },
    });
  }

  function errorJson(
    req: Request,
    requestId: string,
    status: number,
    code: string,
    message: string,
    extraHeaders: Record<string, string> = {},
  ): Response {
    return json({ error: message, code, requestId }, status, req, requestId, extraHeaders);
  }

  async function resolveUserId(req: Request): Promise<string | null> {
    if (auth.mode === "staging") {
      // SEC-01: 토큰 없는 staging 접근은 전부 거부한다 (파괴적 액션 포함).
      if (
        !stagingTokenMatches(
          auth.stagingAccessToken,
          req.headers.get("x-staging-token"),
        )
      ) {
        return null;
      }
      return auth.stagingUserId;
    }
    if (auth.authConfig) {
      return verifyBearerToken(auth.authConfig, req.headers.get("authorization"));
    }
    return null;
  }

  async function handleAction(
    req: Request,
    name: string,
    requestId: string,
  ): Promise<Response> {
    const startedAt = Date.now();
    const action = (Actions as Record<string, ActionDef<z.ZodType, z.ZodType>>)[
      name
    ];
    if (!action) {
      return errorJson(req, requestId, 404, "UNKNOWN_ACTION", "unknown action");
    }
    if (auth.mode === "unconfigured" || envIssues.length > 0) {
      logEvent({ event: "action_rejected_unconfigured", action: name, requestId });
      return errorJson(
        req,
        requestId,
        503,
        "UNCONFIGURED",
        "서버 설정이 완료되지 않았어요. 운영자 설정을 확인해주세요.",
      );
    }
    if (EVALUATION_ACTIONS.has(name) && !evalEnabled) {
      return errorJson(
        req,
        requestId,
        403,
        "FORBIDDEN",
        "개발자 평가 기능은 이 환경에서 비활성화되어 있어요.",
      );
    }
    // SEC-03: 상태변경 액션은 JSON 본문만 받고, Origin이 있으면
    // same-origin 또는 CORS allowlist와 일치해야 한다. text/plain
    // simple request CSRF와 cross-origin 호출을 여기서 차단한다.
    const contentType = req.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return errorJson(req, requestId, 415, "UNSUPPORTED_MEDIA_TYPE", "application/json 요청만 허용돼요.");
    }
    const origin = req.headers.get("origin");
    if (origin) {
      const selfOrigin = new URL(req.url).origin;
      if (origin !== selfOrigin && !corsOrigins.includes(origin)) {
        return errorJson(req, requestId, 403, "FORBIDDEN_ORIGIN", "허용되지 않은 origin이에요.");
      }
    }

    const limits = limitsForAction(name, env);
    const ip = clientIp(req, env);
    // 인증 전 IP 상한: 무인증 폭주와 DB 파일 생성 시도(SEC-04)를 먼저 막는다.
    const ipResult = limiter(ipLimiters, limits.bucket, limits.perIpPerMinute).check(ip);
    if (!ipResult.allowed) {
      return errorJson(req, requestId, 429, "RATE_LIMITED", "요청이 많아요. 잠시 후 다시 시도해주세요.", {
        "retry-after": String(ipResult.retryAfterSeconds),
      });
    }

    const userId = await resolveUserId(req);
    if (!userId) {
      return errorJson(req, requestId, 401, "UNAUTHORIZED", "로그인이 필요해요.");
    }
    if (TRAINING_ACTIONS.has(name)) {
      // 관리자 게이트: production에서는 ADMIN_USER_IDS에 있는 사용자만.
      // staging(토큰 보유=관리자)·dev 로컬은 허용한다.
      const isAdmin =
        auth.mode === "staging" ||
        auth.mode === "dev" ||
        admins.has(userId);
      if (!isAdmin) {
        return errorJson(req, requestId, 403, "FORBIDDEN", "관리자 전용 기능이에요.");
      }
    }
    if (allowlist && !allowlist.has(userId)) {
      logEvent({ event: "action_rejected_allowlist", action: name, requestId });
      return errorJson(req, requestId, 403, "FORBIDDEN", "아직 초대된 사용자만 이용할 수 있어요.");
    }

    const userResult = limiter(
      userLimiters,
      limits.bucket,
      limits.perUserPerMinute,
    ).check(userId);
    if (!userResult.allowed) {
      return errorJson(req, requestId, 429, "RATE_LIMITED", "요청이 많아요. 잠시 후 다시 시도해주세요.", {
        "retry-after": String(userResult.retryAfterSeconds),
      });
    }

    // SEC-04: 액션별 본문 상한. content-length 사전 검사 + 스트리밍 캡.
    const rawBody = await readBodyWithLimit(req, limits.bodyBytes);
    if (rawBody === null) {
      return errorJson(req, requestId, 413, "PAYLOAD_TOO_LARGE", "요청 본문이 너무 커요.");
    }
    let args: unknown;
    try {
      const body = JSON.parse(rawBody) as { args?: unknown };
      args = body.args ?? {};
    } catch {
      return errorJson(req, requestId, 400, "INVALID_JSON", "요청 형식이 올바르지 않아요.");
    }
    const parsedArgs = action.request.safeParse(args);
    if (!parsedArgs.success) {
      return errorJson(
        req,
        requestId,
        400,
        "INVALID_INPUT",
        `입력값이 올바르지 않아요: ${parsedArgs.error.issues[0]?.message ?? "invalid"}`,
      );
    }

    let db: unknown;
    try {
      db = deps.openDb(userId).db;
    } catch (e) {
      const code = e instanceof Error ? e.message.split(":")[0]! : "";
      logEvent({
        event: "db_open_failed",
        action: name,
        requestId,
        code: KNOWN_CODES.has(code) ? code : "DB_ERROR",
      });
      if (code === "USER_DB_LIMIT") {
        return errorJson(req, requestId, 503, code, "신규 사용자 등록 상한에 도달했어요.");
      }
      return errorJson(req, requestId, 503, "DB_UNAVAILABLE", "기록 저장소에 연결할 수 없어요.");
    }
    const ctx: Ctx = {
      // 검증된 identity의 소유 데이터만 여는 구조이므로 isOwner=true가
      // 기존 액션의 fail-closed 계약과 동등하다. staging 모드에서는
      // 단일 staging 사용자의 임시 데이터만 열린다.
      viewer: { isOwner: true, museId: userId },
      db: () => db as never,
      invalidateQueries: () => {},
      inference: createInference(visionConfig, userId, usageStore),
      neujohEngine,
    };
    try {
      const result = await action.handler(ctx, parsedArgs.data);
      const parsedResult = action.response.safeParse(result);
      if (!parsedResult.success) {
        logEvent({ event: "response_schema_mismatch", action: name, requestId });
        return errorJson(req, requestId, 500, "INTERNAL", "서버 응답 형식이 올바르지 않아요.");
      }
      logEvent({
        event: "action_ok",
        action: name,
        requestId,
        durationMs: Date.now() - startedAt,
      });
      return json({ result: parsedResult.data }, 200, req, requestId);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const code = message.includes(":") ? message.split(":")[0]! : "";
      if (KNOWN_CODES.has(code)) {
        const status = ERROR_STATUS[code] ?? 400;
        logEvent({
          event: "action_error",
          action: name,
          requestId,
          code,
          status,
          durationMs: Date.now() - startedAt,
        });
        return errorJson(
          req,
          requestId,
          status,
          code,
          message.slice(code.length + 1).trim(),
          status === 429 ? { "retry-after": "60" } : {},
        );
      }
      // 알 수 없는 오류 원문은 노출하지 않는다 (SEC-08).
      logEvent({
        event: "action_internal_error",
        action: name,
        requestId,
        durationMs: Date.now() - startedAt,
      });
      return errorJson(req, requestId, 500, "INTERNAL", "서버 오류가 발생했어요.");
    }
  }

  /**
   * Analytics sink (최소 구현): sanitizeAnalyticsEvent allowlist를 통과한
   * 이벤트만 구조화 로그로 남긴다. PII·자유 텍스트·사용자 id·IP는 어떤
   * 경로로도 로그에 들어가지 않는다. 게스트 이벤트를 받기 위해 인증은
   * 요구하지 않되, IP rate limit·본문 상한·origin 검사는 액션과 같다.
   * ANALYTICS_ENABLED=0이면 수집 없이 202로 응답한다.
   */
  async function handleAnalytics(
    req: Request,
    requestId: string,
  ): Promise<Response> {
    if (!analyticsEnabled) {
      return json({ accepted: false }, 202, req, requestId);
    }
    const contentType = req.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return errorJson(req, requestId, 415, "UNSUPPORTED_MEDIA_TYPE", "application/json 요청만 허용돼요.");
    }
    const origin = req.headers.get("origin");
    if (origin) {
      const selfOrigin = new URL(req.url).origin;
      if (origin !== selfOrigin && !corsOrigins.includes(origin)) {
        return errorJson(req, requestId, 403, "FORBIDDEN_ORIGIN", "허용되지 않은 origin이에요.");
      }
    }
    const ip = clientIp(req, env);
    const ipResult = limiter(ipLimiters, "analytics", 60).check(ip);
    if (!ipResult.allowed) {
      return errorJson(req, requestId, 429, "RATE_LIMITED", "요청이 많아요. 잠시 후 다시 시도해주세요.", {
        "retry-after": String(ipResult.retryAfterSeconds),
      });
    }
    const rawBody = await readBodyWithLimit(req, 16 * 1024);
    if (rawBody === null) {
      return errorJson(req, requestId, 413, "PAYLOAD_TOO_LARGE", "요청 본문이 너무 커요.");
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return errorJson(req, requestId, 400, "INVALID_JSON", "요청 형식이 올바르지 않아요.");
    }
    const inputs =
      body !== null &&
      typeof body === "object" &&
      Array.isArray((body as { events?: unknown }).events)
        ? ((body as { events: unknown[] }).events.slice(0, 20))
        : [body];
    let accepted = 0;
    for (const input of inputs) {
      const sanitized = sanitizeAnalyticsEvent(input);
      if (!sanitized) continue;
      accepted += 1;
      logEvent({
        event: "analytics",
        analyticsEvent: sanitized.event,
        occurredAtMinute: sanitized.occurredAtMinute,
        props: sanitized.props,
      });
    }
    if (accepted === 0) {
      return errorJson(req, requestId, 400, "INVALID_EVENT", "허용되지 않은 이벤트예요.");
    }
    return json({ accepted: true, count: accepted }, 202, req, requestId);
  }

  async function handle(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    const requestId = newRequestId(req);
    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, {
        status: 204,
        headers: { ...corsHeaders(req), "x-request-id": requestId },
      });
    }
    if (url.pathname === "/healthz") {
      // liveness: 프로세스가 응답하는지만 본다. 설정/DB 상태는 /readyz.
      return json({ ok: true }, 200, req, requestId);
    }
    if (url.pathname === "/readyz") {
      const dbReady = deps.checkDbReady ? deps.checkDbReady() : true;
      const ready = envIssues.length === 0 && dbReady;
      return json(
        {
          ok: ready,
          authMode: auth.mode,
          staging: auth.mode === "staging",
          persistentRecords: persistent,
          visionConfigured: visionConfig.apiKey !== null && !visionConfig.usageKillSwitch,
          visionEngine: visionConfig.engine,
          neujohEngine,
          usageKillSwitch: visionConfig.usageKillSwitch,
          analyticsEnabled,
          evaluationEnabled: evalEnabled,
          dbReady,
          ...(envIssues.length > 0 ? { issues: envIssues } : {}),
        },
        ready ? 200 : 503,
        req,
        requestId,
      );
    }
    if (url.pathname === "/config.js") {
      const config = {
        supabaseUrl: env.SUPABASE_URL ?? null,
        supabaseAnonKey: env.SUPABASE_ANON_KEY ?? null,
        authMode: auth.mode,
        staging: auth.mode === "staging",
        persistentRecords: persistent,
        evaluationEnabled: evalEnabled,
        visionConfigured: visionConfig.apiKey !== null && !visionConfig.usageKillSwitch,
        visionEngine: visionConfig.engine,
        neujohEngine,
        inferenceEnabled: inferenceService !== null,
        analyticsEnabled,
        apiBaseUrl: "",
      };
      return new Response(
        `window.__OEMO_CONFIG__ = ${JSON.stringify(config)};`,
        {
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "x-request-id": requestId,
            ...securityHeaders(),
          },
        },
      );
    }
    if (url.pathname === "/api/inference/analyze" && req.method === "POST") {
      if (!inferenceService) return errorJson(req, requestId, 503, "MODEL_UNAVAILABLE", "학습형 분석이 이 서버에서 비활성화되어 있어요.");
      const origin = req.headers.get("origin");
      if (origin && origin !== new URL(req.url).origin && !corsOrigins.includes(origin))
        return errorJson(req, requestId, 403, "FORBIDDEN_ORIGIN", "허용되지 않은 origin이에요.");
      const userId = await resolveUserId(req);
      if (!userId) return errorJson(req, requestId, 401, "UNAUTHORIZED", "로그인이 필요해요.");
      const raw = await readBodyWithLimit(req, 3 * 1024 * 1024);
      if (raw === null) return errorJson(req, requestId, 413, "PAYLOAD_TOO_LARGE", "요청 본문이 너무 커요.");
      let body: Record<string, unknown>;
      try { body = JSON.parse(raw) as Record<string, unknown>; }
      catch { return errorJson(req, requestId, 400, "INVALID_JSON", "요청 형식이 올바르지 않아요."); }
      const result = await inferenceService.analyze({
        consent: body.consent === true ? true : (undefined as never),
        consentVersion: typeof body.consentVersion === "string" ? body.consentVersion : undefined,
        image: body.image as never,
        headBbox: body.headBbox as never,
        gender: body.gender === "male" || body.gender === "female" ? body.gender : null,
        requestId,
        subjectId: userId,
      });
      logEvent({ event: "inference_analyze", requestId, status: result.status, durationMs: result.timing.totalMs });
      return json({ result }, result.status === "ok" ? 200 : result.status === "model_unavailable" || result.status === "inference_unavailable" ? 503 : result.status === "queue_full" || result.status === "rate_limited" ? 429 : result.status === "timeout" ? 504 : 400, req, requestId);
    }
    if (url.pathname === "/api/analytics" && req.method === "POST") {
      return handleAnalytics(req, requestId);
    }
    const actionMatch = url.pathname.match(/^\/api\/actions\/([A-Za-z0-9_]+)$/);
    if (actionMatch && req.method === "POST") {
      return handleAction(req, actionMatch[1]!, requestId);
    }
    if (url.pathname.startsWith("/api/")) {
      return errorJson(req, requestId, 404, "NOT_FOUND", "not found");
    }
    return null;
  }

  return { auth, visionConfig, neujohEngine, usageStore, envIssues, handle };
}
