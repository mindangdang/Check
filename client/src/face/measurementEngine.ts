// L0 PR-2 — Deterministic Facial Measurement Engine (S2+S4).
//
// A군 33개 feature의 결정론적 측정 생산자다. MediaPipe landmark + 이미지
// 픽셀에서 registry.ts 선언(componentKey·단위·정규화·유효 범위·경로·
// 품질 게이트·신뢰도 상한)대로 정량 관측을 만들고, 공급은 반드시
// measurementOutput.ts의 assembleMeasurementOutput §3.4 경계를 통과한다.
// clamp·사유 삭제·신뢰도 조작·기본값 대입으로 검증 실패를 숨기지 않는다.
//
// 소유권 경계:
// - PR-1 파일(measurementContract/registry/edgeRegistry/measurementOutput)은
//   import만 한다. 공유 계약 변경이 필요하면 여기서 고치지 않고 보고한다.
// - 기존 운영 함수(extract/faceMesh/styleContext/faceGeometry/skin/capture)
//   동작은 바꾸지 않는다. 재사용은 수학적 동치인 연산만 한다:
//   srgbToLab, analyzeSkinSamples, capture decay 함수, median/reflectionError.
// - 신규 측정값은 점수·추천·사용자 노출·영구 저장에 연결하지 않는다.
//   원본 이미지·전체 landmark를 서버로 보내는 경로는 만들지 않는다.
//   이 모듈은 기기 내 순수 함수이며 운영 경로에서 아직 import하지 않는다.
//
// 값 생성 금지: SKIN-01.undertone_direction(파생 미선언 BLOCKED),
// ratio 선언이 유지된 mean 3개(ear_mean·HAIR-03 mean·EYE-06 mean —
// operand 기록 선언 부재로 BLOCKED, Registry 패치 필요),
// SHAPE-05.membership, SHAPE-04, B군 34, 조건 미충족 CONDITIONAL/BLOCKED,
// externalRef 3개, 모든 Graph edge (PR-3 소유). 이들은 조립 층이 명시적
// 결측으로 채우며, undertone_direction만 생산자가 결측을 명시 공급한다.
//
// 입력 계약: conditions/gate는 같은 촬영의 snapshot이다 (기존
// extractFeatures/lightFrameConditions 산출). 정규화 실패 시 pose를 0으로
// 위조하지 않기 위해 conditions를 내부에서 재계산하지 않는다
// (IMPLEMENTATION_PLAN §7.3 "촬영 조건 snapshot" 입력). hard gate 실패
// 또는 IED 정규화 실패 시 값을 공급하지 않으며 조립 층이 전수 결측
// 구조(101/202/29)를 만든다.
//
// 결측 사유 어휘 공백 (미확정, 임의 확정 아님): §4.2의 poseClass cutoff·
// ROI 확보 실패·validRange 실패는 state=unreliable이지만 §4.5 닫힌 어휘에
// 전용 코드가 없다 (occluded 전용 코드 부재와 같은 종류의 공백이다).
// 여기서는 새 코드를 만들지 않고 기존 hard_gate 코드 어휘
// (pose_extreme/occlusion_severe/clipped/invalid_measurement)를 component
// 게이트 사유로 재사용해 state 계약을 지키며, 전용 코드 신설은 별도
// Registry 패치 대상으로 보고한다. 입력 자체가 없으면
// not_visible+capability_absent다 (W3W4 §5.2 입력 경로 부재).

import {
  CAPTURE_CONFIG,
  rangeDecay,
  smoothstepDecay,
  type CaptureConditions,
  type CaptureGateResult,
} from "../../../server/src/shared/capture";
import { analyzeSkinSamples, type SkinLocalMetrics } from "../../../server/src/shared/skin";
import {
  angleAtDeg,
  circularMeanDeg,
  clamp,
  clamp01,
  distance,
  landmarkDistance,
  mirrorNormalizedAngleDeg,
  normalizeLandmarks,
  type LandmarkPoint,
  type QFrame,
  type QPoint,
} from "./geometry";
import {
  reliabilityTierOf,
  type ComponentDef,
  type ComponentObservation,
  type ComponentState,
  type MeasurementOutput,
  type PathKind,
  type QualityFlag,
  type RatioOperand,
  type RatioOperands,
  type ReasonCode,
} from "./measurementContract";
import { assembleMeasurementOutput } from "./measurementOutput";
import { componentDef } from "./registry";
import {
  cheekCenter,
  createImageSampler,
  eyeContourTexture,
  hairBandSampling,
  jawContourGradient,
  localVariation,
  roiStats,
  skinLocalSamples,
  skinTexture,
  type HairBandSampling,
  type ImageSampler,
  type MeasurementImage,
  type RoiStats,
  type SkinLocalSampling,
} from "./roiColor";
import { median, reflectionError } from "./scoring";

export interface MeasurementInput {
  image: MeasurementImage;
  /** 선택된 단일 얼굴 landmark (정규화 이미지 좌표). 478점 refine 기대. */
  landmarks: readonly LandmarkPoint[];
  /** 같은 촬영의 촬영 조건 snapshot. */
  conditions: CaptureConditions;
  /** 같은 촬영의 hard gate 결과. */
  gate: CaptureGateResult;
  covarianceGroupId: string;
}

type MissingKind = "input_absent" | "pose" | "invalid" | "roi" | "clipped";

const MISSING_REASONS: Record<MissingKind, { state: ComponentState; reasons: ReasonCode[] }> = {
  input_absent: { state: "not_visible", reasons: ["capability_absent"] },
  pose: { state: "unreliable", reasons: ["hard_gate:pose_extreme"] },
  invalid: { state: "unreliable", reasons: ["hard_gate:invalid_measurement"] },
  roi: { state: "unreliable", reasons: ["hard_gate:occlusion_severe"] },
  clipped: { state: "unreliable", reasons: ["hard_gate:clipped"] },
};

/** side 관측의 측정 종류 플래그를 mean에 전파한다. */
function sideFlags(
  a: ComponentObservation,
  b: ComponentObservation,
): QualityFlag[] {
  const propagated: QualityFlag[] = [
    "proxy_only",
    "gaze_dependent",
    "perspective_unverifiable",
  ];
  return propagated.filter(
    (flag) => a.qualityFlags.includes(flag) || b.qualityFlags.includes(flag),
  );
}

interface OcclusionInput {
  outlierFrac: number;
  clippedFrac: number;
}

interface ValuedOptions {
  estimated?: boolean;
  occlusion?: OcclusionInput;
  extraFlags?: QualityFlag[];
  numerator?: RatioOperand;
  denominator?: RatioOperand;
  ratioOperandsByElement?: (RatioOperands | null)[];
  /** DERIVED 전용: 입력 component id 목록 (reliability=min, state 전파). */
  derivedFrom?: string[];
}

class Producer {
  readonly supplied = new Map<string, ComponentObservation>();
  private roiCache = new Map<string, RoiStats | null>();
  private skinSamplingCache: SkinLocalSampling | null | undefined;
  private skinMetricsCache: SkinLocalMetrics | null | undefined;
  private hairCache: HairBandSampling | null | undefined;
  /**
   * 반전 입력 여부: landmark 33/133 집합이 이미지 오른쪽에 있으면 true.
   * imgL/imgR은 이미지 기준이므로 side 생산자는 q 위치로 landmark 집합을
   * 교환한다 (§2.4 거울 규약). 재검출된 반전 이미지에서는 모델이 인덱스를
   * 이미지 위치로 다시 부여하므로 mirrored=false인 채 값만 교환된다.
   */
  readonly mirrored: boolean;
  readonly smileLift: number | null;
  readonly mouthOpen: number | null;
  readonly earMean: number | null;

