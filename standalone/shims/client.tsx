// 독립 실행용 @hatch/space-sdk/client 대체 shim.
//
// - createActionClient: 플랫폼 RPC 대신 POST /api/actions/:name HTTP 호출.
//   인증 토큰은 로그인 페이지(/login)가 localStorage에 저장한 Supabase
//   access token을 Authorization: Bearer로 보낸다. 401이면 로그인으로 보낸다.
// - spaceQueryClient: 플랫폼 공유 QueryClient 대신 일반 QueryClient.
// - SafeAreaTopScrim: 호스트 chrome이 없으므로 CSS safe-area inset만 적용.

import { QueryClient } from "@tanstack/react-query";
import type { CSSProperties, ReactNode } from "react";

export const ACCESS_TOKEN_KEY = "oemocekeu.accessToken";

interface RuntimeConfig {
  apiBaseUrl?: string;
}

function apiBaseUrl(): string {
  const cfg = (globalThis as { __OEMO_CONFIG__?: RuntimeConfig }).__OEMO_CONFIG__;
  return (cfg?.apiBaseUrl ?? "").replace(/\/$/, "");
}

export class SpaceActionError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "SpaceActionError";
    this.status = status;
  }
}

export type ActionClient<TActions> = {
  [K in keyof TActions]: (
    args: ApiRequest<TActions, K>,
  ) => Promise<ApiResponse<TActions, K>>;
};

export function createActionClient<TActions>(): ActionClient<TActions> {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return async (args: unknown) => {
          const token = localStorage.getItem(ACCESS_TOKEN_KEY);
          const res = await fetch(`${apiBaseUrl()}/api/actions/${prop}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ args: args ?? {} }),
          });
          if (res.status === 401) {
            localStorage.removeItem(ACCESS_TOKEN_KEY);
            location.assign("/login");
            throw new SpaceActionError("로그인이 필요해요.", 401);
          }
          const body = (await res.json().catch(() => null)) as
            | { result?: unknown; error?: string }
            | null;
          if (!res.ok) {
            throw new SpaceActionError(
              body?.error ?? `요청이 실패했어요 (${res.status}).`,
              res.status,
            );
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
