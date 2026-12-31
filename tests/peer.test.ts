import { describe, expect, test } from "bun:test";
import { peerBand, peerChoice, peerComparison, peerLabel, peerTarget } from "../server/src/shared/peer";
import { normalizeShareCardInput } from "../server/src/shared/production";
import { CONTENT_PROMPT_VERSION, scoreContent } from "../server/src/shared/viral";
import { representativeScore, scoringIdentity } from "../server/src/shared/vlmEngine";

const totals = { lower: 0, equal: 0, higher: 0, calculatedAt: 1700000000000, score: 86 };

describe("또래 사진 점수 비교", () => {
  test("성인 구간, 명시적 동의·철회, 본인 기록의 측정 ID와 revision만 허용", () => {
    expect(peerBand.safeParse("17").success).toBe(false);
    expect(peerChoice.safeParse({ band: "20-24", consent: false }).success).toBe(false);
    expect(peerChoice.safeParse({ band: "20-24", consent: true }).success).toBe(true);
    expect(peerChoice.safeParse({ band: null, consent: false }).success).toBe(true);
    expect(peerTarget.safeParse({ measurementId: "example-1", revision: 1, score: 99 }).success).toBe(false);
    expect(peerTarget.safeParse({ measurementId: "example-1", revision: 1, band: "25-29" }).success).toBe(false);
  });

  test("빈 집단, 199명, 200명, 동점, 반올림 및 양쪽 끝 구간", () => {
    expect(peerComparison(totals)).toBeNull();
    expect(peerComparison({ ...totals, higher: 199 })).toBeNull();
    expect(peerComparison({ ...totals, lower: 175, equal: 4, higher: 21 })).toEqual({
      count: 200, score: 86, calculatedAt: totals.calculatedAt, topPercent: 12, version: "peer-30d-v1",
    });
    expect(peerComparison({ ...totals, equal: 200 })?.topPercent).toBe(50);
    expect(peerComparison({ ...totals, lower: 200, score: 100 })?.topPercent).toBe(5);
    expect(peerComparison({ ...totals, higher: 200, score: 0 })?.topPercent).toBe(95);
    expect(() => peerComparison({ ...totals, higher: 200, lower: -1 })).toThrow();
    expect(peerLabel(5)).toContain("이내");
    expect(peerLabel(95)).toContain("95~100%");
  });

  test("기록 생성 당시 프롬프트 버전을 저장하고 레거시·타 버전과 구분한다", () => {
    const level = { level: 8, evidence: "근거" };
    const { scoring } = scoreContent(
      { score: 80 } as never,
      { analysis: { status: "assessable" },
        experimental: { categories: { harmony: level, skin: level, styling: level, vibe: level } } } as never,
      "test-model", "config-1");
    expect(scoring.scoringMode).toBe("hybrid");
    expect(scoring.promptVersion).toBe(CONTENT_PROMPT_VERSION);
    const other = representativeScore(80, "config-1",
      { score: 80, model: "test-model", promptVersion: "content-prompt-0.0.0", status: "complete" });
    const legacy = { ...scoring } as Record<string, unknown>;
    delete legacy.promptVersion;
    // 소급 지정 없이, 프롬프트 버전 불명 레거시는 현재 버전 기록과 다른 코호트다.
    expect(scoringIdentity(other)).not.toBe(scoringIdentity(scoring));
    expect(scoringIdentity(legacy as never)).not.toBe(scoringIdentity(scoring));
    expect(representativeScore(80, "config-1").promptVersion).toBeNull();
  });

  test("공유 기본값은 점수만, 선택한 유효 구간만 추가", () => {
    const base = { score: 86, verdict: "오늘", includePhoto: false };
    expect(normalizeShareCardInput(base)?.peerPercent).toBeUndefined();
    expect(normalizeShareCardInput({ ...base, peerPercent: 1 })?.peerPercent).toBeUndefined();
    expect(normalizeShareCardInput({ ...base, peerPercent: 12 })?.peerPercent).toBe(12);
  });
})
