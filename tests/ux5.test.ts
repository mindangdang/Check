// UX 5가지 요구사항 검증: 점수 문구·성별 필수·사진 완화·초록 가이드·단순화.
// 합성 조건 grid 기준이며 실사진 성공률이 아니다 (실사진 미검증).
import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  VERDICT_BANDS,
  VERDICT_POOLS,
  verdictBandFor,
  verdictPoolFor,
  verdictTextFor,
} from "../server/src/shared/verdict";
import {
  classifyGuideFrame,
  evaluateCaptureGate,
  type CaptureConditions,
} from "../server/src/shared/capture";
import { parseExifDateKey } from "../client/src/face/imageFile";
mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { Actions } = await import("../server/src/actions");

const appSource = readFileSync(
  join(import.meta.dir, "..", "client", "src", "App.tsx"),
  "utf8",
);
const themeSource = readFileSync(
  join(import.meta.dir, "..", "client", "src", "theme.css"),
  "utf8",
);

describe("점수별 한 문장 평가", () => {
  test("구간 경계가 정확하다", () => {
    for (const [min, max] of [[0, 39], [40, 54], [55, 69], [70, 84], [85, 100]] as const) {
      for (let score = min; score <= max; score++) {
        expect(verdictBandFor(score).key).toBe(min + "-" + max);
      }
    }
    expect(verdictBandFor(84.5).key).toBe("85-100");
    expect(verdictBandFor(-1).key).toBe("0-39");
    expect(verdictBandFor(101).key).toBe("85-100");
  });

  test("구간마다 남/여 각각 15개 이상, 중복·모욕 표현 없음", () => {
    const banned = ["못생", "추남", "추녀", "역겹", "혐오", "돼지", "뚱뚱", "딸깍", "거제 야호", "야르", "밤티"];
    for (const band of VERDICT_BANDS) {
      const pool = VERDICT_POOLS[band.key];
      expect(pool).toBeDefined();
      for (const gender of ["male", "female"] as const) {
        const texts = verdictPoolFor(band.min, gender);
        expect(texts.length).toBeGreaterThanOrEqual(15);
        expect(new Set(texts).size).toBe(texts.length);
        for (const t of texts) {
          for (const b of banned) expect(t).not.toContain(b);
        }
      }
      // OD-01 승인 전에는 여성 문구와 기존 남성 문구를 분리한다.
      expect(pool?.male.length).toBeGreaterThan(0);
      expect(pool?.female).toEqual([]);
      expect(verdictPoolFor(band.min, "female")).toEqual(verdictPoolFor(band.min, null));
      const input = { score: band.min, measurementId: "m-1" };
      expect(verdictTextFor({ ...input, gender: "female" })).toBe(verdictTextFor({ ...input, gender: null }));
      expect(pool?.common.length).toBeGreaterThan(0);
    }
  });

  test("교정 3회차의 주접과 데드팬, 근거 없는 부위 평가 차단", () => {
    // F01: 남성 전용 문구는 남성 풀에만 있고 여성·미설정 공통 풀에 없다.
    for (const phrase of ["요이~ 친구 오늘 와꾸 개씹상타치", "넌 셀카 그만 찍어라.. 앨범 터지겠노", "앞카메라 오늘 계탔노"]) {
      expect(verdictPoolFor(98, "male")).toContain(phrase);
      expect(verdictPoolFor(98, "female")).not.toContain(phrase);
      expect(verdictPoolFor(98, null)).not.toContain(phrase);
    }
    for (const phrase of ["오늘 셀카 쌉가능", "프사 건졌노"]) {
      expect(verdictPoolFor(75, "male")).toContain(phrase);
      expect(verdictPoolFor(75, "female")).not.toContain(phrase);
      expect(verdictPoolFor(75, null)).not.toContain(phrase);
    }
    expect(verdictPoolFor(88, "male")).toContain("오늘 좀 느좋인데?");
    expect(verdictPoolFor(55, "female")).toContain("응. 나가도 됨.");
    expect(verdictPoolFor(40, "male")).toContain("너 거울 진짜 좋아한다");
    expect(verdictPoolFor(30, "male")).toContain("한 장 더. 빨리.");
    expect(verdictPoolFor(30, "male")).toContain("사진 다시 찍어봐 젭알");
    for (const gender of ["female", null, undefined] as const) {
      for (const band of VERDICT_BANDS) {
        expect(verdictPoolFor(band.min, gender).join(" ")).not.toMatch(/형 |헴|남친|잘생겼|젭알|개씹|와꾸|계탔노|쌉가능|건졌노|터지겠노/);
      }
    }
    for (const band of VERDICT_BANDS) {
      for (const phrase of verdictPoolFor(band.min, "male")) {
        expect(phrase).not.toMatch(/앞머리|립|입술|피부|안경|조명|시술|외출 포기|나가지 마/);
      }
    }
    for (const score of [0, 55, 100]) {
      expect(verdictTextFor({ score, gender: null, reliableCapture: false })).not.toMatch(/상타치|존잘|쌉구림|에바/);
    }
  });

  test("measurementId+구간 고정: 재조회·공유 동일, 구간 변경 시만 갱신 가능", () => {
    const input = { score: 88, gender: "male" as const, measurementId: "m-1" };
    const a = verdictTextFor(input);
    expect(verdictTextFor(input)).toBe(a);
    expect(verdictTextFor({ ...input, score: 90 })).toBe(a); // 같은 구간
    const otherBand = verdictTextFor({ ...input, score: 70 });
    expect(verdictPoolFor(70, "male")).toContain(otherBand);
    expect(otherBand).not.toBe(a);
  });

  test("직전 문구 반복 방지 + 다양성", () => {
    const first = verdictTextFor({
      score: 88,
      gender: "female",
      measurementId: "m-2",
    });
    const next = verdictTextFor({
      score: 88,
      gender: "female",
      measurementId: "m-2",
      previousText: first,
    });
    expect(next).not.toBe(first);
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      seen.add(
        verdictTextFor({
          score: 88,
          gender: "female",
          measurementId: `m-${i}`,
        }),
      );
    }
    expect(seen.size).toBeGreaterThanOrEqual(12);
  });

  test("결과·공유·복사가 같은 verdictOf를 쓴다 (소스 계약)", () => {
    // 히어로는 팩폭 사진 슬롯 (Owner 지시 2026-12-27), 문구는 공유·복사에 유지
    expect(appSource).toContain("hr-verdict-photo");
    expect(appSource).not.toContain("hr-verdict-big");
    // 공유 카드는 shareCard.ts로 만들되 verdict는 같은 verdictOf를 쓴다
    expect(appSource).toContain("verdict: verdictOf(display)");
    expect(appSource).toContain("shareShareCard(input");
    expect(appSource).not.toContain("verdictFor(display.score");
  });
});