  constructor(
    readonly frame: QFrame,
    readonly sampler: ImageSampler,
    readonly landmarks: readonly LandmarkPoint[],
    readonly conditions: CaptureConditions,
  ) {
    const eyeSetCenter = frame.q(33)!;
    const eyeSetInner = frame.q(133)!;
    this.mirrored = (eyeSetCenter.x + eyeSetInner.x) / 2 > 0;
    const mouthCenterY = this.midY(13, 14);
    const cornerY = this.midY(61, 291);
    this.smileLift =
      mouthCenterY !== null && cornerY !== null ? mouthCenterY - cornerY : null;
    const lipSpan = landmarkDistance(frame, 13, 14);
    const mouthWidth = landmarkDistance(frame, 61, 291);
    this.mouthOpen =
      lipSpan !== null && mouthWidth !== null && mouthWidth > 0
        ? lipSpan / mouthWidth
        : null;
    const earL = this.earValue(-1);
    const earR = this.earValue(1);
    this.earMean = earL !== null && earR !== null ? (earL + earR) / 2 : null;
  }

  private midY(a: number, b: number): number | null {
    const pa = this.frame.q(a);
    const pb = this.frame.q(b);
    return pa && pb ? (pa.y + pb.y) / 2 : null;
  }

  /** 이미지 쪽(side=-1 imgL, +1 imgR)에 속한 눈 landmark 집합. */
  eyeSet(side: -1 | 1): {
    outer: number;
    inner: number;
    upper: [number, number];
    lower: [number, number];
    iris: number;
    ear: number[];
  } {
    const imgLSet = {
      outer: 33,
      inner: 133,
      upper: [160, 158] as [number, number],
      lower: [153, 144] as [number, number],
      iris: 468,
      ear: [33, 160, 158, 133, 153, 144],
    };
    const imgRSet = {
      outer: 263,
      inner: 362,
      upper: [385, 387] as [number, number],
      lower: [373, 380] as [number, number],
      iris: 473,
      ear: [362, 385, 387, 263, 373, 380],
    };
    const useImgLSet = (side < 0) !== this.mirrored;
    return useImgLSet ? imgLSet : imgRSet;
  }

  cheekIndex(side: -1 | 1): number {
    return (side < 0) !== this.mirrored ? 234 : 454;
  }

  jawIndex(side: -1 | 1): number {
    return (side < 0) !== this.mirrored ? 172 : 397;
  }

  mouthCornerIndex(side: -1 | 1): number {
    return (side < 0) !== this.mirrored ? 61 : 291;
  }

  /** EAR 원값 (분자/분모). EYE-01 ear component와 표정 공변량이 공유한다. */
  earOperands(side: -1 | 1): { numerator: number; denominator: number } | null {
    const idx = this.eyeSet(side).ear;
    const p = idx.map((i) => this.frame.q(i));
    if (p.some((point) => point === null)) return null;
    const points = p as QPoint[];
    const numerator =
      distance(points[1]!, points[5]!) + distance(points[2]!, points[4]!);
    const denominator = 2 * distance(points[0]!, points[3]!);
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return null;
    return { numerator, denominator };
  }

  private earValue(side: -1 | 1): number | null {
    const operands = this.earOperands(side);
    if (!operands || !(operands.denominator > 0)) return null;
    return operands.numerator / operands.denominator;
  }

  def(id: string): ComponentDef {
    const dot = id.indexOf(".");
    const def = componentDef({
      featureId: id.slice(0, dot),
      componentKey: id.slice(dot + 1),
    });
    if (!def) throw new Error(`unknown component: ${id}`);
    return def;
  }

  obs(id: string): ComponentObservation | undefined {
    return this.supplied.get(id);
  }

  isValued(id: string): boolean {
    const obs = this.supplied.get(id);
    return obs !== undefined && (obs.state === "measured" || obs.state === "estimated");
  }

  valueOf(id: string): number | null {
    const obs = this.supplied.get(id);
    return obs && (obs.state === "measured" || obs.state === "estimated")
      ? obs.value
      : null;
  }

  // ── 품질 플래그 ──────────────────────────────────────────────────────
  // 트리거는 현행/동결 임계값만 쓴다: preferred 자세 10°, 점유율
  // 0.45/0.70, blurRatio 0.03(captureFactor 감쇠 시작), shadowDiff>12
  // (§4.3), smileLift>0.05·mouthOpen>0.15 (현행 표정 감쇠 시작점).
  // 단일 사진에서 원근은 판별 불가하므로 기하 관측에
  // perspective_unverifiable을 남긴다 (§4.3).
  flags(def: ComponentDef, extra: QualityFlag[] = []): QualityFlag[] {
    const c = this.conditions;
    const preferred = CAPTURE_CONFIG.preferred;
    const flags = new Set<QualityFlag>(["reliability_uncalibrated", ...extra]);
    if (def.allowedPaths.includes("GEO")) {
      flags.add("perspective_unverifiable");
    }
    if (Math.abs(c.yawDeg) > preferred.yawDeg) flags.add("pose_yaw");
    if (Math.abs(c.pitchDeg) > preferred.pitchDeg) flags.add("pose_pitch");
    if (Math.abs(c.rollDeg) > preferred.rollDeg) flags.add("pose_roll");
    if (c.faceWidthRatio > preferred.faceWidthMax) flags.add("high_face_occupancy");
    if (c.faceWidthRatio < preferred.faceWidthMin) flags.add("small_face");
    if (c.blurRatio < 0.03) flags.add("blur");
    if (c.shadowDiff > 12) flags.add("side_lighting");
    if (c.clipped) flags.add("clipped");
    if (this.smileLift !== null && this.smileLift > 0.05) flags.add("expression_smile");
    if (this.mouthOpen !== null && this.mouthOpen > 0.15) {
      flags.add("expression_mouth_open");
    }
    return [...flags];
  }

  // ── 신뢰도 (SPEC §5.1/§5.1.1/§5.2) ─────────────────────────────────
  // reliability = pathCap × capture × occlusion × expression × lighting,
  // factorSet에 선언된 factor만 적용하고 같은 품질 요인을 두 번 감쇠하지
  // 않는다. DERIVED는 min(입력)만 적용한다 (재감쇠 금지, §5.2.1).
  // reliabilityIndex는 보정된 확률이 아니다 (UNCALIBRATED).
  private pathCap(def: ComponentDef, actualPath: PathKind): number {
    const confClass = def.confClassByPath[actualPath];
    const photo = this.conditions.inputSource === "photo";
    switch (confClass) {
      case "GEO-H":
        return 0.95;
      case "GEO-M":
        return 0.85;
      case "COL": {
        const base = photo ? 0.7 : 0.85;
        return def.capClass === "local_patch" ? Math.min(base, 0.8) : base;
      }
      case "TEX":
        return 0.85;
      case "CV":
        return 0.75;
      case "SEG":
        return 0.8;
      case "VLM":
        return def.capClass === "vlm_auxiliary" ? 0.5 : 0.7;
      default:
        return 1;
    }
  }

