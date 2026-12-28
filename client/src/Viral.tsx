// Viral 콘텐츠 패널: 남이 보는 내 얼굴 / 숨은 느좋력 / 대결. (추구미·카메라 억까는 기록 탭 질문)
// VLM은 명시 요청+동의 시 analyzeContent 1회만 호출하고 결과를 재사용한다.
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { trackAnalytics } from "./analytics";
import {
  TAG_REGISTRY, pickPhrase, styleById, type ContentAnalysis,
} from "../../server/src/shared/viral";

const regionLabels = {
  eye: "눈매", brow: "눈썹", nose: "코", lip: "입술", contour: "얼굴 윤곽",
  jaw: "턱선", cheek: "볼", hair: "헤어", skin: "피부 표현", underEye: "눈 밑",
};

function PerspectiveSim({ imgUrl }: { imgUrl: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [distance, setDistance] = useState(1); // 가상 촬영 거리(m) 가정
  const [mirror, setMirror] = useState(false);
  const [split, setSplit] = useState(50);
  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      const c = canvasRef.current; if (!c) return;
      const w = Math.min(640, img.naturalWidth), h = Math.round(w * img.naturalHeight / img.naturalWidth);
      c.width = w; c.height = h;
      const ctx = c.getContext("2d"); if (!ctx) return;
      // 원근 완화 근사: 중심부 방사형 축소 warp (미용 변형 아님).
      // 강도는 가상 거리에 반비례, 최대 변형 제한으로 과도한 왜곡 방지.
      const strength = Math.max(0, Math.min(0.18, 0.12 / distance));
      const src = document.createElement("canvas"); src.width = w; src.height = h;
      src.getContext("2d")!.drawImage(img, 0, 0, w, h);
      const sctx = src.getContext("2d")!;
      const srcData = sctx.getImageData(0, 0, w, h);
      const out = ctx.createImageData(w, h);
      const cx = w / 2, cy = h * 0.42;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const dx = (x - cx) / w, dy = (y - cy) / h;
        const r2 = dx * dx + dy * dy;
        const scale = 1 + strength * Math.exp(-r2 * 6);
        let sx = Math.round(cx + (x - cx) * scale), sy = Math.round(cy + (y - cy) * scale);
        if (mirror) sx = w - 1 - sx;
        sx = Math.max(0, Math.min(w - 1, sx)); sy = Math.max(0, Math.min(h - 1, sy));
        const si = (sy * w + sx) * 4, di = (y * w + x) * 4;
        out.data[di] = srcData.data[si]!; out.data[di + 1] = srcData.data[si + 1]!;
        out.data[di + 2] = srcData.data[si + 2]!; out.data[di + 3] = 255;
      }
      ctx.putImageData(out, 0, 0);
      trackAnalytics("perspective_simulation_viewed");
    };
    img.src = imgUrl;
  }, [imgUrl, distance, mirror]);
  const distances = [{ v: 0.3, label: "30cm 셀카" }, { v: 1, label: "1m 대화" }, { v: 2, label: "2m" }];
  return (
    <div className="hr-persp">
      <div className="hr-persp-frame">
        <img src={imgUrl} alt="원본 셀카" />
        <canvas ref={canvasRef} aria-label="원근 보정 시뮬레이션"
          style={{ clipPath: `inset(0 0 0 ${split}%)` }} />
        <span className="hr-persp-tag left">내가 보는 나</span>
        <span className="hr-persp-tag right">남이 보는 나</span>
        <span className="hr-persp-divider" style={{ left: `${split}%` }} aria-hidden="true" />
      </div>
      <input className="hr-persp-range" type="range" min={0} max={100} value={split}
        aria-label="원본과 원근 보정 비교" onChange={(e) => setSplit(Number(e.target.value))} />
      <div className="hr-seg" role="group" aria-label="가상 촬영 거리">
        {distances.map((d) => (
          <button key={d.v} type="button" aria-pressed={distance === d.v}
            onClick={() => setDistance(d.v)}>{d.label}</button>
        ))}
      </div>
      <div className="hr-persp-row">
        <button type="button" className="hr-mirror-toggle" aria-pressed={mirror}
          onClick={() => setMirror(!mirror)}>좌우 반전 {mirror ? "켜짐" : "꺼짐"}</button>
        <button type="button" className="link-btn"
          onClick={() => { setDistance(1); setMirror(false); setSplit(50); }}>보정 초기화</button>
      </div>
      <div className="hr-diff-chips" aria-label="차이 요약">
        <span>가까울수록 코·중앙부가 커 보여요</span>
        <span>멀어질수록 얼굴 비율이 차분해져요</span>
        <span>{mirror ? "거울상이 아닌 방향으로 보는 중" : "셀카 거울상 그대로 보는 중"}</span>
      </div>
      <p className="evidence">셀카랑 왜 다르게 보일까 — 가까이서 찍으면 원근 때문에 중앙부가 부풀어 보여요.
        대면 거리 원근 보정 시뮬레이션이며 실물 복원이 아니고, 미용 변형은 하지 않아요.</p>
    </div>
  );
}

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
  onConsent: (next: boolean) => void;
  request: () => void;
}

