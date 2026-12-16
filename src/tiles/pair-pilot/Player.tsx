/**
 * Pair Pilot's view of the present (ADR 052, ADR 054): subtitles over the
 * editor and the player bar with its chapter timeline. Presentational only;
 * the tile passes the playhead's view in.
 */
import { forwardRef, useState } from "react";
import { PlayIcon } from "@heroicons/react/24/solid";
import { ArrowUturnLeftIcon, ArrowUturnRightIcon, CheckIcon, ClipboardDocumentIcon, ForwardIcon, GlobeAltIcon, HandRaisedIcon, MinusIcon, PauseIcon, PlayIcon as PlayOutlineIcon, PlusIcon, SpeakerXMarkIcon } from "@heroicons/react/24/outline";
import type { PairPlayback } from "../../domain/pair-pilot/controller";
import { PLAY_SPEEDS, formatClock, type Chapter, type CommandState, type MarkerKind, type Subtitle, type ToolStep } from "../../domain/pair-pilot/timeline";
import { chapterPreview, chapterSegments, speedLabel } from "../../domain/pair-pilot/view";

const SUBTITLE_COLORS: Record<Subtitle["role"], string> = { agent: "#f5f5f5", navigator: "#89b4fa", question: "#f9e2af", reasoning: "#a6adc8" };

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
export const Subtitles = forwardRef<
  HTMLDivElement,
  {
    subtitle: Subtitle | null;
    command: CommandState | null;
    /** One of the agent's other tools at the playhead (ADR 057), and whether to show what it was asked and returned. */
    tool?: ToolStep | null;
    toolDetail?: boolean;
    onCommand(): void;
  }
