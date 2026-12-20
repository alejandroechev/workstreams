/**
 * What the agent draws on a Sketch board (ADR 062, ported from Kaksin), planned as steps (pure): primitives, the
 * wireframe kit (each component becomes ordinary shapes, grouped), or Mermaid already
 * converted to elements by a page. Each step puts elements (popping in) and may type a
 * label; arrows come after both of their ends. Also: a scene described as text (read_board)
 * and the changes between two scenes (the hand back, a chapter's +/−).
 */
import { arrowBetween, boundText, boundsOf, bump, centre, frameElement, freeId, labelOf, lineElement, live, measureText, setText, uniqueId, shapeElement, textElement, upsert, type Box, type Scene, type SketchElement } from "./sketch";

export const KIT = ["button", "text_input", "checkbox", "toggle", "select", "card", "list", "table", "navbar", "sidebar", "tabs", "modal", "image", "text_block"] as const;
export type KitName = (typeof KIT)[number];
export const PRIMITIVES = ["rectangle", "ellipse", "diamond", "text", "line", "arrow", "frame"] as const;

export interface PrimitiveSpec {
  type: (typeof PRIMITIVES)[number];
  id?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** A shape's label (typed inside it), an arrow's label, a frame's name. */
  label?: string;
  /** A text element's text. */
  text?: string;
  /** An arrow's ends: element ids (or their exact labels). */
  from?: string;
  to?: string;
  /** A line's points (absolute). */
  points?: number[][];
  stroke_color?: string;
  background_color?: string;
  font_size?: number;
  /** The frame (its id) this element goes in. */
  frame?: string;
}

export interface ComponentSpec {
  component: KitName;
  id?: string;
  label?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** Items: a list's, sidebar's, navbar's, tabs', select's, card's or modal's; a text input's placeholder. */
  items?: string[];
  /** A table's rows (the first is the header). */
  rows?: string[][];
  checked?: boolean;
}

export interface DrawInput {
  elements?: PrimitiveSpec[];
  components?: ComponentSpec[];
}

/** One beat of drawing: elements put (they pop in), then maybe a label typed. */
export interface DrawStep {
  put: SketchElement[];
  label?: { id: string; text: string };
  /** What the view follows. */
  focus: string[];
}

export interface DrawPlan {
  steps: DrawStep[];
  /** What was drawn (top-level: shapes, components, arrows), for the result and the card. */
  created: Array<{ id: string; type: string; label: string }>;
}

const GAP = 30;
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Where new content goes: below what's there (left-aligned with it), or the origin. */
function startPoint(scene: Scene): { x: number; y: number } {
  const b = boundsOf(scene.elements);
  return b ? { x: Math.round(b.x), y: Math.round(b.y + b.height + 60) } : { x: 0, y: 0 };
}

/** A label on one line (Mermaid wraps long ones). */
const oneLine = (t: unknown) => String(t ?? "").replace(/\s+/g, " ").trim();
const blank = (t: SketchElement): SketchElement => ({ ...t, text: "", originalText: "", width: 2 });

/** Elements as steps: each pops in; a text is typed after it (in its container when it has one). */
function stepsFor(elements: readonly SketchElement[], focus: string): DrawStep[] {
  const steps: DrawStep[] = [];
  for (const e of elements) {
    if (e.type === "text" && String(e.text ?? "").length > 0) steps.push({ put: [blank(e)], label: { id: e.id, text: String(e.text) }, focus: [focus] });
    else steps.push({ put: [e], focus: [focus] });
  }
  return steps;
}

/**
 * Plans drawing primitives and kit components onto `scene`. An ERROR string when an id is
 * taken, an arrow's end isn't there, or nothing was given.
 */
