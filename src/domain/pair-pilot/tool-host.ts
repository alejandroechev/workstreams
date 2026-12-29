/**
 * The Pair Pilot tool host (ADR 051), adapted from the PairPilot prototype:
 * the agent's five paced tools, run one at a time in request order, with
 * partial-edit saving on interruption and rollback on Stop. It lives in the
 * tile, so the native engine and the in-memory fake agent share it.
 */
import { fileWritingReason, isGitMove, refusedCommand } from "./command-guard";
import { backspaceOut, gatedSleep, typeOut, type Clock, type EffectKind, type PauseGate, type Rng } from "./pacing";
import { LiveEdit, findExactlyOnce, uniqueSpan } from "./edits";
import { PathError, normalizeRel, relativeTo, resolveInWorkspace } from "./paths";
import { readingTimeMs, splitSentences } from "./sentences";
import { diffStat, editSteps, splitLines, type EditStep } from "./diff";
import { linesLabel, type ChapterInfo, type EditPhase } from "./timeline";
import { NOT_RUN_AGAIN } from "./wheel";
import type { InterruptRouter, Interruptible } from "./router";
import type { BuiltinRequest, CommitOutcome, PairCommandResult, PairFile, PairSettings, PairStatus, TranscriptRole } from "./types";
import { ago, boardNameOf, boardNameProblem, exportFormats, exportPath, isBoardPath, type BoardType } from "./boards";
import { parseScene, serializeScene, setLabelInScene } from "./sketch";
import { applyStep, describeScene, planDraw, planElements, planErase, planUpdate, type ComponentSpec, type DrawPlan, type DrawStep, type ElementChange, type PrimitiveSpec } from "./sketch-draw";
import type { BoardStore } from "./board-store";
import type { EditMode } from "./timeline";

/** What the tool host shows: editor, files mid-work, terminal and results. */
export type PairUiEvent =
  /** `original`: the file before the edit when it is not `content` (null: it did not exist). */
  | { type: "editor_open"; path: string; content: string; original?: string | null; boardType?: BoardType; boardId?: string }
  /** A Sketch board's scene as it is drawn (ADR 062); `focus`: the elements the view follows. */
  | { type: "editor_scene"; path: string; content: string; focus?: string[] }
  /** A label being typed on a Sketch board. */
  | { type: "editor_label"; path: string; id: string; text: string }
  /** show_board: elements (or a region) of a Sketch board pointed at. */
  | { type: "board_show"; path: string; ids?: string[]; region?: BoardRegion }
  /** A board tool that is a step on the timeline but not an edit (read_board, show_board). */
  | { type: "tool_step"; id: string; phase: "start"; tool: string; label: string; args: string }
  | { type: "tool_step"; id: string; phase: "end"; result: string }
  | { type: "editor_insert"; path: string; at: number; text: string }
  | { type: "editor_delete"; path: string; from: number; to: number }
  | { type: "editor_highlight"; path: string; from: number; to: number }
  /** show_file (user-requested): outline these lines of the open file (null: no outline). */
  | { type: "editor_focus"; path: string; startLine: number | null; endLine: number | null }
  | { type: "editor_rollback"; path: string; content: string }
  | { type: "editor_saved"; path: string; content: string }
  | { type: "work_files"; editing: string | null; unfinished: string[] }
  | { type: "term_start"; id: string; command: string }
  | { type: "term_data"; id: string; data: string }
  | { type: "term_exit"; id: string; code: number | null; timedOut: boolean; killed: boolean }
  | { type: "tool_result"; tool: string; target?: string; result: string }
  | { type: "waiting_for_navigator"; question: string }
  | { type: "speech_stop" }
  /** A spoken sentence starts or ends (the subtitles and the timeline's beats). */
  | { type: "sentence_start"; text: string; reasoning?: boolean }
  | { type: "sentence_end" }
  /** An edit's chapter card (ADR 054). */
  | ({ type: "edit_chapter" } & ChapterInfo)
  /** An edit's beat: its card (the pause), its narration, then its typing. */
  | { type: "edit_phase"; phase: EditPhase; ms?: number }
  /** A file a shell command changed (ADR 057): its own step, before (null: new) and after. */
  | { type: "file_changed"; path: string; before: string | null; after: string; title: string }
  /** A file delete_file removed: its own step, with what it held (null: not text). */
  | { type: "file_deleted"; path: string; before: string | null; title: string; staged?: boolean };

export interface UiPort {
  broadcast(msg: PairUiEvent): void;
  setStatus(status: PairStatus): void;
  transcript(role: TranscriptRole, text: string): void;
  filesChanged(): void;
}

/** Speaks text; resolves when finished (or early when `signal` aborts). */
export interface SpeechPort {
  speak(text: string, signal: AbortSignal): Promise<void>;
}

/** The workspace, as the tool host sees it: absolute paths in, exact text out. */
export interface WorkspaceIo {
  /** The file and its version hash; null when missing; throws when unreadable or not text. */
  readFile(abs: string): Promise<PairFile | null>;
  /** Writes only if the file still has `expectedHash` (or is absent when null) and `opId` was not cancelled. */
  commit(abs: string, content: string, expectedHash: string | null, opId: string): Promise<CommitOutcome>;
  /** A Stop: once this resolves, the op's commit has happened or never will. */
  cancel(opId: string): Promise<void>;
  /** Workspace-relative path → content hash, to see what a command changed. */
  snapshot?(): Promise<Record<string, string>>;
  /** Runs `command` in the workspace; aborting `signal` kills it. */
  runCommand(command: string, signal: AbortSignal, onData: (data: string) => void, timeoutMs: number): Promise<PairCommandResult>;
  /** Deletes a file, or a folder with everything in it; what it removed (workspace-relative, text or null), or null when nothing was there. */
  deletePath?(abs: string): Promise<DeleteOutcome | null>;
  /** Writes binary bytes (base64) into a workspace file, replacing it: a board's PNG export (ADR 062). */
  writeBinary?(abs: string, base64: string): Promise<void>;
}

/** What only the tile can render (ADR 062): Mermaid as Excalidraw elements (JSON), a scene as PNG (base64) or SVG. */
export type RenderRequest = { kind: "mermaid"; source: string } | { kind: "png" | "svg"; scene: string };
export type RenderReply = { ok: true; data: string } | { ok: false; error: string };

export interface BoardRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DeleteOutcome {
  /** The files it lists (those the timeline can show). */
  removed: Array<{ path: string; content: string | null }>;
  dir: boolean;
  /** Every file it deleted (dependency folders go unlisted); unset: as listed. */
  total?: number;
}

export interface ToolHostDeps {
  workspace: string;
  clock: Clock;
  gate: PauseGate;
  router: InterruptRouter;
  speech: SpeechPort;
  ui: UiPort;
  io: WorkspaceIo;
  settings: () => PairSettings;
  rng?: Rng;
  commandTimeoutMs?: number;
  /** This workspace's design boards (ADR 062): the text tools on board:<name>, and the board tools. */
  boards?: BoardStore;
  /** The tile's renderer: Mermaid to elements, a scene to PNG or SVG (ADR 062). */
  render?: (req: RenderRequest, timeoutMs: number) => Promise<RenderReply>;
}

export interface DrawOnBoardArgs {
  board: string;
  explanation?: string;
  title?: string;
  /** A Mermaid diagram (flowchart, sequence, class, state), converted in the tile. */
  mermaid?: string;
  elements?: PrimitiveSpec[];
  components?: ComponentSpec[];
}

export type ExportFormat = "md" | "excalidraw" | "svg" | "png";

export interface ExportBoardArgs {
  board: string;
  format: ExportFormat;
  /** Workspace folder (default design/). */
  folder?: string;
  explanation?: string;
}

export interface ShowBoardArgs {
  board: string;
  ids?: string[];
  region?: BoardRegion;
  explanation?: string;
}

export interface UpdateBoardArgs {
  board: string;
  explanation?: string;
  title?: string;
  changes: ElementChange[];
}

export interface DeleteBoardElementsArgs {
  board: string;
  explanation?: string;
  title?: string;
  ids: string[];
}

/** How long an element's pop-in lingers before the next (at 1×). */
export const POP_MS = 300;
/** How long the tile may take to render read_board's snapshot, Mermaid, and an export's picture. */
export const SNAPSHOT_TIMEOUT_MS = 8_000;
export const MERMAID_TIMEOUT_MS = 15_000;
export const EXPORT_TIMEOUT_MS = 15_000;

/** Where a text tool reads and writes: a workspace file, or a Notes board (ADR 062). */
interface TextTarget {
  rel: string;
  board: boolean;
  read(): Promise<PairFile | null>;
  /** `content`: what was committed when it differs (a Sketch board merged with changes made meanwhile). */
  write(run: ToolRun, content: string, before: PairFile | null): Promise<{ outcome: CommitOutcome | "refused"; content?: string; message?: string }>;
}

export interface ShowFileArgs {
  path: string;
  /** 1-based; unset: show the file without an outline. */
  startLine?: number;
  endLine?: number;
  explanation?: string;
  /** A review's before for this file (null: the PR adds it), for its change marks (ADR 069). */
  original?: string | null;
}

/**
 * One file's step of a review (ADR 069): the player turns `from` into `to`,
 * both the PR's own text. Nothing is written to disk.
 */
export interface PlayedChange {
  /** The PR's changes it shows, as the agent names them. */
  ids: string[];
  path: string;
  from: string;
  to: string;
  /** The PR's before (null: the PR adds the file), for the change marks. */
  original: string | null;
  /** The file is gone after it. */
  removed?: boolean;
  title: string;
  /** Typed, or shown at once. */
  typed: boolean;
  onShown(): void;
  /** Interrupted partway: what the player shows now, where the next try goes on. */
  onPartial(content: string): void;
}

/** A review's spot in a file: lines outlined under a chapter of their own, then talked about. */
export interface SpotArgs {
  path: string;
  content: string;
  original?: string | null;
  startLine: number;
  endLine: number;
  title: string;
  explanation: string;
}

/** The card's pause for each file after the first of one step shown at once. */
export const NEXT_FILE_PAUSE_MS = 300;

export interface TypeCodeArgs {
  path: string;
  code: string;
  explanation: string;
  mode?: "overwrite" | "append";
  /** A short chapter title (ADR 054); the explanation's first sentence when absent. */
  title?: string;
}
export interface ReplaceCodeArgs {
  path: string;
  find: string;
  replace: string;
  explanation: string;
  title?: string;
}

/** The longest chapter title kept from an explanation. */
export const TITLE_MAX = 60;

/** A chapter's title: the agent's, else the explanation's first sentence, else the file. */
export function chapterTitle(title: string | undefined, explanation: string, file: string): string {
  const t = (title ?? "").replace(/\s+/g, " ").trim() || splitSentences(explanation)[0] || `Edit ${file}`;
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1).trimEnd()}…` : t;
}

/** The 1-based line of offset `at`. */
function lineOf(text: string, at: number): number {
  let n = 1;
  for (let i = 0; i < at && i < text.length; i++) if (text[i] === "\n") n++;
  return n;
}

/** The lines (1-based) the span [from, to) covers; an empty span covers its own line. */
function linesOf(text: string, from: number, to: number): { startLine: number; endLine: number } {
  const startLine = lineOf(text, from);
  const last = to > from && text[to - 1] === "\n" ? to - 1 : to;
  return { startLine, endLine: Math.max(startLine, lineOf(text, last)) };
}

/** The old-text span [lo, hi) the steps touch. */
function stepSpan(steps: readonly EditStep[]): { lo: number; hi: number } | null {
  if (steps.length === 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of steps) {
    lo = Math.min(lo, s.at);
    hi = Math.max(hi, s.at + s.remove);
  }
  return { lo, hi };
}
export interface RunCommandArgs {
  command: string;
  explanation: string;
}

/** One in-flight paced tool call. Interrupting or cancelling aborts its signal. */
class ToolRun implements Interruptible {
  readonly ac = new AbortController();
  /** Aborted by a Stop only: an interruption still saves (at live); a Stop never authorises native I/O. */
  readonly stopAc = new AbortController();

  constructor(
    readonly opId: string,
    /** The turn it belongs to: once a Stop retires that turn, nothing it does shows. */
    readonly turn: number,
  ) {}

  utterance: string | undefined;
  cancelReason: string | undefined;
  /** What this run wrote to disk, so a late Stop can say so. */
  committed: string | undefined;
  /** Why its write was refused (a board replaced or gone, too big). */
  refused: string | undefined;
  /**
   * Its write tokens: a Stop releases them once its op is cancelled (the write has then
   * happened or never will), so a stuck write never wedges the player. A command's token
   * is never released this way: only its process ending releases it.
   */
  readonly holds: Array<() => void> = [];
  /** Its native write, while one is under way. */
  writing: Promise<unknown> | undefined;

  get signal(): AbortSignal {
    return this.ac.signal;
  }

  interrupt(utterance: string): void {
    if (this.utterance === undefined) this.utterance = utterance;
    else this.utterance += ` ${utterance}`;
    this.ac.abort();
  }

  cancel(reason: string): void {
    this.cancelReason = reason;
    this.stopAc.abort();
    this.ac.abort();
  }
}

/** How long an approved read may go without its end before a handover stops waiting for it. */
export const READ_DRAIN_MS = 15_000;

/** How long a Stop lets a write already under way report its outcome before retiring the turn. */
export const STOP_SETTLE_MS = 2_000;

/** A call that must wait for the navigator to hand back the wheel. */
const HELD = Symbol("held");

export const ABORTED_RESULT = "ABORTED: the navigator pressed Stop. Do not continue; wait for further instructions.";

export function interruptedEdit(utterance: string, file: string): string {
  return `INTERRUPTED by the navigator. Their words: "${utterance}". The edit to ${file} was NOT applied. Answer them with say (briefly), then continue — redo the edit if still appropriate.`;
}
/** An interruption that left a partly applied (and saved) edit: `progress` says what was done and how to finish. */
export function interruptedPartialEdit(utterance: string, progress: string): string {
  return `INTERRUPTED by the navigator. Their words: "${utterance}". ${progress} Answer them with say (briefly), then continue — finish the edit as described if it is still appropriate, or adjust it to what they said.`;
}
export function interruptedSay(utterance: string): string {
  return `INTERRUPTED by the navigator while you were speaking. Their words: "${utterance}". Answer them with say (briefly), then continue the task.`;
}
export function skippedAfterInterruption(utterance: string): string {
  return `SKIPPED: the navigator interrupted an earlier step (their words: "${utterance}"), so this call was NOT run. Answer them with say first, then redo it if still appropriate.`;
}
/** A file changed under an edit: it is left as it is now. */
export function conflictOnDisk(file: string): string {
  return `${file} changed on disk while you were typing, so your edit was NOT saved and the file was left as it is now. Re-read it with view, then redo the edit.`;
}

export function interruptedCommand(utterance: string, command: string, started: boolean): string {
  return `INTERRUPTED by the navigator. Their words: "${utterance}". The command \`${command}\` was ${started ? "killed" : "NOT run"}. Answer them with say (briefly), then continue — re-run it if still appropriate.`;
}

