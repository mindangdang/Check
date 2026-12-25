// 독립 인증: Supabase Auth(또는 임의 OIDC provider)가 발급한 JWT를
// 서버에서 JWKS로 검증한다. 클라이언트가 보내는 userId는 신뢰하지 않고,
// 검증된 토큰의 sub만 사용자 identity로 사용한다.
//
// 환경 변수:
//   AUTH_JWKS_URL  예: https://<project>.supabase.co/auth/v1/.well-known/jwks.json
//   AUTH_ISSUER    예: https://<project>.supabase.co/auth/v1
//   AUTH_AUDIENCE  기본 "authenticated" (Supabase 기본 aud)
//   AUTH_MODE=dev  로컬 개발 전용. DEV_USER_ID를 identity로 사용한다.
//                  NODE_ENV=production에서는 거부한다 (fail-closed).

export interface AuthConfig {
  mode: "jwt" | "dev";
  jwksUrl?: string;
  issuer?: string;
  audience: string;
  devUserId?: string;
}

export function authConfigFromEnv(env: Record<string, string | undefined>): AuthConfig {
  if (env.AUTH_MODE === "dev") {
    if (env.NODE_ENV === "production") {
      throw new Error("AUTH_MODE=dev is forbidden in production");
    }
    return {
      mode: "dev",
      audience: env.AUTH_AUDIENCE ?? "authenticated",
      devUserId: env.DEV_USER_ID ?? "dev-user",
    };
  }
  if (!env.AUTH_JWKS_URL || !env.AUTH_ISSUER) {
    throw new Error(
      "AUTH_JWKS_URL and AUTH_ISSUER are required (or AUTH_MODE=dev for local development)",
    );
  }
  return {
    mode: "jwt",
    jwksUrl: env.AUTH_JWKS_URL,
    issuer: env.AUTH_ISSUER,
    audience: env.AUTH_AUDIENCE ?? "authenticated",
  };
}

function base64UrlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment))) as Record<
    string,
    unknown
  >;
}

interface Jwk {
  kid?: string;
  kty: string;
  alg?: string;
  crv?: string;
  [key: string]: unknown;
}

let jwksCache: { url: string; keys: Jwk[]; fetchedAt: number } | null = null;

async function fetchJwks(url: string, force = false): Promise<Jwk[]> {
  const now = Date.now();
  if (
    !force &&
    jwksCache &&
    jwksCache.url === url &&
    now - jwksCache.fetchedAt < 10 * 60_000
  ) {
    return jwksCache.keys;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = body.keys ?? [];
  jwksCache = { url, keys, fetchedAt: now };
  return keys;
}

const ALG_PARAMS: Record<string, { name: string; hash: string; importAlg: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams }> = {
  RS256: {
    name: "RSASSA-PKCS1-v1_5",
    hash: "SHA-256",
    importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
  },
  ES256: {
    name: "ECDSA",
    hash: "SHA-256",
    importAlg: { name: "ECDSA", namedCurve: "P-256" },
  },
};

/** 검증된 사용자 id(sub)를 반환한다. 실패 시 null (호출자는 401). */
export async function verifyBearerToken(
  config: AuthConfig,
  authorizationHeader: string | null,
): Promise<string | null> {
  if (config.mode === "dev") return config.devUserId ?? null;
  if (!authorizationHeader?.startsWith("Bearer ")) return null;
  const token = authorizationHeader.slice("Bearer ".length).trim();
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, signatureSeg] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeJsonSegment(headerSeg);
    payload = decodeJsonSegment(payloadSeg);
  } catch {
    return null;
  }
  const alg = typeof header.alg === "string" ? header.alg : "";
  const params = ALG_PARAMS[alg];
  if (!params || !config.jwksUrl) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 60) return null;
  if (payload.iss !== config.issuer) return null;
  const aud = payload.aud;
  const audOk = aud === config.audience || (Array.isArray(aud) && aud.includes(config.audience));
  if (!audOk) return null;
  if (typeof payload.sub !== "string" || payload.sub.length === 0) return null;

  let keys = await fetchJwks(config.jwksUrl).catch(() => [] as Jwk[]);
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  // 키 로테이션: 캐시에 없는 kid면 한 번 강제 재조회한다.
  if (kid && keys.length > 0 && !keys.some((k) => k.kid === kid)) {
    keys = await fetchJwks(config.jwksUrl, true).catch(() => keys);
  }
  const candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
  const signed = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
  let signature: Uint8Array;
  try {
    signature = base64UrlToBytes(signatureSeg);
  } catch {
    return null;
  }
  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        jwk as JsonWebKey,
        params.importAlg,
        false,
        ["verify"],
      );
      const verifyAlg =
        alg === "ES256" ? { name: "ECDSA", hash: params.hash } : { name: params.name };
      const ok = await crypto.subtle.verify(
        verifyAlg,
        key,
        signature as BufferSource,
        signed as BufferSource,
      );
      if (ok) return payload.sub;
    } catch {
      // 다음 키 후보로 계속
    }
  }
  return null;
}
