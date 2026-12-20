/**
 * Sketch boards (ADR 062, ported from Kaksin): an Excalidraw scene (the `.excalidraw` file format), as plain data.
 * Pure: parsing, serialising and merging scenes, building elements (primitives and the
 * wireframe kit), describing a scene as text, and diffing two scenes.
 */

/** An Excalidraw element, loosely typed: the fields Pair Pilot reads, plus whatever else Excalidraw keeps. */
export interface SketchElement {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isDeleted?: boolean;
  version?: number;
  groupIds?: string[];
  frameId?: string | null;
  containerId?: string | null;
  text?: string;
  originalText?: string;
  name?: string | null;
  boundElements?: Array<{ id: string; type: string }> | null;
  startBinding?: { elementId: string; [key: string]: unknown } | null;
  endBinding?: { elementId: string; [key: string]: unknown } | null;
  points?: number[][];
  strokeColor?: string;
  backgroundColor?: string;
  [key: string]: unknown;
}

export interface Scene {
  type: "excalidraw";
  version: number;
  source: string;
  elements: SketchElement[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
}

export function emptyScene(): Scene {
  return { type: "excalidraw", version: 2, source: "workstreams", elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} };
}

/** A board's content as a scene (an unreadable one is empty). */
export function parseScene(json: string | null | undefined): Scene {
  if (!json) return emptyScene();
  try {
    const v = JSON.parse(json) as Partial<Scene> & { elements?: unknown };
    if (!v || typeof v !== "object") return emptyScene();
    const elements = Array.isArray(v.elements) ? (v.elements.filter((e) => !!e && typeof e === "object" && typeof (e as SketchElement).id === "string") as SketchElement[]) : [];
    return {
      type: "excalidraw",
      version: typeof v.version === "number" ? v.version : 2,
      source: typeof v.source === "string" ? v.source : "workstreams",
      elements,
      appState: v.appState && typeof v.appState === "object" ? (v.appState as Record<string, unknown>) : { viewBackgroundColor: "#ffffff" },
      files: v.files && typeof v.files === "object" ? (v.files as Record<string, unknown>) : {},
    };
  } catch {
    return emptyScene();
  }
}

/** A scene as a board's content (compact JSON; an export pretty-prints it). */
export function serializeScene(scene: Scene): string {
  return JSON.stringify({ type: "excalidraw", version: scene.version, source: scene.source, elements: scene.elements, appState: scene.appState, files: scene.files });
}

/** Only the elements that are there (Excalidraw keeps deleted ones, flagged). */
export function live(elements: readonly SketchElement[]): SketchElement[] {
  return elements.filter((e) => !e.isDeleted);
}


/**
 * A save made from `base` onto a scene that changed meanwhile (`disk`): per element, the last
 * write wins — what this save changed (added, edited, removed since `base`) is applied over
 * `disk`; everything else stays as on disk.
 */
export function mergeScenes(base: string, disk: string, mine: string): string {
  const b = parseScene(base);
  const d = parseScene(disk);
  const m = parseScene(mine);
  const baseById = new Map(b.elements.map((e) => [e.id, e]));
  const mineIds = new Set(m.elements.map((e) => e.id));
  // Elements: theirs, minus what I removed since base, with what I changed or added since base.
  const out = d.elements.filter((e) => !(baseById.has(e.id) && !mineIds.has(e.id)));
  const index = new Map(out.map((e, i) => [e.id, i]));
  for (const e of m.elements) {
    if (sameElement(baseById.get(e.id), e)) continue;
    const at = index.get(e.id);
    if (at === undefined) {
      index.set(e.id, out.length);
      out.push(e);
    } else out[at] = e;
  }
  const ordered = reordered(b.elements, m.elements) ? mineOrder(out, d.elements, m.elements) : out;
  const elements = placeNew(ordered, m.elements, new Set([...b.elements, ...d.elements].map((e) => e.id)));
  return serializeScene({ ...d, appState: m.appState, files: usedFiles(elements, { ...d.files, ...m.files }), elements });
}

/** My new elements (in neither base nor disk) right below the element they're below in my scene (on top if nothing is). */
function placeNew(out: readonly SketchElement[], mine: readonly SketchElement[], known: ReadonlySet<string>): SketchElement[] {
  const isNew = (id: string) => !known.has(id);
  const result = out.filter((e) => !isNew(e.id));
  const byId = new Map(out.map((e) => [e.id, e]));
  for (let i = mine.length - 1; i >= 0; i--) {
    const e = byId.get(mine[i]!.id);
    if (!e || !isNew(e.id)) continue;
    let at = -1;
    for (let j = i + 1; j < mine.length && at < 0; j++) at = result.findIndex((x) => x.id === mine[j]!.id);
    if (at < 0) result.push(e);
    else result.splice(at, 0, e);
  }
  return result;
}

