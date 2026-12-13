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
import { chipLabel, lineCount, sliceLines, withContext, type SelectionChip, type ViewingContext } from "./context";
import { Playback, Timeline, type CommandState, type Direction, type FileVersion, type PlaySpeed, type Subtitle, type TimelineMarker } from "./timeline";
import { SWITCH_PROMPT_NOTE } from "../session-switch";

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
/** How often a replay moves the playhead. */
export const PLAYBACK_TICK_MS = 50;
/** The Tools pane keeps this many tool calls. */
export const TOOL_CALL_LIMIT = 200;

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

/** A second voice for replayed sentences: the live one stays parked while rewound. */
export interface ReplayVoice {
  speak(text: string, signal: AbortSignal): Promise<void>;
  cancel(): void;
  setMuted(muted: boolean): void;
}

export interface ToolCallEntry {
  id: number;
  tool: string;
  target?: string;
  result: string;
}

/** Where the playhead is, for the player bar. */
export interface PairPlayback {
  behind: boolean;
  behindMs: number;
  /** Timeline time of the playhead and of the live edge. */
  position: number;
  live: number;
  speed: PlaySpeed;
  direction: Direction;
  markers: TimelineMarker[];
  /** A rewind waits for this to finish. */
  pending: "command" | "write" | null;
}

/** What the playhead shows: the agent's file, the subtitle and the command chip. */
export interface PairView {
  doc: LiveDoc | null;
  subtitle: Subtitle | null;
  command: CommandState | null;
}

/** A playhead position, captured once. */
export interface Moment {
  behind: boolean;
  position: number;
  behindMs: number;
}

/** What a message carries besides the words (ADR 052). */
export interface SubmitContext {
  selections?: readonly SelectionChip[];
  /**
   * The file shown while rewound and its visible lines; by default the agent's file at the playhead, whole.
   * `current`: it is today's version (no history for that moment).
   */
  viewing?: { path: string; content: string; startLine: number; endLine: number; current?: boolean };
  /** The playhead the message was composed at (default: now). */
  moment?: Moment;
  /** The viewing block, already resolved at `moment` (pair.say). */
  resolvedViewing?: ViewingContext;
}

interface PendingNav {
  actions: Array<() => void>;
  waiters: Array<(done: boolean) => void>;
}

/** How often a stopped command is killed again while its process has not ended. */
export const KILL_RETRY_MS = 1_000;

/** How long a CLI player move may wait for a save or command before it is refused. */
export const NAV_CLI_TIMEOUT_MS = 10_000;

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
  /** Switched in from a session tile, no message sent since (ADR 053). */
  switchedIn: boolean;
  task: string;
  transcript: TranscriptEntry[];
  editing: string | null;
  unfinished: string[];
  liveDoc: LiveDoc | null;
  terminal: TermRun[];
  waitingQuestion: string | null;
  settings: PairSettings;
  filesVersion: number;
  /** The files the agent worked on this tile's lifetime. */
  files: string[];
  playback: PairPlayback;
  view: PairView;
  toolCalls: ToolCallEntry[];
}

export interface PairCliStatus {
  state: "running" | "paused" | "stopping" | "idle";
  status: PairStatus;
  active_file: string | null;
  model: string;
  session_id: string | null;
  waiting_question: string | null;
  transcript: Array<{ role: TranscriptRole; text: string }>;
  playhead: { behind_ms: number; speed: PlaySpeed; direction: "forward" | "reverse" };
}

