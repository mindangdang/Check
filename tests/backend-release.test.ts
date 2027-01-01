// Release readiness 백엔드 회귀 테스트.
// SEC-04(body/rate limit, DB 파일 상한), SEC-05(Vision 캡/중복 claim),
// RT-01(기존 app.db migration), RT-02/03(ephemeral 거부, Vision 예산),
// production env validation, health/readiness, Evaluation 제한.

import { describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { createApp } = await import("../standalone/app");
const { Actions } = await import("../server/src/actions");
const { guestActions } = await import("../standalone/guest");
import { openUserDb, userDbFileName } from "../standalone/db";
import { UserDbLimitError } from "../standalone/db-shared";
import {
  validateRuntimeEnv,
  resolveRuntimeAuth,
} from "../standalone/runtime-config";
import {
  consumeVisionAttempt,
  visionConfigFromEnv,
} from "../standalone/vision";
import * as schema from "../server/src/schema";
import { records } from "../standalone/postgres/records";

const TOKEN = "test-staging-token-0123456789";
const migrationsDir = join(import.meta.dir, "..", "drizzle");
const repoRoot = join(import.meta.dir, "..");

function stagingApp(extraEnv: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "oemo-backend-"));
  return createApp({
    env: {
      STAGING_MODE: "1",
      STAGING_ACCESS_TOKEN: TOKEN,
      NODE_ENV: "test",
      ...extraEnv,
    },
    openDb: (userId) => openUserDb(dataDir, migrationsDir, userId),
  });
}

