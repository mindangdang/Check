import { rubricLevelTo100, ruleOnlyScore, scoringIdentity, VLM_CATEGORY_LABELS, VLM_CATEGORY_WEIGHTS } from "../../server/src/shared/vlmEngine";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { classifyAnalysisErrorCode, isAnalysisErrorCode } from "../../server/src/shared/analysisContract";
import { memeMirrorUrl } from "./assets/memes";
import { faceFacts } from "../../server/src/shared/faceFacts";
import { longerMiddle } from "../../server/src/shared/faceGeometry";
import { verdictPhotoFor } from "./assets/verdictLowPhotos";
import { canvasToJpegBase64 } from "./image";
import { FaceDetails } from "./Advisor";
import { TrialEnd } from "./TrialEnd";
import { LongTermSection } from "./LongTerm";
import { ChallengeCard, ViralPanel, WrappedCard, type SharedAdvice } from "./Viral";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import {
  api,
  guestApi,
  profileApi,
  STYLING_CATEGORIES,
  STYLING_CATEGORY_LABELS,
  type ApiResponse,
  type MakeupPreference,
  type RecommendationFeedbackKind,
  type StylingProfile,
} from "./api";
import {
  ALGORITHM_VERSION,
  CALIBRATION_VERSION,
  CONFIG,
  CONFIG_VERSION,
  FEATURE_SCHEMA_VERSION,
  MODEL_VERSION,
  NEUJOH_CATEGORY_LABELS,
  ablationScores,
  addDays,
  buildFaceScoreResult,
  clamp,
  dateKeyOf,
  dayDiff,
  isNum,
  type CategoryKey,
  type ComponentKey,
  type FaceScoreResult,
  type NeujohCategoryKey,
  type ScoreKind,
  type SkinSubScores,
  type Slot,
  type VisualKey,
} from "./face/scoring";
import {
  extractFeatures,
  lightFrameConditions,
  poseFromLandmarks,
  type Extraction,
  type Landmark,
} from "./face/extract";
import {
  CAPTURE_CONFIG,
  GuideStabilizer,
  classifyGuideFrame,
  type GuideFrame,
} from "../../server/src/shared/capture";
import {
  ImageDecodeError,
  decodeFailureMessage,
  loadImageFile,
  loadImageFileWithInfo,
  type ImageInputInfo,
} from "./face/imageFile";
import {
  sampleStyleContext,
  styleRoiDataUrl,
} from "./face/styleContext";
import {
  buildLocalAdvice,
  type AppearanceAdvice,
} from "../../server/src/shared/advisor";
import { userAnalysis, projectContent, recommendationsFor, isValidScoringEvidence } from "../../server/src/shared/viral";
import { userEvidence, userLimitation } from "../../server/src/shared/userEvidence";
import { allowedImprovement } from "../../server/src/shared/styleActions";
import { excludedActionCategories } from "../../server/src/shared/contentPolicy";
import {
  reliableVerdictCapture,
  verdictTextFor,
  verdictPhotoFactIdsFor,
  verdictState,
  type VerdictGender,
} from "../../server/src/shared/verdict";
import {
  claimGuestRuleRecovering,
  guestClaimErrorCode,
  guestNewCheckDecision,
  guestReconciliation,
  guestSignupPopupReady,
  parseGuestPendingRuleClaim,
  GUEST_PENDING_RULE_KEY,
  type GuestReconcileRequest,
} from "./guestTrial";
import { selfieForecast } from "../../server/src/shared/selfieForecast";
import { CATEGORY_LABELS, CATEGORY_WEIGHTS, METRIC_REGISTRY, VNEXT_REFERENCE_SCORE, type VNextAggregateResult } from "../../server/src/shared/scoringVNext";
import {
  isGuestSession,
} from "../../server/src/shared/production";
import {
  CAMERA_ATTEMPTS,
  CAMERA_HINT_MS,
  CAMERA_TIMEOUT_MS,
  acquireCameraStream,
  classifyCameraError,
  describeSaveFailure,
  detectCameraEnvironment,
  flushDiagnostics,
  isDeveloperToolsEnabled,
  kakaoExternalBrowserUrl,
  loadDiagnostics,
  saveDiagnostics,
  stopMediaStream,
  type CameraDiagnostics,
  type CameraState,
} from "./camera";
import { Evaluation } from "./Evaluation";
import {
  downloadShareCard,
  shareShareCard,
  type ShareCardFormat,
} from "./shareCard";
import { trackAnalytics } from "./analytics";
import {
  ModelLoadError,
  detectLandmarks,
  getModelState,
  loadModelDiagnostics,
  modelLoadStarted,
  preloadModel,
} from "./face/faceMesh";
import {
  guidanceForFailure,
  type ModelDiagnostics,
} from "./face/modelCore";

type CheckRecord = ApiResponse<typeof api, "listChecks">["checks"][number];
type AlarmSlot = "morning" | "day" | "night";

interface DisplayResult {
  evaluation: CheckRecord["evaluation"];
  revision?: number;
  status: "valid" | "provisional" | "retake";
  score: number | null;
  visualScore: number | null;
  conditionScore: number | null;
  confidence: number;
  categories: Record<CategoryKey, number | null>;
  contributions: Record<CategoryKey, number> | null;
  baselineDays: number;
  highlights: string[];
  improvementPoints: string[];
  visualIndicators: Partial<Record<VisualKey, number | null>>;
  retakeReasons: string[];
  algorithmVersion: string;
  dateKey: string | null;
  alpha: number | null;
  components: Record<ComponentKey, number | null> | null;
  weights: Record<ComponentKey, number> | null;
  legacyScore: number | null;
  /** 기준선 반영 가능 여부 (저장된 기록에서만 확정) */
  qualityOk: boolean | null;
  scoreKind: ScoreKind;
  localScore: number | null;
  enhancedScore: number | null;
  categoryScores: Record<NeujohCategoryKey, number | null> | null;
  skinSubScores: SkinSubScores | null;
  /** 문구 고정 키. 구 기록은 null (점수·구간으로 고정) */
  measurementId: string | null;
  /** 구 기록에 없는 촬영 품질은 null로 유지한다. */
  lightingQuality: number | null;
  poseQuality: number | null;
}

function fromSession(r: FaceScoreResult, dateKey: string, measurementId: string): DisplayResult {
  return {
    evaluation: null,
    status: r.status,
    score: r.score,
    visualScore: r.visualImpressionScore,
    conditionScore: r.dailyConditionScore,
    confidence: r.confidence,
    categories: r.categories,
    contributions: r.contributions,
    baselineDays: r.baselineDays,
    highlights: r.highlights,
    improvementPoints: r.improvementPoints,
    visualIndicators: r.visualIndicators,
    retakeReasons: r.retakeReasons,
    algorithmVersion: r.algorithmVersion,
    dateKey,
    alpha: r.alpha,
    components: r.components,
    weights: r.weights,
    legacyScore: r.legacyScore,
    qualityOk: null,
    scoreKind: r.scoreKind,
    localScore: r.localScore,
    enhancedScore: null,
    categoryScores: {
      harmony: r.localCategories.harmony,
      skin: r.localCategories.skin,
      hairFraming: null,
      colorStyling: null,
      vibe: null,
    },
    skinSubScores: r.skinSubScores,
    measurementId,
    lightingQuality: r.qualitySummary.lightingQuality,
    poseQuality: r.qualitySummary.poseQuality,
  };
}

function fromRecord(c: Omit<CheckRecord, "score"> & { score: number | null }): DisplayResult {
  return {
    evaluation: c.evaluation,
    revision: c.revision,
    status: c.status,
    score: c.score,
    visualScore: c.visualScore,
    conditionScore: c.conditionScore,
    confidence: c.confidence,
    categories: c.categories,
    contributions: c.contributions,
    baselineDays: c.baselineDays,
    highlights: c.highlights,
    improvementPoints: c.improvementPoints,
    visualIndicators: c.visualIndicators as Partial<
      Record<VisualKey, number | null>
    >,
    retakeReasons: [],
    algorithmVersion: c.algorithmVersion,
    dateKey: c.dateKey,
    alpha: c.alpha,
    components: c.components,
    weights: c.weights,
    legacyScore: c.legacyScore,
    qualityOk: c.qualityOk,
    scoreKind: c.scoreKind,
    localScore: c.localScore,
    enhancedScore: c.enhancedScore,
    categoryScores: c.categoryScores,
    skinSubScores: c.skinSubScores,
    measurementId: c.measurementId ?? null,
    lightingQuality: c.qualitySummary?.lightingQuality ?? null,
    poseQuality: c.qualitySummary?.poseQuality ?? null,
  };
}

// 평가 직후와 저장 기록에서 같은 품질 지표로 표현 강도를 정한다.
function verdictFor(
  r: DisplayResult,
  gender: VerdictGender | null,
  profile: StylingProfile | null,
  analysis?: SharedAdvice["analysis"],
): string {
  return verdictTextFor({
    score: r.score ?? 0,
    reliableCapture: reliableVerdictCapture(r, analysis),
    gender,
    measurementId: r.measurementId,
    analysis, profile,
  });
}

// 철회 직후에는 서버 재조회 전에도 기존 측정의 규칙 점수만 사용한다.
function withoutAi<T extends CheckRecord | DisplayResult>(record: T): T {
  if (record.enhancedScore != null || ("visionStatus" in record && ["ready", "partial"].includes(record.visionStatus))) {
    record = { ...record, enhancedScore: null, categoryScores: null };
  }
  const evaluation = record.evaluation;
  if (!evaluation?.scoring) return record;
  const { ruleScore, configVersion, scoringVersion } = evaluation.scoring;
  const restored = { ...evaluation, score: ruleScore, scoring: ruleOnlyScore(ruleScore, configVersion, scoringVersion) };
  delete restored.analysisKey;
  return { ...record, score: ruleScore, evaluation: restored };
}

function sameEngine(a: CheckRecord | DisplayResult, b: CheckRecord | DisplayResult) {
  return scoringIdentity(a.evaluation?.scoring) === scoringIdentity(b.evaluation?.scoring) &&
    a.scoreKind === b.scoreKind && a.algorithmVersion === b.algorithmVersion &&
    a.evaluation?.modelVersion === b.evaluation?.modelVersion &&
    a.evaluation?.calibrationVersion === b.evaluation?.calibrationVersion &&
    a.evaluation?.engine === b.evaluation?.engine &&
    (a.evaluation?.engine !== "vnext" || a.evaluation.calibrationChecksum === b.evaluation?.calibrationChecksum);
}

function statusLabel(r: DisplayResult): string {
  const scoring = r.evaluation?.scoring;
  if (scoring) return "규칙 기반 점수 · " + (scoring.vlmStatus === "partial" || scoring.vlmStatus === "unassessable"
    ? "AI가 다 확인하기 어려워 기본 점수를 유지했어요." : "기존 평가 방식으로 산정했어요.");
  const kind =
    r.scoreKind === "learned"
      ? "학습형 모델 점수 · 검증된 모델이 산정한 대표 점수"
      : r.scoreKind === "enhanced"
        ? "느좋력 · 헤어·스타일·분위기 포함"
        : r.scoreKind === "legacy"
          ? "이전 방식으로 계산된 기록"
          : "기본 분석 점수 · 얼굴 조화·피부 표현만";
  return (
    kind +
    (r.confidence < CONFIG.confidence.normalMin ? " · 낮은 측정 품질" : "")
  );
}

/** 개인 컨디션은 느좋력과 별도 지표다 (평소=75). */
function conditionLabel(r: DisplayResult): string | null {
  if (!isNum(r.conditionScore)) return null;
  const delta = Math.round(r.conditionScore - 75);
  return `개인 컨디션 ${Math.round(r.conditionScore)}점 (평소 대비 ${delta > 0 ? "+" : ""}${delta})`;
}

function fmtTime(d: Date): string {
  const h = d.getHours();
  const m = d.getMinutes();
  return (h < 12 ? "오전 " : "오후 ") + (h % 12 || 12) + ":" + String(m).padStart(2, "0");
}
function slotOf(d: Date): Slot {
  return d.getHours() < 12 ? "morning" : "evening";
}
function dateLabel(dateKey: string): string {
  const d = new Date(`${dateKey}T00:00:00`);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 결과 상단 날짜: "12월 26일 토요일 · 오늘" (과거 기록은 날짜만) */
function resultWhenLabel(dateKey: string, todayKey: string): string {
  const d = new Date(`${dateKey}T00:00:00`);
  const weekday = ["일", "월", "화", "수", "목", "금", "토"][d.getDay()];
  const base = `${d.getMonth() + 1}월 ${d.getDate()}일 ${weekday}요일`;
  return dateKey === todayKey ? `${base} · 오늘` : base;
}

/** 최근 기록 상대 날짜: 오늘/어제/그 외 M/D */
function relativeDayLabel(dateKey: string, todayKey: string): string {
  const diff = dayDiff(dateKey, todayKey);
  if (diff === 0) return "오늘";
  if (diff === 1) return "어제";
  return dateLabel(dateKey);
}

/** 점수 바 (목업 .bar): 0에서 점수 너비까지 채워진다 */
function ScoreBar({ score }: { score: number }) {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const raf = requestAnimationFrame(() =>
      setWidth(clamp(score, 0, 100)),
    );
    return () => cancelAnimationFrame(raf);
  }, [score]);
  return (
    <div
      className="hr-bar"
      role="img"
      aria-label={`느좋력 ${score}점 (100점 만점)`}
    >
      <i style={{ width: `${width}%` }} />
    </div>
  );
}

function EvaluationDetails({ value }: { value: VNextAggregateResult }) {
  // VNext 상세 표시는 기존 계약대로 평가 범위·종합·카테고리 가중치·
  // 산정 방식·신뢰도를 함께 보여준다. 중복 근거 문구만 제거한다.
  return <div style={{ marginTop: 10 }}>
    <p className="evidence">평가 범위 {Math.round(value.coverage * 100)}% · {value.partial || value.calibratedScore == null
      ? "종합 평가 어려움" : `종합 ${Math.round(value.calibratedScore)}점`}</p>
    {(Object.keys(CATEGORY_WEIGHTS) as (keyof typeof CATEGORY_WEIGHTS)[]).map(cat => {
      const catScore = value.categories[cat].score;
      return <div key={cat} style={{ borderTop: "1px solid var(--line, #ddd)", paddingTop: 8, marginTop: 8 }}>
        <b>{CATEGORY_LABELS[cat]} · {Math.round(CATEGORY_WEIGHTS[cat] * 100)}%</b>
        <span> {catScore == null ? "평가 어려움" : `${Math.round(catScore)}점`}</span>
        {catScore != null && <ScoreBar score={catScore} />}
        {value.evaluations.filter(e => e.categoryId === cat && e.status === "available").map((e, i) => {
          const def = METRIC_REGISTRY.find(m => m.metricId === e.metricId && m.categoryId === cat);
          if (!def || (e.score != null && (!isNum(e.score) || e.score < 0 || e.score > 100))) return null;
          const label = def.label;
          const evidence = [...new Set([...e.observations.filter(userEvidence), ...e.limitations.filter(userLimitation)])].join(" · ");
          return e.score == null ? <p key={e.metricId} className="evidence">{label} · 평가 어려움{evidence ? ` · ${evidence}` : ""}</p>
            : <CauseBar key={e.metricId} name={label}
              pctText={`${Math.round(e.score)}점`} widthPct={e.score} tone={i}
              evidence={[e.provenance === "worker" ? "학습형 추정" : "기기 측정",
                ...(evidence ? [evidence] : [])].join(" · ")} />;
        })}
      </div>;
    })}
  </div>;
}

// 기본 Rule의 face/skin만 대응한다. VNext의 다른 지표와 AI 항목은 합산하지 않는다.
const ruleTopics: Record<string, string> = {
  facial_balance: "눈꼬리·볼·턱의 좌우 배치",
  contour_harmony: "턱선과 배경의 밝기 차이",
  skin_tone_presentation: "양 볼의 색 균일도와 붉은 영역",
  skin_texture_presentation: "피부 질감과 부분적인 색 차이",
};

function ruleEvidence(display: DisplayResult, key: NeujohCategoryKey, technical = false) {
  if (display.evaluation?.engine !== "basic" || (key !== "harmony" && key !== "skin")) return null;
  const category = key === "harmony" ? "face" : "skin";
  const metrics = (display.evaluation.adviceMetrics ?? []).filter(metric =>
    metric.categoryId === category && isNum(metric.score) && metric.score >= 0 && metric.score <= 100 &&
    isNum(metric.reliability) && metric.reliability >= 0 && metric.reliability <= 1 &&
    METRIC_REGISTRY.some(def => def.metricId === metric.metricId && def.categoryId === category &&
      def.source === metric.source && def.status === "available" && metric.visibility === "observed" && metric.featureRefs?.length &&
      metric.featureRefs.every(ref => def.requiredFeatures.includes(ref))));
  return metrics.map(metric => {
    const label = ruleTopics[metric.metricId] ?? METRIC_REGISTRY.find(def => def.metricId === metric.metricId)!.label;
    if (technical) return <p key={metric.metricId} className="evidence">{label} {Math.round(metric.score!)}점</p>;
    const reliable = metric.reliability >= 0.5;
    const point = metric.score! > VNEXT_REFERENCE_SCORE ? "잘된 점" :
      metric.score! < VNEXT_REFERENCE_SCORE ? "개선 여지" : null;
    return <p key={metric.metricId} className="evidence">
      {reliable && point && <b className="hr-point" data-point={point}>{point}</b>}
      {label}{!reliable ? " · 측정이 불확실해 참고만 해줘." :
        point === "개선 여지" ? "에서 점수가 낮았어." : point === "잘된 점" ? "에서 점수가 높았어." : ""}
    </p>;
  });
}

// 과거 기록과 혼합 근거는 항목에 재귀속하지 않고 원문을 따로 보여준다.
function hasCategoryEvidence(key: string, item: { scope?: string }) {
  return item.scope === key;
}

function VerdictPhoto({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : (
    <figure className="hr-verdict-photo" aria-label="밈 사진">
      <img src={src} alt="밈 사진" onError={() => setFailed(true)} />
    </figure>
  );
}

function CauseBar({
  name,
  pctText,
  widthPct,
  evidence,
  children,
  tone,
}: {
  name: string;
  pctText: string;
  widthPct: number | null;
  evidence?: string;
  children?: React.ReactNode;
  tone?: number;
}) {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (widthPct == null) return;
    const raf = requestAnimationFrame(() => setWidth(clamp(widthPct, 0, 100)));
    return () => cancelAnimationFrame(raf);
  }, [widthPct]);
  return (
    <div className="cause">
      <div className="cause-head">
        <span className="cause-name">{name}</span>
        <span className="cause-pct">{pctText}</span>
      </div>
      {widthPct != null && <div className="bar" role="progressbar" aria-label={name}
        aria-valuenow={clamp(widthPct, 0, 100)} aria-valuetext={pctText}>
        <div
          className={"bar-fill" + (tone ? ` tone-${tone}` : "")}
          style={{ width: `${width}%` }}
        />
      </div>}
      {evidence && <p className="evidence">{evidence}</p>}
      {children}
    </div>
  );
}

const ALARM_SLOTS: Record<AlarmSlot, [number, number]> = {
  morning: [7, 11],
  day: [12, 17],
  night: [20, 24],
};
const ALARM_LABELS: Record<AlarmSlot, string> = {
  morning: "아침 7–11시",
  day: "낮 12–17시",
  night: "밤 20–24시",
};

const VIBE_OPTIONS = [
  "청순하게",
  "또렷하게",
  "차분하게",
  "화사하게",
  "세련되게",
  "자연스럽게",
];
const OCCASION_OPTIONS = ["데이트", "학교", "출근", "친구와 약속", "격식 있는 자리", "일상"];
// 성별 필수: 남성/여성만. 기타·미설정·건너뛰기는 없다.
const GENDER_OPTIONS: { value: VerdictGender; label: string }[] = [
  { value: "male", label: "남성" },
  { value: "female", label: "여성" },
];
const MAKEUP_OPTIONS: { value: MakeupPreference; label: string }[] = [
  { value: "none", label: "메이크업 추천 안 받기" },
  { value: "minimal", label: "가볍게만" },
  { value: "regular", label: "평소처럼" },
  { value: "unspecified", label: "상관없어요" },
];
/** 성별 선택 시 제안하는 기본 관심 영역 (수정 가능, 색상·강제 없음) */
function suggestedCategories(gender: VerdictGender): string[] {
  // 기본 선호 제안일 뿐, 명시 선호가 항상 우선한다. 점수 가감점 없음.
  return gender === "male"
    ? ["hair", "skin", "grooming", "fashion"]
    : ["hair", "skin", "makeup", "lip", "fashion"];
}
function emptyProfile(): StylingProfile {
  return {
    genderPreference: "unspecified",
    preferredVibes: [],
    preferredCategories: [],
    excludedCategories: [],
    makeupPreference: "unspecified",
    availableTimeSeconds: null,
    onboardingDone: false,
    categoryFeedback: {},
  };
}
type MainTab = "home" | "history" | "my";