export function planDraw(scene: Scene, input: DrawInput): DrawPlan | string {
  const elements = Array.isArray(input.elements) ? input.elements : [];
  const components = Array.isArray(input.components) ? input.components : [];
  if (!elements.length && !components.length) return "ERROR: give mermaid, elements or components to draw.";
  const taken = new Set(scene.elements.map((e) => e.id));
  const all = new Map(live(scene.elements).map((e) => [e.id, e]));
  const steps: DrawStep[] = [];
  const created: DrawPlan["created"] = [];
  let cursor = startPoint(scene);
  const take = (want: string, given?: string): string | null => {
    if (given !== undefined && given !== null && String(given).trim()) {
      const id = String(given).trim();
      if (taken.has(id)) return null;
      taken.add(id);
      return id;
    }
    const id = uniqueId(want, taken);
    taken.add(id);
    return id;
  };
  /** An id made from one that's already unique (a label's, a part's). */
  const derived = (want: string): string => {
    const id = freeId(want, taken);
    taken.add(id);
    return id;
  };
  const place = (w: number, h: number, x?: number, y?: number): Box => {
    if (x !== undefined && y !== undefined) return { x, y, width: w, height: h };
    const box = { x: x ?? cursor.x, y: y ?? cursor.y, width: w, height: h };
    cursor = { x: cursor.x, y: Math.max(cursor.y, box.y + h + GAP) };
    return box;
  };
  const arrows: PrimitiveSpec[] = [];

  for (const spec of elements) {
    const type = spec?.type;
    if (!PRIMITIVES.includes(type)) return `ERROR: unknown element type ${JSON.stringify(type)} (one of ${PRIMITIVES.join(", ")}).`;
    if (type === "arrow") {
      arrows.push(spec);
      continue;
    }
    const frameId = spec.frame ? String(spec.frame) : null;
    if (frameId && all.get(frameId)?.type !== "frame") return `ERROR: there's no frame "${frameId}" (draw the frame first).`;
    const style: Partial<SketchElement> = {
      ...(spec.stroke_color ? { strokeColor: String(spec.stroke_color) } : {}),
      ...(spec.background_color ? { backgroundColor: String(spec.background_color) } : {}),
      ...(frameId ? { frameId } : {}),
    };
    if (type === "text") {
      const text = String(spec.text ?? spec.label ?? "");
      const fontSize = num(spec.font_size) ?? 20;
      const m = measureText(text, fontSize);
      const id = take(text || "text", spec.id);
      if (!id) return `ERROR: the id "${spec.id}" is already on the board.`;
      const box = place(m.width, m.height, num(spec.x), num(spec.y));
      const el = textElement(id, box.x, box.y, text, { fontSize, extra: style });
      all.set(id, el);
      steps.push(...stepsFor([el], id));
      created.push({ id, type: "text", label: text });
      continue;
    }
    if (type === "line") {
      const pts = Array.isArray(spec.points) && spec.points.length >= 2 ? spec.points.map((p) => [Number(p?.[0]) || 0, Number(p?.[1]) || 0] as [number, number]) : null;
      const box = pts ? null : place(num(spec.width) ?? 200, num(spec.height) ?? 0, num(spec.x), num(spec.y));
      const id = take("line", spec.id);
      if (!id) return `ERROR: the id "${spec.id}" is already on the board.`;
      const el = lineElement(id, pts ?? [[box!.x, box!.y], [box!.x + box!.width, box!.y + box!.height]], style);
      all.set(id, el);
      steps.push({ put: [el], focus: [id] });
      created.push({ id, type: "line", label: "" });
      continue;
    }
    const label = String(spec.label ?? "");
    const w = num(spec.width) ?? (type === "frame" ? 400 : Math.max(140, measureText(label, 20).width + 40));
    const h = num(spec.height) ?? (type === "frame" ? 300 : type === "diamond" ? 100 : 64);
    const id = take(label || type, spec.id);
    if (!id) return `ERROR: the id "${spec.id}" is already on the board.`;
    const box = place(w, h, num(spec.x), num(spec.y));
    if (type === "frame") {
      const el = frameElement(id, box.x, box.y, box.width, box.height, label || null);
      all.set(id, el);
      steps.push({ put: [el], focus: [id] });
      created.push({ id, type, label });
      continue;
    }
    let shape = shapeElement(type, id, box.x, box.y, box.width, box.height, style);
    let text: SketchElement | null = null;
    if (label) {
      const tid = derived(`${id}-label`);
      text = boundText(shape, tid, label);
      shape = { ...shape, boundElements: [{ id: tid, type: "text" }] };
    }
    all.set(id, shape);
    steps.push({ put: [shape], focus: [id] });
    if (text) {
      all.set(text.id, text);
      steps.push({ put: [centre(blank(text), shape)], label: { id: text.id, text: label }, focus: [id] });
    }
    created.push({ id, type, label });
  }

  for (const c of components) {
    const out = expandComponent(c, taken, place);
    if (typeof out === "string") return out;
    for (const e of out.elements) all.set(e.id, e);
    steps.push(...stepsFor(out.elements, out.id));
    created.push({ id: out.id, type: c.component, label: String(c.label ?? "") });
  }

  for (const spec of arrows) {
    const find = (ref: unknown): SketchElement | undefined => {
      const key = String(ref ?? "").trim();
      if (!key) return undefined;
      const byId = all.get(key);
      if (byId) return byId;
      const lower = key.toLowerCase();
      const els = [...all.values()];
      return els.find((e) => e.type !== "text" && e.type !== "arrow" && labelOf(e, els).trim().toLowerCase() === lower);
    };
    const from = find(spec.from);
    const to = find(spec.to);
    if (!from) return `ERROR: the arrow's start ${JSON.stringify(spec.from ?? "")} isn't on the board (give an element id).`;
    if (!to) return `ERROR: the arrow's end ${JSON.stringify(spec.to ?? "")} isn't on the board (give an element id).`;
    const label = String(spec.label ?? "");
    const id = take(`${from.id}-to-${to.id}`, spec.id);
    if (!id) return `ERROR: the id "${spec.id}" is already on the board.`;
    let arrow = arrowBetween(id, from, to, spec.stroke_color ? { strokeColor: String(spec.stroke_color) } : {});
    const bind = (e: SketchElement) => bump(e, { boundElements: [...(e.boundElements ?? []).filter((x) => x.id !== id), { id, type: "arrow" }] });
    const ends = [bind(all.get(from.id)!)];
    if (to.id !== from.id) ends.push(bind(all.get(to.id)!));
    for (const e of ends) all.set(e.id, e);
    let text: SketchElement | null = null;
    if (label) {
      const tid = derived(`${id}-label`);
      const p = arrow.points![1]!;
      text = textElement(tid, arrow.x + p[0]! / 2, arrow.y + p[1]! / 2 - 10, label, { fontSize: 16, containerId: id });
      arrow = { ...arrow, boundElements: [{ id: tid, type: "text" }] };
    }
    all.set(id, arrow);
    steps.push({ put: [...ends, arrow], focus: [id] });
    if (text) {
      all.set(text.id, text);
      steps.push({ put: [blank(text)], label: { id: text.id, text: label }, focus: [id] });
    }
    const els = [...all.values()];
    created.push({ id, type: "arrow", label: `${labelOf(from, els) || from.id} → ${labelOf(to, els) || to.id}${label ? ` (${label})` : ""}` });
  }
  return { steps, created };
}