/** Only the image files `elements`' live images use. */
export function usedFiles(elements: readonly SketchElement[], files: Record<string, unknown>): Record<string, unknown> {
  const used = new Set(elements.filter((e) => !e.isDeleted && typeof e.fileId === "string").map((e) => e.fileId as string));
  return Object.fromEntries(Object.entries(files).filter(([id]) => used.has(id)));
}

/** I changed the stacking order since base: the elements we both have aren't in base's relative order any more. */
function reordered(base: readonly SketchElement[], mine: readonly SketchElement[]): boolean {
  const inBase = new Map(base.map((e, i) => [e.id, i]));
  const order = mine.filter((e) => inBase.has(e.id)).map((e) => inBase.get(e.id)!);
  return order.some((v, i) => i > 0 && v < order[i - 1]!);
}

/** `out`'s elements in my order; theirs I don't have (added meanwhile) above everything they were above on disk. */
function mineOrder(out: readonly SketchElement[], disk: readonly SketchElement[], mine: readonly SketchElement[]): SketchElement[] {
  const byId = new Map(out.map((e) => [e.id, e]));
  const result: string[] = mine.filter((e) => byId.has(e.id)).map((e) => e.id);
  const placed = new Set(result);
  for (const [i, e] of disk.entries()) {
    if (!byId.has(e.id) || placed.has(e.id)) continue;
    // Above everything it was above on disk (its stacking kept), else at the bottom.
    let after = -1;
    for (let j = i - 1; j >= 0; j--) after = Math.max(after, result.indexOf(disk[j]!.id));
    result.splice(after + 1, 0, e.id);
    placed.add(e.id);
  }
  return result.map((id) => byId.get(id)!);
}

// ---------- building elements ----------

/** A small deterministic hash (seeds from ids, so the same drawing looks the same). */
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return Math.abs(h) % 2147483647;
}

export const FONT_FAMILY = 5;
export const LINE_HEIGHT = 1.25;
const STROKE = "#1e1e1e";

/** A text's size as Excalidraw would roughly measure it (its own measuring corrects it when shown). */
export function measureText(text: string, fontSize: number): { width: number; height: number } {
  const lines = text.split("\n");
  const longest = Math.max(1, ...lines.map((l) => l.length));
  return { width: Math.round(longest * fontSize * 0.55 + 2), height: Math.round(lines.length * fontSize * LINE_HEIGHT) };
}

function base(id: string, type: string, x: number, y: number, width: number, height: number, extra: Partial<SketchElement> = {}): SketchElement {
  const seed = hash(id) || 1;
  return {
    id,
    type,
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    angle: 0,
    strokeColor: STROKE,
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed,
    version: 1,
    versionNonce: hash(`${id}:1`),
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
    ...extra,
  };
}

export function shapeElement(type: "rectangle" | "ellipse" | "diamond", id: string, x: number, y: number, width: number, height: number, extra: Partial<SketchElement> = {}): SketchElement {
  return base(id, type, x, y, width, height, { roundness: type === "rectangle" ? { type: 3 } : type === "diamond" ? { type: 2 } : { type: 2 }, ...extra });
}

export function textElement(id: string, x: number, y: number, text: string, opts: { fontSize?: number; containerId?: string | null; align?: "left" | "center"; extra?: Partial<SketchElement> } = {}): SketchElement {
  const fontSize = opts.fontSize ?? 20;
  const m = measureText(text, fontSize);
  return base(id, "text", x, y, m.width, m.height, {
    text,
    originalText: text,
    fontSize,
    fontFamily: FONT_FAMILY,
    textAlign: opts.align ?? (opts.containerId ? "center" : "left"),
    verticalAlign: opts.containerId ? "middle" : "top",
    containerId: opts.containerId ?? null,
    autoResize: true,
    lineHeight: LINE_HEIGHT,
    ...(opts.extra ?? {}),
  });
}

/** A label inside `container` (Excalidraw's bound text), centred in it. */
export function boundText(container: SketchElement, id: string, text: string, fontSize = 20): SketchElement {
  const t = textElement(id, 0, 0, text, { fontSize, containerId: container.id, extra: { groupIds: [...(container.groupIds ?? [])] } });
  return centre(t, container);
}

/** A bound text centred in its container. */
export function centre(text: SketchElement, container: SketchElement): SketchElement {
  return { ...text, x: Math.round(container.x + (container.width - text.width) / 2), y: Math.round(container.y + (container.height - text.height) / 2) };
}

