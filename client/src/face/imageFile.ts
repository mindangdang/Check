/* 사진 파일 → canvas (기기 안에서만 처리, EXIF 방향 보정).
 * 실시간 카메라와 독립된 입력 경로다: getUserMedia 성공 여부나
 * video element 존재에 의존하지 않는다. */

export type ImageFormat =
  | "jpeg"
  | "png"
  | "heic"
  | "heif"
  | "webp"
  | "gif"
  | "unknown";

/** 파일 헤더 바이트로 형식을 판별한다(MIME 타입이 비어 있는 인앱
 * 브라우저·카메라 앱 촬영 파일 대응). */
export function sniffImageFormat(bytes: Uint8Array): ImageFormat {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return "gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }
  // ISO-BMFF: bytes 4..8 == "ftyp", brand at 8..12
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    if (["heic", "heix", "hevc", "heim", "heis", "hevm", "hevs"].includes(brand)) {
      return "heic";
    }
    if (["mif1", "mif2", "msf1", "heif"].includes(brand)) return "heif";
  }
  return "unknown";
}

export class ImageDecodeError extends Error {
  readonly format: ImageFormat;
  constructor(format: ImageFormat) {
    super(`image decode failed (${format})`);
    this.name = "ImageDecodeError";
    this.format = format;
  }
}

export interface ImageInputInfo {
  source: "native-capture" | "photo-library" | "live-camera" | "unknown";
  format: ImageFormat;
  mimeType: string;
  fileBytes: number;
  decodeOk: boolean;
  normalizedWidth: number | null;
  normalizedHeight: number | null;
  inferenceOk: boolean | null;
  /** EXIF 촬영일 (YYYY-MM-DD). 없으면 날짜 불명 — 오늘 기록 자동 반영 금지 */
  capturedDateKey: string | null;
}

/** JPEG EXIF DateTimeOriginal(0x9003)/DateTime(0x0132)에서 촬영일을
 * 읽는다. 최소 파서: APP1 Exif → TIFF IFD0/ExifIFD만 순회한다.
 * 실패하면 null (날짜 불명 취급). */
export function parseExifDateKey(bytes: Uint8Array): string | null {
  try {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let off = 2;
    while (off + 4 <= bytes.length) {
      if (bytes[off] !== 0xff) return null;
      const marker = bytes[off + 1] ?? 0;
      const len = ((bytes[off + 2] ?? 0) << 8) | (bytes[off + 3] ?? 0);
      if (len < 2) return null;
      if (marker === 0xe1 && off + 10 <= bytes.length) {
        const sig = String.fromCharCode(...bytes.slice(off + 4, off + 10));
        if (sig === "Exif\0\0") {
          return parseTiffDate(bytes, off + 10);
        }
      }
      if (marker === 0xda) break; // SOS 이후는 스캔 데이터
      off += 2 + len;
    }
    return null;
  } catch {
    return null;
  }
}

function parseTiffDate(bytes: Uint8Array, tiff: number): string | null {
  const le = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
  const be = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
  if (!le && !be) return null;
  const u16 = (o: number) =>
    le
      ? (bytes[o] ?? 0) | ((bytes[o + 1] ?? 0) << 8)
      : ((bytes[o] ?? 0) << 8) | (bytes[o + 1] ?? 0);
  const u32 = (o: number) =>
    le
      ? ((bytes[o] ?? 0) |
          ((bytes[o + 1] ?? 0) << 8) |
          ((bytes[o + 2] ?? 0) << 16) |
          ((bytes[o + 3] ?? 0) << 24)) >>>
        0
      : (((bytes[o] ?? 0) << 24) |
          ((bytes[o + 1] ?? 0) << 16) |
          ((bytes[o + 2] ?? 0) << 8) |
          (bytes[o + 3] ?? 0)) >>>
        0;
  const readAscii = (entry: number, count: number): string => {
    const valueOff = count <= 4 ? entry + 8 : tiff + u32(entry + 8);
    let out = "";
    for (let i = 0; i < count && valueOff + i < bytes.length; i++) {
      const ch = bytes[valueOff + i] ?? 0;
      if (ch === 0) break;
      out += String.fromCharCode(ch);
    }
    return out;
  };
  const scanIfd = (ifdOff: number, depth: number): string | null => {
    if (depth > 2 || tiff + ifdOff + 2 > bytes.length) return null;
    const count = u16(tiff + ifdOff);
    let exifIfd: number | null = null;
    for (let i = 0; i < count; i++) {
      const entry = tiff + ifdOff + 2 + i * 12;
      if (entry + 12 > bytes.length) break;
      const tag = u16(entry);
      const type = u16(entry + 2);
      const num = u32(entry + 4);
      if ((tag === 0x9003 || tag === 0x0132) && type === 2) {
        const text = readAscii(entry, num);
        const m = /^(\d{4}):(\d{2}):(\d{2})/.exec(text);
        if (m) return `${m[1]}-${m[2]}-${m[3]}`;
      }
      if (tag === 0x8769) exifIfd = u32(entry + 8);
    }
    return exifIfd != null ? scanIfd(exifIfd, depth + 1) : null;
  };
  return scanIfd(u32(tiff + 4), 0);
}

