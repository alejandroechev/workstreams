/**
 * Pair Pilot v2's view of the present (ADR 052): subtitles over the editor,
 * the "behind live" chip and the DVR-style player bar. Presentational only;
 * the tile passes the playhead's view in.
 */
import { forwardRef } from "react";
import { PlayIcon } from "@heroicons/react/24/solid";
import { BackwardIcon, ChevronLeftIcon, ChevronRightIcon, ForwardIcon, PauseIcon, PlayIcon as PlayOutlineIcon, ArrowUturnRightIcon } from "@heroicons/react/24/outline";
import type { PairPlayback } from "../../domain/pair-pilot/controller";
import { formatClock, type CommandState, type MarkerKind, type Subtitle } from "../../domain/pair-pilot/timeline";

const SUBTITLE_COLORS: Record<Subtitle["role"], string> = { agent: "#f5f5f5", navigator: "#89b4fa", question: "#f9e2af" };

/** A command chip's text: "node f.js → exit 0" (running: "node f.js …"). */
export function commandChipText(c: CommandState): string {
  if (!c.done) return `${c.command} …`;
  return `${c.command} → ${c.timedOut ? "timed out" : `exit ${c.code ?? "?"}`}${c.killed && !c.timedOut ? " (killed)" : ""}`;
}

/**
 * Film-style subtitles at the bottom of the editor: the agent's sentence,
 * my last message (blue) or the agent's open question (highlighted), at most
 * two lines, and tool chips beneath. Clicks pass through, except on chips.
 */
export const Subtitles = forwardRef<HTMLDivElement, { subtitle: Subtitle | null; command: CommandState | null; onCommand(): void }>(function Subtitles(p, ref) {
  return (
    <div ref={ref} data-testid="pp-subtitles" style={{ position: "absolute", left: "8%", right: "8%", bottom: 10, textAlign: "center", pointerEvents: "none", zIndex: 3 }}>
      {p.subtitle && (
        <div
          data-testid="pp-subtitle"
          data-role={p.subtitle.role}
          style={{
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
            margin: "0 auto",
            width: "fit-content",
            maxWidth: "100%",
            background: "rgba(0,0,0,0.78)",
            color: SUBTITLE_COLORS[p.subtitle.role],
            border: p.subtitle.role === "question" ? "1px solid #f9e2af" : "1px solid transparent",
            borderRadius: 4,
            padding: "3px 10px",
            font: "14px/20px -apple-system, system-ui, sans-serif",
            fontWeight: p.subtitle.role === "question" ? 600 : 400,
          }}
        >
          {p.subtitle.text}
        </div>
      )}
      {p.command && (
        <div style={{ marginTop: 4 }}>
          <button
            data-testid="pp-chip-command"
            onClick={p.onCommand}
            title="Show in Tools"
            style={{
              pointerEvents: "auto",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              background: "#313244",
              border: "none",
              borderRadius: 9,
              padding: "1px 8px",
              color: p.command.done && p.command.code !== 0 ? "#f38ba8" : "#a6adc8",
              font: "11px ui-monospace, monospace",
              cursor: "pointer",
            }}
          >
            <PlayIcon style={{ width: 10, height: 10 }} />
            {commandChipText(p.command)}
          </button>
        </div>
      )}
    </div>
  );
});

/** "N behind — back to live", on the editor while rewound. */
export function BehindChip({ behindMs, onLive }: { behindMs: number; onLive(): void }) {
  return (
    <button
      data-testid="pp-behind"
      onClick={onLive}
      title="Back to live (Option+L)"
      style={{ position: "absolute", top: 6, right: 10, zIndex: 4, display: "inline-flex", alignItems: "center", gap: 4, background: "#f9e2af", color: "#11111b", border: "none", borderRadius: 9, padding: "2px 8px", font: "11px -apple-system, system-ui, sans-serif", cursor: "pointer" }}
    >
      <ArrowUturnRightIcon style={{ width: 11, height: 11 }} />
      {formatClock(behindMs)} behind — back to live
    </button>
  );
}

export const MARKER_COLORS: Record<MarkerKind, string> = { edit: "#cba6f7", command: "#a6e3a1", question: "#f9e2af" };

export interface PlayerBarProps {
  playback: PairPlayback;
  paused: boolean;
  label: string;
  /** The agent's status, for `data-status`. */
  status: string;
  onRewind(): void;
  onStepBack(): void;
  onPlayPause(): void;
  onStepForward(): void;
  onForward(): void;
  onSeek(t: number): void;
}

