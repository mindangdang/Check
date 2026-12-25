/* Developer Evaluation Mode — 실험 intake + Evaluation Dashboard.
 * 실험 측정은 일일 대표 기록·개인 기준선과 분리된 테이블에 저장되며
 * 기준선에 반영되지 않는다. 사진은 기기 안에서만 분석한다. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { isDeveloperToolsEnabled } from "./camera";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();
import {
  ALGORITHM_VERSION,
  CALIBRATION_VERSION,
  CONFIG_VERSION,
  FEATURE_DEFS,
  FEATURE_KEYS,
  FEATURE_SCHEMA_VERSION,
  MODEL_VERSION,
  buildFaceScoreResult,
  dateKeyOf,
  type ScoringParams,
  type Slot,
} from "./face/scoring";
import { extractFeatures } from "./face/extract";
import { detectLandmarks, ModelLoadError, preloadModel } from "./face/faceMesh";
import { loadImageFile } from "./face/imageFile";
import { guidanceForFailure } from "./face/modelCore";
import {
  EXPERIMENT_TYPES,
  EXPERIMENT_TYPE_GUIDE,
  EXPERIMENT_TYPE_LABELS,
  analyzeExperiments,
  compareConfigurations,
  featureAblationVariants,
  optimizeParameters,
  presetVariants,
  type ConfigVariant,
  type ExperimentMeasurement,
  type ExperimentType,
  type OptimizationResult,
} from "../../server/src/shared/evaluation";

type MeasurementOut = ApiResponse<typeof api, "listExperiments">["measurements"][number];
type MeasurementInput = Parameters<
  typeof api.saveExperimentMeasurements
>[0]["measurements"][number];

export interface DailyCheckLike {
  dateKey: string;
  slot: Slot;
  qualityOk: boolean;
  corrupt: boolean;
  features: Record<string, number>;
  featureSchemaVersion: string;
  score: number;
}

interface PendingItem {
  measurementId: string;
  imgUrl: string;
  fileName: string;
  input: MeasurementInput;
  previewScore: number | null;
  previewStatus: string;
  legacyScore: number | null;
}

function newSessionId(): string {
  return `exp-${dateKeyOf(new Date()).replaceAll("-", "")}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}
function newMeasurementId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
function fmt(v: number | null | undefined, digits = 2): string {
  return v == null || !Number.isFinite(v) ? "—" : v.toFixed(digits);
}
function pct(v: number | null | undefined, digits = 1): string {
  return v == null || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(digits)}%`;
}
function slotOf(d: Date): Slot {
  return d.getHours() < 12 ? "morning" : "evening";
}

function ParamInput({
  label,
  value,
  step,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  step: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="eval-param">
      <span>{label}</span>
      <input
        type="number"
        value={Number.isFinite(value) ? value : ""}
        step={step}
        min={min}
        max={max}
        aria-label={label}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange(v);
        }}
      />
    </label>
  );
}

/* production 분리 게이트: 실서비스에서는 평가 화면과 실험 데이터
 * 조회 자체를 차단한다. staging·로컬·?dev=1 옵트인에서만 열린다.
 * 페이지 로드 시 한 번만 계산하므로 렌더 간 값이 바뀌지 않는다. */
const DEV_TOOLS_ENABLED = (() => {
  try {
    const config = (
      globalThis as {
        __OEMO_CONFIG__?: { staging?: boolean; authMode?: string };
      }
    ).__OEMO_CONFIG__;
    return isDeveloperToolsEnabled({
      config,
      search: window.location.search,
      hostname: window.location.hostname,
      storedOptIn: window.localStorage.getItem("oemo-dev-tools") === "1",
    });
  } catch {
    return false;
  }
})();

