import { describe, expect, test } from "bun:test";
import { VERDICT_LOW_PHOTOS, verdictLowPhotoFor } from "../client/src/assets/verdictLowPhotos";

describe("저득점 팩폭 사진", () => {
  test("원본 10장이 data URI로 들어 있다", () => {
    expect(VERDICT_LOW_PHOTOS).toHaveLength(10);
    for (const photo of VERDICT_LOW_PHOTOS) {
      expect(photo.startsWith("data:image/jpeg;base64,/9j/")).toBe(true);
    }
    expect(new Set(VERDICT_LOW_PHOTOS).size).toBe(10);
  });
  test("50-64와 0-49에서만 선택되고 measurementId로 고정된다", () => {
    for (const score of [0, 49, 50, 64]) {
      const a = verdictLowPhotoFor(score, "m-1");
      expect(a).not.toBeNull();
      expect(verdictLowPhotoFor(score, "m-1")).toBe(a);
    }
    for (const score of [65, 74, 85, 100]) {
      expect(verdictLowPhotoFor(score, "m-1")).toBeNull();
    }
  });
  test("measurementId가 다르면 사진이 분산된다", () => {
    const picks = new Set(Array.from({ length: 50 }, (_, i) => verdictLowPhotoFor(40, `m-${i}`)));
    expect(picks.size).toBeGreaterThan(5);
  });
});