export interface PairControllerDeps {
  tileId: string;
  workspace: string;
  port: PairPilotPort;
  voice: PairVoice;
  /** Speaks sentences replayed at 1x (ADR 052). */
  replayVoice?: ReplayVoice;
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
  /** Every UI event, with its timeline time (`tau`), for E2E assertions. */
  trace?(event: (PairUiEvent | { type: "transcript"; role: TranscriptRole; text: string }) & { tau: number }): void;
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
  /** Switched in from a session tile; the next message says so (ADR 053). */
  private switchedIn: boolean;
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
  /** Everything shown, for the player (ADR 052). In memory for the tile's lifetime. */
  readonly timeline: Timeline;
  private readonly playback = new Playback();
  /** The player is paused (⏯, the ask box or a seek); being rewound holds the live agent too. */
  private userPaused = false;
  private ticker: AbortController | null = null;
  private replay: AbortController | null = null;
  /** The next replay tick speaks a sentence starting exactly at the playhead. */
  private replayInclusive = true;
  private toolCalls: ToolCallEntry[] = [];
  /** Player moves waiting for long effects (a save, a command) to end. */
  private pendingNav: PendingNav | null = null;
  /** Bumped by every connect and dispose: an async CLI request of an older connection does nothing. */
  private connection = 0;
  private toolSeq = 0;
  private markersCache: { length: number; markers: TimelineMarker[] } = { length: -1, markers: [] };

