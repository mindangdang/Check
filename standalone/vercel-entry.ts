import type { IncomingMessage, ServerResponse } from "node:http";
import { createApp } from "./app";

const app = createApp({ env: process.env, postgres: true });
if (app.envIssues.length > 0) {
  console.error(JSON.stringify({ event: "env_issues", issues: app.envIssues }));
}

// 액션별 상한(app.ts)보다 큰 본문은 여기서 먼저 끊는다. 가장 큰
// 액션(Vision 7MB)이 전체 상한이다.
const MAX_BODY_BYTES = 7 * 1024 * 1024;

async function readBody(
  req: IncomingMessage,
): Promise<Buffer | undefined | null> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const declared = Number(req.headers["content-length"] ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(buf);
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
    if (body === null) {
      res.statusCode = 413;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ error: "요청 본문이 너무 커요.", code: "PAYLOAD_TOO_LARGE" }),
      );
      return;
    }
    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    if (res.destroyed) controller.abort();
    const request = new Request(`${proto}://${host}${req.url ?? "/"}`, {
      signal: controller.signal,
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
