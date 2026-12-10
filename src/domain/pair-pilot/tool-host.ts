/**
 * The Pair Pilot tool host (ADR 051), adapted from the PairPilot prototype:
 * the agent's five paced tools, run one at a time in request order, with
 * partial-edit saving on interruption and rollback on Stop. It lives in the
 * tile, so the native engine and the in-memory fake agent share it.
 */
import { backspaceOut, typeOut, type Clock, type PauseGate, type Rng } from "./pacing";
import { LiveEdit, findExactlyOnce, uniqueSpan } from "./edits";
import { PathError, normalizeRel, resolveInWorkspace } from "./paths";
import type { InterruptRouter, Interruptible } from "./router";
import type { PairCommandResult, PairSettings, PairStatus, TranscriptRole } from "./types";

/** What the tool host shows: editor, files mid-work, terminal and results. */
export type PairUiEvent =
  | { type: "editor_open"; path: string; content: string }
  | { type: "editor_insert"; path: string; at: number; text: string }
  | { type: "editor_delete"; path: string; from: number; to: number }
  | { type: "editor_highlight"; path: string; from: number; to: number }
  | { type: "editor_rollback"; path: string; content: string }
  | { type: "editor_saved"; path: string; content: string }
  | { type: "work_files"; editing: string | null; unfinished: string[] }
  | { type: "term_start"; id: string; command: string }
  | { type: "term_data"; id: string; data: string }
  | { type: "term_exit"; id: string; code: number | null; timedOut: boolean; killed: boolean }
  | { type: "tool_result"; tool: string; target?: string; result: string }
  | { type: "waiting_for_navigator"; question: string }
  | { type: "speech_stop" };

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
  readFile(abs: string): Promise<string | null>;
  writeFile(abs: string, content: string): Promise<void>;
  /** Runs `command` in the workspace; aborting `signal` kills it. */
  runCommand(command: string, signal: AbortSignal, onData: (data: string) => void, timeoutMs: number): Promise<PairCommandResult>;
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

export interface TypeCodeArgs {
  path: string;
  code: string;
  explanation: string;
  mode?: "overwrite" | "append";
}
export interface ReplaceCodeArgs {
  path: string;
  find: string;
  replace: string;
  explanation: string;
}
export interface RunCommandArgs {
  command: string;
  explanation: string;
}

