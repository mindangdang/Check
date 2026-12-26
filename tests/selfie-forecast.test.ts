import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selfieForecast } from "../server/src/shared/selfieForecast";

describe("셀카 예상", () => {
  test("높은 점수 + 좋은 조명/자세 = 프사 각", () => {
    const f = selfieForecast({
      score: 96,
      conditionScore: 88,
      lightingQuality: 0.9,
      poseQuality: 0.9,
      confidence: 0.9,
    });
    expect(f?.grade).toBe("profile");
    expect(f?.headline).toContain("프사 각");
    expect(f?.evidence).toContain("예상");
  });

  test("점수는 괜찮은데 조명 나쁨 = 조명 바꾸면 더 나음 + 조명 팁", () => {
    const f = selfieForecast({
      score: 82,
      lightingQuality: 0.2,
      poseQuality: 0.9,
      confidence: 0.8,
    });
    expect(f?.grade).toBe("lighting");
    expect(f?.tip).toContain("조명");
    expect(f?.evidence).toContain("조명이 고르지 않은 편");
  });

  test("낮은 점수는 프사 각이 되지 않는다 (모순 금지)", () => {
    for (const score of [0, 30, 49, 55, 64]) {
      const f = selfieForecast({
        score,
        lightingQuality: 1,
        poseQuality: 1,
        confidence: 1,
      });
      expect(f?.grade).not.toBe("profile");
      expect(f?.grade).not.toBe("good");
    }
    expect(selfieForecast({ score: 41 })?.grade).toBe("reset");
  });

  test("높은 점수는 재정비가 되지 않는다", () => {
    const f = selfieForecast({
      score: 97,
      lightingQuality: 0.1,
      poseQuality: 0.1,
      confidence: 0.3,
    });
    expect(f?.grade).toBe("profile");
    expect(f?.tip).toContain("조명");
  });

  test("자세 나쁘면 한 단계 하향 + 각도 팁", () => {
    const f = selfieForecast({
      score: 88,
      lightingQuality: 0.9,
      poseQuality: 0.2,
      confidence: 0.8,
    });
    expect(f?.grade).toBe("decent");
    expect(f?.tip).toContain("눈높이");
  });

  test("측정값 없으면 근거로 쓰지 않는다", () => {
    const f = selfieForecast({ score: 78 });
    expect(f?.grade).toBe("decent");
    expect(f?.evidence).not.toContain("조명");
    expect(f?.evidence).not.toContain("컨디션");
    expect(f?.evidence).toContain("78점");
  });

  test("점수 없으면 null, 보장 표현 없음", () => {
    expect(selfieForecast({ score: null })).toBeNull();
    for (let score = 0; score <= 100; score += 5) {
      const f = selfieForecast({
        score,
        conditionScore: 60,
        lightingQuality: 0.3,
        poseQuality: 0.3,
        confidence: 0.4,
      });
      expect(f?.headline).toContain("예상");
      expect(`${f?.headline} ${f?.evidence} ${f?.tip}`).not.toMatch(
        /무조건|보장|확실히 잘/,
      );
    }
  });

  test("결과·홈·공유 카드에 연결돼 있다", () => {
    const app = readFileSync(
      join(import.meta.dir, "../client/src/App.tsx"),
      "utf8",
    );
    expect(app).toContain("forecastHeadline={forecastFor(display)?.headline ?? null}");
    expect(app).toContain("forecastFor(todayDisplay)");
    expect(app).toContain("forecast.headline");
  });
});
