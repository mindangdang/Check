// 영속 usage counter + kill switch + 일일 상한 (production 비용 방어).
//
// 기존 Vision 캡(standalone/vision.ts)은 인메모리 sliding window라
// 프로세스 재시작 시 리셋되고, 월 비용 누적도 사라진다. 이 모듈은
// 같은 DATA_DIR 아래 단일 SQLite 파일(usage.db)에 일 단위 카운터를
// 영속화해 재시작·재배포 후에도 일일 상한이 유지되게 한다.
//
// 설계:
// - 사용자별 DB(db.ts/db-node.ts)와 분리된 전역 파일 하나. 전역 상한과
//   kill switch는 사용자 파일에 둘 수 없기 때문이다.
// - subject id 원문은 저장하지 않는다. sha256 해시만 키로 쓴다
//   (db-shared.userDbFileName과 같은 방식).
// - 날짜 경계는 Asia/Seoul 자정 (고정 +09:00, DST 없음). UTC로 두면
//   한국 사용자의 상한이 오전 9시에 리셋돼 체감이 어긋난다.
// - consume은 transaction 안에서 검사+증가를 원자적으로 한다.
//   상한 초과 시 카운터를 올리지 않는다 (부분 기록으로 캡이 새지 않게).
// - kill switch는 env(USAGE_KILL_SWITCH=1) 또는 DB 플래그 중 하나라도
//   켜져 있으면 동작한다. env는 재배포로, DB 플래그는 운영 중 즉시
//   끌 수 있는 경로다. 둘 다 꺼야 재개된다 (fail-closed).
// - DB 오류 시 기본 fail-closed(거부). 비용 캡이 조용히 열리는 것보다
//   Vision만 잠시 막히는 쪽이 안전하다. 로컬 분석은 이 경로와 무관하다.
//
// 런타임: 코어는 SqliteAdapter(migrations.ts)만 의존한다. Bun은
// openUsageStore(), Node(Vercel)는 node:sqlite 핸들을
// usageStoreFromNodeSqlite()에 넘긴다. 단 Vercel /tmp에서는 영속성이
// 없으므로 staging 한계가 그대로 적용된다 (docs/VERCEL-STAGING.md).
//
// 연결: standalone/vision.ts가 시도마다 tryConsume({bucket:"vision"})를
// 인메모리 캡과 병행 호출한다 (둘 다 통과해야 허용, 엄격한 쪽이 이긴다).
// 진입점(server.ts=Bun, vercel-entry.ts=Node)이 store를 열어 app.ts에
// 주입한다. 이 파일은 bun:sqlite를 정적 import하지 않는다 — Vercel Node
// 번들에 섞이면 런타임에서 깨지기 때문이다 (openUsageStore는 지연 로드).

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SqliteAdapter } from "./migrations";

export interface UsageConfig {
  /** subject 1인 일일 상한 (버킷별). 0 이하이면 상한 없음이 아니라 전부 거부? — env 파싱에서 양수만 받는다. */
  subjectDailyLimit: number;
  /** 전역 일일 상한 (버킷별) */
  globalDailyLimit: number;
  /** 전역 일일 추정 비용 상한 USD. 0이면 비용 상한 없음. */
  globalDailyCostLimitUsd: number;
  /** env kill switch (DB 플래그와 OR) */
  envKillSwitch: boolean;
  /** DB 오류 시 거부 여부 (기본 true) */
  failClosed: boolean;
  /** 오래된 카운터 보관 일수 */
  retentionDays: number;
}

export const DEFAULT_USAGE_CONFIG: UsageConfig = {
  subjectDailyLimit: 30,
  globalDailyLimit: 500,
  globalDailyCostLimitUsd: 0,
  envKillSwitch: false,
  failClosed: true,
  retentionDays: 90,
};

function envPositiveInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const n = Number(env[name] ?? "");
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * 환경 변수:
 *   USAGE_SUBJECT_DAILY_LIMIT   기본 30 (VISION_DAILY_LIMIT와 같은 기본값)
 *   USAGE_GLOBAL_DAILY_LIMIT    기본 500
 *   USAGE_DAILY_COST_LIMIT_USD  기본 0(없음)
 *   USAGE_KILL_SWITCH=1         즉시 전면 차단
 *   USAGE_RETENTION_DAYS        기본 90
 */
export function usageConfigFromEnv(
  env: Record<string, string | undefined>,
): UsageConfig {
  const cost = Number(env.USAGE_DAILY_COST_LIMIT_USD ?? "");
  return {
    subjectDailyLimit: envPositiveInt(env, "USAGE_SUBJECT_DAILY_LIMIT", 30),
    globalDailyLimit: envPositiveInt(env, "USAGE_GLOBAL_DAILY_LIMIT", 500),
    globalDailyCostLimitUsd:
      Number.isFinite(cost) && cost > 0 ? cost : 0,
    envKillSwitch: env.USAGE_KILL_SWITCH === "1",
    failClosed: env.USAGE_FAIL_OPEN !== "1",
    retentionDays: envPositiveInt(env, "USAGE_RETENTION_DAYS", 90),
  };
}

/**
 * Vision 캡과 정렬한 usage 설정. USAGE_*를 명시하면 그 값이 이기고,
 * 아니면 VISION_DAILY_LIMIT/VISION_GLOBAL_DAILY_LIMIT를 그대로 써서
 * 인메모리 캡과 영속 캡이 서로 다른 상한으로 어긋나지 않게 한다.
 */
export function usageConfigForVision(
  env: Record<string, string | undefined>,
  visionLimits: { dailyLimit: number; globalDailyLimit: number },
): UsageConfig {
  const base = usageConfigFromEnv(env);
  return {
    ...base,
    subjectDailyLimit: env.USAGE_SUBJECT_DAILY_LIMIT
      ? base.subjectDailyLimit
      : visionLimits.dailyLimit,
    globalDailyLimit: env.USAGE_GLOBAL_DAILY_LIMIT
      ? base.globalDailyLimit
      : visionLimits.globalDailyLimit,
  };
}

/** store를 열 수 없을 때의 fail-closed stub (Vision만 거부, 로컬 분석 무관). */
export function unavailableUsageStore(): UsageStore {
  const denied = (): UsageDecision => ({
    allowed: false,
    reason: "store_unavailable",
    dayKey: usageDayKey(),
    remainingSubject: 0,
    remainingGlobal: 0,
    retryAfterSeconds: 60,
  });
  return {
    tryConsume: denied,
    peek: denied,
    recordCost: () => {},
    isKillSwitchOn: () => true,
    setKillSwitch: () => {},
    snapshot: (bucket) => ({
      dayKey: usageDayKey(),
      bucket,
      globalCount: 0,
      globalCostUsd: 0,
      killSwitchOn: true,
    }),
    prune: () => 0,
    close: () => {},
  };
}

const KST_OFFSET_MS = 9 * 60 * 60_000;

/** Asia/Seoul 날짜 키 (YYYY-MM-DD). */
export function usageDayKey(now: Date = new Date()): string {
  return new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 다음 KST 자정까지 남은 초 (Retry-After용, 최소 1). */
export function secondsUntilUsageDayReset(now: Date = new Date()): number {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  const nextMidnightUtc =
    Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate() + 1) -
    KST_OFFSET_MS;
  return Math.max(1, Math.ceil((nextMidnightUtc - now.getTime()) / 1000));
}

export function hashUsageSubject(subjectId: string): string {
  return createHash("sha256").update(subjectId).digest("hex");
}

export type UsageDenyReason =
  | "kill_switch"
  | "subject_daily_limit"
  | "global_daily_limit"
  | "global_cost_limit"
  | "store_unavailable";

