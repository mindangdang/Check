// 게스트 체험 정책의 클라이언트 판정. 서버 trial 계약(소비·반환 조건)은
// 여기서 대체하지 않는다. 서버가 돌려준 상태만 읽어 화면 동작을 정한다.

export type GuestTrialState =
  | "available"
  | "running"
  | "completed"
  | "cancelled"
  | "uncertain"
  | "failed";

export type GuestNewCheckDecision = "allow" | "signup" | "running" | "unknown";

/**
 * Owner Decision B (확정): 비로그인 전체 서비스는 1회다.
 * 체험이 소비된 뒤에는 Rule 재촬영·사진 재선택 신규 분석·AI 신규 분석을
 * 모두 막고 가입/로그인으로 안내한다. 팝업을 닫는 것은 이용권이 아니다.
 * 동일 결과 열람·새로고침·멱등 재조회는 신규 분석이 아니므로 여기서
 * 막지 않는다 (15분 열람·복원과 로그인 후 복원은 별도 경로가 유지한다).
 * 소비 여부는 서버 상태로만 판단한다: available만 미소비이고,
 * completed/cancelled/uncertain/failed는 소비된 상태다. 상태를 아직
 * 모르거나 조회에 실패하면 소비 여부를 확인할 수 없어 신규 분석을
 * 시작하지 않는다.
 */
export function guestNewCheckDecision(input: {
  guest: boolean;
  /** 서버 원자 claim으로 소비된 Rule measurement. 도입 전 로컬 기록은 이관 전까지 보조로만 읽는다. */
  ruleConsumedMeasurementId?: string | null;
  state: GuestTrialState | null | undefined;
  adviceRunning: boolean;
  reconciling: boolean;
}): GuestNewCheckDecision {
  if (!input.guest) return "allow";
  if (input.state === "running" || input.adviceRunning || input.reconciling) {
    return "running";
  }
  if (input.ruleConsumedMeasurementId) return "signup";
  if (!input.state) return "unknown";
  if (input.state === "available") return "allow";
  return "signup";
}

/**
 * 가입 팝업 ready 판정. 유효한 terminal 결과면 analysis 존재 여부와
 * 무관하게 안내한다: Rule-only(AI OFF·실패 fallback), unassessable,
 * 만료 후 Rule 복원도 확정 점수가 있으면 대상이다. 미완료·로딩·
 * reconcile 중·철회(cancelled)에서는 띄우지 않는다. 소비된 trial은
 * 같은 measurement 결과일 때만, available(Rule-only)은 현재 결과에
 * 대해 안내한다.
 */
export function guestSignupPopupReady(input: {
  guest: boolean;
  measurementId: string | null | undefined;
  trialState: GuestTrialState | null | undefined;
  trialMeasurementId: string | null | undefined;
  resultActive: boolean;
  waiting: boolean;
  busy: boolean;
  score: number | null | undefined;
}): boolean {
  if (!input.guest || !input.measurementId) return false;
  if (!input.resultActive || input.waiting || input.busy) return false;
  if (input.score == null || !Number.isFinite(input.score)) return false;
  if (input.trialState === "available" || input.trialState == null) return true;
  if (input.trialState === "completed" || input.trialState === "failed" ||
      input.trialState === "uncertain") {
    return input.trialMeasurementId === input.measurementId;
  }
  return false;
}

export interface GuestReconcileRequest {
  measurementId: string;
  binding: string;
  epoch: number;
  imageSha256: string | null;
  consentGeneration: number;
  startedAt: number;
  /** 이 시각까지는 available/uncertain 상태도 경계 완료를 기다리며 조회한다. */
  pollUntil: number;
  /** UI 대기가 먼저 끝난 경계 상태인지. 이때는 새 분석을 겹쳐 시작하지 않는다. */
  awaitingBoundary: boolean;
}

export interface GuestRecoveredCheck {
  measurementId: string | null | undefined;
  revision: number | null | undefined;
  score: number | null | undefined;
  evaluation: {
    measurementId?: string | null;
    analysisKey?: string | null;
    score?: number | null;
    scoringFinalScore?: number | null;
    imageSha256?: string | null;
    visionImageSha256?: string | null;
  } | null | undefined;
}

export interface GuestReconciliation {
  /** 서버 canonical 결과를 현재 화면 세션에 붙여도 되는가. */
  attach: boolean;
  /** 이 측정에 대한 경계 대기를 끝내도 되는가 (서버 terminal 등). */
  terminal: boolean;
  reason: string;
}

