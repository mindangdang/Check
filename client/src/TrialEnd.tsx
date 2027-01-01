import { useEffect, useRef } from "react";

const storageKey = "oemo-trial-signup-shown";
let lastShown: string | undefined;

function shown(id: string) {
  if (lastShown === id) return true;
  try {
    return localStorage.getItem(storageKey) === id;
  } catch {
    return false;
  }
}

export function TrialEnd({ id, onReach }: { id: string; onReach: () => void }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!end.current || shown(id) || typeof IntersectionObserver === "undefined") return;
    let ready = false;
    let visible = false;
    let intent = 0;
    let previousY = window.scrollY;
    let reached = false;
    const show = () => {
      if (!visible || !reached || shown(id)) return;
      lastShown = id;
      try {
        localStorage.setItem(storageKey, id);
      } catch { /* 현재 탭에서만 중복 차단 */ }
      onReach();
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry) return;
      ready = true;
      visible = entry.isIntersecting;
      show();
    });
    observer.observe(end.current);

    const markIntent = () => {
      if (ready) intent = performance.now() + 1000;
    };
    const onKey = (event: KeyboardEvent) => {
      if (["End", "ArrowDown", "PageDown", " "].includes(event.key)) markIntent();
    };
    const onScroll = () => {
      const y = window.scrollY;
      reached = performance.now() < intent && y > previousY &&
        y + window.innerHeight >= document.documentElement.scrollHeight - 2;
      previousY = y;
      show();
    };
    const reset = () => {
      intent = 0;
      reached = false;
    };
    window.addEventListener("wheel", markIntent, { passive: true });
    window.addEventListener("touchmove", markIntent, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll);
    window.addEventListener("resize", reset);
    return () => {
      observer.disconnect();
      window.removeEventListener("wheel", markIntent);
      window.removeEventListener("touchmove", markIntent);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", reset);
    };
  }, [id, onReach]);
  return <div className="trial-end" ref={end} aria-hidden="true" />;
}