/** A component's default size. */
function componentSize(c: ComponentSpec): { w: number; h: number } {
  const items = Array.isArray(c.items) ? c.items.length : 0;
  const rows = Array.isArray(c.rows) ? c.rows : [];
  switch (c.component) {
    case "button":
      return { w: Math.max(140, measureText(String(c.label ?? ""), 20).width + 48), h: 48 };
    case "text_input":
      return { w: 300, h: 74 };
    case "checkbox":
    case "toggle":
      return { w: Math.max(200, measureText(String(c.label ?? ""), 18).width + 70), h: 30 };
    case "select":
      return { w: 260, h: 48 };
    case "card":
      return { w: 300, h: 90 + items * 28 };
    case "list":
      return { w: 260, h: 24 + Math.max(1, items) * 32 + (c.label ? 32 : 0) };
    case "table": {
      const cols = Math.max(1, ...rows.map((r) => (Array.isArray(r) ? r.length : 1)));
      return { w: cols * 130, h: Math.max(1, rows.length) * 40 };
    }
    case "navbar":
      return { w: 720, h: 60 };
    case "sidebar":
      return { w: 220, h: Math.max(300, 70 + items * 36) };
    case "tabs":
      return { w: Math.max(1, items) * 120, h: 44 };
    case "modal":
      return { w: 420, h: 180 + items * 28 };
    case "image":
      return { w: 220, h: 150 };
    case "text_block": {
      const m = measureText(String(c.label ?? ""), 18);
      return { w: Math.max(200, m.width), h: Math.max(30, m.height) };
    }
  }
}

