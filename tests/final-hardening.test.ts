// Final hardening 회귀 테스트: analyze 멱등성/영속, artifact 활성화,
// localFeatures strip. 실모델·실제공자 검증이 아니다: worker는 protocol만
// 흉내 내는 fake이며 사진은 합성 PNG다.
import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { createApp, validateArtifactForActivation } = await import(
  "../standalone/app"
);
const {
  inferenceConfigFromEnv,
  validateHeadBbox,
  validateInferenceRequestInput,
} = await import("../standalone/inference");
import { openUserDb } from "../standalone/db";

const TOKEN = "final-hardening-token-0123456789";
const migrationsDir = join(import.meta.dir, "..", "drizzle");

// --- fake worker -----------------------------------------------------------
// modelVersion 접두사로 동작을 바꾼다: bad- = scoringReady false,
// slow- = analyze 600ms 지연, 그 외 = 즉시 ok(score 77).
// analyze 호출은 artifact 디렉터리 analyze-calls.log에 기록한다.
const FAKE_WORKER = `
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
    } else if (msg.op === "analyze") {
      if (artifactPath) {
        appendFileSync(
          join(dirname(artifactPath), "analyze-calls.log"),
          JSON.stringify({ requestId: msg.id, localFeatures: msg.localFeatures }) + "\\n",
        );
      }
      const respond = () => {
        bump();
        console.log(JSON.stringify({
          id: msg.id, ok: true,
          result: {
            requestId: msg.id, status: "ok", score: 77, rawScore: 77, z: 1,
            model: {
              encoderId: "clip-vit-b-32", encoderRevision: "rev-1",
              modelVersion, modelFile: "fake.onnx",
              modelSha256: "b".repeat(64), artifactSha256,
              headKind: "linear",
              preprocessingVersion: "clip-official-224-v1",
              cropVersion: "head-crop-v1", deploymentRestriction: null,
            },
            embedding: { dim: 512, normBeforeNormalization: 1, sha256: "a".repeat(64) },
            crop: null, warnings: [], error: null,
            timing: { queueMs: 0, inferenceMs: 1, totalMs: 1 },
          },
        }));
      };
      if (modelVersion && modelVersion.startsWith("slow-")) setTimeout(respond, 600);
      else respond();
    }
  }
});
`;
const workerDir = mkdtempSync(join(tmpdir(), "oemo-fake-worker-"));
const fakeWorkerPath = join(workerDir, "fake-worker.mjs");
writeFileSync(fakeWorkerPath, FAKE_WORKER);

// --- helpers ---------------------------------------------------------------
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`).join(",")}}`;
}

function artifactJson(
  modelVersion: string,
  overrides: Record<string, unknown> = {},
): string {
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
    ...overrides,
  };
  if (!("checksum" in overrides)) {
    artifact.checksum = {
      algorithm: "SHA-256",
      value: createHash("sha256").update(stableStringify(artifact)).digest("hex"),
    };
  }
  return JSON.stringify(artifact);
}

function fakePng(seed = 1): string {
  const bytes = new Uint8Array(220);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([...Buffer.from("IHDR")], 12);
  bytes.set([0, 0, 0, 64], 16); // width
  bytes.set([0, 0, 0, 64], 20); // height
  for (let i = 24; i < bytes.length; i++) bytes[i] = (seed * 17 + i) % 251;
  return Buffer.from(bytes).toString("base64");
}

function analyzeBody(overrides: Record<string, unknown> = {}) {
  return {
    measurementId: "measure-0001",
    consent: true,
    consentVersion: "scoring-transmission-v1",
    image: { mimeType: "image/png", dataBase64: fakePng() },
    headBbox: { x0: 0.2, y0: 0.1, x1: 0.8, y1: 0.9 },
    gender: "male",
    localFeatures: null,
    ...overrides,
  };
}

interface TestApp {
  app: ReturnType<typeof createApp>;
  dataDir: string;
  artifactDir: string;
}

