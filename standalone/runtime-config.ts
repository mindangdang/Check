// 런타임 인증 모드 결정 (standalone Bun 서버와 Vercel Function 공용).
//
// 우선순위:
//   1. jwt          AUTH_JWKS_URL + AUTH_ISSUER가 있으면 항상 실제 JWT 검증.
//                   Supabase 등 OIDC provider 연결 시 이 경로가 동작한다.
//   2. staging      STAGING_MODE=1 + STAGING_ACCESS_TOKEN(16자 이상)을
//                   명시했을 때만. 단일 staging 사용자로 동작하며 기록은
//                   별도 PostgreSQL에 저장된다. production 환경
//                   (VERCEL_ENV=production, 또는 Vercel 신호 없이
//                   NODE_ENV=production)에서는 거부한다 (fail-closed).
//                   모든 액션은 x-staging-token 헤더가 토큰과 일치해야
//                   한다 (SEC-01: 무인증 공개 개방 금지).
//   3. dev          AUTH_MODE=dev (로컬 전용, production NODE_ENV 거부).
//   4. unconfigured 위 어느 것도 아니면 API는 503으로 닫힌다.
//
// staging은 보안 우회가 아니라 실기기 테스트용 명시적 임시 모드다.
// 토큰을 아는 사람만 같은 staging 기록을 읽고 쓸 수 있으므로 토큰은
// 실기기 테스터에게만 전달하고, 실사용자 데이터·개인 기록을 넣지
// 않는다. 원본 사진은 기존 정책대로 서버에 전송·저장되지 않고 파생
// 측정값은 별도 프로젝트에 남는다.
// 모드는 상호배타다 (SEC-02): jwt/staging/dev 중 둘 이상이 설정되면
// 우선순위로 조용히 고르지 않고 unconfigured로 닫는다.
// 자세한 한계와 전환 절차는 docs/VERCEL-STAGING.md 참조.

import { authConfigFromEnv, type AuthConfig } from "./auth";

export type RuntimeAuthMode = "jwt" | "staging" | "dev" | "unconfigured";

export interface RuntimeAuth {
  mode: RuntimeAuthMode;
  /** jwt/dev 모드에서 verifyBearerToken에 넘길 설정 */
  authConfig: AuthConfig | null;
  /** staging 모드의 단일 사용자 identity */
  stagingUserId: string | null;
  /** staging 게이트 토큰 (env에서만, 로그/응답에 노출 금지) */
  stagingAccessToken: string | null;
  /** unconfigured 사유 (운영자 안내용, secret 아님) */
  reason: string | null;
}

function unconfigured(reason: string): RuntimeAuth {
  return {
    mode: "unconfigured",
    authConfig: null,
    stagingUserId: null,
    stagingAccessToken: null,
    reason,
  };
}

