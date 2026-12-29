/**
 * The Pair Pilot tile's panels (ADR 051, ADR 052): start screen, file tabs,
 * live editor, the right rail and its Chat / Tools / Settings panes, and the
 * ask box. Presentational only; the tile owns the controller and passes
 * snapshots and callbacks in.
 */
import { forwardRef, useCallback, useEffect, useRef, useState } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import {
  ArrowUturnRightIcon,
  ChatBubbleLeftRightIcon,
  ClipboardDocumentCheckIcon,
  CodeBracketIcon,
  Cog6ToothIcon,
  CommandLineIcon,
  FolderIcon,
  PaperAirplaneIcon,
  PlayIcon,
  QueueListIcon,
  SpeakerWaveIcon,
  SpeakerXMarkIcon,
  StopIcon,
  ExclamationTriangleIcon,
  XMarkIcon,
  KeyIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import type { LiveDoc, PairSnapshot, TermRun, ToolCallEntry } from "../../domain/pair-pilot/controller";
import { MAX_CAPTION_SIZE, MIN_CAPTION_SIZE, baseSpeed, type PaneId } from "../../domain/pair-pilot/view";
import { formatClock } from "../../domain/pair-pilot/timeline";
import { MAX_RATE, MIN_RATE, voiceQuality } from "../../domain/pair-pilot/speech";
import { MAX_PAUSE_MS } from "../../domain/pair-pilot/controller";
import type { LineChange } from "../../domain/pair-pilot/diff";
import { MAX_SPEED, MIN_SPEED } from "../../domain/pair-pilot/pacing";
import type { TranscriptEntry } from "../../domain/pair-pilot/types";
import { detectLanguage } from "../../domain/tile-config";
import { lfOffset, rawSlice, toLf } from "../../domain/pair-pilot/eol";
import { keyEditFor, type KeyEdit } from "../../domain/pair-pilot/board-edits";

const btn: React.CSSProperties = {
  background: "#313244",
  border: "1px solid #45475a",
  borderRadius: 4,
  color: "#cdd6f4",
  cursor: "pointer",
  fontSize: 11,
  padding: "2px 8px",
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
};
const icon = { width: 13, height: 13 };
const select: React.CSSProperties = { background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, fontSize: 11, maxWidth: 160 };

export function ModelSelect({ models, value, onChange, testId }: { models: string[]; value: string; onChange(model: string): void; testId: string }) {
  const options = models.includes(value) ? models : [value, ...models];
  return (
    <select data-testid={testId} aria-label="Model" value={value} onChange={(e) => onChange(e.target.value)} style={select}>
      {options.map((m) => (
        <option key={m} value={m}>
          {m}
        </option>
      ))}
    </select>
  );
}

export function StartScreen(props: {
  workspace: string;
  models: string[];
  model: string;
  modelsError: string | null;
  task: string;
  onTask(task: string): void;
  onModel(model: string): void;
  onStart(): void;
}) {
  return (
    <div data-testid="pp-start-screen" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 10, color: "#cdd6f4", maxWidth: 640 }}>
      <div style={{ fontSize: 14, fontWeight: 600 }}>Pair Pilot</div>
      <div style={{ fontSize: 11, color: "#a6adc8" }}>
        The agent drives: it types code at human pace and explains each step aloud. You navigate: type into the ask box (or dictate into it with your dictation tool) to pause or interrupt it.
      </div>
      <div style={{ fontSize: 11, color: "#6c7086" }}>
        Workspace: <span data-testid="pp-workspace">{props.workspace}</span>
      </div>
      <textarea
        data-testid="pp-task"
        aria-label="Task"
        placeholder="What should we build?"
        value={props.task}
        onChange={(e) => props.onTask(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && props.task.trim()) props.onStart();
        }}
        rows={4}
        style={{ background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, padding: 8, fontSize: 12, resize: "vertical" }}
      />
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <label style={{ fontSize: 11, color: "#a6adc8" }}>Model</label>
        <ModelSelect testId="pp-model" models={props.models} value={props.model} onChange={props.onModel} />
        <button data-testid="pp-start" style={{ ...btn, background: "#89b4fa", color: "#11111b" }} disabled={!props.task.trim()} onClick={props.onStart}>
          <PlayIcon style={icon} /> Start
        </button>
      </div>
      {props.modelsError && (
        <div data-testid="pp-models-error" style={{ fontSize: 11, color: "#f38ba8" }}>
          <ExclamationTriangleIcon style={icon} /> {props.modelsError}
        </div>
      )}
    </div>
  );
}

/** A PR's review (ADR 069) has its own pane, and no boards. */
const REVIEW_ENTRY = { id: "review" as const, label: "Review", Icon: ClipboardDocumentCheckIcon };
const RAIL: Array<{ id: PaneId; label: string; Icon: typeof ChatBubbleLeftRightIcon }> = [
  { id: "changes", label: "Changes", Icon: QueueListIcon },
  { id: "files", label: "Files", Icon: FolderIcon },
  { id: "boards", label: "Boards", Icon: Squares2X2Icon },
  { id: "chat", label: "Chat", Icon: ChatBubbleLeftRightIcon },
  { id: "tools", label: "Tools", Icon: CommandLineIcon },
  { id: "settings", label: "Settings", Icon: Cog6ToothIcon },
  { id: "shortcuts", label: "Shortcuts", Icon: KeyIcon },
];

