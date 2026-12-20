import { describe, it, expect } from "vitest";
import { emptyScene, frameElement, labelOf, live, shapeElement, boundText, textElement, lineElement, arrowBetween, type Scene, type SketchElement } from "../sketch";
import { applyStep, describeScene, planDraw, planElements, planErase, planUpdate, sceneChanges, MOVE_FRAMES, type DrawPlan, type ComponentSpec } from "../sketch-draw";

function drawAll(scene: Scene, plan: DrawPlan): SketchElement[] {
  let els = scene.elements;
  for (const s of plan.steps) {
    els = applyStep(els, s);
    if (s.label) els = els.map((e) => (e.id === s.label!.id ? { ...e, text: s.label!.text, originalText: s.label!.text } : e));
  }
  return els;
}
const ok = (p: DrawPlan | string): DrawPlan => {
  if (typeof p === "string") throw new Error(p);
  return p;
};
const sceneOf = (elements: SketchElement[]): Scene => ({ ...emptyScene(), elements });
const drawn = (input: Parameters<typeof planDraw>[1], scene = emptyScene()) => drawAll(scene, ok(planDraw(scene, input)));
const component = (c: ComponentSpec) => drawn({ components: [c] });
const byId = (els: SketchElement[], id: string) => els.find((e) => e.id === id)!;
const texts = (els: SketchElement[]) => els.filter((e) => e.type === "text").map((e) => e.text);

describe("planDraw: primitive details", () => {
  it("a text element: its text typed (or its label), its font size, its place and colours kept", () => {
    const els = drawn({ elements: [{ type: "text", id: "t", text: "Hello", font_size: 32, x: 10, y: 20, stroke_color: "#e03131" }, { type: "text", id: "u", label: "From label" }] });
    expect(byId(els, "t")).toMatchObject({ text: "Hello", fontSize: 32, x: 10, y: 20, strokeColor: "#e03131" });
    expect(byId(els, "u").text).toBe("From label");
  });

  it("an empty text still gets an id and is put as is (nothing to type)", () => {
    const plan = ok(planDraw(emptyScene(), { elements: [{ type: "text" }] }));
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]!.label).toBeUndefined();
    expect(plan.created[0]!.id).toMatch(/^text-/);
  });

  it("a line through given points, or a default 200-wide line at the cursor", () => {
    const pts = drawn({ elements: [{ type: "line", id: "l", points: [[0, 0], [50, "x" as never], [null as never, 10]] }] });
    expect(byId(pts, "l").points).toEqual([[0, 0], [50, 0], [0, 10]]);
    const plain = drawn({ elements: [{ type: "line", id: "m" }] });
    expect(byId(plain, "m").width).toBe(200);
  });

  it("a frame (400×300 by default, named by its label) and shapes drawn into it", () => {
    const frame = drawn({ elements: [{ type: "frame", id: "f", label: "Login page" }] });
    expect(byId(frame, "f")).toMatchObject({ type: "frame", width: 400, height: 300, name: "Login page" });
    const inside = drawn({ elements: [{ type: "rectangle", id: "r", frame: "f", background_color: "#a5d8ff" }] }, sceneOf(frame));
    expect(byId(inside, "r")).toMatchObject({ frameId: "f", backgroundColor: "#a5d8ff" });
    expect(planDraw(emptyScene(), { elements: [{ type: "rectangle", frame: "nowhere" }] })).toMatch(/there's no frame "nowhere"/);
    expect(planDraw(sceneOf([shapeElement("rectangle", "box", 0, 0, 1, 1)]), { elements: [{ type: "text", frame: "box" }] })).toMatch(/no frame "box"/);
  });

  it("a diamond is 100 high by default; an unlabelled shape is named after its type", () => {
    const plan = ok(planDraw(emptyScene(), { elements: [{ type: "diamond" }] }));
    expect(plan.steps[0]!.put[0]!.height).toBe(100);
    expect(plan.created[0]!.id).toMatch(/^diamond-/);
  });

  it("refuses a taken id for a text, a line, a frame and an arrow", () => {
    const scene = sceneOf([shapeElement("rectangle", "a", 0, 0, 10, 10), shapeElement("rectangle", "b", 100, 0, 10, 10)]);
    for (const type of ["text", "line", "frame"] as const) expect(planDraw(scene, { elements: [{ type, id: "a" }] })).toBe('ERROR: the id "a" is already on the board.');
    expect(planDraw(scene, { elements: [{ type: "arrow", id: "b", from: "a", to: "b" }] })).toBe('ERROR: the id "b" is already on the board.');
  });

  it("an arrow whose end is missing names it; an arrow's colour; an arrow from a shape to itself binds it once", () => {
    const scene = sceneOf([shapeElement("rectangle", "a", 0, 0, 100, 60)]);
    expect(planDraw(scene, { elements: [{ type: "arrow", from: "a", to: "ghost" }] })).toBe(`ERROR: the arrow's end "ghost" isn't on the board (give an element id).`);
    expect(planDraw(scene, { elements: [{ type: "arrow", from: "a" }] })).toBe(`ERROR: the arrow's end "" isn't on the board (give an element id).`);
    expect(planDraw(scene, { elements: [{ type: "arrow", to: "a" }] })).toMatch(/the arrow's start "" isn't on the board/);
    const plan = ok(planDraw(scene, { elements: [{ type: "arrow", id: "loop", from: "a", to: "a", stroke_color: "#2f9e44" }] }));
    const els = drawAll(scene, plan);
    expect(byId(els, "loop").strokeColor).toBe("#2f9e44");
    expect(byId(els, "a").boundElements).toEqual([{ id: "loop", type: "arrow" }]);
    // Unlabelled ends are named by their ids.
    expect(plan.created[0]!.label).toBe("a → a");
  });

  it("an arrow's end found by a label is never a text or another arrow", () => {
    const scene = sceneOf([textElement("note", 0, 0, "Cart"), shapeElement("rectangle", "b", 0, 100, 10, 10)]);
    expect(planDraw(scene, { elements: [{ type: "arrow", from: "Cart", to: "b" }] })).toMatch(/the arrow's start "Cart"/);
  });
});

