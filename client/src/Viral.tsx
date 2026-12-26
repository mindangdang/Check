// Viral 콘텐츠 패널: 자기인식 갭 / 키워드 / 추구미 / 잠재력 / 셀카 억까 / 대결.
// VLM은 명시 요청+동의 시 analyzeContent 1회만 호출하고 결과를 재사용한다.
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { trackAnalytics } from "./analytics";
import {
  CAMERA_VERDICT_TEXT, STYLE_REGISTRY, TAG_REGISTRY, pickPhrase, selfGap,
  styleById, type ContentAnalysis,
} from "../../server/src/shared/viral";

export function SelfEstimateInput({ value, onChange }: { value: number | null; onChange: (v: number | null) => void }) {
  return (
    <label className="hr-glass" style={{ display: "block", padding: 14 }}>
      <span>찍기 전에, 오늘 내 느좋력 몇 점일 것 같아요? (선택)</span>
      <input type="range" min={0} max={100} value={value ?? 70} aria-label="예상 느좋력"
        onChange={(e) => { onChange(Number(e.target.value)); trackAnalytics("self_estimate_submitted"); }} />
      <span>{value == null ? "건너뛰어도 돼요" : `${value}점 예상`}</span>
      {value != null && <button type="button" className="link-btn" onClick={() => onChange(null)}>지우기</button>}
    </label>
  );
}