/** A wireframe-kit component as ordinary shapes, one group; its main element has the component's id. */
export function expandComponent(c: ComponentSpec, taken: Set<string>, place: (w: number, h: number, x?: number, y?: number) => Box): { id: string; elements: SketchElement[] } | string {
  if (!KIT.includes(c?.component)) return `ERROR: unknown component ${JSON.stringify(c?.component)} (one of ${KIT.join(", ")}).`;
  const label = String(c.label ?? "");
  const items = (Array.isArray(c.items) ? c.items : []).map(String);
  let id: string;
  if (c.id !== undefined && String(c.id).trim()) {
    id = String(c.id).trim();
    if (taken.has(id)) return `ERROR: the id "${id}" is already on the board.`;
  } else id = uniqueId(label || c.component, taken);
  taken.add(id);
  const size = componentSize(c);
  const box = place(num(c.width) ?? size.w, num(c.height) ?? size.h, num(c.x), num(c.y));
  const group = freeId(`${id}-group`, taken);
  taken.add(group);
  const sub = (name: string) => {
    const s = freeId(`${id}-${name}`, taken);
    taken.add(s);
    return s;
  };
  const g = { groupIds: [group] };
  const els: SketchElement[] = [];
  const labelled = (shape: SketchElement, text: string, fontSize = 18) => {
    if (!text) {
      els.push(shape);
      return;
    }
    const tid = sub("label");
    const withLabel = { ...shape, boundElements: [{ id: tid, type: "text" }] };
    els.push(withLabel, boundText(withLabel, tid, text, fontSize));
  };
  const text = (name: string, x: number, y: number, t: string, fontSize = 18) => els.push(textElement(sub(name), x, y, t, { fontSize, extra: g }));
  const { x, y, width: w, height: h } = box;
  switch (c.component) {
    case "button":
      labelled(shapeElement("rectangle", id, x, y, w, h, { ...g, backgroundColor: "#a5d8ff" }), label || "Button");
      break;
    case "text_input":
      // The box has the component's id; its caption above reads as its label.
      els.push(shapeElement("rectangle", id, x, y + 26, w, h - 26, g));
      text("caption", x, y, label || "Label", 16);
      if (items[0]) text("placeholder", x + 12, y + 26 + (h - 26 - 20) / 2, items[0], 16);
      break;
    case "checkbox":
      els.push(shapeElement("rectangle", id, x, y + 3, 24, 24, { ...g, roundness: null, ...(c.checked ? { backgroundColor: "#868e96" } : {}) }));
      text("text", x + 36, y + 2, label || "Option");
      break;
    case "toggle":
      els.push(shapeElement("rectangle", id, x, y + 2, 50, 26, { ...g, roundness: { type: 3 }, ...(c.checked ? { backgroundColor: "#b2f2bb" } : {}) }));
      els.push(shapeElement("ellipse", sub("knob"), c.checked ? x + 27 : x + 3, y + 5, 20, 20, { ...g, backgroundColor: "#868e96" }));
      text("text", x + 62, y + 2, label || "Setting");
      break;
    case "select":
      labelled(shapeElement("rectangle", id, x, y, w, h, g), label || items[0] || "Choose…");
      text("caret", x + w - 30, y + (h - 25) / 2, "▾", 20);
      break;
    case "card":
      els.push(shapeElement("rectangle", id, x, y, w, h, g));
      text("title", x + 16, y + 14, label || "Card", 20);
      items.forEach((it, i) => text(`line-${i + 1}`, x + 16, y + 54 + i * 28, it, 16));
      break;
    case "list":
      els.push(shapeElement("rectangle", id, x, y, w, h, g));
      if (label) text("title", x + 14, y + 10, label, 18);
      (items.length ? items : ["Item"]).forEach((it, i) => text(`item-${i + 1}`, x + 14, y + (label ? 44 : 12) + i * 32, `• ${it}`, 16));
      break;
    case "table": {
      const rows = (Array.isArray(c.rows) && c.rows.length ? c.rows : [["Column"]]).map((row) => (Array.isArray(row) ? row.map(String) : [String(row)]));
      const cols = Math.max(1, ...rows.map((row) => row.length));
      const cw = w / cols;
      const rh = h / rows.length;
      els.push(shapeElement("rectangle", id, x, y, w, h, { ...g, roundness: null }));
      rows.forEach((row, ri) => row.forEach((cell, ci) => labelled(shapeElement("rectangle", sub(`r${ri + 1}c${ci + 1}`), x + ci * cw, y + ri * rh, cw, rh, { ...g, roundness: null, ...(ri === 0 ? { backgroundColor: "#e9ecef" } : {}) }), cell, 16)));
      break;
    }
    case "navbar":
      els.push(shapeElement("rectangle", id, x, y, w, h, { ...g, roundness: null, backgroundColor: "#e9ecef" }));
      text("brand", x + 20, y + 17, label || "Brand", 20);
      items.forEach((it, i) => text(`item-${i + 1}`, x + w - (items.length - i) * 110, y + 19, it, 16));
      break;
    case "sidebar":
      els.push(shapeElement("rectangle", id, x, y, w, h, { ...g, roundness: null, backgroundColor: "#f1f3f5" }));
      if (label) text("title", x + 16, y + 16, label, 20);
      items.forEach((it, i) => text(`item-${i + 1}`, x + 16, y + (label ? 60 : 20) + i * 36, it, 16));
      break;
    case "tabs": {
      const tabs = items.length ? items : [label || "Tab"];
      const tw = w / tabs.length;
      tabs.forEach((t, i) => labelled(shapeElement("rectangle", i === 0 ? id : sub(`tab-${i + 1}`), x + i * tw, y, tw, h, { ...g, ...(i === 0 ? { backgroundColor: "#a5d8ff" } : {}) }), t, 16));
      break;
    }
    case "modal":
      els.push(shapeElement("rectangle", id, x, y, w, h, { ...g, backgroundColor: "#ffffff" }));
      text("title", x + 20, y + 18, label || "Dialog", 22);
      text("close", x + w - 34, y + 14, "×", 24);
      items.forEach((it, i) => text(`line-${i + 1}`, x + 20, y + 70 + i * 28, it, 16));
      labelled(shapeElement("rectangle", sub("ok"), x + w - 130, y + h - 58, 110, 40, { ...g, backgroundColor: "#a5d8ff" }), "OK", 16);
      break;
    case "image":
      els.push(shapeElement("rectangle", id, x, y, w, h, { ...g, roundness: null }));
      els.push(lineElement(sub("x1"), [[x, y], [x + w, y + h]], g));
      els.push(lineElement(sub("x2"), [[x + w, y], [x, y + h]], g));
      if (label) text("caption", x, y + h + 6, label, 14);
      break;
    case "text_block":
      els.push(textElement(id, x, y, label || "Text", { fontSize: 18, extra: g }));
      break;
  }
  return { id, elements: els };
}

