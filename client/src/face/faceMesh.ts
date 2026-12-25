/* MediaPipe Face Mesh 모델 로딩 (기기 내 분석, 사진 전송 없음).
 *
 * 모델 리소스 공급 순서 (버전 0.4.1633559619 고정):
 * 1. 앱과 함께 번들된 자산 (same-origin) — 공유 페이지·인앱 브라우저의
 *    외부 CDN 차단(CSP connect-src/script-src 등)에 영향받지 않는다.
 * 2. jsdelivr CDN, 3. unpkg CDN (번들 자산 로딩 실패 시 fallback).
 *
 * JS뿐 아니라 WASM loader/binary, packed assets(.data), graph
 * (.binarypb)까지 같은 패키지 버전의 파일을 locateFile로 매핑해
 * 버전 불일치를 막는다. 사진과 랜드마크는 브라우저 밖으로 나가지
 * 않는다.
 *
 * 상태 머신·실패 분류는 modelCore.ts, 진단은 localStorage에 마지막
 * 1건만 저장한다(사진·프레임 미포함). */

import type { Landmark } from "./extract";
import {
  buildLocateFile,
  classifyModelFailure,
  createSingleFlight,
  stageForFile,
  stateForFailure,
  stateForStage,
  type ModelAttemptRecord,
  type ModelDiagnostics,
  type ModelFailureKind,
  type ModelResourceRecord,
  type ModelSource,
  type ModelStage,
  type ModelState,
} from "./modelCore";

// 플랫폼 빌드는 JS 번들을 1개만 허용해 로더 JS를 별도 자산 파일로
// 배포할 수 없다. 그래서:
// - face_mesh.js 런타임과 WASM/packed 로더 JS는 텍스트로 인라인해
//   blob URL로 제공한다 (패키지 sideEffects 선언 때문에 코드 import는
//   tree-shaking으로 제거됨을 빌드에서 확인)
//   (MediaPipe가 locateFile URL을 script 태그로 로딩한다)
// - WASM binary·packed data·graph는 same-origin 자산 파일로 배포한다
import faceMeshText from "@mediapipe/face_mesh/face_mesh.js" with { type: "text" };
import packedLoaderText from "@mediapipe/face_mesh/face_mesh_solution_packed_assets_loader.js" with { type: "text" };
import simdLoaderText from "@mediapipe/face_mesh/face_mesh_solution_simd_wasm_bin.js" with { type: "text" };
import wasmLoaderText from "@mediapipe/face_mesh/face_mesh_solution_wasm_bin.js" with { type: "text" };
import packedDataUrl from "@mediapipe/face_mesh/face_mesh_solution_packed_assets.data" with { type: "file" };
import simdWasmUrl from "@mediapipe/face_mesh/face_mesh_solution_simd_wasm_bin.wasm" with { type: "file" };
import wasmUrl from "@mediapipe/face_mesh/face_mesh_solution_wasm_bin.wasm" with { type: "file" };
import graphUrl from "@mediapipe/face_mesh/face_mesh.binarypb" with { type: "file" };

const blobUrlCache = new Map<string, string>();
function blobUrlFor(file: string, text: string): string {
  let url = blobUrlCache.get(file);
  if (!url) {
    url = URL.createObjectURL(
      new Blob([text], { type: "text/javascript" }),
    );
    blobUrlCache.set(file, url);
  }
  return url;
}

const MODEL_VERSION = "0.4.1633559619";

function bundledAssets(): Record<string, string> {
  return {
    "face_mesh_solution_packed_assets_loader.js": blobUrlFor(
      "face_mesh_solution_packed_assets_loader.js",
      packedLoaderText,
    ),
    "face_mesh_solution_packed_assets.data": packedDataUrl,
    "face_mesh_solution_simd_wasm_bin.js": blobUrlFor(
      "face_mesh_solution_simd_wasm_bin.js",
      simdLoaderText,
    ),
    "face_mesh_solution_simd_wasm_bin.wasm": simdWasmUrl,
    "face_mesh_solution_wasm_bin.js": blobUrlFor(
      "face_mesh_solution_wasm_bin.js",
      wasmLoaderText,
    ),
    "face_mesh_solution_wasm_bin.wasm": wasmUrl,
    "face_mesh.binarypb": graphUrl,
  };
}

