/* ================================================================
 * 카메라 상태 머신·환경 진단·오류 분류 (camera-1.0.0)
 *
 * 성공 기준은 권한 팝업 표시가 아니라 실제 MediaStream 확보와
 * preview 재생이다. 권한이 이미 허용된 상태에서는 팝업이 뜨지
 * 않는 것이 정상이다.
 *
 * 알려진 플랫폼 제약 (실기기 미검증 항목은 docs/CAMERA.md 참조):
 * - Muse 임베드 화면(iframe)이 Permissions-Policy로 camera를
 *   위임하지 않으면, 사이트 권한이 켜져 있어도 팝업 없이
 *   NotAllowedError로 실패한다. 앱 코드로 우회할 수 없으며
 *   카메라 앱 촬영(capture 입력)·사진 선택이 대체 경로다.
 * - 카카오톡 인앱 브라우저(WebView)는 환경에 따라 getUserMedia를
 *   지원하지 않거나 권한 팝업을 띄우지 않는다. 외부 브라우저로
 *   열기 안내와 capture 입력이 대체 경로다.
 * - iOS Chrome/Safari는 사용자 제스처 없는 getUserMedia에서
 *   팝업을 띄우지 않는다. 버튼 클릭 안에서 즉시 호출해야 한다.
 * ================================================================ */

export type CameraState =
  | "IDLE"
  | "REQUESTING_CAMERA"
  | "CAMERA_READY"
  | "MODEL_LOADING"
  | "CAPTURE_READY"
  | "CAPTURING"
  | "ANALYZING"
  | "PERMISSION_DENIED"
  | "CAMERA_UNAVAILABLE"
  | "HOST_POLICY_BLOCKED"
  | "UNSUPPORTED_BROWSER"
  | "ERROR";

export interface CameraEnvironment {
  browser: string;
  os: string;
  isKakaoInApp: boolean;
  isIOS: boolean;
  coarsePointer: boolean;
  secureContext: boolean;
  inIframe: boolean;
  mediaDevicesSupported: boolean;
  permissionsApiSupported: boolean;
  /** Permissions-Policy가 이 프레임에 camera를 허용하는지. 알 수 없으면 null */
  policyAllowsCamera: boolean | null;
}

export function detectCameraEnvironment(): CameraEnvironment {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isKakaoInApp = /KAKAOTALK/i.test(ua);
  const isIOS =
    /iPhone|iPad|iPod/.test(ua) ||
    (typeof navigator !== "undefined" &&
      navigator.platform === "MacIntel" &&
      navigator.maxTouchPoints > 1);
  const os = isIOS
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Macintosh|Mac OS/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : "unknown";
  const browser = isKakaoInApp
    ? "KakaoTalk in-app"
    : /CriOS/.test(ua)
      ? "Chrome iOS"
      : /Chrome|Chromium/.test(ua)
        ? "Chrome"
        : /Safari/.test(ua)
          ? "Safari"
          : /Firefox/.test(ua)
            ? "Firefox"
            : "unknown";
  let inIframe = false;
  try {
    inIframe = window.self !== window.top;
  } catch {
    inIframe = true;
  }
  let policyAllowsCamera: boolean | null = null;
  try {
    const doc = document as Document & {
      permissionsPolicy?: { allowsFeature: (f: string) => boolean };
      featurePolicy?: { allowsFeature: (f: string) => boolean };
    };
    const policy = doc.permissionsPolicy ?? doc.featurePolicy;
    policyAllowsCamera = policy ? policy.allowsFeature("camera") : null;
  } catch {
    policyAllowsCamera = null;
  }
  return {
    browser,
    os,
    isKakaoInApp,
    isIOS,
    coarsePointer:
      typeof window !== "undefined" &&
      window.matchMedia("(pointer: coarse)").matches,
    secureContext: typeof window !== "undefined" && window.isSecureContext,
    inIframe,
    mediaDevicesSupported:
      typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia,
    permissionsApiSupported:
      typeof navigator !== "undefined" && !!navigator.permissions?.query,
    policyAllowsCamera,
  };
}

export type CameraErrorReason =
  | "permission"
  | "in-use"
  | "unsupported"
  | "timeout"
  | "not-found"
  | "policy"
  | "unknown";