function stagingApp(
  options: {
    activeArtifact?: string | null;
    previousArtifact?: string | null;
    extraEnv?: Record<string, string>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    openDb?: (userId: string) => { db: any };
  } = {},
): TestApp {
  const dataDir = mkdtempSync(join(tmpdir(), "oemo-hardening-"));
  const artifactDir = join(dataDir, "model-artifact");
  mkdirSync(artifactDir, { recursive: true });
  if (options.activeArtifact !== null) {
    writeFileSync(
      join(artifactDir, "active.json"),
      options.activeArtifact ?? artifactJson("good-v1"),
    );
  }
  if (options.previousArtifact) {
    writeFileSync(join(artifactDir, "previous.json"), options.previousArtifact);
  }
  const app = createApp({
    env: {
      STAGING_MODE: "1",
      STAGING_ACCESS_TOKEN: TOKEN,
      VERCEL_ENV: "preview",
      DATA_DIR: dataDir,
      INFERENCE_ENABLED: "1",
      INFERENCE_PYTHON: process.execPath,
      INFERENCE_WORKER_PATH: fakeWorkerPath,
      ...options.extraEnv,
    },
    openDb:
      options.openDb ?? ((userId) => openUserDb(dataDir, migrationsDir, userId)),
  });
  return { app, dataDir, artifactDir };
}