  private captureFactor(def: ComponentDef): number {
    const sensitivity = def.sensitivity;
    if (!sensitivity) return 1;
    const c = this.conditions;
    const preferred = CAPTURE_CONFIG.preferred;
    const limits =
      c.inputSource === "photo" ? CAPTURE_CONFIG.photo : CAPTURE_CONFIG.allowed;
    const decays: [number, number][] = [
      [smoothstepDecay(c.rollDeg, preferred.rollDeg, limits.rollDeg, 0.25), sensitivity[0]],
      [smoothstepDecay(c.yawDeg, preferred.yawDeg, limits.yawDeg, 0.3), sensitivity[1]],
      [smoothstepDecay(c.pitchDeg, preferred.pitchDeg, limits.pitchDeg, 0.3), sensitivity[2]],
      [
        c.faceWidthRatio < preferred.faceWidthMin
          ? rangeDecay(
              c.faceWidthRatio,
              preferred.faceWidthMin,
              preferred.faceWidthMax,
              limits.faceWidthMin,
              limits.faceWidthMax,
              0.35,
            )
          : 1,
        sensitivity[3],
      ],
      [
        c.faceWidthRatio > preferred.faceWidthMax
          ? rangeDecay(
              c.faceWidthRatio,
              preferred.faceWidthMin,
              preferred.faceWidthMax,
              limits.faceWidthMin,
              limits.faceWidthMax,
              0.25,
            )
          : 1,
        sensitivity[4],
      ],
      [Math.max(0.15, clamp01(c.blurRatio / 0.03)), sensitivity[5]],
    ];
    let factor = 1;
    for (const [decay, exponent] of decays) {
      if (exponent > 0) factor *= Math.pow(Math.max(0.01, decay), exponent);
    }
    return clamp01(factor);
  }

  private reliability(
    def: ComponentDef,
    actualPath: PathKind,
    options: ValuedOptions,
  ): number {
    if (actualPath === "DERIVED") {
      const inputs = (options.derivedFrom ?? [])
        .map((id) => this.supplied.get(id))
        .filter(
          (obs): obs is ComponentObservation =>
            obs !== undefined && (obs.state === "measured" || obs.state === "estimated"),
        );
      if (inputs.length === 0) return 0;
      return Math.min(...inputs.map((obs) => obs.reliabilityIndex));
    }
    let factor = this.pathCap(def, actualPath);
    if (def.factorSet.includes("capture")) factor *= this.captureFactor(def);
    if (def.factorSet.includes("occlusion") && options.occlusion) {
      // 현행 roiFactor: 1-0.8·outlierFrac-0.6·clippedFrac, [0.1,1] clamp.
      // ROI가 없는 기하 component는 outlier 입력이 없어 적용하지 않는다
      // (없는 입력을 지어내지 않는다. occludedBy 상태 전파는 B군 게이트
      // 동안 단정하지 않는다).
      factor *=
        clamp(
          1 - 0.8 * options.occlusion.outlierFrac - 0.6 * options.occlusion.clippedFrac,
          0.1,
          1,
        );
    }
    if (def.factorSet.includes("expression")) {
      const inputs = def.factorInputs.expression ?? [];
      // 현행 표정 감쇠식 재사용. earMean은 선언 입력이지만 별도 감쇠식이
      // 동결되지 않아 hard gate(earMin)만 적용하고 새 수치를 만들지 않는다.
      if (inputs.includes("smileLift") && this.smileLift !== null) {
        factor *= clamp(1 - Math.max(0, this.smileLift - 0.05) * 3, 0.45, 1);
      }
      if (inputs.includes("mouthOpen") && this.mouthOpen !== null) {
        factor *= clamp(1 - Math.max(0, this.mouthOpen - 0.15) * 1.2, 0.3, 1);
      }
    }
    if (def.factorSet.includes("lighting")) {
      // §5.1.1: blur·점유율은 captureFactor 소유라 lighting에서 분리한다.
      // 현행 shadowFactor/exposureFactor 중 shadowDiff·overFrac 부분만 쓴다
      // (meanFaceL 밝기 항은 factorInputs에 없어 제외).
      const shadowFactor = clamp(1 - this.conditions.shadowDiff / 38, 0.25, 1);
      const exposureFactor = clamp(1 - this.conditions.overFrac * 1.2, 0.25, 1);
      factor *= shadowFactor * exposureFactor;
    }
    return clamp01(factor);
  }

  // ── 판정 순서 보조 (§4.2) ────────────────────────────────────────────
  /** poseClass cutoff: P-W |yaw|>20, P-H |pitch|>20, P-B 둘 중 하나. */
  poseCutoffExceeded(def: ComponentDef): boolean {
    if (def.allowedPaths.includes("DERIVED")) return false; // 입력 전파로 판정
    const yawLimit = def.poseLimitOverride?.yawDeg ?? 20;
    const pitchLimit = def.poseLimitOverride?.pitchDeg ?? 20;
    const { yawDeg, pitchDeg } = this.conditions;
    switch (def.poseClass) {
      case "P-W":
        return Math.abs(yawDeg) > yawLimit;
      case "P-H":
        return Math.abs(pitchDeg) > pitchLimit;
      case "P-B":
        return Math.abs(yawDeg) > yawLimit || Math.abs(pitchDeg) > pitchLimit;
      default:
        return false; // P-C 자세는 감쇠만, P-S는 가림·잘림 판정
    }
  }

  /** validRange·validRangeOpen·positiveOnly·유한성 (공급 경계와 동일 판정). */
  rangeValid(def: ComponentDef, value: number): boolean {
    if (!Number.isFinite(value)) return false;
    if (def.positiveOnly && !(value > 0)) return false;
    if (def.validRange) {
      const [lo, hi] = def.validRange;
      if (Number.isFinite(lo)) {
        if (def.validRangeOpen?.lower ? !(value > lo) : value < lo) return false;
      }
      if (Number.isFinite(hi)) {
        if (def.validRangeOpen?.upper ? !(value < hi) : value > hi) return false;
      }
    }
    return true;
  }

  /**
   * 기하 입력 검사: landmark 결측/비유한이면 input_absent, 프레임 밖이면
   * clipped(§4.2-5 not_visible 계열이지만 사유 어휘 공백으로 hard_gate
   * clipped를 쓴다 — 파일 머리말 참조). 문제 없으면 null.
   */
  landmarkProblem(indices: readonly number[]): MissingKind | null {
    for (const index of indices) {
      if (!this.frame.q(index)) return "input_absent";
    }
    for (const index of indices) {
      if (!this.frame.landmarkInFrame(index)) return "clipped";
    }
    return null;
  }

  // ── 관측 조립 ────────────────────────────────────────────────────────
  missing(id: string, kind: MissingKind, extraFlags: QualityFlag[] = []): void {
    const def = this.def(id);
    const { state, reasons } = MISSING_REASONS[kind];
    if (kind === "clipped" && !extraFlags.includes("clipped")) {
      extraFlags = [...extraFlags, "clipped"];
    }
    this.supplied.set(id, {
      key: def.key,
      state: state as Exclude<ComponentState, "measured" | "estimated">,
      actualPath: null,
      confClass: null,
      value: null,
      vector: null,
      label: null,
      unit: def.unit,
      valueIed: null,
      valueFaceW: null,
      vectorIed: null,
      vectorFaceW: null,
      numerator: null,
      denominator: null,
      ratioOperandsByElement: null,
      reliabilityIndex: 0,
      reliabilityTier: "unusable",
      uncertainty: null,
      qualityFlags: this.flags(def, extraFlags),
      reasons: [...reasons],
    });
  }

  /** 입력 component 결측을 파생/mean에 전파한다 (M-DER, 값 대체 금지). */
  propagateMissing(id: string, inputId: string): void {
    const def = this.def(id);
    const input = this.supplied.get(inputId);
    if (!input || input.state === "measured" || input.state === "estimated") {
      this.missing(id, "input_absent");
      return;
    }
    this.supplied.set(id, {
      key: def.key,
      state: input.state,
      actualPath: null,
      confClass: null,
      value: null,
      vector: null,
      label: null,
      unit: def.unit,
      valueIed: null,
      valueFaceW: null,
      vectorIed: null,
      vectorFaceW: null,
      numerator: null,
      denominator: null,
      ratioOperandsByElement: null,
      reliabilityIndex: 0,
      reliabilityTier: "unusable",
      uncertainty: null,
      qualityFlags: this.flags(def),
      reasons: [...input.reasons],
    });
  }

