/* ================================================================
 * 특징 추출 (MediaPipe Face Mesh 478점 랜드마크 기반) — neujoh-4.0.0
 *
 * Face Landmarker(blendshape) 전환은 보류: 모바일 Safari/Chrome 실측과
 * blendshape 이득을 이 환경에서 검증할 수 없어, 검증 안 된 모델 교체로
 * 동작 중인 경로를 깨지 않는다 (docs/SCORING-V2.md 비교표). 표정은
 * 점수에 반영하지 않으며, 입 벌림·미소 proxy는 눈 주변 feature의
 * 측정 reliability 보정에만 쓴다.
 *
 * 피부 표현: 전역 톤 균일도와 별도로, 이마·양 볼·코 주변·턱 영역을
 * patch로 나눠 국소 붉은기·잡티 잔차를 측정한다 (shared/skin.ts).
 * 전역 평균·MAD만으로는 국소 이상이 희석되는 문제를 해결하기 위함이다.
 *
 * 양안 중심 similarity transform 정규화 좌표계(양안 거리=1, 눈높이 수평)
 * 에서 기하 feature를, CIELAB ROI에서 색상 feature를 측정한다.
 * 각 feature는 MeasuredFeature{value, reliability, valid, reasons}로
 * 반환되며, reliability는 pose·노출·그림자·표정 간섭·ROI 오염으로
 * feature별로 계산한다. MediaPipe는 landmark confidence를 제공하지
 * 않으므로 임의로 생성하지 않는다.
 *
 * 촬영 게이트(capture-1.0.0): hard gate(분석 불가능·심각한 불안정)만
 * 차단하고, 허용 범위(자세 ±20°, 얼굴 너비 35~80%) 안의 조건 차이는
 * feature별 reliability 감쇠로 처리한다 (shared/capture.ts). roll은
 * similarity transform으로 보정하고, yaw/pitch는 복원하지 않고
 * 민감 feature의 reliability만 낮춘다.
 *
 * 한계: 2D similarity transform은 원근 왜곡·3D 자세를 제거하지 못한다.
 * yaw/pitch는 랜드마크 기하 proxy이며 실제 각도가 아니다. 얼굴 너비는
 * 붓기의 확정 측정이 아닌 윤곽 변화 proxy다. RGB 사진으로 유분량·
 * 생리적 피로를 측정할 수 있다고 가정하지 않는다.
 * ================================================================ */

import {
  CONFIG,
  VISUAL_RANGES,
  clamp,
  isNum,
  isValidFeatureValue,
  median,
  reflectionError,
  type MeasuredFeature,
  type VisualKey,
} from "./scoring";
import {
  analyzeSkinSamples,
  type SkinLocalMetrics,
  type SkinSample,
} from "../../../server/src/shared/skin";
import {
  CAPTURE_CONFIG,
  captureQualityOf,
  captureReliabilityFactor,
  evaluateCaptureGate,
  lightingQualityOf,
  poseQualityOf,
  type CaptureConditions,
  type CaptureGateResult,
} from "../../../server/src/shared/capture";

export type { CaptureConditions, CaptureGateResult };

export interface Landmark {
  x: number;
  y: number;
  z?: number;
}

import { measureSpans, type FaceSpans } from "../../../server/src/shared/faceGeometry";

export interface Extraction {
  faceSpans?: FaceSpans;
  faceCount: number;
  box?: { x0: number; x1: number; y0: number; y1: number };
  imgW?: number;
  imgH?: number;
  pose?: { roll: number; yaw: number; pitch: number };
  faceWidthRatio?: number;
  shadowDiff?: number;
  visual: Partial<Record<VisualKey, MeasuredFeature>>;
  measured: Record<string, MeasuredFeature>;
  quality: {
    capture: number;
    pose: number;
    lighting: number;
    retakeReasons: string[];
  };
  /** 촬영 조건 측정값 (snapshot·검증 분석용, 사진 아님) */
  conditions: CaptureConditions;
  /** 국소 피부 표현 지표 (영역별 붉은기·잡티 비율). 측정 불가 시 null */
  skinMetrics: SkinLocalMetrics | null;
  gate: CaptureGateResult;
}

const LM = {
  oval: [
    10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377,
    152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
  ],
  jaw: [172, 136, 150, 149, 176, 148, 152, 377, 400, 378, 379, 365, 397],
  rightEye: [33, 160, 158, 133, 153, 144],
  leftEye: [362, 385, 387, 263, 373, 380],
  rightIris: 468,
  leftIris: 473,
  noseTip: 1,
  forehead: 10,
  chin: 152,
  cheekR: 234,
  cheekL: 454,
  jawR: 172,
  jawL: 397,
  mouthR: 61,
  mouthL: 291,
  lipUpper: 13,
  lipLower: 14,
  balancePairs: [
    [33, 263],
    [133, 362],
    [234, 454],
    [172, 397],
    [129, 358],
  ] as [number, number][],
};

interface Lab {
  L: number;
  a: number;
  b: number;
}

