/**
 * Pair Pilot's overlays on the editor (ADR 054): an edit's chapter card (or
 * the interstitial when it moves to another file) with the countdown ring
 * that makes its pause and narration explicit; and the thinking card, shown in
 * the agent strip while the agent generates its next step. Presentational only.
 */
import { ArrowRightIcon } from "@heroicons/react/24/outline";
import type { PairThinking } from "../../domain/pair-pilot/controller";
import { formatClock, type EditStage } from "../../domain/pair-pilot/timeline";
import { DEFAULT_CAPTION_SIZE, ringProgress } from "../../domain/pair-pilot/view";

/** After this long thinking, the card says the navigator can steer. */
export const STEER_HINT_MS = 20_000;

const MODE_TEXT: Record<string, string> = { replace: "replace", new: "new file", overwrite: "rewrite", append: "append" };

/** "replace 2 lines · +2 ~1". */
export function planText(stage: EditStage): string {
  const c = stage.chapter;
  const lines = c.endLine - c.startLine + 1;
  const plan = c.plan;
  const parts: string[] = [];
  if (plan) {
    if (plan.added - plan.modified > 0) parts.push(`+${plan.added - plan.modified}`);
    if (plan.removed - plan.modified > 0) parts.push(`−${plan.removed - plan.modified}`);
    if (plan.modified > 0) parts.push(`~${plan.modified}`);
  }
  if (c.mode === "delete") return `deletes the file${plan && plan.removed > 0 ? ` · −${plan.removed}` : ""}`;
  const what = c.mode === "new" ? "new file" : `${MODE_TEXT[c.mode] ?? c.mode} ${lines} line${lines === 1 ? "" : "s"}`;
  return [what, parts.join(" ")].filter(Boolean).join(" · ");
}

/** The countdown ring: the share of the beat left, drawn as an arc that empties. */
export function CountdownRing({ progress, phase }: { progress: number; phase: string }) {
  const r = 9;
  const length = 2 * Math.PI * r;
  return (
    <svg data-testid="pp-ring" data-phase={phase} data-progress={progress.toFixed(2)} width={24} height={24} viewBox="0 0 24 24" aria-label={phase === "narrate" ? "Narrating before typing" : "Next edit"}>
      <circle cx={12} cy={12} r={r} fill="none" stroke="#45475a" strokeWidth={2.5} />
      <circle cx={12} cy={12} r={r} fill="none" stroke="#cba6f7" strokeWidth={2.5} strokeDasharray={length} strokeDashoffset={length * progress} strokeLinecap="round" transform="rotate(-90 12 12)" />
    </svg>
  );
}

/**
 * The chapter card at the top of the editor: "EDIT 3 OF 7 · FILE · LINES
 * 4–5", the title, what it will do, and the ring. When the edit moves to
 * another file its card is first a centred interstitial over the dimmed
 * editor: the old path struck through, "→ new path", and the explanation.
 */
