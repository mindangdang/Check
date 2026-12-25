/* ================================================================
 * 촬영 품질 게이트 · 적응형 신뢰도 · 실시간 가이드 상태 (capture-1.0.0)
 *
 * 설계 원칙: 사용자가 알고리즘에 맞추는 것이 아니라 알고리즘이
 * 사용자의 자연스러운 촬영 조건에 적응한다.
 *
 * - Hard gate: 분석 자체가 불가능하거나 심각하게 불안정한 경우에만
 *   촬영을 차단한다 (captureAllowed = hardGatePassed).
 * - Soft gate: 허용 범위 안의 조건 차이는 차단이 아니라 연속적인
 *   measurementReliability와 feature별 reliability 감쇠로 처리한다.
 *   권장 영역(preferred)은 더 안정적인 측정을 위한 안내일 뿐
 *   반드시 충족해야 하는 조건이 아니다.
 * - 낮은 reliability는 외모 점수 감점 요소가 아니다. 점수 산출에서
 *   해당 feature의 가중치만 줄이고, 기준선 반영에서는 제외한다.
 *
 * 이 모듈은 순수 함수만 포함하며 클라이언트(실시간 가이드·최종
 * 추출), 서버(snapshot 기록), 테스트가 공유한다. 모든 임계값은
 * 반복 측정 검증 전 초기 configuration이며 docs/CAPTURE.md의
 * 검증 절차로 조정한다. 자세 각도는 랜드마크 기하 proxy로 실제
 * 3D 각도가 아니다.
 * ================================================================ */

export const CAPTURE_CONFIG_VERSION = "capture-1.1.0";

export const CAPTURE_CONFIG = {
  /** 권장 영역: 이 안에서는 reliability 감쇠가 없다 (안내용) */
  preferred: {
    rollDeg: 10,
    yawDeg: 10,
    pitchDeg: 10,
    faceWidthMin: 0.45,
    faceWidthMax: 0.7,
  },
  /** 촬영 허용 영역: 이 밖은 hard gate 차단 */
  allowed: {
    // roll은 similarity transform으로 보정되므로 기울어짐을 넓게 허용한다
    rollDeg: 35,
    yawDeg: 25,
    pitchDeg: 25,
    // 분모는 실제 분석 대상 이미지의 너비로 통일한다
    faceWidthMin: 0.28,
    faceWidthMax: 0.85,
  },
  /** 사진 가져오기 전용 허용 범위. 검출 가능하면 최대한 분석하고,
   * 중앙·비율·표정·조명·안경·앞머리·메이크업·필터·종횡비는 강제하지
   * 않는다. 자세 상한은 landmark 안정성으로 조정한다 (아래 gate). */
  photo: {
    rollDeg: 45,
    yawDeg: 35,
    pitchDeg: 30,
    faceWidthMin: 0.06,
    faceWidthMax: 1.02,
    minFaceWidthPx: 56,
    brightnessMinL: 10,
    brightnessMaxL: 97,
    overexposedFracMax: 0.65,
    blurMinRatio: 0.003,
    occlusionOutlierMax: 0.85,
    earMin: 0.03,
    mouthOpenMax: 1.2,
    /** 얼굴 oval 중 화면 밖 비율이 이 이상일 때만 잘림으로 차단 */
    clipRatioMax: 0.35,
  },
  hard: {
    /** 분석 이미지 기준 최소 얼굴 너비(px). 비율 조건과 별개로
     *  작은 원본 이미지에서 피부 ROI 해상도를 보장한다. */
    minFaceWidthPx: 120,
    /** 얼굴 영역 평균 명도(CIELAB L*) 극단값만 차단 */
    brightnessMinL: 16,
    brightnessMaxL: 95,
    /** 과노출 픽셀 비율 극단값만 차단 */
    overexposedFracMax: 0.45,
    /** 심각한 모션 블러만 차단 (gradient/명도 비율) */
    blurMinRatio: 0.006,
    /** 심각한 가림(ROI outlier 비율)만 차단 */
    occlusionOutlierMax: 0.75,
    /** 거의 감긴 눈만 차단 (자연스러운 표정·미소는 허용) */
    earMin: 0.07,
    /** 크게 벌린 입만 차단 */
    mouthOpenMax: 0.85,
    /** 얼굴 oval이 이미지 밖으로 이 비율 이상 나가면 잘림으로 차단 */
    clipMarginRatio: 0.02,
  },
  guide: {
    /** 자동 촬영: ready 상태가 이 시간 이상 안정적으로 유지될 때 */
    autoCaptureStableMs: 400,
    /** 순간 검출 실패 grace period: 이 시간 안의 실패는 ready 유지 */
    graceMs: 250,
    /** 가이드 상태가 끝내 ready가 되지 않아도 이 시간 뒤에는
     *  수동 촬영을 허용해 사용자가 갇히지 않게 한다 */
    manualFallbackMs: 8000,
  },
  baseline: {
    /** 기준선 통계에 들어가는 feature의 최소 reliability.
     *  점수 산출 하한(0.15)보다 엄격하다: 촬영·당일 점수는
     *  가능해도 신뢰도 낮은 feature는 기준선에서 제외한다. */
    featureReliabilityMin: 0.5,
  },
} as const;