/** The point on `el`'s edge towards `towards` (its box's edge; good enough for an arrow's end). */
function edgePoint(el: SketchElement, towards: { x: number; y: number }, gap = 6): { x: number; y: number } {
  const cx = el.x + el.width / 2;
  const cy = el.y + el.height / 2;
  const dx = towards.x - cx;
  const dy = towards.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const sx = dx === 0 ? Infinity : (el.width / 2 + gap) / Math.abs(dx);
  const sy = dy === 0 ? Infinity : (el.height / 2 + gap) / Math.abs(dy);
  const s = Math.min(sx, sy);
  return { x: cx + dx * s, y: cy + dy * s };
}

const centreOf = (el: SketchElement) => ({ x: el.x + el.width / 2, y: el.y + el.height / 2 });

/** An arrow between two elements, bound to both (they list it as bound). */
export function arrowBetween(id: string, from: SketchElement, to: SketchElement, extra: Partial<SketchElement> = {}): SketchElement {
  const a = edgePoint(from, centreOf(to));
  const b = edgePoint(to, centreOf(from));
  return base(id, "arrow", a.x, a.y, Math.abs(b.x - a.x), Math.abs(b.y - a.y), {
    points: [
      [0, 0],
      [Math.round(b.x - a.x), Math.round(b.y - a.y)],
    ],
    lastCommittedPoint: null,
    startBinding: { elementId: from.id, focus: 0, gap: 6 },
    endBinding: { elementId: to.id, focus: 0, gap: 6 },
    startArrowhead: null,
    endArrowhead: "arrow",
    elbowed: false,
    roundness: { type: 2 },
    ...extra,
  });
}

export function lineElement(id: string, points: Array<[number, number]>, extra: Partial<SketchElement> = {}): SketchElement {
  const x0 = points[0]?.[0] ?? 0;
  const y0 = points[0]?.[1] ?? 0;
  const rel = points.map(([x, y]) => [Math.round(x - x0), Math.round(y - y0)]);
  const xs = rel.map((p) => p[0]!);
  const ys = rel.map((p) => p[1]!);
  return base(id, "line", x0, y0, Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), { points: rel, lastCommittedPoint: null, startBinding: null, endBinding: null, startArrowhead: null, endArrowhead: null, ...extra });
}

export function frameElement(id: string, x: number, y: number, width: number, height: number, name: string | null): SketchElement {
  return base(id, "frame", x, y, width, height, { name, strokeWidth: 2, roughness: 0 });
}

/** A copy changed (its version bumped, as Excalidraw does). */
export function bump(el: SketchElement, changes: Partial<SketchElement>): SketchElement {
  const version = (el.version ?? 1) + 1;
  return { ...el, ...changes, version, versionNonce: hash(`${el.id}:${version}`) };
}

/** A text element's text, with its size following it (bound text stays centred). */
export function setText(el: SketchElement, text: string, container?: SketchElement): SketchElement {
  const m = measureText(text, Number(el.fontSize ?? 20));
  const next = bump(el, { text, originalText: text, width: m.width, height: m.height });
  return container ? centre(next, container) : next;
}

// ---------- the scene as a list ----------

/** Elements put in: an element with an id already there replaces it (in place); a new one goes on top. */
export function upsert(elements: readonly SketchElement[], put: readonly SketchElement[]): SketchElement[] {
  const out = [...elements];
  const at = new Map(out.map((e, i) => [e.id, i]));
  for (const e of put) {
    const i = at.get(e.id);
    if (i === undefined) {
      at.set(e.id, out.length);
      out.push(e);
    } else out[i] = e;
  }
  return out;
}

