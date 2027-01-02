// 런타임 DOM 하네스 (Harness V2) — 실제 서비스 컴포넌트를 happy-dom에
// 마운트해 상태 전환별 DOM 개수·순서·가시성 계약을 검증한다.
//
// 보장 범위: React reconciliation 결과의 실제 DOM 개수 (Orphan 누적 포함),
// 상태 전환(저장 완료→ChallengeCard 등장 등) 후에도 각 카드 정확히 1개.
// 보장 범위 밖: 실제 레이아웃 픽셀 간격(bounding box)은 happy-dom에
// 레이아웃 엔진이 없어 NOT_VERIFIED — 간격은 harness-contract의 CSS
// 규격 검사 + 실기기/스크린샷 확인으로 검증한다 (AGENTS.md 증거 규칙).
import { describe, expect, test, mock, beforeAll, afterAll } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "https://check.test/" });
const g = globalThis as Record<string, unknown>;
// 전역 객체는 이 파일 범위에서만 빌리고 afterAll에서 원래 값으로 복원한다
// (다른 테스트 파일 간섭 방지).
const savedGlobals = new Map<string, unknown>();
for (const key of [
  "window", "document", "navigator", "location", "history", "localStorage",
  "HTMLElement", "HTMLInputElement", "HTMLCanvasElement", "Element", "Node",
  "Event", "MouseEvent", "CustomEvent", "MutationObserver", "Image",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  if ((win as unknown as Record<string, unknown>)[key] !== undefined) {
    savedGlobals.set(key, g[key]);
    g[key] = (win as unknown as Record<string, unknown>)[key];
  }
}
savedGlobals.set("IS_REACT_ACT_ENVIRONMENT", g.IS_REACT_ACT_ENVIRONMENT);
g.IS_REACT_ACT_ENVIRONMENT = true;

mock.module("@hatch/space-sdk/client", () => import("../standalone/shims/client"));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ViralPanel, ChallengeCard } = await import("../client/src/Viral");
type SharedAdvice = import("../client/src/Viral").SharedAdvice;

const advice = (over: Partial<SharedAdvice> = {}): SharedAdvice => ({
  analysis: null, busy: false, error: null, consent: false, available: true,
  onConsent: () => {}, request: () => {}, ...over,
});

const analysis = {
  cameraAnalysis: { observations: ["관찰"], recommendations: [], limitations: [] },
  styleRecommendations: [], facialInsights: [], status: "partial", topFixesStatus: "partial",
  limitations: [],
  potentialUnlocks: [{
    feature: "눈매", hiddenPotential: "분위기", observation: "관찰",
    limitingFactor: "앞머리", action: "정리", estimatedSeconds: 30,
    expectedVisualEffect: "또렷함",
  }],
  topFixes: [{
    title: "앞머리 정리", observation: "눈썹 가림", steps: ["가르마 벌리기"],
    expectedVisualEffect: "선명함", estimatedSeconds: 30, colorHex: null, region: "hair",
  }],
} as unknown as SharedAdvice["analysis"];

/** 실제 서비스 컴포넌트(ViralPanel/ChallengeCard)를 마운트하되,
 *  형제 구조는 App.tsx 결과 화면을 재현한 것이다 — App.tsx 전체를 검증하는
 *  하네스가 아니다. App 쪽 단일 마운트·순서는 harness-contract가 담당한다.
 *  ViralPanel(viral- key) → ChallengeCard(challenge- key, 저장 후 등장).
 *  중복 key 사고는 저장 완료 전환에서 ChallengeCard가 등장할 때 발생했다. */
function ResultScreen({ saved, guest = false, shared, measurementId = "m-1" }: {
  saved: boolean; guest?: boolean; shared: SharedAdvice; measurementId?: string;
}) {
  return (
    <section className="hr-result">
      <ViralPanel key={`viral-${measurementId}`} advice={shared}
        measurementId={measurementId} localAdvice={null} rules={null} stylingOnly={false} />
      {saved && !guest && (
        <ChallengeCard key={`challenge-${measurementId}`} score={80}
          measurementId={measurementId} onShare={() => {}} />
      )}
    </section>
  );
}

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeAll(() => {
  container = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(container as never);
  root = createRoot(container);
});
afterAll(async () => {
  await act(async () => root.unmount());
  container.remove();
  for (const [key, value] of savedGlobals) {
    if (value === undefined) delete g[key]; else g[key] = value;
  }
});

async function render(el: React.ReactElement) {
  await act(async () => { root.render(el); });
}

const count = (sel: string) => container.querySelectorAll(sel).length;
const titles = () =>
  Array.from(container.querySelectorAll(".hr-num-txt b")).map((e) => e.textContent);

