// SQLite migration 러너 공용 로직 (Bun db.ts / Node db-node.ts 공유).
//
// RT-01: 추적 테이블 없이 복사해 온 기존 app.db는 스키마가 이미
// 최신이라 0002부터 "table checks already exists"로 실패했다.
// 그래서 실행 전에 기존 스키마를 감지해 이미 반영된 migration을
// baseline으로 표시하고, 남은 것만 실행한다. 각 문장도 멱등하게
// 걸러(존재하는 테이블/컬럼/인덱스 생성 건너뜀) 부분 반영 상태에서도
// 재실행이 안전하다. 적용 기록에는 파일 checksum을 저장해, 이미
// 적용된 migration 파일이 나중에 바뀌면 drift로 기동을 거부한다.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** 런타임별 SQLite 어댑터 (동기 실행 전제). */
export interface SqliteAdapter {
  exec(sql: string): void;
  /** SELECT 결과를 행 객체 배열로 반환 */
  query(sql: string, params?: unknown[]): Record<string, unknown>[];
  run(sql: string, params?: unknown[]): void;
  /** fn 전체를 한 transaction으로 실행, 실패 시 롤백 후 throw */
  transaction(fn: () => void): void;
}

export interface MigrationFile {
  name: string;
  sqlText: string;
  checksum: string;
}

export function loadMigrations(migrationsDir: string): MigrationFile[] {
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  if (files.length === 0) {
    throw new Error(`migration 파일이 없습니다: ${migrationsDir}`);
  }
  return files.map((name) => {
    const sqlText = readFileSync(join(migrationsDir, name), "utf8");
    return {
      name,
      sqlText,
      checksum: createHash("sha256").update(sqlText).digest("hex"),
    };
  });
}

function tableExists(db: SqliteAdapter, name: string): boolean {
  return (
    db.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      [name],
    ).length > 0
  );
}

function indexExists(db: SqliteAdapter, name: string): boolean {
  return (
    db.query(
      "SELECT name FROM sqlite_master WHERE type='index' AND name=?",
      [name],
    ).length > 0
  );
}

function columnExists(db: SqliteAdapter, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false;
  return db
    .query(`PRAGMA table_info(${table})`)
    .some((r) => r.name === column);
}

/**
 * 추적 기록이 없을 때 기존 스키마가 어느 migration까지 반영됐는지
 * 판정한다. migration은 순서대로만 적용되므로 가장 높은 단계까지
 * 연속으로 baseline 표시한다. 판정 근거는 각 migration의 산출물이다.
 */
export function detectBaseline(db: SqliteAdapter): string[] {
  const checks = tableExists(db, "checks");
  if (!checks) {
    return tableExists(db, "entries") ? ["0001"] : [];
  }
  // checks가 있으면 0002까지 반영된 것 (0001의 entries는 0002가 지움).
  // settings가 없으면 부분 반영이므로 0002를 멱등 문장으로 마저 실행한다.
  if (!tableExists(db, "settings")) return ["0001"];
  const applied = ["0001", "0002"];
  const hasSnapshot =
    columnExists(db, "checks", "snapshot") &&
    columnExists(db, "checks", "revision") &&
    tableExists(db, "anchor_baseline");
  if (!hasSnapshot) return applied;
  applied.push("0003");
  const hasIdempotency =
    columnExists(db, "checks", "measurement_id") &&
    tableExists(db, "baseline_state") &&
    tableExists(db, "preference_pairs");
  if (!hasIdempotency) return applied;
  applied.push("0004");
  const hasExperiments =
    tableExists(db, "experiment_measurements") &&
    tableExists(db, "experiment_pairs") &&
    tableExists(db, "experiment_configs");
  if (!hasExperiments) return applied;
  applied.push("0005");
  if (columnExists(db, "settings", "styling_profile")) applied.push("0006");
  if (
    tableExists(db, "training_samples") &&
    tableExists(db, "training_pairs") &&
    tableExists(db, "learned_models")
  )
    applied.push("0007");
  if (
    tableExists(db, "longterm_photos") &&
    tableExists(db, "longterm_comparisons") &&
    tableExists(db, "canonical_inference_results")
  )
    applied.push("0008");
  return applied;
}

/** 문장 단위로 쪼갠다. drizzle breakpoint 주석과 세미콜론 기준. */
export function splitStatements(sqlText: string): string[] {
  return sqlText
    .replaceAll("--> statement-breakpoint", ";")
    .split(";")
    .map((s) => s.trim())
    // 빈 문장과 주석 전용 문장은 실행하지 않는다 (bun:sqlite가 거부).
    .filter((s) => s.replace(/--[^\n]*/g, "").trim().length > 0);
}