export interface UsageDecision {
  allowed: boolean;
  reason: UsageDenyReason | null;
  dayKey: string;
  /** subject 기준 오늘 남은 횟수 (거부 시 0) */
  remainingSubject: number;
  /** 전역 기준 오늘 남은 횟수 */
  remainingGlobal: number;
  /** 거부 시 재시도까지 초 (허용 시 0) */
  retryAfterSeconds: number;
}

export interface UsageSnapshot {
  dayKey: string;
  bucket: string;
  globalCount: number;
  globalCostUsd: number;
  killSwitchOn: boolean;
}

export interface UsageStore {
  /**
   * 시도 1회를 기록한다. 허용될 때만 카운터가 오른다.
   * costUsd는 호출 전 추정 비용(선택). 실제 비용은 recordCost로 보정한다.
   */
  tryConsume(input: {
    bucket: string;
    subjectId: string;
    costUsd?: number;
    now?: Date;
  }): UsageDecision;
  /** 기록 없이 현재 상태만 본다. */
  peek(input: { bucket: string; subjectId: string; now?: Date }): UsageDecision;
  /** 실제 발생 비용을 전역 카운터에 더한다 (응답 usage 확정 후). */
  recordCost(input: { bucket: string; costUsd: number; now?: Date }): void;
  isKillSwitchOn(): boolean;
  /** DB kill switch를 켜고 끈다. reason은 운영 메모 (개인정보 금지). */
  setKillSwitch(enabled: boolean, reason?: string): void;
  snapshot(bucket: string, now?: Date): UsageSnapshot;
  /** retentionDays보다 오래된 카운터 삭제. 삭제 행 수 반환. */
  prune(now?: Date): number;
  close(): void;
}

