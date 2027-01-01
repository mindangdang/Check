// Viral 콘텐츠 패널: 숨은 느좋력 / 대결. (추구미·카메라 억까는 기록 탭 질문)
// VLM은 명시 요청+동의 시 analyzeContent 1회만 호출하고 결과를 재사용한다.
import { useEffect, useState } from "react";
import { api } from "./api";
import { trackAnalytics } from "./analytics";
import { TAG_REGISTRY, pickPhrase, styleById, type ContentAnalysis } from "../../server/src/shared/viral";
import { StyleAdvice, type StyleAdviceProps } from "./Advisor";

function NumCard({ num, title, sub, open, onToggle, children }: {
  num: number; title: string; sub: string; open: boolean;
  onToggle: () => void; children: React.ReactNode;
}) {
  return (
    <div className="hr-num-card">
      <button type="button" className="hr-num-head" aria-expanded={open} onClick={onToggle}>
        <span className="hr-num">{num}</span>
        <span className="hr-num-txt"><b>{title}</b><small>{sub}</small></span>
        <span className="hr-num-chev" aria-hidden="true">⌄</span>
      </button>
      {open && <div className="hr-num-body">{children}</div>}
    </div>
  );
}

export interface SharedAdvice {
  analysis: ContentAnalysis | null;
  busy: boolean;
  error: string | null;
  consent: boolean;
  available: boolean;
  historical?: boolean;
  guest?: boolean;
  guestSpent?: boolean;
  onConsent: (next: boolean) => void;
  request: () => void;
}

// 대표 점수를 확정한 뒤에는 다음 촬영에서 AI 분석을 선택한다.
function AdviceRequest({ advice }: { advice: SharedAdvice }) {
  if (advice.analysis) return null;
  if (advice.historical) return <p className="evidence" role="status">
    {advice.busy ? "저장된 분석을 불러오는 중이에요." : advice.error ?? "이 기록에 저장된 AI 분석이 없어요."}
  </p>;
  if (!advice.available) return <p className="evidence" role="status">
    {advice.error ?? (advice.guestSpent ? "새 AI 분석은 로그인 후 이용할 수 있어요." : "다음 촬영 전에 AI 맞춤을 켜면 스타일도 분석해요.")}
  </p>;
  if (advice.busy) return <p className="evidence" role="status">AI가 분석 중이에요…</p>;
  if (advice.error && !advice.guest) return <p role="alert">{advice.error}</p>;
  if (advice.guest) return <>
    {!advice.guestSpent && <p className="evidence">첫 AI 분석 무료 · 요청하면 외부 AI에 사진 한 장을 보내는 데 동의해요.</p>}
    <button type="button" className="link-btn" onClick={advice.request}>
      AI 맞춤 분석 받기
    </button>
  </>;
  if (!advice.consent) return <p className="evidence">맨 위 AI 맞춤 토글을 켜면 바로 분석해요.</p>;
  return null;
}

export function ViralPanel({ advice, ...props }: StyleAdviceProps & { advice: SharedAdvice }) {
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (key: string, event: Parameters<typeof trackAnalytics>[0]) => {
    setOpen(open === key ? null : key); if (open !== key) trackAnalytics(event);
  };
  // 박스 3 반복 사고의 실제 원인은 CSS가 아니라 App.tsx의 중복 key
  // (ViralPanel/ChallengeCard 동일 key)였다. 래퍼는 간격 계약(16px)을 위해
  // 실제 flex 컨테이너(.hr-viral-panel)를 유지한다. docs/RETROSPECTIVE-2026-12-27.md
  return (
    <section aria-label="바이럴 콘텐츠" className="hr-viral-panel">
      <NumCard num={3} title="숨은 느좋력 찾기" sub="사진 속 한 끗, 이렇게 살려봐"
        open={open === "potential"} onToggle={() => toggle("potential", "potential_unlock_opened")}>
        <AdviceRequest advice={advice} />
        <StyleAdvice shared={advice} {...props} />
      </NumCard>
    </section>
  );
}

// 친구 대결은 결과 화면 맨 아래에 따로 렌더링한다 (App.tsx).
export function ChallengeCard({ score, measurementId, onShare }: {
  score: number; measurementId: string | null; onShare?: () => void;
}) {
  const [challengeUrl, setChallengeUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function createChallenge() {
    try {
      const res = await api.createChallenge({
        score, measurementId: measurementId ?? undefined, tags: [], styleId: null, selfEstimate: null, shareConsent: true,
      });
      setChallengeUrl(`${location.origin}${location.pathname}#challenge=${res.token}`);
      trackAnalytics("challenge_created");
    } catch { setError("대결 링크 생성에 실패했어요."); }
  }
  return (
    <div className="hr-challenge">
      <div className="hr-challenge-row">
        <button type="button" className="hr-challenge-btn" onClick={() => void createChallenge()}>
          친구한테 대결 걸기
        </button>
        <button type="button" className="hr-share-btn" onClick={onShare}>
          결과 공유하기
        </button>
      </div>
      {challengeUrl && (
        <p className="evidence"><a href={challengeUrl}>{challengeUrl}</a>{" "}
          <button type="button" className="link-btn" onClick={() => void navigator.clipboard?.writeText(challengeUrl)}>복사</button>
          {" · 점수만 공유돼요."}</p>
      )}
      {error && <p role="alert">{error}</p>}
      <p className="hr-challenge-foot">{pickPhrase("challenge", measurementId ?? "").text}</p>
    </div>
  );
}

export function WrappedCard() {
  const [wrapped, setWrapped] = useState<Awaited<ReturnType<typeof api.monthlyWrapped>>["wrapped"]>(null);
  const month = new Date().toISOString().slice(0, 7);
  useEffect(() => {
    api.monthlyWrapped({ month }).then((r) => { setWrapped(r.wrapped); if (r.wrapped) trackAnalytics("wrapped_viewed"); }).catch(() => {});
  }, [month]);
  if (!wrapped) return null;
  return (
    <section className="hr-glass" style={{ padding: 16 }} aria-label="월간 Wrapped">
      <h3>{month} Wrapped</h3>
      <p>평균 {wrapped.average}점 · 최고 {wrapped.bestScore}점 ({wrapped.bestDate}) · 기록 {wrapped.count}개</p>
      {wrapped.topTag && <p>자주 나온 키워드 {TAG_REGISTRY[wrapped.topTag] ?? wrapped.topTag}</p>}
      {wrapped.topStyleId && <p>자주 추천된 추구미 {styleById(wrapped.topStyleId)?.displayName}</p>}
      <p>{wrapped.phrase}</p>
    </section>
  );
}
