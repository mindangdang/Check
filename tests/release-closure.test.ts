// Release closure 작업1 회귀 테스트:
// - 검증된 학습형 모델 활성화(scoringReady) 시 canonical 점수가 대표
//   점수·기록·평가 문구·공유 카드에 일관 적용된다.
// - 일반 채점에서 VLM 자동 호출은 0회다 (명시적 요청 경로만 유지).
// 실모델·실제공자 검증이 아니다: worker는 protocol만 흉내 내는 fake다.

import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { createApp } = await import("../standalone/app");
const { Actions } = await import("../server/src/actions");
import { openUserDb } from "../standalone/db";
import {
  ALGORITHM_VERSION,
  CALIBRATION_VERSION,
  CONFIG_VERSION,
  FEATURE_KEYS,
  FEATURE_SCHEMA_VERSION,
  MODEL_VERSION,
  buildFaceScoreResult,
  measuredFromLegacy,
  visualFromLegacy,
} from "../server/src/shared/scoring";
import { verdictBandFor, verdictTextFor } from "../server/src/shared/verdict";
import {
  initialVisionJobState,
  visionJobReducer,
} from "../server/src/shared/vision";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const migrationsDir = join(root, "drizzle");
const TOKEN = "release-closure-token-0123456789";

/* ---------- saveCheck canonical 적용 ---------- */

const baseFeatures = {
  cheekWidthRatio: 0.72, lowerFaceWidth: 1.45, jawSharpness: 0.5,
  eyeOpenness: 0.3, redness: 2, skinUniformity: -6, glossDeviation: 0,
  underEyeDiff: 5, eyeContour: 0.3, skinTexture: 0.3,
  symmetryError: 0.035, rednessAreaRatio: 0.02, rednessIntensity: 3,
  blemishAreaRatio: 0.015,
};
const baseVisual = {
  skinUniformity: -4, eyeVitality: 0.29, facialBalance: -0.03,
  contour: 0.6, skinTexture: -0.25, localVariation: -2.5, glossOptimal: -2,
};
const conf = Object.fromEntries(FEATURE_KEYS.map((k) => [k, 0.9]));
const quality = { capture: 0.95, pose: 0.95, lighting: 0.95, retakeReasons: [] };

function todayKeySeoul(now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
}

