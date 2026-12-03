import { describe, it, expect, vi } from "vitest";
import { parseFilter, filterPixels, installCanvasFilterShim } from "../canvas-filter-shim";

const px = (...rgba: number[]) => new Uint8ClampedArray(rgba);

describe("parseFilter", () => {
  it("reads Excalidraw's image filter", () => {
    expect(parseFilter("invert(100%) hue-rotate(180deg) saturate(1.25)")).toEqual([
      { fn: "invert", amount: 1 },
      { fn: "hue-rotate", amount: 180 },
      { fn: "saturate", amount: 1.25 },
    ]);
  });

  it("treats none, empty and unknown functions as no filter", () => {
    expect(parseFilter("none")).toEqual([]);
    expect(parseFilter("")).toEqual([]);
    expect(parseFilter("blur(4px)")).toEqual([]);
  });

  it("converts angle units to degrees", () => {
    expect(parseFilter("hue-rotate(0.5turn)")[0].amount).toBeCloseTo(180);
    expect(parseFilter(`hue-rotate(${Math.PI}rad)`)[0].amount).toBeCloseTo(180);
  });
});

describe("filterPixels", () => {
  it("inverts and leaves alpha alone", () => {
    const d = px(255, 0, 10, 77);
    filterPixels(d, parseFilter("invert(100%)"));
    expect(Array.from(d)).toEqual([0, 255, 245, 77]);
  });

  it("undoes the dark-mode canvas filter for black and white", () => {
    // Excalidraw's image filter followed by the board's CSS filter must land
    // close to the original colour.
    const roundTrip = (r: number, g: number, b: number) => {
      const d = px(r, g, b, 255);
      filterPixels(d, parseFilter("invert(100%) hue-rotate(180deg) saturate(1.25)"));
      filterPixels(d, parseFilter("invert(93%) hue-rotate(180deg)"));
      return Array.from(d.slice(0, 3));
    };
    expect(Math.min(...roundTrip(255, 255, 255))).toBeGreaterThan(230);
    expect(Math.max(...roundTrip(0, 0, 0))).toBeLessThan(25);
    const [r, g, b] = roundTrip(41, 160, 63);
    expect(g).toBeGreaterThan(r + 60);
    expect(g).toBeGreaterThan(b + 60);
  });
});

function fakeProto() {
  const drawn: unknown[][] = [];
  const proto = {
    save: vi.fn(),
    restore: vi.fn(),
    drawImage(this: unknown, ...args: unknown[]) {
      drawn.push(args);
    },
  };
  return { proto, drawn };
}

describe("installCanvasFilterShim", () => {
  it("does nothing where the browser supports the canvas filter", () => {
    const proto = { filter: "none", drawImage: vi.fn() };
    expect(installCanvasFilterShim(proto as never, () => null)).toBe(false);
  });

  it("draws a filtered copy of an image only while a filter is set", () => {
    const { proto, drawn } = fakeProto();
    const filtered = { filtered: true };
    const filterImage = vi.fn(() => filtered as never);
    expect(installCanvasFilterShim(proto as never, filterImage)).toBe(true);
    const ctx = Object.create(proto) as { filter: string; drawImage(...a: unknown[]): void };
    const img = { img: true };

    ctx.drawImage(img, 1, 2, 3, 4);
    ctx.filter = "invert(100%)";
    ctx.drawImage(img, 1, 2, 3, 4);
    ctx.filter = "none";
    ctx.drawImage(img, 1, 2);

    expect(drawn).toEqual([[img, 1, 2, 3, 4], [filtered, 1, 2, 3, 4], [img, 1, 2]]);
    expect(filterImage).toHaveBeenCalledTimes(1);
    expect(ctx.filter).toBe("none");
  });

  it("falls back to the original image when it cannot be filtered", () => {
    const { proto, drawn } = fakeProto();
    installCanvasFilterShim(proto as never, () => null);
    const ctx = Object.create(proto) as { filter: string; drawImage(...a: unknown[]): void };
    ctx.filter = "invert(100%)";
    ctx.drawImage("src", 0, 0);
    expect(drawn).toEqual([["src", 0, 0]]);
  });

  it("restores the filter with the rest of the context state", () => {
    const { proto } = fakeProto();
    const { save, restore } = proto;
    installCanvasFilterShim(proto as never, () => null);
    const ctx = Object.create(proto) as { filter: string; save(): void; restore(): void };
    ctx.save();
    ctx.filter = "invert(100%)";
    ctx.save();
    ctx.filter = "saturate(2)";
    ctx.restore();
    expect(ctx.filter).toBe("invert(100%)");
    ctx.restore();
    expect(ctx.filter).toBe("none");
    ctx.restore();
    expect(ctx.filter).toBe("none");
    expect(save).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenCalledTimes(3);
  });

  it("keeps each context's filter separate", () => {
    const { proto } = fakeProto();
    installCanvasFilterShim(proto as never, () => null);
    const a = Object.create(proto) as { filter: string };
    const b = Object.create(proto) as { filter: string };
    a.filter = "invert(100%)";
    expect(b.filter).toBe("none");
  });
});