/** The collapsed right rail: Changes, Files (ADR 061), Boards (ADR 062), Chat, Tools, Settings and Shortcuts; `hint` adds each pane's key to its tooltip. */
export function Rail({ open, onToggle, hint, review = false }: { open: PaneId | null; onToggle(pane: PaneId): void; hint?(pane: PaneId, label: string): string; review?: boolean }) {
  return (
    <div data-testid="pp-rail" style={{ width: 32, flexShrink: 0, borderLeft: "1px solid #313244", background: "#181825", display: "flex", flexDirection: "column", alignItems: "center", gap: 8, paddingTop: 8 }}>
      {(review ? [REVIEW_ENTRY, ...RAIL.filter((r) => r.id !== "boards")] : RAIL).map(({ id, label, Icon }) => (
        <button
          key={id}
          data-testid={`pp-rail-${id}`}
          aria-label={label}
          aria-pressed={open === id}
          title={hint ? hint(id, label) : label}
          onClick={() => onToggle(id)}
          style={{ width: 24, height: 24, borderRadius: 4, border: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", background: open === id ? "#45475a" : "#2a2b3d", color: open === id ? "#cdd6f4" : "#7f849c" }}
        >
          <Icon style={{ width: 15, height: 15 }} />
        </button>
      ))}
    </div>
  );
}

/** The open pane: in the row (the editor narrows), or over the editor in a narrow tile. */
export function Pane({ id, overlay, children }: { id: PaneId; overlay: boolean; children: React.ReactNode }) {
  return (
    <div
      data-testid="pp-pane"
      data-pane={id}
      data-overlay={overlay ? "true" : "false"}
      data-pp-keep-focus
      style={{
        width: overlay ? "min(300px, 85%)" : 300,
        flexShrink: 0,
        borderLeft: "1px solid #313244",
        background: "#181825",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        ...(overlay ? { position: "absolute", top: 0, bottom: 0, right: 32, zIndex: 6, boxShadow: "-6px 0 18px #000a" } : {}),
      }}
    >
      <div style={{ padding: "6px 8px 4px", color: "#7f849c", fontSize: 10, letterSpacing: "0.1em", textTransform: "uppercase" }}>{RAIL.find((r) => r.id === id)?.label}</div>
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>{children}</div>
    </div>
  );
}

/** A voice in the picker and the lab: its id, its name with its quality, and its language. */
export interface VoiceOption {
  id: string;
  name: string;
  lang: string;
}

export interface SettingsPaneProps {
  snapshot: PairSnapshot;
  models: string[];
  voices: VoiceOption[];
  /** The chosen voice's id. */
  voice: string | null;
  rate: number;
  /** The native voice is speaking (macOS); else the WebView's. */
  engine: "native" | "webview";
  onSpeed(speed: number): void;
  onMute(muted: boolean): void;
  onVoice(voiceId: string): void;
  onRate(rate: number): void;
  /** The font size (px) of the agent's words in the strip above the player. */
  captionSize: number;
  onCaptionSize(px: number): void;
  onModel(model: string): void;
  onPauseMs(ms: number): void;
  onChangePauseMs(ms: number): void;
  onCommandTimeoutMs(ms: number): void;
  onNarrateFirst(on: boolean): void;
  /** The voice lab: play `text` in a voice at a rate, or stop. `labPlaying`: the voice playing now. */
  onLabPlay(voiceId: string, text: string, rate: number): void;
  onLabStop(): void;
  labPlaying: string | null;
}

const QUALITY_BADGE: Record<string, { label: string; color: string } | undefined> = {
  premium: { label: "Premium", color: "#cba6f7" },
  enhanced: { label: "Enhanced", color: "#89b4fa" },
};

export const LAB_SAMPLE = "I'm adding a check for multiples of fifteen first, so FizzBuzz wins over Fizz and Buzz. Then we'll run the tests.";

/** The voice lab (ADR 054): the same sentence in each voice, to compare them. */
export function VoiceLab(p: { voices: VoiceOption[]; playing: string | null; onPlay(voiceId: string, text: string, rate: number): void; onStop(): void }) {
  const [text, setText] = useState(LAB_SAMPLE);
  const [rate, setRate] = useState(1);
  const [english, setEnglish] = useState(true);
  const shown = p.voices.filter((v) => !english || /^en/i.test(v.lang));
  return (
    <div data-testid="pp-voice-lab" style={{ display: "flex", flexDirection: "column", gap: 6, borderTop: "1px solid #313244", paddingTop: 8 }}>
      <div style={{ color: "#a6adc8", fontSize: 11, fontWeight: 600 }}>Voice lab</div>
      <textarea data-testid="pp-lab-text" aria-label="Sample sentence" value={text} onChange={(e) => setText(e.target.value)} rows={3} style={{ background: "#11111b", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, fontSize: 11, padding: 4, resize: "vertical" }} />
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "#a6adc8" }}>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          Rate <span data-testid="pp-lab-rate-value">{rate.toFixed(2)}</span>
          <input data-testid="pp-lab-rate" aria-label="Lab rate" type="range" min={MIN_RATE} max={MAX_RATE} step={0.05} value={rate} onChange={(e) => setRate(Number(e.target.value))} />
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
          <input data-testid="pp-lab-english" type="checkbox" checked={english} onChange={(e) => setEnglish(e.target.checked)} /> English only
        </label>
        <button data-testid="pp-lab-stop" onClick={p.onStop} disabled={p.playing === null} style={{ ...btn, marginLeft: "auto" }}>
          <StopIcon style={icon} /> Stop
        </button>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 2, maxHeight: 220, overflowY: "auto" }}>
        {shown.length === 0 && <span style={{ color: "#6c7086", fontSize: 11 }}>No voices found.</span>}
        {shown.map((v) => {
          const badge = QUALITY_BADGE[voiceQuality(v.name)];
          return (
            <div key={v.id} data-testid="pp-lab-voice" data-voice={v.id} data-quality={voiceQuality(v.name)} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "#cdd6f4", padding: "2px 0" }}>
              <button data-testid="pp-lab-play" aria-label={`Play ${v.name}`} onClick={() => p.onPlay(v.id, text, rate)} style={{ ...btn, padding: "1px 6px", background: p.playing === v.id ? "#89b4fa" : btn.background, color: p.playing === v.id ? "#11111b" : btn.color }}>
                <PlayIcon style={{ width: 11, height: 11 }} />
              </button>
              <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{v.name}</span>
              {badge && <span style={{ color: badge.color, border: `1px solid ${badge.color}`, borderRadius: 8, padding: "0 5px", fontSize: 9 }}>{badge.label}</span>}
              <span style={{ color: "#6c7086", fontSize: 10 }}>{v.lang}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Voice (Premium first), speech rate, mute, the edit transitions, the agent text size, base typing speed (what 1× means), model and the voice lab. */
export function SettingsPane(p: SettingsPaneProps) {
  const s = p.snapshot;
  const row: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: "#a6adc8" };
  const pauseMs = s.settings.pauseMs ?? 1200;
  const changePauseMs = s.settings.changePauseMs ?? 800;
  const timeoutS = Math.round((s.settings.commandTimeoutMs ?? 120_000) / 1000);
  return (
    <div data-testid="pp-settings" style={{ display: "flex", flexDirection: "column", gap: 12, padding: 8, overflowY: "auto" }}>
      <label style={row}>
        <span>
          Voice <span data-testid="pp-voice-engine" style={{ color: "#6c7086" }}>({p.engine === "native" ? "macOS voices" : "browser voices"})</span>
        </span>
        <select data-testid="pp-voice" aria-label="Voice" value={p.voice ?? ""} onChange={(e) => p.onVoice(e.target.value)} style={select}>
          {p.voices.length === 0 && <option value="">Default voice</option>}
          {p.voices.map((v) => (
            <option key={v.id} value={v.id} data-quality={voiceQuality(v.name)}>
              {v.name}
            </option>
          ))}
        </select>
      </label>
      <label style={row}>
        Speech rate
        <input data-testid="pp-rate" aria-label="Speech rate" type="range" min={MIN_RATE} max={MAX_RATE} step={0.05} value={p.rate} onChange={(e) => p.onRate(Number(e.target.value))} />
      </label>
      <div style={row}>
        Voice output
        <button data-testid="pp-mute" aria-pressed={s.settings.muted} style={{ ...btn, alignSelf: "flex-start" }} onClick={() => p.onMute(!s.settings.muted)}>
          {s.settings.muted ? <SpeakerXMarkIcon style={icon} /> : <SpeakerWaveIcon style={icon} />}
          {s.settings.muted ? "Muted" : "Voice on"}
        </button>
      </div>
      <label style={row}>
        <span>
          Pause between edits: <span data-testid="pp-pause-value">{(pauseMs / 1000).toFixed(1)}</span> s
        </span>
        <input data-testid="pp-pause" aria-label="Pause between edits" type="range" min={0} max={MAX_PAUSE_MS} step={100} value={pauseMs} onChange={(e) => p.onPauseMs(Number(e.target.value))} />
      </label>
      <label style={row}>
        <span>
          Pause between changes: <span data-testid="pp-change-pause-value">{(changePauseMs / 1000).toFixed(1)}</span> s
        </span>
        <input data-testid="pp-change-pause" aria-label="Pause between changes" title="Within one edit: how long to stay on each change before moving to the next" type="range" min={0} max={MAX_PAUSE_MS} step={100} value={changePauseMs} onChange={(e) => p.onChangePauseMs(Number(e.target.value))} />
      </label>
      <label style={row}>
        <span>
          Command time limit: <span data-testid="pp-command-timeout-value">{formatClock(timeoutS * 1000)}</span>
        </span>
        <input data-testid="pp-command-timeout" aria-label="Command time limit" title="How long a command the agent runs may take before it is stopped (10 s – 30 min)" type="range" min={10} max={1800} step={10} value={timeoutS} onChange={(e) => p.onCommandTimeoutMs(Number(e.target.value) * 1000)} />
      </label>
      <label style={{ ...row, flexDirection: "row", alignItems: "center", gap: 6 }}>
        <input data-testid="pp-narrate-first" type="checkbox" checked={s.settings.narrateFirst !== false} onChange={(e) => p.onNarrateFirst(e.target.checked)} />
        Narrate before typing
      </label>
      <label style={row}>
        <span>
          Agent text size: <span data-testid="pp-caption-size-value">{p.captionSize}</span> px
        </span>
        <input data-testid="pp-caption-size" aria-label="Agent text size" title="The size of what the agent says, thinks and asks, in the strip above the player" type="range" min={MIN_CAPTION_SIZE} max={MAX_CAPTION_SIZE} step={1} value={p.captionSize} onChange={(e) => p.onCaptionSize(Number(e.target.value))} />
      </label>
      <label style={row}>
        <span>
          Base typing speed (1×): <span data-testid="pp-base-speed-value">{baseSpeed(s.settings.speed)}</span> chars/s
        </span>
        <input
          data-testid="pp-base-speed"
          aria-label="Base typing speed"
          type="range"
          min={MIN_SPEED}
          max={MAX_SPEED}
          value={baseSpeed(s.settings.speed)}
          onChange={(e) => p.onSpeed(Number(e.target.value))}
        />
      </label>
      <label style={row}>
        Model
        <ModelSelect testId="pp-settings-model" models={p.models} value={s.model} onChange={p.onModel} />
      </label>
      <VoiceLab voices={p.voices} playing={p.labPlaying} onPlay={p.onLabPlay} onStop={p.onLabStop} />
    </div>
  );
}

/** The terminal's output and the tool calls so far, with their results. */
export function ToolsPane({ runs, calls }: { runs: TermRun[]; calls: ToolCallEntry[] }) {
  return (
    <div data-testid="pp-tools" style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
      <TerminalPanel runs={runs} />
      <div style={{ padding: "6px 8px 2px", color: "#7f849c", fontSize: 10, letterSpacing: "0.1em" }}>TOOL CALLS</div>
      <div style={{ flex: 1, overflowY: "auto", padding: "0 8px 8px", display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
        {calls.length === 0 && <span style={{ color: "#6c7086" }}>The agent&apos;s tool calls show here.</span>}
        {calls.map((c) => (
          <div key={c.id} data-testid="pp-tool-call" data-tool={c.tool} title={c.result} style={{ color: "#a6adc8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            <strong style={{ color: "#cdd6f4", fontFamily: "ui-monospace, monospace" }}>{c.tool}</strong>
            {c.target ? ` ${c.target}` : ""} → {c.result.split("\n")[0]}
          </div>
        ))}
      </div>
    </div>
  );
}

type MonacoEditor = Parameters<OnMount>[0];
type Monaco = Parameters<OnMount>[1];

/** A selection in the editor: 1-based lines, the end line excluding a selection that stops at its column 1. */
export interface EditorSelection {
  startLine: number;
  endLine: number;
  /** The exact text, newlines as in the file. */
  text: string;
  /** What `selectionContext` said when it was made (its file and playhead). */
  path?: string;
  agoMs?: number;
  current?: boolean;
}

/** Where a selection is being made: the file shown and how far behind live. Null: nothing to select from. */
export type SelectionContext = { path: string; agoMs: number; current?: boolean } | null;

/** How long a scroll counts as yours after a wheel, a key or the scrollbar (smooth scrolling included). */
const USER_SCROLL_MS = 600;

/** Keys that scroll a read-only editor. */
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"]);

/** How long after the last selection change (a drag, a double or triple click, shift+arrows) it becomes a chip. */
export const SELECTION_SETTLE_MS = 300;

/** The smallest single edit turning `from` into `to`: common prefix and suffix kept. */
export function minimalEdit(from: string, to: string): { start: number; end: number; text: string } | null {
  if (from === to) return null;
  let start = 0;
  const max = Math.min(from.length, to.length);
  while (start < max && from[start] === to[start]) start++;
  let tail = 0;
  while (tail < max - start && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++;
  return { start, end: from.length - tail, text: to.slice(start, to.length - tail) };
}

/**
 * The read-only editor; when showing the agent's file it marks its caret and
 * highlight. Content changes are applied as minimal model edits, so a
 * selection survives the agent typing; the caret is kept clear of the
 * `obscuredBottom` pixels the subtitles cover; settled non-empty selections
 * are reported through `onSelect`.
 */
export function PairEditor({
  path,
  content,
  live,
  scope = "pair-pilot",
  obscuredBottom = 0,
  obscuredBand = null,
  onSelect,
  visibleLinesRef,
  selectionContext,
  flushSelectionRef,
  changes = null,
  markMode = "marks",
  typingLine = null,
  outline = null,
  changeNavRef,
  autoScroll = true,
  onUserScroll,
  jumpRef,
  focusRef,
  findRef,
  agentLines = null,
  editable = false,
  onEdit,
  language,
  onReadOnlyEdit,
}: {
  path: string | null;
  content: string;
  live: LiveDoc | null;
  scope?: string;
  obscuredBottom?: number;
  /** The card in the middle (px from the editor's top): the agent's caret is kept clear of it. */
  obscuredBand?: { top: number; bottom: number } | null;
  onSelect?(selection: EditorSelection): void;
  /** Set to a reader of the visible line range, while mounted. */
  visibleLinesRef?: { current: (() => { start: number; end: number } | null) | null };
  /** Read when a selection is made, so its chip names that file and moment. */
  selectionContext?(): SelectionContext;
  /** Set to a function returning (and dropping) the selection waiting to settle, for a send. */
  flushSelectionRef?: { current: (() => EditorSelection | null) | null };
  /** The agent's changes against the chosen baseline (ADR 054); recomputed when the file settles. */
  changes?: readonly LineChange[] | null;
  /** Marks (gutter bars, tint, deletions, ruler), the inline diff on top of them, or none. */
  markMode?: "marks" | "inline" | "off";
  /** The line the agent is typing, marked as such until the edit saves. */
  typingLine?: number | null;
  /** The lines the next edit targets, outlined, with the camera moved to them. */
  outline?: { startLine: number; endLine: number } | null;
  /** Set to "go to the next (1) or previous (−1) change"; false when there is none. */
  changeNavRef?: { current: ((dir: 1 | -1) => boolean) | null };
  /** Follow scroll: the editor may scroll with the agent. Off (or paused), nothing moves it but you. */
  autoScroll?: boolean;
  /** You scrolled by hand (wheel, scrollbar, navigation keys); never called for the editor's own reveals. */
  onUserScroll?(): void;
  /** Set to "scroll to the agent now" (Follow scroll clicked on), while mounted. */
  jumpRef?: { current: (() => void) | null };
  /** Set to "focus the editor", while mounted (a keyboard shortcut). */
  focusRef?: { current: (() => void) | null };
  /** Set to "open the find bar in this file", while mounted (Cmd/Ctrl+F). */
  findRef?: { current: (() => void) | null };
  /** Where the agent last worked in this file, when it is not typing (its edit's lines). */
  agentLines?: { startLine: number; endLine: number } | null;
  /** The navigator drives (ADR 055): the editor is theirs to edit. */
  editable?: boolean;
  /** Their edit: the whole text, in LF (never a text the editor was handed). */
  onEdit?(text: string): void;
  /** The editor's language (default: from the path); a Notes board is markdown (ADR 062). */
  language?: string;
  /**
   * A key or paste while the editor is read-only (a Notes board while the
   * agent works, ADR 062): the edit and where (LF offsets). Not set: ignored.
   */
  onReadOnlyEdit?(edit: KeyEdit, sel: { from: number; to: number }): void;
}) {
  const editorRef = useRef<{ editor: MonacoEditor; monaco: Monaco } | null>(null);
  const decorations = useRef<string[]>([]);
  const markIds = useRef<string[]>([]);
  const typingIds = useRef<string[]>([]);
  const zoneIds = useRef<string[]>([]);
  const navLine = useRef<number | null>(null);
  const [mounted, setMounted] = useState(0);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const obscuredRef = useRef(obscuredBottom);
  obscuredRef.current = obscuredBottom;
  const bandRef = useRef(obscuredBand);
  bandRef.current = obscuredBand;
  const autoScrollRef = useRef(autoScroll);
  autoScrollRef.current = autoScroll;
  const pathRef = useRef(path);
  pathRef.current = path;
  /** Your scroll position in each file while the editor does not follow the agent (cleared while it follows). */
  const held = useRef(new Map<string, number>());
  const applying = useRef(false);
  /** When you last used the wheel, a scroll key or the scrollbar. */
  const userInputAt = useRef(-Infinity);
  const onUserScrollRef = useRef(onUserScroll);
  onUserScrollRef.current = onUserScroll;
  const userScrolled = useCallback(() => {
    userInputAt.current = Date.now();
    onUserScrollRef.current?.();
  }, []);
  const contextRef = useRef(selectionContext);
  contextRef.current = selectionContext;
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const onEditRef = useRef(onEdit);
  onEditRef.current = onEdit;
  useEffect(() => {
    editorRef.current?.editor.updateOptions({ readOnly: !editable, domReadOnly: !editable });
  }, [editable, mounted]);
  // The raw text (newlines as in the file); the model holds it in LF.
  const rawRef = useRef(content);
  rawRef.current = content;
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);
  useEffect(() => {
    const m = editorRef.current;
    const model = m?.editor.getModel();
    if (!m || !model) return;
    // Offsets (the caret, highlights) and selected text are in "\n" text; Monaco may default to CRLF.
    if (model.getEOL() !== "\n") model.setEOL(0);
    const edit = minimalEdit(model.getValue(), toLf(content));
    if (edit) {
      const a = model.getPositionAt(edit.start);
      const b = model.getPositionAt(edit.end);
      // Not following: the text may change under you (a seek), but your scroll position is yours.
      // A shorter text clamps it; it comes back when the text is long enough again.
      const key = path ?? "";
      if (!autoScrollRef.current && !held.current.has(key)) held.current.set(key, m.editor.getScrollTop());
      const top = autoScrollRef.current ? undefined : held.current.get(key);
      applying.current = true;
      try {
        model.applyEdits([{ range: new m.monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), text: edit.text, forceMoveMarkers: true }]);
        if (top !== undefined) m.editor.setScrollTop(top);
      } finally {
        applying.current = false;
      }
    }
    if (autoScrollRef.current) held.current.clear();
    const next: Parameters<MonacoEditor["deltaDecorations"]>[1] = [];
    if (live && live.caret !== null && live.caret <= content.length) {
      const pos = model.getPositionAt(lfOffset(content, live.caret));
      next.push({ range: new m.monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column), options: { beforeContentClassName: "pp-agent-caret" } });
      // Only with Follow scroll on and playing: nothing else may move your scroll position.
      if (autoScrollRef.current) {
        m.editor.revealPositionInCenterIfOutsideViewport(pos);
        // Keep the caret above the subtitles.
        const seen = m.editor.getScrolledVisiblePosition(pos);
        const clear = m.editor.getLayoutInfo().height - obscuredRef.current;
        if (seen && seen.top + seen.height > clear) m.editor.setScrollTop(m.editor.getScrollTop() + seen.top + seen.height - clear + 4);
        // And clear of the card in the middle: just above it, or below when there is no room above.
        const band = bandRef.current;
        const at = m.editor.getScrolledVisiblePosition(pos);
        if (band && at && at.top + at.height > band.top - 4 && at.top < band.bottom + 4) {
          const above = band.top - at.height - 8;
          const target = above >= 0 ? above : band.bottom + 8;
          m.editor.setScrollTop(m.editor.getScrollTop() + at.top - target);
        }
      }
    }
    if (live?.highlight) {
      const a = model.getPositionAt(lfOffset(content, live.highlight.from));
      const b = model.getPositionAt(lfOffset(content, live.highlight.to));
      next.push({ range: new m.monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), options: { className: "pp-agent-highlight" } });
    }
    // One dashed box around the target: sides on every line, its top on the first and its bottom on the last.
    if (outline) {
      for (let line = outline.startLine; line <= outline.endLine; line++) {
        const cls = ["pp-target-outline", line === outline.startLine ? "pp-target-first" : "", line === outline.endLine ? "pp-target-last" : ""].filter(Boolean).join(" ");
        next.push({ range: new m.monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className: cls } });
      }
    }
    decorations.current = m.editor.deltaDecorations(decorations.current, next);
  }, [live, content, path, outline]);
  // The camera (ADR 054): a smooth scroll to an edit's target as its card shows.
  const outlineKey = outline ? `${path}:${outline.startLine}-${outline.endLine}` : null;
  useEffect(() => {
    const m = editorRef.current;
    if (!m || !outline || !autoScrollRef.current) return;
    m.editor.revealLinesInCenter?.(outline.startLine, outline.endLine, 0);
    // Right after an open the editor may not have its content or layout yet, and a reveal then is lost:
    // for a moment, bring the lines back into view while they are off screen.
    let tries = 0;
    const timer = setInterval(() => {
      const e = editorRef.current;
      if (!e || !autoScrollRef.current || ++tries > 12) return clearInterval(timer);
      const seen = (e.editor.getVisibleRanges?.() ?? []).some((r) => r.startLineNumber <= outline.startLine && r.endLineNumber >= outline.endLine);
      if (!seen) e.editor.revealLinesInCenter?.(outline.startLine, outline.endLine, 0);
    }, 100);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outlineKey, mounted]);
  // The content can change under a shown outline (a reload of the file, or it arriving after the
  // camera moved): bring the outlined lines back into view when they are off screen.
  useEffect(() => {
    const m = editorRef.current;
    if (!m || !outline || !autoScrollRef.current) return;
    const ranges = m.editor.getVisibleRanges?.() ?? [];
    const seen = ranges.some((r) => r.startLineNumber <= outline.startLine && r.endLineNumber >= outline.endLine);
    if (!seen) m.editor.revealLinesInCenter?.(outline.startLine, outline.endLine, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content]);
  // Back to where the agent is: Follow scroll turned on (or play resumed with it on), or asked for.
  const jump = () => {
    const m = editorRef.current;
    const model = m?.editor.getModel();
    if (!m || !model) return;
    const at = jumpTarget.current;
    if (at.outline) m.editor.revealLinesInCenter?.(at.outline.startLine, at.outline.endLine, 0);
    else if (at.live && at.live.caret !== null && at.live.caret <= at.content.length) m.editor.revealPositionInCenterIfOutsideViewport(model.getPositionAt(lfOffset(at.content, at.live.caret)));
    else if (at.agentLines) m.editor.revealLinesInCenter?.(at.agentLines.startLine, at.agentLines.endLine, 0);
  };
  const jumpTarget = useRef({ outline, live, content, agentLines });
  jumpTarget.current = { outline, live, content, agentLines };
  useEffect(() => {
    if (!jumpRef) return;
    jumpRef.current = jump;
    return () => {
      jumpRef.current = null;
    };
  });
  useEffect(() => {
    if (!focusRef) return;
    focusRef.current = () => editorRef.current?.editor.focus();
    return () => {
      focusRef.current = null;
    };
  });
  useEffect(() => {
    if (!findRef) return;
    findRef.current = () => {
      const editor = editorRef.current?.editor;
      if (!editor) return;
      editor.focus();
      void editor.getAction("actions.find")?.run();
    };
    return () => {
      findRef.current = null;
    };
  });
  const wasAuto = useRef(autoScroll);
  useEffect(() => {
    const turnedOn = autoScroll && !wasAuto.current;
    wasAuto.current = autoScroll;
    if (turnedOn) jump();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoScroll]);
  // The agent's change marks (ADR 054). Applied when they are recomputed (as the file settles);
  // in between, Monaco moves them with the text the agent types.
  useEffect(() => {
    const m = editorRef.current;
    const model = m?.editor.getModel();
    if (!m || !model) return;
    const on = markMode !== "off" && changes !== null;
    m.editor.updateOptions({ glyphMargin: on, lineDecorationsWidth: on ? 8 : 4 });
    const lines = model.getLineCount?.() ?? Math.max(1, toLf(content).split("\n").length);
    const colors = { added: "#a6e3a1", modified: "#f9e2af", deleted: "#f38ba8", nav: "#94e2d5" };
    const removedHover = (removed: readonly string[], label: string) => ({ value: `${label}\n\n\`\`\`\n${removed.join("\n")}\n\`\`\`` });
    const next: Parameters<MonacoEditor["deltaDecorations"]>[1] = [];
    for (const c of on ? changes : []) {
      // The navigator's own changes while driving show in their colour, "You" on hover (ADR 055).
      const nav = c.author === "navigator";
      if (c.kind === "deleted") {
        const line = Math.min(lines, Math.max(1, c.startLine));
        const label = `${nav ? "You removed" : "Removed"} ${c.removed.length} line${c.removed.length === 1 ? "" : "s"}:`;
        next.push({
          range: new m.monaco.Range(line, 1, line, 1),
          options: { glyphMarginClassName: nav ? "pp-mark-deleted pp-mark-deleted-nav" : "pp-mark-deleted", glyphMarginHoverMessage: removedHover(c.removed, label), overviewRuler: { color: nav ? colors.nav : colors.deleted, position: 1 } },
        });
        continue;
      }
      next.push({
        range: new m.monaco.Range(c.startLine, 1, c.endLine, 1),
        options: {
          isWholeLine: true,
          linesDecorationsClassName: nav ? "pp-mark pp-mark-nav" : `pp-mark pp-mark-${c.kind}`,
          className: nav ? "pp-tint-nav" : `pp-tint-${c.kind}`,
          overviewRuler: { color: nav ? colors.nav : colors[c.kind], position: 1 },
          ...(c.removed.length > 0 ? { glyphMarginHoverMessage: removedHover(c.removed, "Was:") } : {}),
          ...(nav ? { hoverMessage: { value: `**You** changed ${c.kind === "added" ? "added" : "this"} while driving` } } : {}),
        },
      });
    }
    markIds.current = m.editor.deltaDecorations(markIds.current, next);
    // The inline diff: the removed lines, struck through, between the current ones.
    const changeZones = (m.editor as unknown as { changeViewZones?: (fn: (acc: { addZone(z: unknown): string; removeZone(id: string): void }) => void) => void }).changeViewZones;
    if (typeof changeZones === "function") {
      changeZones.call(m.editor, (acc) => {
        for (const id of zoneIds.current) acc.removeZone(id);
        zoneIds.current = [];
        if (markMode !== "inline" || !changes) return;
        for (const c of changes) {
          if (c.removed.length === 0) continue;
          const dom = document.createElement("div");
          dom.className = "pp-inline-removed";
          dom.setAttribute("data-testid", "pp-inline-removed");
          for (const text of c.removed) {
            const line = document.createElement("div");
            line.textContent = text || " ";
            dom.appendChild(line);
          }
          zoneIds.current.push(acc.addZone({ afterLineNumber: Math.max(0, c.startLine - 1), heightInLines: c.removed.length, domNode: dom }));
        }
      });
    }
    navLine.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes, markMode, mounted]);
  // The line being typed: a pulsing bar of its own, until the edit saves.
  useEffect(() => {
    const m = editorRef.current;
    const model = m?.editor.getModel();
    if (!m || !model) return;
    const lines = model.getLineCount?.() ?? 1;
    const show = markMode !== "off" && typingLine !== null && typingLine >= 1 && typingLine <= lines;
    typingIds.current = m.editor.deltaDecorations(
      typingIds.current,
      show ? [{ range: new m.monaco.Range(typingLine, 1, typingLine, 1), options: { isWholeLine: true, linesDecorationsClassName: "pp-mark pp-mark-typing" } }] : [],
    );
  }, [typingLine, markMode, content, mounted]);
  // Next / previous change (Option+↓/↑ and the header's buttons), where the marks are now.
  useEffect(() => {
    if (!changeNavRef) return;
    changeNavRef.current = (dir) => {
      const m = editorRef.current;
      const model = m?.editor.getModel() as (ReturnType<MonacoEditor["getModel"]> & { getDecorationRange?(id: string): { startLineNumber: number; endLineNumber: number } | null }) | null | undefined;
      if (!m || !model) return false;
      const starts = markIds.current
        .map((id) => model.getDecorationRange?.(id)?.startLineNumber)
        .filter((n): n is number => typeof n === "number");
      const lines = (starts.length > 0 ? starts : (changes ?? []).map((c) => Math.max(1, c.startLine))).sort((a, b) => a - b);
      const visible = m.editor.getVisibleRanges()[0];
      const here = navLine.current ?? (visible ? (dir > 0 ? visible.startLineNumber - 1 : visible.endLineNumber + 1) : 0);
      const target = dir > 0 ? lines.find((l) => l > here) : [...lines].reverse().find((l) => l < here);
      if (target === undefined) return false;
      navLine.current = target;
      m.editor.revealLineInCenter?.(target, 0);
      return true;
    };
    return () => {
      changeNavRef.current = null;
    };
  }, [changeNavRef, changes]);
  useEffect(() => {
    editorRef.current?.editor.updateOptions({ padding: { bottom: obscuredBottom } });
  }, [obscuredBottom]);
  /** The editor's selection as LF offsets (its caret when empty; the end when there is none). */
  const readSelection = (): { from: number; to: number } => {
    const editor = editorRef.current?.editor;
    const model = editor?.getModel();
    const sel = editor?.getSelection?.();
    const end = toLf(content).length;
    if (!model || !sel) return { from: end, to: end };
    return { from: model.getOffsetAt({ lineNumber: sel.startLineNumber, column: sel.startColumn }), to: model.getOffsetAt({ lineNumber: sel.endLineNumber, column: sel.endColumn }) };
  };
  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = { editor, monaco };
    setMounted((n) => n + 1);
    cleanupRef.current?.();
    if (visibleLinesRef) {
      visibleLinesRef.current = () => {
        const r = editor.getVisibleRanges()[0];
        return r ? { start: r.startLineNumber, end: r.endLineNumber } : null;
      };
    }
    let down = false;
    // The selection being made, captured as it changes (text, file, moment); only its chip waits to settle.
    let pending: EditorSelection | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capture = (sel: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number; isEmpty(): boolean }): EditorSelection | null => {
      const model = editor.getModel();
      if (sel.isEmpty() || !model) return null;
      const where = contextRef.current ? contextRef.current() : undefined;
      if (where === null) return null;
      const endLine = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
      const from = model.getOffsetAt({ lineNumber: sel.startLineNumber, column: sel.startColumn });
      const to = model.getOffsetAt({ lineNumber: sel.endLineNumber, column: sel.endColumn });
      return { startLine: sel.startLineNumber, endLine, text: rawSlice(rawRef.current, from, to), ...(where ?? {}) };
    };
    const take = (): EditorSelection | null => {
      clearTimeout(timer);
      const sel = pending;
      pending = null;
      return sel;
    };
    const commit = () => {
      const sel = take();
      if (sel) onSelectRef.current?.(sel);
    };
    if (flushSelectionRef) flushSelectionRef.current = take;
    const settle = () => {
      clearTimeout(timer);
      timer = setTimeout(commit, SELECTION_SETTLE_MS);
    };
    const subs = [
      editor.onMouseDown((e) => {
        down = true;
        // A fresh click keeps the selection made before it; the 2nd or 3rd click of a
        // double or triple click is still making the same selection.
        if ((e as { event?: { detail?: number } }).event?.detail === 1) commit();
        else clearTimeout(timer);
      }),
      // The scroll position, on the editor's element (for E2E checks and debugging).
      ...(typeof editor.onDidScrollChange === "function"
        ? [
            editor.onDidScrollChange((e) => {
              editor.getContainerDomNode?.()?.closest?.("[data-testid=pp-editor]")?.setAttribute("data-scroll-top", String(Math.round(e.scrollTop)));
              // Your own scrolling (just after a wheel, a key or the scrollbar; not a text change, nor the
              // editor clamping later) moves the held position.
              if (!applying.current && !autoScrollRef.current && e.scrollTopChanged && Date.now() - userInputAt.current < USER_SCROLL_MS) held.current.set(pathRef.current ?? "", e.scrollTop);
            }),
          ]
        : []),
      // Not following, once the text has grown back (after the editor's layout), your position returns.
      ...(typeof editor.onDidContentSizeChange === "function"
        ? [
            editor.onDidContentSizeChange(() => {
              const top = autoScrollRef.current ? undefined : held.current.get(pathRef.current ?? "");
              if (top === undefined || editor.getScrollTop() === top) return;
              applying.current = true;
              try {
                editor.setScrollTop(top);
              } finally {
                applying.current = false;
              }
            }),
          ]
        : []),
      // Scrolling by hand with the keyboard (read-only, these only move the view; editing, they move the caret).
      editor.onKeyDown((e) => {
        const key = (e as unknown as { browserEvent?: KeyboardEvent }).browserEvent?.key ?? "";
        if (SCROLL_KEYS.has(key) && !editableRef.current) userScrolled();
      }),
      // The navigator's own edits while driving (ADR 055); the texts applied above are not theirs.
      ...(typeof editor.onDidChangeModelContent === "function"
        ? [
            editor.onDidChangeModelContent(() => {
              if (applying.current || !editableRef.current) return;
              const value = editor.getModel()?.getValue();
              if (value !== undefined) onEditRef.current?.(value);
            }),
          ]
        : []),
      editor.onDidChangeCursorSelection((e) => {
        // Only the user's own selections count: not the agent's typing moving one ("modelChange"),
        // nor Monaco restoring a tab's saved one ("restoreState"), nor code setting one ("api").
        if (e.source !== "mouse" && e.source !== "keyboard") return;
        // A click that starts a new selection first collapses the old one: keep the old one.
        if (e.selection.isEmpty() && pending) commit();
        pending = capture(e.selection);
        if (!down) settle();
      }),
    ];
    const up = () => {
      if (!down) return;
      down = false;
      settle();
    };
    window.addEventListener("mouseup", up);
    cleanupRef.current = () => {
      if (visibleLinesRef) visibleLinesRef.current = null;
      if (flushSelectionRef) flushSelectionRef.current = null;
      clearTimeout(timer);
      window.removeEventListener("mouseup", up);
      for (const d of subs) d.dispose();
    };
    const model = editor.getModel();
    if (model && model.getEOL() !== "\n") model.setEOL(0);
    if (model && model.getValue() !== toLf(content)) {
      applying.current = true;
      try {
        model.setValue(toLf(content));
      } finally {
        applying.current = false;
      }
    }
    // Not following, a file shown again (the editor remounted) opens where you left it.
    const back = autoScrollRef.current ? undefined : held.current.get(pathRef.current ?? "");
    if (back !== undefined) editor.setScrollTop(back);
    editor.updateOptions({ padding: { bottom: obscuredRef.current } });
  };
  return (
    <div
      data-testid="pp-editor"
      data-path={path ?? ""}
      data-editable={editable ? "true" : "false"}
      data-length={content.length}
      // Scrolling by hand: the wheel or trackpad, or grabbing the scrollbar.
      onWheelCapture={userScrolled}
      onMouseDownCapture={(e) => {
        if ((e.target as HTMLElement).closest?.(".scrollbar, .slider, .decorationsOverviewRuler")) userScrolled();
      }}
      onMouseMoveCapture={(e) => {
        // Dragging the scrollbar keeps scrolling by hand.
        if (e.buttons === 1 && Date.now() - userInputAt.current < USER_SCROLL_MS) userInputAt.current = Date.now();
      }}
      onKeyDownCapture={(e) => {
        if (editable || !onReadOnlyEdit) return;
        const edit = e.altKey ? null : keyEditFor(e);
        if (!edit) return;
        e.preventDefault();
        onReadOnlyEdit(edit, readSelection());
      }}
      onPasteCapture={(e) => {
        if (editable || !onReadOnlyEdit) return;
        e.preventDefault();
        onReadOnlyEdit({ kind: "insert", text: e.clipboardData?.getData("text/plain") ?? "" }, readSelection());
      }}
      style={{ flex: 1, minHeight: 0, minWidth: 0, position: "relative" }}
    >
      <pre data-testid="pp-editor-text" hidden>
        {content}
      </pre>
      <style>
        {[
          ".pp-agent-caret{border-left:2px solid #f5c2e7;margin-left:-1px}",
          ".pp-agent-highlight{background:rgba(249,226,175,0.18)}",
          ".pp-target-outline{box-sizing:border-box;border-left:1px dashed #cba6f7;border-right:1px dashed #cba6f7;background:rgba(203,166,247,0.08)}",
          ".pp-target-first{border-top:1px dashed #cba6f7}",
          ".pp-target-last{border-bottom:1px dashed #cba6f7}",
          ".pp-mark{margin-left:3px;width:3px!important}",
          ".pp-mark-added{background:#a6e3a1}",
          ".pp-mark-modified{background:#f9e2af}",
          ".pp-mark-nav{background:#94e2d5}",
          ".pp-tint-nav{background:rgba(148,226,213,0.08)}",
          ".pp-mark-deleted.pp-mark-deleted-nav{border-left-color:#94e2d5}",
          ".pp-mark-typing{background:#89b4fa;width:4px!important;animation:pp-typing 0.9s ease-in-out infinite}",
          "@keyframes pp-typing{0%,100%{opacity:1}50%{opacity:0.35}}",
          ".pp-tint-added{background:rgba(166,227,161,0.07)}",
          ".pp-tint-modified{background:rgba(249,226,175,0.06)}",
          ".pp-mark-deleted{width:0!important;height:0!important;margin-top:-4px;margin-left:6px;border-left:6px solid #f38ba8;border-top:5px solid transparent;border-bottom:5px solid transparent;cursor:pointer}",
          ".pp-inline-removed{color:#f38ba8;text-decoration:line-through;background:rgba(243,139,168,0.08);font-family:ui-monospace,monospace;font-size:12px;line-height:18px;padding-left:4px;white-space:pre}",
        ].join("")}
      </style>
      {path === null ? (
        <div style={{ padding: 16, color: "#6c7086", fontSize: 12 }}>The agent&apos;s file appears here as it types.</div>
      ) : (
        <Editor
          height="100%"
          path={`${scope}/${path}`}
          language={language ?? detectLanguage(path)}
          defaultValue={content}
          theme="vs-dark"
          onMount={onMount}
          options={{ readOnly: !editable, minimap: { enabled: false }, fontSize: 12, scrollBeyondLastLine: false, wordWrap: "on", domReadOnly: !editable, smoothScrolling: true, overviewRulerLanes: 2 }}
        />
      )}
    </div>
  );
}

