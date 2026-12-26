// production 보완 공용 로직 (순수 함수, 런타임 의존 없음).
//
// 담는 것:
//   1. analytics 이벤트 sanitize — allowlist 방식. PII(사진·토큰·이메일·
//      전화·사용자 id·자유 텍스트·랜드마크·embedding)는 어떤 경로로도
//      통과하지 않는다. 허용 키도 enum/범위 검증 후에만 남긴다.
//   2. guest(미가입) 제한 — 첫 분석 전 가입 강제를 없애는 로컬 체험
//      경로의 정책. 로컬 분석·공유 카드만 허용하고, 서버 비용/기록이
//      드는 Vision·저장·기록 조회·개인화는 가입 후로 미룬다.
//   3. share card spec — 9:16(스토리)·1:1(피드) 규격과 입력 검증.
//      실제 canvas 렌더링은 client/src/shareCard.ts가 이 spec을 쓴다.
//   4. encoder manifest 타입 + 모델 artifact 활성화 전 검증 —
//      learnedEngine.verifyArtifact(checksum) 위에 구조·호환성·상태
//      게이트를 얹는다. 검증 실패 artifact는 활성화하지 않는다
//      (legacy fallback 유지).
//
// 클라이언트/서버 양쪽에서 import해도 안전하다 (DOM·Node API 없음).

import {
  ENCODER_DIM,
  ENCODER_ID,
  FEATURE_SCHEMA_VERSION,
  LOCAL_FEATURE_DIM,
  PREPROCESSING_VERSION,
  verifyArtifact,
  type ModelArtifact,
} from "./learnedEngine";

/* ================================================================
 * 1. Analytics sanitize
 * ================================================================ */

export const ANALYTICS_EVENTS = [
  "app_open",
  "analysis_started",
  "analysis_completed",
  "analysis_failed",
  "guest_analysis_completed",
  "signup_prompt_shown",
  "vision_started",
  "vision_completed",
  "vision_failed",
  "check_saved",
  "share_card_created",
  "share_completed",
  "share_downloaded",
  "share_cancelled",
  "self_estimate_submitted", "content_analysis_requested",
  "style_recommendation_opened", "potential_unlock_opened",
  "camera_analysis_opened", "perspective_simulation_viewed",
  "share_card_generated", "share_action_requested",
  "challenge_created", "challenge_opened", "challenge_completed",
  "wrapped_viewed",
] as const;
export type AnalyticsEventName = (typeof ANALYTICS_EVENTS)[number];

export type ScoreBand = "0-39" | "40-59" | "60-74" | "75-89" | "90-100";

/** 원점수는 남기지 않고 구간만 남긴다 (개인 식별·민감도 완화). */
export function scoreBandFor(score: number): ScoreBand | null {
  if (!Number.isFinite(score) || score < 0 || score > 100) return null;
  if (score < 40) return "0-39";
  if (score < 60) return "40-59";
  if (score < 75) return "60-74";
  if (score < 90) return "75-89";
  return "90-100";
}

export interface SanitizedAnalyticsEvent {
  event: AnalyticsEventName;
  /** 분 단위로 절삭한 epoch ms (초 단위 행동 추적 방지). 없으면 null. */
  occurredAtMinute: number | null;
  props: {
    scoreBand?: ScoreBand;
    /** 0~120000ms로 clamp 후 100ms 단위 절삭 */
    durationMs?: number;
    platform?: "ios" | "android" | "desktop" | "unknown";
    source?: "camera" | "photo-library" | "native-capture";
    shareFormat?: ShareCardFormat;
    guest?: boolean;
    visionUsed?: boolean;
    photoIncluded?: boolean;
    /** 대문자 코드만 (자유 텍스트 오류 메시지 금지) */
    errorCode?: string;
    /** semver 형태만 */
    appVersion?: string;
  };
}

const PLATFORMS = new Set(["ios", "android", "desktop", "unknown"]);
const SOURCES = new Set(["camera", "photo-library", "native-capture"]);
const SHARE_FORMATS = new Set(["story-9x16", "square-1x1"]);
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,39}$/;
const APP_VERSION_RE = /^\d+\.\d+\.\d+(?:-[a-z0-9.]+)?$/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 임의 입력을 analytics로 보내도 되는 형태로 정제한다.
 * - 이벤트명이 allowlist에 없으면 null (버린다).
 * - props는 허용 키만, 각 값은 타입·enum·범위 검증을 통과한 것만 남긴다.
 * - 중첩 객체·배열·자유 텍스트는 전부 버린다. 따라서 email/phone/
 *   userId/photoUrl/landmarks/embedding 같은 키는 이름이 무엇이든
 *   통과할 수 없다 (denylist가 아니라 allowlist인 이유).
 */