/** 촬영 조건 측정값. 가이드 단계에서는 blur/occlusion/ear/mouth를
 * 측정하지 않으므로 중립값을 넣어 hard gate를 통과시키고, 실제
 * 촬영 프레임에서 최종 hard gate를 재검증한다. */
export interface CaptureConditions {
  faceCount: number;
  rollDeg: number;
  yawDeg: number;
  pitchDeg: number;
  /** 얼굴 너비 / 분석 이미지 너비 */
  faceWidthRatio: number;
  /** 분석 이미지 기준 얼굴 너비(px) */
  faceWidthPx: number;
  /** 주요 얼굴 영역이 화면 밖으로 잘렸는지 */
  clipped: boolean;
  meanFaceL: number;
  overFrac: number;
  shadowDiff: number;
  blurRatio: number;
  occlusion: number;
  earMean: number;
  mouthOpen: number;
  /** 피부 ROI를 측정할 수 있는지 (가이드 단계에서는 true 가정) */
  hasColorRoi: boolean;
  /** 입력 경로. 없으면 카메라 기준 (구 snapshot 하위호환) */
  inputSource?: "camera" | "photo";
  /** landmark 안정성 0..1 (사진 자세 상한 조정용). 없으면 중립 0.7 */
  landmarkStability?: number;
  /** 얼굴 oval 중 화면 밖 비율 0..1 (사진 잘림 판정용) */
  clipRatio?: number;
}

export type HardGateCode =
  | "invalid_measurement"
  | "no_face"
  | "multi_face"
  | "clipped"
  | "pose_extreme"
  | "face_too_small"
  | "face_too_large"
  | "face_resolution"
  | "too_dark"
  | "too_bright"
  | "blur_severe"
  | "occlusion_severe"
  | "eyes_closed"
  | "mouth_wide";

export interface HardGateReason {
  code: HardGateCode;
  message: string;
}

export interface CaptureGateResult {
  captureAllowed: boolean;
  hardReasons: HardGateReason[];
  /** 권장 영역 안인지 (안내용, 차단과 무관) */
  inPreferredZone: boolean;
  /** 0..1 연속 측정 신뢰도. 점수 감점이 아니라 가중·기준선 판단용 */
  measurementReliability: number;
}

function clamp01(v: number): number {
  // NaN은 0으로 fail-closed (비교 우회로 게이트를 통과하지 않게)
  if (!Number.isFinite(v)) return v === Infinity ? 1 : 0;
  return Math.max(0, Math.min(1, v));
}

/** smoothstep 감쇠: preferred 안에서는 1, maximum에서 floor.
 * u = clip((|x|-preferred)/(maximum-preferred), 0, 1)
 * decay = 1 - (1-floor) * u²(3-2u) */
export function smoothstepDecay(
  absValue: number,
  preferred: number,
  maximum: number,
  floor = 0,
): number {
  if (!Number.isFinite(absValue)) return floor;
  const span = Math.max(1e-9, maximum - preferred);
  const u = clamp01((Math.abs(absValue) - preferred) / span);
  return 1 - (1 - floor) * (u * u * (3 - 2 * u));
}

/** 구간형 감쇠: [prefLo, prefHi] 안에서는 1, [allowLo, allowHi]
 * 경계에서 floor. 얼굴 너비 비율처럼 양쪽으로 벗어나는 값용. */
