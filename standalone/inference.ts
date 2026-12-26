// Canonical server inference supervisor (CLIP encoder + preference head).
//
// This module is the ONLY server path that may turn a photo into a learned
// score. It supervises ONE persistent Python worker
// (training/inference_worker.py) over stdin/stdout JSON lines: the worker
// loads the ONNX vision session and the scoring artifact once at startup
// and is never spawned per request.
//
// Wired in app.ts behind POST /api/inference/analyze (authenticated,
// scoring-transmission consent, canonical result persisted idempotently).
// The legacy engine remains the default user-facing score until a trained
// artifact is activated by the owner. See docs/AI-INTEGRATION.md.
//
// Guarantees:
// - Consent, image size/MIME-magic/dimensions, and head bbox are validated
//   here before anything reaches the worker (worker re-validates).
// - Bounded queue + bounded concurrency + per-subject cap + total deadline
//   (queue wait included). Overflow/timeout return an AnalysisResult with
//   score:null; nothing is queued unboundedly and no score is fabricated.
// - Artifact snapshot pinning: the artifact file is hashed once when the
//   service is created; the worker must report the same SHA-256 in its
//   hello and in every result. Editing the file afterwards has no effect
//   until reload() (idle only) or a new service instance.
// - Worker crash/stuck handling: in-flight callers get
//   inference_unavailable/timeout, the worker restarts with backoff, and a
//   circuit breaker stops crash loops. Analyze is never auto-retried.
// - The photo and the embedding never leave this process/worker pair:
//   results carry only score + embedding hash/dim, logs carry no image
//   data, no base64, and no subject id.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export const INFERENCE_PROTOCOL_VERSION = 1;
export const PREPROCESSING_VERSION = "clip-official-224-v1";
export const CROP_VERSION = "head-crop-v1";

export type InferenceStatus =
  | "ok"
  | "model_unavailable"
  | "consent_required"
  | "invalid_request"
  | "queue_full"
  | "rate_limited"
  | "timeout"
  | "inference_failed"
  | "inference_unavailable";

export interface HeadBbox {
  /** Normalized 0..1, relative to the EXIF-transposed image as displayed. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface InferenceRequest {
  /** Explicit consent for server-side canonical inference. Must be true. */
  consent: true;
  /** Consent copy version the user agreed to, if the caller tracks it. */
  consentVersion?: string;
  image: { dataBase64: string; mimeType: string };
  headBbox: HeadBbox;
  /** User-declared only; never inferred from the image. */
  gender?: "male" | "female" | null;
  /** Optional local features (artifact featureConfig가 요구할 때만 사용).
   *  클라이언트 파생값이며 서버가 범위를 검증한다. 없으면 결측 mask. */
  localFeatures?: Record<string, number | null> | null;
  /** Caller request id ([A-Za-z0-9-]{8,64}); generated when omitted. */
  requestId?: string;
  /** Opaque caller subject for per-subject caps. Never sent/logged. */
  subjectId?: string;
  /** Total deadline override (queue + inference), clamped 100..60000ms. */
  timeoutMs?: number;
}

export interface AnalysisModelInfo {
  encoderId: string | null;
  encoderRevision: string | null;
  modelVersion: string | null;
  modelFile: string | null;
  modelSha256: string | null;
  artifactSha256: string | null;
  headKind: string | null;
  preprocessingVersion: string;
  cropVersion: string;
  deploymentRestriction: string | null;
}

/**
 * Learned-score result. NOTE: this is a different shape from the VLM
 * category contract `AnalysisResult` in server/src/shared/analysisContract.ts
 * (complete/partial/... with category scores). A CLIP head produces one
 * score and no categories, so it must not be stuffed into that contract's
 * "complete" variant; wiring needs either a learned-score variant there or
 * keeping this result separate.
 */
import type { VNextPrediction } from "../server/src/shared/scoringVNext";

export interface AnalysisResult {
  vnext?: VNextPrediction;
  imageSha256?: string;
  requestId: string;
  status: InferenceStatus;
  /** Legacy preference score. VNext-only results carry null. */
  score: number | null;
  rawScore: number | null;
  z: number | null;
  model: AnalysisModelInfo;
  embedding: { dim: number; normBeforeNormalization: number; sha256: string } | null;
  crop: {
    source: "head_bbox";
    bboxNormalized: HeadBbox;
    cropBoxPixels: { x0: number; y0: number; x1: number; y1: number };
    imageSize: { width: number; height: number };
    inputSize: [number, number];
  } | null;
  warnings: string[];
  error: { code: string; message: string; retryable?: boolean } | null;
  timing: { queueMs: number | null; inferenceMs: number | null; totalMs: number | null };
}

export interface WorkerHealth {
  alive: boolean;
  ready: boolean;
  encoderReady: boolean;
  scoringReady: boolean;
  vnextReady?: boolean;
  vnextApproved?: boolean;
  vnextHead?: string | null;
  warmedUp: boolean;
  warmupMs: number | null;
  reasons: string[];
  warnings: string[];
  encoderId: string | null;
  encoderRevision: string | null;
  modelFile: string | null;
  modelSha256: string | null;
  artifactSha256: string | null;
  headKind: string | null;
  embeddingDim: number | null;
  preprocessingVersion: string;
  cropVersion: string;
  deploymentRestriction: string | null;
  allowResearchOnly: boolean;
  requestsServed: number;
  uptimeMs: number;
  pid: number | null;
}

export interface InferenceHealth extends WorkerHealth {
  enabled: boolean;
  /** localFeatures가 worker까지 전달되는지 (기본 false = strip) */
  allowLocalFeatures: boolean;
  queueDepth: number;
  running: number;
  circuitOpen: boolean;
  artifactSnapshotSha256: string | null;
  /** True when this is the last known worker health, not a fresh probe. */
  stale: boolean;
}

export interface ArtifactSnapshot {
  path: string | null;
  sha256: string | null;
  headKind: string | null;
  modelVersion: string | null;
  /** Why the snapshot could not be taken (missing/unparseable), if any. */
  error: string | null;
  takenAt: string;
}

