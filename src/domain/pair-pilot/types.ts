// @test-skip: Type-only module; behaviour is covered by the controller, tool host and port tests.
/**
 * Shared Pair Pilot types (ADR 051): the port the tile talks to (the native
 * engine in the app, the in-memory fake pair agent in E2E/dev), and the
 * shapes the controller publishes to the UI.
 */

import type { BoardMeta, BoardType } from "./boards";

export const DEFAULT_PAIR_MODEL = "claude-opus-5.5";

/** One custom tool call the agent made, waiting for the tile's result. */
export interface PairToolCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  /** The turn generation it belongs to; a Stop retires older ones. */
  generation?: number;
  /** The tile mount whose session made it; another mount's calls are stale. */
  mountId?: string;
}

/** Engine events for a tile's session. */
export type PairAgentEvent = (
  | { kind: "turn_start" }
  /** The engine opened (or resumed) the tile's session. */
  | { kind: "session"; sessionId: string }
  | { kind: "message"; text: string }
  /**
   * `readId`: a built-in tool started in the engine, counted until its
   * `tool_end` (ADR 055 review #2); `tool` and `args` (ADR 057): which, and
   * what it was asked (JSON, truncated).
   */
  | { kind: "tool_note"; text: string; readId?: string; tool?: string; args?: string }
  /** A tool call ended in the engine: whether it worked, and its (truncated) result. */
  | { kind: "tool_end"; callId: string; success?: boolean; result?: string }
  /** A built-in shell command's output, as it streams (ADR 057). */
  | { kind: "tool_output"; callId: string; text: string }
  | { kind: "idle"; aborted: boolean }
  | { kind: "error"; message: string }
  /** The model's reasoning summary (ADR 054), when the SDK streams one: a delta extends block `id`. */
  | { kind: "reasoning"; text: string; id?: string; delta?: boolean }) & {
  /** The turn generation it belongs to; a Stop retires older ones. */
  generation?: number;
  /** The tile mount whose session sent it; another mount's events are stale. */
  mountId?: string;
};

/**
 * A built-in tool's permission request (ADR 057), as the engine relays it to
 * the tile's gate: a read, a URL, an MCP tool, a shell command (with the
 * paths it may touch) or a file write (with the file's new content).
 */
export type BuiltinRequest = (
  | { kind: "read"; path?: string }
  | { kind: "url"; url: string }
  | { kind: "mcp"; server: string; tool: string }
  | { kind: "shell"; command: string; possiblePaths: string[] }
  | { kind: "write"; path: string; content: string | null; intention: string; deleted?: boolean; moved?: boolean }
  | { kind: "other"; name: string }
) & {
  /** The tool call it is for, when the engine says. */
  toolCallId?: string;
};

/** The gate's answer: approved or denied; for a write, applied (in the shared editor) or refused with why. */
export type GateAnswer = "approved" | "denied" | "applied" | `refused:${string}`;

export interface PairAgentHandlers {
  /** Runs one custom tool call; resolves with the text result for the agent. */
  onToolCall(call: PairToolCall): Promise<string>;
  /**
   * May a built-in read (view, glob, grep) run now? Answered only at live
   * (ADR 052); "denied" after a Stop or for another mount. Without it, reads are denied.
   */
  onGate?(req: { callId: string; generation?: number; mountId?: string; request?: BuiltinRequest }): Promise<GateAnswer>;
  onEvent(event: PairAgentEvent): void;
}

export interface PairSendRequest {
  /**
   * The tile mount sending: a different mount than the session's replaces
   * (and resumes) it, and only this mount's abort/close reach it.
   */
  mountId: string;
  cwd: string;
  model: string;
  prompt: string;
  /** Resume this Copilot session when the engine has none open for the tile. */
  sessionId: string | null;
  /** The workspace's configured Copilot command, used to find the CLI. */
  cliCommand?: string | null;
  /** A review of a PR (ADR 069): the narrator's instructions and tools, none of which write files. */
  review?: boolean;
}

/** A workspace file's text and the version hash a conditional commit compares. */
export interface PairFile {
  content: string;
  hash: string;
}

/** What a conditional commit did. */
export type CommitOutcome = "committed" | "conflict" | "cancelled";

export interface PairCommandResult {
  code: number | null;
  output: string;
  timedOut: boolean;
  killed: boolean;
}

