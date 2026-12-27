// 구간별 팩폭 사진 풀과 선택 로직. 사진 원본은 스냅샷 push가 바이너리를
// 지원하지 않아 data URI로 인라인하고, 요청 크기 제한 때문에 모듈을 나눴다.
import { VERDICT_LOW_PHOTOS_A } from "./verdictPhotosLowA";
import { VERDICT_LOW_PHOTOS_B } from "./verdictPhotosLowB";
import { VERDICT_HIGH_PHOTOS } from "./verdictPhotosHigh";

export { VERDICT_HIGH_PHOTOS };
export const VERDICT_LOW_PHOTOS: string[] = [...VERDICT_LOW_PHOTOS_A, ...VERDICT_LOW_PHOTOS_B];

/** 구간별 팩폭 사진 선택: 저득점(0-49, 50-64)은 저득점 풀,
 * 고득점(85-92, 93-96, 97-100)은 고득점 풀에서 measurementId+구간
 * 해시로 결정론적으로 한 장 고른다. 중간 구간(65-84)은 null. */
export function verdictPhotoFor(score: number, measurementId?: string | null): string | null {
  const s = Math.max(0, Math.min(100, Math.round(score)));
  const band = s <= 49 ? "0-49" : s <= 64 ? "50-64" : s <= 84 ? null : s <= 92 ? "85-92" : s <= 96 ? "93-96" : "97-100";
  if (!band) return null;
  const pool = s <= 64 ? VERDICT_LOW_PHOTOS : VERDICT_HIGH_PHOTOS;
  const seed = `${measurementId ?? "legacy"}|${band}|verdict-photo`;
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return pool[(h >>> 0) % pool.length] as string;
}
