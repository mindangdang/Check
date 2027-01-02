import { describe, expect, test } from "bun:test";
import {
  VERDICT_HIGH_PHOTOS,
  VERDICT_LOW_PHOTOS,
  VERDICT_MID_PHOTOS,
  VERDICT_PHOTO_ENTRIES,
  verdictPhotoFor,
  verdictPhotoTier,
} from "../client/src/assets/verdictLowPhotos";
import { verdictPhotoPremisesFor, verdictPoolFor } from "../server/src/shared/verdict";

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

  const context = {
    reliableCapture: true, showLowMeme: true,
    premises: ["positiveAppearance", "negativeAppearance"] as const,
  };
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
        const general = verdictPhotoFor(score, "m", gender, { ...context, premises: [], showLowMeme: false });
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

  test("전제 분류: 일반 반응 9 · 긍정 전제 10 · 부정 전제 12", () => {
    const count = (premise: string) =>
      VERDICT_PHOTO_ENTRIES.filter((e) => e.premise === premise).length;
    expect([count("general"), count("positiveAppearance"), count("negativeAppearance")])
      .toEqual([9, 10, 12]);
  });

  test("무관한 방향 관찰은 반대 방향 전제 이미지를 열지 않는다", () => {
    const idsFor = (score: number, premises: readonly ("positiveAppearance" | "negativeAppearance")[]) =>
      new Set(Array.from({ length: 80 }, (_, i) =>
        verdictPhotoFor(score, "m-" + i, "male", { ...context, premises }))
        .map((src) => VERDICT_PHOTO_ENTRIES.find((e) => e.src === src)?.id));
    expect([...idsFor(75, ["negativeAppearance"])].sort()).toEqual(["M1", "M2", "M4"]);
    expect([...idsFor(75, ["positiveAppearance"])].sort()).toEqual(["M2", "M3", "M4"]);
    expect([...idsFor(75, [])].sort()).toEqual(["M2", "M4"]);
    // 고득점에서도 부정 관찰만으로는 긍정 전제 이미지가 열리지 않는다.
    expect([...idsFor(95, ["negativeAppearance"])].sort()).toEqual(["H3", "H8"]);
    expect(idsFor(95, ["positiveAppearance"]).size).toBeGreaterThan(2);
    // 저점은 부정 전제가 있어도 일반 반응만 허용한다.
    expect([...idsFor(40, ["negativeAppearance"])].sort())
      .toEqual(["L1", "L3", "L4", "L6", "L8"]);
  });

  test("이미지 전제와 문구 조건은 각각 검증한다", () => {
    const analysis = (facts: unknown[], cameraVerdict = "no_major_issue") => ({
      status: "partial",
      cameraAnalysis: { verdict: cameraVerdict, observations: [] },
      facts,
    }) as unknown as Parameters<typeof verdictPhotoPremisesFor>[0];
    const high = (id: string) => ({ id, confidence: "high" });
    // 앞머리 관찰은 문구와 부정 전제는 열지만 긍정 전제는 열지 않는다.
    expect(verdictPoolFor(76, "male", analysis([high("bangs")]))).not.toEqual([]);
    expect(verdictPhotoPremisesFor(analysis([high("bangs")]))).toEqual(["negativeAppearance"]);
    // 조명(촬영) 관찰은 문구 근거여도 외모 전제 근거가 아니다.
    const glare = analysis([high("glare")], "camera_likely");
    expect(verdictPoolFor(60, "male", glare)).not.toEqual([]);
    expect(verdictPhotoPremisesFor(glare)).toEqual([]);
    // 결측·저신뢰·상충·긍정/부정 동시 존재는 전제 충족이 아니다.
    expect(verdictPhotoPremisesFor(null)).toEqual([]);
    expect(verdictPhotoPremisesFor(analysis([{ id: "neat", confidence: "medium" }]))).toEqual([]);
    expect(verdictPhotoPremisesFor(analysis([high("neat"), high("flat")]))).toEqual([]);
    expect(verdictPhotoPremisesFor(analysis([high("cover"), high("alignedFrame")]))).toEqual([]);
    expect(verdictPoolFor(76, "male", analysis([high("cover"), high("alignedFrame")]))).toEqual([]);
    expect(verdictPhotoPremisesFor(analysis([high("neat"), high("bangs")]))).toEqual([]);
    expect(verdictPhotoPremisesFor(analysis([high("neat")]))).toEqual(["positiveAppearance"]);
    // 제외 카테고리 관찰은 전제를 열지 않는다.
    const profile = {
      genderPreference: "unspecified", preferredVibes: [], preferredCategories: [],
      excludedCategories: ["fashion"], makeupPreference: "none",
      availableTimeSeconds: null, onboardingDone: false, categoryFeedback: {},
    } as unknown as Parameters<typeof verdictPhotoPremisesFor>[1];
    expect(verdictPhotoPremisesFor(analysis([high("wide")]), profile)).toEqual([]);
  });
});
