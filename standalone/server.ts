// 독립 HTTP 서버 (Bun.serve).
//
// 기존 Hatch defineAction 액션을 그대로 재사용해 HTTP API로 노출한다:
//   POST /api/actions/:name   body { args }  ->  { result } | { error }
//   GET  /healthz
//   GET  /login               Supabase 이메일 매직링크 로그인 페이지
//   GET  /config.js           공개 런타임 설정 (Supabase URL/anon key 등)
//   그 외                      빌드된 클라이언트 정적 파일 (SPA fallback)
//
// 인증: Authorization Bearer JWT 검증(auth.ts) -> sub가 사용자 identity.
// 데이터: 사용자별 SQLite 파일(db.ts). Vision: vision.ts.
// 카메라: Permissions-Policy camera=(self) + HTTPS(배포 플랫폼 TLS)에서
// 표준 getUserMedia가 동작한다. 모델 자산은 same-origin 정적 파일이다.

import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { Actions } from "../server/src/actions";
import { authConfigFromEnv, verifyBearerToken } from "./auth";
import { openUserDb } from "./db";
import { createInference, visionConfigFromEnv } from "./vision";
import type { ActionDef, Ctx } from "./shims/space-sdk";
import type { z } from "zod";

const PORT = Number(process.env.PORT ?? 3000);
const DATA_DIR = process.env.DATA_DIR ?? join(process.cwd(), "data");
const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR ?? join(process.cwd(), "drizzle");
const CLIENT_DIR = process.env.CLIENT_DIR ?? join(process.cwd(), "standalone", "dist", "client");
const LOGIN_HTML = process.env.LOGIN_HTML ?? join(process.cwd(), "standalone", "public", "login.html");
const CORS_ORIGINS = (process.env.CORS_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const authConfig = authConfigFromEnv(process.env);
const visionConfig = visionConfigFromEnv(process.env);

// MediaPipe WASM 실행에 필요한 최소 CSP. blob:은 로더 JS를 blob URL로
// 제공하는 기존 faceMesh.ts 구조 때문이다. 외부 CDN fallback(jsdelivr/
// unpkg)은 독립 배포에서 제거 대상이므로 허용하지 않는다 — 번들 자산이
// same-origin으로 배포되므로 필요 없다 (docs/MIGRATION.md).
const CSP = [
  "default-src 'self'",
  "script-src 'self' blob: 'wasm-unsafe-eval'",
  "connect-src 'self' blob: data:",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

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

function securityHeaders(): Record<string, string> {
  return {
    "content-security-policy": CSP,
    "permissions-policy": "camera=(self), microphone=(), geolocation=()",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  if (!origin || !CORS_ORIGINS.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "POST, GET, OPTIONS",
    vary: "Origin",
  };
}

function json(body: unknown, status: number, req: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...securityHeaders(), ...corsHeaders(req) },
  });
}

async function handleAction(req: Request, name: string): Promise<Response> {
  const action = (Actions as Record<string, ActionDef<z.ZodType, z.ZodType>>)[name];
  if (!action) return json({ error: "unknown action" }, 404, req);
  const userId = await verifyBearerToken(authConfig, req.headers.get("authorization"));
  if (!userId) return json({ error: "로그인이 필요해요." }, 401, req);

  let args: unknown;
  try {
    const body = (await req.json()) as { args?: unknown };
    args = body.args ?? {};
  } catch {
    return json({ error: "요청 형식이 올바르지 않아요." }, 400, req);
  }
  const parsedArgs = action.request.safeParse(args);
  if (!parsedArgs.success) {
    return json(
      { error: `입력값이 올바르지 않아요: ${parsedArgs.error.issues[0]?.message ?? "invalid"}` },
      400,
      req,
    );
  }

  const { db } = openUserDb(DATA_DIR, MIGRATIONS_DIR, userId);
  const ctx: Ctx = {
    // 검증된 identity의 소유 데이터만 여는 구조이므로 isOwner=true가
    // 기존 액션의 fail-closed 계약과 동등하다.
    viewer: { isOwner: true, museId: userId },
    db: () => db,
    invalidateQueries: () => {},
    inference: createInference(visionConfig, userId),
  };
  try {
    const result = await action.handler(ctx, parsedArgs.data);
    const parsedResult = action.response.safeParse(result);
    if (!parsedResult.success) {
      console.error(
        JSON.stringify({ event: "response_schema_mismatch", action: name }),
      );
      return json({ error: "서버 응답 형식이 올바르지 않아요." }, 500, req);
    }
    return json({ result: parsedResult.data }, 200, req);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const status = message.startsWith("FORBIDDEN") ? 403 : 400;
    return json({ error: message }, status, req);
  }
}

async function serveStatic(req: Request, pathname: string): Promise<Response> {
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
  return json({ error: "client not built; run: bun run standalone:build" }, 503, req);
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }
    if (url.pathname === "/healthz") {
      return json(
        { ok: true, authMode: authConfig.mode, visionConfigured: visionConfig.apiKey !== null },
        200,
        req,
      );
    }
    if (url.pathname === "/config.js") {
      const config = {
        supabaseUrl: process.env.SUPABASE_URL ?? null,
        supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? null,
        authMode: authConfig.mode,
        apiBaseUrl: "",
      };
      return new Response(`window.__OEMO_CONFIG__ = ${JSON.stringify(config)};`, {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", ...securityHeaders() },
      });
    }
    if (url.pathname === "/login") {
      const file = Bun.file(LOGIN_HTML);
      if (await file.exists()) {
        return new Response(file, {
          headers: { "content-type": MIME[".html"]!, "cache-control": "no-store", ...securityHeaders() },
        });
      }
      return json({ error: "login page missing" }, 503, req);
    }
    const actionMatch = url.pathname.match(/^\/api\/actions\/([A-Za-z0-9_]+)$/);
    if (actionMatch && req.method === "POST") {
      return handleAction(req, actionMatch[1]!);
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404, req);
    if (req.method !== "GET" && req.method !== "HEAD") {
      return json({ error: "method not allowed" }, 405, req);
    }
    const res = await serveStatic(req, url.pathname);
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
    authMode: authConfig.mode,
    visionConfigured: visionConfig.apiKey !== null,
    dataDir: DATA_DIR,
  }),
);