export function resolveRuntimeAuth(
  env: Record<string, string | undefined>,
): RuntimeAuth {
  const jwtConfigured = Boolean(env.AUTH_JWKS_URL || env.AUTH_ISSUER);
  const stagingConfigured = env.STAGING_MODE !== undefined && env.STAGING_MODE !== "0";
  const devConfigured = env.AUTH_MODE !== undefined && env.AUTH_MODE !== "";
  const configured = [jwtConfigured, stagingConfigured, devConfigured].filter(
    Boolean,
  ).length;
  if (configured > 1) {
    return unconfigured(
      "인증 모드가 둘 이상 설정되어 거부됩니다. JWT(AUTH_JWKS_URL/AUTH_ISSUER), STAGING_MODE, AUTH_MODE 중 하나만 설정하세요.",
    );
  }
  if (jwtConfigured) {
    if (!env.AUTH_JWKS_URL || !env.AUTH_ISSUER) {
      return unconfigured(
        "AUTH_JWKS_URL과 AUTH_ISSUER는 함께 설정해야 합니다.",
      );
    }
    return {
      mode: "jwt",
      authConfig: authConfigFromEnv(env),
      stagingUserId: null,
      stagingAccessToken: null,
      reason: null,
    };
  }
  if (stagingConfigured) {
    if (env.STAGING_MODE !== "1") {
      return unconfigured("STAGING_MODE는 1 또는 미설정만 허용됩니다.");
    }
    const isProduction =
      env.VERCEL_ENV === "production" ||
      (env.VERCEL_ENV === undefined && env.NODE_ENV === "production");
    if (isProduction) {
      return unconfigured(
        "STAGING_MODE는 production 환경에서 거부됩니다. Preview 배포로 테스트하거나 Supabase AUTH_JWKS_URL/AUTH_ISSUER를 설정하세요.",
      );
    }
    const token = env.STAGING_ACCESS_TOKEN ?? "";
    if (token.length < 16) {
      return unconfigured(
        "STAGING_MODE에는 16자 이상의 STAGING_ACCESS_TOKEN이 필요합니다 (무인증 staging 개방 금지).",
      );
    }
    return {
      mode: "staging",
      authConfig: null,
      stagingUserId: env.STAGING_USER_ID ?? "staging-user",
      stagingAccessToken: token,
      reason: null,
    };
  }
  if (devConfigured) {
    if (env.AUTH_MODE !== "dev") {
      return unconfigured("AUTH_MODE는 dev 또는 미설정만 허용됩니다.");
    }
    if (env.NODE_ENV === "production" || env.VERCEL_ENV === "production") {
      return unconfigured("AUTH_MODE=dev는 production 환경에서 거부됩니다.");
    }
    return {
      mode: "dev",
      authConfig: authConfigFromEnv(env),
      stagingUserId: null,
      stagingAccessToken: null,
      reason: null,
    };
  }
  return unconfigured(
    "인증이 설정되지 않았습니다. Supabase AUTH_JWKS_URL/AUTH_ISSUER를 설정하거나, Preview staging 테스트라면 STAGING_MODE=1과 STAGING_ACCESS_TOKEN을 명시하세요.",
  );
}

/** 길이 차이를 포함해 상수 시간에 가깝게 비교한다. */
export function stagingTokenMatches(
  expected: string | null,
  provided: string | null,
): boolean {
  if (!expected || !provided) return false;
  let diff = expected.length ^ provided.length;
  const len = Math.max(expected.length, provided.length);
  for (let i = 0; i < len; i++) {
    diff |=
      (expected.charCodeAt(i % expected.length) || 0) ^
      (provided.charCodeAt(i % provided.length) || 0);
  }
  return diff === 0;
}

/** 기록이 영속 저장되는지. Vercel의 실제 연결은 readiness에서 확인한다. */
export function recordsArePersistent(
  env: Record<string, string | undefined>,
): boolean {
  if (env.VERCEL || env.VERCEL_ENV) return validPostgresConfig(env);
  if (env.DATA_DIR) return !env.DATA_DIR.startsWith("/tmp");
  return true;
}

export function validPostgresConfig(env: Record<string, string | undefined>): boolean {
  return /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(env.SUPABASE_URL ?? "") &&
    /^sb_secret_[a-zA-Z0-9_-]+$/.test(env.SUPABASE_SECRET_KEY ?? "");
}

/** 실제 production 배포인지. Vercel Preview는 NODE_ENV=production이어도 아니다. */
export function isProductionEnv(
  env: Record<string, string | undefined>,
): boolean {
  if (env.VERCEL_ENV) return env.VERCEL_ENV === "production";
  return env.NODE_ENV === "production";
}

/** Developer Evaluation 액션 허용 여부. production에서는 명시 opt-in만. */
export function evaluationEnabled(
  env: Record<string, string | undefined>,
): boolean {
  if (!isProductionEnv(env)) return true;
  return env.ENABLE_EVALUATION === "1";
}

