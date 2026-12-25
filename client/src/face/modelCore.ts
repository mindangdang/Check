/* 얼굴 분석 모델 로딩의 순수 로직 (DOM·자산 import 없음, 단위 테스트 대상).
 *
 * 모델 상태는 카메라 상태와 독립적으로 관리한다. 카메라 접근 실패가
 * 모델 초기화를 막지 않고, 모델 초기화 실패가 사진 선택 자체를 막지
 * 않는다. 실패는 단계(stage)와 종류(kind)로 구분해 사용자에게 맞는
 * 복구 경로를 제시하고, 개발자 진단에 그대로 기록한다. */

export type ModelState =
  | "UNINITIALIZED"
  | "LOADING_RUNTIME"
  | "LOADING_ASSETS"
  | "INITIALIZING_BACKEND"
  | "READY"
  | "FAILED_NETWORK"
  | "FAILED_POLICY"
  | "FAILED_RUNTIME"
  | "FAILED_TIMEOUT"
  | "UNSUPPORTED";

export type ModelStage =
  | "runtime-script"
  | "construct"
  | "wasm-loader"
  | "wasm-binary"
  | "packed-assets"
  | "graph"
  | "backend-init"
  | "inference"
  | "unknown";

export type ModelFailureKind =
  | "network"
  | "policy"
  | "runtime"
  | "timeout"
  | "unsupported"
  | "inference";

export type ModelSource = "bundled" | "jsdelivr" | "unpkg";

export interface ModelResourceRecord {
  file: string;
  stage: ModelStage;
  source: ModelSource;
  /** 요청한 URL. 번들 자산은 파일명만 기록한다(내부 게이트웨이 URL 비노출) */
  requested: string;
  durationMs: number | null;
  outcome: "requested" | "loaded" | "failed" | "unknown";
  error: string | null;
}

export interface ModelAttemptRecord {
  source: ModelSource;
  startedAt: string;
  durationMs: number | null;
  outcome: "ready" | "failed";
  stage: ModelStage;
  kind: ModelFailureKind | null;
  error: string | null;
}

export interface ModelDiagnostics {
  at: string;
  modelVersion: string;
  state: ModelState;
  stage: ModelStage;
  source: ModelSource | null;
  wasmSupported: boolean;
  wasmSimdSupported: boolean | null;
  webglSupported: boolean | null;
  cspViolations: { directive: string; blocked: string }[];
  attempts: ModelAttemptRecord[];
  resources: ModelResourceRecord[];
  initDurationMs: number | null;
  lastInferenceMs: number | null;
  lastError: string | null;
}

/** locateFile에 전달되는 파일명으로 로딩 단계를 추정한다. */
export function stageForFile(file: string): ModelStage {
  if (file.endsWith("_wasm_bin.js")) return "wasm-loader";
  if (file.endsWith(".wasm")) return "wasm-binary";
  if (file.includes("packed_assets")) return "packed-assets";
  if (file.endsWith(".binarypb")) return "graph";
  if (file === "face_mesh.js") return "runtime-script";
  return "unknown";
}

export function stateForStage(stage: ModelStage): ModelState {
  switch (stage) {
    case "runtime-script":
    case "construct":
      return "LOADING_RUNTIME";
    case "wasm-loader":
    case "wasm-binary":
    case "packed-assets":
    case "graph":
      return "LOADING_ASSETS";
    case "backend-init":
    case "inference":
      return "INITIALIZING_BACKEND";
    default:
      return "LOADING_ASSETS";
  }
}

export function stateForFailure(kind: ModelFailureKind): ModelState {
  switch (kind) {
    case "network":
      return "FAILED_NETWORK";
    case "policy":
      return "FAILED_POLICY";
    case "timeout":
      return "FAILED_TIMEOUT";
    case "unsupported":
      return "UNSUPPORTED";
    default:
      return "FAILED_RUNTIME";
  }
}

