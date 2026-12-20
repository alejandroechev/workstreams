/**
 * "Take the wheel" (ADR 055): what the agent is told when the navigator
 * hands back — the files they changed or created, git-style diffs capped in
 * length, and their note. Pure.
 */
import { lineHunks, splitLines } from "./diff";
import { toLf } from "./eol";
import { isBoardPath } from "./boards";
import { parseScene } from "./sketch";
import { sceneChanges, type SceneChanges } from "./sketch-draw";

/** Who has the wheel: the agent, the agent finishing its step before handing over, or the navigator. */
export type WheelState = "agent" | "handing" | "driving";

/** The most diff lines a hand back carries (all files together). */
export const HANDBACK_DIFF_LINES = 200;

/** The navigator's words when "Take it now" cuts the agent's step short. */
export const TAKE_WHEEL_WORDS = "I'm taking the wheel now. Wait until I hand it back.";

/** A file the navigator touched while driving: as it was before (null: created) and as saved. */
export interface DriveChange {
  path: string;
  before: string | null;
  after: string;
}

export interface DriveFileSummary {
  path: string;
  change: "created" | "modified";
  added: number;
  removed: number;
}

const bare = (line: string) => line.replace(/\n$/, "");

/** The changed files with their +/− lines, and their unified diffs (no context), capped at `maxLines`. */
export function summarizeDrive(changes: readonly DriveChange[], maxLines = HANDBACK_DIFF_LINES): { files: DriveFileSummary[]; diff: string; truncated: boolean } {
  const files: DriveFileSummary[] = [];
  const out: string[] = [];
  let truncated = false;
  const push = (line: string) => {
    if (out.length < maxLines) out.push(line);
    else truncated = true;
  };
  for (const c of changes) {
    // Raw bytes decide what changed (review #8): a change of newlines only is still a change.
    if (c.before !== null && c.before === c.after) continue;
    // A Sketch board (ADR 062): what changed, element by element — never its JSON.
    const sketch = sketchBoardChange(c);
    if (sketch) {
      if (sketch.added + sketch.removed + sketch.changed === 0) continue;
      files.push({ path: c.path, change: c.before === null ? "created" : "modified", added: sketch.added, removed: sketch.removed });
      push(`Board ${c.path}:`);
      for (const line of sketch.lines.slice(0, 60)) push(`  ${line}`);
      continue;
    }
    const before = toLf(c.before ?? "");
    const after = toLf(c.after);
    if (c.before !== null && before === after) {
      files.push({ path: c.path, change: "modified", added: 0, removed: 0 });
      push(`--- ${c.path}`);
      push(`+++ ${c.path}`);
      push("(line endings changed)");
      continue;
    }
    const x = splitLines(before);
    const y = splitLines(after);
    const hunks = lineHunks(before, after);
    let added = 0;
    let removed = 0;
    for (const h of hunks) {
      added += h.newCount;
      removed += h.oldCount;
    }
    files.push({ path: c.path, change: c.before === null ? "created" : "modified", added, removed });
    push(`--- ${c.before === null ? "/dev/null" : c.path}`);
    push(`+++ ${c.path}`);
    for (const h of hunks) {
      push(`@@ -${h.oldCount === 0 ? h.oldStart : h.oldStart + 1},${h.oldCount} +${h.newCount === 0 ? h.newStart : h.newStart + 1},${h.newCount} @@`);
      const lines = (sign: string, list: string[], from: number, count: number) => {
        for (let i = from; i < from + count; i++) {
          push(`${sign}${bare(list[i]!)}`);
          if (i === list.length - 1 && !list[i]!.endsWith("\n")) push("\\ No newline at end of file");
        }
      };
      lines("-", x, h.oldStart, h.oldCount);
      lines("+", y, h.newStart, h.newCount);
    }
  }
  if (truncated) out.push("(truncated)");
  return { files, diff: out.join("\n"), truncated };
}

/**
 * What the agent is told about the navigator's drive: the files, their
 * diffs and the note. "" when nothing changed and there is no note.
 */
export function driveReport(changes: readonly DriveChange[], note: string, maxLines = HANDBACK_DIFF_LINES): string {
  const n = note.trim();
  const { files, diff } = summarizeDrive(changes, maxLines);
  const quoted = n ? `Their note: "${n}"` : "";
  if (files.length === 0) return n ? `The navigator changed no files. ${quoted}` : "";
  const list = files.map((f) => `- ${f.path} (${f.change}, +${f.added} −${f.removed})`).join("\n");
  return `Files the navigator changed:\n${list}\nDiffs:\n${diff}${quoted ? `\n${quoted}` : ""}`;
}

/** A driven Sketch board's changes, by element (null: not a sketch). */
function sketchBoardChange(c: DriveChange): SceneChanges | null {
  if (!isBoardPath(c.path)) return null;
  const isScene = (t: string | null) => t !== null && /^\s*\{/.test(t) && /"type"\s*:\s*"excalidraw"/.test(t);
  if (!isScene(c.after) || (c.before !== null && !isScene(c.before))) return null;
  return sceneChanges(parseScene(c.before ?? ""), parseScene(c.after));
}

/** The result of the call the agent was held on: it was not run. */
export function notRunResult(report: string): string {
  const changed = !report.startsWith("The navigator changed no files.");
  return changed
    ? `NOT RUN: the navigator took the wheel and changed files. ${report}\nRe-read files before editing; briefly acknowledge their changes with say; then continue.`
    : `NOT RUN: the navigator took the wheel but changed no files. ${report}\nBriefly acknowledge with say, then continue.`;
}

/** The result of further calls held during the same drive: not run either. */
export const NOT_RUN_AGAIN = "NOT RUN: the navigator took the wheel while this call waited (their changes are in another result). Re-read files before editing; then continue.";

/** A new prompt when the agent was idle at hand back. */
export function handBackPrompt(report: string): string {
  return `The navigator drove and changed: ${report}\nRe-read files before editing them, briefly acknowledge the changes with say. Continue.`;
}