export function rangeDecay(
  value: number,
  prefLo: number,
  prefHi: number,
  allowLo: number,
  allowHi: number,
  floor = 0,
): number {
  if (!Number.isFinite(value)) return floor;
  if (value >= prefLo && value <= prefHi) return 1;
  if (value < prefLo) {
    const u = clamp01((prefLo - value) / Math.max(1e-9, prefLo - allowLo));
    return 1 - (1 - floor) * (u * u * (3 - 2 * u));
  }
  const u = clamp01((value - prefHi) / Math.max(1e-9, allowHi - prefHi));
  return 1 - (1 - floor) * (u * u * (3 - 2 * u));
}

const P = CAPTURE_CONFIG.preferred;
const A = CAPTURE_CONFIG.allowed;
const H = CAPTURE_CONFIG.hard;

/** 자세 적합도 (soft): 권장 영역 1, 허용 경계에서도 0이 되지 않는다.
 * roll은 similarity transform으로 보정되므로 감쇠를 약하게 둔다. */
const PH = CAPTURE_CONFIG.photo;
const isPhoto = (c: CaptureConditions) => c.inputSource === "photo";

export function poseQualityOf(c: CaptureConditions): number {
  const lim = isPhoto(c) ? PH : A;
  const roll = smoothstepDecay(c.rollDeg, P.rollDeg, lim.rollDeg, 0.55);
  const yaw = smoothstepDecay(c.yawDeg, P.yawDeg, lim.yawDeg, 0.35);
  const pitch = smoothstepDecay(c.pitchDeg, P.pitchDeg, lim.pitchDeg, 0.35);
  return clamp01(0.2 * roll + 0.4 * yaw + 0.4 * pitch);
}

/** 촬영(크기·선명도) 적합도 (soft) */
export function captureQualityOf(c: CaptureConditions): number {
  const lim = isPhoto(c) ? PH : A;
  const width = rangeDecay(
    c.faceWidthRatio,
    P.faceWidthMin,
    P.faceWidthMax,
    lim.faceWidthMin,
    lim.faceWidthMax,
    0.45,
  );
  const resolution = clamp01(c.faceWidthPx / 320);
  const sharp = clamp01(c.blurRatio / 0.05);
  return clamp01(0.45 * width + 0.2 * Math.max(0.35, resolution) + 0.35 * sharp);
}

/** 조명 적합도 (soft): 그림자·과노출·밝기 편차를 연속 감쇠 */
export function lightingQualityOf(c: CaptureConditions): number {
  // 밝기 적합도는 절대 L* 중심(58)이 아니라 plateau로 평가한다.
  // 어두운 피부톤 자체가 조명 부적합으로 구조적으로 감쇠되지 않게
  // 하기 위함이며, 극단 노출은 hard gate가 따로 차단한다 (SCORE-03).
  const bright =
    c.meanFaceL >= 28 && c.meanFaceL <= 86
      ? 1
      : 1 -
        clamp01(
          (c.meanFaceL < 28 ? 28 - c.meanFaceL : c.meanFaceL - 86) / 30,
        );
  const shadow = 1 - clamp01(c.shadowDiff / 38);
  const exposure = 1 - clamp01(c.overFrac / 0.5);
  return clamp01(0.4 * bright + 0.35 * shadow + 0.25 * exposure);
}

/** measurementReliability = f(pose, resolution, lighting, blur, occlusion) */
export function measurementReliabilityOf(c: CaptureConditions): number {
  if (c.faceCount !== 1) return 0;
  const occlusionFactor = 1 - clamp01(c.occlusion / 0.9) * 0.6;
  return clamp01(
    0.3 * poseQualityOf(c) +
      0.3 * captureQualityOf(c) +
      0.25 * lightingQualityOf(c) +
      0.15 * occlusionFactor,
  );
}

export function inPreferredZone(c: CaptureConditions): boolean {
  return (
    c.faceCount === 1 &&
    Math.abs(c.rollDeg) <= P.rollDeg &&
    Math.abs(c.yawDeg) <= P.yawDeg &&
    Math.abs(c.pitchDeg) <= P.pitchDeg &&
    c.faceWidthRatio >= P.faceWidthMin &&
    c.faceWidthRatio <= P.faceWidthMax &&
    !c.clipped
  );
}

