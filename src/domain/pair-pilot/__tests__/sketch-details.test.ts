import { describe, it, expect } from "vitest";
import { arrowBetween, boundText, emptyScene, frameElement, freeId, labelOf, lineElement, parseScene, serializeScene, setLabelInScene, shapeElement, textElement, uniqueId } from "../sketch";

describe("parseScene: whatever a board holds", () => {
  it("nothing, JSON null, a number, or broken JSON read as an empty scene", () => {
    for (const junk of [null, undefined, "", "null", "42", "{not json"]) expect(parseScene(junk)).toEqual(emptyScene());
  });

  it("keeps only elements with an id, and fills in a missing version, source, appState and files", () => {
    const s = parseScene(JSON.stringify({ elements: [null, 3, { type: "rectangle" }, { id: "a", type: "rectangle" }], appState: "x", files: 7 }));
    expect(s.elements.map((e) => e.id)).toEqual(["a"]);
    expect(s).toMatchObject({ version: 2, source: "workstreams", appState: { viewBackgroundColor: "#ffffff" }, files: {} });
    expect(parseScene(JSON.stringify({ elements: "nope" })).elements).toEqual([]);
  });

  it("keeps a scene's own version, source, appState and files", () => {
    const s = parseScene(JSON.stringify({ version: 3, source: "excalidraw.com", elements: [], appState: { gridSize: 20 }, files: { f: { id: "f" } } }));
    expect(s).toMatchObject({ version: 3, source: "excalidraw.com", appState: { gridSize: 20 }, files: { f: { id: "f" } } });
  });
});

describe("ids", () => {
  it("freeId: the slug itself when free, else the next numbered one; 'el' when nothing's left of it", () => {
    expect(freeId("Login Form!", new Set())).toBe("login-form");
    expect(freeId("login", new Set(["login", "login-2"]))).toBe("login-3");
    expect(freeId("¿¿", new Set())).toBe("el");
  });

  it("uniqueId: a readable slug and a random suffix, never one taken; 'el' when nothing's left of the name", () => {
    expect(uniqueId("!!!", new Set())).toMatch(/^el-[a-z0-9]{6}$/);
    const taken = new Set<string>();
    for (let i = 0; i < 50; i++) taken.add(uniqueId("x", taken));
    expect(taken.size).toBe(50);
  });
});

describe("elements", () => {
  it("an ellipse and a diamond are rounded; a rectangle has Excalidraw's adaptive rounding", () => {
    expect(shapeElement("rectangle", "r", 0, 0, 1, 1).roundness).toEqual({ type: 3 });
    expect(shapeElement("diamond", "d", 0, 0, 1, 1).roundness).toEqual({ type: 2 });
    expect(shapeElement("ellipse", "e", 0, 0, 1, 1).roundness).toEqual({ type: 2 });
  });

  it("a bound text joins its container's groups and is centred in it", () => {
    const box = shapeElement("rectangle", "b", 0, 0, 200, 100, { groupIds: ["g"] });
    const t = boundText(box, "b-t", "Hi");
    expect(t).toMatchObject({ containerId: "b", groupIds: ["g"] });
    expect(t.x + t.width / 2).toBeCloseTo(100, 0);
  });

  it("an arrow between two elements at the same centre is a point there", () => {
    const a = shapeElement("rectangle", "a", 0, 0, 100, 100);
    const ar = arrowBetween("ar", a, a);
    expect(ar).toMatchObject({ x: 50, y: 50, points: [[0, 0], [0, 0]] });
  });

  it("an arrow leaves straight up or sideways when its ends are aligned", () => {
    const a = shapeElement("rectangle", "a", 0, 0, 100, 100);
    expect(arrowBetween("v", a, shapeElement("rectangle", "b", 0, 300, 100, 100)).points).toEqual([[0, 0], [0, 188]]);
    expect(arrowBetween("h", a, shapeElement("rectangle", "c", 300, 0, 100, 100)).points).toEqual([[0, 0], [188, 0]]);
  });

  it("a line with no points sits at the origin", () => {
    expect(lineElement("l", [])).toMatchObject({ x: 0, y: 0, points: [] });
  });

  it("labelOf: a text's own text, a frame's name, a shape's bound text (by binding or by container)", () => {
    const box = shapeElement("rectangle", "b", 0, 0, 10, 10);
    const free = textElement("t", 0, 0, "Hello");
    const label = textElement("l", 0, 0, "Inside", { containerId: "b" });
    expect(labelOf(free, [])).toBe("Hello");
    expect(labelOf(frameElement("f", 0, 0, 1, 1, "Page"), [])).toBe("Page");
    expect(labelOf(frameElement("f", 0, 0, 1, 1, null), [])).toBe("");
    expect(labelOf(box, [box, label])).toBe("Inside");
    expect(labelOf(box, [box, { ...label, isDeleted: true }])).toBe("");
  });
});

describe("setLabelInScene", () => {
  it("an unknown id leaves the content as it is", () => {
    const content = serializeScene(emptyScene());
    expect(setLabelInScene(content, "nope", "x")).toBe(content);
  });

  it("a bound label stays centred in its shape; an arrow's label and a free text just change", () => {
    const box = shapeElement("rectangle", "b", 0, 0, 300, 100);
    const ar = arrowBetween("ar", box, shapeElement("rectangle", "c", 500, 0, 10, 10));
    const scene = { ...emptyScene(), elements: [box, boundText(box, "b-t", ""), ar, textElement("ar-t", 7, 9, "", { containerId: "ar" }), textElement("free", 3, 4, "")] };
    let content = serializeScene(scene);
    content = setLabelInScene(content, "b-t", "Centred");
    content = setLabelInScene(content, "ar-t", "yes");
    content = setLabelInScene(content, "free", "note");
    const els = parseScene(content).elements;
    const t = els.find((e) => e.id === "b-t")!;
    expect(t.text).toBe("Centred");
    expect(Math.abs(t.x + t.width / 2 - 150)).toBeLessThanOrEqual(1);
    expect(els.find((e) => e.id === "ar-t")).toMatchObject({ text: "yes", x: 7, y: 9 });
    expect(els.find((e) => e.id === "free")).toMatchObject({ text: "note", x: 3, y: 4 });
  });
});