describe("성별 필수", () => {
  test("UI에 기타/미설정/건너뛰기 온보딩이 없다", () => {
    expect(appSource).not.toContain("직접 고를래요");
    expect(appSource).not.toContain("밝히지 않을래요");
    expect(appSource).not.toContain("onboardingSection");
    expect(appSource).toContain("성별을 알려주세요");
    expect(appSource).toContain("requireGender");
  });

  test("서버 저장은 남성/여성만 허용한다", () => {
    const base = {
      preferredVibes: [],
      preferredCategories: [],
      excludedCategories: [],
      makeupPreference: "unspecified",
    };
    const ok = (genderPreference: string) =>
      Actions.saveProfile.request.safeParse({
        profile: { ...base, genderPreference },
      }).success;
    expect(ok("male")).toBe(true);
    expect(ok("female")).toBe(true);
    expect(ok("custom")).toBe(false);
    expect(ok("unspecified")).toBe(false);
  });
});

const base: CaptureConditions = {
  faceCount: 1,
  rollDeg: 0,
  yawDeg: 0,
  pitchDeg: 0,
  faceWidthRatio: 0.58,
  faceWidthPx: 420,
  clipped: false,
  meanFaceL: 58,
  overFrac: 0.02,
  shadowDiff: 4,
  blurRatio: 0.04,
  occlusion: 0.15,
  earMean: 0.3,
  mouthOpen: 0.1,
  hasColorRoi: true,
};
const photo = (over: Partial<CaptureConditions>): CaptureConditions => ({
  ...base,
  inputSource: "photo",
  landmarkStability: 0.9,
  clipRatio: 0,
  ...over,
});

