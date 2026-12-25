// Node 런타임(Vercel Functions)용 사용자별 SQLite.
//
// standalone/db.ts(bun:sqlite)와 동일한 계약을 node:sqlite(Node 22.5+,
// Vercel에서는 engines로 Node 24 고정) + drizzle sqlite-proxy로 구현한다.
// - 사용자별 파일 격리, schema·migration 동일
// - batch는 단일 transaction으로 실행돼 revision guard 원자성 유지
// - raw db.all(sql`... RETURNING *`) 결과는 sqlite-proxy 규약상
//   값 배열의 배열이다. 액션 코드는 길이만 확인하므로 계약이 유지된다.
//
// Vercel에서는 파일이 /tmp 아래라 인스턴스 재시작 시 기록이 사라진다
// (staging 한계, docs/VERCEL-STAGING.md). 영속화가 필요하면 DATA_DIR을
// 영속 볼륨으로 지정하거나 외부 DB로 교체한다. openUserDb 시그니처가
// 인터페이스라 호출부는 바뀌지 않는다.

import { DatabaseSync } from "node:sqlite";
import { accessSync, constants, mkdirSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "../server/src/schema";
import {
  listUserDbFiles,
  resolveUserDbFile,
  userDbFileName,
  type DbOptions,
} from "./db-shared";
import {
  applyMigrations,
  checkMigrationsCurrent,
  loadMigrations,
  type SqliteAdapter,
} from "./migrations";

export { userDbFileName };

export interface UserDbNode {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  sqlite: DatabaseSync;
}

const cache = new Map<string, UserDbNode>();

function nodeAdapter(sqlite: DatabaseSync): SqliteAdapter {
  const bind = (params: unknown[]) =>
    params.map((v) => (v === undefined ? null : v)) as (
      | string
      | number
      | bigint
      | Uint8Array
      | null
    )[];
  return {
    exec: (sql) => sqlite.exec(sql),
    query: (sql, params = []) =>
      sqlite.prepare(sql).all(...bind(params)) as Record<string, unknown>[],
    run: (sql, params = []) => {
      sqlite.prepare(sql).run(...bind(params));
    },
    transaction: (fn) => {
      sqlite.exec("BEGIN");
      try {
        fn();
        sqlite.exec("COMMIT");
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

function openSqlite(file: string, migrationsDir: string): DatabaseSync {
  const sqlite = new DatabaseSync(file);
  try {
    sqlite.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;",
    );
    applyMigrations(nodeAdapter(sqlite), migrationsDir);
  } catch (e) {
    sqlite.close();
    throw e;
  }
  return sqlite;
}

type RemoteMethod = "run" | "all" | "values" | "get";

function executeRemote(
  sqlite: DatabaseSync,
  query: string,
  params: unknown[],
  method: RemoteMethod,
): { rows: unknown[] } {
  const stmt = sqlite.prepare(query);
  // node:sqlite는 undefined 바인딩을 거부한다. drizzle은 null을 넘기지만
  // 방어적으로 변환한다.
  const bound = params.map((p) =>
    p === undefined ? null : p,
  ) as (string | number | bigint | Uint8Array | null)[];
  if (method === "run") {
    stmt.run(...bound);
    return { rows: [] };
  }
  const rows = (stmt.all(...bound) as Record<string, unknown>[]).map((r) =>
    Object.values(r),
  );
  return { rows: method === "get" ? (rows[0] ?? []) : rows };
}

export function openUserDbNode(
  dataDir: string,
  migrationsDir: string,
  userId: string,
  options: DbOptions = {},
): UserDbNode {
  const cacheKey = `${dataDir}\0${userId}`;
  const cached = cache.get(cacheKey);
  if (cached) {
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
  const db = drizzle(
    async (query, params, method) =>
      executeRemote(sqlite, query, params, method),
    async (batch) => {
      sqlite.exec("BEGIN");
      try {
        const out = batch.map((b) =>
          executeRemote(sqlite, b.sql, b.params, b.method),
        );
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
    { schema },
  );
  const entry: UserDbNode = { db, sqlite };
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

/** 기동/콜드스타트 시 기존 DB migration 적용. 실패 시 throw. */
export function migrateExistingUserDbsNode(
  dataDir: string,
  migrationsDir: string,
): number {
  loadMigrations(migrationsDir);
  mkdirSync(join(dataDir, "users"), { recursive: true });
  accessSync(dataDir, constants.W_OK);
  const files = listUserDbFiles(dataDir);
  for (const file of files) {
    const sqlite = openSqlite(file, migrationsDir);
    sqlite.close();
  }
  return files.length;
}

/** readiness probe: DATA_DIR 쓰기 가능 + migration 최신 여부. */
export function checkDbReadyNode(
  dataDir: string,
  migrationsDir: string,
): boolean {
  try {
    loadMigrations(migrationsDir);
    mkdirSync(join(dataDir, "users"), { recursive: true });
    accessSync(dataDir, constants.W_OK);
    const [first] = listUserDbFiles(dataDir);
    if (first) {
      const sqlite = new DatabaseSync(first, { readOnly: true });
      try {
        return checkMigrationsCurrent(nodeAdapter(sqlite), migrationsDir);
      } finally {
        sqlite.close();
      }
    }
    return true;
  } catch {
    return false;
  }
}
