/**
 * My edits on boards, as pure decisions: where a canvas change goes (only to the Sketch
 * board it was made on), how the drawing that took the wheel lands on the board as it is
 * then, and the keystroke that took the wheel on a note, replayed once I drive.
 */
import { boardNameOf, sameBoardName, type BoardMeta } from "./boards";
import { mergeScenes } from "./sketch";

export type SketchRoute = "drive" | "pending" | "own" | "take";

/**
 * Where a canvas change (made on `edit.path`) goes: saved at the wheel (`drive`), kept until
 * that board's draft is open at the wheel (`pending`), my own edit with the agent idle
 * (`own`), or — the agent working — it takes the wheel (`take`). Null: not a Sketch board
 * (a note, a file, a board that's gone or was replaced since): dropped, never written.
 */
export function sketchEditRoute(edit: { path: string; boardId?: string }, boards: readonly BoardMeta[], ctx: { driving: boolean; drivingPath: string | null; own: boolean }): SketchRoute | null {
  const name = boardNameOf(edit.path);
  if (name === null) return null;
  const board = boards.find((b) => sameBoardName(b.name, name));
  if (!board || board.type !== "sketch") return null;
  // Made on a board that's been replaced (deleted and made again under its name): not this one's.
  if (edit.boardId !== undefined && edit.boardId !== board.id) return null;
  if (ctx.driving) return ctx.drivingPath === edit.path ? "drive" : "pending";
  return ctx.own ? "own" : "take";
}

/** The drawing that took the wheel (made from `base`), onto the board as it is once I drive: per element, mine over theirs. */
export function takeoverScene(pending: { base: string; scene: string }, current: string): string {
  return mergeScenes(pending.base, current, pending.scene);
}

export type KeyEdit = { kind: "insert"; text: string } | { kind: "backspace" } | { kind: "delete" };

/** A key that edits text (null: navigation, a shortcut, a modifier alone). */
export function keyEditFor(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }): KeyEdit | null {
  if (e.metaKey || e.ctrlKey) return null;
  if (e.key === "Enter") return { kind: "insert", text: "\n" };
  if (e.key === "Tab") return { kind: "insert", text: "\t" };
  if (e.key === "Backspace") return { kind: "backspace" };
  if (e.key === "Delete") return { kind: "delete" };
  if ([...e.key].length === 1) return { kind: "insert", text: e.key };
  return null;
}

/** `edit` applied at the selection (clamped to the text): the new text and where the caret goes. */
export function applyKeyEdit(text: string, sel: { from: number; to: number }, edit: KeyEdit): { text: string; caret: number } {
  const clamp = (n: number) => Math.max(0, Math.min(text.length, n));
  let from = clamp(Math.min(sel.from, sel.to));
  let to = clamp(Math.max(sel.from, sel.to));
  if (edit.kind === "insert") return { text: text.slice(0, from) + edit.text + text.slice(to), caret: from + edit.text.length };
  if (from === to) {
    if (edit.kind === "backspace") from = Math.max(0, from - 1);
    else to = Math.min(text.length, to + 1);
  }
  return { text: text.slice(0, from) + text.slice(to), caret: from };
}