/** 가입 allowlist (쉼표 구분 user id/sub). 비어 있으면 제한 없음. */
export function allowedUserIds(
  env: Record<string, string | undefined>,
): Set<string> | null {
  const raw = (env.ALLOWED_USER_IDS ?? "").trim();
  if (!raw) return null;
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

function isHttpsUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 배포 환경 검증 (fail-closed). 문제가 있으면 readiness가 실패하고
 * 액션 API도 503으로 닫힌다. 특히 JWT 모드에서 영속 DATA_DIR 없이
 * ephemeral(/tmp) fallback으로 조용히 동작하는 것을 금지한다 (RT-02):
 * 기록이 재배포마다 사라지는 상태를 정상으로 보고하지 않는다.
 */
export function validateRuntimeEnv(
  env: Record<string, string | undefined>,
  auth: RuntimeAuth,
): string[] {
  const issues: string[] = [];
  const production = isProductionEnv(env);

  if (auth.mode === "unconfigured") {
    issues.push(auth.reason ?? "인증이 설정되지 않았습니다.");
    return issues;
  }

  const postgres = !!(env.VERCEL || env.VERCEL_ENV);
  if (postgres && [env.VISION_MONTHLY_COST_LIMIT_USD, env.USAGE_DAILY_COST_LIMIT_USD, env.VISION_RESERVATION_USD]
      .some(value => value && (!Number.isFinite(Number(value)) || Number(value) < 0))) {
    issues.push("Vercel의 비용 한도와 예약액은 유효한 USD 금액이어야 합니다.");
  }
  if (postgres && (Number(env.VISION_MONTHLY_COST_LIMIT_USD) > 0 || Number(env.USAGE_DAILY_COST_LIMIT_USD) > 0)
      && !(Number(env.VISION_RESERVATION_USD) > 0)) {
    issues.push("비용 한도를 사용하려면 VISION_RESERVATION_USD가 필요합니다.");
  }
  if (postgres && !validPostgresConfig(env)) {
    issues.push("Vercel에는 SUPABASE_URL과 신규 SUPABASE_SECRET_KEY가 필요합니다.");
  }
  if (auth.mode === "jwt") {
    if (postgres && (env.AUTH_ISSUER !== env.SUPABASE_URL + "/auth/v1" ||
        env.AUTH_JWKS_URL !== env.AUTH_ISSUER + "/.well-known/jwks.json")) {
      issues.push("Supabase 프로젝트와 사용자 JWT 발급자 및 JWKS URL이 일치해야 합니다.");
    }
    if (!isHttpsUrl(env.AUTH_JWKS_URL)) {
      issues.push("AUTH_JWKS_URL은 https URL이어야 합니다.");
    }
    if (!isHttpsUrl(env.AUTH_ISSUER)) {
      issues.push("AUTH_ISSUER는 https URL이어야 합니다.");
    }
    if (!postgres && !recordsArePersistent(env)) {
      issues.push(
        "JWT 모드에서는 영속 DATA_DIR이 필요합니다. /tmp 등 ephemeral 경로로는 기록을 보관할 수 없습니다 (Railway 볼륨 등 영속 경로를 DATA_DIR로 지정하세요).",
      );
    }
    if (!postgres && production && !env.DATA_DIR) {
      issues.push(
        "production JWT 모드에서는 DATA_DIR을 명시해야 합니다 (기본 경로 fallback 금지).",
      );
    }
    if (!postgres && production && env.DATA_DIR && !env.DATA_DIR.startsWith("/")) {
      issues.push("DATA_DIR은 절대 경로여야 합니다.");
    }
    if ((production || postgres) && (!env.SUPABASE_URL || !/^sb_publishable_[a-zA-Z0-9_-]+$/.test(env.SUPABASE_PUBLISHABLE_KEY ?? ""))) {
      issues.push(
        "production에서는 로그인 페이지용 SUPABASE_URL과 SUPABASE_PUBLISHABLE_KEY가 필요합니다.",
      );
    }
  }

  if (production && auth.mode !== "jwt") {
    issues.push("production에서는 JWT 인증 모드만 허용됩니다.");
  }

  if (env.VISION_API_BASE_URL && production && !isHttpsUrl(env.VISION_API_BASE_URL)) {
    issues.push("VISION_API_BASE_URL은 production에서 https여야 합니다.");
  }
  for (const origin of (env.CORS_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (production && !isHttpsUrl(origin)) {
      issues.push("CORS_ORIGINS 항목은 production에서 https여야 합니다.");
    }
  }
  if (env.ENABLE_EVALUATION !== undefined && env.ENABLE_EVALUATION !== "0" && env.ENABLE_EVALUATION !== "1") {
    issues.push("ENABLE_EVALUATION은 1 또는 미설정만 허용됩니다.");
  }
  return issues;
}
