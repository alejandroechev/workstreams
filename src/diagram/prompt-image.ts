/**
 * Prompt image (ADR 048): the pure side of a generation.
 *
 * The native runner (`diagram_image.rs`) builds the real run; these mirror its
 * argv and wrapped prompt for the in-memory backend's spawn log, and hold the
 * rules the tile shares (shapes, limits, messages).
 */
import { headlessArgv } from "../domain/periodic-schedules";
import { liveElements, sceneBounds, type DiagramScene, type SceneElement } from "./scene";
import type { DiagramAddition, PromptImagePayload, PromptImageQuality, PromptImageShape, StoredImageData } from "./types";

export const SHAPES: readonly PromptImageShape[] = ["square", "landscape", "portrait"];
export const QUALITIES: readonly PromptImageQuality[] = ["auto", "low", "medium", "high"];
export const DEFAULT_IMAGE_MODEL = "gpt-6-luna";
export const MAX_RUNNING_PER_TILE = 3;
/** Stored images are at most this long on their longest side. */
export const MAX_STORED_SIDE = 1024;
/** Placed images are shown at most this long on their longest side. */
export const MAX_SHOWN_SIDE = 512;
export const NOT_AVAILABLE = "Image generation isn't available for this Copilot account (plan or organisation policy).";
export const TIMED_OUT = "The image took longer than 3 minutes, so the run was stopped.";
export const LIMIT_MESSAGE = "3 images are already generating in this tile. Wait for one to finish.";

const SIZES: Record<PromptImageShape, string> = { square: "1024x1024", landscape: "1536x1024", portrait: "1024x1536" };
const HINTS: Record<PromptImageShape, string> = { square: "square (1:1)", landscape: "landscape (3:2)", portrait: "portrait (2:3)" };

/** The image tool's `size` for a shape. */
export function shapeSize(shape: PromptImageShape): string {
  return SIZES[shape];
}

/** Width over height. */
export function shapeAspect(shape: PromptImageShape): number {
  const [w, h] = SIZES[shape].split("x").map(Number);
  return w / h;
}

export function shapeLabel(shape: PromptImageShape | PromptImageQuality): string {
  return shape[0].toUpperCase() + shape.slice(1);
}

/** The relay agent's instructions around the user's prompt; mirrors `wrap_prompt` in Rust. */
export function wrapPrompt(prompt: string, shape: PromptImageShape, referencePath: string | null, quality: PromptImageQuality = "auto"): string {
  let out =
    'Workstreams "Prompt image" request.\n\n' +
    "Call the image_generation tool exactly once. Pass the prompt between the markers below " +
    "unchanged as its prompt: do not rephrase, shorten, expand or translate it.\n" +
    `Shape: ${HINTS[shape]}: pass size "${SIZES[shape]}".\n`;
  if (quality !== "auto") out += `Quality: pass quality "${quality}".\n`;
  if (referencePath) {
    out += `Reference image: edit the image at ${referencePath}. Pass it as the tool's input image: input_images [{"path": "${referencePath}"}].\n`;
  }
  out +=
    "Do not call any other tool, and do not create, change or delete any files.\n" +
    "When the tool has finished, reply with the single word DONE. If the tool is not " +
    "available, or it refuses, reply with the reason instead.\n\n<<<PROMPT\n";
  return `${out}${prompt}\nPROMPT>>>`;
}

/** The run's argv (as `image_argv` in Rust): `--model` is added unless the command sets one. */
export function imageArgv(command: string | null | undefined, wrapped: string, sessionId: string, model: string): { program: string; args: string[] } {
  const { program, args } = headlessArgv(command, wrapped, sessionId, true);
  const setsModel = (command ?? "").split(/\s+/).some((part) => part === "--model" || part.startsWith("--model="));
  if (model.trim() && !setsModel) args.push("--model", model.trim());
  return { program, args };
}

// ─── Placement on the board ───

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Room between an image and the one it was made from. */
const REFERENCE_GAP = 40;
/** Room between an agent's addition and the drawing (as Mermaid additions). */
const BESIDE_GAP = 80;

/** A placeholder for a shape, 512 on its longest side, centred on `center`. */
export function placeholderRect(shape: PromptImageShape, center: { x: number; y: number }): Rect {
  const aspect = shapeAspect(shape);
  const width = aspect >= 1 ? MAX_SHOWN_SIDE : MAX_SHOWN_SIDE * aspect;
  const height = aspect >= 1 ? MAX_SHOWN_SIDE / aspect : MAX_SHOWN_SIDE;
  return { x: center.x - width / 2, y: center.y - height / 2, width, height };
}

/** An image's shown size: at most `max` on its longest side, never enlarged. */
export function fitWithin(width: number, height: number, max = MAX_SHOWN_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: width * scale, height: height * scale };
}

let seq = 0;
const freshId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const seed = () => Math.floor(Math.random() * 2 ** 31);

function base(type: string, rect: Rect): SceneElement {
  return {
    id: freshId("ws-pi"), type, ...rect, angle: 0, strokeColor: "#868e96", backgroundColor: "transparent", fillStyle: "solid",
    strokeWidth: 2, strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null,
    seed: seed(), version: 1, versionNonce: seed(), isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false,
  };
}

/** The dashed box a generation shows until its image arrives. */
export function placeholderElement(additionId: string, rect: Rect): SceneElement {
  return { ...base("rectangle", rect), strokeStyle: "dashed", customData: { promptImagePending: additionId } };
}

export const placeholderId = (e: SceneElement): string | null => {
  const id = (e.customData as { promptImagePending?: unknown } | undefined)?.promptImagePending;
  return typeof id === "string" ? id : null;
};