>(function Subtitles(p, ref) {
  const question = p.subtitle?.role === "question" ? p.subtitle.text : null;
  return (
    <>
    {question !== null && <QuestionCard text={question} />}
    <div ref={ref} data-testid="pp-subtitles" style={{ position: "absolute", left: "8%", right: "8%", bottom: 10, textAlign: "center", pointerEvents: "none", zIndex: 3 }}>
      {p.subtitle && question === null && (
        <div
          data-testid="pp-subtitle"
          data-role={p.subtitle.role}
          style={{
            // Sentences keep two lines (the agent's question is its own card).
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical" as const,
            overflow: "hidden",
            margin: "0 auto",
            width: "fit-content",
            maxWidth: "100%",
            background: "rgba(0,0,0,0.78)",
            color: SUBTITLE_COLORS[p.subtitle.role],
            border: "1px solid transparent",
            borderRadius: 4,
            padding: "3px 10px",
            font: "14px/20px -apple-system, system-ui, sans-serif",
            fontWeight: 400,
            // The agent's reasoning, read as narration: italic and dimmer.
            fontStyle: p.subtitle.role === "reasoning" ? "italic" : "normal",
          }}
        >
          {p.subtitle.role === "reasoning" ? `Thinking: ${p.subtitle.text}` : p.subtitle.text}
        </div>
      )}
      {p.tool && !p.command && (
        <div style={{ marginTop: 4 }}>
          <button
            data-testid="pp-chip-tool"
            onClick={p.onCommand}
            title="Show in Tools"
            style={{ pointerEvents: "auto", display: "inline-flex", alignItems: "center", gap: 4, background: "#313244", border: "none", borderRadius: 9, padding: "1px 8px", color: p.tool.success === false ? "#f38ba8" : "#89dceb", font: "11px ui-monospace, monospace", cursor: "pointer" }}
          >
            <GlobeAltIcon style={{ width: 10, height: 10 }} />
            {p.tool.text}
            {!p.tool.done ? " …" : p.tool.success === false ? " → failed" : " → done"}
          </button>
          {p.toolDetail && (
            <div data-testid="pp-tool-step" style={{ pointerEvents: "auto", margin: "4px auto 0", maxWidth: "100%", maxHeight: "30cqh", overflowY: "auto", textAlign: "left", background: "rgba(17,17,27,0.92)", border: "1px solid #45475a", borderRadius: 6, padding: "4px 8px", font: "11px ui-monospace, monospace", color: "#bac2de", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
              <div data-testid="pp-tool-step-args">{p.tool.args}</div>
              {p.tool.result !== null && (
                <div data-testid="pp-tool-step-result" style={{ marginTop: 4, color: "#a6adc8" }}>
                  {p.tool.result}
                </div>
              )}
            </div>
          )}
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
    </>
  );
});

/**
 * The agent's open question (ask_navigator): centred like the Thinking card, in
 * its font, white with a yellow border and a raised hand. The whole message
 * shows (its own scroll when long), and Copy puts it on the clipboard — a
 * command it asks you to run included.
 */
function QuestionCard({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div style={{ position: "absolute", inset: 0, zIndex: 4, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
      <div
        data-testid="pp-question-card"
        style={{ pointerEvents: "auto", background: "rgba(30,30,46,0.96)", border: "1px solid #f9e2af", borderRadius: 10, padding: "10px 16px 12px", boxShadow: "0 8px 24px #000a", maxWidth: "70%", display: "flex", flexDirection: "column", gap: 6 }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, color: "#f9e2af", fontSize: 11, letterSpacing: "0.06em", textTransform: "uppercase" }}>
          <HandRaisedIcon data-testid="pp-question-icon" aria-hidden style={{ width: 15, height: 15 }} />
          <span>Needs your input</span>
          <button
            data-testid="pp-question-copy"
            onClick={copy}
            title="Copy the agent's message"
            style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 4, background: "transparent", border: "1px solid #45475a", borderRadius: 4, color: "#cdd6f4", fontSize: 11, padding: "1px 6px", cursor: "pointer", textTransform: "none", letterSpacing: 0 }}
          >
            {copied ? <CheckIcon style={{ width: 12, height: 12 }} /> : <ClipboardDocumentIcon style={{ width: 12, height: 12 }} />}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <div
          data-testid="pp-subtitle"
          data-role="question"
          style={{ color: "#f5f5f5", fontSize: 16, fontWeight: 600, lineHeight: 1.4, maxHeight: "50cqh", overflowY: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", textAlign: "left" }}
        >
          {text}
        </div>
      </div>
    </div>
  );
}

export const MARKER_COLORS: Record<MarkerKind, string> = { edit: "#cba6f7", command: "#a6e3a1", question: "#f9e2af", tool: "#89dceb" };

export interface PlayerBarProps {
  playback: PairPlayback;
  paused: boolean;
  label: string;
  /** The agent's status, for `data-status`. */
  status: string;
  onPlayPause(): void;
  onSlower(): void;
  onFaster(): void;
  /** Back to 1× (the voice plays again). */
  onNormalSpeed(): void;
  /** ↺: the start of this edit (twice quickly: the previous one). */
  onRestart(): void;
  onNextEdit(): void;
  onLive(): void;
  /** A click anywhere on the timeline (a chapter segment too) seeks there, like YouTube's. */
  onSeek(t: number): void;
  /** The navigator drives (ADR 055): every control is off. */
  disabled?: boolean;
  /** Handing over: the controls are off but the agent's last step still plays, so its speed can change. */
  speedEnabled?: boolean;
}

const NAVIGATOR_COLOR = "#94e2d5";

const playerBtn: React.CSSProperties = { height: 22, minWidth: 24, border: "1px solid #45475a", borderRadius: 4, background: "#2a2b3d", color: "#cdd6f4", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: "0 4px" };
const playerIcon = { width: 13, height: 13 };

/** A chapter's hover card on the timeline: time, edit number, title, file, +/− and a code preview (ADR 054). */
function ChapterHover({ chapter, left }: { chapter: Chapter; left: string }) {
  const preview = chapterPreview(chapter.before, chapter.after, 3);
  return (
    <div
      data-testid="pp-chapter-hover"
      data-index={chapter.index}
      style={{ position: "absolute", bottom: 16, left, transform: "translateX(-50%)", zIndex: 9, width: 230, background: "#1e1e2e", border: "1px solid #45475a", borderRadius: 6, padding: "6px 8px", boxShadow: "0 6px 18px #000a", pointerEvents: "none" }}
    >
      <div style={{ color: "#7f849c", fontSize: 10 }}>
        {formatClock(chapter.t)} · edit {chapter.index}
        {chapter.author === "navigator" && <span style={{ color: NAVIGATOR_COLOR, fontWeight: 600 }}> · You</span>}
      </div>
      <div style={{ color: "#cdd6f4", fontSize: 12, fontWeight: 600 }}>{chapter.title}</div>
      <div style={{ fontSize: 11, color: "#a6adc8", fontFamily: "ui-monospace, monospace" }}>
        {chapter.file} <span style={{ color: "#a6e3a1" }}>+{chapter.added}</span> <span style={{ color: "#f38ba8" }}>−{chapter.removed}</span>
      </div>
      {preview.length > 0 && (
        <pre style={{ margin: "4px 0 0", background: "#181825", borderRadius: 4, padding: "3px 6px", fontSize: 10, color: "#bac2de", overflow: "hidden", whiteSpace: "pre", textOverflow: "ellipsis" }}>{preview.join("\n")}</pre>
      )}
    </div>
  );
}

/**
 * The player bar (ADR 054): play/pause, the −/+ speed stepper, start of this
 * edit, next edit, the status, the chapter timeline (one segment per edit,
 * YouTube-style, with hover cards; commands and messages as ticks) and the
 * live chip, or "N behind · Back to live".
 */
export function PlayerBar(p: PlayerBarProps) {
  const { live, position, behind, markers, chapters, chapter, speed } = p.playback;
  const [hover, setHover] = useState<number | null>(null);
  const pct = (t: number) => (live > 0 ? `${Math.round((Math.min(t, live) / live) * 10_000) / 100}%` : "100%");
  const segments = chapterSegments(chapters, live);
  const hovered = hover === null ? null : chapters[hover - 1] ?? null;
  return (
    <div data-testid="pp-player" data-playhead={position} data-live={live} data-speed={speed} data-disabled={p.disabled ? "true" : "false"} style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 8px", borderTop: "1px solid #313244", background: "#181825", flexShrink: 0 }}>
      <div data-testid="pp-player-buttons" style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
        <button data-testid="pp-play" aria-label={p.paused ? "Play" : "Pause"} title="Play / pause (Option+Space)" disabled={p.disabled} onClick={p.onPlayPause} style={{ ...playerBtn, background: "#89b4fa", color: "#11111b", border: "none" }}>
          {p.paused ? <PlayOutlineIcon style={playerIcon} /> : <PauseIcon style={playerIcon} />}
        </button>
        <span data-testid="pp-speed" title="Playback speed — the voice only plays at 1×; at other speeds, subtitles only" style={{ display: "inline-flex", alignItems: "center", border: "1px solid #45475a", borderRadius: 4, overflow: "hidden" }}>
          <button data-testid="pp-slower" aria-label="Slower" title="Slower (Option+−)" disabled={(p.disabled && !p.speedEnabled) || speed <= PLAY_SPEEDS[0]} onClick={p.onSlower} style={{ ...playerBtn, border: "none", borderRadius: 0 }}>
            <MinusIcon style={playerIcon} />
          </button>
          <span data-testid="pp-speed-value" style={{ minWidth: 36, textAlign: "center", color: "#cdd6f4", fontSize: 11 }}>
            {speedLabel(speed)}
          </span>
          <button data-testid="pp-faster" aria-label="Faster" title="Faster (Option+=)" disabled={(p.disabled && !p.speedEnabled) || speed >= PLAY_SPEEDS[PLAY_SPEEDS.length - 1]!} onClick={p.onFaster} style={{ ...playerBtn, border: "none", borderRadius: 0 }}>
            <PlusIcon style={playerIcon} />
          </button>
        </span>
        {speed !== 1 && (
          <>
            <button data-testid="pp-normal-speed" aria-label="Back to 1×" title="Back to 1× (Option+0)" disabled={p.disabled && !p.speedEnabled} onClick={p.onNormalSpeed} style={{ ...playerBtn, fontSize: 11, fontWeight: 600, padding: "0 6px" }}>
              1×
            </button>
            <span data-testid="pp-voice-off" title="The voice only plays at 1×: at this speed you get subtitles only. Press 1× to hear it again." style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "#f9e2af", fontSize: 10, whiteSpace: "nowrap", border: "1px solid #f9e2af55", borderRadius: 9, padding: "0 6px" }}>
              <SpeakerXMarkIcon style={{ width: 11, height: 11 }} />
              Voice off · 1× only
            </span>
          </>
        )}
        <button data-testid="pp-restart" aria-label="Start of this edit" title="Start of this edit; twice: the previous edit (Option+←)" disabled={p.disabled || chapters.length === 0} onClick={p.onRestart} style={playerBtn}>
          <ArrowUturnLeftIcon style={playerIcon} />
        </button>
        <button data-testid="pp-next-edit" aria-label="Next edit" title="Next edit (Option+→)" disabled={p.disabled || !behind} onClick={p.onNextEdit} style={playerBtn}>
          <ForwardIcon style={playerIcon} />
        </button>
      </div>
      <span data-testid="pp-status" data-status={p.status} style={{ color: p.paused ? "#f9e2af" : "#a6adc8", fontSize: 11, whiteSpace: "nowrap", minWidth: 90 }}>
        {p.label}
      </span>
      <div
        data-testid="pp-timeline"
        onMouseLeave={() => setHover(null)}
        onClick={(e) => {
          if (p.disabled) return;
          const r = e.currentTarget.getBoundingClientRect();
          if (r.width > 0) p.onSeek(Math.round(((e.clientX - r.left) / r.width) * live));
        }}
        style={{ flex: 1, height: 10, position: "relative", margin: "0 6px", cursor: "pointer", minWidth: 40 }}
      >
        {segments.map((seg, i) => {
          const first = seg.chapters[0];
          const navigator = first !== undefined && chapters[first - 1]?.author === "navigator";
          const current = chapter !== null && seg.chapters.includes(chapter.index);
          const played = live > 0 ? Math.max(0, Math.min(1, (position - seg.from) / Math.max(1, seg.to - seg.from))) : 1;
          return (
            <div
              key={`${seg.from}-${i}`}
              data-testid="pp-chapter-seg"
              data-chapters={seg.chapters.join(",")}
              data-current={current ? "true" : "false"}
              data-author={navigator ? "navigator" : "agent"}
              title={first ? undefined : "Before the first edit"}
              onMouseEnter={() => setHover(first ?? null)}
              style={{ position: "absolute", left: pct(seg.from), width: `calc(${pct(seg.to - seg.from)} - 2px)`, top: current ? 1 : 2, height: current ? 8 : 6, background: "#45475a", borderRadius: 2, overflow: "hidden" }}
            >
              <div style={{ width: `${played * 100}%`, height: "100%", background: navigator ? NAVIGATOR_COLOR : "#89b4fa" }} />
            </div>
          );
        })}
        {markers
          .filter((m) => m.kind !== "edit")
          .map((m, i) => (
            <i
              key={`${m.t}-${i}`}
              data-testid="pp-tl-marker"
              data-kind={m.kind}
              data-t={m.t}
              title={`${m.kind}: ${m.label} (${formatClock(m.t)})`}
              onClick={(e) => {
                e.stopPropagation();
                if (!p.disabled) p.onSeek(m.t);
              }}
              style={{ position: "absolute", left: pct(m.t), top: -4, width: 5, height: 5, marginLeft: -2, borderRadius: 3, background: MARKER_COLORS[m.kind], cursor: "pointer" }}
            />
          ))}
        <div data-testid="pp-playhead" style={{ position: "absolute", left: pct(position), top: -2, width: 3, height: 14, marginLeft: -1, background: "#fff", borderRadius: 1, pointerEvents: "none" }} />
        {hovered && <ChapterHover chapter={hovered} left={pct(hovered.t)} />}
      </div>
      {behind ? (
        <button data-testid="pp-behind" disabled={p.disabled} onClick={p.onLive} title="Back to live (Option+L)" style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "#f9e2af", color: "#11111b", border: "none", borderRadius: 9, padding: "2px 8px", fontSize: 11, cursor: "pointer", whiteSpace: "nowrap" }}>
          <ArrowUturnRightIcon style={{ width: 11, height: 11 }} />
          {formatClock(p.playback.behindMs)} behind · Back to live
        </button>
      ) : (
        <span data-testid="pp-live-time" style={{ color: "#f38ba8", fontSize: 11, whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 4 }}>
          <span style={{ width: 6, height: 6, borderRadius: 3, background: "#f38ba8", display: "inline-block" }} />
          live {formatClock(live)}
        </span>
      )}
    </div>
  );
}
