// 독립 HTTP 서버 (Bun.serve).
//
// 액션 API·인증·설정 엔드포인트는 app.ts 공용 핸들러가 담당하고,
// 이 파일은 정적 클라이언트 서빙과 로그인 페이지만 추가한다.
//   POST /api/actions/:name, GET /healthz, GET /config.js  (app.ts)
//   GET  /login               Supabase 이메일 매직링크 로그인 페이지
//   그 외                      빌드된 클라이언트 정적 파일 (SPA fallback)
//
// 카메라: Permissions-Policy camera=(self) + HTTPS(배포 플랫폼 TLS)에서
// 표준 getUserMedia가 동작한다. 모델 자산은 same-origin 정적 파일이다.

import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { createApp, securityHeaders } from "./app";
import { openUserDb } from "./db";

const PORT = Number(process.env.PORT ?? 3000);
const DATA_DIR = process.env.DATA_DIR ?? join(process.cwd(), "data");
const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR ?? join(process.cwd(), "drizzle");
const CLIENT_DIR = process.env.CLIENT_DIR ?? join(process.cwd(), "standalone", "dist", "client");
const LOGIN_HTML = process.env.LOGIN_HTML ?? join(process.cwd(), "standalone", "public", "login.html");

const app = createApp({
  env: process.env,
  openDb: (userId) => openUserDb(DATA_DIR, MIGRATIONS_DIR, userId),
});

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".binarypb": "application/octet-stream",
  ".data": "application/octet-stream",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function jsonError(error: string, status: number): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json", ...securityHeaders() },
  });
}

async function serveStatic(pathname: string): Promise<Response> {
  const rel = normalize(pathname).replace(/^(\.\.[/\\])+/, "").replace(/^\//, "");
  const filePath = join(CLIENT_DIR, rel);
  if (rel && existsSync(filePath) && !filePath.endsWith("/")) {
    const ext = rel.slice(rel.lastIndexOf("."));
    const file = Bun.file(filePath);
    if (file.size > 0 || ext) {
      return new Response(file, {
        headers: {
          "content-type": MIME[ext] ?? "application/octet-stream",
          // 해시 자산은 장기 캐시, 그 외는 재검증
          "cache-control": /-[a-z0-9]{8,}\./.test(rel)
            ? "public, max-age=31536000, immutable"
            : "no-cache",
          ...securityHeaders(),
        },
      });
    }
  }
  // SPA fallback
  const index = Bun.file(join(CLIENT_DIR, "index.html"));
  if (await index.exists()) {
    return new Response(index, {
      headers: { "content-type": MIME[".html"]!, "cache-control": "no-cache", ...securityHeaders() },
    });
  }
  return jsonError("client not built; run: bun run build", 503);
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const handled = await app.handle(req);
    if (handled) return handled;
    if (url.pathname === "/login") {
      const file = Bun.file(LOGIN_HTML);
      if (await file.exists()) {
        return new Response(file, {
          headers: { "content-type": MIME[".html"]!, "cache-control": "no-store", ...securityHeaders() },
        });
      }
      return jsonError("login page missing", 503);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return jsonError("method not allowed", 405);
    }
    const res = await serveStatic(url.pathname);
    // HEAD는 헤더만 반환한다 (본문 제거)
    return req.method === "HEAD"
      ? new Response(null, { status: res.status, headers: res.headers })
      : res;
  },
});

console.log(
  JSON.stringify({
    event: "standalone_listening",
    port: server.port,
    authMode: app.auth.mode,
    visionConfigured: app.visionConfig.apiKey !== null,
    dataDir: DATA_DIR,
  }),
);