/**
 * Host-side implementation of the driver's tools. Shared by the Copilot-backed agent
 * and the scripted FakeAgent so both behave identically in the UI.
 */
export class ToolHost {
  private active: ToolRun | undefined;
  private chain: Promise<void> = Promise.resolve();
  /** Bumped by a Stop: the stopped turn's queue is retired, and its late completions show nothing. */
  private turn = 0;
  private endTurn: () => void = () => {};
  private turnEnded: Promise<void> = new Promise((r) => (this.endTurn = r));
  private epoch = 0;
  private lastBreak: { kind: "interrupt" | "abort"; words: string } | undefined;
  private editing: string | null = null;
  private readonly unfinished = new Set<string>();
  private termSeq = 0;
  private opSeq = 0;
  /** The file of the last edit, so a card can say it switches files (ADR 054). */
  private lastEditFile: string | null = null;
  /** The last step was an edit: the next edit first lingers on it (half its pause) before moving on. */
  private afterEdit = false;
  /** The navigator has (or is taking) the wheel: no step starts (ADR 055). */
  private wheel = false;
  private releaseWheelWaiters: () => void = () => {};
  private wheelReleased: Promise<void> = new Promise((r) => (this.releaseWheelWaiters = r));
  /** Bumped by a hand back with a report: calls asked for before it are not run. */
  private driveSeq = 0;
  /** The report for the next call to start, which is not run. */
  private wheelAnswer: string | null = null;
  /** Steps started and not yet returned. */
  private running = 0;
  /** Built-in reads approved and not yet ended in the engine (review #2), and those the engine said it started. */
  private reads = 0;
  private readonly readIds = new Set<string>();
  private readWaiters: Array<() => void> = [];
  /** Built-in shell commands running (ADR 057), by tool call id: resolved when the engine says they ended. */
  private readonly shells = new Map<string, { end: (success: boolean) => void; turn: number }>();
  private shellSeq = 0;
  private settleWaiters: Array<() => void> = [];

  private readonly deps: ToolHostDeps;
  /** Each board path's type and board (immutable id), as last read: an editor_open for a board carries them (ADR 062). */
  private readonly boardTypes = new Map<string, BoardType>();
  private readonly boardIds = new Map<string, string>();
  /** read_board's snapshots, by the scene they show. */
  private readonly snapshots = new Map<string, string>();
  private stepSeq = 0;

  constructor(deps: ToolHostDeps) {
    const ui = deps.ui;
    this.deps = {
      ...deps,
      ui: {
        broadcast: (m) =>
          ui.broadcast(
            m.type === "editor_open" && isBoardPath(m.path)
              ? { ...m, ...(this.boardTypes.has(m.path) ? { boardType: this.boardTypes.get(m.path)! } : {}), ...(this.boardIds.has(m.path) ? { boardId: this.boardIds.get(m.path)! } : {}) }
              : m,
          ),
        setStatus: (st) => ui.setStatus(st),
        transcript: (role, text) => ui.transcript(role, text),
        filesChanged: () => ui.filesChanged(),
      },
    };
  }

  /** Tell the UI which files are mid-work: the one being typed and the partly edited ones. */
  private setWork(editing: string | null, file?: string, unfinished?: boolean): void {
    this.editing = editing;
    if (file !== undefined) {
      if (unfinished) this.unfinished.add(file);
      else this.unfinished.delete(file);
    }
    this.deps.ui.broadcast({ type: "work_files", editing: this.editing, unfinished: [...this.unfinished].sort() });
  }

  get workspace(): string {
    return this.deps.workspace;
  }

  /**
   * The navigator takes the wheel (ADR 055): the step in progress goes on to
   * its end, but no further step starts — it waits, unrun and unanswered,
   * until {@link releaseWheel}.
   */
  holdWheel(): void {
    this.wheel = true;
  }

  get wheelHeld(): boolean {
    return this.wheel;
  }

  /** Steps started whose result has not gone back yet. */
  get stepsRunning(): number {
    return this.running;
  }

  /** Built-in reads approved whose end the engine has not reported. */
  get readsInFlight(): number {
    return this.reads;
  }

  /** The engine started a built-in read (`tool.execution_start`). */
  readStarted(id: string): void {
    this.readIds.add(id);
  }

  /** The engine finished a tool call: a read it started no longer counts. */
  readEnded(id: string): void {
    if (!this.readIds.delete(id)) return;
    this.reads = Math.max(0, this.reads - 1);
    if (this.reads === 0) this.flushReads();
  }

  /** No read is in flight any more (the turn ended, or was stopped). */
  clearReads(): void {
    this.reads = 0;
    this.readIds.clear();
    this.flushReads();
  }

  private flushReads(): void {
    for (const w of this.readWaiters.splice(0)) w();
  }

