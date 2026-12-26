// 최종 UX 정책 회귀 테스트 (소스 수준 + 장기비교 검증 동작).
// - Vision/VLM은 대표 점수(score/scoreKind)를 대체하지 않는다.
//   조언(TOP 3)과 enhancedScore 별도 참고값만 반영한다.
// - 클라이언트 자동 재시도 없음, 서버 Vision은 총 2회까지만 시도한다.
// - 학습형 점수는 실험 라벨로만, 채점 동의 토글은 inferenceEnabled일 때만.
// - 장기비교: 빈 배열·status·estimatedMinutes 범위, insert 전 재검증.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateLongTermResult } from "../server/src/shared/longTerm";
import { VISION_SERVER_MAX_ATTEMPTS } from "../standalone/vision";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const app = read("client/src/App.tsx");
const advisor = read("client/src/Advisor.tsx");
const actions = read("server/src/actions.ts");
const standaloneVision = read("standalone/vision.ts");

describe("Vision/VLM 대표 점수 비(非)대체", () => {
  test("클라이언트 vlm-lite·legacy 경로에 점수 교체 패턴이 없다", () => {
    expect(app).not.toMatch(/score:\s*lite\.score/);
    expect(app).not.toMatch(/score:\s*out\.enhancedScore/);
    expect(app).not.toMatch(/scoreKind:\s*"enhanced"/);
    // 별도 참고값으로는 보관한다
    expect(app).toContain("enhancedScore: lite.score");
    expect(app).toContain("enhancedScore: out.enhancedScore");
    // 서버 기록을 적용해도 세션 대표 점수를 유지한다
    expect(app).toContain("score: prev.result.score");
    expect(app).toContain("scoreKind: prev.result.scoreKind");
  });

  test("서버 legacy Vision이 기록 대표 점수를 덮어쓰지 않는다", () => {
    expect(actions).not.toMatch(/score:\s*combined\.enhancedScore/);
    expect(actions).not.toContain(
      'scoreKind: combined.complete ? "enhanced" : "basic"',
    );
    // enhancedScore는 snapshot 별도 필드에만 저장된다
    expect(actions).toContain("enhancedScore: combined.enhancedScore");
  });

  test("Advisor는 조언 TOP 3를 유지하고 점수 대체 금지를 안내한다", () => {
    expect(advisor).toContain("바로 바꿔볼 부분 TOP 3");
    expect(advisor).toContain("대표 점수는 기본 분석 그대로예요");
    expect(advisor).not.toMatch(/scoreKind:\s*"enhanced"/);
  });
});

describe("재시도 상한", () => {
  test("클라이언트 자동 재시도 없음 (VISION_MAX_ATTEMPTS=1)", () => {
    expect(app).toContain("const VISION_MAX_ATTEMPTS = 1;");
    expect(app).toContain("attempt < VISION_MAX_ATTEMPTS");
    // 수동 재시도 버튼 경로는 유지된다
    expect(app).toContain("manual: true");
  });

  test("서버 Vision은 총 2회까지만 시도한다", () => {
    expect(VISION_SERVER_MAX_ATTEMPTS).toBe(2);
    expect(standaloneVision).toContain(
      "attempt < VISION_SERVER_MAX_ATTEMPTS",
    );
    expect(standaloneVision).not.toMatch(/attempt < 3/);
    expect(standaloneVision).not.toMatch(/attempt >= 2\) break/);
  });
});

describe("학습형 점수 카드/토글", () => {
  test("실험 라벨을 달고 대표 점수 비(非)대체를 명시한다", () => {
    expect(app).toContain("학습형 점수 (실험)");
    expect(app).toContain("대표 점수를 대체하지 않으니");
  });

  test("채점 동의 토글은 inferenceEnabled일 때만 노출된다", () => {
    expect(app).toMatch(
      /const scoringToggle = inferenceEnabled\(\) \? \(/,
    );
    expect(app).toContain(") : null;");
  });
});

describe("장기비교 결과 스키마 (D)", () => {
  const base = {
    questionId: "older",
    coreAnswer: "뚜렷한 변화보다는 촬영 조건 차이가 더 커 보여요.",
    changesTop3: [],
    improvements: [],
    captureDifferences: [],
    limitations: [],
    confidence: 0.6,
  };

  test("빈 배열과 status를 허용한다 (변화 없음)", () => {
    const r = validateLongTermResult(
      { ...base, status: "no_significant_change" },
      "older",
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result.status).toBe("no_significant_change");
  });

  test("status 없는 구 결과도 통과한다 (하위호환)", () => {
    const r = validateLongTermResult(base, "older");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result.status).toBeUndefined();
  });

  test("잘못된 status는 거부한다", () => {
    expect(
      validateLongTermResult({ ...base, status: "same" }, "older").ok,
    ).toBe(false);
  });

  test("estimatedMinutes는 0.25~5 범위만 허용한다", () => {
    const withMinutes = (estimatedMinutes: number | null) => ({
      ...base,
      improvements: [
        { action: "앞머리 볼륨 살리기", reason: "이마 노출이 늘어요.", estimatedMinutes },
      ],
    });
    expect(validateLongTermResult(withMinutes(0.25), "older").ok).toBe(true);
    expect(validateLongTermResult(withMinutes(5), "older").ok).toBe(true);
    expect(validateLongTermResult(withMinutes(null), "older").ok).toBe(true);
    expect(validateLongTermResult(withMinutes(0.1), "older").ok).toBe(false);
    expect(validateLongTermResult(withMinutes(30), "older").ok).toBe(false);
  });

  test("actions 출력 스키마도 min 0·status·범위를 반영한다", () => {
    expect(actions).toContain('"no_significant_change"');
    expect(actions).toContain('"not_comparable"');
    expect(actions).toContain("estimatedMinutes: z.number().min(0.25).max(5)");
    expect(actions).toContain(
      "captureDifferences: z.array(z.string().min(3).max(300)).min(0).max(6)",
    );
  });

  test("VLM 후 insert 전에 사진 동일성을 재검증한다", () => {
    const compare = actions.slice(actions.indexOf("compareLongTerm:"));
    const reverifyAt = compare.indexOf("pastNow");
    const insertAt = compare.indexOf("insert(schema.longtermComparisons)");
    expect(reverifyAt).toBeGreaterThan(-1);
    expect(insertAt).toBeGreaterThan(reverifyAt);
    for (const field of ["sha256", "revision", "datePrecision", "dateKey"]) {
      expect(compare).toContain(`after!.${field} === before!.${field}`);
    }
    expect(compare).toContain("REVISION_CONFLICT");
  });
});