// 사진은 작은 얼굴 확대·재검출 여지를 위해 긴 변 1600px까지 유지하고
// 그 이상은 다운샘플링한다 (카메라 캡처는 별도로 900px).
const MAX_EDGE = 1600;
/** 디코딩 전 파일 크기 상한. 고해상도 원본을 무제한 디코딩하면
 * 모바일 브라우저 메모리를 소진하므로, 상한 초과는 디코딩하지 않는다. */
export const MAX_IMAGE_FILE_BYTES = 32 * 1024 * 1024;
const DECODE_TIMEOUT_MS = 20000;

export function loadImageFileWithInfo(
  file: File,
  source: ImageInputInfo["source"] = "unknown",
): Promise<{ canvas: HTMLCanvasElement; info: ImageInputInfo }> {
  return new Promise((resolve, reject) => {
    let done = false;
    const info: ImageInputInfo = {
      source,
      format: "unknown",
      mimeType: file.type || "unknown",
      fileBytes: file.size,
      decodeOk: false,
      normalizedWidth: null,
      normalizedHeight: null,
      inferenceOk: null,
      capturedDateKey: null,
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ok = (canvas: HTMLCanvasElement) => {
      if (!done) {
        done = true;
        if (timer) clearTimeout(timer);
        info.decodeOk = true;
        info.normalizedWidth = canvas.width;
        info.normalizedHeight = canvas.height;
        resolve({ canvas, info });
      }
    };
    const fail = () => {
      if (!done) {
        done = true;
        if (timer) clearTimeout(timer);
        reject(new ImageDecodeError(info.format));
      }
    };
    const draw = (sourceImg: CanvasImageSource, w: number, h: number) => {
      if (!w || !h) {
        fail();
        return;
      }
      // 고해상도 모바일 사진의 메모리 사용을 제한한다(긴 변 900px)
      const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(w * scale));
      c.height = Math.max(1, Math.round(h * scale));
      const ctx = c.getContext("2d");
      if (!ctx) {
        fail();
        return;
      }
      ctx.drawImage(sourceImg, 0, 0, c.width, c.height);
      ok(c);
    };
    const fallback = () => {
      if (done) return;
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        // Image 요소는 EXIF 방향을 기본 적용하는 브라우저가 대부분이나
        // 보장되지 않으므로, 주 경로는 createImageBitmap(from-image)다.
        draw(img, img.naturalWidth, img.naturalHeight);
        URL.revokeObjectURL(url);
        img.onload = null;
        img.onerror = null;
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        img.onload = null;
        img.onerror = null;
        fail();
      };
      img.src = url;
    };
    const decode = () => {
      if (typeof window.createImageBitmap === "function") {
        // imageOrientation: EXIF 방향을 반영해 정규화한다
        createImageBitmap(file, { imageOrientation: "from-image" })
          .then((bmp) => {
            draw(bmp, bmp.width, bmp.height);
            bmp.close();
          })
          .catch(fallback);
      } else fallback();
    };
    if (!Number.isFinite(file.size) || file.size <= 0 || file.size > MAX_IMAGE_FILE_BYTES) {
      fail();
      return;
    }
    // 형식 판별은 decode를 막지 않는다(실패 시 안내 문구 구분용)
    file
      .slice(0, 256 * 1024)
      .arrayBuffer()
      .then((buf) => {
        const bytes = new Uint8Array(buf);
        info.format = sniffImageFormat(bytes);
        info.capturedDateKey = parseExifDateKey(bytes);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!done) decode();
      });
    timer = setTimeout(fail, DECODE_TIMEOUT_MS);
  });
}

export function loadImageFile(file: File): Promise<HTMLCanvasElement> {
  return loadImageFileWithInfo(file).then((r) => r.canvas);
}

/** decode 실패 시 형식별 사용자 안내 */
export function decodeFailureMessage(format: ImageFormat): string {
  if (format === "heic" || format === "heif") {
    return "이 HEIC 사진은 이 브라우저에서 열 수 없어요. 사진 앱에서 JPG로 내보내거나, 카메라 앱 촬영·다른 사진으로 시도해주세요.";
  }
  return "이 사진은 브라우저에서 열 수 없어요. JPG·PNG·WebP 사진으로 시도해주세요.";
}