const POLICY_PATTERNS = [
  /content security policy/i,
  /violates.*directive/i,
  /wasm-unsafe-eval/i,
  /unsafe-eval/i,
  /refused to (load|connect|execute|compile)/i,
  /blocked by csp/i,
];

const NETWORK_PATTERNS = [
  /failed to fetch/i,
  /network/i,
  /load failed/i,
  /script load failed/i,
  /err_/i,
  /404|403|502|503/,
];

/** 모델 리소스 로딩·실행과 실제로 관련된 CSP directive만 정책 근거로 본다.
 * img-src 등 무관한 위반이 같은 시점에 발생해도 모델 실패 원인으로
 * 단정하지 않는다. "Load failed" 문자열만으로는 정책 차단이 아니다. */
export const MODEL_RELEVANT_CSP_DIRECTIVES = [
  "script-src",
  "script-src-elem",
  "connect-src",
  "worker-src",
  "child-src",
  "default-src",
];

/**
 * 실패 종류 분류. 관련 CSP 위반 이벤트가 관측됐을 때만 정책 차단으로
 * 본다. 오류 메시지 패턴은 보조 근거일 뿐이며, 어느 쪽으로도 확정할
 * 수 없으면 runtime으로 둔다(원인 단정 금지).
 */
export function classifyModelFailure(input: {
  stage: ModelStage;
  message: string;
  timedOut: boolean;
  cspViolationObserved: boolean;
  /** 이번 시도 중 관측된 CSP 위반 directive 목록 (있으면 관련성 판정) */
  cspDirectives?: string[];
  wasmSupported: boolean;
}): ModelFailureKind {
  if (!input.wasmSupported) return "unsupported";
  const relevantCsp =
    input.cspDirectives != null
      ? input.cspDirectives.some((d) =>
          MODEL_RELEVANT_CSP_DIRECTIVES.some((r) => d.startsWith(r)),
        )
      : input.cspViolationObserved;
  if (relevantCsp) return "policy";
  if (input.timedOut) return "timeout";
  if (POLICY_PATTERNS.some((p) => p.test(input.message))) return "policy";
  if (input.stage === "inference") return "inference";
  if (NETWORK_PATTERNS.some((p) => p.test(input.message))) return "network";
  // 스크립트/자산 단계의 무명 실패는 대부분 네트워크·정책 차단이다.
  // 정책 근거가 없으므로 network로 분류하되 진단에 stage를 남긴다.
  if (input.stage === "runtime-script" || input.stage === "wasm-loader") {
    return "network";
  }
  return "runtime";
}

export interface ModelFailureGuidance {
  title: string;
  body: string;
  /** 같은 사진으로 재시도할 가치가 있는지 */
  retryable: boolean;
}

export function guidanceForFailure(
  kind: ModelFailureKind,
  stage: ModelStage,
): ModelFailureGuidance {
  switch (kind) {
    case "network":
      return {
        title: "분석 모델을 가져오지 못했어요",
        body: "네트워크가 불안정해 모델 파일을 받지 못했어요. 찍은 사진은 그대로 보관 중이니, 연결을 확인한 뒤 같은 사진으로 다시 분석해보세요.",
        retryable: true,
      };
    case "policy":
      return {
        title: "이 화면의 보안 정책이 분석 모델을 막고 있어요",
        body: "브라우저가 보고한 CSP 위반이 모델 로딩과 관련된 항목이라, 공유 화면의 정책이 모델 실행을 차단한 것으로 보여요. 사진은 보관 중이에요. 카카오톡 안이라면 오른쪽 위 메뉴(⋯)에서 다른 브라우저로 열어 다시 시도해보세요. 다른 브라우저에서도 같은 오류면 이 공유 환경에서는 사진 분석을 지원하지 못해요. 개발자 탭의 진단 JSON을 전달하면 원인 확정에 도움이 돼요.",
        retryable: true,
      };
    case "timeout":
      return {
        title: "분석 모델 준비가 너무 오래 걸려요",
        body: "모델 초기화가 제한 시간을 넘겼어요. 사진은 보관 중이니 같은 사진으로 다시 분석해보세요. 반복되면 다른 브라우저에서 열어보세요.",
        retryable: true,
      };
    case "unsupported":
      return {
        title: "이 브라우저에서는 얼굴 분석을 실행할 수 없어요",
        body: "이 브라우저가 WebAssembly를 지원하지 않아 분석 모델을 실행할 수 없어요. 최신 Chrome·Safari에서 열어주세요.",
        retryable: false,
      };
    case "inference":
      return {
        title: "사진 분석 중 문제가 생겼어요",
        body: "모델은 준비됐지만 이 사진 분석이 끝나지 않았어요. 같은 사진으로 다시 분석하거나 다른 사진을 선택해주세요.",
        retryable: true,
      };
    default:
      return {
        title: "분석 모델 초기화에 실패했어요",
        body: `모델 초기화 단계(${stage})에서 실패했어요. 사진은 보관 중이니 같은 사진으로 다시 분석해보세요. 반복되면 개발자 평가 탭의 진단 정보를 확인해주세요.`,
        retryable: true,
      };
  }
}

