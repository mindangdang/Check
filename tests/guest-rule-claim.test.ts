// 게스트 Rule 서버 원자 claim 액션 계약. SQL 자체의 동시성은 운영
// PostgreSQL에서 검증되지 않았으며(NOT_VERIFIED), 여기서는 핸들러가
// binding/epoch를 대조하고 claim을 서버 store에 위임하는지, 그리고
// 다른 measurement의 AI 분석이 핸들러 단계에서 차단되는지 본다.
import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";

mock.module("@hatch/space-sdk", () => import("../standalone/shims/space-sdk"));
const { guestActions } = await import("../standalone/guest");

const binding = "b".repeat(64);

function ctxWith(ruleMeasurementId: string | null) {
  const claims: string[] = [];
  return {
    claims,
    ctx: {
      postgres: {
        guest: { binding },
        guestEpoch: () => 2,
        guestStatus: async () => ({
          state: "available", epoch: 2, measurementId: null, ruleMeasurementId,
        }),
        guestRuleClaim: async (measurementId: string) => {
          claims.push(measurementId);
          return { measurementId, epoch: 2 };
        },
      },
    } as any,
  };
}

describe("guestClaimRule", () => {
  test("binding/epoch가 맞으면 서버 claim에 위임한다", async () => {
    const { ctx, claims } = ctxWith(null);
    const out = await guestActions.guestClaimRule.handler(ctx, {
      binding, epoch: 2, measurementId: "m-1",
    });
    expect(out).toEqual({ measurementId: "m-1", epoch: 2 });
    expect(claims).toEqual(["m-1"]);
  });

  test("binding/epoch 불일치는 claim 없이 거부한다", async () => {
    const { ctx, claims } = ctxWith(null);
    await expect(guestActions.guestClaimRule.handler(ctx, {
      binding: "c".repeat(64), epoch: 2, measurementId: "m-1",
    })).rejects.toThrow("SNAPSHOT_CHANGED");
    await expect(guestActions.guestClaimRule.handler(ctx, {
      binding, epoch: 3, measurementId: "m-1",
    })).rejects.toThrow("SNAPSHOT_CHANGED");
    expect(claims).toEqual([]);
  });

  test("Rule 소비와 다른 measurement의 AI 분석은 TRIAL_USED로 차단한다", async () => {
    const { ctx } = ctxWith("m-rule");
    const args = {
      binding, epoch: 2, consent: true as const,
      input: { measurementId: "m-other" },
      image: { dataBase64: "x".repeat(200), mimeType: "image/jpeg" },
    } as any;
    await expect(guestActions.guestAnalyze.handler(ctx, args))
      .rejects.toThrow("TRIAL_USED");
  });

  test("003 SQL은 owners 행 잠금 아래에서 claim하고 철회로 지우지 않는다", () => {
    const sql = readFileSync(
      new URL("../standalone/postgres/003_guest_rule_claim.sql", import.meta.url), "utf8");
    expect(sql).toContain("guest_rule_claim");
    expect(sql).toContain("for update");
    expect(sql).toContain("rule_measurement_id is distinct from mid");
    expect(sql).not.toContain("rule_measurement_id=null");
    expect(sql).not.toContain("rule_measurement_id = null");
  });
});
