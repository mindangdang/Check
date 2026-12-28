/** 캔버스를 긴 변 1024px 이하 JPEG base64로 축소한다. */
export function canvasToJpegBase64(
  canvas: HTMLCanvasElement,
  maxEdge = 1024,
  quality = 0.85,
): { dataBase64: string; width: number; height: number } | null {
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(canvas, 0, 0, w, h);
  const url = out.toDataURL("image/jpeg", quality);
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  return { dataBase64: url.slice(comma + 1), width: w, height: h };
}
