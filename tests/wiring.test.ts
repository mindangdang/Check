// 남은 연결 작업 회귀 테스트:
// 1. usage store ↔ Vision 경로 (재시작 후 일일 상한, kill switch)
// 3. NEUJOH_ENGINE config.js 노출 + scoreLearned legacy fallback
// 4. /api/analytics sink (sanitize된 이벤트만 구조화 로그, PII 금지)
// 공유 카드 포맷 UI는 브라우저 canvas라 여기서 검증하지 않는다
// (spec/헬퍼는 production.test.ts, 실기기 동작은 NOT_VERIFIED).

import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { createApp } = await import("../standalone/app");
import { openUserDb } from "../standalone/db";
import {
  openUsageStore,
  usageConfigForVision,
  type UsageConfig,
} from "../standalone/usage";
import {
  createInference,
  visionConfigFromEnv,
} from "../standalone/vision";

const TOKEN = "test-staging-token-0123456789";
const migrationsDir = join(import.meta.dir, "..", "drizzle");

function stagingApp(
  extraEnv: Record<string, string> = {},
  usageStore?: ReturnType<typeof openUsageStore>,
) {
  const dataDir = mkdtempSync(join(tmpdir(), "oemo-wiring-"));
  return createApp({
    env: {
      STAGING_MODE: "1",
      STAGING_ACCESS_TOKEN: TOKEN,
      VERCEL_ENV: "preview",
      ...extraEnv,
    },
    openDb: (userId) => openUserDb(dataDir, migrationsDir, userId),
    usageStore,
  });
}