const CDN_SOURCES: { source: ModelSource; base: string }[] = [
  {
    source: "jsdelivr",
    base: `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@${MODEL_VERSION}/`,
  },
  {
    source: "unpkg",
    base: `https://unpkg.com/@mediapipe/face_mesh@${MODEL_VERSION}/`,
  },
];

const SCRIPT_TIMEOUT_MS = 20000;
const INIT_TIMEOUT_MS = 45000;
const SEND_TIMEOUT_MS = 30000;
/** 전체 초기화 예산: 소스별 timeout 합산으로 최악 195초까지 늘어지지
 * 않게 한다 (CAM-08). 예산을 넘기면 남은 소스는 시도하지 않는다. */
const INIT_BUDGET_MS = 60000;
const MAX_ATTEMPT_RECORDS = 12;
const MAX_RESOURCE_RECORDS = 60;
const MAX_CSP_RECORDS = 20;

interface FaceMeshResults {
  multiFaceLandmarks?: Landmark[][];
}

interface FaceMeshInstance {
  setOptions(options: Record<string, unknown>): void;
  onResults(callback: (results: FaceMeshResults) => void): void;
  initialize(): Promise<void>;
  send(input: { image: HTMLCanvasElement }): Promise<void>;
  close?: () => Promise<void>;
}

declare global {
  interface Window {
    FaceMesh?: new (options: {
      locateFile: (file: string) => string;
    }) => FaceMeshInstance;
  }
}

export class ModelLoadError extends Error {
  readonly kind: ModelFailureKind;
  readonly stage: ModelStage;
  constructor(message: string, kind: ModelFailureKind, stage: ModelStage) {
    super(message);
    this.name = "ModelLoadError";
    this.kind = kind;
    this.stage = stage;
  }
}

/* ---------- 환경 probe ---------- */

// 환경 probe는 한 번만 계산한다. 특히 WebGL probe는 호출마다
// 컨텍스트를 생성하므로 진단 저장 hot path에서 반복하면 안 된다 (CAM-04).
let wasmCache: boolean | null = null;
let simdCache: boolean | null | undefined;
let webglCache: boolean | null | undefined;

function wasmSupported(): boolean {
  if (wasmCache == null) {
    wasmCache =
      typeof WebAssembly !== "undefined" &&
      typeof WebAssembly.instantiate === "function";
  }
  return wasmCache;
}

function wasmSimdSupported(): boolean | null {
  if (simdCache !== undefined) return simdCache;
  if (!wasmSupported()) {
    simdCache = null;
    return simdCache;
  }
  try {
    // wasm-feature-detect의 SIMD probe 모듈
    simdCache = WebAssembly.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10,
        10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
      ]),
    );
  } catch {
    simdCache = null;
  }
  return simdCache;
}

function webglSupported(): boolean | null {
  if (webglCache !== undefined) return webglCache;
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!gl) {
      webglCache = false;
      return webglCache;
    }
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    webglCache = true;
  } catch {
    webglCache = null;
  }
  return webglCache;
}

/* ---------- 진단 기록 ---------- */

const DIAG_KEY = "oemo-model-diagnostics";

let modelState: ModelState = "UNINITIALIZED";
let currentStage: ModelStage = "unknown";
let currentSource: ModelSource | null = null;
let initStartedAt: number | null = null;
let initDurationMs: number | null = null;
let lastInferenceMs: number | null = null;
let lastError: string | null = null;
const attempts: ModelAttemptRecord[] = [];
const resources: ModelResourceRecord[] = [];
const cspViolations: { directive: string; blocked: string }[] = [];
let cspListenerInstalled = false;

function installCspListener(): void {
  if (cspListenerInstalled || typeof document === "undefined") return;
  cspListenerInstalled = true;
  document.addEventListener("securitypolicyviolation", (e) => {
    // 내부 게이트웨이 URL을 그대로 남기지 않는다: 파일명/키워드만 기록
    const blocked = e.blockedURI || "unknown";
    const tail = blocked.split("/").pop() ?? blocked;
    cspViolations.push({
      directive: e.violatedDirective || e.effectiveDirective || "unknown",
      blocked: tail.slice(0, 120),
    });
    if (cspViolations.length > MAX_CSP_RECORDS) cspViolations.shift();
    saveModelDiagnostics();
  });
}

