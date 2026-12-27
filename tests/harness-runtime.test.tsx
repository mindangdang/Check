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
const { AdvisorPanel } = await import("../client/src/Advisor");
type SharedAdvice = import("../client/src/Viral").SharedAdvice;

const advice = (over: Partial<SharedAdvice> = {}): SharedAdvice => ({
  analysis: null, busy: false, error: null, consent: false, available: true,
  onConsent: () => {}, request: () => {}, ...over,
});

const analysis = {
  cameraAnalysis: { observations: ["관찰"], recommendations: [], limitations: [] },
  styleRecommendations: [],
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

/** 실제 서비스 컴포넌트(ViralPanel/AdvisorPanel/ChallengeCard)를 마운트하되,
 *  형제 구조는 App.tsx 결과 화면을 재현한 것이다 — App.tsx 전체를 검증하는
 *  하네스가 아니다. App 쪽 단일 마운트·순서는 harness-contract가 담당한다.
 *  ViralPanel(viral- key) → AdvisorPanel → ChallengeCard(challenge- key, 저장 후 등장).
 *  중복 key 사고는 저장 완료 전환에서 ChallengeCard가 등장할 때 발생했다. */
function ResultScreen({ saved, guest = false, shared, measurementId = "m-1" }: {
  saved: boolean; guest?: boolean; shared: SharedAdvice; measurementId?: string;
}) {
  return (
    <section className="hr-result">
      <ViralPanel key={`viral-${measurementId}`} advice={shared}
        measurementId={measurementId} imgUrl="data:image/png;base64,x" guest={guest} />
      <AdvisorPanel localAdvice={null} shared={shared}
        rules={shared.analysis?.topFixes ?? null} stylingOnly={false} />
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
  expect(count('[aria-label="바로 바꿔볼 부분 TOP 3"]')).toBe(1);
  expect(count(".hr-challenge")).toBe(saved ? 1 : 0);
  // 박스 2·3·4 각 정확히 1개, 순서 유지
  expect(titles()).toEqual(["남이 보는 내 얼굴", "숨은 느좋력 찾기", "지금 고칠 것 TOP 3"]);
  // 가시성: 연결돼 있고 hidden 아님 (픽셀 간격은 NOT_VERIFIED, 상단 주석 참조)
  for (const el of Array.from(container.querySelectorAll(".hr-num-card"))) {
    expect(el.isConnected).toBe(true);
    expect(el.hasAttribute("hidden")).toBe(false);
  }
  // DOM 순서: ViralPanel → AdvisorPanel → ChallengeCard
  const viral = container.querySelector('[aria-label="바이럴 콘텐츠"]')!;
  const advisor = container.querySelector('[aria-label="바로 바꿔볼 부분 TOP 3"]')!;
  expect(viral.compareDocumentPosition(advisor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  if (saved) {
    const challenge = container.querySelector(".hr-challenge")!;
    expect(advisor.compareDocumentPosition(challenge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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

  test("게스트: 박스 3·대결 없음, 박스 2·4는 각 1개", async () => {
    await render(<ResultScreen saved guest shared={advice()} />);
    expect(count('[aria-label="바이럴 콘텐츠"]')).toBe(1);
    expect(count(".hr-challenge")).toBe(0);
    expect(titles()).toEqual(["남이 보는 내 얼굴", "지금 고칠 것 TOP 3"]);
  });

  test("에러 상태에서도 카드 개수 계약 유지", async () => {
    await render(<ResultScreen saved shared={advice({ error: "분석 실패" })} />);
    expectSingleCards(true);
  });
});
