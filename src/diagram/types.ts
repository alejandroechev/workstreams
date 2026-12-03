// @test-skip: type-only module
/** A Diagram tile board as stored (ADR 043). `scene_json` is `{elements, files}`. */
export interface DiagramBoard {
  id: string;
  tile_id: string;
  name: string;
  position: number;
  scene_json: string;
  updated_at: string;
}

export type PromptImageShape = "square" | "landscape" | "portrait";
/** The image tool's `quality`; `auto` leaves the choice to the tool. */
export type PromptImageQuality = "auto" | "low" | "medium" | "high";

/** A stored image: a PNG data URL of at most 1024 px on its longest side (ADR 048). */
export interface StoredImageData {
  dataURL: string;
  width: number;
  height: number;
}

/** Why a generation failed (ADR 048). */
export type PromptImageErrorKind = "not_available" | "blocked" | "timed_out" | "error";

/** A Prompt image generation's details (`prompt_image` additions). */
export interface PromptImagePayload {
  prompt: string;
  shape: PromptImageShape;
  /** Missing on generations made before quality could be chosen: `auto`. */
  quality?: PromptImageQuality;
  /** The selected image to edit, when the request used one. */
  reference?: { elementId: string; dataURL: string };
  sessionId?: string;
  /** When the current run started (ms epoch). */
  startedAt?: number;
  /** The prompt the image tool actually received. */
  sentPrompt?: string;
  /** When the run ended (ISO time). */
  at?: string;
  errorKind?: PromptImageErrorKind;
  image?: StoredImageData;
}

/** A picture an agent placed (`image` additions). */
export interface AgentImagePayload {
  name: string;
  image: StoredImageData;
}

/**
 * What an agent (or Prompt image) queued for a board; the open tile applies it.
 * `mermaid` is converted into shapes, `prompt_image` runs and then places its
 * image, `image` places a picture an agent already had.
 */
export type DiagramAddition = {
  id: string;
  board_id: string;
  mermaid: string;
  status: "pending" | "running" | "ready" | "failed";
  error: string | null;
  created_at: string;
} & (
  | { kind?: "mermaid"; payload?: null }
  | { kind: "prompt_image"; payload: PromptImagePayload }
  | { kind: "image"; payload: AgentImagePayload }
);
