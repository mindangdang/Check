// 독립 실행용 @hatch/space-sdk/client 대체 shim.
//
// - createActionClient: 플랫폼 RPC 대신 POST /api/actions/:name HTTP 호출.
//   인증 토큰은 로그인 페이지(/login)가 localStorage에 저장한 Supabase
//   access token을 Authorization: Bearer로 보낸다. 만료 토큰은 제거하고 홈을 다시 연다.
// - spaceQueryClient: 플랫폼 공유 QueryClient 대신 일반 QueryClient.
// - SafeAreaTopScrim: 호스트 chrome이 없으므로 CSS safe-area inset만 적용.

import { QueryClient } from "@tanstack/react-query";
import type { CSSProperties, ReactNode } from "react";

export const ACCESS_TOKEN_KEY = "oemocekeu.accessToken";
export const STAGING_TOKEN_KEY = "oemocekeu.stagingToken";

/** 링크 fragment(#staging_token=...)로 전달된 staging 토큰을 저장하고
 *  주소창에서 제거한다. fragment는 서버로 전송되지 않는다. */
function captureStagingTokenFromFragment(): void {
  try {
    const hash = location.hash.replace(/^#/, "");
    const token = new URLSearchParams(hash).get("staging_token");
    if (token) {
      localStorage.setItem(STAGING_TOKEN_KEY, token);
      history.replaceState(null, "", location.pathname + location.search);
    }
  } catch {
    // localStorage 불가 환경이면 프롬프트 경로로 폴백한다.
  }
}
captureStagingTokenFromFragment();

// 탭마다 한 계정의 캐시와 요청만 유지한다. 다른 탭의 로그인 및 뒤로 가기 복원도 확인한다.
function readAccessToken() {
  try { return localStorage.getItem(ACCESS_TOKEN_KEY); } catch { return null; }
}
const sessionToken = readAccessToken();
function sameSession() {
  if (readAccessToken() === sessionToken) return true;
  location.replace("/");
  return false;
}
if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key === ACCESS_TOKEN_KEY || event.key === null) sameSession();
  });
  window.addEventListener("pageshow", () => sameSession());
}

interface RuntimeConfig {
  apiBaseUrl?: string;
}

function apiBaseUrl(): string {
  const cfg = (globalThis as { __OEMO_CONFIG__?: RuntimeConfig }).__OEMO_CONFIG__;
  return (cfg?.apiBaseUrl ?? "").replace(/\/$/, "");
}

export class SpaceActionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly providerStatus: number | null;
  readonly stage?: string;
  readonly issues?: { code: string; path: string }[];
  readonly requestId?: string;
  constructor(
    message: string, status: number, code = "HTTP_ERROR", providerStatus: number | null = null,
    diagnostics?: { stage?: string; issues?: { code: string; path: string }[]; requestId?: string },
  ) {
    super(message);
    this.name = "SpaceActionError";
    this.status = status;
    this.code = code;
    this.providerStatus = providerStatus;
    this.stage = diagnostics?.stage;
    this.issues = diagnostics?.issues;
    this.requestId = diagnostics?.requestId;
  }
}

export type ActionClient<TActions> = {
  [K in keyof TActions]: (
    args: ApiRequest<TActions, K>,
    options?: { signal?: AbortSignal },
  ) => Promise<ApiResponse<TActions, K>>;
};

export function createActionClient<TActions>(): ActionClient<TActions> {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return async (args: unknown, options?: { signal?: AbortSignal }) => {
          const call = async () => {
            if (!sameSession()) throw new SpaceActionError("로그인 상태가 바뀌었어요.", 401, "UNAUTHORIZED");
            // 로그인 직후의 임시 결과 조회와 철회도 게스트 쿠키로만 인가한다.
            const token = prop === "guestStatus" || prop === "guestWithdraw" ? null : sessionToken;
            const stagingToken = localStorage.getItem(STAGING_TOKEN_KEY);
            return fetch(`${apiBaseUrl()}/api/actions/${prop}`, {
              method: "POST",
              signal: options?.signal,
              headers: {
                "content-type": "application/json",
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...(stagingToken
                  ? { "x-staging-token": stagingToken }
                  : {}),
              },
              body: JSON.stringify({ args: args ?? {} }),
            });
          };
          let res = await call();
          options?.signal?.throwIfAborted();
          if (res.status === 401 && prop !== "analyzeContent") {
            const cfg = (
              globalThis as { __OEMO_CONFIG__?: { staging?: boolean } }
            ).__OEMO_CONFIG__;
            if (cfg?.staging) {
              // staging 게이트: 토큰을 입력받아 한 번만 재시도한다.
              const entered = prompt("staging 접근 토큰을 입력하세요");
              if (entered) {
                localStorage.setItem(STAGING_TOKEN_KEY, entered.trim());
                res = await call();
              }
            }
          }
          if (res.status === 401) {
            const cfg = (
              globalThis as { __OEMO_CONFIG__?: { staging?: boolean } }
            ).__OEMO_CONFIG__;
            if (!cfg?.staging && sessionToken && sameSession()) {
              localStorage.removeItem(ACCESS_TOKEN_KEY);
              location.replace("/");
            }
            throw new SpaceActionError("로그인이 필요해요.", 401, "UNAUTHORIZED");
          }
          const body = (await res.json().catch(() => null)) as
            | {
                result?: unknown; error?: string; code?: string; providerStatus?: number;
                stage?: string; issues?: { code: string; path: string }[]; requestId?: string;
              }
            | null;
          if (!res.ok) {
            throw new SpaceActionError(
              body?.error ?? `요청이 실패했어요 (${res.status}).`,
              res.status,
              typeof body?.code === "string" ? body.code : "HTTP_ERROR",
              typeof body?.providerStatus === "number" ? body.providerStatus : null,
              prop === "analyzeContent" ? {
                stage: body?.stage, issues: body?.issues, requestId: body?.requestId,
              } : undefined,
            );
          }
          if (prop === "analyzeContent" && !body?.result) {
            throw new SpaceActionError("분석 응답을 읽을 수 없어요.", res.status, "INVALID_RESPONSE");
          }
          return body?.result;
        };
      },
    },
  ) as ActionClient<TActions>;
}

// Actions 맵과 createActionClient 반환 클라이언트 양쪽에서 추론한다
// (클라이언트 코드는 ApiResponse<typeof api, "listChecks"> 형태를 쓴다).
export type ApiRequest<TActions, TName extends keyof TActions> =
  TActions[TName] extends { request: { _output: infer R } }
    ? R
    : // eslint-disable-next-line @typescript-eslint/no-explicit-any
      TActions[TName] extends (args: infer A) => Promise<any>
      ? A
      : never;
export type ApiResponse<TActions, TName extends keyof TActions> =
  TActions[TName] extends { response: { _output: infer R } }
    ? R
    : // eslint-disable-next-line @typescript-eslint/no-explicit-any
      TActions[TName] extends (...args: any[]) => Promise<infer R>
      ? R
      : never;

export const spaceQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 5_000 } },
});

export function SafeAreaTopScrim({
  backgroundColor,
  children,
}: {
  backgroundColor?: string;
  children?: ReactNode;
}) {
  const style: CSSProperties = {
    paddingTop: "env(safe-area-inset-top, 0px)",
    backgroundColor,
  };
  return <div style={style}>{children}</div>;
}