/** The live placeholder of a generation, if any. */
export function placeholderFor(elements: readonly SceneElement[], additionId: string): SceneElement | null {
  return liveElements(elements).find((e) => placeholderId(e) === additionId) ?? null;
}

/** The elements without a generation's placeholder. */
export function removePlaceholder(elements: readonly SceneElement[], additionId: string): SceneElement[] {
  return elements.filter((e) => placeholderId(e) !== additionId);
}

/** The metadata a generated image keeps (US-6). */
export interface PromptImageMeta {
  prompt: string;
  sentPrompt: string | null;
  shape: PromptImageShape;
  quality?: PromptImageQuality;
  at: string | null;
  sessionId: string | null;
}

export function promptImageMeta(e: SceneElement): PromptImageMeta | null {
  const meta = (e.customData as { promptImage?: PromptImageMeta } | undefined)?.promptImage;
  return meta && typeof meta.prompt === "string" ? meta : null;
}

const additionOf = (e: SceneElement) => (e.customData as { wsAdditionId?: unknown } | undefined)?.wsAdditionId;

/**
 * Where a result goes: centred in its placeholder; else right of the image it
 * was made from, on the same row; else beside the drawing.
 */
export function resultRect(elements: readonly SceneElement[], addition: DiagramAddition & { kind: "prompt_image" }, size: { width: number; height: number }): Rect {
  const ph = placeholderFor(elements, addition.id);
  if (ph) return { x: ph.x + (ph.width - size.width) / 2, y: ph.y + (ph.height - size.height) / 2, ...size };
  const refId = addition.payload.reference?.elementId;
  const ref = refId ? liveElements(elements).find((e) => e.id === refId) : undefined;
  if (ref) return { x: ref.x + ref.width + REFERENCE_GAP, y: ref.y, ...size };
  return besideDrawing(elements, size);
}

function besideDrawing(elements: readonly SceneElement[], size: { width: number; height: number }): Rect {
  const b = sceneBounds(elements);
  return b ? { x: b.maxX + BESIDE_GAP, y: b.minY, ...size } : { x: 0, y: 0, ...size };
}

/** Where a new placeholder goes when the request names a reference: right of it. */
export function placeholderBeside(elements: readonly SceneElement[], referenceId: string, shape: PromptImageShape): Rect | null {
  const ref = liveElements(elements).find((e) => e.id === referenceId);
  if (!ref) return null;
  const r = placeholderRect(shape, { x: 0, y: 0 });
  return { ...r, x: ref.x + ref.width + REFERENCE_GAP, y: ref.y };
}

function imageInto(scene: DiagramScene, additionId: string, image: StoredImageData, rect: Rect, customData: Record<string, unknown>): { scene: DiagramScene; imageId: string } {
  const fileId = `ws-image-${additionId}`;
  const el: SceneElement = { ...base("image", rect), strokeColor: "transparent", strokeWidth: 1, fileId, status: "saved", scale: [1, 1], crop: null, customData: { ...customData, wsAdditionId: additionId } };
  return {
    scene: {
      elements: [...removePlaceholder(scene.elements, additionId), el],
      files: { ...scene.files, [fileId]: { id: fileId, mimeType: "image/png", dataURL: image.dataURL, created: Date.now() } },
    },
    imageId: el.id,
  };
}

/** Already applied (a retried save): the scene, without a leftover placeholder. */
function applied(scene: DiagramScene, additionId: string): { scene: DiagramScene; imageId: string } | null {
  const done = liveElements(scene.elements).find((e) => additionOf(e) === additionId);
  return done ? { scene: { ...scene, elements: removePlaceholder(scene.elements, additionId) }, imageId: done.id } : null;
}

/** A ready generation's image replaces its placeholder (idempotent). */
export function applyImageResult(scene: DiagramScene, addition: DiagramAddition & { kind: "prompt_image" }): { scene: DiagramScene; imageId: string } {
  const done = applied(scene, addition.id);
  if (done) return done;
  const p: PromptImagePayload = addition.payload;
  const image = p.image!;
  const rect = resultRect(scene.elements, addition, fitWithin(image.width, image.height));
  const promptImage: PromptImageMeta = { prompt: p.prompt, sentPrompt: p.sentPrompt ?? null, shape: p.shape, quality: p.quality ?? "auto", at: p.at ?? null, sessionId: p.sessionId ?? null };
  return imageInto(scene, addition.id, image, rect, { promptImage });
}

/** An agent's picture goes beside the drawing (idempotent). */
export function applyAgentImage(scene: DiagramScene, addition: DiagramAddition): { scene: DiagramScene; imageId: string } {
  const done = applied(scene, addition.id);
  if (done || addition.kind !== "image") return done ?? { scene, imageId: "" };
  const image = addition.payload.image;
  return imageInto(scene, addition.id, image, besideDrawing(scene.elements, fitWithin(image.width, image.height)), {});
}

/** A new placeholder beside the drawing, top-aligned (an agent's request on a board not on screen). */
export function placeholderBesideDrawing(elements: readonly SceneElement[], shape: PromptImageShape): Rect {
  const r = placeholderRect(shape, { x: 0, y: 0 });
  return besideDrawing(elements, { width: r.width, height: r.height });
}

/** Elapsed time as m:ss. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** A new placeholder steps right past the ones already there, so several requests sit side by side. */
export function avoidPlaceholders(rect: Rect, elements: readonly SceneElement[]): Rect {
  const taken = liveElements(elements).filter((e) => placeholderId(e) !== null);
  let at = rect;
  while (taken.some((e) => overlaps(at, e))) at = { ...at, x: at.x + rect.width + REFERENCE_GAP };
  return at;
}
