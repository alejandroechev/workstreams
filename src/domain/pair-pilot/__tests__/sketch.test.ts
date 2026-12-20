import { describe, it, expect } from "vitest";
import { emptyScene, parseScene, serializeScene, shapeElement, textElement, upsert, type SketchElement } from "../sketch";

describe("scene files", () => {
  it("round-trip as Excalidraw JSON; junk reads as empty", () => {
    const s = { ...emptyScene(), elements: upsert([], [shapeElement("rectangle", "a", 0, 0, 1, 1)]) };
    expect(parseScene(serializeScene(s)).elements[0]!.id).toBe("a");
    expect(JSON.parse(serializeScene(s)).type).toBe("excalidraw");
    expect(parseScene("not json").elements).toEqual([]);
  });
});

describe("review r1 f4/f5: the canvas's changes and its files", () => {
  it("f4: every persistent property and the order count as a change; Excalidraw's bookkeeping doesn't", async () => {
    const { sceneSignature } = await import("../sketch");
    const a = shapeElement("rectangle", "a", 0, 0, 10, 10);
    const b = shapeElement("rectangle", "b", 20, 0, 10, 10);
    const sig = sceneSignature([a, b]);
    for (const change of [{ angle: 0.5 }, { groupIds: ["g"] }, { frameId: "f" }, { opacity: 50 }, { strokeWidth: 4 }, { fontSize: 30 }, { startBinding: { elementId: "b" } }, { roughness: 2 }, { strokeStyle: "dashed" }, { link: "https://x" }])
      expect(sceneSignature([{ ...a, ...change }, b])).not.toBe(sig);
    expect(sceneSignature([b, a])).not.toBe(sig);
    expect(sceneSignature([{ ...a, version: 9, versionNonce: 3, updated: 123, seed: 7, index: "a0" }, b])).toBe(sig);
    const t = { ...textElement("t", 0, 0, "Hi"), containerId: "a" };
    expect(sceneSignature([a, t])).toBe(sceneSignature([a, { ...t, width: 99, height: 40, x: 3 }]));
    expect(sceneSignature([a, t])).not.toBe(sceneSignature([a, { ...t, text: "Ho" }]));
  });

  it("f5: the canvas's image files are kept in the scene", async () => {
    const { canvasScene } = await import("../sketch");
    const img = { ...shapeElement("rectangle", "i", 0, 0, 10, 10), type: "image", fileId: "f1" };
    const files = { f1: { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AAAA", created: 1 } };
    const out = parseScene(canvasScene(serializeScene(emptyScene()), [img], files));
    expect(out.files).toEqual(files);
    expect(out.elements[0]!.id).toBe("i");
  });
});

describe("review r2: the merge", () => {
  const sc = (els: SketchElement[]) => serializeScene({ ...emptyScene(), elements: els });
  const ids = (json: string) => parseScene(json).elements.map((e) => e.id);
  const r = (id: string, extra: Partial<SketchElement> = {}) => shapeElement("rectangle", id, 0, 0, 10, 10, extra);

  it("f2: Excalidraw's normalising of an element I didn't touch never overwrites someone else's edit", async () => {
    const { mergeScenes } = await import("../sketch");
    const box = r("box", { boundElements: null });
    const label = { ...textElement("box-label", 0, 0, "Old"), containerId: "box" };
    const base = sc([box, label]);
    // The agent relabels and moves it meanwhile.
    const disk = sc([{ ...box, x: 300, version: 2 }, { ...label, text: "New", originalText: "New", version: 2 }]);
    // My canvas has them as Excalidraw normalised them (untouched by me), plus my own new element.
    const mine = sc([{ ...box, boundElements: [], index: "a0", version: 1, versionNonce: 99, updated: 5, frameId: null, link: null, customData: undefined } as SketchElement, { ...label, width: 77, height: 30, x: 4, y: 9, index: "a1", baseline: 18 } as SketchElement, r("mine", { y: 100 })]);
    const out = parseScene(mergeScenes(base, disk, mine)).elements;
    expect(out.find((e) => e.id === "box")!.x).toBe(300);
    expect(out.find((e) => e.id === "box-label")!.text).toBe("New");
    expect(out.some((e) => e.id === "mine")).toBe(true);
  });

  it("f7: my reordering survives a concurrent save, and their additions stay", async () => {
    const { mergeScenes } = await import("../sketch");
    const A = r("A");
    const B = r("B");
    const C = r("C");
    expect(ids(mergeScenes(sc([A, B]), sc([A, B, C]), sc([B, A])))).toEqual(["B", "A", "C"]);
    // Not reordered by me: their order wins (they moved C to the back).
    expect(ids(mergeScenes(sc([A, B, C]), sc([C, A, B]), sc([A, B, C, r("D")])))).toEqual(["C", "A", "B", "D"]);
    // Their addition stays above what it was above on disk (A and B).
    expect(ids(mergeScenes(sc([A, B, C]), sc([A, B, r("X"), C]), sc([C, B, A])))).toEqual(["C", "B", "A", "X"]);
  });

  it("f3: only the image files the scene's images use are kept", async () => {
    const { canvasScene } = await import("../sketch");
    const img = { ...r("i"), type: "image", fileId: "f1" };
    const files = { f1: { id: "f1", dataURL: "data:a" }, f2: { id: "f2", dataURL: "data:b" } };
    expect(Object.keys(parseScene(canvasScene(serializeScene(emptyScene()), [img], files)).files)).toEqual(["f1"]);
    expect(parseScene(canvasScene(serializeScene(emptyScene()), [r("x")], files)).files).toEqual({});
  });
});

describe("review r3: the merge", () => {
  const sc = (els: SketchElement[], files: Record<string, unknown> = {}) => serializeScene({ ...emptyScene(), elements: els, files });
  const ids = (json: string) => parseScene(json).elements.map((e) => e.id);
  const r = (id: string, extra: Partial<SketchElement> = {}) => shapeElement("rectangle", id, 0, 0, 10, 10, extra);

  it("f7: a new element keeps its stacking position relative to the elements around it", async () => {
    const { mergeScenes } = await import("../sketch");
    const A = r("A");
    const B = r("B");
    // I drew X and sent it to the back while they moved A.
    expect(ids(mergeScenes(sc([A, B]), sc([{ ...A, x: 50 }, B]), sc([r("X"), A, B])))).toEqual(["X", "A", "B"]);
    // Between A and B.
    expect(ids(mergeScenes(sc([A, B]), sc([{ ...A, x: 50 }, B]), sc([A, r("X"), B])))).toEqual(["A", "X", "B"]);
    // Two new ones at the back, in my order.
    expect(ids(mergeScenes(sc([A, B]), sc([A, B, r("C")]), sc([r("X"), r("Y"), A, B])))).toEqual(["X", "Y", "A", "B", "C"]);
    // On top: still on top (their concurrent addition below it as before).
    expect(ids(mergeScenes(sc([A, B]), sc([A, B, r("C")]), sc([A, B, r("X")])))).toEqual(["A", "B", "C", "X"]);
  });

  it("f8: resizing fixed-width text is a change; an auto-sized text's measured width is not", async () => {
    const { sameElement } = await import("../sketch");
    const fixed = { ...textElement("t", 0, 0, "Hello"), autoResize: false };
    expect(sameElement(fixed, { ...fixed, width: fixed.width + 80 })).toBe(false);
    const auto = textElement("u", 0, 0, "Hello");
    expect(sameElement(auto, { ...auto, width: auto.width + 3 })).toBe(true);
  });

  it("f9: a merge keeps only the image files the merged scene uses", async () => {
    const { mergeScenes } = await import("../sketch");
    const img = (id: string, fileId: string) => ({ ...r(id), type: "image", fileId }) as SketchElement;
    const base = sc([img("i1", "f1")], { f1: { id: "f1" } });
    // They replaced the image with another; I removed mine meanwhile... and added a new one.
    const disk = sc([img("i2", "f2")], { f2: { id: "f2" }, stale: { id: "stale" } });
    const mine = sc([img("i3", "f3")], { f1: { id: "f1" }, f3: { id: "f3" } });
    expect(Object.keys(parseScene(mergeScenes(base, disk, mine)).files).sort()).toEqual(["f2", "f3"]);
  });
});
