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
import { accessSync, constants, mkdirSync } from "node:fs";
import { join } from "node:path";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import * as schema from "../server/src/schema";
import {
  listUserDbFiles,
  resolveUserDbFile,
  type DbOptions,
} from "./db-shared";
import {
  applyMigrations,
  checkMigrationsCurrent,
  loadMigrations,
  type SqliteAdapter,
} from "./migrations";

export interface UserDb {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  sqlite: Database;
}

const cache = new Map<string, UserDb>();

export { userDbFileName } from "./db-shared";

function bunAdapter(sqlite: Database): SqliteAdapter {
  return {
    exec: (sql) => sqlite.exec(sql),
    query: (sql, params = []) =>
      sqlite.query(sql).all(...(params as never[])) as Record<string, unknown>[],
    run: (sql, params = []) => {
      sqlite.query(sql).run(...(params as never[]));
    },
    transaction: (fn) => sqlite.transaction(fn)(),
  };
}

function openSqlite(file: string, migrationsDir: string): Database {
  const sqlite = new Database(file, { create: true });
  try {
    sqlite.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;",
    );
    applyMigrations(bunAdapter(sqlite), migrationsDir);
  } catch (e) {
    // migration 실패 시 반쯤 열린 핸들을 남기지 않는다 (기동 거부 경로).
    sqlite.close();
    throw e;
  }
  return sqlite;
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

export function openUserDb(
  dataDir: string,
  migrationsDir: string,
  userId: string,
  options: DbOptions = {},
): UserDb {
  const cacheKey = `${dataDir}\0${userId}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    // LRU: 최근 사용 순서를 갱신한다.
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return cached;
  }
  const { file, isNew } = resolveUserDbFile(
    dataDir,
    userId,
    options.maxUserDbs ?? 1000,
  );
  const sqlite = openSqlite(file, migrationsDir);
  const entry: UserDb = { db: wrapDb(drizzle(sqlite, { schema }), sqlite), sqlite };
  cache.set(cacheKey, entry);
  const cacheMax = options.cacheMax ?? 64;
  while (cache.size > cacheMax) {
    const oldest = cache.keys().next().value as string;
    if (oldest === cacheKey) break;
    cache.get(oldest)?.sqlite.close();
    cache.delete(oldest);
  }
  if (isNew) {
    console.log(JSON.stringify({ event: "user_db_created" }));
  }
  return entry;
}

/**
 * 기동 시 기존 사용자 DB 전체에 migration을 적용한다. 하나라도
 * 실패하면 throw해 서버가 기동을 거부한다 (RT-01/RT-04).
 */
export function migrateExistingUserDbs(
  dataDir: string,
  migrationsDir: string,
): number {
  loadMigrations(migrationsDir); // 디렉터리/파일 존재를 먼저 검증
  mkdirSync(join(dataDir, "users"), { recursive: true });
  accessSync(dataDir, constants.W_OK);
  const files = listUserDbFiles(dataDir);
  for (const file of files) {
    const sqlite = openSqlite(file, migrationsDir);
    sqlite.close();
  }
  return files.length;
}

/** readiness probe: DATA_DIR 쓰기 가능 + migration 파일 정상 여부. */
export function checkDbReady(dataDir: string, migrationsDir: string): boolean {
  try {
    loadMigrations(migrationsDir);
    mkdirSync(join(dataDir, "users"), { recursive: true });
    accessSync(dataDir, constants.W_OK);
    // 기존 DB 중 하나를 열어 migration 최신 여부를 확인한다.
    const [first] = listUserDbFiles(dataDir);
    if (first) {
      const sqlite = new Database(first, { readonly: true });
      try {
        return checkMigrationsCurrent(bunAdapter(sqlite), migrationsDir);
      } finally {
        sqlite.close();
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function closeAllUserDbs(): void {
  for (const entry of cache.values()) entry.sqlite.close();
  cache.clear();
}
