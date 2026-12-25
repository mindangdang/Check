// 공용 HTTP 앱 핸들러: standalone Bun 서버(server.ts)와 Vercel
// Function(vercel-entry.ts)이 같은 액션 API를 노출한다.
//
//   POST /api/actions/:name   body { args }  ->  { result } | { error }
//   GET  /healthz
//   GET  /config.js           공개 런타임 설정 (Supabase URL/anon key,
//                             staging 여부 등. secret 아님)
// 그 외 경로는 null을 반환해 호출자(정적 파일 서빙/플랫폼 라우팅)가
// 처리한다.
//
// 인증은 runtime-config.ts의 모드 결정을 따른다: jwt(Supabase 등) >
// staging(명시 플래그, Preview 전용) > dev(로컬) > unconfigured(503).

import { Actions } from "../server/src/actions";
import { verifyBearerToken } from "./auth";
import { securityHeaders } from "./headers";

export { CSP, securityHeaders } from "./headers";
import {
  recordsArePersistent,
  resolveRuntimeAuth,
  stagingTokenMatches,
  type RuntimeAuth,
} from "./runtime-config";
import { createInference, visionConfigFromEnv, type VisionConfig } from "./vision";
import type { ActionDef, Ctx } from "./shims/space-sdk";
import type { z } from "zod";

export interface AppDeps {
  env: Record<string, string | undefined>;
  /** 검증된 identity의 DB를 연다 (Bun: db.ts, Node: db-node.ts) */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  openDb: (userId: string) => { db: any };
}

export interface App {
  auth: RuntimeAuth;
  visionConfig: VisionConfig;
  /** 처리한 경로면 Response, 아니면 null (정적 서빙으로 fallthrough) */
  handle: (req: Request) => Promise<Response | null>;
}

export function createApp(deps: AppDeps): App {
  const { env } = deps;
  const auth = resolveRuntimeAuth(env);
  const visionConfig = visionConfigFromEnv(env);
  const corsOrigins = (env.CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const persistent = recordsArePersistent(env);

  function corsHeaders(req: Request): Record<string, string> {
    const origin = req.headers.get("origin");
    if (!origin || !corsOrigins.includes(origin)) return {};
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-headers":
        "authorization, content-type, x-staging-token",
      "access-control-allow-methods": "POST, GET, OPTIONS",
      vary: "Origin",
    };
  }

  function json(body: unknown, status: number, req: Request): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        ...securityHeaders(),
        ...corsHeaders(req),
      },
    });
  }

  async function resolveUserId(req: Request): Promise<string | null> {
    if (auth.mode === "staging") {
      // SEC-01: 토큰 없는 staging 접근은 전부 거부한다 (파괴적 액션 포함).
      if (
        !stagingTokenMatches(
          auth.stagingAccessToken,
          req.headers.get("x-staging-token"),
        )
      ) {
        return null;
      }
      return auth.stagingUserId;
    }
    if (auth.authConfig) {
      return verifyBearerToken(auth.authConfig, req.headers.get("authorization"));
    }
    return null;
  }

  async function handleAction(req: Request, name: string): Promise<Response> {
    const action = (Actions as Record<string, ActionDef<z.ZodType, z.ZodType>>)[
      name
    ];
    if (!action) return json({ error: "unknown action" }, 404, req);
    if (auth.mode === "unconfigured") {
      return json({ error: auth.reason ?? "인증이 설정되지 않았습니다." }, 503, req);
    }
    // SEC-03: 상태변경 액션은 JSON 본문만 받고, Origin이 있으면
    // same-origin 또는 CORS allowlist와 일치해야 한다. text/plain
    // simple request CSRF와 cross-origin 호출을 여기서 차단한다.
    const contentType = req.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return json({ error: "application/json 요청만 허용돼요." }, 415, req);
    }
    const origin = req.headers.get("origin");
    if (origin) {
      const selfOrigin = new URL(req.url).origin;
      if (origin !== selfOrigin && !corsOrigins.includes(origin)) {
        return json({ error: "허용되지 않은 origin이에요." }, 403, req);
      }
    }
    const userId = await resolveUserId(req);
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
        {
          error: `입력값이 올바르지 않아요: ${parsedArgs.error.issues[0]?.message ?? "invalid"}`,
        },
        400,
        req,
      );
    }

    const { db } = deps.openDb(userId);
    const ctx: Ctx = {
      // 검증된 identity의 소유 데이터만 여는 구조이므로 isOwner=true가
      // 기존 액션의 fail-closed 계약과 동등하다. staging 모드에서는
      // 단일 staging 사용자의 임시 데이터만 열린다.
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

  async function handle(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }
    if (url.pathname === "/healthz") {
      return json(
        {
          ok: auth.mode !== "unconfigured",
          authMode: auth.mode,
          staging: auth.mode === "staging",
          persistentRecords: persistent,
          visionConfigured: visionConfig.apiKey !== null,
          ...(auth.reason ? { reason: auth.reason } : {}),
        },
        auth.mode === "unconfigured" ? 503 : 200,
        req,
      );
    }
    if (url.pathname === "/config.js") {
      const config = {
        supabaseUrl: env.SUPABASE_URL ?? null,
        supabaseAnonKey: env.SUPABASE_ANON_KEY ?? null,
        authMode: auth.mode,
        staging: auth.mode === "staging",
        persistentRecords: persistent,
        apiBaseUrl: "",
      };
      return new Response(
        `window.__OEMO_CONFIG__ = ${JSON.stringify(config)};`,
        {
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            ...securityHeaders(),
          },
        },
      );
    }
    const actionMatch = url.pathname.match(/^\/api\/actions\/([A-Za-z0-9_]+)$/);
    if (actionMatch && req.method === "POST") {
      return handleAction(req, actionMatch[1]!);
    }
    if (url.pathname.startsWith("/api/")) {
      return json({ error: "not found" }, 404, req);
    }
    return null;
  }

  return { auth, visionConfig, handle };
}