const playerBtn: React.CSSProperties = { width: 24, height: 20, border: "1px solid #45475a", borderRadius: 3, background: "#2a2b3d", color: "#cdd6f4", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: 0 };
const playerIcon = { width: 13, height: 13 };

/** The player bar under the editor: buttons, status, the timeline with its markers, and the live time. */
export function PlayerBar(p: PlayerBarProps) {
  const { live, position, behind, markers } = p.playback;
  const pct = (t: number) => (live > 0 ? `${Math.round((Math.min(t, live) / live) * 10_000) / 100}%` : "100%");
  return (
    <div data-testid="pp-player" data-playhead={position} data-live={live} style={{ display: "flex", alignItems: "center", gap: 5, padding: "5px 8px", borderTop: "1px solid #313244", background: "#181825", flexShrink: 0 }}>
      <div data-testid="pp-player-buttons" style={{ display: "inline-flex", gap: 4 }}>
        <button data-testid="pp-rewind" aria-label="Fast rewind" title="Fast rewind (Option+Shift+←)" onClick={p.onRewind} style={playerBtn}>
          <BackwardIcon style={playerIcon} />
        </button>
        <button data-testid="pp-step-back" aria-label="Step back" title="Step back (Option+←)" onClick={p.onStepBack} style={playerBtn}>
          <ChevronLeftIcon style={playerIcon} />
        </button>
        <button data-testid="pp-play" aria-label={p.paused ? "Play" : "Pause"} title="Play / pause (Option+Space)" onClick={p.onPlayPause} style={{ ...playerBtn, background: "#89b4fa", color: "#11111b", border: "none" }}>
          {p.paused ? <PlayOutlineIcon style={playerIcon} /> : <PauseIcon style={playerIcon} />}
        </button>
        <button data-testid="pp-step-forward" aria-label="Step forward" title="Step forward (Option+→)" onClick={p.onStepForward} style={playerBtn}>
          <ChevronRightIcon style={playerIcon} />
        </button>
        <button data-testid="pp-forward" aria-label="Fast forward" title="Fast forward (Option+Shift+→)" onClick={p.onForward} style={playerBtn}>
          <ForwardIcon style={playerIcon} />
        </button>
      </div>
      <span data-testid="pp-status" data-status={p.status} style={{ color: p.paused ? "#f9e2af" : "#a6adc8", fontSize: 11, whiteSpace: "nowrap", minWidth: 96 }}>
        {p.label}
      </span>
      <div
        data-testid="pp-timeline"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          if (r.width > 0) p.onSeek(Math.round(((e.clientX - r.left) / r.width) * live));
        }}
        style={{ flex: 1, height: 6, background: "#313244", borderRadius: 3, position: "relative", margin: "0 8px", cursor: "pointer", minWidth: 40 }}
      >
        <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: pct(position), background: "#89b4fa", borderRadius: 3 }} />
        {markers.map((m, i) => (
          <i
            key={`${m.t}-${i}`}
            data-testid="pp-tl-marker"
            data-kind={m.kind}
            data-t={m.t}
            title={`${m.kind}: ${m.label} (${formatClock(m.t)})`}
            onClick={(e) => {
              e.stopPropagation();
              p.onSeek(m.t);
            }}
            style={{ position: "absolute", left: pct(m.t), top: -3, width: 6, height: 12, marginLeft: -3, borderRadius: 2, background: MARKER_COLORS[m.kind], cursor: "pointer" }}
          />
        ))}
        <div data-testid="pp-live-edge" style={{ position: "absolute", right: -1, top: -3, width: 2, height: 12, background: "#f38ba8" }} />
        <div data-testid="pp-playhead" style={{ position: "absolute", left: pct(position), top: -4, width: 3, height: 14, marginLeft: -1, background: "#fff", pointerEvents: "none" }} />
      </div>
      <span data-testid="pp-live-time" style={{ color: "#7f849c", fontSize: 11, whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 4 }}>
        <span style={{ width: 6, height: 6, borderRadius: 3, background: behind ? "#6c7086" : "#f38ba8", display: "inline-block" }} />
        {behind ? `${formatClock(position)} / ` : ""}live {formatClock(live)}
      </span>
    </div>
  );
}
