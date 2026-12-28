/* 스타일링 어드바이저 결과 UI (L3 TOP 3 + L4 상세 접기).
 * - 추천은 priority 순 TOP 3만 먼저 보여주고, 나머지는 접어둔다.
 * - 개인화 필드(personalizationReason / expectedVisualEffect /
 *   evidenceConfidence / priority / colorSwatches)는 서버가 줄 수도,
 *   안 줄 수도 있어 전부 방어적으로 읽는다.
 * - 각 추천에 도움이 됐어요 / 별로예요 / 안 받고 싶어요 피드백을 둔다.
 * - Vision 분석 중에는 기본(로컬) 추천을 즉시 보여주면서
 *   "나에게 어울리는 스타일링을 찾고 있어요" 스켈레톤을 함께 띄운다.
 *   실패하면 기본 결과는 그대로 두고 부분 재시도만 제공한다. */
import { useState } from "react";
import {
  tierRecommendations,
  type AdviceRecommendation,
  type AppearanceAdvice,
} from "../../server/src/shared/advisor";
import { AdviceRequest, type SharedAdvice } from "./Viral";
import type { ContentAnalysis } from "../../server/src/shared/viral";
import {
  STYLING_CATEGORY_LABELS,
  type RecommendationFeedbackKind,
  STYLING_CATEGORIES,
  type StylingCategory,
} from "./api";

/** 서버가 개인화 필드를 추가해 보낼 수 있는 추천 항목 (전부 선택) */
export type PersonalizedRecommendation = AdviceRecommendation & {
  personalizationReason?: string | null;
  evidenceConfidence?: number | null;
  // category는 기존 lip/hair/makeup/outfit/grooming 외에
  // skin/brow/fashion 등 새 카테고리가 올 수 있다.
  category: AdviceRecommendation["category"] | StylingCategory;
};

const EXTRA_CATEGORY_LABEL: Record<string, string> = {
  ...STYLING_CATEGORY_LABELS,
  outfit: "패션",
};

export function recommendationCategoryLabel(category: string): string {
  return EXTRA_CATEGORY_LABEL[category] ?? category;
}

/** 피드백 전송용 카테고리 정규화 (구 outfit → fashion) */
export function feedbackCategory(category: string): string {
  return category === "outfit" ? "fashion" : category;
}

/** category가 피드백 카테고리에 없으면 region으로 폴백한다. */
function feedbackCategoryFor(fix: { category?: string; region?: string }): string | null {
  for (const value of [fix.category, fix.region]) {
    if (!value) continue;
    const category = feedbackCategory(value);
    if (STYLING_CATEGORIES.some((c) => c === category)) return category;
  }
  return null;
}

/** 레거시 저장본의 임의 문자열이 색상 값으로 들어가지 않게 형식 검증. */
const isColorHex = (v: string | null | undefined): v is string =>
  typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);

function timeLabel(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "";
  if (sec < 60) return `${Math.round(sec)}초`;
  return `${Math.round(sec / 60)}분`;
}

function evidencePct(rec: PersonalizedRecommendation): number | null {
  const v =
    typeof rec.evidenceConfidence === "number" &&
    Number.isFinite(rec.evidenceConfidence)
      ? rec.evidenceConfidence
      : typeof rec.confidence === "number" && Number.isFinite(rec.confidence)
        ? rec.confidence
        : null;
  if (v == null) return null;
  return Math.round(Math.min(1, Math.max(0, v)) * 100);
}

const FEEDBACK_OPTIONS: { kind: RecommendationFeedbackKind; label: string }[] = [
  { kind: "helpful", label: "도움이 됐어요" },
  { kind: "not_helpful", label: "별로예요" },
  { kind: "exclude", label: "안 받고 싶어요" },
];

