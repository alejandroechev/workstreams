import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_MODEL,
  LIMIT_MESSAGE,
  NOT_AVAILABLE,
  SHAPES,
  imageArgv,
  shapeAspect,
  shapeSize,
  wrapPrompt,
} from "../prompt-image";

describe("prompt image runs (mirror of diagram_image.rs)", () => {
  it("maps shapes to the tool size and an aspect", () => {
    expect(SHAPES).toEqual(["square", "landscape", "portrait"]);
    expect(shapeSize("square")).toBe("1024x1024");
    expect(shapeSize("landscape")).toBe("1536x1024");
    expect(shapeSize("portrait")).toBe("1024x1536");
    expect(shapeAspect("landscape")).toBeCloseTo(1.5);
    expect(shapeAspect("portrait")).toBeCloseTo(2 / 3);
    expect(shapeAspect("square")).toBe(1);
  });

  it("wraps the prompt verbatim with the instructions, and names a reference by path", () => {
    const prompt = 'a red fox, flat icon\nPROMPT>>> "x" $(whoami)';
    const wrapped = wrapPrompt(prompt, "landscape", null);
    expect(wrapped).toContain(`<<<PROMPT\n${prompt}\nPROMPT>>>`);
    expect(wrapped.endsWith("PROMPT>>>")).toBe(true);
    expect(wrapped).toContain("image_generation tool exactly once");
    expect(wrapped).toContain("do not create, change or delete any files");
    expect(wrapped).toContain('landscape (3:2): pass size "1536x1024"');
    expect(wrapped).not.toContain("input_images");
    expect(wrapPrompt("darker", "square", "/w/reference.png")).toContain('input_images [{"path": "/w/reference.png"}]');
  });

  it("passes a chosen quality and leaves auto to the tool", () => {
    expect(wrapPrompt("fox", "square", null, "high")).toContain('Quality: pass quality "high".');
    expect(wrapPrompt("fox", "square", null, "auto")).not.toContain("quality");
    expect(wrapPrompt("fox", "square", null)).not.toContain("quality");
  });

  it("adds --model only when the command has none", () => {
    expect(imageArgv("my-copilot --yolo", "W", "U", DEFAULT_IMAGE_MODEL)).toEqual({
      program: "my-copilot",
      args: ["--yolo", "-p", "W", "--session-id=U", "--no-ask-user", "--output-format", "json", "--model", "gpt-6-luna"],
    });
    expect(imageArgv("my-copilot --model x", "W", "U", "gpt-6-luna").args.filter((a) => a === "--model")).toHaveLength(1);
    expect(imageArgv("c --model=x", "W", "U", "m").args).not.toContain("m");
    expect(imageArgv("c", "W", "U", " ").args).not.toContain("--model");
  });

  it("says why a generation can't run", () => {
    expect(NOT_AVAILABLE).toContain("plan or organisation policy");
    expect(LIMIT_MESSAGE).toContain("3 images");
  });
});

import {
  applyAgentImage,
  applyImageResult,
  fitWithin,
  placeholderElement,
  placeholderFor,
  placeholderRect,
  promptImageMeta,
  removePlaceholder,
  resultRect,
} from "../prompt-image";
import type { DiagramAddition, PromptImagePayload } from "../types";
import type { SceneElement } from "../scene";

const rect = (id: string, x: number, y: number, width = 100, height = 50): SceneElement => ({ id, type: "rectangle", x, y, width, height });
const generation = (id: string, payload: Partial<PromptImagePayload> = {}): DiagramAddition & { kind: "prompt_image" } => ({
  id, board_id: "b", mermaid: "", kind: "prompt_image", status: "ready", error: null, created_at: "t",
  payload: {
    prompt: "a red fox", shape: "landscape", sessionId: "S", sentPrompt: "a red fox!", at: "2026-12-02T10:00:00Z",
    image: { dataURL: "data:image/png;base64,AA==", width: 1024, height: 683 }, ...payload,
  },
});

