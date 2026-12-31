import { peerLabel } from "../../server/src/shared/peer";
// 공유 카드 생성 (canvas) + Web Share fallback.
//
// 규격은 server/src/shared/production.ts의 SHARE_CARD_SPECS가 정본이다:
//   story-9x16  1080x1920 (인스타 스토리)
//   square-1x1  1080x1080 (피드)
// 기존 App.tsx 인라인 카드(1080x1350, 4:5)와 별개 모듈이다. App 연결은
// 포맷 선택 UI가 정해질 때 makeShareCard를 이 모듈로 교체하면 된다.
//
// 정책:
// - 얼굴 사진은 includePhoto=true이고 사진 URL이 있을 때만 그린다.
//   기본은 사진 없는 카드다 (공유 시 얼굴 노출은 명시 선택).
// - 사진 로드 실패 시 사진 없는 카드로 폴백한다 (공유 자체는 막지 않음).
// - Web Share(canShare files) 불가/실패 시 다운로드로 폴백한다.
//   사용자 취소(AbortError)는 폴백하지 않고 cancelled로 보고한다.
// - 사진 원본은 기기 안에서만 canvas에 그려지고 서버로 가지 않는다.

import {
  normalizeShareCardInput,
  resolveShareCardSpec,
  type ShareCardFormat,
  type ShareCardInput,
  type ShareCardSpec,
} from "../../server/src/shared/production";

export type { ShareCardFormat, ShareCardInput, ShareCardSpec };

export interface ShareCardTheme {
  background: string;
  ink: string;
  sub: string;
  accent: string;
}

export const SHARE_CARD_THEMES: Record<"light" | "dark", ShareCardTheme> = {
  light: {
    background: "#fafafa",
    ink: "#171717",
    sub: "#6b6b6b",
    accent: "#e5322d",
  },
  dark: {
    background: "#171717",
    ink: "#f5f5f5",
    sub: "#a3a3a3",
    accent: "#e5322d",
  },
};

/** cover-crop: 대상 rect를 가득 채우는 원본 crop 영역을 계산한다. */
export function coverCropRect(
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): { sx: number; sy: number; sw: number; sh: number } {
  if (srcWidth <= 0 || srcHeight <= 0 || dstWidth <= 0 || dstHeight <= 0) {
    return { sx: 0, sy: 0, sw: Math.max(0, srcWidth), sh: Math.max(0, srcHeight) };
  }
  const scale = Math.max(dstWidth / srcWidth, dstHeight / srcHeight);
  const sw = dstWidth / scale;
  const sh = dstHeight / scale;
  return {
    sx: (srcWidth - sw) / 2,
    // 얼굴은 보통 상단에 있으므로 세로 crop은 위쪽 35% 지점을 중심으로 둔다.
    sy: Math.max(0, Math.min(srcHeight - sh, (srcHeight - sh) * 0.35)),
    sw,
    sh,
  };
}

/**
 * 텍스트를 maxWidth 안에 들어가는 줄들로 나눈다 (한국어 문자 단위 wrap).
 * measure는 ctx.measureText(text).width 같은 측정 함수 (테스트 주입 가능).
 */
export function wrapShareText(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
  maxLines = 2,
): string[] {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return [];
  const lines: string[] = [];
  let current = "";
  for (const ch of trimmed) {
    const next = current + ch;
    if (current && measure(next) > maxWidth) {
      lines.push(current.trim());
      current = ch.trimStart();
      if (lines.length === maxLines) break;
    } else {
      current = next;
    }
  }
  if (lines.length < maxLines && current.trim()) lines.push(current.trim());
  // 잘려나간 내용이 있으면 마지막 줄 끝에 …를 붙인다.
  const joined = lines.join(" ").replace(/\s+/g, "");
  if (joined.length < trimmed.replace(/\s+/g, "").length && lines.length > 0) {
    let last = lines[lines.length - 1]!;
    while (last && measure(`${last}…`) > maxWidth) last = last.slice(0, -1);
    lines[lines.length - 1] = `${last}…`;
  }
  return lines;
}

function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

export interface CreateShareCardOptions {
  format?: ShareCardFormat;
  /** includePhoto일 때만 사용. data URL 또는 same-origin URL. */
  photoUrl?: string | null;
  theme?: "light" | "dark";
}

/**
 * 공유 카드 PNG Blob을 만든다. 입력이 무효(점수 범위 밖 등)거나
 * canvas를 쓸 수 없으면 null.
 */
