import { z } from "zod";
import { inPreferredZone, type CaptureConditions } from "./capture";

// 눈썹선은 좌우 눈썹 중앙의 평균. 이마 위쪽 랜드마크는 헤어라인 실측값이 아니다.
export const faceSpansSchema = z.object({
  upper: z.number().positive().lt(1),
  middle: z.number().positive().lt(1),
  lower: z.number().positive().lt(1),
}).strict().refine(s => Math.abs(s.upper + s.middle + s.lower - 1) < 0.0001);
export type FaceSpans = z.infer<typeof faceSpansSchema>;

export function canCompareSpans(c?: CaptureConditions) {
  return !!c && !c.clipped && inPreferredZone(c) && (c.landmarkStability ?? 0) >= 0.8 &&
    (c.clipRatio ?? 1) === 0 && c.occlusion < 0.2 && c.mouthOpen < 0.15;
}

export function measureSpans(y: (index: number) => number, conditions: CaptureConditions) {
  if (!canCompareSpans(conditions)) return;
  const top = y(10);
  const left = y(105);
  const right = y(334);
  const brow = (left + right) / 2;
  const base = y(2);
  const chin = y(152);
  const length = chin - top;
  if (!(top < Math.min(left, right) && Math.max(left, right) < base && base < chin)) return;
  const result = faceSpansSchema.safeParse({
    upper: (brow - top) / length, middle: (base - brow) / length, lower: (chin - base) / length,
  });
  return result.success ? result.data : undefined;
}

// 작은 차이는 촬영 오차와 구별하기 어려워 순위를 매기지 않는다.
export function longerMiddle(s?: FaceSpans) {
  return !!s && faceSpansSchema.safeParse(s).success && s.middle - Math.max(s.upper, s.lower) >= 0.05;
}

export function compareSpans(value?: FaceSpans) {
  const result = faceSpansSchema.safeParse(value);
  if (!result.success) return;
  const { upper, middle, lower } = result.data;
  const max = Math.max(upper, middle, lower);
  const min = Math.min(upper, middle, lower);
  if (max - min < 0.05) return { kind: "similar", text: "상·중·하안부 길이가 비슷해 보여." };
  if (longerMiddle(result.data)) return { kind: "middle", text: "중안부(눈썹~코 밑)가 상안부와 하안부보다 길어 보여." };
  if (max === middle) return;
  const labels = ["상안부", "중안부", "하안부"];
  const spans = [upper, middle, lower];
  const longest = labels[spans.indexOf(max)];
  const shortest = labels[spans.indexOf(min)];
  return { kind: "other", text: `${longest}가 ${shortest}보다 길어 보여.` };
}

export function spanObservation(value?: FaceSpans) {
  return compareSpans(value)?.text;
}