describe("planDraw: each wireframe kit component", () => {
  it("button: a filled rectangle with its label, 'Button' by default", () => {
    const els = component({ component: "button", id: "go" });
    expect(byId(els, "go").backgroundColor).toBe("#a5d8ff");
    expect(labelOf(byId(els, "go"), els)).toBe("Button");
  });

  it("text input: a caption above the box, and a placeholder from its first item", () => {
    const els = component({ component: "text_input", id: "email", label: "Email", items: ["you@example.com"] });
    expect(texts(els)).toEqual(["Email", "you@example.com"]);
    expect(byId(els, "email").y).toBe(26);
    expect(texts(component({ component: "text_input" }))).toEqual(["Label"]);
  });

  it("checkbox: filled when checked, 'Option' by default", () => {
    expect(byId(component({ component: "checkbox", id: "c", checked: true }), "c").backgroundColor).toBe("#868e96");
    const off = component({ component: "checkbox", id: "c" });
    expect(byId(off, "c").backgroundColor).not.toBe("#868e96");
    expect(texts(off)).toEqual(["Option"]);
  });

  it("toggle: its knob on the right when checked, on the left when not", () => {
    const on = component({ component: "toggle", id: "t", checked: true, x: 0, y: 0 });
    const off = component({ component: "toggle", id: "t", x: 0, y: 0 });
    const knob = (els: SketchElement[]) => els.find((e) => e.type === "ellipse")!;
    expect(knob(on).x).toBe(27);
    expect(knob(off).x).toBe(3);
    expect(byId(on, "t").backgroundColor).toBe("#b2f2bb");
    expect(texts(off)).toEqual(["Setting"]);
  });

  it("select: labelled by its label, else its first item, else 'Choose…', with a caret", () => {
    expect(labelOf(byId(component({ component: "select", id: "s", items: ["Chile"] }), "s"), component({ component: "select", id: "s", items: ["Chile"] }))).toBe("Chile");
    const none = component({ component: "select", id: "s" });
    expect(labelOf(byId(none, "s"), none)).toBe("Choose…");
    expect(texts(none)).toContain("▾");
  });

  it("card: a title and one line per item, taller with more items", () => {
    const els = component({ component: "card", id: "k", items: ["One", "Two", "Three"] });
    expect(texts(els)).toEqual(["Card", "One", "Two", "Three"]);
    expect(byId(els, "k").height).toBe(90 + 3 * 28);
  });

  it("list: bulleted items under an optional title; one 'Item' when empty", () => {
    expect(texts(component({ component: "list", label: "Todo", items: ["Milk"] }))).toEqual(["Todo", "• Milk"]);
    const empty = component({ component: "list", id: "l" });
    expect(texts(empty)).toEqual(["• Item"]);
    expect(byId(empty, "l").height).toBe(24 + 32);
  });

  it("table: a cell per value (the header row shaded); rows that aren't arrays are one cell; a default column", () => {
    const els = component({ component: "table", id: "tb", rows: [["Name", "Age"], ["Ana", "30"]] });
    const cells = els.filter((e) => e.id.startsWith("tb-r"));
    expect(cells.filter((e) => e.type === "rectangle")).toHaveLength(4);
    expect(cells.find((e) => e.id.startsWith("tb-r1c1") && e.type === "rectangle")!.backgroundColor).toBe("#e9ecef");
    expect(byId(els, "tb").width).toBe(260);
    expect(texts(component({ component: "table", rows: ["solo" as never] }))).toEqual(["solo"]);
    expect(texts(component({ component: "table" }))).toEqual(["Column"]);
  });

  it("navbar: a brand on the left and its items on the right", () => {
    const els = component({ component: "navbar", id: "n", items: ["Docs", "Blog"], x: 0, y: 0 });
    expect(texts(els)).toEqual(["Brand", "Docs", "Blog"]);
    const docs = els.find((e) => e.text === "Docs")!;
    expect(docs.x).toBe(720 - 2 * 110);
  });

  it("sidebar: an optional title, items below it, at least 300 high", () => {
    const titled = component({ component: "sidebar", label: "Menu", items: ["Home"], x: 0, y: 0 });
    expect(titled.find((e) => e.text === "Home")!.y).toBe(60);
    const plain = component({ component: "sidebar", id: "sb", items: ["Home"], x: 0, y: 0 });
    expect(plain.find((e) => e.text === "Home")!.y).toBe(20);
    expect(byId(plain, "sb").height).toBe(300);
  });

  it("tabs: one per item, the first one active and holding the id; one tab when there are no items", () => {
    const els = component({ component: "tabs", id: "tabs", items: ["A", "B", "C"] });
    expect(byId(els, "tabs").backgroundColor).toBe("#a5d8ff");
    expect(els.filter((e) => e.type === "rectangle")).toHaveLength(3);
    expect(texts(component({ component: "tabs", label: "Only" }))).toEqual(["Only"]);
    expect(texts(component({ component: "tabs" }))).toEqual(["Tab"]);
  });

  it("modal: a title, a close mark, its lines and an OK button", () => {
    expect(texts(component({ component: "modal", items: ["Sure?"] }))).toEqual(["Dialog", "×", "Sure?", "OK"]);
  });

  it("image: a crossed box with an optional caption", () => {
    const els = component({ component: "image", label: "Logo" });
    expect(els.filter((e) => e.type === "line")).toHaveLength(2);
    expect(texts(els)).toEqual(["Logo"]);
    expect(texts(component({ component: "image" }))).toEqual([]);
  });

  it("text block: a text element with the component's id, 'Text' by default", () => {
    const els = component({ component: "text_block", id: "tb" });
    expect(byId(els, "tb")).toMatchObject({ type: "text", text: "Text" });
  });

  it("a component's explicit size and place win; its explicit id can't be taken", () => {
    const els = component({ component: "card", id: "k", x: 5, y: 6, width: 111, height: 77 });
    expect(byId(els, "k")).toMatchObject({ x: 5, y: 6, width: 111, height: 77 });
    expect(planDraw(sceneOf([shapeElement("rectangle", "k", 0, 0, 1, 1)]), { components: [{ component: "card", id: "k" }] })).toBe('ERROR: the id "k" is already on the board.');
  });
});