/**
 * Mermaid's elements (converted by a page) planned onto `scene`: moved below what's there,
 * shapes first (each label typed after it), then free texts, then arrows (after both ends).
 */
export function planElements(scene: Scene, incoming: readonly SketchElement[]): DrawPlan | string {
  const els = live(incoming).filter((e) => typeof e.id === "string");
  if (!els.length) return "ERROR: the diagram has no elements.";
  const taken = new Set(scene.elements.map((e) => e.id));
  if (els.some((e) => taken.has(e.id))) return "ERROR: the diagram's element ids clash with the board's; try again.";
  const b = boundsOf(els)!;
  const at = startPoint(scene);
  const dx = Math.round(at.x - b.x);
  const dy = Math.round(at.y - b.y);
  const moved = els.map((e) => ({ ...e, x: Math.round(e.x + dx), y: Math.round(e.y + dy) }));
  const byId = new Map(moved.map((e) => [e.id, e]));
  const labelFor = (owner: SketchElement) => moved.find((t) => t.type === "text" && t.containerId === owner.id);
  const linear = (e: SketchElement) => e.type === "arrow" || e.type === "line";
  const steps: DrawStep[] = [];
  const created: DrawPlan["created"] = [];
  const typed = (t: SketchElement, focus: string): DrawStep => ({ put: [{ ...t, text: "", originalText: "" }], label: { id: t.id, text: String(t.text ?? "") }, focus: [focus] });
  for (const e of moved.filter((x) => !linear(x) && x.type !== "text")) {
    steps.push({ put: [e], focus: [e.id] });
    const t = labelFor(e);
    if (t) steps.push(typed(t, e.id));
    created.push({ id: e.id, type: e.type, label: oneLine(t?.text) });
  }
  for (const t of moved.filter((x) => x.type === "text" && (!x.containerId || !byId.has(x.containerId)))) {
    steps.push(typed(t, t.id));
    created.push({ id: t.id, type: "text", label: oneLine(t.text) });
  }
  for (const a of moved.filter(linear)) {
    // Ends that aren't in the diagram are dropped (never bound to nothing).
    const start = a.startBinding && byId.has(a.startBinding.elementId) ? a.startBinding : null;
    const end = a.endBinding && byId.has(a.endBinding.elementId) ? a.endBinding : null;
    steps.push({ put: [{ ...a, startBinding: start, endBinding: end }], focus: [a.id] });
    const t = labelFor(a);
    if (t) steps.push(typed(t, a.id));
    const name = (id?: string) => {
      const e = id ? byId.get(id) : undefined;
      return e ? oneLine(labelFor(e)?.text ?? e.id) : "?";
    };
    created.push({ id: a.id, type: a.type, label: `${name(start?.elementId)} → ${name(end?.elementId)}${t?.text ? ` (${oneLine(t.text)})` : ""}` });
  }
  return { steps, created };
}

