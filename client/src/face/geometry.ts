// L0 PR-2 — Deterministic Facial Measurement Engine: 기하 코어 (S2).
//
// 동결 계약: FACIAL_MEASUREMENT_SPEC §2 (좌표계·정규화·pose proxy·이중
// 정규화·거울 규약), §4.2 판정 순서 중 정규화 단계, §6.1 GEO 경로.
// 선언 단일 출처는 registry.ts, 타입은 measurementContract.ts다. 이 모듈은
// 기존 운영 경로(extract.ts 등)의 동작을 바꾸지 않으며, 운영 경로에서
// import하지 않는다. 점수·추천·노출·영구 저장 연결은 이 PR 범위가 아니다.
//
// 좌표계 q (SPEC §2.1):
// - eyeImgL = midpoint(lm33, lm133), eyeImgR = midpoint(lm362, lm263)을
//   픽셀 좌표로 구하고 x 오름차순으로 정렬한다 (이미지 기준 imgL/imgR,
//   해부학적 좌우 단정 없음).
// - 원점 M = 두 눈 중심의 중점, IED = 두 눈 중심 거리(px). 하한 clamp
//   금지 — IED가 양의 유한값이 아니면 정규화 실패다 (§2.1.2).
// - q(p) = R(-rollRad) · (p - M) / IED. q.y는 아래 방향 양수다.
// - IPD(동공 간 거리)는 측정 불가이며 단위가 아니다. 홍채 중심 거리
//   d(q468,q473)는 ipd_proxy component 전용이고 정규화 분모로 쓰지 않는다.
// - landmark z는 사용하지 않는다. 3D 자세·원근은 복원하지 않으며
//   yaw/pitch는 reliability·poseClass 판정용 proxy일 뿐이다 (§2.2).

import type { NormalizationResult } from "./measurementContract";

export interface LandmarkPoint {
  x: number;
  y: number;
  z?: number;
}

export interface QPoint {
  x: number;
  y: number;
}

/** 정규화 성공 시의 q 프레임. 실패 시 frame=null + normalization.failed. */
export interface QFrame {
  /** 이미지 크기(px). landmark 정규화 좌표 변환 기준. */
  imageWidth: number;
  imageHeight: number;
  /** IED(px). 양의 유한값 보장. */
  iedPx: number;
  /** d_q(234,454). 광대 landmark 결측·비유한·비양수면 null (§2.3). */
  faceWInIed: number | null;
  /** landmark index → q 좌표. 결측·비유한이면 null. 원본 불변. */
  q(index: number): QPoint | null;
  /** q 좌표 → 이미지 픽셀 좌표 (unnorm, ROI 샘플링용). */
  toPixel(point: QPoint): QPoint;
  /** 픽셀 좌표가 이미지 프레임 안인지. */
  inFrame(pixel: QPoint): boolean;
  /** landmark 픽셀 위치가 프레임 안인지. 결측·비유한이면 false. */
  landmarkInFrame(index: number): boolean;
  /** pose proxy (§2.2 동결 상수 0.71/0.41/160). 판정·감쇠 전용. */
  pose: { rollDeg: number; yawDeg: number; pitchDeg: number };
  landmarkCount: number;
}

export interface NormalizationOutcome {
  normalization: NormalizationResult;
  frame: QFrame | null;
}

const EYE_INDICES = [33, 133, 362, 263] as const;

function isFinitePoint(p: LandmarkPoint | undefined): p is LandmarkPoint {
  return p != null && Number.isFinite(p.x) && Number.isFinite(p.y);
}

/**
 * IED 정규화 (SPEC §2.1/§2.1.2). 실패는 수학적 불가능인 경우뿐이다:
 * landmark <468, 눈 landmark 결측, 눈 landmark 비유한, IED 비양수/비유한.
 * 작은 양의 IED는 실패가 아니며 대체 분모를 만들지 않는다.
 */