function actionReq(name: string, args: unknown): Request {
  return new Request(`https://staging.example/api/actions/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-staging-token": TOKEN,
    },
    body: JSON.stringify({ args }),
  });
}

const usageConfig: UsageConfig = {
  subjectDailyLimit: 1,
  globalDailyLimit: 10,
  globalDailyCostLimitUsd: 0,
  envKillSwitch: false,
  failClosed: true,
  retentionDays: 90,
};

describe("usage ↔ Vision 연결", () => {
  test("재시작(재오픈) 후에도 일일 상한이 유지되고 인메모리 캡과 충돌하지 않는다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oemo-wiring-usage-"));
    const config = visionConfigFromEnv({
      VISION_API_KEY: "test-key",
      // 인메모리 일일 상한은 넉넉하게 — 영속 캡(1회)이 먼저 막아야 한다
      VISION_DAILY_LIMIT: "30",
      VISION_RATE_PER_MINUTE: "60",
    });
    const schema = z.object({ ok: z.boolean() });
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    try {
      const first = openUsageStore(dir, usageConfig);
      const inf1 = createInference(config, "wiring-user-a", first);
      await expect(inf1.complete("p", { schema })).resolves.toEqual({ ok: true });
      first.close();

      // 재시작 시뮬레이션: store 재오픈 + 새 inference. 상한 1회 소진 상태 유지.
      const reopened = openUsageStore(dir, usageConfig);
      const inf2 = createInference(config, "wiring-user-a", reopened);
      await expect(inf2.complete("p", { schema })).rejects.toThrow(
        "VISION_RATE_LIMITED",
      );
      expect(fetchCalls).toBe(1); // 거부된 시도는 제공자를 부르지 않는다
      // 다른 사용자는 영향 없음
      const inf3 = createInference(config, "wiring-user-b", reopened);
      await expect(inf3.complete("p", { schema })).resolves.toEqual({ ok: true });
      reopened.close();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("kill switch(env/DB)가 Vision을 즉시 막는다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oemo-wiring-kill-"));
    const schema = z.object({ ok: z.boolean() });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("fetch must not be called");
    }) as unknown as typeof fetch;
    try {
      // env kill switch는 store 없이도 동작한다
      const envKilled = createInference(
        visionConfigFromEnv({ VISION_API_KEY: "k", USAGE_KILL_SWITCH: "1" }),
        "wiring-kill-env",
      );
      await expect(envKilled.complete("p", { schema })).rejects.toThrow(
        "VISION_RATE_LIMITED",
      );
      // DB kill switch
      const store = openUsageStore(dir, usageConfig);
      store.setKillSwitch(true, "test");
      const dbKilled = createInference(
        visionConfigFromEnv({ VISION_API_KEY: "k" }),
        "wiring-kill-db",
        store,
      );
      await expect(dbKilled.complete("p", { schema })).rejects.toThrow(
        "VISION_RATE_LIMITED",
      );
      store.close();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("usageConfigForVision은 USAGE_* 미설정 시 Vision 상한을 따른다", () => {
    const aligned = usageConfigForVision(
      {},
      { dailyLimit: 7, globalDailyLimit: 70 },
    );
    expect(aligned.subjectDailyLimit).toBe(7);
    expect(aligned.globalDailyLimit).toBe(70);
    const overridden = usageConfigForVision(
      { USAGE_SUBJECT_DAILY_LIMIT: "3" },
      { dailyLimit: 7, globalDailyLimit: 70 },
    );
    expect(overridden.subjectDailyLimit).toBe(3);
    expect(overridden.globalDailyLimit).toBe(70);
  });
});

describe("NEUJOH_ENGINE 연결", () => {
  test("config.js 기본 legacy, learned/prototype 노출, 무효값은 legacy", async () => {
    for (const [env, expected] of [
      [{}, '"neujohEngine":"legacy"'],
      [{ NEUJOH_ENGINE: "learned" }, '"neujohEngine":"learned"'],
      [{ NEUJOH_ENGINE: "prototype" }, '"neujohEngine":"prototype"'],
      [{ NEUJOH_ENGINE: "bogus" }, '"neujohEngine":"legacy"'],
    ] as const) {
      const app = stagingApp(env);
      const res = await app.handle(
        new Request("https://staging.example/config.js"),
      );
      expect(await res!.text()).toContain(expected);
    }
  });

  test("scoreLearned: legacy 기본·활성 모델 없으면 fallback, 가짜 점수 없음", async () => {
    const args = {
      embedding: new Array(512).fill(0.01),
      gender: "male",
      localFeatures: null,
    };
    for (const env of [{}, { NEUJOH_ENGINE: "learned" }, { NEUJOH_ENGINE: "prototype" }] as Record<string, string>[]) {
      const app = stagingApp(env);
      const res = await app.handle(actionReq("scoreLearned", args));
      expect(res?.status).toBe(200);
      const body = (await res!.json()) as {
        result: { score: number | null; fallback: boolean; engine: string };
      };
      expect(body.result.score).toBeNull();
      expect(body.result.fallback).toBe(true);
      expect(body.result.engine).toBe(env.NEUJOH_ENGINE ?? "legacy");
    }
  });
});

describe("/api/analytics sink", () => {
  test("sanitize된 이벤트만 로그되고 PII는 남지 않는다", async () => {
    const app = stagingApp();
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...parts: unknown[]) => logs.push(parts.join(" "));
    try {
      const res = await app.handle(
        new Request("https://staging.example/api/analytics", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            event: "share_completed",
            occurredAt: 1_767_000_123_456,
            props: {
              score: 82,
              shareFormat: "story-9x16",
              photoIncluded: false,
              email: "user@example.com",
              userId: "secret-user-id",
              photoUrl: "data:image/jpeg;base64,AAAA",
            },
          }),
        }),
      );
      expect(res?.status).toBe(202);
    } finally {
      console.log = originalLog;
    }
    const analyticsLogs = logs.filter((l) => l.includes('"analytics"'));
    expect(analyticsLogs.length).toBe(1);
    expect(analyticsLogs[0]).toContain("share_completed");
    expect(analyticsLogs[0]).toContain("75-89"); // 원점수 대신 구간
    expect(analyticsLogs[0]).not.toContain("user@example.com");
    expect(analyticsLogs[0]).not.toContain("secret-user-id");
    expect(analyticsLogs[0]).not.toContain("base64");
  });

  test("allowlist 밖 이벤트는 400, ANALYTICS_ENABLED=0이면 수집 없음", async () => {
    const app = stagingApp();
    const bad = await app.handle(
      new Request("https://staging.example/api/analytics", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "steal_everything", props: {} }),
      }),
    );
    expect(bad?.status).toBe(400);

    const disabled = stagingApp({ ANALYTICS_ENABLED: "0" });
    const res = await disabled.handle(
      new Request("https://staging.example/api/analytics", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "app_open", props: {} }),
      }),
    );
    expect(res?.status).toBe(202);
    expect(((await res!.json()) as { accepted: boolean }).accepted).toBe(false);
  });
});
