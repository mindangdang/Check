// Vercel Function 진입점 (Node 런타임).
//
// build-vercel.ts가 이 파일을 .vercel/output/functions/server.func/
// index.mjs로 번들한다. 액션 API·인증·설정은 app.ts 공용 핸들러,
// DB는 db-node.ts(node:sqlite)가 담당한다.
//
// 데이터 디렉터리: DATA_DIR env가 없으면 Vercel에서 쓰기 가능한
// /tmp/oemocekeu-data를 쓴다. /tmp는 인스턴스 재시작 시 사라지므로
// 기록은 비영속이다 (staging 한계, docs/VERCEL-STAGING.md).
// migration 파일은 함수 디렉터리에 함께 번들된다.

import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";
import { openUserDbNode } from "./db-node";

const here = dirname(fileURLToPath(import.meta.url));

function resolveMigrationsDir(): string {
  const candidates = [
    process.env.MIGRATIONS_DIR,
    join(here, "drizzle"),
    join(process.cwd(), "drizzle"),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (existsSync(join(dir, "0001_initial.sql"))) return dir;
  }
  return candidates[0] ?? join(here, "drizzle");
}

const DATA_DIR =
  process.env.DATA_DIR ??
  (process.env.VERCEL
    ? "/tmp/oemocekeu-data"
    : join(process.cwd(), "data"));
const MIGRATIONS_DIR = resolveMigrationsDir();

const app = createApp({
  env: process.env,
  openDb: (userId) => openUserDbNode(DATA_DIR, MIGRATIONS_DIR, userId),
});

console.log(
  JSON.stringify({
    event: "vercel_function_init",
    authMode: app.auth.mode,
    visionConfigured: app.visionConfig.apiKey !== null,
    dataDir: DATA_DIR,
    vercelEnv: process.env.VERCEL_ENV ?? null,
  }),
);

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const host = req.headers.host ?? "localhost";
    const proto =
      (req.headers["x-forwarded-proto"] as string | undefined) ?? "https";
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) headers.set(key, value.join(", "));
      else if (value !== undefined) headers.set(key, value);
    }
    const body = await readBody(req);
    const request = new Request(`${proto}://${host}${req.url ?? "/"}`, {
      method: req.method ?? "GET",
      headers,
      body: body && body.length ? new Uint8Array(body) : undefined,
    });
    const response =
      (await app.handle(request)) ??
      new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    console.error(
      JSON.stringify({
        event: "vercel_handler_error",
        message: e instanceof Error ? e.message : String(e),
      }),
    );
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
    }
    res.end(JSON.stringify({ error: "서버 오류가 발생했어요." }));
  }
}
