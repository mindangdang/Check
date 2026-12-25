// Vision 실패 분류 회귀 테스트.
// 미설정(VISION_UNAVAILABLE)/인증 실패는 재시도 불가로 분류되어
// 클라이언트가 토글·재시도 버튼을 노출하지 않는다. config.js가
// visionConfigured를 내려줘 촬영 전에 비활성화할 수 있어야 한다.

import { describe, expect, mock, test } from "bun:test";
import { z } from "zod";
import { classifyVisionFailure } from "../server/src/shared/vision";
import { createInference, visionConfigFromEnv } from "../standalone/vision";

mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { createApp } = await import("../standalone/app");

describe("classifyVisionFailure", () => {
  test("미설정은 재시도 불가 + 준비 중 문구", () => {
    const f = classifyVisionFailure("VISION_UNAVAILABLE: 설정되지 않았어요");
    expect(f.kind).toBe("unavailable");
    expect(f.retryable).toBe(false);
    expect(f.userMessage).toContain("준비 중");
  });

  test("인증 실패는 재시도 불가", () => {
    const f = classifyVisionFailure("VISION_AUTH_FAILED: 연결 문제");
    expect(f.kind).toBe("auth");
    expect(f.retryable).toBe(false);
  });

  test("rate limit·타임아웃·일반 실패는 재시도 가능", () => {
    expect(classifyVisionFailure("VISION_RATE_LIMITED").retryable).toBe(true);
    expect(classifyVisionFailure("VISION_TIMEOUT").kind).toBe("timeout");
    expect(classifyVisionFailure("VISION_TIMEOUT").retryable).toBe(true);
    expect(classifyVisionFailure("VISION_FAILED").retryable).toBe(true);
  });

  test("권한 없음·취소는 재시도 불가", () => {
    expect(classifyVisionFailure("FORBIDDEN").retryable).toBe(false);
    expect(classifyVisionFailure("VISION_CANCELLED").retryable).toBe(false);
  });
});

describe("config.js visionConfigured", () => {
  async function configText(env: Record<string, string>) {
    const app = createApp({ env, openDb: () => ({ db: null }) });
    const res = await app.handle(new Request("https://x.example/config.js"));
    expect(res?.status).toBe(200);
    return (await res?.text()) ?? "";
  }

  test("키 없으면 false, 있으면 true", async () => {
    expect(await configText({})).toContain('"visionConfigured":false');
    expect(await configText({ VISION_API_KEY: "test-key" })).toContain(
      '"visionConfigured":true',
    );
  });
});

describe("제공자 오류 구분", () => {
  const schema = z.object({ ok: z.boolean() });

  async function failureWithStatus(status: number): Promise<string> {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("provider error", { status })) as unknown as typeof fetch;
    try {
      const inference = createInference(
        visionConfigFromEnv({ VISION_API_KEY: "test-key" }),
        `vision-failure-user-${status}`,
      );
      await inference.complete("prompt", { schema });
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : "";
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  test("401은 VISION_AUTH_FAILED로 즉시 구분된다", async () => {
    expect(await failureWithStatus(401)).toContain("VISION_AUTH_FAILED");
  });

  test("429는 VISION_RATE_LIMITED로 구분된다", async () => {
    expect(await failureWithStatus(429)).toContain("VISION_RATE_LIMITED");
  });

  test("키 없으면 VISION_UNAVAILABLE", async () => {
    const inference = createInference(visionConfigFromEnv({}), "no-key-user");
    await expect(inference.complete("prompt", { schema })).rejects.toThrow(
      "VISION_UNAVAILABLE",
    );
  });
});
