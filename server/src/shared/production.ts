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
//
// 클라이언트/서버 양쪽에서 import해도 안전하다 (DOM·Node API 없음).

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