export function sanitizeAnalyticsEvent(
  input: unknown,
): SanitizedAnalyticsEvent | null {
  if (!isRecord(input)) return null;
  const event = input.event;
  if (
    typeof event !== "string" ||
    !(ANALYTICS_EVENTS as readonly string[]).includes(event)
  ) {
    return null;
  }

  let occurredAtMinute: number | null = null;
  const ts = input.occurredAt ?? input.timestamp;
  if (typeof ts === "number" && Number.isFinite(ts)) {
    // 2020-01-01 ~ 2100-01-01 밖의 값은 신뢰하지 않는다.
    if (ts >= 1_577_836_800_000 && ts < 4_102_444_800_000) {
      occurredAtMinute = Math.floor(ts / 60_000) * 60_000;
    }
  }

  const raw = isRecord(input.props) ? input.props : {};
  const props: SanitizedAnalyticsEvent["props"] = {};

  // score 원값이 들어와도 구간으로만 변환해 남긴다.
  const band =
    typeof raw.scoreBand === "string" &&
    ["0-39", "40-59", "60-74", "75-89", "90-100"].includes(raw.scoreBand)
      ? (raw.scoreBand as ScoreBand)
      : typeof raw.score === "number"
        ? scoreBandFor(raw.score)
        : null;
  if (band) props.scoreBand = band;

  if (typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)) {
    const clamped = Math.min(120_000, Math.max(0, raw.durationMs));
    props.durationMs = Math.floor(clamped / 100) * 100;
  }
  if (typeof raw.platform === "string" && PLATFORMS.has(raw.platform)) {
    props.platform = raw.platform as SanitizedAnalyticsEvent["props"]["platform"];
  }
  if (typeof raw.source === "string" && SOURCES.has(raw.source)) {
    props.source = raw.source as SanitizedAnalyticsEvent["props"]["source"];
  }
  if (typeof raw.shareFormat === "string" && SHARE_FORMATS.has(raw.shareFormat)) {
    props.shareFormat = raw.shareFormat as ShareCardFormat;
  }
  if (typeof raw.guest === "boolean") props.guest = raw.guest;
  if (typeof raw.visionUsed === "boolean") props.visionUsed = raw.visionUsed;
  if (typeof raw.photoIncluded === "boolean") {
    props.photoIncluded = raw.photoIncluded;
  }
  if (typeof raw.errorCode === "string" && ERROR_CODE_RE.test(raw.errorCode)) {
    props.errorCode = raw.errorCode;
  }
  if (
    typeof raw.appVersion === "string" &&
    raw.appVersion.length <= 32 &&
    APP_VERSION_RE.test(raw.appVersion)
  ) {
    props.appVersion = raw.appVersion;
  }

  return { event: event as AnalyticsEventName, occurredAtMinute, props };
}

/* ================================================================
 * 2. Guest 제한
 * ================================================================ */

export type GuestAction =
  | "local_analysis"
  | "vision_analysis"
  | "save_record"
  | "view_history"
  | "share_card"
  | "personalization";

export interface GuestLimits {
  /** 하루 로컬 분석 체험 횟수 (재촬영 필요 판정은 세지 않는다) */
  maxLocalAnalysesPerDay: number;
}

export const DEFAULT_GUEST_LIMITS: GuestLimits = {
  maxLocalAnalysesPerDay: 3,
};

/** 기기 localStorage에 두는 게스트 사용량 키 (서버 전송 없음). */
export const GUEST_USAGE_STORAGE_KEY = "oemo-guest-usage";

export interface GuestUsageState {
  /** YYYY-MM-DD (기기 로컬 날짜) */
  dateKey: string;
  localAnalyses: number;
}

export function emptyGuestUsage(dateKey: string): GuestUsageState {
  return { dateKey, localAnalyses: 0 };
}