export interface InferenceConfig {
  enabled?: boolean;
  pythonPath: string;
  workerPath: string;
  modelPath: string;
  manifestPath?: string | null;
  artifactPath?: string | null;
  vnext?: { bank?: string; head?: string; calibration?: string; approvedSha256?: string };
  expectedModelSha256?: string | null;
  /** Internal research/smoke only. Refused in production by the env factory. */
  allowResearchOnly?: boolean;
  /** Research/smoke only. Refused in production by the env factory. */
  allowUnvalidatedArtifact?: boolean;
  /**
   * 클라이언트 파생 localFeatures를 worker에 전달할지 여부. 기본 false:
   * production에서는 클라이언트 값을 신뢰하지 않고 조용히 strip한다.
   * env factory는 INFERENCE_ALLOW_LOCAL_FEATURES=1일 때만 true로 만든다.
   */
  allowLocalFeatures?: boolean;
  /** If set, requests must carry exactly this consentVersion. */
  requiredConsentVersion?: string | null;
  maxConcurrency?: number; // default 1 (worker itself is serial)
  maxQueue?: number; // default 8 waiting jobs
  maxPerSubject?: number; // default 2 queued+running per subjectId
  requestTimeoutMs?: number; // default 10_000, queue wait included
  startupTimeoutMs?: number; // default 30_000 (model load + hash + warm-up)
  healthTimeoutMs?: number; // default 2_000
  stuckGraceMs?: number; // default 5_000 after caller timeout before kill
  shutdownGraceMs?: number; // default 3_000
  maxRestartsPerMinute?: number; // default 5, then circuit opens
  maxBase64Chars?: number; // default 2_000_000 (matches action schema)
  maxImageBytes?: number; // default 1_500_000 decoded
  maxPixels?: number; // default 16_777_216
  maxDimension?: number; // default 4096
  intraOpThreads?: number; // default 2
  onEvent?: (event: Record<string, unknown>) => void;
}

export class InferenceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface ResolvedConfig {
  enabled: boolean;
  pythonPath: string;
  workerPath: string;
  modelPath: string;
  manifestPath: string | null;
  artifactPath: string | null;
  vnext?: InferenceConfig["vnext"];
  expectedModelSha256: string | null;
  allowResearchOnly: boolean;
  allowUnvalidatedArtifact: boolean;
  allowLocalFeatures: boolean;
  requiredConsentVersion: string | null;
  maxConcurrency: number;
  maxQueue: number;
  maxPerSubject: number;
  requestTimeoutMs: number;
  startupTimeoutMs: number;
  healthTimeoutMs: number;
  stuckGraceMs: number;
  shutdownGraceMs: number;
  maxRestartsPerMinute: number;
  maxBase64Chars: number;
  maxImageBytes: number;
  maxPixels: number;
  maxDimension: number;
  intraOpThreads: number;
  onEvent: (event: Record<string, unknown>) => void;
}

function boundedInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new InferenceError("invalid_config", `${name} must be an integer ${min}..${max}`);
  }
  return n;
}

function resolveConfig(config: InferenceConfig): ResolvedConfig {
  if (!config.pythonPath || !config.workerPath || !config.modelPath) {
    throw new InferenceError(
      "invalid_config",
      "pythonPath, workerPath and modelPath are required",
    );
  }
  return {
    enabled: config.enabled ?? true,
    pythonPath: config.pythonPath,
    workerPath: config.workerPath,
    modelPath: config.modelPath,
    manifestPath: config.manifestPath ?? null,
    artifactPath: config.artifactPath ?? null,
    vnext: config.vnext,
    expectedModelSha256: config.expectedModelSha256 ?? null,
    allowResearchOnly: config.allowResearchOnly ?? false,
    allowUnvalidatedArtifact: config.allowUnvalidatedArtifact ?? false,
    allowLocalFeatures: config.allowLocalFeatures ?? false,
    requiredConsentVersion: config.requiredConsentVersion ?? null,
    maxConcurrency: boundedInt(config.maxConcurrency, 1, 1, 4, "maxConcurrency"),
    maxQueue: boundedInt(config.maxQueue, 8, 0, 64, "maxQueue"),
    maxPerSubject: boundedInt(config.maxPerSubject, 2, 1, 16, "maxPerSubject"),
    requestTimeoutMs: boundedInt(config.requestTimeoutMs, 10_000, 100, 60_000, "requestTimeoutMs"),
    startupTimeoutMs: boundedInt(config.startupTimeoutMs, 30_000, 1_000, 180_000, "startupTimeoutMs"),
    healthTimeoutMs: boundedInt(config.healthTimeoutMs, 2_000, 100, 30_000, "healthTimeoutMs"),
    stuckGraceMs: boundedInt(config.stuckGraceMs, 5_000, 0, 60_000, "stuckGraceMs"),
    shutdownGraceMs: boundedInt(config.shutdownGraceMs, 3_000, 100, 30_000, "shutdownGraceMs"),
    maxRestartsPerMinute: boundedInt(config.maxRestartsPerMinute, 5, 1, 60, "maxRestartsPerMinute"),
    maxBase64Chars: boundedInt(config.maxBase64Chars, 2_000_000, 100, 16_000_000, "maxBase64Chars"),
    maxImageBytes: boundedInt(config.maxImageBytes, 1_500_000, 100, 12_000_000, "maxImageBytes"),
    maxPixels: boundedInt(config.maxPixels, 16_777_216, 1024, 100_000_000, "maxPixels"),
    maxDimension: boundedInt(config.maxDimension, 4096, 64, 16384, "maxDimension"),
    intraOpThreads: boundedInt(config.intraOpThreads, 2, 1, 16, "intraOpThreads"),
    onEvent:
      config.onEvent ??
      ((event) => console.info(JSON.stringify({ ts: new Date().toISOString(), ...event }))),
  };
}

/**
 * Env factory. Inference is opt-in: INFERENCE_ENABLED=1 is required, paths
 * default to the repo layout under cwd (the Docker image does not yet ship
 * Python/the worker/the model — see docs/AI-HARDENING.md owner actions).
 */
