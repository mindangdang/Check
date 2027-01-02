// L0 PR-2 — Deterministic Facial Measurement Engine: ROI 색상/텍스처 (S4).
//
// 동결 계약: FACIAL_MEASUREMENT_SPEC §4.2-7 (ROI 확보 실패), §4.3 (조명·
// 잘림), §6.2 (COL/TEX/CV 경로: srgbToLab 재사용, ΔE76만, roiStats 현행
// 기준). ROI 정의는 registry.ts 선언(rois/roiDeclaration)이 단일 출처이며
// 이 모듈은 선언된 ROI의 샘플링 실현만 담당한다. 기존 운영 경로
// (extract.ts/styleContext.ts)의 동작은 바꾸지 않는다.
//
// 현행 승계와 의도적 차이 (감사 추적용):
// - roiStats 격자 간격 0.025, L*>93/L*<8 제외, median Lab 거리 18 outlier,
//   1.4826·MAD dispersion, p95L floor index는 extract.ts 현행 그대로다.
// - sample<12 또는 inlier<8이면 실패다 (SPEC §4.2-7/§6.2). extract.ts의
//   inlier<8 시 전체 sample fallback은 동결 명세와 달라 승계하지 않는다.
// - 프레임 밖 격자점은 clipped로 센다. extract.ts는 분모에서 제외해
//   잘린 ROI의 clippedFrac를 과소평가했다. 잘림을 숨기지 않는 쪽이
//   §4.3 잘림 계약에 맞다.
// - 좌표 clamp 샘플링(extract.ts gradAt/lumAtNorm)은 승계하지 않는다.
//   없는 픽셀을 가장자리 픽셀로 대체하지 않는다. PERI-04 segment와
//   SKIN-05 격자는 최소 유효 샘플 기준이 동결되지 않아 전체가 프레임
//   안에 있을 때만 값을 만든다 (임의 임계값 금지, fail-closed). 턱 윤곽
//   절반 기준은 현행 contourRaw 선언이라 그대로 유지한다.
// - clippedFrac는 프레임 잘림만 센다. 과노출·깊은 그림자 제외 픽셀은
//   lightingFactor 소유라 occlusionFactor와 이중 감쇠하지 않는다.

import { srgbToLab } from "./extract";
import { clamp, distance, type LandmarkPoint, type QFrame, type QPoint } from "./geometry";
import { median } from "./scoring";
import type { SkinSample } from "../../../server/src/shared/skin";

export interface MeasurementImage {
  width: number;
  height: number;
  /** RGBA 픽셀. 길이는 width*height*4여야 한다. */
  pixels: Uint8ClampedArray;
}

export interface LabColor {
  L: number;
  a: number;
  b: number;
}

export interface ImageSampler {
  width: number;
  height: number;
  /** 픽셀 좌표(반올림)의 Lab. 프레임 밖이면 null (clamp 금지). */
  labAtPixel(x: number, y: number): LabColor | null;
  /** 픽셀 좌표(내림)의 L*. 프레임 밖이면 null. */
  lumAtPixel(x: number, y: number): number | null;
  rgbAtPixel(x: number, y: number): { r: number; g: number; b: number } | null;
}

export function createImageSampler(image: MeasurementImage): ImageSampler {
  const { width, height, pixels } = image;
  const lum = new Float32Array(width * height);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = srgbToLab(pixels[p] ?? 0, pixels[p + 1] ?? 0, pixels[p + 2] ?? 0).L;
  }
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height;
  return {
    width,
    height,
    labAtPixel(x, y) {
      const cx = Math.round(x);
      const cy = Math.round(y);
      if (!inside(cx, cy)) return null;
      const p = (cy * width + cx) * 4;
      return srgbToLab(pixels[p] ?? 0, pixels[p + 1] ?? 0, pixels[p + 2] ?? 0);
    },
    lumAtPixel(x, y) {
      const cx = Math.floor(x);
      const cy = Math.floor(y);
      if (!inside(cx, cy)) return null;
      return lum[cy * width + cx] ?? null;
    },
    rgbAtPixel(x, y) {
      const cx = Math.floor(x);
      const cy = Math.floor(y);
      if (!inside(cx, cy)) return null;
      const p = (cy * width + cx) * 4;
      return { r: pixels[p] ?? 0, g: pixels[p + 1] ?? 0, b: pixels[p + 2] ?? 0 };
    },
  };
}