  valuedScalar(
    id: string,
    value: number,
    actualPath: PathKind,
    options: ValuedOptions = {},
  ): void {
    const def = this.def(id);
    const derivedEstimated = (options.derivedFrom ?? []).some(
      (inputId) => this.supplied.get(inputId)?.state === "estimated",
    );
    const state = options.estimated || derivedEstimated ? "estimated" : "measured";
    const reliabilityIndex = this.reliability(def, actualPath, options);
    const faceW = this.frame.faceWInIed;
    const dual = def.dualNormalization;
    const extraFlags = [...(options.extraFlags ?? [])];
    if (options.occlusion && options.occlusion.clippedFrac > 0 && !extraFlags.includes("clipped")) {
      extraFlags.push("clipped");
    }
    this.supplied.set(id, {
      key: def.key,
      state,
      actualPath,
      confClass: def.confClassByPath[actualPath] ?? null,
      value,
      vector: null,
      label: null,
      unit: def.unit,
      valueIed: dual === "NOT_APPLICABLE" ? null : value,
      valueFaceW:
        dual === "IED_AND_FACE_W" && faceW !== null ? value / faceW : null,
      vectorIed: null,
      vectorFaceW: null,
      numerator: options.numerator ?? null,
      denominator: options.denominator ?? null,
      ratioOperandsByElement: null,
      reliabilityIndex,
      reliabilityTier: reliabilityTierOf(state, reliabilityIndex),
      uncertainty: null,
      qualityFlags: this.flags(def, extraFlags),
      // §5.3.1: 다중 입력 파생값은 교차공분산 부재 사유를 기록한다.
      reasons:
        actualPath === "DERIVED"
          ? ["uncertainty_cross_covariance_unavailable"]
          : [],
    });
  }

  valuedVector(
    id: string,
    vector: (number | null)[],
    actualPath: PathKind,
    options: ValuedOptions = {},
  ): void {
    const def = this.def(id);
    const derivedEstimated = (options.derivedFrom ?? []).some(
      (inputId) => this.supplied.get(inputId)?.state === "estimated",
    );
    const state = options.estimated || derivedEstimated ? "estimated" : "measured";
    const reliabilityIndex = this.reliability(def, actualPath, options);
    const faceW = this.frame.faceWInIed;
    const dual = def.dualNormalization;
    const labels = def.vectorLabels ?? [];
    const extraFlags = [...(options.extraFlags ?? [])];
    if (options.occlusion && options.occlusion.clippedFrac > 0 && !extraFlags.includes("clipped")) {
      extraFlags.push("clipped");
    }
    this.supplied.set(id, {
      key: def.key,
      state,
      actualPath,
      confClass: def.confClassByPath[actualPath] ?? null,
      value: null,
      vector,
      label: null,
      unit: def.unit,
      valueIed: null,
      valueFaceW: null,
      vectorIed: dual === "NOT_APPLICABLE" ? null : [...vector],
      vectorFaceW:
        dual === "IED_AND_FACE_W" && faceW !== null
          ? vector.map((element, i) =>
              element === null || labels[i] === "cheek" ? null : element / faceW,
            )
          : null,
      numerator: null,
      denominator: null,
      ratioOperandsByElement: options.ratioOperandsByElement ?? null,
      reliabilityIndex,
      reliabilityTier: reliabilityTierOf(state, reliabilityIndex),
      uncertainty: null,
      qualityFlags: this.flags(def, extraFlags),
      reasons:
        actualPath === "DERIVED"
          ? ["uncertainty_cross_covariance_unavailable"]
          : [],
    });
  }

  /**
   * 기하 scalar 생산 공통 경로: 입력 검사 → pose cutoff → 값 계산 →
   * validRange 검사 → 공급. compute가 null이면 퇴화 입력으로 invalid다.
   */
  geoScalar(
    id: string,
    landmarkIndices: readonly number[],
    compute: () => number | null,
    options: ValuedOptions = {},
  ): void {
    const def = this.def(id);
    const problem = this.landmarkProblem(landmarkIndices);
    if (problem) return this.missing(id, problem, options.extraFlags);
    if (this.poseCutoffExceeded(def)) {
      return this.missing(id, "pose", options.extraFlags);
    }
    const value = compute();
    if (value === null || !this.rangeValid(def, value)) {
      return this.missing(id, "invalid", options.extraFlags);
    }
    this.valuedScalar(id, value, "GEO", options);
  }

  /**
   * DERIVED 비율 생산: 입력 component가 모두 valued일 때만 값을 만들고
   * operand는 실제 원천 관측/span과 일치시킨다 (operand integrity).
   * 분모 비양수·범위 위반은 invalid 결측이다.
   */
  derivedRatio(
    id: string,
    inputIds: string[],
    operands: () => { numerator: number; denominator: number } | null,
    options: ValuedOptions = {},
  ): void {
    const def = this.def(id);
    for (const inputId of inputIds) {
      if (!this.isValued(inputId)) return this.propagateMissing(id, inputId);
    }
    const pair = operands();
    if (!pair || !(pair.denominator > 0) || !Number.isFinite(pair.numerator)) {
      return this.missing(id, "invalid", options.extraFlags);
    }
    const value = pair.numerator / pair.denominator;
    if (!this.rangeValid(def, value)) {
      return this.missing(id, "invalid", options.extraFlags);
    }
    const declaration = def.ratio!;
    this.valuedScalar(id, value, "DERIVED", {
      ...options,
      derivedFrom: inputIds,
      numerator: { ...declaration.numerator, value: pair.numerator },
      denominator: { ...declaration.denominator, value: pair.denominator },
    });
  }

  /**
   * mean component 생산 (§3.2: 양쪽 valued일 때만, 각도는 원형 평균).
   *
   * ratio/ratioByElement 선언이 유지된 mean(ear_mean, HAIR-03 mean,
   * EYE-06 mean)은 BLOCKED다: 산술평균 값과 실제 원천 operand의
   * value=분자/분모 항등식을 동시에 만족하는 operand 기록이 선언에
   * 없어, 역산한 분자는 label의 원천량이 아니다 (독립 감사 P1-1).
   * Registry 패치로 선언을 정리하기 전에는 값을 만들지 않는다.
   */
  mean(id: string): void {
    const def = this.def(id);
    if (def.ratio || def.ratioByElement) {
      this.missing(id, "input_absent");
      return;
    }
    const aggregation = def.aggregation!;
    const featureId = id.slice(0, id.indexOf("."));
    const sideIds = aggregation.sourceKeys.map((key) => `${featureId}.${key}`);
    for (const sideId of sideIds) {
      if (!this.isValued(sideId)) return this.propagateMissing(id, sideId);
    }
    const [a, b] = sideIds.map((sideId) => this.supplied.get(sideId)!);
    if (def.valueKind === "vector") {
      const vectorA = a!.vector!;
      const vectorB = b!.vector!;
      const vector = vectorA.map((element, i) => {
        const other = vectorB[i]!;
        if (element === null || other === null) return null;
        return aggregation.elementAggregation?.[i] === "abs_mean"
          ? (Math.abs(element) + Math.abs(other)) / 2
          : (element + other) / 2;
      });
      if (vector.every((element) => element === null)) {
        return this.missing(id, "invalid");
      }
      this.valuedVector(id, vector, "DERIVED", {
        derivedFrom: sideIds,
        extraFlags: sideFlags(a!, b!),
      });
      return;
    }
    // PERI-02.delta_e_mean: ΔLab 평균의 ΔE가 아니라 양쪽 ΔE76의 평균이다.
    const value =
      id === "PERI-02.delta_e_mean"
        ? (Math.hypot(...(a!.vector as number[])) +
            Math.hypot(...(b!.vector as number[]))) /
          2
        : aggregation.method === "circular_mean_of_sides"
          ? circularMeanDeg(a!.value!, b!.value!)
          : (a!.value! + b!.value!) / 2;
    if (!this.rangeValid(def, value)) return this.missing(id, "invalid");
    this.valuedScalar(id, value, "DERIVED", {
      derivedFrom: sideIds,
      extraFlags: sideFlags(a!, b!),
    });
  }