// 제어는 맨 위 AI 맞춤 토글 하나만. 별도 동의 체크박스·버튼 없음.
export function AdviceRequest({ advice }: { advice: SharedAdvice; label?: string }) {
  if (advice.analysis) return null;
  if (advice.historical) return <p className="evidence" role="status">
    {advice.busy ? "저장된 분석을 불러오는 중이에요." : advice.error ?? "이 기록에 저장된 AI 분석이 없어요."}
  </p>;
  if (!advice.available) return <p className="evidence">사진과 평가 기록이 준비되면 심화 분석을 요청할 수 있어요.</p>;
  if (advice.busy) return <p className="evidence" role="status">AI가 분석 중이에요…</p>;
  if (advice.error) return <p role="alert">{advice.error}</p>;
  if (!advice.consent) return <p className="evidence">맨 위 AI 맞춤 토글을 켜면 바로 분석해요.</p>;
  return null;
}

export function ViralPanel({ measurementId, imgUrl, guest, forecastHeadline, advice }: {
  measurementId: string | null; imgUrl: string | null;
  guest: boolean; forecastHeadline?: string | null; advice: SharedAdvice;
}) {
  const { analysis } = advice;
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (key: string, event: Parameters<typeof trackAnalytics>[0]) => {
    setOpen(open === key ? null : key); if (open !== key) trackAnalytics(event);
  };
  // 박스 2·3 반복 사고의 실제 원인은 CSS가 아니라 App.tsx의 중복 key
  // (ViralPanel/ChallengeCard 동일 key)였다. 래퍼는 간격 계약(16px)을 위해
  // 실제 flex 컨테이너(.hr-viral-panel)를 유지한다. docs/RETROSPECTIVE-2026-12-27.md
  return (
    <section aria-label="바이럴 콘텐츠" className="hr-viral-panel">
      {(imgUrl || advice.historical) && (
        <NumCard num={2} title="남이 보는 내 얼굴" sub="내가 보는 나랑 얼마나 다른지"
          open={open === "perspective"} onToggle={() => toggle("perspective", "camera_analysis_opened")}>
          {forecastHeadline && <p>{forecastHeadline}</p>}
          {imgUrl ? <PerspectiveSim imgUrl={imgUrl} /> : <>
            <p className="evidence">원본 사진은 저장하지 않아 거리와 좌우 반전을 비교할 수 없어요.</p>
            <AdviceRequest advice={advice} />
          </>}
          {analysis?.cameraAnalysis.observations.map(text => <p key={text}>{text}</p>)}
          {analysis?.cameraAnalysis.recommendations.map(text => <p key={text}>{text}</p>)}
          {analysis?.cameraAnalysis.limitations.map(text => <p key={text} className="evidence">{text}</p>)}
        </NumCard>
      )}
      {!guest && (imgUrl || advice.historical) && (
        <NumCard num={3} title="숨은 느좋력 찾기" sub="봉인 해제하면 폼 미침, 진짜로"
          open={open === "potential"} onToggle={() => toggle("potential", "potential_unlock_opened")}>
          <AdviceRequest advice={advice} label="숨은 느좋력 찾기" />
          {analysis?.facialInsights?.map((item) => (
            <div key={item.region}>
              <strong>{regionLabels[item.region]} · {item.recommendedStyle}</strong>
              <p>{item.observation} {item.perceivedImpression}</p>
              <p>{item.recommendationReason}</p>
              <p>적용 방법 · {item.stylingMethod}</p>
              <p>{item.expectedVisualEffect}</p>
              <p className="evidence">신뢰도 {({ high: "높음", medium: "보통", low: "낮음" })[item.confidence]} · {item.limitations}</p>
            </div>
          ))}
          {analysis && !analysis.facialInsights?.length && (analysis.potentialUnlocks.length === 0
            ? <p className="evidence">이 사진에서 확인할 수 있는 매력 포인트가 부족해요.</p>
            : <>
              <p>{pickPhrase("potential", measurementId ?? "").text}</p>
              {analysis.potentialUnlocks.map((u) => (
                <div key={u.feature}><strong>봉인된 매력: {u.feature}</strong>
                  <p>{u.hiddenPotential}</p><p>{u.observation}</p><p>{u.limitingFactor}</p><p>해금: {u.action} ({u.estimatedSeconds}초)</p><p>{u.expectedVisualEffect}</p></div>))}
            </>
          )}
        </NumCard>
      )}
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
