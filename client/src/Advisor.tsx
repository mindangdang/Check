import { compareSpans, longerMiddle, type FaceSpans } from "../../server/src/shared/faceGeometry";
import { faceRegions, groundedRelations, interpretations, observationList, relationId, resolveObservation } from "../../server/src/shared/faceOntology";
import { faceFacts, factFor, type Fact } from "../../server/src/shared/faceFacts";
import { allowedStep } from "../../server/src/shared/styleActions";
import { cardEvidence, userEvidence, userLimitation, captureTips } from "../../server/src/shared/userEvidence";
// 숨은 느좋력 카드의 추천과 로컬 폴백. 피드백은 기존 카테고리 기준으로 전송한다.
import { useState } from "react";
import {
  tierRecommendations, LIP_SWATCHES,
  type AdviceRecommendation,
  type AppearanceAdvice,
  type StylingProfile,
} from "../../server/src/shared/advisor";
import {
  excludedAction, excludedActionCategories, excludedAdviceText, normalizeActionText, unsafeUnit,
} from "../../server/src/shared/contentPolicy";
import type { SharedAdvice } from "./Viral";
import {
  FACE_CONTENT_VERSION, DUPLICATE_METHOD_TEXT, EXCLUDED_METHOD_TEXT, methodSignature, allowedRecommendation, recommendationKey, displayableCard,
  pickPhrase, recommendationsFor, sanitizeColorHex, type StoredAnalysis, type ContentRegion, type InsightRegion,
} from "../../server/src/shared/viral";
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

const regionLabels: Record<ContentRegion | InsightRegion, string> = {
  eye: "눈매", brow: "눈썹", nose: "코", lip: "입술", contour: "얼굴형",
  jaw: "턱선", cheek: "광대·볼", hair: "헤어", skin: "피부 표현", underEye: "눈 밑",
  forehead: "이마", upperFace: "상안부", midface: "중안부", lowerFace: "하안부",
  glasses: "안경", neck: "목선", outfit: "착장", overall: "전체 스타일", capture: "촬영",
};

export function FaceDetails({ analysis, spans }: { analysis: SharedAdvice["analysis"]; spans?: FaceSpans }) {
  const comparison = compareSpans(spans);
  const measured = comparison?.text;
  const observations = analysis && "facts" in analysis && analysis.status !== "unassessable"
    ? (analysis.facts ?? []).filter(({ id }) => id !== "middle" && id !== "glare")
    : [];
  const face = analysis?.schemaVersion === FACE_CONTENT_VERSION ? analysis : null;
  const verified = observationList.safeParse(face?.facts).data?.filter(item => resolveObservation(item, spans)) ?? [];
  const relations = groundedRelations(face?.relations ?? [], verified);
  const extra = analysis && "recommendations" in analysis && analysis.status !== "unassessable"
    ? [...new Set(analysis.currentStyle.evidence)].filter(text =>
        userEvidence(text) && !observations.some(({ id }) => faceFacts[id].observation === text) &&
        !analysis.recommendations.some(item => item.observation === text))
    : [];
  if (!measured && !observations.length && !extra.length) return null;
  const middle = comparison?.kind === "middle";
  const similar = comparison?.kind === "similar";
  return <section className="face-details">
    <h3>세부 얼굴 분석</h3>
    {measured && <div className="cause">
      <b className="cause-name">얼굴 비율</b>
      <p className="evidence"><b>측정</b> {measured}</p>
      <p className="evidence"><b>인상</b> {middle ? faceFacts.middle.impression : similar
        ? "세 구간의 여백이 고르게 느껴져." : "구간별 여백의 차이가 눈에 들어와."}</p>
      {/* 중안부 측정은 사실 관찰·인상·스타일링까지만 허용한다.
          잘된 점/개선 여지 라벨은 등급 연결이라 붙이지 않는다. */}
      <p className="evidence">
        {!middle && <b className="hr-point" data-point={similar ? "잘된 점" : "개선 여지"}>{similar ? "잘된 점" : "개선 여지"}</b>}
        {middle ? "앞머리와 옆머리의 볼륨에 따라 세로선이 다르게 보여." : similar ? "얼굴의 세로선이 균형 있게 이어져." : "헤어 볼륨의 위치에 따라 구간별 여백이 다르게 보여."}
      </p>
    </div>}
    {observations.map(({ id, confidence }) => {
      const item = verified.find(f => f.id === id);
      const detail = item && resolveObservation(item, spans);
      return <Detail key={id} text={faceFacts[id].observation} fact={faceFacts[id]}
        label={detail && faceRegions[detail.region][0]} uncertain={confidence === "medium"} />;
    })}
    {relations.length > 0 && <div className="cause face-relations">
      <b className="cause-name">부위별 특징이 어우러지는 모습</b>
      {relations.map(id => <p key={id} className="evidence">
        <b>{interpretations[id].regions.map(region => faceRegions[region][0]).join(" · ")}</b>
        {" "}{interpretations[id].visualImpression}
      </p>)}
    </div>}
    {extra.map(text => <Detail key={text} text={text} fact={factFor(text)} />)}
  </section>;
}