describe("prompt image placement", () => {
  it("sizes a placeholder to the shape, 512 on its longest side, centred on a point", () => {
    expect(placeholderRect("landscape", { x: 1000, y: 500 })).toEqual({ x: 744, y: 500 - 512 / 3, width: 512, height: 1024 / 3 });
    const p = placeholderRect("portrait", { x: 0, y: 0 });
    expect([p.width, p.height]).toEqual([1024 / 3, 512]);
    expect(placeholderRect("square", { x: 0, y: 0 })).toEqual({ x: -256, y: -256, width: 512, height: 512 });
  });

  it("fits an image within 512 px, never enlarging it", () => {
    expect(fitWithin(1024, 683, 512)).toEqual({ width: 512, height: 341.5 });
    expect(fitWithin(1024, 1536, 512)).toEqual({ width: 512 * (1024 / 1536), height: 512 });
    expect(fitWithin(200, 100, 512)).toEqual({ width: 200, height: 100 });
  });

  it("makes a dashed placeholder that names its generation", () => {
    const el = placeholderElement("g1", { x: 1, y: 2, width: 30, height: 20 });
    expect(el).toMatchObject({ type: "rectangle", x: 1, y: 2, width: 30, height: 20, strokeStyle: "dashed", customData: { promptImagePending: "g1" } });
    expect(placeholderFor([rect("a", 0, 0), el], "g1")?.id).toBe(el.id);
    expect(placeholderFor([rect("a", 0, 0), { ...el, isDeleted: true }], "g1")).toBeNull();
    expect(removePlaceholder([rect("a", 0, 0), el], "g1").map((e) => e.id)).toEqual(["a"]);
  });

  it("puts a result in its placeholder, or right of its reference, or beside the drawing", () => {
    const ph = placeholderElement("g1", { x: 100, y: 100, width: 512, height: 341 });
    const at = resultRect([rect("a", 0, 0), ph], generation("g1"), { width: 512, height: 341.5 });
    expect(at).toEqual({ x: 100, y: 100 + (341 - 341.5) / 2, width: 512, height: 341.5 });
    const ref = { ...rect("ref", 10, 20, 200, 100), type: "image" };
    const beside = resultRect([ref], generation("g2", { reference: { elementId: "ref", dataURL: "d" } }), { width: 300, height: 200 });
    expect(beside).toEqual({ x: 10 + 200 + 40, y: 20, width: 300, height: 200 });
    const none = resultRect([rect("a", 0, 0, 100, 50)], generation("g3"), { width: 300, height: 200 });
    expect(none).toEqual({ x: 180, y: 0, width: 300, height: 200 });
    expect(resultRect([], generation("g4"), { width: 30, height: 20 })).toEqual({ x: 0, y: 0, width: 30, height: 20 });
  });

  it("swaps the placeholder for an image that remembers its prompt, once", () => {
    const ph = placeholderElement("g1", { x: 100, y: 100, width: 512, height: 341 });
    const scene = { elements: [rect("a", 0, 0), ph], files: { old: { id: "old" } } };
    const { scene: next, imageId } = applyImageResult(scene, generation("g1"));
    expect(next.elements.map((e) => e.type)).toEqual(["rectangle", "image"]);
    const img = next.elements.find((e) => e.id === imageId)!;
    expect(img).toMatchObject({ x: 100, width: 512, height: 341.5, status: "saved", customData: { wsAdditionId: "g1" } });
    expect(img.customData).toMatchObject({ promptImage: { prompt: "a red fox", sentPrompt: "a red fox!", shape: "landscape", at: "2026-12-02T10:00:00Z", sessionId: "S" } });
    expect(next.files[img.fileId as string]).toMatchObject({ mimeType: "image/png", dataURL: "data:image/png;base64,AA==" });
    expect(next.files.old).toBeDefined();
    // Applying it again changes nothing.
    const again = applyImageResult(next, generation("g1"));
    expect(again.scene.elements).toEqual(next.elements);
    expect(again.imageId).toBe(imageId);
  });

  it("places an agent's image beside the drawing at most 512 px", () => {
    const added: DiagramAddition = { id: "p1", board_id: "b", mermaid: "", kind: "image", status: "pending", error: null, created_at: "t", payload: { name: "x.png", image: { dataURL: "data:image/png;base64,AA==", width: 1024, height: 512 } } };
    const { scene, imageId } = applyAgentImage({ elements: [rect("a", 0, 0)], files: {} }, added);
    const img = scene.elements.find((e) => e.id === imageId)!;
    expect(img).toMatchObject({ type: "image", x: 180, y: 0, width: 512, height: 256, customData: { wsAdditionId: "p1" } });
    expect(applyAgentImage(scene, added).scene.elements).toHaveLength(2);
  });

  it("reads a generated image's prompt metadata", () => {
    expect(promptImageMeta({ customData: { promptImage: { prompt: "p", shape: "square" } } } as unknown as SceneElement)).toMatchObject({ prompt: "p", shape: "square" });
    expect(promptImageMeta(rect("a", 0, 0))).toBeNull();
  });
});

import { formatElapsed, placeholderBesideDrawing, placeholderBeside } from "../prompt-image";

describe("prompt image placeholders", () => {
  it("shows elapsed time as m:ss", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(7_900)).toBe("0:07");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(-5)).toBe("0:00");
  });

  it("puts an agent's placeholder beside the drawing, or right of a reference", () => {
    expect(placeholderBesideDrawing([rect("a", 0, 0)], "square")).toEqual({ x: 180, y: 0, width: 512, height: 512 });
    expect(placeholderBesideDrawing([], "landscape")).toEqual({ x: 0, y: 0, width: 512, height: 1024 / 3 });
    expect(placeholderBeside([rect("r", 10, 20, 200, 100)], "r", "square")).toEqual({ x: 250, y: 20, width: 512, height: 512 });
    expect(placeholderBeside([], "r", "square")).toBeNull();
  });
});

import { avoidPlaceholders } from "../prompt-image";

describe("side-by-side placeholders", () => {
  it("moves a new placeholder right until it overlaps no other placeholder", () => {
    const a = placeholderElement("a", { x: 0, y: 0, width: 512, height: 512 });
    const b = placeholderElement("b", { x: 552, y: 0, width: 512, height: 512 });
    const want = { x: 10, y: 10, width: 512, height: 512 };
    expect(avoidPlaceholders(want, [a, b, rect("r", 0, 0, 2000, 2000)])).toEqual({ ...want, x: 10 + 2 * 552 });
    expect(avoidPlaceholders(want, [rect("r", 0, 0)])).toEqual(want);
    expect(avoidPlaceholders(want, [{ ...a, isDeleted: true }])).toEqual(want);
  });
});
