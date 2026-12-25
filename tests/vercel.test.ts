// Vercel staging 적응 회귀 테스트: 인증 모드 결정(fail-closed 포함)과
// 기록 영속성 판정. 실제 Vercel 배포·실기기·Supabase 왕복은
// NOT_VERIFIED이며 docs/VERCEL-STAGING.md에 절차를 남긴다.
// Node DB(db-node.ts)는 bun 테스트 런타임이 아닌 Node에서 검증한다
// (빌드 산출물 스모크).

import { describe, expect, test } from "bun:test";
import {
  recordsArePersistent,
  resolveRuntimeAuth,
} from "../standalone/runtime-config";

describe("runtime auth resolution", () => {
  test("Supabase env만 있으면 JWT, staging과 동시 설정은 거부한다 (SEC-02)", () => {
    const jwt = {
      AUTH_JWKS_URL: "https://example.supabase.co/auth/v1/.well-known/jwks.json",
      AUTH_ISSUER: "https://example.supabase.co/auth/v1",
    };
    const auth = resolveRuntimeAuth(jwt);
    expect(auth.mode).toBe("jwt");
    expect(auth.authConfig?.mode).toBe("jwt");
    expect(
      resolveRuntimeAuth({
        ...jwt,
        STAGING_MODE: "1",
        STAGING_ACCESS_TOKEN: "test-staging-token-0123456789",
        VERCEL_ENV: "preview",
      }).mode,
    ).toBe("unconfigured");
  });

  test("STAGING_MODE=1은 Preview에서만 staging으로 열린다", () => {
    const token = { STAGING_ACCESS_TOKEN: "test-staging-token-0123456789" };
    expect(
      resolveRuntimeAuth({ STAGING_MODE: "1", ...token, VERCEL_ENV: "preview" })
        .mode,
    ).toBe("staging");
    expect(
      resolveRuntimeAuth({
        STAGING_MODE: "1",
        ...token,
        VERCEL_ENV: "development",
      }).stagingUserId,
    ).toBe("staging-user");
    expect(resolveRuntimeAuth({ STAGING_MODE: "1", ...token }).mode).toBe(
      "staging",
    );
    // 토큰 없으면 staging이 열리지 않는다 (SEC-01)
    expect(
      resolveRuntimeAuth({ STAGING_MODE: "1", VERCEL_ENV: "preview" }).mode,
    ).toBe("unconfigured");
  });

  test("production 배포에서는 staging을 거부한다 (fail-closed)", () => {
    const auth = resolveRuntimeAuth({
      STAGING_MODE: "1",
      STAGING_ACCESS_TOKEN: "test-staging-token-0123456789",
      VERCEL_ENV: "production",
    });
    expect(auth.mode).toBe("unconfigured");
    expect(auth.reason).toContain("production");
  });

  test("아무 설정도 없으면 unconfigured로 닫힌다", () => {
    expect(resolveRuntimeAuth({}).mode).toBe("unconfigured");
    expect(resolveRuntimeAuth({ STAGING_MODE: "0" }).mode).toBe(
      "unconfigured",
    );
  });

  test("AUTH_MODE=dev는 로컬에서만, production NODE_ENV에서는 거부", () => {
    expect(resolveRuntimeAuth({ AUTH_MODE: "dev" }).mode).toBe("dev");
    expect(
      resolveRuntimeAuth({ AUTH_MODE: "dev", NODE_ENV: "production" }).mode,
    ).toBe("unconfigured");
  });
});

describe("records persistence", () => {
  test("Vercel 기본(/tmp)은 비영속, DATA_DIR 명시 시 영속으로 본다", () => {
    expect(recordsArePersistent({ VERCEL: "1" })).toBe(false);
    expect(recordsArePersistent({ VERCEL: "1", DATA_DIR: "/tmp/x" })).toBe(
      false,
    );
    expect(recordsArePersistent({ DATA_DIR: "/data" })).toBe(true);
    expect(recordsArePersistent({})).toBe(true);
  });
});
