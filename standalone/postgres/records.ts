// Drizzle의 기존 필드 코덱과 결과 매핑만 재사용한다. RPC에는 SQL이 아닌
// 제한된 행 연산만 전달한다. 새 쿼리 형태는 명시적으로 지원하기 전까지 거부한다.
import { getTableColumns, getTableName } from "drizzle-orm";
import { drizzle, type AsyncBatchRemoteCallback } from "drizzle-orm/sqlite-proxy";
import * as schema from "../../server/src/schema";

type Row = Record<string, unknown>;
type Filter = { column: string; op: string; value: unknown };
interface Operation {
  table: string;
  mode: "select" | "insert" | "delete" | "update";
  filters: Filter[];
  any?: boolean;
  order?: string;
  descending?: boolean;
  limit?: number;
  count?: boolean;
  values?: Row;
  conflict?: string;
  patch?: Row;
  increment?: boolean;
}
const tables = new Map<string, Set<string>>(Object.values(schema).map(t => [
  getTableName(t), new Set(Object.values(getTableColumns(t)).map(c => c.name)),
]));

function compile(sql: string, params: unknown[]) {
  const invalid = () => { throw new Error("STORAGE_UNAVAILABLE: 지원되지 않는 저장소 요청입니다."); };
  const statement = sql.replace(/"[a-z_]+"[.]/g, "").replace(/"/g, "");
  const match = /^(select (.+?) from|insert into|update|delete from) ([a-z_]+)(.*)$/.exec(statement);
  if (!match) return invalid();
  const verb = match[1]!;
  const selection = match[2];
  const table = match[3]!;
  const tail = match[4]!;
  const allowed = tables.get(table);
  if (!allowed) return invalid();
  const column = (name: string) => allowed.has(name) ? name : invalid();
  let index = 0;
  const next = () => index < params.length ? params[index++] : invalid();
  const mode = verb.split(" ")[0] as Operation["mode"];
  const op: Operation = { table, mode, filters: [] };
  const returning = tail.split(" returning ");
  const projection = selection ?? returning[1];
  op.count = projection === "count(*)";
  const fields = projection && !op.count ? projection.split(", ").map(column) : [];
  let rest = returning[0]!;
  const assignments = (text: string) => Object.fromEntries(text.split(", ").map(item => {
    const [name, expr] = item.split(" = ");
    if (expr === "revision + 1" && name === "revision") {
      op.increment = true;
      return [name, null];
    }
    return [column(name!), expr === "?" ? next() : invalid()];
  }));
  if (mode === "insert") {
    const insert = /^ \(([^)]+)\) values \(([^)]+)\)(?: on conflict(?: \((\w+)\))? do (nothing|update set .+))?$/.exec(rest);
    if (!insert) return invalid();
    const names = insert[1]!.split(", ").map(column);
    const values = insert[2]!.split(", ");
    if (names.length !== values.length) return invalid();
    op.values = Object.fromEntries(names.map((name, i) => {
      const value = values[i];
      return [name, value === "?" ? next() : value === "null" ? null :
        /^\d+$/.test(value!) ? Number(value) : invalid()];
    }));
    if (insert[4] === "nothing") op.conflict = "ignore";
    else if (insert[4]) {
      op.conflict = column(insert[3]!);
      op.patch = assignments(insert[4].slice("update set ".length));
    }
    rest = "";
  } else if (mode === "update") {
    const update = /^ set (.+?)( where .+)?$/.exec(rest);
    if (!update) return invalid();
    op.values = assignments(update[1]!);
    rest = update[2] ?? "";
  }
  const query = /^(?: where (.+?))?(?: order by (\w+) (asc|desc))?(?: limit (\?|\d+))?$/.exec(rest);
  if (!query) return invalid();
  const where = query[1] ?? "";
  op.any = where.includes(" or ");
  if (op.any && where.includes(" and ")) return invalid();
  for (const part of where.split(/ and | or /)) {
    const term = part.replace(/^\(+|\)+$/g, "");
    if (!term || term === "1") continue;
    const comparison = /^(\w+) (=|<|>|<=|>=) \?$/.exec(term);
    if (comparison) {
      op.filters.push({ column: column(comparison[1]!), op: comparison[2]!, value: next() });
    } else if (/^substr\(cache_key, 1, \?\) = \?$/.test(term)) {
      const length = next();
      const prefix = next();
      if (typeof prefix !== "string" || length !== prefix.length) return invalid();
      op.filters.push({ column: column("cache_key"), op: "prefix", value: prefix });
    } else if (/^measurement_id IN \?(?:, \?)*$/i.test(term.replace("IN (", "IN "))) {
      op.filters.push({ column: column("measurement_id"), op: "in", value: term.split("?").slice(1).map(next) });
    } else return invalid();
  }
  if (query[2]) {
    op.order = column(query[2]);
    op.descending = query[3] === "desc";
  }
  if (query[4]) op.limit = Number(query[4] === "?" ? next() : query[4]);
  if (index !== params.length) return invalid();
  return { op, fields };
}

export function records(run: (operations: Operation[]) => Promise<Row[][]>) {
  const batch: AsyncBatchRemoteCallback = async queries => {
    const compiled = queries.map(q => compile(q.sql, q.params));
    const results = await run(compiled.map(c => c.op));
    return results.map((result, i) => {
      const { fields, op } = compiled[i]!;
      const rows = result.map(row => op.count ? [row.n] : fields.map(name => row[name] ?? null));
      return { rows: queries[i]!.method === "get" ? rows[0] ?? [] : rows };
    });
  };
  return drizzle(async (sql, params, method) => (await batch([{ sql, params, method }]))[0]!, batch, { schema });
}
