import { describe, expect, it } from "vitest";
import { downscaleImage, pngIsWhole } from "../image-data";

/** A minimal PNG's bytes: signature, then IHDR, IDAT and IEND chunks (CRCs not checked here). */
function chunk(type: string, data: number[]): number[] {
  const n = data.length;
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0];
}
const PNG = [137, 80, 78, 71, 13, 10, 26, 10, ...chunk("IHDR", new Array(13).fill(1)), ...chunk("IDAT", [1, 2, 3]), ...chunk("IEND", [])];
const url = (bytes: number[]) => `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;

describe("image data (in-memory backend, r3-f8)", () => {
  it("a PNG must be whole to its IEND chunk", () => {
    expect(pngIsWhole(Uint8Array.from(PNG))).toBe(true);
    for (const cut of [1, 4, 12, 20]) expect(pngIsWhole(Uint8Array.from(PNG.slice(0, PNG.length - cut)))).toBe(false);
    expect(pngIsWhole(Uint8Array.from([...PNG, 0]))).toBe(false);
    expect(pngIsWhole(Uint8Array.from([1, 2, 3]))).toBe(false);
  });

  it("refuses a cut PNG; anything else passes where images can't be decoded", async () => {
    await expect(downscaleImage({ dataURL: url(PNG.slice(0, PNG.length - 4)), width: 1, height: 1 }, 1024)).rejects.toThrow(/could not be read/);
    const whole = { dataURL: url(PNG), width: 1, height: 1 };
    expect(await downscaleImage(whole, 1024)).toEqual(whole);
    const fake = { dataURL: "data:image/png;base64,AA==", width: 4, height: 4 };
    expect(await downscaleImage(fake, 1024)).toEqual(fake);
  });
});
