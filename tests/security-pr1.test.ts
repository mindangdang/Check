// PR-1 회귀 테스트 (감사 SEC-01/02/03 재현 케이스).
// 무토큰 staging 파괴적 액션, cross-origin/simple-request CSRF,
// 인증 모드 조합 우회를 거부하는지 검증한다.

import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 독립 레포에는 @hatch/space-sdk가 없으므로 빌드 alias와 동일하게
// shim으로 연결한다 (standalone/build.ts 참조).
mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { createApp } = await import("../standalone/app");
import { openUserDb } from "../standalone/db";
import { resolveRuntimeAuth } from "../standalone/runtime-config";

const TOKEN = "test-staging-token-0123456789";
const migrationsDir = join(import.meta.dir, "..", "drizzle");

function stagingApp() {
  const dataDir = mkdtempSync(join(tmpdir(), "oemo-pr1-"));
  return createApp({
    env: {
      STAGING_MODE: "1",
      STAGING_ACCESS_TOKEN: TOKEN,
      VERCEL_ENV: "preview",
    },
    openDb: (userId) => openUserDb(dataDir, migrationsDir, userId),
  });
}

function actionReq(
  name: string,
  headers: Record<string, string> = {},
  body: unknown = { args: {} },
): Request {
  return new Request(`https://staging.example/api/actions/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("SEC-01 staging 게이트", () => {
  test("무토큰 resetChecks/listChecks는 401", async () => {
    const app = stagingApp();
    expect((await app.handle(actionReq("resetChecks")))?.status).toBe(401);
    expect((await app.handle(actionReq("listChecks")))?.status).toBe(401);
  });

  test("틀린 토큰은 401, 맞는 토큰은 통과", async () => {
    const app = stagingApp();
    const wrong = await app.handle(
      actionReq("listChecks", { "x-staging-token": "wrong-token-000000" }),
    );
    expect(wrong?.status).toBe(401);
    const ok = await app.handle(
      actionReq("listChecks", { "x-staging-token": TOKEN }),
    );
    expect(ok?.status).toBe(200);
  });

  test("토큰 미설정/짧은 토큰이면 staging 자체가 닫힌다", () => {
    expect(
      resolveRuntimeAuth({ STAGING_MODE: "1", VERCEL_ENV: "preview" }).mode,
    ).toBe("unconfigured");
    expect(
      resolveRuntimeAuth({
        STAGING_MODE: "1",
        STAGING_ACCESS_TOKEN: "short",
        VERCEL_ENV: "preview",
      }).mode,
    ).toBe("unconfigured");
  });
});

describe("SEC-02 모드 상호배타", () => {
  test("JWT+dev, JWT+staging, staging+dev 조합은 unconfigured", () => {
    const jwt = {
      AUTH_JWKS_URL: "https://example.supabase.co/auth/v1/.well-known/jwks.json",
      AUTH_ISSUER: "https://example.supabase.co/auth/v1",
    };
    expect(resolveRuntimeAuth({ ...jwt, AUTH_MODE: "dev" }).mode).toBe(
      "unconfigured",
    );
    expect(
      resolveRuntimeAuth({
        ...jwt,
        STAGING_MODE: "1",
        STAGING_ACCESS_TOKEN: TOKEN,
        VERCEL_ENV: "preview",
      }).mode,
    ).toBe("unconfigured");
    expect(
      resolveRuntimeAuth({
        STAGING_MODE: "1",
        STAGING_ACCESS_TOKEN: TOKEN,
        AUTH_MODE: "dev",
        VERCEL_ENV: "preview",
      }).mode,
    ).toBe("unconfigured");
  });

  test("부분 JWT 설정, 알 수 없는 AUTH_MODE/STAGING_MODE 값 거부", () => {
    expect(resolveRuntimeAuth({ AUTH_JWKS_URL: "https://x" }).mode).toBe(
      "unconfigured",
    );
    expect(resolveRuntimeAuth({ AUTH_MODE: "magic" }).mode).toBe(
      "unconfigured",
    );
    expect(
      resolveRuntimeAuth({ STAGING_MODE: "yes", STAGING_ACCESS_TOKEN: TOKEN })
        .mode,
    ).toBe("unconfigured");
  });

  test("staging은 Vercel 밖 production(NODE_ENV)에서도 거부, dev production은 throw 아닌 unconfigured", () => {
    expect(
      resolveRuntimeAuth({
        STAGING_MODE: "1",
        STAGING_ACCESS_TOKEN: TOKEN,
        NODE_ENV: "production",
      }).mode,
    ).toBe("unconfigured");
    expect(
      resolveRuntimeAuth({ AUTH_MODE: "dev", NODE_ENV: "production" }).mode,
    ).toBe("unconfigured");
    // Vercel Preview는 NODE_ENV=production이어도 staging 허용
    expect(
      resolveRuntimeAuth({
        STAGING_MODE: "1",
        STAGING_ACCESS_TOKEN: TOKEN,
        VERCEL_ENV: "preview",
        NODE_ENV: "production",
      }).mode,
    ).toBe("staging");
  });
});

describe("SEC-03 Origin/content-type", () => {
  test("cross-origin JSON 요청은 토큰이 맞아도 403", async () => {
    const app = stagingApp();
    const res = await app.handle(
      actionReq("resetChecks", {
        "x-staging-token": TOKEN,
        origin: "https://evil.example",
      }),
    );
    expect(res?.status).toBe(403);
  });

  test("text/plain simple request는 415", async () => {
    const app = stagingApp();
    const res = await app.handle(
      actionReq(
        "resetChecks",
        { "x-staging-token": TOKEN, "content-type": "text/plain" },
        '{"args":{}}',
      ),
    );
    expect(res?.status).toBe(415);
  });

  test("same-origin JSON + 토큰은 통과", async () => {
    const app = stagingApp();
    const res = await app.handle(
      actionReq("listChecks", {
        "x-staging-token": TOKEN,
        origin: "https://staging.example",
      }),
    );
    expect(res?.status).toBe(200);
  });
});
