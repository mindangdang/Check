// 학습형 inference 프론트 클라이언트.
//
// 동의 분리: 채점 전송 동의(scoring-transmission-v1)는 AI 맞춤
// 스타일링(Vision) 동의와 별개다. 동의 없이는 사진이 전송되지 않는다.
// 검증된 모델이 채점 가능(inferenceScoringReady)하고 결과가 ok이면
// canonical 점수가 대표 점수·기록·문구·공유 카드에 일관 적용된다.
// 그 외에는 legacy 점수를 대체하지 않고 별도 카드로만 표시한다.
// model_unavailable이면 score는 null이며 가짜 점수를 만들지 않는다.

export const SCORING_CONSENT_VERSION = "scoring-transmission-v1";

export interface InferenceResult {
  status: string;
  imageSha256?: string;
  score: number | null;
  reason?: string | null;
  model?: { modelVersion?: string | null; encoderId?: string | null };
  timing?: { totalMs?: number };
}

interface RuntimeConfig {
  inferenceEnabled?: boolean;
  inferenceScoringReady?: boolean;
  inferenceConsentVersion?: string;
  apiBaseUrl?: string;
}

function config(): RuntimeConfig {
  return (
    (globalThis as { __OEMO_CONFIG__?: RuntimeConfig }).__OEMO_CONFIG__ ?? {}
  );
}

export function inferenceEnabled(): boolean {
  return config().inferenceEnabled === true;
}

/** 검증된 학습형 모델이 채점 가능한 상태인지 (config.js snapshot).
 * true인 일반 채점에서는 canonical 점수가 대표 점수가 되고 VLM을
 * 자동 호출하지 않는다. config가 없으면 false (legacy 경로). */
export function inferenceScoringReady(): boolean {
  return config().inferenceScoringReady === true;
}

export function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  try {
    const token = localStorage.getItem("oemocekeu.accessToken");
    const staging = localStorage.getItem("oemocekeu.stagingToken");
    if (token) headers.authorization = `Bearer ${token}`;
    if (staging) headers["x-staging-token"] = staging;
  } catch {
    /* localStorage 불가 환경: 쿠키/세션 경로에 맡긴다 */
  }
  return headers;
}

function apiBase(): string {
  return (config().apiBaseUrl ?? "").replace(/\/$/, "");
}

/** 캔버스를 긴 변 1024px 이하 JPEG base64로 축소한다. */
export function canvasToJpegBase64(
  canvas: HTMLCanvasElement,
  maxEdge = 1024,
  quality = 0.85,
): { dataBase64: string; width: number; height: number } | null {
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(canvas, 0, 0, w, h);
  const url = out.toDataURL("image/jpeg", quality);
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  return { dataBase64: url.slice(comma + 1), width: w, height: h };
}

export interface AnalyzeArgs {
  measurementId: string;
  canvas: HTMLCanvasElement;
  image?: ReturnType<typeof canvasToJpegBase64>;
  /** extraction.box (캔버스 픽셀 좌표) */
  box: { x0: number; x1: number; y0: number; y1: number };
  gender: "male" | "female" | null;
  localFeatures: Record<string, number | null>;
}

export async function analyzeInference(
  args: AnalyzeArgs,
): Promise<InferenceResult> {
  const img = args.image ?? canvasToJpegBase64(args.canvas);
  if (!img) throw new Error("이미지 인코딩에 실패했어요.");
  const sx = img.width / args.canvas.width;
  const sy = img.height / args.canvas.height;
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const headBbox = {
    x0: clamp01((args.box.x0 * sx) / img.width),
    y0: clamp01((args.box.y0 * sy) / img.height),
    x1: clamp01((args.box.x1 * sx) / img.width),
    y1: clamp01((args.box.y1 * sy) / img.height),
  };
  const res = await fetch(`${apiBase()}/api/inference/analyze`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      measurementId: args.measurementId,
      consent: true,
      consentVersion:
        config().inferenceConsentVersion ?? SCORING_CONSENT_VERSION,
      image: { mimeType: "image/jpeg", dataBase64: img.dataBase64 },
      headBbox,
      gender: args.gender,
      localFeatures: args.localFeatures,
    }),
  });
  const body = (await res.json().catch(() => null)) as {
    result?: InferenceResult;
    error?: string;
  } | null;
  if (body?.result) return body.result;
  throw new Error(body?.error ?? `학습형 분석 요청이 실패했어요 (${res.status}).`);
}

export async function inferenceHealth(): Promise<Record<string, unknown>> {
  const res = await fetch(`${apiBase()}/api/inference/health`, {
    headers: authHeaders(),
  });
  const body = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!res.ok || !body) throw new Error(`health 조회 실패 (${res.status})`);
  return body;
}

export async function activateArtifact(
  artifactJson: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${apiBase()}/api/inference/activate`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ artifactJson }),
  });
  const body = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!res.ok || !body) {
    throw new Error(
      typeof body?.error === "string"
        ? body.error
        : `활성화 실패 (${res.status})`,
    );
  }
  return body;
}

export async function rollbackArtifact(): Promise<Record<string, unknown>> {
  const res = await fetch(`${apiBase()}/api/inference/activate`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ rollback: true }),
  });
  const body = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!res.ok || !body) {
    throw new Error(
      typeof body?.error === "string"
        ? body.error
        : `rollback 실패 (${res.status})`,
    );
  }
  return body;
}
