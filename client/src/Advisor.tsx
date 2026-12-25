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
      <article className="advice-rec">
        <p className="advice-feedback-done" role="status">
          알겠어요. 이 영역 추천은 앞으로 줄일게요.
        </p>
      </article>
    );
  }
  return (
    <article className="advice-rec">
      <div className="advice-rec-head">
        {rank != null && <span className="advice-rank">{rank}</span>}
        <div className="advice-rec-title">
          <b>{rec.title}</b>
          <p className="advice-meta">
            {recommendationCategoryLabel(rec.category)}
            {rec.targetRegion ? ` · ${rec.targetRegion}` : ""}
            {rec.estimatedTimeSeconds != null
              ? ` · 약 ${timeLabel(rec.estimatedTimeSeconds)}`
              : ""}
          </p>
        </div>
      </div>
      {rec.personalizationReason ? (
        <p className="advice-personal">{rec.personalizationReason}</p>
      ) : null}
      {rec.reason ? <p className="advice-reason">{rec.reason}</p> : null}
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
    </article>
  );
}

export interface VisionState {
  phase: AnalysisPhase;
  advice: AppearanceAdvice | null;
  rubric: VisionRubric | null;
  categoryScores: Record<NeujohCategoryKey, number | null> | null;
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
  onOptInVision,
  onRetryVision,
  onCancelVision,
  onRecapture,
  stylingOnly,
  onFeedback,
  visionConfigured = true,
}: {
  localAdvice: AppearanceAdvice;
  vision: VisionState;
  consent: boolean;
  onOptInVision: () => void;
  onRetryVision: () => void;
  onCancelVision: () => void;
  onRecapture: () => void;
  stylingOnly: boolean;
  onFeedback?: (
    category: string,
    kind: RecommendationFeedbackKind,
  ) => Promise<boolean>;
  /** 서버에 AI 맞춤 분석이 설정됐는지. false면 동의/재시도를 노출하지 않는다. */
  visionConfigured?: boolean;
}) {
  const [consent, setConsent] = useState(false);
  const [optingIn, setOptingIn] = useState(false);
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
  const top3 = [...now, ...later].slice(0, 3);
  const rest = [...now, ...later].slice(3);
  const visionRunning =
    vision.phase === "VISION_PENDING" || vision.phase === "VISION_RUNNING";

  return (
    <div className="advisor">
      <h3 className="advisor-title">
        오늘 바로 바꿔볼 TOP 3
        <span className="advice-source">
          {vision.advice ? "AI 맞춤 반영" : "기본 분석 기준"}
        </span>
      </h3>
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

      {top3.length > 0 ? (
        <div className="advice-list">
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

      {advice.observations.length > 0 && (
        <details className="advice-details">
          <summary>부위별로 자세히 보기</summary>
          <div className="advice-obs-list">
            {advice.observations.map((o) => (
              <article key={o.region + o.observation} className="advice-obs">
                <b>{o.region}</b>
                <p>{o.observation}</p>
                {o.baselineDifference && <p>평소와 비교: {o.baselineDifference}</p>}
                <p>{o.visualEffect}</p>
              </article>
            ))}
          </div>
          {advice.limitations.length > 0 && (
            <ul className="advice-limitations">
              {advice.limitations.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          )}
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

      {vision.phase === "VISION_SKIPPED" && !vision.advice && !visionConfigured && (
        <div className="vision-consent">
          <b>AI 맞춤 스타일링</b>
          <p>지금은 AI 맞춤 분석을 준비 중이에요. 기본 분석과 위 추천은 그대로 쓸 수 있어요.</p>
        </div>
      )}
      {vision.phase === "VISION_SKIPPED" && !vision.advice && visionConfigured && (
        <div className="vision-consent">
          <b>AI 맞춤 스타일링까지 받아보기</b>
          <p>
            지금 동의하면 이 사진으로 헤어·메이크업·전체 분위기까지 분석해
            나에게 맞는 추천으로 바꿔드려요. 전송된 이미지는 저장되지
            않아요.
          </p>
          <label className="eval-consent">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            <span>
              얼굴·스타일 영역 이미지를 AI 맞춤 분석 목적으로 전송하는 데
              동의해요. 전송된 이미지는 저장되지 않아요.
            </span>
          </label>
          <div className="row">
            <button
              className="btn btn-ghost btn-small"
              type="button"
              disabled={!consent || optingIn}
              onClick={() => {
                if (optingIn) return;
                setOptingIn(true);
                onOptInVision();
              }}
            >
              {optingIn ? "분석 시작 중…" : "동의하고 분석 시작"}
            </button>
          </div>
        </div>
      )}
      {preConsent && vision.phase === "VISION_READY" && (
        <div className="row">
          <button className="link-btn" type="button" onClick={onCancelVision}>
            다음 촬영부터 AI 맞춤 끄기 (동의 철회)
          </button>
        </div>
      )}

      <div className="row">
        <button
          className="btn btn-primary btn-small"
          type="button"
          onClick={onRecapture}
        >
          고치고 다시 체크
        </button>
        <span className="status">
          추천을 적용한 뒤 다시 찍으면 전후를 비교해드려요.
        </span>
      </div>
    </div>
  );
}
