// 게스트 Owner Decision B, 65초 경계 화해, 가입 팝업 하단 도달·기록 원자성.
// 실제 서버·실기기 검증이 아니라 클라이언트 판정 계약 검증이다.
import { afterAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  claimGuestRuleRecovering,
  guestNewCheckDecision,
  guestReconciliation,
  guestSignupPopupReady,
  parseGuestPendingRuleClaim,
  GUEST_PENDING_RULE_TTL_MS,
  type GuestReconcileRequest,
} from "../client/src/guestTrial";
import { trialEndReached } from "../client/src/TrialEnd";

describe("Owner Decision B: 비로그인 전체 서비스 1회", () => {
  const decide = (over: Partial<Parameters<typeof guestNewCheckDecision>[0]> = {}) =>
    guestNewCheckDecision({
      guest: true, state: "available", adviceRunning: false,
      reconciling: false, ...over,
    });

  test("소비 전만 신규 분석 허용, 소비 후 Rule·AI 모두 가입 안내", () => {
    expect(decide()).toBe("allow");
    for (const state of ["completed", "cancelled", "uncertain", "failed"] as const) {
      expect(decide({ state })).toBe("signup");
    }
    expect(decide({ state: "running" })).toBe("running");
    expect(decide({ adviceRunning: true })).toBe("running");
    expect(decide({ reconciling: true })).toBe("running");
    // 상태 미확인·조회 실패는 소비 여부를 몰라 신규 분석을 시작하지 않는다.
    expect(decide({ state: null })).toBe("unknown");
    expect(decide({ state: undefined })).toBe("unknown");
    // 회원은 게스트 제한을 받지 않는다 (로그인 후 복원·신규 분석 유지).
    expect(decide({ guest: false, state: "completed" })).toBe("allow");
    expect(decide({ guest: false, state: null })).toBe("allow");
    // Rule 결과로 소비된 뒤에는 서버 AI trial이 available이어도 신규 체크 차단.
    expect(decide({ ruleConsumedMeasurementId: "m-1" })).toBe("signup");
  });
});

describe("가입 팝업 ready: 유효한 terminal 결과 기준", () => {
  const ready = (over: Partial<Parameters<typeof guestSignupPopupReady>[0]> = {}) =>
    guestSignupPopupReady({
      guest: true, measurementId: "m-1", trialState: "available",
      trialMeasurementId: null, resultActive: true, waiting: false,
      busy: false, score: 72, ...over,
    });
  test("Rule-only·실패 fallback·unassessable·만료 복원도 analysis 없이 안내한다", () => {
    expect(ready()).toBe(true); // available + Rule 점수
    expect(ready({ trialState: "completed", trialMeasurementId: "m-1" })).toBe(true);
    expect(ready({ trialState: "failed", trialMeasurementId: "m-1" })).toBe(true);
    expect(ready({ trialState: "uncertain", trialMeasurementId: "m-1" })).toBe(true);
    expect(ready({ trialState: null })).toBe(true);
  });
  test("미완료·로딩·철회·다른 측정 결과는 안내하지 않는다", () => {
    expect(ready({ score: null })).toBe(false);
    expect(ready({ waiting: true })).toBe(false);
    expect(ready({ busy: true })).toBe(false);
    expect(ready({ resultActive: false })).toBe(false);
    expect(ready({ trialState: "running", trialMeasurementId: "m-1" })).toBe(false);
    expect(ready({ trialState: "cancelled", trialMeasurementId: "m-1" })).toBe(false);
    expect(ready({ trialState: "completed", trialMeasurementId: "m-2" })).toBe(false);
    expect(ready({ guest: false })).toBe(false);
  });
});

