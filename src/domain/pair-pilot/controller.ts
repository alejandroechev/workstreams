/**
 * One tile's pairing (ADR 051): the interruption router, the tool host and
 * the voice, bound to a {@link PairPilotPort}. The tile renders its
 * snapshots; the ask box and the pair.* CLI commands drive it the same way.
 */
import { PauseGate, realClock, type Clock, type Rng } from "./pacing";
import { InterruptRouter } from "./router";
import { ABORTED_RESULT, ToolHost, type ExportFormat, type PairUiEvent, type RenderReply, type RenderRequest, type WorkspaceIo } from "./tool-host";
import { BoardStore, onBoardsChanged } from "./board-store";
import { ago, boardListNote, boardNameOf, exportFormats, isBoardPath, richToolResult, sameBoardName, type BoardMeta, type BoardType } from "./boards";
import { mergeScenes, parseScene } from "./sketch";
import { describeScene, type ComponentSpec, type ElementChange, type PrimitiveSpec } from "./sketch-draw";
import { SaveBarrier, type BarrierResult } from "./save-barrier";
import { applyKeyEdit, takeoverScene, type KeyEdit } from "./board-edits";
import { PathError, normalizeRel, relativeTo, resolveInWorkspace } from "./paths";
import { TAKE_WHEEL_WORDS, driveReport, handBackPrompt, notRunResult, type WheelState } from "./wheel";
import { restoreEol } from "./eol";
import {
  DEFAULT_PAIR_MODEL,
  type PairAgentEvent,
  type BuiltinRequest,
  type GateAnswer,
  type PairBoardsPort,
  type PairCliRequest,
  type PairDefaults,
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
import { PLAY_SPEEDS, Playback, Timeline, applyEditor, type ToolStep, type Chapter, type EditorInput, type CommandState, type EditStage, type FileVersion, type PlaySpeed, type Subtitle, type TimelineMarker } from "./timeline";
import { explorerTreeText, fileListEntries, lastActionLabel, matchPath, reasoningText, waitLabel } from "./view";
import { voiceAt } from "./speech";
import { SWITCH_PROMPT_NOTE } from "../session-switch";
import { ReviewSession, type ReviewSnapshot } from "./review/session";
import type { PrReviewPort } from "./review/types";

export const TRANSCRIPT_LIMIT = 200;
export const COMMAND_TIMEOUT_MS = 120_000;
/** The command time limit's range (user-requested): 10 s to 30 min. */
export const MIN_COMMAND_TIMEOUT_MS = 10_000;
export const MAX_COMMAND_TIMEOUT_MS = 1_800_000;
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
/** The pause on each edit's chapter card, by default (ADR 054). */
export const DEFAULT_PAUSE_MS = 1_200;
/** The linger on each finished change of an edit, before its next one. */
export const DEFAULT_CHANGE_PAUSE_MS = 800;
/** Both pauses go up to 10 s (user-requested). */
export const MAX_PAUSE_MS = 10_000;
/** "Start of this edit" pressed again within this long goes to the previous edit. */
export const RESTART_TWICE_MS = 1_500;
/** The navigator's edits are saved this long after they stop typing (ADR 055). */
export const DRIVE_AUTOSAVE_MS = 500;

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
  /** The player's speed (ADR 054): the voice speaks only at 1×; any other speed is subtitles only. */
  setPlaybackSpeed?(speed: number): void;
}

/** A second voice for replayed sentences: the live one stays parked while rewound. */
export interface ReplayVoice {
  speak(text: string, signal: AbortSignal): Promise<void>;
  cancel(): void;
  setMuted(muted: boolean): void;
  setPlaybackSpeed?(speed: number): void;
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
  markers: TimelineMarker[];
  /** A rewind waits for this to finish. */
  pending: "command" | "write" | null;
  /** Every edit as a chapter (ADR 054), and the one at the playhead. */
  chapters: Chapter[];
  chapter: Chapter | null;
}

/** What the playhead shows: the agent's file, the subtitle and the command chip. */
export interface PairView {
  doc: LiveDoc | null;
  subtitle: Subtitle | null;
  command: CommandState | null;
  /** The edit's card or narration at the playhead (ADR 054). */
  stage: EditStage | null;
  /** One of the agent's other tools at the playhead: what it was asked, and its result (ADR 057). */
  tool: ToolStep | null;
  /** What show_file points at, at the playhead (user-requested): the editor outlines and scrolls there. */
  focus: { path: string; startLine: number | null; endLine: number | null } | null;
  /** What show_board points at, at the playhead (ADR 062): the canvas glides there and outlines it. */
  point: { path: string; ids?: string[]; region?: { x: number; y: number; width: number; height: number } } | null;
}

/**
 * The agent is generating its next step (ADR 054) — or waiting on a tool with
 * nothing typed or spoken: a command running, a built-in read: how long,
 * after what, and its latest reasoning line.
 */
export interface PairThinking {
  elapsedMs: number;
  lastAction: string | null;
  reasoning: string | null;
  /** What it waits on; "thinking" (model generation) when unset. */
  kind?: "thinking" | "command" | "read" | "tool";
  /** "Thinking…", "Running a command…", "Reading a file…", "Waiting for a tool…". */
  label?: string;
  /** What it runs or reads ("node --test", "a.js", a URL), shown smaller beneath the label. */
  detail?: string;
}

/** A tool's waiting state shows only once it has lasted this long (no flash for quick steps). */
export const WAIT_CARD_DELAY_MS = 700;

/** Who has the wheel (ADR 055), and the files the navigator has open while driving (their text as on disk, newlines included). */
export interface PairWheel {
  state: WheelState;
  /** `before`: the file as the drive found it (null: created). */
  files: Record<string, { content: string; created: boolean; before: string | null }>;
  saving: boolean;
  /** When the last save landed (clock ms), and the last save problem. */
  savedAt: number | null;
  error: string | null;
  /** Handing back: editing is frozen while the last edits are saved. */
  finishing: boolean;
  /** Files that changed on disk while the navigator drove. */
  conflicts: string[];
}

interface DriveFile {
  path: string;
  abs: string;
  /** The file as the drive found it; null: the navigator created it. */
  before: string | null;
  /** The draft, and what a confirmed save last left on disk (with its hash). */
  content: string;
  saved: string;
  hash: string | null;
  /** The disk changed under the navigator: nothing is written until they choose. */
  conflict: boolean;
  /** A design board (ADR 062): its name, immutable id and type; its saves go to the board store. */
  board?: { name: string; id: string; type: BoardType };
}

interface Drive {
  seq: number;
  files: Map<string, DriveFile>;
  timer: AbortController | null;
  /** Creates and saves, one after another. */
  queue: Promise<void>;
  pending: number;
  savedAt: number | null;
  error: string | null;
  ops: number;
  /** Handing back (or ending): editing is frozen. */
  finishing: boolean;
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
  /** A Sketch board: the elements being drawn (the view follows them). */
  focus?: string[];
}

/** One of my board edits with the agent idle (ADR 062): its text, and whether it is saved yet. */
export interface PairBoardDraft {
  id: string;
  type: BoardType;
  content: string;
  saving: boolean;
  error: string | null;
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
  /** While the agent thinks at live; null otherwise. */
  thinking: PairThinking | null;
  /** Take the wheel (ADR 055). */
  wheel: PairWheel;
  /** The workspace folder's design boards (ADR 062), by name. */
  boards: BoardMeta[];
  /** My own board edits with the agent idle, by board path. */
  boardDrafts: Record<string, PairBoardDraft>;
  /** The last thing to tell me about my board saves (a conflict, a refusal); null: nothing. */
  boardNotice: string | null;
  /** The board the agent's document is (its path, id and type), when it is one. */
  docBoard: { path: string; id?: string; type?: BoardType } | null;
  /** The PR this tile reviews (ADR 069); null: an ordinary pairing. */
  review: ReviewSnapshot | null;
}

/** `pair.boards`, `pair.board`, `pair.board.create` and `pair.board.export`'s answers (ADR 062). */
export type PairCliBoards =
  | { boards: Array<{ name: string; type: BoardType; updated_at: number; changed: string }> }
  | { name: string; type: BoardType; text: string }
  | { board: { id: string; name: string; type: BoardType } }
  | { path: string };

/** `pair.files`'s answer (ADR 061): the paths the Files pane lists, and its tree as indented text. */
export interface PairCliFiles {
  files: string[];
  tree: string;
}

export interface PairCliStatus {
  state: "running" | "paused" | "stopping" | "idle";
  status: PairStatus;
  active_file: string | null;
  model: string;
  session_id: string | null;
  waiting_question: string | null;
  transcript: Array<{ role: TranscriptRole; text: string }>;
  playhead: { behind_ms: number; speed: PlaySpeed; chapter: number | null };
  settings: { pause_ms: number; change_pause_ms: number; command_timeout_s: number; narrate_first: boolean; follow_file: boolean; follow_scroll: boolean };
  chapters: Array<{ index: number; file: string; title: string; at_ms: number; added: number; removed: number; author: "agent" | "navigator" }>;
  wheel: WheelState;
  /** A review's state (ADR 069): never what the background review found before the tour ends. */
  review?: { pr: number; phase: string; plan: ReviewSnapshot["plan"]; shown_lines: number; total_lines: number; skipped: string[]; background: string; findings: Array<{ id: string; title: string; decision: string | null }>; comments: Array<{ id: string; path: string; text: string; approved: boolean; status: string }>; current: string | null; command: string | null; error: string | null };
  /** The latest tool steps and commands (ADR 057): web, MCP, sub-agents, shell and run_command. */
  steps: Array<
    | { kind: "tool"; tool: string; text: string; at_ms: number; done: boolean; success: boolean | null; result: string | null }
    | { kind: "command"; text: string; at_ms: number; done: boolean; success: boolean | null; code: number | null }
  >;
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
  /** The workspace folder's design boards (ADR 062); unset: none. */
  boards?: PairBoardsPort;
  /** The tile's renderer (Mermaid to elements, a scene to PNG/SVG), lazy-loading Excalidraw. */
  render?: (req: RenderRequest, timeoutMs: number) => Promise<RenderReply>;
  /** Fetching, reviewing and commenting on PRs (ADR 069): with `initial.review`, this tile reviews one. */
  prReview?: PrReviewPort;
}

/** My board edits with the agent idle (ADR 062), saved after typing or drawing stops. */
interface OwnDraft {
  path: string;
  name: string;
  id: string;
  type: BoardType;
  /** What the board held when this draft last confirmed it (a save's base). */
  base: string;
  content: string;
  /** The content of the save in flight. */
  inflight: string | null;
  timer: AbortController | null;
  /** A save that kept racing, tried again by itself. */
  retry: AbortController | null;
  error: string | null;
  /** The board's last change this draft knows of: another tile's later change drops a settled draft (it reloads). */
  updatedAt: number;
}

/** The edit that took the wheel (ADR 062): a drawing (from `base`), or the key on a note (at `sel`). */
type PendingBoardEdit = { kind: "scene"; path: string; id: string; base: string; scene: string } | { kind: "key"; path: string; id: string; sel: { from: number; to: number }; edit: KeyEdit };