  // ── ROI 접근 (캐시) ──────────────────────────────────────────────────
  roi(key: string, center: QPoint | null, radius: number): RoiStats | null {
    const cached = this.roiCache.get(key);
    if (cached !== undefined) return cached;
    const stats = center ? roiStats(this.sampler, this.frame, center, radius) : null;
    this.roiCache.set(key, stats);
    return stats;
  }

  cheekRoi(side: -1 | 1): RoiStats | null {
    return this.roi(`cheek${side}`, cheekCenter(this.frame, this.cheekIndex(side)), 0.13);
  }

  underEyeRoi(side: -1 | 1): RoiStats | null {
    return this.roi(`under${side}`, { x: side * 0.5, y: 0.3 }, 0.1);
  }

  foreheadRoi(): RoiStats | null {
    return this.roi("forehead", { x: 0, y: -0.58 }, 0.14);
  }

  skinSampling(): SkinLocalSampling | null {
    if (this.skinSamplingCache === undefined) {
      this.skinSamplingCache = skinLocalSamples(
        this.sampler,
        this.frame,
        this.cheekIndex(-1),
        this.cheekIndex(1),
      );
    }
    return this.skinSamplingCache;
  }

  skinMetrics(): SkinLocalMetrics | null {
    if (this.skinMetricsCache === undefined) {
      const sampling = this.skinSampling();
      this.skinMetricsCache = sampling ? analyzeSkinSamples(sampling.samples) : null;
    }
    return this.skinMetricsCache;
  }

  hair(): HairBandSampling | null {
    if (this.hairCache === undefined) {
      this.hairCache = hairBandSampling(this.sampler, this.landmarks);
    }
    return this.hairCache;
  }

  /**
   * ROI 쌍의 occlusion 입력: 현행 min(roiFactor)와 동치로, factor가 가장
   * 낮은 ROI의 (outlier, clipped) 쌍을 그대로 쓴다. 서로 다른 ROI의
   * 최악값을 결합해 과잉 감쇠하지 않는다.
   */
  static occlusionOf(...stats: (RoiStats | null)[]): OcclusionInput {
    const valid = stats.filter((s): s is RoiStats => s !== null);
    if (!valid.length) return { outlierFrac: 0, clippedFrac: 0 };
    const worst = valid.reduce((acc, s) =>
      1 - 0.8 * s.outlierFrac - 0.6 * s.clippedFrac <
      1 - 0.8 * acc.outlierFrac - 0.6 * acc.clippedFrac
        ? s
        : acc,
    );
    return { outlierFrac: worst.outlierFrac, clippedFrac: worst.clippedFrac };
  }
}

// ── A군 생산자 ─────────────────────────────────────────────────────────
// 각 생산자는 registry 선언의 계산식을 그대로 실현한다. 선언 원문은
// ComponentDef.formulaDeclaration/roiDeclaration에 보존돼 있다.

