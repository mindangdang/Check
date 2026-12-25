/* 스타일링 어드바이저 결과 UI.
 * 정보 계층: 전체 인상 → 지금 바로 바꿔볼 것 → 시간이 조금 있다면 →
 * 부위별 상세 분석(펼쳐보기) → rubric 근거 → 한계 → 수정 후 다시 체크.
 * Vision 동의는 촬영 전에 받고 기본 결과 표시 중 백그라운드로
 * 분석한다. 이 패널의 동의 UI는 촬영 전에 동의하지 않은 경우의
 * 보조 경로다. */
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

const CATEGORY_LABEL: Record<AdviceRecommendation["category"], string> = {
  lip: "립",
  hair: "헤어",
  makeup: "메이크업",
  outfit: "착장",
  grooming: "그루밍",
};

function timeLabel(sec: number | null): string {
  if (sec == null) return "";
  if (sec < 60) return `${sec}초`;
  return `${Math.round(sec / 60)}분`;
}

function RecommendationCard({ rec, rank }: { rec: AdviceRecommendation; rank?: number }) {
  return (
    <article className="advice-rec">
      <div className="advice-rec-head">
        {rank != null && <span className="advice-rank">{rank}</span>}
        <div>
          <b>{rec.title}</b>
          <p className="advice-meta">
            {CATEGORY_LABEL[rec.category]} · {rec.targetRegion}
            {rec.estimatedTimeSeconds != null
              ? ` · 약 ${timeLabel(rec.estimatedTimeSeconds)}`
              : ""}
            {` · 근거 충분성 ${Math.round(rec.confidence * 100)}%`}
          </p>
        </div>
      </div>
      <p className="advice-reason">{rec.reason}</p>
      <ol className="advice-steps">
        {rec.instructions.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <p className="advice-effect">기대 효과: {rec.expectedVisualEffect}</p>
      {rec.colorSwatches && rec.colorSwatches.length > 0 && (
        <div className="swatches" aria-label="추천 립 컬러">
          {rec.colorSwatches.map((s) => (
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
}: {
  localAdvice: AppearanceAdvice;
  vision: VisionState;
  consent: boolean;
  onOptInVision: () => void;
  onRetryVision: () => void;
  onCancelVision: () => void;
  onRecapture: () => void;
  stylingOnly: boolean;
}) {
  const [consent, setConsent] = useState(false);
  const [optingIn, setOptingIn] = useState(false);
  const advice = vision.advice ?? localAdvice;
  const { now, later } = tierRecommendations(advice.recommendations);
  const lipRecs = advice.recommendations.filter(
    (r) => r.category === "lip" && r.colorSwatches?.length,
  );
  const hairRecs = advice.recommendations.filter((r) => r.category === "hair");

  return (
    <div className="advisor">
      <h3 className="advisor-title">
        스타일링 어드바이저
        <span className="advice-source">
          {vision.advice ? "추가 분석 반영 (동의 기반)" : "기기 내 측정 기반"}
        </span>
      </h3>
      <p className="advice-summary">{advice.summary}</p>
      <p className="advice-context">
        {advice.context.makeupDetected === true
          ? "메이크업 한 상태로 보고 조언해요"
          : advice.context.makeupDetected === false
            ? "메이크업 안 한 상태로 보고, 화장을 강요하지 않는 조언만 해요"
            : "메이크업 여부는 확정하지 않았어요"}
        {advice.context.outfitVisible ? " · 착장 반영" : " · 착장은 프레임 밖이라 미반영"}
        {advice.context.referenceAvailable ? " · 참고 사진과 비교" : ""}
        {stylingOnly ? " · 수정 후 재촬영 (일일 기록·기준선 미반영)" : ""}
      </p>

      {now.length > 0 && (
        <>
          <h4 className="advisor-h4">지금 바로 바꿔볼 것</h4>
          <div className="advice-list">
            {now.map((r, i) => (
              <RecommendationCard key={r.title} rec={r} rank={i + 1} />
            ))}
          </div>
        </>
      )}
      {later.length > 0 && (
        <>
          <h4 className="advisor-h4">시간이 조금 있다면</h4>
          <div className="advice-list">
            {later.map((r) => (
              <RecommendationCard key={r.title} rec={r} />
            ))}
          </div>
        </>
      )}
      {now.length === 0 && later.length === 0 && (
        <p className="evidence" style={{ marginTop: 10 }}>
          지금 측정값으로는 크게 손볼 부분이 없어요.
        </p>
      )}

      {(lipRecs.length > 0 || hairRecs.length > 0) && (
        <p className="advice-context">
          {lipRecs.length > 0
            ? "추천 립 컬러는 위 스와치를 참고하세요. 조명과 디스플레이에 따라 실제 발색이 달라질 수 있어요. "
            : ""}
          {hairRecs.length > 0
            ? "헤어 추천은 현재 길이·스타일에서 바로 가능한 수정만 골랐어요."
            : ""}
        </p>
      )}

      {advice.observations.length > 0 && (
        <details className="advice-details">
          <summary>얼굴 부위별 상세 분석</summary>
          <div className="advice-obs-list">
            {advice.observations.map((o) => (
              <article key={o.region + o.observation} className="advice-obs">
                <b>
                  {o.region}
                  <span className="advice-meta">
                    {" "}
                    · 근거 충분성 {Math.round(o.confidence * 100)}%
                  </span>
                </b>
                <p>{o.observation}</p>
                {o.baselineDifference && <p>평소와 비교: {o.baselineDifference}</p>}
                <p>인상 영향: {o.visualEffect}</p>
                {o.evidence.length > 0 && (
                  <p className="advice-evidence">근거: {o.evidence.join(" · ")}</p>
                )}
              </article>
            ))}
          </div>
        </details>
      )}

      {advice.limitations.length > 0 && (
        <ul className="advice-limitations">
          {advice.limitations.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}

      {vision.rubric && (
        <details className="advice-details">
          <summary>분위기 평가 근거</summary>
          <div className="advice-obs-list">
            {(
              Object.keys(NEUJOH_CATEGORY_LABELS) as NeujohCategoryKey[]
            ).map((k) => {
              const cat = vision.rubric?.[k];
              if (!cat) return null;
              const score = vision.categoryScores?.[k];
              return (
                <article key={k} className="advice-obs">
                  <b>
                    {NEUJOH_CATEGORY_LABELS[k]}
                    <span className="advice-meta">
                      {" "}
                      · {score != null ? `${Math.round(score)}점` : "정보 부족으로 미포함"}
                      {` · 근거 충분성 ${Math.round(cat.confidence * 100)}%`}
                    </span>
                  </b>
                  {RUBRIC_SUB_CRITERIA[k].map((sub) => {
                    const entry = cat.subCriteria.find((e) => e.key === sub.key);
                    if (!entry) return null;
                    return (
                      <p key={sub.key}>
                        {sub.label}:{" "}
                        {entry.level == null
                          ? "확인 어려움"
                          : `${entry.level}단계 (${RUBRIC_LEVEL_LABEL[entry.level]})`}
                        {entry.evidence ? ` — ${entry.evidence}` : ""}
                      </p>
                    );
                  })}
                  {cat.limitations.length > 0 && (
                    <p>제한: {cat.limitations.join(" · ")}</p>
                  )}
                </article>
              );
            })}
          </div>
          <p className="evidence" style={{ marginTop: 8 }}>
            표정·미소 여부는 평가 기준이 아니에요. 단계는 정해진 규칙으로
            점수화되며, 객관적인 외모 등급이 아니에요.
          </p>
        </details>
      )}

      {(vision.phase === "VISION_PENDING" || vision.phase === "VISION_RUNNING") && (
        <div className="vision-consent" role="status">
          <b>추가 분석 진행 중</b>
          <p>
            헤어·메이크업·전체 분위기를 추가로 분석하고 있어요. 완료되면
            전체 느좋력과 맞춤 조언이 이 화면에 추가돼요. 앱을 닫으면
            분석이 중단될 수 있어요.
          </p>
          <div className="row">
            <button
              className="btn btn-ghost btn-small"
              type="button"
              onClick={onCancelVision}
            >
              동의 철회하고 중단
            </button>
          </div>
        </div>
      )}

      {vision.phase === "VISION_FAILED" && (
        <div className="vision-consent" role="alert">
          <b>추가 분석을 완료하지 못했어요</b>
          <p>
            {vision.error ??
              "기본 분석 점수와 로컬 조언은 그대로예요. 같은 사진으로 다시 시도할 수 있어요."}
          </p>
          <div className="row">
            <button
              className="btn btn-ghost btn-small"
              type="button"
              onClick={onRetryVision}
            >
              같은 사진으로 다시 분석
            </button>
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
          추가 분석 동의를 철회했어요. 이미 전송된 분석이 있었다면 결과는
          적용되지 않고, 다음 촬영부터 이미지가 전송되지 않아요.
        </p>
      )}

      {vision.phase === "VISION_SKIPPED" && !vision.advice && (
        <div className="vision-consent">
          <b>헤어·메이크업·전체 분위기까지 분석하기</b>
          <p>
            촬영 전 동의가 꺼져 있어 이미지를 전송하지 않았어요. 지금
            동의하면 이 사진으로 바로 분석을 시작하고, 다음 촬영부터는
            기본 점수를 보는 동안 자동으로 진행돼요. 전송된 이미지는
            저장되지 않아요.
          </p>
          <label className="eval-consent">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            <span>얼굴·스타일 영역 이미지를 추가 분석(Vision) 목적으로 전송하는 데 동의해요. 전송된 이미지는 저장되지 않아요.</span>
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
          <button
            className="link-btn"
            type="button"
            onClick={onCancelVision}
          >
            다음 촬영부터 추가 분석 끄기 (동의 철회)
          </button>
        </div>
      )}

      <div className="row">
        <button className="btn btn-primary btn-small" type="button" onClick={onRecapture}>
          수정 후 다시 체크하기
        </button>
        <span className="status">
          추천을 적용한 뒤 다시 찍으면 전후를 비교해드려요. 재촬영은 일일 기록과
          기준선에 반영되지 않아요.
        </span>
      </div>
    </div>
  );
}