function expectSingleCards(saved: boolean) {
  expect(count('[aria-label="바이럴 콘텐츠"]')).toBe(1);
  expect(count('[aria-label="바로 바꿔볼 부분 TOP 3"]')).toBe(0);
  expect(count(".hr-challenge")).toBe(saved ? 1 : 0);
  // 박스 3 각 정확히 1개, 순서 유지
  expect(titles()).toEqual(["숨은 느좋력 찾기"]);
  // 가시성: 연결돼 있고 hidden 아님 (픽셀 간격은 NOT_VERIFIED, 상단 주석 참조)
  for (const el of Array.from(container.querySelectorAll(".hr-num-card"))) {
    expect(el.isConnected).toBe(true);
    expect(el.hasAttribute("hidden")).toBe(false);
  }
  // DOM 순서: ViralPanel → ChallengeCard
  const viral = container.querySelector('[aria-label="바이럴 콘텐츠"]')!;
  if (saved) {
    const challenge = container.querySelector(".hr-challenge")!;
    expect(viral.compareDocumentPosition(challenge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
}

describe("런타임 하네스: 결과 화면 DOM 개수 계약", () => {
  test("기본 분석 → 저장 완료(ChallengeCard 등장) 전환에서 카드 누적 없음", async () => {
    await render(<ResultScreen saved={false} shared={advice()} />);
    expectSingleCards(false);
    await render(<ResultScreen saved shared={advice()} />);
    expectSingleCards(true);
    // 사고 재현 조건: 저장 후 반복 렌더링에도 Orphan 누적 없음
    for (let i = 0; i < 10; i++)
      await render(<ResultScreen saved shared={advice({ busy: i % 2 === 0 })} />);
    expectSingleCards(true);
  });

  test("SharedAdvice 갱신(분석 완료) 후에도 각 1개, 내용 반영", async () => {
    await render(<ResultScreen saved shared={advice({ busy: true })} />);
    expectSingleCards(true);
    await render(<ResultScreen saved shared={advice({ analysis })} />);
    expectSingleCards(true);
  });

  test("부분 분석과 구 기록을 하나의 카드에서 복원하고 시간·색상을 구분", async () => {
    await render(<ResultScreen saved shared={advice({ analysis, historical: true })} />);
    await act(async () => { (container.querySelector(".hr-num-head") as HTMLElement).click(); });
    expect(container.textContent).toContain("앞머리 정리");
    expect(container.textContent).toContain("가르마 벌리기");
    expect(container.textContent).toContain("분위기");
    const current = {
      cameraAnalysis: analysis?.cameraAnalysis, limitations: [], schemaVersion: "content-1.5.0", status: "partial", recommendations: [
        { title: "뮤트 로즈 립", category: "lip", region: "lip", observation: "입술 색이 연해.",
          steps: ["중앙에 톡톡 찍어."], timing: "now", estimatedSeconds: 30, colorHex: "#B4656F",
          recommendationReason: "셔츠와 잘 어울려.", expectedVisualEffect: "입술에 생기가 돌아." },
        { title: "가로로 긴 테", category: "fashion", region: "glasses", observation: "안경테가 각져 있어.",
          steps: ["둥근 테를 골라."], timing: "later", estimatedSeconds: null, colorHex: null,
          recommendationReason: "각진 선을 줄여줘.", expectedVisualEffect: "인상이 부드러워 보여." },
      ],
    } as unknown as NonNullable<SharedAdvice["analysis"]>;
    await render(<ResultScreen saved shared={advice({ analysis: current })} />);
    expectSingleCards(true);
    expect(count(".hr-advice-item")).toBe(2);
    expect(count('[aria-label="추천 색상"]')).toBe(1);
    expect(count(".hr-advice-time")).toBe(0);
    expect(count(".hr-num")).toBe(0);
    expect(container.textContent).toContain("평소 스타일링");
    expect(container.textContent).toContain("셔츠와 잘 어울려.");
    expect(container.textContent).not.toContain("앞머리 정리");
    if (!("recommendations" in current)) throw new Error("expected unified");
    const first = current.recommendations[0]!;
    if ("source" in first) throw new Error("expected provider");
    const raw = { ...first, observation: "입술 색이 연해. confidence=0.91" };
    const injected = { ...first, steps: ["중앙에 톡톡 찍고 볼에 색을 입혀."] };
    await render(<ResultScreen saved shared={advice({ analysis: { ...current, recommendations: [raw, injected] } })} />);
    expect(count(".hr-advice-item")).toBe(1);
    expect(container.textContent).not.toContain("0.91");
    expect(container.textContent).not.toContain("볼에 색을 입혀");
    expect(count(".hr-advice-time")).toBe(0);
    expect(count(".hr-num")).toBe(0);
    const unknown = { ...first, estimatedSeconds: null };
    await render(<ResultScreen saved shared={advice({ analysis: { ...current, recommendations: [unknown] } })} />);
    expect(count(".hr-advice-item")).toBe(1);
    expect(count(".hr-advice-time")).toBe(0);
    expect(container.textContent).not.toContain("0초");
  });

  test("카드 열기/닫기 반복에도 개수 유지", async () => {
    await render(<ResultScreen saved shared={advice({ analysis })} />);
    const heads = container.querySelectorAll(".hr-num-head");
    for (const head of Array.from(heads)) {
      await act(async () => { (head as HTMLElement).click(); });
      expectSingleCards(true);
      await act(async () => { (head as HTMLElement).click(); });
      expectSingleCards(true);
    }
  });

  test("새 measurementId 재진입 시 이전 카드 잔존 없음", async () => {
    await render(<ResultScreen saved shared={advice()} measurementId="m-2" />);
    expectSingleCards(true);
    await render(<ResultScreen saved={false} shared={advice()} measurementId="m-3" />);
    expectSingleCards(false);
  });

  test("게스트: 대결 없음, 박스 3는 각 1개", async () => {
    await render(<ResultScreen saved guest shared={advice()} />);
    expect(count('[aria-label="바이럴 콘텐츠"]')).toBe(1);
    expect(count(".hr-challenge")).toBe(0);
    expect(titles()).toEqual(["숨은 느좋력 찾기"]);
  });

  test("에러 상태에서도 카드 개수 계약 유지", async () => {
    await render(<ResultScreen saved shared={advice({ error: "분석 실패" })} />);
    expectSingleCards(true);
  });
});