function produceAll(p: Producer): void {
  const frame = p.frame;
  const d = (a: number, b: number) => landmarkDistance(frame, a, b);
  const q = (index: number) => frame.q(index);

  // PROP-02 눈 간격·눈 너비·홍채 proxy. ipd_proxy는 estimated 상한이며
  // 정규화 분모가 아니다.
  p.geoScalar("PROP-02.inner_canthal_width", [133, 362], () => d(133, 362));
  for (const side of [-1, 1] as const) {
    const eye = p.eyeSet(side);
    p.geoScalar(
      `PROP-02.eye_width_${side < 0 ? "imgL" : "imgR"}`,
      [eye.outer, eye.inner],
      () => d(eye.outer, eye.inner),
    );
  }
  p.mean("PROP-02.eye_width_mean");
  if (frame.landmarkCount < 478 || !q(468) || !q(473)) {
    p.missing("PROP-02.ipd_proxy", "input_absent", ["gaze_dependent", "proxy_only"]);
  } else {
    p.geoScalar("PROP-02.ipd_proxy", [468, 473], () => d(468, 473), {
      estimated: true,
      extraFlags: ["gaze_dependent", "proxy_only"],
    });
  }

  // PROP-06 세로 위치 (q 원점 기준). eye_center_y는 정의값 0이다.
  p.geoScalar("PROP-06.eye_center_y", [], () => 0);
  p.geoScalar("PROP-06.nose_tip_y", [1], () => q(1)!.y);
  p.geoScalar("PROP-06.mouth_center_y", [13, 14], () => (q(13)!.y + q(14)!.y) / 2);
  p.geoScalar("PROP-06.menton_y", [152], () => q(152)!.y);

  // PROP-07 반사 잔차 (internalOnly 품질 공변량, 대칭 점수 아님).
  const balancePairs: [number, number][] = [
    [33, 263],
    [133, 362],
    [234, 454],
    [172, 397],
    [129, 358],
  ];
  p.geoScalar(
    "PROP-07.reflection_residual",
    balancePairs.flat(),
    () => {
      const pairs = balancePairs.map(
        ([a, b]) => [q(a)!, q(b)!] as [{ x: number; y: number }, { x: number; y: number }],
      );
      const axis = median(pairs.map(([a, b]) => (a.x + b.x) / 2));
      const value = reflectionError(
        pairs.map(([a, b]) => [
          { x: a.x - axis, y: a.y },
          { x: b.x - axis, y: b.y },
        ]),
      );
      return Number.isFinite(value) ? value : null;
    },
  );

  // SHAPE-01 너비 프로파일. 잘린 쪽 원소는 null, 제외율>50%면 측정불가.
  {
    const id = "SHAPE-01.width_profile";
    const def = p.def(id);
    const pairs: [number, number][] = [
      [54, 284],
      [234, 454],
      [172, 397],
      [176, 400],
    ];
    const vector = pairs.map(([a, b]) => {
      if (p.landmarkProblem([a, b])) return null;
      const width = d(a, b);
      return width !== null && width > 0 ? width : null;
    });
    const missingCount = vector.filter((element) => element === null).length;
    // 판정 순서 §4.2: 입력/잘림(원소 결측) → pose cutoff.
    if (missingCount * 2 > vector.length) p.missing(id, "invalid");
    else if (p.poseCutoffExceeded(def)) p.missing(id, "pose");
    else p.valuedVector(id, vector, "GEO");
    const profile = p.obs(id);
    const elements =
      profile && (profile.state === "measured" || profile.state === "estimated")
        ? profile.vector!
        : null;
    const taper = (taperId: string, numeratorIndex: number) => {
      if (!elements) return p.propagateMissing(taperId, id);
      const cheek = elements[1]!;
      const other = elements[numeratorIndex]!;
      if (cheek === null || other === null) return p.missing(taperId, "input_absent");
      p.derivedRatio(taperId, [id], () => ({
        numerator: numeratorIndex === 2 ? cheek - other : other - cheek,
        denominator: cheek,
      }));
    };
    taper("SHAPE-02.taper_cheek_jaw", 2);
    taper("SHAPE-02.taper_forehead_cheek", 0);
  }

  // SHAPE-03 턱 각도 (0,180) 개구간 — 퇴화 시 끝값을 만들지 않는다.
  p.geoScalar("SHAPE-03.chin_angle", [172, 152, 397], () =>
    angleAtDeg(q(152)!, q(172)!, q(397)!),
  );

  // FORE-02 이마 너비 proxy (estimated 상한), FORE-05 광택 proxy.
  p.geoScalar("FORE-02.width", [54, 284], () => d(54, 284), {
    estimated: true,
    extraFlags: ["proxy_only"],
  });
  roiScalar(p, "FORE-05.gloss_proxy", "COL", () => {
    const forehead = p.foreheadRoi();
    if (!forehead) return null;
    return {
      value: forehead.p95L - forehead.medianLab[0],
      occlusion: Producer.occlusionOf(forehead),
    };
  });

  // EYE-01 눈 너비·개안 높이·EAR.
  for (const side of [-1, 1] as const) {
    const eye = p.eyeSet(side);
    const suffix = side < 0 ? "imgL" : "imgR";
    p.geoScalar(`EYE-01.width_${suffix}`, [eye.outer, eye.inner], () =>
      d(eye.outer, eye.inner),
    );
    p.geoScalar(
      `EYE-01.height_${suffix}`,
      [...eye.upper, ...eye.lower],
      () =>
        distance(
          midpoint(q(eye.upper[0])!, q(eye.upper[1])!),
          midpoint(q(eye.lower[0])!, q(eye.lower[1])!),
        ),
    );
  }
  p.mean("EYE-01.width_mean");
  p.mean("EYE-01.height_mean");
  p.derivedRatio(
    "EYE-01.ear_imgL",
    ["EYE-01.width_imgL", "EYE-01.height_imgL"],
    () => p.earOperands(-1),
  );
  p.derivedRatio(
    "EYE-01.ear_imgR",
    ["EYE-01.width_imgR", "EYE-01.height_imgR"],
    () => p.earOperands(1),
  );
  p.mean("EYE-01.ear_mean");

  // EYE-02 canthal tilt (거울 정규화: 외안각이 내안각보다 아래면 양수).
  for (const side of [-1, 1] as const) {
    const eye = p.eyeSet(side);
    p.geoScalar(
      `EYE-02.canthal_tilt_${side < 0 ? "imgL" : "imgR"}`,
      [eye.inner, eye.outer],
      () => mirrorNormalizedAngleDeg(q(eye.inner)!, q(eye.outer)!, side),
    );
  }
  p.mean("EYE-02.canthal_tilt_mean");

  // EYE-06 시선 오프셋. 분모는 EYE-01 너비/높이 관측값과 일치시킨다.
  for (const side of [-1, 1] as const) {
    const suffix = side < 0 ? "imgL" : "imgR";
    const id = `EYE-06.gaze_offset_${suffix}`;
    const irisIndex = p.eyeSet(side).iris;
    const widthId = `EYE-01.width_${suffix}`;
    const heightId = `EYE-01.height_${suffix}`;
    if (frame.landmarkCount < 478 || !q(irisIndex)) {
      p.missing(id, "input_absent", ["gaze_dependent"]);
      continue;
    }
    const eyeForFrame = p.eyeSet(side);
    const frameProblem = p.landmarkProblem([
      irisIndex,
      eyeForFrame.outer,
      eyeForFrame.inner,
    ]);
    if (frameProblem) {
      p.missing(id, frameProblem, ["gaze_dependent"]);
      continue;
    }
    if (!p.isValued(widthId)) {
      p.propagateMissing(id, widthId);
      continue;
    }
    if (!p.isValued(heightId)) {
      p.propagateMissing(id, heightId);
      continue;
    }
    const iris = q(irisIndex)!;
    const eye = p.eyeSet(side);
    const center = midpoint(q(eye.outer)!, q(eye.inner)!);
    const eyeWidth = p.valueOf(widthId)!;
    const eyeHeightValue = p.valueOf(heightId)!;
    const dxNumerator = iris.x - center.x;
    const dyNumerator = iris.y - center.y;
    const vector = [dxNumerator / eyeWidth, dyNumerator / eyeHeightValue];
    if (!vector.every(Number.isFinite)) {
      p.missing(id, "invalid", ["gaze_dependent"]);
      continue;
    }
    const declarations = p.def(id).ratioByElement!;
    p.valuedVector(id, vector, "DERIVED", {
      derivedFrom: [widthId, heightId],
      extraFlags: ["gaze_dependent"],
      ratioOperandsByElement: [
        {
          numerator: { ...declarations[0]!.numerator, value: dxNumerator },
          denominator: { ...declarations[0]!.denominator, value: eyeWidth },
        },
        {
          numerator: { ...declarations[1]!.numerator, value: dyNumerator },
          denominator: { ...declarations[1]!.denominator, value: eyeHeightValue },
        },
      ],
    });
  }
  p.mean("EYE-06.gaze_offset_mean");

  // PERI-01/02 눈밑 상대 명도·ΔLab (같은 쪽 볼 ROI가 기준).
  for (const side of [-1, 1] as const) {
    const suffix = side < 0 ? "imgL" : "imgR";
    roiScalar(p, `PERI-01.shadow_delta_l_${suffix}`, "COL", () => {
      const under = p.underEyeRoi(side);
      const cheek = p.cheekRoi(side);
      if (!under || !cheek) return null;
      return {
        value: cheek.medianLab[0] - under.medianLab[0],
        occlusion: Producer.occlusionOf(under, cheek),
      };
    }, {}, [p.cheekIndex(side), 1]);
    const deltaId = `PERI-02.delta_lab_${suffix}`;
    const under = p.underEyeRoi(side);
    const cheek = p.cheekRoi(side);
    if (!under || !cheek) {
      p.missing(deltaId, "roi");
    } else {
      const vector = under.medianLab.map((element, i) => element - cheek.medianLab[i]!);
      if (!vector.every(Number.isFinite)) p.missing(deltaId, "invalid");
      else {
        p.valuedVector(deltaId, vector, "COL", {
          occlusion: Producer.occlusionOf(under, cheek),
        });
      }
    }
    roiScalar(p, `PERI-04.texture_${suffix}`, "TEX", () => {
      const texture = eyeContourTexture(
        p.sampler,
        frame,
        side,
        p.conditions.meanFaceL,
      );
      if (!texture) return null;
      return {
        value: texture.value,
        occlusion: { outlierFrac: 0, clippedFrac: texture.clippedFrac },
      };
    });
  }
  p.mean("PERI-01.shadow_delta_l_mean");
  p.mean("PERI-02.delta_lab_mean");
  p.mean("PERI-02.delta_e_mean");
  p.mean("PERI-04.texture_mean");

  // NOSE-02 코 너비, LIP-01 입 너비, NOSE-03 비율 (operand는 두 관측값).
  p.geoScalar("NOSE-02.width", [129, 358], () => d(129, 358));
  p.geoScalar("LIP-01.width", [61, 291], () => d(61, 291));
  p.derivedRatio(
    "NOSE-03.mouth_nose_ratio",
    ["LIP-01.width", "NOSE-02.width"],
    () => ({
      numerator: p.valueOf("LIP-01.width")!,
      denominator: p.valueOf("NOSE-02.width")!,
    }),
    { estimated: p.smileLift !== null && p.smileLift > 0.05 },
  );

  // CHEEK-01 광대 너비 (SELF_REFERENCE) · 위치 · 얼굴 높이 비율.
  p.geoScalar("CHEEK-01.width", [234, 454], () => d(234, 454));
  p.geoScalar("CHEEK-01.y_position", [234, 454], () => (q(234)!.y + q(454)!.y) / 2);
  if (!p.isValued("CHEEK-01.width")) {
    p.propagateMissing("CHEEK-01.width_over_face_height", "CHEEK-01.width");
  } else {
    const problem = p.landmarkProblem([10, 152]);
    if (problem) p.missing("CHEEK-01.width_over_face_height", problem);
    else if (Math.abs(p.conditions.pitchDeg) > 20) {
      // P-B 선언이지만 입력 component는 P-W뿐이라 분모 span의 pitch
      // 민감도를 여기서 판정한다.
      p.missing("CHEEK-01.width_over_face_height", "pose");
    }
    else {
      p.derivedRatio("CHEEK-01.width_over_face_height", ["CHEEK-01.width"], () => ({
        numerator: p.valueOf("CHEEK-01.width")!,
        denominator: q(152)!.y - q(10)!.y,
      }));
    }
  }

  // JAW-01 턱 너비·비율 (CHEEK-02 입력이라 먼저 생산).
  p.geoScalar("JAW-01.jaw_width", [172, 397], () => d(172, 397));
  p.derivedRatio(
    "JAW-01.jaw_cheek_ratio",
    ["JAW-01.jaw_width", "CHEEK-01.width"],
    () => ({
      numerator: p.valueOf("JAW-01.jaw_width")!,
      denominator: p.valueOf("CHEEK-01.width")!,
    }),
  );
  p.derivedRatio(
    "CHEEK-02.cheek_jaw_step",
    ["CHEEK-01.width", "JAW-01.jaw_width"],
    () => ({
      numerator: p.valueOf("CHEEK-01.width")! - p.valueOf("JAW-01.jaw_width")!,
      denominator: p.valueOf("CHEEK-01.width")!,
    }),
  );

  // PROP-02 ipd 비율 (CHEEK-01.width 확정 후).
  p.derivedRatio(
    "PROP-02.ipd_proxy_over_face_w",
    ["PROP-02.ipd_proxy", "CHEEK-01.width"],
    () => ({
      numerator: p.valueOf("PROP-02.ipd_proxy")!,
      denominator: p.valueOf("CHEEK-01.width")!,
    }),
    { extraFlags: ["gaze_dependent", "proxy_only"] },
  );

  // CHEEK-04 하이라이트, CHEEK-05 미소 리프트.
  for (const side of [-1, 1] as const) {
    const suffix = side < 0 ? "imgL" : "imgR";
    roiScalar(p, `CHEEK-04.highlight_${suffix}`, "COL", () => {
      const cheek = p.cheekRoi(side);
      if (!cheek) return null;
      return {
        value: cheek.p95L - cheek.medianLab[0],
        occlusion: Producer.occlusionOf(cheek),
      };
    }, {}, [p.cheekIndex(side), 1]);
  }
  p.mean("CHEEK-04.highlight_mean");
  p.geoScalar("CHEEK-05.smile_lift", [13, 14, 61, 291], () => p.smileLift);

  // LIP-04 입꼬리 각도 (거울 정규화: 입꼬리가 입 중심보다 아래면 양수).
  const mouthCenter = () => midpoint(q(13)!, q(14)!);
  for (const side of [-1, 1] as const) {
    const corner = p.mouthCornerIndex(side);
    p.geoScalar(
      `LIP-04.corner_angle_${side < 0 ? "imgL" : "imgR"}`,
      [13, 14, corner],
      () => mirrorNormalizedAngleDeg(mouthCenter(), q(corner)!, side),
    );
  }
  p.mean("LIP-04.corner_angle_mean");

  // JAW-02 턱 각도 proxy (estimated 상한), JAW-05 윤곽, JAW-06 저작근 비율.
  for (const side of [-1, 1] as const) {
    const cheek = p.cheekIndex(side);
    const jaw = p.jawIndex(side);
    p.geoScalar(
      `JAW-02.angle_proxy_${side < 0 ? "imgL" : "imgR"}`,
      [cheek, jaw, 152],
      () => angleAtDeg(q(jaw)!, q(cheek)!, q(152)!),
      { estimated: true, extraFlags: ["proxy_only"] },
    );
  }
  p.mean("JAW-02.angle_proxy_mean");
  roiScalar(p, "JAW-05.contour_gradient", "TEX", () => {
    const contour = jawContourGradient(p.sampler, frame);
    if (!contour) return null;
    return {
      value: contour.value,
      occlusion: { outlierFrac: 0, clippedFrac: contour.clippedFrac },
    };
  });
  if (!p.isValued("CHEEK-01.width")) {
    p.propagateMissing("JAW-06.masseter_width_ratio", "CHEEK-01.width");
  } else {
    const problem = p.landmarkProblem([136, 365]);
    if (problem) p.missing("JAW-06.masseter_width_ratio", problem);
    else {
      p.derivedRatio("JAW-06.masseter_width_ratio", ["CHEEK-01.width"], () => ({
        numerator: d(136, 365)!,
        denominator: p.valueOf("CHEEK-01.width")!,
      }));
    }
  }

  produceSkin(p);
  produceHair(p);
}