/** Hard gate 평가. 차단 사유는 분석 불가능·심각한 불안정만 포함한다.
 * 작은 고개 기울기, 자연스러운 표정, 위치 편차, 일반적인 실내
 * 조명 차이는 차단 사유가 아니다. */
export function evaluateCaptureGate(c: CaptureConditions): CaptureGateResult {
  const hardReasons: HardGateReason[] = [];
  // NaN/Infinity 조건은 모든 비교가 false가 돼 게이트를 통과하므로
  // 명시적으로 차단한다 (SCORE-12).
  const numericFields = [
    c.faceCount, c.rollDeg, c.yawDeg, c.pitchDeg, c.faceWidthRatio,
    c.faceWidthPx, c.meanFaceL, c.overFrac, c.shadowDiff, c.blurRatio,
    c.occlusion, c.earMean, c.mouthOpen,
  ];
  if (
    !numericFields.every((v) => Number.isFinite(v)) ||
    !Number.isInteger(c.faceCount) || c.faceCount < 0
  ) {
    hardReasons.push({
      code: "invalid_measurement",
      message: "측정값을 확인하지 못했어요. 다시 촬영해주세요.",
    });
    return {
      captureAllowed: false,
      hardReasons,
      inPreferredZone: false,
      measurementReliability: 0,
    };
  }
  if (c.faceCount === 0) {
    hardReasons.push({
      code: "no_face",
      message: "얼굴을 찾지 못했어요. 얼굴이 화면에 또렷하게 보이도록 다시 촬영해주세요.",
    });
  } else if (c.faceCount > 1) {
    hardReasons.push({
      code: "multi_face",
      message: `얼굴이 ${c.faceCount}개 검출됐어요. 한 명만 나오도록 다시 촬영해주세요.`,
    });
  } else if (isPhoto(c)) {
    // 사진: 검출 가능하면 최대한 분석한다. hard gate는 검출 실패·
    // 저해상도·심각 가림/잘림·극단 측면·심각 흐림/노출만이다.
    // 자세 상한(Roll ±45/Yaw ±35/Pitch ±30 초기 후보)은 landmark
    // 안정성이 낮을수록 좁혀 불안정한 검출을 걸러낸다.
    const stability =
      typeof c.landmarkStability === "number" &&
      Number.isFinite(c.landmarkStability)
        ? clamp01(c.landmarkStability)
        : 0.7;
    const poseScale = 0.75 + 0.25 * stability;
    if ((c.clipRatio ?? (c.clipped ? 1 : 0)) > PH.clipRatioMax) {
      hardReasons.push({
        code: "clipped",
        message: "얼굴이 많이 잘려 있어요. 얼굴 전체가 보이는 사진으로 다시 시도해주세요.",
      });
    }
    if (
      Math.abs(c.rollDeg) > PH.rollDeg * poseScale ||
      Math.abs(c.yawDeg) > PH.yawDeg * poseScale ||
      Math.abs(c.pitchDeg) > PH.pitchDeg * poseScale
    ) {
      hardReasons.push({
        code: "pose_extreme",
        message: "얼굴 각도가 너무 측면이에요. 정면에 가까운 사진으로 다시 시도해주세요.",
      });
    }
    if (c.faceWidthRatio < PH.faceWidthMin || c.faceWidthPx < PH.minFaceWidthPx) {
      hardReasons.push({
        code: "face_resolution",
        message: "얼굴이 너무 작거나 해상도가 낮아요. 얼굴이 더 크게 나온 사진으로 다시 시도해주세요.",
      });
    }
    if (c.meanFaceL < PH.brightnessMinL) {
      hardReasons.push({
        code: "too_dark",
        message: "사진이 너무 어두워요. 더 밝은 사진으로 다시 시도해주세요.",
      });
    }
    if (c.meanFaceL > PH.brightnessMaxL || c.overFrac > PH.overexposedFracMax) {
      hardReasons.push({
        code: "too_bright",
        message: "빛이 너무 강해 얼굴이 날아갔어요. 다른 사진으로 다시 시도해주세요.",
      });
    }
    if (c.blurRatio < PH.blurMinRatio) {
      hardReasons.push({
        code: "blur_severe",
        message: "사진이 심하게 흐릿해요. 더 선명한 사진으로 다시 시도해주세요.",
      });
    }
    if (c.occlusion > PH.occlusionOutlierMax) {
      hardReasons.push({
        code: "occlusion_severe",
        message: "얼굴이 심하게 가려져 있어요. 얼굴이 잘 보이는 사진으로 다시 시도해주세요.",
      });
    }
    if (c.earMean < PH.earMin) {
      hardReasons.push({
        code: "eyes_closed",
        message: "눈이 감긴 사진이에요. 눈을 뜬 사진으로 다시 시도해주세요.",
      });
    }
  } else {
    if (c.clipped) {
      hardReasons.push({
        code: "clipped",
        message: "얼굴 전체가 보이게 해주세요. 이마부터 턱까지 화면 안에 들어와야 해요.",
      });
    }
    if (
      Math.abs(c.rollDeg) > A.rollDeg ||
      Math.abs(c.yawDeg) > A.yawDeg ||
      Math.abs(c.pitchDeg) > A.pitchDeg
    ) {
      hardReasons.push({
        code: "pose_extreme",
        message: "고개 각도가 너무 기울어졌어요. 카메라를 대략 정면으로 바라봐주세요.",
      });
    }
    if (c.faceWidthRatio < A.faceWidthMin) {
      hardReasons.push({
        code: "face_too_small",
        message: `얼굴이 너무 작아요. 조금만 가까이 와주세요. (현재 화면 너비의 ${Math.round(c.faceWidthRatio * 100)}%)`,
      });
    }
    if (c.faceWidthRatio > A.faceWidthMax) {
      hardReasons.push({
        code: "face_too_large",
        message: `얼굴이 너무 커요. 조금만 멀어져 주세요. (현재 화면 너비의 ${Math.round(c.faceWidthRatio * 100)}%)`,
      });
    }
    if (c.faceWidthPx < H.minFaceWidthPx) {
      hardReasons.push({
        code: "face_resolution",
        message: "얼굴 해상도가 너무 낮아요. 더 큰 사진으로 다시 시도해주세요.",
      });
    }
    if (c.meanFaceL < H.brightnessMinL) {
      hardReasons.push({
        code: "too_dark",
        message: "너무 어두워요. 조금 더 밝은 곳에서 촬영해주세요.",
      });
    }
    if (c.meanFaceL > H.brightnessMaxL || c.overFrac > H.overexposedFracMax) {
      hardReasons.push({
        code: "too_bright",
        message: "빛이 너무 강해 얼굴이 날아갔어요. 직사광을 피해서 다시 촬영해주세요.",
      });
    }
    if (c.blurRatio < H.blurMinRatio) {
      hardReasons.push({
        code: "blur_severe",
        message: "사진이 심하게 흐릿해요. 흔들리지 않게 다시 촬영해주세요.",
      });
    }
    if (!c.hasColorRoi || c.occlusion > H.occlusionOutlierMax) {
      hardReasons.push({
        code: "occlusion_severe",
        message:
          "얼굴이 가려졌거나 피부 영역을 측정하기 어려워요. 머리카락·손·마스크를 치우고 다시 촬영해주세요.",
      });
    }
    if (c.earMean < H.earMin) {
      hardReasons.push({
        code: "eyes_closed",
        message: "눈이 감긴 것으로 측정됐어요. 눈을 뜨고 다시 촬영해주세요.",
      });
    }
    if (c.mouthOpen > H.mouthOpenMax) {
      hardReasons.push({
        code: "mouth_wide",
        message: "입을 크게 벌린 표정이에요. 자연스러운 표정으로 다시 촬영해주세요.",
      });
    }
  }
  return {
    captureAllowed: hardReasons.length === 0,
    hardReasons,
    inPreferredZone: inPreferredZone(c),
    measurementReliability: measurementReliabilityOf(c),
  };
}