async function post(
  t: TestApp,
  path: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await t.app.handle(
    new Request(`https://staging.example${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-staging-token": TOKEN,
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: res!.status, body: (await res!.json()) as Record<string, any> };
}

function analyzeCalls(t: TestApp): { localFeatures: unknown }[] {
  const path = join(t.artifactDir, "analyze-calls.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function dbRows(t: TestApp): Record<string, unknown>[] {
  const { sqlite } = openUserDb(t.dataDir, migrationsDir, "staging-user");
  return sqlite
    .query("SELECT measurement_id, status, score FROM canonical_inference_results ORDER BY measurement_id")
    .all() as Record<string, unknown>[];
}

function activeModelVersion(t: TestApp): string | null {
  const path = join(t.artifactDir, "active.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")).manifest.modelVersion;
}
function previousModelVersion(t: TestApp): string | null {
  const path = join(t.artifactDir, "previous.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")).manifest.modelVersion;
}

// --- A: measurementId / consent / replay -----------------------------------
describe("A. analyze idempotency", () => {
  test("measurementId 없거나 형식 오류면 400, worker 미실행", async () => {
    const t = stagingApp();
    for (const body of [
      analyzeBody({ measurementId: undefined }),
      analyzeBody({ measurementId: "short" }),
      analyzeBody({ measurementId: "bad id with spaces!!" }),
      analyzeBody({ measurementId: 123 }),
    ]) {
      const res = await post(t, "/api/inference/analyze", body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_INPUT");
    }
    expect(analyzeCalls(t).length).toBe(0);
    expect(dbRows(t).length).toBe(0);
  });

  test("같은 payload replay, 다른 payload 409, worker는 1회만", async () => {
    const t = stagingApp();
    const first = await post(t, "/api/inference/analyze", analyzeBody());
    expect(first.status).toBe(200);
    expect(first.body.result.score).toBe(77);
    expect(first.body.idempotentReplay).toBe(false);

    const replay = await post(t, "/api/inference/analyze", analyzeBody());
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.result.score).toBe(77);

    const conflict = await post(
      t,
      "/api/inference/analyze",
      analyzeBody({ gender: "female" }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(analyzeCalls(t).length).toBe(1);
    expect(dbRows(t)).toEqual([
      { measurement_id: "measure-0001", status: "ok", score: 77 },
    ]);
  });

  test("동의/입력 검증이 replay보다 먼저다", async () => {
    const t = stagingApp();
    await post(t, "/api/inference/analyze", analyzeBody());
    const noConsent = await post(
      t,
      "/api/inference/analyze",
      analyzeBody({ consent: false }),
    );
    expect(noConsent.status).toBe(400);
    expect(noConsent.body.result.status).toBe("consent_required");
    const badVersion = await post(
      t,
      "/api/inference/analyze",
      analyzeBody({ consentVersion: "old" }),
    );
    expect(badVersion.status).toBe(400);
    const badBbox = await post(
      t,
      "/api/inference/analyze",
      analyzeBody({ headBbox: { x0: 0.2, y0: 0.1, x1: 1.5, y1: 0.9 } }),
    );
    expect(badBbox.status).toBe(400);
    expect(badBbox.body.result.status).toBe("invalid_request");
    expect(analyzeCalls(t).length).toBe(1);
  });

  test("동시 같은 payload는 single-flight, 동시 다른 payload는 409", async () => {
    const t = stagingApp({ activeArtifact: artifactJson("slow-v1") });
    const [a, b] = await Promise.all([
      post(t, "/api/inference/analyze", analyzeBody()),
      post(t, "/api/inference/analyze", analyzeBody()),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect([a.body.idempotentReplay, b.body.idempotentReplay].sort()).toEqual([
      false,
      true,
    ]);
    expect(analyzeCalls(t).length).toBe(1);

    const t2 = stagingApp({ activeArtifact: artifactJson("slow-v1") });
    const results = await Promise.all([
      post(t2, "/api/inference/analyze", analyzeBody()),
      post(t2, "/api/inference/analyze", analyzeBody({ gender: "female" })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(analyzeCalls(t2).length).toBe(1);
    expect(dbRows(t2).length).toBe(1);
  });

  test("model_unavailable은 저장하지 않고 같은 id 재시도가 성공한다", async () => {
    const t = stagingApp({ activeArtifact: artifactJson("bad-v1") });
    const first = await post(t, "/api/inference/analyze", analyzeBody());
    expect(first.status).toBe(503);
    expect(first.body.result.status).toBe("model_unavailable");
    expect(first.body.result.score).toBeNull();
    expect(dbRows(t).length).toBe(0);

    const activated = await post(t, "/api/inference/activate", {
      artifactJson: artifactJson("good-v2"),
    });
    expect(activated.status).toBe(200);
    const retry = await post(t, "/api/inference/analyze", analyzeBody());
    expect(retry.status).toBe(200);
    expect(retry.body.result.score).toBe(77);
    expect(dbRows(t).length).toBe(1);
  });

  test("과거 transient 행은 삭제되고 재시도를 막지 않는다", async () => {
    const t = stagingApp();
    const { sqlite } = openUserDb(t.dataDir, migrationsDir, "staging-user");
    sqlite.exec(
      `INSERT INTO canonical_inference_results
       (measurement_id, payload_hash, status, score, result, created_at)
       VALUES ('measure-0001', 'stale-hash', 'model_unavailable', NULL, '{"status":"model_unavailable","score":null}', 1)`,
    );
    const res = await post(t, "/api/inference/analyze", analyzeBody());
    expect(res.status).toBe(200);
    expect(dbRows(t)).toEqual([
      { measurement_id: "measure-0001", status: "ok", score: 77 },
    ]);
  });

  test("inference_unavailable / timeout / rate_limited는 저장하지 않는다", async () => {
    // worker spawn 실패 -> inference_unavailable
    const t1 = stagingApp({
      extraEnv: { INFERENCE_PYTHON: "/nonexistent/python-xyz" },
    });
    const unavailable = await post(t1, "/api/inference/analyze", analyzeBody());
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.result.status).toBe("inference_unavailable");
    expect(dbRows(t1).length).toBe(0);

    // timeout
    const t2 = stagingApp({
      activeArtifact: artifactJson("slow-v1"),
      extraEnv: { INFERENCE_TIMEOUT_MS: "150" },
    });
    const timedOut = await post(t2, "/api/inference/analyze", analyzeBody());
    expect(timedOut.status).toBe(504);
    expect(timedOut.body.result.status).toBe("timeout");
    expect(dbRows(t2).length).toBe(0);

    // per-subject cap 초과 -> rate_limited (그 id만 저장 없음)
    const t3 = stagingApp({ activeArtifact: artifactJson("slow-v1") });
    const ids = ["measure-a001", "measure-a002", "measure-a003"];
    const results = await Promise.all(
      ids.map(async (id) => ({
        id,
        res: await post(
          t3,
          "/api/inference/analyze",
          analyzeBody({ measurementId: id }),
        ),
      })),
    );
    const limited = results.filter((r) => r.res.status === 429);
    expect(limited.length).toBe(1);
    expect(limited[0]!.res.body.result.status).toBe("rate_limited");
    const storedIds = dbRows(t3).map((r) => r.measurement_id);
    expect(storedIds.length).toBe(2);
    expect(storedIds).not.toContain(limited[0]!.id);
  });

  test("DB open 실패는 503 persistence_failed, 분석 미실행", async () => {
    const t = stagingApp({
      openDb: () => {
        throw new Error("db down");
      },
    });
    const res = await post(t, "/api/inference/analyze", analyzeBody());
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("persistence_failed");
    expect(res.body.result).toBeUndefined();
    expect(analyzeCalls(t).length).toBe(0);
  });

  test("DB insert 실패는 503 persistence_failed, 성공 응답 없음", async () => {
    const fakeDb = {
      select: () => ({
        from: () => ({ where: () => Promise.resolve([]) }),
      }),
      delete: () => ({ where: () => Promise.resolve() }),
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: () => Promise.reject(new Error("insert failed")),
          }),
        }),
      }),
    };
    const t = stagingApp({ openDb: () => ({ db: fakeDb }) });
    const res = await post(t, "/api/inference/analyze", analyzeBody());
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("persistence_failed");
    expect(res.body.result).toBeUndefined();
  });
});

// --- B: activation ----------------------------------------------------------
describe("B. artifact activation", () => {
  test("checksum 없음/불일치/manifest 필드 누락은 거부, active 유지", async () => {
    const t = stagingApp();
    const noChecksum = JSON.parse(artifactJson("good-v2"));
    delete noChecksum.checksum;
    let res = await post(t, "/api/inference/activate", {
      artifactJson: JSON.stringify(noChecksum),
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("ARTIFACT_CHECKSUM_REQUIRED");

    const tampered = JSON.parse(artifactJson("good-v2"));
    tampered.manifest.modelVersion = "good-v3";
    res = await post(t, "/api/inference/activate", {
      artifactJson: JSON.stringify(tampered),
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("ARTIFACT_CHECKSUM_MISMATCH");

    const noVersion = JSON.parse(artifactJson("good-v2"));
    delete noVersion.manifest.modelVersion;
    delete noVersion.checksum;
    noVersion.checksum = {
      algorithm: "SHA-256",
      value: createHash("sha256").update(stableStringify(noVersion)).digest("hex"),
    };
    res = await post(t, "/api/inference/activate", {
      artifactJson: JSON.stringify(noVersion),
    });
    expect(res.status).toBe(400);

    expect(activeModelVersion(t)).toBe("good-v1");
    expect(previousModelVersion(t)).toBeNull();
  });

  test("미검증 status는 거부, allowUnvalidated는 production에서 무효", async () => {
    const unvalidated = artifactJson("good-v2", {
      manifest: {
        modelVersion: "good-v2",
        encoderId: "clip-vit-b-32",
        preprocessingVersion: "clip-official-224-v1",
        cropVersion: "head-crop-v1",
        embeddingDim: 512,
        status: "MODEL_TRAINED",
      },
    });
    const t = stagingApp();
    let res = await post(t, "/api/inference/activate", {
      artifactJson: unvalidated,
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ARTIFACT_NOT_VALIDATED");

    const tProd = stagingApp({
      extraEnv: {
        INFERENCE_ALLOW_UNVALIDATED_ARTIFACT: "1",
        NODE_ENV: "production",
      },
    });
    res = await post(tProd, "/api/inference/activate", {
      artifactJson: unvalidated,
    });
    expect(res.status).toBe(403);
    expect(activeModelVersion(tProd)).toBe("good-v1");

    const tDev = stagingApp({
      extraEnv: { INFERENCE_ALLOW_UNVALIDATED_ARTIFACT: "1" },
    });
    res = await post(tDev, "/api/inference/activate", {
      artifactJson: unvalidated,
    });
    expect(res.status).toBe(200);
    expect(activeModelVersion(tDev)).toBe("good-v2");
  });

  test("smoke 실패 시 503, active/previous 유지, 기존 모델로 분석 가능", async () => {
    const t = stagingApp();
    const res = await post(t, "/api/inference/activate", {
      artifactJson: artifactJson("bad-v2"),
    });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("ARTIFACT_SMOKE_FAILED");
    expect(res.body.scoringReady).toBe(false);
    expect(activeModelVersion(t)).toBe("good-v1");
    expect(previousModelVersion(t)).toBeNull();
    expect(
      readdirSync(t.artifactDir).filter((f) => f.startsWith("staging-")),
    ).toEqual([]);
    const analyzed = await post(t, "/api/inference/analyze", analyzeBody());
    expect(analyzed.status).toBe(200);
    expect(analyzed.body.result.model.modelVersion).toBe("good-v1");
  });

  test("활성화 승격 + rollback 왕복", async () => {
    const t = stagingApp();
    let res = await post(t, "/api/inference/activate", {
      artifactJson: artifactJson("good-v2"),
    });
    expect(res.status).toBe(200);
    expect(res.body.scoringReady).toBe(true);
    expect(activeModelVersion(t)).toBe("good-v2");
    expect(previousModelVersion(t)).toBe("good-v1");

    res = await post(t, "/api/inference/activate", { rollback: true });
    expect(res.status).toBe(200);
    expect(res.body.rollback).toBe(true);
    expect(activeModelVersion(t)).toBe("good-v1");
    expect(previousModelVersion(t)).toBe("good-v2");
    const analyzed = await post(t, "/api/inference/analyze", analyzeBody());
    expect(analyzed.body.result.model.modelVersion).toBe("good-v1");
  });

  test("rollback 대상이 엄격 검증을 못 통과하면 거부, active 유지", async () => {
    const badChecksum = JSON.parse(artifactJson("good-v0"));
    badChecksum.checksum = { algorithm: "SHA-256", value: "0".repeat(64) };
    const t = stagingApp({
      previousArtifact: JSON.stringify(badChecksum),
    });
    const res = await post(t, "/api/inference/activate", { rollback: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("ARTIFACT_CHECKSUM_MISMATCH");
    expect(activeModelVersion(t)).toBe("good-v1");
  });

  test("rollback smoke 실패 시 503, active 유지", async () => {
    const t = stagingApp({ previousArtifact: artifactJson("bad-v0") });
    const res = await post(t, "/api/inference/activate", { rollback: true });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("ARTIFACT_SMOKE_FAILED");
    expect(activeModelVersion(t)).toBe("good-v1");
    expect(previousModelVersion(t)).toBe("bad-v0");
    const analyzed = await post(t, "/api/inference/analyze", analyzeBody());
    expect(analyzed.status).toBe(200);
  });

  test("동시 활성화는 직렬화되어 파일이 어긋나지 않는다", async () => {
    const t = stagingApp();
    const [a, b] = await Promise.all([
      post(t, "/api/inference/activate", {
        artifactJson: artifactJson("good-v2"),
      }),
      post(t, "/api/inference/activate", {
        artifactJson: artifactJson("good-v3"),
      }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(
      [activeModelVersion(t), previousModelVersion(t)].sort(),
    ).toEqual(["good-v2", "good-v3"]);
    expect(
      readdirSync(t.artifactDir).filter((f) => f.startsWith("staging-")),
    ).toEqual([]);
  });

  test("Python float 표기(1.0, 1e-07) artifact checksum도 검증된다", async () => {
    // Python json.dumps(sort_keys, separators) canonical 본문을 그대로
    // 재현한다. JS stableStringify로는 1 / 1e-7이 되어 어긋난다.
    const canonicalBody =
      '{"calibration":{"center":0.0,"temperature":1.0},' +
      '"head":{"bias":0.0,"kind":"linear","weights":[0.0,1e-07]},' +
      '"manifest":{"cropVersion":"head-crop-v1","embeddingDim":512,' +
      '"encoderId":"clip-vit-b-32","modelVersion":"good-py",' +
      '"preprocessingVersion":"clip-official-224-v1","status":"READY_FOR_ACTIVATION"},' +
      '"schemaVersion":"clip-artifact-v1"}';
    const value = createHash("sha256").update(canonicalBody).digest("hex");
    const raw =
      canonicalBody.slice(0, -1) +
      `,"checksum":{"algorithm":"SHA-256","value":"${value}"}}`;
    const t = stagingApp();
    const res = await post(t, "/api/inference/activate", {
      artifactJson: raw,
    });
    expect(res.status).toBe(200);
    expect(activeModelVersion(t)).toBe("good-py");
  });

  test("validateArtifactForActivation 단위: TS 문자열 checksum 형식", () => {
    const artifact = JSON.parse(artifactJson("good-v2"));
    const { checksum: _c, ...rest } = artifact;
    artifact.checksum = `sha256:${createHash("sha256")
      .update(stableStringify(rest))
      .digest("hex")}`;
    expect(validateArtifactForActivation(artifact, false).ok).toBe(true);
    artifact.checksum = "deadbeef"; // legacy FNV 형식 거부
    expect(validateArtifactForActivation(artifact, false).ok).toBe(false);
  });
});

// --- C: localFeatures / headBbox -------------------------------------------
describe("C. localFeatures strip + headBbox 범위", () => {
  test("기본값에서는 localFeatures가 worker에 전달되지 않는다", async () => {
    const t = stagingApp();
    const res = await post(
      t,
      "/api/inference/analyze",
      analyzeBody({ localFeatures: { symmetry: 0.9 } }),
    );
    expect(res.status).toBe(200);
    expect(analyzeCalls(t)[0]!.localFeatures).toBeNull();
    // strip된 값은 payload 동일성에서도 제외: 다른 값이어도 replay
    const replay = await post(
      t,
      "/api/inference/analyze",
      analyzeBody({ localFeatures: { symmetry: 0.1 } }),
    );
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(analyzeCalls(t).length).toBe(1);
  });

  test("INFERENCE_ALLOW_LOCAL_FEATURES=1이면 전달되고 payload에 포함된다", async () => {
    const t = stagingApp({
      extraEnv: { INFERENCE_ALLOW_LOCAL_FEATURES: "1" },
    });
    const res = await post(
      t,
      "/api/inference/analyze",
      analyzeBody({ localFeatures: { symmetry: 0.9 } }),
    );
    expect(res.status).toBe(200);
    expect(analyzeCalls(t)[0]!.localFeatures).toEqual({ symmetry: 0.9 });
    const conflict = await post(
      t,
      "/api/inference/analyze",
      analyzeBody({ localFeatures: { symmetry: 0.1 } }),
    );
    expect(conflict.status).toBe(409);
  });

  test("env factory: allowLocalFeatures 기본 false, opt-in만 true", () => {
    expect(inferenceConfigFromEnv({}).allowLocalFeatures).toBe(false);
    expect(
      inferenceConfigFromEnv({ INFERENCE_ALLOW_LOCAL_FEATURES: "1" })
        .allowLocalFeatures,
    ).toBe(true);
    expect(
      inferenceConfigFromEnv({
        NODE_ENV: "production",
        INFERENCE_ALLOW_LOCAL_FEATURES: "0",
      }).allowLocalFeatures,
    ).toBe(false);
  });

  test("headBbox 범위 검증", () => {
    expect(() =>
      validateHeadBbox({ x0: 0.2, y0: 0.1, x1: 0.8, y1: 0.9 }),
    ).not.toThrow();
    for (const bbox of [
      { x0: -0.1, y0: 0.1, x1: 0.8, y1: 0.9 },
      { x0: 0.2, y0: 0.1, x1: 1.01, y1: 0.9 },
      { x0: 0.8, y0: 0.1, x1: 0.2, y1: 0.9 },
      { x0: 0.2, y0: 0.9, x1: 0.8, y1: 0.9 },
      { x0: 0.2, y0: 0.1, x1: 0.21, y1: 0.9 }, // 너무 작음
      { x0: Number.NaN, y0: 0.1, x1: 0.8, y1: 0.9 },
      { x0: 0.2, y0: 0.1, x1: Infinity, y1: 0.9 },
    ]) {
      expect(() => validateHeadBbox(bbox)).toThrow();
    }
    // 통합 검증 헬퍼도 같은 규칙 + strip을 적용한다
    const validated = validateInferenceRequestInput(
      {
        consent: true,
        consentVersion: "scoring-transmission-v1",
        image: { mimeType: "image/png", dataBase64: fakePng() },
        headBbox: { x0: 0.2, y0: 0.1, x1: 0.8, y1: 0.9 },
        gender: "male",
        localFeatures: { symmetry: "not-a-number" },
      },
      { requiredConsentVersion: "scoring-transmission-v1" },
    );
    expect(validated.localFeatures).toBeNull();
  });
});