function RecommendationCard({
  rec,
  rank,
  onFeedback,
}: {
  rec: PersonalizedRecommendation;
  rank?: number;
  onFeedback?: (
    category: string,
    kind: RecommendationFeedbackKind,
  ) => Promise<boolean>;
}) {
  const [sent, setSent] = useState<RecommendationFeedbackKind | null>(null);
  const [sending, setSending] = useState(false);
  const pct = evidencePct(rec);
  const swatches = (Array.isArray(rec.colorSwatches) ? rec.colorSwatches : [])
    .filter((s) => isColorHex(s.hex));
  const instructions = [...new Set((Array.isArray(rec.instructions)
    ? rec.instructions : []).map((s) => s.trim()).filter(Boolean))];
  const send = async (kind: RecommendationFeedbackKind) => {
    if (!onFeedback || sending || sent) return;
    setSending(true);
    const ok = await onFeedback(feedbackCategory(rec.category), kind).catch(
      () => false,
    );
    setSending(false);
    if (ok) setSent(kind);
  };
  if (sent === "exclude") {
    return (
      <article className="advice-rec hr-top3-item">
        <p className="advice-feedback-done" role="status">
          알겠어요. 이 영역 추천은 앞으로 줄일게요.
        </p>
      </article>
    );
  }
  return (
    <article className="advice-rec hr-top3-item">
      {rank != null && <span className="hr-top3-rank">{rank}</span>}
      <div className="hr-top3-txt">
        <p className="hr-top3-t1">{rec.title}</p>
        <p className="advice-meta hr-top3-meta">
          {recommendationCategoryLabel(rec.category)}
          {rec.targetRegion ? ` · ${rec.targetRegion}` : ""}
        </p>
      {rec.personalizationReason ? (
        <p className="advice-personal">{rec.personalizationReason}</p>
      ) : null}
      {rec.reason ? <p className="advice-reason hr-top3-t2">{rec.reason}</p> : null}
      {instructions.length > 0 && (
        <ol className="advice-steps">
          {instructions.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      )}
      {rec.expectedVisualEffect ? (
        <p className="advice-effect">{rec.expectedVisualEffect}</p>
      ) : null}
      {swatches.length > 0 && (
        <div className="swatches" aria-label="추천 컬러">
          {swatches.map((s) => (
            <span key={s.hex + s.name} className="swatch">
              <span
                className="swatch-chip"
                style={{ background: s.hex }}
                aria-hidden="true"
              />
              {s.name?.trim() ? `${s.name} ` : ""}{s.hex}
            </span>
          ))}
        </div>
      )}
      {pct != null && (
        <p className="advice-evidence-line">
          근거: {pct >= 70 ? "사진에서 확인됨" : pct >= 45 ? "일부만 확인됨" : "참고 수준"}
        </p>
      )}
      {onFeedback &&
        (sent ? (
          <p className="advice-feedback-done" role="status">
            의견 고마워요. 다음 추천에 반영할게요.
          </p>
        ) : (
          <div
            className="advice-feedback"
            role="group"
            aria-label={`${rec.title} 추천 피드백`}
          >
            {FEEDBACK_OPTIONS.map((o) => (
              <button
                key={o.kind}
                type="button"
                className="feedback-btn"
                disabled={sending}
                onClick={() => void send(o.kind)}
              >
                {o.label}
              </button>
            ))}
          </div>
        ))}
      </div>
      {rec.estimatedTimeSeconds != null && (
        <span className="hr-top3-time">
          {timeLabel(rec.estimatedTimeSeconds)}
        </span>
      )}
    </article>
  );
}

export function AdvisorPanel({
  localAdvice, shared, rules, stylingOnly, onFeedback, onRecapture, recaptureBusy = false,
}: {
  localAdvice: AppearanceAdvice | null;
  shared: SharedAdvice;
  rules: ContentAnalysis["topFixes"] | null;
  stylingOnly: boolean;
  onFeedback?: (category: string, kind: RecommendationFeedbackKind) => Promise<boolean>;
  onRecapture?: () => void;
  recaptureBusy?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const aiAnalysis = shared.analysis;
  // 유효분만: 빈 제목·단계 없는 항목 제외. 제목 또는 단계 구성이
  // 같으면 같은 행동으로 보고 중복 제외한다(서버 중복 계약과 동일).
  // 단계 내부 중복도 제거해 중복 key·반복 표시를 막는다.
  const seenFix = new Set<string>();
  const validFixes = (aiAnalysis?.topFixes ?? rules ?? []).flatMap((f) => {
    const steps = [...new Set((f.steps ?? []).map((step) => step.trim()).filter(Boolean))];
    if (!f.title?.trim() || steps.length === 0) return [];
    const titleKey = `t:${f.title.replace(/\s/g, "")}`;
    const stepsKey = `s:${steps.join("|").replace(/\s/g, "")}`;
    if (seenFix.has(titleKey) || seenFix.has(stepsKey)) return [];
    seenFix.add(titleKey);
    seenFix.add(stepsKey);
    return [{ ...f, steps }];
  }).slice(0, 3);
  const fixes = aiAnalysis || rules?.length ? validFixes : null;
  const advice = localAdvice;
  const recommendations = ((advice?.recommendations ??
    []) as PersonalizedRecommendation[]).map((r) => ({
    ...r,
    // priority가 없는 추천도 버려지지 않게 기본값을 채운다
    priority:
      typeof r.priority === "number" && Number.isFinite(r.priority)
        ? r.priority
        : 0,
  }));
  const { now, later } = tierRecommendations(
    recommendations as AdviceRecommendation[],
  ) as {
    now: PersonalizedRecommendation[];
    later: PersonalizedRecommendation[];
  };
  const top3 = [...now, ...later].slice(0, 3); // 근거 있는 추천만, 개수 채우기 금지
  const rest = [...now, ...later].slice(3);
  return (
    <section
      className="advisor hr-num-card hr-top3-card"
      aria-label="바로 바꿔볼 부분 TOP 3"
    >
      <button type="button" className="hr-num-head" aria-expanded={open}
        onClick={() => setOpen(!open)}>
        <span className="hr-num">4</span>
        <span className="hr-num-txt">
          <b>지금 고칠 것 TOP 3</b>
          <small>바로 바꿔볼 부분</small>
        </span>
        <span className="hr-num-chev" aria-hidden="true">⌄</span>
      </button>
      {open && (<div className="hr-num-body">
      {stylingOnly && (
        <p className="advice-context">
          수정 후 다시 찍은 사진이에요. 일일 기록에는 반영되지 않아요.
        </p>
      )}

      {shared.historical && !aiAnalysis && fixes && <AdviceRequest advice={shared} />}
      {shared.guest && <AdviceRequest advice={shared} label="AI로 TOP 3 자세히 분석하기" />}
      {!shared.guest && rules && shared.available && (fixes?.length ?? 0) < 3 && <AdviceRequest advice={shared} label="AI로 TOP 3 자세히 분석하기" />}
      {fixes ? (
        <div className="advice-list hr-top3">
          {fixes.length > 0 && fixes.length < 3 && <p className="evidence">확인된 추천 {fixes.length}개</p>}
          {fixes.length===0 && aiAnalysis && <p className="evidence">디테일이 잘 안 보여요. 빛이 얼굴에 고르게 닿을 때 다시 찍어봐요.</p>}
          {fixes.map((f, i) => (
            <article key={f.title} className="advice-rec hr-top3-item">
              <span className="hr-top3-rank">{i + 1}</span>
              <div className="hr-top3-txt">
                <p className="hr-top3-t1">{f.title}</p>
                {f.observation?.trim() && <p className="advice-reason hr-top3-t2">{f.observation}</p>}
                <ol className="advice-steps">{f.steps.map((st) => <li key={st}>{st}</li>)}</ol>
                {f.expectedVisualEffect?.trim() && <p className="advice-effect">{f.expectedVisualEffect}</p>}
                {timeLabel(f.estimatedSeconds) && <p className="advice-evidence-line">{timeLabel(f.estimatedSeconds)}</p>}
                {isColorHex(f.colorHex) && <span aria-label="추천 색상"><i style={{ background: f.colorHex, width: 18, height: 18, display: "inline-block" }} /> {f.colorHex}</span>}
                {onFeedback && feedbackCategoryFor(f) && <div className="row">
                  <button type="button" className="link-btn" onClick={() => void onFeedback(feedbackCategoryFor(f)!, "helpful")}>도움이 됐어요</button>
                  <button type="button" className="link-btn" onClick={() => void onFeedback(feedbackCategoryFor(f)!, "not_helpful")}>별로예요</button>
                </div>}
              </div>
            </article>
          ))}
        </div>
      ) : top3.length > 0 ? (
        <div className="advice-list hr-top3">
          {top3.map((r, i) => (
            <RecommendationCard
              key={r.category + r.title}
              rec={r}
              rank={i + 1}
              onFeedback={onFeedback}
            />
          ))}
        </div>
      ) : shared.historical ? (
        <AdviceRequest advice={shared} />
      ) : (
        <p className="evidence" style={{ marginTop: 10 }}>
          확인된 추천이 아직 없어요.
        </p>
      )}

      {!fixes && rest.length > 0 && (
        <details className="advice-details">
          <summary>추천 더 보기 ({rest.length}개)</summary>
          <div className="advice-list" style={{ marginTop: 10 }}>
            {rest.map((r) => (
              <RecommendationCard
                key={r.category + r.title}
                rec={r}
                onFeedback={onFeedback}
              />
            ))}
          </div>
        </details>
      )}


      {!fixes && advice && advice.limitations.length > 0 && (
        <details className="advice-details">
          <summary>분석 한계 보기</summary>
          <ul className="advice-limitations">
            {advice.limitations.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </details>
      )}

      {aiAnalysis && aiAnalysis.cameraAnalysis.recommendations.length > 0 && <div className="advice-context">
        <b>촬영 조건 개선</b>
        {[...new Set(aiAnalysis.cameraAnalysis.recommendations.map(t => t.trim()).filter(Boolean))].map(t => <p key={t}>{t}</p>)}
      </div>}
      {[...new Set((aiAnalysis?.limitations ?? []).map(t => t.trim()).filter(Boolean))].map(t => <p className="evidence" key={t}>{t}</p>)}
      {onRecapture && (
        <button className="hr-recheck" type="button" disabled={recaptureBusy} onClick={onRecapture}>
          {recaptureBusy ? "카메라 권한 확인 중…" : "다시 찍어보기"}
        </button>
      )}
      </div>)}
    </section>
  );
}