/** localStorage 등 신뢰할 수 없는 입력을 안전한 상태로 정규화한다. */
export function parseGuestUsageState(
  raw: unknown,
  todayKey: string,
): GuestUsageState {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return emptyGuestUsage(todayKey);
    }
  }
  if (!isRecord(value)) return emptyGuestUsage(todayKey);
  const dateKey =
    typeof value.dateKey === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.dateKey)
      ? value.dateKey
      : todayKey;
  const n = value.localAnalyses;
  const localAnalyses =
    typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 10_000
      ? n
      : 0;
  // 날짜가 바뀌었으면 어제 횟수는 버린다.
  return dateKey === todayKey
    ? { dateKey, localAnalyses }
    : emptyGuestUsage(todayKey);
}

/** 로컬 분석 1회 성공을 기록한 새 상태 (날짜 변경 시 리셋). */
export function recordGuestAnalysis(
  state: GuestUsageState,
  todayKey: string,
): GuestUsageState {
  const base = state.dateKey === todayKey ? state : emptyGuestUsage(todayKey);
  return { dateKey: todayKey, localAnalyses: base.localAnalyses + 1 };
}

export interface GuestAccess {
  allowed: boolean;
  /** 거부 사유. 허용이면 null. */
  reason: "daily_limit" | "signup_required" | null;
  /** 오늘 남은 로컬 분석 횟수 (local_analysis 기준) */
  remainingToday: number;
  requiresSignup: boolean;
}

/**
 * 게스트 정책 판정.
 * - local_analysis: 하루 상한까지 허용 (첫 분석 전 가입 강제 없음)
 * - share_card: 허용 (바이럴 경로, 서버 비용 없음)
 * - vision/save/history/personalization: 가입 필요
 *   (서버 비용·기록 영속·개인 데이터가 걸려 있어 게스트에게 열지 않는다)
 */
export function evaluateGuestAccess(
  state: GuestUsageState,
  action: GuestAction,
  todayKey: string,
  limits: GuestLimits = DEFAULT_GUEST_LIMITS,
): GuestAccess {
  const used = state.dateKey === todayKey ? state.localAnalyses : 0;
  const max = Math.max(0, Math.floor(limits.maxLocalAnalysesPerDay));
  const remainingToday = Math.max(0, max - used);
  if (action === "local_analysis") {
    return remainingToday > 0
      ? { allowed: true, reason: null, remainingToday, requiresSignup: false }
      : {
          allowed: false,
          reason: "daily_limit",
          remainingToday: 0,
          requiresSignup: true,
        };
  }
  if (action === "share_card") {
    return { allowed: true, reason: null, remainingToday, requiresSignup: false };
  }
  return {
    allowed: false,
    reason: "signup_required",
    remainingToday,
    requiresSignup: true,
  };
}

/**
 * 현재 세션이 게스트인지 판정한다.
 * - runtime config가 없으면 플랫폼 내장 환경(호스트가 인증 담당)이므로
 *   게스트가 아니다.
 * - staging/dev 모드는 토큰/로컬 전용이라 게스트 경로를 타지 않는다.
 * - jwt 모드에서 access token이 없을 때만 게스트다.
 */
export function isGuestSession(
  config: { authMode?: string; staging?: boolean } | null | undefined,
  hasAccessToken: boolean,
): boolean {
  if (!config) return false;
  if (config.staging) return false;
  if (config.authMode !== "jwt") return false;
  return !hasAccessToken;
}

/* ================================================================
 * 3. Share card spec
 * ================================================================ */

export type ShareCardFormat = "story-9x16" | "square-1x1";

export interface ShareCardSpec {
  format: ShareCardFormat;
  width: number;
  height: number;
  /** 가장자리 안전 여백(px). 스토리 UI(상단 프로필/하단 입력창) 침범 방지. */
  safeMargin: { top: number; bottom: number; side: number };
  /** 사진 영역 비율 (캔버스 대비, 사진 포함 시) */
  photoArea: { x: number; y: number; width: number; height: number };
  /** 텍스트 블록 시작 y 비율 (사진 있을 때/없을 때) */
  textStartY: { withPhoto: number; withoutPhoto: number };
  mimeType: "image/png";
  fileName: string;
}

export const SHARE_CARD_SPECS: Record<ShareCardFormat, ShareCardSpec> = {
  "story-9x16": {
    format: "story-9x16",
    width: 1080,
    height: 1920,
    safeMargin: { top: 220, bottom: 260, side: 72 },
    photoArea: { x: 0.083, y: 0.125, width: 0.834, height: 0.36 },
    textStartY: { withPhoto: 0.545, withoutPhoto: 0.3 },
    mimeType: "image/png",
    fileName: "oemo-check-story.png",
  },
  "square-1x1": {
    format: "square-1x1",
    width: 1080,
    height: 1080,
    safeMargin: { top: 72, bottom: 72, side: 72 },
    photoArea: { x: 0.083, y: 0.067, width: 0.834, height: 0.42 },
    textStartY: { withPhoto: 0.55, withoutPhoto: 0.24 },
    mimeType: "image/png",
    fileName: "oemo-check-square.png",
  },
};