/** sRGB(0..255) → linear sRGB → XYZ(D65) → CIELAB. linearization 포함. */
export function srgbToLab(r: number, g: number, b: number): Lab {
  const lin = (c: number) => {
    const s = clamp(c, 0, 255) / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const R = lin(r);
  const G = lin(g);
  const B = lin(b);
  const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X);
  const fy = f(Y);
  const fz = f(Z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

interface RoiStats {
  medianL: number;
  medianA: number;
  medianB: number;
  /** robust dispersion: 1.4826*MAD */
  dispL: number;
  dispA: number;
  dispB: number;
  p95L: number;
  outlierFrac: number;
  clippedFrac: number; // 과노출(L*>93)·깊은 그림자(L*<8) 제외 비율
  count: number;
}

function mf(
  value: number,
  reliability: number,
  key?: string,
  extraReasons: string[] = [],
  visualKey?: VisualKey,
): MeasuredFeature {
  const reasons = [...extraReasons];
  let valid = isNum(value);
  if (!valid) reasons.push("측정값 없음");
  if (valid && key && !isValidFeatureValue(key, value)) {
    valid = false;
    reasons.push("유효 범위 밖 값");
  }
  // visual 지표도 서버와 같은 범위로 검증한다 (SCORE-09 parity:
  // 범위 밖 client 산출값이 저장 단계에서 거부되는 불일치 방지)
  if (valid && visualKey) {
    const range = VISUAL_RANGES[visualKey];
    if (value < range[0] || value > range[1]) {
      valid = false;
      reasons.push("유효 범위 밖 값");
    }
  }
  return {
    value: valid ? value : null,
    reliability: clamp(reliability, 0, 1),
    valid,
    reasons,
  };
}


/** 랜드마크 기하 proxy 자세 추정. 양안(홍채) 중심 similarity
 * transform 좌표계에서 roll/yaw/pitch를 추정한다. 실제 3D 각도가
 * 아니며, 최종 추출과 실시간 가이드가 같은 공식을 공유한다. */
export function poseFromLandmarks(
  lm: Landmark[],
  w: number,
  h: number,
): {
  rollDeg: number;
  yawDeg: number;
  pitchDeg: number;
  box: { x0: number; x1: number; y0: number; y1: number };
  faceWidthRatio: number;
  clipped: boolean;
  earMean: number;
  mouthOpen: number;
  /** 얼굴 oval 중 화면 밖 비율 */
  clipRatio: number;
  /** landmark 안정성 0..1: oval 완결성·좌우 대칭·눈/입 비율 타당성 proxy */
  landmarkStability: number;
} {
  const px = (idx: number) => {
    const pt = lm[idx];
    return { x: (pt?.x ?? 0) * w, y: (pt?.y ?? 0) * h };
  };
  const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);
  let eyeR =
    { x: (px(33).x + px(133).x) / 2, y: (px(33).y + px(133).y) / 2 };
  let eyeL =
    { x: (px(362).x + px(263).x) / 2, y: (px(362).y + px(263).y) / 2 };
  if (eyeR.x > eyeL.x) [eyeR, eyeL] = [eyeL, eyeR];
  const M = { x: (eyeR.x + eyeL.x) / 2, y: (eyeR.y + eyeL.y) / 2 };
  const interEye = Math.max(1, dist(eyeR, eyeL));
  const rollRad = Math.atan2(eyeL.y - eyeR.y, eyeL.x - eyeR.x);
  const cosR = Math.cos(-rollRad);
  const sinR = Math.sin(-rollRad);
  const norm = (pt: { x: number; y: number }) => {
    const dx = pt.x - M.x;
    const dy = pt.y - M.y;
    return {
      x: (dx * cosR - dy * sinR) / interEye,
      y: (dx * sinR + dy * cosR) / interEye,
    };
  };
  const normIdx = (idx: number) => norm(px(idx));
  const xs = LM.oval.map((i) => px(i).x);
  const ys = LM.oval.map((i) => px(i).y);
  const box = {
    x0: Math.min(...xs),
    x1: Math.max(...xs),
    y0: Math.min(...ys),
    y1: Math.max(...ys),
  };
  const margin = CAPTURE_CONFIG.hard.clipMarginRatio;
  const clipped =
    box.x0 < -margin * w ||
    box.x1 > (1 + margin) * w ||
    box.y0 < -margin * h ||
    box.y1 > (1 + margin) * h;
  const noseN = normIdx(LM.noseTip);
  const chinN = normIdx(LM.chin);
  const cheekMidX = (normIdx(LM.cheekR).x + normIdx(LM.cheekL).x) / 2;
  const yawDeg = (Math.atan2(noseN.x - cheekMidX, 0.71) * 180) / Math.PI;
  const pitchRatio = chinN.y > 0.3 ? noseN.y / chinN.y : 0.41;
  const pitchDeg = clamp((0.41 - pitchRatio) * 160, -45, 45);
  const ear = (idxs: number[]): number => {
    const pts = idxs.map(normIdx);
    const g = (i: number) => pts[i] ?? { x: 0, y: 0 };
    return (
      (dist(g(1), g(5)) + dist(g(2), g(4))) /
      (2 * Math.max(0.01, dist(g(0), g(3))))
    );
  };
  const earMean = (ear(LM.rightEye) + ear(LM.leftEye)) / 2;
  const mouthOpen =
    dist(normIdx(LM.lipUpper), normIdx(LM.lipLower)) /
    Math.max(0.01, dist(normIdx(LM.mouthR), normIdx(LM.mouthL)));
  const ovalOutside = LM.oval.filter((i) => {
    const pt = px(i);
    return pt.x < 0 || pt.x > w || pt.y < 0 || pt.y > h;
  }).length;
  const clipRatio = ovalOutside / LM.oval.length;
  // 안정성 proxy: 검출이 불안정하면 oval이 화면 밖으로 튀거나
  // 좌우 쌍이 크게 비대칭이거나 눈/입 비율이 비정상 범위가 된다.
  const pairErr =
    LM.balancePairs.reduce((sum, [a, b]) => {
      const pa = normIdx(a);
      const pb = normIdx(b);
      return sum + Math.abs(pa.x + pb.x) + Math.abs(pa.y - pb.y);
    }, 0) / LM.balancePairs.length;
  const landmarkStability = clamp(
    0.45 * (1 - clipRatio) +
      0.35 * (1 - clamp(pairErr / 0.35, 0, 1)) +
      0.2 * (earMean > 0.05 && earMean < 0.6 && mouthOpen < 1.1 ? 1 : 0.3),
    0,
    1,
  );
  return {
    rollDeg: (rollRad * 180) / Math.PI,
    yawDeg,
    pitchDeg,
    box,
    // 분모는 실제 분석 대상 이미지 너비로 통일
    faceWidthRatio: (box.x1 - box.x0) / w,
    clipped,
    earMean,
    mouthOpen,
    clipRatio,
    landmarkStability,
  };
}

/** 실시간 가이드용 저비용 프레임 조건. 얼굴 검출·위치·대략 자세·
 * 노출만 평가한다. blur/occlusion/그림자는 측정하지 않고 중립값을
 * 넣어 가이드에서 차단하지 않으며, 실제 촬영 프레임에서 최종
 * hard gate를 재검증한다. analysisWidthPx는 최종 분석 이미지
 * 너비(다운스케일 후) 추정치로 최소 해상도 판정에 쓴다. */
export function lightFrameConditions(
  canvas: HTMLCanvasElement,
  landmarksList: Landmark[][],
  analysisWidthPx?: number,
): CaptureConditions {
  const w = canvas.width;
  const h = canvas.height;
  const neutral: CaptureConditions = {
    faceCount: landmarksList?.length ?? 0,
    rollDeg: 0,
    yawDeg: 0,
    pitchDeg: 0,
    faceWidthRatio: 0,
    faceWidthPx: 0,
    clipped: false,
    meanFaceL: 58,
    overFrac: 0,
    shadowDiff: 0,
    blurRatio: 0.03,
    occlusion: 0.2,
    earMean: 0.3,
    mouthOpen: 0.1,
    hasColorRoi: true,
  };
  if (!landmarksList || landmarksList.length !== 1) return neutral;
  const lm = landmarksList[0] ?? [];
  const pose = poseFromLandmarks(lm, w, h);
  // 노출: 얼굴 box 안 격자 샘플의 평균 L*·과노출 비율 (저해상도 캔버스)
  let meanFaceL = 58;
  let overFrac = 0;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx) {
    try {
      const x0 = clamp(Math.floor(pose.box.x0), 0, w - 1);
      const x1 = clamp(Math.ceil(pose.box.x1), x0 + 1, w);
      const y0 = clamp(Math.floor(pose.box.y0), 0, h - 1);
      const y1 = clamp(Math.ceil(pose.box.y1), y0 + 1, h);
      const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      const step = Math.max(1, Math.floor(Math.sqrt(data.length / 4 / 600)));
      let sum = 0;
      let over = 0;
      let n = 0;
      for (let i = 0; i < data.length; i += 4 * step) {
        const L = srgbToLab(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0).L;
        sum += L;
        if (L > 93) over++;
        n++;
      }
      if (n > 0) {
        meanFaceL = sum / n;
        overFrac = over / n;
      }
    } catch {
      /* 노출 측정 실패 시 중립값 유지 (가이드 차단 방지) */
    }
  }
  return {
    ...neutral,
    faceCount: 1,
    rollDeg: pose.rollDeg,
    yawDeg: pose.yawDeg,
    pitchDeg: pose.pitchDeg,
    faceWidthRatio: pose.faceWidthRatio,
    faceWidthPx: pose.faceWidthRatio * (analysisWidthPx ?? w),
    clipped: pose.clipped,
    meanFaceL,
    overFrac,
    earMean: pose.earMean,
    mouthOpen: pose.mouthOpen,
  };
}