describe("사진 가져오기 완화 게이트", () => {
  test("카메라에서는 막히는 조건도 사진에서는 분석한다", () => {
    const cases: Partial<CaptureConditions>[] = [
      { rollDeg: 40 }, // 기울어짐
      { yawDeg: 32 }, // 측면
      { pitchDeg: -28 },
      { faceWidthRatio: 0.12, faceWidthPx: 110 }, // 작은 얼굴 (그룹 사진)
      { faceWidthRatio: 0.95 }, // 큰 얼굴 클로즈업
      { mouthOpen: 0.9 }, // 표정
      { earMean: 0.05 }, // 실눈/웃음
      { meanFaceL: 13 }, // 어두운 조명
      { occlusion: 0.8, hasColorRoi: false }, // 앞머리·안경 가림
      { clipped: true, clipRatio: 0.2 }, // 일부 잘림
      { blurRatio: 0.004 }, // 약한 흐림
    ];
    for (const over of cases) {
      expect(evaluateCaptureGate({ ...base, ...over }).captureAllowed).toBe(
        false,
      );
      expect(evaluateCaptureGate(photo(over)).captureAllowed).toBe(true);
    }
  });

  test("hard gate만 차단: 검출 실패·저해상도·심각 가림/측면/흐림/노출", () => {
    const blocked: Partial<CaptureConditions>[] = [
      { faceCount: 0 },
      { faceWidthRatio: 0.03, faceWidthPx: 30 },
      { occlusion: 0.92 },
      { yawDeg: 50 },
      { blurRatio: 0.001 },
      { meanFaceL: 5 },
      { overFrac: 0.8 },
      { clipped: true, clipRatio: 0.6 },
      { earMean: 0.01 },
    ];
    for (const over of blocked) {
      expect(evaluateCaptureGate(photo(over)).captureAllowed).toBe(false);
    }
  });

  test("landmark 안정성이 낮으면 자세 상한이 좁아진다", () => {
    expect(
      evaluateCaptureGate(photo({ yawDeg: 33, landmarkStability: 0.95 }))
        .captureAllowed,
    ).toBe(true);
    expect(
      evaluateCaptureGate(photo({ yawDeg: 33, landmarkStability: 0.1 }))
        .captureAllowed,
    ).toBe(false);
  });

  test("합성 grid 성공률: 구 카메라 게이트 vs 사진 게이트", () => {
    // 구 게이트(전): roll/yaw/pitch ±20, 비율 0.35~0.8, px≥120,
    // L 16~95, over≤0.45, blur≥0.006, occ≤0.75, ear≥0.07, mouth≤0.85
    const oldAllowed = (c: CaptureConditions) =>
      Math.abs(c.rollDeg) <= 20 &&
      Math.abs(c.yawDeg) <= 20 &&
      Math.abs(c.pitchDeg) <= 20 &&
      c.faceWidthRatio >= 0.35 &&
      c.faceWidthRatio <= 0.8 &&
      c.faceWidthPx >= 120 &&
      !c.clipped &&
      c.meanFaceL >= 16 &&
      c.meanFaceL <= 95 &&
      c.overFrac <= 0.45 &&
      c.blurRatio >= 0.006 &&
      c.occlusion <= 0.75 &&
      c.earMean >= 0.07 &&
      c.mouthOpen <= 0.85;
    let total = 0;
    let oldPass = 0;
    let newPass = 0;
    for (const rollDeg of [0, 15, 30, 42])
      for (const yawDeg of [0, 15, 28, 38])
        for (const faceWidthRatio of [0.05, 0.12, 0.5, 0.9])
          for (const mouthOpen of [0.1, 0.5, 0.9])
            for (const meanFaceL of [8, 14, 58, 96]) {
              const c = photo({
                rollDeg,
                yawDeg,
                faceWidthRatio,
                faceWidthPx: Math.round(faceWidthRatio * 900),
                mouthOpen,
                meanFaceL,
              });
              total++;
              if (oldAllowed(c)) oldPass++;
              if (evaluateCaptureGate(c).captureAllowed) newPass++;
            }
    // 기록용 수치 (합성 grid, 실사진 아님)
    console.log(
      `photo gate grid: old ${oldPass}/${total} (${((oldPass / total) * 100).toFixed(1)}%) -> new ${newPass}/${total} (${((newPass / total) * 100).toFixed(1)}%)`,
    );
    expect(newPass).toBeGreaterThan(oldPass * 3);
    expect(newPass / total).toBeGreaterThan(0.4);
  });

  test("날짜 불명 사진 자동 저장 금지 + 다중 얼굴 선택 계약 (소스)", () => {
    expect(appSource).toContain("awaitingSaveConfirm");
    expect(appSource).toContain("누구를 분석할까요?");
    expect(appSource).toContain("selectedLandmarks");
  });
});

