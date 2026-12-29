/**
 * Pair Pilot's file header (ADR 054), replacing the tabs: one prominent
 * current file ("path · edit 4 of 7 · title") over a row of toggles and
 * actions (Follow file, Follow scroll, the change marks' mode and baseline,
 * next/previous change, "Open file…" — Cmd+P on macOS, Ctrl+P elsewhere —
 * which opens the Files pane with its search focused, ADR 061).
 * Presentational only.
 */
import {
  ArrowTopRightOnSquareIcon,
  ArrowUturnRightIcon,
  ArrowsUpDownIcon,
  BoltIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  DocumentIcon,
  ExclamationTriangleIcon,
  HandRaisedIcon,
  MapPinIcon,
  PencilIcon,
} from "@heroicons/react/24/outline";
import type { WheelState } from "../../domain/pair-pilot/wheel";
import type { ChangeBaseline, Chapter } from "../../domain/pair-pilot/timeline";
import type { FileMarker } from "../../domain/pair-pilot/view";
import type { ShortcutId } from "../../domain/pair-pilot/shortcuts";

/** How the agent's changes show in the editor (ADR 054). */
export type MarkMode = "marks" | "inline" | "off";

export const MARK_MODES: Array<{ id: MarkMode; label: string }> = [
  { id: "marks", label: "Marks" },
  { id: "inline", label: "Inline diff" },
  { id: "off", label: "Off" },
];

export const BASELINES: Array<{ id: ChangeBaseline; label: string }> = [
  { id: "session", label: "Since session start" },
  { id: "message", label: "Since your last message" },
  { id: "edit", label: "This edit" },
];

export function readMarkMode(v: unknown): MarkMode {
  return v === "inline" || v === "off" ? v : "marks";
}

export function readBaseline(v: unknown): ChangeBaseline {
  return v === "message" || v === "edit" ? v : "session";
}

const icon = { width: 13, height: 13 };
const headBtn: React.CSSProperties = { display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 7px", border: "1px solid #45475a", borderRadius: 4, background: "#2a2b3d", color: "#a6adc8", cursor: "pointer", fontSize: 11, whiteSpace: "nowrap" };

export interface FileHeaderProps {
  path: string | null;
  /** The edit at the playhead when it is in this file, and how many edits there are. */
  chapter: Chapter | null;
  total: number;
  marker: FileMarker;
  /** The marks' line counts against the baseline; null when there is nothing to compare with. */
  stat: { added: number; removed: number; modified: number } | null;
  marks: MarkMode;
  baseline: ChangeBaseline;
  /** Follow file: the editor shows the agent's file. */
  follow: boolean;
  /** Follow scroll: the editor scrolls with the agent. */
  followScroll: boolean;
  canOpenExplorer: boolean;
  /** "⌘P" on macOS, "Ctrl+P" elsewhere. */
  shortcut: string;
  /** A tooltip with the action's current key (the Shortcuts pane's keymap). */
  hint?(id: ShortcutId, text: string): string;
  onMarks(mode: MarkMode): void;
  onBaseline(baseline: ChangeBaseline): void;
  onChange(dir: 1 | -1): void;
  onFollow(follow: boolean): void;
  onFollowScroll(on: boolean): void;
  /** Open file…: the Files pane, its search focused (ADR 061). */
  onOpenFiles(): void;
  onOpenExplorer(): void;
  /** Take the wheel (ADR 055): who drives, the key, and the navigator's save state while driving. */
  wheel?: WheelState;
  /** A review (ADR 069): nobody writes code, so there is no wheel. */
  noWheel?: boolean;
  wheelKey?: string;
  saveState?: "saving" | "saved" | "error" | null;
  onTakeWheel?(): void;
  onTakeNow?(): void;
  onHandBack?(): void;
}

/** The navigator's colour while driving (ADR 055). */
export const NAVIGATOR_COLOR = "#94e2d5";

const SAVE_LABELS = { saving: "Saving…", saved: "Saved", error: "Not saved" } as const;

/** Take the wheel, Take it now while the agent finishes its step, or Hand back while driving. */
function WheelControls(p: FileHeaderProps) {
  const wheel = p.wheel ?? "agent";
  const accent: React.CSSProperties = { ...headBtn, color: "#11111b", background: NAVIGATOR_COLOR, border: "none", fontWeight: 600 };
  if (wheel === "agent") {
    return (
      <button data-testid="pp-take-wheel" title={`Take the wheel: edit the code yourself; the agent waits until you hand back (${p.wheelKey ?? "Option+H"})`} onClick={p.onTakeWheel} style={{ ...headBtn, color: NAVIGATOR_COLOR, borderColor: `${NAVIGATOR_COLOR}88` }}>
        <HandRaisedIcon style={icon} /> Take the wheel
      </button>
    );
  }
  if (wheel === "handing") {
    return (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
        <span data-testid="pp-wheel-status" style={{ color: NAVIGATOR_COLOR, whiteSpace: "nowrap" }}>
          Handing over after this step…
        </span>
        <button data-testid="pp-take-now" title="End the agent's step now (it is interrupted)" onClick={p.onTakeNow} style={{ ...headBtn, color: NAVIGATOR_COLOR }}>
          <BoltIcon style={icon} /> Take it now
        </button>
      </span>
    );
  }
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <button data-testid="pp-hand-back" title="Save and hand the wheel back to the agent, with the note in the box (⌘/Ctrl+Enter)" onClick={p.onHandBack} style={accent}>
        <ArrowUturnRightIcon style={icon} /> Hand back
      </button>
      {p.saveState && (
        <span data-testid="pp-save-state" data-state={p.saveState} style={{ display: "inline-flex", alignItems: "center", gap: 3, color: p.saveState === "error" ? "#f38ba8" : "#7f849c", whiteSpace: "nowrap" }}>
          {p.saveState === "saved" && <CheckCircleIcon style={{ width: 12, height: 12, color: NAVIGATOR_COLOR }} />}
          {p.saveState === "error" && <ExclamationTriangleIcon style={{ width: 12, height: 12 }} />}
          {SAVE_LABELS[p.saveState]}
        </span>
      )}
    </span>
  );
}