function legacyResult(dateKey: string) {
  return buildFaceScoreResult({
    visual: visualFromLegacy(baseVisual),
    measured: measuredFromLegacy(baseFeatures, conf),
    quality,
    history: [],
    todayKey: dateKey,
    slot: "morning",
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function saveArgs(overrides: Record<string, unknown> = {}): any {
  const capturedAt = Date.now();
  return {
    dateKey: todayKeySeoul(capturedAt),
    slot: "morning",
    capturedAt,
    timezone: "Asia/Seoul",
    algorithmVersion: ALGORITHM_VERSION,
    featureSchemaVersion: FEATURE_SCHEMA_VERSION,
    calibrationVersion: CALIBRATION_VERSION,
    modelVersion: MODEL_VERSION,
    configVersion: CONFIG_VERSION,
    measurementId: "measure-canonical-0001",
    measured: measuredFromLegacy(baseFeatures, conf),
    visual: visualFromLegacy(baseVisual),
    quality,
    clientScore: null,
    ...overrides,
  };
}

function freshCtx(userId: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "oemo-release-closure-"));
  const { db, sqlite } = openUserDb(dataDir, migrationsDir, userId);
  const ctx = {
    viewer: { isOwner: true, museId: userId },
    db: () => db,
    invalidateQueries: () => {},
    inference: {
      complete: async () => {
        throw new Error("VLM must not be called by saveCheck");
      },
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { ctx: ctx as any, sqlite };
}

function insertCanonicalRow(
  sqlite: ReturnType<typeof freshCtx>["sqlite"],
  opts: {
    measurementId?: string;
    status?: string;
    score?: number | null;
    resultScore?: number | null;
    artifactSha256?: string | null;
    resultArtifactSha256?: string | null;
    modelVersion?: string | null;
  } = {},
) {
  const score = opts.score === undefined ? 88 : opts.score;
  const result = {
    status: opts.status ?? "ok",
    score: opts.resultScore === undefined ? score : opts.resultScore,
    model: {
      modelVersion:
        opts.modelVersion === undefined ? "learned-v9" : opts.modelVersion,
      artifactSha256:
        opts.resultArtifactSha256 === undefined
          ? "c".repeat(64)
          : opts.resultArtifactSha256,
    },
  };
  sqlite.exec(
    `INSERT INTO canonical_inference_results
       (measurement_id, payload_hash, status, score, result, model_sha256,
        artifact_sha256, created_at)
     VALUES (?, 'hash', ?, ?, ?, ?, ?, ?)`,
    [
      opts.measurementId ?? "measure-canonical-0001",
      opts.status ?? "ok",
      score,
      JSON.stringify(result),
      "b".repeat(64),
      opts.artifactSha256 === undefined
        ? "c".repeat(64)
        : opts.artifactSha256,
      Date.now(),
    ],
  );
}

describe("saveCheck canonical 적용", () => {
  test("ok 행이 있으면 canonical 점수가 대표 점수·기록이 되고 localScore는 보존된다", async () => {
    const { ctx, sqlite } = freshCtx("canonical-user");
    insertCanonicalRow(sqlite);
    const args = saveArgs({ applyCanonicalScore: true, clientScore: 88 });
    const legacy = legacyResult(args.dateKey);
    expect(legacy.score).not.toBe(88);

    const out = await Actions.saveCheck.handler(ctx, args);
    expect(out.check.score).toBe(88);
    expect(out.check.scoreKind).toBe("learned");
    expect(out.check.localScore).toBe(legacy.localScore);
    expect(out.clientScoreMismatch).toBe(false);

    // snapshot에 canonical provenance가 기록된다.
    const row = sqlite
      .query("SELECT score, snapshot FROM checks")
      .get() as { score: number; snapshot: string };
    expect(row.score).toBe(88);
    const v3 = JSON.parse(row.snapshot).v3;
    expect(v3.scoreKind).toBe("learned");
    expect(v3.canonicalScore).toBe(88);
    expect(v3.canonicalModelVersion).toBe("learned-v9");
    expect(v3.canonicalArtifactSha256).toBe("c".repeat(64));
    expect(v3.localScore).toBe(legacy.localScore);

    // 재조회(parseRow)에서도 learned 대표 점수가 유지된다.
    const listed = await Actions.listChecks.handler(ctx, { limit: 10 });
    expect(listed.checks[0]?.score).toBe(88);
    expect(listed.checks[0]?.scoreKind).toBe("learned");

    // 평가 문구는 canonical 점수 구간으로 뽑힌다.
    expect(verdictBandFor(out.check.score).key).toBe("85-92");
    const text = verdictTextFor({
      score: out.check.score,
      gender: "male",
      measurementId: args.measurementId,
    });
    expect(text.length).toBeGreaterThan(0);
    expect(verdictBandFor(legacy.score ?? 0).key).not.toBe("85-92");
  });

  test("같은 payload 재전송은 replay, 플래그가 다르면 충돌이다 (payloadHash 포함)", async () => {
    const { ctx, sqlite } = freshCtx("canonical-replay-user");
    insertCanonicalRow(sqlite);
    const args = saveArgs({ applyCanonicalScore: true, clientScore: 88 });
    const first = await Actions.saveCheck.handler(ctx, args);
    const replay = await Actions.saveCheck.handler(ctx, args);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.check.score).toBe(first.check.score);
    expect(replay.check.scoreKind).toBe("learned");

    await expect(
      Actions.saveCheck.handler(
        ctx,
        saveArgs({ applyCanonicalScore: false, capturedAt: args.capturedAt }),
      ),
    ).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  });

  test("canonical 행이 없으면 fail-closed로 거부하고 기록을 만들지 않는다", async () => {
    const { ctx, sqlite } = freshCtx("canonical-missing-user");
    // 클라이언트가 점수를 위조해 보내도 서버 행이 없으면 거부된다.
    await expect(
      Actions.saveCheck.handler(
        ctx,
        saveArgs({ applyCanonicalScore: true, clientScore: 100 }),
      ),
    ).rejects.toThrow("CANONICAL_SCORE_UNAVAILABLE");
    const n = sqlite.query("SELECT COUNT(*) AS n FROM checks").get() as {
      n: number;
    };
    expect(n.n).toBe(0);
  });

  test("status/score/artifact 불일치 행은 fail-closed로 거부한다", async () => {
    for (const [user, opts] of [
      ["canonical-bad-status", { status: "model_unavailable", score: null }],
      ["canonical-bad-score", { resultScore: 41 }],
      [
        "canonical-bad-artifact",
        { resultArtifactSha256: "d".repeat(64) },
      ],
    ] as const) {
      const { ctx, sqlite } = freshCtx(user);
      insertCanonicalRow(sqlite, opts);
      await expect(
        Actions.saveCheck.handler(
          ctx,
          saveArgs({ applyCanonicalScore: true }),
        ),
      ).rejects.toThrow("CANONICAL_SCORE_UNAVAILABLE");
    }
    // measurementId 없이 플래그만 보내도 거부한다.
    const { ctx } = freshCtx("canonical-no-id");
    await expect(
      Actions.saveCheck.handler(
        ctx,
        saveArgs({ applyCanonicalScore: true, measurementId: undefined }),
      ),
    ).rejects.toThrow("CANONICAL_SCORE_UNAVAILABLE");
  });

  test("플래그가 없으면 canonical 행이 있어도 legacy 점수를 저장한다", async () => {
    const { ctx, sqlite } = freshCtx("canonical-legacy-user");
    insertCanonicalRow(sqlite);
    const args = saveArgs({ clientScore: 100 }); // 위조 clientScore 무시
    const legacy = legacyResult(args.dateKey);
    const out = await Actions.saveCheck.handler(ctx, args);
    expect(out.check.score).toBe(legacy.score!);
    expect(out.check.scoreKind).toBe("basic");
    expect(out.clientScoreMismatch).toBe(true);
  });
});

/* ---------- scoringReady 노출 (config.js) ---------- */

const FAKE_WORKER = `
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const argVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const artifactPath = argVal("--artifact");
let modelVersion = null;
let artifactSha256 = null;
let scoringReady = false;
let reasons = ["artifact_missing"];
if (artifactPath && existsSync(artifactPath)) {
  const bytes = readFileSync(artifactPath);
  artifactSha256 = createHash("sha256").update(bytes).digest("hex");
  try {
    modelVersion = JSON.parse(bytes.toString("utf8")).manifest.modelVersion;
  } catch {}
  if (modelVersion && modelVersion.startsWith("bad-")) {
    reasons = ["artifact_bad"];
  } else if (modelVersion) {
    scoringReady = true;
    reasons = [];
  }
}
const health = {
  alive: true, ready: scoringReady, encoderReady: true, scoringReady,
  warmedUp: true, warmupMs: 1, reasons, warnings: [],
  encoderId: "clip-vit-b-32", encoderRevision: "rev-1",
  modelFile: "fake.onnx", modelSha256: "b".repeat(64), artifactSha256,
  headKind: "linear", embeddingDim: 512,
  preprocessingVersion: "clip-official-224-v1", cropVersion: "head-crop-v1",
  deploymentRestriction: null, allowResearchOnly: false,
  requestsServed: 0, uptimeMs: 0, pid: process.pid,
};
let idle = setTimeout(() => process.exit(0), 4000);
const bump = () => { clearTimeout(idle); idle = setTimeout(() => process.exit(0), 4000); };
console.log(JSON.stringify({ type: "hello", protocolVersion: 1, health }));
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  bump();
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.op === "health") {
      console.log(JSON.stringify({ id: msg.id, ok: true, result: health }));
    } else if (msg.op === "shutdown") {
      console.log(JSON.stringify({ id: msg.id, ok: true, result: null }));
      process.exit(0);
    }
  }
});
`;
const workerDir = mkdtempSync(join(tmpdir(), "oemo-release-worker-"));
const fakeWorkerPath = join(workerDir, "fake-worker.mjs");
writeFileSync(fakeWorkerPath, FAKE_WORKER);

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries
    .map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`)
    .join(",")}}`;
}

function artifactJson(modelVersion: string): string {
  const artifact: Record<string, unknown> = {
    schemaVersion: "clip-artifact-v1",
    manifest: {
      modelVersion,
      encoderId: "clip-vit-b-32",
      preprocessingVersion: "clip-official-224-v1",
      cropVersion: "head-crop-v1",
      embeddingDim: 512,
      status: "READY_FOR_ACTIVATION",
    },
    head: { kind: "linear", weights: [0.1], bias: 0 },
    calibration: { center: 0, temperature: 1 },
  };
  artifact.checksum = {
    algorithm: "SHA-256",
    value: createHash("sha256").update(stableStringify(artifact)).digest("hex"),
  };
  return JSON.stringify(artifact);
}

function inferenceApp(modelVersion: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "oemo-release-app-"));
  const artifactDir = join(dataDir, "model-artifact");
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, "active.json"), artifactJson(modelVersion));
  return createApp({
    env: {
      STAGING_MODE: "1",
      STAGING_ACCESS_TOKEN: TOKEN,
      VERCEL_ENV: "preview",
      DATA_DIR: dataDir,
      INFERENCE_ENABLED: "1",
      INFERENCE_PYTHON: process.execPath,
      INFERENCE_WORKER_PATH: fakeWorkerPath,
    },
    openDb: (userId: string) => openUserDb(dataDir, migrationsDir, userId),
  });
}