const ROLE_COLORS: Record<TranscriptEntry["role"], string> = {
  agent: "#cdd6f4",
  navigator: "#89b4fa",
  tool: "#a6adc8",
  system: "#6c7086",
  interrupt: "#f9e2af",
  note: "#bac2de",
  warning: "#fab387",
};
const ROLE_LABELS: Record<TranscriptEntry["role"], string> = {
  agent: "Agent",
  navigator: "You",
  tool: "",
  system: "",
  interrupt: "",
  note: "Agent",
  warning: "",
};

export function Transcript({ entries }: { entries: TranscriptEntry[] }) {
  const end = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [entries.length]);
  return (
    <div data-testid="pp-transcript" style={{ display: "flex", flexDirection: "column", minHeight: 0, height: "100%", fontSize: 11 }}>
      <div style={{ flex: 1, overflowY: "auto", padding: 6, display: "flex", flexDirection: "column", gap: 4 }}>
        {entries.map((e) => (
          <div key={e.id} data-testid="pp-entry" data-role={e.role} style={{ color: ROLE_COLORS[e.role] }}>
            {e.role === "tool" ? (
              <span style={{ background: "#313244", borderRadius: 8, padding: "0 6px" }}>{e.text}</span>
            ) : e.role === "warning" ? (
              <span data-testid="pp-warning" style={{ background: "#45302b", borderRadius: 8, padding: "0 6px", display: "inline-flex", alignItems: "center", gap: 4 }}>
                <ExclamationTriangleIcon style={icon} aria-hidden="true" />
                {e.text}
              </span>
            ) : (
              <>
                {ROLE_LABELS[e.role] && <strong>{ROLE_LABELS[e.role]}: </strong>}
                <span data-testid="pp-entry-text">{e.text}</span>
              </>
            )}
          </div>
        ))}
        <div ref={end} />
      </div>
    </div>
  );
}