/* ---------- Feature별 촬영 조건 민감도 ----------
 * 각 factor의 감쇠 곡선은 같아도 feature별 민감도(지수)가 다르다.
 * factor = Π decay_i ^ sensitivity_i
 * roll은 정규화 좌표계에서 보정되므로 잔여 민감도만 둔다.
 * yaw/pitch는 2D 보정으로 복원할 수 없어 민감 feature의
 * reliability를 낮추는 방식으로만 처리한다 (형태 생성·복원 없음).
 * lighting/shadow는 색상 feature의 기본 reliability(extract의
 * colorRel)에서 이미 반영되므로 여기서는 pose·scale·blur 중심이다. */
export interface CaptureSensitivity {
  roll: number;
  yaw: number;
  pitch: number;
  /** 얼굴이 작을 때(해상도·ROI 픽셀 부족) 민감도 */
  smallFace: number;
  /** 얼굴이 클 때(근거리 원근 왜곡) 민감도 */
  largeFace: number;
  blur: number;
}

const SENS = (
  roll: number,
  yaw: number,
  pitch: number,
  smallFace: number,
  largeFace: number,
  blur: number,
): CaptureSensitivity => ({ roll, yaw, pitch, smallFace, largeFace, blur });

export const FEATURE_CAPTURE_SENSITIVITY: Record<string, CaptureSensitivity> = {
  // 기하: yaw/pitch에 민감, roll은 보정 후 잔여만
  cheekWidthRatio: SENS(0.1, 0.9, 0.7, 0.25, 0.5, 0.1),
  lowerFaceWidth: SENS(0.1, 0.8, 0.9, 0.25, 0.5, 0.1),
  jawSharpness: SENS(0.1, 0.7, 0.6, 0.5, 0.3, 0.9),
  eyeOpenness: SENS(0.1, 0.45, 0.65, 0.35, 0.25, 0.3),
  symmetryError: SENS(0.2, 1.0, 0.35, 0.3, 0.45, 0.1),
  // 색상/텍스처: 자세보다 해상도·블러에 민감 (조명은 colorRel에서)
  redness: SENS(0.05, 0.35, 0.25, 0.4, 0.15, 0.15),
  // 국소 피부 지표: 해상도·블러에 민감 (patch 단위 잔차)
  rednessAreaRatio: SENS(0.05, 0.35, 0.25, 0.6, 0.15, 0.5),
  rednessIntensity: SENS(0.05, 0.35, 0.25, 0.6, 0.15, 0.5),
  blemishAreaRatio: SENS(0.05, 0.35, 0.25, 0.7, 0.15, 0.7),
  skinUniformity: SENS(0.05, 0.35, 0.25, 0.5, 0.15, 0.35),
  glossDeviation: SENS(0.05, 0.4, 0.3, 0.5, 0.2, 0.3),
  skinTexture: SENS(0.05, 0.3, 0.25, 0.9, 0.2, 0.9),
  underEyeDiff: SENS(0.05, 0.4, 0.55, 0.45, 0.2, 0.3),
  eyeContour: SENS(0.05, 0.5, 0.55, 0.55, 0.25, 0.8),
  // Visual 지표 (measured와 별도 키)
  facialBalance: SENS(0.2, 1.0, 0.35, 0.3, 0.45, 0.1),
  contour: SENS(0.1, 0.7, 0.6, 0.5, 0.3, 0.9),
  eyeVitality: SENS(0.1, 0.45, 0.65, 0.35, 0.25, 0.3),
  localVariation: SENS(0.05, 0.35, 0.25, 0.5, 0.15, 0.35),
  glossOptimal: SENS(0.05, 0.4, 0.3, 0.5, 0.2, 0.3),
};