/**
 * The current file in two rows: first the file, its edit ("edit 4 of 7") and
 * the edit's title, prominent; then the toggles and actions — Follow file,
 * Follow scroll, the marks' view and baseline, next/previous change, Open
 * file… and Open in Repo Explorer — wrapping in a narrow tile.
 */
export function FileHeader(p: FileHeaderProps) {
  const h = (id: ShortcutId, text: string) => (p.hint ? p.hint(id, text) : text);
  const baselineLabel = BASELINES.find((b) => b.id === p.baseline)?.label.toLowerCase() ?? "";
  const toggle = (on: boolean): React.CSSProperties => ({ ...headBtn, color: on ? "#89b4fa" : "#7f849c", borderColor: on ? "#89b4fa66" : "#45475a" });
  return (
    <div data-testid="pp-file-header" data-path={p.path ?? ""} style={{ display: "flex", flexDirection: "column", gap: 4, padding: "5px 8px", background: "#181825", borderBottom: "1px solid #313244", fontSize: 11, flexShrink: 0 }}>
      <div data-testid="pp-file-header-title" style={{ display: "flex", alignItems: "baseline", gap: 6, minWidth: 0, overflow: "hidden" }}>
        <span data-testid="pp-file-path" title={p.path ?? undefined} style={{ color: "#cdd6f4", fontFamily: "ui-monospace, monospace", fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", flexShrink: 1, minWidth: 40 }}>
          {p.path ?? "No file yet"}
        </span>
        {p.marker === "typing" && <PencilIcon data-testid="pp-marker" aria-label="typing" style={{ width: 12, height: 12, color: "#89b4fa", flexShrink: 0 }} />}
        {p.marker === "unfinished" && <ExclamationTriangleIcon data-testid="pp-marker" aria-label="unfinished" style={{ width: 12, height: 12, color: "#f9e2af", flexShrink: 0 }} />}
        {p.chapter && (
          <span data-testid="pp-file-edit" title={p.chapter.title} style={{ color: "#a6adc8", fontSize: 12, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0, flexShrink: 2 }}>
            · {p.noWheel ? "step" : "edit"} {p.chapter.index} of {p.total} · <span style={{ color: "#f5f5f5", fontWeight: 600 }}>{p.chapter.title}</span>
          </span>
        )}
        {p.stat && p.marks !== "off" && (
          <span data-testid="pp-file-stat" style={{ color: "#7f849c", whiteSpace: "nowrap", flexShrink: 0, marginLeft: "auto" }}>
            <span style={{ color: "#a6e3a1" }}>+{p.stat.added - p.stat.modified}</span> <span style={{ color: "#f38ba8" }}>−{p.stat.removed - p.stat.modified}</span> <span style={{ color: "#f9e2af" }}>~{p.stat.modified}</span> {baselineLabel}
          </span>
        )}
      </div>
      <div data-testid="pp-file-header-actions" style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
        {!p.noWheel && (
          <>
            <WheelControls {...p} />
            <span style={{ width: 1, height: 16, background: "#313244", margin: "0 2px" }} />
          </>
        )}
        <button data-testid="pp-follow" aria-pressed={p.follow} title={h("followFile", p.follow ? "Showing the agent's file" : "Show the agent's file")} onClick={() => p.onFollow(!p.follow)} style={toggle(p.follow)}>
          <MapPinIcon style={icon} /> Follow file
        </button>
        <button data-testid="pp-follow-scroll" aria-pressed={p.followScroll} title={h("followScroll", p.followScroll ? "Scrolling with the agent" : "Scroll with the agent (jumps to it)")} onClick={() => p.onFollowScroll(!p.followScroll)} style={toggle(p.followScroll)}>
          <ArrowsUpDownIcon style={icon} /> Follow scroll
        </button>
        <span style={{ width: 1, height: 16, background: "#313244", margin: "0 2px" }} />
        <span role="group" aria-label="Change marks" title={h("marks", "Change marks")} style={{ display: "inline-flex", border: "1px solid #45475a", borderRadius: 4, overflow: "hidden" }}>
          {MARK_MODES.map((m) => (
            <button
              key={m.id}
              data-testid={`pp-marks-${m.id}`}
              aria-pressed={p.marks === m.id}
              onClick={() => p.onMarks(m.id)}
              style={{ ...headBtn, border: "none", borderRadius: 0, background: p.marks === m.id ? "#45475a" : "#2a2b3d", color: p.marks === m.id ? "#cdd6f4" : "#7f849c" }}
            >
              {m.label}
            </button>
          ))}
        </span>
        <select data-testid="pp-baseline" aria-label="Changes since" title={h("baseline", "Changes since")} value={p.baseline} onChange={(e) => p.onBaseline(readBaseline(e.target.value))} style={{ background: "#2a2b3d", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, fontSize: 11 }}>
          {BASELINES.map((b) => (
            <option key={b.id} value={b.id}>
              {b.label}
            </option>
          ))}
        </select>
        <button data-testid="pp-prev-change" aria-label="Previous change" title={h("prevChange", "Previous change")} onClick={() => p.onChange(-1)} style={headBtn}>
          <ChevronUpIcon style={icon} />
        </button>
        <button data-testid="pp-next-change" aria-label="Next change" title={h("nextChange", "Next change")} onClick={() => p.onChange(1)} style={headBtn}>
          <ChevronDownIcon style={icon} /> Next change
        </button>
        <button data-testid="pp-open-files" title={p.shortcut ? `Open the file explorer (${p.shortcut})` : "Open the file explorer"} onClick={p.onOpenFiles} style={headBtn}>
          <DocumentIcon style={icon} /> Open file… <kbd style={{ color: "#7f849c", fontSize: 10 }}>{p.shortcut}</kbd>
        </button>
        <button data-testid="pp-open-explorer" aria-label="Open in Repo Explorer" title={h("openExplorer", "Open in Repo Explorer")} disabled={!p.canOpenExplorer} onClick={p.onOpenExplorer} style={headBtn}>
          <ArrowTopRightOnSquareIcon style={icon} />
        </button>
      </div>
    </div>
  );
}
