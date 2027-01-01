import { describe, expect, test } from "bun:test";
import {
  VERDICT_HIGH_PHOTOS,
  VERDICT_LOW_PHOTOS,
  VERDICT_MID_PHOTOS,
  VERDICT_PHOTO_ENTRIES,
  verdictPhotoFor,
  verdictPhotoTier,
} from "../client/src/assets/verdictLowPhotos";

describe("팩폭 사진 9개 분류 (저/중/고 × 남자용/여자용/공통)", () => {
  test("저16·중4·고11 총 31장 원본이 data URI로 들어 있다", () => {
    expect(VERDICT_LOW_PHOTOS).toHaveLength(16);
    expect(VERDICT_MID_PHOTOS).toHaveLength(4);
    expect(VERDICT_HIGH_PHOTOS).toHaveLength(11);
    expect(VERDICT_PHOTO_ENTRIES).toHaveLength(31);
    const all = VERDICT_PHOTO_ENTRIES.map((e) => e.src);
    for (const photo of all) expect(photo.startsWith("data:image/")).toBe(true);
    expect(new Set(all).size).toBe(31);
    expect(new Set(VERDICT_PHOTO_ENTRIES.map((e) => e.id)).size).toBe(31);
  });

  test("9개 분류 개수: 저(남0·여1·공15) 중(남1·여0·공3) 고(남3·여3·공5)", () => {
    const count = (tier: string, audience: string) =>
      VERDICT_PHOTO_ENTRIES.filter((e) => e.tier === tier && e.audience === audience).length;
    expect([count("low", "male"), count("low", "female"), count("low", "common")]).toEqual([0, 1, 15]);
    expect([count("mid", "male"), count("mid", "female"), count("mid", "common")]).toEqual([1, 0, 3]);
    expect([count("high", "male"), count("high", "female"), count("high", "common")]).toEqual([3, 3, 5]);
  });

  test("점수대 경계: 49 저, 50·64·65·84 중, 85 고", () => {
    expect(verdictPhotoTier(0)).toBe("low");
    expect(verdictPhotoTier(49)).toBe("low");
    for (let score = 50; score <= 69; score++) expect(verdictPhotoTier(score)).toBe("mid");
    expect(verdictPhotoTier(65)).toBe("mid");
    expect(verdictPhotoTier(84)).toBe("mid");
    expect(verdictPhotoTier(85)).toBe("high");
    expect(verdictPhotoTier(100)).toBe("high");
  });

  const context = { reliableCapture: true, showLowMeme: true, hasObservation: true };
  test("성별 풀: 남=남자용+공통, 여·미설정=공통만 (OD-01)", () => {
    const srcs = (tier: string, audiences: string[]) =>
      new Set(VERDICT_PHOTO_ENTRIES.filter((e) => e.tier === tier && audiences.includes(e.audience)).map((e) => e.src));
    for (const [score, tier] of [[40, "low"], [75, "mid"], [95, "high"]] as const) {
      for (let i = 0; i < 60; i++) {
        expect(verdictPhotoFor(score, "m-" + i, "male", context)).not.toBe(VERDICT_PHOTO_ENTRIES.find(e => e.id === "H4")?.src);
        expect(srcs(tier, ["male", "common"]).has(verdictPhotoFor(score, `m-${i}`, "male", context) as string)).toBe(true);
        expect(srcs(tier, ["common"]).has(verdictPhotoFor(score, `m-${i}`, "female", context) as string)).toBe(true);
        expect(srcs(tier, ["common"]).has(verdictPhotoFor(score, `m-${i}`, null, context) as string)).toBe(true);
      }
    }
  });

  test("저품질 차단, 관찰이 없으면 일반 반응만 허용", () => {
    for (const score of [0, 39, 40, 49, 50, 55, 64, 69, 85]) {
      for (const gender of ["male", "female", null] as const) {
        expect(verdictPhotoFor(score, "m", gender)).toBeNull();
        expect(verdictPhotoFor(score, "m", gender, { ...context, reliableCapture: false })).toBeNull();
        const general = verdictPhotoFor(score, "m", gender, { ...context, hasObservation: false, showLowMeme: false });
        if (score < 50) expect(general).toBeNull();
        else expect(score < 85 ? [VERDICT_MID_PHOTOS[1], VERDICT_MID_PHOTOS[3]]
          : [VERDICT_HIGH_PHOTOS[2], VERDICT_HIGH_PHOTOS[7]]).toContain(general!);
        const photo = verdictPhotoFor(score, "m", gender, { ...context, showLowMeme: false });
        if (score < 50) expect(photo).toBeNull();
        else expect(photo).toBe(verdictPhotoFor(score, "m", gender, context));
      }
      if (score >= 50 && score <= 69) expect(VERDICT_MID_PHOTOS).toContain(verdictPhotoFor(score, "m", null, context)!);
    }
  });

  test("같은 측정·같은 성별이면 고정되고, measurementId가 다르면 분산된다", () => {
    for (const score of [40, 75, 95]) {
      const a = verdictPhotoFor(score, "m-1", "male", context);
      expect(a).not.toBeNull();
      expect(verdictPhotoFor(score, "m-1", "male", context)).toBe(a);
    }
    const low = new Set(Array.from({ length: 50 }, (_, i) => verdictPhotoFor(40, "m-" + i, "female", context)));
    expect(VERDICT_PHOTO_ENTRIES.filter(e => low.has(e.src)).map(e => e.id)).toEqual(["L1", "L3", "L4", "L6", "L8"]);
    expect(new Set(Array.from({ length: 50 }, (_, i) => verdictPhotoFor(95, `m-${i}`, "male", context))).size).toBeGreaterThan(3);
  });
});
