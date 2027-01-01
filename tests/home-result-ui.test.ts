// 홈·결과 목업(check-hom-mogeob v1) 실코드 이식 회귀 테스트 (소스 계약).
// 실제 렌더/실기기 검증이 아니다 — screenshot은 별도로 확인한다.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const app = readFileSync("client/src/App.tsx", "utf8");
const advisor = readFileSync("client/src/Advisor.tsx", "utf8");
const css = readFileSync("client/src/theme.css", "utf8");
const viral = readFileSync("client/src/Viral.tsx", "utf8");

describe("홈 목업 구조", () => {
  test("밈(기존 파일 1회) → 카피 → 최근 기록 → AI 토글+CTA → 갤러리 순서", () => {
    const home = app.slice(app.indexOf("const homeSection"));
    const order = [
      "hr-meme",
      "오늘 나 이대로 나가도 됨?",
      "외모정병러를 위한 데일리 외모체크 앱.",
      "hr-recent",
      "hr-check-row",
      "외모 체크하기",
      "갤러리에서 고르기",
    ];
    const idx = order.map((t) => home.indexOf(t));
    expect(idx.every((v) => v >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    // 밈은 기존 홈 파일 그대로, 목업 assets 사용 금지
    expect(app).toContain('from "./assets/memes"');
    expect(app).not.toContain("meme.webp");
    expect(app.match(/memeMirrorUrl/g)?.length).toBe(2); // import + 사용 1회
  });

  test("AI 토글은 체크 버튼 옆 1개, aria-checked + 안내 문구 전환", () => {
    expect(app.match(/\{aiToggle\}/g)?.length).toBe(1);
    expect(app).toContain('role="switch"');
    expect(app).toContain("aria-checked={aiOn}");
    expect(app).toContain("켜짐 · AI 평가와 숨은 느좋력을 함께 분석해요"); // Owner 2026-12-27
    expect(app).toContain("AI 맞춤 없이 점수만 빠르게 확인해요");
    expect(css).toContain('.hr-ai-toggle[aria-checked="true"]{background:var(--hr-ink)');
  });

  test("최근 기록은 실데이터 ring, 없으면 숨김", () => {
    expect(app).toContain("recentScore != null && recentTitle");
    expect(app).toContain("hr-ring-fg");
    expect(app).toContain("strokeDashoffset");
  });
});

describe("결과 목업 구조", () => {
  test("점수 → 팩폭 사진 → 상세보기 → 숨은 느좋력 → 다시 찍어보기 순서", () => {
    const result = app.slice(
      app.indexOf("const resultSection"),
      app.indexOf("const profileForm"),
    );
    const order = [
      "hr-hero",
      "<VerdictPhoto",
      "점수 상세보기",
      "<ViralPanel",
      "다시 찍어보기",
      "hr-compare",
    ];
    // 삭제 항목: 키워드/점수예측/스크롤 유도/밀어서 보기
    expect(app).not.toContain("SelfEstimateInput");
    expect(app).not.toContain("오늘 사진 찍으면?");
    expect(app).not.toContain("남이 볼땐 어떨까");
    expect(app).not.toContain("밀어서 보기");
    // 오늘의 인상/오늘 상태 중복 제거, 회색 notes 박스 삭제
    expect(app).not.toContain("오늘의 인상");
    expect(app).not.toContain("오늘 상태:");
    expect(app).toContain("실험 지표라 외모 등급·호감 보장 아님, 의학적 진단도 아니에요.");
    const idx = order.map((t) => result.indexOf(t));
    expect(idx.every((v) => v >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  test("사진 chip/공유, 점수 바 평소·최고, 최근 7일 막대는 실데이터", () => {
    expect(app).toContain("방금 체크한 사진");
    expect(app).toContain('aria-label="공유 카드 만들기"');
    expect(app).toContain("usualScore");
    expect(app).toContain("bestScore");
    expect(app).toContain("weekDays");
    expect(app).toContain("최근 7일");
    // 가짜 예시 점수 하드코딩 금지
    expect(app).not.toContain("어제 느좋력 76점");
    expect(app).not.toContain("평소 72");
  });

  test("통합 조언 제목·부위 유지 및 시간 배지 제거", () => {
    expect(advisor).toContain("recommendationsFor(aiAnalysis)");
    expect(advisor).toContain("hr-advice-meta");
    expect(advisor).not.toContain("hr-advice-time");
  });
});

describe("목업 CSS 규격 (hr- scope)", () => {
  test("토큰·glass·content 패딩·버튼 규격", () => {
    for (const spec of [
      "--hr-ink:#171717",
      "--hr-ink-2:#5f5f5f",
      "--hr-ink-3:#9a9a9a",
      "--hr-paper:#f7f7f7",
      "--hr-gray:#eeeeee",
      "--hr-gray-2:#e3e3e3",
      "blur(16px) saturate(1.5)",
      "border-radius:26px",
      "padding:14px 20px 22px",
      "gap:16px",
      "min-height:60px",
      "border-radius:19px",
      "min-height:52px",
      "border-radius:17px",
      "min-height:56px",
      "border-radius:18px",
      "font-size:58px",
      "font-size:29px",
    ]) {
      expect(css).toContain(spec);
    }
  });

  test("박스 2·3 반복 렌더링 회귀: display:contents 래퍼 금지, 각 1회", () => {
    // WebKit: display:contents + backdrop-filter 자식 = 스크롤 시
    // 페인트 타일 반복(박스 2·3 무한 반복 스크린샷 2026-12-27)
    expect(viral).not.toContain('display: "contents"');
    expect(viral).not.toContain("display:contents");
    expect(css).not.toContain("display:contents");
    expect(viral).toContain('className="hr-viral-panel"');
    expect(css).toContain(
      ".hr-viral-panel{display:flex;flex-direction:column;gap:16px;min-width:0}",
    );
    // 박스 3 정의 각 1회, ViralPanel 마운트 1회.
    // 유리 효과(backdrop-filter+반투명 배경)는 Owner 지시로 복원 유지.
    expect(css).toContain("--hr-glass:rgba(255,255,255,.62)");
    expect(css).toContain(
      ".hr-num-card{background:var(--hr-glass);backdrop-filter:blur(16px) saturate(1.5)",
    );
    // 박스 1 상세 가시성 계약
    expect(css).toContain(
      ".result-details .evidence{margin-top:10px;font-size:14px;line-height:1.65;color:var(--hr-ink-2)",
    );
    expect(viral).not.toContain("num={2}");
    expect(viral).not.toContain("num={3}");
    expect(app).not.toContain('className="hr-num"');
    expect(app.match(/<ViralPanel/g)?.length).toBe(1);
  });

  test("박스 2·3 Orphan 누적 회귀: 형제 컴포넌트 key 중복 금지", () => {
    // 근본 원인(2026-12-27 실측): ViralPanel과 ChallengeCard가 같은
    // Fragment 형제인데 둘 다 key={display.measurementId}라 중복 key
    // 충돌로 ViralPanel이 매 렌더 새로 마운트되고 옛 DOM이 Orphan으로
    // 누적됐다. 측정 ID와 revision이 같으면 key를 유지하고 컴포넌트별 접두사로 구분한다.
    expect(app).not.toContain("<ViralPanel key={display.measurementId}");
    expect(app).not.toContain("<ChallengeCard key={display.measurementId}");
    expect(app).toContain("<ViralPanel key={`viral-${display.measurementId}-${display.revision}`}");
    expect(app).toContain("<ChallengeCard key={`challenge-${display.measurementId}-${display.revision}`}");
  });

  test("점수 상세 텍스트는 박스 1 안에만, 메인엔 점수+팩폭만", () => {
    const result = app.slice(app.indexOf("const resultSection"));
    const box1 = result.indexOf("점수 상세보기");
    const viralPanel = result.indexOf("<ViralPanel");
    expect(box1).toBeGreaterThan(0);
    // 상세 항목은 전부 박스 1(summary)과 ViralPanel 사이에 위치
    for (const detail of [
      "평소 기록 없음",
      "hr-bar-meta",
      "hr-score-delta",
      "hr-verdict-sub",
      "display.evaluation?.explanation ?? []",
      "display.evaluation?.limitations ?? []",
      "기기에서 측정한 기본 분석 결과예요",
      "실험 평가 · VNext",
    ]) {
      const i = result.indexOf(detail);
      expect(i).toBeGreaterThan(box1);
      expect(i).toBeLessThan(viralPanel);
    }
    // 메인 히어로: 점수·팩폭 사진만
    const main = result.slice(0, box1);
    expect(main).toContain("<VerdictPhoto");
    expect(main).not.toContain("hr-today-summary");
    expect(main).not.toContain("explanation");
    // 오늘 상태 요약이 상세 explanation을 재사용하지 않음
    expect(app).not.toContain("r.evaluation.explanation[0]");
  });

  test("접근성: 44px 공유 버튼, reduced motion", () => {
    expect(css).toContain("width:44px;height:44px;min-height:44px");
    expect(css).toContain("@media (prefers-reduced-motion:reduce)");
    expect(css).toContain(".hr-bar i{transition:none}");
  });
});