export function TerminalPanel({ runs }: { runs: TermRun[] }) {
  const end = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [runs]);
  return (
    <pre data-testid="pp-terminal" style={{ margin: 0, maxHeight: "50%", minHeight: 60, overflow: "auto", background: "#11111b", color: "#a6e3a1", fontSize: 11, padding: 6, borderTop: "1px solid #313244", flexShrink: 0 }}>
      {runs.length === 0 && <span style={{ color: "#6c7086" }}>Commands the agent runs show here.</span>}
      {runs.map((r) => (
        <span key={r.id}>
          {`$ ${r.command}\n`}
          {r.output}
          {r.done && `[exit ${r.code ?? "?"}]${r.timedOut ? " (timed out)" : ""}${r.killed ? " (killed)" : ""}\n`}
        </span>
      ))}
      <span ref={end} />
    </pre>
  );
}

/** The ask box grows from this many lines to this many (ADR 054). */
export const ASK_MIN_LINES = 3;
export const ASK_MAX_LINES = 8;
const ASK_LINE_PX = 18;

/**
 * The ask box (ADR 054): a text box that grows with what you type (3 to 8
 * lines), the selection chips on their own wrapping row above it, and Send
 * on the right. Enter sends; Shift+Enter is a new line. There is no in-app
 * dictation: an external dictation tool types into it like a keyboard.
 * The agent's question shows as a subtitle, so here it only changes the hint.
 */