  /**
   * Resolves once every approved read has ended in the engine; a read whose
   * end never arrives stops counting after {@link READ_DRAIN_MS}.
   */
  whenReadsSettled(): Promise<void> {
    if (this.reads === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.readWaiters.push(resolve);
      void this.deps.clock.sleep(READ_DRAIN_MS).then(() => {
        if (this.readWaiters.includes(resolve)) this.clearReads();
      });
    });
  }

  /**
   * A built-in file write (`edit`, `create`, `apply_patch`; ADR 057): applied
   * in the shared editor exactly as type_code (typed, only what differs,
   * marked, on the timeline, the same path safety and conditional save),
   * then "applied" — or "refused:" and why (outside the workspace, a delete
   * or move, an interruption or error).
   */
  async builtinWrite(r: Extract<BuiltinRequest, { kind: "write" }>): Promise<"applied" | `refused:${string}`> {
    if (r.deleted || r.content === null) {
      const rel = this.relPath(r.path);
      if (rel === null) return `refused:${r.path} is outside the workspace; nothing was deleted.`;
      const result = await this.deleteFile({ path: rel, explanation: r.intention });
      return result.startsWith("deleted ") ? "applied" : `refused:${result}`;
    }
    if (r.moved) return "refused:Moving files is not allowed in Pair Pilot; ask the navigator to move it.";
    const absolute = r.path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(r.path);
    const rel = absolute ? relativeTo(this.deps.workspace, r.path) : r.path;
    if (rel === null) return `refused:${r.path} is outside the workspace; nothing was written.`;
    const result = await this.typeCode({ path: rel, code: r.content, explanation: r.intention, mode: "overwrite" });
    return /^typed \d+ chars into /.test(result) ? "applied" : `refused:${result}`;
  }

  /** A workspace-relative path for `p` (absolute or relative), or null outside it. */
  private relPath(p: string): string | null {
    const absolute = p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
    try {
      const abs = absolute ? p : resolveInWorkspace(this.deps.workspace, p);
      return relativeTo(this.deps.workspace, abs);
    } catch {
      return null;
    }
  }

  /**
   * A built-in shell command (ADR 057): the files it may touch are read
   * first, then it is approved at a live moment (held while rewound or while
   * the navigator drives) and shows in the terminal; it holds the player — a
   * rewind waits — until the engine says it ended. Then each file it changed
   * is recorded as its own step (no typing). "denied" after a Stop or an
   * interruption while it waited.
   */
  async shellGate(r: Extract<BuiltinRequest, { kind: "shell" }>): Promise<"approved" | "denied"> {
    const epoch = this.epoch;
    const turn = this.turn;
    const turnEnded = this.turnEnded;
    const id = r.toolCallId ?? `sh${++this.shellSeq}`;
    const paths = [...new Set(r.possiblePaths.map((p) => this.relPath(p)).filter((p): p is string => p !== null))].sort();
    const before = new Map<string, string | null>();
    for (const rel of paths) {
      try {
        before.set(rel, (await this.deps.io.readFile(resolveInWorkspace(this.deps.workspace, rel)))?.content ?? null);
      } catch {
        /* a directory, or unreadable: not followed */
      }
    }
    const hashes = await this.snapshot();
    for (;;) {
      const answer = await this.atLive("command", undefined, (): Promise<void> | "denied" | typeof HELD => {
        if (this.epoch !== epoch || this.turn !== turn) return "denied";
        if (this.wheel) return HELD;
        this.deps.ui.broadcast({ type: "term_start", id, command: r.command });
        const ended = new Promise<boolean>((end) => this.shells.set(id, { end, turn }));
        return ended.then((success) => this.afterShell(id, r.command, before, hashes, success, turn));
      });
      if (answer!.value === HELD) {
        await Promise.race([this.wheelReleased, turnEnded]);
        continue;
      }
      return answer!.value === "denied" ? "denied" : "approved";
    }
  }

  /** The command's output as it streams, into its terminal. */
  shellOutput(id: string, text: string): void {
    const shell = this.shells.get(id);
    if (shell && shell.turn === this.turn) this.deps.ui.broadcast({ type: "term_data", id, data: text });
  }

  /** The engine says the command ended. */
  shellEnded(id: string, success: boolean): void {
    const shell = this.shells.get(id);
    if (!shell) return;
    this.shells.delete(id);
    shell.end(success);
  }

  /** The turn ended (or was stopped): commands it never said ended are over. */
  endShells(): void {
    for (const id of [...this.shells.keys()]) this.shellEnded(id, false);
  }

  private async afterShell(id: string, command: string, before: Map<string, string | null>, hashes: Record<string, string> | null, success: boolean, turn: number): Promise<void> {
    const { ui } = this.deps;
    if (turn !== this.turn) return;
    ui.broadcast({ type: "term_exit", id, code: success ? 0 : 1, timedOut: false, killed: false });
    const title = `Changed by \`${command.length > 60 ? `${command.slice(0, 59)}…` : command}\``;
    for (const [rel, was] of before) {
      const now = await this.deps.io.readFile(resolveInWorkspace(this.deps.workspace, rel)).catch(() => null);
      if (now === null) {
        if (was !== null) ui.transcript("warning", `The command deleted ${rel}.`);
        continue;
      }
      if (now.content !== was) ui.broadcast({ type: "file_changed", path: rel, before: was, after: now.content, title });
    }
    // Files it changed that it did not name: said so, as run_command does.
    const after = hashes ? await this.snapshot() : null;
    const others = hashes && after ? diffSnapshots(hashes, after).filter((c) => !before.has(c.path)) : [];
    if (others.length > 0) ui.transcript("warning", `The command changed files: ${others.map((c) => c.path).join(", ")}`);
    ui.filesChanged();
  }

  /** Resolves once no step is running (its result returned). */
  whenStepsSettled(): Promise<void> {
    return this.running === 0 ? Promise.resolve() : new Promise((r) => this.settleWaiters.push(r));
  }

  /**
   * The navigator hands back. With a report, the next call to start is not
   * run and gets it as its result, and calls asked for before now are not
   * run either; without one (nothing changed, no note) held calls run.
   */
  releaseWheel(answer: string | null, invalidate = answer !== null): void {
    // Calls asked for before now are stale (the navigator changed things): they are not run.
    if (invalidate) this.driveSeq++;
    if (answer !== null) this.wheelAnswer = answer;
    this.wheel = false;
    this.releaseWheelWaiters();
    this.wheelReleased = new Promise((r) => (this.releaseWheelWaiters = r));
  }

  /** Drops a report no call took (the turn ended first): true if there was one. */
  dropWheelAnswer(): boolean {
    const had = this.wheelAnswer !== null;
    this.wheelAnswer = null;
    return had;
  }

  /**
   * Acts at a live moment (ADR 052): takes an effect token and runs `effect`
   * in the same synchronous step — no await between the check and the act.
   * While the gate is held it waits and tries again. A "step" token is
   * released as soon as `effect` returns; a long one ("write", "command") is
   * held until the promise `effect` returns settles, so a rewind waits for it.
   * Null when `signal` aborted first (nothing was done).
   */
  private async atLive<T>(kind: EffectKind, signal: AbortSignal | undefined, effect: () => T, owner?: ToolRun): Promise<{ value: T } | null> {
    for (;;) {
      if (signal?.aborted) return null;
      const release = this.deps.gate.tryEnter(kind);
      if (release) {
        let value: T;
        try {
          value = effect();
        } catch (e) {
          release();
          throw e;
        }
        if (kind !== "step" && value instanceof Promise) {
          if (kind === "write") owner?.holds.push(release);
          value.then(release, release);
        } else release();
        return { value };
      }
      await this.deps.gate.wait(signal);
    }
  }

  /**
   * May a built-in read run now? Answered at live, in one step with the
   * check; "denied" if an interruption or a Stop came while it waited (ADR 052).
   */
  async readGate(toolCallId?: string): Promise<"approved" | "denied"> {
    const epoch = this.epoch;
    const turn = this.turn;
    const turnEnded = this.turnEnded;
    for (;;) {
      // Counted until the engine says it ended, so a handover waits for it; none is admitted while
      // the navigator has (or is taking) the wheel (review #2).
      const answer = await this.atLive("step", undefined, (): "approved" | "denied" | typeof HELD => {
        if (this.epoch !== epoch || this.turn !== turn) return "denied";
        if (this.wheel) return HELD;
        this.reads++;
        // Known by its tool call, it ends with that call's end (ADR 057).
        if (toolCallId) this.readIds.add(toolCallId);
        return "approved";
      });
      if (answer!.value !== HELD) return answer!.value;
      await Promise.race([this.wheelReleased, turnEnded]);
    }
  }

  say(args: { text: string }): Promise<string> {
    return this.serialized("say", () => this.sayImpl(args));
  }
  typeCode(args: TypeCodeArgs): Promise<string> {
    return this.serialized("type_code", () => this.typeCodeImpl(args), args.path);
  }
  replaceCode(args: ReplaceCodeArgs): Promise<string> {
    return this.serialized("replace_code", () => this.replaceCodeImpl(args), args.path);
  }
  runCommand(args: RunCommandArgs): Promise<string> {
    return this.serialized("run_command", () => this.runCommandImpl(args), args.command);
  }
  askNavigator(args: { question: string }): Promise<string> {
    return this.serialized("ask_navigator", () => this.askNavigatorImpl(args));
  }
  deleteFile(args: { path: string; explanation?: string; title?: string }): Promise<string> {
    return this.serialized("delete_file", () => this.deleteFileImpl(args), args.path);
  }
  showFile(args: ShowFileArgs): Promise<string> {
    return this.serialized("show_file", () => this.showFileImpl(args), args.path);
  }
  /** A review's show_changes (ADR 069): the PR's changes play in order; `done` is the result when all were shown. */
  playChanges(steps: readonly PlayedChange[], explanation: string, done: () => string): Promise<string> {
    return this.serialized("show_changes", () => this.playChangesImpl(steps, explanation, done), steps[0]?.path);
  }
  /** A review's finding: its lines outlined as a chapter, and what is said about them. */
  showSpot(args: SpotArgs): Promise<string> {
    return this.serialized("show_finding", () => this.showSpotImpl(args), args.path);
  }
  /** Says `text`, then waits for the navigator with `question` on screen: their words, or null on a Stop. */
  async waitForNavigator(tool: string, text: string, question: string): Promise<string | null> {
    let words: string | null = null;
    await this.serialized(tool, async () => {
      const result = await this.waitImpl(text, question);
      words = result;
      return result === null ? ABORTED_RESULT : answered(result);
    });
    return words;
  }
  drawOnBoard(args: DrawOnBoardArgs): Promise<string> {
    return this.serialized("draw_on_board", () => this.drawOnBoardImpl(args), boardTarget(args.board));
  }
  exportBoard(args: ExportBoardArgs): Promise<string> {
    return this.serialized("export_board", () => this.exportBoardImpl(args), boardTarget(args.board));
  }
  showBoard(args: ShowBoardArgs): Promise<string> {
    return this.serialized("show_board", () => this.showBoardImpl(args), boardTarget(args.board));
  }
  createBoard(args: { name: string; type: BoardType; explanation?: string }): Promise<string> {
    return this.serialized("create_board", () => this.createBoardImpl(args), boardTarget(args.name));
  }
  listBoards(): Promise<string> {
    return this.serialized("list_boards", () => this.listBoardsImpl());
  }
  /** read_board, text only. */
  readBoard(args: { board: string }): Promise<string> {
    return this.serialized("read_board", () => this.readBoardImpl(args, null), boardTarget(args.board));
  }
  /** read_board with a PNG snapshot of a Sketch board, rendered by the tile (the Copilot SDK takes images). */
  async readBoardRich(args: { board: string }): Promise<{ text: string; image?: { data: string; mimeType: "image/png" } }> {
    const box: { image?: { data: string; mimeType: "image/png" } } = {};
    const text = await this.serialized("read_board", () => this.readBoardImpl(args, box), boardTarget(args.board));
    return box.image ? { text, image: box.image } : { text };
  }
  updateBoardElements(args: UpdateBoardArgs): Promise<string> {
    return this.serialized("update_board_elements", () => this.changeBoardImpl(args, "change"), boardTarget(args.board));
  }
  deleteBoardElements(args: DeleteBoardElementsArgs): Promise<string> {
    return this.serialized("delete_board_elements", () => this.changeBoardImpl(args, "erase"), boardTarget(args.board));
  }

  /**
   * The navigator's Export (ADR 062): written now — never held, like their
   * edits at the wheel — a step like the agent's. Bound to the board they asked for (`boardId`, not one that
   * replaced it) as they saw it (`content`): anything else exports nothing.
   */
  async exportForNavigator(args: { board: string; format: ExportFormat; folder?: string; boardId?: string; content?: string }): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    const boards = this.deps.boards;
    if (!boards) return { ok: false, error: "boards aren't available here." };
    const now = await boards.read(args.board);
    if (!now) return { ok: false, error: `there's no board named "${bareName(args.board)}".` };
    if (args.boardId !== undefined && now.id !== args.boardId) return { ok: false, error: `board:${now.name} was replaced (deleted and made again) meanwhile; nothing was exported.` };
    if (args.content !== undefined && now.content !== args.content) return { ok: false, error: `board:${now.name} changed since it was saved; nothing was exported.` };
    const prepared = await this.exportData(now, args.format, args.folder);
    if (typeof prepared === "string") return { ok: false, error: prepared.replace(/^ERROR: /, "") };
    // The navigator's own action: not held by the gate that holds the agent (paused, or at the wheel).
    const out = await this.writeExport(prepared);
    return out.startsWith("ERROR") ? { ok: false, error: out.replace(/^ERROR: /, "") } : { ok: true, path: prepared.rel };
  }

  /**
   * Models sometimes issue several tool calls in parallel. The navigator experiences the
   * driver sequentially (one voice, one caret), so calls run one at a time in request
   * order. Calls requested before an interruption/Stop are skipped: the plan is stale.
   */
  private serialized(tool: string, run: () => Promise<string>, target?: string): Promise<string> {
    const epoch = this.epoch;
    const turn = this.turn;
    const drive = this.driveSeq;
    const turnEnded = this.turnEnded;
    const prev = this.chain;
    let releaseChain!: () => void;
    this.chain = new Promise<void>((r) => (releaseChain = r));
    /** Interrupted or stopped since it was requested: it must not start. */
    const stale = () => (this.turn !== turn ? ABORTED_RESULT : this.epoch !== epoch && this.lastBreak ? (this.lastBreak.kind === "abort" ? ABORTED_RESULT : skippedAfterInterruption(this.lastBreak.words)) : null);
    let counted = false;
    return new Promise<string>((resolve) => {
      void (async () => {
        try {
          // A Stop retires the turn's queue: its calls stop waiting on a step that may never end.
          await Promise.race([prev, turnEnded]);
          let result: string;
          // A step starts at live: its synchronous start runs with the token taken, and checks —
          // in that same step — that no interruption or Stop came while it waited (review round 3 #1),
          // and that the navigator has not taken the wheel (ADR 055).
          let started: Promise<string>;
          for (;;) {
            const begun = await this.atLive("step", undefined, (): Promise<string> | typeof HELD => {
              if (this.turn !== turn) return Promise.resolve(ABORTED_RESULT);
              if (this.wheel) return HELD;
              const wheel = this.wheelAnswer ?? (drive !== this.driveSeq ? NOT_RUN_AGAIN : null);
              if (wheel !== null) {
                this.wheelAnswer = null;
                return Promise.resolve(wheel);
              }
              const skip = stale();
              if (skip !== null) return Promise.resolve(skip);
              this.running++;
              counted = true;
              try {
                return run();
              } catch (e) {
                return Promise.reject(e);
              }
            });
            if (begun!.value !== HELD) {
              started = begun!.value;
              break;
            }
            // Held: it waits for the hand back (or a Stop), never answering meanwhile.
            await Promise.race([this.wheelReleased, turnEnded]);
          }
          try {
            result = await started;
          } catch (e) {
            // A failure goes back like any result: as an ERROR (review round 1 #3).
            result = `ERROR: ${e instanceof Error ? e.message : String(e)}`;
          }
          // Handed back at live, in the same step as the check: the agent never gets
          // ahead of what was seen. A Stop releases the gate, so a held call still ends;
          // a call of a stopped turn shows nothing.
          await this.atLive("step", undefined, () => {
            if (this.turn === turn) this.deps.ui.broadcast({ type: "tool_result", tool, target, result });
            resolve(result);
          });
        } finally {
          if (counted && --this.running === 0) for (const w of this.settleWaiters.splice(0)) w();
          releaseChain();
        }
      })();
    });
  }

  private breakEpoch(kind: "interrupt" | "abort", words = ""): void {
    this.epoch++;
    this.lastBreak = { kind, words };
  }

  /**
   * Stop button: cancel whatever tool is running. Resolves once its edit's
   * native commit is cancelled (or had already happened).
   */
  cancelActive(reason = "stopped"): Promise<void> {
    // Queued calls see this when they would start, and never do (review round 3 #1).
    this.breakEpoch("abort");
    const run = this.active;
    if (!run) {
      this.retireTurn();
      return Promise.resolve();
    }
    run.cancel(reason);
    // Once the op is cancelled its write has happened or never will: its write tokens no longer
    // hold the player. A command's token stays until its process has ended (review round 3 #2).
    return this.deps.io
      .cancel(run.opId)
      .catch(() => {})
      .then(async () => {
        for (const release of run.holds) release();
        // A write already under way reports its outcome (the editor's correction) in this turn,
        // within a bound: a stuck one must not wedge the next turn.
        if (run.writing) await Promise.race([run.writing.catch(() => {}), this.deps.clock.sleep(STOP_SETTLE_MS)]);
        this.retireTurn();
      });
  }

  /** Ends the current turn: its queue is dropped (its waiting calls end ABORTED) and its late completions show nothing. */
  private retireTurn(): void {
    this.turn++;
    this.endTurn();
    this.turnEnded = new Promise((r) => (this.endTurn = r));
    this.chain = Promise.resolve();
  }

  /** Speaks sentence by sentence, marking each one's start and end. */
  private async speak(text: string, signal: AbortSignal): Promise<void> {
    const end = () => this.deps.ui.broadcast({ type: "sentence_end" });
    for (const sentence of splitSentences(text)) {
      // The subtitle and the voice start together, at live.
      const started = await this.atLive("step", signal, () => {
        this.deps.ui.broadcast({ type: "sentence_start", text: sentence });
        return this.deps.speech.speak(sentence, signal);
      });
      if (!started) return;
      try {
        await started.value;
      } finally {
        // Its end shows at live too; cut short (Enter or Stop, both live), at once.
        if (!(await this.atLive("step", signal, end))) end();
      }
    }
  }

  private newRun(): ToolRun {
    return new ToolRun(`op${++this.opSeq}`, this.turn);
  }

  /** The run's turn is still current: it may show what it does. */
  private current(run: ToolRun): boolean {
    return run.turn === this.turn;
  }

  private async sayImpl(args: { text: string }): Promise<string> {
    const text = String(args.text ?? "").trim();
    if (!text) return "ERROR: text is empty.";
    this.afterEdit = false;
    return this.paced(interruptedSay, async (run) => {
      this.deps.ui.transcript("agent", text);
      this.deps.ui.setStatus("speaking");
      await this.speak(text, run.signal);
      return "said";
    });
  }

  /**
   * An edit's opening beats (ADR 054), each at a live moment in one step with
   * its check: the chapter card (with the editor on the target), the pause
   * between edits, then — narrating first — the whole explanation before any
   * typing. Resolves with the narration still to wait for (spoken while
   * typing otherwise), or null when the edit never started.
   */
  private async openEdit(
    run: ToolRun,
    chapter: Omit<ChapterInfo, "switched" | "previous">,
    open: () => void,
    legacyHoldMs = 0,
    maxPauseMs = Infinity,
  ): Promise<{ speaking: Promise<void> } | null> {
    const { ui } = this.deps;
    const s = this.deps.settings();
    const fullPause = Math.min(maxPauseMs, Math.max(0, s.pauseMs ?? legacyHoldMs));
    // Right after another edit, half the pause lingers on it, the other half is the new card's.
    const linger = this.afterEdit ? Math.round(fullPause / 2) : 0;
    this.afterEdit = true;
    const pauseMs = fullPause - linger;
    const narrateFirst = s.narrateFirst === true;
    const previous = this.lastEditFile;
    if (linger > 0) await gatedSleep(this.deps.clock, this.deps.gate, linger, run.signal);
    if (run.signal.aborted) return null;
    const opened = await this.atLive("step", run.signal, () => {
      this.lastEditFile = chapter.file;
      ui.broadcast({ type: "edit_chapter", ...chapter, switched: previous !== null && previous !== chapter.file, previous });
      open();
      ui.broadcast({ type: "edit_phase", phase: "card", ms: pauseMs });
    });
    if (!opened) return null;
    try {
      return await this.openingBeats(run, chapter.explanation, pauseMs, narrateFirst);
    } catch (e) {
      // A failure ends the stage too (review #3).
      ui.broadcast({ type: "edit_phase", phase: "end" });
      throw e;
    }
  }

  private async openingBeats(run: ToolRun, text: string, pauseMs: number, narrateFirst: boolean): Promise<{ speaking: Promise<void> }> {
    const { ui } = this.deps;
    if (pauseMs > 0) await gatedSleep(this.deps.clock, this.deps.gate, pauseMs, run.signal);
    if (narrateFirst && text.trim()) {
      const narrating = await this.atLive("step", run.signal, () => {
        ui.broadcast({ type: "edit_phase", phase: "narrate", ms: readingTimeMs(text) });
        ui.setStatus("speaking");
        return this.speak(text, run.signal);
      });
      if (narrating) await narrating.value;
    }
    const typing = await this.atLive("step", run.signal, () => {
      ui.broadcast({ type: "edit_phase", phase: "type" });
      ui.setStatus("typing");
      return narrateFirst ? Promise.resolve() : this.speak(text, run.signal);
    });
    // Left before typing (Enter, Stop): the card or narration ends here, so no overlay stays up (review #3).
    if (!typing) ui.broadcast({ type: "edit_phase", phase: "end" });
    return { speaking: typing ? typing.value : Promise.resolve() };
  }

  /**
   * Animates bottom-up steps (ADR 054): for each, a visible backspace of what
   * it removes, then typing what it inserts. Stops at an interruption.
   */
  private async animate(run: ToolRun, rel: string, live: LiveEdit, steps: readonly EditStep[]): Promise<{ removed: number; inserted: number; complete: boolean }> {
    const { ui } = this.deps;
    const opts = { speed: () => this.deps.settings().speed, clock: this.deps.clock, gate: this.deps.gate, signal: run.signal };
    let removed = 0;
    let inserted = 0;
    for (const [i, step] of steps.entries()) {
      if (run.signal.aborted) return { removed, inserted, complete: false };
      // Before moving to the next change, linger on the one just made (then start the next at once).
      const linger = i > 0 ? Math.max(0, this.deps.settings().changePauseMs ?? 0) : 0;
      if (linger > 0) {
        await gatedSleep(this.deps.clock, this.deps.gate, linger, run.signal);
        if (run.signal.aborted) return { removed, inserted, complete: false };
      }
      if (step.atomic) {
        // Too big to diff (review #4): the whole region in one live step, never half erased.
        const done = await this.atLive("step", run.signal, () => {
          live.delete(step.at, step.at + step.remove);
          if (step.remove > 0) ui.broadcast({ type: "editor_delete", path: rel, from: step.at, to: step.at + step.remove });
          live.insert(step.at, step.insert);
          if (step.insert) ui.broadcast({ type: "editor_insert", path: rel, at: step.at, text: step.insert });
        });
        if (!done) return { removed, inserted, complete: false };
        removed += step.remove;
        inserted += step.insert.length;
        continue;
      }
      if (step.remove > 0) {
        let end = step.at + step.remove;
        const n = await backspaceOut(step.remove, {
          ...opts,
          text: live.current.slice(step.at, step.at + step.remove),
          onDelete: (k) => {
            live.delete(end - k, end);
            ui.broadcast({ type: "editor_delete", path: rel, from: end - k, to: end });
            end -= k;
          },
        });
        removed += n;
        if (n < step.remove) return { removed, inserted, complete: false };
      }
      if (step.insert.length > 0) {
        if (run.signal.aborted) return { removed, inserted, complete: false };
        const n = await typeOut(step.insert, {
          ...opts,
          rng: this.deps.rng,
          onChunk: (chunk, offset) => {
            live.insert(step.at + offset, chunk);
            ui.broadcast({ type: "editor_insert", path: rel, at: step.at + offset, text: chunk });
          },
        });
        inserted += n;
        if (n < step.insert.length) return { removed, inserted, complete: false };
      }
    }
    return { removed, inserted, complete: true };
  }

  private async typeCodeImpl(args: TypeCodeArgs): Promise<string> {
    const target = await this.textTarget(args.path, true);
    if (typeof target === "string") return target;
    const rel = target.rel;
    const mode = args.mode === "append" ? "append" : "overwrite";
    const code = String(args.code ?? "");
    const explanation = String(args.explanation ?? "");
    let progress: string | undefined;
    return this.paced(
      (u) => (progress ? interruptedPartialEdit(u, progress) : interruptedEdit(u, rel)),
      async (run) => {
        // Unreadable or non-text files throw: an ERROR, never "missing".
        const before = await target.read();
        const original = before?.content ?? "";
        // Overwriting an existing file animates only what differs (ADR 054).
        const diffMode = mode === "overwrite" && before !== null && original.length > 0;
        if (diffMode) return this.diffEdit(run, target, before, 0, original, code, { explanation, title: args.title, mode: "overwrite", verb: "typing" }, (p) => (progress = p), () => `typed ${code.length} chars into ${rel}`);
        const base = mode === "append" ? original : "";
        const live = new LiveEdit(rel, original);
        live.setBase(base);
        const { ui } = this.deps;
        const lines = linesOf(base + code, base.length, base.length + code.length);
        // Nothing shows (or starts) while held: the edit begins at live, in one step with the check.
        const opened = await this.openEdit(
          run,
          {
            file: rel,
            title: chapterTitle(args.title, explanation, rel),
            mode: mode === "append" ? "append" : before === null ? "new" : "overwrite",
            ...lines,
            explanation,
            plan: { added: splitLines(code).length, removed: 0, modified: 0 },
          },
          () => {
            ui.transcript("tool", `✎ typing ${rel}${mode === "append" ? " (append)" : ""}`);
            if (explanation.trim()) ui.transcript("agent", explanation.trim());
            // `original`: the file before it, or null when it did not exist (also for an append).
            ui.broadcast({ type: "editor_open", path: rel, content: base, original: before?.content ?? null });
            this.setWork(rel);
            ui.setStatus("typing");
          },
        );
        if (!opened) return "not started";
        const { inserted: typed } = await this.animate(run, rel, live, code.length > 0 ? [{ at: base.length, remove: 0, insert: code }] : []);
        if (!run.signal.aborted) {
          this.deps.ui.setStatus("speaking");
          await opened.speaking;
        }
        const interrupted = run.signal.aborted || typed < code.length;
        // An interruption keeps what was typed so far: it is saved and the agent finishes it.
        // Stop (cancel) and an unfinished edit with nothing typed roll back without writing.
        if (interrupted && (run.cancelReason !== undefined || (typed < code.length && !(run.utterance !== undefined && typed > 0)))) {
          ui.broadcast({ type: "editor_rollback", path: rel, content: live.rollback() });
          this.setWork(null);
          return "rolled back";
        }
        const outcome = await this.commit(run, target, live, before, () => this.setWork(null, rel, typed < code.length));
        if (outcome === "refused") {
          if (interrupted) progress = `The edit was NOT saved: ${run.refused}`;
          return interrupted ? "not saved" : `ERROR: ${run.refused}`;
        }
        if (outcome !== "committed") {
          if (outcome === "conflict" && interrupted) progress = `The edit was NOT saved: ${conflictOnDisk(rel)}`;
          return outcome === "conflict" && !interrupted ? `ERROR: ${conflictOnDisk(rel)}` : "not saved";
        }
        progress =
          typed >= code.length
            ? `The edit to ${rel} was fully typed and saved.`
            : `The edit to ${rel} was PARTLY applied and saved: ${typed} of ${code.length} characters were typed. The code NOT yet typed is:\n<<<REMAINING\n${code.slice(typed)}\nREMAINING>>>\nTo finish it, call type_code on ${rel} with mode "append" and that remaining code.`;
        run.committed = progress;
        return typed >= code.length ? `typed ${code.length} chars into ${rel}` : "partly applied";
      },
    );
  }

  private async replaceCodeImpl(args: ReplaceCodeArgs): Promise<string> {
    const target = await this.textTarget(args.path, false);
    if (typeof target === "string") return target;
    const rel = target.rel;
    const find = String(args.find ?? "");
    const replace = String(args.replace ?? "");
    const explanation = String(args.explanation ?? "");
    let progress: string | undefined;
    // The run is registered before the first read, so a Stop or Enter during it is seen.
    return this.paced(
      (u) => (progress ? interruptedPartialEdit(u, progress) : interruptedEdit(u, rel)),
      async (run) => {
        const before = await target.read();
        if (run.signal.aborted) return "not started";
        if (before === null) return target.board ? `ERROR: ${rel} was replaced (deleted and made again) since it was read; nothing was written.` : `ERROR: ${rel} does not exist. Use type_code to create it.`;
        const found = findExactlyOnce(before.content, find);
        if (!found.ok) return `ERROR: ${found.error}`;
        return this.diffEdit(run, target, before, found.index, find, replace, { explanation, title: args.title, mode: "replace", verb: "editing" }, (p) => (progress = p), () => `replaced ${find.length} chars with ${replace.length} chars in ${rel}`);
      },
    );
  }

  /**
   * Replaces `oldText` at `from` with `newText`, animating only what differs
   * (ADR 054), then saves. An interruption saves the part done and describes
   * the spot (widened until unique) and how to finish it with replace_code.
   */
  private async diffEdit(
    run: ToolRun,
    target: TextTarget,
    before: PairFile,
    from: number,
    oldText: string,
    newText: string,
    meta: { explanation: string; title?: string; mode: "replace" | "overwrite"; verb: string },
    setProgress: (p: string) => void,
    done: () => string,
  ): Promise<string> {
    const { ui } = this.deps;
    const rel = target.rel;
    const original = before.content;
    const finalText = original.slice(0, from) + newText + original.slice(from + oldText.length);
    const steps = editSteps(oldText, newText).map((s) => ({ ...s, at: s.at + from }));
    const span = stepSpan(steps) ?? { lo: from, hi: from + oldText.length };
    const live = new LiveEdit(rel, original);
    const speed = this.deps.settings().speed;
    // v1's highlight hold, when no pause between edits is set.
    const legacyHold = meta.mode === "replace" && speed > 0 ? Math.min(900, 18_000 / speed) : 0;
    const opened = await this.openEdit(
      run,
      { file: rel, title: chapterTitle(meta.title, meta.explanation, rel), mode: meta.mode, ...linesOf(original, span.lo, span.hi), explanation: meta.explanation, plan: diffStat(oldText, newText) },
      () => {
        ui.transcript("tool", `✎ ${meta.verb} ${rel}`);
        if (meta.explanation.trim()) ui.transcript("agent", meta.explanation.trim());
        ui.broadcast({ type: "editor_open", path: rel, content: original, ...(meta.mode === "overwrite" ? { original } : {}) });
        ui.broadcast({ type: "editor_highlight", path: rel, from: span.lo, to: span.hi });
        this.setWork(rel);
        ui.setStatus("typing");
      },
      legacyHold,
    );
    if (!opened) return "not started";
    const done_ = await this.animate(run, rel, live, steps);
    if (!run.signal.aborted) {
      ui.setStatus("speaking");
      await opened.speaking;
    }
    const { complete } = done_;
    const totalRemove = steps.reduce((n, s) => n + s.remove, 0);
    const totalInsert = steps.reduce((n, s) => n + s.insert.length, 0);
    const interrupted = run.signal.aborted || !complete;
    let region: { from: number; to: number } | null = null;
    // Stop rolls back even a complete edit; Enter after it completed (during narration) keeps it.
    if (complete && run.cancelReason) {
      ui.broadcast({ type: "editor_rollback", path: rel, content: live.rollback() });
      this.setWork(null);
      return "rolled back";
    }
    const dC = live.current.length - original.length;
    if (!complete) {
      const keep = run.utterance !== undefined && !run.cancelReason && live.current !== original;
      // The edited spot, widened until it reads uniquely, so replace_code can find it.
      region = keep ? uniqueSpan(live.current, span.lo, span.hi + dC) : null;
      if (!region) {
        ui.broadcast({ type: "editor_rollback", path: rel, content: live.rollback() });
        this.setWork(null);
        return "rolled back";
      }
    }
    const outcome = await this.commit(run, target, live, before, () => this.setWork(null, rel, !complete));
    if (outcome === "refused") {
      if (interrupted) setProgress(`The edit was NOT saved: ${run.refused}`);
      return interrupted ? "not saved" : `ERROR: ${run.refused}`;
    }
    if (outcome !== "committed") {
      if (outcome === "conflict" && interrupted) setProgress(`The edit was NOT saved: ${conflictOnDisk(rel)}`);
      return outcome === "conflict" && !interrupted ? `ERROR: ${conflictOnDisk(rel)}` : "not saved";
    }
    let progress: string;
    if (region && !complete) {
      const dF = finalText.length - original.length;
      const partial = live.current.slice(region.from, region.to);
      const full = live.current.slice(region.from, span.lo) + finalText.slice(span.lo, span.hi + dF) + live.current.slice(span.hi + dC, region.to);
      progress = `The edit to ${rel} was PARTLY applied and saved: ${done_.removed} of ${totalRemove} characters to remove were removed and ${done_.inserted} of ${totalInsert} characters of the new code were typed. That spot in the file now reads exactly:\n<<<PARTIAL\n${partial}\nPARTIAL>>>\nTo finish it, call replace_code on ${rel} with find set to exactly that text and replace set to:\n<<<REPLACE\n${full}\nREPLACE>>>`;
    } else {
      progress = `The edit to ${rel} was fully applied and saved.`;
    }
    setProgress(progress);
    run.committed = progress;
    return complete ? done() : "partly applied";
  }

  /**
   * The single native conditional commit: written only if the file is still
   * what the edit started from and the run was not stopped. The editor shows
   * what is on disk afterwards, whatever happened.
   */
  private async commit(run: ToolRun, target: TextTarget, live: LiveEdit, before: PairFile | null, onCommitted: () => void): Promise<CommitOutcome | "refused"> {
    const { ui } = this.deps;
    const rel = target.rel;
    const rollback = (content: string) => {
      ui.broadcast({ type: "editor_rollback", path: rel, content });
      this.setWork(null);
    };
    // Disk changes only at live: the write starts in one step with the check and holds the gate
    // (a rewind waits) until it and its frames are done. An interruption waits for live; a Stop
    // never authorises the write.
    const writing = await this.atLive("write", run.stopAc.signal, () =>
      target.write(run, live.current, before).then(async (res) => {
        const outcome = res.outcome;
        if (outcome === "refused") run.refused = res.message;
        // A late completion of a stopped turn shows nothing in the new one.
        if (!this.current(run)) return outcome;
        if (outcome === "committed") {
          // A board merged with changes made meanwhile: what was committed shows (ADR 062).
          if (res.content !== undefined && res.content !== live.current) live.setBase(res.content);
          ui.broadcast({ type: "editor_saved", path: rel, content: live.current });
          onCommitted();
          ui.filesChanged();
        } else if (outcome === "cancelled" || outcome === "refused") rollback(live.rollback());
        else rollback((await target.read().catch(() => null))?.content ?? "");
        return outcome;
      }),
      run,
    );
    if (!writing) {
      rollback(live.rollback());
      return "cancelled";
    }
    run.writing = writing.value;
    return writing.value;
  }


  /**
   * Deletes a file or a folder in the workspace (user-requested), after saying
   * why, at a live moment: each file it removed is a "Deleted" step with what
   * it held, so a rewind shows it again. Never the workspace itself or .git.
   */
  /**
   * show_file (user-requested): at a live moment the editor opens the file and
   * outlines the lines (the camera moves there), then the explanation is
   * spoken. Nothing is written and no chapter starts.
   */
  private async showFileImpl(args: ShowFileArgs): Promise<string> {
    const path = String(args.path ?? "").trim().replace(/\/+$/, "");
    if (!path) return "ERROR: path is empty.";
    this.afterEdit = false;
    if (isBoardPath(path)) {
      const target = await this.textTarget(path, false);
      if (typeof target === "string") return target.replace("draw on it with draw_on_board and change it with update_board_elements (type_code and replace_code are for Notes boards)", "point at its elements with show_board");
      const file = await target.read();
      if (!file) return `ERROR: ${target.rel} was replaced (deleted and made again) since it was read.`;
      return this.showText(target.rel, file.content, args);
    }
    let abs: string;
    try {
      abs = resolveInWorkspace(this.deps.workspace, path);
    } catch (e) {
      return `ERROR: ${(e as Error).message}`;
    }
    const rel = relativeTo(this.deps.workspace, abs);
    if (rel === null) return `ERROR: ${path} is outside the workspace.`;
    if (rel === "" || rel === ".") return "ERROR: that is the workspace itself; show a file inside it.";
    const file = await this.deps.io.readFile(abs).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    if (file instanceof Error) return `ERROR: ${rel} cannot be shown: ${file.message}`;
    if (!file) {
      const snap = (await this.snapshot()) ?? {};
      if (Object.keys(snap).some((p) => p.startsWith(`${rel}/`))) return `ERROR: ${rel} is a folder; show a file inside it.`;
      return `ERROR: ${rel} does not exist.`;
    }
    return this.showText(rel, file.content, args);
  }

  /** show_file's step: the file opened, lines outlined, while the explanation is spoken. */
  private async showText(rel: string, content: string, args: ShowFileArgs): Promise<string> {
    const file = { content };
    const total = Math.max(1, file.content.split("\n").length - (file.content.endsWith("\n") ? 1 : 0));
    const clamp = (n: number) => Math.min(total, Math.max(1, Math.round(n)));
    let start: number | null = Number.isFinite(args.startLine) ? clamp(args.startLine!) : null;
    let end: number | null = start === null ? null : Number.isFinite(args.endLine) ? clamp(args.endLine!) : start;
    if (start !== null && end !== null && end < start) [start, end] = [end, start];
    const explanation = args.explanation?.trim() ?? "";
    return this.paced(
      (u) => `INTERRUPTED while showing ${rel}: the navigator said: "${u}".`,
      async (run) => {
        const { ui } = this.deps;
        const shown = await this.atLive("step", run.signal, () => {
          ui.broadcast({ type: "editor_open", path: rel, content: file.content, ...(args.original !== undefined ? { original: args.original } : {}) });
          ui.broadcast({ type: "editor_focus", path: rel, startLine: start, endLine: end });
        });
        if (!shown) return "aborted";
        if (explanation) {
          ui.transcript("agent", explanation);
          ui.setStatus("speaking");
          await this.speak(explanation, run.signal);
          if (run.signal.aborted) return "aborted";
        }
        return `showing ${rel}${linesLabel(start, end)}`;
      },
    );
  }

  private async deleteFileImpl(args: { path: string; explanation?: string; title?: string }): Promise<string> {
    const path = String(args.path ?? "").trim().replace(/\/+$/, "");
    if (!path) return "ERROR: path is empty.";
    this.afterEdit = false;
    if (path === "." || path === "./") return "ERROR: that is the workspace itself; delete files or folders inside it.";
    if (isBoardPath(path)) return "ERROR: boards aren't files: only the navigator renames or deletes a board (in the Boards pane).";
    let abs: string;
    try {
      abs = resolveInWorkspace(this.deps.workspace, path);
    } catch (e) {
      return `ERROR: ${(e as Error).message}`;
    }
    const rel = relativeTo(this.deps.workspace, abs);
    if (rel === null) return `ERROR: ${path} is outside the workspace; nothing was deleted.`;
    if (rel === "" || rel === ".") return "ERROR: that is the workspace itself; delete files or folders inside it.";
    if (rel === ".git" || rel.startsWith(".git/")) return "ERROR: .git is the repository; it is never deleted.";
    if (!this.deps.io.deletePath) return "ERROR: deleting files is not available here.";
    return this.paced(
      (u) => `INTERRUPTED before deleting ${rel}: the navigator said: "${u}". Nothing was deleted.`,
      async (run) => {
        const { ui } = this.deps;
        if (args.explanation?.trim()) ui.transcript("agent", args.explanation.trim());
        ui.setStatus("speaking");
        await this.speak(args.explanation ?? "", run.signal);
        if (run.signal.aborted) return "aborted";
        const title = args.title?.trim() || `Deleted \`${rel}\``;
        const file = await this.deps.io.readFile(abs).catch(() => null);
        if (file) return this.stageDelete(run, rel, abs, file.content, title, true, args.explanation?.trim() ?? "");
        // A folder, file by file (each under its card, then gone), then the folder with the rest.
        const snap = (await this.snapshot()) ?? {};
        const listed = Object.keys(snap)
          .filter((p) => p.startsWith(`${rel}/`))
          .sort()
          .slice(0, DELETE_LIST_MAX);
        let count = 0;
        for (const [i, p] of listed.entries()) {
          const pAbs = resolveInWorkspace(this.deps.workspace, p);
          const f = await this.deps.io.readFile(pAbs).catch(() => null);
          const one = await this.stageDelete(run, p, pAbs, f && f.content.length <= RECORD_LIMIT ? f.content : null, title, i === 0, i === 0 ? (args.explanation?.trim() ?? "") : "");
          if (one === "aborted") return "aborted";
          if (one.startsWith("deleted ")) count++;
        }
        const done = await this.atLive("step", run.signal, async () => {
          const out = await this.deps.io.deletePath!(abs);
          if (!out && count === 0) return `ERROR: ${rel} does not exist; nothing was deleted.`;
          for (const f of out?.removed ?? []) ui.broadcast({ type: "file_deleted", path: f.path, before: f.content, title });
          // A folder whose files went unlisted (node_modules): still one step.
          if (count === 0 && (out?.removed.length ?? 0) === 0) ui.broadcast({ type: "file_deleted", path: rel, before: null, title });
          ui.filesChanged();
          const total = count + (out ? (out.total ?? out.removed.length) : 0);
          return `deleted directory ${rel} (${total} files)`;
        });
        if (!done) return "aborted";
        return done.value;
      },
    );
  }

  /**
   * One file goes like an edit: at a live moment its "Deleted" card opens over
   * it for the pause (at least {@link MIN_DELETE_BEAT_MS} ÷ the player's speed,
   * so a rewind to the step still shows it), then, at a live moment, it is
   * deleted and the timeline marks it absent.
   */
  private async stageDelete(run: ToolRun, rel: string, abs: string, content: string | null, title: string, first: boolean, explanation = ""): Promise<string> {
    const { ui } = this.deps;
    const s = this.deps.settings();
    const shown = content ?? "";
    const lines = Math.max(1, shown.split("\n").length - (shown.endsWith("\n") ? 1 : 0));
    const minBeat = Math.round(MIN_DELETE_BEAT_MS / (s.playSpeed ?? 1));
    const pauseMs = Math.max(first ? Math.max(0, s.pauseMs ?? 0) : 0, minBeat);
    const previous = this.lastEditFile;
    const opened = await this.atLive("step", run.signal, () => {
      this.lastEditFile = rel;
      ui.broadcast({ type: "edit_chapter", file: rel, title, mode: "delete", startLine: 1, endLine: lines, switched: previous !== null && previous !== rel, previous, explanation, plan: { added: 0, removed: content === null ? 0 : lines, modified: 0 } });
      ui.broadcast({ type: "editor_open", path: rel, content: shown });
      ui.broadcast({ type: "edit_phase", phase: "card", ms: pauseMs });
    });
    if (!opened) return "aborted";
    if (pauseMs > 0) await gatedSleep(this.deps.clock, this.deps.gate, pauseMs, run.signal);
    if (run.signal.aborted) {
      ui.broadcast({ type: "edit_phase", phase: "end" });
      return "aborted";
    }
    const done = await this.atLive("step", run.signal, async () => {
      const out = await this.deps.io.deletePath!(abs);
      ui.broadcast({ type: "edit_phase", phase: "end" });
      if (!out) return `ERROR: ${rel} does not exist; nothing was deleted.`;
      ui.broadcast({ type: "file_deleted", path: rel, before: content, title, staged: true });
      ui.filesChanged();
      return `deleted ${rel}`;
    });
    return done ? done.value : "aborted";
  }

  private async runCommandImpl(args: RunCommandArgs): Promise<string> {
    const command = String(args.command ?? "").trim();
    if (!command) return "ERROR: command is empty.";
    this.afterEdit = false;
    // Files change only by being typed: commands that plainly write them are refused unrun.
    const writes = fileWritingReason(command);
    if (writes) {
      this.deps.ui.transcript("warning", `Refused: ${command} — ${writes}`);
      return refusedCommand(command, writes);
    }
    let started = false;
    return this.paced(
      (u) => interruptedCommand(u, command, started),
      async (run) => {
        const { ui } = this.deps;
        if (args.explanation?.trim()) ui.transcript("agent", args.explanation.trim());
        ui.setStatus("speaking");
        await this.speak(args.explanation ?? "", run.signal);
        if (run.signal.aborted) return "aborted";
        const before = await this.snapshot();
        // It launches (and shows) only at live, in one step with the check, and holds the gate
        // until it has exited (or been killed): no rewind while a command may write (review round 2 #2).
        const launched = await this.atLive("command", run.signal, () => {
          started = true;
          const id = `t${++this.termSeq}`;
          ui.transcript("tool", `▶ ${command}`);
          ui.broadcast({ type: "term_start", id, command });
          ui.setStatus("running");
          const timeoutMs = this.deps.settings().commandTimeoutMs ?? this.deps.commandTimeoutMs ?? 120_000;
          return this.deps.io.runCommand(command, run.signal, (data) => this.current(run) && ui.broadcast({ type: "term_data", id, data }), timeoutMs).then(async (res) => {
            if (!this.current(run)) return ABORTED_RESULT;
            ui.broadcast({ type: "term_exit", id, code: res.code, timedOut: res.timedOut, killed: res.killed });
            ui.transcript("tool", `■ exit ${res.code ?? "?"}${res.timedOut ? " (timed out)" : ""}${res.killed ? " (killed)" : ""}`);
            ui.filesChanged();
            let changed = before ? diffSnapshots(before, (await this.snapshot()) ?? before) : [];
            // A git mv: what it moved is a step (the file arrives, as it was).
            const moved = isGitMove(command) ? await this.recordMoves(command, changed) : "";
            if (moved) changed = changed.filter((c) => c.change === "modified");
            // Tooling (an install, a build, codegen) changes files: each is a step the navigator sees.
            const recorded = await this.recordCommandChanges(command, changed);
            const status = res.timedOut ? `TIMED OUT after ${Math.round(timeoutMs / 1000)} s and was killed` : `exit code ${res.code}`;
            return `Command \`${command}\` finished: ${status}.${moved}${recorded}\nOutput (last ${res.output.length} chars):\n${res.output}`;
          });
        }, run);
        if (!launched) return "aborted";
        return launched.value;
      },
    );
  }

  /**
   * The files a command changed, as timeline steps ("Changed by `cmd`"; the
   * controller fills in the content it last knew as the before), a deleted one
   * as a note, a very large one (a lockfile) only named. The result's note, or
   * "" when nothing changed.
   */
  private async recordCommandChanges(command: string, changed: ReadonlyArray<{ path: string; change: string }>): Promise<string> {
    if (changed.length === 0) return "";
    const { ui } = this.deps;
    const short = command.length > 60 ? `${command.slice(0, 59)}…` : command;
    for (const c of changed) {
      if (c.change === "deleted") {
        ui.transcript("system", `The command deleted ${c.path}.`);
        continue;
      }
      const now = await this.deps.io.readFile(resolveInWorkspace(this.deps.workspace, c.path)).catch(() => null);
      if (now && now.content.length <= RECORD_LIMIT) ui.broadcast({ type: "file_changed", path: c.path, before: null, after: now.content, title: `Changed by \`${short}\`` });
    }
    ui.filesChanged();
    return `\nFiles it changed (shown to the navigator as steps): ${changed.map((c) => `${c.path} (${c.change})`).join(", ")}.`;
  }

  /** A git mv's moves as timeline steps ("Renamed `a` → `b`"); the result's note, or "" when nothing moved. */
  private async recordMoves(command: string, changed: ReadonlyArray<{ path: string; change: string }>): Promise<string> {
    const added = changed.filter((c) => c.change === "added").map((c) => c.path);
    const deleted = changed.filter((c) => c.change === "deleted").map((c) => c.path);
    if (added.length === 0) return "";
    const short = command.length > 60 ? `${command.slice(0, 59)}…` : command;
    const title = added.length === 1 && deleted.length === 1 ? `Renamed \`${deleted[0]}\` → \`${added[0]}\`` : `Moved by \`${short}\``;
    for (const rel of added) {
      const now = await this.deps.io.readFile(resolveInWorkspace(this.deps.workspace, rel)).catch(() => null);
      if (now) this.deps.ui.broadcast({ type: "file_changed", path: rel, before: null, after: now.content, title });
    }
    return added.length === 1 && deleted.length === 1 ? `\nMoved: ${deleted[0]} → ${added[0]}.` : `\nMoved: ${deleted.join(", ")} → ${added.join(", ")}.`;
  }

  /** The workspace's files and hashes, or null when unavailable. */
  private async snapshot(): Promise<Record<string, string> | null> {
    try {
      return (await this.deps.io.snapshot?.()) ?? null;
    } catch {
      return null;
    }
  }

  // ---- design boards (ADR 062) ----

  /**
   * Where type_code / replace_code / show_file read and write: a workspace
   * file, or a Notes board for `board:<name>` (type_code creates a missing
   * one). Every write is bound to the board the edit started on (its id). An
   * ERROR string when it can't be used.
   */
  private async textTarget(p: string, createNotes: boolean): Promise<TextTarget | string> {
    if (isBoardPath(p)) {
      const name = bareName(p);
      const problem = boardNameProblem(name);
      if (problem) return `ERROR: ${problem}`;
      const boards = this.deps.boards;
      if (!boards) return "ERROR: boards aren't available in this session.";
      const board = await boards.read(name);
      if (board?.type === "sketch") return `ERROR: board:${board.name} is a Sketch board: draw on it with draw_on_board and change it with update_board_elements (type_code and replace_code are for Notes boards).`;
      if (!board && !createNotes) return `ERROR: there's no board named "${name}" (list_boards lists them; type_code creates a Notes board).`;
      const rel = `board:${board?.name ?? name}`;
      this.boardTypes.set(rel, "notes");
      // The board this edit started on: a write never lands on one that replaced it.
      let id = board?.id;
      if (id) this.boardIds.set(rel, id);
      return {
        rel,
        board: true,
        read: async () => {
          const now = await boards.read(name);
          if (now) {
            id ??= now.id;
            if (now.type !== "notes" || now.id !== id) return null;
            this.boardIds.set(rel, id);
            return { content: now.content, hash: now.hash };
          }
          if (!createNotes || id) return null;
          id = (await boards.create(name, "notes")).id;
          this.boardIds.set(rel, id);
          return null;
        },
        write: async (run, content, before) => {
          if (run.cancelReason !== undefined) return { outcome: "cancelled" };
          const out = await boards.write(name, content, before?.content ?? "", { type: "notes", ...(id ? { id } : {}) });
          if (out.ok) return { outcome: "committed", content: out.content };
          return out.reason === "conflict" ? { outcome: "conflict" } : { outcome: "refused", message: out.message };
        },
      };
    }
    let abs: string;
    try {
      abs = resolveInWorkspace(this.deps.workspace, p);
    } catch (e) {
      return `ERROR: ${(e as Error).message}`;
    }
    return {
      rel: normalizeRel(p),
      board: false,
      read: () => this.deps.io.readFile(abs),
      write: async (run, content, before) => ({ outcome: await this.deps.io.commit(abs, content, before?.hash ?? null, run.opId) }),
    };
  }

  /** A Sketch board by name (`board:` optional); a missing one is made when `create`. An ERROR string otherwise. */
  private async sketchBoard(board: string, create: boolean): Promise<{ name: string; rel: string } | string> {
    const name = bareName(board);
    const problem = boardNameProblem(name);
    if (problem) return `ERROR: ${problem}`;
    const boards = this.deps.boards;
    if (!boards) return "ERROR: boards aren't available in this session.";
    const b = await boards.read(name);
    if (b?.type === "notes") return `ERROR: board:${b.name} is a Notes board: write on it with type_code or replace_code (the drawing tools are for Sketch boards).`;
    if (!b && !create) return `ERROR: there's no board named "${name}" (list_boards lists them).`;
    const rel = `board:${b?.name ?? name}`;
    this.boardTypes.set(rel, "sketch");
    if (b) this.boardIds.set(rel, b.id);
    return { name: b?.name ?? name, rel };
  }

  /** A Sketch board (the one with `id`) as a write target: a save merges per element with changes made meanwhile. */
  private sceneTarget(name: string, rel: string, id: string): TextTarget {
    const boards = this.deps.boards!;
    return {
      rel,
      board: true,
      read: async () => {
        const b = await boards.read(name);
        return b && b.id === id ? { content: b.content, hash: b.hash } : null;
      },
      write: async (run, content, before) => {
        if (run.cancelReason !== undefined) return { outcome: "cancelled" };
        const out = await boards.write(name, content, before?.content ?? "", { id, type: "sketch" });
        if (out.ok) return { outcome: "committed", content: out.content };
        return out.reason === "conflict" ? { outcome: "conflict" } : { outcome: "refused", message: out.message };
      },
    };
  }

  /** The tile's renderer, within `timeoutMs`. */
  private async render(req: RenderRequest, timeoutMs: number): Promise<RenderReply> {
    const render = this.deps.render;
    if (!render) return { ok: false, error: "the board canvas isn't available to render it" };
    const timer = new AbortController();
    const late = this.deps.clock.sleep(timeoutMs, timer.signal).then((): RenderReply => ({ ok: false, error: "rendering took too long" }));
    try {
      return await Promise.race([render(req, timeoutMs).catch((e: unknown): RenderReply => ({ ok: false, error: e instanceof Error ? e.message : String(e) })), late]);
    } finally {
      timer.abort();
    }
  }

  /**
   * Plays drawing steps on a Sketch board, at live: each step's elements pop
   * in (a scene frame), a pause between them (shrunk by the player's speed),
   * its label typed at the typing speed. Stops where an interruption lands; a
   * label being typed is finished first. How many steps were drawn.
   */
  private async animateScene(run: ToolRun, rel: string, live: LiveEdit, steps: readonly DrawStep[], files?: Record<string, unknown>): Promise<number> {
    const { ui, clock, gate } = this.deps;
    let done = 0;
    for (const [i, step] of steps.entries()) {
      if (run.signal.aborted) break;
      const s = this.deps.settings();
      const pop = s.speed <= 0 ? 0 : Math.round(POP_MS / Math.max(0.1, s.playSpeed ?? 1));
      // Each element pops in a beat after the one before (the first, after the card): a rewind to the step's start shows the board before it.
      if (pop > 0) {
        await gatedSleep(clock, gate, pop, run.signal);
        if (run.signal.aborted) break;
      }
      const shown = await this.atLive("step", run.signal, () => {
        const scene = parseScene(live.current);
        const next = serializeScene({ ...scene, elements: applyStep(scene.elements, step), files: i === 0 && files ? { ...scene.files, ...files } : scene.files });
        live.setBase(next);
        ui.broadcast({ type: "editor_scene", path: rel, content: next, focus: step.focus });
      });
      if (!shown) break;
      done++;
      const label = step.label;
      if (!label) continue;
      let text = "";
      const typed = await typeOut(label.text, {
        speed: () => this.deps.settings().speed,
        clock,
        gate,
        signal: run.signal,
        rng: this.deps.rng,
        onChunk: (chunk) => {
          text += chunk;
          live.setBase(setLabelInScene(live.current, label.id, text));
          ui.broadcast({ type: "editor_label", path: rel, id: label.id, text });
        },
      });
      if (typed < label.text.length) {
        // Never a half-typed label: it's finished at once (at live), then the drawing stops.
        await this.atLive("step", undefined, () => {
          live.setBase(setLabelInScene(live.current, label.id, label.text));
          ui.broadcast({ type: "editor_label", path: rel, id: label.id, text: label.text });
        });
        break;
      }
    }
    return done;
  }

  /**
   * Draws on a Sketch board like an edit types: its chapter card, the
   * narration, then each element popping in (labels typed), the view
   * following; saved at the end. An interruption keeps what was drawn; a Stop
   * rolls it back.
   */
  private async sceneEdit(
    run: ToolRun,
    e: { name: string; id: string; rel: string; before: string; created: boolean; mode: EditMode; title: string; explanation: string; note: string; plan: { added: number; removed: number; modified: number }; steps: readonly DrawStep[]; files?: Record<string, unknown> },
    describe: (drawn: string, interrupted: boolean) => { result: string; progress: string },
    progress: (text: string) => void,
  ): Promise<string> {
    const { ui } = this.deps;
    const live = new LiveEdit(e.rel, e.before);
    const opened = await this.openEdit(run, { file: e.rel, title: e.title, mode: e.mode, startLine: 1, endLine: 1, explanation: e.explanation, plan: e.plan }, () => {
      ui.transcript("tool", e.note);
      if (e.explanation.trim()) ui.transcript("agent", e.explanation.trim());
      ui.broadcast({ type: "editor_open", path: e.rel, content: e.before, original: e.created ? null : e.before });
      this.setWork(e.rel);
      ui.setStatus("typing");
    });
    if (!opened) return "not started";
    const done = await this.animateScene(run, e.rel, live, e.steps, e.files);
    if (!run.signal.aborted) {
      ui.setStatus("speaking");
      await opened.speaking;
    }
    ui.broadcast({ type: "edit_phase", phase: "end" });
    const interrupted = run.signal.aborted || done < e.steps.length;
    if (interrupted && (run.cancelReason !== undefined || done === 0)) {
      ui.broadcast({ type: "editor_rollback", path: e.rel, content: live.rollback() });
      this.setWork(null);
      return "rolled back";
    }
    const outcome = await this.commit(run, this.sceneTarget(e.name, e.rel, e.id), live, { content: e.before, hash: "" }, () => this.setWork(null));
    if (outcome === "refused") {
      if (interrupted) progress(`The change to ${e.rel} was NOT saved: ${run.refused}`);
      return interrupted ? "not saved" : `ERROR: ${run.refused}`;
    }
    if (outcome !== "committed") return outcome === "conflict" ? `ERROR: ${e.rel} changed meanwhile in a way that can't be merged; read it again (read_board) and redo the change.` : "not saved";
    const out = describe(live.current, interrupted);
    progress(out.progress);
    run.committed = out.progress;
    return out.result;
  }

  private async drawOnBoardImpl(args: DrawOnBoardArgs): Promise<string> {
    const target = await this.sketchBoard(args.board, true);
    if (typeof target === "string") return target;
    const { name, rel } = target;
    const boards = this.deps.boards!;
    let progress: string | undefined;
    return this.paced(
      (u) => (progress ? interruptedPartialEdit(u, progress) : interruptedEdit(u, rel)),
      async (run) => {
        let board = await boards.read(name);
        const created = !board;
        if (!board) {
          await boards.create(name, "sketch");
          board = await boards.read(name);
        }
        if (!board) return `ERROR: board:${name} could not be created.`;
        this.boardIds.set(rel, board.id);
        const before = board.content;
        const scene = parseScene(before);
        let plan: DrawPlan | string;
        /** Image files the drawing brings (a Mermaid class diagram's, for one). */
        let files: Record<string, unknown> | undefined;
        if (typeof args.mermaid === "string" && args.mermaid.trim()) {
          const out = await this.render({ kind: "mermaid", source: args.mermaid }, MERMAID_TIMEOUT_MS);
          if (!out.ok) return `ERROR: couldn't convert the Mermaid diagram: ${out.error}`;
          let elements: unknown;
          try {
            const data = JSON.parse(out.data) as { elements?: unknown; files?: unknown };
            elements = data.elements;
            if (data.files && typeof data.files === "object") files = data.files as Record<string, unknown>;
          } catch {
            return "ERROR: couldn't convert the Mermaid diagram: the canvas's answer wasn't readable.";
          }
          plan = planElements(scene, Array.isArray(elements) ? elements : []);
        } else plan = planDraw(scene, { elements: args.elements, components: args.components });
        if (typeof plan === "string") return plan;
        if (run.signal.aborted) return "not started";
        const items = plan.created;
        const list = (xs: typeof items) => xs.map((c) => `${c.id} (${c.type}${c.label ? ` "${c.label}"` : ""})`).join(", ");
        const explanation = String(args.explanation ?? "");
        return this.sceneEdit(
          run,
          { name, id: board.id, rel, before, created, mode: "draw", title: boardTitle(args.title, explanation, "Draw on", rel), explanation, note: `✎ drawing on ${rel}`, plan: { added: items.length, removed: 0, modified: 0 }, steps: plan.steps, ...(files ? { files } : {}) },
          (drawn, interrupted) => {
            const there = new Set(parseScene(drawn).elements.map((x) => x.id));
            const yes = items.filter((c) => there.has(c.id));
            const no = items.filter((c) => !there.has(c.id));
            const n = items.length;
            return interrupted
              ? { result: "partly drawn", progress: `The drawing on ${rel} was PARTLY done and saved: ${yes.length} of ${n} elements were drawn (${list(yes) || "none"}). NOT drawn yet: ${list(no)}. To finish, call draw_on_board again with just the rest.` }
              : { result: `drew ${n} element${n === 1 ? "" : "s"} on ${rel}: ${list(items)}`, progress: `The drawing on ${rel} was fully done and saved.` };
          },
          (text) => (progress = text),
        );
      },
    );
  }

  /** update_board_elements / delete_board_elements: by id, paced like a drawing (an unknown id changes nothing). */
  private async changeBoardImpl(args: UpdateBoardArgs | DeleteBoardElementsArgs, op: "change" | "erase"): Promise<string> {
    const target = await this.sketchBoard(args.board, false);
    if (typeof target === "string") return target;
    const { name, rel } = target;
    const boards = this.deps.boards!;
    let progress: string | undefined;
    return this.paced(
      (u) => (progress ? interruptedPartialEdit(u, progress) : interruptedEdit(u, rel)),
      async (run) => {
        const board = await boards.read(name);
        if (!board) return `ERROR: there's no board named "${name}".`;
        const before = board.content;
        const scene = parseScene(before);
        const plan = op === "change" ? planUpdate(scene, (args as UpdateBoardArgs).changes) : planErase(scene, (args as DeleteBoardElementsArgs).ids);
        if (typeof plan === "string") return plan;
        if (run.signal.aborted) return "not started";
        const items = plan.created;
        const n = items.length;
        const what = (c: (typeof items)[number]) => (op === "change" ? `${c.id} (${c.label})` : `${c.id} (${c.type}${c.label ? ` "${c.label}"` : ""})`);
        const explanation = String(args.explanation ?? "");
        return this.sceneEdit(
          run,
          { name, id: board.id, rel, before, created: false, mode: op, title: boardTitle(args.title, explanation, op === "change" ? "Change" : "Erase from", rel), explanation, note: `✎ ${op === "change" ? "changing" : "erasing"} on ${rel}`, plan: { added: 0, removed: op === "erase" ? n : 0, modified: op === "change" ? n : 0 }, steps: plan.steps },
          (_drawn, interrupted) =>
            interrupted
              ? { result: "partly done", progress: `The ${op === "change" ? "changes" : "erasing"} on ${rel} were PARTLY done and saved. Read the board again (read_board) to see what's there, then finish what's left.` }
              : { result: op === "change" ? `changed ${n} element${n === 1 ? "" : "s"} on ${rel}: ${items.map(what).join(", ")}` : `erased ${n} element${n === 1 ? "" : "s"} from ${rel}: ${items.map(what).join(", ")}`, progress: `The ${op === "change" ? "changes" : "erasing"} on ${rel} were fully done and saved.` },
          (text) => (progress = text),
        );
      },
    );
  }

  /** An export's file: where it goes, its bytes (text, or base64 for a PNG), and its text (none for a PNG). */
  private async exportData(board: { name: string; type: BoardType; content: string }, format: ExportFormat, folder?: string): Promise<{ rel: string; text: string | null; base64: string | null; title: string } | string> {
    if (!exportFormats(board.type).includes(format as never)) return board.type === "notes" ? "ERROR: a Notes board exports as md." : "ERROR: a Sketch board exports as excalidraw, svg or png.";
    const rel = exportPath(board.name, format, folder ?? "design");
    if (!rel) return "ERROR: that folder isn't allowed (a workspace folder, not .git, nothing outside).";
    const title = `Exported board:${board.name} → ${rel}`;
    if (format === "md") return { rel, text: board.content, base64: null, title };
    const scene = parseScene(board.content);
    if (format === "excalidraw") {
      const json = JSON.stringify({ type: "excalidraw", version: 2, source: "workstreams", elements: scene.elements.filter((e) => !e.isDeleted), appState: { viewBackgroundColor: "#ffffff", gridSize: null }, files: scene.files }, null, 2);
      return { rel, text: `${json}\n`, base64: null, title };
    }
    const out = await this.render({ kind: format, scene: board.content }, EXPORT_TIMEOUT_MS);
    if (!out.ok) return `ERROR: couldn't render the ${format.toUpperCase()}: ${out.error}`;
    if (!out.data) return `ERROR: no ${format.toUpperCase()} to write.`;
    if (format === "svg") return /^\s*<svg[\s>]/.test(out.data) ? { rel, text: out.data, base64: null, title } : "ERROR: that isn't an SVG.";
    if (!pngHead(out.data)) return "ERROR: that isn't a PNG.";
    return { rel, text: null, base64: out.data, title };
  }

  /** Writes an export into the workspace (replacing an earlier one), shown as a step; the result. */
  private async writeExport(e: { rel: string; text: string | null; base64: string | null; title: string }): Promise<string> {
    const { ui, io } = this.deps;
    let abs: string;
    try {
      abs = resolveInWorkspace(this.deps.workspace, e.rel);
    } catch (err) {
      return `ERROR: ${(err as Error).message}`;
    }
    let before: string | null = null;
    try {
      if (e.base64 !== null) {
        if (!io.writeBinary) return "ERROR: writing pictures is not available here.";
        await io.writeBinary(abs, e.base64);
      } else {
        // Replacing an earlier export: conditional on what is there now.
        const now = await io.readFile(abs).catch(() => null);
        before = now?.content ?? null;
        const outcome = await io.commit(abs, e.text ?? "", now?.hash ?? null, `export${++this.opSeq}`);
        if (outcome !== "committed") return `ERROR: ${e.rel} changed while it was exported; try again.`;
      }
    } catch (err) {
      return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
    }
    ui.broadcast({ type: "file_changed", path: e.rel, before, after: e.text ?? "", title: e.title });
    ui.transcript("tool", e.title);
    ui.filesChanged();
    return `exported ${e.title.replace(/^Exported /, "").replace(" → ", " to ")}`;
  }

  /** export_board: the agent writes a board into the workspace (only when the navigator asks), spoken first; a step. */
  private async exportBoardImpl(args: ExportBoardArgs): Promise<string> {
    this.afterEdit = false;
    const boards = this.deps.boards;
    if (!boards) return "ERROR: boards aren't available in this session.";
    const board = await boards.read(args.board);
    if (!board) return `ERROR: there's no board named "${bareName(args.board)}" (list_boards lists them).`;
    const prepared = await this.exportData(board, args.format, args.folder);
    if (typeof prepared === "string") return prepared;
    return this.paced(
      (u) => `INTERRUPTED by the navigator. Their words: "${u}". The board was NOT exported. Answer them with say (briefly), then continue — export it again if still appropriate.`,
      async (run) => {
        const { ui } = this.deps;
        const explanation = String(args.explanation ?? "").trim();
        if (explanation) {
          ui.transcript("agent", explanation);
          ui.setStatus("speaking");
          await this.speak(explanation, run.signal);
          if (run.signal.aborted) return "aborted";
        }
        const done = await this.atLive("write", run.stopAc.signal, () => this.writeExport(prepared), run);
        return done ? await done.value : "aborted";
      },
    );
  }

  /** A board tool's own step on the timeline (read_board, show_board): what it was asked, then its result. */
  private toolStep(tool: string, label: string, args: unknown, result: string): void {
    const id = `${tool}-${++this.stepSeq}`;
    this.deps.ui.broadcast({ type: "tool_step", id, phase: "start", tool, label, args: JSON.stringify(args) });
    this.deps.ui.broadcast({ type: "tool_step", id, phase: "end", result });
  }

  /**
   * show_board: the Sketch board opened, the view gliding to elements (or a
   * region) and outlining them while the explanation is spoken; a step,
   * never a chapter or a change.
   */
  private async showBoardImpl(args: ShowBoardArgs): Promise<string> {
    this.afterEdit = false;
    const target = await this.sketchBoard(args.board, false);
    if (typeof target === "string") return target;
    const { name, rel } = target;
    const board = await this.deps.boards!.read(name);
    if (!board) return `ERROR: there's no board named "${name}".`;
    const ids = Array.isArray(args.ids) ? args.ids.map(String).filter(Boolean) : [];
    const r = args.region;
    const region = r && [r.x, r.y, r.width, r.height].every((v) => typeof v === "number" && Number.isFinite(v)) ? { x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height) } : undefined;
    if (!ids.length && !region) return "ERROR: give ids or a region to show.";
    const there = new Set(parseScene(board.content).elements.filter((e) => !e.isDeleted).map((e) => e.id));
    const missing = ids.find((id) => !there.has(id));
    if (missing !== undefined) return `ERROR: no element with id "${missing}" on the board (read_board lists the ids).`;
    const what = ids.length ? `${ids.length} element${ids.length === 1 ? "" : "s"}` : "a region";
    const result = ids.length ? `showing ${what} on ${rel}` : `showing a region of ${rel}`;
    const explanation = String(args.explanation ?? "").trim();
    return this.paced(interruptedSay, async (run) => {
      const { ui } = this.deps;
      const shown = await this.atLive("step", run.signal, () => {
        this.toolStep("show_board", `Showed \`${rel}\` · ${what}`, { board: name, ...(ids.length ? { ids } : {}), ...(region ? { region } : {}) }, result);
        ui.broadcast({ type: "editor_open", path: rel, content: board.content });
        ui.broadcast({ type: "board_show", path: rel, ...(ids.length ? { ids } : {}), ...(region ? { region } : {}) });
      });
      if (!shown) return "aborted";
      if (explanation) {
        ui.transcript("agent", explanation);
        ui.setStatus("speaking");
        await this.speak(explanation, run.signal);
      }
      return result;
    });
  }

  /** create_board: a new Notes or Sketch board, opened (Follow file shows it); the explanation is spoken first. */
  private async createBoardImpl(args: { name: string; type: BoardType; explanation?: string }): Promise<string> {
    this.afterEdit = false;
    const name = bareName(args.name);
    const problem = boardNameProblem(name);
    if (problem) return `ERROR: ${problem}`;
    if (args.type !== "notes" && args.type !== "sketch") return "ERROR: type is notes or sketch.";
    const boards = this.deps.boards;
    if (!boards) return "ERROR: boards aren't available in this session.";
    if (await boards.read(name)) return `ERROR: A board named "${name}" already exists (use it: board:${name}).`;
    return this.paced(interruptedSay, async (run) => {
      const { ui } = this.deps;
      const explanation = String(args.explanation ?? "").trim();
      if (explanation) {
        ui.transcript("agent", explanation);
        ui.setStatus("speaking");
        await this.speak(explanation, run.signal);
        if (run.signal.aborted) return "not created";
      }
      const made = await this.atLive("write", run.stopAc.signal, () => boards.create(name, args.type).catch((e: unknown) => (e instanceof Error ? e.message : String(e))), run);
      if (!made) return "not created";
      const meta = await made.value;
      if (typeof meta === "string") return `ERROR: ${meta}`;
      const rel = `board:${meta.name}`;
      this.boardTypes.set(rel, meta.type);
      this.boardIds.set(rel, meta.id);
      const content = (await boards.read(meta.name))?.content ?? "";
      const kind = meta.type === "notes" ? "Notes" : "Sketch";
      await this.atLive("step", undefined, () => {
        ui.broadcast({ type: "editor_open", path: rel, content, original: null });
        ui.transcript("tool", `Created the ${kind} board ${rel}`);
      });
      return `created the ${kind} board ${rel} (${meta.type === "notes" ? "write on it with type_code" : "draw on it with draw_on_board"}).`;
    });
  }

  /** list_boards: every board of the workspace, with its type and last change. */
  private async listBoardsImpl(): Promise<string> {
    const boards = this.deps.boards;
    if (!boards) return "ERROR: boards aren't available in this session.";
    const list = await boards.list();
    if (!list.length) return "No boards yet (create_board makes one).";
    const now = Date.now();
    return `${list.length} board${list.length === 1 ? "" : "s"}:\n${list.map((b) => `- ${b.name} (${b.type}, changed ${ago(b.updatedAt, now)}, ${new Date(b.updatedAt).toISOString()})`).join("\n")}`;
  }

  /**
   * read_board: a Notes board's Markdown, or a Sketch board as text (and,
   * for `image`, a PNG the tile renders; none: a note says why). A step on
   * the timeline; the board comes forward.
   */
  private async readBoardImpl(args: { board: string }, image: { image?: { data: string; mimeType: "image/png" } } | null): Promise<string> {
    const name = bareName(args.board);
    const problem = boardNameProblem(name);
    if (problem) return `ERROR: ${problem}`;
    const boards = this.deps.boards;
    if (!boards) return "ERROR: boards aren't available in this session.";
    const board = await boards.read(name);
    if (!board) return `ERROR: there's no board named "${name}" (list_boards lists them).`;
    const rel = `board:${board.name}`;
    this.boardTypes.set(rel, board.type);
    this.boardIds.set(rel, board.id);
    const { ui } = this.deps;
    const shown = await this.atLive("step", undefined, () => {
      this.toolStep("read_board", `Read \`${rel}\``, { board: board.name }, board.type === "notes" ? `${board.content.length} characters of Markdown` : `${parseScene(board.content).elements.filter((e) => !e.isDeleted).length} elements`);
      ui.broadcast({ type: "editor_open", path: rel, content: board.content });
    });
    if (!shown) return ABORTED_RESULT;
    if (board.type === "notes") return board.content;
    let text = describeScene(board.name, parseScene(board.content));
    if (image) {
      const cached = this.snapshots.get(board.content);
      const out: RenderReply = cached ? { ok: true, data: cached } : await this.render({ kind: "png", scene: board.content }, SNAPSHOT_TIMEOUT_MS);
      if (out.ok && out.data) {
        if (this.snapshots.size > 20) this.snapshots.clear();
        this.snapshots.set(board.content, out.data);
        image.image = { data: out.data, mimeType: "image/png" };
        text += "\nA snapshot of the board is attached (PNG).";
      } else text += `\n(Snapshot unavailable: ${(out.ok ? "empty image" : out.error).replace(/[.]+$/, "")}.)`;
    }
    return text;
  }

  private async askNavigatorImpl(args: { question: string }): Promise<string> {
    const question = String(args.question ?? "").trim();
    if (!question) return "ERROR: question is empty.";
    this.afterEdit = false;
    const words = await this.waitImpl(question, question);
    return words === null ? ABORTED_RESULT : answered(words);
  }

  /** Says `text`, then shows `question` and waits for the navigator's words; null on a Stop. */
  private async waitImpl(text: string, question: string): Promise<string | null> {
    this.afterEdit = false;
    const run = this.newRun();
    const queued = this.deps.router.beginTool(run);
    if (queued !== undefined) return queued;
    this.active = run;
    try {
      if (text) {
        this.deps.ui.transcript("agent", text);
        this.deps.ui.setStatus("speaking");
        await this.speak(text, run.signal);
      }
    } finally {
      this.deps.router.endTool(run);
      this.active = undefined;
    }
    if (run.cancelReason) return null;
    // Barging in while the question is being asked counts as the answer.
    if (run.utterance !== undefined) return run.utterance;
    // The question shows (sticky) at live.
    await this.atLive("step", undefined, () => {
      this.deps.ui.setStatus("waiting");
      this.deps.ui.broadcast({ type: "waiting_for_navigator", question });
    });
    const answer = await this.deps.router.waitForAnswer();
    this.deps.ui.setStatus("thinking");
    return answer || null;
  }

  /**
   * The PR's own changes, one file after another under one explanation (ADR
   * 069). An interruption while one is typed leaves it as far as it got, for
   * the next call to go on from; a Stop takes back what this call typed.
   */
  private async playChangesImpl(steps: readonly PlayedChange[], explanation: string, done: () => string): Promise<string> {
    let shown = 0;
    const left = () =>
      shown === steps.length
        ? "Everything in that step is on screen."
        : `That step is NOT finished: the user hasn't seen all of it. When you go on, first call show_changes again with ids ${JSON.stringify(steps.slice(shown).flatMap((s) => s.ids))}; the app types the rest from where it stopped. Its explanation is one short sentence that picks up from there, not what you already said.`;
    return this.paced(
      (u) => `INTERRUPTED by the navigator. Their words: "${u}". ${left()} Answer them with say, then go on with the tour.`,
      async (run) => {
        for (const [i, step] of steps.entries()) {
          if (run.signal.aborted) return "aborted";
          if (await this.playChange(run, step, i === 0 ? explanation : "", i > 0)) {
            shown++;
            step.onShown();
          }
        }
        return done();
      },
    );
  }

  private async playChange(run: ToolRun, c: PlayedChange, explanation: string, quick: boolean): Promise<boolean> {
    const { ui } = this.deps;
    const steps = c.removed ? [] : editSteps(c.from, c.to);
    const span = stepSpan(steps) ?? { lo: 0, hi: c.removed ? c.from.length : 0 };
    const live = new LiveEdit(c.path, c.from);
    const opened = await this.openEdit(
      run,
      {
        file: c.path,
        title: chapterTitle(c.title, explanation, c.path),
        mode: c.removed ? "delete" : c.original === null && c.from === "" ? "new" : "overwrite",
        ...linesOf(c.from, span.lo, span.hi),
        explanation,
        plan: diffStat(c.from, c.to),
      },
      () => {
        if (explanation) ui.transcript("agent", explanation);
        ui.broadcast({ type: "editor_open", path: c.path, content: c.from, original: c.original });
        if (steps.length > 0) ui.broadcast({ type: "editor_highlight", path: c.path, from: span.lo, to: span.hi });
      },
      0,
      quick ? NEXT_FILE_PAUSE_MS : Infinity,
    );
    if (!opened) return false;
    const typing = c.typed && steps.length > 0;
    if (typing) await this.animate(run, c.path, live, steps);
    const complete = typing ? live.current === c.to : !run.signal.aborted;
    // Interrupted partway: it stays as far as it was typed.
    if (!complete && run.utterance !== undefined && !run.cancelReason && live.current !== c.from) {
      const content = live.current;
      ui.broadcast({ type: "editor_saved", path: c.path, content });
      this.setWork(null, c.path, true);
      c.onPartial(content);
      return false;
    }
    // Not begun, or stopped: as it was.
    if (!complete || run.cancelReason) {
      ui.broadcast({ type: "editor_rollback", path: c.path, content: c.from });
      return false;
    }
    await this.atLive("step", run.stopAc.signal, () => {
      if (c.removed) ui.broadcast({ type: "file_deleted", path: c.path, before: c.from, title: c.title, staged: true });
      else ui.broadcast({ type: "editor_saved", path: c.path, content: c.to });
      if (this.unfinished.has(c.path)) this.setWork(null, c.path, false);
    });
    if (!run.signal.aborted) {
      ui.setStatus("speaking");
      await opened.speaking;
    }
    return run.cancelReason === undefined;
  }

  private async showSpotImpl(args: SpotArgs): Promise<string> {
    this.afterEdit = false;
    return this.paced(
      (u) => `INTERRUPTED by the navigator. Their words: "${u}".`,
      async (run) => {
        const { ui } = this.deps;
        const previous = this.lastEditFile;
        const shown = await this.atLive("step", run.signal, () => {
          this.lastEditFile = args.path;
          const { path: file, startLine, endLine, title, explanation } = args;
          ui.broadcast({ type: "edit_chapter", file, title: chapterTitle(title, explanation, file), mode: "show", startLine, endLine, explanation, switched: previous !== null && previous !== file, previous });
          ui.broadcast({ type: "editor_open", path: file, content: args.content, ...(args.original !== undefined ? { original: args.original } : {}) });
          ui.broadcast({ type: "edit_phase", phase: "end" });
          ui.broadcast({ type: "editor_focus", path: file, startLine, endLine });
        });
        if (!shown) return "aborted";
        ui.transcript("agent", args.explanation);
        ui.setStatus("speaking");
        await this.speak(args.explanation, run.signal);
        return "shown";
      },
    );
  }

  private async paced(onInterrupt: (utterance: string) => string, body: (run: ToolRun) => Promise<string>): Promise<string> {
    const run = this.newRun();
    const queued = this.deps.router.beginTool(run);
    if (queued !== undefined) {
      this.breakEpoch("interrupt", queued);
      this.deps.ui.transcript("interrupt", `Navigator cut in before the next step: “${queued}”`);
      return onInterrupt(queued);
    }
    this.active = run;
    try {
      const result = await body(run);
      if (run.cancelReason) return run.committed ? `${ABORTED_RESULT} Before the Stop landed: ${run.committed}` : ABORTED_RESULT;
      if (run.utterance !== undefined) {
        this.breakEpoch("interrupt", run.utterance);
        this.deps.ui.broadcast({ type: "speech_stop" });
        this.deps.ui.transcript("interrupt", `Interrupted by navigator: “${run.utterance}”`);
        return onInterrupt(run.utterance);
      }
      return result;
    } catch (e) {
      if (e instanceof PathError) return `ERROR: ${e.message}`;
      return `ERROR: ${(e as Error).message ?? String(e)}`;
    } finally {
      this.deps.router.endTool(run);
      if (this.active === run) this.active = undefined;
      if (this.current(run)) this.deps.ui.setStatus("thinking");
    }
  }
}