export function normalizeLandmarks(
  landmarks: readonly LandmarkPoint[],
  imageWidth: number,
  imageHeight: number,
): NormalizationOutcome {
  const failed = (
    failureReason: NonNullable<NormalizationResult["failureReason"]>,
  ): NormalizationOutcome => ({
    normalization: { status: "failed", iedPx: null, faceWInIed: null, failureReason },
    frame: null,
  });

  if (landmarks.length < 468) return failed("insufficient_landmarks");
  const eyePoints = EYE_INDICES.map((i) => landmarks[i]);
  if (eyePoints.some((p) => p == null)) return failed("eye_landmarks_missing");
  if (!eyePoints.every(isFinitePoint)) return failed("eye_landmarks_non_finite");

  const px = (p: LandmarkPoint): QPoint => ({
    x: p.x * imageWidth,
    y: p.y * imageHeight,
  });
  const midpoint = (a: QPoint, b: QPoint): QPoint => ({
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  });
  // 이미지 기준 정렬: x가 작은 쪽이 imgL. 반전 입력에서는 imgL/imgR이
  // 교환되며 해부학적 좌우를 단정하지 않는다 (§2.4).
  let eyeImgL = midpoint(px(eyePoints[0]!), px(eyePoints[1]!));
  let eyeImgR = midpoint(px(eyePoints[2]!), px(eyePoints[3]!));
  if (eyeImgL.x > eyeImgR.x) [eyeImgL, eyeImgR] = [eyeImgR, eyeImgL];
  const origin = midpoint(eyeImgL, eyeImgR);
  const iedPx = Math.hypot(eyeImgR.x - eyeImgL.x, eyeImgR.y - eyeImgL.y);
  if (!Number.isFinite(iedPx) || !(iedPx > 0)) return failed("ied_not_positive");

  const rollRad = Math.atan2(eyeImgR.y - eyeImgL.y, eyeImgR.x - eyeImgL.x);
  const cosR = Math.cos(-rollRad);
  const sinR = Math.sin(-rollRad);

  const qCache = new Map<number, QPoint | null>();
  const q = (index: number): QPoint | null => {
    const cached = qCache.get(index);
    if (cached !== undefined) return cached;
    const p = landmarks[index];
    let result: QPoint | null = null;
    if (isFinitePoint(p)) {
      const pixel = px(p);
      const dx = pixel.x - origin.x;
      const dy = pixel.y - origin.y;
      result = {
        x: (dx * cosR - dy * sinR) / iedPx,
        y: (dx * sinR + dy * cosR) / iedPx,
      };
      if (!Number.isFinite(result.x) || !Number.isFinite(result.y)) result = null;
    }
    qCache.set(index, result);
    return result;
  };

  const cheekL = q(234);
  const cheekR = q(454);
  let faceWInIed: number | null = null;
  // 프레임 밖 광대 너비는 측정된 너비가 아니다 (§2.1.2/§2.3). 잘린
  // 광대로 valueFaceW 전체를 만들지 않고 faceWInIed=null로 둔다.
  const cheekInFrame = (index: number) => {
    const point = landmarks[index];
    if (!isFinitePoint(point)) return false;
    const pixel = px(point);
    return pixel.x >= 0 && pixel.y >= 0 && pixel.x < imageWidth && pixel.y < imageHeight;
  };
  if (cheekL && cheekR && cheekInFrame(234) && cheekInFrame(454)) {
    const width = distance(cheekL, cheekR);
    if (Number.isFinite(width) && width > 0) faceWInIed = width;
  }

  // pose proxy (§2.2). q가 성립한 경우에만 계산하며 0으로 대체하지 않는다.
  const nose = q(1);
  const chin = q(152);
  const yawDeg =
    nose && cheekL && cheekR
      ? (Math.atan2(nose.x - (cheekL.x + cheekR.x) / 2, 0.71) * 180) / Math.PI
      : Number.NaN;
  const pitchDeg =
    nose && chin
      ? clamp((0.41 - (chin.y > 0.3 ? nose.y / chin.y : 0.41)) * 160, -45, 45)
      : Number.NaN;

  const frame: QFrame = {
    imageWidth,
    imageHeight,
    iedPx,
    faceWInIed,
    q,
    toPixel: (point) => {
      const x = point.x * iedPx;
      const y = point.y * iedPx;
      return {
        x: origin.x + x * cosR + y * sinR,
        y: origin.y - x * sinR + y * cosR,
      };
    },
    inFrame: (pixel) =>
      pixel.x >= 0 && pixel.y >= 0 && pixel.x < imageWidth && pixel.y < imageHeight,
    landmarkInFrame: (index) => {
      const p = landmarks[index];
      if (!isFinitePoint(p)) return false;
      const pixel = px(p);
      return pixel.x >= 0 && pixel.y >= 0 && pixel.x < imageWidth && pixel.y < imageHeight;
    },
    pose: { rollDeg: (rollRad * 180) / Math.PI, yawDeg, pitchDeg },
    landmarkCount: landmarks.length,
  };

  return {
    normalization: { status: "ok", iedPx, faceWInIed, failureReason: null },
    frame,
  };
}