describe("65초 경계 화해 검증", () => {
  const request: GuestReconcileRequest = {
    measurementId: "m-1", binding: "b".repeat(64), epoch: 2,
    imageSha256: "hash-1", consentGeneration: 3,
    startedAt: 0, pollUntil: 180_000, awaitingBoundary: true,
  };
  const input = (over: Record<string, unknown> = {}) => ({
    withdrawing: false, consentGeneration: 3, now: 100_000,
    sessionMeasurementId: "m-1", sessionRevision: undefined,
    sessionAnalysisKey: null, sessionImageSha256: "hash-1",
    trialState: "completed" as const, trialMeasurementId: "m-1",
    trialBinding: "b".repeat(64), trialEpoch: 2, expiresAt: 900_000,
    recovered: {
      measurementId: "m-1", revision: 1, score: 80,
      evaluation: {
        measurementId: "m-1", analysisKey: "key-1", score: 80,
        scoringFinalScore: 80, imageSha256: "hash-1",
        visionImageSha256: "hash-1",
      },
    },
    request,
    ...over,
  }) as Parameters<typeof guestReconciliation>[0];

  test("같은 측정·요청·동의 세대의 완료 결과만 붙인다", () => {
    expect(guestReconciliation(input()))
      .toEqual({ attach: true, terminal: true, reason: "completed" });
  });

  test("서버 terminal이 아니면 붙이지도 끝내지도 않는다", () => {
    for (const trialState of ["available", "running", "uncertain"] as const) {
      const out = guestReconciliation(input({ trialState }));
      expect(out.attach).toBe(false);
      expect(out.terminal).toBe(false);
    }
    expect(guestReconciliation(input({ trialState: null })).terminal).toBe(false);
  });

  test("삭제·철회·만료·이전 측정·확정 결과는 복구/교체하지 않는다", () => {
    const cases: Record<string, unknown>[] = [
      { withdrawing: true },
      { trialState: "cancelled" },
      { trialState: "failed" },
      { expiresAt: 100_000 },
      { recovered: null },
      { trialMeasurementId: "m-old" },
      { sessionMeasurementId: "m-2" },
      { sessionAnalysisKey: "key-1" },
      { sessionAnalysisKey: "key-other" },
      { consentGeneration: 4 },
      { trialEpoch: 3 },
      { trialBinding: "c".repeat(64) },
      { sessionImageSha256: "hash-2" },
      { sessionRevision: 2 },
      { recovered: { ...input().recovered!, score: 81 } },
      { request: { ...request, measurementId: "m-old" } },
    ];
    for (const over of cases) {
      const out = guestReconciliation(input(over));
      expect(out.attach).toBe(false);
      expect(out.terminal).toBe(true);
    }
  });
});

describe("가입 팝업 하단 도달 상태 판정", () => {
  const state = (over: Record<string, unknown> = {}) => ({
    ready: true, visibilityState: "visible",
    rectTop: 1200, rectBottom: 1201, innerHeight: 800,
    scrollY: 0, scrollHeight: 2000, ...over,
  }) as Parameters<typeof trialEndReached>[0];

  test("입력 방식과 무관하게 실제 하단 상태면 도달이다", () => {
    // 스크롤바 드래그/키보드 End/관성으로 문서 하단에 닿은 상태
    expect(trialEndReached(state({ scrollY: 1200 }))).toBe(true);
    // 결과 끝 센티넬이 보이는 상태 (아래 푸터가 남아 있어도 결과 하단)
    expect(trialEndReached(state({ rectTop: 700, rectBottom: 701, scrollY: 500 }))).toBe(true);
    // 복원 시 이미 하단 / 콘텐츠가 짧아 스크롤이 없는 상태
    expect(trialEndReached(state({
      rectTop: 300, rectBottom: 301, scrollY: 0, scrollHeight: 600,
    }))).toBe(true);
  });

  test("결과 미준비·숨김·긴 콘텐츠 상단은 도달이 아니다", () => {
    expect(trialEndReached(state({ ready: false, scrollY: 1200 }))).toBe(false);
    expect(trialEndReached(state({ visibilityState: "hidden", scrollY: 1200 }))).toBe(false);
    expect(trialEndReached(state())).toBe(false);
    // 센티넬을 지나쳤지만 문서 하단에는 아직 닿지 않은 상태
    expect(trialEndReached(state({ rectTop: -100, rectBottom: -99, scrollY: 900 }))).toBe(false);
  });
});

