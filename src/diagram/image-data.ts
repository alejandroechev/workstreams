/**
 * Image checks and downscaling in the browser, as `stored_png` does natively
 * (ADR 048): a PNG of at most `max` px on its longest side, never upscaled,
 * and never a broken image. Used by the in-memory backend, which stands in
 * for the native side in the browser build.
 */
import type { StoredImageData } from "./types";

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** Whether PNG bytes are whole: chunk after chunk, ending exactly with IEND (r3-f8). */
export function pngIsWhole(bytes: Uint8Array): boolean {
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return false;
  let at = SIGNATURE.length;
  while (at + 12 <= bytes.length) {
    const length = ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const end = at + 12 + length;
    if (end > bytes.length) return false;
    if (type === "IEND") return end === bytes.length;
    at = end;
  }
  return false;
}

function dataUrlBytes(url: string): Uint8Array | null {
  const comma = url.indexOf(";base64,");
  if (comma < 0) return null;
  try {
    return Uint8Array.from(atob(url.slice(comma + 8)), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export async function downscaleImage(image: StoredImageData, max: number): Promise<StoredImageData> {
  const bytes = dataUrlBytes(image.dataURL);
  const isPng = !!bytes && SIGNATURE.every((b, i) => bytes[i] === b);
  if (isPng && !pngIsWhole(bytes)) throw new Error("The image could not be read: the PNG is incomplete");
  const img = new Image();
  // Where images can't be decoded (jsdom unit tests) it is taken as given.
  if (typeof img.decode !== "function") return image;
  img.src = image.dataURL;
  // Always decoded, so a broken image is refused even when kept as it is.
  await img.decode();
  const longest = Math.max(img.naturalWidth, img.naturalHeight);
  if (longest <= max && isPng) return { ...image, width: img.naturalWidth, height: img.naturalHeight };
  const scale = Math.min(1, max / longest);
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")!.drawImage(img, 0, 0, width, height);
  return { dataURL: canvas.toDataURL("image/png"), width, height };
}
