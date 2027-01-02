// 게스트 Rule 서버 원자 claim 액션 계약. SQL 자체의 동시성은 운영
// PostgreSQL에서 검증되지 않았으며(NOT_VERIFIED), 여기서는 핸들러가
// binding/epoch를 대조하고 claim을 서버 store에 위임하는지, 그리고
// 다른 measurement·다른 사진 해시의 AI 분석이 핸들러 단계에서
// 차단되는지 본다. SQL 순서·바인딩은 정적 계약으로 고정한다.
import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";

mock.module("@hatch/space-sdk", () => import("../standalone/shims/space-sdk"));
const { guestActions } = await import("../standalone/guest");

const binding = "b".repeat(64);
const hashA = "1".repeat(64);
const hashB = "2".repeat(64);

function ctxWith(trial: Record<string, unknown>) {
  const claims: unknown[][] = [];
  return {
    claims,
    ctx: {
      postgres: {
        guest: { binding },
        guestEpoch: () => 2,
        guestStatus: async () => ({
          state: "available", epoch: 2, measurementId: null,
          ruleMeasurementId: null, ruleImageSha256: null,
          ruleVisionImageSha256: null, ...trial,
        }),
        guestRuleClaim: async (...args: unknown[]) => {
          claims.push(args);
          return { measurementId: args[0], epoch: 2 };
        },
      },
    } as any,
  };
}

const analyzeArgs = (input: Record<string, unknown>) => ({
  binding, epoch: 2, consent: true as const,
  input,
  image: { dataBase64: "x".repeat(200), mimeType: "image/jpeg" },
}) as any;

describe("guestClaimRule", () => {
  test("binding/epoch가 맞으면 사진 해시와 함께 서버 claim에 위임한다", async () => {
    const { ctx, claims } = ctxWith({});
    const out = await guestActions.guestClaimRule.handler(ctx, {
      binding, epoch: 2, measurementId: "m-1",
      imageSha256: hashA, visionImageSha256: null,
    });
    expect(out).toEqual({ measurementId: "m-1", epoch: 2 });
    expect(claims).toEqual([["m-1", hashA, null]]);
  });

  test("binding/epoch 불일치는 claim 없이 거부한다", async () => {
    const { ctx, claims } = ctxWith({});
    await expect(guestActions.guestClaimRule.handler(ctx, {
      binding: "c".repeat(64), epoch: 2, measurementId: "m-1",
    })).rejects.toThrow("SNAPSHOT_CHANGED");
    await expect(guestActions.guestClaimRule.handler(ctx, {
      binding, epoch: 3, measurementId: "m-1",
    })).rejects.toThrow("SNAPSHOT_CHANGED");
    expect(claims).toEqual([]);
  });

  test("Rule 소비와 다른 measurement의 AI 분석은 TRIAL_USED로 차단한다", async () => {
    const { ctx } = ctxWith({ ruleMeasurementId: "m-rule", ruleImageSha256: hashA });
    await expect(guestActions.guestAnalyze.handler(ctx, analyzeArgs({
      measurementId: "m-other", imageSha256: hashA,
    }))).rejects.toThrow("TRIAL_USED");
  });

  test("같은 measurementId에 다른 사진을 붙인 AI 업그레이드는 차단한다", async () => {
    const bound = { ruleMeasurementId: "m-1", ruleImageSha256: hashA };
    // 채점 사진 해시가 다르면 차단.
    await expect(guestActions.guestAnalyze.handler(ctxWith(bound).ctx,
      analyzeArgs({ measurementId: "m-1", imageSha256: hashB })))
      .rejects.toThrow("TRIAL_USED");
    // vision 축소본 해시를 새로 붙여 다른 사진을 보내는 우회도 차단.
    await expect(guestActions.guestAnalyze.handler(ctxWith(bound).ctx,
      analyzeArgs({ measurementId: "m-1", imageSha256: hashA, visionImageSha256: hashB })))
      .rejects.toThrow("TRIAL_USED");
    // 해시 없이 기록된 구 claim은 바인딩을 확인할 수 없어 차단(fail-closed).
    await expect(guestActions.guestAnalyze.handler(
      ctxWith({ ruleMeasurementId: "m-1", ruleImageSha256: null }).ctx,
      analyzeArgs({ measurementId: "m-1", imageSha256: hashA })))
      .rejects.toThrow("TRIAL_USED");
  });

  test("바인딩된 해시와 일치하면 AI 경로의 다음 단계로 진행한다", async () => {
    // 완료 상태지만 복원본이 없는 fixture라 바인딩 통과 후
    // ANALYSIS_UNCERTAIN에서 멈춘다. TRIAL_USED가 아니어야 한다.
    const { ctx } = ctxWith({
      state: "completed", measurementId: "m-1",
      ruleMeasurementId: "m-1", ruleImageSha256: hashA,
    });
    await expect(guestActions.guestAnalyze.handler(ctx,
      analyzeArgs({ measurementId: "m-1", imageSha256: hashA })))
      .rejects.toThrow("ANALYSIS_UNCERTAIN");
  });

  test("002·003 SQL은 순서 무관·재실행 가능하고 해시 바인딩을 강제한다", () => {
    const read = (name: string) => readFileSync(
      new URL(`../standalone/postgres/${name}`, import.meta.url), "utf8");
    const sql002 = read("002_guest_trial.sql");
    const sql003 = read("003_guest_rule_claim.sql");
    for (const sql of [sql002, sql003]) {
      // 현재 배치를 본문 표지로 분류해 재배치하므로 적용 순서와
      // 재실행에 무관하게 같은 최종 연결이 된다.
      expect(sql).toContain("guest_rule_claim");
      expect(sql).toContain("guest_context");
      expect(sql).toContain("check_transition_tmp_");
      expect(sql).toContain("add column if not exists guest_until");
      expect(sql).toContain("create index if not exists guest_expiry");
    }
    expect(sql003).toContain("add column if not exists rule_image_sha256");
    expect(sql003).toContain("add column if not exists rule_vision_image_sha256");
    expect(sql003).toContain("for update");
    expect(sql003).toContain("rule_measurement_id is distinct from mid");
    // 같은 measurement 재claim은 같은 해시일 때만 멱등하다.
    expect(sql003).toContain("o.rule_image_sha256 is distinct from img");
    // issue·claim 양쪽에서 바인딩 해시를 대조한다.
    expect(sql003).toContain("p#>>'{evaluation,imageSha256}'");
    expect(sql003).toContain("p#>>'{guard,imageHash}'");
    expect(sql003).not.toContain("rule_measurement_id=null");
    expect(sql003).not.toContain("rule_measurement_id = null");
    expect(sql003).not.toContain("rule_image_sha256=null");
  });
});