/** The scene after a step (its elements put, in order). */
export function applyStep(elements: readonly SketchElement[], step: DrawStep): SketchElement[] {
  return upsert(elements, step.put);
}

// ---------- reading a scene ----------

const r = (n: number) => Math.round(n);

/** A Sketch board as text: each element (id, type, label, position, size, group, frame), groups, frames, connections. */
export function describeScene(name: string, scene: Scene): string {
  const els = live(scene.elements);
  if (!els.length) return `Sketch board "${name}" is empty.`;
  const byId = new Map(els.map((e) => [e.id, e]));
  const isBoundText = (e: SketchElement) => e.type === "text" && !!e.containerId && byId.has(e.containerId);
  const shapes = els.filter((e) => !isBoundText(e) && e.type !== "arrow");
  const arrows = els.filter((e) => e.type === "arrow");
  const out = [`Sketch board "${name}": ${shapes.length + arrows.length} elements (x, y and sizes in board units; y grows downwards).`, "Elements:"];
  for (const e of shapes) {
    const label = labelOf(e, els);
    const extra = [e.groupIds?.length ? `group ${e.groupIds.join(",")}` : "", e.frameId ? `in frame ${e.frameId}` : "", e.backgroundColor && e.backgroundColor !== "transparent" ? `fill ${e.backgroundColor}` : ""].filter(Boolean);
    out.push(`- ${e.id}: ${e.type}${label ? ` "${label.replace(/\n/g, " ")}"` : ""} at (${r(e.x)}, ${r(e.y)}) size ${r(e.width)}×${r(e.height)}${extra.length ? ` · ${extra.join(" · ")}` : ""}`);
  }
  const groups = new Map<string, string[]>();
  for (const e of shapes) for (const g of e.groupIds ?? []) groups.set(g, [...(groups.get(g) ?? []), e.id]);
  if (groups.size) {
    out.push("Groups:");
    for (const [g, ids] of groups) out.push(`- ${g}: ${ids.join(", ")}`);
  }
  const frames = shapes.filter((e) => e.type === "frame");
  if (frames.length) {
    out.push("Frames:");
    for (const f of frames) out.push(`- ${f.id}${f.name ? ` "${f.name}"` : ""}: ${els.filter((e) => e.frameId === f.id).map((e) => e.id).join(", ") || "(empty)"}`);
  }
  if (arrows.length) {
    out.push("Connections:");
    for (const a of arrows) {
      const from = a.startBinding ? byId.get(a.startBinding.elementId) : undefined;
      const to = a.endBinding ? byId.get(a.endBinding.elementId) : undefined;
      const name = (e: SketchElement | undefined, end: string) => (e ? labelOf(e, els) || e.id : `(free ${end})`);
      const label = labelOf(a, els);
      out.push(`- ${a.id}: ${name(from, "start")} → ${name(to, "end")}${label ? ` (${label})` : ""} — from ${from?.id ?? "nothing"} to ${to?.id ?? "nothing"}`);
    }
  }
  return out.join("\n");
}

export interface SceneChanges {
  added: number;
  removed: number;
  changed: number;
  lines: string[];
}

/** What changed between two scenes, by element id: added, removed, moved, resized, text changed, restyled. */
export function sceneChanges(before: Scene, after: Scene): SceneChanges {
  const a = live(before.elements);
  const b = live(after.elements);
  const A = new Map(a.map((e) => [e.id, e]));
  const B = new Map(b.map((e) => [e.id, e]));
  const boundIn = (all: Map<string, SketchElement>) => (e: SketchElement) => e.type === "text" && !!e.containerId && all.has(e.containerId);
  const out: SceneChanges = { added: 0, removed: 0, changed: 0, lines: [] };
  const name = (e: SketchElement, all: readonly SketchElement[]) => {
    const l = labelOf(e, all);
    return l ? `${e.type} "${l.replace(/\n/g, " ")}" (${e.id})` : `${e.type} ${e.id}`;
  };
  for (const e of b) {
    if (A.has(e.id) || boundIn(B)(e)) continue;
    out.added++;
    out.lines.push(`added ${name(e, b)} at (${r(e.x)}, ${r(e.y)}) size ${r(e.width)}×${r(e.height)}`);
  }
  for (const e of a) {
    if (B.has(e.id) || boundIn(A)(e)) continue;
    out.removed++;
    out.lines.push(`removed ${name(e, a)}`);
  }
  for (const e of b) {
    const p = A.get(e.id);
    if (!p) continue;
    if (e.type === "text" && e.containerId && B.has(e.containerId)) {
      if (String(p.text ?? "") !== String(e.text ?? "")) {
        out.changed++;
        out.lines.push(`changed the text of ${B.get(e.containerId)!.type} ${e.containerId}: "${p.text ?? ""}" → "${e.text ?? ""}"`);
      }
      continue;
    }
    const parts: string[] = [];
    if (Math.abs(p.x - e.x) > 2 || Math.abs(p.y - e.y) > 2) parts.push(`moved from (${r(p.x)}, ${r(p.y)}) to (${r(e.x)}, ${r(e.y)})`);
    if (Math.abs(p.width - e.width) > 2 || Math.abs(p.height - e.height) > 2) parts.push(`resized from ${r(p.width)}×${r(p.height)} to ${r(e.width)}×${r(e.height)}`);
    if (e.type === "text" && String(p.text ?? "") !== String(e.text ?? "")) parts.push(`text "${p.text ?? ""}" → "${e.text ?? ""}"`);
    if (p.strokeColor !== e.strokeColor || p.backgroundColor !== e.backgroundColor) parts.push("restyled");
    if (parts.length) {
      out.changed++;
      out.lines.push(`${name(e, b)}: ${parts.join(", ")}`);
    }
  }
  return out;
}

