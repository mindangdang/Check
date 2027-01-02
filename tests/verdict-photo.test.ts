import { describe, expect, test } from "bun:test";
import {
  VERDICT_HIGH_PHOTOS,
  VERDICT_LOW_PHOTOS,
  VERDICT_MID_PHOTOS,
  VERDICT_PHOTO_ENTRIES,
  verdictPhotoFor,
  verdictPhotoTier,
} from "../client/src/assets/verdictLowPhotos";
import { verdictPhotoFactIdsFor, verdictPoolFor } from "../server/src/shared/verdict";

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
    eligibleFactIds: ["neat", "lipFlakes", "bangs", "wide", "cover", "browLoose"] as const,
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
        const general = verdictPhotoFor(score, "m", gender, { ...context, eligibleFactIds: [], showLowMeme: false });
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
    expect(new Set(Array.from({ length: 50 }, (_, i) => verdictPhotoFor(95, `m-${i}`, "male", context))).size).toBe(2);
  });

  test("전제 분류: 일반 반응 9 · 긍정 전제 10 · 부정 전제 12", () => {
    const count = (premise: string) =>
      VERDICT_PHOTO_ENTRIES.filter((e) => e.premise === premise).length;
    expect([count("general"), count("positiveAppearance"), count("negativeAppearance")])
      .toEqual([9, 10, 12]);
  });

  test("방향 관찰만으로는 특징 전제 이미지가 열리지 않는다 (개별 관찰 매핑 필요)", () => {
    const idsFor = (score: number, eligibleFactIds: readonly string[], gender: "male" | "female" | null = "male") =>
      new Set(Array.from({ length: 80 }, (_, i) =>
        verdictPhotoFor(score, "m-" + i, gender, { ...context, eligibleFactIds }))
        .map((src) => VERDICT_PHOTO_ENTRIES.find((e) => e.src === src)?.id));
    // 55점 + neat high: M3(잘생긴 남자 전제)는 후보가 아니다.
    expect([...idsFor(55, ["neat"])].sort()).toEqual(["M2", "M4"]);
    // lipFlakes 등 부정 관찰도 M1을 열지 않는다.
    expect([...idsFor(75, ["lipFlakes"])].sort()).toEqual(["M2", "M4"]);
    expect([...idsFor(75, ["browLoose", "bangs", "wide", "cover"])].sort()).toEqual(["M2", "M4"]);
    // 고득점 neat도 긍정 전제 이미지를 열지 않는다. 일반 반응만 남는다.
    expect([...idsFor(95, ["neat"])].sort()).toEqual(["H3", "H8"]);
    // 여성 고득점에서도 pending_owner인 H10/H11은 열리지 않는다.
    expect([...idsFor(95, ["neat"], "female")].sort()).toEqual(["H3", "H8"]);
    // 저점은 일반 반응만 허용한다.
    expect([...idsFor(40, ["lipFlakes"])].sort())
      .toEqual(["L1", "L3", "L4", "L6", "L8"]);
    // registry 계약: 모든 항목에 구간·전제·노출·provenance가 있고
    // excluded/pending_owner는 어떤 입력으로도 선택되지 않는다.
    for (const e of VERDICT_PHOTO_ENTRIES) {
      expect(e.scoreBand.min).toBeLessThanOrEqual(e.scoreBand.max);
      expect(e.provenance).toBe("owner-2026-12-27");
      if (e.premise !== "general") expect(e.premiseFactIds).toEqual([]);
    }
    expect(VERDICT_PHOTO_ENTRIES.find(e => e.id === "H4")?.exposure).toBe("excluded");
    for (const id of ["L14", "H7", "H10", "H11"])
      expect(VERDICT_PHOTO_ENTRIES.find(e => e.id === id)?.exposure).toBe("pending_owner");
  });

  test("이미지 전제와 문구 조건은 각각 검증한다", () => {
    const analysis = (facts: unknown[], cameraVerdict = "no_major_issue") => ({
      status: "partial",
      cameraAnalysis: { verdict: cameraVerdict, observations: [] },
      facts,
    }) as unknown as Parameters<typeof verdictPhotoFactIdsFor>[0];
    const high = (id: string) => ({ id, confidence: "high" });
    // 앞머리 관찰은 문구 조건과 이미지 전제 ID를 각각 검증한다.
    expect(verdictPoolFor(76, "male", analysis([high("bangs")]))).not.toEqual([]);
    expect(verdictPhotoFactIdsFor(analysis([high("bangs")]))).toEqual(["bangs"]);
    // 조명(촬영) 관찰은 문구 근거여도 외모 전제 근거가 아니다.
    const glare = analysis([high("glare")], "camera_likely");
    expect(verdictPoolFor(60, "male", glare)).not.toEqual([]);
    expect(verdictPhotoFactIdsFor(glare)).toEqual([]);
    // 결측·저신뢰·상충·긍정/부정 동시 존재는 전제 충족이 아니다.
    expect(verdictPhotoFactIdsFor(null)).toEqual([]);
    expect(verdictPhotoFactIdsFor(analysis([{ id: "neat", confidence: "medium" }]))).toEqual([]);
    expect(verdictPhotoFactIdsFor(analysis([high("neat"), high("flat")]))).toEqual([]);
    expect(verdictPhotoFactIdsFor(analysis([high("cover"), high("alignedFrame")]))).toEqual([]);
    expect(verdictPoolFor(76, "male", analysis([high("cover"), high("alignedFrame")]))).toEqual([]);
    // 방향으로 접지 않는다. 개별 ID를 그대로 넘기고 이미지별 매칭이 판단한다.
    expect(verdictPhotoFactIdsFor(analysis([high("neat"), high("bangs")]))).toEqual(["neat", "bangs"]);
    expect(verdictPhotoFactIdsFor(analysis([high("neat")]))).toEqual(["neat"]);
    // 제외 카테고리 관찰은 전제를 열지 않는다.
    const profile = {
      genderPreference: "unspecified", preferredVibes: [], preferredCategories: [],
      excludedCategories: ["fashion"], makeupPreference: "none",
      availableTimeSeconds: null, onboardingDone: false, categoryFeedback: {},
    } as unknown as Parameters<typeof verdictPhotoFactIdsFor>[1];
    expect(verdictPhotoFactIdsFor(analysis([high("wide")]), profile)).toEqual([]);
  });
});