export function EditCard({ stage, position, total }: { stage: EditStage; position: number; total: number }) {
  const c = stage.chapter;
  const progress = ringProgress(stage.since, position, stage.ms);
  const fileName = c.file.split("/").pop() ?? c.file;
  if (c.switched && stage.phase === "card") {
    return (
      <div data-testid="pp-file-switch" data-file={c.file} style={{ position: "absolute", inset: 0, zIndex: 5, background: "rgba(17,17,27,0.82)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6, pointerEvents: "none" }}>
        {c.previous && <div style={{ color: "#6c7086", fontFamily: "ui-monospace, monospace", fontSize: 12, textDecoration: "line-through" }}>{c.previous}</div>}
        <div style={{ color: "#f5f5f5", fontFamily: "ui-monospace, monospace", fontSize: 16, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 8 }}>
          <ArrowRightIcon style={{ width: 16, height: 16 }} /> {c.file}
          <span style={{ color: "#a6adc8", fontWeight: 400 }}>· {c.mode === "new" ? "new file" : c.mode === "delete" ? "deleted" : `edit ${c.index} of ${total}`}</span>
        </div>
        {c.explanation && <div style={{ color: "#a6adc8", fontSize: 12, maxWidth: "70%", textAlign: "center" }}>“{c.explanation}”</div>}
        <CountdownRing progress={progress} phase={stage.phase} />
      </div>
    );
  }
  return (
    <div
      data-testid="pp-edit-card"
      data-index={c.index}
      data-phase={stage.phase}
      style={{ position: "absolute", top: 8, left: 12, right: 12, zIndex: 5, background: "rgba(49,38,77,0.94)", border: "1px solid #8c6fd6", borderRadius: 8, padding: "8px 12px", display: "flex", alignItems: "center", gap: 10, boxShadow: "0 6px 18px #0008", pointerEvents: "none" }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div data-testid="pp-edit-card-head" style={{ color: "#cba6f7", fontSize: 10, letterSpacing: "0.08em", textTransform: "uppercase", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Edit {c.index} of {total} · {fileName} · {c.startLine === c.endLine ? `line ${c.startLine}` : `lines ${c.startLine}–${c.endLine}`}
        </div>
        <div data-testid="pp-edit-card-title" style={{ color: "#f5f5f5", fontSize: 14, fontWeight: 600 }}>
          {c.title}
        </div>
        <div style={{ color: "#bac2de", fontSize: 11 }}>{planText(stage)}</div>
      </div>
      <CountdownRing progress={progress} phase={stage.phase} />
    </div>
  );
}

/**
 * The thinking card, in the agent strip (user-requested): what the agent waits
 * on with its time on the left, under a shimmer; my last message and its
 * reasoning at `fontSize` on the right, scrolling when long.
 */
export function ThinkingCard({ thinking, you, fontSize = DEFAULT_CAPTION_SIZE }: { thinking: PairThinking; /** My last message, shown as a quoted line above the reasoning. */ you?: string | null; /** The agent's words' font size (px), from Settings. */ fontSize?: number }) {
  return (
    <div data-testid="pp-thinking" data-kind={thinking.kind ?? "thinking"} style={{ flex: 1, minWidth: 0, display: "flex", gap: 12, position: "relative" }}>
      <style>{"@keyframes pp-shimmer{0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}"}</style>
      <div data-testid="pp-thinking-shimmer" style={{ position: "absolute", top: -6, left: -10, right: -10, height: 2, overflow: "hidden", pointerEvents: "none" }}>
        <div style={{ width: "35%", height: "100%", background: "linear-gradient(90deg, transparent, #89b4fa, transparent)", animation: "pp-shimmer 1.6s linear infinite" }} />
      </div>
      <div style={{ flexShrink: 0, maxWidth: "40%", minWidth: 0, display: "flex", flexDirection: "column", gap: 2, overflow: "hidden" }}>
        <div data-testid="pp-thinking-label" style={{ color: "#f5f5f5", fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {thinking.label ?? "Thinking…"} <span data-testid="pp-thinking-time" style={{ fontFamily: "ui-monospace, monospace", fontWeight: 400 }}>{formatClock(thinking.elapsedMs)}</span>
        </div>
        {thinking.detail && (
          <div data-testid="pp-thinking-detail" title={thinking.detail} style={{ color: "#7f849c", fontSize: 11, fontFamily: "ui-monospace, monospace", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {thinking.detail}
          </div>
        )}
        {thinking.lastAction && (
          <div data-testid="pp-thinking-after" style={{ color: "#a6adc8", fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            after: {thinking.lastAction}
          </div>
        )}
        {thinking.elapsedMs >= STEER_HINT_MS && (
          <div data-testid="pp-thinking-hint" style={{ color: "#f9e2af", fontSize: 11 }}>
            Still working — type to steer
          </div>
        )}
      </div>
      {(you || thinking.reasoning) && (
        <div style={{ flex: 1, minWidth: 0, overflowY: "auto", fontSize, lineHeight: 1.35 }}>
          {you && (
            <div data-testid="pp-thinking-you" style={{ color: "#89b4fa", marginBottom: 2, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
              You: {you}
            </div>
          )}
          {thinking.reasoning && (
            <div
              data-testid="pp-thinking-reasoning"
              style={{ color: "#bac2de", fontStyle: "italic", whiteSpace: "pre-wrap", wordBreak: "break-word", textAlign: "left", overflowY: "auto" }}
            >
              {thinking.reasoning}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