export function getModelState(): ModelState {
  return modelState;
}

export function getModelDiagnostics(): ModelDiagnostics {
  return {
    at: new Date().toISOString(),
    modelVersion: MODEL_VERSION,
    state: modelState,
    stage: currentStage,
    source: currentSource,
    wasmSupported: wasmSupported(),
    wasmSimdSupported: wasmSimdSupported(),
    webglSupported: webglSupported(),
    cspViolations: [...cspViolations],
    attempts: [...attempts],
    resources: [...resources],
    initDurationMs,
    lastInferenceMs,
    lastError,
  };
}

function saveModelDiagnostics(): void {
  try {
    window.localStorage.setItem(DIAG_KEY, JSON.stringify(getModelDiagnostics()));
  } catch {
    /* 저장 실패 무시 */
  }
}

export function loadModelDiagnostics(): ModelDiagnostics | null {
  if (modelState !== "UNINITIALIZED" || attempts.length > 0) {
    return getModelDiagnostics();
  }
  try {
    const raw = window.localStorage.getItem(DIAG_KEY);
    return raw ? (JSON.parse(raw) as ModelDiagnostics) : null;
  } catch {
    return null;
  }
}

function setState(state: ModelState, stage: ModelStage): void {
  modelState = state;
  currentStage = stage;
  // 로딩 중간 단계마다 localStorage에 쓰지 않는다 (CAM-04 hot path).
  // 최종 상태(READY/FAILED/UNSUPPORTED)에서만 저장한다.
  if (
    state === "READY" || state === "UNSUPPORTED" ||
    state.startsWith("FAILED")
  ) {
    saveModelDiagnostics();
  }
}
function pushBounded<T>(arr: T[], item: T, max: number): void {
  arr.push(item);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

/** PerformanceResourceTiming으로 요청된 리소스의 실제 소요/결과를 채운다.
 * HTTP status·Content-Type은 브라우저가 노출하지 않아 unknown으로 남는다. */
function fillResourceTimings(): void {
  try {
    const entries = performance.getEntriesByType("resource");
    for (const rec of resources) {
      if (rec.outcome !== "requested") continue;
      const stem = rec.file.replace(/\.[^.]+$/, "");
      const entry = entries.find((en) => en.name.includes(stem));
      if (entry) {
        rec.durationMs = Math.round(entry.duration);
        rec.outcome = entry.duration > 0 ? "loaded" : "unknown";
      }
    }
  } catch {
    /* timing 미지원 환경 */
  }
}

/* ---------- 로딩 ---------- */

// 추론 세대 관리 (CAM-03): pending은 인스턴스와 묶이고, 타임아웃 시
// 인스턴스를 무효화해 늦은 onResults가 다음 분석을 resolve하지 못한다.
let activeInstance: FaceMeshInstance | null = null;
let pending: {
  id: number;
  instance: FaceMeshInstance;
  resolve: (results: FaceMeshResults) => void;
} | null = null;
let inferenceSeq = 0;

class TimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new TimeoutError(`${label} timeout (${ms}ms)`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function loadScript(
  src: string,
  source: ModelSource,
  timeoutMs: number = SCRIPT_TIMEOUT_MS,
): Promise<void> {
  const rec: ModelResourceRecord = {
    file: "face_mesh.js",
    stage: "runtime-script",
    source,
    requested: source === "bundled" ? "face_mesh.js (bundled)" : src,
    durationMs: null,
    outcome: "requested",
    error: null,
  };
  pushBounded(resources, rec, MAX_RESOURCE_RECORDS);
  const t0 = performance.now();
  let scriptEl: HTMLScriptElement | null = null;
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      scriptEl = s;
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () =>
        reject(new Error(`script load failed: ${rec.requested}`));
      document.head.appendChild(s);
    }),
    Math.max(1, timeoutMs),
    "model script load",
  ).then(
    () => {
      rec.durationMs = Math.round(performance.now() - t0);
      rec.outcome = "loaded";
    },
    (err: unknown) => {
      rec.durationMs = Math.round(performance.now() - t0);
      rec.outcome = "failed";
      rec.error = err instanceof Error ? err.message : String(err);
      // 실패·타임아웃한 script가 늦게 로딩돼 다음 시도의 전역을
      // 덮지 않게 제거한다 (script 누적 방지 포함).
      if (scriptEl) {
        scriptEl.onload = null;
        scriptEl.onerror = null;
        scriptEl.remove();
      }
      throw err;
    },
  );
}

