// 독립 실행(standalone) 회귀 테스트: 인증 설정 fail-closed, 사용자별 DB
// 격리, deferred raw SQL + batch 원자성(revision guard 전제), Vision
// rate limit. 실제 Supabase/Vision 제공자·실기기 검증은 NOT_VERIFIED이며
// docs/MIGRATION.md에 절차를 남긴다.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { authConfigFromEnv, verifyBearerToken } from "../standalone/auth";
import { openUserDb, userDbFileName } from "../standalone/db";
import { checkVisionRateLimit } from "../standalone/vision";
import * as schema from "../server/src/schema";

const migrationsDir = join(import.meta.dir, "..", "drizzle");

describe("standalone auth config", () => {
  test("production에서 AUTH_MODE=dev를 거부한다", () => {
    expect(() =>
      authConfigFromEnv({ AUTH_MODE: "dev", NODE_ENV: "production" }),
    ).toThrow();
  });
  test("JWKS/issuer 없으면 기동을 거부한다", () => {
    expect(() => authConfigFromEnv({})).toThrow();
  });
  test("토큰 없으면 null (401 경로)", async () => {
    const config = authConfigFromEnv({
      AUTH_JWKS_URL: "https://example.supabase.co/auth/v1/.well-known/jwks.json",
      AUTH_ISSUER: "https://example.supabase.co/auth/v1",
    });
    expect(await verifyBearerToken(config, null)).toBeNull();
    expect(await verifyBearerToken(config, "Bearer not-a-jwt")).toBeNull();
  });
});

describe("standalone per-user DB", () => {
  test("사용자마다 다른 파일, 기록이 격리된다", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-standalone-"));
    expect(userDbFileName("user-a")).not.toBe(userDbFileName("user-b"));
    const a = openUserDb(dataDir, migrationsDir, "user-a");
    const b = openUserDb(dataDir, migrationsDir, "user-b");
    await a.db
      .insert(schema.settings)
      .values({ id: 1, alarmEnabled: true, alarmSlot: "night" });
    const rowsB = await b.db.select().from(schema.settings);
    expect(rowsB.length).toBe(0);
    const rowsA = await a.db.select().from(schema.settings);
    expect(rowsA[0]?.alarmSlot).toBe("night");
  });

  test("batch 안 deferred raw SQL은 원자적으로 롤백된다", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-standalone-"));
    const { db } = openUserDb(dataDir, migrationsDir, "batch-user");
    // 첫 문장은 성공, 둘째는 UNIQUE 충돌 -> 전체 롤백되어야 한다
    await expect(
      db.batch([
        db.run(
          sql`INSERT INTO settings (id, alarm_enabled, alarm_slot) VALUES (1, 1, 'morning')`,
        ),
        db.run(
          sql`INSERT INTO settings (id, alarm_enabled, alarm_slot) VALUES (1, 0, 'night')`,
        ),
      ]),
    ).rejects.toThrow();
    const rows = await db.select().from(schema.settings);
    expect(rows.length).toBe(0);
  });

  test("batch 성공 시 returning 결과가 순서대로 돌아온다", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-standalone-"));
    const { db } = openUserDb(dataDir, migrationsDir, "batch-ok-user");
    const results = await db.batch([
      db.all(
        sql`INSERT INTO settings (id, alarm_enabled, alarm_slot) VALUES (1, 1, 'day') RETURNING *`,
      ),
    ]);
    expect(Array.isArray(results[0])).toBe(true);
    expect(results[0][0].alarm_slot).toBe("day");
  });
});

describe("standalone vision rate limit", () => {
  test("분당 상한을 넘으면 거부한다", () => {
    const user = `rate-${Math.random()}`;
    const now = Date.now();
    for (let i = 0; i < 6; i++) expect(checkVisionRateLimit(user, now)).toBe(true);
    expect(checkVisionRateLimit(user, now)).toBe(false);
    expect(checkVisionRateLimit(user, now + 61_000)).toBe(true);
  });
});