export const AskBox = forwardRef<
  HTMLTextAreaElement,
  {
    value: string;
    waiting: boolean;
    chips?: Array<{ id: number; label: string }>;
    onRemoveChip?(id: number): void;
    onChange(v: string): void;
    onSubmit(v: string): void;
    /** A review with lines selected (ADR 069): keeps the text as your note on them, telling the agent nothing. */
    onSaveNote?(v: string): void;
    /** "note": while you drive it is the hand-back note (ADR 055): Enter is a new line, ⌘/Ctrl+Enter hands back. */
    mode?: "ask" | "note";
  }
>(function AskBox(p, ref) {
  const note = p.mode === "note";
  const inner = useRef<HTMLTextAreaElement | null>(null);
  const setRefs = (el: HTMLTextAreaElement | null) => {
    inner.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) ref.current = el;
  };
  // Grows with its content: 3 to 8 lines, then it scrolls.
  useEffect(() => {
    const el = inner.current;
    if (!el) return;
    el.style.height = "auto";
    const min = ASK_MIN_LINES * ASK_LINE_PX + 10;
    const max = ASK_MAX_LINES * ASK_LINE_PX + 10;
    el.style.height = `${Math.min(max, Math.max(min, el.scrollHeight))}px`;
  }, [p.value]);
  return (
    <div data-testid="pp-ask-box" style={{ display: "flex", flexDirection: "column", gap: 4, padding: 6, borderTop: "1px solid #313244" }}>
      {(p.chips ?? []).length > 0 && (
        <div data-testid="pp-chips" style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
          {(p.chips ?? []).map((c) => (
            <span key={c.id} data-testid="pp-chip" data-label={c.label} style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "#313244", borderRadius: 9, padding: "1px 4px 1px 8px", color: "#cdd6f4", font: "11px ui-monospace, monospace" }}>
              <CodeBracketIcon style={{ width: 11, height: 11, color: "#89b4fa" }} />
              {c.label}
              <button data-testid="pp-chip-remove" aria-label={`Remove ${c.label}`} onClick={() => p.onRemoveChip?.(c.id)} style={{ background: "transparent", border: "none", color: "#a6adc8", cursor: "pointer", padding: 0, display: "inline-flex" }}>
                <XMarkIcon style={{ width: 11, height: 11 }} />
              </button>
            </span>
          ))}
        </div>
      )}
      <div style={{ display: "flex", gap: 6, alignItems: "stretch" }}>
        <textarea
          ref={setRefs}
          data-testid="pp-ask"
          aria-label="Ask the agent"
          rows={ASK_MIN_LINES}
          placeholder={note ? "Note for the agent (sent when you hand back)…" : p.waiting ? "Type your answer and press Enter" : "Type or dictate to pause · Enter sends · Shift+Enter new line"}
          value={p.value}
          onChange={(e) => p.onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            if (note ? e.metaKey || e.ctrlKey : !e.shiftKey) {
              e.preventDefault();
              p.onSubmit(p.value);
            }
          }}
          style={{ flex: 1, minWidth: 160, background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, padding: "4px 8px", fontSize: 12, lineHeight: `${ASK_LINE_PX}px`, resize: "none", fontFamily: "inherit", boxSizing: "border-box" }}
        />
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {note ? (
            <button data-testid="pp-send" aria-label="Hand back" title="Hand back with this note (⌘/Ctrl+Enter)" onClick={() => p.onSubmit(p.value)} style={{ ...btn, justifyContent: "center", flex: 1, background: "#94e2d5", color: "#11111b", border: "none", whiteSpace: "nowrap" }}>
              <ArrowUturnRightIcon style={{ width: 13, height: 13 }} />
              Hand back
            </button>
          ) : (
            <button data-testid="pp-send" aria-label="Send" onClick={() => p.onSubmit(p.value)} disabled={!p.value.trim()} style={{ ...btn, justifyContent: "center", flex: 1, background: "#89b4fa", color: "#11111b", border: "none" }}>
              <PaperAirplaneIcon style={{ width: 13, height: 13 }} /> Send
            </button>
          )}
          {!note && p.onSaveNote && (
            <button data-testid="pp-save-note" title="Keep this as your note on the selected lines. The agent doesn't hear it" onClick={() => p.onSaveNote!(p.value)} disabled={!p.value.trim()} style={{ ...btn, justifyContent: "center" }}>
              Save note
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
