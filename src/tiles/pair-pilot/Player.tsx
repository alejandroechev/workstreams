/**
 * Pair Pilot v2's view of the present (ADR 052): subtitles over the editor.
 * Presentational only; the tile passes the playhead's view in.
 */
import { forwardRef } from "react";
import { PlayIcon } from "@heroicons/react/24/solid";
import type { CommandState, Subtitle } from "../../domain/pair-pilot/timeline";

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
            data-pp-keep-focus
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