function midpoint(a: QPoint, b: QPoint): QPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** COL/TEX/CV scalar 공통 경로: ROI 확보 실패 → 결측, 범위 위반 → 결측. */
function roiScalar(
  p: Producer,
  id: string,
  path: PathKind,
  compute: () => { value: number; occlusion: OcclusionInput } | null,
  options: ValuedOptions = {},
  landmarkIndices: readonly number[] = [],
): void {
  const def = p.def(id);
  // ROI 중심 landmark 부재/잘림은 ROI 확보 실패와 구분한다 (§4.2 순서).
  const problem = p.landmarkProblem(landmarkIndices);
  if (problem) return p.missing(id, problem, options.extraFlags);
  if (p.poseCutoffExceeded(def)) return p.missing(id, "pose", options.extraFlags);
  const result = compute();
  if (!result) return p.missing(id, "roi", options.extraFlags);
  if (!p.rangeValid(def, result.value)) {
    return p.missing(id, "invalid", options.extraFlags);
  }
  const extraFlags = [...(options.extraFlags ?? [])];
  if (result.occlusion.clippedFrac > 0 && !extraFlags.includes("clipped")) {
    extraFlags.push("clipped");
  }
  p.valuedScalar(id, result.value, path, {
    ...options,
    occlusion: result.occlusion,
    extraFlags,
  });
}