/** A pair.* command relayed from the agent CLI to the tile. */
export interface PairCliRequest {
  requestId: string;
  cmd: string;
  params: Record<string, unknown>;
}

/** `pair.switch` (ADR 053): switch this tile to the other side; `ws.mode` (ADR 064): to `mode`. */
export interface PairSwitchRequest {
  requestId: string;
  tileId: string;
  to: "pair" | "copilot";
  /** `ws.mode`: the mode to switch the workstream's main tile to (wins over `to`). */
  mode?: "conversation" | "pairing" | "pipeline";
  /** Pair Pilot → session: stop a busy pairing instead of refusing. */
  force?: boolean;
}

export interface PairPilotPort {
  listModels(cliCommand?: string | null): Promise<string[]>;
  /** Subscribes a tile to its tool calls and events. Returns the unsubscribe. */
  connect(tileId: string, handlers: PairAgentHandlers): () => void;
  /** Starts a turn; resolves with the session id once the prompt is accepted. */
  send(tileId: string, req: PairSendRequest): Promise<{ sessionId: string }>;
  /**
   * Stops the tile's turn and resolves once the engine is done with it,
   * with the new turn generation: calls and events of older ones are stale.
   */
  abort(tileId: string, mountId: string): Promise<number>;
  /** Drops the tile's session (keeps it on disk for resume); another mount's close does nothing. */
  close(tileId: string, mountId: string): Promise<void>;
  /** Reads a file inside `root`: null when missing; throws when unreadable, not text, or outside. */
  readFile(root: string, path: string): Promise<PairFile | null>;
  /**
   * Writes a file inside `root` only if it still has `expectedHash` (or does
   * not exist, when null) and the operation `opId` was not cancelled.
   */
  commitFile(root: string, path: string, content: string, expectedHash: string | null, opId: string): Promise<CommitOutcome>;
  /** Deletes a file, or a folder and everything in it, inside `root` (delete_file); null when nothing is there. */
  deletePath(root: string, path: string): Promise<{ removed: Array<{ path: string; content: string | null }>; dir: boolean; total?: number } | null>;
  /** Cancels an operation's commit; once resolved, it has happened or never will. */
  cancelOp(opId: string): Promise<void>;
  /** Workspace-relative files, skipping ignored folders. */
  listFiles(root: string): Promise<string[]>;
  /** Workspace-relative path → content hash of the non-ignored files (node_modules, .git, build output skipped). */
  snapshot(root: string): Promise<Record<string, string>>;
  runCommand(
    tileId: string,
    req: { mountId: string; runId: string; cwd: string; command: string; timeoutMs: number },
    onOutput: (data: string) => void,
  ): Promise<PairCommandResult>;
  /** Stops a run, identified by the mount that started it and its run id. */
  killCommand(tileId: string, mountId: string, runId: string): Promise<void>;
  /** Subscribes a tile to pair.* CLI requests; the handler's value is the reply. */
  onCliRequest(tileId: string, handler: (req: PairCliRequest) => Promise<unknown>): () => void;
  /**
   * Ends the tile's session whatever mount opened it, resolving only once its
   * CLI process has stopped (ADR 053). The released session id, if any.
   */
  release(tileId: string): Promise<string | null>;
  /** Subscribes the app to `pair.switch` CLI requests (for any tile); the handler's value is the reply. */
  onSwitchRequest(handler: (req: PairSwitchRequest) => Promise<unknown>): () => void;
}

/** A design board with its content and the version hash a save compares (ADR 062). */
export interface PairBoardRecord extends BoardMeta {
  content: string;
  hash: string;
}

/** What a board save did: saved, the store moved on (its content now), the board is gone or replaced, or refused (too big). */
export type PairBoardSaveOutcome =
  | { status: "saved"; hash: string; updatedAt: number }
  | { status: "conflict"; content: string; hash: string }
  | { status: "missing" }
  | { status: "refused"; message: string };

/**
 * Design boards (ADR 062), in the app's database per canonical workspace
 * folder (the in-memory stub in E2E/dev). Nothing here writes into the
 * workspace except {@link writeBinaryFile}, an explicit export.
 */