/** How long a message or an export waits for my board saves. */
export const BOARD_SAVE_WAIT_MS = 3_000;
export const BOARD_EXPORT_WAIT_MS = 8_000;
/** A save that kept racing is tried again after this long. */
export const BOARD_RETRY_MS = 500;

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
  private chaptersCache: { length: number; chapters: Chapter[] } = { length: -1, chapters: [] };
  /** When the agent began thinking (clock ms), the step before it, and its reasoning so far. */
  private thinkingSince: number | null = null;
  private lastAction: string | null = null;
  private reasoning: { id: string; text: string } | null = null;
  /** The reasoning read aloud (user-reported): its sentences, one after another, until the agent acts. */
  /** The command running, and the built-in reads in flight (for the thinking card's state). */
  private commandRun: { command: string; since: number } | null = null;
  private readonly readsShown = new Map<string, { label: string; detail?: string; since: number }>();
  /** Tool steps started and not yet ended (ADR 057). */
  private readonly toolSteps = new Map<string, { tool: string; text: string }>();
  /** When "start of this edit" was last pressed (clock ms). */
  private lastRestart = -Infinity;
  /** Take the wheel (ADR 055): who drives, and the navigator's drive. */
  private wheel: WheelState = "agent";
  private wheelSeq = 0;
  private drive: Drive | null = null;
  private driveSeq = 0;
  /** A drive ended by Stop or close, still saving: the next prompt waits for it (review #5). */
  private driveFinal: Promise<void> | null = null;
  private questionWaiters: Array<() => void> = [];
  /** The report a held call will be answered with, until one takes it. */
  private pendingReport: string | null = null;
  /** A report the agent has not been told yet: it goes with the next message (persisted). */
  private undelivered: string | null;
  /** Design boards (ADR 062). */
  private readonly boardStore: BoardStore | null;
  private boards: BoardMeta[] = [];
  private boardsSeq = 0;
  private docBoard: { path: string; id?: string; type?: BoardType } | null = null;
  private readonly ownDrafts = new Map<string, OwnDraft>();
  private pendingBoardEdit: PendingBoardEdit | null = null;
  private boardNotice: string | null = null;
  /** Boards' content for the view, by path (the board's id and last change with it). */
  private readonly boardViews = new Map<string, { id: string; type: BoardType; content: string; updatedAt: number }>();
  private readonly boardFetching = new Set<string>();
  private readonly boardBarrier: SaveBarrier;
  /** Set when this tile reviews a PR (ADR 069). */
  readonly review: ReviewSession | null;
  /** Prompts of the app's own waiting for the turn under way to end. */
  private appPrompts: string[] = [];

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
    this.undelivered = init.handBack ?? null;
    this.task = init.task ?? "";
    this.settings = {
      speed: init.speed ?? DEFAULT_SPEED,
      muted: init.muted ?? false,
      pauseMs: clampPause(init.pauseMs ?? DEFAULT_PAUSE_MS),
      changePauseMs: clampPause(init.changePauseMs ?? DEFAULT_CHANGE_PAUSE_MS),
      commandTimeoutMs: clampTimeout(init.commandTimeoutMs ?? COMMAND_TIMEOUT_MS),
      narrateFirst: init.narrateFirst ?? true,
      followFile: init.followFile ?? true,
      followScroll: init.followScroll ?? true,
    };
    if (init.playSpeed !== undefined) this.playback.setSpeed(init.playSpeed);
    deps.voice.setMuted(this.settings.muted);
    deps.replayVoice?.setMuted(this.settings.muted);
    this.applyVoiceSpeed();
    this.router = new InterruptRouter({ sendPrompt: (text) => this.send(navigatorPrompt(text)) });
    this.boardStore = deps.boards ? new BoardStore(deps.boards, deps.workspace) : null;
    const clock = deps.clock ?? realClock;
    const timers = new Map<number, AbortController>();
    let timerSeq = 0;
    this.boardBarrier = new SaveBarrier({
      flush: () => this.flushOwnDrafts(),
      saving: () => [...this.ownDrafts.values()].some((d) => d.inflight !== null || d.retry !== null),
      setTimer: (fn, ms) => {
        const id = ++timerSeq;
        const ac = new AbortController();
        timers.set(id, ac);
        void clock.sleep(ms, ac.signal).then(() => {
          if (ac.signal.aborted) return;
          timers.delete(id);
          fn();
        });
        return id;
      },
      clearTimer: (id) => {
        timers.get(id)?.abort();
        timers.delete(id);
      },
    });
    this.tools = new ToolHost({
      workspace: deps.workspace,
      clock: deps.clock ?? realClock,
      gate: this.gate,
      router: this.router,
      speech: deps.voice,
      io: this.io(),
      rng: deps.rng,
      commandTimeoutMs: COMMAND_TIMEOUT_MS,
      settings: () => this.liveSettings(),
      ...(this.boardStore ? { boards: this.boardStore } : {}),
      ...(deps.render ? { render: deps.render } : {}),
      ui: {
        broadcast: (msg) => this.onUi(msg),
        setStatus: (s) => {
          // Status changes from a dying turn must not resurrect a stopped pairing.
          if (!this.turnActive) return;
          this.setStatus(s);
          this.changed();
        },
        transcript: (role, text) => this.addTranscript(role, text),
        filesChanged: () => {
          this.filesVersion++;
          this.changed();
        },
      },
    });
    this.review =
      init.review && deps.prReview
        ? new ReviewSession({
            tileId: deps.tileId,
            root: deps.workspace,
            config: init.review,
            port: deps.prReview,
            tools: () => this.tools,
            io: () => this.io(),
            cliCommand: deps.cliCommand ?? null,
            speed: () => this.settings.speed,
            sendPrompt: (text) => this.promptFromApp(text),
            submit: (text) => this.submit(text),
            stopTurn: () => (this.turnActive ? this.stop() : Promise.resolve()),
            changed: (save, urgent) => (save ? this.persistAndChange(urgent) : this.changed()),
          })
        : null;
  }

  /** A prompt the app itself sends: now, or once the turn under way has ended. */
  private promptFromApp(text: string): void {
    if (this.disposed) return;
    if (this.turnActive || this.stopping) {
      this.appPrompts.push(text);
      return;
    }
    this.router.turnStarted();
    this.send(text);
  }

  private flushAppPrompts(): void {
    if (this.appPrompts.length === 0 || this.turnActive || this.stopping || this.router.state !== "idle") return;
    this.promptFromApp(this.appPrompts.splice(0).join("\n\n"));
  }

  /**
   * A built-in tool's permission (ADR 057): reads, URLs and MCP tools wait for
   * a live moment; a shell command also mirrors into the terminal and records
   * what it changed; a write is applied in the shared editor, typed.
   */
  private gateBuiltin(r: BuiltinRequest | undefined): Promise<GateAnswer> {
    // A review only reads: its commands go through run_command, which asks you.
    if (this.review && r?.kind !== "read") return Promise.resolve("denied");
    if (r?.kind === "shell") return this.tools.shellGate(r);
    if (r?.kind === "write") return this.tools.builtinWrite(r);
    return this.tools.readGate(r?.toolCallId);
  }

  /** Subscribes to the port when the tile mounts (again after a dispose, as React's StrictMode does). */
  connect(): void {
    this.disposed = false;
    this.connection++;
    this.disposers.push(
      this.deps.port.connect(this.deps.tileId, {
        onToolCall: (call) => this.onToolCall(call),
        onGate: (req) => (this.stopped || this.stopping || this.isStale(req.generation, req.mountId) ? Promise.resolve("denied") : this.gateBuiltin(req.request)),
        onEvent: (event) => this.onAgentEvent(event),
      }),
      this.deps.port.onCliRequest(this.deps.tileId, (req) => this.handleCli(req)),
    );
    if (this.boardStore) {
      const key = this.boardStore.key;
      this.disposers.push(onBoardsChanged((changed) => changed === key && void this.refreshBoards()));
      void this.refreshBoards();
    }
    if (this.review) void this.review.open();
  }

  /**
   * The tile (or its workstream) closed: stops a running turn, unsubscribes
   * and closes the native session, which stays resumable by id.
   */
  dispose(): void {
    if (this.disposed) return;
    this.review?.close();
    // Closing while driving ends the drive: the edits are saved, and the agent hears of them with the next message.
    if (this.wheel !== "agent") this.endDriveUntold();
    this.cancelNav();
    if (this.turnActive) void this.stop();
    // My board edits not saved yet are saved now.
    this.flushOwnDrafts();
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
      paused: this.userPaused || this.wheel === "driving",
      turnActive: this.turnActive,
      stopping: this.stopping !== null,
      started: this.review !== null || this.transcript.length > 0 || this.sessionId !== null,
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
      thinking: this.thinking(),
      wheel: this.wheelState(),
      boards: this.boards,
      boardDrafts: Object.fromEntries([...this.ownDrafts.values()].map((d) => [d.path, { id: d.id, type: d.type, content: d.content, saving: d.inflight !== null || d.retry !== null || d.content !== d.base, error: d.error }])),
      boardNotice: this.boardNotice,
      docBoard: this.docBoard,
      review: this.review?.snapshot() ?? null,
    };
  }

  private wheelState(): PairWheel {
    const d = this.drive;
    const files: PairWheel["files"] = {};
    for (const f of d?.files.values() ?? []) files[f.path] = { content: f.content, created: f.before === null, before: f.before };
    const conflicts = [...(d?.files.values() ?? [])].filter((f) => f.conflict).map((f) => f.path);
    return { state: this.wheel, files, saving: (d?.pending ?? 0) > 0, savedAt: d?.savedAt ?? null, error: d?.error ?? null, finishing: d?.finishing ?? false, conflicts };
  }

  /** The settings the live agent runs at: the player's speed scales typing and shortens the card's pause (ADR 054). */
  private liveSettings(): PairSettings {
    const f = this.playback.speed;
    return {
      ...this.settings,
      speed: this.settings.speed * f,
      pauseMs: Math.round((this.settings.pauseMs ?? DEFAULT_PAUSE_MS) / f),
      changePauseMs: Math.round((this.settings.changePauseMs ?? DEFAULT_CHANGE_PAUSE_MS) / f),
      playSpeed: f,
    };
  }

  private setStatus(s: PairStatus): void {
    // A new spell of thinking starts with no reasoning shown yet.
    if (s === "thinking" && this.status !== "thinking") {
      this.thinkingSince = (this.deps.clock ?? realClock).now();
      this.reasoning = null;
    }
    this.status = s;
  }

  private thinking(): PairThinking | null {
    if (this.wheel !== "agent" || !this.turnActive || this.playback.behind) return null;
    const now = (this.deps.clock ?? realClock).now();
    // A command running: nothing is typed or spoken meanwhile.
    if (this.status === "running" && this.commandRun) {
      const elapsedMs = now - this.commandRun.since;
      return elapsedMs < WAIT_CARD_DELAY_MS ? null : { kind: "command", label: "Running a command…", detail: this.commandRun.command, elapsedMs, lastAction: null, reasoning: null };
    }
    if (this.status !== "thinking" || this.thinkingSince === null) return null;
    const base = { lastAction: this.lastAction, reasoning: this.reasoning ? reasoningText(this.reasoning.text) : null };
    // The latest built-in read the engine runs, once it has lasted a moment.
    const read = [...this.readsShown.values()].pop();
    if (read && now - read.since >= WAIT_CARD_DELAY_MS) return { ...base, kind: read.label === "Waiting for a tool…" ? "tool" : "read", label: read.label, ...(read.detail ? { detail: read.detail } : {}), elapsedMs: now - read.since };
    return { ...base, kind: "thinking", label: "Thinking…", elapsedMs: Math.max(0, now - this.thinkingSince) };
  }

  private chapterList(): Chapter[] {
    const events = this.timeline.events.length;
    if (this.chaptersCache.length !== events) this.chaptersCache = { length: events, chapters: this.timeline.chapters() };
    return this.chaptersCache.chapters;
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
      markers: this.markersCache.markers,
      pending: this.pendingNav ? (this.gate.inFlight().includes("command") ? "command" : "write") : null,
      chapters: this.chapterList(),
      chapter: this.chapterAt(this.playback.position(live)),
    };
  }

  private chapterAt(t: number): Chapter | null {
    let found: Chapter | null = null;
    for (const c of this.chapterList()) {
      if (c.t > t) break;
      found = c;
    }
    return found;
  }

  private view(): PairView {
    const live = this.timeline.now();
    const at = this.playback.position(live);
    return {
      doc: this.playback.behind ? this.timeline.docAt(at) : this.liveDoc,
      subtitle: this.timeline.subtitleAt(at),
      command: this.timeline.commandAt(at),
      stage: this.timeline.editStageAt(at),
      tool: this.timeline.toolAt(at),
      focus: this.timeline.focusAt(at),
      point: this.timeline.pointAt(at),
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
    // Driving, the ask box is the hand-back note; handing over, a message interrupts the step like any other.
    if (!t || this.wheel === "driving") return;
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
    if (this.wheel !== "agent") return;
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
    if (this.userPaused || this.wheel !== "agent") return;
    this.userPaused = true;
    this.cancelReplay();
    this.applyGate();
    this.changed();
  }

  /** Plays (from the playhead, when rewound). */
  resume(): void {
    if (this.wheel !== "agent") return;
    this.askHeld = false;
    if (!this.userPaused) return;
    this.userPaused = false;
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
   * `n` beats back (negative) or forward, in one move (pair.seek beats); the player pauses there.
   * Resolves true once done, false if it was cancelled while waiting (see {@link navigate}).
   */
  step(n: number): Promise<boolean> {
    return this.navigate(() => {
      this.playback.step(this.timeline, n, this.timeline.now());
      this.afterSeek(false);
    });
  }

  /** Jumps to a timeline time (a click on the timeline), playing on if it was playing (ADR 054). */
  seek(t: number): Promise<boolean> {
    return this.navigate(() => {
      this.playback.seek(t, this.timeline.now());
      this.afterSeek(!this.userPaused);
    });
  }

  /**
   * The start of chapter `index` (1-based). Like every seek it keeps the player's state: playing,
   * it plays on from there; paused, it stays paused there (so nothing moves your view).
   */
  seekChapter(index: number, play = !this.userPaused): Promise<boolean> {
    const ch = this.chapterList()[index - 1];
    if (!ch) return Promise.resolve(false);
    return this.navigate(() => {
      this.playback.seek(ch.t, this.timeline.now());
      this.afterSeek(play);
    });
  }

  /**
   * "Start of this edit" (ADR 054): replays the edit at the playhead from its
   * card; pressed again within {@link RESTART_TWICE_MS}, the edit before it.
   */
  restartEdit(): Promise<boolean> {
    const now = (this.deps.clock ?? realClock).now();
    const twice = now - this.lastRestart <= RESTART_TWICE_MS;
    this.lastRestart = now;
    const here = this.chapterAt(this.playback.position(this.timeline.now()));
    if (!here) return Promise.resolve(false);
    return this.seekChapter(twice && here.index > 1 ? here.index - 1 : here.index);
  }

  /** The next edit's start, or live after the last one. */
  nextEdit(): Promise<boolean> {
    if (!this.playback.behind || this.wheel !== "agent") return Promise.resolve(false);
    const here = this.chapterAt(this.playback.position(this.timeline.now()));
    const next = this.chapterList()[here ? here.index : 0];
    if (!next) {
      // Past the last edit: live, keeping the player's state (paused stays paused).
      if (!this.userPaused) this.goLive();
      else {
        this.cancelNav();
        this.playback.live();
        this.cancelReplay();
        this.applyGate();
        this.changed();
      }
      return Promise.resolve(true);
    }
    return this.seekChapter(next.index);
  }

  /** The −/+ stepper: one speed slower (−1) or faster (+1). */
  stepPlaySpeed(delta: 1 | -1): void {
    // Handing over, the agent's last step still plays: its speed can change; driving, there is nothing to play.
    if (this.wheel === "driving") return;
    this.playback.stepSpeed(delta);
    this.afterSpeed();
  }

  /** One of {@link PLAY_SPEEDS} (the CLI); false for any other value. */
  setPlaySpeed(speed: number): boolean {
    if (this.wheel === "driving" || !this.playback.setSpeed(speed)) return false;
    this.afterSpeed();
    return true;
  }

  private afterSpeed(): void {
    this.applyVoiceSpeed();
    this.persistAndChange();
  }

  private applyVoiceSpeed(): void {
    this.deps.voice.setPlaybackSpeed?.(this.playback.speed);
    this.deps.replayVoice?.setPlaybackSpeed?.(this.playback.speed);
  }

  /**
   * Runs a player move. While a long effect is in flight (a save, a command)
   * the move waits — pending — until it ends: the gate is held meanwhile, so
   * nothing new starts, and the status says why. Going live, Enter, Stop,
   * dispose and a CLI deadline cancel what is pending (resolving false); it
   * never runs later (review round 2 #2, #3).
   */
  private navigate(action: () => void): Promise<boolean> {
    if (this.disposed || this.wheel !== "agent") return Promise.resolve(false);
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
    if (this.wheel !== "agent") return;
    this.cancelNav();
    this.playback.live();
    this.cancelReplay();
    if (!this.askHeld) this.userPaused = false;
    this.applyGate();
    this.changed();
  }

  /** After a move: plays from there, or stays paused (only behind live; at live a move plays). */
  private afterSeek(play: boolean): void {
    this.cancelReplay();
    this.replayInclusive = true;
    if (play) {
      this.askHeld = false;
      this.userPaused = false;
    } else if (this.playback.behind) this.userPaused = true;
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
    // The navigator driving holds the agent too (ADR 055); its clock runs, for the navigator's chapters.
    const driving = this.wheel === "driving";
    // A pending move also holds the gate, so nothing new starts before it.
    const hold = behind || this.pendingNav !== null || driving;
    if (hold && !this.gate.paused) {
      this.gate.pause();
      this.deps.voice.pause();
    } else if (!hold && this.gate.paused) {
      this.gate.resume();
      this.deps.voice.resume();
    }
    if ((behind || !this.turnActive) && !driving) this.timeline.freeze();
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
      const { from, to, reachedLive } = this.playback.tick(now - last, live);
      last = now;
      // The voice only at 1×; any other speed is subtitles only.
      if (voiceAt(this.playback.speed) && to > from) this.replaySentences(from, to);
      this.replayInclusive = false;
      if (reachedLive) {
        if (this.ticker === ac) this.ticker = null;
        ac.abort();
        this.cancelReplay();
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
    // Stopped while driving: the drive ends, and the agent hears of it with the next message (ADR 055).
    if (this.wheel !== "agent") this.endDriveUntold();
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
        // The stopped turn's reads and commands are over.
        this.tools.clearReads();
        this.tools.endShells();
        const queued = this.afterStop.splice(0);
        this.changed();
        if (queued.length > 0 && !this.disposed) {
          this.router.turnStarted();
          this.send(navigatorPrompt(queued.join(" ")));
        } else this.flushAppPrompts();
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

  /** The pause between edits, 0–10 s (ADR 054): half lingers on the last edit, half is the new card's. */
  setPauseMs(ms: number): void {
    this.settings.pauseMs = clampPause(ms);
    this.persistAndChange();
  }

  /** run_command's time limit, 10 s – 30 min (user-requested). */
  setCommandTimeoutMs(ms: number): void {
    this.settings.commandTimeoutMs = clampTimeout(ms);
    this.persistAndChange();
  }

  /** The linger on each finished change before the next one in the same edit, 0–10 s. */
  setChangePauseMs(ms: number): void {
    this.settings.changePauseMs = clampPause(ms);
    this.persistAndChange();
  }

  /** Speak each edit's explanation in full before typing it (ADR 054). */
  setNarrateFirst(on: boolean): void {
    this.settings.narrateFirst = on;
    this.persistAndChange();
  }

  /** The editor shows the agent's file (off: the file you opened stays). */
  setFollowFile(on: boolean): void {
    if (this.settings.followFile === on) return;
    this.settings.followFile = on;
    this.persistAndChange();
  }

  /** The editor scrolls with the agent (off: nothing overrides your scroll position). */
  setFollowScroll(on: boolean): void {
    if (this.settings.followScroll === on) return;
    this.settings.followScroll = on;
    this.persistAndChange();
  }

  /**
   * The global Pair Pilot settings, changed in another tile (user-requested):
   * applies what differs, persisting once. Only the Settings tab's settings
   * (ADR 056); the voice and rate are the tile's to apply, and Follow
   * file/scroll and the player's speed are never another tile's.
   */
  applySettings(d: PairDefaults): void {
    let changed = false;
    if (d.model !== undefined && d.model !== this.model) {
      this.model = d.model;
      changed = true;
    }
    if (d.speed !== undefined && d.speed !== this.settings.speed) {
      this.settings.speed = Math.max(0, d.speed);
      changed = true;
    }
    if (d.muted !== undefined && d.muted !== this.settings.muted) {
      this.settings.muted = d.muted;
      this.deps.voice.setMuted(d.muted);
      this.deps.replayVoice?.setMuted(d.muted);
      changed = true;
    }
    if (d.pauseMs !== undefined && clampPause(d.pauseMs) !== this.settings.pauseMs) {
      this.settings.pauseMs = clampPause(d.pauseMs);
      changed = true;
    }
    if (d.changePauseMs !== undefined && clampPause(d.changePauseMs) !== this.settings.changePauseMs) {
      this.settings.changePauseMs = clampPause(d.changePauseMs);
      changed = true;
    }
    if (d.commandTimeoutMs !== undefined && clampTimeout(d.commandTimeoutMs) !== this.settings.commandTimeoutMs) {
      this.settings.commandTimeoutMs = clampTimeout(d.commandTimeoutMs);
      changed = true;
    }
    if (d.narrateFirst !== undefined && d.narrateFirst !== this.settings.narrateFirst) {
      this.settings.narrateFirst = d.narrateFirst;
      changed = true;
    }
    if (changed) this.persistAndChange();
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
      playhead: { behind_ms: this.playback.behindMs(live), speed: this.playback.speed, chapter: this.chapterAt(this.playback.position(live))?.index ?? null },
      settings: {
        pause_ms: this.settings.pauseMs ?? DEFAULT_PAUSE_MS,
        change_pause_ms: this.settings.changePauseMs ?? DEFAULT_CHANGE_PAUSE_MS,
        command_timeout_s: Math.round((this.settings.commandTimeoutMs ?? COMMAND_TIMEOUT_MS) / 1000),
        narrate_first: this.settings.narrateFirst !== false,
        follow_file: this.settings.followFile !== false,
        follow_scroll: this.settings.followScroll !== false,
      },
      chapters: this.chapterList().map((c) => ({ index: c.index, file: c.file, title: c.title, at_ms: Math.round(c.t), added: c.added, removed: c.removed, author: c.author ?? "agent" })),
      wheel: this.wheel,
      ...(this.review ? { review: this.cliReview(this.review.snapshot()) } : {}),
      steps: this.cliSteps(),
    };
  }

  private cliReview(r: ReviewSnapshot): NonNullable<PairCliStatus["review"]> {
    return {
      pr: r.target.prId,
      phase: r.phase,
      plan: r.plan,
      shown_lines: r.coverage?.shownLines ?? 0,
      total_lines: r.coverage?.totalLines ?? 0,
      skipped: r.coverage?.skipped.map((s) => s.path) ?? [],
      background: r.background ? r.run.status : "off",
      findings: r.findings.map((f) => ({ id: f.id, title: f.title, decision: f.decision })),
      comments: r.comments.map((c) => ({ id: c.id, path: c.path, text: c.text, approved: c.approved, status: c.status })),
      current: r.current,
      command: r.command,
      error: r.loadError ?? r.run.error,
    };
  }

  /** pair.review: the tile's review buttons. Approving and posting comments, and allowing a command, stay yours in the tile. */
  private async cliReviewAction(p: Record<string, unknown>): Promise<void> {
    const review = this.review;
    if (!review) throw new PairCliError("NOT_REVIEWING", "This Pair Pilot tile isn't reviewing a PR.");
    const text = (k: string) => (typeof p[k] === "string" ? (p[k] as string).trim() : "");
    const finding = () => {
      const id = text("id");
      if (!review.snapshot().findings.some((f) => f.id === id)) throw new PairCliError("BAD_PARAMS", `There's no finding "${id}".`);
      return id;
    };
    switch (p.action) {
      case "start":
        return review.startTour();
      case "shorter":
      case "deeper":
        return review.resizeTour(p.action);
      case "end-tour":
        return review.endTour();
      case "findings":
        if (review.snapshot().run.status !== "ready" || review.snapshot().phase !== "toured") throw new PairCliError("NOT_READY", "The findings are ready only once the tour ended and the background review finished.");
        return review.startFindings();
      case "retry":
        return review.startRun();
      case "comment":
        return review.decide(finding(), "comment", text("text") || undefined);
      case "dismiss":
        return review.decide(finding(), "dismissed");
      default:
        throw new PairCliError("BAD_PARAMS", "action must be start, shorter, deeper, end-tour, findings, retry, comment or dismiss.");
    }
  }

  /** The latest tool steps and commands on the timeline, for pair.status (ADR 057). */
  private cliSteps(): PairCliStatus["steps"] {
    const out: PairCliStatus["steps"] = [];
    const byId = new Map<string, PairCliStatus["steps"][number]>();
    for (const e of this.timeline.events) {
      if (e.kind === "tool") {
        const step = { kind: "tool" as const, tool: e.tool, text: e.text, at_ms: Math.round(e.t), done: false, success: null, result: null };
        out.push(step);
        byId.set(`t:${e.id}`, step);
      } else if (e.kind === "tool_end") {
        const s = byId.get(`t:${e.id}`);
        if (s && s.kind === "tool") Object.assign(s, { done: true, success: e.success, result: truncate(e.result, 200) });
      } else if (e.kind === "command") {
        const step = { kind: "command" as const, text: e.command, at_ms: Math.round(e.t), done: false, success: null, code: null };
        out.push(step);
        byId.set(`c:${e.id}`, step);
      } else if (e.kind === "exit") {
        const s = byId.get(`c:${e.id}`);
        if (s && s.kind === "command") Object.assign(s, { done: true, success: e.code === 0, code: e.code });
      }
    }
    return out.slice(-20);
  }

  /** A pair.* command from the agent CLI, handled exactly like the UI action. */
  async handleCli(req: PairCliRequest): Promise<PairCliStatus | PairCliFiles | PairCliBoards> {
    const p = req.params ?? {};
    if (req.cmd === "pair.files") return this.cliFiles(typeof p.query === "string" ? p.query : "");
    if (req.cmd === "pair.boards" || req.cmd === "pair.board" || req.cmd === "pair.board.create" || req.cmd === "pair.board.export") return this.cliBoards(req.cmd, p);
    if (this.wheel !== "agent" && PLAYER_CMDS.has(req.cmd) && (this.wheel === "driving" || req.cmd !== "pair.say")) {
      throw new PairCliError("PAIR_DRIVING", "The navigator has the wheel: hand back first (pair.wheel action=handback note=…).");
    }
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
        // My board edits go first, as the ask box's do (ADR 062).
        await this.flushBoardSaves(BOARD_SAVE_WAIT_MS);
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
        const given = ["beats", "edit", "to", "chapter"].filter((k) => p[k] !== undefined && p[k] !== null && p[k] !== "");
        if (given.length !== 1) throw new PairCliError("BAD_PARAMS", "pair.seek takes one of: beats=±n, edit=±n, chapter=n or to=edit-start.");
        if (given[0] === "to") {
          if (p.to !== "edit-start") throw new PairCliError("BAD_PARAMS", 'to must be "edit-start".');
          const here = this.chapterAt(this.playback.position(this.timeline.now()));
          if (!here) throw new PairCliError("BAD_PARAMS", "There is no edit yet.");
          await this.cliNavigate(this.seekChapter(here.index));
          break;
        }
        const raw = wholeNumber(p[given[0]!]);
        if (given[0] === "beats") {
          if (!Number.isSafeInteger(raw) || raw === 0) throw new PairCliError("BAD_PARAMS", "beats must be a non-zero whole number (negative steps back).");
          await this.cliNavigate(this.step(raw));
          break;
        }
        const chapters = this.chapterList();
        if (chapters.length === 0) throw new PairCliError("BAD_PARAMS", "There is no edit yet.");
        if (given[0] === "chapter") {
          if (!Number.isSafeInteger(raw) || raw < 1 || raw > chapters.length) throw new PairCliError("BAD_PARAMS", `chapter must be a whole number from 1 to ${chapters.length}.`);
          await this.cliNavigate(this.seekChapter(raw));
          break;
        }
        if (!Number.isSafeInteger(raw) || raw === 0) throw new PairCliError("BAD_PARAMS", "edit must be a non-zero whole number (negative goes back).");
        const here = this.chapterAt(this.playback.position(this.timeline.now()))?.index ?? 0;
        const target = here + raw;
        if (target > chapters.length) this.goLive();
        else await this.cliNavigate(this.seekChapter(Math.max(1, target)));
        break;
      }
      case "pair.live":
        this.goLive();
        break;
      case "pair.speed": {
        if (p.direction !== undefined && p.direction !== "forward") throw new PairCliError("BAD_PARAMS", "Reverse playback was removed (ADR 054); the player only plays forward.");
        const value = Number(p.value);
        if (!this.setPlaySpeed(value)) throw new PairCliError("BAD_PARAMS", `value must be one of ${PLAY_SPEEDS.join(", ")}.`);
        break;
      }
      case "pair.settings": {
        for (const [key, set] of [
          ["pause_ms", (ms: number) => this.setPauseMs(ms)],
          ["change_pause_ms", (ms: number) => this.setChangePauseMs(ms)],
        ] as const) {
          if (p[key] === undefined) continue;
          const ms = Number(p[key]);
          if (!Number.isFinite(ms) || ms < 0 || ms > MAX_PAUSE_MS) throw new PairCliError("BAD_PARAMS", `${key} must be from 0 to ${MAX_PAUSE_MS}.`);
          set(ms);
        }
        if (p.command_timeout_s !== undefined) {
          const sec = Number(p.command_timeout_s);
          const [lo, hi] = [MIN_COMMAND_TIMEOUT_MS / 1000, MAX_COMMAND_TIMEOUT_MS / 1000];
          if (!Number.isFinite(sec) || sec < lo || sec > hi) throw new PairCliError("BAD_PARAMS", `command_timeout_s must be from ${lo} to ${hi}.`);
          this.setCommandTimeoutMs(sec * 1000);
        }
        for (const [key, set] of [
          ["narrate_first", (on: boolean) => this.setNarrateFirst(on)],
          ["follow_file", (on: boolean) => this.setFollowFile(on)],
          ["follow_scroll", (on: boolean) => this.setFollowScroll(on)],
        ] as const) {
          if (p[key] === undefined) continue;
          const v = String(p[key]);
          if (v !== "true" && v !== "false") throw new PairCliError("BAD_PARAMS", `${key} must be true or false.`);
          set(v === "true");
        }
        break;
      }
      case "pair.review":
        await this.cliReviewAction(p);
        break;
      case "pair.wheel": {
        if (this.review) throw new PairCliError("BAD_PARAMS", "There is no wheel in a review.");
        const action = String(p.action ?? "");
        if (action === "take") this.takeWheel();
        else if (action === "now") {
          if (this.wheel !== "handing") throw new PairCliError("NOT_DRIVING", "Nothing is being handed over: take the wheel first (action=take).");
          this.takeWheelNow();
        } else if (action === "handback") {
          if (this.wheel === "agent") throw new PairCliError("NOT_DRIVING", "The agent has the wheel: there is nothing to hand back.");
          if (!(await this.handBack(String(p.note ?? "")))) throw new PairCliError("SAVE_FAILED", this.drive?.error ?? "The navigator's edits could not all be saved; they keep the wheel.");
        } else throw new PairCliError("BAD_PARAMS", "action must be take, now or handback.");
        break;
      }
      default:
        throw new PairCliError("UNKNOWN_COMMAND", `No such command: ${req.cmd}`);
    }
    return this.cliStatus();
  }

  /** `pair.files`: what the Files pane lists (ADR 061) — the workspace's files and the agent's — as paths and as a tree. */
  private async cliFiles(query: string): Promise<PairCliFiles> {
    const listed = await this.deps.port.listFiles(this.deps.workspace);
    const all = fileListEntries([...listed, ...this.timeline.paths()], this.editing, this.unfinished).map((f) => f.path);
    return { files: all.filter((f) => matchPath(f, query)), tree: explorerTreeText(all, query) };
  }

  // ---- design boards (ADR 062) ----

  /** The folder's boards, listed again (after any change from any tile on it). */
  private async refreshBoards(): Promise<void> {
    const store = this.boardStore;
    if (!store) return;
    const seq = ++this.boardsSeq;
    let list: BoardMeta[];
    try {
      list = await store.list();
    } catch {
      return;
    }
    if (seq !== this.boardsSeq || this.disposed) return;
    this.boards = list;
    // Content of a board gone or replaced (deleted and made again under its name) is never shown as the listed one's.
    for (const [path, v] of this.boardViews) if (this.listedBoard(path)?.id !== v.id) this.boardViews.delete(path);
    for (const [path, d] of this.ownDrafts) {
      const b = this.listedBoard(path);
      if (!b || b.id !== d.id) {
        d.timer?.abort();
        d.retry?.abort();
        this.ownDrafts.delete(path);
      } else if (d.inflight === null && d.retry === null && d.content === d.base && b.updatedAt !== d.updatedAt) {
        // Settled, and changed by someone else since: it reloads (what it shows stays until then).
        this.boardViews.set(path, { id: d.id, type: d.type, content: d.content, updatedAt: d.updatedAt });
        this.ownDrafts.delete(path);
      }
    }
    if (this.pendingBoardEdit && this.listedBoard(this.pendingBoardEdit.path)?.id !== this.pendingBoardEdit.id) this.pendingBoardEdit = null;
    this.boardBarrier.answered();
    this.changed();
  }

  /** The board listed under a path's name now. */
  private listedBoard(path: string): BoardMeta | undefined {
    const name = boardNameOf(path);
    return name === null ? undefined : this.boards.find((b) => sameBoardName(b.name, name));
  }

  /** The listed board, after listing again when it isn't known yet. */
  private async findBoard(path: string): Promise<BoardMeta | undefined> {
    const found = this.listedBoard(path);
    if (found) return found;
    await this.refreshBoards();
    return this.listedBoard(path);
  }

  /**
   * A board's content for the view (the board listed under its name now):
   * my draft, else what was read (kept while a newer version is read). Null
   * until it is known; it is read once and the snapshot changes.
   */
  boardView(path: string): { id: string; type: BoardType; content: string } | null {
    const draft = this.ownDrafts.get(path);
    if (draft) return { id: draft.id, type: draft.type, content: draft.content };
    const listed = this.listedBoard(path);
    if (!listed) return null;
    const v = this.boardViews.get(path);
    if (!v || v.id !== listed.id || v.updatedAt !== listed.updatedAt) this.fetchBoardView(path);
    return v && v.id === listed.id ? { id: v.id, type: v.type, content: v.content } : null;
  }

  private fetchBoardView(path: string): void {
    const store = this.boardStore;
    if (!store || this.boardFetching.has(path)) return;
    this.boardFetching.add(path);
    void store
      .read(path)
      .then((rec) => {
        if (rec && this.listedBoard(path)?.id === rec.id) this.boardViews.set(path, { id: rec.id, type: rec.type, content: rec.content, updatedAt: rec.updatedAt });
      })
      .catch(() => {})
      .finally(() => {
        this.boardFetching.delete(path);
        this.changed();
      });
  }

  /** A board path's type: at live as listed (else as its history had it); rewound, as it was at the playhead. */
  boardTypeAt(path: string, moment: Moment = this.moment()): BoardType | undefined {
    if (!isBoardPath(path)) return undefined;
    if (moment.behind) return this.timeline.boardTypeAt(path, moment.position) ?? this.timeline.boardType(path) ?? this.listedBoard(path)?.type;
    return this.listedBoard(path)?.type ?? this.timeline.boardType(path);
  }

  private store(): BoardStore {
    if (!this.boardStore) throw new PairCliError("NO_BOARDS", "Design boards aren't available here.");
    return this.boardStore;
  }

  /** New board (the Boards pane, pair.board.create). */
  async createBoard(name: string, type: BoardType): Promise<BoardMeta> {
    const meta = await this.store().create(name, type);
    await this.refreshBoards();
    return meta;
  }

  /** Renames a board (only the navigator does); my edits to it are saved first. */
  async renameBoard(path: string, to: string): Promise<BoardMeta> {
    await this.flushBoardSaves(BOARD_SAVE_WAIT_MS);
    const meta = await this.store().rename(path, to);
    this.ownDrafts.delete(path);
    this.boardViews.delete(path);
    await this.refreshBoards();
    return meta;
  }

  /** Deletes a board (only the navigator does): what was drafted or cached for it goes too. */
  async deleteBoard(path: string): Promise<void> {
    await this.store().delete(path);
    const d = this.ownDrafts.get(path);
    d?.timer?.abort();
    d?.retry?.abort();
    this.ownDrafts.delete(path);
    this.boardViews.delete(path);
    if (this.pendingBoardEdit?.path === path) this.pendingBoardEdit = null;
    await this.refreshBoards();
  }

  /**
   * I changed a board (the canvas, the Notes editor), made on board `boardId`
   * from `base`. Rewound: nothing. Driving: my edit at the wheel. The agent
   * working: it takes the wheel, and the edit lands once I drive. The agent
   * idle: my own edit, saved after I stop. An edit made on a board that has
   * been replaced since is dropped.
   */
  async boardEdit(edit: { path: string; content: string; base?: string; boardId?: string }): Promise<void> {
    if (this.playback.behind || !this.boardStore) return;
    const board = await this.findBoard(edit.path);
    if (!board || (edit.boardId !== undefined && edit.boardId !== board.id)) return;
    if (this.wheel === "driving" && this.drive) {
      await this.driveOpen(edit.path).catch(() => {});
      this.driveEdit(edit.path, edit.content);
      return;
    }
    if (this.wheel === "handing" || this.turnActive) {
      if (board.type !== "sketch") return;
      const pending = this.pendingBoardEdit;
      const base = pending?.kind === "scene" && pending.path === edit.path ? pending.base : (edit.base ?? this.boardView(edit.path)?.content ?? "");
      this.pendingBoardEdit = { kind: "scene", path: edit.path, id: board.id, base, scene: edit.content };
      this.takeWheelForBoard();
      return;
    }
    const base = edit.base ?? this.ownDrafts.get(edit.path)?.base ?? (await this.boardStore.read(edit.path))?.content ?? "";
    this.ownEdit(board, edit.path, edit.content, base);
  }

  /** A key (or paste) on a Notes board while the agent works: it takes the wheel, and the key is typed once I drive. */
  boardKeyTakeover(k: { path: string; sel: { from: number; to: number }; edit: KeyEdit }): void {
    if (this.playback.behind) return;
    const board = this.listedBoard(k.path);
    if (!board || board.type !== "notes") return;
    const pending = this.pendingBoardEdit;
    if (pending?.kind === "key" && pending.path === k.path) {
      // More typing before the wheel is mine (or its draft is open): it joins the first key.
      if (pending.edit.kind === "insert" && k.edit.kind === "insert") this.pendingBoardEdit = { ...pending, edit: { kind: "insert", text: pending.edit.text + k.edit.text } };
      return;
    }
    if (this.wheel === "driving") {
      const f = this.drive?.files.get(k.path);
      if (f) this.driveEdit(k.path, applyKeyEdit(f.content, k.sel, k.edit).text);
      return;
    }
    this.pendingBoardEdit = { kind: "key", path: k.path, id: board.id, sel: k.sel, edit: k.edit };
    this.takeWheelForBoard();
  }

  /** Taking the wheel by editing a board: no waiting for the agent's step to end. */
  private takeWheelForBoard(): void {
    if (this.wheel === "agent") {
      try {
        this.takeWheel();
      } catch {
        return;
      }
    }
    if (this.wheel === "handing") this.takeWheelNow();
  }

  /** The edit that took the wheel, onto its board as it is once I drive. */
  private async applyPendingBoardEdit(d: Drive): Promise<void> {
    const pending = this.pendingBoardEdit;
    if (!pending) return;
    try {
      await this.driveOpen(pending.path);
    } catch {
      this.pendingBoardEdit = null;
      return;
    }
    // The latest version of it (more typing or drawing may have joined it meanwhile).
    const latest = this.pendingBoardEdit;
    if (this.drive !== d || !latest || latest.path !== pending.path) return;
    this.pendingBoardEdit = null;
    const f = d.files.get(latest.path);
    if (!f || f.board?.id !== latest.id) return;
    const next = latest.kind === "scene" ? takeoverScene({ base: latest.base, scene: latest.scene }, f.content) : applyKeyEdit(f.content, latest.sel, latest.edit).text;
    this.driveEdit(latest.path, next);
  }

  private ownEdit(board: BoardMeta, path: string, content: string, base: string): void {
    let d = this.ownDrafts.get(path);
    if (!d || d.id !== board.id) {
      d = { path, name: board.name, id: board.id, type: board.type, base, content, inflight: null, timer: null, retry: null, error: null, updatedAt: board.updatedAt };
      this.ownDrafts.set(path, d);
    }
    d.content = content;
    d.error = null;
    this.boardNotice = null;
    this.scheduleOwn(d);
    this.changed();
  }

  private scheduleOwn(d: OwnDraft): void {
    d.timer?.abort();
    const ac = new AbortController();
    d.timer = ac;
    void (this.deps.clock ?? realClock).sleep(DRIVE_AUTOSAVE_MS, ac.signal).then(() => {
      if (!ac.signal.aborted) this.saveOwn(d);
    });
  }

  /** My drafts not saved yet, now (a message or an export waits for them). */
  private flushOwnDrafts(): void {
    for (const d of this.ownDrafts.values()) {
      d.timer?.abort();
      d.timer = null;
      this.saveOwn(d);
    }
  }

  /**
   * One save of a draft, conditional on what it last confirmed: a sketch
   * merges with changes made meanwhile (the committed scene comes back, and
   * what I drew since is rebased onto it); a note changed meanwhile takes
   * what is there now; a save that kept racing is tried again by itself; a
   * refusal (the board replaced or gone, too big) waits for my next edit.
   */
  private saveOwn(d: OwnDraft): void {
    const store = this.boardStore;
    if (!store || d.inflight !== null || d.content === d.base || d.error !== null) return;
    const sent = d.content;
    d.inflight = sent;
    this.changed();
    void store.write(d.name, sent, d.base, { id: d.id, type: d.type }).then(async (out) => {
      d.inflight = null;
      if (this.ownDrafts.get(d.path) !== d) {
        // A draft dropped meanwhile (its board gone or replaced): nothing to show.
      } else if (out.ok) {
        d.base = out.content;
        if (d.content === sent) d.content = out.content;
        else if (d.type === "sketch") d.content = mergeScenes(sent, out.content, d.content);
        d.updatedAt = (await store.read(d.name).catch(() => null))?.updatedAt ?? d.updatedAt;
        if (d.content !== d.base) this.saveOwn(d);
      } else if (out.reason === "busy") {
        const ac = new AbortController();
        d.retry = ac;
        void (this.deps.clock ?? realClock).sleep(BOARD_RETRY_MS, ac.signal).then(() => {
          if (ac.signal.aborted) return;
          d.retry = null;
          this.saveOwn(d);
        });
      } else if (out.reason === "conflict") {
        // What is there now is the board: shown (and edited on) from here, never the stale copy.
        const now = await store.read(d.name).catch(() => null);
        d.base = d.content = now?.content ?? out.disk ?? d.base;
        d.updatedAt = now?.updatedAt ?? d.updatedAt;
        this.boardNotice = `${d.path} changed meanwhile: it shows what's there now.`;
        this.boardBarrier.refused(`${d.path} wasn't saved (it changed meanwhile)`);
      } else {
        if (out.reason === "missing") this.ownDrafts.delete(d.path);
        else d.error = out.message;
        this.boardNotice = `${d.path} wasn't saved: ${out.message}${out.reason === "missing" ? "" : " Your edit is kept; edit again to retry."}`;
        this.boardBarrier.refused(`${d.path} wasn't saved (${out.message})`);
      }
      this.boardBarrier.answered();
      this.changed();
    });
  }

  /** Some of my board edits are not saved yet (a message then waits for them). */
  boardSavesPending(): boolean {
    return [...this.ownDrafts.values()].some((d) => d.inflight !== null || d.retry !== null || (d.content !== d.base && d.error === null));
  }

  /**
   * Hands over my board edits not saved yet and waits for their answers,
   * with one deadline for every round; a refusal ends the wait as such.
   */
  flushBoardSaves(timeoutMs = BOARD_SAVE_WAIT_MS): Promise<BarrierResult> {
    return this.boardBarrier.wait(timeoutMs);
  }

  /**
   * The navigator's Export (ADR 062): my edits saved first (one deadline),
   * then the board listed under that path now, as saved, into `folder` — a
   * normal file change (a step). Bound to that board's id and content.
   */
  async exportBoard(path: string, format: ExportFormat, folder = "design"): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    if (!this.boardStore) return { ok: false, error: "Design boards aren't available here." };
    if (this.playback.behind) return { ok: false, error: "Not exported: go back to live first." };
    if (this.drive) await this.driveFlush();
    const saved = await this.flushBoardSaves(BOARD_EXPORT_WAIT_MS);
    if (!saved.ok) return { ok: false, error: `Not exported: your latest change to ${path} isn't saved (${saved.message}).` };
    const listed = await this.findBoard(path);
    const rec = listed ? await this.boardStore.read(listed.name) : null;
    if (!listed || !rec) return { ok: false, error: `There's no board named "${boardNameOf(path) ?? path}".` };
    if (rec.id !== listed.id) return { ok: false, error: `Not exported: ${path} isn't the board shown any more.` };
    return this.tools.exportForNavigator({ board: rec.name, format, folder, boardId: rec.id, content: rec.content });
  }

  /** pair.boards, pair.board, pair.board.create, pair.board.export (ADR 062): CLI parity with the Boards pane and Export. */
  private async cliBoards(cmd: string, p: Record<string, unknown>): Promise<PairCliBoards> {
    const store = this.store();
    const text = (k: string) => (typeof p[k] === "string" ? (p[k] as string).trim() : p[k] === undefined || p[k] === null ? "" : String(p[k]).trim());
    if (cmd === "pair.boards") {
      const now = Date.now();
      return { boards: (await store.list()).map((b) => ({ name: b.name, type: b.type, updated_at: b.updatedAt, changed: ago(b.updatedAt, now) })) };
    }
    const name = (boardNameOf(text("name")) ?? text("name")).trim();
    if (!name) throw new PairCliError("BAD_PARAMS", `${cmd} needs name.`);
    if (cmd === "pair.board") {
      const rec = await store.read(name);
      if (!rec) throw new PairCliError("BAD_PARAMS", `There's no board named "${name}".`);
      return { name: rec.name, type: rec.type, text: rec.type === "notes" ? rec.content : describeScene(rec.name, parseScene(rec.content)) };
    }
    if (cmd === "pair.board.create") {
      const type = text("type");
      if (type !== "notes" && type !== "sketch") throw new PairCliError("BAD_PARAMS", "type must be notes or sketch.");
      try {
        const meta = await this.createBoard(name, type);
        return { board: { id: meta.id, name: meta.name, type: meta.type } };
      } catch (e) {
        throw new PairCliError("BAD_PARAMS", e instanceof Error ? e.message : String(e));
      }
    }
    const format = text("format");
    if (!["md", "excalidraw", "svg", "png"].includes(format)) throw new PairCliError("BAD_PARAMS", "format must be md, excalidraw, svg or png.");
    const board = await this.findBoard(`board:${name}`);
    if (board && !exportFormats(board.type).includes(format as ExportFormat)) throw new PairCliError("BAD_PARAMS", board.type === "notes" ? "A Notes board exports as md." : "A Sketch board exports as excalidraw, svg or png.");
    const out = await this.exportBoard(`board:${name}`, format as ExportFormat, text("dir") || "design");
    if (!out.ok) throw new PairCliError("EXPORT_FAILED", out.error);
    return { path: out.path };
  }

  // ---- take the wheel (ADR 055) ----

  /**
   * The navigator asks for the wheel. Rewound, the player goes live first.
   * The agent's step in progress finishes (playing); then the agent is held
   * — its next call neither runs nor returns — and the navigator drives.
   */
  takeWheel(): void {
    // Nobody writes code in a review (ADR 069).
    if (this.wheel !== "agent" || this.disposed || this.review) return;
    if (this.stopping) throw new PairCliError("PAIR_BUSY", "The agent is still stopping; try again in a moment.");
    this.cancelNav();
    if (this.playback.behind) {
      this.playback.live();
      this.cancelReplay();
    }
    this.askHeld = false;
    this.userPaused = false;
    this.tools.holdWheel();
    this.wheel = "handing";
    const seq = ++this.wheelSeq;
    this.applyGate();
    if (this.tools.stepsRunning > 0 && this.router.state !== "asking") this.addTranscript("system", "Handing over after this step…");
    void this.completeHandover(seq);
    this.changed();
  }

  /** "Take it now": the step in progress ends early, interrupted as by a message; the handover still waits for what is in flight. */
  takeWheelNow(): void {
    if (this.wheel !== "handing") return;
    if (this.router.state === "tool") this.router.onUtterance(TAKE_WHEEL_WORDS);
  }

  /**
   * Drives only once nothing of the agent's is under way (review #1, #2, #6):
   * its step has returned (or its question is waiting for an answer), no
   * command or write holds an effect token (a Stop's command included), and
   * every read the engine was allowed has ended. Rechecked after each wait,
   * for this same handover only.
   */
  private async completeHandover(seq: number): Promise<void> {
    const current = () => this.wheel === "handing" && this.wheelSeq === seq && !this.disposed;
    for (;;) {
      if (!current()) return;
      if (this.tools.stepsRunning > 0 && this.router.state !== "asking") await Promise.race([this.tools.whenStepsSettled(), this.nextQuestion()]);
      else if (this.gate.busy) await this.gate.drained();
      else if (this.tools.readsInFlight > 0) await this.tools.whenReadsSettled();
      else break;
    }
    this.startDriving();
  }

  /** Resolves when the agent's question starts waiting for an answer. */
  private nextQuestion(): Promise<void> {
    return new Promise((r) => this.questionWaiters.push(r));
  }

  private startDriving(): void {
    this.wheel = "driving";
    const drive: Drive = { seq: ++this.driveSeq, files: new Map(), timer: null, queue: Promise.resolve(), pending: 0, savedAt: null, error: null, ops: 0, finishing: false };
    this.drive = drive;
    this.deps.voice.cancel();
    this.addTranscript("system", "You have the wheel. The agent waits until you hand it back.");
    this.applyGate();
    this.changed();
    // The board edit that took the wheel is my first change at the wheel (ADR 062).
    if (this.pendingBoardEdit) void this.applyPendingBoardEdit(drive);
  }

  /** Runs `op` after the drive's earlier creates and saves (review #5): one queue per drive. */
  private enqueue<T>(d: Drive, op: () => Promise<T>): Promise<T> {
    const run = d.queue.then(op);
    d.queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /**
   * Opens a workspace file for the navigator to edit (its text as on disk);
   * `create`: a missing one is created empty, in the drive's queue. Confined
   * to the workspace like the agent's tools.
   */
  async driveOpen(path: string, opts: { create?: boolean } = {}): Promise<void> {
    const d = this.drive;
    if (!d) throw new PairCliError("NOT_DRIVING", "Take the wheel first.");
    if (d.finishing) throw new PairCliError("NOT_DRIVING", "You are handing back.");
    if (isBoardPath(path)) {
      // A design board (ADR 062): its text as the board store holds it, bound to its id.
      if (d.files.has(path)) return;
      const rec = this.boardStore ? await this.boardStore.read(path) : null;
      if (!rec) throw new PairCliError("BAD_PARAMS", `There's no board named "${boardNameOf(path)}".`);
      if (this.drive !== d || d.files.has(path)) return;
      d.files.set(path, { path, abs: "", before: rec.content, content: rec.content, saved: rec.content, hash: rec.hash, conflict: false, board: { name: rec.name, id: rec.id, type: rec.type } });
      this.changed();
      return;
    }
    let abs: string;
    try {
      abs = resolveInWorkspace(this.deps.workspace, path);
    } catch (e) {
      throw new PairCliError("BAD_PARAMS", e instanceof PathError ? e.message : String(e));
    }
    const rel = normalizeRel(path);
    if (d.files.has(rel)) return;
    const { port, workspace } = this.deps;
    const file = await port.readFile(workspace, abs);
    if (this.drive !== d || d.files.has(rel)) return;
    if (file !== null) {
      d.files.set(rel, { path: rel, abs, before: file.content, content: file.content, saved: file.content, hash: file.hash, conflict: false });
      this.changed();
      return;
    }
    if (!opts.create) throw new PairCliError("BAD_PARAMS", `${rel} does not exist.`);
    await this.enqueue(d, async () => {
      if (d.files.has(rel)) return;
      const outcome = await port.commitFile(workspace, abs, "", null, this.driveOp(d));
      if (outcome !== "committed") throw new PairCliError("BAD_PARAMS", `Could not create ${rel}: it ${outcome === "conflict" ? "appeared meanwhile" : "was cancelled"}.`);
      const now = await port.readFile(workspace, abs).catch(() => null);
      // Known only once its creation is confirmed: a report never names a file that is not there.
      d.files.set(rel, { path: rel, abs, before: null, content: "", saved: "", hash: now?.content === "" ? now.hash : null, conflict: now?.content !== "" });
      this.timeline.recordNavigatorSave(d.seq, rel, null, "");
      this.filesVersion++;
      this.changed();
    });
  }

  /**
   * The navigator's text for an open file (the editor's, in LF; each line
   * keeps the file's own newline): saved {@link DRIVE_AUTOSAVE_MS} after the
   * typing stops. Frozen while handing back.
   */
  driveEdit(path: string, text: string): void {
    const d = this.drive;
    const f = d?.files.get(isBoardPath(path) ? path : normalizeRel(path));
    if (!d || !f || d.finishing) return;
    // A board is its text as given (a note's LF Markdown, a sketch's scene).
    const content = f.board ? text : restoreEol(f.content, text);
    if (content === f.content) return;
    f.content = content;
    d.timer?.abort();
    const ac = new AbortController();
    d.timer = ac;
    void (this.deps.clock ?? realClock).sleep(DRIVE_AUTOSAVE_MS, ac.signal).then(() => {
      if (!ac.signal.aborted && this.drive === d) void this.driveFlush();
    });
    this.changed();
  }

  /** Saves what the navigator typed now (on a file switch, before a hand back), after what is queued. */
  driveFlush(): Promise<void> {
    const d = this.drive;
    if (!d) return Promise.resolve();
    d.timer?.abort();
    d.timer = null;
    return this.enqueue(d, () => this.saveDrive(d));
  }

  private driveOp(d: Drive): string {
    return `${this.deps.tileId}:${this.mountId}:drive${d.seq}-${++d.ops}`;
  }

  /**
   * Each changed file through the same conditional write as the agent's
   * edits. A save is confirmed only if reading it back gives exactly the
   * bytes written (review #4); otherwise, or when the file changed on disk,
   * it is a conflict: the draft is kept and nothing more is written there
   * until the navigator chooses (see {@link driveResolve}).
   */
  private async saveDrive(d: Drive): Promise<void> {
    const { port, workspace } = this.deps;
    for (const f of d.files.values()) {
      const content = f.content;
      if (content === f.saved || f.conflict) continue;
      d.pending++;
      this.changed();
      if (f.board) {
        try {
          await this.saveDriveBoard(d, f, content);
        } finally {
          d.pending--;
          this.driveError(d);
          this.changed();
        }
        continue;
      }
      try {
        const outcome = await port.commitFile(workspace, f.abs, content, f.hash, this.driveOp(d));
        const now = await port.readFile(workspace, f.abs).catch(() => null);
        if (outcome === "committed" && now?.content === content) this.confirmSave(d, f, content, now.hash);
        else if (outcome === "cancelled") d.error = `Could not save ${f.path}: the save was cancelled.`;
        else f.conflict = true;
      } catch (e) {
        d.error = `Could not save ${f.path}: ${e instanceof Error ? e.message : String(e)}`;
      } finally {
        d.pending--;
        this.driveError(d);
        this.changed();
      }
    }
  }

  /**
   * A board at the wheel (ADR 062): saved through the board store, bound to
   * its id and type, from what it last confirmed. A sketch merges with changes
   * made meanwhile — the committed scene comes back and what I drew since is
   * rebased onto it; a note changed meanwhile is a conflict, as a file's.
   */
  private async saveDriveBoard(d: Drive, f: DriveFile, sent: string): Promise<void> {
    const board = f.board!;
    const out = await this.boardStore!.write(board.name, sent, f.saved, { id: board.id, type: board.type });
    if (out.ok) {
      if (f.content === sent) f.content = out.content;
      else if (board.type === "sketch") f.content = mergeScenes(sent, out.content, f.content);
      this.confirmSave(d, f, out.content, "");
    } else if (out.reason === "conflict") f.conflict = true;
    else d.error = `Could not save ${f.path}: ${out.message}`;
  }

  private confirmSave(d: Drive, f: DriveFile, content: string, hash: string): void {
    f.saved = content;
    f.hash = hash;
    d.savedAt = (this.deps.clock ?? realClock).now();
    d.error = null;
    this.timeline.recordNavigatorSave(d.seq, f.path, f.before, content, f.board?.type);
    if (this.liveDoc?.path === f.path) this.liveDoc = { ...this.liveDoc, content, caret: null, highlight: null };
    this.filesVersion++;
  }

  /** A conflict's message wins over any other save problem. */
  private driveError(d: Drive): void {
    const conflicts = [...d.files.values()].filter((f) => f.conflict).map((f) => f.path);
    if (conflicts.length > 0) d.error = `${conflicts.join(", ")} changed on disk while you drove. Your version is kept in the editor: keep yours (overwrite the disk) or use the disk's.`;
  }

  /** Settles a conflict: write the navigator's version over the disk's, or take the disk's into the editor. */
  async driveResolve(path: string, choice: "mine" | "disk"): Promise<void> {
    const d = this.drive;
    const f = d?.files.get(isBoardPath(path) ? path : normalizeRel(path));
    if (!d || !f) return;
    await this.enqueue(d, async () => {
      const { port, workspace } = this.deps;
      if (f.board) {
        const board = f.board;
        const rec = await this.boardStore!.read(board.name);
        if (rec?.id !== board.id) d.error = `${f.path} was deleted or replaced meanwhile.`;
        else if (choice === "disk") {
          f.content = f.saved = rec.content;
          f.conflict = false;
        } else {
          const out = await this.boardStore!.write(board.name, f.content, null, { id: board.id, type: board.type });
          if (out.ok) {
            f.conflict = false;
            f.content = out.content;
            this.confirmSave(d, f, out.content, "");
          }
        }
        if ([...d.files.values()].every((x) => !x.conflict)) d.error = null;
        this.driveError(d);
        this.filesVersion++;
        this.changed();
        return;
      }
      const now = await port.readFile(workspace, f.abs);
      if (choice === "disk") {
        f.content = now?.content ?? "";
        f.saved = f.content;
        f.hash = now?.hash ?? null;
        f.conflict = false;
      } else {
        const content = f.content;
        const outcome = await port.commitFile(workspace, f.abs, content, now?.hash ?? null, this.driveOp(d));
        const back = await port.readFile(workspace, f.abs).catch(() => null);
        if (outcome === "committed" && back?.content === content) {
          f.conflict = false;
          this.confirmSave(d, f, content, back.hash);
        }
      }
      if ([...d.files.values()].every((x) => !x.conflict)) d.error = null;
      this.driveError(d);
      this.filesVersion++;
      this.changed();
    });
  }

  /** What the agent is told: the files as their saves were confirmed (review #5), and the note. */
  private reportOf(d: Drive, note: string): string {
    const changes = [...d.files.values()].map((f) => ({ path: f.path, before: f.before, after: f.saved ?? f.before ?? "" }));
    return driveReport(changes, note);
  }

  /**
   * Hands the wheel back (ADR 055). Editing freezes, every file's last
   * revision is saved after what is queued (review #3); if a save fails or a
   * file is in conflict, the navigator keeps the wheel and the draft (false).
   * Otherwise the agent's held call is not run and gets the report (idle, it
   * gets a new prompt), calls queued before are not run either, and playback
   * resumes, live (true). While still handing over, it just cancels.
   */
  async handBack(note = ""): Promise<boolean> {
    if (this.wheel === "handing") {
      this.wheel = "agent";
      this.tools.releaseWheel(null);
      this.addTranscript("system", "The agent keeps the wheel.");
      this.applyGate();
      this.changed();
      return true;
    }
    const d = this.drive;
    if (this.wheel !== "driving" || !d || d.finishing) return false;
    d.finishing = true;
    d.timer?.abort();
    this.changed();
    await this.enqueue(d, () => this.saveDrive(d));
    if (this.drive !== d) return false;
    if ([...d.files.values()].some((f) => f.conflict || f.content !== f.saved)) {
      d.finishing = false;
      this.driveError(d);
      d.error ??= "Your edits are not all saved yet; try again.";
      this.changed();
      return false;
    }
    const report = this.reportOf(d, note);
    this.drive = null;
    this.wheel = "agent";
    const n = note.trim();
    this.addTranscript("navigator", n ? `Handed back: ${n}` : "Handed back the wheel.");
    if (n) this.timeline.record({ kind: "navigator", text: n });
    this.userPaused = false;
    if (!report) this.tools.releaseWheel(null);
    else if (this.turnActive && this.router.state === "asking") {
      // The question gets the report; calls queued behind it are stale (review #7).
      this.tools.releaseWheel(null, true);
      this.router.onUtterance(`I took the wheel instead of answering. ${report}`);
    } else if (this.turnActive) {
      this.pendingReport = report;
      this.tools.releaseWheel(notRunResult(report));
    } else {
      this.tools.releaseWheel(null);
      this.router.turnStarted();
      this.undelivered = report;
      this.send("");
    }
    this.applyGate();
    this.changed();
    return true;
  }

  /**
   * The drive ends without a hand back (Stop, the tile closing): editing
   * stops, the last edits are saved after what is queued, and only what was
   * confirmed is reported with the next message — which waits for it (review #5).
   */
  private endDriveUntold(): void {
    const d = this.drive;
    this.wheel = "agent";
    this.drive = null;
    this.tools.releaseWheel(null);
    if (!d) return;
    d.finishing = true;
    d.timer?.abort();
    const final: Promise<void> = this.enqueue(d, () => this.saveDrive(d)).then(() => {
      const report = this.reportOf(d, "");
      if (report) {
        this.undelivered = report;
        this.persistAndChange(true);
      }
    });
    const fence: Promise<void> = final.finally(() => {
      if (this.driveFinal === fence) this.driveFinal = null;
    });
    this.driveFinal = fence;
  }

  // ---- engine side ----

  private send(message: string): void {
    if (this.disposed) return;
    // A drive ended by Stop or close is still saving: its report goes first, once known (review #5).
    if (this.driveFinal) {
      const fence = this.driveFinal;
      void fence.then(() => this.send(message));
      return;
    }
    // The navigator's drive the agent has not heard of goes first (ADR 055).
    const report = this.undelivered;
    if (report !== null) {
      this.undelivered = null;
      message = message ? `${handBackPrompt(report)}\n\n${message}` : handBackPrompt(report);
      this.persistAndChange(true);
    }
    // Every prompt carries a short list of the folder's boards (ADR 062).
    const boards = boardListNote(this.boards, Date.now());
    if (boards) message = message ? `${message}\n\n${boards}` : boards;
    const prompt = this.switchedIn ? `${SWITCH_PROMPT_NOTE}\n\n${message}` : message;
    if (this.switchedIn) {
      this.switchedIn = false;
      this.persistAndChange(true);
    }
    const seq = ++this.turnSeq;
    this.stopped = false;
    this.turnActive = true;
    this.setStatus("thinking");
    this.applyGate();
    this.changed();
    this.deps.port
      .send(this.deps.tileId, { mountId: this.mountId, cwd: this.deps.workspace, model: this.model, prompt, sessionId: this.sessionId, cliCommand: this.deps.cliCommand ?? null, ...(this.review ? { review: true } : {}) })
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
    if (this.review) return this.review.call(call.name, a);
    const s = (k: string) => String(a[k] ?? "");
    const title = typeof a.title === "string" && a.title.trim() ? a.title : undefined;
    switch (call.name) {
      case "say":
        return this.tools.say({ text: s("text") });
      case "type_code":
        return this.tools.typeCode({ path: s("path"), code: s("code"), explanation: s("explanation"), mode: a.mode === "append" ? "append" : "overwrite", title });
      case "replace_code":
        return this.tools.replaceCode({ path: s("path"), find: s("find"), replace: s("replace"), explanation: s("explanation"), title });
      case "run_command":
        return this.tools.runCommand({ command: s("command"), explanation: s("explanation") });
      case "ask_navigator":
        return this.tools.askNavigator({ question: s("question") });
      case "delete_file":
        return this.tools.deleteFile({ path: s("path"), explanation: s("explanation"), title });
      case "show_file": {
        const n = (k: string) => (a[k] === undefined || a[k] === null || a[k] === "" ? undefined : Number(a[k]));
        return this.tools.showFile({ path: s("path"), startLine: n("start_line"), endLine: n("end_line"), explanation: s("explanation") });
      }
      // Design boards (ADR 062).
      case "create_board":
        return this.tools.createBoard({ name: s("name"), type: a.type as BoardType, explanation: s("explanation") });
      case "list_boards":
        return this.tools.listBoards();
      case "read_board": {
        // A sketch's PNG goes to the engine with the text (the Copilot SDK takes images).
        const out = await this.tools.readBoardRich({ board: s("board") });
        return richToolResult(out.text, out.image);
      }
      case "draw_on_board":
        return this.tools.drawOnBoard({
          board: s("board"),
          explanation: s("explanation"),
          title,
          ...(typeof a.mermaid === "string" && a.mermaid.trim() ? { mermaid: a.mermaid } : {}),
          ...(Array.isArray(a.elements) ? { elements: a.elements as PrimitiveSpec[] } : {}),
          ...(Array.isArray(a.components) ? { components: a.components as ComponentSpec[] } : {}),
        });
      case "update_board_elements":
        return this.tools.updateBoardElements({ board: s("board"), explanation: s("explanation"), title, changes: Array.isArray(a.changes) ? (a.changes as ElementChange[]) : [] });
      case "delete_board_elements":
        return this.tools.deleteBoardElements({ board: s("board"), explanation: s("explanation"), title, ids: Array.isArray(a.ids) ? a.ids.map(String) : [] });
      case "show_board": {
        const r = a.region as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | undefined;
        const region = r && typeof r === "object" ? { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) } : undefined;
        return this.tools.showBoard({ board: s("board"), ...(Array.isArray(a.ids) ? { ids: a.ids.map(String) } : {}), ...(region ? { region } : {}), explanation: s("explanation") });
      }
      case "export_board":
        return this.tools.exportBoard({ board: s("board"), format: s("format") as ExportFormat, ...(s("folder").trim() ? { folder: s("folder") } : {}), explanation: s("explanation") });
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
        if (event.readId) {
          this.tools.readStarted(event.readId);
          this.readsShown.set(event.readId, { ...waitLabel(event.text), since: (this.deps.clock ?? realClock).now() });
          // Web, MCP and sub-agent tools are steps on the timeline, with what they were asked (ADR 057).
          if (event.tool && STEP_TOOLS(event.tool)) {
            this.toolSteps.set(event.readId, { tool: event.tool, text: event.text });
            this.timeline.record({ kind: "tool", id: event.readId, tool: event.tool, text: event.text, args: event.args ?? "" });
          }
        }
        this.addTranscript("tool", event.text);
        this.addToolCall({ tool: "note", result: event.text });
        this.changed();
        return;
      case "error":
        this.addTranscript("system", `Agent error: ${event.message}`);
        return;
      case "reasoning": {
        // Deltas extend the block they belong to; a full block replaces it.
        const id = event.id ?? "";
        const prior = this.reasoning?.id === id ? this.reasoning.text : "";
        this.reasoning = { id, text: event.delta ? prior + event.text : event.text };
        if (this.status === "thinking") this.changed();
        return;
      }
      case "tool_end": {
        this.tools.readEnded(event.callId);
        this.tools.shellEnded(event.callId, event.success !== false);
        const step = this.toolSteps.get(event.callId);
        if (step) {
          this.toolSteps.delete(event.callId);
          const result = truncate(event.result ?? "", TOOL_RESULT_LIMIT);
          this.timeline.record({ kind: "tool_end", id: event.callId, success: event.success !== false, result });
          this.addToolCall({ tool: step.tool, target: step.text, result });
        }
        this.readsShown.delete(event.callId);
        this.changed();
        return;
      }
      case "tool_output":
        this.tools.shellOutput(event.callId, event.text);
        return;
      case "idle":
        this.tools.clearReads();
        this.tools.endShells();
        this.readsShown.clear();
        if (this.turnActive) this.endTurn();
        return;
    }
  }

  private endTurn(): void {
    this.turnActive = false;
    this.applyGate();
    this.waitingQuestion = null;
    // A hand back no call took: the agent hears of it with the next prompt, sent now if no message is queued.
    if (this.tools.dropWheelAnswer() && this.pendingReport !== null) this.undelivered = this.pendingReport;
    this.pendingReport = null;
    this.router.turnEnded();
    // A message queued while the turn wound down starts the next one.
    if (this.router.state === "idle") this.status = "idle";
    if (this.undelivered !== null && this.router.state === "idle" && !this.disposed) {
      this.router.turnStarted();
      this.send("");
    }
    this.flushAppPrompts();
    this.changed();
  }

  private addToolCall(entry: Omit<ToolCallEntry, "id">): void {
    this.toolCalls = [...this.toolCalls, { id: ++this.toolSeq, ...entry }].slice(-TOOL_CALL_LIMIT);
  }

  /** Every frame the tile shows goes on the timeline, so the player can replay it. Returns its time. */
  private record(msg: PairUiEvent): number | undefined {
    const tl = this.timeline;
    const input = editorInput(msg);
    if (input) return tl.record(input);
    switch (msg.type) {
      case "sentence_start":
        return tl.record(msg.reasoning ? { kind: "sentence", text: msg.text, reasoning: true } : { kind: "sentence", text: msg.text });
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
        this.lastAction = lastActionLabel(msg.tool, msg.target, msg.result);
        return undefined;
      case "edit_chapter": {
        const { type: _type, ...info } = msg;
        return tl.record({ kind: "chapter", ...info });
      }
      case "edit_phase":
        return tl.record(msg.ms === undefined ? { kind: "phase", phase: msg.phase } : { kind: "phase", phase: msg.phase, ms: msg.ms });
      case "file_changed": {
        // A command's change comes without its before: the content the timeline last knew, so its marks are right.
        const before = msg.before ?? (tl.hasFile(msg.path) ? tl.fileAt(msg.path, tl.now()) : null);
        tl.recordFileChange(msg.path, before, msg.after, msg.title);
        if (this.liveDoc?.path === msg.path) this.liveDoc = { ...this.liveDoc, content: msg.after, caret: null, highlight: null };
        return tl.now();
      }
      case "board_show":
        return tl.record({ kind: "point", path: msg.path, ...(msg.ids ? { ids: msg.ids } : {}), ...(msg.region ? { region: msg.region } : {}) });
      case "tool_step":
        return msg.phase === "start" ? tl.record({ kind: "tool", id: msg.id, tool: msg.tool, text: msg.label, args: msg.args }) : tl.record({ kind: "tool_end", id: msg.id, success: true, result: truncate(msg.result, TOOL_RESULT_LIMIT) });
      case "file_deleted": {
        // Staged: its card already opened the step over the file; it only goes now.
        if (msg.staged) tl.recordRemoved(msg.path);
        else {
          // What it held: as the tool said, else the content the timeline last knew.
          const before = msg.before ?? (tl.hasFile(msg.path) ? tl.fileAt(msg.path, tl.now()) : null);
          tl.recordFileDelete(msg.path, before, msg.title);
        }
        if (this.liveDoc?.path === msg.path) this.liveDoc = null;
        return tl.now();
      }
    }
    return undefined;
  }

  private onUi(msg: PairUiEvent): void {
    const tau = this.record(msg) ?? this.timeline.now();
    this.deps.trace?.({ ...msg, tau });
    // The live view and replay share one reducer (review #8).
    const input = editorInput(msg);
    if (input && (SNAPSHOT_INPUTS.has(input.kind) || this.liveDoc?.path === input.path)) {
      this.liveDoc = applyEditor(this.liveDoc ?? { path: input.path, content: "", caret: null, highlight: null }, input);
    }
    switch (msg.type) {
      case "work_files":
        this.editing = msg.editing;
        this.unfinished = msg.unfinished;
        break;
      case "term_start":
        this.commandRun = { command: msg.command, since: (this.deps.clock ?? realClock).now() };
        this.terminal = capTerminal([...this.terminal, { id: msg.id, command: msg.command, output: "", code: null, done: false, timedOut: false, killed: false }]);
        break;
      case "term_data":
        this.terminal = capTerminal(this.terminal.map((r) => (r.id === msg.id ? { ...r, output: r.output + msg.data } : r)));
        break;
      case "term_exit":
        this.commandRun = null;
        this.terminal = this.terminal.map((r) => (r.id === msg.id ? { ...r, code: msg.code, done: true, timedOut: msg.timedOut, killed: msg.killed } : r));
        break;
      case "waiting_for_navigator":
        this.waitingQuestion = msg.question;
        // A handover waits for the question to wait (review #6).
        for (const w of this.questionWaiters.splice(0)) w();
        break;
      case "tool_result":
        // One call runs at a time: whatever was asked is answered.
        this.waitingQuestion = null;
        break;
      case "speech_stop":
        this.deps.voice.cancel();
        break;
      case "editor_open":
        if (isBoardPath(msg.path)) this.docBoard = { path: msg.path, ...(msg.boardId ? { id: msg.boardId } : {}), ...(msg.boardType ? { type: msg.boardType } : {}) };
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
      deletePath: (abs) => port.deletePath(workspace, abs),
      ...(this.deps.boards ? { writeBinary: (abs: string, base64: string) => this.deps.boards!.writeBinaryFile(workspace, abs, base64) } : {}),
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
      pauseMs: this.settings.pauseMs,
      changePauseMs: this.settings.changePauseMs,
      commandTimeoutMs: this.settings.commandTimeoutMs,
      narrateFirst: this.settings.narrateFirst,
      followFile: this.settings.followFile,
      followScroll: this.settings.followScroll,
      playSpeed: this.playback.speed,
      handBack: this.undelivered,
      ...(this.review ? { review: this.review.config } : this.deps.initial?.review ? { review: this.deps.initial.review } : {}),
    }, urgent);
    this.changed();
  }

  private changed(): void {
    if (!this.disposed) this.deps.onChange?.(this.snapshot());
  }
}