/**
 * 65초 UI 대기 종료와 서버 terminal은 별개다. UI 대기가 끝나 Rule 결과를
 * 먼저 보여준 뒤에도, 서버 canonical 결과가 같은 측정·같은 요청·같은
 * 동의 세대에서 완료됐으면 새로고침 없이 화면에 화해(reconcile)한다.
 * 이전 측정 연결, 삭제·철회·만료 결과 복구, 확정 점수 교체, 임의 조합
 * 생성은 하지 않는다. 추가 Luna 호출 없이 guestStatus 재조회만 쓴다.
 */
export function guestReconciliation(input: {
  withdrawing: boolean;
  consentGeneration: number;
  now: number;
  sessionMeasurementId: string | null | undefined;
  sessionRevision: number | null | undefined;
  sessionAnalysisKey: string | null | undefined;
  sessionImageSha256: string | null | undefined;
  trialState: GuestTrialState | null | undefined;
  trialMeasurementId: string | null | undefined;
  trialBinding: string | null | undefined;
  trialEpoch: number | null | undefined;
  expiresAt: number | null | undefined;
  recovered: GuestRecoveredCheck | null | undefined;
  request: GuestReconcileRequest | null | undefined;
}): GuestReconciliation {
  const no = (terminal: boolean, reason: string): GuestReconciliation =>
    ({ attach: false, terminal, reason });

  if (input.withdrawing) return no(true, "withdrawing");
  if (!input.trialState) return no(false, "unknown");
  if (input.trialState === "cancelled" || input.trialState === "failed") {
    return no(true, input.trialState);
  }
  if (input.trialState !== "completed") {
    // available/running/uncertain은 아직 서버 terminal이 아니다.
    return no(false, input.trialState);
  }
  // completed는 서버 terminal이다. 아래 검증에 실패하면 붙이지 않고 끝낸다.
  if (!input.recovered) return no(true, "no-recovered");
  if (!input.expiresAt || input.expiresAt <= input.now) return no(true, "expired");
  const measurementId = input.sessionMeasurementId;
  if (!measurementId || input.trialMeasurementId !== measurementId ||
      input.recovered.measurementId !== measurementId) {
    return no(true, "measurement-mismatch");
  }
  const evaluation = input.recovered.evaluation;
  if (!evaluation?.analysisKey || evaluation.measurementId !== measurementId) {
    return no(true, "evaluation-mismatch");
  }
  if (input.sessionAnalysisKey) {
    // 이미 확정된 결과는 교체하지 않는다. 같은 결과면 이미 화해된 상태다.
    return no(true, input.sessionAnalysisKey === evaluation.analysisKey
      ? "already-attached" : "confirmed-result-exists");
  }
  if (input.recovered.score == null || evaluation.score == null ||
      input.recovered.score !== evaluation.score ||
      (evaluation.scoringFinalScore != null &&
        evaluation.scoringFinalScore !== evaluation.score)) {
    return no(true, "score-mismatch");
  }
  if (typeof input.sessionRevision === "number" &&
      typeof input.recovered.revision === "number" &&
      input.recovered.revision < input.sessionRevision) {
    return no(true, "revision-regression");
  }
  const recoveredHash = evaluation.visionImageSha256 ?? evaluation.imageSha256;
  if (input.sessionImageSha256 && recoveredHash &&
      input.sessionImageSha256 !== recoveredHash &&
      input.sessionImageSha256 !== evaluation.imageSha256) {
    return no(true, "image-mismatch");
  }
  if (input.request) {
    if (input.request.measurementId !== measurementId) {
      return no(true, "request-mismatch");
    }
    if (input.request.binding !== input.trialBinding ||
        input.request.epoch !== input.trialEpoch) {
      return no(true, "consent-mismatch");
    }
    if (input.request.consentGeneration !== input.consentGeneration) {
      return no(true, "consent-generation-changed");
    }
    if (input.request.imageSha256 && recoveredHash &&
        input.request.imageSha256 !== recoveredHash &&
        input.request.imageSha256 !== evaluation.imageSha256) {
      return no(true, "request-image-mismatch");
    }
  }
  return { attach: true, terminal: true, reason: "completed" };
}

/**
 * Rule claim 응답 유실 복구. 서버 claim은 같은 measurementId·같은 사진
 * 해시에 대해 멱등하므로, 모호한 실패(네트워크·저장소 응답 유실)에서는
 * 같은 claim을 재시도하고, 재시도 사이에는 guestStatus 재조회로 이미
 * 커밋됐는지 확인한다. 커밋이 확인되면 응답을 받지 못했어도 결과를
 * 표시할 수 있다. 확정 거부(TRIAL_USED·동의 세대 변경·해시 충돌)는
 * 재시도하지 않는다.
 */