export function inferenceConfigFromEnv(
  env: Record<string, string | undefined>,
  cwd: string = process.cwd(),
): InferenceConfig {
  const isProduction = env.VERCEL_ENV === "production" || env.NODE_ENV === "production";
  const allowResearchOnly = env.INFERENCE_ALLOW_RESEARCH_ONLY === "1";
  // production에서는 override를 무효화한다 (서비스 자체는 유지하고
  // worker/startup gate가 미검증 artifact를 차단한다).
  const allowUnvalidatedArtifact =
    env.INFERENCE_ALLOW_UNVALIDATED_ARTIFACT === "1" && !isProduction;
  if (allowResearchOnly && isProduction) {
    throw new InferenceError(
      "invalid_config",
      "INFERENCE_ALLOW_RESEARCH_ONLY is refused in production (RESEARCH_ONLY encoder)",
    );
  }
  const venvPython = join(cwd, "training", ".venv", "bin", "python");
  // INFERENCE_ENCODER=siglip2-base-patch16-224 이면 SigLIP2 자산 기본값.
  // 기본값은 기존 CLIP 연구 경로이며, production 활성화는 Owner가
  // encoder·artifact를 명시 설정할 때만 일어난다.
  const encoder = env.INFERENCE_ENCODER ?? "clip-vit-b-32";
  const isSiglip2 = encoder === "siglip2-base-patch16-224";
  const dataDir = env.DATA_DIR ?? join(cwd, "data");
  const intEnv = (name: string): number | undefined => {
    const n = Number(env[name] ?? "");
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  return {
    enabled: env.INFERENCE_ENABLED === "1",
    pythonPath: env.INFERENCE_PYTHON ?? (existsSync(venvPython) ? venvPython : "python3"),
    workerPath: env.INFERENCE_WORKER_PATH ?? join(cwd, "training", "inference_worker.py"),
    modelPath:
      env.INFERENCE_MODEL_PATH ??
      join(cwd, "training", "models", isSiglip2 ? "siglip2-vision-fp32.onnx" : "clip-vision-fp32.onnx"),
    manifestPath:
      env.INFERENCE_MANIFEST_PATH ??
      join(cwd, "training", "models", isSiglip2 ? "manifest-siglip2-base-patch16-224.json" : "manifest.json"),
    // 활성화된 artifact는 DATA_DIR/model-artifact/active.json이 기본 위치다.
    // 파일이 없으면 worker가 artifact_missing으로 model_unavailable을 낸다.
    artifactPath:
      env.INFERENCE_ARTIFACT_PATH ??
      join(dataDir, "model-artifact", "active.json"),
    vnext: isSiglip2 ? {
      bank: env.VNEXT_BANK_PATH,
      head: env.VNEXT_HEAD_PATH,
      calibration: env.VNEXT_CALIBRATION_PATH,
      approvedSha256: env.VNEXT_APPROVED_SHA256,
    } : undefined,
    expectedModelSha256: env.INFERENCE_MODEL_SHA256 ?? null,
    allowResearchOnly,
    allowUnvalidatedArtifact,
    // localFeatures는 명시 opt-in 없이는 strip된다 (production 포함).
    allowLocalFeatures: env.INFERENCE_ALLOW_LOCAL_FEATURES === "1",
    requiredConsentVersion:
      env.INFERENCE_CONSENT_VERSION ?? "scoring-transmission-v1",
    maxConcurrency: intEnv("INFERENCE_MAX_CONCURRENCY"),
    maxQueue: intEnv("INFERENCE_MAX_QUEUE"),
    requestTimeoutMs: intEnv("INFERENCE_TIMEOUT_MS"),
    startupTimeoutMs: intEnv("INFERENCE_STARTUP_TIMEOUT_MS"),
    intraOpThreads: intEnv("INFERENCE_INTRA_OP_THREADS"),
  };
}

// ---------------------------------------------------------------------------
// Request validation (before queueing; worker re-validates everything)
// ---------------------------------------------------------------------------

export interface ValidatedImage {
  mimeType: "image/jpeg" | "image/png";
  width: number;
  height: number;
  bytes: number;
}

function jpegDimensions(buf: Buffer): { width: number; height: number } | null {
  // Walk JPEG markers to the first SOFn segment. Bounded and total: any
  // malformed structure returns null (rejected by the caller).
  let i = 2; // skip SOI
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return null;
    let marker = buf[i + 1]!;
    while (marker === 0xff && i + 2 < buf.length) {
      i += 1;
      marker = buf[i + 1]!;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI/SOS before SOF
    const length = buf.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > buf.length) return null;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (length < 7) return null;
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  return null;
}

export function validateInferenceImage(
  image: { dataBase64: unknown; mimeType: unknown },
  limits: { maxBase64Chars: number; maxImageBytes: number; maxPixels: number; maxDimension: number },
): ValidatedImage {
  const fail = (message: string): never => {
    throw new InferenceError("invalid_request", message);
  };
  if (image.mimeType !== "image/jpeg" && image.mimeType !== "image/png") {
    fail("mimeType must be image/jpeg or image/png");
  }
  const mimeType = image.mimeType as "image/jpeg" | "image/png";
  const data = image.dataBase64;
  if (typeof data !== "string" || data.length < 100) fail("dataBase64 too short");
  if ((data as string).length > limits.maxBase64Chars) fail("dataBase64 too large");
  const b64 = data as string;
  // Strict canonical base64: no whitespace, no data: prefix, padding only
  // at the end, and re-encoding must reproduce the input exactly
  // (Buffer.from alone silently ignores invalid characters).
  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    fail("dataBase64 is not strict base64");
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.toString("base64") !== b64) fail("dataBase64 is not canonical base64");
  if (buf.length < 100) fail("decoded image too small");
  if (buf.length > limits.maxImageBytes) fail("decoded image too large");

  let dims: { width: number; height: number } | null = null;
  if (mimeType === "image/jpeg") {
    if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) {
      fail("declared jpeg but magic bytes differ");
    }
    dims = jpegDimensions(buf);
  } else {
    const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!magic.every((b, idx) => buf[idx] === b)) {
      fail("declared png but magic bytes differ");
    }
    if (buf.length < 24 || buf.toString("ascii", 12, 16) !== "IHDR") {
      fail("png IHDR missing");
    }
    dims = { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (!dims) fail("could not read image dimensions");
  const { width, height } = dims!;
  if (width < 32 || height < 32) fail("image dimensions too small");
  if (width > limits.maxDimension || height > limits.maxDimension) {
    fail("image dimensions too large");
  }
  if (width * height > limits.maxPixels) fail("image pixel count too large");
  return { mimeType, width, height, bytes: buf.length };
}

