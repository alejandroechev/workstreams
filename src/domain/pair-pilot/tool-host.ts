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

/** What the tool host shows: editor, files mid-work, terminal and results. */
export type PairUiEvent =
  /** `original`: the file before the edit when it is not `content` (null: it did not exist). */
  | { type: "editor_open"; path: string; content: string; original?: string | null }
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
}

export interface ShowFileArgs {
  path: string;
  /** 1-based; unset: show the file without an outline. */
  startLine?: number;
  endLine?: number;
  explanation?: string;
}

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

  constructor(private readonly deps: ToolHostDeps) {}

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
  ): Promise<{ speaking: Promise<void> } | null> {
    const { ui } = this.deps;
    const s = this.deps.settings();
    const fullPause = Math.max(0, s.pauseMs ?? legacyHoldMs);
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
    let abs: string;
    try {
      abs = resolveInWorkspace(this.deps.workspace, args.path);
    } catch (e) {
      return `ERROR: ${(e as Error).message}`;
    }
    const rel = normalizeRel(args.path);
    const mode = args.mode === "append" ? "append" : "overwrite";
    const code = String(args.code ?? "");
    const explanation = String(args.explanation ?? "");
    let progress: string | undefined;
    return this.paced(
      (u) => (progress ? interruptedPartialEdit(u, progress) : interruptedEdit(u, rel)),
      async (run) => {
        // Unreadable or non-text files throw: an ERROR, never "missing".
        const before = await this.deps.io.readFile(abs);
        const original = before?.content ?? "";
        // Overwriting an existing file animates only what differs (ADR 054).
        const diffMode = mode === "overwrite" && before !== null && original.length > 0;
        if (diffMode) return this.diffEdit(run, abs, rel, before, 0, original, code, { explanation, title: args.title, mode: "overwrite", verb: "typing" }, (p) => (progress = p), () => `typed ${code.length} chars into ${rel}`);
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
        const outcome = await this.commit(run, abs, rel, live, before, () => this.setWork(null, rel, typed < code.length));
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
    let abs: string;
    try {
      abs = resolveInWorkspace(this.deps.workspace, args.path);
    } catch (e) {
      return `ERROR: ${(e as Error).message}`;
    }
    const rel = normalizeRel(args.path);
    const find = String(args.find ?? "");
    const replace = String(args.replace ?? "");
    const explanation = String(args.explanation ?? "");
    let progress: string | undefined;
    // The run is registered before the first read, so a Stop or Enter during it is seen.
    return this.paced(
      (u) => (progress ? interruptedPartialEdit(u, progress) : interruptedEdit(u, rel)),
      async (run) => {
        const before = await this.deps.io.readFile(abs);
        if (run.signal.aborted) return "not started";
        if (before === null) return `ERROR: ${rel} does not exist. Use type_code to create it.`;
        const found = findExactlyOnce(before.content, find);
        if (!found.ok) return `ERROR: ${found.error}`;
        return this.diffEdit(run, abs, rel, before, found.index, find, replace, { explanation, title: args.title, mode: "replace", verb: "editing" }, (p) => (progress = p), () => `replaced ${find.length} chars with ${replace.length} chars in ${rel}`);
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
    abs: string,
    rel: string,
    before: PairFile,
    from: number,
    oldText: string,
    newText: string,
    meta: { explanation: string; title?: string; mode: "replace" | "overwrite"; verb: string },
    setProgress: (p: string) => void,
    done: () => string,
  ): Promise<string> {
    const { ui } = this.deps;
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
    const outcome = await this.commit(run, abs, rel, live, before, () => this.setWork(null, rel, !complete));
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
  private async commit(run: ToolRun, abs: string, rel: string, live: LiveEdit, before: PairFile | null, onCommitted: () => void): Promise<CommitOutcome> {
    const { ui } = this.deps;
    const rollback = (content: string) => {
      ui.broadcast({ type: "editor_rollback", path: rel, content });
      this.setWork(null);
    };
    // Disk changes only at live: the write starts in one step with the check and holds the gate
    // (a rewind waits) until it and its frames are done. An interruption waits for live; a Stop
    // never authorises the write.
    const writing = await this.atLive("write", run.stopAc.signal, () =>
      this.deps.io.commit(abs, live.current, before?.hash ?? null, run.opId).then(async (outcome) => {
        // A late completion of a stopped turn shows nothing in the new one.
        if (!this.current(run)) return outcome;
        if (outcome === "committed") {
          ui.broadcast({ type: "editor_saved", path: rel, content: live.current });
          onCommitted();
          ui.filesChanged();
        } else if (outcome === "cancelled") rollback(live.rollback());
        else rollback((await this.deps.io.readFile(abs).catch(() => null))?.content ?? "");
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
          ui.broadcast({ type: "editor_open", path: rel, content: file.content });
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

  private async askNavigatorImpl(args: { question: string }): Promise<string> {
    const question = String(args.question ?? "").trim();
    if (!question) return "ERROR: question is empty.";
    this.afterEdit = false;
    const run = this.newRun();
    const queued = this.deps.router.beginTool(run);
    if (queued !== undefined) return answered(queued);
    this.active = run;
    try {
      this.deps.ui.transcript("agent", question);
      this.deps.ui.setStatus("speaking");
      await this.speak(question, run.signal);
    } finally {
      this.deps.router.endTool(run);
      this.active = undefined;
    }
    if (run.cancelReason) return ABORTED_RESULT;
    // Barging in while the question is being asked counts as the answer.
    if (run.utterance !== undefined) return answered(run.utterance);
    // The question shows (sticky) at live.
    await this.atLive("step", undefined, () => {
      this.deps.ui.setStatus("waiting");
      this.deps.ui.broadcast({ type: "waiting_for_navigator", question });
    });
    const answer = await this.deps.router.waitForAnswer();
    this.deps.ui.setStatus("thinking");
    if (!answer) return ABORTED_RESULT;
    return answered(answer);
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