// ---------- changing what's there (by id) ----------

export interface ElementChange {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** New label (a shape's text, a text element's text, an arrow's label, a frame's name). */
  label?: string;
  stroke_color?: string;
  background_color?: string;
}

/** How many frames a move or resize animates in. */
export const MOVE_FRAMES = 4;

const unknownId = (id: string) => `ERROR: no element with id "${id}" on the board (read_board lists the ids). Nothing was changed.`;

/** Arrows bound to `id` redrawn between their ends (as they are in `byId`). */
function reroute(byId: Map<string, SketchElement>, id: string): SketchElement[] {
  const out: SketchElement[] = [];
  for (const a of byId.values()) {
    if (a.type !== "arrow" || a.isDeleted) continue;
    const s = a.startBinding?.elementId;
    const e = a.endBinding?.elementId;
    if (s !== id && e !== id) continue;
    const from = s ? byId.get(s) : undefined;
    const to = e ? byId.get(e) : undefined;
    if (!from || !to) continue;
    const fresh = arrowBetween(a.id, from, to);
    const next = bump(a, { x: fresh.x, y: fresh.y, width: fresh.width, height: fresh.height, points: fresh.points });
    byId.set(a.id, next);
    out.push(next);
    const label = (next.boundElements ?? []).find((b) => b.type === "text");
    const t = label ? byId.get(label.id) : undefined;
    if (t) {
      const p = next.points![next.points!.length - 1]!;
      const moved = bump(t, { x: Math.round(next.x + p[0]! / 2 - t.width / 2), y: Math.round(next.y + p[1]! / 2 - t.height / 2) });
      byId.set(t.id, moved);
      out.push(moved);
    }
  }
  return out;
}

/** The label element of `el`: itself (a text), or its bound text. */
function labelElement(el: SketchElement, byId: Map<string, SketchElement>): SketchElement | undefined {
  if (el.type === "text") return el;
  const b = (el.boundElements ?? []).find((x) => x.type === "text");
  return b ? byId.get(b.id) : [...byId.values()].find((t) => t.containerId === el.id && !t.isDeleted);
}

/**
 * Moves, resizes, relabels and restyles elements by id, as steps: a move or resize glides
 * in a few frames (a label stays centred, arrows follow), a relabel erases and types. An
 * unknown id is an ERROR and nothing is planned.
 */