export function resolveShareCardSpec(
  format: string | null | undefined,
): ShareCardSpec {
  return format === "square-1x1"
    ? SHARE_CARD_SPECS["square-1x1"]
    : SHARE_CARD_SPECS["story-9x16"];
}

export interface ShareCardInput {
  score: number;
  verdict: string;
  summary?: string | null;
  forecastHeadline?: string | null;
  /** 얼굴 사진 포함은 사용자가 명시적으로 고른 경우에만 true */
  includePhoto: boolean;
}

export const SHARE_CARD_TEXT_LIMITS = {
  verdict: 60,
  summary: 90,
  forecastHeadline: 90,
} as const;

/** 공유 카드 입력을 spec에 맞게 검증·절삭한다. 점수가 무효면 null. */
export function normalizeShareCardInput(
  input: ShareCardInput,
): ShareCardInput | null {
  if (!Number.isFinite(input.score) || input.score < 0 || input.score > 100) {
    return null;
  }
  const clip = (s: string | null | undefined, max: number): string | null => {
    if (typeof s !== "string") return null;
    const t = s.replace(/\s+/g, " ").trim();
    return t ? t.slice(0, max) : null;
  };
  return {
    score: Math.round(input.score),
    verdict: clip(input.verdict, SHARE_CARD_TEXT_LIMITS.verdict) ?? "",
    summary: clip(input.summary, SHARE_CARD_TEXT_LIMITS.summary),
    forecastHeadline: clip(
      input.forecastHeadline,
      SHARE_CARD_TEXT_LIMITS.forecastHeadline,
    ),
    includePhoto: input.includePhoto === true,
  };
}

/* ================================================================
 * 4. Encoder manifest + artifact 검증
 * ================================================================ */

export type EncoderRuntime = "onnx" | "tfjs" | "mediapipe" | "server" | "other";

/**
 * 얼굴 embedding encoder 자산의 manifest.
 * 모델 artifact(manifest.encoderId 등)와 짝을 이루며, 자산 교체 시
 * revision/checksum이 바뀌어야 한다. 원본 사진·개인 데이터는 담지 않는다.
 */
export interface EncoderManifest {
  encoderId: string;
  /** 자산 리비전 (예: 가중치 버전/커밋 해시) */
  revision: string;
  /** 자산 파일 sha256 hex (64자) */
  checksumSha256: string;
  /** embedding 차원 (learnedEngine.ENCODER_DIM과 일치해야 활성화 가능) */
  embeddingDim: number;
  /** 입력 이미지 한 변 px (정사각 전제) */
  inputSize: number;
  dtype: "float32" | "float16" | "int8";
  preprocessingVersion: string;
  featureSchemaVersion: string;
  runtime: EncoderRuntime;
  /** 자산 출처. 있으면 https만 허용한다. */
  sourceUrl?: string;
  license?: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: string[];
  warnings: string[];
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function validateEncoderManifest(
  manifest: unknown,
  expected: { encoderId?: string; embeddingDim?: number } = {},
): ValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(manifest)) {
    return { ok: false, issues: ["manifest가 객체가 아닙니다"], warnings };
  }
  const m = manifest as Partial<EncoderManifest>;
  if (typeof m.encoderId !== "string" || !m.encoderId.trim()) {
    issues.push("encoderId가 없습니다");
  } else if (expected.encoderId && m.encoderId !== expected.encoderId) {
    issues.push(
      `encoderId 불일치: ${m.encoderId} != ${expected.encoderId}`,
    );
  }
  if (typeof m.revision !== "string" || !m.revision.trim()) {
    issues.push("revision이 없습니다");
  }
  if (
    typeof m.checksumSha256 !== "string" ||
    !SHA256_HEX_RE.test(m.checksumSha256)
  ) {
    issues.push("checksumSha256은 64자 소문자 hex여야 합니다");
  }
  if (
    typeof m.embeddingDim !== "number" ||
    !Number.isInteger(m.embeddingDim) ||
    m.embeddingDim <= 0
  ) {
    issues.push("embeddingDim이 양의 정수가 아닙니다");
  } else if (
    expected.embeddingDim !== undefined &&
    m.embeddingDim !== expected.embeddingDim
  ) {
    issues.push(
      `embeddingDim 불일치: ${m.embeddingDim} != ${expected.embeddingDim}`,
    );
  }
  if (
    typeof m.inputSize !== "number" ||
    !Number.isInteger(m.inputSize) ||
    m.inputSize < 32 ||
    m.inputSize > 1024
  ) {
    issues.push("inputSize는 32~1024 정수여야 합니다");
  }
  if (!["float32", "float16", "int8"].includes(m.dtype ?? "")) {
    issues.push("dtype이 허용값이 아닙니다");
  }
  if (typeof m.preprocessingVersion !== "string" || !m.preprocessingVersion) {
    issues.push("preprocessingVersion이 없습니다");
  }
  if (typeof m.featureSchemaVersion !== "string" || !m.featureSchemaVersion) {
    issues.push("featureSchemaVersion이 없습니다");
  }
  if (
    !["onnx", "tfjs", "mediapipe", "server", "other"].includes(m.runtime ?? "")
  ) {
    issues.push("runtime이 허용값이 아닙니다");
  }
  if (m.sourceUrl !== undefined) {
    let https = false;
    try {
      https = new URL(m.sourceUrl).protocol === "https:";
    } catch {
      https = false;
    }
    if (!https) issues.push("sourceUrl은 https URL이어야 합니다");
  }
  if (!m.license) warnings.push("license가 명시되지 않았습니다");
  return { ok: issues.length === 0, issues, warnings };
}

