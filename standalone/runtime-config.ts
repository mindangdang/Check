// 런타임 인증 모드 결정 (standalone Bun 서버와 Vercel Function 공용).
//
// 우선순위:
//   1. jwt          AUTH_JWKS_URL + AUTH_ISSUER가 있으면 항상 실제 JWT 검증.
//                   Supabase 등 OIDC provider 연결 시 이 경로가 동작한다.
//   2. staging      STAGING_MODE=1 을 명시했을 때만. 단일 staging 사용자로
//                   동작하며 기록은 ephemeral DB(/tmp)에 임시 저장된다.
//                   VERCEL_ENV=production 에서는 거부한다 (fail-closed).
//                   Preview/Development 배포와 로컬에서만 허용된다.
//   3. dev          AUTH_MODE=dev (로컬 전용, production NODE_ENV 거부).
//   4. unconfigured 위 어느 것도 아니면 API는 503으로 닫힌다.
//
// staging은 보안 우회가 아니라 실기기 테스트용 명시적 임시 모드다.
// URL을 아는 누구나 같은 staging 기록을 읽고 쓸 수 있으므로 실사용자
// 데이터·개인 기록을 넣지 않는다. 원본 사진은 기존 정책대로 서버에
// 전송·저장되지 않고 파생 측정값만 임시 DB에 남는다.
// 자세한 한계와 전환 절차는 docs/VERCEL-STAGING.md 참조.

import { authConfigFromEnv, type AuthConfig } from "./auth";

export type RuntimeAuthMode = "jwt" | "staging" | "dev" | "unconfigured";

export interface RuntimeAuth {
  mode: RuntimeAuthMode;
  /** jwt/dev 모드에서 verifyBearerToken에 넘길 설정 */
  authConfig: AuthConfig | null;
  /** staging 모드의 단일 사용자 identity */
  stagingUserId: string | null;
  /** unconfigured 사유 (운영자 안내용, secret 아님) */
  reason: string | null;
}

export function resolveRuntimeAuth(
  env: Record<string, string | undefined>,
): RuntimeAuth {
  if (env.AUTH_JWKS_URL && env.AUTH_ISSUER) {
    return {
      mode: "jwt",
      authConfig: authConfigFromEnv(env),
      stagingUserId: null,
      reason: null,
    };
  }
  if (env.STAGING_MODE === "1") {
    if (env.VERCEL_ENV === "production") {
      return {
        mode: "unconfigured",
        authConfig: null,
        stagingUserId: null,
        reason:
          "STAGING_MODE는 production 배포에서 거부됩니다. Preview 배포로 테스트하거나 Supabase AUTH_JWKS_URL/AUTH_ISSUER를 설정하세요.",
      };
    }
    return {
      mode: "staging",
      authConfig: null,
      stagingUserId: env.STAGING_USER_ID ?? "staging-user",
      reason: null,
    };
  }
  if (env.AUTH_MODE === "dev") {
    // authConfigFromEnv가 NODE_ENV=production에서 throw한다 (fail-closed).
    return {
      mode: "dev",
      authConfig: authConfigFromEnv(env),
      stagingUserId: null,
      reason: null,
    };
  }
  return {
    mode: "unconfigured",
    authConfig: null,
    stagingUserId: null,
    reason:
      "인증이 설정되지 않았습니다. Supabase AUTH_JWKS_URL/AUTH_ISSUER를 설정하거나, Preview staging 테스트라면 STAGING_MODE=1을 명시하세요.",
  };
}

/** 기록이 영속 저장되는지. Vercel에서는 DATA_DIR 명시가 없으면 /tmp라 비영속. */
export function recordsArePersistent(
  env: Record<string, string | undefined>,
): boolean {
  if (env.DATA_DIR) return !env.DATA_DIR.startsWith("/tmp");
  return !env.VERCEL;
}