function actionReq(
  name: string,
  body: unknown = { args: {} },
  headers: Record<string, string> = {},
): Request {
  return new Request(`https://staging.example/api/actions/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-staging-token": TOKEN,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const jwtEnv = {
  AUTH_JWKS_URL: "https://example.supabase.co/auth/v1/.well-known/jwks.json",
  AUTH_ISSUER: "https://example.supabase.co/auth/v1",
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_example",
};

describe("SEC-04 body/rate limit", () => {
  test("액션별 본문 상한 초과는 413", async () => {
    const app = stagingApp();
    const big = JSON.stringify({ args: { pad: "x".repeat(300_000) } });
    const res = await app.handle(actionReq("listChecks", big));
    expect(res?.status).toBe(413);
    const body = (await res!.json()) as { code: string; requestId: string };
    expect(body.code).toBe("PAYLOAD_TOO_LARGE");
    expect(body.requestId).toBeTruthy();
    expect(res!.headers.get("x-request-id")).toBe(body.requestId);
  });

  test("사용자 rate limit 초과는 429 + Retry-After", async () => {
    const app = stagingApp({ RATE_LIMIT_PER_MINUTE: "3" });
    for (let i = 0; i < 3; i++) {
      expect((await app.handle(actionReq("listChecks")))?.status).toBe(200);
    }
    const res = await app.handle(actionReq("listChecks"));
    expect(res?.status).toBe(429);
    expect(Number(res!.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("Vision 버킷은 분당 6회로 더 엄격하다", async () => {
    const app = stagingApp();
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      const res = await app.handle(
        actionReq("analyzeContent", { args: { consent: true } }),
      );
      statuses.push(res!.status);
    }
    // 스키마 오류(400)가 6회, 이후 rate limit(429)
    expect(statuses.slice(0, 6).every((s) => s === 400)).toBe(true);
    expect(statuses[6]).toBe(429);
  });

  test("allowlist 밖 사용자는 403", async () => {
    const app = stagingApp({ ALLOWED_USER_IDS: "someone-else" });
    const res = await app.handle(actionReq("listChecks"));
    expect(res?.status).toBe(403);
  });
});

describe("production env validation / health·readiness", () => {
  test("healthz는 liveness, readyz는 설정 상태를 반영한다", async () => {
    const app = createApp({
      env: {},
      openDb: () => ({ db: null }),
    });
    const health = await app.handle(new Request("https://x.example/healthz"));
    expect(health?.status).toBe(200);
    const ready = await app.handle(new Request("https://x.example/readyz"));
    expect(ready?.status).toBe(503);
  });

  test("JWT production에서 DATA_DIR 없으면 readiness 실패 + 액션 503", async () => {
    const env = { ...jwtEnv, NODE_ENV: "production" };
    const issues = validateRuntimeEnv(env, resolveRuntimeAuth(env));
    expect(issues.some((i) => i.includes("DATA_DIR"))).toBe(true);
    const app = createApp({ env, openDb: () => ({ db: null }) });
    const ready = await app.handle(new Request("https://x.example/readyz"));
    expect(ready?.status).toBe(503);
    const res = await app.handle(actionReq("listChecks"));
    expect(res?.status).toBe(503);
  });

  test("JWT + Vercel ephemeral(/tmp fallback)은 거부된다 (RT-02)", () => {
    const env = { ...jwtEnv, VERCEL: "1", VERCEL_ENV: "preview" };
    const issues = validateRuntimeEnv(env, resolveRuntimeAuth(env));
    expect(issues.length).toBeGreaterThan(0);
    const tmpEnv = { ...jwtEnv, DATA_DIR: "/tmp/data" };
    expect(
      validateRuntimeEnv(tmpEnv, resolveRuntimeAuth(tmpEnv)).length,
    ).toBeGreaterThan(0);
  });

  test("완전한 JWT production 설정은 readiness 통과", async () => {
    const env = { ...jwtEnv, NODE_ENV: "production", DATA_DIR: "/data" };
    expect(validateRuntimeEnv(env, resolveRuntimeAuth(env))).toEqual([]);
    const app = createApp({
      env,
      openDb: () => ({ db: null }),
      checkDbReady: () => true,
    });
    const ready = await app.handle(new Request("https://x.example/readyz"));
    expect(ready?.status).toBe(200);
    const body = (await ready!.json()) as { persistentRecords: boolean };
    expect(body.persistentRecords).toBe(true);
  });

  test("production에서 Evaluation 액션은 기본 차단, opt-in 시 인증 단계로 진행", async () => {
    const base = { ...jwtEnv, NODE_ENV: "production", DATA_DIR: "/data" };
    const blocked = createApp({ env: base, openDb: () => ({ db: null }) });
    expect(
      (await blocked.handle(actionReq("listExperiments")))?.status,
    ).toBe(403);
    const enabled = createApp({
      env: { ...base, ENABLE_EVALUATION: "1" },
      openDb: () => ({ db: null }),
    });
    // 토큰이 없으므로 401 (403 차단이 아님)
    expect(
      (await enabled.handle(actionReq("listExperiments")))?.status,
    ).toBe(401);
  });
});

import { sha256Hex } from "../server/src/shared/contentHash";
import {
  ALGORITHM_VERSION,
  CALIBRATION_VERSION,
  CONFIG_VERSION,
  FEATURE_KEYS,
  FEATURE_SCHEMA_VERSION,
  MODEL_VERSION,
  measuredFromLegacy,
  visualFromLegacy,
} from "../server/src/shared/scoring";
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


describe("SEC-05/RT-03 Vision", () => {
  test("게스트 첫 체험은 단일 호출로 확정하고 복원·재전송·다른 측정에서 추가 호출하지 않는다", async () => {
    const { db } = openUserDb(mkdtempSync(join(tmpdir(), "oemo-guest-")), migrationsDir, "guest-test");
    const binding = "b".repeat(64);
    const measurementId = "measure-guest-0001";
    const image = { dataBase64: "/9j/" + "x".repeat(200), mimeType: "image/jpeg" };
    const imageSha256 = sha256Hex(Uint8Array.from(atob(image.dataBase64), c => c.charCodeAt(0)));
    const input = saveArgs({ measurementId, imageSha256, faceSpans: { upper: 0.3, middle: 0.4, lower: 0.3 },
      captureConditions: {
        faceCount: 1, rollDeg: 0, yawDeg: 0, pitchDeg: 0, faceWidthRatio: 0.58, faceWidthPx: 420,
        clipped: false, meanFaceL: 58, overFrac: 0.02, shadowDiff: 4, blurRatio: 0.04,
        occlusion: 0.15, earMean: 0.3, mouthOpen: 0.1, hasColorRoi: true, inputSource: "photo",
        landmarkStability: 0.9, clipRatio: 0,
      },
    });
    const args = guestActions.guestAnalyze.request.parse({ binding, epoch: 0, consent: true, input, image });
    const facts = ["arch", "middle", "lipFlakes", "cover", "coveredBrow", "eyeUp", "noseWidth", "even", "mood"]
      .map(id => ({ id, confidence: "high" }));
    const recommendations = [
      ["hair", "hair", "앞머리가 눈썹을 대부분 덮고 있어.", "sweepBangs"],
      ["brow", "brow", "눈썹 산이 높고 꼬리가 가늘어.", "softArch"],
      ["lip", "lip", "입술 표면에 들뜬 각질이 보여.", "lipBalm"],
      ["glasses", "fashion", "안경 윗선이 눈썹을 가리고 있어.", "lowerFrame"],
    ].map(([region, category, observation, type]) => ({
      region, category, observation, actions: [{ type, category }], confidence: "high",
      timing: "now", estimatedSeconds: 30, limitations: null, colorHex: null,
    }));
    const categories = {
      harmony: { level: 7, evidence: "눈썹 산이 높고 꼬리가 가늘어.", scope: "harmony" },
      skin: { level: 7, evidence: "양 볼의 피부 톤이 고르게 보여.", scope: "skin" },
      styling: { level: 7, evidence: "헤어와 착장이 자연스럽게 이어져.", scope: "styling" },
      vibe: { level: 7, evidence: "전체 분위기가 차분해 보여.", scope: "vibe" },
    };
    const response = {
      analysis: {
        schemaVersion: "content-1.5.0", status: "assessable", facts, recommendations,
        currentStyle: { styleIds: [], evidence: [] }, styleRecommendations: [], tags: [], limitations: [],
        cameraAnalysis: { verdict: "no_major_issue", observations: [], recommendations: [], limitations: [] },
      },
      experimental: { categories },
    };
    // PostgreSQL RPC와 공급자만 대역으로 두고 실제 체험 핸들러, 채점, 검증, 복원을 실행한다.
    let ticket: any;
    let display: object;
    let calls = 0;
    let state = "available";
    const ctx = {
      viewer: { isOwner: true, museId: "guest-test" }, db: () => db, invalidateQueries: () => {},
      postgres: {
        guest: { binding }, guestEpoch: () => 0,
        guestStatus: async () => ({ state, epoch: 0, measurementId, settled: ticket?.settled }),
        issue: async (_id: string, payloadHash: string, evaluation: object, revision: number | null) => {
          ticket = { id: "test-ticket", payloadHash, revision, evaluation, settled: ticket?.settled };
          return ticket.id;
        },
        preview: async () => ticket,
        setGuestDisplay: (value: object) => { display = value; },
        claim: async () => {
          expect(state).toBe("available");
          state = "running";
          return { key: "content:" + measurementId, claim: "test" };
        },
        finish: async (_reservation: object, result: object) => {
          expect(state).toBe("running");
          ticket.settled = { ...result, display };
          state = "completed";
          return null;
        },
      },
      inference: {
        modelIdentity: "gpt-6-luna",
        complete: async (_prompt: string, options: any) => {
          expect(options.maxAttempts).toBe(1);
          await options.beforeDispatch();
          calls++;
          return options.schema.parse(response);
        },
      },
    } as any;
    const first = await guestActions.guestAnalyze.handler(ctx, args);
    expect(first.evaluation?.scoring).toMatchObject({
      scoringMode: "hybrid", appliedWeights: { rule: 0.3, vlm: 0.7 }, vlmScore: 70,
    });
    expect(first.analysis).toMatchObject({ facts, recommendations: recommendations.map(({ region }) => ({ region })) });
    const restored = await guestActions.guestStatus.handler(ctx, { binding });
    expect(restored.recovered?.analysis).toEqual(first.analysis!);
    expect(restored.recovered?.categories).toEqual(first.experimental?.categories);
    expect(restored.recovered?.check.score).toEqual(first.evaluation?.score);
    expect((await guestActions.guestAnalyze.handler(ctx, args)).cached).toBe(true);
    await expect(guestActions.guestAnalyze.handler(ctx, { ...args, input: {
      ...args.input, measurementId: "measure-guest-0002",
    } })).rejects.toThrow("TRIAL_USED");
    expect(calls).toBe(1);
  });

  test("measurementId는 필수다", () => {
    const parsed = Actions.analyzeContent.request.safeParse({
      consent: true,
      image: { dataBase64: "x".repeat(200), mimeType: "image/jpeg" },
    });
    expect(parsed.success).toBe(false);
  });

  test("동시 동일 measurementId 호출은 모델 호출을 공유한다", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-vision-"));
    const { db } = openUserDb(dataDir, migrationsDir, "vision-user");
    let calls = 0;
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ctx = {
      viewer: { isOwner: true, museId: "vision-user" },
      db: () => db,
      invalidateQueries: () => {},
      inference: {
        modelIdentity: "gpt-6-luna",
        complete: async () => {
          calls++;
          started();
          await gate;
          throw new Error("VISION_FAILED: test");
        },
      },
    };
    const dataBase64 = "/9j/" + "x".repeat(200);
    const args = {
      consent: true as const,
      measurementId: "measure-12345678",
      image: { dataBase64, mimeType: "image/jpeg" },
    };
    await Actions.evaluateCheck.handler(ctx as any, saveArgs({
      preview: true, measurementId: args.measurementId,
      imageSha256: sha256Hex(Uint8Array.from(atob(dataBase64), c => c.charCodeAt(0))),
    }));
    const requests = Promise.allSettled([
      Actions.analyzeContent.handler(ctx as any, args),
      Actions.analyzeContent.handler(ctx as any, args),
    ]);
    // 공유 호출이 진행되는 동안 두 요청이 모두 flight에 연결되도록 한다.
    await entered;
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    for (const result of await requests) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(Error);
        expect(result.reason.message).toContain("VISION_FAILED");
      }
    }
    expect(calls).toBe(1);
  });

  test.each(["measurement_id", "snapshot"])("W2 PostgreSQL 같은 revision에서 %s 변경 시 확정 거부", async field => {
    const { db, sqlite } = openUserDb(mkdtempSync(join(tmpdir(), "oemo-vision-")), migrationsDir, "vision-user");
    const ctx = {
      viewer: { isOwner: true, museId: "vision-user" }, db: () => db, invalidateQueries: () => {},
    } as any;
    const { check } = await Actions.evaluateCheck.handler(ctx, saveArgs({ visionConsent: true }));
    const original = sqlite.query("SELECT * FROM checks").get() as Record<string, unknown>;
    // 최초 조회 직후 같은 날짜·revision의 행이 바뀐다. 각 조건을 독립적으로 검사한다.
    const replaced = { ...original, [field]: field === "measurement_id" ? "new-measurement" : original.snapshot + " " };
    let current = original;
    const pg = records(async operations => operations.map(op => {
      expect(op.mode).toBe("select");
      const matches = op.filters.every(filter => current[filter.column] === filter.value);
      const rows = matches ? [current] : [];
      current = replaced;
      return rows;
    }));
    const result = await Actions.settleEvaluation.handler({ ...ctx, postgres: { db: pg }, db: () => pg }, {
      measurementId: check.measurementId!, revision: check.revision,
    });
    expect(result).toBeNull();
  });

  test.each(["timeout", "hybrid", "expired", "off", "withdraw"])("W2 저장 후 재조회와 확정 경합 %s", async order => {
    const { db } = openUserDb(mkdtempSync(join(tmpdir(), "oemo-vision-")), migrationsDir, "vision-user");
    let calls = 0;
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ctx = {
      viewer: { isOwner: true, museId: "vision-user" }, db: () => db, invalidateQueries: () => {},
      inference: {
        modelIdentity: "gpt-6-luna",
        complete: async () => {
          calls++;
          started();
          await gate;
          const evidence = "눈썹과 안경 윗선이 나란해 보여.";
          return {
            analysis: {
              schemaVersion: "content-1.5.0", status: "assessable", recommendations: [],
              currentStyle: { styleIds: [], evidence: [] }, styleRecommendations: [], tags: [], limitations: [],
              cameraAnalysis: { verdict: "no_major_issue", observations: [], recommendations: [], limitations: [] },
            },
            experimental: { categories: {
              harmony: { level: 7, evidence, scope: "harmony" },
              skin: { level: 9, evidence: "양 볼의 피부 톤이 고르게 보여.", scope: "skin" },
              styling: { level: 7, evidence, scope: "styling" },
              vibe: { level: 7, evidence, scope: "mixed" },
            } },
          };
        },
      },
    } as any;
    const dataBase64 = "/9j/" + "x".repeat(200);
    const measurementId = "measure-w2-" + order;
    const args = { consent: true as const, measurementId, image: { dataBase64, mimeType: "image/jpeg" } };
    const input = saveArgs({ measurementId, visionConsent: order !== "off",
      imageSha256: sha256Hex(Uint8Array.from(atob(dataBase64), c => c.charCodeAt(0))) });
    const { check } = await Actions.evaluateCheck.handler(ctx, input);
    const list = () => Actions.listChecks.handler({ ...ctx }, { limit: 60 });
    const settle = () => Actions.settleEvaluation.handler(ctx, { measurementId, revision: check.revision });
    if (order === "off") {
      expect((await list()).checks).toEqual([{ ...check, score: check.score! }]);
      await expect(Actions.analyzeContent.handler(ctx, args)).rejects.toThrow();
      expect(calls).toBe(0);
      return;
    }
    expect((await list()).checks).toEqual([]);
    expect((await list()).pending).toMatchObject([{ measurementId, revision: check.revision }]);
    if (order === "expired") {
      const [row] = await db.select().from(schema.checks);
      const snapshot = JSON.parse(row.snapshot!);
      snapshot.v3.decisionDeadline = 0;
      await db.update(schema.checks).set({ snapshot: JSON.stringify(snapshot) });
    } else {
      const run = () => Actions.analyzeContent.handler(ctx, args);
      const requests = Promise.allSettled([run(), run()]);
      await Promise.race([entered, requests.then(() => { throw new Error("모델 호출 전에 종료됐어요."); })]);
      expect((await list()).checks).toEqual([]);
      if (order === "timeout") expect((await settle())?.visionStatus).toBe("failed");
      if (order === "withdraw") await Actions.cancelVisionAnalysis.handler(ctx, { measurementId });
      release();
      const results = await requests;
      expect(results.map(r => r.status)).toEqual(Array(2).fill(order === "hybrid" ? "fulfilled" : "rejected"));
    }
    const final = (await list()).checks[0]!;
    expect(final.revision).toBe(check.revision + 1);
    expect(!!final.evaluation?.analysisKey).toBe(order === "hybrid");
    expect(await settle()).toEqual(final);
    expect((await Actions.evaluateCheck.handler(ctx, input)).check).toEqual(final);
    if (order !== "hybrid") {
      expect(final.score).toBe(check.score!);
      await expect(Actions.analyzeContent.handler(ctx, args)).rejects.toThrow();
    }
    expect(calls).toBe(order === "expired" ? 0 : 1);
    if (order === "hybrid") {
      await Actions.cancelVisionAnalysis.handler(ctx, { measurementId });
      const restored = (await list()).checks[0]!;
      expect(restored.score).toBe(check.score!);
      expect(restored.revision).toBe(final.revision + 1);
      expect(restored.evaluation?.analysisKey).toBeUndefined();
    }
  });

  test("일일/전역 캡은 시도 단위로 기록된다", () => {
    const config = visionConfigFromEnv({
      VISION_API_KEY: "k",
      VISION_RATE_PER_MINUTE: "100",
      VISION_DAILY_LIMIT: "2",
      VISION_GLOBAL_DAILY_LIMIT: "100",
    });
    const user = `daily-${Math.random()}`;
    expect(consumeVisionAttempt(config, user)).toBe(true);
    expect(consumeVisionAttempt(config, user)).toBe(true);
    expect(consumeVisionAttempt(config, user)).toBe(false);
  });

  test("Vercel에서는 총시간 예산이 50초로 캡된다", () => {
    const config = visionConfigFromEnv({
      VERCEL: "1",
      VISION_TIMEOUT_MS: "120000",
    });
    expect(config.totalTimeoutMs).toBe(50_000);
    expect(visionConfigFromEnv({}).totalTimeoutMs).toBe(90_000);
  });
});

function legacyDbFile(dataDir: string, userId: string, upto: number): string {
  const usersDir = join(dataDir, "users");
  mkdirSync(usersDir, { recursive: true });
  const file = join(usersDir, userDbFileName(userId));
  const sqlite = new Database(file, { create: true });
  const files = [
    "0001_initial.sql",
    "0002_checks_and_settings.sql",
    "0003_neujoh2_snapshot_anchor_revision.sql",
    "0004_hybrid_idempotency_preference_baseline_revision.sql",
    "0005_experiment_evaluation_tables.sql",
  ].slice(0, upto);
  for (const name of files) {
    const sql = readFileSync(join(migrationsDir, name), "utf8").replaceAll(
      "--> statement-breakpoint",
      ";",
    );
    sqlite.exec(sql);
  }
  sqlite.close();
  return file;
}

describe("RT-01 migration baseline", () => {
  test("추적 테이블 없는 최신 app.db 복사본이 데이터 보존하며 열린다", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-rt01-"));
    const file = legacyDbFile(dataDir, "legacy-user", 5);
    const sqlite = new Database(file);
    sqlite.exec(
      `INSERT INTO settings (id, alarm_enabled, alarm_slot) VALUES (1, 1, 'night')`,
    );
    sqlite.close();

    const { db } = openUserDb(dataDir, migrationsDir, "legacy-user");
    const rows = await db.select().from(schema.settings);
    expect(rows[0]?.alarmSlot).toBe("night");
    // 재오픈도 멱등하다
    const again = openUserDb(dataDir, migrationsDir, "legacy-user");
    expect((await again.db.select().from(schema.settings)).length).toBe(1);
  });

  test("중간 단계(0002) DB는 남은 migration만 적용된다", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-rt01b-"));
    legacyDbFile(dataDir, "mid-user", 2);
    const { db, sqlite } = openUserDb(dataDir, migrationsDir, "mid-user");
    const tables = (
      sqlite
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).toContain("experiment_measurements");
    expect(tables).toContain("anchor_baseline");
    expect(await db.select().from(schema.checks)).toEqual([]);
  });

  test("적용된 migration 파일이 바뀌면 drift로 거부한다", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-drift-"));
    const drift = openUserDb(dataDir, migrationsDir, "drift-user");
    drift.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const tamperedDir = mkdtempSync(join(tmpdir(), "oemo-mig-"));
    cpSync(migrationsDir, tamperedDir, { recursive: true });
    writeFileSync(
      join(tamperedDir, "0005_experiment_evaluation_tables.sql"),
      readFileSync(
        join(tamperedDir, "0005_experiment_evaluation_tables.sql"),
        "utf8",
      ) + "\n-- tampered\n",
    );
    const dataDir2 = mkdtempSync(join(tmpdir(), "oemo-drift2-"));
    mkdirSync(join(dataDir2, "users"), { recursive: true });
    copyFileSync(
      join(dataDir, "users", userDbFileName("drift-user")),
      join(dataDir2, "users", userDbFileName("drift-user")),
    );
    expect(() => openUserDb(dataDir2, tamperedDir, "drift-user")).toThrow(
      /drift/,
    );
  });

  test("DB 파일 총수 상한과 캐시 LRU가 동작한다", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-cap-"));
    openUserDb(dataDir, migrationsDir, "cap-a", { maxUserDbs: 1 });
    expect(() =>
      openUserDb(dataDir, migrationsDir, "cap-b", { maxUserDbs: 1 }),
    ).toThrow(UserDbLimitError);

    const lruDir = mkdtempSync(join(tmpdir(), "oemo-lru-"));
    const first = openUserDb(lruDir, migrationsDir, "lru-a", { cacheMax: 2 });
    openUserDb(lruDir, migrationsDir, "lru-b", { cacheMax: 2 });
    openUserDb(lruDir, migrationsDir, "lru-c", { cacheMax: 2 });
    // 가장 오래된 핸들은 close됐다
    expect(() => first.sqlite.query("SELECT 1").get()).toThrow();
  });
});

describe("backup/restore", () => {
  test("백업 후 복원하면 기록이 돌아온다", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-backup-"));
    const { db } = openUserDb(dataDir, migrationsDir, "backup-user");
    await db
      .insert(schema.settings)
      .values({ id: 1, alarmEnabled: true, alarmSlot: "morning" });
    const backupDir = join(dataDir, "backup-out");
    execFileSync(
      "bash",
      [join(repoRoot, "standalone/scripts/backup-data.sh"), backupDir],
      { env: { ...process.env, DATA_DIR: dataDir }, stdio: "pipe" },
    );
    expect(existsSync(join(backupDir, "manifest.sha256"))).toBe(true);

    const restoreDir = mkdtempSync(join(tmpdir(), "oemo-restore-"));
    execFileSync(
      "bash",
      [join(repoRoot, "standalone/scripts/restore-data.sh"), backupDir],
      { env: { ...process.env, DATA_DIR: restoreDir }, stdio: "pipe" },
    );
    const restored = openUserDb(restoreDir, migrationsDir, "backup-user");
    const rows = await restored.db.select().from(schema.settings);
    expect(rows[0]?.alarmSlot).toBe("morning");
    rmSync(dataDir, { recursive: true, force: true });
  });
});