export interface ExtractOptions {
  /** 사진 가져오기면 완화 게이트, 카메라면 촬영 게이트 */
  inputSource?: "camera" | "photo";
  /** 확대 재검출 전 원본 기준 얼굴 너비(px). 기준선 엄격성 유지용 */
  originalFaceWidthPx?: number;
}

export function extractFeatures(
  canvas: HTMLCanvasElement,
  landmarksList: Landmark[][],
  opts?: ExtractOptions,
): Extraction {
  const w = canvas.width;
  const h = canvas.height;
  const empty = (reasons: string[], faceCount: number): Extraction => {
    const conditions: CaptureConditions = {
      inputSource: opts?.inputSource ?? "camera",
      faceCount,
      rollDeg: 0,
      yawDeg: 0,
      pitchDeg: 0,
      faceWidthRatio: 0,
      faceWidthPx: 0,
      clipped: false,
      meanFaceL: 0,
      overFrac: 0,
      shadowDiff: 0,
      blurRatio: 0,
      occlusion: 1,
      earMean: 0,
      mouthOpen: 0,
      hasColorRoi: false,
    };
    return {
      faceCount,
      visual: {},
      measured: {},
      quality: { capture: 0.2, pose: 0, lighting: 0.3, retakeReasons: reasons },
      conditions,
      skinMetrics: null,
      gate: evaluateCaptureGate(conditions),
    };
  };
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return empty(["사진을 읽지 못했어요. 다른 사진으로 다시 시도해주세요."], 0);
  if (!landmarksList || landmarksList.length === 0) {
    return empty(
      ["얼굴을 찾지 못했어요. 얼굴이 화면에 또렷하게 보이도록 다시 촬영해주세요."],
      0,
    );
  }
  if (landmarksList.length > 1) {
    return empty(
      [`얼굴이 ${landmarksList.length}개 검출됐어요. 한 명만 나오도록 다시 촬영해주세요.`],
      landmarksList.length,
    );
  }
  const img = ctx.getImageData(0, 0, w, h).data;
  const lum = new Float32Array(w * h);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = srgbToLab(img[p] ?? 0, img[p + 1] ?? 0, img[p + 2] ?? 0).L;
  }
  const gradAt = (x: number, y: number): number => {
    const cx = clamp(Math.round(x), 1, w - 2);
    const cy = clamp(Math.round(y), 1, h - 2);
    const gx = (lum[cy * w + cx + 1] ?? 0) - (lum[cy * w + cx - 1] ?? 0);
    const gy = (lum[(cy + 1) * w + cx] ?? 0) - (lum[(cy - 1) * w + cx] ?? 0);
    return Math.sqrt(gx * gx + gy * gy);
  };
  const labAt = (x: number, y: number): Lab => {
    const cx = clamp(Math.round(x), 0, w - 1);
    const cy = clamp(Math.round(y), 0, h - 1);
    const p = (cy * w + cx) * 4;
    return srgbToLab(img[p] ?? 0, img[p + 1] ?? 0, img[p + 2] ?? 0);
  };

  const lm = landmarksList[0] ?? [];
  const px = (idx: number) => {
    const p = lm[idx];
    return { x: (p?.x ?? 0) * w, y: (p?.y ?? 0) * h };
  };
  const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);

  // 양안 중심 similarity transform (이동·회전·스케일). 좌우 반전 입력에서도
  // 눈 순서가 정렬되므로 대칭 feature는 반전 불변이다.
  let eyeR =
    { x: (px(33).x + px(133).x) / 2, y: (px(33).y + px(133).y) / 2 };
  let eyeL =
    { x: (px(362).x + px(263).x) / 2, y: (px(362).y + px(263).y) / 2 };
  if (eyeR.x > eyeL.x) [eyeR, eyeL] = [eyeL, eyeR];
  const M = { x: (eyeR.x + eyeL.x) / 2, y: (eyeR.y + eyeL.y) / 2 };
  const interEye = Math.max(1, dist(eyeR, eyeL));
  const rollRad = Math.atan2(eyeL.y - eyeR.y, eyeL.x - eyeR.x);
  const cosR = Math.cos(-rollRad);
  const sinR = Math.sin(-rollRad);
  const norm = (pt: { x: number; y: number }) => {
    const dx = pt.x - M.x;
    const dy = pt.y - M.y;
    return {
      x: (dx * cosR - dy * sinR) / interEye,
      y: (dx * sinR + dy * cosR) / interEye,
    };
  };
  const unnorm = (q: { x: number; y: number }) => {
    const x = q.x * interEye;
    const y = q.y * interEye;
    return { x: M.x + x * cosR + y * sinR, y: M.y - x * sinR + y * cosR };
  };
  const normIdx = (idx: number) => norm(px(idx));
  const ndist = (a: number, b: number) => dist(normIdx(a), normIdx(b));

  // 자세 proxy (실제 3D 각도 아님). 실시간 가이드와 동일 공식 공유.
  const poseEst = poseFromLandmarks(lm, w, h);
  const box = poseEst.box;
  const faceWidthRatio = poseEst.faceWidthRatio;
  const rollDeg = poseEst.rollDeg;
  const yawDeg = poseEst.yawDeg;
  const pitchDeg = poseEst.pitchDeg;
  const noseN = normIdx(LM.noseTip);

  // EAR in normalized coords (scale/roll invariant)
  const ear = (idxs: number[]): number => {
    const p = idxs.map(normIdx);
    const g = (i: number) => p[i] ?? { x: 0, y: 0 };
    return (dist(g(1), g(5)) + dist(g(2), g(4))) / (2 * Math.max(0.01, dist(g(0), g(3))));
  };
  const earR = ear(LM.rightEye);
  const earL = ear(LM.leftEye);
  const earMean = (earR + earL) / 2;
  const earAsym = Math.abs(earR - earL);
  const mouthOpen = ndist(LM.lipUpper, LM.lipLower) / Math.max(0.01, ndist(LM.mouthR, LM.mouthL));
  // 미소 proxy: 점수에 쓰지 않고 눈 뜨임 측정의 reliability 보정에만 쓴다
  const mouthCenterY = (normIdx(LM.lipUpper).y + normIdx(LM.lipLower).y) / 2;
  const cornerY = (normIdx(LM.mouthR).y + normIdx(LM.mouthL).y) / 2;
  const smileLift = mouthCenterY - cornerY; // 클수록 입꼬리가 올라감

  /* ROI 통계: median + robust dispersion, 과노출/그림자 픽셀 제외,
   * 중앙값 기준 outlier(머리카락·배경·입술 등) 제거 */
  const roiStats = (
    centerNorm: { x: number; y: number },
    radius: number,
  ): RoiStats | null => {
    const samples: Lab[] = [];
    let clipped = 0;
    let total = 0;
    const step = 0.025;
    for (let dy = -radius; dy <= radius; dy += step) {
      for (let dx = -radius; dx <= radius; dx += step) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const pt = unnorm({ x: centerNorm.x + dx, y: centerNorm.y + dy });
        if (pt.x < 0 || pt.y < 0 || pt.x >= w || pt.y >= h) continue;
        total++;
        const lab = labAt(pt.x, pt.y);
        if (lab.L > 93 || lab.L < 8) {
          clipped++;
          continue;
        }
        samples.push(lab);
      }
    }
    if (samples.length < 12 || total === 0) return null;
    const med = {
      L: median(samples.map((s) => s.L)),
      a: median(samples.map((s) => s.a)),
      b: median(samples.map((s) => s.b)),
    };
    const inliers = samples.filter(
      (s) => Math.hypot(s.L - med.L, s.a - med.a, s.b - med.b) <= 18,
    );
    const use = inliers.length >= 8 ? inliers : samples;
    const disp = (key: keyof Lab) => {
      const m = median(use.map((s) => s[key]));
      return 1.4826 * median(use.map((s) => Math.abs(s[key] - m)));
    };
    const Ls = use.map((s) => s.L).sort((a, b) => a - b);
    return {
      medianL: median(use.map((s) => s.L)),
      medianA: median(use.map((s) => s.a)),
      medianB: median(use.map((s) => s.b)),
      dispL: disp("L"),
      dispA: disp("a"),
      dispB: disp("b"),
      p95L: Ls[Math.min(Ls.length - 1, Math.floor(Ls.length * 0.95))] ?? med.L,
      outlierFrac: 1 - inliers.length / samples.length,
      clippedFrac: clipped / total,
      count: total,
    };
  };
  // 볼 ROI: 윤곽 안쪽으로 수축시켜 배경/머리카락 포함 최소화
  const cheekCenter = (side: -1 | 1) => {
    const s = normIdx(side < 0 ? LM.cheekR : LM.cheekL);
    return { x: 0.55 * s.x + 0.45 * noseN.x, y: 0.55 * s.y + 0.45 * noseN.y + 0.16 };
  };
  const cheekA = roiStats(cheekCenter(-1), 0.13);
  const cheekB = roiStats(cheekCenter(1), 0.13);
  const underA = roiStats({ x: -0.5, y: 0.3 }, 0.1);
  const underB = roiStats({ x: 0.5, y: 0.3 }, 0.1);
  const forehead = roiStats({ x: 0, y: -0.58 }, 0.14);

  // 얼굴 영역 밝기·과노출·선명도
  let lumSum = 0, lumCount = 0, overCount = 0, gradSum = 0;
  const gStep = Math.max(2, Math.floor(Math.min(w, h) / 160));
  for (let y = Math.floor(box.y0); y < box.y1; y += gStep) {
    for (let x = Math.floor(box.x0); x < box.x1; x += gStep) {
      const L = lum[clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)] ?? 0;
      lumSum += L;
      lumCount++;
      if (L > 93) overCount++;
      gradSum += gradAt(x, y);
    }
  }
  const meanFaceL = lumCount ? lumSum / lumCount : 0;
  const overFrac = lumCount ? overCount / lumCount : 0;
  const blurRatio = lumCount && meanFaceL > 1 ? gradSum / lumCount / meanFaceL : 0;

  // 양안 거리 기준으로 턱선 법선의 양쪽을 샘플링한다.
  const edges: number[] = [];
  for (let i = 1; i < LM.jaw.length - 1; i++) {
    const a = normIdx(LM.jaw[i - 1]!);
    const b = normIdx(LM.jaw[i + 1]!);
    const q = normIdx(LM.jaw[i]!);
    const length = dist(a, b);
    if (length < 0.001) continue;
    const dx = (a.y - b.y) * 0.035 / length;
    const dy = (b.x - a.x) * 0.035 / length;
    const inside = unnorm({ x: q.x + dx, y: q.y + dy });
    const outside = unnorm({ x: q.x - dx, y: q.y - dy });
    if ([inside, outside].some(p => p.x < 0 || p.x >= w || p.y < 0 || p.y >= h)) continue;
    const l = lum[Math.floor(inside.y) * w + Math.floor(inside.x)]!;
    const r = lum[Math.floor(outside.y) * w + Math.floor(outside.x)]!;
    edges.push(Math.abs(l - r) / ((l + r) / 2 + 15));
  }
  const contourRaw = edges.length >= (LM.jaw.length - 2) / 2 ? median(edges) : NaN;
  let eyeContourSum = 0;
  let eyeContourN = 0;
  [-0.5, 0.5].forEach((ex) => {
    for (let t = -0.18; t <= 0.18; t += 0.06) {
      const pt = unnorm({ x: ex + t, y: 0.22 });
      eyeContourSum += clamp(gradAt(pt.x, pt.y) / (meanFaceL + 15), 0, 1.5);
      eyeContourN++;
    }
  });
  const eyeContourRaw = eyeContourN ? eyeContourSum / eyeContourN : NaN;

  const hasColor = !!(cheekA && cheekB && underA && underB);
  const shadowDiff =
    cheekA && cheekB ? Math.abs(cheekA.medianL - cheekB.medianL) : 0;
  // 눈밑 상대 명도: 같은 쪽 볼과 비교해 조명 기울기 영향 완화, 양쪽 평균
  const underEyeDiff =
    cheekA && cheekB && underA && underB
      ? ((cheekA.medianL - underA.medianL) + (cheekB.medianL - underB.medianL)) / 2
      : NaN;
  const uniformityRaw =
    cheekA && cheekB
      ? -(0.9 * ((cheekA.dispA + cheekB.dispA) / 2) +
          0.9 * ((cheekA.dispB + cheekB.dispB) / 2))
      : NaN;
  // 이마 ROI가 없으면 상대값 정의가 성립하지 않는다. 절대 a*로
  // 전환하면 정의가 불연속으로 바뀌므로 결측으로 둔다 (SCORE-03).
  const rednessRaw =
    cheekA && cheekB && forehead
      ? (cheekA.medianA + cheekB.medianA) / 2 - forehead.medianA
      : NaN;
  const gloss =
    cheekA && cheekB
      ? (cheekA.p95L - cheekA.medianL + (cheekB.p95L - cheekB.medianL)) / 2
      : NaN;
  const glossDeviation = isNum(gloss)
    ? Math.max(0, gloss - CONFIG.glossRange.hi) + Math.max(0, CONFIG.glossRange.lo - gloss)
    : NaN;
  /* 피부 텍스처: 정규화 좌표계(양안거리=1) 고정 간격 Laplacian 응답의
   * robust median. ROI 크기를 정규화해 해상도 의존을 줄이지만 카메라
   * 선명도·압축 노이즈와 실제 피부결을 완전히 분리하지는 못한다 —
   * reliability를 sharpScore로 제한한다. */
  const lumAtNorm = (q: { x: number; y: number }): number => {
    const pt = unnorm(q);
    const cx = clamp(Math.round(pt.x), 0, w - 1);
    const cy = clamp(Math.round(pt.y), 0, h - 1);
    return lum[cy * w + cx] ?? 0;
  };
  const textureOf = (center: { x: number; y: number }): number => {
    const responses: number[] = [];
    const d = 0.03;
    for (let dy = -0.09; dy <= 0.09; dy += d) {
      for (let dx = -0.09; dx <= 0.09; dx += d) {
        const c = lumAtNorm({ x: center.x + dx, y: center.y + dy });
        const lap =
          lumAtNorm({ x: center.x + dx - d, y: center.y + dy }) +
          lumAtNorm({ x: center.x + dx + d, y: center.y + dy }) +
          lumAtNorm({ x: center.x + dx, y: center.y + dy - d }) +
          lumAtNorm({ x: center.x + dx, y: center.y + dy + d }) -
          4 * c;
        responses.push(Math.abs(lap) / (c + 15));
      }
    }
    return median(responses);
  };
  const skinTextureRaw =
    cheekA && cheekB
      ? (textureOf(cheekCenter(-1)) + textureOf(cheekCenter(1))) / 2
      : NaN;
  /* 국소 색상 변화: 볼 ROI 4분면 median 명도/붉은기의 robust dispersion */
  const localVariationOf = (center: { x: number; y: number }): number => {
    const quads = [
      { x: center.x - 0.06, y: center.y - 0.06 },
      { x: center.x + 0.06, y: center.y - 0.06 },
      { x: center.x - 0.06, y: center.y + 0.06 },
      { x: center.x + 0.06, y: center.y + 0.06 },
    ].map((q) => roiStats(q, 0.05));
    const valid = quads.filter((q): q is RoiStats => q != null);
    if (valid.length < 3) return NaN;
    const dispOf = (vals: number[]) => {
      const m = median(vals);
      return 1.4826 * median(vals.map((v) => Math.abs(v - m)));
    };
    return dispOf(valid.map((q) => q.medianL)) + dispOf(valid.map((q) => q.medianA));
  };
  const localVariationRaw =
    cheekA && cheekB
      ? -((localVariationOf(cheekCenter(-1)) + localVariationOf(cheekCenter(1))) / 2)
      : NaN;
  /* 국소 피부 표현 샘플링: 이마·양 볼·코 주변·턱을 정규화 좌표계에서
   * 격자로 샘플링한다. 눈·입술·눈썹·헤어라인을 피하도록 영역을
   * 배치하고, 극단 명도(과노출·깊은 그림자·머리카락 후보)는 제외한다.
   * 수염이 있는 턱 영역은 reliability를 낮춰 반영한다. */
  const skinRegions: {
    name: string;
    center: { x: number; y: number };
    rx: number;
    ry: number;
  }[] = [
    { name: "forehead", center: { x: 0, y: -0.58 }, rx: 0.34, ry: 0.16 },
    { name: "cheekImageLeft", center: cheekCenter(-1), rx: 0.2, ry: 0.24 },
    { name: "cheekImageRight", center: cheekCenter(1), rx: 0.2, ry: 0.24 },
    { name: "noseImageLeft", center: { x: noseN.x - 0.17, y: noseN.y - 0.05 }, rx: 0.09, ry: 0.16 },
    { name: "noseImageRight", center: { x: noseN.x + 0.17, y: noseN.y - 0.05 }, rx: 0.09, ry: 0.16 },
    { name: "chin", center: { x: 0, y: normIdx(LM.chin).y - 0.22 }, rx: 0.2, ry: 0.12 },
  ];
  const skinSamples: SkinSample[] = [];
  let skinClipped = 0;
  let skinTotal = 0;
  const sampleStep = 0.016;
  for (const region of skinRegions) {
    for (let dy = -region.ry; dy <= region.ry; dy += sampleStep) {
      for (let dx = -region.rx; dx <= region.rx; dx += sampleStep) {
        const ellipse = (dx / region.rx) ** 2 + (dy / region.ry) ** 2;
        if (ellipse > 1) continue;
        const q = { x: region.center.x + dx, y: region.center.y + dy };
        const pt = unnorm(q);
        if (pt.x < 0 || pt.y < 0 || pt.x >= w || pt.y >= h) continue;
        skinTotal++;
        const lab = labAt(pt.x, pt.y);
        // 과노출·깊은 그림자·머리카락/수염 후보(저명도+저채도) 제외.
        // 붉은 영역은 a*가 높아 이 필터에 걸리지 않는다.
        if (lab.L > 93 || lab.L < 12 || (lab.L < 30 && Math.abs(lab.a) < 6 && Math.abs(lab.b) < 10)) {
          skinClipped++;
          continue;
        }
        skinSamples.push({ L: lab.L, a: lab.a, b: lab.b, region: region.name, x: q.x, y: q.y });
      }
    }
  }
  const skinMetrics = analyzeSkinSamples(skinSamples);
  const skinClippedFrac = skinTotal ? skinClipped / skinTotal : 1;
  const pairs = LM.balancePairs.map(([a, b]) => [normIdx(a), normIdx(b)] as const);
  // 공통 수평 이동을 제거하고 잔여 원근 왜곡은 poseQ로 감쇠한다.
  const axis = median(pairs.map(([a, b]) => (a.x + b.x) / 2));
  const balanceRaw = -reflectionError(pairs.map(([a, b]) => [
    { x: a.x - axis, y: a.y }, { x: b.x - axis, y: b.y },
  ]));
  /* ---------- Hard / Soft Gate (capture-1.0.0) ----------
   * Hard gate만 차단한다. 허용 범위 안의 자세·크기·조명 차이는
   * 아래 feature별 reliability 감쇠로 처리하며, 권장 영역을
   * 벗어났다는 이유만으로 재촬영을 요청하지 않는다. */
  const occlusion =
    cheekA && cheekB
      ? Math.max(cheekA.outlierFrac, cheekB.outlierFrac, forehead ? forehead.outlierFrac : 0)
      : 1;
  const conditions: CaptureConditions = {
    inputSource: opts?.inputSource ?? "camera",
    landmarkStability: poseEst.landmarkStability,
    clipRatio: poseEst.clipRatio,
    faceCount: 1,
    rollDeg,
    yawDeg,
    pitchDeg,
    faceWidthRatio,
    faceWidthPx: opts?.originalFaceWidthPx ?? box.x1 - box.x0,
    clipped: poseEst.clipped,
    meanFaceL,
    overFrac,
    shadowDiff,
    blurRatio,
    occlusion,
    earMean,
    mouthOpen,
    hasColorRoi: hasColor,
  };
  const gate = evaluateCaptureGate(conditions);
  const retakeReasons = gate.hardReasons.map((r) => r.message);

  /* ---------- Reliability 구성 요소 ----------
   * 기본 reliability(ROI 오염·그림자·표정 간섭)에 feature별 촬영
   * 조건 factor(자세·크기·블러 민감도)를 곱한다. 권장 영역 안에서는
   * factor가 1이라 정상 촬영의 reliability가 바뀌지 않는다.
   * 낮은 reliability는 점수 감점이 아니라 가중치·기준선 제외로만
   * 작용한다. */
  const brightScore =
    meanFaceL >= 28 && meanFaceL <= 86
      ? 1
      : 1 - clamp((meanFaceL < 28 ? 28 - meanFaceL : meanFaceL - 86) / 30, 0, 1);
  const sharpScore = clamp(blurRatio / 0.05, 0, 1);
  const captureQ = captureQualityOf(conditions);
  const poseQ = poseQualityOf(conditions);
  const lightingQ = lightingQualityOf(conditions);
  // 한쪽 그림자: 어두운 쪽 볼 ROI의 신뢰도를 더 낮춘다
  const shadowFactor = clamp(1 - shadowDiff / 38, 0.25, 1);
  const exposureFactor = clamp(1 - overFrac * 1.2, 0.25, 1) * brightScore ** 0.5;
  const roiFactor = (roi: RoiStats | null) =>
    roi ? clamp(1 - roi.outlierFrac * 0.8 - roi.clippedFrac * 0.6, 0.1, 1) : 0;
  const cheekRoiF = Math.min(roiFactor(cheekA), roiFactor(cheekB));
  const underRoiF = Math.min(roiFactor(underA), roiFactor(underB));
  const expressionFactor = clamp(1 - Math.max(0, mouthOpen - 0.15) * 1.2, 0.3, 1);
  // 강한 미소는 눈을 좁히므로 eyeOpenness 비교 가능성을 낮춘다
  const smileFactor = clamp(1 - Math.max(0, smileLift - 0.05) * 3, 0.45, 1);
  const colorRel = clamp(lightingQ * shadowFactor * exposureFactor, 0, 1);
  // 기하 기본값: landmark confidence가 제공되지 않으므로 상수 base에
  // 촬영 조건 factor만 곱한다 (임의 confidence 생성 금지)
  const geomBase = 0.95;
  const contourBase = lightingQ * shadowFactor * sharpScore * poseQ * edges.length / (LM.jaw.length - 2);
  // 업로드 원본의 보정·압축 이력은 알 수 없다.
  const skinRel = Math.min(colorRel * sharpScore, opts?.inputSource === "photo" ? 0.7 : 0.85);
  const cf = (key: string) => captureReliabilityFactor(key, conditions);
  const shadowReasons =
    shadowDiff > 12 ? ["한쪽 그림자로 해당 볼 ROI 신뢰도 하향"] : [];
  const poseReasons =
    Math.abs(yawDeg) > CAPTURE_CONFIG.preferred.yawDeg
      ? ["yaw로 인한 좌우 비대칭 가능"]
      : [];

  const faceHeightN = Math.max(0.1, ndist(LM.forehead, LM.chin));
  const measured: Record<string, MeasuredFeature> = {
    cheekWidthRatio: mf(
      ndist(LM.cheekR, LM.cheekL) / faceHeightN,
      geomBase * cf("cheekWidthRatio"),
      "cheekWidthRatio",
    ),
    lowerFaceWidth: mf(
      ndist(LM.jawR, LM.jawL),
      geomBase * cf("lowerFaceWidth"),
      "lowerFaceWidth",
    ),
    jawSharpness: mf(
      contourRaw,
      contourBase * cf("jawSharpness"),
      "jawSharpness",
    ),
    eyeOpenness: mf(
      earMean,
      clamp(
        geomBase *
          cf("eyeOpenness") *
          expressionFactor *
          smileFactor *
          (1 - clamp(earAsym / 0.1, 0, 0.5)),
        0,
        1,
      ),
      "eyeOpenness",
      [
        ...(earAsym > 0.05 ? ["좌우 눈 뜨임 비대칭"] : []),
        ...(smileLift > 0.05 ? ["미소로 인한 눈 좁아짐 가능"] : []),
      ],
    ),
    redness: mf(rednessRaw, skinRel * cheekRoiF * cf("redness"), "redness", [
      ...(forehead ? [] : ["이마 ROI 없음: 상대 붉은기 측정 불가"]),
      ...shadowReasons,
    ]),
    skinUniformity: mf(
      uniformityRaw,
      skinRel * cheekRoiF * cf("skinUniformity"),
      "skinUniformity",
      shadowReasons,
    ),
    glossDeviation: mf(
      glossDeviation,
      skinRel * cheekRoiF * exposureFactor * cf("glossDeviation"),
      "glossDeviation",
      shadowReasons,
    ),
    underEyeDiff: mf(
      underEyeDiff,
      colorRel * Math.min(cheekRoiF, underRoiF) * cf("underEyeDiff"),
      "underEyeDiff",
      shadowReasons,
    ),
    eyeContour: mf(eyeContourRaw, contourBase * cf("eyeContour"), "eyeContour"),
    skinTexture: mf(
      skinTextureRaw,
      clamp(skinRel * cheekRoiF * cf("skinTexture"), 0, 0.85),
      "skinTexture",
      [
        ...(sharpScore < 0.5 ? ["카메라 선명도가 텍스처 측정에 영향"] : []),
        ...(faceWidthRatio < CAPTURE_CONFIG.preferred.faceWidthMin
          ? ["얼굴이 작아 피부 텍스처 해상도 제한"]
          : []),
      ],
    ),
    symmetryError: mf(
      -balanceRaw,
      geomBase * cf("symmetryError"),
      "symmetryError",
      poseReasons,
    ),
    // 국소 피부 지표 reliability: 조명·그림자·샘플 확보율에 연동하고,
    // 블러셔·혈색·화이트밸런스와 완전 구분이 불가능해 상한 0.8을 둔다.
    rednessAreaRatio: mf(
      skinMetrics ? skinMetrics.rednessAreaRatio : NaN,
      clamp(
        skinRel * cf("rednessAreaRatio") * (1 - skinClippedFrac * 0.5),
        0,
        0.8,
      ),
      "rednessAreaRatio",
      [
        ...(skinMetrics ? [] : ["피부 샘플 부족으로 국소 붉은기 측정 불가"]),
        ...shadowReasons,
      ],
    ),
    rednessIntensity: mf(
      skinMetrics ? skinMetrics.rednessIntensityP95 : NaN,
      clamp(skinRel * cf("rednessIntensity") * (1 - skinClippedFrac * 0.5), 0, 0.8),
      "rednessIntensity",
      skinMetrics ? [] : ["피부 샘플 부족으로 국소 붉은기 측정 불가"],
    ),
    blemishAreaRatio: mf(
      skinMetrics ? skinMetrics.blemishAreaRatio : NaN,
      clamp(
        skinRel * cf("blemishAreaRatio") * (1 - skinClippedFrac * 0.5) *
          (0.5 + 0.5 * sharpScore),
        0,
        0.8,
      ),
      "blemishAreaRatio",
      [
        ...(skinMetrics ? [] : ["피부 샘플 부족으로 국소 잡티 측정 불가"]),
        ...(sharpScore < 0.5 ? ["카메라 선명도가 잡티 측정에 영향"] : []),
      ],
    ),
  };

  const visual: Partial<Record<VisualKey, MeasuredFeature>> = {
    skinUniformity: mf(uniformityRaw, skinRel * cheekRoiF * cf("skinUniformity"), undefined, [], "skinUniformity"),
    eyeVitality: mf(
      earMean - 0.006 * Math.max(0, isNum(underEyeDiff) ? underEyeDiff : 0),
      clamp(geomBase * cf("eyeVitality") * expressionFactor * (0.5 + 0.5 * colorRel), 0, 1),
      undefined, [], "eyeVitality",
    ),
    facialBalance: mf(balanceRaw, geomBase * poseQ * cf("facialBalance"), undefined, poseReasons, "facialBalance"),
    contour: mf(contourRaw, contourBase * cf("contour"), undefined, [], "contour"),
    skinTexture: mf(
      -skinTextureRaw,
      clamp(skinRel * cheekRoiF * cf("skinTexture"), 0, 0.85),
      undefined, [], "skinTexture",
    ),
    localVariation: mf(localVariationRaw, skinRel * cheekRoiF * cf("localVariation"), undefined, [], "localVariation"),
    reflectionEvenness: mf(
      cheekA && cheekB ? -Math.abs((cheekA.p95L - cheekA.medianL) - (cheekB.p95L - cheekB.medianL)) : NaN,
      skinRel * cheekRoiF, undefined, shadowReasons, "reflectionEvenness",
    ),
    glossOptimal: mf(
      -glossDeviation,
      skinRel * cheekRoiF * exposureFactor * cf("glossOptimal"),
      undefined, [], "glossOptimal",
    ),
  };

  return {
    faceCount: 1,
    box,
    imgW: w,
    imgH: h,
    pose: { roll: rollDeg, yaw: yawDeg, pitch: pitchDeg },
    faceWidthRatio,
    shadowDiff,
    visual,
    measured,
    faceSpans: measureSpans(index => {
      const point = lm[index];
      if (!point || !(point.x > 0 && point.x < 1 && point.y > 0 && point.y < 1)) return NaN;
      return normIdx(index).y;
    }, conditions),
    quality: { capture: captureQ, pose: poseQ, lighting: lightingQ, retakeReasons },
    conditions,
    skinMetrics,
    gate,
  };
}