/** The tools shown as their own steps (ADR 057): web, MCP and sub-agents (reads and the shell show otherwise). */
function STEP_TOOLS(tool: string): boolean {
  return tool === "web_fetch" || tool === "web_search" || tool === "mcp" || tool.startsWith("mcp:") || tool === "task" || tool.endsWith("_agent") || tool === "list_agents";
}

/** How much of a tool's result the timeline keeps. */
export const TOOL_RESULT_LIMIT = 2_000;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The player's and the ask box's commands, refused while the navigator has the wheel (ADR 055). */
const PLAYER_CMDS = new Set(["pair.say", "pair.pause", "pair.resume", "pair.seek", "pair.live", "pair.speed"]);

function clampTimeout(ms: number): number {
  return Number.isFinite(ms) ? Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(MIN_COMMAND_TIMEOUT_MS, Math.round(ms))) : COMMAND_TIMEOUT_MS;
}

function clampPause(ms: number): number {
  return Number.isFinite(ms) ? Math.min(MAX_PAUSE_MS, Math.max(0, Math.round(ms))) : DEFAULT_PAUSE_MS;
}

/** A CLI value as a whole number (values arrive as text), else NaN. */
function wholeNumber(v: unknown): number {
  if (typeof v === "number") return v;
  return /^\s*[-+]?\d+\s*$/.test(String(v ?? "")) ? Number(v) : NaN;
}

