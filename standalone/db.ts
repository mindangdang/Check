// 독립 DB: 사용자별 SQLite 파일 (data/users/<sha256(sub)>.db).
//
// 선택 이유 (docs/MIGRATION.md의 A/B 비교 참조):
// - 기존 Drizzle schema·migration·JSON 컬럼 의미를 그대로 보존한다.
// - 파일 단위 격리라 다른 사용자의 기록에 접근할 경로 자체가 없다.
// - 기존 Muse app.db를 소유자 파일로 복사하면 기록·알고리즘 버전이
//   재계산 없이 그대로 이전된다.
// - Bun 단일 프로세스 + 동기 SQLite라 쓰기가 직렬화되고, 기존
//   revision guard + batch 원자성이 그대로 유지된다.
// 동시 사용자가 늘면 PostgreSQL 이전이 다음 단계다 (문서 참조).

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import * as schema from "../server/src/schema";

export interface UserDb {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  sqlite: Database;
}

const cache = new Map<string, UserDb>();

export function userDbFileName(userId: string): string {
  return `${createHash("sha256").update(userId).digest("hex")}.db`;
}

function applyMigrations(sqlite: Database, migrationsDir: string): void {
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS __standalone_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const applied = new Set(
    (sqlite.query("SELECT name FROM __standalone_migrations").all() as { name: string }[]).map(
      (r) => r.name,
    ),
  );
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sqlText = readFileSync(join(migrationsDir, file), "utf8").replaceAll(
      "--> statement-breakpoint",
      ";",
    );
    const run = sqlite.transaction(() => {
      sqlite.exec(sqlText);
      sqlite
        .query("INSERT INTO __standalone_migrations (name, applied_at) VALUES (?, ?)")
        .run(file, Date.now());
    });
    run();
  }
}

/**
 * drizzle bun-sqlite 드라이버는 동기 실행이라 db.all(sql)/db.run(sql)이
 * 즉시 실행되고 db.batch가 없다. 플랫폼 ctx.db 계약(지연 실행 + 원자적
 * batch)을 맞추기 위해 raw SQL 호출을 지연 thenable로 감싸고, batch는
 * SQLite transaction 안에서 순서대로 실행한다. revision guard가 걸린
 * 문장들이 한 transaction에서 적용되거나 전부 롤백된다.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function wrapDb(raw: BunSQLiteDatabase<typeof schema>, sqlite: Database): any {
  const deferred = (execute: () => unknown) => ({
    __standaloneExecute: execute,
    then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      try {
        return Promise.resolve(execute()).then(onFulfilled, onRejected);
      } catch (e) {
        return Promise.reject(e).then(onFulfilled, onRejected);
      }
    },
  });
  const executeStatement = (stmt: unknown): unknown => {
    const s = stmt as {
      __standaloneExecute?: () => unknown;
      all?: () => unknown;
      run?: () => unknown;
    };
    if (typeof s.__standaloneExecute === "function") return s.__standaloneExecute();
    // returning()이 있는 insert/update/delete는 all()이 결과 행을 준다.
    // 없는 문장도 all()은 빈 배열을 반환하며 실행된다.
    if (typeof s.all === "function") return s.all();
    if (typeof s.run === "function") return s.run();
    throw new Error("unsupported batch statement");
  };
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (statements: unknown[]) => {
          const runAll = sqlite.transaction((stmts: unknown[]) =>
            stmts.map((s) => executeStatement(s)),
          );
          return runAll(statements);
        };
      }
      if (prop === "all" || prop === "run" || prop === "get") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const fn = (target as any)[prop].bind(target);
        return (...args: unknown[]) => deferred(() => fn(...args));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function openUserDb(dataDir: string, migrationsDir: string, userId: string): UserDb {
  const cached = cache.get(userId);
  if (cached) return cached;
  const usersDir = join(dataDir, "users");
  mkdirSync(usersDir, { recursive: true });
  const file = join(usersDir, userDbFileName(userId));
  const isNew = !existsSync(file);
  const sqlite = new Database(file, { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  applyMigrations(sqlite, migrationsDir);
  const entry: UserDb = { db: wrapDb(drizzle(sqlite, { schema }), sqlite), sqlite };
  cache.set(userId, entry);
  if (isNew) {
    console.log(JSON.stringify({ event: "user_db_created", file: userDbFileName(userId) }));
  }
  return entry;
}