async function initFromSource(
  source: ModelSource,
  scriptUrl: string,
  locateFile: (file: string) => string,
  deadlineMs: number,
): Promise<FaceMeshInstance> {
  const remaining = () => deadlineMs - performance.now();
  if (remaining() <= 0) throw new TimeoutError("model init budget exceeded");
  currentSource = source;
  setState("LOADING_RUNTIME", "runtime-script");
  await loadScript(scriptUrl, source, Math.min(SCRIPT_TIMEOUT_MS, remaining()));
  const FaceMeshCtor = window.FaceMesh;
  if (!FaceMeshCtor) {
    throw new Error("FaceMesh global missing after script load");
  }
  setState("LOADING_RUNTIME", "construct");
  const fm = new FaceMeshCtor({
    locateFile: (file: string) => {
      const stage = stageForFile(file);
      setState(stateForStage(stage), stage);
      pushBounded(resources, {
        file,
        stage,
        source,
        requested:
          source === "bundled" ? `${file} (bundled)` : locateFile(file),
        durationMs: null,
        outcome: "requested",
        error: null,
      }, MAX_RESOURCE_RECORDS);
      return locateFile(file);
    },
  });
  fm.setOptions({
    maxNumFaces: 2,
    refineLandmarks: true,
    minDetectionConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  fm.onResults((results) => {
    // 무효화된(타임아웃·교체된) 인스턴스의 늦은 결과는 버린다 (CAM-03)
    if (fm !== activeInstance) return;
    if (pending && pending.instance === fm) {
      const r = pending.resolve;
      pending = null;
      r(results);
    }
  });
  try {
    await withTimeout(
      fm.initialize(),
      Math.max(1, Math.min(INIT_TIMEOUT_MS, remaining())),
      "model initialize",
    );
  } catch (err) {
    void fm.close?.().catch(() => undefined);
    throw err;
  }
  activeInstance = fm;
  return fm;
}

async function initFaceMesh(): Promise<FaceMeshInstance> {
  installCspListener();
  if (!wasmSupported()) {
    setState("UNSUPPORTED", "unknown");
    throw new ModelLoadError(
      "WebAssembly not supported in this browser",
      "unsupported",
      "unknown",
    );
  }
  initStartedAt = performance.now();
  const plan: {
    source: ModelSource;
    scriptUrl: string;
    locateFile: (file: string) => string;
  }[] = [
    {
      source: "bundled",
      scriptUrl: blobUrlFor("face_mesh.js", faceMeshText),
      locateFile: buildLocateFile(bundledAssets(), null),
    },
    ...CDN_SOURCES.map((cdn) => ({
      source: cdn.source,
      scriptUrl: cdn.base + "face_mesh.js",
      locateFile: buildLocateFile({}, cdn.base),
    })),
  ];

  let primaryFailure: ModelLoadError | null = null;
  let lastFailure: ModelLoadError | null = null;
  const deadlineMs = performance.now() + INIT_BUDGET_MS;
  for (const step of plan) {
    if (performance.now() >= deadlineMs) break;
    const attemptStart = performance.now();
    const cspBefore = cspViolations.length;
    try {
      const fm = await initFromSource(
        step.source, step.scriptUrl, step.locateFile, deadlineMs,
      );
      fillResourceTimings();
      initDurationMs =
        initStartedAt != null
          ? Math.round(performance.now() - initStartedAt)
          : null;
      pushBounded(attempts, {
        source: step.source,
        startedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - attemptStart),
        outcome: "ready",
        stage: "backend-init",
        kind: null,
        error: null,
      }, MAX_ATTEMPT_RECORDS);
      lastError = null;
      setState("READY", "backend-init");
      return fm;
    } catch (err) {
      fillResourceTimings();
      const message = err instanceof Error ? err.message : String(err);
      const stage = currentStage;
      const kind = classifyModelFailure({
        stage,
        message,
        timedOut: err instanceof TimeoutError,
        cspViolationObserved: cspViolations.length > cspBefore,
        cspDirectives: cspViolations.slice(cspBefore).map((v) => v.directive),
        wasmSupported: wasmSupported(),
      });
      pushBounded(attempts, {
        source: step.source,
        startedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - attemptStart),
        outcome: "failed",
        stage,
        kind,
        error: message,
      }, MAX_ATTEMPT_RECORDS);
      lastError = message;
      lastFailure = new ModelLoadError(message, kind, stage);
      // 1차(bundled) 실패 원인을 최종 오류로 보고한다. CDN fallback
      // 실패가 1차 원인을 덮어 진단이 왜곡되지 않게 한다 (CAM-01).
      if (!primaryFailure) primaryFailure = lastFailure;
      saveModelDiagnostics();
      // 정책 차단은 CDN으로 바꿔도 풀리지 않을 가능성이 높지만,
      // 번들 자산 경로만 막힌 경우를 위해 fallback은 계속 시도한다.
    }
  }
  const failure =
    primaryFailure ?? lastFailure ??
    new ModelLoadError("model init failed", "runtime", "unknown");
  setState(stateForFailure(failure.kind), failure.stage);
  throw failure;
}