const SNAPSHOT_INPUTS = new Set(["open", "saved", "rollback", "scene"]);

/** A UI event's editor frame, as the timeline records it (null: not an editor frame). */
export function editorInput(msg: PairUiEvent): EditorInput | null {
  switch (msg.type) {
    case "editor_open": {
      const board = msg.boardType ? { boardType: msg.boardType } : {};
      return msg.original === undefined ? { kind: "open", path: msg.path, content: msg.content, ...board } : { kind: "open", path: msg.path, content: msg.content, original: msg.original, ...board };
    }
    case "editor_scene":
      return { kind: "scene", path: msg.path, content: msg.content, ...(msg.focus ? { focus: msg.focus } : {}) };
    case "editor_label":
      return { kind: "label", path: msg.path, id: msg.id, text: msg.text };
    case "editor_saved":
      return { kind: "saved", path: msg.path, content: msg.content };
    case "editor_rollback":
      return { kind: "rollback", path: msg.path, content: msg.content };
    case "editor_insert":
      return { kind: "insert", path: msg.path, at: msg.at, text: msg.text };
    case "editor_delete":
      return { kind: "delete", path: msg.path, from: msg.from, to: msg.to };
    case "editor_highlight":
      return { kind: "highlight", path: msg.path, from: msg.from, to: msg.to };
    case "editor_focus":
      return { kind: "focus", path: msg.path, startLine: msg.startLine, endLine: msg.endLine };
    default:
      return null;
  }
}
