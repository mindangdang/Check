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
import {
  RUBRIC_SUB_CRITERIA,
  type AnalysisPhase,
  type VisionRubric,
} from "../../server/src/shared/vision";
import {
  NEUJOH_CATEGORY_LABELS,
  type NeujohCategoryKey,
} from "../../server/src/shared/scoring";
import { api } from "./api";
import type { ContentAnalysis } from "../../server/src/shared/viral";
import {
  STYLING_CATEGORY_LABELS,
  type RecommendationFeedbackKind,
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
  const swatches = Array.isArray(rec.colorSwatches) ? rec.colorSwatches : [];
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
      {Array.isArray(rec.instructions) && rec.instructions.length > 0 && (
        <ol className="advice-steps">
          {rec.instructions.map((s) => (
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
              {s.name} {s.hex}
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

export interface VisionState {
  phase: AnalysisPhase;
  advice: AppearanceAdvice | null;
  rubric: VisionRubric | null;
  categoryScores: Record<NeujohCategoryKey, number | null> | null;
  /** Vision/VLM 별도 참고값. 대표 점수를 대체하지 않으며 이 패널은
   * 점수가 아니라 조언(TOP 3)만 표시한다. */
  enhancedScore: number | null;
  complete: boolean;
  persisted: boolean;
  error: string | null;
  /** 재시도해도 결과가 달라질 수 있는 실패인지 (미설정/인증 실패는 false) */
  retryable?: boolean;
}

const RUBRIC_LEVEL_LABEL = [
  "매우 제한적",
  "개선 여지 큼",
  "일반적으로 조화로움",
  "높은 수준",
  "매우 뛰어남",
];

export function AdvisorPanel({
  localAdvice,
  vision,
  consent: preConsent,
  onRetryVision,
  onCancelVision,
  stylingOnly,
  onFeedback,
  visionConfigured = true,
  imgUrl = null,
  score = null,
  onRecapture,
  recaptureBusy = false,
}: {
  localAdvice: AppearanceAdvice;
  vision: VisionState;
  consent: boolean;
  onRetryVision: () => void;
  onCancelVision: () => void;
  stylingOnly: boolean;
  onFeedback?: (
    category: string,
    kind: RecommendationFeedbackKind,
  ) => Promise<boolean>;
  /** 서버에 AI 맞춤 분석이 설정됐는지. false면 동의/재시도를 노출하지 않는다. */
  visionConfigured?: boolean;
  imgUrl?: string | null;
  score?: number | null;
  onRecapture?: () => void;
  recaptureBusy?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [aiConsent, setAiConsent] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiAnalysis, setAiAnalysis] = useState<ContentAnalysis | null>(null);
  async function runAiTop3() {
    if (!imgUrl || !aiConsent || aiBusy) return;
    setAiBusy(true); setAiError(null);
    try {
      const blob = await (await fetch(imgUrl)).blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = ""; for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode(...buf.subarray(i, i + 8192));
      const res = await api.analyzeContent({ consent: true,
        image: { dataBase64: btoa(bin), mimeType: blob.type || "image/jpeg" }, desiredStyleId: null });
      setAiAnalysis(res.analysis);
    } catch { setAiError("AI 분석에 실패했어요. 기본 추천은 그대로예요."); }
    finally { setAiBusy(false); }
  }
  const advice = vision.advice ?? localAdvice;
  const recommendations = ((advice.recommendations ??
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
  // TOP 3: 지금 바로 할 것 우선, 부족하면 나머지로 채운다.
  const FALLBACK_FIXES = [
    { title: "조명을 얼굴 정면으로", category: "grooming", targetRegion: "조명", reason: "그림자가 줄면 인상이 또렷해져요.", instructions: ["창가나 밝은 조명 쪽으로 몸을 돌려요", "빛이 얼굴 정면에서 오게 맞춰요"], estimatedTimeSeconds: 30, priority: -1 },
    { title: "카메라를 눈높이보다 살짝 위로", category: "grooming", targetRegion: "각도", reason: "원근 왜곡이 줄고 얼굴 비율이 차분해져요.", instructions: ["팔을 뻗어 거리를 확보해요", "폰을 눈높이보다 살짝 위로 들어요"], estimatedTimeSeconds: 20, priority: -2 },
    { title: "헤어 앞머리·잔머리 정리", category: "hair", targetRegion: "헤어", reason: "눈썹과 이마 라인이 보이면 인상이 가벼워져요.", instructions: ["앞머리 중앙을 살짝 갈라요", "잔머리를 눌러 정리해요"], estimatedTimeSeconds: 60, priority: -3 },
  ] as unknown as PersonalizedRecommendation[];
  const top3 = [...now, ...later, ...FALLBACK_FIXES].slice(0, 3);
  const rest = [...now, ...later].slice(3);
  const visionRunning =
    vision.phase === "VISION_PENDING" || vision.phase === "VISION_RUNNING";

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
          <small>AI 분석 · 바로 바꿔볼 부분</small>
        </span>
        <span className="hr-num-chev" aria-hidden="true">⌄</span>
      </button>
      {open && (<div className="hr-num-body">
      {vision.advice && (
        <p className="advice-context">
          AI 맞춤은 아래 추천에만 반영돼요. 대표 점수는 기본 분석 그대로예요.
        </p>
      )}
      {stylingOnly && (
        <p className="advice-context">
          수정 후 다시 찍은 사진이에요. 일일 기록에는 반영되지 않아요.
        </p>
      )}

      {visionRunning && (
        <div className="vision-skeleton" role="status" aria-live="polite">
          <p className="vision-skeleton-label">
            <span className="vision-spinner" aria-hidden="true" />
            나에게 어울리는 스타일링을 찾고 있어요
          </p>
          <div className="skeleton-lines" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <button type="button" className="link-btn" onClick={onCancelVision}>
            AI 맞춤 분석 중단하고 동의 철회
          </button>
        </div>
      )}

      {imgUrl && !aiAnalysis && (
        <div className="vision-consent">
          <label><input type="checkbox" checked={aiConsent} onChange={(e) => setAiConsent(e.target.checked)} /> 사진이 외부 AI로 전송되는 데 동의해요</label>
          <button type="button" className="btn btn-primary" disabled={!aiConsent || aiBusy} onClick={() => void runAiTop3()}>
            {aiBusy ? "AI가 분석 중…" : "AI로 TOP 3 자세히 분석하기"}
          </button>
          {aiError && <p role="alert">{aiError}</p>}
        </div>
      )}
      {aiAnalysis ? (
        <div className="advice-list hr-top3">
          {aiAnalysis.topFixes.map((f, i) => (
            <article key={f.title} className="advice-rec hr-top3-item">
              <span className="hr-top3-rank">{i + 1}</span>
              <div className="hr-top3-txt">
                <p className="hr-top3-t1">{f.title}</p>
                <p className="advice-reason hr-top3-t2">{f.observation}</p>
                <ol className="advice-steps">{f.steps.map((st) => <li key={st}>{st}</li>)}</ol>
                <p className="advice-effect">{f.expectedVisualEffect}</p>
                <p className="advice-evidence-line">예상 +{f.expectedScoreGain.min}~{f.expectedScoreGain.max}점 · {timeLabel(f.estimatedSeconds)}</p>
              </div>
            </article>
          ))}
          <p className="advice-context">
            셋 다 고치고 다시 찍으면 {score != null ? `${score}점 → 약 ${Math.min(100, score + aiAnalysis.totalExpectedScoreGain.min)}~${Math.min(100, score + aiAnalysis.totalExpectedScoreGain.max)}점` : `+${aiAnalysis.totalExpectedScoreGain.min}~${aiAnalysis.totalExpectedScoreGain.max}점`} 예상이에요. 촬영 조건에 따라 달라지는 예상 범위라 보장은 아니에요.
          </p>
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
      ) : (
        <p className="evidence" style={{ marginTop: 10 }}>
          지금 모습에서 크게 손볼 부분은 없어 보여요.
        </p>
      )}

      {rest.length > 0 && (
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


      {advice.limitations.length > 0 && (
        <details className="advice-details">
          <summary>분석 한계 보기</summary>
          <ul className="advice-limitations">
            {advice.limitations.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </details>
      )}

      {vision.rubric && (
        <details className="advice-details">
          <summary>항목별 평가 근거</summary>
          <div className="advice-obs-list">
            {(Object.keys(NEUJOH_CATEGORY_LABELS) as NeujohCategoryKey[]).map(
              (k) => {
                const cat = vision.rubric?.[k];
                if (!cat) return null;
                const score = vision.categoryScores?.[k];
                return (
                  <article key={k} className="advice-obs">
                    <b>
                      {NEUJOH_CATEGORY_LABELS[k]}
                      <span className="advice-meta">
                        {" "}
                        · {score != null ? `${Math.round(score)}점` : "확인 어려움"}
                      </span>
                    </b>
                    {RUBRIC_SUB_CRITERIA[k].map((sub) => {
                      const entry = cat.subCriteria.find(
                        (e) => e.key === sub.key,
                      );
                      if (!entry) return null;
                      return (
                        <p key={sub.key}>
                          {sub.label}:{" "}
                          {entry.level == null
                            ? "확인 어려움"
                            : RUBRIC_LEVEL_LABEL[entry.level]}
                          {entry.evidence ? ` — ${entry.evidence}` : ""}
                        </p>
                      );
                    })}
                  </article>
                );
              },
            )}
          </div>
        </details>
      )}

      {vision.phase === "VISION_FAILED" && (
        <div className="vision-consent" role="alert">
          <b>AI 맞춤 분석만 완료하지 못했어요</b>
          <p>
            {vision.error ??
              "기본 결과와 위 추천은 그대로예요. 같은 사진으로 AI 맞춤 분석만 다시 시도할 수 있어요."}
          </p>
          <div className="row">
            {visionConfigured && vision.retryable !== false && (
              <button
                className="btn btn-ghost btn-small"
                type="button"
                onClick={onRetryVision}
              >
                AI 맞춤만 다시 시도
              </button>
            )}
            <button
              className="btn btn-ghost btn-small"
              type="button"
              onClick={onCancelVision}
            >
              동의 철회
            </button>
          </div>
        </div>
      )}

      {vision.phase === "VISION_CANCELLED" && (
        <p className="evidence" style={{ marginTop: 14 }} role="status">
          AI 맞춤 분석 동의를 철회했어요. 다음 촬영부터 사진이 전송되지
          않아요.
        </p>
      )}

      {preConsent && vision.phase === "VISION_READY" && (
        <div className="row">
          <button className="link-btn" type="button" onClick={onCancelVision}>
            다음 촬영부터 AI 맞춤 끄기 (동의 철회)
          </button>
        </div>
      )}
      {onRecapture && (
        <button className="hr-recheck" type="button" disabled={recaptureBusy} onClick={onRecapture}>
          {recaptureBusy ? "카메라 권한 확인 중…" : "다시 찍어보기"}
        </button>
      )}
      </div>)}
    </section>
  );
}