export interface RoiStats {
  medianLab: [number, number, number];
  dispA: number;
  dispB: number;
  p95L: number;
  outlierFrac: number;
  clippedFrac: number;
  sampleCount: number;
  inlierCount: number;
}

/**
 * q 좌표 원형 ROI 통계 (SPEC §6.2 현행 roiStats). 확보 실패
 * (sample<12 또는 inlier<8)면 null — 추정값으로 채우지 않는다.
 */
export function roiStats(
  sampler: ImageSampler,
  frame: QFrame,
  center: QPoint,
  radius: number,
): RoiStats | null {
  const samples: LabColor[] = [];
  let clipped = 0;
  let total = 0;
  const step = 0.025;
  for (let dy = -radius; dy <= radius; dy += step) {
    for (let dx = -radius; dx <= radius; dx += step) {
      if (dx * dx + dy * dy > radius * radius) continue;
      total++;
      const pt = frame.toPixel({ x: center.x + dx, y: center.y + dy });
      const lab = sampler.labAtPixel(pt.x, pt.y);
      if (!lab) {
        // clippedFrac는 프레임 잘림만 센다. 과노출·깊은 그림자 제외는
        // lightingFactor 소유라 occlusion과 이중 감쇠하지 않는다 (§5.1.1).
        clipped++;
        continue;
      }
      if (lab.L > 93 || lab.L < 8) continue;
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
  if (inliers.length < 8) return null;
  const disp = (key: keyof LabColor) => {
    const m = median(inliers.map((s) => s[key]));
    return 1.4826 * median(inliers.map((s) => Math.abs(s[key] - m)));
  };
  const sortedL = inliers.map((s) => s.L).sort((x, y) => x - y);
  return {
    medianLab: [
      median(inliers.map((s) => s.L)),
      median(inliers.map((s) => s.a)),
      median(inliers.map((s) => s.b)),
    ],
    dispA: disp("a"),
    dispB: disp("b"),
    p95L: sortedL[Math.min(sortedL.length - 1, Math.floor(sortedL.length * 0.95))] ?? med.L,
    outlierFrac: 1 - inliers.length / samples.length,
    clippedFrac: clipped / total,
    sampleCount: samples.length,
    inlierCount: inliers.length,
  };
}

/**
 * 볼 ROI 중심 (registry 선언식: 0.55·광대 + 0.45·코끝 + y 0.16).
 * cheekIndex는 해당 이미지 쪽 광대 landmark다 (반전 입력에서는 생산자가
 * q 위치 기준으로 imgL/imgR landmark를 교환해 넘긴다).
 */
export function cheekCenter(frame: QFrame, cheekIndex: number): QPoint | null {
  const cheek = frame.q(cheekIndex);
  const nose = frame.q(1);
  if (!cheek || !nose) return null;
  return {
    x: 0.55 * cheek.x + 0.45 * nose.x,
    y: 0.55 * cheek.y + 0.45 * nose.y + 0.16,
  };
}

function gradientAt(sampler: ImageSampler, x: number, y: number): number | null {
  const cx = Math.round(x);
  const cy = Math.round(y);
  const left = sampler.lumAtPixel(cx - 1, cy);
  const right = sampler.lumAtPixel(cx + 1, cy);
  const up = sampler.lumAtPixel(cx, cy - 1);
  const down = sampler.lumAtPixel(cx, cy + 1);
  if (left === null || right === null || up === null || down === null) return null;
  const gx = right - left;
  const gy = down - up;
  return Math.sqrt(gx * gx + gy * gy);
}

export interface TextureSample {
  value: number;
  clippedFrac: number;
}

/**
 * PERI-04 눈꼬리 텍스처 한쪽 (현행 eyeContour 측면 분리). segment는
 * q.y=0.22, 중심 ex=±0.5, t∈[-0.18,0.18] step 0.06 선언을 고정한다.
 * 값은 clamp(grad/(meanFaceL+15), 0, 1.5)의 평균이다.
 */
export function eyeContourTexture(
  sampler: ImageSampler,
  frame: QFrame,
  side: -1 | 1,
  meanFaceL: number,
): TextureSample | null {
  const offsets = [-0.18, -0.12, -0.06, 0, 0.06, 0.12, 0.18];
  let sum = 0;
  let valid = 0;
  for (const t of offsets) {
    const pt = frame.toPixel({ x: side * 0.5 + t, y: 0.22 });
    const grad = gradientAt(sampler, pt.x, pt.y);
    if (grad === null) continue;
    sum += clamp(grad / (meanFaceL + 15), 0, 1.5);
    valid++;
  }
  // 선언: PERI-04 ROI 잘림 시 unreliable. 부분 샘플 허용 기준을 새로
  // 만들지 않고 segment 전체가 프레임 안에 있을 때만 값을 만든다.
  if (valid < offsets.length) return null;
  return { value: sum / valid, clippedFrac: 0 };
}

const JAW_INDICES = [172, 136, 150, 149, 176, 148, 152, 377, 400, 378, 379, 365, 397];

/**
 * JAW-05 턱 윤곽 gradient (현행 contourRaw): 턱 13점 법선 양쪽
 * (±0.035 q) 명도 차이 |l-r|/((l+r)/2+15)의 유효 edge 중앙값.
 * 잘린 segment는 제외하고 유효 edge가 절반 미만이면 확보 실패다.
 */
export function jawContourGradient(
  sampler: ImageSampler,
  frame: QFrame,
): TextureSample | null {
  const edges: number[] = [];
  const total = JAW_INDICES.length - 2;
  for (let i = 1; i < JAW_INDICES.length - 1; i++) {
    const a = frame.q(JAW_INDICES[i - 1]!);
    const b = frame.q(JAW_INDICES[i + 1]!);
    const q = frame.q(JAW_INDICES[i]!);
    if (!a || !b || !q) continue;
    const length = distance(a, b);
    if (length < 0.001) continue;
    const dx = ((a.y - b.y) * 0.035) / length;
    const dy = ((b.x - a.x) * 0.035) / length;
    const inside = frame.toPixel({ x: q.x + dx, y: q.y + dy });
    const outside = frame.toPixel({ x: q.x - dx, y: q.y - dy });
    const l = sampler.lumAtPixel(inside.x, inside.y);
    const r = sampler.lumAtPixel(outside.x, outside.y);
    if (l === null || r === null) continue;
    edges.push(Math.abs(l - r) / ((l + r) / 2 + 15));
  }
  if (edges.length < total / 2) return null;
  const value = median(edges);
  if (!Number.isFinite(value)) return null;
  return { value, clippedFrac: 1 - edges.length / total };
}

/**
 * SKIN-05 볼 텍스처 한쪽 (현행 textureOf): 중심 ±0.09 격자(step 0.03)
 * Laplacian 응답 |lap|/(c+15)의 robust median.
 */
export function skinTexture(
  sampler: ImageSampler,
  frame: QFrame,
  center: QPoint,
): TextureSample | null {
  const lumAtQ = (point: QPoint): number | null => {
    const pt = frame.toPixel(point);
    return sampler.lumAtPixel(pt.x, pt.y);
  };
  const offsets = [-0.09, -0.06, -0.03, 0, 0.03, 0.06, 0.09];
  const d = 0.03;
  const responses: number[] = [];
  for (const dy of offsets) {
    for (const dx of offsets) {
      const cx = center.x + dx;
      const cy = center.y + dy;
      const c = lumAtQ({ x: cx, y: cy });
      const left = lumAtQ({ x: cx - d, y: cy });
      const right = lumAtQ({ x: cx + d, y: cy });
      const up = lumAtQ({ x: cx, y: cy - d });
      const down = lumAtQ({ x: cx, y: cy + d });
      if (c === null || left === null || right === null || up === null || down === null) {
        continue;
      }
      const lap = left + right + up + down - 4 * c;
      responses.push(Math.abs(lap) / (c + 15));
    }
  }
  const total = offsets.length * offsets.length;
  // 최소 유효 샘플 기준이 동결되지 않아 임의 임계값을 만들지 않는다.
  // 격자 전체가 프레임 안에 있을 때만 값을 만든다 (fail-closed).
  if (responses.length < total) return null;
  const value = median(responses);
  if (!Number.isFinite(value)) return null;
  return { value, clippedFrac: 0 };
}

export interface LocalVariationSample {
  /** 4분면 median L/a dispersion 합 (양수). 부호는 생산자가 붙인다. */
  dispersion: number;
  outlierFrac: number;
  clippedFrac: number;
}

/** SKIN-08 한쪽 볼 4분면 국소 변화 (현행 localVariationOf). */
export function localVariation(
  sampler: ImageSampler,
  frame: QFrame,
  center: QPoint,
): LocalVariationSample | null {
  const quads = [
    { x: center.x - 0.06, y: center.y - 0.06 },
    { x: center.x + 0.06, y: center.y - 0.06 },
    { x: center.x - 0.06, y: center.y + 0.06 },
    { x: center.x + 0.06, y: center.y + 0.06 },
  ].map((q) => roiStats(sampler, frame, q, 0.05));
  const valid = quads.filter((q): q is RoiStats => q != null);
  if (valid.length < 3) return null;
  const dispOf = (vals: number[]) => {
    const m = median(vals);
    return 1.4826 * median(vals.map((v) => Math.abs(v - m)));
  };
  return {
    dispersion:
      dispOf(valid.map((q) => q.medianLab[0])) +
      dispOf(valid.map((q) => q.medianLab[1])),
    outlierFrac: Math.max(...valid.map((q) => q.outlierFrac)),
    clippedFrac: Math.max(...valid.map((q) => q.clippedFrac)),
  };
}

export interface SkinLocalSampling {
  samples: SkinSample[];
  clippedFrac: number;
}

/**
 * SKIN-03/04 국소 patch 샘플링 (현행 skinRegions 선언 승계): 이마·양 볼·
 * 코 양옆·턱 타원 영역, step 0.016, 극단 명도·저명도 저채도 제외.
 * 판정 자체는 skin.ts analyzeSkinSamples가 소유한다.
 */
export function skinLocalSamples(
  sampler: ImageSampler,
  frame: QFrame,
  cheekIndexImgL: number,
  cheekIndexImgR: number,
): SkinLocalSampling | null {
  const cheekL = cheekCenter(frame, cheekIndexImgL);
  const cheekR = cheekCenter(frame, cheekIndexImgR);
  const nose = frame.q(1);
  const chin = frame.q(152);
  if (!cheekL || !cheekR || !nose || !chin) return null;
  const regions: { name: string; center: QPoint; rx: number; ry: number }[] = [
    { name: "forehead", center: { x: 0, y: -0.58 }, rx: 0.34, ry: 0.16 },
    { name: "cheekImageLeft", center: cheekL, rx: 0.2, ry: 0.24 },
    { name: "cheekImageRight", center: cheekR, rx: 0.2, ry: 0.24 },
    { name: "noseImageLeft", center: { x: nose.x - 0.17, y: nose.y - 0.05 }, rx: 0.09, ry: 0.16 },
    { name: "noseImageRight", center: { x: nose.x + 0.17, y: nose.y - 0.05 }, rx: 0.09, ry: 0.16 },
    { name: "chin", center: { x: 0, y: chin.y - 0.22 }, rx: 0.2, ry: 0.12 },
  ];
  const samples: SkinSample[] = [];
  let clipped = 0;
  let total = 0;
  const step = 0.016;
  for (const region of regions) {
    for (let dy = -region.ry; dy <= region.ry; dy += step) {
      for (let dx = -region.rx; dx <= region.rx; dx += step) {
        const ellipse = (dx / region.rx) ** 2 + (dy / region.ry) ** 2;
        if (ellipse > 1) continue;
        total++;
        const q = { x: region.center.x + dx, y: region.center.y + dy };
        const pt = frame.toPixel(q);
        const lab = sampler.labAtPixel(pt.x, pt.y);
        if (!lab) {
          clipped++;
          continue;
        }
        if (
          lab.L > 93 ||
          lab.L < 12 ||
          (lab.L < 30 && Math.abs(lab.a) < 6 && Math.abs(lab.b) < 10)
        ) {
          continue;
        }
        samples.push({ L: lab.L, a: lab.a, b: lab.b, region: region.name, x: q.x, y: q.y });
      }
    }
  }
  return { samples, clippedFrac: total ? clipped / total : 1 };
}

const OVAL_INDICES = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378,
  400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21,
  54, 103, 67, 109,
];

export interface HairBandSide {
  dark: number;
  total: number;
  /** band가 프레임 밖으로 잘렸는지 (선언: 잘림 시 unreliable). */
  clipped: boolean;
}

export interface HairBandSampling {
  imgL: HairBandSide;
  imgR: HairBandSide;
}

/**
 * HAIR-03 옆머리 band 한쪽씩 (현행 styleContext 선언 승계, 측면 분리):
 * 얼굴 box 옆 너비 16% band, y 구간 box 높이 15%~80%, step 3px,
 * 피부 HSL lightness보다 0.22 이상 어두운 픽셀 비율. 피부 기준·band·
 * 임계값은 현행 그대로이며 바꾸지 않는다. 피부 기준 확보 실패 시 null.
 */
export function hairBandSampling(
  sampler: ImageSampler,
  landmarks: readonly LandmarkPoint[],
): HairBandSampling | null {
  const w = sampler.width;
  const h = sampler.height;
  const pt = (i: number): QPoint | null => {
    const lm = landmarks[i];
    if (!lm || !Number.isFinite(lm.x) || !Number.isFinite(lm.y)) return null;
    return { x: lm.x * w, y: lm.y * h };
  };
  const ovalPoints = OVAL_INDICES.map(pt);
  if (ovalPoints.some((p) => p === null)) return null;
  const xs = ovalPoints.map((p) => p!.x);
  const ys = ovalPoints.map((p) => p!.y);
  const box = {
    x0: Math.min(...xs),
    x1: Math.max(...xs),
    y0: Math.min(...ys),
    y1: Math.max(...ys),
  };
  const faceW = box.x1 - box.x0;
  const faceH = box.y1 - box.y0;
  if (!(faceW > 0) || !(faceH > 0)) return null;

  const cheekA = pt(234);
  const cheekB = pt(454);
  if (!cheekA || !cheekB) return null;
  // 반전 입력에서도 이미지 기준 좌우로 피부 기준 box를 잡는다.
  const [cheekImgL, cheekImgR]: [QPoint, QPoint] =
    cheekA.x <= cheekB.x ? [cheekA, cheekB] : [cheekB, cheekA];
  const r = Math.max(4, faceW * 0.05);
  // 현행은 양 볼 median 색상의 평균 색상에서 HSL lightness를 구한다.
  const skinLightness = averageSkinLightness(sampler, cheekImgL, cheekImgR, faceW, r);
  if (skinLightness === null) return null;

  const band = faceW * 0.16;
  const yStart = box.y0 + faceH * 0.15;
  const yEnd = box.y0 + faceH * 0.8;
  const sampleSide = (rx0: number, rx1: number): HairBandSide => {
    const clipped = rx0 < 0 || rx1 > w || yStart < 0 || yEnd > h;
    let dark = 0;
    let total = 0;
    for (let y = Math.floor(yStart); y < yEnd; y += 3) {
      for (let x = Math.max(0, Math.floor(rx0)); x < Math.min(w, rx1); x += 3) {
        const rgb = sampler.rgbAtPixel(x, y);
        if (!rgb) continue;
        const lum = (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255;
        total++;
        if (lum < skinLightness - 0.22) dark++;
      }
    }
    return { dark, total, clipped };
  };
  return {
    imgL: sampleSide(box.x0 - band, box.x0 - 2),
    imgR: sampleSide(box.x1 + 2, box.x1 + band),
  };
}

function medianColor(
  sampler: ImageSampler,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): { r: number; g: number; b: number } | null {
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let y = Math.max(0, Math.floor(y0)); y < y1; y += 3) {
    for (let x = Math.max(0, Math.floor(x0)); x < x1; x += 3) {
      const rgb = sampler.rgbAtPixel(x, y);
      if (!rgb) continue;
      rs.push(rgb.r);
      gs.push(rgb.g);
      bs.push(rgb.b);
    }
  }
  if (rs.length < 12) return null;
  const med = (arr: number[]) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };
  return { r: med(rs), g: med(gs), b: med(bs) };
}

function averageSkinLightness(
  sampler: ImageSampler,
  cheekImgL: QPoint,
  cheekImgR: QPoint,
  faceW: number,
  r: number,
): number | null {
  const c1 = medianColor(
    sampler,
    cheekImgL.x + faceW * 0.1 - r,
    cheekImgL.y - r,
    cheekImgL.x + faceW * 0.1 + r,
    cheekImgL.y + r,
  );
  const c2 = medianColor(
    sampler,
    cheekImgR.x - faceW * 0.1 - r,
    cheekImgR.y - r,
    cheekImgR.x - faceW * 0.1 + r,
    cheekImgR.y + r,
  );
  const c =
    c1 && c2
      ? { r: (c1.r + c2.r) / 2, g: (c1.g + c2.g) / 2, b: (c1.b + c2.b) / 2 }
      : (c1 ?? c2);
  if (!c) return null;
  const max = Math.max(c.r, c.g, c.b) / 255;
  const min = Math.min(c.r, c.g, c.b) / 255;
  return (max + min) / 2;
}