describe("planElements: Mermaid edge cases", () => {
  it("refuses an empty diagram and one whose ids clash with the board's", () => {
    expect(planElements(emptyScene(), [])).toBe("ERROR: the diagram has no elements.");
    expect(planElements(emptyScene(), [{ ...shapeElement("rectangle", "x", 0, 0, 1, 1), isDeleted: true }])).toBe("ERROR: the diagram has no elements.");
    const scene = sceneOf([shapeElement("rectangle", "x", 0, 0, 1, 1)]);
    expect(planElements(scene, [shapeElement("rectangle", "x", 0, 0, 1, 1)])).toMatch(/clash with the board's/);
  });

  it("free texts are typed after the shapes; an arrow's label is typed after it; ends outside the diagram are dropped", () => {
    const a = shapeElement("rectangle", "a", 0, 0, 100, 50);
    const free = textElement("title", 0, -40, "Flow\nchart");
    const arrow = { ...arrowBetween("ar", a, a), startBinding: { elementId: "a" }, endBinding: { elementId: "elsewhere" }, boundElements: [{ id: "ar-t", type: "text" }] } as SketchElement;
    const label = textElement("ar-t", 0, 0, "yes", { containerId: "ar" });
    const line = lineElement("ln", [[0, 0], [10, 10]]);
    const plan = ok(planElements(emptyScene(), [line, arrow, label, free, a]));
    expect(plan.steps.map((s) => s.put[0]!.id)).toEqual(["a", "title", "ln", "ar", "ar-t"]);
    const put = plan.steps.find((s) => s.put[0]!.id === "ar")!.put[0]!;
    expect(put.startBinding).toEqual({ elementId: "a" });
    expect(put.endBinding).toBeNull();
    expect(plan.created.find((c) => c.id === "title")!.label).toBe("Flow chart");
    expect(plan.created.find((c) => c.id === "ar")!.label).toBe("a → ? (yes)");
    expect(plan.created.find((c) => c.id === "ln")!.label).toBe("? → ?");
  });
});

describe("describeScene: groups, frames, fills and loose arrows", () => {
  it("lists groups, frames (named or not, empty or not), fills, and arrows with free ends", () => {
    const f = frameElement("f1", 0, 0, 400, 300, "Page");
    const g = frameElement("f2", 500, 0, 100, 100, null);
    const box = shapeElement("rectangle", "box", 10, 10, 50, 50, { frameId: "f1", groupIds: ["g1"], backgroundColor: "#ffc9c9" });
    const loose = { ...arrowBetween("ar", box, box), startBinding: null, endBinding: null, boundElements: [{ id: "ar-t", type: "text" }] } as SketchElement;
    const text = describeScene("ui", sceneOf([f, g, box, loose, textElement("ar-t", 0, 0, "go", { containerId: "ar" })]));
    expect(text).toContain("- box: rectangle at (10, 10) size 50×50 · group g1 · in frame f1 · fill #ffc9c9");
    expect(text).toContain("Groups:\n- g1: box");
    expect(text).toContain('- f1 "Page": box');
    expect(text).toContain("- f2: (empty)");
    expect(text).toContain("- ar: (free start) → (free end) (go) — from nothing to nothing");
  });
});

describe("sceneChanges: every kind of change", () => {
  it("a resized, restyled shape, a relabelled bound text, and a removed bound text isn't counted on its own", () => {
    const box = shapeElement("rectangle", "box", 0, 0, 100, 50, { boundElements: [{ id: "box-t", type: "text" }] });
    const before = sceneOf([box, boundText(box, "box-t", "Old"), shapeElement("ellipse", "e", 0, 100, 40, 40)]);
    const grown = { ...box, width: 200, strokeColor: "#e03131" };
    const after = sceneOf([grown, boundText(grown, "box-t", "New"), shapeElement("ellipse", "e", 1, 101, 41, 41)]);
    const c = sceneChanges(before, after);
    expect(c.lines).toContain('changed the text of rectangle box: "Old" → "New"');
    expect(c.lines.some((l) => l.includes("resized from 100×50 to 200×50") && l.includes("restyled"))).toBe(true);
    // Within 2 units: not a change.
    expect(c.lines.some((l) => l.includes("(e)") || l.includes("ellipse e"))).toBe(false);
    expect(c.changed).toBe(2);
    const gone = sceneChanges(before, sceneOf([shapeElement("ellipse", "e", 0, 100, 40, 40)]));
    expect(gone).toMatchObject({ removed: 1, added: 0 });
  });
});

describe("planUpdate: details", () => {
  const scene = () => {
    const a = shapeElement("rectangle", "a", 0, 0, 100, 60);
    const b = shapeElement("rectangle", "b", 300, 0, 100, 60);
    const ar = { ...arrowBetween("ar", a, b), startBinding: { elementId: "a" }, endBinding: { elementId: "b" }, boundElements: [{ id: "ar-t", type: "text" }] } as SketchElement;
    const arT = textElement("ar-t", 150, 20, "go", { containerId: "ar" });
    const bare = { ...arrowBetween("bare", a, b), startBinding: { elementId: "a" }, endBinding: null } as SketchElement;
    return sceneOf([{ ...a, boundElements: [{ id: "ar", type: "arrow" }] }, { ...b, boundElements: [{ id: "ar", type: "arrow" }] }, ar, arT, bare, frameElement("fr", 0, 200, 200, 200, "Old"), textElement("note", 0, 500, "Hi"), lineElement("ln", [[0, 0], [5, 5]])]);
  };

  it("refuses no changes at all", () => {
    expect(planUpdate(scene(), [])).toBe("ERROR: give the changes (each with an element id).");
  });

  it("moves in MOVE_FRAMES frames, the arrow's label following its middle; a loose arrow isn't rerouted", () => {
    const plan = ok(planUpdate(scene(), [{ id: "b", x: 300, y: 200 }]));
    expect(plan.steps).toHaveLength(MOVE_FRAMES);
    const els = drawAll(scene(), plan);
    expect(byId(els, "b").y).toBe(200);
    expect(byId(els, "ar-t").y).toBeGreaterThan(20);
    expect(plan.steps.every((s) => !s.put.some((e) => e.id === "bare"))).toBe(true);
    expect(plan.created[0]!.label).toBe("moved to (300, 200)");
  });

  it("an arrow's or a line's geometry isn't animated (it follows its ends)", () => {
    const plan = ok(planUpdate(scene(), [{ id: "ln", x: 99 }, { id: "ar", width: 5 }]));
    expect(plan.steps).toHaveLength(0);
    expect(plan.created.map((c) => c.label)).toEqual(["unchanged", "unchanged"]);
  });

  it("renames a frame; relabels a text element; labels an arrow and a shape that had none", () => {
    const plan = ok(planUpdate(scene(), [{ id: "fr", label: "New" }, { id: "note", label: "Bye" }, { id: "bare", label: "maybe" }, { id: "a", label: "A" }]));
    const els = drawAll(scene(), plan);
    expect(byId(els, "fr").name).toBe("New");
    expect(byId(els, "note").text).toBe("Bye");
    expect(labelOf(byId(els, "bare"), els)).toBe("maybe");
    expect(byId(els, "bare-label").containerId).toBe("bare");
    expect(labelOf(byId(els, "a"), els)).toBe("A");
    expect(byId(els, "a").boundElements).toContainEqual({ id: "ar", type: "arrow" });
    expect(plan.created.find((c) => c.id === "note")!.label).toBe('label "Hi" → "Bye"');
  });

  it("restyles only the colour given", () => {
    const els = drawAll(scene(), ok(planUpdate(scene(), [{ id: "a", stroke_color: "#e03131" }])));
    expect(byId(els, "a")).toMatchObject({ strokeColor: "#e03131", backgroundColor: scene().elements[0]!.backgroundColor });
  });
});

describe("planErase: details", () => {
  it("refuses no ids; erases a text element alone; an id given twice is erased once; a loose arrow's start comes loose", () => {
    const a = shapeElement("rectangle", "a", 0, 0, 10, 10);
    const b = shapeElement("rectangle", "b", 100, 0, 10, 10);
    const ar = { ...arrowBetween("ar", a, b), startBinding: { elementId: "a" }, endBinding: { elementId: "b" } } as SketchElement;
    const s = sceneOf([a, b, ar, textElement("t", 0, 50, "x")]);
    expect(planErase(s, [])).toBe("ERROR: give the ids of the elements to erase.");
    const plan = ok(planErase(s, ["t", "a", "a"]));
    expect(plan.steps).toHaveLength(2);
    const els = drawAll(s, plan);
    expect(live(els).map((e) => e.id)).toEqual(["b", "ar"]);
    expect(byId(els, "ar")).toMatchObject({ startBinding: null, endBinding: { elementId: "b" } });
  });
});

describe("smaller cases", () => {
  it("an unnamed frame has no name; an empty table cell has no label; an empty card line is put, not typed", () => {
    expect(byId(drawn({ elements: [{ type: "frame", id: "f" }] }), "f").name).toBeNull();
    const table = component({ component: "table", id: "t", rows: [["A", ""]] });
    const empty = table.find((e) => e.id.startsWith("t-r1c2"))!;
    expect(empty.boundElements ?? []).toEqual([]);
    const plan = ok(planDraw(emptyScene(), { components: [{ component: "card", items: [""] }] }));
    expect(plan.steps.filter((s) => s.label).map((s) => s.label!.text)).toEqual(["Card"]);
  });

  it("describeScene names an arrow's unlabelled ends by their ids", () => {
    const a = shapeElement("rectangle", "a", 0, 0, 10, 10);
    const b = shapeElement("rectangle", "b", 100, 0, 10, 10);
    const ar = { ...arrowBetween("ar", a, b), startBinding: { elementId: "a" }, endBinding: { elementId: "b" } } as SketchElement;
    expect(describeScene("x", sceneOf([a, b, ar]))).toContain("- ar: a → b — from a to b");
  });

  it("planUpdate moves a free text (no label to centre); finds a shape's label by its container; an id-less change is unknown", () => {
    const t = textElement("note", 0, 0, "Hi");
    const box = shapeElement("rectangle", "box", 0, 100, 200, 100);
    const label = textElement("box-t", 0, 0, "Old", { containerId: "box" });
    const s = sceneOf([t, box, label]);
    const els = drawAll(s, ok(planUpdate(s, [{ id: "note", x: 50 }, { id: "box", label: "New" }])));
    expect(byId(els, "note").x).toBe(50);
    expect(byId(els, "box-t").text).toBe("New");
    expect(planUpdate(s, [{} as never])).toBe('ERROR: no element with id "" on the board (read_board lists the ids). Nothing was changed.');
  });

  it("sceneChanges: an unchanged label and an unchanged text aren't changes", () => {
    const box = shapeElement("rectangle", "box", 0, 0, 100, 50, { boundElements: [{ id: "box-t", type: "text" }] });
    const s = sceneOf([box, boundText(box, "box-t", "Same"), textElement("t", 0, 100, "Same")]);
    expect(sceneChanges(s, s)).toEqual({ added: 0, removed: 0, changed: 0, lines: [] });
  });
});

describe("scenes made elsewhere (only the required fields)", () => {
  it("are described, diffed and changed without their optional fields", () => {
    const bare = (o: Record<string, unknown>) => o as unknown as SketchElement;
    const before = sceneOf([bare({ id: "r", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }), bare({ id: "t", type: "text", x: 0, y: 50, width: 10, height: 10 })]);
    expect(describeScene("x", before)).toContain("- r: rectangle at (0, 0) size 10×10");
    const after = sceneOf([bare({ id: "r", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }), bare({ id: "t", type: "text", x: 0, y: 50, width: 10, height: 10, text: "now" })]);
    expect(sceneChanges(before, after).lines).toEqual(['text "now" (t): text "" → "now"']);
    const els = drawAll(before, ok(planUpdate(before, [{ id: "r", label: "Box" }])));
    expect(labelOf(byId(els, "r"), els)).toBe("Box");
  });
});