export type ArtifactStatus = ModelArtifact["manifest"]["status"];

const STATUS_RANK: Record<ArtifactStatus, number> = {
  IMPLEMENTATION_COMPLETE: 0,
  TRAINING_DATA_REQUIRED: 1,
  MODEL_TRAINED: 2,
  QUALITY_VALIDATED: 3,
  READY_FOR_ACTIVATION: 4,
};

function isFiniteNumberArray(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.every((x) => typeof x === "number" && Number.isFinite(x))
  );
}

/**
 * 모델 artifact를 활성화해도 되는지 검증한다.
 * checksum(verifyArtifact)만으로는 부족하다: 구조가 깨진 artifact도
 * checksum은 맞을 수 있으므로 manifest 호환성, head/prototype 존재,
 * calibration/normalization 유한성, 상태 게이트를 함께 본다.
 * ok=false면 활성화하지 말고 legacy로 fallback해야 한다.
 */
export function validateModelArtifactForActivation(
  artifact: unknown,
  options: {
    expectedEncoderId?: string;
    expectedFeatureSchemaVersion?: string;
    expectedPreprocessingVersion?: string;
    /** 이 상태 이상이어야 활성화 가능 (기본 QUALITY_VALIDATED) */
    minStatus?: ArtifactStatus;
    encoderManifest?: EncoderManifest | null;
  } = {},
): ValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(artifact)) {
    return { ok: false, issues: ["artifact가 객체가 아닙니다"], warnings };
  }
  const a = artifact as Partial<ModelArtifact>;
  const manifest = isRecord(a.manifest) ? a.manifest : null;
  if (!manifest) {
    return { ok: false, issues: ["manifest가 없습니다"], warnings };
  }

  const expectedEncoderId = options.expectedEncoderId ?? ENCODER_ID;
  if (manifest.encoderId !== expectedEncoderId) {
    issues.push(
      `encoderId 불일치: ${String(manifest.encoderId)} != ${expectedEncoderId}`,
    );
  }
  const expectedSchema =
    options.expectedFeatureSchemaVersion ?? FEATURE_SCHEMA_VERSION;
  if (manifest.featureSchemaVersion !== expectedSchema) {
    issues.push(
      `featureSchemaVersion 불일치: ${String(manifest.featureSchemaVersion)} != ${expectedSchema}`,
    );
  }
  const expectedPreprocess =
    options.expectedPreprocessingVersion ?? PREPROCESSING_VERSION;
  if (manifest.preprocessingVersion !== expectedPreprocess) {
    issues.push(
      `preprocessingVersion 불일치: ${String(manifest.preprocessingVersion)} != ${expectedPreprocess}`,
    );
  }
  if (typeof manifest.modelVersion !== "string" || !manifest.modelVersion) {
    issues.push("modelVersion이 없습니다");
  }
  if (
    typeof manifest.encoderChecksum !== "string" ||
    !manifest.encoderChecksum
  ) {
    issues.push("encoderChecksum이 없습니다");
  }
  if (typeof manifest.datasetVersion !== "string" || !manifest.datasetVersion) {
    warnings.push("datasetVersion이 없습니다");
  }
  if (
    typeof manifest.createdAt !== "string" ||
    Number.isNaN(Date.parse(manifest.createdAt))
  ) {
    issues.push("createdAt이 유효한 날짜가 아닙니다");
  }

  const minStatus = options.minStatus ?? "QUALITY_VALIDATED";
  const status = manifest.status as ArtifactStatus;
  if (!(status in STATUS_RANK)) {
    issues.push(`알 수 없는 status: ${String(manifest.status)}`);
  } else if (STATUS_RANK[status] < STATUS_RANK[minStatus]) {
    issues.push(`status ${status}는 활성화 기준 ${minStatus} 미만입니다`);
  }

  // headArchitecture별 본체 존재 + 가중치 유한성
  const arch = manifest.headArchitecture;
  if (arch === "prototype") {
    if (!isRecord(a.prototype)) {
      issues.push("prototype 본체가 없습니다");
    }
  } else if (arch === "linear" || arch === "mlp") {
    if (!isRecord(a.head)) {
      issues.push("head 본체가 없습니다");
    } else if (arch === "linear") {
      const w = (a.head as { weights?: unknown }).weights;
      if (!isFiniteNumberArray(w) || w.length === 0) {
        issues.push("linear head weights가 유한한 배열이 아닙니다");
      }
    }
  } else {
    issues.push(`알 수 없는 headArchitecture: ${String(arch)}`);
  }

  // calibration 유한성
  if (!isRecord(a.calibration)) {
    issues.push("calibration이 없습니다");
  } else {
    for (const [k, v] of Object.entries(a.calibration)) {
      if (typeof v === "number" && !Number.isFinite(v)) {
        issues.push(`calibration.${k}가 유한하지 않습니다`);
      }
    }
  }

  // normalization 차원 (로컬 feature 수와 일치해야 fusion이 맞는다)
  if (!isRecord(a.normalization)) {
    issues.push("normalization이 없습니다");
  } else {
    const norm = a.normalization as { mean?: unknown; std?: unknown };
    if (!isFiniteNumberArray(norm.mean) || norm.mean.length !== LOCAL_FEATURE_DIM) {
      issues.push(`normalization.mean 길이가 ${LOCAL_FEATURE_DIM}가 아닙니다`);
    }
    if (!isFiniteNumberArray(norm.std) || norm.std.length !== LOCAL_FEATURE_DIM) {
      issues.push(`normalization.std 길이가 ${LOCAL_FEATURE_DIM}가 아닙니다`);
    } else if (norm.std.some((s) => s <= 0)) {
      issues.push("normalization.std에 0 이하 값이 있습니다");
    }
  }

  // evaluation 지표는 숫자 또는 null만 (문자열 등 오염 방지)
  if (isRecord(manifest.evaluation)) {
    for (const [k, v] of Object.entries(manifest.evaluation)) {
      if (v !== null && (typeof v !== "number" || !Number.isFinite(v))) {
        issues.push(`evaluation.${k}가 숫자/null이 아닙니다`);
      }
    }
  } else {
    warnings.push("evaluation이 없습니다");
  }

  // encoder manifest가 함께 주어지면 짝이 맞는지도 본다.
  if (options.encoderManifest) {
    const enc = validateEncoderManifest(options.encoderManifest, {
      encoderId: expectedEncoderId,
      embeddingDim: ENCODER_DIM,
    });
    issues.push(...enc.issues.map((i) => `encoderManifest: ${i}`));
    warnings.push(...enc.warnings.map((w) => `encoderManifest: ${w}`));
    if (
      typeof manifest.encoderRevision === "string" &&
      manifest.encoderRevision &&
      options.encoderManifest.revision !== manifest.encoderRevision
    ) {
      issues.push("encoderManifest.revision이 artifact와 다릅니다");
    }
  }

  // 마지막으로 checksum 무결성 (구조 검증 통과 후에만 의미가 있다)
  if (typeof a.checksum !== "string" || !a.checksum) {
    issues.push("checksum이 없습니다");
  } else if (!verifyArtifact(a as ModelArtifact)) {
    issues.push("checksum 불일치 (artifact 손상/변조 의심)");
  }

  return { ok: issues.length === 0, issues, warnings };
}