/** Base64 that starts with PNG's magic bytes. */
function pngHead(base64: string): boolean {
  try {
    return atob(base64.slice(0, 8)).startsWith("\x89PNG");
  } catch {
    return false;
  }
}

/** A board name from `board:<name>` or a bare name. */
function bareName(board: string): string {
  return (boardNameOf(String(board ?? "")) ?? String(board ?? "")).trim();
}

/** The target a board tool shows in the Tools pane. */
function boardTarget(board: string): string {
  return `board:${bareName(board)}`;
}

/** A board step's chapter title: the agent's, else the explanation's first sentence, else "<verb> board:<name>". */
function boardTitle(title: string | undefined, explanation: string, verb: string, rel: string): string {
  return (title ?? "").trim() || splitSentences(explanation)[0] ? chapterTitle(title, explanation, rel) : `${verb} ${rel}`;
}

function answered(text: string): string {
  return `The navigator answered: "${text}"`;
}

/** What changed between two snapshots, sorted by path. */
/** A changed file larger than this (a lockfile) is named, not recorded as a step. */
const RECORD_LIMIT = 256_000;
/** At most this many files of a deleted folder are shown as steps. */
const DELETE_LIST_MAX = 200;
/** A delete's card shows at least this long (÷ the player's speed), so a rewind to it still shows the file. */
const MIN_DELETE_BEAT_MS = 300;

export function diffSnapshots(before: Record<string, string>, after: Record<string, string>): Array<{ path: string; change: "added" | "modified" | "deleted" }> {
  const out: Array<{ path: string; change: "added" | "modified" | "deleted" }> = [];
  for (const [path, hash] of Object.entries(after)) {
    if (!(path in before)) out.push({ path, change: "added" });
    else if (before[path] !== hash) out.push({ path, change: "modified" });
  }
  for (const path of Object.keys(before)) if (!(path in after)) out.push({ path, change: "deleted" });
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