function adviceFailureMessage(code: string, status: number | null): string {
  if (code === "SNAPSHOT_EXPIRED" || code === "SNAPSHOT_CHANGED" || code === "SNAPSHOT_MISMATCH") {
    return "평가 정보를 다시 확인해야 해요. 홈에서 사진을 다시 체크해주세요.";
  }
  if (code === "UNAUTHORIZED" || status === 401) return "로그인 후 다시 체크해주세요.";
  if (code === "INVALID_IMAGE" || code === "PAYLOAD_TOO_LARGE" || status === 413) {
    return "사진을 다시 찍거나 다른 사진을 선택해주세요.";
  }
  if (code === "COST_DAILY_LIMIT_EXCEEDED") return "오늘의 AI 맞춤 이용 한도에 도달했어요. 내일 다시 이용해주세요.";
  if (code === "COST_MONTHLY_LIMIT_EXCEEDED" || code === "COST_PROVIDER_QUOTA_EXCEEDED") {
    return "AI 맞춤 이용 한도에 도달했어요. 지금은 기본 분석을 확인해주세요.";
  }
  if (code === "PROVIDER_REFUSAL" || code === "PROVIDER_CONTENT_FILTERED") {
    return "이 사진은 AI 맞춤 분석이 어려워요. 다른 사진을 선택해주세요.";
  }
  if (code === "NETWORK_ERROR" || code === "PROVIDER_NETWORK_ERROR") {
    return "네트워크 연결을 확인한 후 다시 체크해주세요.";
  }
  if (status === 429 || code === "PROVIDER_RATE_LIMITED" || code === "COST_RATE_LIMIT_EXCEEDED" ||
      code === "COST_CONCURRENCY_LIMIT_EXCEEDED" || code === "VISION_IN_PROGRESS") {
    return "분석 요청이 많아요. 잠시 후 다시 체크해주세요.";
  }
  if (status === 504 || code === "PROVIDER_TIMEOUT") {
    return "분석 시간이 초과됐어요. 잠시 후 다시 체크해주세요.";
  }
  if (code === "RESPONSE_SCHEMA_MISMATCH" || code === "OUTPUT_TRUNCATED" || code === "INVALID_JSON" ||
      code === "SCHEMA_VALIDATION_FAILED" ||
      code === "SEMANTIC_VALIDATION_FAILED" || code === "SEMANTIC_SCORE_MISMATCH" || code === "VISION_INVALID_OUTPUT") {
    return "AI 분석 결과를 확인할 수 없어요. 기본 분석을 확인하거나 나중에 다시 체크해주세요.";
  }
  return "지금은 AI 맞춤 분석을 이용하기 어려워요. 기본 분석을 확인해주세요.";
}

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<MainTab>("home");
  // JWT가 없으면 회원 기록과 분리된 무료 체험 세션으로 시작한다.
  const [guestSession] = useState(() => isGuestSession(
    (globalThis as { __OEMO_CONFIG__?: { authMode?: string; staging?: boolean } })
      .__OEMO_CONFIG__ ?? null,
    (() => {
      try {
        return Boolean(window.localStorage.getItem("oemocekeu.accessToken"));
      } catch {
        return false;
      }
    })(),
  ));
  const [justSignedIn, setJustSignedIn] = useState(false);
  const [trialBinding, setTrialBinding] = useState<string>();
  useEffect(() => {
    if (guestSession) return;
    try {
      if (sessionStorage.getItem("oemo-login-complete") !== "1") return;
      sessionStorage.removeItem("oemo-login-complete");
      setJustSignedIn(true);
      const binding = sessionStorage.getItem("oemo-trial-binding");
      sessionStorage.removeItem("oemo-trial-binding");
      if (binding) setTrialBinding(binding);
    } catch { /* 저장소가 차단된 환경 */ }
  }, [guestSession]);
  const signup = useRef<HTMLDialogElement>(null);
  const [automaticSignup, setAutomaticSignup] = useState(false);
  // showModal 성공 여부를 반환한다. TrialEnd는 성공한 경우에만 표시
  // 완료를 기록하고, 실패하면 기록 없이 재시도할 수 있다.
  const showSignup = useCallback((automatic: boolean): boolean => {
    const dialog = signup.current;
    if (!dialog) return false;
    // 수동으로 이미 열린 다이얼로그는 자동 표시 성공이 아니다. true를
    // 반환하면 TrialEnd가 자동 표시 완료로 기록해 이후 자동 팝업이
    // 영원히 오지 않는다. 닫힌 뒤 하단 상태에서 다시 시도한다.
    if (dialog.open) return false;
    try {
      setAutomaticSignup(automatic);
      dialog.showModal();
      return dialog.open;
    } catch {
      return false;
    }
  }, []);
  const openSignup = useCallback(() => { showSignup(false); }, [showSignup]);
  const showTrialSignup = useCallback(() => showSignup(true), [showSignup]);
  // 65초 UI 대기가 먼저 끝난 게스트 요청의 경계 화해 상태. 서버 terminal
  // 확인은 기존 guestStatus polling을 재사용하고 Luna를 다시 호출하지 않는다.
  const [guestReconcile, setGuestReconcile] = useState<GuestReconcileRequest | null>(null);
  const trial = useQuery({
    queryKey: ["guestStatus"],
    enabled: guestSession || !!trialBinding,
    queryFn: ({ signal }) => guestApi.guestStatus({ binding: trialBinding }, { signal }),
    retry: false,
    gcTime: 0,
    refetchInterval: query => {
      const state = query.state.data?.state;
      if (state === "running") return 3000;
      // 경계 완료 대기 중에는 available/uncertain/completed(복원본 없음)도
      // 같은 guestStatus 조회로 terminal을 확인한다.
      if (guestReconcile && Date.now() < guestReconcile.pollUntil &&
          (state !== "completed" || !query.state.data?.recovered)) return 3000;
      return false;
    },
  });
  const openSignupRef = useRef(openSignup);
  openSignupRef.current = openSignup;
  const trialRefetchRef = useRef<(() => Promise<unknown>) | null>(null);
  const trialRef = useRef<typeof trial.data>(undefined);
  trialRef.current = trial.data;
  trialRefetchRef.current = trial.refetch;
  // 서버 claim 도입 전 로컬에만 남은 Rule 소비 기록을 서버로 이관한다.
  // 이관 전까지 blockNewCheck가 로컬 값을 보조로 읽는다.
  const ruleMigrationRef = useRef(false);
  useEffect(() => {
    if (!guestSession || ruleMigrationRef.current || !trial.data ||
        trial.data.state !== "available" || trial.data.ruleMeasurementId) return;
    let legacy: string | null = null;
    try { legacy = window.localStorage.getItem("oemo-guest-rule-consumed"); } catch { return; }
    if (!legacy) return;
    ruleMigrationRef.current = true;
    void guestApi.guestClaimRule({
      binding: trial.data.binding, epoch: trial.data.epoch, measurementId: legacy,
      imageSha256: null, visionImageSha256: null,
    }).then(() => {
      try { window.localStorage.removeItem("oemo-guest-rule-consumed"); } catch {}
      void trial.refetch();
    }).catch(() => { ruleMigrationRef.current = false; });
  }, [guestSession, trial.data, trial.refetch]);
  const data = useQuery({
    queryKey: ["checks"],
    queryFn: ({ signal }) => api.listChecks({ limit: 60 }, { signal }),
    enabled: !guestSession,
    refetchInterval: query => query.state.data?.pending?.length ? 3000 : false,
  });
  const withdrawalEpoch = useRef(0);
  const [comparisonEpoch, setComparisonEpoch] = useState(0);
  const [extraChecks, setExtraChecks] = useState<CheckRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    setExtraChecks([]);
    setNextCursor(data.data?.nextCursor ?? null);
  }, [data.data]);
  const [historyVisible, setHistoryVisible] = useState(5);
  // 촬영 시점의 동의를 고정한다. 자동 저장된 Rule 행도 확정 전에는 목록에서 숨긴다.
  const [pendingAi, setPendingAi] = useState<string | null>(null);
  const settling = useRef<string | null>(null);
  const checks = useMemo(() => {
    const seen = new Set<string>();
    const pendingDates = new Set(data.data?.pending?.map(item => item.dateKey));
    return [...(data.data?.checks ?? []), ...extraChecks].filter((c) => {
      if (pendingDates.has(c.dateKey)) return false;
      if (seen.has(c.dateKey)) return false;
      seen.add(c.dateKey);
      return true;
    });
  }, [data.data, extraChecks]);
  const [toastMsg, setToastMsg] = useState("");
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(""), 3400);
  }, []);

  useEffect(() => {
    trackAnalytics("app_open", { guest: guestSession });
    // 최초 1회만 (guest 판정은 마운트 시점 고정)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const epoch = withdrawalEpoch.current;
      const page = await api.listChecks({ limit: 60, cursor: nextCursor });
      if (epoch !== withdrawalEpoch.current) return;
      setExtraChecks((prev) => [...prev, ...page.checks]);
      setNextCursor(page.nextCursor);
    } catch {
      // 커서를 유지해 같은 위치에서 다시 시도할 수 있게 한다
      toast("이전 기록을 불러오지 못했어요. 네트워크를 확인하고 다시 시도해주세요");
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, toast]);
  const settings = data.data?.settings;

  const [cameraError, setCameraError] = useState<{
    title: string;
    body: string;
    code?: string;
    policyBlocked?: boolean;
    retryable?: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  // state closure만으로는 같은 tick의 중복 호출을 막지 못해 ref로도 가드한다
  const busyRef = useRef(false);
  const [scanning, setScanning] = useState(false);

  const [session, setSession] = useState<{
    result: DisplayResult;
    extraction: Extraction | null;
    imgUrl: string;
    saved: boolean;
    saveError: string | null;
    pendingSave: Parameters<typeof api.evaluateCheck>[0] | null;
    latencyMs: number | null;
    ablation: Record<string, number | null> | null;
    advice: AppearanceAdvice | null;
    imageBase64: string | null;
    signedSnapshot?: string;
    snapshotInput?: Parameters<typeof api.evaluateCheck>[0];
    snapshotProfile?: string;
    stylingOnly: boolean;
    featureValues: Record<string, number>;
    measurementId: string;
    keptExisting: boolean;
    /** 날짜 불명 사진: 오늘 기록 자동 반영 금지, 명시 저장 대기 */
    awaitingSaveConfirm: boolean;
  } | null>(null);
  const sessionRef = useRef<typeof session>(null);
  sessionRef.current = session;
  // 서버 AI 맞춤 설정 여부. config가 없는 환경(플랫폼 내장 분석)은 설정된 것으로 본다.
  const visionConfig = (globalThis as {
    __OEMO_CONFIG__?: { visionConfigured?: boolean; visionMaxEdge?: number };
  }).__OEMO_CONFIG__;
  const visionConfigured = visionConfig?.visionConfigured !== false;
  // 기존 동의 키는 유지하고, 새 분석을 실행할지 여부는 별도 설정으로 관리한다.
  const [visionConsent, setVisionConsent] = useState(() => {
    if (guestSession) return false;
    try {
      return window.localStorage.getItem("oemo-vision-consent") === "1";
    } catch {
      return false;
    }
  });
  const [aiEnabled, setAiEnabled] = useState(() => {
    try {
      return window.localStorage.getItem("oemo-ai-enabled") !== "0";
    } catch {
      return true;
    }
  });
  const aiOn = visionConfigured && visionConsent && aiEnabled;
  const [confirmWithdrawal, setConfirmWithdrawal] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const captureSeqRef = useRef(0);
  const toggleAi = useCallback((next: boolean) => {
    setAiEnabled(next);
    if (next) setVisionConsent(true);
    if (guestSession) return;
    try {
      if (next) window.localStorage.setItem("oemo-vision-consent", "1");
      window.localStorage.setItem("oemo-ai-enabled", next ? "1" : "0");
    } catch {
      /* 저장 실패 시 세션 내 설정으로만 유지 */
    }
  }, [guestSession]);
  // 스타일링 세션: 수정 전 결과 (기기 메모리에서만, 기준선 미반영)
  const [stylingBefore, setStylingBefore] = useState<{
    result: DisplayResult;
    imgUrl: string;
    score: number | null;
    featureValues: Record<string, number>;
    adviceSummary: string | null;
  } | null>(null);
  const [content, setContent] = useState<{
    measurementId: string; analysis: SharedAdvice["analysis"]; busy: boolean; error: string | null;
    diagnostics?: ApiResponse<typeof api, "analyzeContent"> & { totalMs: number };
  } | null>(null);
  const [vlmFailure, setVlmFailure] = useState<{
    code: string; category: string; status: number | null; providerStatus: number | null;
    stage: string; issues?: { code: string; path: string }[]; requestId?: string;
  } | null>(null);
  const adviceRequest = useRef<AbortController | null>(null);
  const [pageSuspended, setPageSuspended] = useState(false);
  const withdrawal = useRef(false);
  const refreshedSnapshot = useRef<{ original: string; profile: string; token: string; revision: number } | null>(null);
  const cancelAdvice = useCallback(() => {
    adviceRequest.current?.abort();
    adviceRequest.current = null;
  }, []);
  const [satisfaction, setSatisfaction] = useState<string | null>(null);
  // 공유 미리보기: 얼굴 사진 포함 여부를 사용자가 고른 뒤에만 공유한다
  const [shareOpen, setShareOpen] = useState(false);
  const [shareIncludePhoto, setShareIncludePhoto] = useState(false);
  // 공유 카드 포맷: 9:16 스토리(기본) / 1:1 피드 (shareCard.ts spec)
  const [shareFormat, setShareFormat] = useState<ShareCardFormat>("story-9x16");
  // 선택적 스타일 맥락 (필수 아님)
  const [occasion, setOccasion] = useState<string | null>(null);
  const [makeupState, setMakeupState] = useState<boolean | null>(null);
  const [desiredStyle, setDesiredStyle] = useState<string | null>(null);
  const [referenceUrl, setReferenceUrl] = useState<string | null>(null);
  const referenceRef = useRef<HTMLInputElement | null>(null);
  const pendingStylingRef = useRef(false);
  const contextRef = useRef({ occasion, makeupState, desiredStyle, referenceUrl });
  contextRef.current = { occasion, makeupState, desiredStyle, referenceUrl };
  // preference 비교용 최근 사진 2장 (기기 메모리에서만 유지, 서버 전송 없음)
  const [prefPhotos, setPrefPhotos] = useState<
    { imgUrl: string; features: Record<string, number> }[]
  >([]);
  const [prefConsent, setPrefConsent] = useState(false);
  const prefModel = useQuery({
    queryKey: ["preferenceModel"],
    queryFn: () => api.getPreferenceModel({}),
    enabled: !guestSession,
  });
  /* ---------- 개인화 프로필 / 온보딩 ---------- */
  const profileQuery = useQuery({
    queryKey: ["stylingProfile"],
    queryFn: () => profileApi.getProfile(),
    retry: false,
    enabled: !guestSession,
  });
  const profile = profileQuery.data?.profile ?? null;
  const advicePreferences = JSON.stringify(profile);
  const profileRef = useRef<StylingProfile | null>(null);
  profileRef.current = profile;
  /* 성별 필수 게이트: 남성/여성만, 첫 체크 전 1회 선택.
   * 기존 male/female은 유지, custom/unspecified·미설정은 다음 체크
   * 전 bottom sheet에서 1회 재선택한다. 선택은 프로필에 저장하고
   * 기기에도 기억해 재방문 시 반복 묻지 않는다. 기록은 보존된다.
   * 사진에서 성별을 추론하지 않는다. MY에서 언제든 바꿀 수 있다. */
  const [localGender, setLocalGender] = useState<VerdictGender | null>(() => {
    try {
      const v = window.localStorage.getItem("oemo-gender");
      return v === "male" || v === "female" ? v : null;
    } catch {
      return null;
    }
  });
  const profileGender = profile?.genderPreference === "male" || profile?.genderPreference === "female"
    ? profile.genderPreference : null;
  const effectiveGender = profileGender ?? localGender;
  // 회원 프로필을 확인할 수 없으면 기기에 남은 이전 선택으로 호칭을 정하지 않는다.
  const verdictGender = guestSession ? localGender : profileGender;
  const genderRef = useRef<VerdictGender | null>(null);
  genderRef.current = effectiveGender;
  const [genderSheetOpen, setGenderSheetOpen] = useState(false);
  const pendingCheckRef = useRef<(() => void) | null>(null);
  const blockNewCheck = useCallback(() => {
    // Owner Decision B: 소비 후에는 Rule 재촬영·사진 재선택·AI 신규
    // 분석을 모두 막는다. 동일 결과 열람·복원은 이 게이트를 거치지 않는다.
    const decision = guestNewCheckDecision({
      guest: guestSession,
      ruleConsumedMeasurementId: guestSession
        ? trial.data?.ruleMeasurementId ?? (() => {
            try { return window.localStorage.getItem("oemo-guest-rule-consumed"); }
            catch { return null; }
          })()
        : null,
      state: trial.isError ? null : trial.data?.state,
      adviceRunning: !!adviceRequest.current,
      reconciling: !!guestReconcile?.awaitingBoundary &&
        Date.now() < guestReconcile.pollUntil,
    });
    if (decision === "allow") return false;
    if (decision === "signup") {
      openSignup();
    } else if (decision === "running") {
      toast("AI 분석 중이에요. 홈에서 결과를 확인할 수 있어요.");
    } else {
      void trial.refetch();
      toast("무료 체험 상태를 확인하고 있어요. 잠시 후 다시 눌러주세요.");
    }
    return true;
  }, [guestSession, trial.data?.state, trial.data?.ruleMeasurementId, trial.isError, trial.refetch,
    guestReconcile, openSignup, toast]);
  const requireGender = useCallback(
    (action: () => void) => {
      if (blockNewCheck()) return;
      if (genderRef.current) {
        action();
        return;
      }
      if (profileQuery.isPending && !guestSession) {
        toast("잠시만요, 설정을 불러오는 중이에요");
        return;
      }
      pendingCheckRef.current = action;
      setGenderSheetOpen(true);
    },
    [guestSession, profileQuery.isPending, toast, blockNewCheck],
  );
  // 같은 측정은 목록의 순서나 페이지 경계에 영향을 받지 않는다.
  function verdictForRecordAt(index: number) {
    const row = checks[index];
    return row ? verdictOf(fromRecord(row)) : null;
  }
  // 결과·복사·공유에서 판독이 어려운 사진을 셀카 추천으로 표시하지 않는다.
  function forecastFor(r: DisplayResult) {
    if (!reliableVerdictCapture(r, analysisFor(r))) return null;
    return selfieForecast({
      score: r.score,
      conditionScore: r.conditionScore,
      lightingQuality: r.lightingQuality,
      poseQuality: r.poseQuality,
      confidence: r.confidence,
    });
  }

  function analysisFor(r: DisplayResult) {
    if (r.measurementId === display?.measurementId && r.revision === display?.revision) return sharedAdvice.analysis;
    const index = recordAnalyses.findIndex(row => row.measurementId === r.measurementId && row.revision === r.revision);
    return rowAnalyses[index]?.data?.analysis ?? null;
  }

  function verdictOf(r: DisplayResult): string {
    const analysis = analysisFor(r);
    if (r.measurementId === pendingAi || (r.evaluation?.analysisKey && !analysis)) return "";
    return verdictFor(r, verdictGender, profile, analysis);
  }
  const [profileDraft, setProfileDraft] = useState<StylingProfile>(() =>
    emptyProfile(),
  );
  const profileDraftDirtyRef = useRef(false);
  useEffect(() => {
    if (profile && !profileDraftDirtyRef.current) setProfileDraft(profile);
  }, [profile]);
  const silentProfileSaveRef = useRef(false);
  const saveProfileMutation = useMutation({
    mutationFn: (next: StylingProfile) => profileApi.saveProfile(next),
    onSuccess: (out, next) => {
      profileDraftDirtyRef.current = false;
      queryClient.setQueryData(["stylingProfile"], {
        profile: out.profile ?? next,
      });
      if (!silentProfileSaveRef.current) toast("저장했어요");
      silentProfileSaveRef.current = false;
    },
    onError: () =>
      toast("취향 저장에 실패했어요. 네트워크를 확인하고 다시 시도해주세요"),
  });
  /** 성별 선택 즉시 진행: 저장은 백그라운드, 대기 중이던 체크를 바로 실행 */
  const chooseGender = useCallback(
    (gender: VerdictGender) => {
      setLocalGender(gender);
      genderRef.current = gender;
      try {
        window.localStorage.setItem("oemo-gender", gender);
      } catch { /* 세션 내 상태로만 유지 */ }
      const base = profileRef.current;
      const next: StylingProfile = {
        ...(base ?? emptyProfile()),
        genderPreference: gender,
        // 명시 선호가 있으면 그대로, 없을 때만 성별 기본 제안 적용
        preferredCategories: base?.preferredCategories?.length
          ? base.preferredCategories
          : suggestedCategories(gender),
        onboardingDone: true,
      };
      queryClient.setQueryData(["stylingProfile"], { profile: next });
      if (!guestSession) {
        silentProfileSaveRef.current = true;
        saveProfileMutation.mutate(next);
      }
      setGenderSheetOpen(false);
      const pending = pendingCheckRef.current;
      pendingCheckRef.current = null;
      pending?.();
    },
    [guestSession, queryClient, saveProfileMutation],
  );
  const submitFeedback = useCallback(
    async (category: string, kind: RecommendationFeedbackKind) => {
      try {
        await profileApi.submitRecommendationFeedback({ category, kind });
        void queryClient.invalidateQueries({ queryKey: ["stylingProfile"] });
        return true;
      } catch {
        toast("피드백 저장에 실패했어요. 다시 시도해주세요");
        return false;
      }
    },
    [queryClient, toast],
  );
  const [viewingId, setViewingId] = useState<number | null>(null);
  const resultRef = useRef<HTMLElement | null>(null);
  // 홈/결과는 별도 화면이다. 새 세션 결과가 나오면 결과 화면을 열고,
  // 결과 상단 "홈"으로 돌아가면 세션은 유지한 채 홈을 보여준다.
  const [resultOpen, setResultOpen] = useState(true);

  // 카메라 환경 진단: 성공 기준은 팝업 표시가 아니라 스트림 확보와
  // preview 재생이다. 정책 차단 여부 등은 실패 후 원인 구분에만 쓴다.
  const cameraEnv = useMemo(() => detectCameraEnvironment(), []);
  const secureCamera = cameraEnv.secureContext && cameraEnv.mediaDevicesSupported;
  const [cameraState, setCameraState] = useState<CameraState>("IDLE");
  const [cameraHint, setCameraHint] = useState("");
  const [diagnostics, setDiagnostics] = useState<CameraDiagnostics | null>(
    () => loadDiagnostics(),
  );
  const [modelDiagnostics, setModelDiagnostics] =
    useState<ModelDiagnostics | null>(() => loadModelDiagnostics());
  const [imageInputInfo, setImageInputInfo] = useState<ImageInputInfo | null>(
    null,
  );
  // 모델 로딩/분석 실패 시 촬영한 사진을 세션 메모리에 보관해
  // 같은 사진으로 재시도할 수 있게 한다 (서버 전송·저장 없음).
  const [analysisError, setAnalysisError] = useState<{
    title: string;
    body: string;
    code: string;
    retryable: boolean;
    imgUrl: string;
  } | null>(null);
  const pendingCanvasRef = useRef<{
    canvas: HTMLCanvasElement;
    stylingOnly: boolean;
  } | null>(null);
  const cameraGenRef = useRef(0);

  const sessionMeasurementId = session?.measurementId ?? null;
  useEffect(() => {
    if (sessionMeasurementId) setResultOpen(true);
  }, [sessionMeasurementId]);
  // 카메라/분석 오류는 홈의 재시도 버튼과 함께 보여준다
  useEffect(() => {
    if (cameraError || analysisError) setResultOpen(false);
  }, [cameraError, analysisError]);

  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["checks"] }),
    [queryClient],
  );

  const saveMutation = useMutation({
    mutationFn: (args: Parameters<typeof api.evaluateCheck>[0]) => api.evaluateCheck(args),
    onSuccess: ({ check, keptExisting, preview }) => {
      if (!preview && !keptExisting && check.measurementId &&
          (check.visionStatus === "pending" || check.visionStatus === "running")) {
        const pending = { measurementId: check.measurementId, revision: check.revision, dateKey: check.dateKey };
        queryClient.setQueryData<typeof data.data>(["checks"], prev => prev && ({
          ...prev, checks: prev.checks.filter(row => row.dateKey !== check.dateKey),
          pending: [...(prev.pending ?? []).filter(row => row.dateKey !== check.dateKey), pending],
        }));
      }
      void invalidate();
    },
    onError: () => {},
  });
  const deleteMutation = useMutation({
    mutationFn: (id: number) => api.deleteCheck({ id }),
    onSuccess: (_, id) => {
      void invalidate();
      if (checks.find(c => c.id === id)?.measurementId === sessionRef.current?.measurementId) {
        captureSeqRef.current++;
        cancelAdvice();
        setVlmFailure(null);
        setSession(null);
        setContent(null);
      }
      toast("기록을 삭제했어요");
    },
    onError: () => toast("삭제에 실패했어요. 다시 시도해주세요"),
  });
  const resetMutation = useMutation({
    mutationFn: () => api.resetChecks({}),
    onSuccess: () => {
      void invalidate();
      captureSeqRef.current++;
      cancelAdvice();
      setVlmFailure(null);
      setContent(null);
      setSession(null);
      setViewingId(null);
      toast("기록과 기준선을 초기화했어요");
    },
    onError: () => toast("초기화에 실패했어요. 다시 시도해주세요"),
  });
  const settingsMutation = useMutation({
    mutationFn: (args: { alarmEnabled: boolean; alarmSlot: AlarmSlot }) =>
      api.saveSettings(args),
    onSuccess: () => {
      void invalidate();
    },
    onError: () => toast("알림 설정 저장에 실패했어요"),
  });

  type CheckSource = "camera" | "native-capture" | "photo-library";
  const [multiFace, setMultiFace] = useState<{
    canvas: HTMLCanvasElement;
    landmarksList: Landmark[][];
    crops: string[];
    source: CheckSource;
    capturedDateKey: string | null;
    stylingOnly: boolean;
  } | null>(null);
  const runCheck = useCallback(
    async (
      canvasIn: HTMLCanvasElement,
      opts?: {
        stylingOnly?: boolean;
        source?: CheckSource;
        capturedDateKey?: string | null;
        selectedLandmarks?: Landmark[][];
      },
    ) => {
      if (blockNewCheck()) return;
      if (guestSession) setGuestReconcile(null);
      const source: CheckSource = opts?.source ?? "camera";
      const isPhoto = source === "photo-library";
      let canvas = canvasIn;
      const stylingOnly = opts?.stylingOnly ?? pendingStylingRef.current;
      pendingStylingRef.current = false;
      if (busyRef.current) {
        toast("지금 분석 중이에요. 끝나면 다시 시도해주세요");
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setAnalysisError(null);
      setCameraError(null); // 사진 입력 성공 시 이전 카메라 오류 제거
      setViewingId(null);
      setTab("home");
      const measurementId =
        typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const seq = ++captureSeqRef.current;
      setPendingAi(aiOn ? measurementId : null);
      setResultOpen(true);
      setShareOpen(false);
      cancelAdvice();
      setVlmFailure(null);
      setContent(null);
      const contextAtCapture = { ...contextRef.current };
      const imgUrl = canvas.toDataURL("image/jpeg", 0.85);
      setScanning(true);
      setSession({
        result: {
          status: "retake",
          score: null,
          visualScore: null,
          conditionScore: null,
          confidence: 0,
          categories: { puffiness: null, skin: null, fatigue: null },
          contributions: null,
          baselineDays: 0,
          highlights: [],
          improvementPoints: [],
          visualIndicators: {},
          retakeReasons: [],
          algorithmVersion: CONFIG.algorithmVersion,
          dateKey: null,
          alpha: null,
          components: null,
          weights: null,
          legacyScore: null,
          qualityOk: null,
          scoreKind: "basic",
          localScore: null,
          enhancedScore: null,
          categoryScores: null,
          skinSubScores: null,
          evaluation: null,
          measurementId,
          lightingQuality: null,
          poseQuality: null,
        },
        extraction: null,
        imgUrl,
        saved: false,
        saveError: null,
        pendingSave: null,
        latencyMs: null,
        ablation: null,
        advice: null,
        imageBase64: null,
        stylingOnly,
        featureValues: {},
        measurementId,
        keptExisting: false,
        awaitingSaveConfirm: false,
      });
      setSatisfaction(null);
      requestAnimationFrame(() =>
        resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
      try {
        const t0 = performance.now();
        let landmarks =
          opts?.selectedLandmarks ?? (await detectLandmarks(canvas));
        let originalFaceWidthPx: number | undefined;
        // 사진: 얼굴이 없거나 작으면 확대해 재검출한다 (ROI 확대).
        // 원본 얼굴 해상도는 conditions에 그대로 남겨 기준선 엄격성을
        // 유지하고, 확대본은 검출·랜드마크 안정성 확보에만 쓴다.
        if (isPhoto && !opts?.selectedLandmarks) {
          const first = landmarks[0];
          const ratio = first
            ? poseFromLandmarks(first, canvas.width, canvas.height)
                .faceWidthRatio
            : 0;
          if (landmarks.length === 0 || (landmarks.length === 1 && ratio < 0.18)) {
            const scale = Math.min(
              2.5,
              2400 / Math.max(canvas.width, canvas.height),
            );
            if (scale > 1.05) {
              const big = document.createElement("canvas");
              big.width = Math.round(canvas.width * scale);
              big.height = Math.round(canvas.height * scale);
              const bctx = big.getContext("2d");
              if (bctx) {
                bctx.imageSmoothingEnabled = true;
                bctx.imageSmoothingQuality = "high";
                bctx.drawImage(canvas, 0, 0, big.width, big.height);
                const retry = await detectLandmarks(big).catch(() => []);
                if (retry.length > 0) {
                  if (retry.length === 1 && retry[0]) {
                    originalFaceWidthPx =
                      poseFromLandmarks(retry[0], canvas.width, canvas.height)
                        .faceWidthRatio * canvas.width;
                  }
                  canvas = big;
                  landmarks = retry;
                }
              }
            }
          }
        }
        pendingCanvasRef.current = null;
        setImageInputInfo((prev) =>
          prev ? { ...prev, inferenceOk: true } : prev,
        );
        setModelDiagnostics(loadModelDiagnostics());
        // 사진 다중 얼굴: 임의로 평가하지 않고 사용자가 고르게 한다
        if (isPhoto && landmarks.length > 1 && !opts?.selectedLandmarks) {
          const crops = landmarks.map((lm) => {
            const box = poseFromLandmarks(lm, canvas.width, canvas.height).box;
            const pad = (box.x1 - box.x0) * 0.35;
            const x0 = Math.max(0, box.x0 - pad);
            const y0 = Math.max(0, box.y0 - pad);
            const w = Math.min(canvas.width - x0, box.x1 - box.x0 + pad * 2);
            const h = Math.min(canvas.height - y0, box.y1 - box.y0 + pad * 2);
            const c = document.createElement("canvas");
            c.width = 160;
            c.height = 160;
            c.getContext("2d")?.drawImage(canvas, x0, y0, w, h, 0, 0, 160, 160);
            return c.toDataURL("image/jpeg", 0.8);
          });
          setMultiFace({
            canvas,
            landmarksList: landmarks,
            crops,
            source,
            capturedDateKey: opts?.capturedDateKey ?? null,
            stylingOnly,
          });
          setSession(null);
          setScanning(false);
          return;
        }
        const extraction = extractFeatures(canvas, landmarks, {
          inputSource: isPhoto ? "photo" : "camera",
          originalFaceWidthPx,
        });
        const latencyMs = Math.round(performance.now() - t0);
        const now = new Date();
        const todayKey = dateKeyOf(now);
        const result = buildFaceScoreResult({
          visual: extraction.visual,
          measured: extraction.measured,
          quality: extraction.quality,
          history: checks.map((c) => ({
            dateKey: c.dateKey,
            slot: c.slot,
            qualityOk: c.qualityOk && !c.corrupt,
            features: c.features,
            featureSchemaVersion: c.featureSchemaVersion,
            corrupt: c.corrupt,
          })),
          todayKey,
          slot: slotOf(now),
        });
        const display = fromSession(result, todayKey, measurementId);
        // 로컬 스타일링 조언: 정량 feature z-score + 기기 내 색상 샘플만 사용
        const styleColors = sampleStyleContext(canvas, landmarks[0] ?? null, extraction.box);
        const zByFeature: Record<string, number | null> = {};
        const reliabilityByFeature: Record<string, number> = {};
        for (const [k, d] of Object.entries(result.featureDetails)) {
          zByFeature[k] = "excluded" in d ? null : d.z;
          reliabilityByFeature[k] =
            "excluded" in d ? 0 : d.reliability;
        }
        for (const [k, m] of Object.entries(extraction.measured)) {
          reliabilityByFeature[k] = m.reliability;
        }
        const advice =
          result.status === "retake"
            ? null
            : buildLocalAdvice(
                {
                  zByFeature,
                  reliabilityByFeature,
                  categories: result.categories,
                  baselineDays: result.baselineDays,
                  lightingQuality: extraction.quality.lighting,
                  shadowDiff: extraction.shadowDiff ?? null,
                  skinLocal: {
                    rednessAreaRatio:
                      extraction.skinMetrics?.rednessAreaRatio ?? null,
                    blemishAreaRatio:
                      extraction.skinMetrics?.blemishAreaRatio ?? null,
                    rednessScore: result.skinSubScores.redness,
                    blemishScore: result.skinSubScores.blemish,
                  },
                },
                styleColors,
                {
                  occasion: contextAtCapture.occasion,
                  makeup: contextAtCapture.makeupState,
                  desiredStyle: contextAtCapture.desiredStyle,
                  referenceAvailable: contextAtCapture.referenceUrl != null,
                  profile: profileRef.current
                    ? {
                        ...profileRef.current,
                        genderPreference:
                          genderRef.current ??
                          profileRef.current.genderPreference,
                      }
                    : genderRef.current
                      ? {
                          ...emptyProfile(),
                          genderPreference: genderRef.current,
                          preferredCategories: suggestedCategories(
                            genderRef.current,
                          ),
                        }
                      : null,
                },
              );
        const image = result.status === "retake" ? null : canvasToJpegBase64(canvas);
        // 채점용 JPEG와 해시는 유지하고, 긴 변이 768px를 넘는 Luna 입력만 별도로 축소한다.
        const visionImage = image && visionConfig?.visionMaxEdge === 768 && Math.max(image.width, image.height) > 768
          ? canvasToJpegBase64(canvas, 768) : image;
        const hashImage = async (data: string) => {
          const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
          const digest = await crypto.subtle.digest("SHA-256", bytes);
          return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
        };
        const imageSha256 = image && crypto.subtle ? await hashImage(image.dataBase64) : undefined;
        const visionImageSha256 = visionImage && visionImage !== image && crypto.subtle
          ? await hashImage(visionImage.dataBase64) : undefined;
        if (seq !== captureSeqRef.current) return;
        const featureValues = Object.fromEntries(
          Object.entries(extraction.measured)
            .filter(([, m]) => m.valid && isNum(m.value))
            .map(([k, m]) => [k, m.value as number]),
        );
        if (!guestSession && result.status !== "retake") {
          setPrefPhotos((prev) => [...prev.slice(-1), { imgUrl, features: featureValues }]);
        }
        if (guestSession && result.score != null) {
          // 결과 표시 전에 서버 원자 claim으로 전체 1회를 소비한다.
          // measurementId와 사진 해시만 전송한다. 확정 거부면 결과를
          // 보여주지 않는다(fail-closed). 응답 유실처럼 모호한 실패는
          // 같은 claim 재시도·상태 재조회로 복구하고, 그래도 확인이
          // 안 되면 표시 대기 결과를 기기에 보관해 재방문 시 서버
          // 소비 상태와 대조해 복원한다. 소비만 확정되고 결과를 영영
          // 못 보는 경로를 만들지 않는다.
          const trialNow = trialRef.current;
          try {
            if (!trialNow) throw Object.assign(new Error("체험 상태를 확인해주세요."), { code: "SNAPSHOT_CHANGED" });
            try {
              window.localStorage.setItem(GUEST_PENDING_RULE_KEY, JSON.stringify({
                measurementId, binding: trialNow.binding, epoch: trialNow.epoch,
                imageSha256: imageSha256 ?? null,
                visionImageSha256: visionImageSha256 ?? null,
                savedAt: Date.now(), display,
              }));
            } catch { /* 보관 실패 시에도 재시도·재조회 복구는 유지한다 */ }
            await claimGuestRuleRecovering({
              measurementId, epoch: trialNow.epoch,
              imageSha256: imageSha256 ?? null,
              visionImageSha256: visionImageSha256 ?? null,
              claim: () => guestApi.guestClaimRule({
                binding: trialNow.binding, epoch: trialNow.epoch, measurementId,
                imageSha256: imageSha256 ?? null,
                visionImageSha256: visionImageSha256 ?? null,
              }),
              status: () => guestApi.guestStatus({}),
            });
          } catch (error) {
            if (seq !== captureSeqRef.current) return;
            setSession(null);
            setPendingAi(null);
            setScanning(false);
            void trialRefetchRef.current?.();
            const code = guestClaimErrorCode(error);
            if (code === "TRIAL_USED" || code === "SNAPSHOT_CHANGED" ||
                code === "IDEMPOTENCY_CONFLICT") {
              // 확정 거부된 결과는 복원 대상이 아니다.
              try { window.localStorage.removeItem(GUEST_PENDING_RULE_KEY); } catch {}
            }
            if (code === "TRIAL_USED") openSignupRef.current();
            else if (code === "SNAPSHOT_CHANGED" || code === "IDEMPOTENCY_CONFLICT") {
              toast("무료 체험 상태를 확인하지 못했어요. 잠시 후 다시 시도해주세요.");
            } else {
              toast("연결이 불안정해 결과를 보관했어요. 잠시 후 다시 열어주세요.");
            }
            return;
          }
          if (seq !== captureSeqRef.current) return;
          try {
            window.localStorage.removeItem("oemo-guest-rule-consumed");
            window.localStorage.removeItem(GUEST_PENDING_RULE_KEY);
          } catch {}
          queryClient.setQueryData<typeof trial.data>(["guestStatus"], prev =>
            prev ? { ...prev, ruleMeasurementId: measurementId,
              ruleImageSha256: imageSha256 ?? null,
              ruleVisionImageSha256: visionImageSha256 ?? null } : prev);
        }
        setSession({
          result: display,
          extraction,
          imgUrl,
          saved: false,
          saveError: null,
          pendingSave: null,
          latencyMs,
          advice,
          imageBase64: visionImage?.dataBase64 ?? null,
          stylingOnly,
          featureValues,
          measurementId,
          keptExisting: false,
          awaitingSaveConfirm: false,
          ablation:
            result.baseline && result.status !== "retake"
              ? ablationScores(
                  result.components.geometry,
                  result.components.appearance,
                  result.components.condition,
                  result.visualImpressionScore,
                  result.baseline,
                  undefined,
                  result.localCategories,
                )
              : null,
        });
        setScanning(false);
        if (result.score == null) return;
        const pendingSave: Parameters<typeof api.evaluateCheck>[0] = {
          dateKey: todayKey,
          slot: slotOf(now),
          capturedAt: now.getTime(),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Seoul",
          algorithmVersion: ALGORITHM_VERSION,
          featureSchemaVersion: FEATURE_SCHEMA_VERSION,
          calibrationVersion: CALIBRATION_VERSION,
          modelVersion: MODEL_VERSION,
          configVersion: CONFIG_VERSION,
          measurementId,
          ...(!guestSession && { visionConsent: aiOn }),
          measured: extraction.measured,
          visual: extraction.visual,
          quality: extraction.quality,
          captureConditions: extraction.conditions,
          faceSpans: extraction.faceSpans,
          clientScore: result.score,
          imageSha256,
          visionImageSha256,
          expectedRevision: checks.find((c) => c.dateKey === todayKey)?.revision,
          expectedBaselineRevision: data.data?.baselineRevision,
        };
        if (guestSession) {
          // Owner B 소비는 결과 표시 전 서버 claim에서 이미 확정됐다.
          // 같은 measurement의 AI 업그레이드는 기존 trial 경로가 허용한다.
          setSession(prev => prev?.measurementId === measurementId ? { ...prev, snapshotInput: pendingSave } : prev);
          return;
        }
        // 날짜 불명 사진(EXIF 없음/오늘이 아님)은 오늘 기록에 자동
        // 반영하지 않는다. 결과는 보여주고 명시 저장만 받는다.
        // 저품질 측정이 정상 기록을 덮는 것은 서버 교체 정책이 막는다.
        const autoSave =
          !isPhoto || opts?.capturedDateKey === todayKey;
        try {
          const preview = stylingOnly || !autoSave;
          const snapshotProfile = JSON.stringify(profileRef.current);
          const epoch = withdrawalEpoch.current;
          // 응답이 끊긴 자동 저장은 같은 측정 ID로 조회한다. 먼저 저장된
          // 행이 있으면 preview 요청에도 그 행의 확정 상태와 revision이 돌아온다.
          const canonical = preview ? await api.evaluateCheck({ ...pendingSave, preview: true })
            : await saveMutation.mutateAsync(pendingSave).catch(error => {
                if (!aiOn || seq !== captureSeqRef.current || epoch !== withdrawalEpoch.current) throw error;
                return api.evaluateCheck({ ...pendingSave, preview: true });
              });
          if (seq !== captureSeqRef.current) return;
          const check = canonical.preview ?? canonical.check;
          if (epoch !== withdrawalEpoch.current) return;
          if (check.measurementId !== measurementId) throw new Error("측정 결과가 일치하지 않아요.");
          const saved = check.id > 0 && !canonical.keptExisting && check.score != null;
          if (saved && (check.visionStatus === "pending" || check.visionStatus === "running")) {
            setPendingAi(measurementId);
          } else if (saved) {
            setPendingAi(current => current === measurementId ? null : current);
          }
          setSession((prev) => {
            if (!prev || prev.measurementId !== measurementId) return prev;
            // 서버 확정 기록을 그대로 적용한다.
            return {
              ...prev,
              result: fromRecord(check),
              signedSnapshot: canonical.signedSnapshot,
              snapshotInput: pendingSave,
              snapshotProfile,
              saved,
              awaitingSaveConfirm: !stylingOnly && !saved && check.score != null,
              keptExisting: canonical.keptExisting,
              pendingSave: !stylingOnly && !saved && check.score != null ? pendingSave : null,
              saveError: null,
            };
          });
          if (check.score == null) {
            toast("사진에서 평가할 수 있는 항목이 부족해요.");
          } else if (!preview && !saved && !canonical.keptExisting) {
            toast("자동 저장을 확인하지 못했어요. 결과에서 다시 저장할 수 있어요.");
          } else if (preview) {
            toast(stylingOnly ? "수정 후 재촬영 완료 · 일일 기록에는 반영되지 않았어요" : "사진 결과예요. 오늘 기록에는 자동 저장되지 않아요");
          } else if (canonical.keptExisting) {
            toast("이번 측정은 품질이 낮아 오늘의 기존 기록을 유지했어요");
          } else {
            toast(
              aiOn ? "기록을 저장했어요." : `${check.scoreKind === "learned" ? "학습형 점수" : "기본 분석"} ${canonical.check.score}점 · 저장 완료`,
            );
          }
        } catch (e) {
          if (seq !== captureSeqRef.current) return;
          const saveError = describeSaveFailure(
            e instanceof Error ? e.message : "",
          );
          setSession((prev) =>
            prev && prev.measurementId === measurementId
              ? { ...prev, saveError, pendingSave: stylingOnly ? null : pendingSave }
              : prev,
          );
          if (aiOn && autoSave && !stylingOnly) {
            // 저장 응답과 재조회가 모두 실패하면 목록에서 확정 여부를 먼저 확인한다.
            void data.refetch().then(({ data: refreshed, isSuccess }) => {
              if (!isSuccess || !refreshed || seq !== captureSeqRef.current ||
                  refreshed.pending?.some(row => row.measurementId === measurementId) ||
                  refreshed.checks.some(row => row.measurementId === measurementId)) return;
              setPendingAi(id => id === measurementId ? null : id);
            });
          }
          toast("기록 저장 상태를 확인해주세요.");
        }
      } catch (e) {
        setSession(null);
        // 촬영한 사진을 버리지 않는다: 모델 재시도 후 같은 사진 분석
        pendingCanvasRef.current = { canvas, stylingOnly };
        setImageInputInfo((prev) =>
          prev ? { ...prev, inferenceOk: false } : prev,
        );
        setModelDiagnostics(loadModelDiagnostics());
        if (e instanceof ModelLoadError) {
          const guidance = guidanceForFailure(e.kind, e.stage);
          setAnalysisError({
            ...guidance,
            code: `${e.kind} · ${e.stage} · ${e.message.slice(0, 160)}`,
            imgUrl,
          });
        } else {
          setAnalysisError({
            title: "분석 중 문제가 생겼어요",
            body: "사진은 보관 중이에요. 같은 사진으로 다시 분석하거나 다른 사진을 선택해주세요.",
            code: e instanceof Error ? e.message.slice(0, 160) : "unknown",
            retryable: true,
            imgUrl,
          });
        }
      } finally {
        setScanning(false);
        busyRef.current = false;
        setBusy(false);
      }
    },
    [checks, data.data, data.refetch, guestSession, saveMutation, toast, cancelAdvice, aiOn, blockNewCheck],
  );

  const retryingSaveRef = useRef(false);
  const retrySave = useCallback(async () => {
    if (!session?.pendingSave || retryingSaveRef.current || adviceRequest.current || pendingAi === session.measurementId) return;
    retryingSaveRef.current = true;
    try {
      const targetId = session.measurementId;
      const snapshotProfile = JSON.stringify(profileRef.current);
      const epoch = withdrawalEpoch.current;
      // 미저장 분석을 찾지 못한 서버가 규칙 점수만 저장하는 일을 막는다.
      const canonical = await saveMutation.mutateAsync({
        ...session.pendingSave,
        // 명시 저장은 화면에서 확정된 결과만 승계한다.
        visionConsent: false,
        expectedAnalysisKey: session.result.evaluation?.analysisKey ?? null,
      });
      if (epoch !== withdrawalEpoch.current) return;
      setSession((prev) =>
        prev && prev.measurementId === targetId
          ? {
              ...prev,
              result: fromRecord(canonical.preview ?? canonical.check),
              signedSnapshot: canonical.signedSnapshot,
              snapshotInput: session.pendingSave ?? undefined,
              snapshotProfile,
              saved: !canonical.keptExisting && canonical.check.score != null,
              keptExisting: canonical.keptExisting,
              saveError: null,
              pendingSave: null,
              awaitingSaveConfirm: false,
            }
          : prev,
      );
      toast(canonical.check.score == null ? "평가 범위가 부족해요" : canonical.keptExisting ? "오늘의 기존 기록을 유지했어요" : "기록을 저장했어요");
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      toast(code === "SNAPSHOT_CHANGED"
        ? "AI 분석을 확인할 수 없어 저장하지 못했어요. 다시 저장해주세요."
        : describeSaveFailure(e instanceof Error ? e.message : ""));
    } finally {
      retryingSaveRef.current = false;
    }
  }, [session, saveMutation, toast, pendingAi]);

  const handleFile = useCallback(
    (
      file: File | undefined,
      source: ImageInputInfo["source"] = "photo-library",
    ) => {
      if (!file) return;
      if (file.type && !file.type.startsWith("image/")) {
        toast("이미지 파일을 선택해주세요");
        return;
      }
      // 사진 파일 분석은 카메라 권한·video element와 무관하게 진행된다
      loadImageFileWithInfo(file, source)
        .then(({ canvas, info }) => {
          setImageInputInfo(info);
          void runCheck(canvas, {
            source:
              source === "native-capture" ? "native-capture" : "photo-library",
            capturedDateKey: info.capturedDateKey,
          });
        })
        .catch((e: unknown) => {
          const format = e instanceof ImageDecodeError ? e.format : "unknown";
          setImageInputInfo({
            source,
            format,
            mimeType: file.type || "unknown",
            fileBytes: file.size,
            decodeOk: false,
            normalizedWidth: null,
            normalizedHeight: null,
            inferenceOk: null,
            capturedDateKey: null,
          });
          toast(decodeFailureMessage(format));
        });
    },
    [runCheck, toast],
  );

  const retryPendingPhoto = useCallback(() => {
    const pending = pendingCanvasRef.current;
    if (!pending) return;
    void runCheck(pending.canvas, { stylingOnly: pending.stylingOnly });
  }, [runCheck]);

  /* ---------- 카메라 (Face ID식 실시간 가이드) ----------
   * 가이드 단계는 저해상도 프레임에서 얼굴 검출·위치·대략 자세·
   * 노출만 평가하고, 촬영 후 전체 feature extraction과 hard gate
   * 재검증을 수행한다. preview는 미러링, 분석 이미지는 미러 보정
   * 후 전체 프레임이라 좌표계가 일치한다 (crop 없음). */
  const [cameraOpen, setCameraOpen] = useState(false);
  // 권한 팝업이 떠 있는 동안 중복 호출을 막고 버튼에 진행 상태를 표시한다.
  const [cameraOpening, setCameraOpening] = useState(false);
  const [guide, setGuide] = useState<GuideFrame>(() => classifyGuideFrame(null));
  const [autoCapture, setAutoCapture] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("oemo-auto-capture") === "1";
    } catch {
      return false;
    }
  });
  const [flash, setFlash] = useState(false);
  const [manualFallback, setManualFallback] = useState(false);
  const [videoAspect, setVideoAspect] = useState<number | null>(null);
  const [, setGuideReadyMs] = useState<number | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stabilizerRef = useRef<GuideStabilizer | null>(null);
  const guideGenRef = useRef(0);
  const capturedRef = useRef(false);
  const autoCaptureRef = useRef(autoCapture);
  autoCaptureRef.current = autoCapture;
  const cameraOpenedAtRef = useRef(0);
  const galleryRef = useRef<HTMLInputElement | null>(null);
  const captureRef = useRef<HTMLInputElement | null>(null);
  // 터치 기기에서는 capture 입력이 카메라 앱을 직접 열어 임베드 화면의
  // 카메라 정책 차단을 우회한다. 데스크톱에서는 파일 선택으로 동작한다.
  const coarsePointer = cameraEnv.coarsePointer;
  // 권한 요청이 settle될 때까지 유지되는 병렬 요청 가드 (state보다 먼저 막는다)
  const cameraOpeningRef = useRef(false);
  const cameraOpenRef = useRef(false);
  cameraOpenRef.current = cameraOpen;
  // 진행 중인 가이드 추론 (최종 분석과 같은 모델 큐 경합 방지용)
  const guideInFlightRef = useRef<Promise<unknown> | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const stopCamera = useCallback(() => {
    guideGenRef.current++; // 진행 중인 가이드 추론 결과 폐기
    cameraGenRef.current++; // 늦게 반환되는 스트림 폐기 (도착 즉시 stop됨)
    stopMediaStream(streamRef.current);
    streamRef.current = null;
    const video = videoRef.current;
    if (video) {
      video.pause();
      video.srcObject = null;
    }
    setFlash(false);
    setPreviewError(null);
    setCameraOpen(false);
    // 권한 요청이 아직 진행 중이면 opening 표시는 요청 settle 시점에 끈다.
    // 여기서 끄면 늦은 스트림이 살아 있는 동안 재요청이 병렬로 나간다.
    if (!cameraOpeningRef.current) {
      setCameraOpening(false);
      setCameraHint("");
    }
    setCameraState((prev) =>
      prev === "ANALYZING" || prev === "CAPTURING" ? prev : "IDLE",
    );
  }, []);

  const captureFrame = useCallback(() => {
    const v = videoRef.current;
    if (!v || !v.videoWidth || capturedRef.current) {
      if (!capturedRef.current) toast("카메라가 아직 준비 중이에요");
      return;
    }
    capturedRef.current = true;
    setCameraState("CAPTURING");
    guideGenRef.current++; // 가이드 루프 중단 (최종 분석과 경합 방지)
    setFlash(true); // 버튼 입력 즉시 시각 피드백
    const c = document.createElement("canvas");
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    const ctx = c.getContext("2d");
    if (!ctx) {
      capturedRef.current = false;
      setFlash(false);
      return;
    }
    ctx.translate(c.width, 0);
    ctx.scale(-1, 1); // 셀카 미러 보정: preview와 같은 방향으로 분석
    ctx.drawImage(v, 0, 0);
    const scale = Math.min(1, 900 / Math.max(c.width, c.height));
    let analysis = c;
    if (scale < 1) {
      const s = document.createElement("canvas");
      s.width = Math.round(c.width * scale);
      s.height = Math.round(c.height * scale);
      s.getContext("2d")?.drawImage(c, 0, 0, s.width, s.height);
      analysis = s;
    }
    // 최종 프레임 품질 재검증은 runCheck의 extractFeatures에서 한다.
    // 진행 중인 가이드 추론이 같은 모델 큐를 쓰고 있으면, 그 결과가
    // 최종 분석으로 오귀속되지 않도록 settle을 짧게 기다린다 (상한 2.5초).
    setCameraState("ANALYZING");
    const inFlight = guideInFlightRef.current;
    const startAnalysis = () =>
      void runCheck(analysis).finally(() => setCameraState("IDLE"));
    if (inFlight) {
      void Promise.race([
        inFlight.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]).then(startAnalysis);
    } else {
      startAnalysis();
    }
    window.setTimeout(stopCamera, 180);
  }, [runCheck, stopCamera, toast]);

  const openCamera = useCallback(async () => {
    // ref 가드: state 반영 전 같은 tick의 중복 클릭·병렬 권한 요청 방지
    if (cameraOpeningRef.current || cameraOpenRef.current) return;
    // 재진입 시 이전 스트림이 남아 있으면 먼저 정리한다
    stopMediaStream(streamRef.current);
    streamRef.current = null;
    const gen = ++cameraGenRef.current;
    setCameraError(null);
    setCameraHint("");
    const requestedAt = new Date();
    const t0 = performance.now();
    const diag: CameraDiagnostics = {
      at: requestedAt.toISOString(),
      browser: cameraEnv.browser,
      os: cameraEnv.os,
      kakaoInApp: cameraEnv.isKakaoInApp,
      secureContext: cameraEnv.secureContext,
      inIframe: cameraEnv.inIframe,
      mediaDevicesSupported: cameraEnv.mediaDevicesSupported,
      permissionsApiSupported: cameraEnv.permissionsApiSupported,
      permissionState: null,
      policyAllowsCamera: cameraEnv.policyAllowsCamera,
      requestedAt: requestedAt.toISOString(),
      streamAcquired: false,
      videoReadyState: null,
      videoWidth: null,
      videoHeight: null,
      errorName: null,
      errorMessage: null,
      modelState: getModelState(),
      initDurationMs: null,
      state: "REQUESTING_CAMERA",
    };
    const finishDiag = (state: CameraState) => {
      diag.state = state;
      diag.initDurationMs = Math.round(performance.now() - t0);
      saveDiagnostics(diag);
      setDiagnostics({ ...diag });
    };
    if (!secureCamera) {
      const info = classifyCameraError("", cameraEnv, null);
      setCameraState(info.state);
      setCameraError(info);
      diag.errorName = "mediaDevices unavailable";
      finishDiag(info.state);
      return;
    }
    // 버튼 클릭(사용자 제스처) 안에서 바로 getUserMedia를 호출해야
    // 아이폰 크롬/사파리에서 네이티브 권한 팝업이 뜬다. 권한 상태
    // 조회 결과로 호출을 차단하지 않고, 모델 로딩과 병렬로 진행한다.
    setCameraState("REQUESTING_CAMERA");
    cameraOpeningRef.current = true;
    setCameraOpening(true);
    preloadModel();
    // 권한 조회는 진단용으로만 병렬 실행 (호출을 막지 않음)
    if (cameraEnv.permissionsApiSupported) {
      void navigator.permissions
        .query({ name: "camera" as PermissionName })
        .then((st) => {
          diag.permissionState = st.state;
        })
        .catch(() => undefined);
    }
    const hintTimer = setTimeout(() => {
      if (cameraGenRef.current === gen) {
        setCameraHint(
          "카메라 권한 팝업이 떠 있으면 허용을 눌러주세요. 팝업이 안 보이면 아래 안내를 확인해주세요.",
        );
      }
    }, CAMERA_HINT_MS);
    let lastError: unknown = null;
    try {
      // 타임아웃 뒤 늦은 스트림 정리·병렬 재요청 방지는 acquireCameraStream이 맡는다
      const stream = await acquireCameraStream(
        (constraints) => navigator.mediaDevices.getUserMedia(constraints),
        CAMERA_ATTEMPTS,
        CAMERA_TIMEOUT_MS,
        () => cameraGenRef.current === gen,
      );
      if (cameraGenRef.current !== gen) {
        // 닫기 이후 늦게 도착한 스트림은 즉시 정리
        stopMediaStream(stream);
        return;
      }
      streamRef.current = stream;
      capturedRef.current = false;
      stabilizerRef.current = new GuideStabilizer();
      setGuide(classifyGuideFrame(null));
      setManualFallback(false);
      setPreviewError(null);
      setGuideReadyMs(null);
      setVideoAspect(null);
      cameraOpenedAtRef.current = performance.now();
      diag.streamAcquired = true;
      diag.modelState = getModelState();
      setCameraState(modelLoadStarted() ? "CAPTURE_READY" : "MODEL_LOADING");
      // 스트림 연결은 모달이 실제로 렌더된 뒤 effect에서 한다.
      setCameraOpen(true);
      finishDiag("CAMERA_READY");
      return;
    } catch (e) {
      lastError = e;
    } finally {
      clearTimeout(hintTimer);
      cameraOpeningRef.current = false;
      setCameraOpening(false);
      if (cameraGenRef.current === gen) setCameraHint("");
    }
    if (cameraGenRef.current !== gen) return;
    const name = lastError instanceof Error ? lastError.name : "";
    diag.errorName = name || "unknown";
    diag.errorMessage =
      lastError instanceof Error ? lastError.message.slice(0, 200) : null;
    // 권한 상태는 오류 분류 보조 정보로만 조회한다
    let permissionState: string | null = diag.permissionState;
    if (permissionState == null && cameraEnv.permissionsApiSupported) {
      try {
        const status = await navigator.permissions.query({
          name: "camera" as PermissionName,
        });
        permissionState = status.state;
        diag.permissionState = permissionState;
      } catch {
        permissionState = null;
      }
    }
    const info = classifyCameraError(name, cameraEnv, permissionState);
    setCameraState(info.state);
    setCameraError(info);
    finishDiag(info.state);
  }, [secureCamera, cameraEnv]);

  // 모달 렌더 후 스트림 연결 + 재생. video-box aspect를 스트림과
  // 맞춰 object-fit crop 없이 preview·분석 좌표계를 일치시킨다.
  useEffect(() => {
    if (!cameraOpen) return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream) return;
    if (video.srcObject !== stream) video.srcObject = stream;
    const syncAspect = () => {
      if (video.videoWidth && video.videoHeight) {
        setVideoAspect(video.videoWidth / video.videoHeight);
      }
    };
    syncAspect();
    video.addEventListener("loadedmetadata", syncAspect);
    // 다른 앱이 카메라를 가져가거나 OS가 중단하면 트랙이 종료된다
    const onTrackEnded = () => {
      if (streamRef.current !== stream) return;
      stopCamera();
      setCameraError({
        title: "카메라 연결이 끊겼어요",
        body: "다른 앱이 카메라를 사용하기 시작했거나 시스템이 중단했어요. 카메라를 다시 열거나 사진으로 check를 이용해주세요.",
        retryable: true,
      });
    };
    stream.getVideoTracks().forEach((t) =>
      t.addEventListener("ended", onTrackEnded),
    );
    video.muted = true;
    void video
      .play()
      .then(() => {
        setPreviewError(null);
        setCameraState("CAPTURE_READY");
        setDiagnostics((prev) => {
          if (!prev) return prev;
          const next = {
            ...prev,
            videoReadyState: video.readyState,
            videoWidth: video.videoWidth || null,
            videoHeight: video.videoHeight || null,
            state: "CAPTURE_READY" as CameraState,
          };
          saveDiagnostics(next);
          return next;
        });
      })
      .catch(() => {
        // 재생 실패를 무시하면 검은 화면에서 무한 대기하게 된다.
        // 수동 촬영·사진 경로와 함께 재시도를 안내한다.
        setPreviewError(
          "카메라 미리보기를 재생하지 못했어요. 아래 버튼으로 다시 재생하거나 사진으로 check를 이용해주세요.",
        );
        setManualFallback(true);
      });
    return () => {
      video.removeEventListener("loadedmetadata", syncAspect);
      stream.getVideoTracks().forEach((t) =>
        t.removeEventListener("ended", onTrackEnded),
      );
    };
  }, [cameraOpen, stopCamera]);

  // 백그라운드로 가면 카메라를 끈다 (고아 스트림·프라이버시).
  // 권한 요청 중이면 gen 무효화로 늦은 스트림이 도착 즉시 정리된다.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden" && cameraOpenRef.current) {
        stopCamera();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [stopCamera]);

  const toggleAutoCapture = useCallback(() => {
    setAutoCapture((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("oemo-auto-capture", next ? "1" : "0");
      } catch {
        /* 저장 실패 시 세션 내 설정으로만 유지 */
      }
      return next;
    });
  }, []);

  /* 실시간 가이드 루프: 저해상도 프레임 추론을 직렬화해 중복 요청을
   * 막고, 상태가 바뀔 때만 re-render한다. 추론이 느린 기기에서는
   * 자연히 프레임 간격이 벌어진다 (최종 분석은 촬영 후 별도 수행). */
  useEffect(() => {
    if (!cameraOpen) return;
    const gen = ++guideGenRef.current;
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const fallbackTimer = setTimeout(
      () => {
        if (!cancelled && guideGenRef.current === gen) setManualFallback(true);
      },
      // 모델 로딩이 길어져도 촬영 화면에 갇히지 않게 상한을 둔다
      Math.min(CAPTURE_CONFIG.guide.manualFallbackMs, 4000),
    );
    const frameCanvas = document.createElement("canvas");
    const step = async () => {
      if (cancelled || guideGenRef.current !== gen) return;
      if (document.visibilityState === "hidden") {
        timer = setTimeout(() => void step(), 500);
        return;
      }
      const video = videoRef.current;
      const stabilizer = stabilizerRef.current;
      if (!video || !stabilizer || !video.videoWidth || video.readyState < 2) {
        raf = requestAnimationFrame(() => void step());
        return;
      }
      const startedAt = performance.now();
      try {
        // 가이드용 저비용 추론: 너비 360px, preview와 같은 미러 방향
        const gw = 360;
        const gh = Math.max(1, Math.round((gw * video.videoHeight) / video.videoWidth));
        if (frameCanvas.width !== gw || frameCanvas.height !== gh) {
          frameCanvas.width = gw;
          frameCanvas.height = gh;
        }
        const fctx = frameCanvas.getContext("2d", { willReadFrequently: true });
        if (fctx) {
          fctx.save();
          fctx.translate(gw, 0);
          fctx.scale(-1, 1);
          fctx.drawImage(video, 0, 0, gw, gh);
          fctx.restore();
          const inference = detectLandmarks(frameCanvas);
          guideInFlightRef.current = inference;
          void inference
            .catch(() => undefined)
            .finally(() => {
              if (guideInFlightRef.current === inference)
                guideInFlightRef.current = null;
            });
          const landmarks = await inference;
          if (cancelled || guideGenRef.current !== gen) return;
          const analysisScale = Math.min(
            1,
            900 / Math.max(video.videoWidth, video.videoHeight),
          );
          const conditions = lightFrameConditions(
            frameCanvas,
            landmarks,
            video.videoWidth * analysisScale,
          );
          const now = performance.now();
          const next = stabilizer.push(conditions, now);
          setGuide((prev) =>
            prev.state === next.state &&
            prev.message === next.message &&
            prev.captureAllowed === next.captureAllowed
              ? prev
              : next,
          );
          if (next.state === "ready") {
            setGuideReadyMs((prev) =>
              prev ?? Math.round(now - cameraOpenedAtRef.current),
            );
            if (
              autoCaptureRef.current &&
              stabilizer.autoCaptureDue(now) &&
              !capturedRef.current
            ) {
              captureFrame();
              return;
            }
          }
        }
      } catch (e) {
        if (cancelled || guideGenRef.current !== gen) return;
        if (e instanceof ModelLoadError) {
          // 모델 실패가 카메라 화면을 영구 차단하면 안 된다:
          // 가이드 없이 수동 촬영을 허용하고, 촬영 후 같은 사진으로
          // 재분석하거나 사진 경로로 빠질 수 있게 원인을 보여준다.
          setGuide({
            state: "searching",
            message: `${guidanceForFailure(e.kind, e.stage).title} 가이드 없이 촬영할 수 있어요. (${e.kind}·${e.stage}: ${e.message.slice(0, 160)})`,
            captureAllowed: false,
            inPreferredZone: false,
          });
          setManualFallback(true);
          return;
        }
        // 일시적 추론 오류는 grace period로 흡수하고 다음 프레임 재시도
        const next = stabilizer.push(null, performance.now());
        setGuide((prev) => (prev.state === next.state ? prev : next));
      }
      if (cancelled || guideGenRef.current !== gen) return;
      const elapsed = performance.now() - startedAt;
      const wait = Math.max(0, 66 - elapsed); // 최대 약 15fps
      if (wait > 0) {
        timer = setTimeout(() => {
          raf = requestAnimationFrame(() => void step());
        }, wait);
      } else {
        raf = requestAnimationFrame(() => void step());
      }
    };
    raf = requestAnimationFrame(() => void step());
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
      clearTimeout(fallbackTimer);
    };
  }, [cameraOpen, captureFrame]);

  useEffect(() => () => stopCamera(), [stopCamera]);

  // 지연 저장된 진단 정보를 페이지 이탈 전에 확정한다
  useEffect(() => {
    const onPageHide = () => flushDiagnostics();
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  /* ---------- 랜덤 알림 ---------- */
  const alarmEnabled = settings?.alarmEnabled ?? false;
  const alarmSlot = settings?.alarmSlot ?? "morning";
  const [alarmStatus, setAlarmStatus] = useState("");
  const alarmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fireAlarm = useCallback(() => {
    toast("지금 외모 check 할 시간이에요");
    if (window.Notification && Notification.permission === "granted") {
      try {
        new Notification("외모체크", { body: "지금 얼굴 컨디션을 확인해보세요." });
      } catch {
        /* 알림 미지원 환경 무시 */
      }
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, [toast]);

  useEffect(() => {
    if (alarmTimer.current) clearTimeout(alarmTimer.current);
    alarmTimer.current = null;
    if (!alarmEnabled) {
      setAlarmStatus("");
      return;
    }
    const schedule = () => {
      const [startH, endH] = ALARM_SLOTS[alarmSlot];
      const now = new Date();
      const start = new Date(now);
      start.setHours(startH, 0, 0, 0);
      const end = new Date(now);
      end.setHours(endH, 0, 0, 0);
      if (end <= now) {
        start.setDate(start.getDate() + 1);
        end.setDate(end.getDate() + 1);
      }
      const from = Math.max(now.getTime(), start.getTime());
      const at = new Date(from + Math.random() * (end.getTime() - from));
      setAlarmStatus(
        "다음 알림: " +
          (at.getDate() !== now.getDate() ? "내일 " : "") +
          fmtTime(at) +
          "쯤 (랜덤)",
      );
      alarmTimer.current = setTimeout(() => {
        fireAlarm();
        schedule();
      }, at.getTime() - now.getTime());
    };
    schedule();
    return () => {
      if (alarmTimer.current) clearTimeout(alarmTimer.current);
      alarmTimer.current = null;
    };
  }, [alarmEnabled, alarmSlot, fireAlarm]);

  const toggleAlarm = () => {
    const next = !alarmEnabled;
    settingsMutation.mutate({ alarmEnabled: next, alarmSlot });
    if (next && window.Notification && Notification.permission === "default") {
      void Notification.requestPermission().catch(() => {});
    }
    if (!next) setAlarmStatus("알림을 껐어요.");
  };

  /* ---------- 파생 상태 ---------- */
  const todayKey = dateKeyOf(new Date());
  const todayRecord = checks.find((c) => c.dateKey === todayKey) ?? null;
  const latestRecord = checks[0] ?? null;
  const viewingRecord =
    viewingId != null ? (checks.find((c) => c.id === viewingId) ?? null) : null;

  const recordAnalyses = (tab === "history" ? checks.slice(0, historyVisible) : todayRecord ? [todayRecord] : [])
    .filter(row => !!row.measurementId && !!row.evaluation?.analysisKey && row.id !== viewingId);
  const rowAnalyses = useQueries({
    queries: recordAnalyses.map(row => ({
      queryKey: ["contentAnalysis", row.measurementId, row.revision, advicePreferences],
      enabled: !guestSession && !withdrawing,
      queryFn: ({ signal }: { signal: AbortSignal }) => api.getContentAnalysis({
        measurementId: row.measurementId!, revision: row.revision,
      }, { signal }),
      retry: false,
      staleTime: 60_000,
    })),
  });
  const storedDisplay = viewingRecord ?? (session?.saved && session.result.evaluation?.analysisKey &&
    !content?.analysis ? session.result : null);
  const historyAnalysis = useQuery({
    queryKey: ["contentAnalysis", storedDisplay?.measurementId, storedDisplay?.revision, advicePreferences],
    enabled: !!storedDisplay?.measurementId && !guestSession && !withdrawing,
    queryFn: ({ signal }) => api.getContentAnalysis({
      measurementId: storedDisplay!.measurementId!, revision: storedDisplay!.revision!,
    }, { signal }),
    retry: false,
    gcTime: 0,
  });
  const waiting = !!session && (pendingAi === session.measurementId || (withdrawing && session.saved) ||
    !!data.data?.pending?.some(item => item.measurementId === session.measurementId &&
      item.revision >= (session.result.revision ?? 0)));
  const display: DisplayResult | null = viewingId != null
    ? viewingRecord && fromRecord(viewingRecord)
    : (session?.result ?? null);
  const displayImg = viewingId != null ? null : (session?.imgUrl || null);

  const todayDisplay: DisplayResult | null =
    session && !waiting && !viewingRecord && session.result.score != null
      ? session.result
      : todayRecord
        ? fromRecord(todayRecord)
        : null;

  const qualityDays = useMemo(
    () => new Set(checks.filter((c) => c.qualityOk).map((c) => c.dateKey)).size,
    [checks],
  );
  const baselineDone = qualityDays >= CONFIG.baseline.requiredDays;

  const trend = useMemo(() => {
    // 동일 calibration 버전 기록만 비교 (알고리즘 변경을 컨디션 변화로 오인 방지)
    const latest = checks[0];
    if (!latest) return null;
    // 기본 분석과 Vision 포함 점수는 측정 조건이 달라 섞어 평균내지 않는다
    const same = checks.filter(
      (c) =>
        c.calibrationVersion === latest.calibrationVersion &&
        sameEngine(c, latest) &&
        !c.corrupt,
    );
    const mean = (rows: CheckRecord[]) =>
      rows.length ? rows.reduce((s, c) => s + c.score, 0) / rows.length : null;
    const within = (days: number, offset = 0) =>
      same.filter((c) => {
        const d = dayDiff(c.dateKey, latest.dateKey);
        return d >= offset && d < offset + days;
      });
    return {
      version: latest.calibrationVersion,
      avg7: mean(within(7)),
      avg30: mean(within(30)),
      prev7: mean(within(7, 7)),
      n7: within(7).length,
      n30: within(30).length,
    };
  }, [checks]);

  /* ---------- 결과 카드 공유/저장/복사 ---------- */
  // 카테고리 점수는 결과 화면 "점수 자세히 보기"에서만 노출한다.
  // 공유 카드·요약 문구에는 대표 점수 외 카테고리 점수를 중복 노출하지 않는다.
  const summaryLine = (r: DisplayResult): string =>
    r.evaluation?.scoring?.scoringMode === "hybrid" ? "AI 맞춤 포함" :
    r.scoreKind === "basic" ? "기본 분석" : "느좋력 체크";

  // 공유 카드는 shareCard.ts(9:16/1:1 spec)가 만든다. 얼굴 사진은
  // 토글을 켰을 때만 포함되고, 사진 원본은 기기 안에서만 그려진다.
  const shareCardInput = () =>
    display && display.score != null
      ? {
          score: display.score,
          verdict: verdictOf(display),
          summary: summaryLine(display),
          forecastHeadline: forecastFor(display)?.headline ?? null,
          includePhoto: shareIncludePhoto && Boolean(displayImg),
        }
      : null;
  const shareCardOptions = () => ({
    format: shareFormat,
    photoUrl: shareIncludePhoto ? displayImg : null,
    theme: window.matchMedia("(prefers-color-scheme: dark)").matches
      ? ("dark" as const)
      : ("light" as const),
  });

  const sharingRef = useRef(false);
  const shareResult = async () => {
    if (waiting || !display || display.status === "retake" || display.score == null) return;
    if (sharingRef.current) return;
    sharingRef.current = true;
    try {
      const input = shareCardInput();
      if (!input) return;
      trackAnalytics("share_card_created", {
        score: input.score,
        shareFormat,
        photoIncluded: input.includePhoto,
        guest: guestSession,
      });
      const result = await shareShareCard(input, shareCardOptions());
      if (result.outcome === "shared") {
        trackAnalytics("share_completed", {
          shareFormat: result.format,
          photoIncluded: result.photoIncluded,
          guest: guestSession,
        });
      } else if (result.outcome === "downloaded") {
        trackAnalytics("share_downloaded", {
          shareFormat: result.format,
          photoIncluded: result.photoIncluded,
          guest: guestSession,
        });
        toast("공유가 안 되는 환경이라 이미지로 저장했어요");
      } else if (result.outcome === "cancelled") {
        trackAnalytics("share_cancelled", {
          shareFormat: result.format,
          photoIncluded: result.photoIncluded,
          guest: guestSession,
        });
      } else {
        toast("공유 이미지를 만들지 못했어요. 다시 시도해주세요");
      }
    } finally {
      sharingRef.current = false;
    }
  };
  const downloadResult = async () => {
    if (!display || display.status === "retake") return;
    const input = shareCardInput();
    if (!input) return;
    const result = await downloadShareCard(input, shareCardOptions());
    if (result.outcome === "downloaded") {
      trackAnalytics("share_downloaded", {
        shareFormat: result.format,
        photoIncluded: result.photoIncluded,
        guest: guestSession,
      });
      toast("결과 카드를 저장했어요");
    } else {
      toast("공유 이미지를 만들지 못했어요. 다시 시도해주세요");
    }
  };
  const copyResult = async () => {
    if (waiting || !display || display.status === "retake" || display.score == null) return;
    const forecast = forecastFor(display);
    const text = `오늘 느좋력 ${display.score}점 — ${verdictOf(display)}${forecast ? `\n${forecast.headline}` : ""}\n${summaryLine(display)}\n${impressionSummary}`;
    try {
      await navigator.clipboard.writeText(text);
      toast("문구를 복사했어요");
    } catch {
      toast("복사에 실패했어요");
    }
  };

  const recaptureAfterFix = useCallback(() => {
    if (session) {
      setStylingBefore({
        result: session.result,
        imgUrl: session.imgUrl,
        score: session.result.score,
        featureValues: session.featureValues,
        adviceSummary: (content?.analysis &&
          recommendationsFor(userAnalysis(content.analysis, profile, session?.result.evaluation?.faceSpans))[0]?.title) ??
          userEvidence(session.advice?.summary) ?? null,
      });
    }
    pendingStylingRef.current = true;
    void openCamera();
  }, [session, content, openCamera, profile]);

  const exportingRef = useRef(false);
  const exportRecords = async (format: "json" | "csv") => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    try {
      const out = await api.exportChecks({ format });
      const blob = new Blob([out.content], {
        type: format === "json" ? "application/json" : "text/csv",
      });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `oemo-check-records.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast(`기록 ${out.count}건을 내보냈어요`);
    } catch {
      toast("내보내기에 실패했어요. 네트워크를 확인하고 다시 시도해주세요");
    } finally {
      exportingRef.current = false;
    }
  };

  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [confirmDeletePersonalization, setConfirmDeletePersonalization] =
    useState(false);
  const [confirmDev, setConfirmDev] = useState(false);
  const [historyRange, setHistoryRange] = useState<7 | 30 | 0>(7);
  const [legalOpen, setLegalOpen] = useState<"terms" | "privacy" | null>(null);
  // 개발자 전용 경로: #/dev 해시로만 열린다 (일반 화면·하단 네비에 없음)
  const [devRoute, setDevRoute] = useState<boolean>(
    () => !guestSession && typeof window !== "undefined" && window.location.hash === "#/dev",
  );
  useEffect(() => {
    const onHash = () => setDevRoute(!guestSession && window.location.hash === "#/dev");
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [guestSession]);

  const recentChart = checks
    .filter((c) => {
      const d = dayDiff(c.dateKey, todayKey);
      return historyRange === 0 ? d >= 0 : d >= 0 && d < historyRange;
    })
    .slice()
    .reverse();
  const resultCondition = display ? conditionLabel(display) : null;

  const runtimeConfig = (
    globalThis as {
      __OEMO_CONFIG__?: {
        staging?: boolean;
        persistentRecords?: boolean;
        authMode?: string;
      };
    }
  ).__OEMO_CONFIG__;

  // 개발자 평가 production 분리: 실서비스에서는 탭을 숨긴다.
  // staging·로컬·명시적 ?dev=1 옵트인에서만 열린다 (?dev=0으로 해제).
  const [devToolsEnabled, setDevToolsEnabled] = useState<boolean>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get("dev") === "1")
        window.localStorage.setItem("oemo-dev-tools", "1");
      if (params.get("dev") === "0")
        window.localStorage.removeItem("oemo-dev-tools");
      return isDeveloperToolsEnabled({
        config: runtimeConfig,
        search: window.location.search,
        hostname: window.location.hostname,
        storedOptIn: window.localStorage.getItem("oemo-dev-tools") === "1",
      });
    } catch {
      return false;
    }
  });

  const copyPageLink = useCallback(async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      toast("링크를 복사했어요. Chrome·Safari 주소창에 붙여넣어 열어주세요");
      return;
    } catch {
      /* 클립보드 API 차단 환경은 아래 폴백 */
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      toast(
        ok
          ? "링크를 복사했어요. Chrome·Safari 주소창에 붙여넣어 열어주세요"
          : "링크 복사에 실패했어요. 주소창의 주소를 직접 복사해주세요",
      );
    } catch {
      toast("링크 복사에 실패했어요. 주소창의 주소를 직접 복사해주세요");
    }
  }, [toast]);

  /* ---------- 화면 파생 상태 (3탭 IA) ---------- */
  const updateDraft = (patch: Partial<StylingProfile>) => {
    profileDraftDirtyRef.current = true;
    setProfileDraft((prev) => ({ ...prev, ...patch }));
  };
  const toggleDraftList = (
    key: "preferredVibes" | "preferredCategories" | "excludedCategories",
    value: string,
  ) => {
    const list = profileDraft[key];
    const next = list.includes(value)
      ? list.filter((v) => v !== value)
      : [...list, value];
    const patch: Record<string, string[]> = { [key]: next };
    // 선호와 제외에 같은 영역이 동시에 켜지지 않게 반대쪽을 해제한다
    if (!list.includes(value)) {
      if (key === "preferredCategories")
        patch.excludedCategories = profileDraft.excludedCategories.filter(
          (v) => v !== value,
        );
      if (key === "excludedCategories")
        patch.preferredCategories = profileDraft.preferredCategories.filter(
          (v) => v !== value,
        );
    }
    updateDraft(patch as Partial<StylingProfile>);
  };
  const clearAiResults = useCallback(() => {
    withdrawalEpoch.current++;
    setGuestReconcile(null);
    setComparisonEpoch(withdrawalEpoch.current);
    cancelAdvice();
    refreshedSnapshot.current = null;
    setVlmFailure(null);
    setContent(null);
    setStylingBefore(null);
    setPendingAi(current => sessionRef.current?.saved ? current : null);
    setShareOpen(false);
    void queryClient.cancelQueries({ queryKey: ["checks"] });
    queryClient.removeQueries({ queryKey: ["contentAnalysis"] });
    setExtraChecks([]);
    setSession(prev => prev && ({
      ...prev, result: withoutAi(prev.result), snapshotProfile: undefined,
    }));
    queryClient.setQueryData<typeof data.data>(["checks"], prev => prev && ({
      ...prev, checks: prev.checks.map(withoutAi),
    }));
  }, [cancelAdvice, queryClient]);
  const recovered = withdrawing ? null : trial.data?.recovered;
  const clearTrialResult = useCallback(() => {
    if (!trial.data?.measurementId || sessionRef.current?.measurementId !== trial.data.measurementId) return;
    setContent(null);
    setShareOpen(false);
    setSession(prev => prev && { ...prev, result: withoutAi(prev.result) });
  }, [trial.data?.measurementId]);
  useEffect(() => {
    if (!guestSession) {
      if (trial.data?.state === "cancelled") clearTrialResult();
      return;
    }
    if (!trial.data || trial.data.state === "available") return;
    setAiEnabled(false);
    if (trial.data.state === "cancelled") {
      setVisionConsent(false);
      clearAiResults();
    }
  }, [clearAiResults, clearTrialResult, guestSession, trial.data?.state]);
  const restoreTrial = () => {
    if (!recovered || !trial.data?.measurementId ||
        recovered.check.measurementId !== trial.data.measurementId ||
        (trial.data.expiresAt ?? 0) <= Date.now()) return;
    cancelAdvice();
    setGuestReconcile(null);
    setContent(null);
    setSession({
      result: fromRecord(recovered.check), measurementId: trial.data.measurementId,
      imgUrl: "", imageBase64: null, extraction: null, advice: null, saved: false, saveError: null,
      pendingSave: null, latencyMs: null, ablation: null, stylingOnly: false, featureValues: {},
      keptExisting: false, awaitingSaveConfirm: false,
    });
    setResultOpen(true);
    window.scrollTo({ top: 0 });
  };
  // Rule claim 응답 유실로 표시하지 못한 결과의 복원. 서버 소비 상태와
  // binding·동의 세대가 일치할 때만 표시하고, 아직 소비가 확인되지
  // 않았으면 같은 claim을 멱등하게 재시도한다. 사진은 보관하지 않았으므로
  // AI 업그레이드는 이어갈 수 없고 Rule 결과 열람만 복원한다.
  const pendingRuleAttemptRef = useRef<string | null>(null);
  useEffect(() => {
    if (!guestSession || !trial.data || busyRef.current) return;
    let pending: ReturnType<typeof parseGuestPendingRuleClaim> = null;
    try {
      pending = parseGuestPendingRuleClaim(
        window.localStorage.getItem(GUEST_PENDING_RULE_KEY), Date.now());
    } catch { return; }
    if (!pending) return;
    const clearPending = () => {
      try { window.localStorage.removeItem(GUEST_PENDING_RULE_KEY); } catch {}
    };
    if (pending.binding !== trial.data.binding ||
        pending.epoch !== trial.data.epoch ||
        (trial.data.ruleMeasurementId &&
          trial.data.ruleMeasurementId !== pending.measurementId)) {
      clearPending();
      return;
    }
    const current = sessionRef.current;
    if (current?.measurementId === pending.measurementId &&
        current.result.score != null) {
      clearPending();
      return;
    }
    if (current && current.result.score != null) return;
    const attemptKey = `${pending.measurementId}:` +
      `${trial.data.ruleMeasurementId ?? "unclaimed"}:${trial.dataUpdatedAt}`;
    if (pendingRuleAttemptRef.current === attemptKey) return;
    pendingRuleAttemptRef.current = attemptKey;
    const showPending = () => {
      clearPending();
      cancelAdvice();
      setGuestReconcile(null);
      setContent(null);
      setSession({
        result: {
          status: "provisional", score: null, visualScore: null,
          conditionScore: null, confidence: 0,
          categories: { puffiness: null, skin: null, fatigue: null },
          contributions: null, baselineDays: 0, highlights: [],
          improvementPoints: [], visualIndicators: {}, retakeReasons: [],
          algorithmVersion: CONFIG.algorithmVersion, dateKey: null,
          alpha: null, components: null, weights: null, legacyScore: null,
          qualityOk: null, scoreKind: "basic", localScore: null,
          enhancedScore: null, categoryScores: null, skinSubScores: null,
          lightingQuality: null, poseQuality: null,
          ...(pending.display as Partial<DisplayResult>),
          evaluation: null, measurementId: pending.measurementId,
        },
        measurementId: pending.measurementId,
        imgUrl: "", imageBase64: null, extraction: null, advice: null,
        saved: false, saveError: null, pendingSave: null, latencyMs: null,
        ablation: null, stylingOnly: false, featureValues: {},
        keptExisting: false, awaitingSaveConfirm: false,
      });
      setResultOpen(true);
      queryClient.setQueryData<typeof trial.data>(["guestStatus"], prev =>
        prev ? { ...prev, ruleMeasurementId: pending.measurementId,
          ruleImageSha256: pending.imageSha256,
          ruleVisionImageSha256: pending.visionImageSha256 } : prev);
    };
    if (trial.data.ruleMeasurementId === pending.measurementId) {
      // 해시까지 일치해야 같은 사진의 소비다. 다르면 다른 사진의
      // 소비에 이 결과를 붙이지 않고 폐기한다.
      if ((trial.data.ruleImageSha256 ?? null) !== pending.imageSha256 ||
          (trial.data.ruleVisionImageSha256 ?? null) !== pending.visionImageSha256 ||
          trial.data.state === "cancelled") {
        clearPending();
        return;
      }
      showPending();
      return;
    }
    void claimGuestRuleRecovering({
      measurementId: pending.measurementId, epoch: pending.epoch,
      imageSha256: pending.imageSha256,
      visionImageSha256: pending.visionImageSha256,
      claim: () => guestApi.guestClaimRule({
        binding: pending.binding, epoch: pending.epoch,
        measurementId: pending.measurementId,
        imageSha256: pending.imageSha256,
        visionImageSha256: pending.visionImageSha256,
      }),
      status: () => guestApi.guestStatus({}),
    }).then(showPending).catch(error => {
      const code = guestClaimErrorCode(error);
      if (code === "TRIAL_USED" || code === "SNAPSHOT_CHANGED" ||
          code === "IDEMPOTENCY_CONFLICT") clearPending();
      void trial.refetch();
    });
  }, [guestSession, trial.data, trial.dataUpdatedAt, trial.refetch,
    cancelAdvice, queryClient]);
  useEffect(() => {
    if (!trial.data?.expiresAt) return;
    const timer = window.setTimeout(() => {
      queryClient.setQueryData<typeof trial.data>(["guestStatus"], prev => prev && ({ ...prev, recovered: null, expiresAt: null }));
      setGuestReconcile(prev => prev?.measurementId === trial.data?.measurementId ? null : prev);
      clearTrialResult();
    }, Math.max(0, trial.data.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [clearTrialResult, queryClient, trial.data?.expiresAt, trial.data?.measurementId]);
  const handleAiToggle = (next: boolean) => {
    if (withdrawing) return;
    if (guestSession && next) {
      if (!trial.data || trial.isError) {
        void trial.refetch();
        toast("무료 체험 상태를 확인하고 있어요. 잠시 후 다시 눌러주세요.");
        return;
      }
      if (trial.data.state === "running" ||
          (guestReconcile?.awaitingBoundary && Date.now() < guestReconcile.pollUntil)) {
        toast("AI 분석 중이에요. 홈에서 결과를 확인할 수 있어요.");
        return;
      }
      if (trial.data.state !== "available" ||
          (trial.data.ruleMeasurementId &&
            trial.data.ruleMeasurementId !== sessionRef.current?.measurementId)) {
        openSignup();
        return;
      }
      // 복원된 Rule 결과는 사진이 보관되지 않아 AI 업그레이드를 이어갈
      // 수 없다. 토글만 켜지고 아무 요청도 나가지 않는 상태를 만들지 않는다.
      const shown = sessionRef.current;
      if (shown && shown.result.score != null &&
          trial.data.ruleMeasurementId === shown.measurementId &&
          (!shown.imageBase64 || !shown.snapshotInput?.imageSha256)) {
        toast("복원된 결과는 사진이 없어 AI 분석을 이어갈 수 없어요. 가입 후 새 분석을 이용할 수 있어요.");
        return;
      }
      setContent(null);
      // Rule 결과를 본 뒤 켠 경우에도 같은 measurement의 AI 업그레이드를
      // 실제로 시작한다. pendingAi가 없으면 요청 effect가 돌지 않는다.
      const current = sessionRef.current;
      if (current && current.result.score != null && current.imageBase64 &&
          current.snapshotInput?.imageSha256) {
        setPendingAi(current.measurementId);
      }
    }
    if (!visionConfigured && next) {
      toast("지금은 AI 맞춤 분석을 준비 중이에요");
      return;
    }
    toggleAi(next);
    if (!next) {
      // 게스트 요청 중 끄면 UI 대기만 끝내고 서버 terminal 화해는 유지한다.
      if (guestSession && adviceRequest.current) {
        setGuestReconcile(prev => prev ? { ...prev, awaitingBoundary: true } : prev);
        void trial.refetch();
      }
      cancelAdvice();
      setContent(prev => prev?.analysis ? prev : null);
      setVlmFailure(null);
    }
  };
  const withdrawAiConsent = async (trialOnly = guestSession) => {
    if (withdrawal.current || withdrawing) return;
    withdrawal.current = true;
    if (trialOnly) setGuestReconcile(null);
    setWithdrawing(true);
    if (trialOnly && !guestSession) {
      clearTrialResult();
    } else {
      handleAiToggle(false);
      setVisionConsent(false);
      clearAiResults();
    }
    if (trialOnly) {
      try {
        if (!trial.data) throw new Error("WITHDRAWAL_FAILED");
        await queryClient.cancelQueries({ queryKey: ["guestStatus"] });
        await guestApi.guestWithdraw({ binding: trial.data.binding });
        queryClient.removeQueries({ queryKey: ["guestStatus"] });
        try {
          localStorage.removeItem(GUEST_PENDING_RULE_KEY);
          localStorage.setItem("oemo-guest-withdraw", String(Date.now()));
        } catch { /* 현재 탭만 갱신 */ }
        setConfirmWithdrawal(false);
        toast("AI 동의를 철회하고 무료 분석 결과를 삭제했어요.");
      } catch {
        toast("AI 동의 철회를 완료하지 못했어요. 다시 시도해주세요.");
      } finally {
        withdrawal.current = false;
        setWithdrawing(false);
        void trial.refetch();
      }
      return;
    }
    try {
      window.localStorage.setItem("oemo-vision-consent", "withdrawing");
    } catch {
      /* 저장 실패 시 세션 내 설정으로만 유지 */
    }
    try {
      const result = await api.cancelVisionAnalysis({ withdrawAll: true });
      if (!result.ok || !result.applied) throw new Error("WITHDRAWAL_FAILED");
      setConfirmWithdrawal(false);
      toast("AI 분석을 삭제하고 기존 기록을 규칙 점수로 복원했어요.");
    } catch {
      toast("AI 동의 철회를 완료하지 못했어요. 다시 시도해주세요.");
    } finally {
      try {
        window.localStorage.setItem("oemo-vision-consent", "0");
      } catch {
        /* 저장 실패 시 세션 내 설정으로만 유지 */
      }
      await queryClient.cancelQueries({ queryKey: ["checks"] });
      withdrawal.current = false;
      setWithdrawing(false);
      void invalidate();
    }
  };
  // 다른 탭에서 확정하거나 철회한 결과는 같은 측정의 최신 서버 revision으로 교체한다.
  useLayoutEffect(() => {
    if (!session || withdrawing || (!session.saved && !session.saveError)) return;
    const latest = checks.find(row => row.measurementId === session.measurementId);
    if (!latest || latest.revision <= (session.result.revision ?? 0)) return;
    cancelAdvice();
    setPendingAi(current => current === latest.measurementId ? null : current);
    setContent(null);
    setSession(prev => prev?.measurementId === latest.measurementId && latest.revision > (prev.result.revision ?? 0)
      ? { ...prev, result: fromRecord(latest), snapshotProfile: undefined, saved: true, saveError: null, pendingSave: null }
      : prev);
  }, [checks, session?.saved, session?.saveError, session?.measurementId, session?.result.revision, withdrawing, cancelAdvice]);
  const resultActive = tab === "home" && resultOpen && !devRoute && viewingId == null &&
    !cameraOpen && !cameraOpening && !busy;
  const imageHash = session?.result.evaluation?.visionImageSha256 ?? session?.result.evaluation?.imageSha256 ??
    session?.snapshotInput?.visionImageSha256 ?? session?.snapshotInput?.imageSha256;
  const available = !!(resultActive && !pageSuspended && visionConfigured && session?.imageBase64 && imageHash);
  const settleFallback = (measurementId: string, error: string) => {
    const current = sessionRef.current;
    if (!current || current.measurementId !== measurementId || settling.current === measurementId) return;
    // 게스트는 UI 대기를 끝내고 Rule 결과를 먼저 보여준다. 서버가 아직
    // terminal이 아니면 guestReconcile polling이 완료 결과를 화해한다.
    if (guestSession || !current.saved || !current.result.revision) {
      setPendingAi(id => id === measurementId ? null : id);
      setContent({ measurementId, busy: false, error, analysis: null });
      return;
    }
    const revision = current.result.revision;
    settling.current = measurementId;
    setContent({ measurementId, busy: true, error: null, analysis: null });
    void api.settleEvaluation({ measurementId, revision }).then(row => {
      if (!row || row.measurementId !== measurementId || row.revision <= revision ||
          sessionRef.current?.measurementId !== measurementId || withdrawal.current) return;
      setSession(prev => prev?.measurementId === measurementId && prev.result.revision === revision
        ? { ...prev, result: fromRecord(row) } : prev);
      setContent(row.evaluation?.analysisKey ? null : { measurementId, busy: false, error, analysis: null });
      setPendingAi(id => id === measurementId ? null : id);
    }).catch(() => {
      // 네트워크 오류에서는 추정 점수를 표시하지 않고 목록의 확정 revision을 기다린다.
      if (sessionRef.current?.measurementId === measurementId) {
        setContent({ measurementId, busy: false, error: "평가 결과를 확인하고 있어요.", analysis: null });
      }
    }).finally(() => {
      if (settling.current === measurementId) settling.current = null;
      void invalidate();
    });
  };
  // 경계 완료 화해: pendingAi가 이미 정리됐어도(65초 종료·숨김·오류)
  // 서버 canonical 완료 결과를 같은 세션에 붙인다. 검증은 guestTrial.ts.
  useLayoutEffect(() => {
    if (!guestSession || !session || !trial.data) return;
    const decision = guestReconciliation({
      withdrawing: withdrawing || withdrawal.current,
      consentGeneration: withdrawalEpoch.current,
      now: Date.now(),
      sessionMeasurementId: session.measurementId,
      sessionRevision: session.result.revision,
      sessionAnalysisKey: session.result.evaluation?.analysisKey,
      sessionImageSha256: imageHash,
      trialState: trial.data.state,
      trialMeasurementId: trial.data.measurementId,
      trialBinding: trial.data.binding,
      trialEpoch: trial.data.epoch,
      expiresAt: trial.data.expiresAt,
      recovered: recovered ? {
        measurementId: recovered.check.measurementId,
        revision: recovered.check.revision,
        score: recovered.check.score,
        evaluation: recovered.check.evaluation ? {
          measurementId: recovered.check.evaluation.measurementId,
          analysisKey: recovered.check.evaluation.analysisKey,
          score: recovered.check.evaluation.score,
          scoringFinalScore: recovered.check.evaluation.scoring?.finalScore,
          imageSha256: recovered.check.evaluation.imageSha256,
          visionImageSha256: recovered.check.evaluation.visionImageSha256,
        } : null,
      } : null,
      request: guestReconcile,
    });
    if (decision.attach && recovered) {
      cancelAdvice();
      setSession(prev => prev?.measurementId === session.measurementId &&
          !prev.result.evaluation?.analysisKey
        ? { ...prev, result: fromRecord(recovered.check) } : prev);
      setPendingAi(id => id === session.measurementId ? null : id);
      setContent(prev => prev?.measurementId === session.measurementId ? null : prev);
      setGuestReconcile(null);
      setAiEnabled(false);
      return;
    }
    if (decision.terminal && guestReconcile) {
      setGuestReconcile(null);
      setPendingAi(id => id === session.measurementId ? null : id);
      if (decision.reason !== "already-attached" &&
          decision.reason !== "confirmed-result-exists") {
        setContent(prev => prev?.measurementId === session.measurementId &&
            (prev.busy || prev.error?.includes("도착하면 자동으로"))
          ? { measurementId: session.measurementId, busy: false,
              error: "기본 분석을 확인하고 있어요.", analysis: null }
          : prev);
      }
    }
  }, [guestSession, session, trial.data, recovered, guestReconcile,
    withdrawing, imageHash, cancelAdvice]);
  useLayoutEffect(() => {
    if (!pendingAi || busy || withdrawing) return;
    if (session?.saveError && session.pendingSave?.visionConsent && !session.stylingOnly) return;
    if (!waiting || !session || session.result.score == null || session.result.status === "retake" ||
        session.result.evaluation?.analysisKey) {
      setPendingAi(null);
      return;
    }
    if (!aiOn) {
      cancelAdvice();
      if (!content || content.busy) settleFallback(pendingAi, "기본 분석을 확인하고 있어요.");
      return;
    }
    // 탭을 바꿔도 진행 중인 요청과 평가를 유지한다. 재진입 시 서버 revision을 확인한다.
    if (!resultActive || pageSuspended) return;
    if (!available || (guestSession && !adviceRequest.current &&
        (trial.isError || (trial.data && trial.data.state !== "available") || !session.snapshotInput?.imageSha256))) {
      if (!content) settleFallback(pendingAi, "AI 분석을 시작할 수 없어 기본 분석을 보여드려요.");
    }
  });
  // 프로필은 화면 진입 시에도 갱신된다. 자동 갱신만으로 실패한 요청을 반복하지 않는다.
  useLayoutEffect(() => {
    if (adviceRequest.current && pendingAi) {
      cancelAdvice();
      settleFallback(pendingAi, "설정이 바뀌어 기본 분석을 보여드려요.");
      return;
    }
    cancelAdvice();
    setContent(prev => prev?.error || prev?.analysis ? prev : null);
  }, [advicePreferences, cancelAdvice]);
  // 같은 측정의 확정 결과를 프로필 변경이나 화면 재진입으로 다시 분석하지 않는다.
  useLayoutEffect(() => {
    refreshedSnapshot.current = null;
    cancelAdvice();
    setContent(prev => {
      if (prev?.measurementId !== sessionMeasurementId || !prev?.analysis) return null;
      if (session?.result.evaluation?.analysisKey === prev.diagnostics?.evaluation?.analysisKey &&
          session?.result.evaluation?.analysisKey) return prev;
      // 미저장 분석의 승계가 불가능하면 새 점수와 기존 분석을 섞지 않는다.
      return { ...prev, analysis: null, diagnostics: undefined, error: "저장된 평가와 AI 분석을 연결할 수 없어요." };
    });
    setVlmFailure(null);
  }, [sessionMeasurementId, session?.signedSnapshot, imageHash, desiredStyle, cancelAdvice]);
  useLayoutEffect(() => {
    const leave = () => {
      cancelAdvice();
      setContent(prev => prev?.busy ? null : prev);
    };
    const hide = () => {
      if (guestSession && adviceRequest.current) {
        setAiEnabled(false);
        setGuestReconcile(prev => prev ? { ...prev, awaitingBoundary: true } : prev);
      }
      setPageSuspended(true);
      leave();
    };
    const show = () => {
      setPageSuspended(false);
      void invalidate();
      // 숨김 중 경계 완료된 결과도 새로고침 없이 화해한다.
      if (guestSession || trialBinding) void trial.refetch();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible" && (guestSession || trialBinding)) {
        void trial.refetch();
      }
    };
    const onOnline = () => {
      if (guestSession || trialBinding) void trial.refetch();
    };
    const syncConsent = (event: StorageEvent) => {
      if (trialBinding && (event.key === "oemo-guest-withdraw" || event.key === null)) {
        clearTrialResult();
        queryClient.removeQueries({ queryKey: ["guestStatus"] });
        void trial.refetch();
      }
      if (guestSession) {
        if (event.key === "oemo-guest-withdraw" || event.key === null) {
          try { window.localStorage.removeItem(GUEST_PENDING_RULE_KEY); } catch {}
          setVisionConsent(false);
          setAiEnabled(false);
          clearAiResults();
          queryClient.removeQueries({ queryKey: ["guestStatus"] });
          void trial.refetch();
        }
        return;
      }
      if (event.key === "oemo-ai-enabled" || event.key === null) {
        setAiEnabled(event.newValue === "1");
        if (event.newValue !== "1") {
          cancelAdvice();
          setContent(prev => prev?.analysis ? prev : null);
        }
      }
      if (event.key !== "oemo-vision-consent" && event.key !== null) return;
      setVisionConsent(event.newValue === "1");
      if (event.newValue === "1") return;
      clearAiResults();
      setWithdrawing(event.newValue === "withdrawing");
      if (event.newValue !== "withdrawing") void invalidate();
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("storage", syncConsent);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("storage", syncConsent);
    };
  }, [available, aiOn, cancelAdvice, clearAiResults, clearTrialResult, guestSession, invalidate, queryClient, trialBinding, trial.refetch]);
  const restored = recovered && !!display?.evaluation?.analysisKey && recovered.check.evaluation?.analysisKey === display.evaluation.analysisKey &&
    recovered.check.measurementId === display?.measurementId && recovered.check.revision === display.revision ? recovered : null;
  const matchedContent = content?.measurementId === display?.measurementId &&
    content?.diagnostics?.evaluation?.analysisKey === display?.evaluation?.analysisKey &&
    (content?.diagnostics?.revision == null || content.diagnostics.revision === display?.revision) ? content : null;
  const categoryEvidence = restored?.categories ?? (storedDisplay ? historyAnalysis.data?.categories
    : matchedContent?.diagnostics?.experimental?.categories ?? null);
  const excluded = excludedActionCategories(profile);
  const visibleAnalysis = restored?.analysis ?? (storedDisplay ? historyAnalysis.data?.analysis ?? null
    : matchedContent?.analysis ?? null);
  const sharedAdvice: SharedAdvice = {
    guest: guestSession,
    guestSpent: trial.data?.state !== "available",
    historical: !!viewingRecord,
    analysis: visibleAnalysis ? userAnalysis(visibleAnalysis, profile, display?.evaluation?.faceSpans) : null,
    busy: storedDisplay ? historyAnalysis.isFetching : content?.busy || (waiting && guestSession && trial.data?.state === "running"),
    error: restored ? null : storedDisplay ? historyAnalysis.isError ? "저장된 분석을 불러오지 못했어요." : null : content?.error ?? null,
    consent: aiOn,
    available: available && waiting,
    onConsent: handleAiToggle,
    request: () => {
      if (!waiting || !session?.imageBase64 || !aiOn || !available || withdrawing || adviceRequest.current || retryingSaveRef.current ||
          content?.busy || content?.analysis) return;
      const { measurementId, imageBase64, signedSnapshot, snapshotInput } = session;
      const controller = new AbortController();
      adviceRequest.current = controller;
      const { signal } = controller;
      const startedAt = performance.now();
      if (guestSession && trial.data && snapshotInput?.imageSha256) {
        const now = Date.now();
        setGuestReconcile({
          measurementId,
          binding: trial.data.binding,
          epoch: trial.data.epoch,
          imageSha256: imageHash ?? snapshotInput.imageSha256,
          consentGeneration: withdrawalEpoch.current,
          startedAt: now,
          // 서버 총시간 상한(최대 120초)보다 길게 terminal을 확인한다.
          pollUntil: now + 180_000,
          awaitingBoundary: false,
        });
      }
      const deadline = window.setTimeout(() => {
        if (adviceRequest.current !== controller || sessionRef.current?.measurementId !== measurementId) return;
        cancelAdvice();
        if (guestSession) {
          // UI 대기 종료 != 서버 terminal. polling 화해를 계속한다.
          setGuestReconcile(prev => prev?.measurementId === measurementId
            ? { ...prev, awaitingBoundary: true,
                pollUntil: Math.max(prev.pollUntil, Date.now() + 60_000) }
            : prev);
          settleFallback(measurementId,
            "AI 분석 시간이 초과됐어요. 결과가 도착하면 자동으로 보여드려요.");
          setAiEnabled(false);
          void trial.refetch();
        } else {
          settleFallback(measurementId, "AI 분석 시간이 초과됐어요.");
        }
      }, 65_000);
      signal.addEventListener("abort", () => window.clearTimeout(deadline), { once: true });
      setVlmFailure(null);
      setContent({ measurementId, busy: true, error: null, analysis: null });
      trackAnalytics("content_analysis_requested");
      const attempt = async (canRetry: boolean) => {
        if (signal.aborted) return;
        let stage = "snapshot_refresh";
        try {
          let token = signedSnapshot;
          let expectedRevision = session.result.revision;
          if (!guestSession && snapshotInput && session.snapshotProfile !== advicePreferences && (signedSnapshot || !session.saved)) {
            const refreshed = refreshedSnapshot.current;
            if (refreshed && refreshed.original === signedSnapshot && refreshed.profile === advicePreferences) {
              token = refreshed.token;
              expectedRevision = refreshed.revision;
            } else {
              // 철회로 폐기한 서명과 이전 프로필의 서명은 저장 없이 다시 발급받는다.
              if (signal.aborted) return;
              const preview = await api.evaluateCheck({
                ...snapshotInput, preview: true, expectedBaselineRevision: undefined,
              }, { signal });
              if (signal.aborted) return;
              const refreshedCheck = preview.preview ?? preview.check;
              if (refreshedCheck.measurementId !== measurementId ||
                  refreshedCheck.score !== session.result.score ||
                  (refreshedCheck.evaluation?.visionImageSha256 ?? refreshedCheck.evaluation?.imageSha256) !== imageHash) {
                throw Object.assign(new Error("평가 기록이 변경됐어요."), { code: "SNAPSHOT_CHANGED" });
              }
              expectedRevision = refreshedCheck.revision;
              token = preview.signedSnapshot;
              if (signedSnapshot && !token) throw Object.assign(new Error("서명된 평가가 없어요."), { code: "SNAPSHOT_MISMATCH" });
              if (signedSnapshot && token) {
                refreshedSnapshot.current = { original: signedSnapshot, profile: advicePreferences, token, revision: expectedRevision };
              }
            }
          }
          stage = "analyzeContent";
          const image = { dataBase64: imageBase64, mimeType: "image/jpeg" };
          if (guestSession && (!trial.data || !snapshotInput?.imageSha256)) {
            throw Object.assign(new Error("체험 상태를 확인해주세요."), { code: "SNAPSHOT_CHANGED" });
          }
          const trialDeadline = Date.now() + 15 * 60_000;
          const response = guestSession && trial.data && snapshotInput?.imageSha256
            ? await guestApi.guestAnalyze({
                consent: true, image, binding: trial.data.binding, epoch: trial.data.epoch,
                input: { ...snapshotInput, measurementId, imageSha256: snapshotInput.imageSha256 },
              }, { signal })
            : await api.analyzeContent({ consent: true, image, measurementId,
                desiredStyleId: desiredStyle, signedSnapshot: token }, { signal });
          if (signal.aborted || adviceRequest.current !== controller ||
              sessionRef.current?.measurementId !== measurementId ||
              sessionRef.current.result.revision !== session.result.revision) return;
          const evaluation = response.evaluation;
          if (!evaluation || !response.analysis || response.failure || !evaluation.analysisKey || evaluation.score == null ||
              evaluation.score !== evaluation.scoring?.finalScore || (session.saved && response.revision == null)) {
            throw Object.assign(new Error("분석 결과를 확인할 수 없어요."), { code: response.failure?.code ?? "INVALID_RESPONSE" });
          }
          if (evaluation && response.analysis) {
            if (evaluation.measurementId !== measurementId ||
                (evaluation.visionImageSha256 ?? evaluation.imageSha256) !== imageHash ||
                (!guestSession && evaluation.scoring?.ruleScore !== (session.result.evaluation?.scoring?.ruleScore ?? session.result.score)) ||
                (response.revision !== null && (expectedRevision == null ||
                  response.revision < expectedRevision || response.revision > expectedRevision + 1))) {
              throw Object.assign(new Error("평가 기록이 변경됐어요."), { code: "SNAPSHOT_CHANGED" });
            }
            // 상태 재조회 실패 시에도 임시 분석을 계속 보여주지 않는다.
            if (guestSession) {
              queryClient.setQueryData<typeof trial.data>(["guestStatus"], prev => prev && ({
                ...prev, state: "completed", measurementId, expiresAt: prev.expiresAt ?? trialDeadline,
              }));
            }
            setSession(prev => prev?.measurementId === measurementId && prev.result.revision === session.result.revision
              ? { ...prev, result: { ...prev.result, evaluation, score: evaluation.score,
                  revision: response.revision ?? expectedRevision } }
              : prev);
            if (response.revision !== null) {
              queryClient.setQueryData<typeof data.data>(["checks"], prev => prev && ({
                ...prev,
                checks: prev.checks.map(row => row.measurementId === measurementId && row.revision === expectedRevision
                  ? { ...row, score: evaluation.score!, evaluation, revision: response.revision! } : row),
              }));
              void invalidate();
            }
          }
          adviceRequest.current = null;
          setPendingAi(null);
          if (guestSession) setGuestReconcile(null);
          window.clearTimeout(deadline);
          setContent({
            measurementId, busy: false, analysis: response.analysis, error: null,
            diagnostics: { ...response, totalMs: Math.round(performance.now() - startedAt) },
          });
        } catch (error: unknown) {
          if (signal.aborted) return;
          const failure = error as {
            code?: string; status?: number; providerStatus?: number; stage?: string;
            issues?: { code: string; path: string }[]; requestId?: string;
          } | null;
          const code = failure?.code ?? (error instanceof TypeError ? "NETWORK_ERROR" : "UNKNOWN_ERROR");
          // DB_UNAVAILABLE은 액션 실행 전 DB open 실패에만 반환된다.
          if (!guestSession && canRetry && code === "DB_UNAVAILABLE" && failure?.status === 503) {
            const timer = window.setTimeout(() => void attempt(false), 1000);
            signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
            return;
          }
          adviceRequest.current = null;
          const category = isAnalysisErrorCode(code) ? classifyAnalysisErrorCode(code).category
            : code === "NETWORK_ERROR" ? "network" : "action";
          const status = failure?.status ?? null;
          setVlmFailure({
            code, category, status, providerStatus: failure?.providerStatus ?? null,
            stage: failure?.stage ?? (code.startsWith("SNAPSHOT_") && stage === "analyzeContent"
              ? "snapshot_validation" : stage),
            issues: failure?.issues, requestId: failure?.requestId,
          });
          window.clearTimeout(deadline);
          settleFallback(measurementId, adviceFailureMessage(code, status));
          if (guestSession && code === "TRIAL_USED") openSignup();
        } finally {
          if (guestSession && !signal.aborted) {
            setAiEnabled(false);
            void trial.refetch();
          }
        }
      };
      void attempt(true);
    },
  };
  // 실패도 완료 상태다. 같은 조건의 화면 재진입과 렌더링은 새 요청을 만들지 않는다.
  useEffect(() => {
    if (pendingAi && waiting && !session?.saveError && aiOn && available && !content && !adviceRequest.current && settling.current !== pendingAi &&
        (!guestSession || (!trial.isError && trial.data?.state === "available" && session?.snapshotInput?.imageSha256))) {
      sharedAdvice.request();
    }
  });
  // 홈 목업: AI 맞춤 토글은 체크 버튼 옆에 하나만. 켜지면 칸 전체가
  // 검정으로 채워지고, 아래 안내 문구(aiNote)가 상태에 따라 바뀐다.
  const aiNote = !visionConfigured
    ? "지금은 AI 맞춤 분석을 준비 중이에요"
    : guestSession && !aiOn
      ? guestReconcile?.awaitingBoundary && Date.now() < guestReconcile.pollUntil
        ? "AI 분석 결과를 확인하고 있어요. 도착하면 자동으로 보여드려요."
        : trial.data?.state === "available" &&
            (!trial.data.ruleMeasurementId ||
              trial.data.ruleMeasurementId === session?.measurementId)
          ? "첫 AI 분석 무료 · 켜면 외부 AI에 사진 한 장을 보내는 데 동의해요."
          : trial.data?.state === "running" ? "AI 분석 중이에요."
            : trial.data ? "새 분석은 회원가입 또는 로그인 후 이용할 수 있어요."
              : "무료 체험 상태를 확인하고 있어요. 확인 후 새 분석을 이용할 수 있어요."
      : aiOn
        ? "켜짐 · AI 평가와 숨은 느좋력을 함께 분석해요"
        : "AI 맞춤 없이 점수만 빠르게 확인해요";
  const aiToggle = (
    <button
      type="button"
      role="switch"
      aria-checked={aiOn}
      aria-label="AI 맞춤 스타일링"
      disabled={!visionConfigured || withdrawing}
      className="hr-ai-toggle"
      onClick={() => handleAiToggle(!aiOn)}
    >
      <span className="hr-ai-lbl">AI 맞춤</span>
      <span className="hr-ai-switch" aria-hidden="true" />
    </button>
  );
  const aiDetails = (
    <details className="fold">
      <summary>AI 맞춤 자세히 보기</summary>
      <p>
        AI 맞춤을 켜면 외부 AI에 사진 한 장을 보내 점수와 숨은 느좋력을 분석하는 데 동의한 것으로 봐요.
        {guestSession ? "무료 AI 결과는 최대 15분 동안 다시 볼 수 있어요." : "끄면 새 분석만 중단되고 저장된 기록과 점수는 유지돼요."}
        동의 철회는 MY의 내 데이터에서 할 수 있어요.
      </p>
    </details>
  );
  const legalLinks = (
    <p className="legal-links">
      <button
        type="button"
        className="legal-link"
        onClick={() => {
          setLegalOpen("terms");
          setTab("my");
        }}
      >
        이용약관
      </button>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        className="legal-link"
        onClick={() => {
          setLegalOpen("privacy");
          setTab("my");
        }}
      >
        개인정보처리방침
      </button>
    </p>
  );

  // L1 변화: 직전 기록 대비 (같은 산정 방식일 때만 숫자로 비교)
  const prevRecord = display?.dateKey
    ? (checks.find(
        (c) =>
          c.dateKey < display.dateKey! &&
          sameEngine(c, display) &&
          !c.corrupt,
      ) ?? null)
    : null;
  const scoreDelta =
    display?.score != null && prevRecord
      ? display.score - prevRecord.score
      : null;
  // 점수만으로 부위를 추측하지 않는다. 표시·복사에 동일한 제외 필터 적용 결과를 쓴다.
  const reliableCapture = !!display && !waiting && !busy && (!display.evaluation?.analysisKey || !!sharedAdvice.analysis) && reliableVerdictCapture(display, sharedAdvice.analysis);
  const state = display?.score != null
    ? verdictState(display.score, reliableCapture, sharedAdvice.analysis, verdictGender, { profile })
    : null;
  const summaryText = state?.styleEvidence ? state.summary + " · 스타일 " + state.styleEvidence : state?.summary;
  const impressionSummary = state?.reaction ? state.reaction + " " + summaryText : summaryText;
  const verdictPhoto = display?.score != null && !waiting && !busy
    ? verdictPhotoFor(display.score, display.measurementId, verdictGender, {
        reliableCapture,
        eligibleFactIds: verdictPhotoFactIdsFor(sharedAdvice.analysis, profile),
        showLowMeme: state?.showLowMeme ?? false,
      })
    : null;

  /* 평소/최고/최근 7일: 같은 산정 방식(scoreKind) 기록만 비교한다.
   * 가짜 데이터 없음 — 기록이 없으면 평소 값은 null로 비워둔다. */
  const comparableRecords = display
    ? checks.filter(
        (c) => sameEngine(c, display) && !c.corrupt && (!display.dateKey || c.dateKey <= display.dateKey),
      )
    : [];
  const priorRecords = display?.dateKey
    ? comparableRecords.filter((c) => c.dateKey < display.dateKey!)
    : [];
  const usualScore =
    priorRecords.length > 0
      ? Math.round(
          priorRecords.reduce((s, c) => s + c.score, 0) / priorRecords.length,
        )
      : null;
  const bestScore =
    display?.score != null
      ? Math.max(display.score, ...comparableRecords.map((c) => c.score))
      : null;
  const displayDateKey = display?.dateKey ?? todayKey;
  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const dateKey = addDays(displayDateKey, i - 6);
    const record =
      comparableRecords.find((c) => c.dateKey === dateKey) ?? null;
    const score =
      dateKey === displayDateKey && display?.score != null
        ? display.score
        : (record?.score ?? null);
    return { dateKey, score, isDisplayDay: dateKey === displayDateKey };
  });
  const weekScores = weekDays
    .map((d) => d.score)
    .filter((s): s is number => s != null);
  const weekRank =
    display?.score != null && weekScores.length > 1
      ? weekScores.filter((s) => s > (display.score ?? 0)).length + 1
      : null;

  const resultSection = display ? (
    <section
      className="result hr-result"
      aria-labelledby="resultTitle"
      ref={resultRef}
    >
      <h2 id="resultTitle" className="sr-only">
        {viewingRecord
          ? `${dateLabel(viewingRecord.dateKey)} 기록`
          : scanning
            ? "분석 중이에요"
            : "오늘 결과"}
      </h2>
      <div className="hr-result-top">
        <button
          type="button"
          className="hr-back"
          onClick={() => {
            if (viewingRecord) setViewingId(null);
            else setResultOpen(false);
            window.scrollTo({ top: 0 });
          }}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>
          {viewingRecord ? "기록" : "홈"}
        </button>
        <span className="hr-when">
          {resultWhenLabel(displayDateKey, todayKey)}
        </span>
      </div>
      {displayImg && scanning && (
        <div className="hr-photo scanning">
          <img src={displayImg} alt="분석한 얼굴 사진" />
          <div className="scanline" />
        </div>
      )}
      {scanning || (!viewingRecord && (waiting || busy)) ? (
        <p className="hint" role="status">
          {scanning ? "얼굴 분석 중" : busy ? "결과 정리 중" : "얼굴 분석 완료 · 스타일 분석 중"}
        </p>
      ) : display.status === "retake" ? (
        <div className="retake-box" role="alert">
          <b>다시 촬영해주세요</b>
          <ul>
            {display.retakeReasons.length > 0 ? (
              display.retakeReasons.map((r) => <li key={r}>{r}</li>)
            ) : (
              <li>얼굴이 잘 보이도록 밝은 곳에서 정면을 보고 다시 촬영해주세요.</li>
            )}
          </ul>
          <div className="row">
            <button
              className="btn btn-primary btn-small"
              type="button"
              disabled={busy || cameraOpening}
              onClick={() => requireGender(() => void openCamera())}
            >
              다시 촬영
            </button>
            <button
              className="btn btn-ghost btn-small"
              type="button"
              disabled={busy}
              onClick={() => requireGender(() => galleryRef.current?.click())}
            >
              사진으로 check
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* 1. 사진 (공유 버튼/chip) */}
          {displayImg && (
            <div className="hr-photo">
              <img src={displayImg} alt="분석한 얼굴 사진" />
              <span className="hr-photo-chip">
                {session?.stylingOnly
                  ? "고친 뒤 사진"
                  : session?.awaitingSaveConfirm
                    ? "날짜 미확인 사진"
                    : "방금 체크한 사진"}
              </span>
              <button
                type="button"
                className="hr-photo-share"
                aria-label="공유 카드 만들기"
                disabled={display.score == null}
                aria-expanded={shareOpen}
                onClick={() => setShareOpen(true)}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 15V4" /><path d="m7.5 8 4.5-4.5L16.5 8" /><path d="M5 13v6a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-6" /></svg>
              </button>
            </div>
          )}
          {shareOpen && display.score != null && (
            <div className="share-sheet hr-share-sheet" role="dialog" aria-label="공유 미리보기">
              <b>이렇게 공유돼요</b>
              <p className="evidence">
                오늘 느좋력 {display.score}점{verdictOf(display) ? ` · ${verdictOf(display)}` : ""}
                {shareFormat === "story-9x16" ? " · 9:16 스토리" : " · 1:1 피드"}
                {shareIncludePhoto && displayImg
                  ? " · 얼굴 사진 포함"
                  : " · 사진 없이 점수만"}
              </p>
              <div className="chips" role="group" aria-label="공유 카드 포맷">
                <button
                  type="button"
                  className="chip"
                  aria-pressed={shareFormat === "story-9x16"}
                  onClick={() => setShareFormat("story-9x16")}
                >
                  9:16 스토리
                </button>
                <button
                  type="button"
                  className="chip"
                  aria-pressed={shareFormat === "square-1x1"}
                  onClick={() => setShareFormat("square-1x1")}
                >
                  1:1 피드
                </button>
              </div>
              {displayImg && (
                <label className="eval-consent">
                  <input
                    type="checkbox"
                    checked={shareIncludePhoto}
                    onChange={(e) => setShareIncludePhoto(e.target.checked)}
                  />
                  얼굴 사진도 포함하기
                </label>
              )}
              <div className="row">
                <button
                  className="btn btn-primary btn-small"
                  type="button"
                  onClick={() => {
                    setShareOpen(false);
                    void shareResult();
                  }}
                >
                  공유하기
                </button>
                <button
                  className="link-btn"
                  type="button"
                  onClick={() => setShareOpen(false)}
                >
                  취소
                </button>
              </div>
            </div>
          )}
          {!viewingRecord && session?.awaitingSaveConfirm && (
            <div className="notice" role="status">
              날짜를 알 수 없는 사진이라 오늘 기록에 자동 저장하지 않았어요.{" "}
              <button
                type="button"
                className="link-btn"
                disabled={saveMutation.isPending || content?.busy}
                onClick={() => void retrySave()}
              >
                {saveMutation.isPending ? "저장 중…" : "오늘 기록으로 저장"}
              </button>
            </div>
          )}
          {!viewingRecord && session?.keptExisting && (
            <div className="notice" role="status">
              이번 측정은 품질이 낮아 오늘의 기존 기록을 유지했어요.
            </div>
          )}
          {!viewingRecord && session?.saveError && (
            <div className="notice" role="alert">
              {session.saveError}{" "}
              {!guestSession && (
                <button
                  type="button"
                  className="link-btn"
                  disabled={saveMutation.isPending || content?.busy}
                  onClick={() => void retrySave()}
                >
                  {saveMutation.isPending ? "저장 중…" : "다시 저장"}
                </button>
              )}
            </div>
          )}

          {display.score != null && <section
            className="hr-hero score-card"
            aria-label="느좋력 점수"
          >
            <div className="hr-hero-score">
              <p className="hr-hero-label">오늘의 느좋력</p>
              <p className="hr-hero-num">
                {display.score}<small>점</small>
              </p>
              {verdictOf(display) && <p className="hr-hero-verdict">{verdictOf(display)}</p>}
            </div>
            {verdictPhoto && <VerdictPhoto key={verdictPhoto} src={verdictPhoto} />}
            {(guestSession || restored) && !sharedAdvice.busy && <p className="evidence" role="status">
              {display.evaluation?.scoring?.scoringMode === "hybrid" ? "규칙 30% + AI 70%" : "규칙 기반 점수"}
            </p>}
            {sharedAdvice.error && !viewingRecord && <p role="status" className="evidence">{sharedAdvice.error}</p>}
          </section>}
          {display.score == null && <p role="status">평가 범위가 부족해 종합 점수를 산출하기 어려워요.</p>}

          {/* L4 상세 접기 — 점수 카드 밖 독립 카드 */}
          <details className="hr-num-card result-details">
            <summary className="hr-num-head"><span className="hr-num-txt"><b>점수 상세보기</b><small>어디서 점수가 오르고 내렸는지</small></span><span className="hr-num-chev" aria-hidden="true">⌄</span></summary>
                <div className="hr-bar-meta">
                  <span>
                    {usualScore != null
                      ? `평소 ${usualScore}`
                      : "평소 기록 없음"}
                  </span>
                  <span>
                    {bestScore != null ? `최고 ${bestScore}` : ""}
                  </span>
                </div>
                {(scoreDelta != null && scoreDelta !== 0) ||
                resultCondition ? (
                  <p className="hr-score-delta">
                    {scoreDelta != null && scoreDelta !== 0
                      ? `지난 기록보다 ${scoreDelta > 0 ? "+" : ""}${scoreDelta}점`
                      : ""}
                    {scoreDelta != null &&
                    scoreDelta !== 0 &&
                    resultCondition
                      ? " · "
                      : ""}
                    {resultCondition ?? ""}
                  </p>
                ) : null}
            {display.evaluation?.scoring?.scoringMode === "hybrid" && (
              <p className="evidence">
                규칙 기반 {display.evaluation.scoring.ruleScore}점 × {Math.round(display.evaluation.scoring.appliedWeights.rule * 100)}%
                {" + "}AI 평가 {display.evaluation.scoring.vlmScore}점 × {Math.round(display.evaluation.scoring.appliedWeights.vlm * 100)}%
                {" = "}최종 {display.score}점
              </p>
            )}
            {/* 카테고리별 level·근거는 서로 다른 항목이라 근거 문구가
                같아도 합치지 않는다. 알 수 없는 카테고리는 표시하지 않는다. */}
            {categoryEvidence && <p className="hr-score-source">AI 평가</p>}
            {categoryEvidence && Object.entries(categoryEvidence)
              .filter(([key]) => key in VLM_CATEGORY_LABELS)
              .map(([key, item]) => {
                const score = item.level == null ? null : rubricLevelTo100(item.level);
                return <CauseBar key={key}
                  name={VLM_CATEGORY_LABELS[key as keyof typeof VLM_CATEGORY_LABELS]}
                  pctText={score == null ? "평가 불가" : `${score}점 · ${item.level}/10`}
                  widthPct={score}
                  evidence={hasCategoryEvidence(key, item) ? userEvidence(item.evidence) : undefined}>
                  {item.level != null && isValidScoringEvidence(item.evidence) && item.improvement &&
                    hasCategoryEvidence(key, item) &&
                    userEvidence(item.evidence) && allowedImprovement(item.improvement, excluded) &&
                    <p className="evidence"><b className="hr-point" data-point="개선 여지">개선 여지</b>{item.improvement}</p>}
                </CauseBar>;
              })}
            {display.evaluation?.scoring?.scoringMode === "hybrid" && display.categoryScores &&
              <p className="hr-score-source">규칙 기반 평가</p>}
            {display.scoreKind !== "basic" && display.evaluation?.scoring?.scoringMode !== "hybrid" && (
              <p className="verdict-sub hr-verdict-sub">
                {display.evaluation?.engine === "vnext"
                  ? "얼굴, 피부, 헤어, 스타일링, 분위기를 함께 평가했어요."
                  : display.scoreKind === "learned"
                  ? "검증된 학습형 모델이 산정한 느좋력이에요."
                  : display.scoreKind === "enhanced"
                    ? "헤어·스타일·분위기까지 포함한 느좋력이에요."
                    : "이전 방식으로 계산된 기록이라 지금 점수와 직접 비교하기 어려워요."}
              </p>
            )}
            {[...new Set((display.evaluation?.limitations ?? []).filter(userLimitation))]
              .map(t => <p key={t} className="evidence">{t}</p>)}
            {!display.evaluation && !viewingRecord && <p className="evidence">기기에서 측정한 기본 분석 결과예요.</p>}
            {display.scoreKind !== "learned" && display.categoryScores && (
              <div aria-label="느좋력 항목별 점수" style={{ marginTop: 8 }}>
                {(Object.keys(NEUJOH_CATEGORY_LABELS) as NeujohCategoryKey[]).map(
                  (k, i) => {
                    const v = display.categoryScores?.[k];
                    if (!isNum(v)) {
                      // 헤어·색상·분위기는 아래 실험 평가(VNext)의
                      // '학습 모델 없음'과 중복이라 기본 분석에서 표시하지 않는다.
                      if (k === "hairFraming" || k === "colorStyling" || k === "vibe") return null;
                      return (
                        <CauseBar
                          key={k}
                          name={NEUJOH_CATEGORY_LABELS[k]}
                          pctText="미포함"
                          widthPct={null}
                          evidence="측정 정보가 부족해요."
                          tone={i % 3}
                        />
                      );
                    }
                    return (
                      <CauseBar
                        key={k}
                        name={NEUJOH_CATEGORY_LABELS[k]}
                        pctText={`${Math.round(v)}점`}
                        widthPct={v}
                        tone={i % 3}
                      >
                        {ruleEvidence(display, k)}
                      </CauseBar>
                    );
                  },
                )}
              </div>
            )}
            <FaceDetails analysis={sharedAdvice.analysis} spans={display.evaluation?.faceSpans} />
            {display.scoreKind !== "learned" && display.skinSubScores && Object.values(display.skinSubScores).some(isNum) && (
              <details className="hr-score-technical">
                <summary>피부 표현 세부 점수</summary>
                {(
                  [
                    ["uniformity", "피부톤 균일함"],
                    ["redness", "붉은기"],
                    ["blemish", "잡티"],
                    ["texture", "피부 결"],
                    ["shine", "광택 균형"],
                  ] as const
                ).map(([k, label], i) => {
                  const v = display.skinSubScores?.[k];
                  if (!isNum(v)) return null;
                  return (
                    <CauseBar
                      key={k}
                      name={label}
                      pctText={`${Math.round(v)}점`}
                      widthPct={v}
                      tone={i % 3}
                    />
                  );
                })}
              </details>
            )}
            {display.scoreKind === "learned" && !display.evaluation?.canonical &&
              <p className="evidence">학습형 총점의 항목별 기여도는 확인하기 어려워요.</p>}
            <p className="evidence" style={{ marginTop: 8 }}>
              {display.evaluation?.scoring?.scoringMode !== "hybrid" && statusLabel(display)}
              {!viewingRecord && session?.saved
                ? " · 기록 저장 완료"
                : !viewingRecord && session?.pendingSave
                  ? " · 기록은 아직 저장 안 됨"
                  : ""}
              {display.qualityOk === false
                ? " · 촬영 조건 때문에 개인 기준선에는 반영되지 않아요"
                : ""}
              {" · 실험 지표라 외모 등급·호감 보장 아님, 의학적 진단도 아니에요."}
            </p>
            {(display.evaluation?.explanation?.length || display.evaluation?.canonical ||
              (viewingRecord && display.evaluation?.shadow) || Object.entries(categoryEvidence ?? {}).some(
                ([key, item]) => !hasCategoryEvidence(key, item))) ? (
              <details className="hr-score-technical">
                <summary>평가 기술 정보</summary>
                {Object.entries(categoryEvidence ?? {}).map(([key, item]) => {
                  const texts = [userEvidence(item.evidence),
                    item.level != null && userEvidence(item.evidence) && item.improvement &&
                      allowedImprovement(item.improvement, excluded) ? item.improvement : null]
                    .filter((text): text is string => !!text && !hasCategoryEvidence(key, item));
                  return texts.length > 0 && <p key={key} className="evidence">
                    {texts.join(" · ")}
                  </p>;
                })}
                {display.evaluation?.explanation?.length ? <>
                  {ruleEvidence(display, "harmony", true)}
                  {ruleEvidence(display, "skin", true)}
                </> : null}
                {[...new Set((display.evaluation?.explanation ?? []).filter(userEvidence))]
                  .map(t => <p key={t} className="evidence">{t}</p>)}
                {display.evaluation?.canonical && <EvaluationDetails value={display.evaluation.canonical} />}
                {viewingRecord && display.evaluation?.shadow && <>
                  <p className="evidence"><b>실험 평가 · VNext</b></p>
                  <EvaluationDetails value={display.evaluation.shadow} />
                </>}
              </details>
            ) : null}
          </details>

          {/* key 접두사 필수: 같은 Fragment 형제인 ChallengeCard와 key가
            겹치면(둘 다 measurementId) React reconciliation이 ViralPanel
            fiber를 매 렌더 새로 만들고 옛 DOM을 지우지 않아 박스 3이
            Orphan DOM으로 누적된다 (2026-12-27 실측 재현). */}
          {guestSession && recovered && !restored && <button type="button" className="link-btn"
            onClick={restoreTrial}>무료 AI 결과 다시 보기</button>}
          <ViralPanel key={`viral-${display.measurementId}-${display.revision}`}
            advice={sharedAdvice} measurementId={display.measurementId}
            faceSpans={display.evaluation?.faceSpans}
            scoreEvidence={[
              ...Object.values(categoryEvidence ?? {}).map(item => item.evidence),
              ...(longerMiddle(display.evaluation?.faceSpans) ? [faceFacts.middle.observation] : []),
            ]}
            reaction={state?.reaction ? { text: state.reaction, evidence: state.summary } : undefined}
            localAdvice={viewingRecord ? null : session?.advice ?? null}
            profile={profile}
            rules={display.evaluation?.rules ?? null}
            stylingOnly={!viewingRecord && !!session?.stylingOnly}
            onFeedback={guestSession || restored || viewingRecord ? undefined : submitFeedback}
            recaptureBusy={busy || cameraOpening}
            onRecapture={viewingRecord || !(guestSession || display.evaluation || session?.advice)
              ? undefined : () => requireGender(() => recaptureAfterFix())}
          />
          {viewingRecord && (
            <p className="evidence" style={{ marginTop: 12 }}>
              저장된 기록에서 새 심화 분석을 요청하려면 사진을 다시 찍어주세요.
            </p>
          )}

          {/* before / after */}
          {!viewingRecord && stylingBefore && session?.stylingOnly && (
            <div className="before-after hr-glass">
              <h4 className="advisor-h4">고치기 전후</h4>
              <div className="ba-grid">
                <figure>
                  <img src={stylingBefore.imgUrl} alt="수정 전 사진" />
                  <figcaption>
                    전 {stylingBefore.score != null ? `${stylingBefore.score}점` : ""}
                  </figcaption>
                </figure>
                <figure>
                  <img src={session.imgUrl} alt="수정 후 사진" />
                  <figcaption>
                    후 {display.score != null ? `${display.score}점` : ""}
                    {sameEngine(stylingBefore.result, display) && stylingBefore.score != null && display.score != null
                      ? ` (${display.score - stylingBefore.score >= 0 ? "+" : ""}${display.score - stylingBefore.score}점)`
                      : ""}
                  </figcaption>
                </figure>
              </div>
              <p className="evidence">
                점수 차이는 조명·자세 차이의 영향도 받아요. 같은 자리, 같은
                각도에서 찍을수록 비교가 정확해요.
              </p>
              {satisfaction ? (
                <p className="status" role="status">
                  {satisfaction}
                </p>
              ) : (
                <div className="row" role="group" aria-label="수정 결과 만족도">
                  {(
                    [
                      ["b", "후가 더 마음에 들어요"],
                      ["tie", "비슷해요"],
                      ["a", "전이 나아요"],
                    ] as const
                  ).map(([choice, label]) => (
                    <button
                      key={choice}
                      className="btn btn-ghost btn-small"
                      type="button"
                      onClick={() => {
                        if (guestSession) return openSignup();
                        setSatisfaction(
                          "의견 고마워요. 이 비교는 기기 안에서만 유지돼요.",
                        );
                        if (
                          Object.keys(stylingBefore.featureValues).length > 0 &&
                          Object.keys(session.featureValues).length > 0
                        ) {
                          void api
                            .savePreferencePair({
                              consent: true,
                              choice,
                              featuresA: stylingBefore.featureValues,
                              featuresB: session.featureValues,
                              algorithmVersion: ALGORITHM_VERSION,
                              featureSchemaVersion: FEATURE_SCHEMA_VERSION,
                            })
                            .then(() =>
                              setSatisfaction(
                                "의견 고마워요. 파생 측정값과 선택만 저장했어요 (사진은 저장 안 해요).",
                              ),
                            )
                            .catch(() => undefined);
                        }
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {viewingRecord && (
            <button className="hr-recheck" type="button" disabled={busy || cameraOpening}
              onClick={() => requireGender(() => void openCamera())}>
              {cameraOpening ? "카메라 권한 확인 중…" : "다시 찍어보기"}
            </button>
          )}
          {/* 6. 평소와 비교 (최근 7일 실데이터) */}
          <section
            className="hr-glass hr-compare compare-card"
            aria-label="평소와 비교"
          >
            <div className="hr-sec-head">
              <h3 className="hr-sec-title">평소와 비교</h3>
              <span className="hr-sec-note">최근 7일</span>
            </div>
            <p className="hr-compare-headline">
              {usualScore != null && display.score != null ? (
                display.score === usualScore ? (
                  <>평소와 <b>같은 점수예요.</b></>
                ) : (
                  <>
                    평소보다{" "}
                    <b>
                      {Math.abs(display.score - usualScore)}점{" "}
                      {display.score > usualScore ? "높아요." : "낮아요."}
                    </b>
                  </>
                )
              ) : (
                "아직 평소와 비교할 기록이 부족해요."
              )}
              {weekRank != null
                ? weekRank === 1
                  ? " 이번 주 가장 좋은 날이에요."
                  : ` 이번 주 ${weekRank}번째로 좋은 날이에요.`
                : ""}
            </p>
            <div
              className="hr-week"
              role="img"
              aria-label={`최근 7일 느좋력: ${weekDays
                .map(
                  (d) =>
                    `${relativeDayLabel(d.dateKey, todayKey)} ${
                      d.score != null ? `${d.score}점` : "기록 없음"
                    }`,
                )
                .join(", ")}`}
            >
              {weekDays.map((d) => (
                <div
                  key={d.dateKey}
                  className={
                    "hr-week-col" + (d.isDisplayDay ? " is-today" : "")
                  }
                >
                  <i
                    style={{
                      height:
                        d.score != null
                          ? `${clamp(Math.round((d.score - 45) * 1.5), 6, 56)}px`
                          : "6px",
                    }}
                  />
                  <span>
                    {d.dateKey === todayKey
                      ? "오늘"
                      : ["일", "월", "화", "수", "목", "금", "토"][
                          new Date(`${d.dateKey}T00:00:00`).getDay()
                        ]}
                  </span>
                </div>
              ))}
            </div>
            <p className="hr-compare-foot">
              {[
                usualScore != null ? `평소 평균 ${usualScore}점` : null,
                bestScore != null ? `최고 ${bestScore}점` : null,
                prevRecord && display.score != null
                  ? `${relativeDayLabel(prevRecord.dateKey, todayKey)} ${prevRecord.score}점에서 ${
                      display.score === prevRecord.score
                        ? "같은 점수예요"
                        : `${Math.abs(display.score - prevRecord.score)}점 ${
                            display.score > prevRecord.score
                              ? "올랐어요"
                              : "내렸어요"
                          }`
                    }`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {isNum(display.conditionScore) ? (
              <>
                <p className="evidence">
                  개인 컨디션 {Math.round(display.conditionScore)}점 (평소 =
                  75점). 느좋력과는 따로 보는 값이에요.
                </p>
                {(["puffiness", "skin", "fatigue"] as CategoryKey[]).map(
                  (k, i) => {
                    const s = display.categories[k];
                    if (!isNum(s)) return null;
                    return (
                      <CauseBar
                        key={k}
                        name={`${CONFIG.categoryLabels[k]} 컨디션`}
                        pctText={`${Math.round(s)}점`}
                        widthPct={s}
                        evidence={
                          s < 75
                            ? "평소보다 낮게 측정됐어요."
                            : "평소 수준 이상으로 측정됐어요."
                        }
                        tone={i}
                      />
                    );
                  },
                )}
              </>
            ) : (
              <p className="evidence">
                서로 다른 {CONFIG.baseline.requiredDays}일 기록이 쌓이면 평소
                대비 변화를 비교할 수 있어요 (현재{" "}
                {Math.min(display.baselineDays, CONFIG.baseline.requiredDays)}/
                {CONFIG.baseline.requiredDays}일).
              </p>
            )}
          </section>

          {/* 공유 / 저장 / 기록 (핵심 순서 뒤 보조 액션) */}
          <div className="result-actions hr-result-actions">
            <button
              disabled={display.score == null}
              className="btn btn-ghost btn-small"
              type="button"
              onClick={() => {
                setShareOpen(true);
                resultRef.current?.scrollIntoView({ block: "start" });
              }}
            >
              공유
            </button>
            <button
              className="btn btn-ghost btn-small"
              type="button"
              disabled={display.score == null}
              onClick={() => void downloadResult()}
            >
              이미지 저장
            </button>
            <button
              className="btn btn-ghost btn-small"
              type="button"
              onClick={() => {
                if (guestSession) return openSignup();
                setViewingId(null);
                setTab("history");
                window.scrollTo({ top: 0 });
              }}
            >
              {guestSession ? "기록 저장·보기" : "기록 보기"}
            </button>
          </div>
          <button
            type="button"
            className="link-btn hr-copy-btn"
            disabled={display.score == null}
            onClick={() => void copyResult()}
          >
            결과 문구 복사
          </button>
          {/* 7. 친구 대결 */}
          {display.score != null && !guestSession && display.measurementId && (viewingRecord || session?.saved) && (
            <ChallengeCard key={`challenge-${display.measurementId}-${display.revision}`} score={display.score} measurementId={display.measurementId} onShare={() => { setShareOpen(true); resultRef.current?.scrollIntoView({ block: "start" }); }} />
          )}
          {/* 가입 팝업 ready는 유효한 terminal 결과 기준이다. Rule-only·AI
              실패 fallback·unassessable도 확정 점수가 있으면 하단 도달 시
              안내한다. 미완료·로딩은 waiting/busy가 막는다. */}
          {guestSession && display.measurementId && (
              <TrialEnd key={`trial-end-${display.measurementId}`} id={display.measurementId}
                ready={guestSignupPopupReady({
                  guest: guestSession, measurementId: display.measurementId,
                  trialState: trial.isError ? null : trial.data?.state,
                  trialMeasurementId: trial.data?.measurementId,
                  resultActive, waiting, busy: busy || sharedAdvice.busy,
                  score: display.score,
                })}
                onReach={showTrialSignup} />
            )}
        </>
      )}
    </section>
  ) : null;

  const profileForm = () => (
    <div className="profile-form">
      <fieldset className="field">
        <legend>원하는 분위기 (복수 선택)</legend>
        <div className="chips" role="group" aria-label="원하는 분위기">
          {VIBE_OPTIONS.map((v) => (
            <button
              key={v}
              type="button"
              className="chip"
              aria-pressed={profileDraft.preferredVibes.includes(v)}
              onClick={() => toggleDraftList("preferredVibes", v)}
            >
              {v}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset className="field">
        <legend>관심 영역</legend>
        <div className="chips" role="group" aria-label="관심 영역">
          {STYLING_CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              className="chip"
              aria-pressed={profileDraft.preferredCategories.includes(c)}
              onClick={() => toggleDraftList("preferredCategories", c)}
            >
              {STYLING_CATEGORY_LABELS[c]}
            </button>
          ))}
        </div>
      </fieldset>
      <>
        <>
          <fieldset className="field">
            <legend>메이크업 선호</legend>
            <div className="chips" role="group" aria-label="메이크업 선호">
              {MAKEUP_OPTIONS.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  className="chip"
                  aria-pressed={profileDraft.makeupPreference === o.value}
                  onClick={() => updateDraft({ makeupPreference: o.value })}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="field">
            <legend>추천 안 받을 영역</legend>
            <div className="chips" role="group" aria-label="추천 안 받을 영역">
              {STYLING_CATEGORIES.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="chip"
                  aria-pressed={profileDraft.excludedCategories.includes(c)}
                  onClick={() => toggleDraftList("excludedCategories", c)}
                >
                  {STYLING_CATEGORY_LABELS[c]}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="field">
            <legend>스타일링에 쓸 수 있는 시간</legend>
            <div className="chips" role="group" aria-label="쓸 수 있는 시간">
              {(
                [
                  [60, "1분 이내"],
                  [180, "3분 정도"],
                  [600, "10분 정도"],
                  [null, "상관없어요"],
                ] as [number | null, string][]
              ).map(([sec, label]) => (
                <button
                  key={label}
                  type="button"
                  className="chip"
                  aria-pressed={
                    (profileDraft.availableTimeSeconds ?? null) === sec
                  }
                  onClick={() => updateDraft({ availableTimeSeconds: sec })}
                >
                  {label}
                </button>
              ))}
            </div>
          </fieldset>
        </>
      </>
    </div>
  );

  // 상황 맥락: 선택 추가 설정 (MY로 이동, 홈 단순화)
  const contextSettings = (
      <details className="fold context-fold">
        <summary>추가 설정 (선택) — 오늘 상황</summary>
      <div className="context-chips">
        <p className="context-label" id="occasionLabel">
          오늘 어디 가요? <span>(선택)</span>
        </p>
        <div className="chips" role="group" aria-labelledby="occasionLabel">
          {OCCASION_OPTIONS.map((o) => (
            <button
              key={o}
              className="chip"
              type="button"
              aria-pressed={occasion === o}
              onClick={() => setOccasion(occasion === o ? null : o)}
            >
              {o}
            </button>
          ))}
        </div>
        <p className="context-label" id="desiredLabel">
          원하는 느낌 <span>(선택)</span>
        </p>
        <div className="chips" role="group" aria-labelledby="desiredLabel">
          {VIBE_OPTIONS.map((o) => (
            <button
              key={o}
              className="chip"
              type="button"
              aria-pressed={desiredStyle === o}
              onClick={() => setDesiredStyle(desiredStyle === o ? null : o)}
            >
              {o}
            </button>
          ))}
        </div>
        <details className="fold">
          <summary>더 알려주기 (선택)</summary>
          <div className="chips" role="group" aria-label="메이크업 여부">
            <button
              className="chip"
              type="button"
              aria-pressed={makeupState === true}
              onClick={() => setMakeupState(makeupState === true ? null : true)}
            >
              메이크업 했어요
            </button>
            <button
              className="chip"
              type="button"
              aria-pressed={makeupState === false}
              onClick={() =>
                setMakeupState(makeupState === false ? null : false)
              }
            >
              메이크업 안 했어요
            </button>
          </div>
          <div className="row">
            <button
              className="btn btn-ghost btn-small"
              type="button"
              onClick={() => referenceRef.current?.click()}
            >
              {referenceUrl ? "참고 사진 바꾸기" : "평소 잘 나온 사진 추가"}
            </button>
            {referenceUrl && (
              <>
                <img
                  src={referenceUrl}
                  alt="참고 사진"
                  style={{
                    width: 44,
                    height: 44,
                    objectFit: "cover",
                    borderRadius: 10,
                  }}
                />
                <button
                  className="link-btn"
                  type="button"
                  onClick={() => setReferenceUrl(null)}
                >
                  제거
                </button>
              </>
            )}
            <span className="status">
              참고 사진은 기기 메모리에만 두고, AI 맞춤에 동의할 때만 함께
              전송돼요.
            </span>
          </div>
          <input
            ref={referenceRef}
            className="sr-only-input"
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*,.heic,.heif"
            aria-label="참고 사진 선택"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              loadImageFile(file)
                .then((canvas) =>
                  setReferenceUrl(styleRoiDataUrl(canvas, undefined, 640)),
                )
                .catch(() => toast("이 사진은 브라우저에서 열 수 없어요"));
            }}
          />
        </details>
      </div>
      </details>
  );

  /* 홈 최근 기록 카드: 오늘 결과 > 마지막 기록 순, 없으면 숨긴다 */
  const recentScore = todayDisplay?.score ?? latestRecord?.score ?? null;
  const recentTitle =
    todayDisplay?.score != null
      ? `오늘 느좋력 ${todayDisplay.score}점`
      : latestRecord
        ? `${relativeDayLabel(latestRecord.dateKey, todayKey)} 느좋력 ${latestRecord.score}점`
        : null;
  const recentSub =
    todayDisplay?.score != null
      ? `${verdictOf(todayDisplay)}${
          forecastFor(todayDisplay)
            ? ` · ${forecastFor(todayDisplay)?.headline}`
            : ""
        }`
      : trend?.avg7 != null
        ? `최근 7일 평균 ${Math.round(trend.avg7)}점 · 오늘은 어떨까요?`
        : "오늘은 어떨까요?";

  const homeNotices = (
    <>
      {runtimeConfig?.staging ? (
        <p className="hint" role="note">
          테스트 환경이에요. 기록은 임시 저장되어 서버 재시작 시 사라질 수
          있어요.
        </p>
      ) : null}
      {data.data?.forbidden && (
        <div className="notice" role="status">
          저장된 기록은 소유자만 볼 수 있어요. 이 화면에서는 기록을 표시하지
          않아요.
        </div>
      )}
      {data.isError && (
        <div className="notice" role="alert">
          저장된 기록을 불러오지 못했어요.{" "}
          <button
            type="button"
            className="link-btn"
            onClick={() => void data.refetch()}
          >
            다시 불러오기
          </button>
        </div>
      )}
      {!secureCamera && (
        <div className="notice" role="status">
          이 환경에서는 카메라를 바로 열 수 없어요. 사진으로 check를
          이용해주세요.
        </div>
      )}

    </>
  );
  const homeErrors = (
    <>
      {cameraOpening && (
        <div className="notice" role="status">
          카메라 권한을 확인하고 있어요.
          {cameraHint ? ` ${cameraHint}` : ""} 오래 걸리면 사진으로 check를
          먼저 이용할 수 있어요.
        </div>
      )}
      {cameraEnv.isKakaoInApp && !cameraError && (
        <div className="kakao-fallback" role="note">
          <b>카카오톡 안에서는 카메라가 열리지 않을 수 있어요</b>
          <p>외부 브라우저로 열거나, 카메라 앱·사진으로 바로 check할 수 있어요.</p>
          <div className="row">
            <a
              className="btn btn-primary btn-small"
              href={kakaoExternalBrowserUrl(
                typeof window !== "undefined" ? window.location.href : "",
              )}
            >
              외부 브라우저로 열기
            </a>
            <button
              className="btn btn-ghost btn-small"
              type="button"
              disabled={busy}
              onClick={() => requireGender(() => captureRef.current?.click())}
            >
              카메라 앱으로 촬영
            </button>
            <button
              className="btn btn-ghost btn-small"
              type="button"
              onClick={() => void copyPageLink()}
            >
              링크 복사
            </button>
          </div>
        </div>
      )}
      {cameraError && (
        <div className="camera-error" role="alert">
          <b>{cameraError.title}</b>
          <p>{cameraError.body}</p>
          {cameraError.code && (
            <details className="error-details">
              <summary>기술 정보 보기</summary>
              <p className="camera-error-code">{cameraError.code}</p>
            </details>
          )}
          <div className="row">
            {!(cameraError.policyBlocked || cameraError.retryable === false) && (
              <button
                className="btn btn-primary btn-small"
                type="button"
                disabled={cameraOpening}
                onClick={() => requireGender(() => void openCamera())}
              >
                {cameraOpening ? "카메라 권한 확인 중…" : "카메라 다시 시도"}
              </button>
            )}
            {coarsePointer && (
              <button
                className="btn btn-ghost btn-small"
                type="button"
                onClick={() => requireGender(() => captureRef.current?.click())}
              >
                카메라 앱으로 촬영
              </button>
            )}
            <button
              className="btn btn-ghost btn-small"
              type="button"
              onClick={() => requireGender(() => galleryRef.current?.click())}
            >
              사진으로 check
            </button>
            {cameraEnv.isKakaoInApp && (
              <>
                <a
                  className="btn btn-ghost btn-small"
                  href={kakaoExternalBrowserUrl(
                    typeof window !== "undefined" ? window.location.href : "",
                  )}
                >
                  외부 브라우저로 열기
                </a>
                <button
                  className="btn btn-ghost btn-small"
                  type="button"
                  onClick={() => void copyPageLink()}
                >
                  링크 복사
                </button>
              </>
            )}
            <button
              className="link-btn"
              type="button"
              onClick={() => setCameraError(null)}
            >
              닫기
            </button>
          </div>
        </div>
      )}
      {analysisError && (
        <div className="camera-error" role="alert">
          <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
            <img
              src={analysisError.imgUrl}
              alt="분석 대기 중인 사진"
              style={{
                width: 64,
                height: 64,
                objectFit: "cover",
                borderRadius: 12,
                flex: "none",
              }}
            />
            <div style={{ minWidth: 0 }}>
              <b>{analysisError.title}</b>
              <p>{analysisError.body}</p>
              <details className="error-details">
                <summary>기술 정보 보기</summary>
                <p className="camera-error-code">{analysisError.code}</p>
              </details>
            </div>
          </div>
          <div className="row">
            {analysisError.retryable && (
              <button
                className="btn btn-primary btn-small"
                type="button"
                disabled={busy}
                onClick={retryPendingPhoto}
              >
                같은 사진으로 다시 분석
              </button>
            )}
            <button
              className="btn btn-ghost btn-small"
              type="button"
              onClick={() => requireGender(() => galleryRef.current?.click())}
            >
              다른 사진 선택
            </button>
            <button
              className="link-btn"
              type="button"
              onClick={() => {
                pendingCanvasRef.current = null;
                setAnalysisError(null);
              }}
            >
              사진 버리기
            </button>
          </div>
        </div>
      )}

    </>
  );

  const homeSection =
    resultOpen && display && !viewingRecord ? (
      <div className="screen hr-screen">
        {resultSection}
        <footer className="home-footer">{legalLinks}</footer>
      </div>
    ) : (
      <div className="screen hr-screen">
        <figure className="hr-meme">
          <img src={memeMirrorUrl} alt="거울 보며 외모정병 온 밈" />
        </figure>

        <div className="hr-home-copy">
          <h1>
            오늘 나 이대로 나가도 됨?
          </h1>
          <p>
            <b>외모정병러를 위한 데일리 외모체크 앱.</b>
            <br />
            지금 얼굴, 사진으로 찍히면 어떨지 바로 확인해요.
          </p>
        </div>

        {homeNotices}
        {justSignedIn && <p role="status">로그인됐어요. 기록을 남기려면 사진을 다시 찍거나 골라주세요.</p>}
        {recovered && <button type="button" className="link-btn"
          onClick={restoreTrial}>무료 AI 결과 다시 보기</button>}

        {recentScore != null && recentTitle && (
          <section className="hr-glass hr-recent" aria-label="최근 기록">
            <button
              type="button"
              className="hr-last"
              onClick={() => {
                if (session && todayDisplay?.score != null &&
                    (!session.saved || (aiOn && session.imageBase64 && !content))) {
                  setResultOpen(true);
                } else {
                  setTab("history");
                }
                window.scrollTo({ top: 0 });
              }}
            >
              <svg className="hr-ring" viewBox="0 0 52 52" aria-hidden="true">
                <circle className="hr-ring-bg" cx="26" cy="26" r="22" />
                <circle
                  className="hr-ring-fg"
                  cx="26"
                  cy="26"
                  r="22"
                  strokeDasharray="138.2"
                  strokeDashoffset={138.2 * (1 - clamp(recentScore, 0, 100) / 100)}
                />
                <text x="26" y="32">
                  {recentScore}
                </text>
              </svg>
              <span className="hr-last-txt">
                <span className="hr-last-t1">{recentTitle}</span>
                <span className="hr-last-t2">{recentSub}</span>
              </span>
              <span className="hr-chev" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m9 5 7 7-7 7" /></svg>
              </span>
            </button>
          </section>
        )}

        <div>
          <div className="hr-check-row">
            {aiToggle}
            <button
              className="hr-cta"
              type="button"
              disabled={busy || cameraOpening}
              onMouseEnter={preloadModel}
              onFocus={preloadModel}
              onTouchStart={preloadModel}
              onClick={() => requireGender(() => void openCamera())}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 8h3l2-2.5h6L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" /><circle cx="12" cy="13.5" r="3.4" /></svg>
              {cameraOpening ? "카메라 권한 확인 중…" : "외모 체크하기"}
            </button>
          </div>
          <p className="hr-ai-note" role="status">
            {aiNote}
          </p>
        </div>

        <button
          className="hr-gallery"
          type="button"
          disabled={busy}
          onMouseEnter={preloadModel}
          onFocus={preloadModel}
          onTouchStart={preloadModel}
          onClick={() => requireGender(() => galleryRef.current?.click())}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2.5" /><circle cx="9" cy="10" r="1.6" /><path d="m5 17.5 4.5-4 3 2.5 3-3L20 17.5" /></svg>
          갤러리에서 고르기
        </button>
        {aiDetails}

        {homeErrors}

        <footer className="home-footer">{legalLinks}</footer>
      </div>
    );

  // 추이 차트: 산정 방식(scoreKind)이 다른 기록을 한 선으로 잇지 않는다.
  // 기간 안 가장 최근 기록과 같은 방식만 이어서 보여준다 (버전 분리).
  const chartKind =
    recentChart.length > 0
      ? recentChart[recentChart.length - 1]!.scoreKind
      : null;
  const chartSeries = chartKind
    ? recentChart.filter((c) => sameEngine(c, recentChart[recentChart.length - 1]!))
    : [];
  const chartKindLabel =
    recentChart.at(-1)?.evaluation?.scoring?.scoringMode === "hybrid" ? "AI 맞춤 포함" :
    chartKind === "basic"
      ? "기본 분석"
      : chartKind === "learned"
        ? "학습형 모델"
        : chartKind === "enhanced"
          ? "AI 맞춤 포함"
          : chartKind === "legacy"
            ? "이전 방식"
            : null;
  const chartPoints = (() => {
    const s = chartSeries.map((c) => c.score);
    if (s.length === 0) return [];
    const W = 300;
    const H = 110;
    const padX = 8;
    const top = 16;
    const bottom = 14;
    const min = Math.min(...s) - 4;
    const max = Math.max(...s) + 4;
    return s.map((v, i) => ({
      x:
        s.length === 1
          ? W / 2
          : padX + (W - padX * 2) * (i / (s.length - 1)),
      y: top + (H - top - bottom) * (1 - (v - min) / (max - min)),
      v,
    }));
  })();
  const chartLine = chartPoints
    .map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(" ");
  const weekdayLabel = (dateKey: string) =>
    ["일요일", "월요일", "화요일", "수요일", "목요일", "금요일", "토요일"][
      new Date(`${dateKey}T00:00:00`).getDay()
    ];
  const fullDateLabel = (dateKey: string) => {
    const d = new Date(`${dateKey}T00:00:00`);
    return `${d.getMonth() + 1}월 ${d.getDate()}일`;
  };

  const historySection = (
    <div className="screen mock-screen">
      <header className="screen-head">
        <h1>기록</h1>
        <p>예전의 나와 지금의 나, 뭐가 달라졌을까?</p>
      </header>

      <LongTermSection toast={toast} guest={guestSession} withdrawalEpoch={comparisonEpoch} />
      {!guestSession && !withdrawing && <WrappedCard key={data.data?.baselineRevision} />}

      {viewingRecord && resultSection}

      <section
        className="section mock-glass"
        aria-labelledby="historyTitle"
      >
        <div className="mock-sec-head">
          <h2 id="historyTitle" className="mock-sec-title">
            느좋력 추이
          </h2>
          <div className="segmented mock-seg" role="group" aria-label="기간 선택">
            {([7, 30, 0] as const).map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={historyRange === d}
                className={historyRange === d ? "active" : ""}
                onClick={() => setHistoryRange(d)}
              >
                {d === 0 ? "전체" : `${d}일`}
              </button>
            ))}
          </div>
        </div>
        <div className="mock-stats">
          <div>
            <span>평균</span>
            <b>
              {chartSeries.length > 0
                ? Math.round(
                    chartSeries.reduce((a, c) => a + c.score, 0) /
                      chartSeries.length,
                  )
                : "–"}
              {chartSeries.length > 0 && <small>점</small>}
            </b>
          </div>
          <div>
            <span>최고</span>
            <b>
              {chartSeries.length > 0
                ? Math.max(...chartSeries.map((c) => c.score))
                : "–"}
              {chartSeries.length > 0 && <small>점</small>}
            </b>
          </div>
          <div>
            <span>최근</span>
            <b>
              {chartSeries.length > 0
                ? chartSeries[chartSeries.length - 1]!.score
                : "–"}
              {chartSeries.length > 0 && <small>점</small>}
            </b>
          </div>
        </div>
        {chartSeries.length > 0 ? (
          <div className="mock-chart">
            <svg
              viewBox="0 0 300 110"
              role="img"
              aria-label={`느좋력 점수 추이 그래프 (${chartKindLabel} 기록 ${chartSeries.length}개)`}
            >
              {chartPoints.length > 1 && (
                <path
                  d={`${chartLine} L${chartPoints[chartPoints.length - 1]!.x.toFixed(1)} 110 L${chartPoints[0]!.x.toFixed(1)} 110 Z`}
                  className="mock-chart-area"
                />
              )}
              {chartPoints.length > 1 && (
                <path d={chartLine} className="mock-chart-line" />
              )}
              {chartPoints.map((p, i) => (
                <circle
                  key={chartSeries[i]!.id}
                  cx={p.x}
                  cy={p.y}
                  r={i === chartPoints.length - 1 ? 4.5 : 3}
                  className={
                    "mock-chart-dot" +
                    (i === chartPoints.length - 1 ? " last" : "")
                  }
                />
              ))}
              <text
                x={Math.min(chartPoints[chartPoints.length - 1]!.x, 286)}
                y={chartPoints[chartPoints.length - 1]!.y - 11}
                textAnchor="middle"
                className="mock-chart-last"
              >
                {chartPoints[chartPoints.length - 1]!.v}
              </text>
            </svg>
            <div className="mock-chart-axis" aria-hidden="true">
              <span>{fullDateLabel(chartSeries[0]!.dateKey)}</span>
              <span>
                {chartSeries[chartSeries.length - 1]!.dateKey === todayKey
                  ? "오늘"
                  : fullDateLabel(
                      chartSeries[chartSeries.length - 1]!.dateKey,
                    )}
              </span>
            </div>
          </div>
        ) : (
          <div className="empty">
            {checks.length === 0
              ? "아직 기록이 없어요. 첫 check를 하면 추이가 보여요."
              : "이 기간 기록이 없어요."}
          </div>
        )}
        {chartKindLabel && recentChart.length !== chartSeries.length && (
          <p className="evidence">
            산정 방식이 다른 기록은 섞지 않아요. 지금은 {chartKindLabel}{" "}
            기록만 이어서 보여줘요.
          </p>
        )}
        {checks.length > 0 &&
          (trend && trend.n30 >= 3 ? (
            <p className="evidence">
              최근 7일 평균 {trend.avg7 != null ? trend.avg7.toFixed(1) : "-"}
              점 ({trend.n7}일) · 최근 30일 평균{" "}
              {trend.avg30 != null ? trend.avg30.toFixed(1) : "-"}점 (
              {trend.n30}일)
              {trend.prev7 != null && trend.avg7 != null
                ? ` · 이전 7일 대비 ${trend.avg7 - trend.prev7 >= 0 ? "+" : ""}${(trend.avg7 - trend.prev7).toFixed(1)}점`
                : ""}
            </p>
          ) : (
            <p className="evidence">기록이 3일분 쌓이면 추세를 보여드려요.</p>
          ))}
        {checks.length > 0 && (
          <div className="baseline-progress">
            <div className="cause-head">
              <span className="cause-name">평소 기록 모으기</span>
              <span className="cause-pct">
                {Math.min(qualityDays, CONFIG.baseline.requiredDays)} /{" "}
                {CONFIG.baseline.requiredDays}일
              </span>
            </div>
            <div className="bar">
              <div
                className="bar-fill"
                style={{
                  width: `${clamp((qualityDays / CONFIG.baseline.requiredDays) * 100, 0, 100)}%`,
                }}
              />
            </div>
            <p className="evidence">
              {baselineDone
                ? "평소 기록이 모였어요. 평소와 비교할 수 있어요."
                : "서로 다른 5일의 기록부터 평소와 비교할 수 있어요. 느좋력 점수는 이와 무관해요."}
            </p>
          </div>
        )}
      </section>

      <section className="section mock-glass" aria-labelledby="pastTitle">
        <div className="mock-sec-head">
          <h2 id="pastTitle" className="mock-sec-title">
            지난 기록
          </h2>
          {checks.length > 0 && (
            <span className="mock-sec-note">
              총 {checks.length}개{nextCursor ? " 이상" : ""}
            </span>
          )}
        </div>
        {data.isPending && !guestSession ? (
          <div className="empty">저장된 기록을 불러오는 중이에요…</div>
        ) : checks.length === 0 ? (
          <div className="empty">
            <p>아직 기록이 없어요.</p>
            <button
              type="button"
              className="btn btn-primary btn-small"
              onClick={() => setTab("home")}
            >
              첫 check 하러 가기
            </button>
          </div>
        ) : (
          <>
            <ul className="history-list mock-rows">
              {checks.slice(0, historyVisible).map((c) => {
                const idx = checks.indexOf(c);
                const prev = checks
                  .slice(idx + 1)
                  .find((p) => sameEngine(p, c));
                const delta = prev ? c.score - prev.score : null;
                return (
                  <li key={c.id} className="mock-row-wrap">
                    <button
                      type="button"
                      className="hist-main mock-row"
                      aria-label={`${fullDateLabel(c.dateKey)} 기록 ${c.score}점 자세히 보기`}
                      onClick={() => {
                        setViewingId(c.id);
                        requestAnimationFrame(() =>
                          resultRef.current?.scrollIntoView({
                            behavior: "smooth",
                            block: "start",
                          }),
                        );
                      }}
                    >
                      <span className="mock-row-date">
                        <span className="mock-row-d1">
                          {fullDateLabel(c.dateKey)}
                        </span>
                        <span className="mock-row-d2">
                          {weekdayLabel(c.dateKey)}
                          {c.dateKey === todayKey ? " · 오늘" : ""}
                          {c.evaluation?.scoring?.scoringMode === "hybrid" ? " · AI 맞춤 포함" :
                            c.scoreKind === "basic"
                            ? " · 기본 분석"
                            : c.scoreKind === "learned"
                              ? " · 학습형 모델"
                              : c.scoreKind === "enhanced"
                                ? " · AI 맞춤 포함"
                                : " · 이전 방식"}
                          {!c.qualityOk ? " · 기준선 제외" : ""}
                        </span>
                      </span>
                      <span className="mock-row-verdict">
                        {verdictForRecordAt(idx)}
                      </span>
                      <span className="mock-row-score">
                        <span className="mock-row-s">{c.score}</span>
                        <span
                          className={
                            "mock-row-delta" +
                            (delta != null && delta > 0 ? " up" : "")
                          }
                        >
                          {delta == null
                            ? "–"
                            : delta > 0
                              ? `▲ ${delta}`
                              : delta < 0
                                ? `▼ ${-delta}`
                                : "–"}
                        </span>
                      </span>
                    </button>
                    {confirmDeleteId === c.id ? (
                      <button
                        type="button"
                        className="hist-del confirm"
                        aria-label={`${fullDateLabel(c.dateKey)} 기록 삭제 확인`}
                        disabled={deleteMutation.isPending}
                        onClick={() => {
                          setConfirmDeleteId(null);
                          if (viewingId === c.id) setViewingId(null);
                          deleteMutation.mutate(c.id);
                        }}
                      >
                        삭제?
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="hist-del"
                        aria-label={`${fullDateLabel(c.dateKey)} 기록 삭제`}
                        onClick={() => setConfirmDeleteId(c.id)}
                      >
                        ×
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {(historyVisible < checks.length || nextCursor) && (
              <button
                type="button"
                className="mock-more"
                disabled={loadingMore}
                onClick={() => {
                  if (historyVisible < checks.length) {
                    setHistoryVisible((v) => v + 10);
                  } else {
                    setHistoryVisible((v) => v + 10);
                    void loadMore();
                  }
                }}
              >
                {loadingMore ? "불러오는 중…" : "이전 기록 더 보기"}
              </button>
            )}
          </>
        )}
      </section>
    </div>
  );

  const profileName = guestSession ? "게스트" : "내 프로필";
  const earliestCheck =
    checks.length > 0 ? checks[checks.length - 1]! : null;
  const togetherDays = earliestCheck
    ? dayDiff(earliestCheck.dateKey, todayKey) + 1
    : null;

  const mySection = (
    <div className="screen mock-screen">
      <header className="screen-head">
        <h1>MY</h1>
        <p>내 정보와 설정을 관리해요</p>
      </header>

      <section className="section mock-glass" aria-label="프로필">
        <div className="mock-profile">
          <span className="mock-avatar" aria-hidden="true">
            {profileName.slice(0, 1)}
          </span>
          <span className="mock-profile-txt">
            <span className="mock-profile-name">{profileName}</span>
            <span className="mock-profile-meta">
              {checks.length > 0
                ? `기록 ${checks.length}개${nextCursor ? " 이상" : ""} · 함께한 지 ${togetherDays}일째`
                : guestSession
                  ? "로그인하면 기록이 저장돼요"
                  : "아직 기록이 없어요"}
            </span>
          </span>
          <span className="mock-chev" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m9 5 7 7-7 7" />
            </svg>
          </span>
        </div>
      </section>

      {guestSession ? <section className="section mock-glass">
        <button type="button" className="mock-set-row mock-link-row" onClick={openSignup}>
          추구미 추천 · 취향 설정
        </button>
        <button type="button" className="mock-set-row mock-link-row" onClick={openSignup}>
          기록 기반 진단 · 장기 비교
        </button>
        {aiDetails}
      </section> : <>
      <section className="section mock-glass" aria-labelledby="genderTitle">
        <div className="mock-sec-head">
          <h2 id="genderTitle" className="mock-sec-title">
            성별
          </h2>
          <span className="mock-sec-note">언제든 바꿀 수 있어요</span>
        </div>
        <div className="mock-gender" role="group" aria-label="성별 선택">
          {GENDER_OPTIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              aria-pressed={effectiveGender === o.value}
              onClick={() => {
                updateDraft({
                  genderPreference: o.value,
                  ...(profileDraft.preferredCategories.length === 0
                    ? { preferredCategories: suggestedCategories(o.value) }
                    : {}),
                });
                chooseGender(o.value);
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
        <p className="mock-field-note">
          스타일링 추천 기준에만 쓰이고, 느좋력 점수에는 영향을 주지
          않아요.
        </p>
      </section>

      <section className="section mock-glass mock-settings" aria-labelledby="settingsTitle">
        <h2 id="settingsTitle" className="mock-sec-title">
          설정
        </h2>
        <div className="mock-set-row">
          <span className="mock-set-txt">
            <span className="mock-set-t1">알림</span>
            <span className="mock-set-t2">
              고른 시간대 안에서 랜덤한 시각에 알려줘요. 이 페이지를
              열어둔 동안 동작해요.
            </span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={alarmEnabled}
            aria-label="알림"
            disabled={settingsMutation.isPending}
            className={"switch" + (alarmEnabled ? " on" : "")}
            onClick={toggleAlarm}
          >
            <span className="switch-knob" aria-hidden="true" />
          </button>
        </div>
        {alarmEnabled && (
          <>
            <div className="chips" role="group" aria-label="알림 시간대">
              {(Object.keys(ALARM_SLOTS) as AlarmSlot[]).map((slot) => (
                <button
                  key={slot}
                  className="chip"
                  type="button"
                  aria-pressed={alarmSlot === slot}
                  disabled={settingsMutation.isPending}
                  onClick={() =>
                    settingsMutation.mutate({
                      alarmEnabled,
                      alarmSlot: slot,
                    })
                  }
                >
                  {ALARM_LABELS[slot]}
                </button>
              ))}
            </div>
            <span className="status" role="status">
              {alarmStatus}
            </span>
          </>
        )}
          <div className="mock-set-row">
            <span className="mock-set-txt">
              <span className="mock-set-t1">학습형 채점 전송 동의</span>
              <span className="mock-set-t2">
                학습형 채점은 종료됐어요. AI 맞춤에서 분석할 수 있어요.
              </span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={false}
              aria-label="학습형 채점 전송 동의"
              disabled
              className="switch"
            >
              <span className="switch-knob" aria-hidden="true" />
            </button>
          </div>
        {aiDetails}
      </section>

      </>}
      <section className="section mock-glass" aria-labelledby="dataTitle">
        <h2 id="dataTitle" className="mock-sec-title">
          내 데이터
        </h2>
        {!guestSession && recovered && <button type="button" className="mock-set-row mock-link-row"
          disabled={withdrawing} onClick={() => void withdrawAiConsent(true)}>
          무료 체험 동의 철회 및 임시 결과 삭제
        </button>}
        <button type="button" className="mock-set-row mock-link-row"
              aria-expanded={confirmWithdrawal} disabled={withdrawing}
              onClick={() => setConfirmWithdrawal(value => !value)}>
              <span className="mock-set-txt">
                <span className="mock-set-t1">AI 맞춤 동의 철회</span>
                <span className="mock-set-t2">{guestSession ? "무료 분석 결과를 삭제해요" : "AI 분석을 삭제하고 기존 기록은 규칙 점수로 복원해요"}</span>
              </span>
            </button>
            {confirmWithdrawal && (
              <div className="mock-confirm" role="alert">
                <p>AI 맞춤 동의를 철회할까요? {guestSession
                  ? "무료 분석 결과가 삭제되고 체험 횟수는 복원되지 않아요."
                  : "저장된 AI 분석과 혼합 점수로 만든 대결 링크가 삭제돼요. 측정 기록은 남아요."}</p>
                <div className="mock-confirm-btns">
                  <button type="button" className="mock-confirm-cancel" disabled={withdrawing}
                    onClick={() => setConfirmWithdrawal(false)}>취소</button>
                  <button type="button" className="mock-confirm-del" disabled={withdrawing}
                    onClick={() => void withdrawAiConsent()}>{withdrawing ? "철회 중…" : "동의 철회하기"}</button>
                </div>
              </div>
            )}
        {!guestSession && <>
        <button
          type="button"
          className="mock-set-row mock-link-row"
          onClick={() => void exportRecords("json")}
        >
          <span className="mock-set-txt">
            <span className="mock-set-t1">기록 내보내기</span>
            <span className="mock-set-t2">
              날짜·점수·평가 문구를 파일로 받아요
            </span>
          </span>
          <span className="mock-chev" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m9 5 7 7-7 7" />
            </svg>
          </span>
        </button>
        <button
          type="button"
          className="link-btn"
          onClick={() => void exportRecords("csv")}
        >
          CSV로 내보내기
        </button>
        <button
          type="button"
          className="mock-set-row mock-link-row"
          aria-expanded={confirmReset}
          onClick={() => setConfirmReset((v) => !v)}
        >
          <span className="mock-set-txt">
            <span className="mock-set-t1 danger">기록 전체 삭제</span>
            <span className="mock-set-t2">
              모든 기록과 추이가 사라져요
            </span>
          </span>
          <span className="mock-chev" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m9 5 7 7-7 7" />
            </svg>
          </span>
        </button>
        {confirmReset && (
          <div className="mock-confirm" role="alert">
            <p>
              기록 {checks.length}개를 전부 삭제할까요?
              <br />
              삭제하면 되돌릴 수 없어요.
            </p>
            <div className="mock-confirm-btns">
              <button
                type="button"
                className="mock-confirm-cancel"
                onClick={() => setConfirmReset(false)}
              >
                취소
              </button>
              <button
                type="button"
                className="mock-confirm-del"
                disabled={resetMutation.isPending}
                onClick={() => {
                  setConfirmReset(false);
                  resetMutation.mutate();
                }}
              >
                삭제하기
              </button>
            </div>
          </div>
        )}
        {confirmDeletePersonalization ? (
          <button
            type="button"
            className="link-btn confirm"
            onClick={() => {
              setConfirmDeletePersonalization(false);
              void profileApi
                .deletePersonalization()
                .then(() => {
                  profileDraftDirtyRef.current = false;
                  setProfileDraft(emptyProfile());
                  queryClient.setQueryData(["stylingProfile"], {
                    profile: null,
                  });
                  toast("개인화 취향과 피드백을 삭제했어요");
                })
                .catch(() => toast("개인화 삭제에 실패했어요"));
            }}
          >
            정말 취향·추천 피드백을 지울까요? 다시 누르면 삭제돼요
          </button>
        ) : (
          <button
            type="button"
            className="link-btn"
            onClick={() => setConfirmDeletePersonalization(true)}
          >
            개인화 데이터 삭제
          </button>
        )}
        </>}
      </section>

      {!guestSession && <section
        className="section mock-glass taste-box"
        aria-labelledby="profileTitle"
      >
        <div className="mock-sec-head">
          <h2 id="profileTitle" className="mock-sec-title">
            스타일링 취향
          </h2>
          <span className="mock-sec-note">추천 맞춤용</span>
        </div>
        <p className="taste-desc">
          추천을 나에게 맞추는 데만 써요. 언제든 바꾸거나 위에서 개인화를
          삭제할 수 있어요.
        </p>
        {profileForm()}
        {contextSettings}
        <div className="taste-save-row">
          <button
            type="button"
            className="btn btn-primary taste-save"
            disabled={saveProfileMutation.isPending}
            onClick={() => {
              if (
                profileDraft.genderPreference !== "male" &&
                profileDraft.genderPreference !== "female"
              ) {
                toast("성별을 먼저 선택해주세요");
                return;
              }
              try {
                window.localStorage.setItem(
                  "oemo-gender",
                  profileDraft.genderPreference,
                );
              } catch { /* 세션 내 상태로만 유지 */ }
              setLocalGender(profileDraft.genderPreference);
              saveProfileMutation.mutate({
                ...profileDraft,
                onboardingDone: true,
              });
            }}
          >
            {saveProfileMutation.isPending ? "저장 중…" : "취향 저장"}
          </button>
        </div>
      </section>}
      <section className="section mock-glass" aria-labelledby="legalTitle">
        <h2 id="legalTitle" className="mock-sec-title">
          약관과 개인정보
        </h2>
        <details
          className="fold"
          open={legalOpen === "terms"}
          onToggle={(e) =>
            setLegalOpen(
              (e.target as HTMLDetailsElement).open ? "terms" : null,
            )
          }
        >
          <summary>이용약관</summary>
          <p>
            외모체크의 점수는 아직 다듬는 중인 실험 지표예요. 객관적인 외모
            등급이나 다른 사람이 느끼는 호감을 보장하지 않으며, 오늘
            스타일링을 점검하는 참고로만 이용해 주세요. 의학적 진단·치료
            목적이 아니에요.
          </p>
        </details>
        <details
          className="fold"
          open={legalOpen === "privacy"}
          onToggle={(e) =>
            setLegalOpen(
              (e.target as HTMLDetailsElement).open ? "privacy" : null,
            )
          }
        >
          <summary>개인정보처리방침</summary>
          <ul className="legal-list">
            <li>
              <b>원본 사진</b> — 기본 측정은 기기에서 진행해요. 서버 채점에 동의하면 사진을
              채점 서버로 전송해요. 채점과 심화 분석에 사용한 원본 사진은 서버에 저장하지 않아요.
            </li>
            <li>
              <b>무료 체험</b> — 분석 결과와 측정값은 15분 동안 다시 볼 수 있어요.
              체험 구분용 쿠키와 사용 여부는 최대 90일 동안 유지해요. 요청 상태와 비용, IP의 해시값은 사용량 관리에 써요.
            </li>
            <li>
              <b>저장되는 기록</b> — 점수, 측정값, 평가 근거, 사진의 해시와 촬영 시각을 기록해요.
              심화 분석을 요청하면 추천 결과도 저장해요.
            </li>
            <li>
              <b>AI 맞춤 분석</b> — AI 맞춤을 켜면 사진 한 장을 외부 AI에 보내 분석해요. 원본은 우리 서버에 저장하지 않으며, 분석 제공자의 처리 정책은 이 방침에 따로 고지해요.
              토글을 끄면 새 분석만 중단돼요. MY의 내 데이터에서 동의를 철회하면 AI 분석을 삭제하고 혼합 점수를 측정 당시의 규칙 점수로 복원해요.
            </li>
            <li>
              <b>개인화 취향</b> — 성별·분위기·관심 영역과 추천 피드백은
              추천을 맞추는 데만 쓰고, 위 &ldquo;개인화 데이터
              삭제&rdquo;로 지울 수 있어요.
            </li>
            <li>
              <b>삭제</b> — 기록 탭에서 날짜별 기록을, 위에서 전체 기록과
              기준선을 지울 수 있어요.
            </li>
          </ul>
        </details>
        <details className="fold">
          <summary>점수 산정 방식과 한계</summary>
          <p>
            느좋력은 지금 촬영된 얼굴과 스타일링이 주는 인상을 평가해요.
            AI 맞춤을 켜면 얼굴 조화, 피부 표현, 스타일링, 전체 분위기를 함께 평가해요.
            네 항목을 모두 평가할 수 있을 때만 기본 점수와 AI 평가를 합산해요.
            개인 컨디션(평소 대비)은 느좋력과 따로
            표시돼요. 검증용 사진 모음이 아직 없어 결과는 실험 단계이며,
            측정 품질 수치는 정확도 확률이 아니에요.
          </p>
        </details>
      </section>

      <details className="fold advanced-fold">
        <summary>고급</summary>
      <section className="section" aria-labelledby="prefTitle">
        <h2 id="prefTitle">내 사진 인상 피드백</h2>
        <p className="hint">
          최근 check한 사진 2장 중 인상이 더 좋은 쪽을 고르면 개인 선호도를
          학습하는 데 써요. 사진은 저장·전송되지 않고, 동의하면 파생
          측정값과 선택만 저장돼요.
          {prefModel.data && prefModel.data.pairCount > 0
            ? ` 지금까지 ${prefModel.data.pairCount}번 골라주셨어요.`
            : ""}
        </p>
        {prefPhotos.length >= 2 ? (
          <>
            <div className="ba-grid" style={{ marginTop: 12 }}>
              {prefPhotos.slice(-2).map((p, i) => (
                <figure key={i}>
                  <img src={p.imgUrl} alt={i === 0 ? "비교 사진 A" : "비교 사진 B"} />
                  <figcaption>{i === 0 ? "A" : "B"}</figcaption>
                </figure>
              ))}
            </div>
            <label className="eval-consent" style={{ marginTop: 12 }}>
              <input
                type="checkbox"
                checked={prefConsent}
                onChange={(e) => setPrefConsent(e.target.checked)}
              />
              <span>
                파생 측정값과 선택 결과를 저장하는 데 동의해요. 언제든 아래에서
                삭제할 수 있어요.
              </span>
            </label>
            <div className="row">
              {([ "a", "b", "tie"] as const).map((choice) => (
                <button
                  key={choice}
                  className="btn btn-ghost btn-small"
                  type="button"
                  disabled={!prefConsent}
                  onClick={() => {
                    const [pa, pb] = prefPhotos.slice(-2);
                    if (!pa || !pb) return;
                    void api
                      .savePreferencePair({
                        consent: true,
                        choice,
                        featuresA: pa.features,
                        featuresB: pb.features,
                        algorithmVersion: ALGORITHM_VERSION,
                        featureSchemaVersion: FEATURE_SCHEMA_VERSION,
                      })
                      .then((r) => {
                        toast(`피드백 저장 완료 (${r.pairCount}쌍)`);
                        setPrefPhotos([]);
                        void queryClient.invalidateQueries({
                          queryKey: ["preferenceModel"],
                        });
                      })
                      .catch(() => toast("피드백 저장에 실패했어요"));
                  }}
                >
                  {choice === "a"
                    ? "A가 더 마음에 듦"
                    : choice === "b"
                      ? "B가 더 마음에 듦"
                      : "비슷함"}
                </button>
              ))}
              <button
                className="link-btn"
                type="button"
                onClick={() => setPrefPhotos([])}
              >
                건너뛰기
              </button>
            </div>
          </>
        ) : (
          <p className="evidence" style={{ marginTop: 10 }}>
            사진을 2번 check하면 여기서 비교할 수 있어요.
          </p>
        )}
        {(prefModel.data?.pairCount ?? 0) > 0 && (
          <button
            className="link-btn"
            type="button"
            onClick={() => {
              void api
                .deletePreferences({})
                .then(() => {
                  toast("선호도 데이터를 삭제했어요");
                  void queryClient.invalidateQueries({
                    queryKey: ["preferenceModel"],
                  });
                })
                .catch(() => toast("삭제에 실패했어요"));
            }}
          >
            선호도 데이터 삭제
          </button>
        )}
      </section>

      <div className="dev-entry">
        {confirmDev ? (
          <span>
            개발자 평가 화면으로 이동할까요?{" "}
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                try {
                  window.localStorage.setItem("oemo-dev-tools", "1");
                } catch { /* 세션 내 상태로만 유지 */ }
                setDevToolsEnabled(true);
                setDiagnostics(loadDiagnostics());
                setModelDiagnostics(loadModelDiagnostics());
                window.location.hash = "#/dev";
                setConfirmDev(false);
              }}
            >
              이동
            </button>
            <button
              type="button"
              className="link-btn"
              onClick={() => setConfirmDev(false)}
            >
              취소
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="dev-link"
            onClick={() => setConfirmDev(true)}
          >
            개발자 평가
          </button>
        )}
      </div>
      </details>
      <p className="mock-version">Check 1.0.0</p>
      <footer className="home-footer">{legalLinks}</footer>
    </div>
  );

  return (
    <div className="app-shell">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {guestSession && <dialog ref={signup} className="guest-signup" aria-labelledby="signupTitle">
        <h2 id="signupTitle">더 자세히 알고 싶다면?</h2>
        {!automaticSignup && <p>새 분석은 회원가입 또는 로그인 후 이용할 수 있어요.</p>}
        <button type="button" className="btn btn-primary" onClick={() => {
          try {
            if (trial.data && (recovered || (trial.data.state === "completed" && !withdrawing &&
                (trial.data.expiresAt ?? 0) > Date.now()))) {
              sessionStorage.setItem("oemo-trial-binding", trial.data.binding);
            }
            else sessionStorage.removeItem("oemo-trial-binding");
          } catch { /* 로그인 후 재촬영 안내 */ }
          location.assign("/login");
        }}>
          {automaticSignup ? "회원가입" : "회원가입 / 로그인"}
        </button>
        <button type="button" className="link-btn" onClick={() => signup.current?.close()}>닫기</button>
      </dialog>}
      <main className="wrap">
        {devRoute && devToolsEnabled ? (
          <div className="screen">
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                window.location.hash = "";
                setDevRoute(false);
              }}
            >
              ← 앱으로 돌아가기
            </button>
          <div role="tabpanel" aria-label="개발자 평가">
            <section className="card" aria-labelledby="runtimeDiagTitle" style={{ marginBottom: 16 }}>
              <h2 id="runtimeDiagTitle">실행 환경 진단</h2>
              <p className="hint">
                카메라·모델·사진 입력 상태를 한곳에서 확인해요. 실패 화면을
                캡처하거나 JSON을 복사해 개발자에게 전달하면 원인 구분이
                가능해요. 사진·프레임·장치 식별 정보는 포함되지 않아요.
              </p>
              {(() => {
                const md = modelDiagnostics;
                const vlm = content?.measurementId === session?.measurementId ? content?.diagnostics : undefined;
                const projected = vlm?.analysis ? projectContent({
                  analysis: vlm.analysis, experimental: vlm.experimental ?? undefined,
                }, profile, false, session?.result.evaluation?.faceSpans) : undefined;
                const ruleScore = session?.result.evaluation?.scoring?.ruleScore ?? session?.result.score ?? null;
                const vlmScore = vlm?.experimental?.score ?? null;
                const difference = ruleScore == null || vlmScore == null
                  ? null : Math.round((vlmScore - ruleScore) * 10) / 10;
                const combined = {
                  environment: {
                    browser: cameraEnv.browser,
                    os: cameraEnv.os,
                    kakaoInApp: cameraEnv.isKakaoInApp,
                    secureContext: cameraEnv.secureContext,
                    inIframe: cameraEnv.inIframe,
                    mediaDevicesSupported: cameraEnv.mediaDevicesSupported,
                    permissionsApiSupported: cameraEnv.permissionsApiSupported,
                    policyAllowsCamera: cameraEnv.policyAllowsCamera,
                    hostPolicyNote:
                      "iframe sandbox/allow·상위 CSP는 앱 내부에서 확인 불가(unknown). CSP 위반 이벤트와 Permissions-Policy 조회 결과로만 추정한다.",
                  },
                  camera: diagnostics,
                  cameraState,
                  model: md,
                  imageInput: imageInputInfo,
                  visionConfigured,
                  vlmFailure,
                  vlm: vlm ? { ...vlm, ruleScore, difference, categoryWeights: VLM_CATEGORY_WEIGHTS } : null,
                };
                const yn = (v: boolean | null | undefined) =>
                  v == null ? "unknown" : v ? "예" : "아니오";
                const sections: [string, [string, string][]][] = [
                  [
                    "VLM",
                    vlm || vlmFailure ? [
                      ["모델", vlm?.usage?.model ?? "미확인"],
                      ["캐시 또는 동시 요청 공유", yn(vlm?.cached)],
                      ["API / 전체 요청", `${vlm?.usage?.apiMs ?? "-"} / ${vlm?.totalMs ?? "-"} ms`],
                      ["입력 / 출력 / 추론 토큰", `${vlm?.usage?.inputTokens ?? "-"} / ${vlm?.usage?.outputTokens ?? "-"} / ${vlm?.usage?.reasoningTokens ?? "-"}`],
                      ["예상 비용 (USD)", vlm?.usage?.estimatedCostUsd?.toFixed(8) ?? "미확인"],
                      ["규칙 기반 / VLM 점수", `${ruleScore ?? "-"} / ${vlmScore ?? "-"}`],
                      ["VLM 카테고리 가중치", JSON.stringify(VLM_CATEGORY_WEIGHTS)],
                      ["점수 확정 상태", JSON.stringify(vlm?.evaluation?.scoring ?? session?.result.evaluation?.scoring ?? null)],
                      ["추천 후보 및 제외 사유", JSON.stringify(vlm?.ranking ?? null)],
                      ["차이 (VLM − 규칙)", difference == null ? "-" : String(difference)],
                      ["오류", vlmFailure ? JSON.stringify(vlmFailure) : "-"],
                      ["관찰 및 평가 근거", projected?.experimental ? JSON.stringify(projected.experimental) : "-"],
                      ["분석 결과", projected?.analysis ? JSON.stringify(projected.analysis) : "-"],
                    ] : [["기록", !visionConfigured ? "VISION_UNAVAILABLE" : content?.busy ? "분석 중" : "아직 VLM 분석 기록이 없어요"]],
                  ],
                  [
                    "Environment",
                    [
                      ["브라우저 / OS", `${cameraEnv.browser} / ${cameraEnv.os}${cameraEnv.isKakaoInApp ? " · 카카오톡 인앱" : ""}`],
                      ["Secure Context", yn(cameraEnv.secureContext)],
                      ["실행 위치", cameraEnv.inIframe ? "iframe 임베드" : "최상위 페이지"],
                      ["mediaDevices", cameraEnv.mediaDevicesSupported ? "지원" : "미지원"],
                      ["Permissions API", cameraEnv.permissionsApiSupported ? "지원" : "미지원"],
                      [
                        "Permissions-Policy camera",
                        cameraEnv.policyAllowsCamera == null
                          ? "unknown (API 미지원)"
                          : cameraEnv.policyAllowsCamera
                            ? "허용"
                            : "차단 (호스트 정책)",
                      ],
                      ["iframe sandbox/allow·상위 CSP", "unknown (앱 내부 확인 불가)"],
                    ],
                  ],
                  [
                    "Camera",
                    diagnostics
                      ? [
                          ["현재 상태", cameraState],
                          ["마지막 요청", diagnostics.requestedAt ?? "-"],
                          ["스트림 확보", yn(diagnostics.streamAcquired)],
                          ["권한 상태", diagnostics.permissionState ?? "미조회"],
                          [
                            "비디오",
                            diagnostics.videoWidth
                              ? `${diagnostics.videoWidth}×${diagnostics.videoHeight} · readyState ${diagnostics.videoReadyState}`
                              : "-",
                          ],
                          ["오류", diagnostics.errorName ?? "-"],
                          ["오류 메시지", diagnostics.errorMessage ?? "-"],
                          [
                            "초기화 소요",
                            diagnostics.initDurationMs != null
                              ? `${diagnostics.initDurationMs}ms`
                              : "-",
                          ],
                          ["최종 상태", diagnostics.state],
                        ]
                      : [["기록", "아직 카메라 요청 기록이 없어요"]],
                  ],
                  [
                    "Model",
                    md
                      ? [
                          ["모델 버전", md.modelVersion],
                          ["상태", md.state],
                          ["단계", md.stage],
                          ["리소스 공급 경로", md.source ?? "-"],
                          ["WebAssembly", yn(md.wasmSupported)],
                          ["WASM SIMD", yn(md.wasmSimdSupported)],
                          ["WebGL", yn(md.webglSupported)],
                          [
                            "초기화 소요",
                            md.initDurationMs != null ? `${md.initDurationMs}ms` : "-",
                          ],
                          [
                            "마지막 추론",
                            md.lastInferenceMs != null ? `${md.lastInferenceMs}ms` : "-",
                          ],
                          ["마지막 오류", md.lastError ?? "-"],
                          [
                            "CSP 위반",
                            md.cspViolations.length
                              ? md.cspViolations
                                  .map((v) => `${v.directive} → ${v.blocked}`)
                                  .join(" / ")
                              : "없음",
                          ],
                          [
                            "시도 기록",
                            md.attempts.length
                              ? md.attempts
                                  .map(
                                    (a) =>
                                      `${a.source}:${a.outcome}${a.kind ? `(${a.kind}/${a.stage})` : ""} ${a.durationMs ?? "-"}ms`,
                                  )
                                  .join(" → ")
                              : "-",
                          ],
                          [
                            "리소스",
                            md.resources.length
                              ? md.resources
                                  .map(
                                    (r) =>
                                      `${r.file}[${r.stage}] ${r.outcome}${r.durationMs != null ? ` ${r.durationMs}ms` : ""}`,
                                  )
                                  .join(" / ")
                              : "-",
                          ],
                        ]
                      : [["기록", "아직 모델 로딩 기록이 없어요"]],
                  ],
                  [
                    "Image Input",
                    imageInputInfo
                      ? [
                          ["입력 방식", imageInputInfo.source],
                          ["형식", `${imageInputInfo.format} (${imageInputInfo.mimeType})`],
                          ["파일 크기", `${imageInputInfo.fileBytes} bytes`],
                          ["Decode", yn(imageInputInfo.decodeOk)],
                          [
                            "정규화 크기",
                            imageInputInfo.normalizedWidth
                              ? `${imageInputInfo.normalizedWidth}×${imageInputInfo.normalizedHeight}`
                              : "-",
                          ],
                          ["Inference", yn(imageInputInfo.inferenceOk)],
                        ]
                      : [["기록", "아직 사진 입력 기록이 없어요"]],
                  ],
                ];
                return (
                  <>
                    {sections.map(([title, rows]) => (
                      <div key={title}>
                        <h3 className="eval-h4">{title}</h3>
                        <div className="eval-table-wrap">
                          <table className="eval-table">
                            <tbody>
                              {rows.map(([k, v]) => (
                                <tr key={k}>
                                  <th scope="row">{k}</th>
                                  <td style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{v}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ))}
                    <div className="row">
                      <button
                        className="btn btn-ghost btn-small"
                        type="button"
                        onClick={() => {
                          setModelDiagnostics(loadModelDiagnostics());
                          setDiagnostics(loadDiagnostics());
                          toast("진단 정보를 새로고침했어요");
                        }}
                      >
                        진단 새로고침
                      </button>
                      <button
                        className="btn btn-ghost btn-small"
                        type="button"
                        onClick={() => {
                          void navigator.clipboard
                            ?.writeText(JSON.stringify(combined, null, 2))
                            .then(() => toast("진단 JSON을 복사했어요"))
                            .catch(() => toast("복사에 실패했어요"));
                        }}
                      >
                        진단 JSON 복사
                      </button>
                      <button
                        className="btn btn-ghost btn-small"
                        type="button"
                        onClick={() => {
                          const blob = new Blob(
                            [JSON.stringify(combined, null, 2)],
                            { type: "application/json" },
                          );
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement("a");
                          a.href = url;
                          a.download = "oemo-diagnostics.json";
                          a.click();
                          URL.revokeObjectURL(url);
                        }}
                      >
                        진단 JSON 다운로드
                      </button>
                    </div>
                  </>
                );
              })()}
            </section>
            <Evaluation checks={checks} toast={toast} />
          </div>
          </div>
        ) : devRoute ? (
          <div className="screen">
            <p className="hint">
              개발자 평가는 MY 하단의 작은 링크에서 확인 후 열 수 있어요.
            </p>
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                window.location.hash = "";
                setDevRoute(false);
                setTab("my");
              }}
            >
              MY로 가기
            </button>
          </div>
        ) : tab === "home" ? (
          homeSection
        ) : tab === "history" ? (
          historySection
        ) : (
          mySection
        )}
      </main>

      {/* 사진 입력은 탭과 무관하게 항상 마운트 (카메라 모달·결과에서도 사용) */}
      <input
        ref={galleryRef}
        className="sr-only-input"
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*,.heic,.heif"
        aria-label="사진 선택"
        onChange={(e) => {
          handleFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <input
        ref={captureRef}
        className="sr-only-input"
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*,.heic,.heif"
        capture="user"
        aria-label="카메라 앱으로 촬영"
        onChange={(e) => {
          handleFile(e.target.files?.[0], "native-capture");
          e.target.value = "";
        }}
      />

      {/* 하단 네비: 홈 / 기록 / MY (촬영 중·개발자 화면에서는 숨김) */}
      {!cameraOpen && !devRoute && (
        <nav className="bottom-nav" aria-label="주요 화면">
          {(
            [
              ["home", "홈"],
              ["history", "기록"],
              ["my", "MY"],
            ] as [MainTab, string][]
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={"bottom-nav-item" + (tab === value ? " active" : "")}
              aria-current={tab === value ? "page" : undefined}
              onClick={() => {
                if (guestSession && value === "history") return openSignup();
                if (value !== "history") setViewingId(null);
                if (value === "home") setResultOpen(false);
                setTab(value);
                window.scrollTo({ top: 0 });
              }}
            >
              {value === "home" ? (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 11.5 12 4l8 7.5" /><path d="M6 10v9h12v-9" /></svg>
              ) : value === "history" ? (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 19V5" /><path d="M4 19h16" /><path d="m7 15 4-4 3 2.5L18.5 8" /></svg>
              ) : (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.6" /><path d="M5 20c1.4-3.2 4-4.6 7-4.6s5.6 1.4 7 4.6" /></svg>
              )}
              {label}
            </button>
          ))}
        </nav>
      )}

      {/* 카메라: 프리뷰 대부분 + 타원 가이드 + 하단 촬영 */}
      {cameraOpen && (
        <div
          className="modal"
          role="dialog"
          aria-modal="true"
          aria-label="카메라 촬영"
        >
          <div className="modal-head">
            <p aria-live="polite">{guide.message}</p>
            <button
              className="modal-close"
              type="button"
              aria-label="카메라 닫기"
              onClick={stopCamera}
            >
              ×
            </button>
          </div>
          <div
            className="video-box"
            style={videoAspect ? { aspectRatio: String(videoAspect) } : undefined}
          >
            <video ref={videoRef} autoPlay playsInline muted />
            <div
              className={`face-guide guide-${guide.state}`}
              aria-hidden="true"
            />
            {flash && <div className="capture-flash" aria-hidden="true" />}
          </div>
          {previewError && (
            <div className="preview-error" role="alert">
              <p>{previewError}</p>
              <div className="row">
                <button
                  className="btn btn-white btn-small"
                  type="button"
                  onClick={() => {
                    const video = videoRef.current;
                    if (!video) return;
                    video.muted = true;
                    void video
                      .play()
                      .then(() => setPreviewError(null))
                      .catch(() =>
                        setPreviewError(
                          "미리보기를 다시 재생하지 못했어요. 사진으로 check를 이용해주세요.",
                        ),
                      );
                  }}
                >
                  미리보기 다시 재생
                </button>
                <button
                  className="btn btn-dark btn-small"
                  type="button"
                  onClick={() => {
                    stopCamera();
                    galleryRef.current?.click();
                  }}
                >
                  사진으로 check
                </button>
              </div>
            </div>
          )}
          {manualFallback && guide.state !== "ready" && (
            <p className="guide-note">
              가이드와 관계없이 그대로 촬영할 수 있어요
            </p>
          )}
          <div className="modal-actions">
            <button
              className="modal-side-btn"
              type="button"
              onClick={() => {
                stopCamera();
                galleryRef.current?.click();
              }}
            >
              사진
            </button>
            <button
              className={
                "capture-btn" + (guide.state === "ready" ? " guide-ready" : "")
              }
              type="button"
              aria-label="지금 촬영"
              disabled={!guide.captureAllowed && !manualFallback}
              onClick={captureFrame}
            >
              <span aria-hidden="true" />
            </button>
            <button
              className="modal-side-btn"
              type="button"
              aria-pressed={autoCapture}
              onClick={toggleAutoCapture}
            >
              자동 {autoCapture ? "켜짐" : "꺼짐"}
            </button>
          </div>
        </div>
      )}

      {/* 성별 필수 bottom sheet: 남성/여성만, 선택 즉시 진행 */}
      {genderSheetOpen && (
        <div className="sheet-backdrop" role="presentation">
          <div
            className="bottom-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="성별 선택"
          >
            <h2>성별을 알려주세요</h2>
            <p>추천과 문구를 맞추는 데만 써요. 점수에는 영향이 없어요.</p>
            <div className="gender-choices">
              {GENDER_OPTIONS.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  className="btn btn-ghost gender-choice"
                  onClick={() => chooseGender(o.value)}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                pendingCheckRef.current = null;
                setGenderSheetOpen(false);
              }}
            >
              닫기
            </button>
          </div>
        </div>
      )}

      {/* 사진 다중 얼굴: 임의 평가 금지, 사용자가 직접 선택 */}
      {multiFace && (
        <div className="sheet-backdrop" role="presentation">
          <div
            className="bottom-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="분석할 얼굴 선택"
          >
            <h2>누구를 분석할까요?</h2>
            <p>사진에서 얼굴이 {multiFace.crops.length}개 검출됐어요.</p>
            <div className="face-choices">
              {multiFace.crops.map((crop, i) => (
                <button
                  key={i}
                  type="button"
                  className="face-choice"
                  aria-label={`${i + 1}번째 얼굴 분석`}
                  onClick={() => {
                    const mf = multiFace;
                    setMultiFace(null);
                    void runCheck(mf.canvas, {
                      source: mf.source,
                      capturedDateKey: mf.capturedDateKey,
                      stylingOnly: mf.stylingOnly,
                      selectedLandmarks: [mf.landmarksList[i] ?? []],
                    });
                  }}
                >
                  <img src={crop} alt="" />
                  <span>{i + 1}번</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              className="link-btn"
              onClick={() => setMultiFace(null)}
            >
              취소
            </button>
          </div>
        </div>
      )}

      <div
        className={"toast" + (toastMsg ? " show" : "")}
        role="status"
        aria-live="polite"
      >
        {toastMsg}
      </div>
    </div>
  );
}
