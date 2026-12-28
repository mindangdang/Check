import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

describe("클라이언트 대표 점수/VLM 계약", () => {
  const app = read("client/src/App.tsx");
  test("verdict·공유 카드는 대표 점수(display.score)를 그대로 쓴다", () => {
    expect(app).toContain("score: display.score,");
    expect(app).toContain("verdict: verdictOf(display),");
    expect(app).toContain("forecastHeadline: forecastFor(display)?.headline ?? null,");
  });

  test("일반 채점에서는 VLM을 자동 dispatch하지 않는다", () => {
    expect(app).not.toContain("dispatchVision");
    expect(app).not.toContain("autoVisionConsent");
    // 심화 분석은 토글 동의 시에만 analyzeContent를 호출한다 (Owner 2026-12-27).
    expect(app).toContain("await api.analyzeContent({");
    expect(app).toContain("const aiOn = visionConfigured && visionConsent && aiEnabled;");
    expect(app).toContain("aiOn && available && !content && !adviceRequest.current");
    expect(app).toContain("!aiOn || !available || withdrawing || adviceRequest.current");
    expect(app).toContain("viewingId == null");
    const toggle = app.slice(app.indexOf("const handleAiToggle ="), app.indexOf("const withdrawAiConsent ="));
    expect(toggle).toContain("cancelAdvice();");
    expect(toggle).not.toContain("cancelVisionAnalysis");
    expect(app).toContain("await api.cancelVisionAnalysis({ withdrawAll: true })");
    expect(app).toContain("켜짐 · AI 평가와 숨은 느좋력, TOP 3를 함께 분석해요"); // Owner 2026-12-27
  });
});
