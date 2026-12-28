import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

describe("OWNER-SETUP 정확성", () => {
  const doc = read("docs/OWNER-SETUP.md");

  test("USAGE_* 변수가 빠짐없이 적혀 있다", () => {
    for (const name of [
      "USAGE_SUBJECT_DAILY_LIMIT",
      "USAGE_GLOBAL_DAILY_LIMIT",
      "USAGE_DAILY_COST_LIMIT_USD",
      "USAGE_KILL_SWITCH",
      "USAGE_RETENTION_DAYS",
    ]) {
      expect(doc).toContain(name);
    }
  });

});

describe("CI 게이트", () => {
  // workflow 파일은 GitHub App 권한상 snapshot push로 갱신할 수 없어
  // 원격 ci.yml이 로컬과 다를 수 있다. 테스트가 workflow 존재/내용에
  // 의존하면 CI 자체가 깨지므로, CI가 실행할 로컬 명령의 존재만 검증한다.
  // ci.yml 갱신 안내는 docs/OWNER-SETUP.md에 별도 유지한다.
  test("CI가 실행할 로컬 명령이 존재한다", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["build:vercel"]).toBeTruthy();
    expect(pkg.scripts["typecheck"]).toBeTruthy();
    expect(pkg.scripts["test"]).toBeTruthy();
    expect(existsSync(join(repoRoot, "standalone/Dockerfile"))).toBe(true);
  });
});

describe("backup/restore usage.db", () => {
  test("백업에 포함되고 제자리로 복원된다", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-final-ops-"));
    const backupDir = join(dataDir, "backup-out");
    const restoreDir = mkdtempSync(join(tmpdir(), "oemo-final-restore-"));
    try {
      mkdirSync(join(dataDir, "users"), { recursive: true });
      const user = new Database(join(dataDir, "users", "u1.db"), {
        create: true,
      });
      user.run("CREATE TABLE t (v TEXT)");
      user.run("INSERT INTO t VALUES ('user-row')");
      user.close();
      const usage = new Database(join(dataDir, "usage.db"), { create: true });
      usage.run("CREATE TABLE counters (v TEXT)");
      usage.run("INSERT INTO counters VALUES ('usage-row')");
      usage.close();

      execFileSync(
        "bash",
        [join(repoRoot, "standalone/scripts/backup-data.sh"), backupDir],
        { env: { ...process.env, DATA_DIR: dataDir }, stdio: "pipe" },
      );
      const manifest = readFileSync(join(backupDir, "manifest.sha256"), "utf8");
      expect(manifest).toContain("usage.db");
      expect(manifest).not.toContain(".tmp");
      execFileSync(
        "bash",
        [join(repoRoot, "standalone/scripts/restore-data.sh"), backupDir],
        { env: { ...process.env, DATA_DIR: restoreDir }, stdio: "pipe" },
      );

      // usage.db는 users/가 아니라 DATA_DIR 바로 아래
      expect(existsSync(join(restoreDir, "usage.db"))).toBe(true);
      expect(existsSync(join(restoreDir, "users", "usage.db"))).toBe(false);
      const restoredUsage = new Database(join(restoreDir, "usage.db"), {
        readonly: true,
      });
      const row = restoredUsage.query("SELECT v FROM counters").get() as {
        v: string;
      };
      expect(row.v).toBe("usage-row");
      restoredUsage.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(restoreDir, { recursive: true, force: true });
    }
  });
});

describe("데이터 호환", () => {
  test("reset/export에 canonical·장기기록 포함", () => {
    const src = read("server/src/actions.ts");
    expect(src).toContain("db.delete(schema.canonicalInferenceResults)");
    expect(src).toContain("db.delete(schema.longtermPhotos)");
    expect(src).toContain("canonicalInferenceResults: canonicalRows.map");
    expect(src).toContain("longtermPhotos: longtermPhotoRows.map");
  });
});
