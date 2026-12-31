import { z } from "zod";

export const peerBands = {
  "18-19": "18~19세",
  "20-24": "20~24세",
  "25-29": "25~29세",
  "30-34": "30~34세",
  "35-39": "35~39세",
  "40+": "40세 이상",
} as const;

export const peerBand = z.enum(["18-19", "20-24", "25-29", "30-34", "35-39", "40+"]);
export const peerChoice = z.union([
  z.object({ band: peerBand, consent: z.literal(true) }).strict(),
  z.object({ band: z.null(), consent: z.literal(false) }).strict(),
]);
export const peerTarget = z.object({
  measurementId: z.string().min(8).max(80),
  revision: z.number().int().positive(),
}).strict();

const minimumPeers = 200;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const aggregate = z.object({
  lower: count, equal: count, higher: count,
  calculatedAt: z.number().int().positive(),
  score: z.number().int().min(0).max(100),
}).strict();

export const peerResult = z.object({
  band: peerBand.nullable(),
  comparison: z.object({
    count: count.min(minimumPeers),
    topPercent: z.number().int().min(5).max(95),
    calculatedAt: aggregate.shape.calculatedAt,
    score: aggregate.shape.score,
    version: z.literal("peer-30d-v1"),
  }).strict().nullable(),
}).strict();

export function peerComparison(input: unknown) {
  const { lower, equal, higher, calculatedAt, score } = aggregate.parse(input);
  const n = lower + equal + higher;
  if (!Number.isSafeInteger(n) || n < minimumPeers) return null;
  const rounded = Math.round(100 * (higher + equal / 2) / n);
  return {
    count: n, calculatedAt, score, version: "peer-30d-v1" as const,
    topPercent: Math.max(5, Math.min(95, rounded)),
  };
}

export function peerLabel(topPercent: number) {
  if (topPercent === 5) return "또래 Check 참여자 상위 5% 이내";
  if (topPercent === 95) return "또래 Check 참여자 상위 95~100% 구간";
  return `또래 Check 참여자 상위 ${topPercent}%`;
}