async function configJs(
  app: ReturnType<typeof createApp>,
): Promise<Record<string, unknown>> {
  const res = await app.handle(new Request("https://staging.example/config.js"));
  const text = await res!.text();
  return JSON.parse(
    text.replace(/^window\.__OEMO_CONFIG__ = /, "").replace(/;$/, ""),
  ) as Record<string, unknown>;
}

describe("inferenceScoringReady 노출", () => {
  test("검증된 artifact면 부팅 warm-up 후 config.js가 scoringReady=true다", async () => {
    const app = inferenceApp("good-v1");
    let cfg = await configJs(app);
    for (let i = 0; i < 50 && cfg.inferenceScoringReady !== true; i++) {
      await new Promise((r) => setTimeout(r, 100));
      cfg = await configJs(app);
    }
    expect(cfg.inferenceEnabled).toBe(true);
    expect(cfg.inferenceScoringReady).toBe(true);
  });

  test("gate를 통과하지 못한 artifact면 scoringReady=false다", async () => {
    const app = inferenceApp("bad-v1");
    // warm-up이 끝날 시간을 준 뒤에도 false여야 한다.
    await new Promise((r) => setTimeout(r, 700));
    const cfg = await configJs(app);
    expect(cfg.inferenceEnabled).toBe(true);
    expect(cfg.inferenceScoringReady).toBe(false);
  });
});