const TERMINAL_CLAIM_CODES = new Set([
  "TRIAL_USED", "SNAPSHOT_CHANGED", "IDEMPOTENCY_CONFLICT", "FORBIDDEN",
]);

export function guestClaimErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code) return code;
  return error instanceof Error ? error.message.split(":")[0] ?? "" : "";
}

export async function claimGuestRuleRecovering(input: {
  measurementId: string;
  epoch: number;
  imageSha256: string | null;
  visionImageSha256: string | null;
  claim: () => Promise<unknown>;
  status: () => Promise<{
    epoch?: number;
    state?: string;
    ruleMeasurementId?: string | null;
    ruleImageSha256?: string | null;
    ruleVisionImageSha256?: string | null;
  } | null | undefined>;
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const attempts = input.attempts ?? 4;
  const sleep = input.sleep ?? ((ms: number) =>
    new Promise<void>(resolve => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await input.claim();
      return;
    } catch (error) {
      lastError = error;
      if (TERMINAL_CLAIM_CODES.has(guestClaimErrorCode(error))) throw error;
      // 응답만 유실되고 커밋됐을 수 있다. 재조회로 확인되면 성공이다.
      const current = await input.status().catch(() => null);
      // measurementId 일치만으로는 부족하다. claim 커밋 뒤 다른 탭의
      // 동의 철회가 끼면 epoch가 바뀌고, 그 결과를 표시하면 철회된
      // 결과가 노출된다. epoch·사진 해시·상태까지 모두 일치할 때만
      // 커밋 확인으로 인정한다.
      if (current?.ruleMeasurementId === input.measurementId &&
          current.epoch === input.epoch &&
          current.state !== "cancelled" &&
          (current.ruleImageSha256 ?? null) === input.imageSha256 &&
          (current.ruleVisionImageSha256 ?? null) === input.visionImageSha256) return;
      if (attempt + 1 < attempts) await sleep(700 * 2 ** attempt);
    }
  }
  throw lastError;
}

/**
 * claim 확정 전 표시 대기 결과의 기기 내 보관. 응답 유실·탭 종료로
 * 소비만 확정되고 결과를 영영 못 보는 경로를 막는다. 사진·이미지
 * 데이터는 보관하지 않고 표시용 결과와 사진 해시만 남긴다. 복원은
 * 서버 ruleMeasurementId·binding·동의 세대가 모두 일치할 때만 하며,
 * 표시 후·철회 시·다른 측정이 소비된 경우 폐기한다. 보관 기한은
 * 게스트 세션 수명(90일)과 같다.
 */
export const GUEST_PENDING_RULE_KEY = "oemo-guest-rule-pending";
export const GUEST_PENDING_RULE_TTL_MS = 90 * 86400_000;

export interface GuestPendingRuleClaim {
  measurementId: string;
  binding: string;
  epoch: number;
  imageSha256: string | null;
  visionImageSha256: string | null;
  savedAt: number;
  display: Record<string, unknown>;
}

const HEX64 = /^[a-f0-9]{64}$/;

export function parseGuestPendingRuleClaim(
  raw: string | null | undefined,
  now: number,
): GuestPendingRuleClaim | null {
  if (!raw) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const pending = value as Record<string, unknown>;
  const hash = (v: unknown) => v === null || (typeof v === "string" && HEX64.test(v));
  const display = pending.display;
  if (typeof pending.measurementId !== "string" ||
      pending.measurementId.length < 1 || pending.measurementId.length > 128 ||
      typeof pending.binding !== "string" || !HEX64.test(pending.binding) ||
      typeof pending.epoch !== "number" || !Number.isInteger(pending.epoch) ||
      pending.epoch < 0 ||
      !hash(pending.imageSha256) || !hash(pending.visionImageSha256) ||
      typeof pending.savedAt !== "number" || !Number.isFinite(pending.savedAt) ||
      pending.savedAt > now || now - pending.savedAt > GUEST_PENDING_RULE_TTL_MS ||
      !display || typeof display !== "object" || Array.isArray(display)) {
    return null;
  }
  const shown = display as Record<string, unknown>;
  const stringArray = (v: unknown) =>
    Array.isArray(v) && v.every(item => typeof item === "string");
  if (shown.measurementId !== pending.measurementId ||
      typeof shown.score !== "number" || !Number.isFinite(shown.score) ||
      typeof shown.status !== "string" ||
      !shown.categories || typeof shown.categories !== "object" ||
      Array.isArray(shown.categories) ||
      !stringArray(shown.highlights) || !stringArray(shown.improvementPoints) ||
      !stringArray(shown.retakeReasons)) {
    return null;
  }
  return pending as unknown as GuestPendingRuleClaim;
}