function Detail({ text, fact, uncertain, label }: { text: string; fact?: Fact; uncertain?: boolean; label?: string }) {
  const point = fact?.point;
  return <div className="cause">
    {fact && <b className="cause-name">{label ?? regionLabels[fact.region]}</b>}
    <p className="evidence"><b>{uncertain ? "사진 관찰 · 추정" : "사진 관찰"}</b> {text}</p>
    {fact?.impression && <p className="evidence"><b>인상</b> {fact.impression}</p>}
    {point && <p className="evidence"><b className="hr-point" data-point={point[0]}>{point[0]}</b>{point[1]}</p>}
  </div>;
}

function AdviceHeading({ label, title, later }: {
  label: string;
  title?: string;
  later?: boolean;
}) {
  return <header className="hr-advice-head">
    <div className="hr-advice-meta">
      <span>{label}</span>
      {later && <span>평소 스타일링</span>}
    </div>
    {title && <h4>{title}</h4>}
  </header>;
}

function RecommendationCard({
  rec,
  later,
  onFeedback,
}: {
  rec: PersonalizedRecommendation;
  later?: boolean;
  onFeedback?: (
    category: string,
    kind: RecommendationFeedbackKind,
  ) => Promise<boolean>;
}) {
  const [sent, setSent] = useState<RecommendationFeedbackKind | null>(null);
  const [sending, setSending] = useState(false);
  const pct = evidencePct(rec);
  const swatches = (Array.isArray(rec.colorSwatches) ? rec.colorSwatches : [])
    .filter(s => isColorHex(s.hex) && Object.values(LIP_SWATCHES).some(group =>
      group.some(known => known.name === s.name && known.hex === s.hex.toUpperCase())));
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
      <article className="advice-rec hr-advice-item">
        <p className="advice-feedback-done" role="status">
          알겠어요. 이 영역 추천은 앞으로 줄일게요.
        </p>
      </article>
    );
  }
  return (
    <article className="advice-rec hr-advice-item">
      <AdviceHeading label={rec.targetRegion || recommendationCategoryLabel(rec.category)}
        title={rec.title} later={later} />
      <div className="hr-advice-txt">
      {userEvidence(rec.observation) && !rec.reason?.includes(rec.observation!) && <p>{rec.observation}</p>}
      {rec.personalizationReason ? (
        <p className="advice-personal">{rec.personalizationReason}</p>
      ) : null}
      {rec.reason ? <p className="advice-reason hr-advice-t2">{rec.reason}</p> : null}
      {instructions.length > 0 && <>
        <b className="hr-advice-label">이렇게 해봐요</b>
        <ol className="advice-steps">
          {instructions.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </>}
      {rec.expectedVisualEffect ? (
        <p className="advice-effect"><b>기대 효과</b> {rec.expectedVisualEffect}</p>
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
    </article>
  );
}

export interface StyleAdviceProps {
  faceSpans?: FaceSpans;
  measurementId: string | null;
  localAdvice: AppearanceAdvice | null;
  profile?: StylingProfile | null;
  rules: StoredAnalysis["topFixes"] | null;
  stylingOnly: boolean;
  reaction?: { text: string; evidence: string };
  scoreEvidence?: string[];
  onFeedback?: (category: string, kind: RecommendationFeedbackKind) => Promise<boolean>;
  onRecapture?: () => void;
  recaptureBusy?: boolean;
}

export function StyleAdvice({
  measurementId, localAdvice, shared, rules, profile, stylingOnly, reaction, faceSpans, scoreEvidence = [], onFeedback, onRecapture, recaptureBusy = false,
}: StyleAdviceProps & { shared: SharedAdvice }) {
  const aiAnalysis = shared.analysis;
  const legacy = aiAnalysis && "facialInsights" in aiAnalysis ? aiAnalysis : null;
  const excluded = excludedActionCategories(profile);
  const allowed = (actions: string[], descriptions: string[], category?: string) =>
    // 로컬 고정 문구는 한 행동의 후속 안내에 대상을 반복하지 않는다.
    !excludedAction(excluded, category, actions, descriptions, { allowUnclassified: true });
  const seenFix = new Set<string>();
  const fixes = (aiAnalysis ? recommendationsFor(aiAnalysis) : rules ?? []).flatMap(f => {
    const steps = [...new Set(f.steps.map(step => step.trim()).filter(Boolean))];
    if (!f.title?.trim() || !steps.length) return [];
    const key = recommendationKey(f);
    const reason = "recommendationReason" in f ? f.recommendationReason : null;
    const limitations = "limitations" in f ? f.limitations : null;
    if (seenFix.has(key) || !allowedRecommendation(f, profile ?? null) || !displayableCard(f, excluded, faceSpans) ||
        unsafeUnit([f.title, f.observation, ...steps, reason, f.expectedVisualEffect, limitations])) return [];
    seenFix.add(key);
    const colorHex = "timing" in f ? f.colorHex : sanitizeColorHex(f).colorHex;
    return [{ ...f, observation: cardEvidence(f.observation) ?? "", steps, reason, limitations: userLimitation(limitations), colorHex, later: "timing" in f && f.timing === "later", key }];
  });
  const insights = legacy?.facialInsights ?? [];
  const unlocks = insights.length ? [] : legacy?.potentialUnlocks ?? [];
  const shown = new Set(fixes.flatMap(f => [f.title, f.observation, ...f.steps, f.expectedVisualEffect])
    .map(normalizeActionText));
  const facts: Fact[] = aiAnalysis && "facts" in aiAnalysis
    ? (aiAnalysis.facts ?? []).filter(item => item.confidence === "high" &&
        (item.id !== "middle" || longerMiddle(faceSpans))).map(item => faceFacts[item.id])
    : [];
  const displayed = new Set([...scoreEvidence, reaction?.evidence].map(text => normalizeActionText(text ?? "")));
  const relations = aiAnalysis?.schemaVersion === FACE_CONTENT_VERSION
    ? groundedRelations(aiAnalysis.relations ?? [], observationList.safeParse(aiAnalysis.facts).data ?? [])
    : [];
  const remaining = aiAnalysis?.schemaVersion === FACE_CONTENT_VERSION ? [] : facts.filter(fact => fact.region !== "capture" &&
    !displayed.has(normalizeActionText(fact.observation)) && !shown.has(normalizeActionText(fact.observation)));
  const keepDetail = (text: string | null | undefined): text is string =>
    !!text && !!userEvidence(text) && !shown.has(normalizeActionText(text));
  const local = !aiAnalysis && !rules?.length;
  const advice = localAdvice;
  const recommendations = ((advice?.recommendations ??
    []) as PersonalizedRecommendation[]).filter((r) =>
      !unsafeUnit([r.title, r.reason, r.observation, r.recommendation, r.personalizationReason,
        ...r.instructions, r.expectedVisualEffect]) &&
      allowed([r.title, r.recommendation ?? "", ...r.instructions],
        [r.reason, r.observation ?? "", r.personalizationReason ?? "", r.expectedVisualEffect],
        r.category === "outfit" ? "fashion" : r.category)
    ).map((r) => ({
    ...r,
    // priority가 없는 추천도 버려지지 않게 기본값을 채운다
    priority:
      typeof r.priority === "number" && Number.isFinite(r.priority)
        ? r.priority
        : 0,
  }));
  const { now, later } = tierRecommendations(
    recommendations as AdviceRecommendation[], profile,
  ) as {
    now: PersonalizedRecommendation[];
    later: PersonalizedRecommendation[];
  };
  const ordered = [...now, ...later];
  const rest = ordered.slice(3);
  return (
    <div className="hr-advice">
      {stylingOnly && (
        <p className="advice-context">
          수정 후 다시 찍은 사진이에요. 일일 기록에는 반영되지 않아요.
        </p>
      )}

      {reaction && <p className="hr-advice-reaction"><b>{reaction.text}</b> {userEvidence(reaction.evidence)}</p>}
      {remaining.length > 0 && <div className="advice-context">
        {remaining.map(fact => <p key={fact.observation}>
          {fact.observation}{fact.impression && <> · 인상 {fact.impression}</>}
        </p>)}
      </div>}
      {fixes.map(f => {
        const seen = new Set([normalizeActionText(f.title)]);
        const unique = (value: string | null) => {
          if (!value || seen.has(normalizeActionText(value))) return false;
          seen.add(normalizeActionText(value));
          return true;
        };
        const observation = unique(f.observation) && !displayed.has(normalizeActionText(f.observation));
        const fact = facts.find(item => item.observation === f.observation && item.region === f.region);
        const ref = "interpretationRef" in f && relationId.safeParse(f.interpretationRef).data;
        const impression = ref && relations.includes(ref) ? interpretations[ref].visualImpression : fact?.impression;
        const steps = f.steps.filter(unique);
        const effect = [f.reason, f.expectedVisualEffect].filter(unique).join(" ");
        return (
          <article key={f.key} className="advice-rec hr-advice-item">
            <AdviceHeading label={f.region ? regionLabels[f.region] : recommendationCategoryLabel(f.category ?? "스타일")}
              title={f.title} later={f.later} />
            <div className="hr-advice-txt">
              {observation && <p>{f.observation}</p>}
              {impression && <p>인상 · {impression}</p>}
              {steps.length === 1 ? <p>{steps[0]}</p> : steps.length > 1 &&
                <ol className="advice-steps">{steps.map(step => <li key={step}>{step}</li>)}</ol>}
              {effect && <p className="advice-effect">{effect}</p>}
              {f.limitations && <p className="evidence">{f.limitations}</p>}
              {f.confidence === "low" && !f.limitations && <p className="evidence">사진에서 일부만 보여. 참고로 봐줘.</p>}
              {isColorHex(f.colorHex) && <span aria-label="추천 색상"><i style={{ background: f.colorHex, width: 18, height: 18, display: "inline-block" }} /> {f.colorHex}</span>}
              {onFeedback && feedbackCategoryFor(f) && <div className="row">
                <button type="button" className="link-btn" onClick={() => void onFeedback(feedbackCategoryFor(f)!, "helpful")}>도움이 됐어요</button>
                <button type="button" className="link-btn" onClick={() => void onFeedback(feedbackCategoryFor(f)!, "not_helpful")}>별로예요</button>
              </div>}
            </div>
          </article>
        );
      })}
      {insights.map((item, i) => {
        const blocked = item.stylingMethod === EXCLUDED_METHOD_TEXT;
        const duplicate = item.stylingMethod === DUPLICATE_METHOD_TEXT;
        const { recommendedStyle } = item;
        const title = !blocked && allowedStep(recommendedStyle, excluded) ? recommendedStyle : undefined;
        const details = [item.observation, item.perceivedImpression, blocked || !duplicate ? item.stylingMethod : "",
          item.recommendationReason, item.expectedVisualEffect];
        const visible = [...new Set(details)].filter(text => keepDetail(text) && text !== title &&
          (text === item.observation || !item.observation.includes(text)));
        if (!visible.length && !title && !userLimitation(item.limitations)) return null;
        return <article key={item.region + "-" + i} className="advice-rec hr-advice-item">
          <AdviceHeading label={regionLabels[item.region]} title={title} later={!!title && !duplicate} />
          <div className="hr-advice-txt">
            {visible.map(text => <p key={text}>{text}</p>)}
            <p className="evidence">신뢰도 {({ high: "높음", medium: "보통", low: "낮음" })[item.confidence]}
              {userLimitation(item.limitations) && " · " + item.limitations}</p>
          </div>
        </article>;
      })}
      {unlocks.length > 0 && <p>{pickPhrase("potential", measurementId ?? "").text}</p>}
      {unlocks.map((u, i) => {
        const title = seenFix.has(methodSignature(u.region, u.action)) || !allowedStep(u.action, excluded) ? undefined : u.action;
        const details = [...new Set([u.observation, u.hiddenPotential, u.limitingFactor, u.expectedVisualEffect])]
          .filter(keepDetail);
        if (!title && !details.length) return null;
        return <article key={u.feature + "-" + i} className="advice-rec hr-advice-item">
          <AdviceHeading label={u.region ? regionLabels[u.region] : "스타일"} title={title} />
          <div className="hr-advice-txt">
            {details.map(text => <p key={text}>{text}</p>)}
          </div>
        </article>;
      })}
      {local && ordered.slice(0, 3).map((r, i) => (
        <RecommendationCard key={r.category + r.title} rec={r} later={i >= now.length} onFeedback={onFeedback} />
      ))}
      {aiAnalysis && !fixes.length && !insights.length && !unlocks.length &&
        <p className="evidence">이 사진에선 확인된 추천이 없어. 빛이 고르게 닿을 때 다시 찍어봐.</p>}
      {!aiAnalysis && !shared.historical && !shared.busy && !shared.error && !fixes.length && !ordered.length &&
        <p className="evidence">확인된 추천이 아직 없어요.</p>}

      {local && rest.length > 0 && (
        <details className="advice-details">
          <summary>추천 더 보기 ({rest.length}개)</summary>
          <div className="advice-list" style={{ marginTop: 10 }}>
            {rest.map((r) => (
              <RecommendationCard
                key={r.category + r.title}
                rec={r} later={(r.estimatedTimeSeconds ?? Infinity) > 60}
                onFeedback={onFeedback}
              />
            ))}
          </div>
        </details>
      )}

      {local && advice && advice.limitations.length > 0 && (
        <details className="advice-details">
          <summary>분석 한계 보기</summary>
          <ul className="advice-limitations">
            {advice.limitations.filter(l => !unsafeUnit([l]) && !excludedAdviceText(l, excluded)).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </details>
      )}

      {aiAnalysis && aiAnalysis.cameraAnalysis.recommendations.some(t => captureTips.includes(t)) && <div className="advice-context">
        <b>촬영 조건 개선</b>
        {[...new Set(aiAnalysis.cameraAnalysis.recommendations.filter(t => captureTips.includes(t)))].map(t => <p key={t}>{t}</p>)}
      </div>}
      {[...new Set((aiAnalysis?.limitations ?? []).filter(userLimitation))].map(t => <p className="evidence" key={t}>{t}</p>)}
      {onRecapture && (
        <button className="hr-recheck" type="button" disabled={recaptureBusy} onClick={onRecapture}>
          {recaptureBusy ? "카메라 권한 확인 중…" : "다시 찍어보기"}
        </button>
      )}
    </div>
  );
}