export async function createShareCardBlob(
  input: ShareCardInput,
  options: CreateShareCardOptions = {},
): Promise<Blob | null> {
  const normalized = normalizeShareCardInput(input);
  if (!normalized) return null;
  const spec = resolveShareCardSpec(options.format);
  const theme = SHARE_CARD_THEMES[options.theme ?? "light"];
  const { width: W, height: H } = spec;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, W, H);

  let hasPhoto = false;
  if (normalized.includePhoto && options.photoUrl) {
    const img = await loadImage(options.photoUrl);
    if (img && img.naturalWidth > 0) {
      const px = spec.photoArea.x * W;
      const py = spec.photoArea.y * H;
      const pw = spec.photoArea.width * W;
      const ph = spec.photoArea.height * H;
      const crop = coverCropRect(img.naturalWidth, img.naturalHeight, pw, ph);
      ctx.save();
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(px, py, pw, ph, 36);
      } else {
        ctx.rect(px, py, pw, ph);
      }
      ctx.clip();
      ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, px, py, pw, ph);
      ctx.restore();
      hasPhoto = true;
    }
  }

  const maxTextWidth = W - spec.safeMargin.side * 2;
  const measure = (s: string) => ctx.measureText(s).width;
  let y = (hasPhoto ? spec.textStartY.withPhoto : spec.textStartY.withoutPhoto) * H;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";

  ctx.fillStyle = theme.sub;
  ctx.font = "600 36px sans-serif";
  const heading = normalized.peerHistory ? "기록 느좋력 · 현재 분포 기준" : "오늘 느좋력";
  const title = normalized.peerPercent == null ? heading : `${heading} · ${peerLabel(normalized.peerPercent)}`;
  ctx.fillText(title, W / 2, y, maxTextWidth);
  y += 190;

  ctx.fillStyle = theme.ink;
  ctx.font = "800 190px sans-serif";
  ctx.fillText(`${normalized.score}점`, W / 2, y);
  y += 96;

  if (normalized.verdict) {
    ctx.font = "800 54px sans-serif";
    for (const line of wrapShareText(normalized.verdict, maxTextWidth, measure, 2)) {
      ctx.fillText(line, W / 2, y);
      y += 68;
    }
    y += 8;
  }

  ctx.fillStyle = theme.sub;
  ctx.font = "500 36px sans-serif";
  for (const text of [normalized.summary, normalized.forecastHeadline]) {
    if (!text) continue;
    for (const line of wrapShareText(text, maxTextWidth, measure, 2)) {
      ctx.fillText(line, W / 2, y);
      y += 50;
    }
    y += 6;
  }

  // 브랜드는 하단 안전 영역 위에 고정한다 (스토리 입력창 침범 방지).
  ctx.fillStyle = theme.accent;
  ctx.font = "700 34px sans-serif";
  ctx.fillText("외모체크", W / 2, H - spec.safeMargin.bottom + 80);

  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), spec.mimeType);
  });
}

export type ShareOutcome =
  | "shared"
  | "downloaded"
  | "cancelled"
  | "failed";

export interface ShareCardResult {
  outcome: ShareOutcome;
  format: ShareCardFormat;
  photoIncluded: boolean;
}

function downloadBlob(blob: Blob, fileName: string): boolean {
  try {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    return true;
  } catch {
    return false;
  }
}

/**
 * 카드를 만들어 공유한다.
 * Web Share 파일 공유 가능 → 공유 시트. 불가/실패 → 다운로드 폴백.
 * 사용자 취소는 cancelled (다운로드로 되돌리지 않는다).
 */
export async function shareShareCard(
  input: ShareCardInput,
  options: CreateShareCardOptions & { title?: string; text?: string } = {},
): Promise<ShareCardResult> {
  const spec = resolveShareCardSpec(options.format);
  const photoIncluded = input.includePhoto === true && Boolean(options.photoUrl);
  const blob = await createShareCardBlob(input, options);
  if (!blob) {
    return { outcome: "failed", format: spec.format, photoIncluded };
  }
  const file = new File([blob], spec.fileName, { type: spec.mimeType });
  const nav = navigator as Navigator & {
    canShare?: (data: { files: File[] }) => boolean;
    share?: (data: {
      files: File[];
      title?: string;
      text?: string;
    }) => Promise<void>;
  };
  if (typeof nav.share === "function" && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({
        files: [file],
        title: options.title ?? `오늘 느좋력 ${Math.round(input.score)}점`,
        text: options.text ?? input.verdict,
      });
      return { outcome: "shared", format: spec.format, photoIncluded };
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        return { outcome: "cancelled", format: spec.format, photoIncluded };
      }
      // 그 외 실패는 다운로드로 폴백한다.
    }
  }
  const ok = downloadBlob(blob, spec.fileName);
  return {
    outcome: ok ? "downloaded" : "failed",
    format: spec.format,
    photoIncluded,
  };
}

/** 다운로드 전용 경로 (공유 시트 없이 저장만). */
export async function downloadShareCard(
  input: ShareCardInput,
  options: CreateShareCardOptions = {},
): Promise<ShareCardResult> {
  const spec = resolveShareCardSpec(options.format);
  const photoIncluded = input.includePhoto === true && Boolean(options.photoUrl);
  const blob = await createShareCardBlob(input, options);
  if (!blob) return { outcome: "failed", format: spec.format, photoIncluded };
  const ok = downloadBlob(blob, spec.fileName);
  return {
    outcome: ok ? "downloaded" : "failed",
    format: spec.format,
    photoIncluded,
  };
}
