/**
 * The Pair Pilot tile's panels (ADR 051): start screen, top bar, file list,
 * live editor, transcript, terminal and ask box. Presentational only; the
 * tile owns the controller and passes snapshots and callbacks in.
 */
import { forwardRef, useEffect, useRef } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import {
  ArrowTopRightOnSquareIcon,
  ChatBubbleLeftEllipsisIcon,
  EyeIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  SpeakerWaveIcon,
  SpeakerXMarkIcon,
  StopIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import type { LiveDoc, PairSnapshot, TermRun } from "../../domain/pair-pilot/controller";
import { fileListEntries, statusLabel } from "../../domain/pair-pilot/view";
import { MAX_RATE, MIN_RATE } from "../../domain/pair-pilot/speech";
import { MAX_SPEED, MIN_SPEED } from "../../domain/pair-pilot/pacing";
import type { TranscriptEntry } from "../../domain/pair-pilot/types";
import { detectLanguage } from "../../domain/tile-config";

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

export interface TopBarProps {
  snapshot: PairSnapshot;
  models: string[];
  voices: string[];
  voice: string | null;
  rate: number;
  narrow: boolean;
  canOpenExplorer: boolean;
  onSpeed(speed: number): void;
  onInstant(instant: boolean): void;
  onPauseResume(): void;
  onStop(): void;
  onMute(muted: boolean): void;
  onVoice(voice: string): void;
  onRate(rate: number): void;
  onModel(model: string): void;
  onOpenExplorer(): void;
  onToggleTranscript(): void;
}

export function TopBar(p: TopBarProps) {
  const s = p.snapshot;
  const instant = s.settings.speed <= 0;
  return (
    <div data-testid="pp-top-bar" style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", padding: "4px 8px", borderBottom: "1px solid #313244", fontSize: 11, color: "#a6adc8" }}>
      <span data-testid="pp-status" data-status={s.stopping ? "stopping" : s.paused ? "paused" : s.status} style={{ color: s.paused ? "#f9e2af" : s.turnActive ? "#a6e3a1" : "#a6adc8", fontWeight: 600, minWidth: 90 }}>
        {statusLabel(s.status, s.paused, s.stopping)}
      </span>
      <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
        Speed
        <input
          data-testid="pp-speed"
          aria-label="Typing speed"
          type="range"
          min={MIN_SPEED}
          max={MAX_SPEED}
          value={instant ? MAX_SPEED : s.settings.speed}
          disabled={instant}
          onChange={(e) => p.onSpeed(Number(e.target.value))}
          style={{ width: 80 }}
        />
      </label>
      <label style={{ display: "inline-flex", gap: 3, alignItems: "center" }}>
        <input data-testid="pp-instant" type="checkbox" checked={instant} onChange={(e) => p.onInstant(e.target.checked)} />
        Instant
      </label>
      <button data-testid="pp-pause" style={btn} disabled={!s.turnActive} onClick={p.onPauseResume}>
        {s.paused ? <PlayIcon style={icon} /> : <PauseIcon style={icon} />}
        {s.paused ? "Resume" : "Pause"}
      </button>
      <button data-testid="pp-stop" style={btn} disabled={!s.turnActive} onClick={p.onStop}>
        <StopIcon style={icon} /> Stop
      </button>
      <button data-testid="pp-mute" aria-pressed={s.settings.muted} style={btn} onClick={() => p.onMute(!s.settings.muted)} title={s.settings.muted ? "Unmute" : "Mute"}>
        {s.settings.muted ? <SpeakerXMarkIcon style={icon} /> : <SpeakerWaveIcon style={icon} />}
        {s.settings.muted ? "Muted" : "Voice on"}
      </button>
      <select data-testid="pp-voice" aria-label="Voice" value={p.voice ?? ""} onChange={(e) => p.onVoice(e.target.value)} style={select}>
        {p.voices.length === 0 && <option value="">Default voice</option>}
        {p.voices.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
      <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
        Rate
        <input data-testid="pp-rate" aria-label="Speech rate" type="range" min={MIN_RATE} max={MAX_RATE} step={0.05} value={p.rate} onChange={(e) => p.onRate(Number(e.target.value))} style={{ width: 70 }} />
      </label>
      <ModelSelect testId="pp-model-bar" models={p.models} value={s.model} onChange={p.onModel} />
      <button data-testid="pp-open-explorer" style={btn} disabled={!p.canOpenExplorer} onClick={p.onOpenExplorer}>
        <ArrowTopRightOnSquareIcon style={icon} /> Open in Repo Explorer
      </button>
      {p.narrow && (
        <button data-testid="pp-transcript-toggle" style={btn} onClick={p.onToggleTranscript}>
          <ChatBubbleLeftEllipsisIcon style={icon} /> Transcript
        </button>
      )}
    </div>
  );
}

export function FileList(p: {
  files: string[];
  editing: string | null;
  unfinished: string[];
  shown: string | null;
  follow: boolean;
  onOpen(path: string): void;
  onFollow(follow: boolean): void;
}) {
  const entries = fileListEntries(p.files, p.editing, p.unfinished);
  return (
    <div data-testid="pp-file-list" style={{ width: 180, borderRight: "1px solid #313244", overflowY: "auto", fontSize: 11, flexShrink: 0 }}>
      <label style={{ display: "flex", gap: 4, alignItems: "center", padding: "4px 6px", color: "#a6adc8", borderBottom: "1px solid #313244" }}>
        <input data-testid="pp-follow" type="checkbox" checked={p.follow} onChange={(e) => p.onFollow(e.target.checked)} />
        <EyeIcon style={icon} /> Follow agent
      </label>
      {entries.map((e) => (
        <button
          key={e.path}
          data-testid="pp-file"
          data-path={e.path}
          data-marker={e.marker ?? ""}
          onClick={() => p.onOpen(e.path)}
          style={{
            display: "flex",
            width: "100%",
            gap: 4,
            alignItems: "center",
            background: e.path === p.shown ? "#313244" : "transparent",
            border: "none",
            color: "#cdd6f4",
            textAlign: "left",
            padding: "2px 6px",
            cursor: "pointer",
            fontSize: 11,
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{e.path}</span>
          {e.marker === "typing" && (
            <span data-testid="pp-marker" style={{ color: "#a6e3a1", display: "inline-flex", gap: 2 }}>
              <PencilIcon style={{ width: 11, height: 11 }} /> typing
            </span>
          )}
          {e.marker === "unfinished" && (
            <span data-testid="pp-marker" style={{ color: "#f9e2af", display: "inline-flex", gap: 2 }}>
              <ExclamationTriangleIcon style={{ width: 11, height: 11 }} /> unfinished
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

type MonacoEditor = Parameters<OnMount>[0];
type Monaco = Parameters<OnMount>[1];

/** The read-only editor; when showing the agent's file it marks its caret and highlight. */
export function PairEditor({ path, content, live }: { path: string | null; content: string; live: LiveDoc | null }) {
  const editorRef = useRef<{ editor: MonacoEditor; monaco: Monaco } | null>(null);
  const decorations = useRef<string[]>([]);
  useEffect(() => {
    const m = editorRef.current;
    const model = m?.editor.getModel();
    if (!m || !model) return;
    const next: Parameters<MonacoEditor["deltaDecorations"]>[1] = [];
    if (live && live.caret !== null && live.caret <= content.length) {
      const pos = model.getPositionAt(live.caret);
      next.push({ range: new m.monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column), options: { beforeContentClassName: "pp-agent-caret" } });
      m.editor.revealPositionInCenterIfOutsideViewport(pos);
    }
    if (live?.highlight) {
      const a = model.getPositionAt(live.highlight.from);
      const b = model.getPositionAt(live.highlight.to);
      next.push({ range: new m.monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), options: { className: "pp-agent-highlight" } });
    }
    decorations.current = m.editor.deltaDecorations(decorations.current, next);
  }, [live, content]);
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
          path={`pair-pilot/${path}`}
          language={detectLanguage(path)}
          value={content}
          theme="vs-dark"
          onMount={(editor, monaco) => {
            editorRef.current = { editor, monaco };
          }}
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

export function Transcript({ entries, caption }: { entries: TranscriptEntry[]; caption: string | null }) {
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
      {caption && (
        <div data-testid="pp-caption" style={{ borderTop: "1px solid #313244", padding: 6, color: "#f5c2e7", fontStyle: "italic", display: "flex", gap: 4 }}>
          <SpeakerWaveIcon style={icon} />
          <span data-testid="pp-caption-text">{caption}</span>
        </div>
      )}
    </div>
  );
}

export function TerminalPanel({ runs }: { runs: TermRun[] }) {
  const end = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [runs]);
  return (
    <pre data-testid="pp-terminal" style={{ margin: 0, height: 120, overflow: "auto", background: "#11111b", color: "#a6e3a1", fontSize: 11, padding: 6, borderTop: "1px solid #313244", flexShrink: 0 }}>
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

export const AskBox = forwardRef<HTMLInputElement, { value: string; waiting: string | null; onChange(v: string): void; onSubmit(v: string): void }>(function AskBox(p, ref) {
  return (
    <div style={{ display: "flex", gap: 6, padding: 6, borderTop: "1px solid #313244", alignItems: "center" }}>
      {p.waiting && (
        <span data-testid="pp-question" style={{ fontSize: 11, color: "#f9e2af", maxWidth: "40%" }}>
          {p.waiting}
        </span>
      )}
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
        style={{ flex: 1, background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, padding: "4px 8px", fontSize: 12 }}
      />
    </div>
  );
});
