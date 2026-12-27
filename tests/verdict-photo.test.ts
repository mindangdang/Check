import { describe, expect, test } from "bun:test";
import { VERDICT_HIGH_PHOTOS, VERDICT_LOW_PHOTOS, verdictPhotoFor } from "../client/src/assets/verdictLowPhotos";

describe("구간별 팩폭 사진", () => {
  test("저득점 16장·고득점 11장 원본이 data URI로 들어 있다", () => {
    expect(VERDICT_LOW_PHOTOS).toHaveLength(16);
    expect(VERDICT_HIGH_PHOTOS).toHaveLength(11);
    const all = [...VERDICT_LOW_PHOTOS, ...VERDICT_HIGH_PHOTOS];
    for (const photo of all) expect(photo.startsWith("data:image/jpeg;base64,/9j/")).toBe(true);
    expect(new Set(all).size).toBe(27);
  });
  test("저득점·고득점 구간에서만 선택되고 measurementId로 고정된다", () => {
    for (const score of [0, 49, 50, 64, 85, 92, 93, 96, 97, 100]) {
      const a = verdictPhotoFor(score, "m-1");
      expect(a).not.toBeNull();
      expect(verdictPhotoFor(score, "m-1")).toBe(a);
    }
    for (const score of [65, 74, 75, 84]) expect(verdictPhotoFor(score, "m-1")).toBeNull();
    expect(VERDICT_LOW_PHOTOS).toContain(verdictPhotoFor(40, "m-1") as string);
    expect(VERDICT_HIGH_PHOTOS).toContain(verdictPhotoFor(95, "m-1") as string);
  });
  test("measurementId가 다르면 사진이 분산된다", () => {
    expect(new Set(Array.from({ length: 50 }, (_, i) => verdictPhotoFor(40, `m-${i}`))).size).toBeGreaterThan(5);
    expect(new Set(Array.from({ length: 50 }, (_, i) => verdictPhotoFor(95, `m-${i}`))).size).toBeGreaterThan(5);
  });
});
