/**
 * One tile's pairing (ADR 051): the interruption router, the tool host and
 * the voice, bound to a {@link PairPilotPort}. The tile renders its
 * snapshots; the ask box and the pair.* CLI commands drive it the same way.
 */
import { PauseGate, realClock, type Clock, type Rng } from "./pacing";
import { InterruptRouter } from "./router";
import { ABORTED_RESULT, ToolHost, type PairUiEvent, type WorkspaceIo } from "./tool-host";
import { relativeTo } from "./paths";
import {
  DEFAULT_PAIR_MODEL,
  type PairAgentEvent,
  type PairCliRequest,
  type PairPilotPort,
  type PairSettings,
  type PairStatus,
  type PairTileConfig,
  type PairToolCall,
  type TranscriptEntry,
  type TranscriptRole,
} from "./types";
import { DEFAULT_SPEED } from "./pacing";

export const TRANSCRIPT_LIMIT = 200;
export const COMMAND_TIMEOUT_MS = 120_000;
/**
 * How long a Stop waits for the engine (whose own bound is 5 s). Past it the
 * tile gives up on that mount: it takes a fresh mount id, so the old
 * session's late calls and events are stale and the next send replaces it.
 */
export const STOP_TIMEOUT_MS = 6_000;
/** The terminal panel keeps this many lines (across runs), newest first to survive. */
export const TERMINAL_LINE_LIMIT = 2_000;
/** And at most this many characters, for floods without newlines. */
export const TERMINAL_CHAR_LIMIT = 200_000;

export function navigatorPrompt(text: string): string {
  return `The navigator says: "${text}"`;
}

export function taskPrompt(task: string): string {
  return `New pairing session. The navigator wants to build: "${task}". The workspace is your current working directory. Greet them briefly with say, then start driving in small steps.`;
}

/** The voice, as the controller needs it. */
export interface PairVoice {
  speak(text: string, signal: AbortSignal): Promise<void>;
  pause(): void;
  resume(): void;
  cancel(): void;
  setMuted(muted: boolean): void;
}

export interface TermRun {
  id: string;
  command: string;
  output: string;
  code: number | null;
  done: boolean;
  timedOut: boolean;
  killed: boolean;
}

/** Trims the terminal history to the last {@link TERMINAL_LINE_LIMIT} lines and {@link TERMINAL_CHAR_LIMIT} characters, dropping the oldest runs first. */
export function capTerminal(runs: TermRun[]): TermRun[] {
  let lines = 0;
  let chars = 0;
  const kept: TermRun[] = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    const lineRoom = TERMINAL_LINE_LIMIT - lines;
    const charRoom = TERMINAL_CHAR_LIMIT - chars;
    if (lineRoom <= 0 || charRoom <= 0) break;
    let output = run.output.length > charRoom ? run.output.slice(run.output.length - charRoom) : run.output;
    let count = 0;
    let cut = output.length;
    // Count newlines from the end, ignoring the trailing one, to find where the kept lines start.
    for (let at = output.length - 2; at >= 0; at--) {
      if (output[at] !== "\n") continue;
      if (++count >= lineRoom) {
        cut = at + 1;
        break;
      }
    }
    if (cut < output.length) output = output.slice(cut);
    lines += output.split("\n").length - 1;
    chars += output.length;
    kept.push(output === run.output ? run : { ...run, output });
  }
  return kept.reverse();
}

export interface LiveDoc {
  path: string;
  content: string;
  /** Where the agent's caret is, or null when it is not typing. */
  caret: number | null;
  highlight: { from: number; to: number } | null;
}

export interface PairSnapshot {
  status: PairStatus;
  paused: boolean;
  turnActive: boolean;
  /** A Stop the engine has not acknowledged yet. */
  stopping: boolean;
  started: boolean;
  model: string;
  sessionId: string | null;
  task: string;
  transcript: TranscriptEntry[];
  editing: string | null;
  unfinished: string[];
  liveDoc: LiveDoc | null;
  terminal: TermRun[];
  waitingQuestion: string | null;
  settings: PairSettings;
  filesVersion: number;
}

export interface PairCliStatus {
  state: "running" | "paused" | "stopping" | "idle";
  status: PairStatus;
  active_file: string | null;
  model: string;
  session_id: string | null;
  waiting_question: string | null;
  transcript: Array<{ role: TranscriptRole; text: string }>;
}