/** feature별 촬영 조건 reliability factor (0..1).
 * 권장 영역 안에서는 1 — 정상 촬영의 reliability를 바꾸지 않는다. */
export function captureReliabilityFactor(
  featureKey: string,
  c: CaptureConditions,
): number {
  const s = FEATURE_CAPTURE_SENSITIVITY[featureKey];
  if (!s) return 1;
  // 사진은 허용 범위가 넓은 만큼 reliability 감쇠 곡선도 사진 기준으로
  // 늘리되, 극단 조건에서는 floor까지 떨어져 기준선에서 제외된다.
  const lim = isPhoto(c) ? PH : A;
  const decays: [number, number][] = [
    [smoothstepDecay(c.rollDeg, P.rollDeg, lim.rollDeg, 0.25), s.roll],
    [smoothstepDecay(c.yawDeg, P.yawDeg, lim.yawDeg, 0.3), s.yaw],
    [smoothstepDecay(c.pitchDeg, P.pitchDeg, lim.pitchDeg, 0.3), s.pitch],
    [
      c.faceWidthRatio < P.faceWidthMin
        ? rangeDecay(c.faceWidthRatio, P.faceWidthMin, P.faceWidthMax, lim.faceWidthMin, lim.faceWidthMax, 0.35)
        : 1,
      s.smallFace,
    ],
    [
      c.faceWidthRatio > P.faceWidthMax
        ? rangeDecay(c.faceWidthRatio, P.faceWidthMin, P.faceWidthMax, lim.faceWidthMin, lim.faceWidthMax, 0.25)
        : 1,
      s.largeFace,
    ],
    // 블러: 일반적인 선명도(0.03 이상)에서는 감쇠 없음, 아래에서 연속 감쇠
    [Math.max(0.15, clamp01(c.blurRatio / 0.03)), s.blur],
  ];
  let factor = 1;
  for (const [decay, sensitivity] of decays) {
    if (sensitivity > 0) factor *= Math.pow(Math.max(0.01, decay), sensitivity);
  }
  return clamp01(factor);
}

