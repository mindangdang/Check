import { useEffect, useRef } from "react";

const storageKey = "oemo-trial-signup-shown";
// 같은 탭 재마운트에서도 measurement 단위 중복을 막는다. 영속 기록은
// showModal 성공이 확인된 뒤에만 쓴다 (아래 attempt 참조).
const shownIds = new Set<string>();

function readStoredIds(): string[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === "string");
      }
    } catch { /* 구 형식: measurementId 단일 문자열 */ }
    return [raw];
  } catch {
    return [];
  }
}

function alreadyShown(id: string): boolean {
  if (shownIds.has(id)) return true;
  if (readStoredIds().includes(id)) {
    shownIds.add(id);
    return true;
  }
  return false;
}

function recordShown(id: string) {
  shownIds.add(id);
  try {
    const ids = [...new Set([...readStoredIds(), id])].slice(-20);
    localStorage.setItem(storageKey, JSON.stringify(ids));
  } catch { /* 현재 탭 메모리로만 중복 차단 */ }
}

export interface TrialEndState {
  ready: boolean;
  visibilityState?: string;
  rectTop: number;
  rectBottom: number;
  innerHeight: number;
  scrollY: number;
  scrollHeight: number;
}

/**
 * 하단 도달은 입력 이벤트가 아니라 실제 상태로 판정한다. 터치·휠·
 * 스크롤바 드래그·키보드·관성 스크롤, 복원 시 이미 하단인 경우,
 * 콘텐츠가 짧아 스크롤이 없는 경우 모두 같은 상태로 수렴한다.
 */
export function trialEndReached(state: TrialEndState): boolean {
  if (!state.ready) return false;
  if (state.visibilityState && state.visibilityState !== "visible") return false;
  if (!(state.innerHeight > 0) || !(state.scrollHeight > 0)) return false;
  const sentinelVisible = state.rectBottom > 0 && state.rectTop < state.innerHeight;
  const documentBottom =
    state.scrollY + state.innerHeight >= state.scrollHeight - 8;
  return sentinelVisible || documentBottom;
}

// 레이아웃이 아직 변하는 중(로딩·이미지 확장)에는 하단으로 오인하지
// 않도록, 문서 높이가 안정된 상태가 잠시 유지된 뒤에만 표시를 시도한다.
const STABLE_MS = 350;
const RETRY_MS = 1000;

export function TrialEnd({
  id,
  ready = true,
  onReach,
}: {
  id: string;
  ready?: boolean;
  /** 팝업 표시 성공 여부를 반환한다. 성공한 경우에만 표시 완료로 기록한다. */
  onReach: () => boolean;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!end.current || !ready || alreadyShown(id)) return;
    let done = false;
    let candidateHeight: number | null = null;
    let stableTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (stableTimer) clearTimeout(stableTimer);
      if (retryTimer) clearTimeout(retryTimer);
      stableTimer = null;
      retryTimer = null;
    };

    const readState = (): TrialEndState | null => {
      if (!end.current) return null;
      const rect = end.current.getBoundingClientRect();
      return {
        ready,
        visibilityState: document.visibilityState,
        rectTop: rect.top,
        rectBottom: rect.bottom,
        innerHeight: window.innerHeight,
        scrollY: window.scrollY,
        scrollHeight: document.documentElement.scrollHeight,
      };
    };

    const attempt = () => {
      stableTimer = null;
      if (done || alreadyShown(id)) return;
      const state = readState();
      if (!state || !trialEndReached(state)) {
        candidateHeight = null;
        return;
      }
      if (state.scrollHeight !== candidateHeight) {
        // 확인 사이에 레이아웃이 바뀌었으면 안정화를 다시 기다린다.
        candidateHeight = state.scrollHeight;
        stableTimer = setTimeout(attempt, STABLE_MS);
        return;
      }
      let shown = false;
      try {
        shown = onReach() === true;
      } catch {
        shown = false;
      }
      if (shown) {
        // showModal 성공 후에만 표시 완료·영속 기록을 남긴다.
        done = true;
        recordShown(id);
        clearTimers();
        return;
      }
      // 실패하면 기록하지 않고, 하단 상태가 유지되는 동안 재시도한다.
      candidateHeight = null;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        check();
      }, RETRY_MS);
    };

    const check = () => {
      if (done || alreadyShown(id)) return;
      const state = readState();
      if (!state || !trialEndReached(state)) {
        candidateHeight = null;
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = null;
        return;
      }
      if (candidateHeight !== state.scrollHeight) {
        candidateHeight = state.scrollHeight;
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = setTimeout(attempt, STABLE_MS);
      } else if (!stableTimer && !retryTimer) {
        stableTimer = setTimeout(attempt, STABLE_MS);
      }
    };

    const observer = typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(() => check());
    observer?.observe(end.current);
    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => check());
    if (document.body) resizeObserver?.observe(document.body);

    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) check();
    };
    window.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    window.addEventListener("orientationchange", check);
    window.addEventListener("pageshow", check);
    window.addEventListener("focus", check);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", check);
    window.visualViewport?.addEventListener("resize", check);
    window.visualViewport?.addEventListener("scroll", check);
    // 복원·짧은 콘텐츠처럼 스크롤 이벤트가 없는 경우도 초기 상태로 판정한다.
    check();
    return () => {
      done = true;
      clearTimers();
      observer?.disconnect();
      resizeObserver?.disconnect();
      window.removeEventListener("scroll", check);
      window.removeEventListener("resize", check);
      window.removeEventListener("orientationchange", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", check);
      window.visualViewport?.removeEventListener("resize", check);
      window.visualViewport?.removeEventListener("scroll", check);
    };
  }, [id, ready, onReach]);
  return <div className="trial-end" ref={end} aria-hidden="true" />;
}
