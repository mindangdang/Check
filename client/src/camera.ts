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

export interface CameraErrorInfo {
  state: CameraState;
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
        title: "사용할 수 있는 카메라를 찾지 못했어요",
        body: "카메라가 연결돼 있고 다른 앱에서 선택 해제됐는지 확인한 뒤 다시 시도해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
    case "NotReadableError":
      return {
        state: "CAMERA_UNAVAILABLE",
        title: "카메라를 열 수 없어요",
        body: "Zoom·FaceTime 같은 다른 앱이 카메라를 사용 중일 수 있어요. 해당 앱을 종료한 뒤 다시 시도해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
    case "AbortError":
      return {
        state: "ERROR",
        title: "카메라 시작이 중단됐어요",
        body: "잠시 뒤 다시 시도하거나, 아래 사진으로 check를 이용해주세요.",
        code,
        policyBlocked: false,
        retryable: true,
      };
    default:
      return {
        state: "ERROR",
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

export function saveDiagnostics(d: CameraDiagnostics): void {
  try {
    window.localStorage.setItem(DIAG_KEY, JSON.stringify(d));
  } catch {
    /* 저장 실패 무시 */
  }
}

export function loadDiagnostics(): CameraDiagnostics | null {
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
export const CAMERA_TIMEOUT_MS = 60000;