const flight = createSingleFlight(initFaceMesh);
let detectQueue: Promise<unknown> = Promise.resolve();

export function modelLoadStarted(): boolean {
  return flight.started();
}

/** 버튼 hover/focus/touch 시 lazy preload (페이지 로드 시 강제 다운로드 안 함) */
export function preloadModel(): void {
  void flight.run().catch(() => undefined);
}

async function detectOnce(canvas: HTMLCanvasElement): Promise<Landmark[][]> {
  const fm = await flight.run();
  const t0 = performance.now();
  const cspBefore = cspViolations.length;
  const id = ++inferenceSeq;
  try {
    const landmarks = await withTimeout(
      new Promise<Landmark[][]>((resolve, reject) => {
        pending = {
          id,
          instance: fm,
          resolve: (results) => resolve(results.multiFaceLandmarks ?? []),
        };
        fm.send({ image: canvas }).catch((err: unknown) => {
          // 자기 세대 pending만 정리한다 (다음 분석 resolver 보호)
          if (pending?.id === id) pending = null;
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      }),
      SEND_TIMEOUT_MS,
      "landmark inference",
    );
    lastInferenceMs = Math.round(performance.now() - t0);
    // 성공한 추론마다 localStorage에 쓰지 않는다 (CAM-04 hot path).
    // lastInferenceMs는 메모리 진단(getModelDiagnostics)에만 반영된다.
    return landmarks;
  } catch (err) {
    if (pending?.id === id) pending = null;
    if (err instanceof ModelLoadError) throw err;
    // 타임아웃·send 실패 후에는 인스턴스 내부 큐에 늦은 결과가 남을
    // 수 있으므로 인스턴스를 폐기하고 다음 호출에서 재초기화한다.
    if (activeInstance === fm) activeInstance = null;
    flight.reset();
    void fm.close?.().catch(() => undefined);
    const message = err instanceof Error ? err.message : String(err);
    const kind = classifyModelFailure({
      stage: "inference",
      message,
      timedOut: err instanceof TimeoutError,
      cspViolationObserved: cspViolations.length > cspBefore,
      cspDirectives: cspViolations.slice(cspBefore).map((v) => v.directive),
      wasmSupported: wasmSupported(),
    });
    lastError = message;
    saveModelDiagnostics();
    throw new ModelLoadError(message, kind, "inference");
  }
}

/** 동시 호출을 직렬화해 onResults 콜백 경합을 방지한다.
 * 사진 파일 분석은 getUserMedia·video element와 무관하게 이 경로만 쓴다. */
export function detectLandmarks(
  canvas: HTMLCanvasElement,
): Promise<Landmark[][]> {
  const run = detectQueue.then(
    () => detectOnce(canvas),
    () => detectOnce(canvas),
  );
  detectQueue = run.catch(() => undefined);
  return run;
}
