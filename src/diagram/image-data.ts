// @test-skip: browser canvas glue for the in-memory backend; exercised by the Prompt image E2E specs.
/**
 * Downscales an image in the browser, as `stored_png` does natively (ADR 048):
 * a PNG of at most `max` px on its longest side, never upscaled. Used by the
 * in-memory backend, which stands in for the native side in the browser build.
 */
import type { StoredImageData } from "./types";

export async function downscaleImage(image: StoredImageData, max: number): Promise<StoredImageData> {
  const longest = Math.max(image.width, image.height);
  if (longest <= max && image.dataURL.startsWith("data:image/png")) return image;
  const img = new Image();
  img.src = image.dataURL;
  await img.decode();
  const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")!.drawImage(img, 0, 0, width, height);
  return { dataURL: canvas.toDataURL("image/png"), width, height };
}