export function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

export function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

export function distance(a: QPoint, b: QPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 두 landmark 간 q 거리. 어느 한쪽이라도 결측이면 null. */
export function landmarkDistance(
  frame: QFrame,
  a: number,
  b: number,
): number | null {
  const pa = frame.q(a);
  const pb = frame.q(b);
  if (!pa || !pb) return null;
  const d = distance(pa, pb);
  return Number.isFinite(d) ? d : null;
}

/**
 * 꼭짓점 vertex에서 두 광선 (a-vertex), (b-vertex) 사이 각도(도, [0,180]).
 * atan2(|cross|, dot) 방식이라 방향 부호가 없는 undirected 각도다.
 * 광선 길이가 0이면 각도가 정의되지 않으므로 null (끝값 0/180을 만들지
 * 않는다 — (0,180) 개구간 선언과 정합).
 */
export function angleAtDeg(
  vertex: QPoint,
  a: QPoint,
  b: QPoint,
): number | null {
  const v1 = { x: a.x - vertex.x, y: a.y - vertex.y };
  const v2 = { x: b.x - vertex.x, y: b.y - vertex.y };
  if (Math.hypot(v1.x, v1.y) === 0 || Math.hypot(v2.x, v2.y) === 0) return null;
  const cross = v1.x * v2.y - v1.y * v2.x;
  const dot = v1.x * v2.x + v1.y * v2.y;
  const deg = (Math.atan2(Math.abs(cross), dot) * 180) / Math.PI;
  return Number.isFinite(deg) ? deg : null;
}

/**
 * 거울 정규화 directed-ray 각도 (SPEC §2.4, FEATURE_REGISTRY §0.1):
 * 기준점 from에서 대상 to를 향한 벡터가 수평선과 이루는 각도이며,
 * 대상이 기준점보다 아래(q.y 큼)일 때 양수다. imgL 쪽(side=-1)은
 * x 성분을 뒤집어 같은 부호 규약을 적용하므로, 반전 입력에서 imgL/imgR이
 * 교환되어도 각도 값과 부호가 보존된다.
 */
export function mirrorNormalizedAngleDeg(
  from: QPoint,
  to: QPoint,
  side: -1 | 1,
): number | null {
  const dx = (to.x - from.x) * side;
  const dy = to.y - from.y;
  if (dx === 0 && dy === 0) return null;
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  return Number.isFinite(deg) ? deg : null;
}

/** 원형 평균(도). 각도 mean component 전용 (§3.2). */
export function circularMeanDeg(a: number, b: number): number {
  const rad = Math.PI / 180;
  const x = Math.cos(a * rad) + Math.cos(b * rad);
  const y = Math.sin(a * rad) + Math.sin(b * rad);
  return (Math.atan2(y, x) * 180) / Math.PI;
}