describe("EXIF 촬영일", () => {
  test("JPEG EXIF DateTimeOriginal 파싱", () => {
    // 최소 JPEG: SOI + APP1(Exif) + TIFF LE, IFD0에 ExifIFD 포인터,
    // ExifIFD에 DateTimeOriginal
    const bytes = new Uint8Array(200);
    const dv = new DataView(bytes.buffer);
    bytes.set([0xff, 0xd8, 0xff, 0xe1], 0);
    dv.setUint16(4, 190); // APP1 length (포함)
    bytes.set([0x45, 0x78, 0x69, 0x66, 0, 0], 6); // Exif\0\0
    const tiff = 12;
    bytes.set([0x49, 0x49], tiff); // II
    dv.setUint16(tiff + 2, 42, true);
    dv.setUint32(tiff + 4, 8, true); // IFD0 offset
    const ifd0 = tiff + 8;
    dv.setUint16(ifd0, 1, true);
    dv.setUint16(ifd0 + 2, 0x8769, true);
    dv.setUint16(ifd0 + 4, 4, true);
    dv.setUint32(ifd0 + 6, 1, true);
    dv.setUint32(ifd0 + 10, 26, true); // ExifIFD offset (tiff 기준)
    const exif = tiff + 26;
    dv.setUint16(exif, 1, true);
    dv.setUint16(exif + 2, 0x9003, true);
    dv.setUint16(exif + 4, 2, true); // ASCII
    dv.setUint32(exif + 6, 20, true);
    dv.setUint32(exif + 10, 44, true); // 문자열 offset
    const text = "2026:12:25 10:30:00\0";
    for (let i = 0; i < text.length; i++) {
      bytes[tiff + 44 + i] = text.charCodeAt(i);
    }
    expect(parseExifDateKey(bytes)).toBe("2026-12-25");
    expect(parseExifDateKey(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe("초록 가이드", () => {
  test("ready 문구·버튼 조건 일치", () => {
    const ready = classifyGuideFrame(base);
    expect(ready.state).toBe("ready");
    expect(ready.message).toBe("좋아요! 지금 찍어도 돼요");
    expect(ready.captureAllowed).toBe(true);
    const searching = classifyGuideFrame(null);
    expect(searching.captureAllowed).toBe(false);
  });

  test("탐색 점선·ready 초록 CSS 계약", () => {
    expect(themeSource).toContain(".face-guide.guide-ready");
    expect(themeSource).toContain("#22c55e");
    expect(themeSource).toContain("border-style: dashed");
    expect(appSource).toContain('guide.state === "ready" ? " guide-ready"');
  });
});

describe("단순화 계약 (소스)", () => {
  test("홈에 상황 칩·장기 기록·온보딩이 없고 MY 고급으로 이동", () => {
    expect(appSource).toContain("추가 설정 (선택) — 오늘 상황");
    expect(appSource).toContain("advanced-fold");
    expect(appSource).not.toContain("장기 기록으로 보는 나");
    expect(appSource).not.toContain("10초 취향 설정");
  });
});
