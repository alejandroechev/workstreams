/**
 * The Pair Pilot tile's panels (ADR 051, ADR 052): start screen, file tabs,
 * live editor, the right rail and its Chat / Tools / Settings panes, and the
 * ask box. Presentational only; the tile owns the controller and passes
 * snapshots and callbacks in.
 */
import { forwardRef, useEffect, useRef, useState } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import {
  ArrowTopRightOnSquareIcon,
  ChatBubbleLeftRightIcon,
  CodeBracketIcon,
  Cog6ToothIcon,
  CommandLineIcon,
  DocumentIcon,
  EllipsisHorizontalIcon,
  MapPinIcon,
  PencilIcon,
  PlayIcon,
  SpeakerWaveIcon,
  SpeakerXMarkIcon,
  ExclamationTriangleIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { LiveDoc, PairSnapshot, TermRun, ToolCallEntry } from "../../domain/pair-pilot/controller";
import { baseSpeed, type FileMarker, type PaneId } from "../../domain/pair-pilot/view";
import { MAX_RATE, MIN_RATE } from "../../domain/pair-pilot/speech";
import { MAX_SPEED, MIN_SPEED } from "../../domain/pair-pilot/pacing";
import type { TranscriptEntry } from "../../domain/pair-pilot/types";
import { detectLanguage } from "../../domain/tile-config";
import { lfOffset, rawSlice, toLf } from "../../domain/pair-pilot/eol";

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
        The agent drives: it types code at human pace and explains each step aloud. You navigate: type (or dictate) into the ask box to pause or interrupt it.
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

/** Tabs above the editor: the files the agent worked on (and ones you opened), Follow and the ⋯ menu. */
export function FileTabs(p: {
  tabs: Array<{ path: string; marker: FileMarker }>;
  shown: string | null;
  follow: boolean;
  files: string[];
  canOpenExplorer: boolean;
  onOpen(path: string): void;
  onFollow(follow: boolean): void;
  onOpenExplorer(): void;
}) {
  const [menu, setMenu] = useState(false);
  return (
    <div data-testid="pp-tabs" style={{ display: "flex", alignItems: "stretch", gap: 2, background: "#181825", borderBottom: "1px solid #313244", fontSize: 11, minHeight: 26, position: "relative", flexShrink: 0 }}>
      <div style={{ display: "flex", gap: 2, overflowX: "auto", flex: 1, minWidth: 0 }}>
        {p.tabs.map((t) => (
          <button
            key={t.path}
            data-testid="pp-tab"
            data-path={t.path}
            data-marker={t.marker ?? ""}
            data-active={t.path === p.shown ? "true" : "false"}
            onClick={() => p.onOpen(t.path)}
            title={t.path}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "4px 10px",
              border: "none",
              background: t.path === p.shown ? "#1e1e2e" : "transparent",
              color: t.path === p.shown ? "#cdd6f4" : "#7f849c",
              fontFamily: "ui-monospace, monospace",
              fontSize: 11,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {t.path}
            {t.marker === "typing" && <PencilIcon data-testid="pp-marker" aria-label="typing" style={{ width: 11, height: 11, color: "#89b4fa" }} />}
            {t.marker === "unfinished" && <ExclamationTriangleIcon data-testid="pp-marker" aria-label="unfinished" style={{ width: 11, height: 11, color: "#f9e2af" }} />}
          </button>
        ))}
      </div>
      <button
        data-testid="pp-follow"
        aria-pressed={p.follow}
        title={p.follow ? "Following the agent" : "Follow the agent"}
        onClick={() => p.onFollow(!p.follow)}
        style={{ ...tabBtn, color: p.follow ? "#89b4fa" : "#7f849c" }}
      >
        <MapPinIcon style={icon} /> Follow
      </button>
      <button data-testid="pp-tabs-menu" aria-label="More" aria-expanded={menu} onClick={() => setMenu((m) => !m)} style={tabBtn}>
        <EllipsisHorizontalIcon style={icon} />
      </button>
      {menu && (
        <div data-testid="pp-menu" data-pp-keep-focus style={{ position: "absolute", right: 4, top: "100%", zIndex: 8, background: "#1e1e2e", border: "1px solid #45475a", borderRadius: 4, padding: 4, minWidth: 200, maxHeight: 300, overflowY: "auto", display: "flex", flexDirection: "column" }}>
          <button
            data-testid="pp-open-explorer"
            disabled={!p.canOpenExplorer}
            onClick={() => {
              setMenu(false);
              p.onOpenExplorer();
            }}
            style={menuItem}
          >
            <ArrowTopRightOnSquareIcon style={icon} /> Open in Repo Explorer
          </button>
          {p.files.length > 0 && <div style={{ color: "#6c7086", padding: "4px 6px 2px", fontSize: 10 }}>Open file</div>}
          {p.files.map((f) => (
            <button
              key={f}
              data-testid="pp-open-file"
              data-path={f}
              onClick={() => {
                setMenu(false);
                p.onOpen(f);
              }}
              style={{ ...menuItem, fontFamily: "ui-monospace, monospace" }}
            >
              <DocumentIcon style={icon} /> {f}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const tabBtn: React.CSSProperties = { display: "inline-flex", alignItems: "center", gap: 4, padding: "0 8px", border: "none", background: "transparent", color: "#7f849c", cursor: "pointer", fontSize: 11 };
const menuItem: React.CSSProperties = { display: "flex", alignItems: "center", gap: 6, padding: "4px 6px", border: "none", background: "transparent", color: "#cdd6f4", cursor: "pointer", fontSize: 11, textAlign: "left", whiteSpace: "nowrap" };

const RAIL: Array<{ id: PaneId; label: string; Icon: typeof ChatBubbleLeftRightIcon }> = [
  { id: "chat", label: "Chat", Icon: ChatBubbleLeftRightIcon },
  { id: "tools", label: "Tools", Icon: CommandLineIcon },
  { id: "settings", label: "Settings", Icon: Cog6ToothIcon },
];

/** The collapsed right rail: Chat, Tools and Settings. */
export function Rail({ open, onToggle }: { open: PaneId | null; onToggle(pane: PaneId): void }) {
  return (
    <div data-testid="pp-rail" style={{ width: 32, flexShrink: 0, borderLeft: "1px solid #313244", background: "#181825", display: "flex", flexDirection: "column", alignItems: "center", gap: 8, paddingTop: 8 }}>
      {RAIL.map(({ id, label, Icon }) => (
        <button
          key={id}
          data-testid={`pp-rail-${id}`}
          aria-label={label}
          aria-pressed={open === id}
          title={label}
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

export interface SettingsPaneProps {
  snapshot: PairSnapshot;
  models: string[];
  voices: string[];
  voice: string | null;
  rate: number;
  onSpeed(speed: number): void;
  onMute(muted: boolean): void;
  onVoice(voice: string): void;
  onRate(rate: number): void;
  onModel(model: string): void;
}

/** Voice, speech rate, mute, base typing speed (what 1× means) and model. */
export function SettingsPane(p: SettingsPaneProps) {
  const s = p.snapshot;
  const row: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: "#a6adc8" };
  return (
    <div data-testid="pp-settings" style={{ display: "flex", flexDirection: "column", gap: 12, padding: 8, overflowY: "auto" }}>
      <label style={row}>
        Voice
        <select data-testid="pp-voice" aria-label="Voice" value={p.voice ?? ""} onChange={(e) => p.onVoice(e.target.value)} style={select}>
          {p.voices.length === 0 && <option value="">Default voice</option>}
          {p.voices.map((v) => (
            <option key={v} value={v}>
              {v}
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
  onSelect,
  visibleLinesRef,
  selectionContext,
  flushSelectionRef,
}: {
  path: string | null;
  content: string;
  live: LiveDoc | null;
  scope?: string;
  obscuredBottom?: number;
  onSelect?(selection: EditorSelection): void;
  /** Set to a reader of the visible line range, while mounted. */
  visibleLinesRef?: { current: (() => { start: number; end: number } | null) | null };
  /** Read when a selection is made, so its chip names that file and moment. */
  selectionContext?(): SelectionContext;
  /** Set to a function returning (and dropping) the selection waiting to settle, for a send. */
  flushSelectionRef?: { current: (() => EditorSelection | null) | null };
}) {
  const editorRef = useRef<{ editor: MonacoEditor; monaco: Monaco } | null>(null);
  const decorations = useRef<string[]>([]);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const obscuredRef = useRef(obscuredBottom);
  obscuredRef.current = obscuredBottom;
  const contextRef = useRef(selectionContext);
  contextRef.current = selectionContext;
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
      model.applyEdits([{ range: new m.monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), text: edit.text, forceMoveMarkers: true }]);
    }
    const next: Parameters<MonacoEditor["deltaDecorations"]>[1] = [];
    if (live && live.caret !== null && live.caret <= content.length) {
      const pos = model.getPositionAt(lfOffset(content, live.caret));
      next.push({ range: new m.monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column), options: { beforeContentClassName: "pp-agent-caret" } });
      m.editor.revealPositionInCenterIfOutsideViewport(pos);
      // Keep the caret above the subtitles.
      const seen = m.editor.getScrolledVisiblePosition(pos);
      const clear = m.editor.getLayoutInfo().height - obscuredRef.current;
      if (seen && seen.top + seen.height > clear) m.editor.setScrollTop(m.editor.getScrollTop() + seen.top + seen.height - clear + 4);
    }
    if (live?.highlight) {
      const a = model.getPositionAt(lfOffset(content, live.highlight.from));
      const b = model.getPositionAt(lfOffset(content, live.highlight.to));
      next.push({ range: new m.monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), options: { className: "pp-agent-highlight" } });
    }
    decorations.current = m.editor.deltaDecorations(decorations.current, next);
  }, [live, content, path]);
  useEffect(() => {
    editorRef.current?.editor.updateOptions({ padding: { bottom: obscuredBottom } });
  }, [obscuredBottom]);
  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = { editor, monaco };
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
    if (model && model.getValue() !== toLf(content)) model.setValue(toLf(content));
    editor.updateOptions({ padding: { bottom: obscuredRef.current } });
  };
  return (
    <div data-testid="pp-editor" data-path={path ?? ""} data-length={content.length} style={{ flex: 1, minHeight: 0, position: "relative" }}>
      <pre data-testid="pp-editor-text" hidden>
        {content}
      </pre>
      <style>{".pp-agent-caret{border-left:2px solid #f5c2e7;margin-left:-1px}.pp-agent-highlight{background:rgba(249,226,175,0.25)}"}</style>
      {path === null ? (
        <div style={{ padding: 16, color: "#6c7086", fontSize: 12 }}>The agent&apos;s file appears here as it types.</div>
      ) : (
        <Editor
          height="100%"
          path={`${scope}/${path}`}
          language={detectLanguage(path)}
          defaultValue={content}
          theme="vs-dark"
          onMount={onMount}
          options={{ readOnly: true, minimap: { enabled: false }, fontSize: 12, scrollBeyondLastLine: false, wordWrap: "on", domReadOnly: true }}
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

/**
 * The ask box, with the selection chips that go with the next message. The
 * agent's question shows as a subtitle, so here it only changes the hint.
 */
export const AskBox = forwardRef<
  HTMLInputElement,
  { value: string; waiting: boolean; chips?: Array<{ id: number; label: string }>; onRemoveChip?(id: number): void; onChange(v: string): void; onSubmit(v: string): void }
>(function AskBox(p, ref) {
  return (
    <div style={{ display: "flex", gap: 6, padding: 6, borderTop: "1px solid #313244", alignItems: "center", flexWrap: "wrap" }}>
      {(p.chips ?? []).map((c) => (
        <span key={c.id} data-testid="pp-chip" data-label={c.label} style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "#313244", borderRadius: 9, padding: "1px 4px 1px 8px", color: "#cdd6f4", font: "11px ui-monospace, monospace" }}>
          <CodeBracketIcon style={{ width: 11, height: 11, color: "#89b4fa" }} />
          {c.label}
          <button data-testid="pp-chip-remove" aria-label={`Remove ${c.label}`} onClick={() => p.onRemoveChip?.(c.id)} style={{ background: "transparent", border: "none", color: "#a6adc8", cursor: "pointer", padding: 0, display: "inline-flex" }}>
            <XMarkIcon style={{ width: 11, height: 11 }} />
          </button>
        </span>
      ))}
      <input
        ref={ref}
        data-testid="pp-ask"
        aria-label="Ask the agent"
        placeholder={p.waiting ? "Type your answer and press Enter" : "Type or dictate to pause; Enter to interrupt or ask"}
        value={p.value}
        onChange={(e) => p.onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            p.onSubmit(p.value);
          }
        }}
        style={{ flex: 1, minWidth: 160, background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, padding: "4px 8px", fontSize: 12 }}
      />
    </div>
  );
});