/** 이미 반영된 문장이면 true (멱등 재실행). */
function alreadyApplied(db: SqliteAdapter, stmt: string): boolean {
  const createTable = stmt.match(
    /^CREATE TABLE (?:IF NOT EXISTS )?["'`]?(\w+)["'`]?/i,
  );
  if (createTable) return tableExists(db, createTable[1]!);
  const createIndex = stmt.match(
    /^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?["'`]?(\w+)["'`]?/i,
  );
  if (createIndex) return indexExists(db, createIndex[1]!);
  const dropTable = stmt.match(/^DROP TABLE (?:IF EXISTS )?["'`]?(\w+)["'`]?/i);
  if (dropTable) return !tableExists(db, dropTable[1]!);
  const addColumn = stmt.match(
    /^ALTER TABLE ["'`]?(\w+)["'`]? ADD COLUMN ["'`]?(\w+)["'`]?/i,
  );
  if (addColumn) return columnExists(db, addColumn[1]!, addColumn[2]!);
  return false;
}

function makeIdempotent(stmt: string): string {
  // 단일 행 seed는 재실행 시 충돌하지 않게 한다.
  return stmt.replace(/^INSERT INTO baseline_state/i, "INSERT OR IGNORE INTO baseline_state");
}

export interface MigrationReport {
  applied: string[];
  baselined: string[];
  alreadyApplied: string[];
}

/**
 * 모든 migration을 적용한다. 실패하면 throw하고 호출자는 기동을
 * 거부해야 한다 (부분 적용은 transaction 롤백으로 남지 않는다).
 */
export function applyMigrations(
  db: SqliteAdapter,
  migrationsDir: string,
): MigrationReport {
  const migrations = loadMigrations(migrationsDir);
  db.exec(
    `CREATE TABLE IF NOT EXISTS __standalone_migrations (
       name TEXT PRIMARY KEY,
       applied_at INTEGER NOT NULL,
       checksum TEXT,
       baseline INTEGER NOT NULL DEFAULT 0
     )`,
  );
  // 구버전 추적 테이블(checksum 컬럼 없음) 업그레이드
  if (!columnExists(db, "__standalone_migrations", "checksum")) {
    db.exec("ALTER TABLE __standalone_migrations ADD COLUMN checksum TEXT");
  }
  if (!columnExists(db, "__standalone_migrations", "baseline")) {
    db.exec(
      "ALTER TABLE __standalone_migrations ADD COLUMN baseline INTEGER NOT NULL DEFAULT 0",
    );
  }

  const recorded = new Map(
    db
      .query("SELECT name, checksum FROM __standalone_migrations")
      .map((r) => [String(r.name), r.checksum == null ? null : String(r.checksum)]),
  );

  // drift 감지: 기록된 checksum과 현재 파일이 다르면 거부한다.
  for (const migration of migrations) {
    const checksum = recorded.get(migration.name);
    if (checksum != null && checksum !== migration.checksum) {
      throw new Error(
        `migration drift 감지: ${migration.name} 파일이 적용 이후 변경됐습니다. ` +
          "기존 migration은 수정하지 말고 새 migration을 추가하세요.",
      );
    }
  }

  const report: MigrationReport = { applied: [], baselined: [], alreadyApplied: [] };

  // RT-01 baseline marking: 기록이 전혀 없는데 스키마가 이미 있으면
  // 반영된 단계까지 표시만 하고 실행하지 않는다 (데이터 보존).
  if (recorded.size === 0) {
    const baselinePrefixes = detectBaseline(db);
    for (const migration of migrations) {
      if (baselinePrefixes.some((p) => migration.name.startsWith(p))) {
        db.run(
          "INSERT INTO __standalone_migrations (name, applied_at, checksum, baseline) VALUES (?, ?, ?, 1)",
          [migration.name, Date.now(), migration.checksum],
        );
        recorded.set(migration.name, migration.checksum);
        report.baselined.push(migration.name);
      }
    }
  }

  for (const migration of migrations) {
    if (recorded.has(migration.name)) {
      // checksum이 비어 있는 구기록은 현재 파일 기준으로 채운다.
      if (recorded.get(migration.name) == null) {
        db.run("UPDATE __standalone_migrations SET checksum=? WHERE name=?", [
          migration.checksum,
          migration.name,
        ]);
      }
      if (!report.baselined.includes(migration.name)) {
        report.alreadyApplied.push(migration.name);
      }
      continue;
    }
    const statements = splitStatements(migration.sqlText);
    db.transaction(() => {
      for (const stmt of statements) {
        if (alreadyApplied(db, stmt)) continue;
        db.exec(makeIdempotent(stmt));
      }
      db.run(
        "INSERT INTO __standalone_migrations (name, applied_at, checksum, baseline) VALUES (?, ?, ?, 0)",
        [migration.name, Date.now(), migration.checksum],
      );
    });
    report.applied.push(migration.name);
  }
  return report;
}

/** DB가 열리고 migration이 최신인지 확인한다 (readiness probe용). */
export function checkMigrationsCurrent(
  db: SqliteAdapter,
  migrationsDir: string,
): boolean {
  const migrations = loadMigrations(migrationsDir);
  if (!tableExists(db, "__standalone_migrations")) return false;
  const recorded = new Set(
    db.query("SELECT name FROM __standalone_migrations").map((r) => String(r.name)),
  );
  return migrations.every((m) => recorded.has(m.name));
}