function produceSkin(p: Producer): void {
  const cheekL = p.cheekRoi(-1);
  const cheekR = p.cheekRoi(1);
  const forehead = p.foreheadRoi();

  // SKIN-01 Lab. undertone_direction은 파생 미선언 BLOCKED라 값을 만들지
  // 않고 명시 결측으로 공급한다 (SKIN-01 나머지 component는 정상 생산).
  if (!cheekL || !cheekR) {
    p.missing("SKIN-01.lab_cheek", "roi");
  } else {
    const vector = cheekL.medianLab.map(
      (element, i) => (element + cheekR.medianLab[i]!) / 2,
    );
    if (!vector.every(Number.isFinite)) p.missing("SKIN-01.lab_cheek", "invalid");
    else {
      p.valuedVector("SKIN-01.lab_cheek", vector, "COL", {
        occlusion: Producer.occlusionOf(cheekL, cheekR),
      });
    }
  }
  if (!forehead) {
    p.missing("SKIN-01.lab_forehead", "roi");
  } else if (!forehead.medianLab.every(Number.isFinite)) {
    p.missing("SKIN-01.lab_forehead", "invalid");
  } else {
    p.valuedVector("SKIN-01.lab_forehead", [...forehead.medianLab], "COL", {
      occlusion: Producer.occlusionOf(forehead),
    });
  }
  p.missing("SKIN-01.undertone_direction", "input_absent");

  // SKIN-02 균일도 (현행 uniformityRaw 식 그대로).
  roiScalar(p, "SKIN-02.uniformity", "COL", () => {
    if (!cheekL || !cheekR) return null;
    return {
      value: -(
        0.9 * ((cheekL.dispA + cheekR.dispA) / 2) +
        0.9 * ((cheekL.dispB + cheekR.dispB) / 2)
      ),
      occlusion: Producer.occlusionOf(cheekL, cheekR),
    };
  }, {}, [234, 454, 1]);

  // SKIN-03 붉은기: ROI median 상대값 + 국소 patch 면적/강도.
  roiScalar(p, "SKIN-03.redness", "COL", () => {
    if (!cheekL || !cheekR || !forehead) return null;
    return {
      value: (cheekL.medianLab[1] + cheekR.medianLab[1]) / 2 - forehead.medianLab[1],
      occlusion: Producer.occlusionOf(cheekL, cheekR, forehead),
    };
  }, {}, [234, 454, 1]);
  const metrics = p.skinMetrics();
  const sampling = p.skinSampling();
  const patchOcclusion: OcclusionInput = {
    outlierFrac: 0,
    clippedFrac: sampling?.clippedFrac ?? 1,
  };
  const countRatio = (id: string, ratio: number | undefined) => {
    if (!metrics || ratio === undefined) return p.missing(id, "roi");
    // analyzeSkinSamples는 개수를 노출하지 않지만 비율×표본수는 원래
    // 정수 개수를 정확히 복원한다 (반올림 오차 << 0.5). operand는 실제
    // 후보 개수/유효 표본수이며 값은 그 나눗셈으로 다시 계산한다.
    const numerator = Math.round(ratio * metrics.sampleCount);
    const denominator = metrics.sampleCount;
    const value = numerator / denominator;
    if (!p.rangeValid(p.def(id), value)) return p.missing(id, "invalid");
    const declaration = p.def(id).ratio!;
    p.valuedScalar(id, value, "COL", {
      occlusion: patchOcclusion,
      numerator: { ...declaration.numerator, value: numerator },
      denominator: { ...declaration.denominator, value: denominator },
    });
  };
  countRatio("SKIN-03.redness_area_ratio", metrics?.rednessAreaRatio);
  roiScalar(p, "SKIN-03.redness_intensity_p95", "COL", () => {
    if (!metrics) return null;
    return { value: metrics.rednessIntensityP95, occlusion: patchOcclusion };
  });
  countRatio("SKIN-04.blemish_area_ratio", metrics?.blemishAreaRatio);

  // SKIN-05 볼 텍스처 (현행 skinTextureRaw: 양 볼 평균).
  roiScalar(p, "SKIN-05.texture", "TEX", () => {
    const centerL = cheekCenter(p.frame, p.cheekIndex(-1));
    const centerR = cheekCenter(p.frame, p.cheekIndex(1));
    if (!centerL || !centerR || !cheekL || !cheekR) return null;
    const textureL = skinTexture(p.sampler, p.frame, centerL);
    const textureR = skinTexture(p.sampler, p.frame, centerR);
    if (!textureL || !textureR) return null;
    return {
      value: (textureL.value + textureR.value) / 2,
      occlusion: {
        outlierFrac: Math.max(cheekL.outlierFrac, cheekR.outlierFrac),
        clippedFrac: Math.max(
          textureL.clippedFrac,
          textureR.clippedFrac,
          cheekL.clippedFrac,
          cheekR.clippedFrac,
        ),
      },
    };
  });

  // SKIN-08 국소 변화 (현행 localVariationRaw: 음의 dispersion).
  roiScalar(p, "SKIN-08.local_variation", "COL", () => {
    const centerL = cheekCenter(p.frame, p.cheekIndex(-1));
    const centerR = cheekCenter(p.frame, p.cheekIndex(1));
    if (!centerL || !centerR) return null;
    if (!cheekL || !cheekR) return null;
    const variationL = localVariation(p.sampler, p.frame, centerL);
    const variationR = localVariation(p.sampler, p.frame, centerR);
    if (!variationL || !variationR) return null;
    return {
      value: -((variationL.dispersion + variationR.dispersion) / 2),
      occlusion: {
        outlierFrac: Math.max(variationL.outlierFrac, variationR.outlierFrac),
        clippedFrac: Math.max(variationL.clippedFrac, variationR.clippedFrac),
      },
    };
  });
}

function produceHair(p: Producer): void {
  const hair = p.hair();
  const sides = [
    ["HAIR-03.side_coverage_imgL", hair?.imgL],
    ["HAIR-03.side_coverage_imgR", hair?.imgR],
  ] as const;
  const combinedTotal = hair ? hair.imgL.total + hair.imgR.total : 0;
  for (const [id, side] of sides) {
    if (!hair || !side) {
      p.missing(id, "input_absent");
      continue;
    }
    // 선언: band 잘림 시 unreliable. 현행 합산 기준 total>40도 유지한다.
    if (side.clipped) {
      p.missing(id, "clipped", ["clipped"]);
      continue;
    }
    if (combinedTotal <= 40 || side.total === 0) {
      p.missing(id, "roi");
      continue;
    }
    const value = side.dark / side.total;
    if (!p.rangeValid(p.def(id), value)) {
      p.missing(id, "invalid");
      continue;
    }
    const declaration = p.def(id).ratio!;
    p.valuedScalar(id, value, "CV", {
      occlusion: { outlierFrac: 0, clippedFrac: 0 },
      numerator: { ...declaration.numerator, value: side.dark },
      denominator: { ...declaration.denominator, value: side.total },
    });
  }
  p.mean("HAIR-03.side_coverage_mean");
}

/**
 * A군 결정론적 측정 진입점. hard gate 실패·IED 정규화 실패 시에도
 * 101 feature/202 component/29 edge 전수 구조를 반환한다 (§1.2).
 * Graph edge는 PR-3 소유라 전부 명시 결측이다.
 */
export function measureFacialFeatures(input: MeasurementInput): MeasurementOutput {
  const { image, landmarks, conditions, gate, covarianceGroupId } = input;
  if (
    !Number.isInteger(image.width) ||
    !Number.isInteger(image.height) ||
    image.width <= 0 ||
    image.height <= 0 ||
    image.pixels.length !== image.width * image.height * 4
  ) {
    throw new TypeError("measurement image dimensions/pixels mismatch");
  }
  const finiteFields = [
    conditions.rollDeg,
    conditions.yawDeg,
    conditions.pitchDeg,
    conditions.faceWidthRatio,
    conditions.meanFaceL,
    conditions.overFrac,
    conditions.shadowDiff,
    conditions.blurRatio,
  ];
  if (!finiteFields.every(Number.isFinite)) {
    throw new Error("conditions snapshot has non-finite fields");
  }
  if (conditions.faceCount !== 1 && gate.captureAllowed) {
    // 얼굴 0/2 이상은 측정 전체 중단이다 (§1.1). gate가 허용인데
    // faceCount가 1이 아니면 snapshot 모순이라 사유를 위조하지 않는다.
    throw new Error("conditions.faceCount/gate inconsistent snapshot");
  }
  const { normalization, frame } = normalizeLandmarks(
    landmarks,
    image.width,
    image.height,
  );
  if (!gate.captureAllowed || !frame) {
    return assembleMeasurementOutput({
      conditions,
      gate,
      normalization,
      covarianceGroupId,
    });
  }
  const producer = new Producer(
    frame,
    createImageSampler(image),
    landmarks,
    conditions,
  );
  produceAll(producer);
  return assembleMeasurementOutput({
    conditions,
    gate,
    normalization,
    covarianceGroupId,
    componentObservations: producer.supplied,
  });
}