export function validateHeadBbox(bbox: HeadBbox): void {
  const fail = (message: string): never => {
    throw new InferenceError("invalid_request", message);
  };
  if (!bbox || typeof bbox !== "object" || Array.isArray(bbox)) {
    fail("headBbox required for canonical crop");
  }
  const { x0, y0, x1, y1 } = bbox;
  if (![x0, y0, x1, y1].every((v) => typeof v === "number" && Number.isFinite(v))) {
    fail("headBbox must be finite numbers");
  }
  const eps = 1e-6;
  if (
    x0 < -eps || y0 < -eps || x0 > 1 + eps || y0 > 1 + eps ||
    x1 < -eps || y1 < -eps || x1 > 1 + eps || y1 > 1 + eps ||
    x1 <= x0 || y1 <= y0
  ) {
    fail("headBbox out of normalized range");
  }
  if (x1 - x0 < 0.03 || y1 - y0 < 0.03) fail("headBbox too small");
  if (x1 - x0 > 1 + eps || y1 - y0 > 1 + eps) fail("headBbox too large");
}

export const DEFAULT_INFERENCE_IMAGE_LIMITS = {
  maxBase64Chars: 2_000_000,
  maxImageBytes: 1_500_000,
  maxPixels: 16_777_216,
  maxDimension: 4096,
} as const;

export interface InferenceInputValidationOptions {
  requiredConsentVersion?: string | null;
  /** false(기본)면 localFeatures를 검증 없이 strip해 null로 돌려준다. */
  allowLocalFeatures?: boolean;
  imageLimits?: {
    maxBase64Chars: number;
    maxImageBytes: number;
    maxPixels: number;
    maxDimension: number;
  };
}

/**
 * 동의 + 입력 검증의 단일 경로. app.ts가 idempotent replay보다 먼저
 * 호출하고, analyze()도 queueing 전에 같은 검증을 수행한다.
 * 실패 시 InferenceError(consent_required | invalid_request)를 던진다.
 * 반환값 localFeatures는 worker에 실제로 전달해도 되는 값이다
 * (allowLocalFeatures가 아니면 항상 null).
 */