export interface PairControllerDeps {
  tileId: string;
  workspace: string;
  port: PairPilotPort;
  voice: PairVoice;
  /** The workspace's configured Copilot command, to find the CLI. */
  cliCommand?: string | null;
  initial?: PairTileConfig;
  /** Shared with the voice, so a pause holds both. */
  gate?: PauseGate;
  clock?: Clock;
  rng?: Rng;
  onChange?(snapshot: PairSnapshot): void;
  /** `urgent`: write now (the session id), not after the usual delay. */
  onPersist?(config: PairTileConfig, urgent?: boolean): void;
  /** Every UI event, for E2E assertions on ordering. */
  trace?(event: PairUiEvent | { type: "transcript"; role: TranscriptRole; text: string }): void;
}

function newMountId(): string {
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export class PairCliError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class PairController {
  readonly gate: PauseGate;
  readonly router: InterruptRouter;
  readonly tools: ToolHost;
  private status: PairStatus = "idle";
  private turnActive = false;
  private stopped = false;
  /** Set while a Stop awaits the engine; messages sent meanwhile wait for it. */
  private stopping: Promise<void> | null = null;
  private afterStop: string[] = [];
  /** Calls and events of older turn generations are stale (a Stop retired them). */
  private minGeneration = 0;
  private askHeld = false;
  private transcript: TranscriptEntry[];
  private nextEntryId: number;
  private model: string;
  private sessionId: string | null;
  private task: string;
  private settings: PairSettings;
  private editing: string | null = null;
  private unfinished: string[] = [];
  private liveDoc: LiveDoc | null = null;
  private terminal: TermRun[] = [];
  private waitingQuestion: string | null = null;
  private filesVersion = 0;
  private runSeq = 0;
  private disposers: Array<() => void> = [];
  /** This mount's identity: native ops, calls and events carry it. */
  private mountId = newMountId();
  /** Bumped by every send, so an older send's outcome never touches a newer turn. */
  private turnSeq = 0;
  private disposed = false;

  constructor(private readonly deps: PairControllerDeps) {
    this.gate = deps.gate ?? new PauseGate();
    const init = deps.initial ?? {};
    this.transcript = [...(init.transcript ?? [])];
    this.nextEntryId = this.transcript.reduce((m, e) => Math.max(m, e.id), 0) + 1;
    this.model = init.model || DEFAULT_PAIR_MODEL;
    this.sessionId = init.sessionId ?? null;
    this.task = init.task ?? "";
    this.settings = { speed: init.speed ?? DEFAULT_SPEED, muted: init.muted ?? false };
    deps.voice.setMuted(this.settings.muted);
    this.router = new InterruptRouter({ sendPrompt: (text) => this.send(navigatorPrompt(text)) });
    this.tools = new ToolHost({
      workspace: deps.workspace,
      clock: deps.clock ?? realClock,
      gate: this.gate,
      router: this.router,
      speech: deps.voice,
      io: this.io(),
      rng: deps.rng,
      commandTimeoutMs: COMMAND_TIMEOUT_MS,
      settings: () => this.settings,
      ui: {
        broadcast: (msg) => this.onUi(msg),
        setStatus: (s) => {
          // Status changes from a dying turn must not resurrect a stopped pairing.
          if (!this.turnActive) return;
          this.status = s;
          this.changed();
        },
        transcript: (role, text) => this.addTranscript(role, text),
        filesChanged: () => {
          this.filesVersion++;
          this.changed();
        },
      },
    });
  }

  /** Subscribes to the port when the tile mounts (again after a dispose, as React's StrictMode does). */
  connect(): void {
    this.disposed = false;
    this.disposers.push(
      this.deps.port.connect(this.deps.tileId, {
        onToolCall: (call) => this.onToolCall(call),
        onEvent: (event) => this.onAgentEvent(event),
      }),
      this.deps.port.onCliRequest(this.deps.tileId, (req) => this.handleCli(req)),
    );
  }

  /**
   * The tile (or its workstream) closed: stops a running turn, unsubscribes
   * and closes the native session, which stays resumable by id.
   */
  dispose(): void {
    if (this.disposed) return;
    if (this.turnActive) void this.stop();
    this.disposed = true;
    for (const d of this.disposers.splice(0)) d();
    this.deps.port.close(this.deps.tileId, this.mountId).catch(() => {});
  }

  snapshot(): PairSnapshot {
    return {
      status: this.status,
      paused: this.gate.paused,
      turnActive: this.turnActive,
      stopping: this.stopping !== null,
      started: this.transcript.length > 0 || this.sessionId !== null,
      model: this.model,
      sessionId: this.sessionId,
      task: this.task,
      transcript: this.transcript,
      editing: this.editing,
      unfinished: this.unfinished,
      liveDoc: this.liveDoc,
      terminal: this.terminal,
      waitingQuestion: this.waitingQuestion,
      settings: { ...this.settings },
      filesVersion: this.filesVersion,
    };
  }

  // ---- actions (UI and CLI) ----

  start(task: string, model?: string): void {
    const t = task.trim();
    if (!t) throw new PairCliError("BAD_PARAMS", "The task is empty.");
    if (this.turnActive) throw new PairCliError("PAIR_BUSY", "The agent is already working; stop it first.");
    if (this.stopping) throw new PairCliError("PAIR_BUSY", "The agent is still stopping; try again in a moment.");
    if (model) this.model = model;
    this.task = t;
    this.addTranscript("navigator", t);
    this.router.turnStarted();
    this.send(taskPrompt(t));
  }

  /** The ask box's Enter (and pair.say): answers, interrupts, queues or starts a turn. */
  submit(text: string): void {
    const t = text.trim();
    if (!t) return;
    this.addTranscript("navigator", t);
    if (this.stopping) {
      this.afterStop.push(t);
      this.addTranscript("system", "Queued: sent once the Stop finishes.");
      return;
    }
    const outcome = this.router.onUtterance(t);
    if (outcome === "queued") this.addTranscript("system", "Queued: the agent hears this before its next step.");
    if (this.askHeld) {
      this.askHeld = false;
      this.resume();
    }
  }

  /** The ask box's value changed: the first keystroke pauses, clearing it resumes. */
  askInput(value: string): void {
    if (value.length > 0 && !this.askHeld && this.turnActive && this.router.state !== "asking" && !this.gate.paused) {
      this.askHeld = true;
      this.pause();
    } else if (value.length === 0 && this.askHeld) {
      this.askHeld = false;
      this.resume();
    }
  }

  pause(): void {
    if (this.gate.paused) return;
    this.gate.pause();
    this.deps.voice.pause();
    this.changed();
  }

  resume(): void {
    this.askHeld = false;
    if (!this.gate.paused) return;
    this.gate.resume();
    this.deps.voice.resume();
    this.changed();
  }

  /**
   * Ends the turn; the in-flight edit rolls back. The tile stays "stopping"
   * until the engine acknowledges; the returned promise settles then.
   */
  stop(): Promise<void> {
    const wasActive = this.turnActive;
    this.addTranscript("system", "Stopped by the navigator.");
    this.stopped = true;
    // The in-flight edit's commit is cancelled natively before the engine is told.
    const cancelled = this.tools.cancelActive("stop");
    this.router.reset();
    this.deps.voice.cancel();
    this.askHeld = false;
    if (this.gate.paused) {
      this.gate.resume();
      this.deps.voice.resume();
    }
    this.turnActive = false;
    this.waitingQuestion = null;
    this.status = "idle";
    this.editing = null;
    if (!wasActive) {
      this.changed();
      return this.stopping ?? Promise.resolve();
    }
    const mount = this.mountId;
    const clock = this.deps.clock ?? realClock;
    const timer = new AbortController();
    const timedOut = clock.sleep(STOP_TIMEOUT_MS, timer.signal).then(() => {
      if (!timer.signal.aborted) throw new Error("the engine did not acknowledge in time");
    });
    // The deadline covers the whole chain: the native cancel, then the abort.
    const done = Promise.race([cancelled.then(() => this.deps.port.abort(this.deps.tileId, mount)), timedOut])
      .then((generation) => {
        if (typeof generation === "number") this.minGeneration = Math.max(this.minGeneration, generation);
      })
      .catch((e: Error) => {
        this.addTranscript("system", `Abort failed: ${e.message}`);
        // Give up on that session: its late calls and events are fenced off, and the next send replaces it.
        if (this.mountId === mount) this.mountId = newMountId();
      })
      .finally(() => {
        timer.abort();
        this.stopping = null;
        const queued = this.afterStop.splice(0);
        this.changed();
        if (queued.length > 0 && !this.disposed) {
          this.router.turnStarted();
          this.send(navigatorPrompt(queued.join(" ")));
        }
      });
    this.stopping = done;
    this.changed();
    return done;
  }

  setSpeed(speed: number): void {
    this.settings.speed = Math.max(0, speed);
    this.persistAndChange();
  }

  setMuted(muted: boolean): void {
    this.settings.muted = muted;
    this.deps.voice.setMuted(muted);
    this.persistAndChange();
  }

  setModel(model: string): void {
    this.model = model;
    this.persistAndChange();
  }

  cliStatus(): PairCliStatus {
    return {
      state: this.stopping ? "stopping" : this.turnActive ? (this.gate.paused ? "paused" : "running") : "idle",
      status: this.status,
      active_file: this.liveDoc?.path ?? this.editing,
      model: this.model,
      session_id: this.sessionId,
      waiting_question: this.waitingQuestion,
      transcript: this.transcript.slice(-10).map((e) => ({ role: e.role, text: e.text })),
    };
  }

  /** A pair.* command from the agent CLI, handled exactly like the UI action. */
  async handleCli(req: PairCliRequest): Promise<PairCliStatus> {
    const p = req.params ?? {};
    switch (req.cmd) {
      case "pair.start":
        this.start(String(p.task ?? ""), typeof p.model === "string" && p.model ? p.model : undefined);
        break;
      case "pair.say": {
        const text = String(p.text ?? "").trim();
        if (!text) throw new PairCliError("BAD_PARAMS", "The text is empty.");
        this.submit(text);
        break;
      }
      case "pair.pause":
        this.pause();
        break;
      case "pair.resume":
        this.resume();
        break;
      case "pair.stop":
        await this.stop();
        break;
      case "pair.status":
        break;
      default:
        throw new PairCliError("UNKNOWN_COMMAND", `No such command: ${req.cmd}`);
    }
    return this.cliStatus();
  }

  // ---- engine side ----

  private send(prompt: string): void {
    const seq = ++this.turnSeq;
    this.stopped = false;
    this.turnActive = true;
    this.status = "thinking";
    this.changed();
    this.deps.port
      .send(this.deps.tileId, { mountId: this.mountId, cwd: this.deps.workspace, model: this.model, prompt, sessionId: this.sessionId, cliCommand: this.deps.cliCommand ?? null })
      .then(({ sessionId }) => {
        if (sessionId && sessionId !== this.sessionId) {
          this.sessionId = sessionId;
          this.persistAndChange(true);
        }
      })
      .catch((e: unknown) => {
        if (seq !== this.turnSeq || !this.turnActive) return;
        this.addTranscript("system", `Could not reach the agent: ${e instanceof Error ? e.message : String(e)}`);
        this.endTurn();
      });
  }

  private async onToolCall(call: PairToolCall): Promise<string> {
    if (this.stopped || this.stopping || this.isStale(call.generation, call.mountId)) return ABORTED_RESULT;
    const a = call.args ?? {};
    const s = (k: string) => String(a[k] ?? "");
    switch (call.name) {
      case "say":
        return this.tools.say({ text: s("text") });
      case "type_code":
        return this.tools.typeCode({ path: s("path"), code: s("code"), explanation: s("explanation"), mode: a.mode === "append" ? "append" : "overwrite" });
      case "replace_code":
        return this.tools.replaceCode({ path: s("path"), find: s("find"), replace: s("replace"), explanation: s("explanation") });
      case "run_command":
        return this.tools.runCommand({ command: s("command"), explanation: s("explanation") });
      case "ask_navigator":
        return this.tools.askNavigator({ question: s("question") });
      default:
        return `ERROR: unknown tool ${call.name}.`;
    }
  }

  private isStale(generation: number | undefined, mountId: string | undefined): boolean {
    if (mountId !== undefined && mountId !== this.mountId) return true;
    return generation !== undefined && generation < this.minGeneration;
  }

  private onAgentEvent(event: PairAgentEvent): void {
    if (this.isStale(event.generation, event.mountId)) return;
    switch (event.kind) {
      case "turn_start":
        return;
      case "session":
        if (event.sessionId !== this.sessionId) {
          this.sessionId = event.sessionId;
          this.persistAndChange(true);
        }
        return;
      case "message":
        if (event.text.trim()) this.addTranscript("note", event.text.trim());
        return;
      case "tool_note":
        this.addTranscript("tool", event.text);
        return;
      case "error":
        this.addTranscript("system", `Agent error: ${event.message}`);
        return;
      case "idle":
        if (this.turnActive) this.endTurn();
        return;
    }
  }

  private endTurn(): void {
    this.turnActive = false;
    this.waitingQuestion = null;
    this.router.turnEnded();
    // A message queued while the turn wound down starts the next one.
    if (this.router.state === "idle") this.status = "idle";
    this.changed();
  }

  private onUi(msg: PairUiEvent): void {
    this.deps.trace?.(msg);
    switch (msg.type) {
      case "editor_open":
        this.liveDoc = { path: msg.path, content: msg.content, caret: msg.content.length, highlight: null };
        break;
      case "editor_insert":
        if (this.liveDoc?.path === msg.path) {
          const c = this.liveDoc.content;
          this.liveDoc = { ...this.liveDoc, content: c.slice(0, msg.at) + msg.text + c.slice(msg.at), caret: msg.at + msg.text.length, highlight: null };
        }
        break;
      case "editor_delete":
        if (this.liveDoc?.path === msg.path) {
          const c = this.liveDoc.content;
          this.liveDoc = { ...this.liveDoc, content: c.slice(0, msg.from) + c.slice(msg.to), caret: msg.from };
        }
        break;
      case "editor_highlight":
        if (this.liveDoc?.path === msg.path) this.liveDoc = { ...this.liveDoc, highlight: { from: msg.from, to: msg.to } };
        break;
      case "editor_rollback":
      case "editor_saved":
        this.liveDoc = { path: msg.path, content: msg.content, caret: null, highlight: null };
        break;
      case "work_files":
        this.editing = msg.editing;
        this.unfinished = msg.unfinished;
        break;
      case "term_start":
        this.terminal = capTerminal([...this.terminal, { id: msg.id, command: msg.command, output: "", code: null, done: false, timedOut: false, killed: false }]);
        break;
      case "term_data":
        this.terminal = capTerminal(this.terminal.map((r) => (r.id === msg.id ? { ...r, output: r.output + msg.data } : r)));
        break;
      case "term_exit":
        this.terminal = this.terminal.map((r) => (r.id === msg.id ? { ...r, code: msg.code, done: true, timedOut: msg.timedOut, killed: msg.killed } : r));
        break;
      case "waiting_for_navigator":
        this.waitingQuestion = msg.question;
        break;
      case "tool_result":
        if (msg.tool === "ask_navigator") this.waitingQuestion = null;
        break;
      case "speech_stop":
        this.deps.voice.cancel();
        break;
    }
    this.changed();
  }

  private io(): WorkspaceIo {
    const { port, workspace, tileId } = this.deps;
    return {
      readFile: (abs) => port.readFile(workspace, abs),
      // Op ids are unique per mount, so a remount never reuses a cancelled one.
      commit: (abs, content, expectedHash, opId) => port.commitFile(workspace, abs, content, expectedHash, `${tileId}:${this.mountId}:${opId}`),
      cancel: (opId) => port.cancelOp(`${tileId}:${this.mountId}:${opId}`),
      snapshot: () => port.snapshot(workspace),
      runCommand: (command, signal, onData, timeoutMs) => {
        if (signal.aborted) return Promise.resolve({ code: null, output: "", timedOut: false, killed: true });
        const runId = `r${++this.runSeq}`;
        // The run keeps the mount it started under, even if a failed Stop rotates it later.
        const mountId = this.mountId;
        const kill = () => void port.killCommand(tileId, mountId, runId).catch(() => {});
        signal.addEventListener("abort", kill, { once: true });
        return port.runCommand(tileId, { mountId, runId, cwd: workspace, command, timeoutMs }, onData).finally(() => signal.removeEventListener("abort", kill));
      },
    };
  }

  /** The workspace-relative form of `abs`, or null outside the workspace. */
  relative(abs: string): string | null {
    return relativeTo(this.deps.workspace, abs);
  }

  private addTranscript(role: TranscriptRole, text: string): void {
    this.deps.trace?.({ type: "transcript", role, text });
    this.transcript = [...this.transcript, { id: this.nextEntryId++, role, text, ts: Date.now() }].slice(-TRANSCRIPT_LIMIT);
    this.persistAndChange();
  }

  private persistAndChange(urgent = false): void {
    this.deps.onPersist?.({
      model: this.model,
      sessionId: this.sessionId,
      task: this.task,
      transcript: this.transcript,
      speed: this.settings.speed,
      muted: this.settings.muted,
    }, urgent);
    this.changed();
  }

  private changed(): void {
    if (!this.disposed) this.deps.onChange?.(this.snapshot());
  }
}
