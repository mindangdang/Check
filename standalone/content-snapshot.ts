import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { normalizeStylingProfile } from "../server/src/shared/advisor";
import { SNAPSHOT_VERSION, type EvaluationSnapshot } from "../server/src/shared/scoringVNext";
import type { ContentResult } from "../server/src/shared/viral";

const TTL_MS = 15 * 60_000;
const VERSION = "analyzeContent-v1";
const claimsSchema = z.object({
  schemaVersion: z.literal(VERSION),
  principalId: z.string().min(1),
  measurementId: z.string().min(8).max(80),
  imageHash: z.string().regex(/^[a-f0-9]{64}$/),
  evaluation: z.custom<EvaluationSnapshot>(value => {
    const evaluation = value as EvaluationSnapshot | null;
    return evaluation?.version === SNAPSHOT_VERSION && Array.isArray(evaluation.adviceMetrics) &&
      Array.isArray(evaluation.rules) && Array.isArray(evaluation.limitations) &&
      !!evaluation.features && (evaluation.engine === "basic"
        ? evaluation.scoring?.finalScore === evaluation.score && !!evaluation.scoring
        : !!(evaluation.canonical ?? evaluation.shadow));
  }),
  profile: z.object({}).passthrough().transform(normalizeStylingProfile).nullable(),
  epoch: z.number().int().nonnegative().optional(),
  revision: z.number().int().nonnegative().nullable(),
  // 미저장 평가를 다른 인스턴스에서 분석한 뒤 명시 저장할 때 원래 측정과 대조한다.
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
}).strict();

type Claims = z.infer<typeof claimsSchema>;
type Input = Pick<Claims, "principalId" | "measurementId" | "imageHash" | "evaluation" | "profile" | "revision" | "epoch" | "payloadHash">;

// 서버 전용. 서명된 본문은 클라이언트에서도 읽을 수 있으므로 사진과 인증 토큰은 넣지 않는다.
export function createContentSnapshots(secret: string | undefined) {
  if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) return null;
  const key = Buffer.from(secret, "hex");
  const mac = (payload: string) => createHmac("sha256", key).update(payload).digest();
  const revoked = new Map<string, number>();
  const cache = new Map<string, { principalId: string; measurementId: string; result: ContentResult }>();

  function assertCurrent(claims: Claims) {
    const { principalId, measurementId, issuedAt, expiresAt } = claims;
    const now = Date.now();
    if (issuedAt > now || expiresAt !== issuedAt + TTL_MS || now >= expiresAt) {
      throw new Error("SNAPSHOT_EXPIRED: 평가 유효 시간이 지났어요. 다시 측정해주세요.");
    }
    if ((revoked.get(JSON.stringify([principalId])) ?? -1) >= issuedAt ||
        (revoked.get(JSON.stringify([principalId, measurementId])) ?? -1) >= issuedAt) {
      throw new Error("SNAPSHOT_CHANGED: 평가 기록이나 동의가 변경됐어요.");
    }
  }

  return {
    issue(input: Input) {
      const issuedAt = Date.now();
      const claims = { ...input, schemaVersion: VERSION, issuedAt, expiresAt: issuedAt + TTL_MS };
      const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
      return payload + "." + mac(payload).toString("base64url");
    },
    verify(token: string | undefined, principalId: string, measurementId: string, imageHash: string) {
      const invalid = () => new Error("SNAPSHOT_MISMATCH: 사진의 평가 결과를 확인해주세요.");
      if (!token || !/^[\w-]+\.[\w-]{43}$/.test(token)) throw invalid();
      const [payload, signature] = token.split(".") as [string, string];
      const expected = mac(payload);
      const actual = Buffer.from(signature, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected) ||
          actual.toString("base64url") !== signature) throw invalid();
      let claims: Claims;
      try {
        claims = claimsSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
      } catch {
        throw invalid();
      }
      if (claims.principalId !== principalId || claims.measurementId !== measurementId ||
          claims.imageHash !== imageHash || claims.evaluation.measurementId !== measurementId ||
          (claims.evaluation.visionImageSha256 ?? claims.evaluation.imageSha256) !== imageHash) throw invalid();
      assertCurrent(claims);
      return claims;
    },
    assertCurrent,
    invalidate(principalId: string, measurementId?: string) {
      const id = JSON.stringify(measurementId ? [principalId, measurementId] : [principalId]);
      const time = Date.now();
      revoked.set(id, time);
      setTimeout(() => {
        if (revoked.get(id) === time) revoked.delete(id);
      }, TTL_MS);
      for (const [cacheKey, entry] of cache) {
        if (entry.principalId === principalId && (!measurementId || entry.measurementId === measurementId)) {
          cache.delete(cacheKey);
        }
      }
    },
    getCached(cacheKey: string) {
      return cache.get(cacheKey)?.result ?? null;
    },
    cacheResult(cacheKey: string, claims: Claims, result: ContentResult) {
      assertCurrent(claims);
      const entry = { principalId: claims.principalId, measurementId: claims.measurementId, result };
      if (!cache.has(cacheKey) && cache.size >= 512) cache.delete(cache.keys().next().value!);
      cache.set(cacheKey, entry);
      setTimeout(() => {
        if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
      }, claims.expiresAt - Date.now());
    },
  };
}

export type ContentSnapshots = NonNullable<ReturnType<typeof createContentSnapshots>>;