export function validateInferenceRequestInput(
  input: {
    consent?: unknown;
    consentVersion?: unknown;
    image?: unknown;
    headBbox?: unknown;
    gender?: unknown;
    localFeatures?: unknown;
  },
  options: InferenceInputValidationOptions = {},
): { localFeatures: Record<string, number | null> | null } {
  // Consent first, before image validation.
  if (input.consent !== true) {
    throw new InferenceError(
      "consent_required",
      "explicit server-inference consent required",
    );
  }
  if (
    options.requiredConsentVersion &&
    input.consentVersion !== options.requiredConsentVersion
  ) {
    throw new InferenceError(
      "consent_required",
      `consentVersion must be ${options.requiredConsentVersion}`,
    );
  }
  const image = (input.image ?? {}) as { dataBase64: unknown; mimeType: unknown };
  validateInferenceImage(image, options.imageLimits ?? DEFAULT_INFERENCE_IMAGE_LIMITS);
  validateHeadBbox(input.headBbox as HeadBbox);
  if (
    input.gender !== undefined &&
    input.gender !== null &&
    input.gender !== "male" &&
    input.gender !== "female"
  ) {
    throw new InferenceError("invalid_request", "gender must be male|female|null");
  }
  if (!options.allowLocalFeatures) {
    // production 기본값: 클라이언트 파생값을 신뢰하지 않는다.
    // 검증 오류로 만들지 않고 조용히 strip한다.
    return { localFeatures: null };
  }
  if (input.localFeatures == null) return { localFeatures: null };
  if (typeof input.localFeatures !== "object" || Array.isArray(input.localFeatures)) {
    throw new InferenceError("invalid_request", "localFeatures must be an object or null");
  }
  const entries = Object.entries(input.localFeatures as Record<string, unknown>);
  if (
    entries.length > 32 ||
    entries.some(
      ([k, v]) =>
        k.length === 0 ||
        k.length > 40 ||
        (v !== null &&
          (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > 1_000_000)),
    )
  ) {
    throw new InferenceError("invalid_request", "localFeatures invalid");
  }
  return {
    localFeatures: input.localFeatures as Record<string, number | null>,
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

interface PendingOp {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Job {
  id: string;
  request: InferenceRequest;
  enqueuedAt: number;
  deadline: number;
  subjectId: string | null;
  state: "queued" | "running";
  dispatchedAt: number | null;
  settled: boolean; // caller promise resolved
  finished: boolean; // internal slot released
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (result: AnalysisResult) => void;
}

/** 동기 snapshot: 마지막으로 확인한 worker health(lastHealth) 기준.
 * config.js 노출용이라 worker를 새로 깨우지 않는다. scoringReady는
 * 검증된 artifact gate를 통과한 worker가 확인된 경우에만 true다. */
export interface InferenceScoringSnapshot {
  approvedVNext?: string;
  scoringReady: boolean;
  modelVersion: string | null;
  artifactSha256: string | null;
}

export interface InferenceService {
  /** Spawn worker (if enabled), wait for hello + warm-up, return health.
   *  Resolves even when the model/artifact is unavailable. */
  start: () => Promise<InferenceHealth>;
  health: () => Promise<InferenceHealth>;
  /** lastHealth 기반 동기 snapshot (probe 없음). */
  scoringSnapshot: () => InferenceScoringSnapshot;
  analyze: (request: InferenceRequest) => Promise<AnalysisResult>;
  /** Re-take the artifact snapshot and restart the worker. Idle only. */
  reload: () => Promise<InferenceHealth>;
  /** 활성화/rollback: artifact 경로를 바꾸고 idle 상태에서 reload한다. */
  setArtifactPath: (path: string | null) => Promise<InferenceHealth>;
  close: () => Promise<void>;
  snapshot: () => ArtifactSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createInferenceService(config: InferenceConfig): InferenceService {
  const cfg = resolveConfig(config);
  let snapshot = takeSnapshot(cfg.artifactPath);
  let closed = false;
  let proc: ChildProcessWithoutNullStreams | null = null;
  let helloHealth: WorkerHealth | null = null;
  let lastHealth: WorkerHealth | null = null;
  let lastWorkerError: string | null = null;
  let stdoutBuffer = "";
  let starting: Promise<WorkerHealth | null> | null = null;
  let helloWaiter: PendingOp | null = null;
  let consecutiveFailures = 0;
  let backoffUntil = 0;
  let restartTimestamps: number[] = [];
  let circuitOpenUntil = 0;
  let blockedReason: string | null = null; // snapshot mismatch: no auto-restart
  const pending = new Map<string, PendingOp>();
  const queue: Job[] = [];
  const running = new Set<Job>();
  const subjectCounts = new Map<string, number>();

  function log(event: Record<string, unknown>): void {
    try {
      cfg.onEvent({ event: "inference", ...event });
    } catch {
      /* logging must never break inference */
    }
  }

  function takeSnapshot(path: string | null): ArtifactSnapshot {
    const takenAt = new Date().toISOString();
    if (!path) return { path: null, sha256: null, headKind: null, modelVersion: null, error: null, takenAt };
    try {
      const bytes = readFileSync(path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      let headKind: string | null = null;
      let modelVersion: string | null = null;
      try {
        const parsed: unknown = JSON.parse(bytes.toString("utf8"));
        if (isRecord(parsed)) {
          const head = isRecord(parsed.head)
            ? parsed.head
            : isRecord(parsed.prototype)
              ? parsed.prototype
              : null;
          headKind = typeof head?.kind === "string" ? head.kind : null;
          const manifest = isRecord(parsed.manifest) ? parsed.manifest : null;
          modelVersion = typeof manifest?.modelVersion === "string" ? manifest.modelVersion : null;
        }
      } catch {
        return { path, sha256, headKind: null, modelVersion: null, error: "artifact_unparseable", takenAt };
      }
      return { path, sha256, headKind, modelVersion, error: null, takenAt };
    } catch {
      return { path, sha256: null, headKind: null, modelVersion: null, error: "artifact_missing", takenAt };
    }
  }

  function modelInfo(health: WorkerHealth | null): AnalysisModelInfo {
    return {
      encoderId: health?.encoderId ?? null,
      encoderRevision: health?.encoderRevision ?? null,
      modelVersion: snapshot.modelVersion,
      modelFile: health?.modelFile ?? basename(cfg.modelPath),
      modelSha256: health?.modelSha256 ?? cfg.expectedModelSha256,
      artifactSha256: health?.artifactSha256 ?? snapshot.sha256,
      headKind: health?.headKind ?? snapshot.headKind,
      preprocessingVersion: PREPROCESSING_VERSION,
      cropVersion: CROP_VERSION,
      deploymentRestriction: health?.deploymentRestriction ?? null,
    };
  }

  function syntheticResult(
    job: { id: string; enqueuedAt: number },
    status: InferenceStatus,
    code: string,
    message: string,
    retryable = false,
  ): AnalysisResult {
    const now = Date.now();
    return {
      requestId: job.id,
      status,
      score: null,
      rawScore: null,
      z: null,
      model: modelInfo(lastHealth),
      embedding: null,
      crop: null,
      warnings: [],
      error: { code, message, retryable },
      timing: { queueMs: now - job.enqueuedAt, inferenceMs: null, totalMs: now - job.enqueuedAt },
    };
  }

  function emptyHealth(reasons: string[]): WorkerHealth {
    return {
      alive: false,
      ready: false,
      encoderReady: false,
      scoringReady: false,
      warmedUp: false,
      warmupMs: null,
      reasons,
      warnings: [],
      encoderId: null,
      encoderRevision: null,
      modelFile: basename(cfg.modelPath),
      modelSha256: cfg.expectedModelSha256,
      artifactSha256: snapshot.sha256,
      headKind: snapshot.headKind,
      embeddingDim: null,
      preprocessingVersion: PREPROCESSING_VERSION,
      cropVersion: CROP_VERSION,
      deploymentRestriction: null,
      allowResearchOnly: cfg.allowResearchOnly,
      requestsServed: 0,
      uptimeMs: 0,
      pid: null,
    };
  }

  function decorateHealth(health: WorkerHealth, stale: boolean): InferenceHealth {
    return {
      ...health,
      enabled: cfg.enabled,
      allowLocalFeatures: cfg.allowLocalFeatures,
      queueDepth: queue.length,
      running: running.size,
      circuitOpen: Date.now() < circuitOpenUntil,
      artifactSnapshotSha256: snapshot.sha256,
      stale,
    };
  }

  // -- worker lifecycle -----------------------------------------------------

  function workerArgs(): string[] {
    const args = [
      cfg.workerPath,
      "--model", cfg.modelPath,
      "--max-image-bytes", String(cfg.maxImageBytes),
      "--max-pixels", String(cfg.maxPixels),
      "--max-dimension", String(cfg.maxDimension),
      "--intra-op-threads", String(cfg.intraOpThreads),
    ];
    if (cfg.vnext?.bank) args.push("--vnext-bank", cfg.vnext.bank);
    if (cfg.vnext?.head) args.push("--vnext-head", cfg.vnext.head);
    if (cfg.vnext?.calibration) args.push("--vnext-calibration", cfg.vnext.calibration);
    if (cfg.vnext?.approvedSha256) args.push("--vnext-approved-sha256", cfg.vnext.approvedSha256);
    if (cfg.manifestPath) args.push("--manifest", cfg.manifestPath);
    if (cfg.artifactPath) args.push("--artifact", cfg.artifactPath);
    if (cfg.expectedModelSha256) args.push("--expected-model-sha256", cfg.expectedModelSha256);
    if (snapshot.sha256) args.push("--expected-artifact-sha256", snapshot.sha256);
    if (cfg.allowResearchOnly) args.push("--allow-research-only");
    if (cfg.allowUnvalidatedArtifact) args.push("--allow-unvalidated-artifact");
    return args;
  }

  function killWorker(reason: string): void {
    const current = proc;
    if (!current) return;
    log({ kind: "worker_kill", reason });
    try {
      current.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    const timer = setTimeout(() => {
      try {
        current.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, cfg.shutdownGraceMs);
    (timer as { unref?: () => void }).unref?.();
  }

  function onWorkerExit(code: number | null, signal: string | null): void {
    const wasHello = helloHealth !== null;
    proc = null;
    helloHealth = null;
    stdoutBuffer = "";
    lastWorkerError = `worker_exited:${signal ?? code ?? "unknown"}`;
    log({ kind: "worker_exit", code, signal, wasHello });
    if (helloWaiter) {
      helloWaiter.reject(new Error(lastWorkerError));
      helloWaiter = null;
    }
    for (const [, op] of pending) op.reject(new Error(lastWorkerError));
    pending.clear();
    for (const job of [...running]) {
      settleJob(
        job,
        syntheticResult(job, "inference_unavailable", "inference_unavailable",
          "inference worker exited during analysis", true),
      );
      finishJob(job);
    }
    if (closed || !cfg.enabled || blockedReason) return;
    // Restart bookkeeping: backoff + circuit breaker. Restart is lazy
    // (next start/analyze) so an idle service does not crash-loop.
    consecutiveFailures += 1;
    const now = Date.now();
    restartTimestamps = restartTimestamps.filter((t) => now - t < 60_000);
    restartTimestamps.push(now);
    if (restartTimestamps.length > cfg.maxRestartsPerMinute) {
      circuitOpenUntil = now + 30_000;
      log({ kind: "circuit_open", restartsLastMinute: restartTimestamps.length });
    }
    backoffUntil = now + Math.min(5_000, 250 * 2 ** Math.min(consecutiveFailures - 1, 5));
    pump();
  }

  function onStdout(chunk: string): void {
    stdoutBuffer += chunk;
    if (stdoutBuffer.length > 1_000_000) {
      // Protocol desync: results are small; a huge line means corruption.
      blockedReason = null;
      killWorker("stdout_line_too_large");
      return;
    }
    let newline = stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line) handleWorkerLine(line);
      newline = stdoutBuffer.indexOf("\n");
    }
  }

  function handleWorkerLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      log({ kind: "worker_protocol_error", reason: "non_json_stdout" });
      killWorker("non_json_stdout");
      return;
    }
    if (!isRecord(message)) {
      killWorker("non_object_stdout");
      return;
    }
    if (message.type === "hello") {
      if (message.protocolVersion !== INFERENCE_PROTOCOL_VERSION || !isRecord(message.health)) {
        blockedReason = "protocol_version_mismatch";
        killWorker("protocol_version_mismatch");
        helloWaiter?.reject(new Error(blockedReason));
        helloWaiter = null;
        return;
      }
      const health = message.health as unknown as WorkerHealth;
      // Snapshot pinning handshake.
      if (snapshot.sha256 && health.artifactSha256 !== snapshot.sha256) {
        blockedReason = "artifact_snapshot_mismatch";
        log({ kind: "snapshot_mismatch", what: "artifact" });
        killWorker("artifact_snapshot_mismatch");
        helloWaiter?.reject(new Error(blockedReason));
        helloWaiter = null;
        return;
      }
      if (cfg.expectedModelSha256 && health.modelSha256 !== cfg.expectedModelSha256) {
        blockedReason = "model_snapshot_mismatch";
        log({ kind: "snapshot_mismatch", what: "model" });
        killWorker("model_snapshot_mismatch");
        helloWaiter?.reject(new Error(blockedReason));
        helloWaiter = null;
        return;
      }
      helloHealth = health;
      lastHealth = health;
      consecutiveFailures = 0;
      log({
        kind: "worker_hello",
        ready: health.ready,
        encoderReady: health.encoderReady,
        reasons: health.reasons,
        warmupMs: health.warmupMs,
      });
      helloWaiter?.resolve(health);
      helloWaiter = null;
      return;
    }
    const id = typeof message.id === "string" ? message.id : null;
    if (!id || !pending.has(id)) {
      log({ kind: "worker_protocol_error", reason: "unknown_response_id" });
      return;
    }
    const op = pending.get(id)!;
    pending.delete(id);
    if (message.ok === true) op.resolve(message.result);
    else {
      const error = isRecord(message.error) ? message.error : {};
      op.reject(
        new InferenceError(
          typeof error.code === "string" ? error.code : "inference_failed",
          typeof error.message === "string" ? error.message : "worker error",
        ),
      );
    }
  }

  async function ensureWorker(): Promise<WorkerHealth | null> {
    if (!cfg.enabled || closed) return null;
    if (proc && helloHealth) return helloHealth;
    if (starting) return starting;
    if (blockedReason) return null;
    const now = Date.now();
    if (now < circuitOpenUntil) return null;
    if (now < backoffUntil) {
      await new Promise((r) => setTimeout(r, backoffUntil - now));
      if (closed || blockedReason || Date.now() < circuitOpenUntil) return null;
      if (proc && helloHealth) return helloHealth;
      if (starting) return starting;
    }
    starting = (async (): Promise<WorkerHealth | null> => {
      try {
        const child = spawn(cfg.pythonPath, workerArgs(), {
          stdio: ["pipe", "pipe", "pipe"],
          // Minimal env: secrets from the server process do not leak into
          // the worker.
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            LANG: process.env.LANG ?? "C.UTF-8",
            LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
            TMPDIR: process.env.TMPDIR ?? "/tmp",
            PYTHONUNBUFFERED: "1",
            PYTHONDONTWRITEBYTECODE: "1",
          },
        }) as ChildProcessWithoutNullStreams;
        proc = child;
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", onStdout);
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          for (const line of chunk.split("\n")) {
            if (line.trim()) log({ kind: "worker_stderr", line: line.slice(0, 500) });
          }
        });
        child.on("error", (error) => {
          lastWorkerError = `worker_spawn_failed:${(error as NodeJS.ErrnoException).code ?? error.name}`;
          log({ kind: "worker_spawn_failed", error: lastWorkerError });
          if (proc === child) onWorkerExit(null, null);
        });
        child.on("exit", (code, signal) => {
          if (proc === child) onWorkerExit(code, signal);
        });
        const hello = new Promise<WorkerHealth>((resolve, reject) => {
          helloWaiter = {
            resolve: (v) => resolve(v as WorkerHealth),
            reject,
          };
        });
        const timeout = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("worker_startup_timeout")), cfg.startupTimeoutMs);
        });
        return await Promise.race([hello, timeout]);
      } catch (error) {
        lastWorkerError = error instanceof Error ? error.message : "worker_start_failed";
        log({ kind: "worker_start_failed", error: lastWorkerError });
        if (proc && !helloHealth) killWorker("startup_failed");
        return null;
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  function sendOp(op: string, payload: Record<string, unknown>): Promise<unknown> {
    const current = proc;
    if (!current || !helloHealth) {
      return Promise.reject(new InferenceError("inference_unavailable", "worker not running"));
    }
    const id = typeof payload.id === "string" ? payload.id : randomUUID();
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      const line = JSON.stringify({ ...payload, id, op }) + "\n";
      current.stdin.write(line, (error) => {
        if (error && pending.has(id)) {
          pending.delete(id);
          reject(new InferenceError("inference_unavailable", "worker stdin write failed"));
        }
      });
    });
  }

  // -- job queue --------------------------------------------------------------

  function settleJob(job: Job, result: AnalysisResult): void {
    if (job.settled) return;
    job.settled = true;
    job.resolve(result);
  }

  function finishJob(job: Job): void {
    if (job.finished) return;
    job.finished = true;
    if (job.timer) clearTimeout(job.timer);
    running.delete(job);
    const queuedAt = queue.indexOf(job);
    if (queuedAt >= 0) queue.splice(queuedAt, 1);
    if (job.subjectId) {
      const remaining = (subjectCounts.get(job.subjectId) ?? 1) - 1;
      if (remaining <= 0) subjectCounts.delete(job.subjectId);
      else subjectCounts.set(job.subjectId, remaining);
    }
    pump();
  }

  function pump(): void {
    while (!closed && running.size < cfg.maxConcurrency && queue.length > 0) {
      const job = queue.shift()!;
      if (job.finished) continue;
      if (Date.now() >= job.deadline) {
        settleJob(job, syntheticResult(job, "timeout", "timeout",
          "inference deadline exceeded while queued", true));
        finishJob(job);
        continue;
      }
      job.state = "running";
      running.add(job);
      void runJob(job);
    }
  }

  function validateWorkerResult(job: Job, raw: unknown): AnalysisResult {
    const bad = (message: string): never => {
      throw new InferenceError("inference_failed", `invalid worker result: ${message}`);
    };
    if (!isRecord(raw)) bad("not an object");
    const result = raw as unknown as AnalysisResult;
    const statuses: InferenceStatus[] = [
      "ok", "model_unavailable", "consent_required", "invalid_request",
      "queue_full", "rate_limited", "timeout", "inference_failed",
      "inference_unavailable",
    ];
    if (!statuses.includes(result.status)) bad("unknown status");
    if (result.requestId !== job.id) bad("requestId mismatch");
    if (result.status === "ok") {
      if (result.score === null) {
        if (!result.vnext || !result.vnext.headChecksum || !lastHealth?.vnextReady || !lastHealth?.vnextHead) bad("missing prediction");
      } else if (!lastHealth?.scoringReady || !Number.isFinite(result.score)
          || result.score < 0 || result.score > 100) bad("score out of range");
      if (result.vnext && (!lastHealth?.vnextReady ||
          result.vnext.headChecksum !== lastHealth.vnextHead ||
          result.vnext.approved !== lastHealth.vnextApproved ||
          Object.values(result.vnext.scores).some(v => v !== null &&
            (!Number.isFinite(v) || v < 0 || v > 100)))) bad("invalid VNext prediction");
      if (!isRecord(result.embedding) || typeof result.embedding.dim !== "number"
          || result.embedding.dim <= 0) bad("embedding info missing");
      if (snapshot.sha256 && result.model?.artifactSha256 !== snapshot.sha256) {
        bad("artifact snapshot mismatch in result");
      }
    } else if (result.score !== null) {
      bad("non-ok status must carry score:null");
    }
    result.timing = {
      queueMs: (job.dispatchedAt ?? Date.now()) - job.enqueuedAt,
      inferenceMs: result.timing?.inferenceMs ?? null,
      totalMs: Date.now() - job.enqueuedAt,
    };
    return result;
  }

  async function runJob(job: Job): Promise<void> {
    try {
      const health = await ensureWorker();
      if (job.finished) return;
      if (!health) {
        const reason = blockedReason
          ?? (Date.now() < circuitOpenUntil ? "worker_circuit_open" : lastWorkerError)
          ?? "worker_unavailable";
        settleJob(job, syntheticResult(job, "inference_unavailable",
          "inference_unavailable", reason, true));
        return;
      }
      lastHealth = health;
      if (!health.scoringReady && !(health.vnextReady && health.vnextHead)) {
        // Do not send the photo to a worker that cannot score it.
        settleJob(job, syntheticResult(job, "model_unavailable", "model_unavailable",
          health.reasons.join("; ") || "scoring model unavailable"));
        return;
      }
      if (Date.now() >= job.deadline) {
        settleJob(job, syntheticResult(job, "timeout", "timeout",
          "inference deadline exceeded before dispatch", true));
        return;
      }
      job.dispatchedAt = Date.now();
      const raw = await sendOp("analyze", {
        id: job.id,
        consent: true,
        image: job.request.image,
        headBbox: job.request.headBbox,
        gender: job.request.gender ?? null,
        localFeatures: job.request.localFeatures ?? null,
      });
      const result = validateWorkerResult(job, raw);
      log({ kind: "analyze", requestId: job.id, status: result.status,
            totalMs: result.timing.totalMs });
      settleJob(job, result);
    } catch (error) {
      if (job.finished) return;
      const code = error instanceof InferenceError ? error.code : "inference_failed";
      if (code === "invalid_request" || code === "consent_required") {
        settleJob(job, syntheticResult(job, code, code,
          error instanceof Error ? error.message : code));
      } else if (code === "model_unavailable") {
        settleJob(job, syntheticResult(job, "model_unavailable", code,
          error instanceof Error ? error.message : code));
      } else {
        // Protocol/desync or worker failure: restart the worker so the
        // next request starts from a known state.
        if (code === "inference_failed") killWorker("analyze_failed");
        settleJob(job, syntheticResult(job, "inference_unavailable",
          "inference_unavailable",
          error instanceof Error ? error.message : "inference unavailable", true));
      }
    } finally {
      finishJob(job);
    }
  }

  // -- public API ---------------------------------------------------------------

  async function start(): Promise<InferenceHealth> {
    if (closed) throw new InferenceError("inference_unavailable", "service closed");
    if (!cfg.enabled) {
      return decorateHealth(emptyHealth(["inference_disabled"]), false);
    }
    // Manual start is the operator's reset for circuit/blocked state,
    // except a snapshot mismatch which needs reload() to adopt new files.
    if (blockedReason !== "artifact_snapshot_mismatch"
        && blockedReason !== "model_snapshot_mismatch") {
      blockedReason = null;
    }
    circuitOpenUntil = 0;
    restartTimestamps = [];
    const health = await ensureWorker();
    if (health) return decorateHealth(health, false);
    return decorateHealth(
      lastHealth ?? emptyHealth([blockedReason ?? lastWorkerError ?? "worker_unavailable"]),
      lastHealth !== null,
    );
  }

  async function health(): Promise<InferenceHealth> {
    if (!cfg.enabled) return decorateHealth(emptyHealth(["inference_disabled"]), false);
    if (proc && helloHealth) {
      try {
        const raw = await Promise.race([
          sendOp("health", {}),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("health_timeout")), cfg.healthTimeoutMs)),
        ]);
        if (isRecord(raw)) {
          lastHealth = raw as unknown as WorkerHealth;
          helloHealth = lastHealth;
          return decorateHealth(lastHealth, false);
        }
      } catch {
        /* fall through to last known health (worker may be busy) */
      }
      return decorateHealth(lastHealth ?? helloHealth, true);
    }
    return decorateHealth(
      emptyHealth([blockedReason ?? lastWorkerError ?? "worker_not_started"]),
      false,
    );
  }

  function analyze(request: InferenceRequest): Promise<AnalysisResult> {
    const enqueuedAt = Date.now();
    const id =
      request.requestId && /^[A-Za-z0-9-]{8,64}$/.test(request.requestId)
        ? request.requestId
        : randomUUID();
    const stub = { id, enqueuedAt };
    if (closed) {
      return Promise.resolve(syntheticResult(stub, "inference_unavailable",
        "inference_unavailable", "service closed", true));
    }
    if (!cfg.enabled) {
      return Promise.resolve(syntheticResult(stub, "model_unavailable",
        "model_unavailable", "inference_disabled"));
    }
    // Consent + input validation before queueing (app.ts runs the same
    // helper before idempotent replay). localFeatures is stripped here
    // unless explicitly allowed, so it never reaches the worker.
    let effectiveRequest: InferenceRequest;
    try {
      const validated = validateInferenceRequestInput(request, {
        requiredConsentVersion: cfg.requiredConsentVersion,
        allowLocalFeatures: cfg.allowLocalFeatures,
        imageLimits: cfg,
      });
      effectiveRequest = { ...request, localFeatures: validated.localFeatures };
    } catch (error) {
      const code =
        error instanceof InferenceError && error.code === "consent_required"
          ? "consent_required"
          : "invalid_request";
      return Promise.resolve(syntheticResult(stub, code, code,
        error instanceof Error ? error.message : "invalid request"));
    }
    const subjectId = request.subjectId ?? null;
    if (subjectId && (subjectCounts.get(subjectId) ?? 0) >= cfg.maxPerSubject) {
      return Promise.resolve(syntheticResult(stub, "rate_limited", "rate_limited",
        "too many concurrent inference requests for this subject", true));
    }
    if (queue.length >= cfg.maxQueue && running.size >= cfg.maxConcurrency) {
      return Promise.resolve(syntheticResult(stub, "queue_full", "queue_full",
        "inference queue is full", true));
    }
    const timeoutMs = Math.min(60_000, Math.max(100,
      Number.isFinite(request.timeoutMs) ? request.timeoutMs! : cfg.requestTimeoutMs));
    return new Promise<AnalysisResult>((resolve) => {
      const job: Job = {
        id,
        request: effectiveRequest,
        enqueuedAt,
        deadline: enqueuedAt + timeoutMs,
        subjectId,
        state: "queued",
        dispatchedAt: null,
        settled: false,
        finished: false,
        timer: null,
        resolve,
      };
      job.timer = setTimeout(() => {
        if (job.finished) return;
        settleJob(job, syntheticResult(job, "timeout", "timeout",
          "inference deadline exceeded", true));
        if (job.state === "queued") {
          finishJob(job);
        } else {
          // In-flight work cannot be cancelled inside ONNX. The slot stays
          // occupied until the worker answers; if it does not answer within
          // the stuck grace, kill and restart it.
          setTimeout(() => {
            if (!job.finished) killWorker("stuck_after_timeout");
          }, cfg.stuckGraceMs);
        }
      }, timeoutMs);
      if (subjectId) subjectCounts.set(subjectId, (subjectCounts.get(subjectId) ?? 0) + 1);
      queue.push(job);
      pump();
    });
  }

  async function reload(): Promise<InferenceHealth> {
    if (queue.length > 0 || running.size > 0) {
      throw new InferenceError("reload_busy",
        "reload requires an idle service (queue and running must be empty)");
    }
    blockedReason = null;
    circuitOpenUntil = 0;
    restartTimestamps = [];
    consecutiveFailures = 0;
    backoffUntil = 0;
    snapshot = takeSnapshot(cfg.artifactPath);
    if (proc) {
      const old = proc;
      killWorker("reload");
      await Promise.race([
        new Promise<void>((r) => old.once("exit", () => r())),
        new Promise<void>((r) => setTimeout(r, cfg.shutdownGraceMs + 1_000)),
      ]);
      if (proc === old) proc = null;
      helloHealth = null;
    }
    log({ kind: "reload", artifactSnapshotSha256: snapshot.sha256 });
    return start();
  }

  async function setArtifactPath(path: string | null): Promise<InferenceHealth> {
    if (queue.length > 0 || running.size > 0) {
      throw new InferenceError("reload_busy",
        "artifact activation requires an idle service");
    }
    cfg.artifactPath = path;
    return reload();
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    for (const job of [...queue]) {
      settleJob(job, syntheticResult(job, "inference_unavailable",
        "inference_unavailable", "service closing", true));
      finishJob(job);
    }
    if (proc && helloHealth) {
      try {
        await Promise.race([
          sendOp("shutdown", {}),
          new Promise((r) => setTimeout(r, cfg.shutdownGraceMs)),
        ]);
      } catch {
        /* worker may already be gone */
      }
    }
    const closing = proc;
    killWorker("close");
    if (closing) {
      await Promise.race([
        new Promise<void>((r) => closing.once("exit", () => r())),
        new Promise<void>((r) => setTimeout(r, cfg.shutdownGraceMs + 1_000)),
      ]);
    }
    for (const job of [...running]) {
      settleJob(job, syntheticResult(job, "inference_unavailable",
        "inference_unavailable", "service closing", true));
      finishJob(job);
    }
  }

  function scoringSnapshot(): InferenceScoringSnapshot {
    return {
      approvedVNext: cfg.enabled && !closed && !blockedReason && lastHealth?.vnextApproved
        ? cfg.vnext?.approvedSha256 : undefined,
      scoringReady:
        cfg.enabled &&
        !closed &&
        blockedReason === null &&
        lastHealth?.scoringReady === true,
      modelVersion: snapshot.modelVersion,
      artifactSha256: lastHealth?.artifactSha256 ?? snapshot.sha256,
    };
  }

  return {
    start,
    health,
    scoringSnapshot,
    analyze,
    reload,
    setArtifactPath,
    close,
    snapshot: () => ({ ...snapshot }),
  };
}
