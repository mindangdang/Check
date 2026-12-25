import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";
import {
  ALGORITHM_VERSION,
  CALIBRATION_VERSION,
  CONFIG,
  CONFIG_VERSION,
  FEATURE_SCHEMA_VERSION,
  MODEL_VERSION,
  NEUJOH_CATEGORY_LABELS,
  NEUJOH_CATEGORY_WEIGHTS,
  ablationScores,
  buildFaceScoreResult,
  clamp,
  dateKeyOf,
  dayDiff,
  isNum,
  median,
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
  VISION_MAX_ATTEMPTS,
  initialVisionJobState,
  visionJobReducer,
  type VisionJobEvent,
  type VisionJobState,
  type VisionRubric,
} from "../../server/src/shared/vision";
import {
  extractFeatures,
  lightFrameConditions,
  type Extraction,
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
  faceRoiDataUrl,
  sampleStyleContext,
  styleRoiDataUrl,
} from "./face/styleContext";
import {
  buildLocalAdvice,
  validateAppearanceAdvice,
  type AppearanceAdvice,
} from "../../server/src/shared/advisor";
import { AdvisorPanel, type VisionState } from "./Advisor";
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
  visionStatus: string;
}

function fromSession(r: FaceScoreResult, dateKey: string): DisplayResult {
  return {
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
    visionStatus: "pending",
  };
}

function fromRecord(c: CheckRecord): DisplayResult {
  return {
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
    visionStatus: c.visionStatus,
  };
}

function verdictFor(score: number): string {
  if (score >= 97) return "와, 오늘 분위기 미쳤다. 인스타 피드에 바로 올릴 만한 느낌";
  if (score >= 93) return "오늘 진짜 느낌 있다";
  if (score >= 85) return "확실히 느좋";
  if (score >= 75) return "괜찮은 인상";
  if (score >= 65) return "조금만 손보면 확 살아날 인상";
  if (score >= 50) return "스타일링 수정 여지가 큰 날";
  return "오늘은 손볼 게 많은 날";
}

function punchlineFor(r: DisplayResult): string {
  if (r.score != null && r.score >= 93)
    return "오늘은 그냥 분위기가 다 했음. 셀카 남겨두세요.";
  if (r.scoreKind === "basic")
    return "기본 분석은 얼굴 조화·피부 표현만 본 점수예요. 헤어·스타일·분위기까지 보면 달라질 수 있어요.";
  const cats = r.categoryScores;
  if (cats) {
    const entries = (Object.keys(NEUJOH_CATEGORY_LABELS) as NeujohCategoryKey[])
      .filter((k) => isNum(cats[k]))
      .sort((a, b) => (cats[a] ?? 0) - (cats[b] ?? 0));
    const weakest = entries[0];
    if (weakest && (cats[weakest] ?? 100) < 65) {
      const lines: Record<NeujohCategoryKey, string> = {
        harmony: "얼굴 자체보다 프레이밍을 바꾸면 조화가 확 살아나요.",
        skin: "피부 표현만 정리해도 인상이 차분해지는 날임.",
        hairFraming: "머리만 바꿔도 오늘 느낌이 달라질 각임.",
        colorStyling: "립이나 색감 하나만 바꿔도 분위기가 정리돼요.",
        vibe: "스타일 방향을 하나로 맞추면 느낌이 살아나요.",
      };
      return lines[weakest];
    }
  }
  return "전체적으로 조화로운 인상임. 지금 스타일 유지하세요.";
}

