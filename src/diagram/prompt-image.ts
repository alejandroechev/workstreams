/**
 * Prompt image (ADR 048): the pure side of a generation.
 *
 * The native runner (`diagram_image.rs`) builds the real run; these mirror its
 * argv and wrapped prompt for the in-memory backend's spawn log, and hold the
 * rules the tile shares (shapes, limits, messages).
 */
import { headlessArgv } from "../domain/periodic-schedules";
import type { PromptImageShape } from "./types";

export const SHAPES: readonly PromptImageShape[] = ["square", "landscape", "portrait"];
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

export function shapeLabel(shape: PromptImageShape): string {
  return shape[0].toUpperCase() + shape.slice(1);
}

/** The relay agent's instructions around the user's prompt (as `wrap_prompt` in Rust). */
export function wrapPrompt(prompt: string, shape: PromptImageShape, referencePath: string | null): string {
  let out =
    'Workstreams "Prompt image" request.\n\n' +
    "Call the image_generation tool exactly once. Pass the prompt between the markers below " +
    "unchanged as its prompt: do not rephrase, shorten, expand or translate it.\n" +
    `Shape: ${HINTS[shape]}: pass size "${SIZES[shape]}".\n`;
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
