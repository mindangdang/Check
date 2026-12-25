// 백업/복원 스크립트용 SQLite 헬퍼 (sqlite3 CLI 없는 배포 이미지용).
//   bun standalone/scripts/sqlite-tool.ts vacuum <src> <dst>
//   bun standalone/scripts/sqlite-tool.ts integrity <file>
//   bun standalone/scripts/sqlite-tool.ts tables <file>

import { Database } from "bun:sqlite";

const [command, arg1, arg2] = process.argv.slice(2);

if (command === "vacuum" && arg1 && arg2) {
  const db = new Database(arg1, { readonly: true });
  db.query("VACUUM INTO ?").run(arg2);
  db.close();
} else if (command === "integrity" && arg1) {
  const db = new Database(arg1, { readonly: true });
  const row = db.query("PRAGMA integrity_check").get() as Record<
    string,
    unknown
  > | null;
  db.close();
  process.exit(row && Object.values(row)[0] === "ok" ? 0 : 1);
} else if (command === "tables" && arg1) {
  const db = new Database(arg1, { readonly: true });
  const rows = db
    .query(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    )
    .all() as { name: string }[];
  db.close();
  console.log(rows.map((r) => r.name).join("\n"));
} else {
  console.error("usage: sqlite-tool.ts vacuum|integrity|tables ...");
  process.exit(2);
}