export interface CameraErrorInfo {
  state: CameraState;
  /** UI 분기·테스트용 원인 구분 (권한 거부/사용 중/미지원/시간 초과 등) */
  reason: CameraErrorReason;
  title: string;
  body: string;
  code: string;
  /** 임베드 정책 차단이라 재시도해도 팝업이 뜨지 않는 경우 */
  policyBlocked: boolean;
  /** 재시도 버튼을 보여줄 가치가 있는 경우 */
  retryable: boolean;
}

/**
 * getUserMedia 오류를 실행 환경과 함께 분류한다. 오류 이름만으로
 * 원인을 확정하지 않는다: NotAllowedError는 사용자 거부, OS 권한,
 * 호스트 정책 차단을 모두 포함할 수 있다.
 */
export function classifyCameraError(
  errorName: string,
  env: CameraEnvironment,
  permissionState: string | null,
): CameraErrorInfo {
  const code = permissionState
    ? `${errorName} · permission=${permissionState}`
    : errorName || "unknown error";

  if (!env.mediaDevicesSupported || !env.secureContext) {
    return {
      state: "UNSUPPORTED_BROWSER",
      reason: "unsupported",
      title: "이 화면에서는 카메라를 열 수 없어요",
      body: env.isKakaoInApp
        ? "카카오톡 인앱 브라우저가 카메라 접근을 지원하지 않아요. 오른쪽 위 메뉴(⋯)에서 다른 브라우저(Chrome·Safari)로 열어보거나, 아래 카메라 앱 촬영·사진으로 check를 이용해주세요."
        : "보안 연결이 아니거나 이 브라우저가 카메라 접근을 지원하지 않아요. Chrome·Safari에서 열거나 아래 사진으로 check를 이용해주세요.",
      code: "mediaDevices unavailable",
      policyBlocked: false,
      retryable: false,
    };
  }

  if (
    (errorName === "NotAllowedError" || errorName === "SecurityError") &&
    env.policyAllowsCamera === false
  ) {
    return {
      state: "HOST_POLICY_BLOCKED",
      reason: "policy",
      title: "이 화면에서는 카메라 권한 팝업을 띄울 수 없어요",
      body: env.isKakaoInApp
        ? "카카오톡 인앱 화면이 카메라 접근을 허용하지 않아 팝업 없이 차단됐어요. 오른쪽 위 메뉴(⋯)에서 다른 브라우저로 열면 카메라를 쓸 수 있고, 지금은 아래 카메라 앱 촬영이나 사진으로 check를 이용할 수 있어요."
        : env.inIframe
          ? "이 공간을 감싸는 Muse 호스트가 카메라 권한을 위임하지 않아 브라우저가 팝업 없이 차단했어요. 상단 Muse 메뉴의 기기 권한에서 카메라가 차단됨으로 표시되면 권한 재설정을 한 번 시도해볼 수 있지만, 호스트 정책상 허용되지 않으면 재설정해도 열리지 않아요. 그 경우 반복 재시도보다 아래 카메라 앱 촬영이나 사진으로 check를 이용해주세요."
          : "지금 보고 있는 화면이 카메라 접근을 허용하지 않아 브라우저가 팝업 없이 차단했어요. 권한 설정을 바꿔도 달라지지 않으니, 아래 카메라 앱으로 촬영하거나 사진으로 check를 이용해주세요.",
      code: "PermissionsPolicy: camera not allowed in this frame",
      policyBlocked: true,
      retryable: false,
    };
  }

  switch (errorName) {
    case "NotAllowedError":
    case "SecurityError": {
      if (permissionState === "granted") {
        return {
          state: "HOST_POLICY_BLOCKED",
      reason: "policy",
          title: "권한은 켜져 있는데 카메라가 차단됐어요",
          body: env.isIOS
            ? "이 사이트의 카메라 권한은 이미 허용 상태예요. iPhone 설정 → Chrome(또는 Safari) → 카메라가 켜져 있는지 확인하고, 켜져 있는데도 안 되면 브라우저를 완전히 종료했다가 다시 열어보세요. 카카오톡 안에서 열었다면 다른 브라우저로 여는 쪽이 확실해요."
            : "이 사이트의 카메라 권한은 이미 허용 상태예요. 맥 시스템 설정 → 개인정보 보호 및 보안 → 카메라에서 사용 중인 브라우저가 켜져 있는지 확인하고, 켜져 있는데도 안 되면 브라우저를 완전히 종료했다가 다시 열어보세요. 그래도 안 되면 사진으로 check를 이용해주세요.",
          code,
          policyBlocked: false,
          retryable: true,
        };
      }
      return {
        state: "PERMISSION_DENIED",
        reason: "permission",
        title: "카메라 권한이 차단돼 있어요",
        body: env.isKakaoInApp
          ? "카카오톡 인앱 브라우저에서는 권한 팝업이 뜨지 않을 수 있어요. 오른쪽 위 메뉴(⋯)에서 다른 브라우저로 열거나, 아래 카메라 앱 촬영을 이용해주세요. 공유 페이지라면 상단 Muse 메뉴의 기기 권한에서 카메라 상태도 확인해보세요."
          : env.inIframe
            ? "브라우저 권한과 별개로, 상단 Muse 메뉴의 기기 권한에서 이 공간의 카메라가 차단돼 있을 수 있어요. 기기 권한을 재설정한 뒤 한 번만 다시 시도해보고, 그래도 안 되면 호스트 정책 차단이라 아래 카메라 앱 촬영이나 사진으로 check를 이용해주세요."
            : env.isIOS
            ? "다시 시도하면 카메라 권한 팝업이 떠요. 팝업에서 허용을 눌러주세요. 팝업이 뜨지 않으면 iPhone 설정 → Chrome(또는 Safari) → 카메라가 켜져 있는지 확인해주세요."
            : "브라우저 주소창의 카메라 아이콘에서 이 사이트의 카메라를 허용해주세요. 맥에서는 시스템 설정 → 개인정보 보호 및 보안 → 카메라에서 사용 중인 브라우저도 켜져 있어야 해요. 허용한 뒤 다시 시도해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
    }
    case "NotFoundError":
    case "OverconstrainedError":
      return {
        state: "CAMERA_UNAVAILABLE",
        reason: "not-found",
        title: "사용할 수 있는 카메라를 찾지 못했어요",
        body: "카메라가 연결돼 있고 다른 앱에서 선택 해제됐는지 확인한 뒤 다시 시도해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
    case "NotReadableError":
      return {
        state: "CAMERA_UNAVAILABLE",
        reason: "in-use",
        title: "카메라를 다른 앱이 사용 중이에요",
        body: "Zoom·FaceTime 같은 다른 앱이 카메라를 사용 중일 수 있어요. 해당 앱을 종료한 뒤 다시 시도해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
    case "CameraTimeoutError":
    case "TimeoutError":
      return {
        state: "ERROR",
        reason: "timeout",
        title: "카메라 응답이 너무 오래 걸려요",
        body: env.isKakaoInApp
          ? "카카오톡 인앱 브라우저가 카메라 요청에 응답하지 않았어요. 오른쪽 위 메뉴(⋯)에서 다른 브라우저로 열거나, 아래 카메라 앱 촬영·사진으로 check를 이용해주세요."
          : "권한 팝업이 떠 있으면 허용을 눌러주세요. 팝업이 안 보이면 페이지를 새로고침한 뒤 다시 시도하거나, 아래 사진으로 check를 이용해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
    case "AbortError":
      return {
        state: "ERROR",
        reason: "unknown",
        title: "카메라 시작이 중단됐어요",
        body: "잠시 뒤 다시 시도하거나, 아래 사진으로 check를 이용해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
    default:
      return {
        state: "ERROR",
        reason: "unknown",
        title: "카메라를 열지 못했어요",
        body: env.isKakaoInApp
          ? "카카오톡 인앱 브라우저에서는 카메라가 열리지 않을 수 있어요. 오른쪽 위 메뉴(⋯)에서 다른 브라우저로 열거나 아래 카메라 앱 촬영을 이용해주세요."
          : "잠시 뒤 다시 시도하거나, 아래 사진으로 check를 이용해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
  }
}

/** 개발자 진단 기록. 사진·프레임·장치 식별 정보는 포함하지 않는다. */
export interface CameraDiagnostics {
  at: string;
  browser: string;
  os: string;
  kakaoInApp: boolean;
  secureContext: boolean;
  inIframe: boolean;
  mediaDevicesSupported: boolean;
  permissionsApiSupported: boolean;
  permissionState: string | null;
  policyAllowsCamera: boolean | null;
  requestedAt: string | null;
  streamAcquired: boolean;
  videoReadyState: number | null;
  videoWidth: number | null;
  videoHeight: number | null;
  errorName: string | null;
  errorMessage: string | null;
  modelState: string;
  initDurationMs: number | null;
  state: CameraState;
}

const DIAG_KEY = "oemo-camera-diagnostics";

/* CAM-04: 진단 저장은 가이드/프리뷰 hot path에서 동기 localStorage
 * 쓰기를 하지 않는다. 최신 값만 보관하고 idle 시점에 한 번만 쓴다.
 * loadDiagnostics는 아직 flush되지 않은 최신 값을 우선 반환한다. */
let pendingDiagnostics: CameraDiagnostics | null = null;
let diagnosticsFlushScheduled = false;

export function flushDiagnostics(): void {
  diagnosticsFlushScheduled = false;
  const d = pendingDiagnostics;
  pendingDiagnostics = null;
  if (!d || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DIAG_KEY,
      JSON.stringify({
        ...d,
        errorMessage: d.errorMessage ? d.errorMessage.slice(0, 200) : null,
      }),
    );
  } catch {
    /* 저장 실패 무시 */
  }
}

export function saveDiagnostics(d: CameraDiagnostics): void {
  pendingDiagnostics = d;
  if (diagnosticsFlushScheduled || typeof window === "undefined") return;
  diagnosticsFlushScheduled = true;
  const schedule =
    typeof window.requestIdleCallback === "function"
      ? (cb: () => void) => window.requestIdleCallback(cb, { timeout: 2000 })
      : (cb: () => void) => window.setTimeout(cb, 0);
  schedule(flushDiagnostics);
}

export function loadDiagnostics(): CameraDiagnostics | null {
  if (pendingDiagnostics) return pendingDiagnostics;
  try {
    const raw = window.localStorage.getItem(DIAG_KEY);
    return raw ? (JSON.parse(raw) as CameraDiagnostics) : null;
  } catch {
    return null;
  }
}

/** 전면 카메라 우선, ideal constraint 단계 완화 재시도 목록 */
export const CAMERA_ATTEMPTS: MediaStreamConstraints[] = [
  {
    video: { facingMode: "user", width: { ideal: 1080 }, height: { ideal: 1080 } },
    audio: false,
  },
  { video: { facingMode: "user" }, audio: false },
  { video: true, audio: false },
];

/** 권한 팝업 대기 중 안내를 띄우는 시점과, 무한 대기를 끊는 상한 */
export const CAMERA_HINT_MS = 8000;
export const CAMERA_TIMEOUT_MS = 30000;

/* ================================================================
 * 스트림 확보 (CAM-02 고아 스트림 방지)
 *
 * getUserMedia는 취소할 수 없다. 타임아웃이 먼저 발생해도 원래
 * 요청은 살아 있어, 나중에 허용되면 스트림이 뒤늦게 도착한다.
 * 그 패자 스트림을 즉시 stop하지 않으면 카메라 표시등이 켜진 채
 * 남는 고아 스트림이 된다. 또 타임아웃 뒤 제약만 낮춰 재요청하면
 * 권한 요청이 병렬로 쌓인다. 그래서:
 * - 타임아웃/권한 거부/카메라 없음/사용 중에서는 재요청하지 않는다.
 *   제약 완화 재시도는 OverconstrainedError일 때만 한다.
 * - 타임아웃 이후 늦게 도착한 스트림은 도착 즉시 모든 트랙을 끈다.
 * ================================================================ */

export class CameraTimeoutError extends Error {
  constructor() {
    super("camera request timeout");
    this.name = "CameraTimeoutError";
  }
}

/** 스트림의 모든 트랙을 끈다. null/이미 꺼진 스트림에도 안전하다. */
export function stopMediaStream(
  stream: { getTracks: () => { stop: () => void }[] } | null | undefined,
): void {
  if (!stream) return;
  try {
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        /* 이미 종료된 트랙 무시 */
      }
    });
  } catch {
    /* 트랙 조회 실패 무시 */
  }
}

export type GetUserMediaFn = (
  constraints: MediaStreamConstraints,
) => Promise<MediaStream>;

/** 제약 완화 재시도가 의미 있는 오류인지 (그 외는 재요청 금지) */
export function isRetryableConstraintError(errorName: string): boolean {
  return errorName === "OverconstrainedError";
}

export async function acquireCameraStream(
  getUserMedia: GetUserMediaFn,
  attempts: MediaStreamConstraints[],
  timeoutMs: number,
  isCurrent?: () => boolean,
): Promise<MediaStream> {
  let lastError: unknown = null;
  for (const constraints of attempts) {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const request = getUserMedia(constraints);
    // 패자 정리: 타임아웃 뒤 늦게 도착한 스트림은 즉시 끈다.
    // (정상 도착한 스트림은 timedOut=false라 건드리지 않는다.)
    void request.then(
      (stream) => {
        if (timedOut || (isCurrent && !isCurrent())) stopMediaStream(stream);
      },
      () => undefined,
    );
    try {
      const stream = await Promise.race([
        request,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new CameraTimeoutError());
          }, timeoutMs);
        }),
      ]);
      return stream;
    } catch (e) {
      lastError = e;
      const name = e instanceof Error ? e.name : "";
      // 타임아웃이면 원래 요청이 아직 살아 있을 수 있어 재요청하면
      // 병렬 권한 요청이 된다. 권한 거부·없음·사용 중도 마찬가지다.
      if (!isRetryableConstraintError(name)) break;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastError ?? new Error("camera unavailable");
}

