/* ================================================================
 * Style ROI 색상 샘플링 (기기 내 처리, 사진 서버 미전송)
 *
 * Face ROI(정량 채점)와 분리해, 같은 촬영 이미지에서 입술·피부·
 * 상의 색상과 옆머리 존재 여부를 가볍게 샘플링한다. 착장이
 * 프레임에 없으면 outfit=null로 두고 추정하지 않는다.
 * 조명·자동 노출·화이트밸런스의 영향을 받으므로 색상 값은
 * 참고용 heuristic이다.
 * ================================================================ */

import type {
  HslSample,
  StyleColorContext,
} from "../../../server/src/shared/advisor";
import type { Landmark } from "./extract";

function rgbToHsl(r: number, g: number, b: number): HslSample {
  const safe = (v: number) =>
    Number.isFinite(v) ? Math.min(255, Math.max(0, v)) : 0;
  r = safe(r); g = safe(g); b = safe(b);
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let s = 0;
  if (d > 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  const hex =
    "#" +
    [r, g, b]
      .map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
  return { h, s, l, hex };
}

/** 영역의 중앙값 색상. 픽셀 수가 부족하면 null. */
function medianColor(
  data: Uint8ClampedArray,
  w: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): { r: number; g: number; b: number } | null {
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const step = 3;
  for (let y = Math.max(0, Math.floor(y0)); y < y1; y += step) {
    for (let x = Math.max(0, Math.floor(x0)); x < x1; x += step) {
      const i = (y * w + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r === undefined || g === undefined || b === undefined) continue;
      rs.push(r);
      gs.push(g);
      bs.push(b);
    }
  }
  if (rs.length < 12) return null;
  const med = (arr: number[]) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };
  return { r: med(rs), g: med(gs), b: med(bs) };
}

export function sampleStyleContext(
  canvas: HTMLCanvasElement,
  landmarks: Landmark[] | null,
  box: { x0: number; x1: number; y0: number; y1: number } | undefined,
): StyleColorContext {
  const empty: StyleColorContext = {
    lip: null,
    skin: null,
    outfit: null,
    outfitVisible: false,
    hairSideCoverage: null,
    hairVisible: false,
  };
  if (!landmarks || landmarks.length < 468 || !box) return empty;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return empty;
  const w = canvas.width;
  const h = canvas.height;
  let img: ImageData;
  try {
    img = ctx.getImageData(0, 0, w, h);
  } catch {
    return empty;
  }
  const data = img.data;
  const pt = (i: number) => {
    const lm = landmarks[i];
    return lm ? { x: lm.x * w, y: lm.y * h } : null;
  };
  const faceW = box.x1 - box.x0;
  const faceH = box.y1 - box.y0;

  // 입술: 윗입술(13)·아랫입술(14) 사이 중앙 영역
  const lipTop = pt(13);
  const lipBottom = pt(14);
  const mouthL = pt(61);
  const mouthR = pt(291);
  let lip: HslSample | null = null;
  if (lipTop && lipBottom && mouthL && mouthR) {
    const cx = (mouthL.x + mouthR.x) / 2;
    const cy = (lipTop.y + lipBottom.y) / 2;
    const rw = Math.abs(mouthR.x - mouthL.x) * 0.22;
    const rh = Math.max(3, Math.abs(lipBottom.y - lipTop.y) * 0.9);
    const c = medianColor(data, w, cx - rw, cy - rh, cx + rw, cy + rh);
    if (c) lip = rgbToHsl(c.r, c.g, c.b);
  }

  // 피부: 양쪽 볼 (광대 랜드마크 234/454 안쪽)
  const cheekR = pt(234);
  const cheekL = pt(454);
  let skin: HslSample | null = null;
  if (cheekR && cheekL) {
    const r = Math.max(4, faceW * 0.05);
    const c1 = medianColor(
      data, w,
      cheekR.x + faceW * 0.1 - r, cheekR.y - r,
      cheekR.x + faceW * 0.1 + r, cheekR.y + r,
    );
    const c2 = medianColor(
      data, w,
      cheekL.x - faceW * 0.1 - r, cheekL.y - r,
      cheekL.x - faceW * 0.1 + r, cheekL.y + r,
    );
    const c = c1 && c2
      ? { r: (c1.r + c2.r) / 2, g: (c1.g + c2.g) / 2, b: (c1.b + c2.b) / 2 }
      : (c1 ?? c2);
    if (c) skin = rgbToHsl(c.r, c.g, c.b);
  }

  // 상의: 턱 아래 영역이 프레임 안에 충분히 있을 때만 샘플링.
  // 목·피부와 구분하기 위해 턱에서 얼굴 높이의 35% 아래부터 본다.
  const chin = pt(152);
  let outfit: HslSample | null = null;
  let outfitVisible = false;
  if (chin) {
    const y0 = chin.y + faceH * 0.38;
    const y1 = Math.min(h, chin.y + faceH * 0.95);
    if (y1 - y0 > faceH * 0.18) {
      const cx = (box.x0 + box.x1) / 2;
      const c = medianColor(data, w, cx - faceW * 0.32, y0, cx + faceW * 0.32, y1);
      if (c) {
        const sample = rgbToHsl(c.r, c.g, c.b);
        // 피부와 거의 같은 색이면 목·맨살로 보고 착장으로 단정하지 않는다
        const skinLike =
          skin != null &&
          Math.abs(sample.l - skin.l) < 0.08 &&
          Math.abs(sample.h - skin.h) < 18 &&
          Math.abs(sample.s - skin.s) < 0.12;
        if (!skinLike) {
          outfit = sample;
          outfitVisible = true;
        }
      }
    }
  }

  // 옆머리: 얼굴 양옆 띠 영역에서 피부보다 확연히 어두운 픽셀 비율
  let hairSideCoverage: number | null = null;
  let hairVisible = false;
  if (skin) {
    const skinLum = skin.l;
    let dark = 0;
    let total = 0;
    const band = faceW * 0.16;
    const regions: [number, number][] = [
      [box.x0 - band, box.x0 - 2],
      [box.x1 + 2, box.x1 + band],
    ];
    for (const [rx0, rx1] of regions) {
      for (let y = Math.floor(box.y0 + faceH * 0.15); y < box.y0 + faceH * 0.8; y += 3) {
        for (let x = Math.max(0, Math.floor(rx0)); x < Math.min(w, rx1); x += 3) {
          const i = (y * w + x) * 4;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          if (r === undefined || g === undefined || b === undefined) continue;
          const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
          total++;
          if (lum < skinLum - 0.22) dark++;
        }
      }
    }
    if (total > 40) {
      hairSideCoverage = dark / total;
      hairVisible = hairSideCoverage > 0.18;
    }
  }

  return { lip, skin, outfit, outfitVisible, hairSideCoverage, hairVisible };
}