function statusLabel(r: DisplayResult): string {
  const kind =
    r.scoreKind === "enhanced"
      ? "느좋력 · 헤어·스타일·분위기 포함"
      : r.scoreKind === "legacy"
        ? `구 알고리즘 기록 (${r.algorithmVersion})`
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

function CountUp({ target }: { target: number }) {
  const [value, setValue] = useState(0);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setValue(target);
      return;
    }
    let raf = 0;
    let start: number | null = null;
    const frame = (ts: number) => {
      if (start == null) start = ts;
      const p = clamp((ts - start) / 900, 0, 1);
      setValue(Math.round(target * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [target]);
  return <>{value}</>;
}

function CauseBar({
  name,
  pctText,
  widthPct,
  evidence,
  tone,
}: {
  name: string;
  pctText: string;
  widthPct: number;
  evidence: string;
  tone: number;
}) {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setWidth(clamp(widthPct, 0, 100)));
    return () => cancelAnimationFrame(raf);
  }, [widthPct]);
  return (
    <div className="cause">
      <div className="cause-head">
        <span className="cause-name">{name}</span>
        <span className="cause-pct">{pctText}</span>
      </div>
      <div className="bar">
        <div
          className={"bar-fill" + (tone ? ` tone-${tone}` : "")}
          style={{ width: `${width}%` }}
        />
      </div>
      <p className="evidence">{evidence}</p>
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

export function App() {
  const queryClient = useQueryClient();
  const data = useQuery({
    queryKey: ["checks"],
    queryFn: () => api.listChecks({ limit: 60 }),
  });
  const [extraChecks, setExtraChecks] = useState<CheckRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    setExtraChecks([]);
    setNextCursor(data.data?.nextCursor ?? null);
  }, [data.data]);
  const checks = useMemo(() => {
    const seen = new Set<string>();
    return [...(data.data?.checks ?? []), ...extraChecks].filter((c) => {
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

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api.listChecks({ limit: 60, cursor: nextCursor });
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
  const [scanHint, setScanHint] = useState("");
  const [session, setSession] = useState<{
    result: DisplayResult;
    extraction: Extraction | null;
    imgUrl: string;
    saved: boolean;
    saveError: string | null;
    pendingSave: Parameters<typeof api.saveCheck>[0] | null;
    latencyMs: number | null;
    ablation: Record<string, number | null> | null;
    advice: AppearanceAdvice | null;
    styleRoiUrl: string | null;
    faceRoiUrl: string | null;
    stylingOnly: boolean;
    featureValues: Record<string, number>;
    measurementId: string;
    keptExisting: boolean;
  } | null>(null);
  const sessionRef = useRef<typeof session>(null);
  sessionRef.current = session;
  // 촬영 전 Vision 동의 (기본 미선택, 선택은 기기에만 기억하고 언제든 변경 가능)
  const [visionConsent, setVisionConsent] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("oemo-vision-consent") === "1";
    } catch {
      return false;
    }
  });
  const visionConsentRef = useRef(visionConsent);
  visionConsentRef.current = visionConsent;
  const toggleVisionConsent = useCallback((next: boolean) => {
    setVisionConsent(next);
    try {
      window.localStorage.setItem("oemo-vision-consent", next ? "1" : "0");
    } catch {
      /* 저장 실패 시 세션 내 설정으로만 유지 */
    }
  }, []);
  // 스타일링 세션: 수정 전 결과 (기기 메모리에서만, 기준선 미반영)
  const [stylingBefore, setStylingBefore] = useState<{
    imgUrl: string;
    score: number | null;
    featureValues: Record<string, number>;
    adviceSummary: string | null;
  } | null>(null);
  const [vision, setVision] = useState<VisionState>({
    phase: "LOCAL_ANALYZING",
    advice: null,
    rubric: null,
    categoryScores: null,
    enhancedScore: null,
    complete: false,
    persisted: false,
    error: null,
  });
  const [visionJob, setVisionJob] = useState<VisionJobState>(initialVisionJobState);
  const visionJobRef = useRef(visionJob);
  const dispatchVisionJob = useCallback((event: VisionJobEvent) => {
    const next = visionJobReducer(visionJobRef.current, event);
    visionJobRef.current = next;
    setVisionJob(next);
    return next;
  }, []);
  const [satisfaction, setSatisfaction] = useState<string | null>(null);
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
  });
  const [viewingId, setViewingId] = useState<number | null>(null);
  const resultRef = useRef<HTMLElement | null>(null);

  // 카메라 환경 진단: 성공 기준은 팝업 표시가 아니라 스트림 확보와
  // preview 재생이다. 정책 차단 여부 등은 실패 후 원인 구분에만 쓴다.
  const cameraEnv = useMemo(() => detectCameraEnvironment(), []);
  const secureCamera = cameraEnv.secureContext && cameraEnv.mediaDevicesSupported;
  const cameraPolicyBlocked = cameraEnv.policyAllowsCamera === false;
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

  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["checks"] }),
    [queryClient],
  );

  const saveMutation = useMutation({
    mutationFn: (args: Parameters<typeof api.saveCheck>[0]) => api.saveCheck(args),
    onSuccess: () => {
      void invalidate();
    },
    onError: () => {},
  });
  const deleteMutation = useMutation({
    mutationFn: (id: number) => api.deleteCheck({ id }),
    onSuccess: () => {
      void invalidate();
      toast("기록을 삭제했어요");
    },
    onError: () => toast("삭제에 실패했어요. 다시 시도해주세요"),
  });
  const resetMutation = useMutation({
    mutationFn: () => api.resetChecks({}),
    onSuccess: () => {
      void invalidate();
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

  /* ---------- Vision 비동기 파이프라인 ----------
   * 촬영 전 동의가 있으면 로컬 기본 결과가 나오는 즉시(저장 완료를
   * 기다리지 않고) Vision 분석을 백그라운드로 시작한다. 기본 점수
   * 화면은 Vision 응답에 차단되지 않는다. 동일 measurementId 중복
   * 요청 방지, 이전 촬영 결과 폐기, bounded retry, timeout, 동의
   * 철회를 상태 머신(shared/vision.ts)으로 관리한다. */
  const visionPayloadRef = useRef<{
    measurementId: string;
    styleRoiUrl: string;
    faceRoiUrl: string | null;
    localCategories: { harmony: number | null; skin: number | null };
    scoreSummary: string;
  } | null>(null);

  const dispatchVision = useCallback(
    async (attempt: number): Promise<void> => {
      const payload = visionPayloadRef.current;
      if (!payload) return;
      const { measurementId } = payload;
      const job = dispatchVisionJob({ type: "vision_dispatched", measurementId });
      if (job.phase !== "VISION_RUNNING" || job.measurementId !== measurementId) {
        return; // 중복 요청 또는 이미 취소/완료
      }
      setVision((prev) => ({ ...prev, phase: "VISION_RUNNING", error: null }));
      const toImage = (dataUrl: string) => {
        const [head, dataBase64] = dataUrl.split(",");
        return {
          dataBase64: dataBase64 ?? "",
          mimeType: head?.includes("image/png") ? "image/png" : "image/jpeg",
        };
      };
      try {
        const out = await Promise.race([
          api.analyzeStyleVision({
            consent: true,
            measurementId,
            image: toImage(payload.styleRoiUrl),
            faceImage: payload.faceRoiUrl ? toImage(payload.faceRoiUrl) : null,
            referenceImage: contextRef.current.referenceUrl
              ? toImage(contextRef.current.referenceUrl)
              : null,
            occasion: contextRef.current.occasion,
            desiredStyle: contextRef.current.desiredStyle,
            makeup: contextRef.current.makeupState,
            scoreSummary: payload.scoreSummary,
            localCategories: payload.localCategories,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("VISION_TIMEOUT")),
              100_000,
            ),
          ),
        ]);
        // 이전 촬영의 늦은 결과·철회된 분석은 적용하지 않는다
        if (visionJobRef.current.measurementId !== measurementId) return;
        if (visionJobRef.current.phase === "VISION_CANCELLED") return;
        const advice = validateAppearanceAdvice(out.advice);
        if (!advice) throw new Error("invalid advice schema");
        dispatchVisionJob({
          type: "vision_ready",
          measurementId,
          complete: out.complete,
        });
        setVision({
          phase: out.complete ? "VISION_READY" : "VISION_PARTIAL",
          advice,
          rubric: out.rubric as VisionRubric,
          categoryScores: out.categoryScores,
          enhancedScore: out.enhancedScore,
          complete: out.complete,
          persisted: out.persisted,
          error: null,
        });
        // 점진적 결과: 기본 점수 → Vision-enhanced 점수로 전환하되
        // 어떤 항목이 추가됐는지 UI가 설명한다.
        setSession((prev) => {
          if (!prev || prev.measurementId !== measurementId) return prev;
          if (out.record && out.persisted) {
            return {
              ...prev,
              result: fromRecord(out.record),
              saved: true,
              pendingSave: null,
              saveError: null,
            };
          }
          if (out.complete && out.enhancedScore != null) {
            return {
              ...prev,
              result: {
                ...prev.result,
                score: out.enhancedScore,
                enhancedScore: out.enhancedScore,
                scoreKind: "enhanced" as const,
                categoryScores: out.categoryScores,
                visionStatus: "ready",
              },
            };
          }
          return {
            ...prev,
            result: {
              ...prev.result,
              categoryScores: out.categoryScores,
              visionStatus: "partial",
            },
          };
        });
        if (out.complete) {
          toast("헤어·스타일·분위기 분석이 완료됐어요");
        }
      } catch (e) {
        if (visionJobRef.current.measurementId !== measurementId) return;
        if (visionJobRef.current.phase === "VISION_CANCELLED") return;
        const message = e instanceof Error ? e.message : "";
        // 일시적 실패는 한 번만 자동 재시도 (bounded retry)
        if (
          attempt < VISION_MAX_ATTEMPTS &&
          !message.includes("FORBIDDEN") &&
          !message.includes("VISION_CANCELLED")
        ) {
          dispatchVisionJob({ type: "vision_failed", measurementId });
          dispatchVisionJob({ type: "vision_retry", measurementId });
          await new Promise((resolve) => setTimeout(resolve, 2000));
          if (visionJobRef.current.measurementId !== measurementId) return;
          if (!visionConsentRef.current) return;
          return dispatchVision(attempt + 1);
        }
        dispatchVisionJob({ type: "vision_failed", measurementId });
        setVision((prev) => ({
          ...prev,
          phase: "VISION_FAILED",
          error: message.includes("FORBIDDEN")
            ? "소유자만 Vision 분석을 쓸 수 있어요. 기본 분석 점수는 그대로예요."
            : message.includes("VISION_TIMEOUT")
              ? "Vision 분석이 오래 걸려 중단했어요. 기본 분석 점수는 그대로예요."
              : "Vision 분석에 실패했어요. 기본 분석 점수와 로컬 조언은 그대로예요.",
        }));
      }
    },
    [dispatchVisionJob, toast],
  );

  const retryVision = useCallback(() => {
    const payload = visionPayloadRef.current;
    if (!payload) return;
    dispatchVisionJob({ type: "vision_retry", measurementId: payload.measurementId });
    void dispatchVision(1);
  }, [dispatchVision, dispatchVisionJob]);

  const optInVision = useCallback(() => {
    // 촬영 후 동의한 경우에도 같은 사진으로 Vision을 시작할 수 있다
    toggleVisionConsent(true);
    const payload = visionPayloadRef.current;
    if (!payload) return;
    if (visionJobRef.current.phase === "VISION_SKIPPED") {
      visionJobRef.current = {
        ...visionJobRef.current,
        phase: "VISION_PENDING",
      };
      setVisionJob(visionJobRef.current);
    }
    void dispatchVision(1);
  }, [dispatchVision, toggleVisionConsent]);

  const cancelVision = useCallback(() => {
    const payload = visionPayloadRef.current;
    toggleVisionConsent(false);
    if (!payload) return;
    dispatchVisionJob({
      type: "vision_cancelled",
      measurementId: payload.measurementId,
    });
    setVision((prev) => ({ ...prev, phase: "VISION_CANCELLED", error: null }));
    // 서버에도 철회를 알려 완료된 결과가 기록에 적용되지 않게 한다
    void api
      .cancelVisionAnalysis({ measurementId: payload.measurementId })
      .catch(() => undefined);
    toast("Vision 동의를 철회했어요. 다음 촬영부터 전송되지 않아요");
  }, [dispatchVisionJob, toast, toggleVisionConsent]);

  const runCheck = useCallback(
    async (canvas: HTMLCanvasElement, opts?: { stylingOnly?: boolean }) => {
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
      const measurementId =
        typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const consentAtCapture = visionConsentRef.current;
      dispatchVisionJob({ type: "local_started", measurementId });
      const imgUrl = canvas.toDataURL("image/jpeg", 0.85);
      setScanning(true);
      setScanHint(
        modelLoadStarted()
          ? "얼굴 랜드마크 분석 중이에요…"
          : "얼굴 분석 모델을 불러오는 중이에요. 첫 check만 시간이 걸려요…",
      );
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
          visionStatus: "pending",
        },
        extraction: null,
        imgUrl,
        saved: false,
        saveError: null,
        pendingSave: null,
        latencyMs: null,
        ablation: null,
        advice: null,
        styleRoiUrl: null,
        faceRoiUrl: null,
        stylingOnly,
        featureValues: {},
        measurementId,
        keptExisting: false,
      });
      setVision({
        phase: "LOCAL_ANALYZING",
        advice: null,
        rubric: null,
        categoryScores: null,
        enhancedScore: null,
        complete: false,
        persisted: false,
        error: null,
      });
      setSatisfaction(null);
      requestAnimationFrame(() =>
        resultRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }),
      );
      try {
        const t0 = performance.now();
        const landmarks = await detectLandmarks(canvas);
        pendingCanvasRef.current = null;
        setImageInputInfo((prev) =>
          prev ? { ...prev, inferenceOk: true } : prev,
        );
        setModelDiagnostics(loadModelDiagnostics());
        const extraction = extractFeatures(canvas, landmarks);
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
        const display = fromSession(result, todayKey);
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
                  occasion: contextRef.current.occasion,
                  makeup: contextRef.current.makeupState,
                  desiredStyle: contextRef.current.desiredStyle,
                  referenceAvailable: contextRef.current.referenceUrl != null,
                },
              );
        const styleRoiUrl =
          result.status === "retake" ? null : styleRoiDataUrl(canvas, extraction.box);
        const faceRoiUrl =
          result.status === "retake" ? null : faceRoiDataUrl(canvas, extraction.box);
        const featureValues = Object.fromEntries(
          Object.entries(extraction.measured)
            .filter(([, m]) => m.valid && isNum(m.value))
            .map(([k, m]) => [k, m.value as number]),
        );
        if (result.status !== "retake") {
          setPrefPhotos((prev) => [...prev.slice(-1), { imgUrl, features: featureValues }]);
        }
        // 기본 결과를 즉시 표시한다. 저장과 Vision은 병렬로 진행되며
        // 결과 화면을 차단하지 않는다.
        setSession({
          result: display,
          extraction,
          imgUrl,
          saved: false,
          saveError: null,
          pendingSave: null,
          latencyMs,
          advice,
          styleRoiUrl,
          faceRoiUrl,
          stylingOnly,
          featureValues,
          measurementId,
          keptExisting: false,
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
        dispatchVisionJob({ type: "local_ready", consent: consentAtCapture });
        setVision((prev) => ({
          ...prev,
          phase: consentAtCapture && result.status !== "retake"
            ? "VISION_PENDING"
            : "VISION_SKIPPED",
        }));

        if (result.status === "retake") {
          toast("재촬영이 필요해요. 사유를 확인해주세요");
          return;
        }

        // Vision 병렬 시작 (동의한 경우에만 이미지 전송)
        if (consentAtCapture && styleRoiUrl) {
          const sub = result.skinSubScores;
          visionPayloadRef.current = {
            measurementId,
            styleRoiUrl,
            faceRoiUrl,
            localCategories: result.localCategories,
            scoreSummary:
              `기본 분석 점수 ${result.score ?? "-"}점, 얼굴 조화 ${Math.round(result.localCategories.harmony ?? 0)}, ` +
              `피부 표현 ${Math.round(result.localCategories.skin ?? 0)} ` +
              `(전역 균일도 ${sub.uniformity != null ? Math.round(sub.uniformity) : "-"}, ` +
              `국소 붉은기 ${sub.redness != null ? Math.round(sub.redness) : "-"}, ` +
              `국소 잡티 ${sub.blemish != null ? Math.round(sub.blemish) : "-"}), ` +
              `개인 컨디션 ${result.dailyConditionScore != null ? Math.round(result.dailyConditionScore) : "수집 중"}`,
          };
          void dispatchVision(1);
        } else if (styleRoiUrl) {
          // 동의하지 않은 경우에도 payload는 기기 메모리에만 보관해
          // 결과 화면에서 명시적으로 동의하면 그때 전송한다.
          visionPayloadRef.current = {
            measurementId,
            styleRoiUrl,
            faceRoiUrl,
            localCategories: result.localCategories,
            scoreSummary: `기본 분석 점수 ${result.score ?? "-"}점`,
          };
        }

        if (stylingOnly) {
          toast("수정 후 재촬영 완료 · 일일 기록에는 반영되지 않았어요");
          return;
        }
        if (result.score == null) return;
        const pendingSave: Parameters<typeof api.saveCheck>[0] = {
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
          measured: extraction.measured,
          visual: extraction.visual,
          quality: extraction.quality,
          captureConditions: extraction.conditions,
          clientScore: result.score,
          visionConsent: consentAtCapture,
          expectedRevision: checks.find((c) => c.dateKey === todayKey)?.revision,
          expectedBaselineRevision: data.data?.baselineRevision,
        };
        try {
          const canonical = await saveMutation.mutateAsync(pendingSave);
          setSession((prev) => {
            if (!prev || prev.measurementId !== measurementId) return prev;
            // Vision이 먼저 완료돼 enhanced가 표시 중이면 기본 점수로 되돌리지 않는다
            if (prev.result.scoreKind === "enhanced" && !canonical.keptExisting) {
              return { ...prev, saved: true, pendingSave: null, saveError: null };
            }
            return {
              ...prev,
              result: fromRecord(canonical.check),
              saved: !canonical.keptExisting,
              keptExisting: canonical.keptExisting,
              pendingSave: null,
              saveError: null,
            };
          });
          if (canonical.keptExisting) {
            toast("이번 측정은 품질이 낮아 오늘의 기존 기록을 유지했어요");
          } else {
            toast(`기본 분석 ${display.score}점 · 저장 완료`);
          }
        } catch (e) {
          const saveError = describeSaveFailure(
            e instanceof Error ? e.message : "",
          );
          setSession((prev) =>
            prev && prev.measurementId === measurementId
              ? { ...prev, saveError, pendingSave }
              : prev,
          );
          toast("분석은 완료됐어요. 기록 저장만 실패해 결과 카드에서 다시 저장할 수 있어요");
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
    [checks, data.data, dispatchVision, dispatchVisionJob, saveMutation, toast],
  );

  const retryingSaveRef = useRef(false);
  const retrySave = useCallback(async () => {
    if (!session?.pendingSave || retryingSaveRef.current) return;
    retryingSaveRef.current = true;
    try {
      const canonical = await saveMutation.mutateAsync(session.pendingSave);
      setSession({
        ...session,
        result: fromRecord(canonical.check),
        saved: !canonical.keptExisting,
        saveError: null,
        pendingSave: null,
      });
      toast("기록을 저장했어요");
    } catch (e) {
      toast(describeSaveFailure(e instanceof Error ? e.message : ""));
    } finally {
      retryingSaveRef.current = false;
    }
  }, [session, saveMutation, toast]);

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
          void runCheck(canvas);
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
  const [guideReadyMs, setGuideReadyMs] = useState<number | null>(null);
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

  const display: DisplayResult | null = viewingRecord
    ? fromRecord(viewingRecord)
    : (session?.result ?? null);
  const displayImg = viewingRecord ? null : (session?.imgUrl ?? null);
  const displayExtraction = viewingRecord ? null : (session?.extraction ?? null);

  const todayDisplay: DisplayResult | null =
    session && !viewingRecord && session.result.score != null
      ? session.result
      : todayRecord
        ? fromRecord(todayRecord)
        : null;

  const qualityDays = useMemo(
    () => new Set(checks.filter((c) => c.qualityOk).map((c) => c.dateKey)).size,
    [checks],
  );
  const baselineDone = qualityDays >= CONFIG.baseline.requiredDays;

  const facts = useMemo(() => {
    const asc = checks.slice().reverse();
    if (asc.length < 3) return null;
    const first = asc[0];
    const last = asc[asc.length - 1];
    if (!first || !last) return null;
    const longTerm = asc.filter(
      (c) => dayDiff(first.dateKey, c.dateKey) < CONFIG.baseline.anchorWindowDays,
    );
    const medOf = (key: string) =>
      median(
        longTerm.map((c) => c.features[key]).filter(isNum),
      );
    const widthBase = medOf("cheekWidthRatio");
    const widthNow = last.features.cheekWidthRatio;
    const eyeBase = medOf("underEyeDiff");
    const eyeNow = last.features.underEyeDiff;
    let big: string | null = null;
    let old: string | null = null;
    if (isNum(widthBase) && widthBase > 0 && isNum(widthNow)) {
      const pct = (widthNow / widthBase - 1) * 100;
      big =
        Math.abs(pct) < 2
          ? `볼 너비 비율이 장기 기준선 대비 ${pct.toFixed(1)}%. 커진 거 아님, 각도·붓기 탓임.`
          : `볼 너비 비율이 장기 기준선보다 ${pct > 0 ? "+" : ""}${pct.toFixed(1)}%예요. ` +
            (pct > 0 ? "붓기 관리부터 해보세요." : "오히려 갸름해지는 중임.");
    }
    if (isNum(eyeBase) && isNum(eyeNow)) {
      const diff = eyeNow - eyeBase;
      old =
        diff <= 1.5
          ? "눈밑 명도 차이가 장기 기준선과 비슷해요. 늙은 게 아니라 그날그날 컨디션 차이임."
          : `눈밑 명도 차이가 장기 기준선보다 ${diff.toFixed(1)} 커졌어요. 피로 신호가 쌓이는 중이라 오늘은 일찍 자는 게 답.`;
    }
    return { big, old };
  }, [checks]);

  const trend = useMemo(() => {
    // 동일 calibration 버전 기록만 비교 (알고리즘 변경을 컨디션 변화로 오인 방지)
    const latest = checks[0];
    if (!latest) return null;
    // 기본 분석과 Vision 포함 점수는 측정 조건이 달라 섞어 평균내지 않는다
    const same = checks.filter(
      (c) =>
        c.calibrationVersion === latest.calibrationVersion &&
        c.scoreKind === latest.scoreKind &&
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
  const summaryLine = (r: DisplayResult): string => {
    if (r.categoryScores) {
      const parts = (Object.keys(NEUJOH_CATEGORY_LABELS) as NeujohCategoryKey[])
        .filter((k) => isNum(r.categoryScores?.[k]))
        .map(
          (k) =>
            `${NEUJOH_CATEGORY_LABELS[k]} ${Math.round(r.categoryScores?.[k] ?? 0)}점`,
        );
      if (parts.length) {
        return (
          parts.join(" · ") +
          (r.scoreKind === "basic" ? " · 기본 분석" : "")
        );
      }
    }
    return `구 알고리즘 기록 (${r.algorithmVersion})`;
  };

  const makeShareCard = (r: DisplayResult, imgUrl: string | null): Promise<Blob | null> =>
    new Promise((resolve) => {
      const W = 1080;
      const H = 1350;
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const ctx = c.getContext("2d");
      if (!ctx) {
        resolve(null);
        return;
      }
      const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      ctx.fillStyle = dark ? "#161414" : "#faf9f7";
      ctx.fillRect(0, 0, W, H);
      const drawText = (hasPhoto: boolean) => {
        const ink = dark ? "#f5f2ef" : "#161414";
        const sub = dark ? "#a89f98" : "#6f6a66";
        const base = hasPhoto ? 0 : 260;
        ctx.textAlign = "center";
        ctx.fillStyle = sub;
        ctx.font = "600 34px sans-serif";
        ctx.fillText("오늘 느좋력", W / 2, 820 + base);
        ctx.fillStyle = ink;
        ctx.font = "800 190px sans-serif";
        ctx.fillText(`${r.score}점`, W / 2, 985 + base);
        ctx.font = "800 52px sans-serif";
        const verdict = verdictFor(r.score ?? 0);
        ctx.fillText(verdict, W / 2, 1065 + base, W - 120);
        ctx.fillStyle = sub;
        ctx.font = "500 34px sans-serif";
        ctx.fillText(summaryLine(r), W / 2, 1140 + base, W - 120);
        ctx.fillStyle = "#e5322d";
        ctx.font = "700 32px sans-serif";
        ctx.fillText("외모체크", W / 2, 1260 + base);
        c.toBlob((blob) => resolve(blob), "image/png");
      };
      if (!imgUrl) {
        drawText(false);
        return;
      }
      const img = new Image();
      img.onload = () => {
        const size = 880;
        const x = (W - size) / 2;
        const y = 70;
        ctx.save();
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, size, size * 0.72, 36);
        else ctx.rect(x, y, size, size * 0.72);
        ctx.clip();
        const scale = Math.max(size / img.width, (size * 0.72) / img.height);
        ctx.drawImage(
          img,
          x + (size - img.width * scale) / 2,
          y + (size * 0.72 - img.height * scale) / 2,
          img.width * scale,
          img.height * scale,
        );
        ctx.restore();
        drawText(true);
      };
      img.onerror = () => drawText(false);
      img.src = imgUrl;
    });

  const downloadBlob = (blob: Blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "oemo-check.png";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };

  const sharingRef = useRef(false);
  const shareResult = async () => {
    if (!display || display.status === "retake" || display.score == null) return;
    if (sharingRef.current) return;
    sharingRef.current = true;
    try {
      await shareResultInner();
    } finally {
      sharingRef.current = false;
    }
  };
  const shareResultInner = async () => {
    if (!display || display.status === "retake" || display.score == null) return;
    const blob = await makeShareCard(display, displayImg);
    if (!blob) return;
    const file = new File([blob], "oemo-check.png", { type: "image/png" });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator
        .share({
          files: [file],
          title: `오늘 느좋력 ${display.score}점`,
          text: verdictFor(display.score),
        })
        .catch(() => {});
    } else {
      downloadBlob(blob);
      toast("공유가 안 되는 환경이라 이미지로 저장했어요");
    }
  };
  const downloadResult = async () => {
    if (!display || display.status === "retake") return;
    const blob = await makeShareCard(display, displayImg);
    if (blob) {
      downloadBlob(blob);
      toast("결과 카드를 저장했어요");
    }
  };
  const copyResult = async () => {
    if (!display || display.status === "retake" || display.score == null) return;
    const text = `오늘 느좋력 ${display.score}점 — ${verdictFor(display.score)}\n${summaryLine(display)}\n${punchlineFor(display)}`;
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
        imgUrl: session.imgUrl,
        score: session.result.score,
        featureValues: session.featureValues,
        adviceSummary: (vision.advice ?? session.advice)?.summary ?? null,
      });
    }
    pendingStylingRef.current = true;
    void openCamera();
  }, [session, vision.advice, openCamera]);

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

  const [tab, setTab] = useState<"home" | "dev">("home");
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  const recentChart = checks.slice(0, 7).reverse();
  const todayCondition = todayDisplay ? conditionLabel(todayDisplay) : null;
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
  const devToolsEnabled = useMemo(() => {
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
    // runtimeConfig는 페이지 로드 시 고정값이다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

  return (
    <div className="min-h-screen bg-[var(--bg)] pb-safe">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="wrap">
        {runtimeConfig?.staging ? (
          <p className="hint" role="note" style={{ marginBottom: 12 }}>
            테스트 환경이에요. 기록은 임시 저장되어 서버 재시작 시
            사라질 수 있어요.
          </p>
        ) : null}
        <h1 className="page-title">
          오늘 얼굴,
          <br />
          숫자로 확인해요
        </h1>
        <p className="lede">
          지금 얼굴과 스타일링이 얼마나 매력적이고 느낌 있는지 측정해요.
          첫날부터 점수가 나오고, 평소 대비 컨디션은 따로 비교해요.
        </p>

        {devToolsEnabled && (
        <div className="tabs" role="tablist" aria-label="화면 전환">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "home"}
            className={"tab" + (tab === "home" ? " active" : "")}
            onClick={() => setTab("home")}
          >
            홈
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "dev"}
            className={"tab" + (tab === "dev" ? " active" : "")}
            onClick={() => {
              stopCamera();
              setModelDiagnostics(loadModelDiagnostics());
              setDiagnostics(loadDiagnostics());
              setTab("dev");
            }}
          >
            개발자 평가
          </button>
        </div>
        )}

        {tab === "dev" && devToolsEnabled ? (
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
                };
                const yn = (v: boolean | null | undefined) =>
                  v == null ? "unknown" : v ? "예" : "아니오";
                const sections: [string, [string, string][]][] = [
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
        ) : (
        <div role="tabpanel" aria-label="홈">
        <div className="layout">
          <div className="col">
            {/* 오늘 */}
            <section className="card today" aria-labelledby="todayTitle">
              <svg className="scan-art" viewBox="0 0 128 128" fill="none" aria-hidden="true">
                <circle cx="64" cy="58" r="34" stroke="var(--line)" strokeWidth="2" />
                <circle cx="52" cy="52" r="3.5" fill="var(--sub)" />
                <circle cx="76" cy="52" r="3.5" fill="var(--sub)" />
                <path
                  d="M52 74c7 6 17 6 24 0"
                  stroke="var(--sub)"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
                <path
                  d="M14 34V22a8 8 0 0 1 8-8h12M94 14h12a8 8 0 0 1 8 8v12M114 94v12a8 8 0 0 1-8 8H94M34 114H22a8 8 0 0 1-8-8V94"
                  stroke="var(--red)"
                  strokeWidth="3"
                  strokeLinecap="round"
                />
                <path
                  d="M18 64h92"
                  stroke="var(--red)"
                  strokeWidth="2"
                  strokeDasharray="5 6"
                  opacity=".55"
                />
              </svg>
              <div className="today-top">
                <div>
                  <div className="date-label" id="todayTitle">
                    오늘 느좋력
                  </div>
                  <div className="score-row">
                    <span className="score-num">
                      {todayDisplay?.score != null ? (
                        <CountUp target={todayDisplay.score} />
                      ) : (
                        "--"
                      )}
                    </span>
                    <span className="score-unit">점</span>
                    {todayCondition && <span className="delta">{todayCondition}</span>}
                  </div>
                </div>
              </div>
              {todayDisplay?.score != null ? (
                <>
                  <p className="verdict">{verdictFor(todayDisplay.score)}</p>
                  <p className="verdict-sub">{punchlineFor(todayDisplay)}</p>
                  <span
                    className={
                      "badge" +
                      (todayDisplay.confidence < CONFIG.confidence.normalMin ? " warn" : "")
                    }
                  >
                    {statusLabel(todayDisplay)}
                  </span>
                </>
              ) : (
                <>
                  <p className="verdict">아직 오늘 check 안 했어요</p>
                  <p className="verdict-sub">
                    {latestRecord
                      ? `마지막 기록은 ${dateLabel(latestRecord.dateKey)} ${latestRecord.score}점이에요. 오늘도 한 번 찍어보세요.`
                      : "얼굴 조화와 피부 표현으로 기본 점수를 바로 계산해요. 촬영 전 동의하면 헤어·스타일·전체 분위기까지 분석해요."}
                  </p>
                </>
              )}

              {!secureCamera && (
                <div className="notice" role="status">
                  이 환경에서는 카메라를 바로 열 수 없어요. 사진으로 check를
                  이용해주세요.
                </div>
              )}
              {data.data?.forbidden && (
                <div className="notice" role="status">
                  저장된 기록은 소유자만 볼 수 있어요. 이 화면에서는 기록을
                  표시하지 않아요.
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

              <label className="vision-consent-check">
                <input
                  type="checkbox"
                  aria-label="헤어·메이크업·전체 분위기까지 분석하기 (선택)"
                  checked={visionConsent}
                  onChange={(e) => toggleVisionConsent(e.target.checked)}
                />
                <span>
                  <b>헤어·메이크업·전체 분위기까지 분석하기 (선택)</b>
                  <span className="vision-consent-sub">
                    기본 분석은 이 기기 안에서만 실행돼요. 동의하면 촬영 직후
                    얼굴·스타일 영역 이미지가 Vision 분석 서비스로 전송되어
                    기본 점수를 보는 동안 백그라운드로 분석돼요. 전송된 이미지는
                    저장되지 않고, 동의하지 않아도 기본 외모체크를 쓸 수 있어요.
                    언제든 체크를 해제해 철회할 수 있어요.
                  </span>
                </span>
              </label>

              <div className="actions">
                <button
                  className="btn btn-primary"
                  type="button"
                  disabled={busy || cameraOpening}
                  onMouseEnter={preloadModel}
                  onFocus={preloadModel}
                  onTouchStart={preloadModel}
                  onClick={() => void openCamera()}
                >
                  <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"
                      stroke="currentColor"
                      strokeWidth="1.8"
                    />
                    <circle cx="12" cy="14" r="3.4" stroke="currentColor" strokeWidth="1.8" />
                  </svg>
                  {cameraOpening ? "카메라 권한 확인 중…" : "지금 외모 check"}
                </button>
                <button
                  className="btn btn-ghost"
                  type="button"
                  disabled={busy}
                  onMouseEnter={preloadModel}
                  onFocus={preloadModel}
                  onTouchStart={preloadModel}
                  onClick={() => galleryRef.current?.click()}
                >
                  <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <rect x="3" y="5" width="18" height="15" rx="2" stroke="currentColor" strokeWidth="1.8" />
                    <circle cx="9" cy="10" r="1.8" fill="currentColor" />
                    <path
                      d="m5 19 5.5-5.5 3 3L17 13l2 2"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinejoin="round"
                    />
                  </svg>
                  사진으로 check
                </button>
              </div>
              {secureCamera && !cameraPolicyBlocked && !cameraError && (
                <p className="hint" style={{ marginTop: 10 }}>
                  지금 외모 check를 누르면 카메라 권한 팝업이 떠요. 허용하면
                  바로 촬영 화면이 열려요. 이미 허용한 상태면 팝업 없이 바로
                  열려요.
                </p>
              )}
              {cameraEnv.isKakaoInApp && !cameraError && (
                <div className="kakao-fallback" role="note">
                  <b>카카오톡 안에서는 카메라가 열리지 않을 수 있어요</b>
                  <p>
                    외부 브라우저(Chrome·Safari)로 열면 카메라 촬영을 쓸 수
                    있어요. 오른쪽 위 메뉴(⋯)에서 다른 브라우저로 열기를
                    선택하거나, 아래 버튼을 이용해보세요. 지금 이 화면에서도
                    카메라 앱 촬영과 사진으로 check는 가능해요.
                  </p>
                  <div className="row">
                    <a
                      className="btn btn-primary btn-small"
                      href={kakaoExternalBrowserUrl(
                        typeof window !== "undefined"
                          ? window.location.href
                          : "",
                      )}
                    >
                      외부 브라우저로 열기
                    </a>
                    <button
                      className="btn btn-ghost btn-small"
                      type="button"
                      disabled={busy}
                      onClick={() => captureRef.current?.click()}
                    >
                      카메라 앱으로 촬영
                    </button>
                    <button
                      className="btn btn-ghost btn-small"
                      type="button"
                      disabled={busy}
                      onClick={() => galleryRef.current?.click()}
                    >
                      사진으로 check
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
              {cameraOpening && (
                <div className="notice" role="status">
                  카메라 권한을 확인하고 있어요.
                  {cameraHint ? ` ${cameraHint}` : ""} 오래 걸리면 사진으로
                  check를 먼저 이용할 수 있어요.
                  <div className="row">
                    <button
                      className="btn btn-ghost btn-small"
                      type="button"
                      disabled={busy}
                      onClick={() => galleryRef.current?.click()}
                    >
                      사진으로 check
                    </button>
                    {cameraEnv.isKakaoInApp && (
                      <button
                        className="btn btn-ghost btn-small"
                        type="button"
                        onClick={() => void copyPageLink()}
                      >
                        링크 복사
                      </button>
                    )}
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
                    {cameraError.policyBlocked || cameraError.retryable === false ? (
                      <>
                        {coarsePointer && (
                          <button
                            className="btn btn-primary btn-small"
                            type="button"
                            onClick={() => captureRef.current?.click()}
                          >
                            카메라 앱으로 촬영
                          </button>
                        )}
                        <button
                          className={
                            coarsePointer
                              ? "btn btn-ghost btn-small"
                              : "btn btn-primary btn-small"
                          }
                          type="button"
                          onClick={() => galleryRef.current?.click()}
                        >
                          사진으로 check
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="btn btn-primary btn-small"
                          type="button"
                          disabled={cameraOpening}
                          onClick={() => void openCamera()}
                        >
                          {cameraOpening
                            ? "카메라 권한 확인 중…"
                            : "카메라 다시 시도"}
                        </button>
                        {coarsePointer && (
                          <button
                            className="btn btn-ghost btn-small"
                            type="button"
                            onClick={() => captureRef.current?.click()}
                          >
                            카메라 앱으로 촬영
                          </button>
                        )}
                        <button
                          className="btn btn-ghost btn-small"
                          type="button"
                          onClick={() => galleryRef.current?.click()}
                        >
                          사진으로 check
                        </button>
                      </>
                    )}
                    {cameraEnv.isKakaoInApp && (
                      <>
                        <a
                          className="btn btn-ghost btn-small"
                          href={kakaoExternalBrowserUrl(
                            typeof window !== "undefined"
                              ? window.location.href
                              : "",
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
                      onClick={() => galleryRef.current?.click()}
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
              <details className="context-details">
                <summary>스타일 맥락 더하기 (선택)</summary>
                <p className="hint" style={{ marginTop: 8 }}>
                  알려주면 조언이 오늘 상황에 맞게 조정돼요. 입력하지 않아도
                  기본 분석은 그대로예요.
                </p>
                <div className="chips" role="group" aria-label="외출 목적">
                  {["데이트", "학교", "출근", "친구와 약속", "격식 있는 자리", "일상"].map(
                    (o) => (
                      <button
                        key={o}
                        className="chip"
                        type="button"
                        aria-pressed={occasion === o}
                        onClick={() => setOccasion(occasion === o ? null : o)}
                      >
                        {o}
                      </button>
                    ),
                  )}
                </div>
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
                    onClick={() => setMakeupState(makeupState === false ? null : false)}
                  >
                    메이크업 안 했어요
                  </button>
                </div>
                <div className="chips" role="group" aria-label="원하는 분위기">
                  {["청순하게", "또렷하게", "차분하게", "화사하게"].map((o) => (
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
                        style={{ width: 44, height: 44, objectFit: "cover", borderRadius: 10 }}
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
                    참고 사진은 기기 메모리에만 두고, Vision 분석에 동의할 때만
                    함께 전송돼요.
                  </span>
                </div>
                <input
                  ref={referenceRef}
                  className="sr-only-input"
                  type="file"
                  accept="image/*"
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
              <p className="privacy">
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  aria-hidden="true"
                  style={{ flex: "none", marginTop: 2 }}
                >
                  <rect x="5" y="11" width="14" height="9" rx="2" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M8 11V8a4 4 0 0 1 8 0v3" stroke="currentColor" strokeWidth="1.8" />
                </svg>
                <span>
                  기본 분석은 이 기기 안에서만 수행하고 원본 사진도 저장하지 않아요.
                  점수와 측정값만 기록으로 저장돼요. Vision 분석에 동의한 경우에만
                  얼굴·스타일 영역 이미지가 분석 목적으로 전송되며, 그 경우에도
                  저장되지 않아요. 첫 check 때 얼굴 분석 모델을 한 번 내려받아요.
                </span>
              </p>
              <details className="privacy-details">
                <summary>개인정보와 데이터 처리 안내</summary>
                <ul>
                  <li>
                    <b>원본 사진</b> — 기본 분석은 이 기기 안에서만 실행되고,
                    원본 사진은 서버에 저장되지 않아요. 분석이 끝나면 화면
                    표시용으로만 기기 메모리에 남아요.
                  </li>
                  <li>
                    <b>저장되는 기록</b> — 점수와 얼굴 측정값, 촬영 시각만
                    기록으로 저장돼요. 사진 자체는 저장되지 않아요.
                  </li>
                  <li>
                    <b>추가 분석(Vision)</b> — 동의한 경우에만 얼굴·스타일
                    영역 이미지(참고 사진을 추가했다면 그 사진 포함)가 분석
                    목적으로 전송돼요. 전송된 이미지는 기록에 저장되지 않고,
                    동의하지 않아도 기본 분석을 쓸 수 있어요. 체크를 해제하면
                    다음 촬영부터 전송되지 않아요.
                  </li>
                  <li>
                    <b>삭제 방법</b> — 기록 목록에서 날짜별 기록을 지우거나,
                    &ldquo;기록과 기준선 초기화&rdquo;로 전부 지울 수 있어요.
                    사진 인상 피드백 데이터는 해당 섹션에서 따로 삭제할 수
                    있어요.
                  </li>
                  <li>
                    <b>기기에 남는 설정</b> — 추가 분석 동의 여부와 자동 촬영
                    설정, 카메라 오류 진단 정보(사진·기기 식별 정보 없음)가
                    이 브라우저에만 저장돼요. 브라우저 사이트 데이터를 지우면
                    함께 삭제돼요.
                  </li>
                </ul>
              </details>
              <p className="exp-note">
                점수는 아직 다듬는 중인 실험 지표예요. 객관적인 외모 등급이나
                다른 사람이 느끼는 호감을 보장하지 않으니, 오늘 스타일링을
                점검하는 참고로만 봐주세요.
              </p>
              <input
                ref={galleryRef}
                className="sr-only-input"
                type="file"
                accept="image/*"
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
                accept="image/*"
                capture="user"
                aria-label="카메라 앱으로 촬영"
                onChange={(e) => {
                  handleFile(e.target.files?.[0], "native-capture");
                  e.target.value = "";
                }}
              />
            </section>

            {/* 결과 */}
            {display && (
              <section
                className="card"
                aria-labelledby="resultTitle"
                ref={resultRef}
              >
                <h2 id="resultTitle">
                  {viewingRecord
                    ? `${dateLabel(viewingRecord.dateKey)} 기록`
                    : "분석 결과"}
                </h2>
                <p className="hint">
                  {scanning
                    ? scanHint
                    : display.status === "retake"
                      ? "촬영 품질 기준을 충족하지 못해 점수를 산출하지 않았어요."
                      : viewingRecord
                        ? "저장된 기록이에요. 사진은 저장하지 않아서 결과만 보여드려요."
                        : displayExtraction?.pose
                          ? `얼굴 측정 완료 · 얼굴이 화면 너비의 ${Math.round((displayExtraction.faceWidthRatio ?? 0) * 100)}%를 차지해요`
                          : "측정 완료"}
                </p>
                {displayImg && (
                  <div
                    className={"photo-box" + (scanning ? " scanning" : "")}
                    style={{ marginTop: 14 }}
                  >
                    <img src={displayImg} alt="분석한 얼굴 사진" />
                    <div className="scanline" />
                    {displayExtraction?.box &&
                      displayExtraction.imgW &&
                      displayExtraction.imgH && (
                        <div
                          className="face-box"
                          style={{
                            left: `${(displayExtraction.box.x0 / displayExtraction.imgW) * 100}%`,
                            top: `${(displayExtraction.box.y0 / displayExtraction.imgH) * 100}%`,
                            width: `${((displayExtraction.box.x1 - displayExtraction.box.x0) / displayExtraction.imgW) * 100}%`,
                            height: `${((displayExtraction.box.y1 - displayExtraction.box.y0) / displayExtraction.imgH) * 100}%`,
                          }}
                        >
                          <span>얼굴 인식</span>
                        </div>
                      )}
                  </div>
                )}

                {scanning ? null : display.status === "retake" ? (
                  <div className="retake-box" role="alert">
                    <b>다시 촬영해주세요</b>
                    <ul>
                      {display.retakeReasons.length > 0 ? (
                        display.retakeReasons.map((r) => <li key={r}>{r}</li>)
                      ) : (
                        <li>
                          얼굴이 잘 보이도록 밝은 곳에서 정면을 보고 다시
                          촬영해주세요.
                        </li>
                      )}
                    </ul>
                  </div>
                ) : (
                  <>
                    <div className="score-row">
                      <span className="score-num">
                        <CountUp target={display.score ?? 0} />
                      </span>
                      <span className="score-unit">점</span>
                      {resultCondition && (
                        <span className="delta">{resultCondition}</span>
                      )}
                    </div>
                    <p className="verdict">{verdictFor(display.score ?? 0)}</p>
                    <p className="verdict-sub">
                      {display.scoreKind === "enhanced"
                        ? "얼굴 조화 25% · 피부 표현 15% · 헤어 20% · 색감·스타일 15% · 전체 분위기 25%를 종합한 느좋력이에요."
                        : display.scoreKind === "legacy"
                          ? "이전 알고리즘으로 계산된 기록이라 현재 점수와 직접 비교할 수 없어요."
                          : "얼굴 조화와 피부 표현만으로 계산한 기본 분석 점수예요. 헤어·스타일·분위기는 포함되지 않았어요."}
                      {!viewingRecord &&
                      vision.phase === "VISION_READY" &&
                      display.localScore != null
                        ? ` 기본 분석 ${display.localScore}점에서 헤어·스타일·분위기 항목이 추가되어 ${display.score}점이 됐어요.`
                        : ""}
                    </p>
                    {!viewingRecord &&
                      (vision.phase === "VISION_PENDING" ||
                        vision.phase === "VISION_RUNNING") && (
                        <div className="vision-pending" role="status">
                          <span className="vision-spinner" aria-hidden="true" />
                          <span>
                            헤어·메이크업·전체 분위기를 추가로 분석하고 있어요.
                            기본 점수는 먼저 확인하세요.
                          </span>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={cancelVision}
                          >
                            동의 철회
                          </button>
                        </div>
                      )}
                    {!viewingRecord && vision.phase === "VISION_PARTIAL" && (
                      <div className="notice" role="status">
                        일부 항목은 사진에서 확인이 어려워 전체 느좋력으로
                        전환하지 않았어요. 확인된 항목과 조언은 아래에 있어요.
                      </div>
                    )}
                    {!viewingRecord && session?.keptExisting && (
                      <div className="notice" role="status">
                        이번 측정은 품질이 낮아 오늘의 기존 기록을 유지했어요.
                        Vision 결과는 이 화면에서만 보여요.
                      </div>
                    )}
                    <span
                      className={
                        "badge" +
                        (display.confidence < CONFIG.confidence.normalMin ? " warn" : "")
                      }
                    >
                      {statusLabel(display)}
                      {!viewingRecord && session?.saved
                        ? " · 기록 저장 완료"
                        : !viewingRecord && session?.pendingSave
                          ? " · 분석 완료, 기록은 아직 저장 안 됨"
                          : !viewingRecord && session?.keptExisting
                            ? " · 기존 기록 유지"
                            : ""}
                    </span>

                    {display.categoryScores && (
                      <div aria-label="느좋력 카테고리">
                        {(
                          Object.keys(
                            NEUJOH_CATEGORY_LABELS,
                          ) as NeujohCategoryKey[]
                        ).map((k, i) => {
                          const v = display.categoryScores?.[k];
                          const weight = Math.round(
                            NEUJOH_CATEGORY_WEIGHTS[k] * 100,
                          );
                          if (!isNum(v)) {
                            return (
                              <CauseBar
                                key={k}
                                name={`${NEUJOH_CATEGORY_LABELS[k]} (${weight}%)`}
                                pctText={
                                  !viewingRecord &&
                                  (vision.phase === "VISION_PENDING" ||
                                    vision.phase === "VISION_RUNNING")
                                    ? "분석 중"
                                    : "미포함"
                                }
                                widthPct={0}
                                evidence={
                                  k === "hairFraming" ||
                                  k === "colorStyling" ||
                                  k === "vibe"
                                    ? "Vision 분석에 동의하면 이 항목이 추가돼요."
                                    : "측정 정보가 부족해요."
                                }
                                tone={i % 3}
                              />
                            );
                          }
                          return (
                            <CauseBar
                              key={k}
                              name={`${NEUJOH_CATEGORY_LABELS[k]} (${weight}%)`}
                              pctText={`${Math.round(v)}점`}
                              widthPct={v}
                              evidence={
                                k === "skin"
                                  ? "전역 균일도와 국소 붉은기·잡티를 분리해 종합했어요."
                                  : k === "harmony"
                                    ? "대칭·황금비율이 아니라 이목구비의 시각적 균형이에요."
                                    : "추가 분석 평가를 점수로 변환했어요."
                              }
                              tone={i % 3}
                            />
                          );
                        })}
                      </div>
                    )}
                    {display.skinSubScores && (
                      <details className="advice-details">
                        <summary>피부 표현 상세 (균일도·붉은기·잡티 분리)</summary>
                        <div style={{ marginTop: 10 }}>
                          {(
                            [
                              ["uniformity", "전역 피부톤 균일도"],
                              ["redness", "국소 붉은기"],
                              ["blemish", "국소 잡티"],
                              ["texture", "피부 텍스처"],
                              ["shine", "광택·마무리 균형"],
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
                                evidence={
                                  k === "uniformity"
                                    ? "전체 색상 분산 기준이에요. 국소 붉은기는 아래 항목에서 따로 반영돼요."
                                    : k === "redness" || k === "blemish"
                                      ? "주변 피부 대비 국소 편차의 면적·강도 기준이에요. 의학적 진단이 아니에요."
                                      : "현재 사진에서 관찰되는 표현 기준이에요."
                                }
                                tone={i % 3}
                              />
                            );
                          })}
                        </div>
                      </details>
                    )}
                    <p className="evidence" style={{ marginTop: 8 }}>
                      측정 품질 {Math.round(display.confidence * 100)}%
                      {display.legacyScore != null
                        ? ` · 구 방식(평소 대비 컨디션 포함) 비교 ${display.legacyScore}점`
                        : ""}
                      {!viewingRecord && session?.latencyMs != null
                        ? ` · 로컬 분석 ${session.latencyMs}ms`
                        : ""}
                    </p>
                    {display.qualityOk === false && (
                      <p className="evidence" style={{ marginTop: 4 }}>
                        오늘 점수는 저장됐지만 촬영 조건 때문에 개인
                        기준선에는 반영되지 않아요.
                      </p>
                    )}

                    {/* 개인 컨디션: 느좋력과 분리된 평소 대비 비교 */}
                    <h3 className="advisor-h4">평소와 비교 (개인 컨디션)</h3>
                    {isNum(display.conditionScore) ? (
                      <>
                        <p className="evidence">
                          개인 컨디션 {Math.round(display.conditionScore)}점
                          (평소 = 75점). 이 값은 느좋력 점수에 합산되지 않아요.
                        </p>
                        {(["puffiness", "skin", "fatigue"] as CategoryKey[]).map(
                          (k, i) => {
                            const s = display.categories[k];
                            if (!isNum(s)) return null;
                            const contrib = display.contributions
                              ? Math.round(display.contributions[k] * 100)
                              : null;
                            const evidence =
                              contrib !== null && s < 75
                                ? `평소(75점) 대비 하락분의 ${contrib}%를 차지해요.`
                                : "평소 수준 이상으로 측정됐어요.";
                            return (
                              <CauseBar
                                key={k}
                                name={`${CONFIG.categoryLabels[k]} 컨디션`}
                                pctText={`${Math.round(s)}점`}
                                widthPct={s}
                                evidence={evidence}
                                tone={i}
                              />
                            );
                          },
                        )}
                      </>
                    ) : (
                      <p className="evidence">
                        서로 다른 {CONFIG.baseline.requiredDays}일 기록이 쌓이면
                        평소 대비 변화를 비교할 수 있어요 (현재{" "}
                        {Math.min(display.baselineDays, CONFIG.baseline.requiredDays)}
                        /{CONFIG.baseline.requiredDays}일). 느좋력 점수는 기준선과
                        무관하게 오늘 모습으로 계산돼요.
                      </p>
                    )}

                    {(display.highlights.length > 0 ||
                      display.improvementPoints.length > 0) && (
                      <ul className="notes">
                        {display.highlights.slice(0, 3).map((m) => (
                          <li key={m} className="good">
                            {m}
                          </li>
                        ))}
                        {display.improvementPoints.slice(0, 3).map((m) => (
                          <li key={m} className="bad">
                            {m}
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="punchline">{punchlineFor(display)}</p>
                    <p className="exp-note">
                      아직 다듬는 중인 실험 지표라 객관적인 외모 등급이나
                      타인의 호감을 보장하는 점수가 아니에요.
                    </p>

                    {!viewingRecord && session?.advice && (
                      <AdvisorPanel
                        localAdvice={session.advice}
                        vision={vision}
                        consent={visionConsent}
                        onOptInVision={optInVision}
                        onRetryVision={retryVision}
                        onCancelVision={cancelVision}
                        onRecapture={recaptureAfterFix}
                        stylingOnly={session.stylingOnly}
                      />
                    )}
                    {viewingRecord && (
                      <p className="evidence" style={{ marginTop: 12 }}>
                        저장된 기록에는 사진이 없어 스타일링 조언을 만들 수 없어요.
                        새로 check하면 오늘 모습 기준 조언을 받을 수 있어요.
                      </p>
                    )}

                    {!viewingRecord && stylingBefore && session?.stylingOnly && (
                      <div className="before-after">
                        <h4 className="advisor-h4">수정 전후 비교</h4>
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
                              {stylingBefore.score != null && display.score != null
                                ? ` (${display.score - stylingBefore.score >= 0 ? "+" : ""}${display.score - stylingBefore.score}점)`
                                : ""}
                            </figcaption>
                          </figure>
                        </div>
                        <p className="evidence">
                          점수 차이는 조명·자세 차이의 영향도 받아요. 같은 자리,
                          같은 각도에서 찍을수록 비교가 정확해요.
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
                                  setSatisfaction(
                                    "의견 고마워요. 이 비교는 기기 안에서만 유지돼요.",
                                  );
                                  const feats = (v: Record<string, number>) => v;
                                  if (
                                    Object.keys(stylingBefore.featureValues).length > 0 &&
                                    Object.keys(session.featureValues).length > 0
                                  ) {
                                    void api
                                      .savePreferencePair({
                                        consent: true,
                                        choice,
                                        featuresA: feats(stylingBefore.featureValues),
                                        featuresB: feats(session.featureValues),
                                        algorithmVersion: ALGORITHM_VERSION,
                                        featureSchemaVersion: FEATURE_SCHEMA_VERSION,
                                      })
                                      .then(() =>
                                        setSatisfaction(
                                          "의견 고마워요. 파생 측정값과 선택만 선호도 학습에 저장했어요 (사진은 저장 안 해요).",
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

                    {!viewingRecord && session?.saveError && (
                      <div className="notice" role="alert">
                        {session.saveError}{" "}
                        <button
                          type="button"
                          className="link-btn"
                          disabled={saveMutation.isPending}
                          onClick={() => void retrySave()}
                        >
                          {saveMutation.isPending ? "저장 중…" : "다시 저장"}
                        </button>
                      </div>
                    )}

                    <div className="result-actions">
                      <button
                        className="btn btn-primary btn-small"
                        type="button"
                        onClick={() => void shareResult()}
                      >
                        결과 카드 공유
                      </button>
                      <button
                        className="btn btn-ghost btn-small"
                        type="button"
                        onClick={() => void downloadResult()}
                      >
                        이미지 저장
                      </button>
                      <button
                        className="btn btn-ghost btn-small"
                        type="button"
                        onClick={() => void copyResult()}
                      >
                        문구 복사
                      </button>
                    </div>
                  </>
                )}
              </section>
            )}
          </div>

          <div className="col">
            {/* 기록 */}
            <section className="card" aria-labelledby="historyTitle">
              <h2 id="historyTitle">느좋력 기록</h2>
              <p className="hint">
                하루 대표 측정값 하나만 저장돼요. 기본 분석과 분위기 포함
                점수는 측정 조건이 달라 구분해 표시해요. 구 알고리즘 기록은
                현재 점수와 직접 비교할 수 없어요.
              </p>
              <div className="baseline-progress">
                <div className="cause-head">
                  <span className="cause-name">개인 기준선 기록</span>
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
                    ? "기준선이 완성됐어요. 최근 14일 기준선과 초기 30일 장기 기준선을 함께 비교해요."
                    : "서로 다른 5일의 유효한 기록부터 평소 대비 개인 컨디션 비교가 가능해요. 느좋력 점수는 기준선과 무관해요. 측정 품질이 낮은 기록은 기준선에 반영되지 않아요."}
                  {data.data?.anchor
                    ? ` 장기 기준선은 ${data.data.anchor.windowStart}~${data.data.anchor.windowEnd} ${data.data.anchor.days}일 기록으로 고정돼 있어요.`
                    : ""}
                </p>
              </div>

              {trend && trend.n30 >= 3 && (
                <p className="evidence" style={{ marginTop: 10 }}>
                  추세 (같은 점수 산정 방식·같은 측정 조건 기록만 비교): 최근 7일
                  평균 {trend.avg7 != null ? trend.avg7.toFixed(1) : "-"}점 ({trend.n7}일)
                  · 최근 30일 평균 {trend.avg30 != null ? trend.avg30.toFixed(1) : "-"}점
                  ({trend.n30}일)
                  {trend.prev7 != null && trend.avg7 != null
                    ? ` · 이전 7일 대비 ${trend.avg7 - trend.prev7 >= 0 ? "+" : ""}${(trend.avg7 - trend.prev7).toFixed(1)}점`
                    : ""}
                  . 측정 오차보다 작은 변화는 유의미한 변화로 보지 않아요.
                </p>
              )}

              {data.isPending ? (
                <div className="empty">저장된 기록을 불러오는 중이에요…</div>
              ) : checks.length === 0 ? (
                <div className="empty">
                  아직 기록이 없어요. 위에서 첫 check를 해보세요.
                </div>
              ) : (
                <>
                  <div className="chart" aria-hidden="true">
                    {recentChart.map((c, idx) => (
                      <div key={c.id} className="chart-col">
                        <div className="chart-val">{c.score}</div>
                        <div
                          className={
                            "chart-bar" +
                            (idx === recentChart.length - 1
                              ? " latest"
                              : c.scoreKind === "basic"
                                ? " provisional"
                                : "")
                          }
                          style={{ height: `${clamp(c.score, 8, 100)}%` }}
                        />
                      </div>
                    ))}
                  </div>
                  <div className="chart-labels" aria-hidden="true">
                    {recentChart.map((c) => (
                      <span key={c.id}>{dateLabel(c.dateKey)}</span>
                    ))}
                  </div>
                  <ul className="history-list">
                    {checks.slice(0, 14).map((c) => (
                      <li key={c.id}>
                        <button
                          type="button"
                          className="hist-main"
                          aria-label={`${dateLabel(c.dateKey)} 기록 ${c.score}점 자세히 보기`}
                          onClick={() => {
                            setViewingId(c.id);
                            requestAnimationFrame(() =>
                              resultRef.current?.scrollIntoView({
                                behavior: "smooth",
                                block: "nearest",
                              }),
                            );
                          }}
                        >
                          <span className="hist-date">
                            {dateLabel(c.dateKey)}{" "}
                            {fmtTime(new Date(c.updatedAt))}
                            {c.scoreKind === "basic"
                              ? " · 기본 분석"
                              : c.scoreKind === "enhanced"
                                ? " · 분위기 포함"
                                : ` · 구 알고리즘 (${c.algorithmVersion})`}
                            {!c.qualityOk ? " · 기준선 제외" : ""}
                          </span>
                          <b>{c.score}점</b>
                        </button>
                        {confirmDeleteId === c.id ? (
                          <button
                            type="button"
                            className="hist-del confirm"
                            aria-label={`${dateLabel(c.dateKey)} 기록 삭제 확인`}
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
                            aria-label={`${dateLabel(c.dateKey)} 기록 삭제`}
                            onClick={() => setConfirmDeleteId(c.id)}
                          >
                            ×
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                  {nextCursor && (
                    <button
                      type="button"
                      className="link-btn"
                      disabled={loadingMore}
                      onClick={() => void loadMore()}
                    >
                      {loadingMore ? "불러오는 중…" : "이전 기록 더 보기"}
                    </button>
                  )}
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-ghost btn-small"
                      onClick={() => void exportRecords("json")}
                    >
                      기록 JSON 내보내기
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-small"
                      onClick={() => void exportRecords("csv")}
                    >
                      기록 CSV 내보내기
                    </button>
                  </div>
                  {confirmReset ? (
                    <button
                      type="button"
                      className="link-btn confirm"
                      disabled={resetMutation.isPending}
                      onClick={() => {
                        setConfirmReset(false);
                        resetMutation.mutate();
                      }}
                    >
                      정말 모든 기록과 기준선을 지울까요? 다시 누르면 초기화돼요
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setConfirmReset(true)}
                    >
                      기록과 기준선 초기화
                    </button>
                  )}
                </>
              )}
            </section>

            {/* 장기 팩폭 */}
            <section className="card" aria-labelledby="factTitle">
              <h2 id="factTitle">장기 기록 팩폭</h2>
              <p className="hint">기록이 쌓이면 감이 아니라 숫자로 답해요.</p>
              <div className="fact">
                <div>
                  <b>“갑자기 늙어 보임”</b>
                  <p>
                    {facts?.old ??
                      "기록 3일분부터 눈밑 명도 차이와 피부 균일도 추세로 답해드려요."}
                  </p>
                </div>
                <div>
                  <b>“얼굴 커보임”</b>
                  <p>
                    {facts?.big ??
                      "기록 3일분부터 볼 너비 비율 추세로 답해드려요."}
                  </p>
                </div>
              </div>
            </section>

          </div>
        </div>
        <h2 className="secondary-title">피드백 · 알림 · 점수 산정</h2>
        <div className="home-secondary">
            {/* Preference 피드백 */}
            <section className="card" aria-labelledby="prefTitle">
              <h2 id="prefTitle">내 사진 인상 피드백</h2>
              <p className="hint">
                최근 check한 사진 2장 중 인상이 더 좋은 쪽을 고르면, 개인 선호도를
                학습하는 데 써요. 사진 비교는 기기 안에서만 하고, 동의하면 파생
                측정값과 선택만 저장돼요. 사진 자체는 저장·전송되지 않아요.
                {prefModel.data
                  ? ` 현재 ${prefModel.data.pairCount}쌍 수집됨 · ${prefModel.data.reason}`
                  : ""}
              </p>
              {prefPhotos.length >= 2 ? (
                <>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 1fr",
                      gap: 10,
                      marginTop: 14,
                    }}
                  >
                    {prefPhotos.slice(-2).map((p, i) => (
                      <figure key={i} style={{ margin: 0 }}>
                        <img
                          src={p.imgUrl}
                          alt={i === 0 ? "비교 사진 A" : "비교 사진 B"}
                          style={{
                            width: "100%",
                            aspectRatio: "1",
                            objectFit: "cover",
                            borderRadius: 14,
                          }}
                        />
                        <figcaption
                          style={{ textAlign: "center", fontWeight: 700, marginTop: 6 }}
                        >
                          {i === 0 ? "A" : "B"}
                        </figcaption>
                      </figure>
                    ))}
                  </div>
                  <label
                    style={{
                      display: "flex",
                      gap: 8,
                      alignItems: "flex-start",
                      marginTop: 12,
                      fontSize: 13.5,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={prefConsent}
                      onChange={(e) => setPrefConsent(e.target.checked)}
                      style={{ marginTop: 3 }}
                    />
                    <span>
                      파생 측정값과 선택 결과를 저장하는 데 동의해요. 언제든 아래에서
                      삭제할 수 있어요.
                    </span>
                  </label>
                  <div className="row">
                    {(["a", "b", "tie"] as const).map((choice) => (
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

            {/* 랜덤 알림 */}
            <section className="card" aria-labelledby="alarmTitle">
              <h2 id="alarmTitle">랜덤 check 알림</h2>
              <p className="hint">
                고른 시간대 안에서 랜덤한 시각에 알려드려요. 설정은 저장되지만,
                알림은 이 페이지를 열어둔 동안 동작해요.
              </p>
              <div className="chips" role="group" aria-label="알림 시간대">
                {(Object.keys(ALARM_SLOTS) as AlarmSlot[]).map((slot) => (
                  <button
                    key={slot}
                    className="chip"
                    type="button"
                    aria-pressed={alarmSlot === slot}
                    disabled={settingsMutation.isPending}
                    onClick={() =>
                      settingsMutation.mutate({ alarmEnabled, alarmSlot: slot })
                    }
                  >
                    {ALARM_LABELS[slot]}
                  </button>
                ))}
              </div>
              <div className="row">
                <button
                  className="btn btn-ghost btn-small"
                  type="button"
                  disabled={settingsMutation.isPending}
                  onClick={toggleAlarm}
                >
                  {alarmEnabled ? "알림 끄기" : "알림 켜기"}
                </button>
                <button
                  className="btn btn-ghost btn-small"
                  type="button"
                  onClick={() => {
                    setAlarmStatus("10초 뒤 테스트 알림이 와요.");
                    setTimeout(fireAlarm, 10000);
                  }}
                >
                  10초 뒤 테스트
                </button>
                <span className="status" role="status">
                  {alarmStatus}
                </span>
              </div>
            </section>

            {/* 알고리즘 */}
            <section className="card algo" aria-labelledby="algoTitle">
              <h2 id="algoTitle">점수 산정 방식</h2>
              <p className="hint">
                점수는 아직 다듬는 중인 실험 지표예요. 아래에서 산정 방식과
                한계를 확인할 수 있어요.
              </p>
              <details>
                <summary>파이프라인과 한계 보기</summary>
                <div className="algo-body">
                  <p>
                    <b>느좋력의 정의</b> — 평소 대비 컨디션이 아니라, 지금
                    촬영된 얼굴과 스타일링이 얼마나 매력적이고 조화로우며
                    감각적인 인상을 주는지를 평가해요. 건강 상태, 수학적
                    대칭성, 피부의 완벽함, 표정의 자연스러움, 타인에게 호감을
                    얻을 확률과는 다른 개념이에요. 표정은 점수에 반영되지
                    않고 자세·측정 신뢰도 보정에만 써요.
                  </p>
                  <p>
                    <b>카테고리</b> — 얼굴 조화 25% · 피부 표현 15% · 헤어와
                    얼굴 프레이밍 20% · 색감·스타일 조화 15% · 전체 분위기
                    25%. 피부색 밝기, 화장 여부, 특정 얼굴형·성별 표현을
                    기준으로 삼지 않고, 배경·고가 의류·필터가 점수를 지배하지
                    않도록 해요.
                  </p>
                  <p>
                    <b>기본 분석 (로컬)</b> — 기기 안에서 얼굴 조화와 피부
                    표현만 측정해요. 피부는 전역 균일도·국소 붉은기·국소
                    잡티·텍스처·광택을 분리해 종합하므로, 전체 톤이 균일해도
                    국소 붉은기가 있으면 종합 피부 점수에 반영돼요. 측정할 수
                    없는 항목을 임의로 만들지 않아요.
                  </p>
                  <p>
                    <b>Vision 포함 분석 (동의 시)</b> — 촬영 전 동의하면 얼굴·
                    스타일 영역 이미지가 전송되어 헤어·색감·분위기를 0~4단계
                    평가 기준으로 평가하고, 정해진 규칙으로 점수화해요. 정보가
                    부족한 항목은 0점이 아니라 미포함으로 처리하고, 핵심
                    항목이 빠지면 전체 점수로 전환하지 않아요. 전송된 이미지는
                    저장되지 않아요.
                  </p>
                  <p>
                    <b>개인 컨디션 (별도 지표)</b> — 붓기·피부·피로 측정값을
                    최근 14일 기준선과 초기 30일 장기 기준선에 비교해
                    평소=75점으로 표시해요. 느좋력 점수에 합산되지 않으며,
                    기준선 확보 여부 때문에 같은 사진의 느좋력이 달라지지
                    않아요.
                  </p>
                  {session?.ablation && (
                    <p>
                      <b>모델 비교 (이번 측정)</b> —{" "}
                      {Object.entries(session.ablation)
                        .map(([k, v]) => `${k}: ${v ?? "미적용"}`)
                        .join(" · ")}
                    </p>
                  )}
                  <p>
                    <b>촬영 품질 기준</b> — 분석 자체가 불가능한 경우에만 촬영을
                    막아요: 얼굴 없음·2명 이상, 얼굴 잘림, 자세 ±20° 초과, 얼굴
                    너비 프레임의 35~80% 밖, 극단적인 어둠·과노출·블러·가림.
                    허용 범위 안의 기울기·거리·조명 차이는 차단하지 않고
                    항목별 측정 신뢰도를 낮춰 반영 비중을 줄이며, 신뢰도가 낮은
                    항목은 개인 기준선에 반영하지 않아요. 신뢰도 때문에
                    점수를 직접 깎지는 않아요.
                  </p>
                  <p>
                    <b>한계</b> — 검증용 사진 모음이 아직 없어 점수 기준과 측정 오차
                    하한은 임시로 정한 값이라 결과는 실험 단계예요. 실제
                    사진 반복 촬영 검증은 아직 수행되지 않았고, 점수 분포 목표
                    (중앙값 70~75 등) 달성 여부도 미검증이에요. 자세 각도와 표정은
                    얼굴 위치 측정으로 추정하고, 붓기·피로 지표는 사진에서 보이는
                    모습으로 추정할 뿐 부종·피로·피부 질환을 진단하지 않아요. 붉은기·
                    잡티 지표는 블러셔·혈색·조명 색상과 완전히 구분되지 않아요.
                    측정 품질
                    수치는 통계적 신뢰구간이나 정확도 확률이 아니에요.
                  </p>
                  <p>
                    <b>반복 측정 검증</b> — 개발자 평가 화면에서 동일
                    이미지 반복, 동일 환경 반복 촬영, 조명·거리·자세·표정
                    변화, 날짜 비교, 사진 쌍 비교 실험을 세션 단위로
                    저장하고 측정 오차와 산정 방식을 비교·분석할 수 있어요.
                    실험 데이터는 일일 기록·기준선과 분리돼요.
                  </p>
                </div>
              </details>
            </section>
        </div>
        </div>
        )}
      </main>

      {/* 카메라: Face ID식 가이드. 타원은 대략적인 위치 안내일 뿐
          얼굴을 정확히 끼워 맞추는 틀이 아니다. */}
      {cameraOpen && (
        <div
          className="modal pb-safe"
          role="dialog"
          aria-modal="true"
          aria-label="카메라 촬영"
        >
          <div className="modal-head">
            <p aria-live="polite">{guide.message}</p>
            <button className="btn btn-dark btn-small" type="button" onClick={stopCamera}>
              닫기
            </button>
          </div>
          <div
            className="video-box"
            style={
              videoAspect
                ? { aspectRatio: String(videoAspect) }
                : undefined
            }
          >
            <video ref={videoRef} autoPlay playsInline muted />
            <div
              className={`face-guide guide-${guide.state}`}
              aria-hidden="true"
            >
              <span className="guide-corner tl" />
              <span className="guide-corner tr" />
              <span className="guide-corner bl" />
              <span className="guide-corner br" />
            </div>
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
          <div className="modal-actions">
            <button
              className="btn btn-dark"
              type="button"
              aria-pressed={autoCapture}
              onClick={toggleAutoCapture}
            >
              자동 촬영 {autoCapture ? "켜짐" : "꺼짐"}
            </button>
            <button
              className="btn btn-white"
              type="button"
              disabled={!guide.captureAllowed && !manualFallback}
              onClick={captureFrame}
            >
              지금 촬영
            </button>
          </div>
          <button
            className="modal-photo-link"
            type="button"
            onClick={() => {
              stopCamera();
              galleryRef.current?.click();
            }}
          >
            카메라 대신 사진으로 check하기
          </button>
          <p className="guide-note">
            {guide.state === "ready"
              ? autoCapture
                ? "얼굴이 안정되면 자동으로 촬영해요"
                : "고개를 정밀하게 맞추지 않아도 돼요"
              : manualFallback
                ? "가이드와 관계없이 그대로 촬영할 수 있어요"
                : "얼굴이 보이면 바로 촬영할 수 있어요"}
            {guideReadyMs != null
              ? ` · 촬영 준비 ${(guideReadyMs / 1000).toFixed(1)}초`
              : ""}
          </p>
        </div>
      )}

      <div
        className={"toast bottom-safe-offset-5" + (toastMsg ? " show" : "")}
        role="status"
        aria-live="polite"
      >
        {toastMsg}
      </div>
    </div>
  );
}