const GLOBAL_SUBJECT = "__global__";
const BUCKET_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function assertBucket(bucket: string): void {
  if (!BUCKET_RE.test(bucket)) {
    throw new Error(`invalid usage bucket: ${bucket}`);
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS usage_counters (
  day_key TEXT NOT NULL,
  bucket TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day_key, bucket, subject_hash)
);
CREATE TABLE IF NOT EXISTS usage_kill_switch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  updated_at INTEGER NOT NULL
);
`;

export function createUsageStore(
  adapter: SqliteAdapter,
  config: UsageConfig = DEFAULT_USAGE_CONFIG,
  onClose?: () => void,
): UsageStore {
  adapter.exec(SCHEMA_SQL);

  const readCount = (
    dayKey: string,
    bucket: string,
    subjectHash: string,
  ): { count: number; costMicroUsd: number } => {
    const rows = adapter.query(
      "SELECT count, cost_micro_usd FROM usage_counters WHERE day_key=? AND bucket=? AND subject_hash=?",
      [dayKey, bucket, subjectHash],
    );
    const row = rows[0];
    return {
      count: typeof row?.count === "number" ? row.count : 0,
      costMicroUsd:
        typeof row?.cost_micro_usd === "number" ? row.cost_micro_usd : 0,
    };
  };

  const dbKillSwitchOn = (): boolean => {
    const rows = adapter.query(
      "SELECT enabled FROM usage_kill_switch WHERE id=1",
    );
    return rows[0]?.enabled === 1;
  };

  const decide = (
    bucket: string,
    subjectId: string,
    now: Date,
    extraCostUsd: number,
  ): UsageDecision & { subjectHash: string } => {
    const dayKey = usageDayKey(now);
    const subjectHash = hashUsageSubject(subjectId);
    const subject = readCount(dayKey, bucket, subjectHash);
    const global = readCount(dayKey, bucket, GLOBAL_SUBJECT);
    const remainingSubject = Math.max(
      0,
      config.subjectDailyLimit - subject.count,
    );
    const remainingGlobal = Math.max(
      0,
      config.globalDailyLimit - global.count,
    );
    const deny = (reason: UsageDenyReason): UsageDecision & { subjectHash: string } => ({
      allowed: false,
      reason,
      dayKey,
      remainingSubject: reason === "subject_daily_limit" ? 0 : remainingSubject,
      remainingGlobal: reason === "global_daily_limit" ? 0 : remainingGlobal,
      retryAfterSeconds:
        reason === "kill_switch" ? 3600 : secondsUntilUsageDayReset(now),
      subjectHash,
    });
    if (config.envKillSwitch || dbKillSwitchOn()) return deny("kill_switch");
    if (subject.count >= config.subjectDailyLimit) {
      return deny("subject_daily_limit");
    }
    if (global.count >= config.globalDailyLimit) {
      return deny("global_daily_limit");
    }
    if (config.globalDailyCostLimitUsd > 0) {
      const projectedMicro =
        global.costMicroUsd + Math.round(Math.max(0, extraCostUsd) * 1_000_000);
      if (projectedMicro > config.globalDailyCostLimitUsd * 1_000_000) {
        return deny("global_cost_limit");
      }
    }
    return {
      allowed: true,
      reason: null,
      dayKey,
      remainingSubject,
      remainingGlobal,
      retryAfterSeconds: 0,
      subjectHash,
    };
  };

  const bump = (
    dayKey: string,
    bucket: string,
    subjectHash: string,
    costMicroUsd: number,
    now: Date,
  ): void => {
    adapter.run(
      `INSERT INTO usage_counters (day_key, bucket, subject_hash, count, cost_micro_usd, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(day_key, bucket, subject_hash) DO UPDATE SET
         count = count + 1,
         cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd,
         updated_at = excluded.updated_at`,
      [dayKey, bucket, subjectHash, costMicroUsd, now.getTime()],
    );
  };

  const isKillSwitchOn = (): boolean => {
    if (config.envKillSwitch) return true;
    try {
      return dbKillSwitchOn();
    } catch {
      // 상태를 못 읽으면 켜진 것으로 본다 (fail-closed).
      return config.failClosed;
    }
  };

  const unavailable = (now: Date): UsageDecision => ({
    allowed: !config.failClosed,
    reason: config.failClosed ? "store_unavailable" : null,
    dayKey: usageDayKey(now),
    remainingSubject: 0,
    remainingGlobal: 0,
    retryAfterSeconds: config.failClosed ? 60 : 0,
  });

  return {
    tryConsume(input) {
      assertBucket(input.bucket);
      const now = input.now ?? new Date();
      const costMicro = Math.round(
        Math.max(0, input.costUsd ?? 0) * 1_000_000,
      );
      try {
        let decision: (UsageDecision & { subjectHash: string }) | null = null;
        adapter.transaction(() => {
          decision = decide(input.bucket, input.subjectId, now, input.costUsd ?? 0);
          if (!decision.allowed) return;
          bump(decision.dayKey, input.bucket, decision.subjectHash, 0, now);
          // 전역 행에만 비용을 쌓는다 (subject 행 비용은 중복 집계 방지).
          bump(decision.dayKey, input.bucket, GLOBAL_SUBJECT, costMicro, now);
        });
        const { subjectHash: _hash, ...d } = decision!;
        return {
          ...d,
          remainingSubject: d.allowed
            ? Math.max(0, d.remainingSubject - 1)
            : d.remainingSubject,
          remainingGlobal: d.allowed
            ? Math.max(0, d.remainingGlobal - 1)
            : d.remainingGlobal,
        };
      } catch {
        return unavailable(now);
      }
    },

    peek(input) {
      assertBucket(input.bucket);
      const now = input.now ?? new Date();
      try {
        const { subjectHash: _hash, ...decision } = decide(
          input.bucket,
          input.subjectId,
          now,
          0,
        );
        return decision;
      } catch {
        return unavailable(now);
      }
    },

    recordCost(input) {
      assertBucket(input.bucket);
      if (!Number.isFinite(input.costUsd) || input.costUsd <= 0) return;
      const now = input.now ?? new Date();
      const dayKey = usageDayKey(now);
      const costMicro = Math.round(input.costUsd * 1_000_000);
      adapter.run(
        `INSERT INTO usage_counters (day_key, bucket, subject_hash, count, cost_micro_usd, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)
         ON CONFLICT(day_key, bucket, subject_hash) DO UPDATE SET
           cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd,
           updated_at = excluded.updated_at`,
        [dayKey, input.bucket, GLOBAL_SUBJECT, costMicro, now.getTime()],
      );
    },

    isKillSwitchOn,

    setKillSwitch(enabled, reason) {
      adapter.run(
        `INSERT INTO usage_kill_switch (id, enabled, reason, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
        [enabled ? 1 : 0, reason?.slice(0, 200) ?? null, Date.now()],
      );
    },

    snapshot(bucket, now = new Date()) {
      assertBucket(bucket);
      const dayKey = usageDayKey(now);
      const global = readCount(dayKey, bucket, GLOBAL_SUBJECT);
      return {
        dayKey,
        bucket,
        globalCount: global.count,
        globalCostUsd: global.costMicroUsd / 1_000_000,
        killSwitchOn: isKillSwitchOn(),
      };
    },

    prune(now = new Date()) {
      const cutoff = usageDayKey(
        new Date(now.getTime() - config.retentionDays * 24 * 60 * 60_000),
      );
      const before = adapter.query(
        "SELECT COUNT(*) AS n FROM usage_counters WHERE day_key < ?",
        [cutoff],
      );
      adapter.run("DELETE FROM usage_counters WHERE day_key < ?", [cutoff]);
      const n = before[0]?.n;
      return typeof n === "number" ? n : 0;
    },

    close() {
      onClose?.();
    },
  };
}