/**
 * Style ROI 크롭: 머리 전체·목선·어깨·상의 일부를 포함하도록 얼굴
 * 박스를 확장해 JPEG data URL로 만든다. Vision 분석 동의 시에만
 * 서버로 전송되며, 평소에는 기기 메모리에만 둔다.
 */
function clampedCrop(
  w: number,
  h: number,
  box: { x0: number; x1: number; y0: number; y1: number } | undefined,
  pad: { left: number; right: number; top: number; bottom: number },
): { x0: number; y0: number; cw: number; ch: number } {
  let x0 = 0;
  let y0 = 0;
  let x1 = w;
  let y1 = h;
  if (
    box &&
    [box.x0, box.x1, box.y0, box.y1].every((v) => Number.isFinite(v)) &&
    box.x1 > box.x0 && box.y1 > box.y0
  ) {
    const faceW = box.x1 - box.x0;
    const faceH = box.y1 - box.y0;
    x0 = Math.max(0, Math.min(w - 1, box.x0 - faceW * pad.left));
    x1 = Math.max(x0 + 1, Math.min(w, box.x1 + faceW * pad.right));
    y0 = Math.max(0, Math.min(h - 1, box.y0 - faceH * pad.top));
    y1 = Math.max(y0 + 1, Math.min(h, box.y1 + faceH * pad.bottom));
  }
  return {
    x0: Math.floor(x0),
    y0: Math.floor(y0),
    cw: Math.max(1, Math.round(x1 - x0)),
    ch: Math.max(1, Math.round(y1 - y0)),
  };
}
function roiDataUrl(
  canvas: HTMLCanvasElement,
  box: { x0: number; x1: number; y0: number; y1: number } | undefined,
  maxDim: number,
  pad: { left: number; right: number; top: number; bottom: number },
  quality: number,
): string {
  const w = canvas.width;
  const h = canvas.height;
  const { x0, y0, cw, ch } = clampedCrop(w, h, box, pad);
  const cappedMaxDim = Number.isFinite(maxDim)
    ? Math.max(64, Math.min(1024, maxDim))
    : 768;
  const scale = Math.min(1, cappedMaxDim / Math.max(cw, ch));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(cw * scale));
  out.height = Math.max(1, Math.round(ch * scale));
  const ctx = out.getContext("2d");
  if (!ctx) return canvas.toDataURL("image/jpeg", quality);
  ctx.drawImage(canvas, x0, y0, cw, ch, 0, 0, out.width, out.height);
  return out.toDataURL("image/jpeg", quality);
}

export function styleRoiDataUrl(
  canvas: HTMLCanvasElement,
  box: { x0: number; x1: number; y0: number; y1: number } | undefined,
  maxDim = 768,
): string {
  return roiDataUrl(
    canvas, box, maxDim,
    { left: 0.55, right: 0.55, top: 0.45, bottom: 0.85 },
    0.82,
  );
}

/** Face ROI 크롭: 얼굴 중심 확대. Vision 동의 시 Style ROI와 함께 전송된다. */
export function faceRoiDataUrl(
  canvas: HTMLCanvasElement,
  box: { x0: number; x1: number; y0: number; y1: number } | undefined,
  maxDim = 640,
): string {
  return roiDataUrl(
    canvas, box, maxDim,
    { left: 0.18, right: 0.18, top: 0.18, bottom: 0.12 },
    0.85,
  );
}
