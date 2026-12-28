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
import { AnalysisError } from "../server/src/shared/analysisContract";
import { createContentSnapshots } from "./content-snapshot";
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
import {
  CROP_VERSION,
  InferenceError,
  PREPROCESSING_VERSION,
  createInferenceService,
  inferenceConfigFromEnv,
  validateInferenceRequestInput,
  type AnalysisResult,
  type InferenceService,
} from "./inference";
import type { UsageStore } from "./usage";
import {
  resolveEngineMode,
  type EngineMode,
} from "../server/src/shared/learnedEngine";
import { sanitizeAnalyticsEvent } from "../server/src/shared/production";
import { LUNA_MODEL } from "../server/src/shared/vlmEngine";
import type { ActionDef, Ctx } from "./shims/space-sdk";
import type { z } from "zod";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import * as schema from "../server/src/schema";

export interface AppDeps {
  env: Record<string, string | undefined>;
  requireSignedContent?: boolean;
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
  visionConfigured: boolean;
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
  "exportTrainingDataset",
  "importCanonicalArtifact",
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
  SNAPSHOT_MISMATCH: 409,
  SNAPSHOT_CHANGED: 409,
  SNAPSHOT_EXPIRED: 409,
  VISION_INVALID_OUTPUT: 502,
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
  "INVALID_INPUT",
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

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`).join(",")}}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 원본 JSON 텍스트에서 checksum 필드를 제외한 canonical 표현을 만든다.
 * Python export의 checksum은 json.dumps(sort_keys, separators) 기준이라
 * 1.0 / 1e-07 같은 float 표기가 JS JSON.stringify(1 / 1e-7)와 다르다.
 * 숫자 lexeme을 원본 그대로 보존해야 Python artifact가 검증된다.
 * 파싱 실패 시 null (호출자가 stableStringify 경로로 폴백).
 */
function canonicalJsonFromRaw(raw: string): string | null {
  let i = 0;
  const fail = (): never => {
    throw new Error("invalid json");
  };
  const skipWs = (): void => {
    while (i < raw.length && " \t\n\r".includes(raw[i]!)) i++;
  };
  const encodeString = (s: string): string =>
    '"' +
    s.replace(/["\\\u0000-\u001f]/g, (c) => {
      const escapes: Record<string, string> = {
        '"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f",
        "\n": "\\n", "\r": "\\r", "\t": "\\t",
      };
      return escapes[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
    }) +
    '"';
  const parseString = (): string => {
    if (raw[i] !== '"') fail();
    let j = i + 1;
    while (j < raw.length) {
      if (raw[j] === "\\") j += 2;
      else if (raw[j] === '"') break;
      else j++;
    }
    if (j >= raw.length) fail();
    const token = raw.slice(i, j + 1);
    i = j + 1;
    return JSON.parse(token) as string;
  };
  const parseValue = (topLevel: boolean): string => {
    skipWs();
    const c = raw[i];
    if (c === "{") {
      i++;
      const entries = new Map<string, string>();
      skipWs();
      if (raw[i] === "}") {
        i++;
        return "{}";
      }
      for (;;) {
        skipWs();
        const key = parseString();
        skipWs();
        if (raw[i] !== ":") fail();
        i++;
        const value = parseValue(false);
        if (!(topLevel && key === "checksum")) entries.set(key, value);
        skipWs();
        if (raw[i] === ",") {
          i++;
          continue;
        }
        if (raw[i] === "}") {
          i++;
          break;
        }
        fail();
      }
      const sorted = [...entries.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      return `{${sorted.map(([k, v]) => `${encodeString(k)}:${v}`).join(",")}}`;
    }
    if (c === "[") {
      i++;
      const items: string[] = [];
      skipWs();
      if (raw[i] === "]") {
        i++;
        return "[]";
      }
      for (;;) {
        items.push(parseValue(false));
        skipWs();
        if (raw[i] === ",") {
          i++;
          continue;
        }
        if (raw[i] === "]") {
          i++;
          break;
        }
        fail();
      }
      return `[${items.join(",")}]`;
    }
    if (c === '"') return encodeString(parseString());
    const rest = raw.slice(i);
    const literal = rest.match(/^(true|false|null)/);
    if (literal) {
      i += literal[0].length;
      return literal[0];
    }
    const number = rest.match(/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/);
    if (number) {
      i += number[0].length;
      return number[0]; // 숫자 lexeme 보존 (Python float 표기)
    }
    return fail();
  };
  try {
    const canonical = parseValue(true);
    skipWs();
    return i === raw.length ? canonical : null;
  } catch {
    return null;
  }
}

const ACTIVATABLE_ARTIFACT_STATUSES = new Set([
  "QUALITY_VALIDATED",
  "READY_FOR_ACTIVATION",
]);

export type ArtifactValidation =
  | { ok: true; modelVersion: string; status: string }
  | { ok: false; httpStatus: number; code: string; message: string };

/**
 * 활성화/rollback 공통 엄격 검증. checksum은 필수이며 canonical
 * (key 정렬, checksum 필드 제외) SHA-256과 일치해야 한다. 두 형식 모두
 * 받는다: Python export의 {algorithm:"SHA-256", value:<hex>}와 TS
 * canonical의 "sha256:<hex>" 문자열. legacy FNV checksum은 거부한다.
 * allowUnvalidated는 호출자가 production이 아닐 때만 true로 넘긴다.
 */
export function validateArtifactForActivation(
  artifact: unknown,
  allowUnvalidated: boolean,
  rawJson?: string,
): ArtifactValidation {
  const bad = (code: string, message: string, httpStatus = 400): ArtifactValidation => ({
    ok: false,
    httpStatus,
    code,
    message,
  });
  if (!isRecord(artifact)) return bad("INVALID_INPUT", "artifact는 JSON object여야 해요.");
  const manifest = artifact.manifest;
  if (!isRecord(manifest)) return bad("INVALID_INPUT", "artifact.manifest가 필요해요.");
  const modelVersion = manifest.modelVersion;
  if (typeof modelVersion !== "string" || modelVersion.length === 0 || modelVersion.length > 200)
    return bad("INVALID_INPUT", "manifest.modelVersion(비어 있지 않은 문자열)이 필요해요.");
  const encoderId = manifest.encoderId ?? manifest.modelId;
  if (typeof encoderId !== "string" || encoderId.length === 0)
    return bad("INVALID_INPUT", "manifest.encoderId 또는 manifest.modelId가 필요해요.");
  if (typeof manifest.preprocessingVersion !== "string" || !manifest.preprocessingVersion)
    return bad("INVALID_INPUT", "manifest.preprocessingVersion이 필요해요.");
  if (
    manifest.cropVersion !== undefined &&
    (typeof manifest.cropVersion !== "string" || !manifest.cropVersion)
  )
    return bad("INVALID_INPUT", "manifest.cropVersion이 올바르지 않아요.");
  if (manifest.embeddingDim !== undefined || artifact.schemaVersion !== undefined) {
    const dim = manifest.embeddingDim;
    if (typeof dim !== "number" || !Number.isInteger(dim) || dim <= 0 || dim > 8192)
      return bad("INVALID_INPUT", "manifest.embeddingDim(양의 정수)이 필요해요.");
  }
  if (artifact.schemaVersion !== undefined && typeof artifact.schemaVersion !== "string")
    return bad("INVALID_INPUT", "schemaVersion이 올바르지 않아요.");
  const head = isRecord(artifact.head)
    ? artifact.head
    : isRecord(artifact.prototype)
      ? artifact.prototype
      : null;
  if (!head || !["linear", "mlp", "prototype"].includes(head.kind as string))
    return bad("INVALID_INPUT", "artifact head/prototype(kind: linear|mlp|prototype)이 필요해요.");
  const calibration = artifact.calibration;
  if (!isRecord(calibration))
    return bad("INVALID_INPUT", "artifact.calibration이 필요해요.");
  const calKind = calibration.kind ?? "sigmoid";
  if (calKind === "sigmoid") {
    const { center, temperature } = calibration;
    if (
      typeof center !== "number" || !Number.isFinite(center) ||
      typeof temperature !== "number" || !Number.isFinite(temperature) ||
      temperature <= 0
    )
      return bad("INVALID_INPUT", "calibration center/temperature(>0) 숫자가 필요해요.");
  } else if (calKind === "piecewise") {
    const points = calibration.points;
    if (!Array.isArray(points) || points.length < 2)
      return bad("INVALID_INPUT", "piecewise calibration points가 2개 이상 필요해요.");
    let prevZ = -Infinity;
    let prevScore = -Infinity;
    for (const p of points) {
      if (!isRecord(p) || typeof p.z !== "number" || !Number.isFinite(p.z) ||
          typeof p.score !== "number" || !Number.isFinite(p.score) ||
          p.z <= prevZ || p.score < prevScore)
        return bad("INVALID_INPUT", "piecewise calibration points가 단조롭지 않아요.");
      prevZ = p.z;
      prevScore = p.score;
    }
  } else {
    return bad("INVALID_INPUT", `calibration kind=${String(calKind)}는 지원하지 않아요.`);
  }
  const status = typeof manifest.status === "string" ? manifest.status : null;
  if (!allowUnvalidated && (status === null || !ACTIVATABLE_ARTIFACT_STATUSES.has(status)))
    return bad(
      "ARTIFACT_NOT_VALIDATED",
      `artifact status=${status ?? "undeclared"}는 활성화할 수 없어요. 품질 검증 후 QUALITY_VALIDATED 이상으로 export하거나, 연구용이면 production이 아닌 환경에서 INFERENCE_ALLOW_UNVALIDATED_ARTIFACT=1을 명시하세요.`,
      403,
    );
  // checksum 필수 + 일치 (없으면 활성화 불가). TS canonical과 Python
  // canonical(float 표기 차이) 중 하나와 일치하면 된다.
  const { checksum, ...rest } = artifact;
  const actualCandidates = new Set([
    createHash("sha256").update(stableStringify(rest)).digest("hex"),
  ]);
  if (rawJson) {
    const rawCanonical = canonicalJsonFromRaw(rawJson);
    if (rawCanonical)
      actualCandidates.add(
        createHash("sha256").update(rawCanonical).digest("hex"),
      );
  }
  let declared: string | null = null;
  if (isRecord(checksum)) {
    if (checksum.algorithm !== "SHA-256")
      return bad("ARTIFACT_CHECKSUM_REQUIRED", "checksum.algorithm은 SHA-256이어야 해요.");
    declared = typeof checksum.value === "string" ? checksum.value : null;
  } else if (typeof checksum === "string") {
    const m = checksum.match(/^sha256:([0-9a-f]{64})$/);
    declared = m ? m[1]! : null;
  }
  if (!declared || !/^[0-9a-f]{64}$/.test(declared))
    return bad("ARTIFACT_CHECKSUM_REQUIRED", "artifact canonical SHA-256 checksum이 필요해요.");
  if (!actualCandidates.has(declared))
    return bad("ARTIFACT_CHECKSUM_MISMATCH", "artifact canonical checksum이 일치하지 않아요.");
  return { ok: true, modelVersion, status: status ?? "undeclared" };
}

/** analyze 결과 status -> HTTP status (기존 매핑 유지). */
function inferenceHttpStatus(result: AnalysisResult): number {
  if (result.status === "ok") return 200;
  if (result.status === "model_unavailable" || result.status === "inference_unavailable")
    return 503;
  if (result.status === "queue_full" || result.status === "rate_limited") return 429;
  if (result.status === "timeout") return 504;
  return 400;
}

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
  const requireSignedContent = deps.requireSignedContent || !!env.VERCEL || !!env.VERCEL_ENV;
  const contentSnapshots = requireSignedContent
    ? createContentSnapshots(env.VLM_SNAPSHOT_SECRET) : undefined;
  const visionConfigured = visionConfig.apiKey !== null && !visionConfig.usageKillSwitch &&
    (!requireSignedContent || !!contentSnapshots);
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
    if (cfg.enabled) {
      // startup gate: 기존 active artifact가 활성화 기준을 못 맞추면
      // 서비스를 만들지 않는다 (worker gate와 이중 방어, legacy 유지).
      let startupBlocked = false;
      if (cfg.artifactPath && existsSync(cfg.artifactPath)) {
        const raw = readFileSync(cfg.artifactPath, "utf8");
        let parsed: unknown = null;
        try { parsed = JSON.parse(raw); } catch { /* 아래 검증에서 거부 */ }
        const allowUnvalidated =
          env.INFERENCE_ALLOW_UNVALIDATED_ARTIFACT === "1" &&
          env.VERCEL_ENV !== "production" &&
          env.NODE_ENV !== "production";
        const validation = validateArtifactForActivation(parsed, allowUnvalidated, raw);
        if (!validation.ok) {
          startupBlocked = !cfg.vnext;
          if (cfg.vnext) cfg.artifactPath = null;
          logEvent({ event: "inference_startup_gate_blocked", code: validation.code });
        }
      }
      if (!startupBlocked) {
        inferenceService = createInferenceService(cfg);
        // worker warm-up을 부팅 시 시작한다. config.js의
        // inferenceScoringReady는 lastHealth 기반 동기 snapshot이라,
        // 아무도 worker를 깨우지 않으면 검증된 모델이 있어도 영원히
        // false가 되어 canonical 적용·VLM 자동 호출 차단이 동작하지
        // 않는다. 실패해도 legacy 경로로 계속 동작한다 (start는
        // model_unavailable 상태에서도 resolve한다).
        void inferenceService.start().catch(() => undefined);
      }
    }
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

  // activate/rollback 직렬화 mutex: 파일 swap과 worker reload가
  // 겹치면 active/previous와 worker snapshot이 어긋날 수 있다.
  let activationChain: Promise<void> = Promise.resolve();
  function withActivationLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = activationChain.then(fn, fn);
    activationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // analyze single-flight: 같은 user+measurementId 동시 요청은 한 번만
  // 실행하고 결과를 공유한다. 다른 payload 동시 요청은 409.
  interface AnalyzeOutcome {
    httpStatus: number;
    body: Record<string, unknown>;
  }
  const analyzeFlights = new Map<
    string,
    { payloadHash: string; promise: Promise<AnalyzeOutcome> }
  >();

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

    const signedAnalysis = name === "analyzeContent" && requireSignedContent;
    if (signedAnalysis && !contentSnapshots) {
      return errorJson(req, requestId, 503, "VISION_UNAVAILABLE", "분석 서명 설정을 확인해주세요.");
    }
    let db: unknown;
    try {
      // 서명 검증 후 저장된 측정은 DB의 현재 revision을 확인한다. 미저장 평가는 메모리만 사용한다.
      if (!signedAnalysis) db = deps.openDb(userId).db;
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
      requestSignal: req.signal,
      // 검증된 identity의 소유 데이터만 여는 구조이므로 isOwner=true가
      // 기존 액션의 fail-closed 계약과 동등하다. staging 모드에서는
      // 단일 staging 사용자의 임시 데이터만 열린다.
      viewer: { isOwner: true, museId: userId },
      db: () => (db ??= deps.openDb(userId).db) as never,
      contentSnapshots: contentSnapshots ?? undefined,
      invalidateQueries: () => {},
      inference: Object.assign(createInference(visionConfig, userId, usageStore), {
        approvedVNext: inferenceService?.scoringSnapshot().approvedVNext,
      }),
      neujohEngine,
    };
    try {
      const result = await action.handler(ctx, parsedArgs.data);
      const analysisResult = name === "analyzeContent"
        ? result as Awaited<ReturnType<typeof Actions.analyzeContent.handler>>
        : null;
      const parsedResult = action.response.safeParse(result);
      if (!parsedResult.success) {
        if (name === "analyzeContent") {
          const failure = {
            code: "RESPONSE_SCHEMA_MISMATCH",
            stage: "response_validation",
            providerStatus: analysisResult?.usage?.providerStatus ?? null,
            issues: parsedResult.error.issues.slice(0, 20).map(({ code, path }) => ({
              code, path: ["$", ...path].join(".").replace(/[^\w.$]/g, "?").slice(0, 120),
            })),
          };
          logEvent({ event: "response_schema_mismatch", action: name, requestId, ...failure });
          return json({
            error: "서버 응답 형식이 올바르지 않아요.", requestId, ...failure,
          }, 500, req, requestId);
        }
        logEvent({ event: "response_schema_mismatch", action: name, requestId });
        return errorJson(req, requestId, 500, "INTERNAL", "서버 응답 형식이 올바르지 않아요.");
      }
      if (analysisResult?.failure) {
        const { code, stage, providerStatus, issues } = analysisResult.failure;
        logEvent({ event: "analysis_failed", action: name, requestId, code, stage, providerStatus, issues });
      }
      logEvent({
        event: "action_ok",
        action: name,
        requestId,
        durationMs: Date.now() - startedAt,
      });
      return json({ result: parsedResult.data }, 200, req, requestId);
    } catch (e) {
      if (name === "analyzeContent" && e instanceof AnalysisError) {
        const status = ERROR_STATUS[e.legacyCode] ?? 502;
        const failure = {
          code: e.code, stage: "inference", providerStatus: e.providerStatus,
          issues: e.issues.slice(0, 20).map(({ code, path }) => ({
            code, path: path.replace(/[^\w.\[\]$]/g, "?").slice(0, 120),
          })),
        };
        logEvent({ event: "action_error", action: name, requestId, status, ...failure });
        return json({
          error: "AI 맞춤 분석을 완료하지 못했어요.",
          ...failure,
          requestId,
        }, status, req, requestId);
      }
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
          visionConfigured,
          visionEngine: visionConfig.engine,
          neujohEngine,
          usageKillSwitch: visionConfig.usageKillSwitch,
          analyticsEnabled,
          evaluationEnabled: evalEnabled,
          inferenceEnabled: inferenceService !== null,
          inferenceScoringReady:
            inferenceService?.scoringSnapshot().scoringReady ?? false,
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
        visionConfigured,
        visionMaxEdge: visionConfig.model === LUNA_MODEL ? 768 : 1024,
        visionEngine: visionConfig.engine,
        neujohEngine,
        inferenceEnabled: inferenceService !== null,
        // 검증된 학습형 모델이 실제로 채점 가능한 상태인지. true면
        // 클라이언트는 canonical 점수를 대표 점수로 적용하고 일반
        // 채점에서 VLM을 자동 호출하지 않는다.
        inferenceScoringReady:
          inferenceService?.scoringSnapshot().scoringReady ?? false,
        inferenceConsentVersion: "scoring-transmission-v1",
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
    if (url.pathname === "/api/inference/health" && req.method === "GET") {
      const userId = await resolveUserId(req);
      if (!userId) return errorJson(req, requestId, 401, "UNAUTHORIZED", "로그인이 필요해요.");
      if (!inferenceService) {
        return json({ enabled: false, ready: false, scoringReady: false,
          reasons: ["inference_disabled"] }, 200, req, requestId);
      }
      const health = await inferenceService.health();
      const { pid: _pid, ...safe } = health;
      return json(safe, 200, req, requestId);
    }
    if (url.pathname === "/api/inference/activate" && req.method === "POST") {
      // 관리자 전용 runtime 활성화/rollback. artifact를 staging 파일에
      // 먼저 배치해 엄격 검증 + worker warmup/smoke를 통과한 뒤에만
      // active.json으로 승격한다. smoke 실패 시 기존 active와 worker
      // snapshot을 그대로 복원하고 503을 반환한다. activate/rollback은
      // mutex로 직렬화한다.
      const origin = req.headers.get("origin");
      if (origin && origin !== new URL(req.url).origin && !corsOrigins.includes(origin))
        return errorJson(req, requestId, 403, "FORBIDDEN_ORIGIN", "허용되지 않은 origin이에요.");
      const userId = await resolveUserId(req);
      if (!userId) return errorJson(req, requestId, 401, "UNAUTHORIZED", "로그인이 필요해요.");
      const isAdmin = auth.mode === "staging" || auth.mode === "dev" || admins.has(userId);
      if (!isAdmin) return errorJson(req, requestId, 403, "FORBIDDEN", "관리자 전용 기능이에요.");
      if (!inferenceService)
        return errorJson(req, requestId, 503, "MODEL_UNAVAILABLE",
          "INFERENCE_ENABLED=1 설정 후 서버를 재시작해야 활성화할 수 있어요.");
      const service = inferenceService;
      return withActivationLock(async (): Promise<Response> => {
        const raw = await readBodyWithLimit(req, 2 * 1024 * 1024);
        if (raw === null) return errorJson(req, requestId, 413, "PAYLOAD_TOO_LARGE", "요청 본문이 너무 커요.");
        let body: Record<string, unknown>;
        try { body = JSON.parse(raw) as Record<string, unknown>; }
        catch { return errorJson(req, requestId, 400, "INVALID_JSON", "요청 형식이 올바르지 않아요."); }
        if (!isRecord(body))
          return errorJson(req, requestId, 400, "INVALID_JSON", "요청 형식이 올바르지 않아요.");
        const artifactDir = join(env.DATA_DIR ?? join(process.cwd(), "data"), "model-artifact");
        const activePath = join(artifactDir, "active.json");
        const previousPath = join(artifactDir, "previous.json");
        // allowUnvalidated는 production에서 절대 허용하지 않는다.
        const allowUnvalidated =
          env.INFERENCE_ALLOW_UNVALIDATED_ARTIFACT === "1" &&
          env.NODE_ENV !== "production" &&
          env.VERCEL_ENV !== "production";
        const smokeFailed = (
          reasons: string[],
          extra: Record<string, unknown> = {},
        ): Response =>
          json(
            {
              error: "artifact warmup/smoke에 실패해 기존 활성 모델을 유지했어요.",
              code: "ARTIFACT_SMOKE_FAILED",
              requestId,
              ready: false,
              scoringReady: false,
              reasons,
              ...extra,
            },
            503,
            req,
            requestId,
          );
        const restoreWorker = async (): Promise<void> => {
          try {
            await service.setArtifactPath(existsSync(activePath) ? activePath : null);
          } catch (e) {
            logEvent({ event: "inference_restore_failed", requestId,
              code: e instanceof Error ? e.message.split(":")[0] : "unknown" });
          }
        };
        let stagingPath: string | null = null;
        try {
          mkdirSync(artifactDir, { recursive: true });
          if (body.rollback === true) {
            if (!existsSync(previousPath)) {
              if (existsSync(activePath)) renameSync(activePath, previousPath);
              const health = await service.setArtifactPath(null);
              logEvent({ event: "inference_rollback", requestId, ready: health.ready, deactivated: true });
              return json({ ok: true, rollback: true, ready: health.ready,
                scoringReady: health.scoringReady, reasons: health.reasons }, 200, req, requestId);
            }
            // rollback 대상도 활성화와 같은 엄격 검증을 통과해야 한다.
            let previousArtifact: unknown;
            let previousRaw: string;
            try {
              previousRaw = readFileSync(previousPath, "utf8");
              previousArtifact = JSON.parse(previousRaw);
            } catch {
              return errorJson(req, requestId, 400, "INVALID_INPUT",
                "previous artifact JSON 파싱 실패로 rollback할 수 없어요.");
            }
            const validation = validateArtifactForActivation(previousArtifact, allowUnvalidated, previousRaw);
            if (!validation.ok)
              return errorJson(req, requestId, validation.httpStatus, validation.code, validation.message);
            // 파일 swap 전에 previous 경로로 smoke한다.
            let health;
            try {
              health = await service.setArtifactPath(previousPath);
            } catch {
              await restoreWorker();
              return smokeFailed(["worker_reload_failed"], { rollback: true });
            }
            if (!health.scoringReady) {
              await restoreWorker();
              return smokeFailed(health.reasons, { rollback: true });
            }
            const hadActive = existsSync(activePath);
            const swapTmp = join(artifactDir, `rollback-tmp-${crypto.randomUUID()}.json`);
            if (hadActive) renameSync(activePath, swapTmp);
            renameSync(previousPath, activePath);
            if (hadActive) renameSync(swapTmp, previousPath);
            try {
              const promoted = await service.setArtifactPath(activePath);
              if (!promoted.scoringReady) throw new Error("smoke_failed_after_promote");
              logEvent({ event: "inference_rollback", requestId, ready: promoted.ready,
                modelVersion: validation.modelVersion });
              return json({ ok: true, rollback: true, ready: promoted.ready,
                scoringReady: promoted.scoringReady, reasons: promoted.reasons,
                modelVersion: validation.modelVersion }, 200, req, requestId);
            } catch {
              // swap을 되돌리고 worker를 기존 active로 복원한다.
              const undoTmp = join(artifactDir, `rollback-undo-${crypto.randomUUID()}.json`);
              renameSync(activePath, undoTmp);
              if (hadActive && existsSync(previousPath)) renameSync(previousPath, activePath);
              renameSync(undoTmp, previousPath);
              await restoreWorker();
              return smokeFailed(["worker_reload_failed"], { rollback: true });
            }
          }
          const artifactJson = typeof body.artifactJson === "string" ? body.artifactJson : null;
          if (!artifactJson)
            return errorJson(req, requestId, 400, "INVALID_INPUT", "artifactJson 또는 rollback:true가 필요해요.");
          let artifact: unknown;
          try { artifact = JSON.parse(artifactJson); }
          catch { return errorJson(req, requestId, 400, "INVALID_INPUT", "artifact JSON 파싱 실패"); }
          const validation = validateArtifactForActivation(artifact, allowUnvalidated, artifactJson);
          if (!validation.ok)
            return errorJson(req, requestId, validation.httpStatus, validation.code, validation.message);
          // staging 파일에 배치해 smoke를 먼저 통과시킨다. active 파일은
          // smoke 성공 전까지 건드리지 않는다.
          stagingPath = join(artifactDir, `staging-${crypto.randomUUID()}.json`);
          writeFileSync(stagingPath, artifactJson);
          let health;
          try {
            health = await service.setArtifactPath(stagingPath);
          } catch {
            await restoreWorker();
            return smokeFailed(["worker_reload_failed"], { modelVersion: validation.modelVersion });
          }
          if (!health.scoringReady) {
            await restoreWorker();
            return smokeFailed(health.reasons, { modelVersion: validation.modelVersion });
          }
          const hadActive = existsSync(activePath);
          if (hadActive) renameSync(activePath, previousPath);
          renameSync(stagingPath, activePath);
          stagingPath = null;
          try {
            const promoted = await service.setArtifactPath(activePath);
            if (!promoted.scoringReady) throw new Error("smoke_failed_after_promote");
            logEvent({ event: "inference_activate", requestId, ready: promoted.ready,
              modelVersion: validation.modelVersion });
            return json({ ok: true, ready: promoted.ready, scoringReady: promoted.scoringReady,
              reasons: promoted.reasons, modelVersion: validation.modelVersion },
              200, req, requestId);
          } catch {
            // 승격을 되돌리고 기존 active를 복원한다.
            rmSync(activePath, { force: true });
            if (hadActive && existsSync(previousPath)) renameSync(previousPath, activePath);
            await restoreWorker();
            return smokeFailed(["worker_reload_failed"], { modelVersion: validation.modelVersion });
          }
        } catch (e) {
          logEvent({ event: "inference_activate_failed", requestId,
            code: e instanceof Error ? e.message.split(":")[0] : "unknown" });
          return errorJson(req, requestId, 503, "INFERENCE_UNAVAILABLE",
            "artifact 활성화에 실패했어요. worker health를 확인해주세요.");
        } finally {
          if (stagingPath) rmSync(stagingPath, { force: true });
        }
      });
    }
    if (url.pathname === "/api/inference/analyze" && req.method === "POST") {
      if (!inferenceService) return errorJson(req, requestId, 503, "MODEL_UNAVAILABLE", "학습형 분석이 이 서버에서 비활성화되어 있어요.");
      const service = inferenceService;
      const origin = req.headers.get("origin");
      if (origin && origin !== new URL(req.url).origin && !corsOrigins.includes(origin))
        return errorJson(req, requestId, 403, "FORBIDDEN_ORIGIN", "허용되지 않은 origin이에요.");
      const userId = await resolveUserId(req);
      if (!userId) return errorJson(req, requestId, 401, "UNAUTHORIZED", "로그인이 필요해요.");
      if (allowlist && !allowlist.has(userId))
        return errorJson(req, requestId, 403, "FORBIDDEN", "아직 초대된 사용자만 이용할 수 있어요.");
      const raw = await readBodyWithLimit(req, 3 * 1024 * 1024);
      if (raw === null) return errorJson(req, requestId, 413, "PAYLOAD_TOO_LARGE", "요청 본문이 너무 커요.");
      let body: Record<string, unknown>;
      try { body = JSON.parse(raw) as Record<string, unknown>; }
      catch { return errorJson(req, requestId, 400, "INVALID_JSON", "요청 형식이 올바르지 않아요."); }
      if (!isRecord(body))
        return errorJson(req, requestId, 400, "INVALID_JSON", "요청 형식이 올바르지 않아요.");
      // canonical 저장·멱등성: measurementId가 필수 키다. 없거나 형식이
      // 틀리면 분석 자체를 시작하지 않는다.
      const measurementId = typeof body.measurementId === "string" &&
        /^[A-Za-z0-9-]{8,80}$/.test(body.measurementId) ? body.measurementId : null;
      if (!measurementId)
        return errorJson(req, requestId, 400, "INVALID_INPUT",
          "measurementId(8~80자, 영숫자·하이픈)가 필요해요.");
      // 동의 + 입력 검증은 replay보다 먼저다. replay가 검증을 우회하는
      // 경로가 되면 안 된다. localFeatures는 opt-in 없으면 strip된다.
      const allowLocalFeatures = env.INFERENCE_ALLOW_LOCAL_FEATURES === "1";
      const requiredConsentVersion =
        env.INFERENCE_CONSENT_VERSION ?? "scoring-transmission-v1";
      let effectiveLocalFeatures: Record<string, number | null> | null;
      try {
        effectiveLocalFeatures = validateInferenceRequestInput(
          {
            consent: body.consent,
            consentVersion: body.consentVersion,
            image: body.image,
            headBbox: body.headBbox,
            gender: body.gender,
            localFeatures: body.localFeatures,
          },
          { requiredConsentVersion, allowLocalFeatures },
        ).localFeatures;
      } catch (e) {
        const code =
          e instanceof InferenceError && e.code === "consent_required"
            ? "consent_required"
            : "invalid_request";
        const result: AnalysisResult = {
          requestId: measurementId,
          status: code,
          score: null,
          rawScore: null,
          z: null,
          model: {
            encoderId: null, encoderRevision: null, modelVersion: null,
            modelFile: null, modelSha256: null, artifactSha256: null,
            headKind: null, preprocessingVersion: PREPROCESSING_VERSION,
            cropVersion: CROP_VERSION, deploymentRestriction: null,
          },
          embedding: null,
          crop: null,
          warnings: [],
          error: { code, message: e instanceof Error ? e.message : code },
          timing: { queueMs: null, inferenceMs: null, totalMs: null },
        };
        return json({ result, idempotentReplay: false }, 400, req, requestId);
      }
      const imageRec = body.image as Record<string, unknown>;
      const payloadHash = createHash("sha256").update(stableStringify({
        imageSha256: createHash("sha256")
          .update(imageRec.dataBase64 as string).digest("hex"),
        mimeType: imageRec.mimeType ?? null,
        headBbox: body.headBbox ?? null,
        gender: body.gender ?? null,
        // strip된 localFeatures는 payload 동일성 판단에서도 제외한다.
        localFeatures: effectiveLocalFeatures,
        consentVersion: body.consentVersion ?? null,
      })).digest("hex");
      const persistenceFailed = (): Response =>
        errorJson(req, requestId, 503, "persistence_failed",
          "분석 결과를 저장할 수 없어요. 잠시 후 다시 시도해주세요.");
      // DB를 열 수 없으면 분석을 실행하지 않고 503이다. 저장 없는
      // 성공 응답은 만들지 않는다.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let userDb: any;
      try {
        userDb = deps.openDb(userId).db;
        if (!userDb) throw new Error("db_unavailable");
      } catch {
        logEvent({ event: "inference_persistence_failed", requestId, stage: "open" });
        return persistenceFailed();
      }
      const table = schema.canonicalInferenceResults;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const readPrior = async (): Promise<any | null> => {
        const rows = await userDb.select().from(table)
          .where(eq(table.measurementId, measurementId));
        return rows[0] ?? null;
      };
      const deletePrior = async (): Promise<void> => {
        await userDb.delete(table).where(eq(table.measurementId, measurementId));
      };
      const conflictOutcome = (): AnalyzeOutcome => ({
        httpStatus: 409,
        body: {
          error: "같은 measurementId로 다른 분석 payload가 전송됐어요.",
          code: "IDEMPOTENCY_CONFLICT",
          requestId,
        },
      });
      // flight 등록 전 저장된 ok 결과 확인: replay/충돌은 여기서 끝난다.
      // transient 행(model_unavailable 등 과거 저장분)은 캐시가 아니므로
      // 지우고 재시도를 허용한다.
      try {
        const prior = await readPrior();
        if (prior?.status === "ok") {
          if (prior.payloadHash !== payloadHash) {
            const outcome = conflictOutcome();
            return json(outcome.body, outcome.httpStatus, req, requestId);
          }
          return json(
            { result: JSON.parse(prior.result) as AnalysisResult, idempotentReplay: true },
            200, req, requestId,
          );
        }
        if (prior) await deletePrior();
      } catch {
        logEvent({ event: "inference_persistence_failed", requestId, stage: "read" });
        return persistenceFailed();
      }
      // single-flight 등록은 await 없이 원자적으로 한다.
      const flightKey = `${userId}\0${measurementId}`;
      const existingFlight = analyzeFlights.get(flightKey);
      if (existingFlight) {
        if (existingFlight.payloadHash !== payloadHash) {
          const outcome = conflictOutcome();
          return json(outcome.body, outcome.httpStatus, req, requestId);
        }
        const outcome = await existingFlight.promise;
        return json(
          {
            ...outcome.body,
            ...(outcome.body.result ? { idempotentReplay: true } : {}),
            ...(outcome.body.requestId ? { requestId } : {}),
          },
          outcome.httpStatus, req, requestId,
        );
      }
      const leader = (async (): Promise<AnalyzeOutcome> => {
        const persistenceOutcome = (): AnalyzeOutcome => ({
          httpStatus: 503,
          body: {
            error: "분석 결과를 저장할 수 없어요. 잠시 후 다시 시도해주세요.",
            code: "persistence_failed",
            requestId,
          },
        });
        // 다른 프로세스가 그사이 저장했을 수 있어 다시 확인한다.
        try {
          const prior = await readPrior();
          if (prior?.status === "ok") {
            if (prior.payloadHash !== payloadHash) return conflictOutcome();
            return {
              httpStatus: 200,
              body: {
                result: JSON.parse(prior.result) as AnalysisResult,
                idempotentReplay: true,
              },
            };
          }
          if (prior) await deletePrior();
        } catch {
          logEvent({ event: "inference_persistence_failed", requestId, stage: "read" });
          return persistenceOutcome();
        }
        const [initial] = await userDb.select().from(schema.baselineState).where(eq(schema.baselineState.id, 1));
        const revision = initial?.revision ?? 0;
        let result: AnalysisResult;
        try {
          result = await service.analyze({
            consent: true,
            consentVersion: requiredConsentVersion,
            image: body.image as never,
            headBbox: body.headBbox as never,
            gender: body.gender === "male" || body.gender === "female" ? body.gender : null,
            localFeatures: effectiveLocalFeatures,
            requestId: measurementId,
            subjectId: userId,
          });
        } catch {
          return {
            httpStatus: 503,
            body: {
              error: "학습형 분석을 실행할 수 없어요.",
              code: "INFERENCE_UNAVAILABLE",
              requestId,
            },
          };
        }
        if (result.status === "ok") {
          result.imageSha256 = createHash("sha256")
            .update(Buffer.from(imageRec.dataBase64 as string, "base64")).digest("hex");
        }
        logEvent({ event: "inference_analyze", requestId, status: result.status, durationMs: result.timing.totalMs });
        // ok만 영속한다. transient 상태는 캐시하지 않아 같은
        // measurementId로 재시도할 수 있다.
        if (result.status !== "ok") {
          return {
            httpStatus: inferenceHttpStatus(result),
            body: { result, idempotentReplay: false },
          };
        }
        // insert onConflict 후 재조회해 비교한다. 동시 요청(다른
        // 프로세스 포함)이 먼저 저장했으면 그 행이 정답이며, payload가
        // 다르면 409다. 저장에 실패하면 성공을 반환하지 않는다.
        for (let attempt = 0; attempt < 2; attempt++) {
          let inserted = false;
          try {
            const rows = await userDb.all(sql`
              INSERT INTO canonical_inference_results
                (measurement_id, payload_hash, status, score, result, model_sha256, artifact_sha256, created_at)
              SELECT ${measurementId}, ${payloadHash}, ${result.status}, ${result.score}, ${JSON.stringify(result)},
                ${result.model.modelSha256}, ${result.model.artifactSha256}, ${Date.now()}
              WHERE COALESCE((SELECT revision FROM baseline_state WHERE id = 1), 0) = ${revision}
              AND NOT EXISTS (SELECT 1 FROM checks WHERE measurement_id = ${measurementId})
              ON CONFLICT(measurement_id) DO NOTHING RETURNING measurement_id
            `);
            inserted = Array.isArray(rows) && rows.length > 0;
          } catch {
            inserted = false;
          }
          let row;
          try {
            row = await readPrior();
          } catch {
            logEvent({ event: "inference_persistence_failed", requestId, stage: "insert" });
            return persistenceOutcome();
          }
          if (row?.status === "ok") {
            if (row.payloadHash !== payloadHash) return conflictOutcome();
            try {
              return {
                httpStatus: 200,
                body: {
                  result: JSON.parse(row.result) as AnalysisResult,
                  idempotentReplay: !inserted,
                },
              };
            } catch {
              return persistenceOutcome();
            }
          }
          if (row && attempt === 0) {
            // transient 행이 경합으로 남아 있으면 지우고 한 번 더 넣는다.
            try { await deletePrior(); } catch { return persistenceOutcome(); }
            continue;
          }
          logEvent({ event: "inference_persistence_failed", requestId, stage: "insert" });
          return persistenceOutcome();
        }
        return persistenceOutcome();
      })();
      analyzeFlights.set(flightKey, { payloadHash, promise: leader });
      try {
        const outcome = await leader;
        return json(outcome.body, outcome.httpStatus, req, requestId);
      } finally {
        if (analyzeFlights.get(flightKey)?.promise === leader)
          analyzeFlights.delete(flightKey);
      }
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

  return { auth, visionConfig, visionConfigured, neujohEngine, usageStore, envIssues, handle };
}