/* ================================================================
 * UX 순수 로직 (tests/camera-ux.test.ts)
 * ================================================================ */

/** 카카오톡 인앱에서 외부 브라우저로 여는 딥링크. 실패해도 무해하다. */
export function kakaoExternalBrowserUrl(url: string): string {
  return `kakaotalk://web/openExternal?url=${encodeURIComponent(url)}`;
}

export interface RuntimeGateConfig {
  staging?: boolean;
  authMode?: string;
}

/**
 * 개발자 평가(Evaluation) 클라이언트 게이트.
 * production(실서비스 도메인 + staging 아님)에서는 탭 자체를 숨긴다.
 * staging/로컬 개발에서는 열고, 명시적 ?dev=1 옵트인(기기 저장 포함)도
 * 허용한다. 서버 측 권한 검사는 별도이며 이 게이트는 노출 차단용이다.
 */
export function isDeveloperToolsEnabled(input: {
  config: RuntimeGateConfig | null | undefined;
  search: string;
  hostname: string;
  storedOptIn: boolean;
}): boolean {
  const params = new URLSearchParams(input.search);
  if (params.get("dev") === "0") return false;
  if (params.get("dev") === "1") return true;
  if (input.config?.staging) return true;
  if (input.config?.authMode === "staging" || input.config?.authMode === "dev")
    return true;
  if (
    input.hostname === "localhost" ||
    input.hostname === "127.0.0.1" ||
    input.hostname === "[::1]"
  )
    return true;
  return input.storedOptIn;
}

/**
 * 저장 실패를 분석 성공과 구분해 설명한다. 서버 오류 원문(기술 용어·
 * 내부 메시지)은 사용자에게 그대로 노출하지 않는다.
 */
export function describeSaveFailure(message: string): string {
  const m = message.toLowerCase();
  if (
    m.includes("failed to fetch") ||
    m.includes("network") ||
    m.includes("load failed") ||
    m.includes("offline")
  ) {
    return "분석은 완료됐어요. 네트워크 연결이 끊겨 기록 저장만 실패했어요. 연결을 확인한 뒤 다시 저장해주세요.";
  }
  if (m.includes("forbidden") || m.includes("401") || m.includes("403")) {
    return "분석은 완료됐어요. 이 화면에서는 기록을 저장할 권한이 없어 저장만 실패했어요. 점수는 이 화면에서 확인할 수 있어요.";
  }
  if (m.includes("timeout") || m.includes("timed out")) {
    return "분석은 완료됐어요. 서버 응답이 늦어 기록 저장만 실패했어요. 잠시 뒤 다시 저장해주세요.";
  }
  return "분석은 완료됐어요. 기록 저장만 실패했어요. 아래 버튼으로 다시 저장할 수 있어요.";
}