/** One in-flight paced tool call. Interrupting or cancelling aborts its signal. */
class ToolRun implements Interruptible {
  readonly ac = new AbortController();
  utterance: string | undefined;
  cancelReason: string | undefined;
  /** What this run wrote to disk, so a late Stop can say so. */
  committed: string | undefined;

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
    this.ac.abort();
  }
}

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
  private epoch = 0;
  private lastBreak: { kind: "interrupt" | "abort"; words: string } | undefined;
  private editing: string | null = null;
  private readonly unfinished = new Set<string>();
  private termSeq = 0;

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

  /**
   * Models sometimes issue several tool calls in parallel. The navigator experiences the
   * driver sequentially (one voice, one caret), so calls run one at a time in request
   * order. Calls requested before an interruption/Stop are skipped: the plan is stale.
   */
  private async serialized(tool: string, run: () => Promise<string>, target?: string): Promise<string> {
    const epoch = this.epoch;
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    await prev;
    try {
      let result: string;
      if (this.epoch !== epoch && this.lastBreak) {
        result = this.lastBreak.kind === "abort" ? ABORTED_RESULT : skippedAfterInterruption(this.lastBreak.words);
      } else result = await run();
      this.deps.ui.broadcast({ type: "tool_result", tool, target, result });
      return result;
    } finally {
      release();
    }
  }

  private breakEpoch(kind: "interrupt" | "abort", words = ""): void {
    this.epoch++;
    this.lastBreak = { kind, words };
  }

  /** Stop button: cancel whatever tool is running. */
  cancelActive(reason = "stopped"): void {
    this.breakEpoch("abort");
    this.active?.cancel(reason);
  }

  private async sayImpl(args: { text: string }): Promise<string> {
    const text = String(args.text ?? "").trim();
    if (!text) return "ERROR: text is empty.";
    return this.paced(interruptedSay, async (run) => {
      this.deps.ui.transcript("agent", text);
      this.deps.ui.setStatus("speaking");
      await this.deps.speech.speak(text, run.signal);
      return "said";
    });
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
    let progress: string | undefined;
    return this.paced(
      (u) => (progress ? interruptedPartialEdit(u, progress) : interruptedEdit(u, rel)),
      async (run) => {
        const before = await this.deps.io.readFile(abs).catch(() => null);
        const original = before ?? "";
        const base = mode === "append" ? original : "";
        const live = new LiveEdit(rel, original);
        live.setBase(base);
        const { ui } = this.deps;
        ui.transcript("tool", `✎ typing ${rel}${mode === "append" ? " (append)" : ""}`);
        if (args.explanation?.trim()) ui.transcript("agent", args.explanation.trim());
        ui.broadcast({ type: "editor_open", path: rel, content: base });
        this.setWork(rel);
        ui.setStatus("typing");
        const speaking = this.deps.speech.speak(args.explanation ?? "", run.signal);
        const start = base.length;
        const typed = await typeOut(code, {
          speed: () => this.deps.settings().speed,
          clock: this.deps.clock,
          gate: this.deps.gate,
          signal: run.signal,
          rng: this.deps.rng,
          onChunk: (chunk, offset) => {
            live.insert(start + offset, chunk);
            ui.broadcast({ type: "editor_insert", path: rel, at: start + offset, text: chunk });
          },
        });
        if (!run.signal.aborted) {
          this.deps.ui.setStatus("speaking");
          await speaking;
        }
        // The commit point: what is on disk now, and whether a Stop or Enter landed meanwhile.
        const now = await this.deps.io.readFile(abs).catch(() => null);
        const conflict = now !== before;
        if (run.signal.aborted || typed < code.length) {
          // An interruption keeps what was typed so far: it is saved and the agent finishes it.
          // Stop (cancel) and an edit with nothing typed still roll back.
          if (run.utterance !== undefined && !run.cancelReason && typed > 0) {
            if (conflict) {
              progress = `The edit was NOT saved: ${conflictOnDisk(rel)}`;
              ui.broadcast({ type: "editor_rollback", path: rel, content: now ?? "" });
              this.setWork(null);
              return "conflict";
            }
            await this.deps.io.writeFile(abs, live.current);
            progress =
              typed >= code.length
                ? `The edit to ${rel} was fully typed and saved.`
                : `The edit to ${rel} was PARTLY applied and saved: ${typed} of ${code.length} characters were typed. The code NOT yet typed is:\n<<<REMAINING\n${code.slice(typed)}\nREMAINING>>>\nTo finish it, call type_code on ${rel} with mode "append" and that remaining code.`;
            run.committed = progress;
            ui.broadcast({ type: "editor_saved", path: rel, content: live.current });
            ui.filesChanged();
            this.setWork(null, rel, typed < code.length);
            return "partly applied";
          }
          ui.broadcast({ type: "editor_rollback", path: rel, content: conflict ? now ?? "" : live.rollback() });
          this.setWork(null);
          return "rolled back";
        }
        if (conflict) {
          ui.broadcast({ type: "editor_rollback", path: rel, content: now ?? "" });
          this.setWork(null);
          return `ERROR: ${conflictOnDisk(rel)}`;
        }
        await this.deps.io.writeFile(abs, live.current);
        progress = `The edit to ${rel} was fully typed and saved.`;
        run.committed = progress;
        ui.broadcast({ type: "editor_saved", path: rel, content: live.current });
        this.setWork(null, rel, false);
        ui.filesChanged();
        return `typed ${code.length} chars into ${rel}`;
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
    let progress: string | undefined;
    // The run is registered before the first read, so a Stop or Enter during it is seen.
    return this.paced(
      (u) => (progress ? interruptedPartialEdit(u, progress) : interruptedEdit(u, rel)),
      async (run) => {
        const original = await this.deps.io.readFile(abs).catch(() => null);
        if (run.signal.aborted) return "not started";
        if (original === null) return `ERROR: ${rel} does not exist. Use type_code to create it.`;
        const found = findExactlyOnce(original, find);
        if (!found.ok) return `ERROR: ${found.error}`;
        const { ui } = this.deps;
        const live = new LiveEdit(rel, original);
        const from = found.index;
        ui.transcript("tool", `✎ editing ${rel}`);
        if (args.explanation?.trim()) ui.transcript("agent", args.explanation.trim());
        ui.broadcast({ type: "editor_open", path: rel, content: original });
        ui.broadcast({ type: "editor_highlight", path: rel, from, to: from + find.length });
        this.setWork(rel);
        ui.setStatus("typing");
        const speaking = this.deps.speech.speak(args.explanation ?? "", run.signal);
        // Let the navigator see the highlighted lines before they disappear.
        const highlightMs = this.deps.settings().speed > 0 ? Math.min(900, 18_000 / this.deps.settings().speed) : 0;
        await this.deps.clock.sleep(highlightMs, run.signal);
        let end = from + find.length;
        const opts = { speed: () => this.deps.settings().speed, clock: this.deps.clock, gate: this.deps.gate, signal: run.signal };
        await backspaceOut(find.length, {
          ...opts,
          onDelete: (n) => {
            live.delete(end - n, end);
            ui.broadcast({ type: "editor_delete", path: rel, from: end - n, to: end });
            end -= n;
          },
        });
        let typed = 0;
        if (!run.signal.aborted) {
          typed = await typeOut(replace, {
            ...opts,
            rng: this.deps.rng,
            onChunk: (chunk, offset) => {
              live.insert(from + offset, chunk);
              ui.broadcast({ type: "editor_insert", path: rel, at: from + offset, text: chunk });
            },
          });
        }
        if (!run.signal.aborted) {
          ui.setStatus("speaking");
          await speaking;
        }
        // The commit point: what is on disk now, and whether a Stop or Enter landed meanwhile.
        const now = await this.readOrEmpty(abs);
        const conflict = now !== original;
        if (run.signal.aborted || typed < replace.length) {
          const deleted = find.length - (end - from);
          const keep = run.utterance !== undefined && !run.cancelReason && (deleted > 0 || typed > 0);
          // The edited spot holds the typed part of `replace` followed by what is left of `find`,
          // widened until it reads uniquely, so replace_code can find it.
          const span = keep ? uniqueSpan(live.current, from, end + typed) : null;
          if (keep && conflict) {
            progress = `The edit was NOT saved: ${conflictOnDisk(rel)}`;
            ui.broadcast({ type: "editor_rollback", path: rel, content: now });
            this.setWork(null);
            return "conflict";
          }
          if (keep && span) {
            await this.deps.io.writeFile(abs, live.current);
            const partial = live.current.slice(span.from, span.to);
            const full = live.current.slice(span.from, from) + replace + live.current.slice(end + typed, span.to);
            progress =
              deleted >= find.length && typed >= replace.length
                ? `The edit to ${rel} was fully applied and saved.`
                : `The edit to ${rel} was PARTLY applied and saved: ${deleted} of ${find.length} characters of the old snippet were removed and ${typed} of ${replace.length} characters of the new code were typed. That spot in the file now reads exactly:\n<<<PARTIAL\n${partial}\nPARTIAL>>>\nTo finish it, call replace_code on ${rel} with find set to exactly that text and replace set to:\n<<<REPLACE\n${full}\nREPLACE>>>`;
            run.committed = progress;
            ui.broadcast({ type: "editor_saved", path: rel, content: live.current });
            ui.filesChanged();
            this.setWork(null, rel, deleted < find.length || typed < replace.length);
            return "partly applied";
          }
          ui.broadcast({ type: "editor_rollback", path: rel, content: conflict ? now : live.rollback() });
          this.setWork(null);
          return "rolled back";
        }
        if (conflict) {
          ui.broadcast({ type: "editor_rollback", path: rel, content: now });
          this.setWork(null);
          return `ERROR: ${conflictOnDisk(rel)}`;
        }
        await this.deps.io.writeFile(abs, live.current);
        progress = `The edit to ${rel} was fully applied and saved.`;
        run.committed = progress;
        ui.broadcast({ type: "editor_saved", path: rel, content: live.current });
        this.setWork(null, rel, false);
        ui.filesChanged();
        return `replaced ${find.length} chars with ${replace.length} chars in ${rel}`;
      },
    );
  }

  private async runCommandImpl(args: RunCommandArgs): Promise<string> {
    const command = String(args.command ?? "").trim();
    if (!command) return "ERROR: command is empty.";
    let started = false;
    return this.paced(
      (u) => interruptedCommand(u, command, started),
      async (run) => {
        const { ui } = this.deps;
        if (args.explanation?.trim()) ui.transcript("agent", args.explanation.trim());
        ui.setStatus("speaking");
        await this.deps.speech.speak(args.explanation ?? "", run.signal);
        if (run.signal.aborted) return "aborted";
        started = true;
        const id = `t${++this.termSeq}`;
        ui.transcript("tool", `▶ ${command}`);
        ui.broadcast({ type: "term_start", id, command });
        ui.setStatus("running");
        const timeoutMs = this.deps.commandTimeoutMs ?? 120_000;
        const res = await this.deps.io.runCommand(command, run.signal, (data) => ui.broadcast({ type: "term_data", id, data }), timeoutMs);
        ui.broadcast({ type: "term_exit", id, code: res.code, timedOut: res.timedOut, killed: res.killed });
        ui.transcript("tool", `■ exit ${res.code ?? "?"}${res.timedOut ? " (timed out)" : ""}${res.killed ? " (killed)" : ""}`);
        ui.filesChanged();
        const status = res.timedOut ? `TIMED OUT after ${Math.round(timeoutMs / 1000)} s and was killed` : `exit code ${res.code}`;
        return `Command \`${command}\` finished: ${status}.\nOutput (last ${res.output.length} chars):\n${res.output}`;
      },
    );
  }

  private async askNavigatorImpl(args: { question: string }): Promise<string> {
    const question = String(args.question ?? "").trim();
    if (!question) return "ERROR: question is empty.";
    const run = new ToolRun();
    const queued = this.deps.router.beginTool(run);
    if (queued !== undefined) return answered(queued);
    this.active = run;
    try {
      this.deps.ui.transcript("agent", question);
      this.deps.ui.setStatus("speaking");
      await this.deps.speech.speak(question, run.signal);
    } finally {
      this.deps.router.endTool(run);
      this.active = undefined;
    }
    if (run.cancelReason) return ABORTED_RESULT;
    // Barging in while the question is being asked counts as the answer.
    if (run.utterance !== undefined) return answered(run.utterance);
    this.deps.ui.setStatus("waiting");
    this.deps.ui.broadcast({ type: "waiting_for_navigator", question });
    const answer = await this.deps.router.waitForAnswer();
    this.deps.ui.setStatus("thinking");
    if (!answer) return ABORTED_RESULT;
    return answered(answer);
  }

  private async readOrEmpty(abs: string): Promise<string> {
    return (await this.deps.io.readFile(abs).catch(() => null)) ?? "";
  }

  private async paced(onInterrupt: (utterance: string) => string, body: (run: ToolRun) => Promise<string>): Promise<string> {
    const run = new ToolRun();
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
      this.deps.ui.setStatus("thinking");
    }
  }
}

function answered(text: string): string {
  return `The navigator answered: "${text}"`;
}
