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
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "../server/src/schema";
import { userDbFileName } from "./db-shared";

export { userDbFileName };

export interface UserDbNode {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  sqlite: DatabaseSync;
}

const cache = new Map<string, UserDbNode>();

function applyMigrations(sqlite: DatabaseSync, migrationsDir: string): void {
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS __standalone_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const applied = new Set(
    (
      sqlite
        .prepare("SELECT name FROM __standalone_migrations")
        .all() as { name: string }[]
    ).map((r) => r.name),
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
    sqlite.exec("BEGIN");
    try {
      sqlite.exec(sqlText);
      sqlite
        .prepare(
          "INSERT INTO __standalone_migrations (name, applied_at) VALUES (?, ?)",
        )
        .run(file, Date.now());
      sqlite.exec("COMMIT");
    } catch (e) {
      sqlite.exec("ROLLBACK");
      throw e;
    }
  }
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
): UserDbNode {
  const cached = cache.get(userId);
  if (cached) return cached;
  const usersDir = join(dataDir, "users");
  mkdirSync(usersDir, { recursive: true });
  const file = join(usersDir, userDbFileName(userId));
  const isNew = !existsSync(file);
  const sqlite = new DatabaseSync(file);
  sqlite.exec(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  applyMigrations(sqlite, migrationsDir);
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
  cache.set(userId, entry);
  if (isNew) {
    console.log(
      JSON.stringify({ event: "user_db_created", file: userDbFileName(userId) }),
    );
  }
  return entry;
}