/**
 * 번들 자산 URL 정규화. Bun 버전에 따라 file import URL이
 * "/<파일명>"(1.3.10)으로 생성되기도 하고 "/assets/<파일명>"(1.4.4)
 * 으로 생성되기도 하는데, 실제 파일은 항상 /assets/ 아래 배포된다.
 * 루트 경로로 fetch하면 SPA fallback HTML을 받아 모델 초기화가
 * 실패하므로(2026-12-25 맥 Chrome 실측) 루트 경로 번들 자산을
 * /assets/로 보정한다. 이미 /assets/인 경우와 외부 URL·blob·data는
 * 그대로 둔다.
 */
export function normalizeBundledAssetUrl(url: string): string {
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(url)) return url; // http(s)://, //
  if (/^(?:blob|data):/i.test(url)) return url;
  if (url.startsWith("/assets/")) return url;
  if (/^\/[^/]+$/.test(url)) return `/assets${url}`;
  if (/^\.?\/?[^/]+$/.test(url)) {
    return `/assets/${url.replace(/^\.?\//, "")}`;
  }
  return url;
}

/**
 * locateFile 매핑: 번들 자산 URL이 있으면 그쪽을, 없으면 fallback
 * 베이스(CDN) 경로를 반환한다. 파일명만으로 매칭해 버전 불일치를
 * 막는다(자산은 같은 패키지 버전에서 함께 번들된다).
 */
export function buildLocateFile(
  assetUrls: Record<string, string>,
  fallbackBase: string | null,
): (file: string) => string {
  return (file: string) => {
    const bundled = assetUrls[file];
    if (bundled) return bundled;
    if (fallbackBase) return fallbackBase + file;
    return file;
  };
}

/**
 * 단일 초기화 보장: 동시 호출은 같은 Promise를 공유하고, 실패하면
 * 다음 호출에서 재시도할 수 있게 비운다. 성공 결과는 캐시한다.
 */
export function createSingleFlight<T>(factory: () => Promise<T>): {
  run: () => Promise<T>;
  started: () => boolean;
  reset: () => void;
} {
  let pending: Promise<T> | null = null;
  let settled = false;
  return {
    run: () => {
      if (!pending) {
        settled = false;
        // factory 동기 throw도 rejected promise로 통일한다
        let started: Promise<T>;
        try {
          started = factory();
        } catch (err) {
          started = Promise.reject(err);
        }
        pending = started.then(
            (v) => {
              settled = true;
              return v;
            },
            (err: unknown) => {
              settled = true;
              pending = null;
              throw err;
            },
          );
      }
      return pending;
    },
    started: () => pending != null,
    reset: () => {
      // 진행 중 reset은 두 번째 초기화를 병렬로 시작시켜 중복 로딩을
      // 만들므로, 완료된 캐시만 비운다. 실패는 이미 비워져 재시도 가능.
      if (settled) {
        pending = null;
        settled = false;
      }
    },
  };
}