/* ---------- 실시간 가이드 상태 ---------- */
export type GuideState = "searching" | "ready" | "adjust";

export interface GuideFrame {
  state: GuideState;
  /** 가장 중요한 안내 하나만 표시한다 */
  message: string;
  captureAllowed: boolean;
  inPreferredZone: boolean;
}

/** 한 프레임의 조건 → 가이드 상태. 정상 분석 가능 상태에서는
 * 세부 각도·거리 조정 문구를 반복 표시하지 않는다. */
export function classifyGuideFrame(c: CaptureConditions | null): GuideFrame {
  if (!c || c.faceCount === 0) {
    return {
      state: "searching",
      message: "얼굴을 화면 안에 넣어주세요",
      captureAllowed: false,
      inPreferredZone: false,
    };
  }
  const gate = evaluateCaptureGate(c);
  if (gate.captureAllowed) {
    return {
      state: "ready",
      message: "좋아요! 지금 찍어도 돼요",
      captureAllowed: true,
      inPreferredZone: gate.inPreferredZone,
    };
  }
  // 우선순위: 가장 중요한 안내 하나만
  const priority: [HardGateCode, string][] = [
    ["invalid_measurement", "다시 촬영해주세요"],
    ["multi_face", "한 명만 화면에 나오게 해주세요"],
    ["clipped", "얼굴 전체가 보이게 해주세요"],
    ["face_too_small", "조금만 가까이 와주세요"],
    ["face_resolution", "조금만 가까이 와주세요"],
    ["face_too_large", "조금만 멀어져 주세요"],
    ["too_dark", "조금 더 밝은 곳에서 촬영해주세요"],
    ["too_bright", "빛이 너무 강해요. 직사광을 피해주세요"],
    ["pose_extreme", "카메라를 대략 정면으로 바라봐주세요"],
    ["occlusion_severe", "얼굴을 가린 것을 치워주세요"],
    ["blur_severe", "흔들리지 않게 잡아주세요"],
    ["eyes_closed", "눈을 떠주세요"],
    ["mouth_wide", "자연스러운 표정으로 촬영해주세요"],
    ["no_face", "얼굴을 화면 안에 넣어주세요"],
  ];
  const codes = new Set(gate.hardReasons.map((r) => r.code));
  const found = priority.find(([code]) => codes.has(code));
  return {
    state: "adjust",
    message: found?.[1] ?? "얼굴을 화면 안에 넣어주세요",
    captureAllowed: false,
    inPreferredZone: false,
  };
}

/** 가이드 상태 안정화: temporal smoothing + hysteresis + grace.
 * - Ready 진입은 즉시 (촬영 준비 지연 최소화)
 * - Ready 해제는 graceMs 이상 지속될 때만 (깜빡임 방지)
 * - 숫자 조건은 EMA로 부드럽게 해 경계에서 상태가 떨지 않게 한다
 * 시간은 호출자가 주입해 결정론적으로 테스트할 수 있다. */
export class GuideStabilizer {
  private smoothed: CaptureConditions | null = null;
  private current: GuideFrame = classifyGuideFrame(null);
  private notReadySince: number | null = null;
  private readySince: number | null = null;
  private readonly graceMs: number;
  private readonly emaAlpha: number;

  constructor(opts?: { graceMs?: number; emaAlpha?: number }) {
    this.graceMs = opts?.graceMs ?? CAPTURE_CONFIG.guide.graceMs;
    this.emaAlpha = opts?.emaAlpha ?? 0.5;
  }

