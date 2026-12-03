/**
 * A narrow stand-in for the canvas `context.filter`, which WebKit (the macOS
 * app) leaves disabled. Excalidraw's dark mode inverts the whole board with a
 * CSS filter and sets `context.filter` to un-invert images; without it every
 * image shows inverted (ADR 048).
 *
 * Only images are filtered: while a filter is set, `drawImage` draws a cached,
 * pre-filtered copy of the source. Every other canvas call stays native, so
 * nothing else in the app (terminals, editors, the rest of the board) is
 * touched.
 */

export type FilterOp = { fn: "invert" | "hue-rotate" | "saturate" | "grayscale" | "brightness" | "contrast"; amount: number };

type Proto = { save?(): void; restore?(): void; drawImage(...args: unknown[]): void };
export type FilterImage = (source: unknown, filter: string) => CanvasImageSource | null;

const FNS = new Set<FilterOp["fn"]>(["invert", "hue-rotate", "saturate", "grayscale", "brightness", "contrast"]);

function amountOf(fn: FilterOp["fn"], raw: string): number {
  const v = parseFloat(raw);
  if (Number.isNaN(v)) return fn === "hue-rotate" ? 0 : 1;
  if (fn === "hue-rotate") {
    if (raw.endsWith("turn")) return v * 360;
    if (raw.endsWith("grad")) return v * 0.9;
    if (raw.endsWith("rad")) return (v * 180) / Math.PI;
    return v;
  }
  return raw.trim().endsWith("%") ? v / 100 : v;
}

/** The supported functions of a CSS filter string, in order. Unknown ones are skipped. */
export function parseFilter(filter: string): FilterOp[] {
  const ops: FilterOp[] = [];
  for (const [, name, arg] of filter.matchAll(/([a-z-]+)\(([^)]*)\)/gi)) {
    const fn = name.toLowerCase() as FilterOp["fn"];
    if (FNS.has(fn)) ops.push({ fn, amount: amountOf(fn, arg.trim()) });
  }
  return ops;
}

type M3 = number[];

function saturateMatrix(s: number): M3 {
  return [
    0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s,
    0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s,
    0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s,
  ];
}

function hueMatrix(deg: number): M3 {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [
    0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
    0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283,
    0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
  ];
}

const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * Applies the filter functions to RGBA bytes in place, in sRGB, one function
 * after another with clamping between them (Filter Effects spec).
 */
export function filterPixels(data: Uint8ClampedArray, ops: FilterOp[]): void {
  const steps = ops.map((op): ((rgb: number[]) => void) => {
    const a = op.amount;
    switch (op.fn) {
      case "invert":
        return (p) => { for (let i = 0; i < 3; i++) p[i] = p[i] * (1 - a) + (1 - p[i]) * a; };
      case "brightness":
        return (p) => { for (let i = 0; i < 3; i++) p[i] = p[i] * a; };
      case "contrast":
        return (p) => { for (let i = 0; i < 3; i++) p[i] = (p[i] - 0.5) * a + 0.5; };
      default: {
        const m = op.fn === "hue-rotate" ? hueMatrix(a) : saturateMatrix(op.fn === "grayscale" ? 1 - Math.min(1, a) : a);
        return (p) => {
          const [r, g, b] = p;
          p[0] = m[0] * r + m[1] * g + m[2] * b;
          p[1] = m[3] * r + m[4] * g + m[5] * b;
          p[2] = m[6] * r + m[7] * g + m[8] * b;
        };
      }
    }
  });
  const p = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    p[0] = data[i] / 255;
    p[1] = data[i + 1] / 255;
    p[2] = data[i + 2] / 255;
    for (const step of steps) {
      step(p);
      p[0] = clamp(p[0]);
      p[1] = clamp(p[1]);
      p[2] = clamp(p[2]);
    }
    data[i] = Math.round(p[0] * 255);
    data[i + 1] = Math.round(p[1] * 255);
    data[i + 2] = Math.round(p[2] * 255);
  }
}

const cache = new WeakMap<object, Map<string, HTMLCanvasElement | null>>();

/**
 * A filtered copy of a loaded image, cached per image and filter. Returns
 * null for sources it cannot read (not decoded yet, other canvases, or
 * cross-origin pixels), which are then drawn unfiltered.
 */
export const filterImage: FilterImage = (source, filter) => {
  const isImg = typeof HTMLImageElement !== "undefined" && source instanceof HTMLImageElement;
  const isBitmap = typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap;
  if (!isImg && !isBitmap) return null;
  const w = isImg ? source.naturalWidth : (source as ImageBitmap).width;
  const h = isImg ? source.naturalHeight : (source as ImageBitmap).height;
  if (!w || !h) return null;
  let byFilter = cache.get(source as object);
  if (byFilter?.has(filter)) return byFilter.get(filter)!;
  let out: HTMLCanvasElement | null = null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext("2d");
    if (g) {
      g.drawImage(source as CanvasImageSource, 0, 0);
      const img = g.getImageData(0, 0, w, h);
      filterPixels(img.data, parseFilter(filter));
      g.putImageData(img, 0, 0);
      out = canvas;
    }
  } catch {
    out = null;
  }
  if (!byFilter) cache.set(source as object, (byFilter = new Map()));
  byFilter.set(filter, out);
  return out;
};

/**
 * Adds `filter` to a 2D context prototype that lacks it. Returns false (and
 * changes nothing) when the browser already supports it.
 */
export function installCanvasFilterShim(proto: Proto, filter: FilterImage = filterImage): boolean {
  if ("filter" in proto) return false;
  const state = new WeakMap<object, { filter: string; stack: string[] }>();
  const of = (ctx: object) => {
    let s = state.get(ctx);
    if (!s) state.set(ctx, (s = { filter: "none", stack: [] }));
    return s;
  };
  const { save, restore, drawImage } = proto;

  Object.defineProperty(proto, "filter", {
    configurable: true,
    get(this: object) {
      return state.get(this)?.filter ?? "none";
    },
    set(this: object, v: unknown) {
      of(this).filter = String(v);
    },
  });
  proto.save = function (this: object) {
    const s = of(this);
    s.stack.push(s.filter);
    save?.call(this);
  };
  proto.restore = function (this: object) {
    const s = of(this);
    if (s.stack.length) s.filter = s.stack.pop()!;
    restore?.call(this);
  };
  proto.drawImage = function (this: object, source: unknown, ...rest: unknown[]) {
    const f = state.get(this)?.filter;
    const swapped = f && f !== "none" && parseFilter(f).length ? filter(source, f) : null;
    return drawImage.call(this, swapped ?? source, ...rest);
  };
  return true;
}