/** The label of an element: its own text, or its bound text's. */
export function labelOf(el: SketchElement, all: readonly SketchElement[]): string {
  if (el.type === "text") return String(el.text ?? "");
  if (el.type === "frame") return String(el.name ?? "");
  const bound = (el.boundElements ?? []).find((b) => b.type === "text");
  const t = bound ? all.find((e) => e.id === bound.id && !e.isDeleted) : all.find((e) => e.containerId === el.id && !e.isDeleted);
  return String(t?.text ?? "");
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The box around elements (null: none). */
export function boundsOf(elements: readonly SketchElement[]): Box | null {
  const els = live(elements);
  if (!els.length) return null;
  const x1 = Math.min(...els.map((e) => Math.min(e.x, e.x + e.width)));
  const y1 = Math.min(...els.map((e) => Math.min(e.y, e.y + e.height)));
  const x2 = Math.max(...els.map((e) => Math.max(e.x, e.x + e.width)));
  const y2 = Math.max(...els.map((e) => Math.max(e.y, e.y + e.height)));
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

export function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** A free id from `want` (a slug), not one of `taken`. */
export function freeId(want: string, taken: ReadonlySet<string>): string {
  const slug =
    want
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "el";
  if (!taken.has(slug)) return slug;
  for (let i = 2; ; i++) if (!taken.has(`${slug}-${i}`)) return `${slug}-${i}`;
}

/** A scene's content with one text element's text set (a label being typed; a bound one stays centred). */
export function setLabelInScene(content: string, id: string, text: string): string {
  const scene = parseScene(content);
  const at = scene.elements.findIndex((e) => e.id === id);
  if (at < 0) return content;
  const el = scene.elements[at]!;
  const container = el.containerId ? scene.elements.find((e) => e.id === el.containerId && e.type !== "arrow") : undefined;
  const next = [...scene.elements];
  next[at] = setText(el, text, container);
  return serializeScene({ ...scene, elements: next });
}

/** A short random suffix (base 36). */
function randomSuffix(n = 6): string {
  const bytes = new Uint8Array(n);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => (b % 36).toString(36)).join("");
}

/** A new element's id: readable (from `want`) and globally unique, so two sessions drawing at once never collide. */
export function uniqueId(want: string, taken: ReadonlySet<string>): string {
  const slug =
    want
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "el";
  for (;;) {
    const id = `${slug}-${randomSuffix()}`;
    if (!taken.has(id)) return id;
  }
}

/** Ids `mine` and `disk` both added since `base` (two saves creating the same id: a clash, never merged). */
export function sceneClashes(base: string, disk: string, mine: string): string[] {
  const b = new Set(parseScene(base).elements.map((e) => e.id));
  const d = new Map(parseScene(disk).elements.map((e) => [e.id, e]));
  return parseScene(mine)
    .elements.filter((e) => !b.has(e.id) && d.has(e.id) && !sameElement(d.get(e.id), e))
    .map((e) => e.id);
}

/** Excalidraw's own bookkeeping: changes to these alone aren't anyone's edit. */
const BOOKKEEPING = new Set(["version", "versionNonce", "updated", "seed", "index"]);
/** A bound text's size and position follow its container and the font's measuring. */
const MEASURED = new Set(["width", "height", "x", "y", "baseline"]);

/** Empty in every spelling Excalidraw uses for "nothing": undefined, null, [], {}, false, "". */
function empty(v: unknown): boolean {
  return v === undefined || v === null || v === false || v === "" || (Array.isArray(v) && v.length === 0) || (typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);
}

function canonical(v: unknown): unknown {
  if (typeof v === "number") return Math.round(v * 100) / 100;
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .filter((k) => !empty(o[k]))
        .sort()
        .map((k) => [k, canonical(o[k])]),
    );
  }
  return v;
}

/**
 * An element as what it shows — the one normaliser for change detection, merging and
 * clashes: every persistent property, not Excalidraw's bookkeeping (versions, nonces,
 * timestamps, seeds, fractional indexes), not a bound text's measured size and position,
 * with "nothing" spelled one way (null, [], missing, false alike) and bound elements sorted.
 */
export function elementKey(e: SketchElement): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) {
    if (BOOKKEEPING.has(k)) continue;
    // A text's measured size isn't what it shows — except a fixed-width (manually sized, unbound) text's width.
    const fixedWidth = k === "width" && e.autoResize === false && !e.containerId;
    if (e.type === "text" && !fixedWidth && (k === "width" || k === "height" || k === "baseline" || (e.containerId && MEASURED.has(k)))) continue;
    out[k] = k === "boundElements" && Array.isArray(v) ? [...v].map((b) => ({ id: b.id, type: b.type })).sort((a, b) => String(a.id).localeCompare(String(b.id))) : v;
  }
  return JSON.stringify(canonical(out));
}

/** What a scene shows, in order: two scenes with the same signature are the same drawing. */
export function sceneSignature(elements: readonly SketchElement[]): string {
  return JSON.stringify(elements.filter((e) => !e.isDeleted).map(elementKey));
}

/** Two copies of an element show the same thing. */
export function sameElement(a: SketchElement | undefined, b: SketchElement | undefined): boolean {
  return !!a && !!b && elementKey(a) === elementKey(b);
}

/** The canvas's elements and image files as a board's content (the rest of the scene as before). */
export function canvasScene(base: string, elements: readonly SketchElement[], files: Record<string, unknown>): string {
  // Only the files its images use (the canvas may still hold another board's).
  return serializeScene({ ...parseScene(base), elements: elements.map((e) => ({ ...e })), files: usedFiles(elements, files) });
}