export interface PairBoardsPort {
  listBoards(root: string): Promise<Array<BoardMeta>>;
  /** By name, any case; null: none. */
  getBoard(root: string, name: string): Promise<PairBoardRecord | null>;
  /** Throws on a bad or taken name. */
  createBoard(root: string, name: string, type: BoardType): Promise<BoardMeta>;
  renameBoard(root: string, id: string, name: string): Promise<BoardMeta>;
  deleteBoard(root: string, id: string): Promise<void>;
  /** Commits only if board `id` (of `type`) still has `expectedHash` and fits the size limit. */
  saveBoard(root: string, req: { id: string; type: BoardType; content: string; expectedHash: string }): Promise<PairBoardSaveOutcome>;
  /** An export's binary bytes (base64) into a workspace file (`path` absolute, inside `root`). */
  writeBinaryFile(root: string, path: string, base64: string): Promise<void>;
}

export type PairStatus = "idle" | "thinking" | "speaking" | "typing" | "running" | "waiting";

export type TranscriptRole = "agent" | "navigator" | "tool" | "system" | "interrupt" | "note" | "warning";

export interface TranscriptEntry {
  id: number;
  role: TranscriptRole;
  text: string;
  ts: number;
}

export interface PairSettings {
  /** Typing speed (chars/s) the tool host types at; the controller scales it by the player's speed. */
  speed: number;
  muted: boolean;
  /** The pause on each edit's chapter card (ADR 054); unset: none (v1's highlight hold for a replacement). */
  pauseMs?: number;
  /** The linger on each finished change of an edit before moving to its next one; unset: none. */
  changePauseMs?: number;
  /** run_command's time limit (user-requested); unset: 2 min. */
  commandTimeoutMs?: number;
  /** The player's speed the live agent runs at (the controller sets it; unset: 1×). */
  playSpeed?: number;
  /** Speak an edit's explanation in full before typing it (ADR 054); unset: while typing. */
  narrateFirst?: boolean;
  /** The editor shows the agent's file (Follow file), and scrolls with it (Follow scroll). */
  followFile?: boolean;
  followScroll?: boolean;
}

/**
 * The Pair Pilot settings, global for every tile and session (ADR 056): only
 * what the Settings tab holds, saved in the app's settings table and applied
 * everywhere, live. Follow file/scroll, the open pane, the marks and the
 * player's speed stay each tile's own.
 */
export interface PairDefaults {
  model?: string;
  voice?: string | null;
  rate?: number;
  muted?: boolean;
  /** Base typing speed (chars/s). */
  speed?: number;
  pauseMs?: number;
  /** The linger on each finished change before the next one in the same edit. */
  changePauseMs?: number;
  /** run_command's time limit, in ms. */
  commandTimeoutMs?: number;
  narrateFirst?: boolean;
  /** The font size (px) of the agent's words in the strip above the player. */
  captionSize?: number;
  /** The Shortcuts pane's overrides of the default keys (only what differs). */
  shortcuts?: import("./shortcuts").ShortcutOverrides;
}

/** What the tile persists in its config_json under `pair`. */
export interface PairTileConfig {
  model?: string;
  sessionId?: string | null;
  task?: string;
  transcript?: TranscriptEntry[];
  speed?: number;
  muted?: boolean;
  voice?: string | null;
  rate?: number;
  /** The font size (px) of the agent's words in the strip above the player. */
  captionSize?: number;
  /** The right rail's open pane (ADR 052); unset: Changes, open by default (ADR 054). */
  pane?: "changes" | "files" | "boards" | "chat" | "tools" | "settings" | "shortcuts" | "review" | null;
  /** The pause on each edit's chapter card, in ms (ADR 054). */
  pauseMs?: number;
  /** The linger between the changes of one edit, in ms. */
  changePauseMs?: number;
  /** run_command's time limit, in ms. */
  commandTimeoutMs?: number;
  /** Speak each edit's explanation before typing it (ADR 054). */
  narrateFirst?: boolean;
  /** The player's speed (ADR 054). */
  playSpeed?: number;
  /** Follow the agent's file, and its scroll position (ADR 054). */
  followFile?: boolean;
  followScroll?: boolean;
  /** How the agent's changes show in the editor, and since when (ADR 054). */
  marks?: "marks" | "inline" | "off";
  baseline?: "session" | "message" | "edit";
  /**
   * Switched in from a Copilot session tile (ADR 053) and no message sent
   * since: the next one tells the agent it is now the Pair Pilot driver.
   */
  switchedIn?: boolean;
  /** What the navigator changed while driving that the agent has not been told yet (ADR 055): sent with the next message. */
  handBack?: string | null;
  /** The tile reviews a PR (ADR 069). */
  review?: import("./review/types").ReviewConfig;
}