// --- TrialEnd 기록 원자성: showModal 성공 후에만 기록, 실패 시 재시도 ---
const win = new Window({ url: "https://check.test/" });
const g = globalThis as Record<string, unknown>;
const savedGlobals = new Map<string, unknown>();
for (const key of [
  "window", "document", "navigator", "location", "history", "localStorage",
  "HTMLElement", "Element", "Node", "Event", "MutationObserver",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "IntersectionObserver", "ResizeObserver",
]) {
  if ((win as unknown as Record<string, unknown>)[key] !== undefined) {
    savedGlobals.set(key, g[key]);
    g[key] = (win as unknown as Record<string, unknown>)[key];
  }
}
savedGlobals.set("IS_REACT_ACT_ENVIRONMENT", g.IS_REACT_ACT_ENVIRONMENT);
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { TrialEnd } = await import("../client/src/TrialEnd");

// happy-dom에는 레이아웃이 없어 센티넬이 보이는 상태를 직접 만든다.
const proto = win.HTMLElement.prototype as unknown as Record<string, unknown>;
proto.getBoundingClientRect = () => ({
  top: 100, bottom: 101, left: 0, right: 10, width: 10, height: 1,
  x: 0, y: 100, toJSON: () => ({}),
});
Object.defineProperty(win, "innerHeight", { value: 800, configurable: true });
Object.defineProperty(win.document.documentElement, "scrollHeight", {
  value: 2000, configurable: true,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

async function mount(el: React.ReactElement) {
  container = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(container as never);
  root = createRoot(container);
  await act(async () => { root.render(el); });
}
async function unmount() {
  await act(async () => root.unmount());
  container.remove();
}

describe("TrialEnd 표시 기록 원자성", () => {
  test("실패하면 기록하지 않고 재시도하며, 성공 후에만 기록한다", async () => {
    win.localStorage.clear();
    let calls = 0;
    const onReach = () => { calls++; return calls >= 2; };
    await mount(<TrialEnd id="m-retry" ready onReach={onReach} />);
    await act(async () => { await sleep(500); });
    expect(calls).toBe(1);
    expect(win.localStorage.getItem("oemo-trial-signup-shown")).toBeNull();
    await act(async () => { await sleep(1600); });
    expect(calls).toBe(2);
    expect(win.localStorage.getItem("oemo-trial-signup-shown")).toContain("m-retry");
    await unmount();
    // 재마운트해도 같은 measurement는 다시 표시하지 않는다.
    await mount(<TrialEnd id="m-retry" ready onReach={onReach} />);
    await act(async () => { await sleep(500); });
    expect(calls).toBe(2);
    await unmount();
  }, 10_000);

  test("결과 미준비면 하단이어도 표시하지 않는다", async () => {
    let calls = 0;
    await mount(<TrialEnd id="m-not-ready" ready={false}
      onReach={() => { calls++; return true; }} />);
    await act(async () => { await sleep(500); });
    expect(calls).toBe(0);
    await unmount();
  }, 10_000);
});

afterAll(() => {
  for (const [key, value] of savedGlobals) {
    if (value === undefined) delete g[key]; else g[key] = value;
  }
});

describe("Rule claim 응답 유실 복구", () => {
  const noSleep = async () => {};
  const unavailable = () =>
    Object.assign(new Error("STORAGE_UNAVAILABLE: 기록 저장소를 확인해주세요."),
      { code: "STORAGE_UNAVAILABLE" });

  test("커밋 후 응답이 유실돼도 재조회로 확인되면 결과를 표시할 수 있다", async () => {
    let claims = 0;
    await claimGuestRuleRecovering({
      measurementId: "m-1", epoch: 2,
      imageSha256: "1".repeat(64), visionImageSha256: null,
      claim: async () => { claims++; throw unavailable(); },
      status: async () => ({ epoch: 2, state: "available", ruleMeasurementId: "m-1",
        ruleImageSha256: "1".repeat(64), ruleVisionImageSha256: null }),
      sleep: noSleep,
    });
    expect(claims).toBe(1);
  });

  test("커밋 뒤 다른 탭 철회가 끼면 epoch 불일치로 복구 확인하지 않는다", async () => {
    let claims = 0;
    await expect(claimGuestRuleRecovering({
      measurementId: "m-1", epoch: 2,
      imageSha256: "1".repeat(64), visionImageSha256: null,
      claim: async () => { claims++; throw unavailable(); },
      // Rule-only 철회는 SQL에서 epoch만 오르고 state는 available로
      // 남으며 rule 기록도 유지된다. measurementId와 해시가 같아도
      // epoch가 다르면 철회된 결과를 표시하면 안 된다.
      status: async () => ({ epoch: 3, state: "available", ruleMeasurementId: "m-1",
        ruleImageSha256: "1".repeat(64), ruleVisionImageSha256: null }),
      attempts: 2,
      sleep: noSleep,
    })).rejects.toThrow("STORAGE_UNAVAILABLE");
    expect(claims).toBe(2);
  });

  test("해시가 다른 소비는 복구 확인으로 인정하지 않는다", async () => {
    for (const status of [
      { epoch: 2, state: "available", ruleMeasurementId: "m-1",
        ruleImageSha256: "2".repeat(64), ruleVisionImageSha256: null },
      { epoch: 2, state: "available", ruleMeasurementId: "m-1",
        ruleImageSha256: "1".repeat(64), ruleVisionImageSha256: "3".repeat(64) },
    ]) {
      await expect(claimGuestRuleRecovering({
        measurementId: "m-1", epoch: 2,
        imageSha256: "1".repeat(64), visionImageSha256: null,
        claim: async () => { throw unavailable(); },
        status: async () => status,
        attempts: 1,
        sleep: noSleep,
      })).rejects.toThrow("STORAGE_UNAVAILABLE");
    }
  });

  test("커밋 전 실패는 같은 measurement로 멱등 재시도한다", async () => {
    let claims = 0;
    await claimGuestRuleRecovering({
      measurementId: "m-1", epoch: 2,
      imageSha256: "1".repeat(64), visionImageSha256: null,
      claim: async () => { if (++claims < 3) throw unavailable(); },
      status: async () => ({ ruleMeasurementId: null }),
      sleep: noSleep,
    });
    expect(claims).toBe(3);
  });

  test("확정 거부는 재시도하지 않는다", async () => {
    let claims = 0;
    await expect(claimGuestRuleRecovering({
      measurementId: "m-1", epoch: 2,
      imageSha256: "1".repeat(64), visionImageSha256: null,
      claim: async () => {
        claims++;
        throw Object.assign(new Error("TRIAL_USED: 이미 사용했어요."),
          { code: "TRIAL_USED" });
      },
      status: async () => ({ ruleMeasurementId: "m-other" }),
      sleep: noSleep,
    })).rejects.toThrow("TRIAL_USED");
    expect(claims).toBe(1);
  });

  test("끝내 확인이 안 되면 실패로 남겨 pending 보관 복원에 맡긴다", async () => {
    let claims = 0;
    await expect(claimGuestRuleRecovering({
      measurementId: "m-1", epoch: 2,
      imageSha256: "1".repeat(64), visionImageSha256: null,
      claim: async () => { claims++; throw unavailable(); },
      status: async () => { throw unavailable(); },
      attempts: 3,
      sleep: noSleep,
    })).rejects.toThrow("STORAGE_UNAVAILABLE");
    expect(claims).toBe(3);
  });

  test("pending 보관은 binding·세대·표시 결과 형태와 기한을 검증한다", () => {
    const now = 1_800_000_000_000;
    const pending = {
      measurementId: "m-1", binding: "b".repeat(64), epoch: 2,
      imageSha256: "1".repeat(64), visionImageSha256: null, savedAt: now,
      display: {
        measurementId: "m-1", score: 72, status: "provisional",
        categories: { puffiness: 50 }, highlights: [],
        improvementPoints: [], retakeReasons: [],
      },
    };
    expect(parseGuestPendingRuleClaim(JSON.stringify(pending), now))
      .toMatchObject({ measurementId: "m-1", epoch: 2 });
    // 표시 결과의 measurement가 다르면 복원하지 않는다.
    expect(parseGuestPendingRuleClaim(JSON.stringify({
      ...pending, display: { ...pending.display, measurementId: "m-2" },
    }), now)).toBeNull();
    // 게스트 세션 수명을 넘긴 보관은 폐기한다.
    expect(parseGuestPendingRuleClaim(JSON.stringify(pending),
      now + GUEST_PENDING_RULE_TTL_MS + 1)).toBeNull();
    expect(parseGuestPendingRuleClaim("not-json", now)).toBeNull();
    expect(parseGuestPendingRuleClaim(null, now)).toBeNull();
  });
});