/** Bun 런타임용: DATA_DIR/usage.db를 연다 (db.ts와 같은 WAL 설정). */
export function openUsageStore(
  dataDir: string,
  config: UsageConfig = DEFAULT_USAGE_CONFIG,
): UsageStore {
  mkdirSync(dataDir, { recursive: true });
  // bun:sqlite는 Bun에서만 존재한다. 변수 specifier로 지연 로드해
  // Node(Vercel) 번들이 이 경로를 정적으로 끌어오지 않게 한다.
  const specifier = "bun:sqlite";
  const { Database } = createRequire(import.meta.url)(specifier) as {
    Database: new (
      path: string,
      options: { create: boolean },
    ) => {
      exec(sql: string): void;
      query(sql: string): {
        all(...params: never[]): unknown[];
        run(...params: never[]): unknown;
      };
      transaction<T>(fn: () => T): () => T;
      close(): void;
    };
  };
  const sqlite = new Database(join(dataDir, "usage.db"), { create: true });
  sqlite.exec(
    "PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;",
  );
  const adapter: SqliteAdapter = {
    exec: (sql) => sqlite.exec(sql),
    query: (sql, params = []) =>
      sqlite.query(sql).all(...(params as never[])) as Record<
        string,
        unknown
      >[],
    run: (sql, params = []) => {
      sqlite.query(sql).run(...(params as never[]));
    },
    transaction: (fn) => sqlite.transaction(fn)(),
  };
  return createUsageStore(adapter, config, () => sqlite.close());
}

/** node:sqlite DatabaseSync의 구조적 타입 (런타임 import 없이 연결). */
export interface NodeSqliteLike {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
  close(): void;
}

/** Node 런타임(Vercel)용: 호출자가 연 node:sqlite 핸들을 감싼다. */
export function usageStoreFromNodeSqlite(
  sqlite: NodeSqliteLike,
  config: UsageConfig = DEFAULT_USAGE_CONFIG,
): UsageStore {
  const bind = (params: unknown[]) =>
    params.map((v) => (v === undefined ? null : v));
  const adapter: SqliteAdapter = {
    exec: (sql) => sqlite.exec(sql),
    query: (sql, params = []) =>
      sqlite.prepare(sql).all(...bind(params)) as Record<string, unknown>[],
    run: (sql, params = []) => {
      sqlite.prepare(sql).run(...bind(params));
    },
    transaction: (fn) => {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        fn();
        sqlite.exec("COMMIT");
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return createUsageStore(adapter, config, () => sqlite.close());
}