  reset(): void {
    this.smoothed = null;
    this.current = classifyGuideFrame(null);
    this.notReadySince = null;
    this.readySince = null;
  }

  push(raw: CaptureConditions | null, nowMs: number): GuideFrame {
    // NaN 프레임이 EMA 상태를 오염시켜 이후 프레임을 계속 막지 않게 한다
    if (
      raw &&
      ![raw.rollDeg, raw.yawDeg, raw.pitchDeg, raw.faceWidthRatio,
        raw.faceWidthPx, raw.meanFaceL, raw.overFrac, raw.shadowDiff,
        raw.blurRatio, raw.occlusion, raw.earMean, raw.mouthOpen,
        raw.faceCount].every((v) => Number.isFinite(v))
    ) {
      this.smoothed = null;
      this.current = classifyGuideFrame(null);
      this.notReadySince = null;
      this.readySince = null;
      return this.current;
    }
    // 얼굴 수 변화는 즉시 반영하고, 숫자 조건만 EMA로 완화한다
    if (!raw || raw.faceCount !== 1) {
      this.smoothed = raw;
    } else if (!this.smoothed || this.smoothed.faceCount !== 1) {
      this.smoothed = raw;
    } else {
      const a = this.emaAlpha;
      const prev = this.smoothed;
      const mix = (x: number, y: number) => x + a * (y - x);
      this.smoothed = {
        ...raw,
        rollDeg: mix(prev.rollDeg, raw.rollDeg),
        yawDeg: mix(prev.yawDeg, raw.yawDeg),
        pitchDeg: mix(prev.pitchDeg, raw.pitchDeg),
        faceWidthRatio: mix(prev.faceWidthRatio, raw.faceWidthRatio),
        faceWidthPx: mix(prev.faceWidthPx, raw.faceWidthPx),
        meanFaceL: mix(prev.meanFaceL, raw.meanFaceL),
        overFrac: mix(prev.overFrac, raw.overFrac),
        shadowDiff: mix(prev.shadowDiff, raw.shadowDiff),
        blurRatio: mix(prev.blurRatio, raw.blurRatio),
        occlusion: mix(prev.occlusion, raw.occlusion),
        earMean: mix(prev.earMean, raw.earMean),
        mouthOpen: mix(prev.mouthOpen, raw.mouthOpen),
      };
    }
    const frame = classifyGuideFrame(this.smoothed);
    if (frame.state === "ready") {
      this.notReadySince = null;
      if (this.current.state !== "ready") this.readySince = nowMs;
      this.current = frame;
      return this.current;
    }
    // ready가 아닌 프레임: 직전 ready였으면 grace 동안 유지
    if (this.current.state === "ready") {
      if (this.notReadySince == null) this.notReadySince = nowMs;
      if (nowMs - this.notReadySince < this.graceMs) {
        return this.current;
      }
    }
    this.notReadySince = null;
    this.readySince = null;
    this.current = frame;
    return this.current;
  }

  /** ready 상태가 stableMs 이상 연속 유지됐는지 (자동 촬영 조건) */
  autoCaptureDue(nowMs: number, stableMs = CAPTURE_CONFIG.guide.autoCaptureStableMs): boolean {
    return (
      this.current.state === "ready" &&
      this.readySince != null &&
      nowMs - this.readySince >= stableMs
    );
  }

  get state(): GuideFrame {
    return this.current;
  }
}

/* ---------- 기준선 반영 분리 ----------
 * 촬영 가능 / 당일 점수 산출 가능 / 기준선 반영 가능은 별개다.
 * feature 단위로 reliability 하한을 적용해 저신뢰 feature만
 * 기준선 통계에서 제외한다. */
export function baselineEligibleFeatures(
  measured: Record<string, { value: number | null; reliability: number; valid: boolean }>,
  featureKeys: readonly string[],
): { eligible: string[]; excluded: string[] } {
  const eligible: string[] = [];
  const excluded: string[] = [];
  for (const key of featureKeys) {
    const m = measured[key];
    if (
      m?.valid &&
      typeof m.value === "number" &&
      Number.isFinite(m.value) &&
      Number.isFinite(m.reliability) &&
      m.reliability >= CAPTURE_CONFIG.baseline.featureReliabilityMin
    ) {
      eligible.push(key);
    } else {
      excluded.push(key);
    }
  }
  return { eligible, excluded };
}