export function Evaluation({
  checks,
  toast,
}: {
  checks: DailyCheckLike[];
  toast: (msg: string) => void;
}) {
  if (!DEV_TOOLS_ENABLED) {
    return (
      <section className="card" aria-label="개발자 평가">
        <h2>개발자 평가</h2>
        <p className="hint">
          이 화면은 테스트 환경에서만 사용할 수 있어요.
        </p>
      </section>
    );
  }
  const queryClient = useQueryClient();
  const experiments = useQuery({
    queryKey: ["experiments"],
    queryFn: () => api.listExperiments({ limit: 500 }),
  });
  const configs = useQuery({
    queryKey: ["experimentConfigs"],
    queryFn: () => api.listExperimentConfigs({}),
  });
  const preferencePairs = useQuery({
    queryKey: ["preferencePairs"],
    queryFn: () => api.listPreferencePairs({}),
  });
  const [extra, setExtra] = useState<MeasurementOut[]>([]);
  const [nextCursorId, setNextCursorId] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    setExtra([]);
    setNextCursorId(experiments.data?.nextCursorId ?? null);
  }, [experiments.data]);
  const measurements = useMemo<ExperimentMeasurement[]>(() => {
    const seen = new Set<string>();
    return [...(experiments.data?.measurements ?? []), ...extra]
      .filter((m) => {
        if (seen.has(m.measurementId)) return false;
        seen.add(m.measurementId);
        return true;
      })
      .map((m) => m as unknown as ExperimentMeasurement);
  }, [experiments.data, extra]);
  const pairs = experiments.data?.pairs ?? [];
  const loadMore = useCallback(async () => {
    if (!nextCursorId || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api.listExperiments({ limit: 500, cursorId: nextCursorId });
      setExtra((prev) => [...prev, ...page.measurements]);
      setNextCursorId(page.nextCursorId);
    } catch {
      toast("실험 기록을 더 불러오지 못했어요");
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursorId, loadingMore, toast]);
  const invalidateExperiments = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["experiments"] }),
    [queryClient],
  );

  /* ---------- intake ---------- */
  const [experimentType, setExperimentType] =
    useState<ExperimentType>("same_environment_repeat");
  const [sessionId, setSessionId] = useState(newSessionId);
  const [conditionLabel, setConditionLabel] = useState("");
  const [conditionValue, setConditionValue] = useState("");
  const [repeatCount, setRepeatCount] = useState(5);
  const [pending, setPending] = useState<PendingItem[]>([]);
  const [pairItems, setPairItems] = useState<PendingItem[]>([]);
  const [pairConsent, setPairConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const pairFileRef = useRef<HTMLInputElement | null>(null);

  const analyzeCanvas = useCallback(
    async (
      canvas: HTMLCanvasElement,
      capturedAt: Date,
      fileName: string,
    ): Promise<PendingItem> => {
      const t0 = performance.now();
      const landmarks = await detectLandmarks(canvas);
      const extraction = extractFeatures(canvas, landmarks);
      const dateKey = dateKeyOf(capturedAt);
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
        todayKey: dateKey,
        slot: slotOf(capturedAt),
      });
      const latencyMs = Math.round(performance.now() - t0);
      const memoryBytes =
        (performance as { memory?: { usedJSHeapSize: number } }).memory
          ?.usedJSHeapSize ?? null;
      const parsedCondition = Number(conditionValue);
      const measurementId = newMeasurementId();
      return {
        measurementId,
        imgUrl: canvas.toDataURL("image/jpeg", 0.8),
        fileName,
        previewScore: result.score,
        previewStatus: result.status,
        legacyScore: result.legacyScore,
        input: {
          measurementId,
          capturedAt: capturedAt.getTime(),
          dateKey,
          slot: slotOf(capturedAt),
          timezone:
            Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Seoul",
          conditionLabel: conditionLabel.trim() ? conditionLabel.trim() : null,
          conditionValue:
            conditionValue.trim() && Number.isFinite(parsedCondition)
              ? parsedCondition
              : null,
          algorithmVersion: ALGORITHM_VERSION,
          featureSchemaVersion: FEATURE_SCHEMA_VERSION,
          calibrationVersion: CALIBRATION_VERSION,
          modelVersion: MODEL_VERSION,
          configVersion: CONFIG_VERSION,
          measured: extraction.measured,
          visual: extraction.visual,
          quality: extraction.quality,
          latencyMs,
          memoryBytes: memoryBytes == null ? null : Math.round(memoryBytes),
          pose: extraction.pose ?? null,
          faceWidthRatio: extraction.faceWidthRatio ?? null,
          shadowDiff: extraction.shadowDiff ?? null,
          captureConditions: extraction.conditions,
        },
      };
    },
    [checks, conditionLabel, conditionValue],
  );

  const capturedAtOf = (file: File): Date => {
    const modified = file.lastModified ? new Date(file.lastModified) : new Date();
    return modified.getTime() > Date.now() || modified.getTime() <= 0
      ? new Date()
      : modified;
  };

  const addFiles = useCallback(
    async (files: FileList | null) => {
      if (!files?.length || busy) return;
      setBusy(true);
      try {
        const items: PendingItem[] = [];
        for (const file of Array.from(files).slice(0, 20)) {
          const canvas = await loadImageFile(file);
          if (experimentType === "same_image_repeat") {
            const n = Math.max(2, Math.min(20, repeatCount));
            for (let i = 0; i < n; i++) {
              items.push(
                await analyzeCanvas(canvas, capturedAtOf(file), `${file.name} #${i + 1}`),
              );
            }
          } else {
            items.push(await analyzeCanvas(canvas, capturedAtOf(file), file.name));
          }
        }
        setPending((prev) => [...prev, ...items].slice(0, 50));
        toast(`실험 측정 ${items.length}건 분석 완료 (아직 저장 전)`);
      } catch (e) {
        toast(
          e instanceof ModelLoadError
            ? guidanceForFailure(e.kind, e.stage).title
            : "실험 사진 분석에 실패했어요. 사진 형식을 확인해주세요",
        );
      } finally {
        setBusy(false);
      }
    },
    [analyzeCanvas, busy, experimentType, repeatCount, toast],
  );

  const addPairFiles = useCallback(
    async (files: FileList | null) => {
      if (!files?.length || busy) return;
      const selected = Array.from(files).slice(0, 2);
      if (selected.length < 2) {
        toast("비교할 사진 2장을 선택해주세요");
        return;
      }
      setBusy(true);
      try {
        const items: PendingItem[] = [];
        for (const file of selected) {
          const canvas = await loadImageFile(file);
          items.push(await analyzeCanvas(canvas, capturedAtOf(file), file.name));
        }
        setPairItems(items);
      } catch (e) {
        toast(
          e instanceof ModelLoadError
            ? guidanceForFailure(e.kind, e.stage).title
            : "비교 사진 분석에 실패했어요",
        );
      } finally {
        setBusy(false);
      }
    },
    [analyzeCanvas, busy, toast],
  );

  const savePending = useCallback(async () => {
    if (!pending.length || saving) return;
    setSaving(true);
    try {
      const out = await api.saveExperimentMeasurements({
        sessionId,
        experimentType,
        measurements: pending.map((p) => p.input),
      });
      toast(
        `실험 측정 ${out.saved}건 저장 완료${out.replayed ? ` (재전송 ${out.replayed}건)` : ""} · 일일 기록·기준선에는 반영되지 않아요`,
      );
      setPending([]);
      void invalidateExperiments();
    } catch (e) {
      toast(
        e instanceof Error && e.message
          ? `실험 저장에 실패했어요. (${e.message})`
          : "실험 저장에 실패했어요",
      );
    } finally {
      setSaving(false);
    }
  }, [experimentType, invalidateExperiments, pending, saving, sessionId, toast]);

  const savePair = useCallback(
    async (choice: "a" | "b" | "tie") => {
      const [a, b] = pairItems;
      if (!a || !b || !pairConsent || saving) return;
      setSaving(true);
      try {
        await api.saveExperimentPair({
          sessionId,
          consent: true,
          choice,
          a: a.input,
          b: b.input,
        });
        toast("Pairwise preference 실험을 저장했어요");
        setPairItems([]);
        void invalidateExperiments();
      } catch (e) {
        toast(
          e instanceof Error && e.message
            ? `저장에 실패했어요. (${e.message})`
            : "저장에 실패했어요",
        );
      } finally {
        setSaving(false);
      }
    },
    [invalidateExperiments, pairConsent, pairItems, saving, sessionId, toast],
  );

  /* ---------- 분석·비교 ---------- */
  const daily = useMemo(
    () =>
      checks.map((c) => ({
        dateKey: c.dateKey,
        features: c.features,
        score: c.score,
      })),
    [checks],
  );
  const analysis = useMemo(
    () =>
      analyzeExperiments(measurements, {
        daily,
        pairs,
        preferencePairs: preferencePairs.data?.pairs ?? [],
      }),
    [measurements, daily, pairs, preferencePairs.data],
  );

  const [selectedPresets, setSelectedPresets] = useState<Set<string>>(
    () =>
      new Set([
        "Current Hybrid (기본값)",
        "Legacy neujoh-2.0.0",
        "Arithmetic mean (p=1)",
        "고득점 보너스 없음",
      ]),
  );
  const [showAblation, setShowAblation] = useState(false);
  const [params, setParams] = useState({
    fusionParameter: 0.5,
    noiseFloorScale: 1,
    mappingSlope: 0.8,
    mappingCenter: Math.log(3),
    visualExponent: 0.45,
    visualCenterShift: 0,
    optimalToleranceScale: 1,
    adaptiveWeight: 0.7,
    coverageThreshold: 0.6,
    bonusEnabled: true,
    bonusMax: 3,
    geometryWeight: 0.25,
    appearanceWeight: 0.45,
    conditionWeight: 0.3,
    puffinessWeight: 0.36,
    skinWeight: 0.32,
    fatigueWeight: 0.32,
    featureKey: "underEyeDiff",
    featureMultiplier: 1,
  });
  const customParams = useCallback((): ScoringParams => {
    return {
      fusionParameter: params.fusionParameter,
      noiseFloorScale: params.noiseFloorScale,
      mappingSlope: params.mappingSlope,
      mappingCenter: params.mappingCenter,
      visualExponent: params.visualExponent,
      visualCenterShift: params.visualCenterShift,
      optimalToleranceScale: params.optimalToleranceScale,
      adaptiveWeight: params.adaptiveWeight,
      coverageThreshold: params.coverageThreshold,
      bonusEnabled: params.bonusEnabled,
      bonusMax: params.bonusMax,
      componentWeights: {
        geometry: params.geometryWeight,
        appearance: params.appearanceWeight,
        condition: params.conditionWeight,
      },
      conditionWeights: {
        puffiness: params.puffinessWeight,
        skin: params.skinWeight,
        fatigue: params.fatigueWeight,
      },
      featureWeightMultipliers:
        params.featureMultiplier !== 1
          ? { [params.featureKey]: params.featureMultiplier }
          : {},
    };
  }, [params]);

  const comparisonMeasurements = useMemo(
    () => measurements.slice(0, 300),
    [measurements],
  );
  const comparison = useMemo(() => {
    const variants: ConfigVariant[] = [
      ...presetVariants().filter((v) => selectedPresets.has(v.name)),
      { name: "사용자 파라미터", params: customParams() },
      ...(showAblation ? featureAblationVariants() : []),
    ];
    return compareConfigurations(comparisonMeasurements, pairs, variants);
  }, [comparisonMeasurements, pairs, selectedPresets, customParams, showAblation]);

  /* ---------- 최적화·configuration ---------- */
  const [lambdaNoise, setLambdaNoise] = useState(0.5);
  const [lambdaReg, setLambdaReg] = useState(0.01);
  const [optimization, setOptimization] = useState<OptimizationResult | null>(null);
  const [optimizing, setOptimizing] = useState(false);
  const [configName, setConfigName] = useState("");
  const runOptimization = useCallback(() => {
    setOptimizing(true);
    // 긴 동기 계산 전에 busy 상태를 먼저 그린다
    setTimeout(() => {
      try {
        setOptimization(
          optimizeParameters({
            measurements,
            pairs,
            lambdaNoise,
            lambdaReg,
          }),
        );
      } finally {
        setOptimizing(false);
      }
    }, 30);
  }, [lambdaNoise, lambdaReg, measurements, pairs]);

  const saveConfig = useCallback(
    async (name: string, value: ScoringParams) => {
      if (!name.trim()) {
        toast("configuration 이름을 입력해주세요");
        return;
      }
      try {
        await api.saveExperimentConfig({ name: name.trim(), params: value });
        toast(`실험 configuration “${name.trim()}” 저장 완료 (프로덕션 미적용)`);
        void queryClient.invalidateQueries({ queryKey: ["experimentConfigs"] });
      } catch (e) {
        toast(
          e instanceof Error && e.message
            ? `configuration 저장에 실패했어요. (${e.message})`
            : "configuration 저장에 실패했어요",
        );
      }
    },
    [queryClient, toast],
  );

  const loadConfig = useCallback(
    (value: ScoringParams) => {
      const multipliers = Object.entries(value.featureWeightMultipliers ?? {});
      setParams((prev) => ({
        ...prev,
        fusionParameter: value.fusionParameter ?? prev.fusionParameter,
        noiseFloorScale: value.noiseFloorScale ?? prev.noiseFloorScale,
        mappingSlope: value.mappingSlope ?? prev.mappingSlope,
        mappingCenter: value.mappingCenter ?? prev.mappingCenter,
        visualExponent: value.visualExponent ?? prev.visualExponent,
        visualCenterShift: value.visualCenterShift ?? prev.visualCenterShift,
        optimalToleranceScale:
          value.optimalToleranceScale ?? prev.optimalToleranceScale,
        adaptiveWeight: value.adaptiveWeight ?? prev.adaptiveWeight,
        coverageThreshold: value.coverageThreshold ?? prev.coverageThreshold,
        bonusEnabled: value.bonusEnabled ?? prev.bonusEnabled,
        bonusMax: value.bonusMax ?? prev.bonusMax,
        geometryWeight: value.componentWeights?.geometry ?? prev.geometryWeight,
        appearanceWeight:
          value.componentWeights?.appearance ?? prev.appearanceWeight,
        conditionWeight: value.componentWeights?.condition ?? prev.conditionWeight,
        puffinessWeight: value.conditionWeights?.puffiness ?? prev.puffinessWeight,
        skinWeight: value.conditionWeights?.skin ?? prev.skinWeight,
        fatigueWeight: value.conditionWeights?.fatigue ?? prev.fatigueWeight,
        featureKey: multipliers[0]?.[0] ?? prev.featureKey,
        featureMultiplier: multipliers[0]?.[1] ?? 1,
      }));
      toast("configuration을 사용자 파라미터에 불러왔어요");
    },
    [toast],
  );

  /* ---------- export·삭제 ---------- */
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const [confirmDeleteSession, setConfirmDeleteSession] = useState<string | null>(null);
  const exportExperiments = useCallback(
    async (format: "json" | "csv") => {
      try {
        const out = await api.exportExperiments({ format });
        const blob = new Blob([out.content], {
          type: format === "json" ? "application/json" : "text/csv",
        });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `oemo-experiments.${format}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        toast(`실험 결과 ${out.count}건을 내보냈어요`);
      } catch {
        toast("실험 결과 내보내기에 실패했어요");
      }
    },
    [toast],
  );

  const overview = analysis.overview;
  const usablePairCount = analysis.preference.experimentHybrid.usablePairs;
  const repeatMeasurementCount = measurements.filter(
    (m) => m.experimentType === "same_environment_repeat" && m.score != null,
  ).length;
  const repeatSessions = new Set(
    measurements
      .filter((m) => m.experimentType === "same_environment_repeat")
      .map((m) => m.sessionId),
  ).size;

  return (
    <section className="card eval" aria-labelledby="evalTitle">
      <h2 id="evalTitle">개발자 평가 모드 (Evaluation)</h2>
      <p className="hint">
        Hybrid 엔진의 측정 안정성·선호도 타당성·calibration을 실측 데이터로
        검증하는 실험 환경이에요. 실험 측정은 일일 대표 기록과 분리되어 개인
        기준선에 반영되지 않고, 원본 사진은 서버에 전송되지 않아요. 검증 전
        파라미터는 프로덕션 기본값으로 확정하지 않아요.
      </p>
      <div className="eval-blocked" role="alert">
        <b>공개 배포 BLOCKED</b> — 모든 액션은 verified owner 전용으로
        fail-closed 처리하지만, 플랫폼 DB 격리와 non-owner 거부 실측이
        확인되기 전에는 공개 배포하지 마세요. 실제 이미지 반복 측정·선호도·
        calibration 검증도 데이터가 쌓이기 전까지 미완료 상태예요.
      </div>

      {/* 실험 intake */}
      <h3 className="eval-h3">실험 세션</h3>
      <div className="eval-grid">
        <label className="eval-field">
          <span>실험 유형</span>
          <select
            value={experimentType}
            aria-label="실험 유형"
            onChange={(e) => {
              setExperimentType(e.target.value as ExperimentType);
              if (pending.length || pairItems.length) {
                setPending([]);
                setPairItems([]);
                toast("실험 유형을 바꿔 저장 전 측정을 비웠어요");
              }
            }}
          >
            {EXPERIMENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {EXPERIMENT_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </label>
        <label className="eval-field">
          <span>세션 ID</span>
          <input {...FIELDS.saveExperimentMeasurements.sessionId} value={sessionId} readOnly aria-label="세션 ID" />
        </label>
        <label className="eval-field">
          <span>조건 라벨 (예: 밝음, 측광, 무표정)</span>
          <input
            {...FIELDS.saveExperimentMeasurements.measurements.conditionLabel}
            value={conditionLabel}
            aria-label="조건 라벨"
            onChange={(e) => setConditionLabel(e.target.value)}
          />
        </label>
        <label className="eval-field">
          <span>조건값 (숫자, 선택)</span>
          <input
            type="number"
            value={conditionValue}
            aria-label="조건값"
            onChange={(e) => setConditionValue(e.target.value)}
          />
        </label>
        {experimentType === "same_image_repeat" && (
          <ParamInput
            label="반복 분석 횟수"
            value={repeatCount}
            step={1}
            min={2}
            max={20}
            onChange={(v) => setRepeatCount(Math.round(v))}
          />
        )}
      </div>
      <p className="evidence" style={{ marginTop: 8 }}>
        {EXPERIMENT_TYPE_GUIDE[experimentType]} 촬영 시각은 파일 수정 시각을
        사용해요.
      </p>
      <div className="row">
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => {
            setSessionId(newSessionId());
            setPending([]);
            setPairItems([]);
          }}
        >
          새 세션 시작
        </button>
        {experimentType === "pairwise_preference" ? (
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={busy}
            onMouseEnter={preloadModel}
            onFocus={preloadModel}
            onClick={() => pairFileRef.current?.click()}
          >
            {busy ? "분석 중…" : "비교 사진 2장 선택"}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={busy}
            onMouseEnter={preloadModel}
            onFocus={preloadModel}
            onClick={() => fileRef.current?.click()}
          >
            {busy ? "분석 중…" : "실험 사진 선택 (여러 장)"}
          </button>
        )}
        <input
          ref={fileRef}
          className="sr-only-input"
          type="file"
          accept="image/*"
          multiple={experimentType !== "same_image_repeat"}
          aria-label="실험 사진 선택"
          onChange={(e) => {
            void addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={pairFileRef}
          className="sr-only-input"
          type="file"
          accept="image/*"
          multiple
          aria-label="비교 사진 2장 선택"
          onChange={(e) => {
            void addPairFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {pending.length > 0 && (
        <>
          <ul className="eval-pending">
            {pending.map((p) => (
              <li key={p.measurementId}>
                <img src={p.imgUrl} alt="" />
                <span>
                  {p.fileName} · {p.previewStatus}
                  {p.previewScore != null ? ` · Hybrid ${p.previewScore}점` : ""}
                  {p.legacyScore != null ? ` · Legacy ${p.legacyScore}점` : ""}
                </span>
                <button
                  type="button"
                  className="hist-del"
                  aria-label={`${p.fileName} 제거`}
                  onClick={() =>
                    setPending((prev) =>
                      prev.filter((x) => x.measurementId !== p.measurementId),
                    )
                  }
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
          <div className="row">
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={saving}
              onClick={() => void savePending()}
            >
              {saving ? "저장 중…" : `세션에 ${pending.length}건 저장`}
            </button>
            <button
              type="button"
              className="link-btn"
              onClick={() => setPending([])}
            >
              저장 전 측정 비우기
            </button>
          </div>
        </>
      )}

      {experimentType === "pairwise_preference" && pairItems.length === 2 && (
        <>
          <div className="eval-pair">
            {pairItems.map((p, i) => (
              <figure key={p.measurementId}>
                <img src={p.imgUrl} alt={i === 0 ? "비교 사진 A" : "비교 사진 B"} />
                <figcaption>
                  {i === 0 ? "A" : "B"}
                  {p.previewScore != null ? ` · Hybrid ${p.previewScore}점` : ` · ${p.previewStatus}`}
                </figcaption>
              </figure>
            ))}
          </div>
          <label className="eval-consent">
            <input
              type="checkbox"
              checked={pairConsent}
              onChange={(e) => setPairConsent(e.target.checked)}
            />
            <span>
              파생 측정값과 선택 결과를 실험 데이터로 저장하는 데 동의해요.
              사진 자체는 저장·전송되지 않아요.
            </span>
          </label>
          <div className="row">
            {(["a", "b", "tie"] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                className="btn btn-ghost btn-small"
                disabled={!pairConsent || saving}
                onClick={() => void savePair(choice)}
              >
                {choice === "a"
                  ? "A가 더 마음에 듦"
                  : choice === "b"
                    ? "B가 더 마음에 듦"
                    : "비슷함"}
              </button>
            ))}
            <button
              type="button"
              className="link-btn"
              onClick={() => setPairItems([])}
            >
              건너뛰기
            </button>
          </div>
        </>
      )}

      {/* 대시보드 */}
      <h3 className="eval-h3">Evaluation Dashboard</h3>
      {experiments.isPending ? (
        <div className="empty">실험 기록을 불러오는 중이에요…</div>
      ) : experiments.isError ? (
        <div className="notice" role="alert">
          실험 기록을 불러오지 못했어요.{" "}
          <button
            type="button"
            className="link-btn"
            onClick={() => void experiments.refetch()}
          >
            다시 불러오기
          </button>
        </div>
      ) : measurements.length === 0 ? (
        <div className="empty">
          아직 실험 데이터가 없어요. 위에서 실험 세션을 만들어 사진을 분석·저장하면
          측정 안정성, feature 오차, 알고리즘 비교, calibration 지표가 여기에
          계산돼요. 데이터가 없으면 최적화도 실행되지 않아요.
        </div>
      ) : (
        <>
          <div className="eval-metrics">
            {[
              ["실험 측정", `${overview.measurements}건 · ${overview.sessions}세션`],
              ["유효/임시/재촬영", `${overview.valid}/${overview.provisional}/${overview.retake}`],
              ["Retake rate", pct(overview.retakeRate)],
              ["반복 촬영 점수 SD", overview.repeatScoreSd == null ? "—" : `${fmt(overview.repeatScoreSd)}점 (목표 ≤3)`],
              ["반복 최대 편차", overview.repeatMaxDeviation == null ? "—" : `${fmt(overview.repeatMaxDeviation, 0)}점`],
              ["동일 이미지 결정론", analysis.determinism.deterministic == null ? "데이터 없음" : analysis.determinism.deterministic ? "일치 (편차 0)" : `불일치 (최대 ${analysis.determinism.maxScoreDeviation}점)`],
              ["추론 latency p50/p95", `${fmt(overview.latencyP50, 0)}/${fmt(overview.latencyP95, 0)}ms`],
              ["메모리 평균/최대", overview.memoryMeanBytes == null ? "미지원 브라우저" : `${fmt(overview.memoryMeanBytes / 1048576, 1)}/${fmt((overview.memoryMaxBytes ?? 0) / 1048576, 1)}MB`],
              ["Feature coverage", `${pct(overview.coverageMean)} (effective ${pct(overview.effectiveCoverageMean)})`],
              ["Within/Between 분산비", fmt(overview.withinBetweenRatio, 3)],
              ["Legacy vs Hybrid", analysis.legacyComparison.n ? `평균차 ${fmt(analysis.legacyComparison.meanDiff)}점 · r=${fmt(analysis.legacyComparison.correlation)} (n=${analysis.legacyComparison.n})` : "—"],
              ["선호도 일치율", analysis.preference.experimentHybrid.accuracy == null ? "데이터 없음" : `${pct(analysis.preference.experimentHybrid.accuracy)} (log loss ${fmt(analysis.preference.experimentHybrid.logLoss, 3)}, ${analysis.preference.experimentHybrid.usablePairs}쌍)`],
            ].map(([label, value]) => (
              <div key={label} className="eval-metric">
                <span>{label}</span>
                <b>{value}</b>
              </div>
            ))}
          </div>
          {(experiments.data?.corruptCount ?? 0) > 0 && (
            <p className="evidence">
              손상된 실험 기록 {experiments.data?.corruptCount}건은 분석에서
              제외됐어요.
            </p>
          )}
          {nextCursorId && (
            <button
              type="button"
              className="link-btn"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? "불러오는 중…" : `실험 기록 더 불러오기 (전체 ${experiments.data?.totalCount ?? measurements.length}건)`}
            </button>
          )}

          <h4 className="eval-h4">실험 세션별 결과</h4>
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr>
                  <th>세션</th><th>유형</th><th>n</th><th>점수 평균±SD</th>
                  <th>범위</th><th>Legacy 평균</th><th>Retake</th>
                  <th>latency p95</th><th>조건</th><th aria-label="삭제" />
                </tr>
              </thead>
              <tbody>
                {analysis.sessions.map((s) => (
                  <tr key={s.sessionId}>
                    <td title={s.sessionId}>{s.sessionId.slice(0, 18)}…</td>
                    <td>{EXPERIMENT_TYPE_LABELS[s.experimentType]}</td>
                    <td>{s.n}</td>
                    <td>{fmt(s.scoreMean, 1)}±{fmt(s.scoreSd)}</td>
                    <td>{s.scoreMin ?? "—"}–{s.scoreMax ?? "—"}</td>
                    <td>{fmt(s.legacyMean, 1)}</td>
                    <td>{pct(s.retakeRate, 0)}</td>
                    <td>{fmt(s.latencyP95, 0)}ms</td>
                    <td>{s.conditionLabels.join(", ") || "—"}</td>
                    <td>
                      {confirmDeleteSession === s.sessionId ? (
                        <button
                          type="button"
                          className="hist-del confirm"
                          aria-label={`${s.sessionId} 세션 삭제 확인`}
                          onClick={() => {
                            setConfirmDeleteSession(null);
                            void api
                              .deleteExperiments({ sessionId: s.sessionId })
                              .then((r) => {
                                toast(`세션 측정 ${r.deletedMeasurements}건을 삭제했어요`);
                                void invalidateExperiments();
                              })
                              .catch(() => toast("세션 삭제에 실패했어요"));
                          }}
                        >
                          삭제?
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="hist-del"
                          aria-label={`${s.sessionId} 세션 삭제`}
                          onClick={() => setConfirmDeleteSession(s.sessionId)}
                        >
                          ×
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h4 className="eval-h4">Feature별 측정값·오차·noise floor 후보</h4>
          <p className="evidence">
            후보는 동일 환경 반복 촬영 세션 내 변동에서 산출한 값이며 자동으로
            적용되지 않아요. 민감도는 feature를 현재 noise floor만큼 바꿨을 때
            최종 점수 변화량(점)이에요.
          </p>
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr>
                  <th>Feature</th><th>n / 결측</th><th>평균</th><th>중앙값</th>
                  <th>SD</th><th>MAD</th><th>Within var</th><th>Between var</th>
                  <th>Reliability 중앙값 (p10–p90)</th><th>민감도</th>
                  <th>Noise floor 현재→후보</th><th>일일 변화 SD</th><th>판정</th>
                </tr>
              </thead>
              <tbody>
                {analysis.features.map((f) => (
                  <tr key={f.key}>
                    <td title={`${f.key} · ${f.unit}`}>{f.label}</td>
                    <td>{f.n} / {pct(f.missingRate, 0)}</td>
                    <td>{fmt(f.mean, 3)}</td>
                    <td>{fmt(f.median, 3)}</td>
                    <td>{fmt(f.sd, 3)}</td>
                    <td>{fmt(f.mad, 3)}</td>
                    <td>{fmt(f.withinSessionVariance, 5)}</td>
                    <td>{fmt(f.betweenSessionVariance, 5)}</td>
                    <td>{fmt(f.reliability.median)} ({fmt(f.reliability.p10)}–{fmt(f.reliability.p90)})</td>
                    <td>{f.sensitivityPerNoiseFloor == null ? "—" : `${fmt(f.sensitivityPerNoiseFloor)}점`}</td>
                    <td>
                      {fmt(f.currentNoiseFloor, 3)}→
                      {f.noiseFloorCandidate == null
                        ? "데이터 없음"
                        : `${fmt(f.noiseFloorCandidate, 3)} (×${fmt(f.candidateRatio)}, n=${f.noiseFloorSampleN})`}
                    </td>
                    <td>
                      {fmt(f.dailyChangeSd, 3)}
                      {f.dailyChangeSource === "daily_checks" ? " (일일 기록)" : f.dailyChangeSource === "between_session" ? " (세션 간)" : ""}
                    </td>
                    <td>
                      {f.noiseExceedsDailyChange == null
                        ? "—"
                        : f.noiseExceedsDailyChange
                          ? "측정 오차 > 일일 변화"
                          : "일일 변화 감지 가능"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h4 className="eval-h4">조명·거리·자세·표정 조건 민감도</h4>
          {analysis.conditionSensitivity.length === 0 ? (
            <p className="evidence">조건 실험 데이터가 없어요.</p>
          ) : (
            <div className="eval-table-wrap">
              <table className="eval-table">
                <thead>
                  <tr>
                    <th>유형</th><th>조건</th><th>n</th><th>점수 평균±SD</th>
                    <th>첫 조건 대비</th><th>Retake</th>
                  </tr>
                </thead>
                <tbody>
                  {analysis.conditionSensitivity.map((r) => (
                    <tr key={`${r.experimentType}-${r.conditionLabel}`}>
                      <td>{EXPERIMENT_TYPE_LABELS[r.experimentType]}</td>
                      <td>{r.conditionLabel}</td>
                      <td>{r.n}</td>
                      <td>{fmt(r.scoreMean, 1)}±{fmt(r.scoreSd)}</td>
                      <td>{r.deltaVsFirst == null ? "—" : `${r.deltaVsFirst >= 0 ? "+" : ""}${fmt(r.deltaVsFirst, 1)}점`}</td>
                      <td>{pct(r.retakeRate, 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr><th>촬영 공변량</th><th>n</th><th>점수 상관 r</th><th>가장 강한 feature 상관</th></tr>
              </thead>
              <tbody>
                {analysis.covariateCorrelations.map((c) => {
                  const strongest = Object.entries(c.featureR)
                    .filter(([, r]) => r != null)
                    .sort((a, b) => Math.abs(b[1] ?? 0) - Math.abs(a[1] ?? 0))[0];
                  return (
                    <tr key={c.covariate}>
                      <td>{c.label}</td>
                      <td>{c.n}</td>
                      <td>{fmt(c.scoreR, 3)}</td>
                      <td>
                        {strongest
                          ? `${FEATURE_DEFS[strongest[0]]?.label ?? strongest[0]} r=${fmt(strongest[1], 3)}`
                          : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <h4 className="eval-h4">Feature correlation matrix</h4>
          <div className="eval-table-wrap">
            <table className="eval-table eval-matrix">
              <thead>
                <tr>
                  <th aria-label="feature" />
                  {analysis.correlations.keys.map((k) => (
                    <th key={k} title={FEATURE_DEFS[k]?.label ?? k}>
                      {k.slice(0, 4)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {analysis.correlations.keys.map((rowKey, i) => (
                  <tr key={rowKey}>
                    <th title={FEATURE_DEFS[rowKey]?.label ?? rowKey}>{rowKey.slice(0, 4)}</th>
                    {analysis.correlations.keys.map((colKey, j) => {
                      const r = analysis.correlations.matrix[i]?.[j];
                      return (
                        <td
                          key={colKey}
                          title={`${rowKey} × ${colKey}: r=${fmt(r, 3)}`}
                          style={
                            r == null
                              ? undefined
                              : {
                                  background: `rgba(229,50,45,${Math.abs(r) * 0.55})`,
                                  color: Math.abs(r) > 0.65 ? "#fff" : undefined,
                                }
                          }
                        >
                          {r == null ? "—" : r.toFixed(1)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="evidence">
            강한 상관 쌍:{" "}
            {analysis.correlations.topPairs.length
              ? analysis.correlations.topPairs
                  .slice(0, 5)
                  .map(
                    (p) =>
                      `${FEATURE_DEFS[p.a]?.label ?? p.a}–${FEATURE_DEFS[p.b]?.label ?? p.b} r=${fmt(p.r)} (n=${p.n})`,
                  )
                  .join(" · ")
              : "데이터 부족"}
          </p>

          <h4 className="eval-h4">Calibration · 점수 분포</h4>
          <div className="eval-histogram" aria-label="실험 점수 histogram">
            {analysis.calibration.histogram.map((bin) => (
              <div key={bin.binStart} className="eval-hist-col">
                <span>{bin.count || ""}</span>
                <div
                  className="eval-hist-bar"
                  style={{
                    height: `${Math.max(2, bin.rate * 160)}px`,
                  }}
                />
                <span>{bin.binStart}</span>
              </div>
            ))}
          </div>
          <p className="evidence">
            실험 점수 n={analysis.calibration.n} · 중앙값 {fmt(analysis.calibration.median, 1)} ·
            p10 {fmt(analysis.calibration.quantiles.p10, 1)} · p25 {fmt(analysis.calibration.quantiles.p25, 1)} ·
            p75 {fmt(analysis.calibration.quantiles.p75, 1)} · p90 {fmt(analysis.calibration.quantiles.p90, 1)} ·
            p95 {fmt(analysis.calibration.quantiles.p95, 1)} · p99 {fmt(analysis.calibration.quantiles.p99, 1)} ·
            90+ {pct(analysis.calibration.high90Rate)} (목표 5–10%) · 97+ {pct(analysis.calibration.high97Rate)} (목표 ~1%) ·
            0점 포화 {pct(analysis.calibration.saturation0Rate)} · 100점 포화 {pct(analysis.calibration.saturation100Rate)}
            {analysis.dailyCalibration
              ? ` · 일일 기록 n=${analysis.dailyCalibration.n} 중앙값 ${fmt(analysis.dailyCalibration.median, 1)} 90+ ${pct(analysis.dailyCalibration.high90Rate)}`
              : ""}
            . 분포 목표는 calibration 목표일 뿐 실측 인구 분포가 아니에요.
          </p>

          <h4 className="eval-h4">선호도 타당성</h4>
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr><th>평가</th><th>쌍</th><th>Ranking accuracy</th><th>Log loss</th></tr>
              </thead>
              <tbody>
                {[
                  ["실험 pairwise · Hybrid 점수", analysis.preference.experimentHybrid],
                  ["실험 pairwise · Legacy 점수", analysis.preference.experimentLegacy],
                  ...(analysis.preference.legacyPairs
                    ? [
                        ["기존 preference · prior utility", analysis.preference.legacyPairs.prior] as const,
                        ["기존 preference · Bradley–Terry in-sample", analysis.preference.legacyPairs.trainedInSample] as const,
                        ...(analysis.preference.legacyPairs.heldOut
                          ? [["기존 preference · held-out", analysis.preference.legacyPairs.heldOut] as const]
                          : []),
                      ]
                    : []),
                ].map(([label, m]) => (
                  <tr key={label as string}>
                    <td>{label as string}</td>
                    <td>{(m as typeof analysis.preference.experimentHybrid).usablePairs} (tie {(m as typeof analysis.preference.experimentHybrid).tiePairs})</td>
                    <td>{pct((m as typeof analysis.preference.experimentHybrid).accuracy)}</td>
                    <td>{fmt((m as typeof analysis.preference.experimentHybrid).logLoss, 3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {analysis.preference.legacyPairs && (
            <p className="evidence">{analysis.preference.legacyPairs.model.reason}</p>
          )}
        </>
      )}

      {/* 알고리즘 비교 */}
      <h3 className="eval-h3">알고리즘·파라미터 비교</h3>
      <p className="evidence">
        모든 설정은 동일한 실험 입력과 저장된 기준선 snapshot으로 재계산해요
        {measurements.length > comparisonMeasurements.length
          ? ` (최근 ${comparisonMeasurements.length}건 기준)`
          : ""}
        . 사용자 파라미터 변경은 비교에만 쓰이고 프로덕션에 적용되지 않아요.
      </p>
      <div className="chips" role="group" aria-label="비교 설정 선택">
        {presetVariants().map((v) => (
          <button
            key={v.name}
            type="button"
            className="chip"
            aria-pressed={selectedPresets.has(v.name)}
            onClick={() =>
              setSelectedPresets((prev) => {
                const next = new Set(prev);
                if (next.has(v.name)) next.delete(v.name);
                else next.add(v.name);
                return next;
              })
            }
          >
            {v.name}
          </button>
        ))}
        <button
          type="button"
          className="chip"
          aria-pressed={showAblation}
          onClick={() => setShowAblation((v) => !v)}
        >
          Feature별 ablation
        </button>
      </div>
      <div className="eval-grid" style={{ marginTop: 12 }}>
        <ParamInput label="Generalized mean p" value={params.fusionParameter} step={0.1} min={0.05} max={2} onChange={(v) => setParams((p) => ({ ...p, fusionParameter: v }))} />
        <ParamInput label="Noise floor 배율" value={params.noiseFloorScale} step={0.25} min={0.1} max={10} onChange={(v) => setParams((p) => ({ ...p, noiseFloorScale: v }))} />
        <ParamInput label="Mapping slope" value={params.mappingSlope} step={0.1} min={0.05} max={3} onChange={(v) => setParams((p) => ({ ...p, mappingSlope: v }))} />
        <ParamInput label="Mapping center" value={params.mappingCenter} step={0.1} min={-2} max={3} onChange={(v) => setParams((p) => ({ ...p, mappingCenter: v }))} />
        <ParamInput label="Visual exponent" value={params.visualExponent} step={0.05} min={0.05} max={1.5} onChange={(v) => setParams((p) => ({ ...p, visualExponent: v }))} />
        <ParamInput label="Visual center shift (σ)" value={params.visualCenterShift} step={0.1} min={-2} max={2} onChange={(v) => setParams((p) => ({ ...p, visualCenterShift: v }))} />
        <ParamInput label="Optimal tolerance 배율" value={params.optimalToleranceScale} step={0.25} min={0.2} max={5} onChange={(v) => setParams((p) => ({ ...p, optimalToleranceScale: v }))} />
        <ParamInput label="Adaptive 가중치" value={params.adaptiveWeight} step={0.1} min={0} max={1} onChange={(v) => setParams((p) => ({ ...p, adaptiveWeight: v }))} />
        <ParamInput label="Coverage threshold" value={params.coverageThreshold} step={0.05} min={0} max={1} onChange={(v) => setParams((p) => ({ ...p, coverageThreshold: v }))} />
        <ParamInput label="Geometry 가중치" value={params.geometryWeight} step={0.05} min={0} max={2} onChange={(v) => setParams((p) => ({ ...p, geometryWeight: v }))} />
        <ParamInput label="Appearance 가중치" value={params.appearanceWeight} step={0.05} min={0} max={2} onChange={(v) => setParams((p) => ({ ...p, appearanceWeight: v }))} />
        <ParamInput label="Condition 가중치" value={params.conditionWeight} step={0.05} min={0} max={2} onChange={(v) => setParams((p) => ({ ...p, conditionWeight: v }))} />
        <ParamInput label="붓기 가중치" value={params.puffinessWeight} step={0.04} min={0} max={2} onChange={(v) => setParams((p) => ({ ...p, puffinessWeight: v }))} />
        <ParamInput label="피부 가중치" value={params.skinWeight} step={0.04} min={0} max={2} onChange={(v) => setParams((p) => ({ ...p, skinWeight: v }))} />
        <ParamInput label="피로 가중치" value={params.fatigueWeight} step={0.04} min={0} max={2} onChange={(v) => setParams((p) => ({ ...p, fatigueWeight: v }))} />
        <label className="eval-field">
          <span>Feature 가중치 대상</span>
          <select
            value={params.featureKey}
            aria-label="Feature 가중치 대상"
            onChange={(e) => setParams((p) => ({ ...p, featureKey: e.target.value }))}
          >
            {FEATURE_KEYS.map((k) => (
              <option key={k} value={k}>
                {FEATURE_DEFS[k]?.label ?? k} ({k})
              </option>
            ))}
          </select>
        </label>
        <ParamInput label="Feature 가중치 배율" value={params.featureMultiplier} step={0.25} min={0} max={5} onChange={(v) => setParams((p) => ({ ...p, featureMultiplier: v }))} />
        <ParamInput label="보너스 최대" value={params.bonusMax} step={1} min={0} max={10} onChange={(v) => setParams((p) => ({ ...p, bonusMax: v }))} />
        <label className="eval-field">
          <span>고득점 보너스</span>
          <select
            value={params.bonusEnabled ? "on" : "off"}
            aria-label="고득점 보너스"
            onChange={(e) =>
              setParams((p) => ({ ...p, bonusEnabled: e.target.value === "on" }))
            }
          >
            <option value="on">적용</option>
            <option value="off">미적용</option>
          </select>
        </label>
      </div>
      {measurements.length === 0 ? (
        <p className="evidence" style={{ marginTop: 10 }}>
          실험 데이터가 없어 비교 결과를 계산할 수 없어요.
        </p>
      ) : (
        <div className="eval-table-wrap" style={{ marginTop: 12 }}>
          <table className="eval-table">
            <thead>
              <tr>
                <th>설정</th><th>n</th><th>평균±SD</th><th>중앙값</th>
                <th>현재 대비</th><th>90+</th><th>97+</th><th>0/100 포화</th>
                <th>선호도 정확도</th><th>Log loss</th><th>노이즈 분산</th>
              </tr>
            </thead>
            <tbody>
              {comparison.map((r) => (
                <tr key={r.name}>
                  <td>{r.name}</td>
                  <td>{r.n}{r.unavailable ? ` (불가 ${r.unavailable})` : ""}</td>
                  <td>{fmt(r.mean, 1)}±{fmt(r.sd)}</td>
                  <td>{fmt(r.median, 1)}</td>
                  <td>{r.meanDiffVsCurrent == null ? "—" : `${r.meanDiffVsCurrent >= 0 ? "+" : ""}${fmt(r.meanDiffVsCurrent)}`}</td>
                  <td>{pct(r.high90Rate)}</td>
                  <td>{pct(r.high97Rate)}</td>
                  <td>{pct(r.saturation0Rate, 0)}/{pct(r.saturation100Rate, 0)}</td>
                  <td>{pct(r.preferenceAccuracy)}</td>
                  <td>{fmt(r.preferenceLogLoss, 3)}</td>
                  <td>{fmt(r.noiseVariance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 최적화 */}
      <h3 className="eval-h3">Preference 기반 파라미터 최적화</h3>
      <p className="evidence">
        Loss = PreferenceLoss + λ<sub>noise</sub>·MeasurementNoiseLoss + λ
        <sub>reg</sub>·RegularizationLoss. 현재 데이터: 선호도 쌍 {usablePairCount}
        /20 · 동일 환경 반복 {repeatMeasurementCount}건/{repeatSessions}세션 (필요 10건/2세션)
        · 유효 측정 {measurements.filter((m) => m.score != null).length}/20.
        부족하면 실행하지 않고, 후보는 프로덕션에 적용되지 않아요.
      </p>
      <div className="eval-grid">
        <ParamInput label="λ noise" value={lambdaNoise} step={0.1} min={0} max={10} onChange={setLambdaNoise} />
        <ParamInput label="λ reg" value={lambdaReg} step={0.005} min={0} max={1} onChange={setLambdaReg} />
      </div>
      <div className="row">
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={optimizing}
          onClick={runOptimization}
        >
          {optimizing ? "최적화 중…" : "최적화 실행 (train/held-out 분리)"}
        </button>
      </div>
      {optimization && (
        <div className="eval-opt" role="status">
          {optimization.ran ? (
            <>
              <p>
                <b>실행 완료 (미적용)</b> · train {optimization.counts.trainPairs}쌍 /
                held-out {optimization.counts.heldOutPairs}쌍
              </p>
              <div className="eval-table-wrap">
                <table className="eval-table">
                  <thead>
                    <tr><th>구분</th><th>Preference</th><th>Noise</th><th>Reg</th><th>Total</th></tr>
                  </thead>
                  <tbody>
                    {[
                      ["Train 초기", optimization.initialLoss],
                      ["Train 후보", optimization.finalLoss],
                      ["Held-out 초기", optimization.heldOutInitial],
                      ["Held-out 후보", optimization.heldOutFinal],
                    ].map(([label, loss]) => {
                      const l = loss as OptimizationResult["initialLoss"];
                      return (
                        <tr key={label as string}>
                          <td>{label as string}</td>
                          <td>{fmt(l?.preference, 4)}</td>
                          <td>{fmt(l?.noise, 4)}</td>
                          <td>{fmt(l?.regularization, 4)}</td>
                          <td>{fmt(l?.total, 4)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="evidence">
                변경 파라미터:{" "}
                {optimization.paramDiffs.length
                  ? optimization.paramDiffs
                      .map((d) => `${d.name} ${fmt(d.from, 3)}→${fmt(d.to, 3)}`)
                      .join(" · ")
                  : "없음 (초기값이 국소 최적)"}
              </p>
              <p className="evidence">{optimization.note}</p>
              {optimization.candidateParams && (
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={() =>
                    void saveConfig(
                      configName.trim() || `opt-${dateKeyOf(new Date())}`,
                      optimization.candidateParams as ScoringParams,
                    )
                  }
                >
                  후보를 실험 configuration으로 저장
                </button>
              )}
            </>
          ) : (
            <p>
              <b>실행하지 않음</b> — {optimization.reason} {optimization.note}
            </p>
          )}
        </div>
      )}

      {/* configuration·export·삭제 */}
      <h3 className="eval-h3">실험 configuration · 내보내기 · 삭제</h3>
      <div className="row">
        <input
          {...FIELDS.saveExperimentConfig.name}
          className="eval-name-input"
          value={configName}
          placeholder="configuration 이름"
          aria-label="configuration 이름"
          onChange={(e) => setConfigName(e.target.value)}
        />
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => void saveConfig(configName, customParams())}
        >
          사용자 파라미터 저장
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => void exportExperiments("json")}
        >
          실험 JSON 내보내기
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => void exportExperiments("csv")}
        >
          실험 CSV 내보내기
        </button>
      </div>
      {(configs.data?.configs.length ?? 0) > 0 && (
        <ul className="eval-configs">
          {configs.data?.configs.map((c) => (
            <li key={c.id}>
              <span>{c.name}</span>
              <button
                type="button"
                className="link-btn"
                onClick={() => loadConfig(c.params as ScoringParams)}
              >
                불러오기
              </button>
              <button
                type="button"
                className="link-btn"
                aria-label={`${c.name} configuration 삭제`}
                onClick={() => {
                  void api
                    .deleteExperimentConfig({ id: c.id })
                    .then(() => {
                      toast("configuration을 삭제했어요");
                      void queryClient.invalidateQueries({
                        queryKey: ["experimentConfigs"],
                      });
                    })
                    .catch(() => toast("configuration 삭제에 실패했어요"));
                }}
              >
                삭제
              </button>
            </li>
          ))}
        </ul>
      )}
      {confirmDeleteAll ? (
        <button
          type="button"
          className="link-btn confirm"
          onClick={() => {
            setConfirmDeleteAll(false);
            void api
              .deleteExperiments({})
              .then((r) => {
                toast(
                  `실험 측정 ${r.deletedMeasurements}건·쌍 ${r.deletedPairs}건을 삭제했어요 (일일 기록 유지)`,
                );
                void invalidateExperiments();
              })
              .catch(() => toast("실험 데이터 삭제에 실패했어요"));
          }}
        >
          정말 모든 실험 데이터를 지울까요? 다시 누르면 삭제돼요 (일일 기록은 유지)
        </button>
      ) : (
        <button
          type="button"
          className="link-btn"
          onClick={() => setConfirmDeleteAll(true)}
        >
          모든 실험 데이터 삭제
        </button>
      )}
      <p className="evidence" style={{ marginTop: 10 }}>
        미검증 항목: 실제 이미지 반복 측정 표준편차, 조명·자세 민감도 실측,
        선호도 held-out 성능, calibration 분포, 모바일 실기기 latency·메모리.
        Synthetic 테스트 통과는 실측 타당성 검증이 아니에요. 현재 Hybrid
        configuration이 기본값으로 유지돼요.
      </p>
    </section>
  );
}