/* ---------- 클라이언트 계약: canonical 일관 적용 + VLM 자동 0회 ---------- */

describe("클라이언트 canonical/VLM 계약", () => {
  const app = read("client/src/App.tsx");
  const inferenceClient = read("client/src/inferenceClient.ts");
  const standaloneApp = read("standalone/app.ts");
  const inference = read("standalone/inference.ts");

  test("scoringReady snapshot이 config.js와 클라이언트까지 연결된다", () => {
    expect(inference).toContain("scoringSnapshot");
    expect(inference).toContain("lastHealth?.scoringReady === true");
    expect(standaloneApp).toContain(
      "inferenceService?.scoringSnapshot().scoringReady ?? false",
    );
    expect(inferenceClient).toContain(
      "export function inferenceScoringReady(): boolean",
    );
    expect(inferenceClient).toContain(
      "return config().inferenceScoringReady === true;",
    );
  });

  test("scoringReady면 analyzeInference를 await한 뒤 저장하고 대표 점수를 교체한다", () => {
    expect(app).toContain("const r = await inferencePromise;");
    expect(app).toContain("canonicalScore = Math.round(r.score);");
    expect(app).toContain("score: appliedScore,");
    expect(app).toContain('scoreKind: "learned",');
    expect(app).toContain("applyCanonicalScore: canonicalScore != null,");
    // pendingSave에 플래그가 들어가 명시 저장/재시도에서도 유지된다.
    expect(app).toContain("clientScore: canonicalScore ?? result.score,");
  });

  test("verdict·공유 카드는 대표 점수(display.score)를 그대로 쓴다", () => {
    expect(app).toContain("score: display.score,");
    expect(app).toContain("verdict: verdictOf(display),");
    expect(app).toContain("forecastHeadline: forecastFor(display)?.headline ?? null,");
  });

  test("canonical 적용 시 실험 카드는 중복 점수 대신 적용 안내만 보여준다", () => {
    expect(app).toContain("inference?.applied");
    expect(app).toContain("검증된 학습형 모델 점수가 위 대표 점수에 적용됐어요.");
    // 미적용(실험) 경로는 기존 라벨을 유지한다.
    expect(app).toContain("학습형 점수 (실험)");
  });

  test("scoringReady 일반 채점에서는 Vision을 자동 dispatch하지 않는다", () => {
    expect(app).toContain(
      "const autoVisionConsent = consentAtCapture && !scoringReadyAtCapture;",
    );
    expect(app).toContain(
      'dispatchVisionJob({ type: "local_ready", consent: autoVisionConsent });',
    );
    expect(app).toContain("if (autoVisionConsent) void dispatchVision(1);");
    // 자동 dispatch가 consentAtCapture만으로 발사되는 경로는 없다.
    expect(app).not.toContain("if (consentAtCapture && styleRoiUrl)");
    expect(app).not.toMatch(/consentAtCapture\) void dispatchVision/);
    // payload는 명시 요청용으로 보관되고 phase는 skipped가 된다.
    const skipped = visionJobReducer(
      { ...initialVisionJobState, phase: "LOCAL_ANALYZING" },
      { type: "local_ready", consent: false },
    );
    expect(skipped.phase).toBe("VISION_SKIPPED");
  });

  test("명시적 스타일링 요청 경로(optIn/retry)는 유지된다", () => {
    expect(app).toContain("AI 맞춤 스타일링 요청");
    expect(app).toContain("onClick={optInVision}");
    expect(app).toContain("onRetryVision={retryVision}");
    expect(app).toContain("manual: true");
  });
});
