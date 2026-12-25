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

function wasmSupported(): boolean {
  return typeof WebAssembly !== "undefined" && typeof WebAssembly.instantiate === "function";
}

function wasmSimdSupported(): boolean | null {
  if (!wasmSupported()) return null;
  try {
    // wasm-feature-detect의 SIMD probe 모듈
    return WebAssembly.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10,
        10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
      ]),
    );
  } catch {
    return null;
  }
}

function webglSupported(): boolean | null {
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return null;
  }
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
  saveModelDiagnostics();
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

function loadScript(src: string, source: ModelSource): Promise<void> {
  const rec: ModelResourceRecord = {
    file: "face_mesh.js",
    stage: "runtime-script",
    source,
    requested: source === "bundled" ? "face_mesh.js (bundled)" : src,
    durationMs: null,
    outcome: "requested",
    error: null,
  };
  resources.push(rec);
  const t0 = performance.now();
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () =>
        reject(new Error(`script load failed: ${rec.requested}`));
      document.head.appendChild(s);
    }),
    SCRIPT_TIMEOUT_MS,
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
      throw err;
    },
  );
}

async function initFromSource(
  source: ModelSource,
  scriptUrl: string,
  locateFile: (file: string) => string,
): Promise<FaceMeshInstance> {
  currentSource = source;
  setState("LOADING_RUNTIME", "runtime-script");
  await loadScript(scriptUrl, source);
  const FaceMeshCtor = window.FaceMesh;
  if (!FaceMeshCtor) {
    throw new Error("FaceMesh global missing after script load");
  }
  setState("LOADING_RUNTIME", "construct");
  const fm = new FaceMeshCtor({
    locateFile: (file: string) => {
      const stage = stageForFile(file);
      setState(stateForStage(stage), stage);
      resources.push({
        file,
        stage,
        source,
        requested:
          source === "bundled" ? `${file} (bundled)` : locateFile(file),
        durationMs: null,
        outcome: "requested",
        error: null,
      });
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
    if (pendingResolve) {
      const r = pendingResolve;
      pendingResolve = null;
      r(results);
    }
  });
  await withTimeout(fm.initialize(), INIT_TIMEOUT_MS, "model initialize");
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

  let lastFailure: ModelLoadError | null = null;
  for (const step of plan) {
    const attemptStart = performance.now();
    const cspBefore = cspViolations.length;
    try {
      const fm = await initFromSource(step.source, step.scriptUrl, step.locateFile);
      fillResourceTimings();
      initDurationMs =
        initStartedAt != null
          ? Math.round(performance.now() - initStartedAt)
          : null;
      attempts.push({
        source: step.source,
        startedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - attemptStart),
        outcome: "ready",
        stage: "backend-init",
        kind: null,
        error: null,
      });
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
      attempts.push({
        source: step.source,
        startedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - attemptStart),
        outcome: "failed",
        stage,
        kind,
        error: message,
      });
      lastError = message;
      lastFailure = new ModelLoadError(message, kind, stage);
      saveModelDiagnostics();
      // 정책 차단은 CDN으로 바꿔도 풀리지 않을 가능성이 높지만,
      // 번들 자산 경로만 막힌 경우를 위해 fallback은 계속 시도한다.
    }
  }
  const failure =
    lastFailure ?? new ModelLoadError("model init failed", "runtime", "unknown");
  setState(stateForFailure(failure.kind), failure.stage);
  throw failure;
}

const flight = createSingleFlight(initFaceMesh);
let pendingResolve: ((results: FaceMeshResults) => void) | null = null;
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
  try {
    const landmarks = await withTimeout(
      new Promise<Landmark[][]>((resolve, reject) => {
        pendingResolve = (results) => resolve(results.multiFaceLandmarks ?? []);
        fm.send({ image: canvas }).catch((err: unknown) => {
          pendingResolve = null;
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      }),
      SEND_TIMEOUT_MS,
      "landmark inference",
    );
    lastInferenceMs = Math.round(performance.now() - t0);
    saveModelDiagnostics();
    return landmarks;
  } catch (err) {
    pendingResolve = null;
    if (err instanceof ModelLoadError) throw err;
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