function PerspectiveSim({ imgUrl }: { imgUrl: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [distance, setDistance] = useState(1.5); // 가상 촬영 거리(m) 가정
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
  return (
    <div>
      <p><strong>남이 보는 내 얼굴</strong> (대면 거리 원근 보정 시뮬레이션 — 실물 복원이 아니에요)</p>
      <div style={{ position: "relative" }}>
        <img src={imgUrl} alt="원본 셀카" style={{ width: "100%", display: "block" }} />
        <canvas ref={canvasRef} aria-label="원근 보정 시뮬레이션"
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", clipPath: `inset(0 0 0 ${split}%)` }} />
      </div>
      <label>Before/After <input type="range" min={0} max={100} value={split} onChange={(e) => setSplit(Number(e.target.value))} /></label>
      <label>가상 촬영 거리 {distance.toFixed(1)}m (가정) <input type="range" min={0.8} max={3} step={0.1} value={distance} onChange={(e) => setDistance(Number(e.target.value))} /></label>
      <label><input type="checkbox" checked={mirror} onChange={(e) => setMirror(e.target.checked)} /> 좌우 반전</label>
      <button type="button" className="link-btn" onClick={() => { setDistance(1.5); setMirror(false); setSplit(50); }}>보정 초기화</button>
      <p>단일 사진으로 정확한 3D 복원은 불가능해요. 피부 미화·눈 확대·턱 축소 같은 미용 변형은 하지 않습니다.</p>
    </div>
  );
}

export function ViralPanel({ score, measurementId, imgUrl, selfEstimate, guest }: {
  score: number; measurementId: string | null; imgUrl: string | null;
  selfEstimate: number | null; guest: boolean;
}) {
  const [analysis, setAnalysis] = useState<ContentAnalysis | null>(null);
  const [desired, setDesired] = useState<string>("");
  const [customDesired, setCustomDesired] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [challengeUrl, setChallengeUrl] = useState<string | null>(null);
  const gap = selfGap(selfEstimate, score, measurementId ?? String(score));

  async function runAnalysis() {
    if (!imgUrl || !consent || busy) return;
    setBusy(true); setError(null);
    try {
      const blob = await (await fetch(imgUrl)).blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = ""; for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode(...buf.subarray(i, i + 8192));
      trackAnalytics("content_analysis_requested");
      const res = await api.analyzeContent({
        consent: true,
        image: { dataBase64: btoa(bin), mimeType: blob.type || "image/jpeg" },
        desiredStyleId: desired || null,
      });
      setAnalysis(res.analysis);
    } catch { setError("분석에 실패했어요. 잠시 후 다시 시도해주세요."); }
    finally { setBusy(false); }
  }
  async function createChallenge() {
    try {
      const res = await api.createChallenge({
        score, tags: analysis?.tags ?? [], styleId: analysis?.styleRecommendations[0]?.styleId ?? null,
        selfEstimate, shareConsent: true,
      });
      setChallengeUrl(`${location.origin}${location.pathname}#challenge=${res.token}`);
      trackAnalytics("challenge_created");
    } catch { setError("대결 링크 생성에 실패했어요."); }
  }
  const toggle = (key: string, event: Parameters<typeof trackAnalytics>[0]) => {
    setOpen(open === key ? null : key); if (open !== key) trackAnalytics(event);
  };
  return (
    <section aria-label="바이럴 콘텐츠" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {gap && (
        <div className="hr-glass" style={{ padding: 16 }}>
          <h3>자기인식 갭</h3>
          <p>내 생각 {gap.selfEstimate}점 · AI 평가 {gap.canonicalScore}점 · 갭 {gap.gap > 0 ? "+" : ""}{gap.gap}점</p>
          <p>{gap.phrase}</p>
        </div>
      )}
      {analysis && analysis.tags.length > 0 && (
        <p aria-label="오늘의 키워드">{analysis.tags.map((t) => TAG_REGISTRY[t] ?? t).join(" ")}</p>
      )}
      {!analysis && !guest && imgUrl && (
        <div className="hr-glass" style={{ padding: 16 }}>
          <h3>심화 분석</h3>
          <p>추구미·잠재력·카메라 억까를 한 번에 분석해요.</p>
          <label>내 추구미 (선택)
            <select value={desired} onChange={(e) => setDesired(e.target.value)}>
              <option value="">선택 안 함 (AI 추천만)</option>
              {STYLE_REGISTRY.map((s) => <option key={s.styleId} value={s.styleId}>{s.displayName}</option>)}
            </select>
          </label>
          <input value={customDesired} onChange={(e) => setCustomDesired(e.target.value)} placeholder="직접 입력 (선택)" aria-label="추구미 직접 입력" />
          <label><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> 사진이 외부 AI로 전송되는 데 동의해요</label>
          <button type="button" className="btn btn-primary" disabled={!consent || busy} onClick={() => void runAnalysis()}>
            {busy ? "분석 중…" : "심화 분석하기"}
          </button>
          {error && <p role="alert">{error}</p>}
        </div>
      )}
      {analysis && (
        <>
          <div className="hr-glass" style={{ padding: 16 }}>
            <button type="button" aria-expanded={open === "style"} onClick={() => toggle("style", "style_recommendation_opened")}>추구미 vs 도달가능미</button>
            {open === "style" && <div>
              {desired && <p>추구미: {styleById(desired)?.displayName}{customDesired ? ` (${customDesired})` : ""}</p>}
              <p>현재 분위기: {analysis.currentStyle.styleIds.map((id) => styleById(id)?.displayName ?? id).join(" · ") || "판단 어려움"}</p>
              <p>{pickPhrase("styleGap", measurementId ?? "").text}</p>
              <ol>{analysis.styleRecommendations.map((r) => (
                <li key={r.styleId}><strong>{styleById(r.styleId)?.displayName}</strong> — {r.reason}
                  <ul>{r.actions.map((a) => <li key={a}>{a}</li>)}</ul></li>))}
              </ol>
            </div>}
          </div>
          <div className="hr-glass" style={{ padding: 16 }}>
            <button type="button" aria-expanded={open === "potential"} onClick={() => toggle("potential", "potential_unlock_opened")}>외모 잠재력 해금</button>
            {open === "potential" && <div>
              <p>{pickPhrase("potential", measurementId ?? "").text}</p>
              {analysis.potentialUnlocks.map((u) => (
                <div key={u.feature}><strong>봉인된 매력: {u.feature}</strong>
                  <p>{u.observation}</p><p>해금: {u.action} ({u.estimatedSeconds}초)</p><p>{u.expectedVisualEffect}</p></div>))}
            </div>}
          </div>
          <div className="hr-glass" style={{ padding: 16 }}>
            <button type="button" aria-expanded={open === "camera"} onClick={() => toggle("camera", "camera_analysis_opened")}>나 실물이랑 셀카랑 왜 다름?</button>
            {open === "camera" && <div>
              <p>셀카 예측부터 카메라 억까 검사까지</p>
              <p><strong>{CAMERA_VERDICT_TEXT[analysis.cameraAnalysis.verdict]}</strong></p>
              <ul>{analysis.cameraAnalysis.observations.map((o) => <li key={o}>{o}</li>)}</ul>
              <ul>{analysis.cameraAnalysis.recommendations.map((o) => <li key={o}>{o}</li>)}</ul>
              {imgUrl && <PerspectiveSim imgUrl={imgUrl} />}
            </div>}
          </div>
        </>
      )}
      {!guest && (
        <div className="hr-glass" style={{ padding: 16 }}>
          <h3>친구 대결</h3>
          <p>{pickPhrase("challenge", measurementId ?? "").text}</p>
          {!challengeUrl
            ? <button type="button" className="btn" onClick={() => void createChallenge()}>대결 링크 만들기 (점수·키워드만 공유)</button>
            : <p><a href={challengeUrl}>{challengeUrl}</a>{" "}
                <button type="button" className="link-btn" onClick={() => void navigator.clipboard?.writeText(challengeUrl)}>복사</button></p>}
        </div>
      )}
    </section>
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
