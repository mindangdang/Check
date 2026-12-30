// Viral 콘텐츠 패널: 숨은 느좋력 / 대결. (추구미·카메라 억까는 기록 탭 질문)
// VLM은 명시 요청+동의 시 analyzeContent 1회만 호출하고 결과를 재사용한다.
import { useEffect, useState } from "react";
import { api } from "./api";
import { trackAnalytics } from "./analytics";
import {
  EXCLUDED_METHOD_TEXT, TAG_REGISTRY, pickPhrase, styleById, type ContentAnalysis,
} from "../../server/src/shared/viral";

const regionLabels = {
  eye: "눈매", brow: "눈썹", nose: "코", lip: "입술", contour: "얼굴 윤곽",
  jaw: "턱선", cheek: "볼", hair: "헤어", skin: "피부 표현", underEye: "눈 밑",
};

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

// 게스트는 카드에서도 같은 무료 평가를 요청할 수 있다.
export function AdviceRequest({ advice, label }: { advice: SharedAdvice; label?: string }) {
  if (advice.analysis) return null;
  if (advice.historical) return <p className="evidence" role="status">
    {advice.busy ? "저장된 분석을 불러오는 중이에요." : advice.error ?? "이 기록에 저장된 AI 분석이 없어요."}
  </p>;
  if (!advice.available) return <p className="evidence">사진과 평가 기록이 준비되면 심화 분석을 요청할 수 있어요.</p>;
  if (advice.busy) return <p className="evidence" role="status">AI가 분석 중이에요…</p>;
  if (advice.error && !advice.guest) return <p role="alert">{advice.error}</p>;
  if (advice.guest) return <>
    {!advice.guestSpent && <p className="evidence">첫 AI 분석 무료 · 요청하면 외부 AI에 사진 한 장을 보내는 데 동의해요.</p>}
    <button type="button" className="link-btn" onClick={advice.request}>
      {label ?? "AI 맞춤 분석 받기"}
    </button>
  </>;
  if (!advice.consent) return <p className="evidence">맨 위 AI 맞춤 토글을 켜면 바로 분석해요.</p>;
  return null;
}

export function ViralPanel({ measurementId, advice }: {
  measurementId: string | null; advice: SharedAdvice;
}) {
  const { analysis } = advice;
  // 동일한 항목만 한 번 표시하고 같은 부위의 다른 관찰은 유지한다.
  const seenInsights = new Set<string>();
  const validInsights = new Set((analysis?.facialInsights ?? []).filter((item) => {
    const valid = item.region in regionLabels &&
      [item.observation, item.perceivedImpression, item.recommendedStyle,
        item.recommendationReason, item.stylingMethod, item.expectedVisualEffect]
        .every((v) => typeof v === "string" && v.trim().length > 0);
    const key = JSON.stringify(item);
    if (!valid || seenInsights.has(key)) return false;
    seenInsights.add(key);
    return true;
  }));
  // potentialUnlocks는 레거시 저장본 전용 폴백이다. 유효한
  // facialInsights가 없을 때만, 빈 필드·중복을 제외하고 보여준다.
  const seenUnlocks = new Set<string>();
  const validUnlocks = (analysis?.potentialUnlocks ?? []).filter((u) => {
    const valid = [u.feature, u.observation, u.action, u.expectedVisualEffect]
      .every((v) => typeof v === "string" && v.trim().length > 0);
    const key = JSON.stringify(u);
    if (!valid || seenUnlocks.has(key)) return false;
    seenUnlocks.add(key);
    return true;
  });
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
        <AdviceRequest advice={advice} label="숨은 느좋력 찾기" />
        {analysis?.facialInsights?.map((item, i) => validInsights.has(item) && (
          <div key={item.region + "-" + i} className="hr-insight">
            <strong>{regionLabels[item.region]}</strong>
            <p>{item.observation}{item.perceivedImpression !== item.recommendedStyle &&
              !item.observation.includes(item.perceivedImpression) && ` ${item.perceivedImpression}`}</p>
            {item.stylingMethod !== EXCLUDED_METHOD_TEXT && <b>{item.recommendedStyle}</b>}
            {item.stylingMethod !== item.recommendedStyle && <p>{item.stylingMethod}</p>}
            {[...new Set([item.expectedVisualEffect, item.recommendationReason])]
              .filter(text => text !== item.recommendedStyle && text !== item.perceivedImpression &&
                !item.observation.includes(text) && !item.stylingMethod.includes(text))
              .map(text => <p key={text}>{text}</p>)}
            <p className="evidence">신뢰도 {({ high: "높음", medium: "보통", low: "낮음" })[item.confidence]}{item.limitations?.trim() ? ` · ${item.limitations}` : ""}</p>
          </div>
        ))}
        {analysis && validInsights.size === 0 && (validUnlocks.length === 0
          ? <p className="evidence">이 사진에선 디테일이 잘 안 보여요. 밝은 곳에서 다시 찍어봐요.</p>
          : <>
            <p>{pickPhrase("potential", measurementId ?? "").text}</p>
            {validUnlocks.map((u, i) => (
              <div key={`${u.feature}-${i}`}><strong>봉인된 매력: {u.feature}</strong>
                {u.hiddenPotential?.trim() && <p>{u.hiddenPotential}</p>}
                <p>{u.observation}</p>
                {u.limitingFactor?.trim() && <p>{u.limitingFactor}</p>}
                <p>해금: {u.action}{Number.isFinite(u.estimatedSeconds) ? ` (${u.estimatedSeconds}초)` : ""}</p>
                <p>{u.expectedVisualEffect}</p></div>))}
          </>
        )}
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