  constructor(private readonly deps: PairControllerDeps) {
    this.gate = deps.gate ?? new PauseGate();
    this.timeline = new Timeline(deps.clock ?? realClock);
    this.timeline.freeze();
    const init = deps.initial ?? {};
    this.transcript = [...(init.transcript ?? [])];
    this.nextEntryId = this.transcript.reduce((m, e) => Math.max(m, e.id), 0) + 1;
    this.model = init.model || DEFAULT_PAIR_MODEL;
    this.sessionId = init.sessionId ?? null;
    this.switchedIn = init.switchedIn === true;
    this.task = init.task ?? "";
    this.settings = { speed: init.speed ?? DEFAULT_SPEED, muted: init.muted ?? false };
    deps.voice.setMuted(this.settings.muted);
    deps.replayVoice?.setMuted(this.settings.muted);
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
    this.connection++;
    this.disposers.push(
      this.deps.port.connect(this.deps.tileId, {
        onToolCall: (call) => this.onToolCall(call),
        onGate: (req) => (this.stopped || this.stopping || this.isStale(req.generation, req.mountId) ? Promise.resolve("denied") : this.tools.readGate()),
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
    this.cancelNav();
    if (this.turnActive) void this.stop();
    this.disposed = true;
    this.connection++;
    this.ticker?.abort();
    this.ticker = null;
    this.cancelReplay();
    for (const d of this.disposers.splice(0)) d();
    this.deps.port.close(this.deps.tileId, this.mountId).catch(() => {});
  }

  snapshot(): PairSnapshot {
    return {
      status: this.status,
      paused: this.userPaused,
      turnActive: this.turnActive,
      stopping: this.stopping !== null,
      started: this.transcript.length > 0 || this.sessionId !== null,
      model: this.model,
      sessionId: this.sessionId,
      switchedIn: this.switchedIn,
      task: this.task,
      transcript: this.transcript,
      editing: this.editing,
      unfinished: this.unfinished,
      liveDoc: this.liveDoc,
      terminal: this.terminal,
      waitingQuestion: this.waitingQuestion,
      settings: { ...this.settings },
      filesVersion: this.filesVersion,
      files: this.timeline.paths(),
      playback: this.playbackState(),
      view: this.view(),
      toolCalls: this.toolCalls,
    };
  }

  private playbackState(): PairPlayback {
    const live = this.timeline.now();
    const events = this.timeline.events.length;
    if (this.markersCache.length !== events) this.markersCache = { length: events, markers: this.timeline.markers() };
    return {
      behind: this.playback.behind,
      behindMs: this.playback.behindMs(live),
      position: this.playback.position(live),
      live,
      speed: this.playback.speed,
      direction: this.playback.direction,
      markers: this.markersCache.markers,
      pending: this.pendingNav ? (this.gate.inFlight().includes("command") ? "command" : "write") : null,
    };
  }

  private view(): PairView {
    const live = this.timeline.now();
    const at = this.playback.position(live);
    return {
      doc: this.playback.behind ? this.timeline.docAt(at) : this.liveDoc,
      subtitle: this.timeline.subtitleAt(at),
      command: this.timeline.commandAt(at),
    };
  }

  /**
   * A file as the playhead shows it. While rewound: its version then, that it
   * did not exist yet, or "unknown" (no history: the disk is only today's
   * version, never the past one). At live: the agent's live document, else
   * "unknown" (read the disk, which is now).
   */
  versionAtPlayhead(path: string, moment: Moment = this.moment()): FileVersion {
    if (!moment.behind) return this.liveDoc?.path === path ? { state: "known", content: this.liveDoc.content } : { state: "unknown" };
    return this.timeline.versionAt(path, moment.position);
  }

  /** Where the playhead is now. */
  moment(): Moment {
    const live = this.timeline.now();
    return { behind: this.playback.behind, position: this.playback.position(live), behindMs: this.playback.behindMs(live) };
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
    this.timeline.record({ kind: "navigator", text: t });
    this.router.turnStarted();
    this.send(taskPrompt(t));
  }

  /**
   * The ask box's Enter (and pair.say): answers, interrupts, queues or starts
   * a turn. Sent while rewound, it carries what was on screen then and jumps
   * to live; selections go with it (ADR 052).
   */
  submit(text: string, ctx: SubmitContext = {}): void {
    const t = text.trim();
    if (!t) return;
    const moment = ctx.moment ?? this.moment();
    const viewing = ctx.resolvedViewing ?? (moment.behind ? this.viewingContext(ctx.viewing, moment) : undefined);
    // Enter goes live: a move still waiting to start is dropped.
    this.cancelNav();
    if (this.playback.behind) this.goLive();
    const selections = ctx.selections ?? [];
    this.addTranscript("navigator", selections.length > 0 ? `${t} — with ${selections.map(chipLabel).join(", ")}` : t);
    this.timeline.record({ kind: "navigator", text: t });
    const message = withContext(t, { viewing, selections });
    if (this.stopping) {
      this.afterStop.push(message);
      this.addTranscript("system", "Queued: sent once the Stop finishes.");
      return;
    }
    const outcome = this.router.onUtterance(message);
    if (outcome === "queued") this.addTranscript("system", "Queued: the agent hears this before its next step.");
    // Interrupting always lifts the pause, however it began: playback resumes on its own.
    this.resume();
  }

  /** The ask box's value changed: the first keystroke pauses, clearing it resumes. */
  askInput(value: string): void {
    // It pauses the agent's turn, or a replay playing while the agent is idle.
    const running = (this.turnActive && this.router.state !== "asking") || this.playback.behind;
    if (value.length > 0 && !this.askHeld && running && !this.userPaused) {
      this.askHeld = true;
      this.pause();
    } else if (value.length === 0 && this.askHeld) {
      this.askHeld = false;
      this.resume();
    }
  }

  pause(): void {
    if (this.userPaused) return;
    this.userPaused = true;
    this.cancelReplay();
    this.applyGate();
    this.changed();
  }

  /** Plays, at 1x forward (from the playhead, when rewound). */
  resume(): void {
    this.askHeld = false;
    if (!this.userPaused && this.playback.speed === 1 && this.playback.direction === 1) return;
    this.userPaused = false;
    this.playback.normal();
    this.replayInclusive = true;
    this.applyGate();
    this.changed();
  }

  /** What the navigator sees at the playhead: the given file, or the agent's. */
  private viewingContext(shown: SubmitContext["viewing"], moment: Moment): ViewingContext {
    const live = this.timeline.now();
    const agoMs = moment.behindMs;
    const past = this.timeline.docAt(moment.position);
    const doc = shown ?? (past ? { path: past.path, content: past.content, startLine: 1, endLine: lineCount(past.content) } : null);
    if (!doc) return { path: null, startLine: 0, endLine: 0, agoMs, content: "", changed: false };
    const now = this.liveDoc?.path === doc.path ? this.liveDoc.content : this.timeline.fileAt(doc.path, live);
    return { ...doc, agoMs, changed: !doc.current && now !== null && now !== doc.content };
  }

  /**
   * pair.say's selections, in two phases (review round 2 #7). Synchronously,
   * at the moment the command arrives: validate them and take every version
   * known in memory (the agent's live file, the timeline's past). Only the
   * rest is then read from disk, as it is now; `stillOpen` is checked after
   * each read.
   */
  private cliSelections(raw: unknown, moment: Moment): { known: Array<SelectionChip | null>; pending: Array<{ index: number; path: string; start: number; end: number }> } {
    if (raw === undefined || raw === null || raw === "") return { known: [], pending: [] };
    if (typeof raw === "string") {
      // From the CLI every value is text: the list arrives as JSON.
      try {
        raw = JSON.parse(raw);
      } catch {
        throw new PairCliError("BAD_PARAMS", "selections must be a JSON list of {path, start_line, end_line}.");
      }
    }
    if (!Array.isArray(raw)) throw new PairCliError("BAD_PARAMS", "selections must be a list of {path, start_line, end_line}.");
    const known: Array<SelectionChip | null> = [];
    const pending: Array<{ index: number; path: string; start: number; end: number }> = [];
    for (const [i, item] of raw.entries()) {
      const r = (item ?? {}) as Record<string, unknown>;
      const path = String(r.path ?? "").trim();
      const start = Number(r.start_line);
      const end = Number(r.end_line ?? r.start_line);
      if (!path || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
        throw new PairCliError("BAD_PARAMS", "Each selection needs a path, and whole start_line <= end_line from 1.");
      }
      const version = this.versionAtPlayhead(path, moment);
      if (version.state === "absent") throw new PairCliError("BAD_PARAMS", `${path} did not exist at the playhead.`);
      if (version.state === "known") {
        known.push({ id: i + 1, path, startLine: start, endLine: end, text: sliceLines(version.content, start, end), agoMs: moment.behindMs });
      } else {
        known.push(null);
        pending.push({ index: i, path, start, end });
      }
    }
    return { known, pending };
  }

  /** Reads the selections no in-memory version had, from disk (today's version, said so when rewound). */
  private async readSelections(sel: ReturnType<PairController["cliSelections"]>, moment: Moment, stillOpen: () => boolean): Promise<SelectionChip[]> {
    const out = [...sel.known];
    for (const p of sel.pending) {
      const abs = `${this.deps.workspace.replace(/\/+$/, "")}/${p.path}`;
      const content = (await this.deps.port.readFile(this.deps.workspace, abs).catch(() => null))?.content ?? null;
      if (!stillOpen()) throw new PairCliError("PAIR_CLOSED", "The Pair Pilot tile closed.");
      if (content === null) throw new PairCliError("BAD_PARAMS", `Cannot read ${p.path} for the selection.`);
      out[p.index] = { id: p.index + 1, path: p.path, startLine: p.start, endLine: p.end, text: sliceLines(content, p.start, p.end), agoMs: 0, current: moment.behind };
    }
    return out.filter((c): c is SelectionChip => c !== null);
  }

  // ---- the player (ADR 052) ----

  /** ⏯ and Option+Space. */
  playPause(): void {
    if (this.userPaused) this.resume();
    else this.pause();
  }

  /**
   * `n` beats back (negative) or forward, in one move; the player pauses there, like a frame step.
   * Resolves true once done, false if it was cancelled while waiting (see {@link navigate}).
   */
  step(n: number): Promise<boolean> {
    return this.navigate(() => {
      this.playback.step(this.timeline, n, this.timeline.now());
      this.afterSeek();
    });
  }

  /** Jumps to a timeline time (a marker); the player pauses there. */
  seek(t: number): Promise<boolean> {
    return this.navigate(() => {
      this.playback.seek(t, this.timeline.now());
      this.afterSeek();
    });
  }

  /** ⏪ / ⏩ and Option+Shift+←/→: 2x, 4x, 8x in that direction. */
  cycleSpeed(dir: Direction): Promise<boolean> {
    return this.navigate(() => {
      this.playback.cycle(dir, this.timeline.now());
      this.play();
    });
  }

  /** Sets a speed and direction directly (the CLI). */
  setPlaybackSpeed(speed: PlaySpeed, dir: Direction): Promise<boolean> {
    return this.navigate(() => {
      this.playback.set(speed, dir, this.timeline.now());
      this.play();
    });
  }

  /**
   * Runs a player move. While a long effect is in flight (a save, a command)
   * the move waits — pending — until it ends: the gate is held meanwhile, so
   * nothing new starts, and the status says why. Going live, Enter, Stop,
   * dispose and a CLI deadline cancel what is pending (resolving false); it
   * never runs later (review round 2 #2, #3).
   */
  private navigate(action: () => void): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (!this.pendingNav && !this.gate.busy) {
      action();
      return Promise.resolve(true);
    }
    let nav = this.pendingNav;
    if (!nav) {
      const created: PendingNav = { actions: [], waiters: [] };
      nav = this.pendingNav = created;
      this.applyGate();
      this.changed();
      void this.gate.drained().then(() => this.flushNav(created));
    }
    nav.actions.push(action);
    return new Promise((resolve) => nav!.waiters.push(resolve));
  }

  private flushNav(nav: PendingNav): void {
    if (this.pendingNav !== nav) return;
    this.pendingNav = null;
    for (const action of nav.actions) action();
    this.applyGate();
    this.changed();
    for (const w of nav.waiters) w(true);
  }

  /** Drops any move waiting to start; its callers learn it did not happen. */
  private cancelNav(): void {
    const nav = this.pendingNav;
    if (!nav) return;
    this.pendingNav = null;
    this.applyGate();
    this.changed();
    for (const w of nav.waiters) w(false);
  }

  /** A CLI move: done in time, or refused (and cancelled) — never late. */
  private async cliNavigate(move: Promise<boolean>): Promise<void> {
    const clock = this.deps.clock ?? realClock;
    const timer = new AbortController();
    const expired = clock.sleep(NAV_CLI_TIMEOUT_MS, timer.signal).then(() => !timer.signal.aborted && ("expired" as const));
    const outcome = await Promise.race([move, expired]);
    timer.abort();
    if (outcome === "expired") {
      this.cancelNav();
      throw new PairCliError("PAIR_BUSY", "A command or a save is still running, so the player cannot rewind yet; try again when it finishes.");
    }
    if (outcome === false) throw new PairCliError("PAIR_BUSY", "The move was cancelled (the player went live).");
  }

  /** Back to live: the chip and Option+L. Plays, unless the ask box holds the pause. */
  goLive(): void {
    this.cancelNav();
    this.playback.live();
    this.cancelReplay();
    if (!this.askHeld) this.userPaused = false;
    this.applyGate();
    this.changed();
  }

  private play(): void {
    this.cancelReplay();
    this.askHeld = false;
    this.userPaused = false;
    this.replayInclusive = true;
    this.applyGate();
    this.changed();
  }

  private afterSeek(): void {
    this.cancelReplay();
    this.replayInclusive = true;
    if (this.playback.behind) this.userPaused = true;
    this.applyGate();
    this.changed();
  }

  /**
   * The live agent runs only while playing at the live edge; otherwise its
   * typing and speech hold where they are, its tool call does not return and
   * the timeline's clock stands still. A rewound, playing player ticks.
   */
  private applyGate(): void {
    const behind = this.userPaused || this.playback.behind;
    // A pending move also holds the gate, so nothing new starts before it.
    const hold = behind || this.pendingNav !== null;
    if (hold && !this.gate.paused) {
      this.gate.pause();
      this.deps.voice.pause();
    } else if (!hold && this.gate.paused) {
      this.gate.resume();
      this.deps.voice.resume();
    }
    if (behind || !this.turnActive) this.timeline.freeze();
    else this.timeline.unfreeze();
    const ticking = this.playback.behind && !this.userPaused && !this.disposed;
    if (ticking && !this.ticker) void this.runTicker();
    else if (!ticking && this.ticker) {
      this.ticker.abort();
      this.ticker = null;
    }
  }

  private async runTicker(): Promise<void> {
    const ac = new AbortController();
    this.ticker = ac;
    const clock = this.deps.clock ?? realClock;
    let last = clock.now();
    while (!ac.signal.aborted) {
      await clock.sleep(PLAYBACK_TICK_MS, ac.signal);
      if (ac.signal.aborted) break;
      const now = clock.now();
      const live = this.timeline.now();
      const { from, to, reachedLive, reachedStart } = this.playback.tick(now - last, live);
      last = now;
      if (this.playback.speed === 1 && this.playback.direction === 1 && to > from) this.replaySentences(from, to);
      this.replayInclusive = false;
      if (reachedStart) {
        this.playback.normal();
        this.userPaused = true;
      }
      if (reachedLive || reachedStart) {
        if (this.ticker === ac) this.ticker = null;
        ac.abort();
        if (reachedLive) this.cancelReplay();
        this.applyGate();
      }
      this.changed();
    }
  }

  private replaySentences(from: number, to: number): void {
    const voice = this.deps.replayVoice;
    if (!voice) return;
    this.replay ??= new AbortController();
    const signal = this.replay.signal;
    for (const e of this.timeline.sentencesIn(this.replayInclusive ? from - 0.5 : from, to)) void voice.speak(e.text, signal).catch(() => {});
  }

  private cancelReplay(): void {
    if (!this.replay) return;
    this.replay.abort();
    this.replay = null;
    this.deps.replayVoice?.cancel();
  }

  /**
   * Ends the turn; the in-flight edit rolls back. The tile stays "stopping"
   * until the engine acknowledges; the returned promise settles then.
   */
  stop(): Promise<void> {
    this.cancelNav();
    const wasActive = this.turnActive;
    this.addTranscript("system", "Stopped by the navigator.");
    this.stopped = true;
    // The in-flight edit's commit is cancelled natively before the engine is told.
    const cancelled = this.tools.cancelActive("stop");
    this.router.reset();
    this.deps.voice.cancel();
    this.askHeld = false;
    this.userPaused = false;
    this.playback.live();
    this.cancelReplay();
    this.turnActive = false;
    this.applyGate();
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
    this.deps.replayVoice?.setMuted(muted);
    this.persistAndChange();
  }

  setModel(model: string): void {
    this.model = model;
    this.persistAndChange();
  }

  cliStatus(): PairCliStatus {
    const live = this.timeline.now();
    return {
      state: this.stopping ? "stopping" : this.turnActive ? (this.userPaused ? "paused" : "running") : "idle",
      status: this.status,
      active_file: this.liveDoc?.path ?? this.editing,
      model: this.model,
      session_id: this.sessionId,
      waiting_question: this.waitingQuestion,
      transcript: this.transcript.slice(-10).map((e) => ({ role: e.role, text: e.text })),
      playhead: { behind_ms: this.playback.behindMs(live), speed: this.playback.speed, direction: this.playback.direction > 0 ? "forward" : "reverse" },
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
        // One moment for the selections and the viewing block: everything in memory is taken now.
        const moment = this.moment();
        const viewing = moment.behind ? this.viewingContext(undefined, moment) : undefined;
        const connection = this.connection;
        const stillOpen = () => connection === this.connection && !this.disposed;
        const selections = await this.readSelections(this.cliSelections(p.selections, moment), moment, stillOpen);
        if (!stillOpen()) throw new PairCliError("PAIR_CLOSED", "The Pair Pilot tile closed.");
        this.submit(text, { selections, moment, resolvedViewing: viewing });
        break;
      }
      case "pair.pause":
        this.pause();
        break;
      case "pair.resume":
        this.resume();
        break;
      case "pair.status":
        break;
      case "pair.seek": {
        const raw = typeof p.beats === "number" ? p.beats : /^\s*-?\d+\s*$/.test(String(p.beats ?? "")) ? Number(p.beats) : NaN;
        if (!Number.isSafeInteger(raw) || raw === 0) throw new PairCliError("BAD_PARAMS", "beats must be a non-zero whole number (negative steps back).");
        await this.cliNavigate(this.step(raw));
        break;
      }
      case "pair.live":
        this.goLive();
        break;
      case "pair.speed": {
        const value = Number(p.value ?? 1);
        if (![1, 2, 4, 8].includes(value)) throw new PairCliError("BAD_PARAMS", "value must be 1, 2, 4 or 8.");
        const direction = p.direction ?? "forward";
        if (direction !== "forward" && direction !== "reverse") throw new PairCliError("BAD_PARAMS", 'direction must be "forward" or "reverse".');
        await this.cliNavigate(this.setPlaybackSpeed(value as PlaySpeed, direction === "forward" ? 1 : -1));
        break;
      }
      default:
        throw new PairCliError("UNKNOWN_COMMAND", `No such command: ${req.cmd}`);
    }
    return this.cliStatus();
  }

  // ---- engine side ----

  private send(message: string): void {
    if (this.disposed) return;
    const prompt = this.switchedIn ? `${SWITCH_PROMPT_NOTE}\n\n${message}` : message;
    if (this.switchedIn) {
      this.switchedIn = false;
      this.persistAndChange(true);
    }
    const seq = ++this.turnSeq;
    this.stopped = false;
    this.turnActive = true;
    this.status = "thinking";
    this.applyGate();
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
        this.addToolCall({ tool: "note", result: event.text });
        this.changed();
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
    this.applyGate();
    this.waitingQuestion = null;
    this.router.turnEnded();
    // A message queued while the turn wound down starts the next one.
    if (this.router.state === "idle") this.status = "idle";
    this.changed();
  }

  private addToolCall(entry: Omit<ToolCallEntry, "id">): void {
    this.toolCalls = [...this.toolCalls, { id: ++this.toolSeq, ...entry }].slice(-TOOL_CALL_LIMIT);
  }

  /** Every frame the tile shows goes on the timeline, so the player can replay it. Returns its time. */
  private record(msg: PairUiEvent): number | undefined {
    const tl = this.timeline;
    switch (msg.type) {
      case "editor_open":
        return tl.record(msg.original === undefined ? { kind: "open", path: msg.path, content: msg.content } : { kind: "open", path: msg.path, content: msg.content, original: msg.original });
      case "editor_saved":
        return tl.record({ kind: "saved", path: msg.path, content: msg.content });
      case "editor_rollback":
        return tl.record({ kind: "rollback", path: msg.path, content: msg.content });
      case "editor_insert":
        return tl.record({ kind: "insert", path: msg.path, at: msg.at, text: msg.text });
      case "editor_delete":
        return tl.record({ kind: "delete", path: msg.path, from: msg.from, to: msg.to });
      case "editor_highlight":
        return tl.record({ kind: "highlight", path: msg.path, from: msg.from, to: msg.to });
      case "sentence_start":
        return tl.record({ kind: "sentence", text: msg.text });
      case "sentence_end":
        return tl.record({ kind: "sentence_end" });
      case "term_start":
        return tl.record({ kind: "command", id: msg.id, command: msg.command });
      case "term_data":
        return tl.record({ kind: "output", id: msg.id, data: msg.data });
      case "term_exit":
        return tl.record({ kind: "exit", id: msg.id, code: msg.code, timedOut: msg.timedOut, killed: msg.killed });
      case "waiting_for_navigator":
        return tl.record({ kind: "question", text: msg.question });
      case "tool_result":
        this.addToolCall({ tool: msg.tool, target: msg.target, result: msg.result });
        return undefined;
    }
    return undefined;
  }

  private onUi(msg: PairUiEvent): void {
    const tau = this.record(msg) ?? this.timeline.now();
    this.deps.trace?.({ ...msg, tau });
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
        // Stopped, the command is killed — and killed again until the run has ended: its token
        // (which keeps the player from rewinding) is released only then (review round 3 #2).
        let ended = false;
        const clock = this.deps.clock ?? realClock;
        const kill = () => {
          void (async () => {
            while (!ended) {
              await port.killCommand(tileId, mountId, runId).catch(() => {});
              await clock.sleep(KILL_RETRY_MS);
            }
          })();
        };
        signal.addEventListener("abort", kill, { once: true });
        return port.runCommand(tileId, { mountId, runId, cwd: workspace, command, timeoutMs }, onData).finally(() => {
          ended = true;
          signal.removeEventListener("abort", kill);
        });
      },
    };
  }

  /** The workspace-relative form of `abs`, or null outside the workspace. */
  relative(abs: string): string | null {
    return relativeTo(this.deps.workspace, abs);
  }

  private addTranscript(role: TranscriptRole, text: string): void {
    this.deps.trace?.({ type: "transcript", role, text, tau: this.timeline.now() });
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
      switchedIn: this.switchedIn,
    }, urgent);
    this.changed();
  }

  private changed(): void {
    if (!this.disposed) this.deps.onChange?.(this.snapshot());
  }
}