export function planUpdate(scene: Scene, changes: readonly ElementChange[]): DrawPlan | string {
  if (!Array.isArray(changes) || changes.length === 0) return "ERROR: give the changes (each with an element id).";
  const byId = new Map(live(scene.elements).map((e) => [e.id, e]));
  for (const c of changes) if (!byId.has(String(c?.id ?? ""))) return unknownId(String(c?.id ?? ""));
  const taken = new Set(scene.elements.map((e) => e.id));
  const steps: DrawStep[] = [];
  const created: DrawPlan["created"] = [];
  for (const c of changes) {
    const id = String(c.id);
    const start = byId.get(id)!;
    const what: string[] = [];
    const target = { x: num(c.x) ?? start.x, y: num(c.y) ?? start.y, width: Math.max(1, num(c.width) ?? start.width), height: Math.max(1, num(c.height) ?? start.height) };
    const geometry = target.x !== start.x || target.y !== start.y || target.width !== start.width || target.height !== start.height;
    if (geometry && start.type !== "arrow" && start.type !== "line") {
      for (let f = 1; f <= MOVE_FRAMES; f++) {
        const k = f / MOVE_FRAMES;
        const lerp = (a: number, b: number) => Math.round(a + (b - a) * k);
        const el = bump(byId.get(id)!, { x: lerp(start.x, target.x), y: lerp(start.y, target.y), width: lerp(start.width, target.width), height: lerp(start.height, target.height) });
        byId.set(id, el);
        const put = [el];
        const label = el.type !== "text" ? labelElement(el, byId) : undefined;
        if (label) {
          const centred = centre(bump(label, {}), el);
          byId.set(label.id, centred);
          put.push(centred);
        }
        put.push(...reroute(byId, id));
        steps.push({ put, focus: [id] });
      }
      if (target.x !== start.x || target.y !== start.y) what.push(`moved to (${Math.round(target.x)}, ${Math.round(target.y)})`);
      if (target.width !== start.width || target.height !== start.height) what.push(`resized ${Math.round(start.width)}×${Math.round(start.height)} → ${Math.round(target.width)}×${Math.round(target.height)}`);
    }
    if (c.stroke_color !== undefined || c.background_color !== undefined) {
      const el = bump(byId.get(id)!, { ...(c.stroke_color ? { strokeColor: String(c.stroke_color) } : {}), ...(c.background_color ? { backgroundColor: String(c.background_color) } : {}) });
      byId.set(id, el);
      steps.push({ put: [el], focus: [id] });
      what.push("restyled");
    }
    if (typeof c.label === "string") {
      const el = byId.get(id)!;
      const next = c.label;
      if (el.type === "frame") {
        const f = bump(el, { name: next });
        byId.set(id, f);
        steps.push({ put: [f], focus: [id] });
      } else {
        let label = labelElement(el, byId);
        const old = String(label?.text ?? "");
        const put: SketchElement[] = [];
        if (!label) {
          // A shape with no label yet gets one.
          const tid = freeId(`${id}-label`, taken);
          taken.add(tid);
          const container = bump(el, { boundElements: [...(el.boundElements ?? []), { id: tid, type: "text" }] });
          byId.set(id, container);
          put.push(container);
          label = el.type === "arrow" ? textElement(tid, el.x, el.y, "", { fontSize: 16, containerId: id }) : boundText(container, tid, "");
        }
        const container = label.containerId ? byId.get(label.containerId) : undefined;
        const empty = setText(label, "", container && container.type !== "arrow" ? container : undefined);
        byId.set(label.id, { ...empty, text: next, originalText: next });
        put.push(empty);
        steps.push({ put, label: { id: label.id, text: next }, focus: [id] });
        what.push(`label "${old}" → "${next}"`);
      }
    }
    created.push({ id, type: start.type, label: what.join(", ") || "unchanged" });
  }
  return { steps, created };
}

/** Erases elements by id, one at a time (each with its label; arrows to it come loose). An unknown id is an ERROR. */
export function planErase(scene: Scene, ids: readonly string[]): DrawPlan | string {
  if (!Array.isArray(ids) || ids.length === 0) return "ERROR: give the ids of the elements to erase.";
  const byId = new Map(live(scene.elements).map((e) => [e.id, e]));
  for (const id of ids) if (!byId.has(String(id))) return unknownId(String(id));
  const steps: DrawStep[] = [];
  const created: DrawPlan["created"] = [];
  const all = live(scene.elements);
  for (const raw of ids) {
    const id = String(raw);
    const el = byId.get(id);
    if (!el) continue;
    const put: SketchElement[] = [bump(el, { isDeleted: true })];
    const label = el.type !== "text" ? labelElement(el, byId) : undefined;
    if (label) put.push(bump(label, { isDeleted: true }));
    for (const a of byId.values()) {
      if (a.type !== "arrow" || a.id === id) continue;
      const s = a.startBinding?.elementId === id;
      const e = a.endBinding?.elementId === id;
      if (!s && !e) continue;
      const loose = bump(a, { ...(s ? { startBinding: null } : {}), ...(e ? { endBinding: null } : {}) });
      byId.set(a.id, loose);
      put.push(loose);
    }
    for (const p of put) if (p.isDeleted) byId.delete(p.id);
    steps.push({ put, focus: [id] });
    created.push({ id, type: el.type, label: labelOf(el, all) });
  }
  return { steps, created };
}
