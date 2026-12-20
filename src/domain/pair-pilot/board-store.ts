/**
 * One workspace's design boards over the {@link PairBoardsPort} (ADR 062),
 * with Kaksin's write rules: every write names the board's immutable id and
 * type (a write meant for a board deleted and made again under its name, or
 * a sketch scene aimed at a note, is refused); a write made from `expected`
 * onto a board that changed meanwhile is merged per element for a sketch
 * (the last write wins; clashing new ids conflict) and conflicts for notes;
 * the size limit applies to what would be committed; the store is re-checked
 * by hash at commit time (a racing save is re-read and merged again, a
 * commit that keeps racing gives up as "busy"). Every change is announced to
 * {@link onBoardsChanged}, so each tile on the folder sees it.
 */
import { MAX_BOARD_BYTES, boardNameOf, boardNameProblem, sameBoardName, type BoardMeta, type BoardType } from "./boards";
import { mergeScenes, sceneClashes } from "./sketch";
import type { PairBoardRecord, PairBoardsPort } from "./types";

export type BoardWrite =
  | { ok: true; before: string; content: string }
  | { ok: false; reason: "conflict" | "missing" | "io" | "busy"; message: string; disk?: string | null };

/** How many times a commit re-reads and retries when another save landed in between. */
export const WRITE_ATTEMPTS = 4;

type Listener = (workspace: string) => void;
const listeners = new Set<Listener>();

/** `cb(workspace)` after any change to a workspace's boards, from any tile. */
export function onBoardsChanged(cb: Listener): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

/** The workspace folder as boards are keyed (no trailing slash). */
export function boardsKey(workspace: string): string {
  return workspace.replace(/[\\/]+$/, "") || workspace;
}

/** A `board:<name>` path or a bare name, as a name. */
const nameOf = (nameOrPath: string) => (boardNameOf(nameOrPath) ?? nameOrPath).trim();

export class BoardStore {
  readonly key: string;
  private readonly maxBytes: number;

  constructor(
    private readonly port: PairBoardsPort,
    readonly workspace: string,
    opts: { maxBytes?: number } = {},
  ) {
    this.key = boardsKey(workspace);
    this.maxBytes = opts.maxBytes ?? MAX_BOARD_BYTES;
  }

  private changed(): void {
    for (const cb of [...listeners]) cb(this.key);
  }

  /** Every board, by name. */
  list(): Promise<BoardMeta[]> {
    return this.port.listBoards(this.workspace);
  }

  /** A board by name (or `board:<name>`); null: none. */
  read(nameOrPath: string): Promise<PairBoardRecord | null> {
    return this.port.getBoard(this.workspace, nameOf(nameOrPath));
  }

  async create(name: string, type: BoardType): Promise<BoardMeta> {
    const problem = boardNameProblem(name);
    if (problem) throw new Error(problem);
    if (type !== "notes" && type !== "sketch") throw new Error("A board is either notes or sketch.");
    const meta = await this.port.createBoard(this.workspace, name.trim(), type);
    this.changed();
    return meta;
  }

  private async find(nameOrPath: string): Promise<BoardMeta> {
    const name = nameOf(nameOrPath);
    const found = (await this.list()).find((b) => sameBoardName(b.name, name));
    if (!found) throw new Error(`There's no board named "${name}".`);
    return found;
  }

  async rename(nameOrPath: string, to: string): Promise<BoardMeta> {
    const problem = boardNameProblem(to);
    if (problem) throw new Error(problem);
    const board = await this.find(nameOrPath);
    const meta = await this.port.renameBoard(this.workspace, board.id, to.trim());
    this.changed();
    return meta;
  }

  async delete(nameOrPath: string): Promise<void> {
    const board = await this.find(nameOrPath);
    await this.port.deleteBoard(this.workspace, board.id);
    this.changed();
  }

  /**
   * Writes a board's content if it is still `expected` (what the writer last
   * saw; null: no check). The committed content comes back: a merge's, which
   * may differ from `content`.
   */
  async write(nameOrPath: string, content: string, expected: string | null, opts: { id?: string; type?: BoardType } = {}): Promise<BoardWrite> {
    const name = nameOf(nameOrPath);
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const r = await this.read(name);
      if (!r) return { ok: false, reason: "missing", message: `There's no board named "${name}".`, disk: null };
      // Meant for another board (this one replaced it under the same name), or of another type: never written.
      if ((opts.id !== undefined && r.id !== opts.id) || (opts.type !== undefined && r.type !== opts.type)) {
        return { ok: false, reason: "missing", message: `board:${r.name} was replaced (deleted and made again) since it was read; nothing was written.`, disk: null };
      }
      let next = content;
      if (expected !== null && r.content !== expected) {
        if (r.type !== "sketch") return { ok: false, reason: "conflict", message: `board:${r.name} changed since it was read.`, disk: r.content };
        const clashes = sceneClashes(expected, r.content, content);
        if (clashes.length) return { ok: false, reason: "conflict", message: `board:${r.name}: element ids ${clashes.join(", ")} were added by someone else meanwhile.`, disk: r.content };
        next = mergeScenes(expected, r.content, content);
      }
      // On what would be committed (a merge carries their elements and files too; unused files are pruned).
      if (new TextEncoder().encode(next).length > this.maxBytes) return { ok: false, reason: "io", message: `board:${r.name} is too big to save (over ${Math.round((this.maxBytes / 1024 / 1024) * 10) / 10} MB).` };
      let out;
      try {
        out = await this.port.saveBoard(this.workspace, { id: r.id, type: r.type, content: next, expectedHash: r.hash });
      } catch (e) {
        return { ok: false, reason: "io", message: `board:${r.name} could not be saved: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (out.status === "saved") {
        this.changed();
        return { ok: true, before: r.content, content: next };
      }
      if (out.status === "missing") return { ok: false, reason: "missing", message: `board:${r.name} was deleted or replaced meanwhile; nothing was written.`, disk: null };
      if (out.status === "refused") return { ok: false, reason: "io", message: out.message };
      // Another save landed between the read and the commit: read again, merge again.
      if (r.type !== "sketch" && expected !== null) return { ok: false, reason: "conflict", message: `board:${r.name} changed since it was read.`, disk: out.content };
    }
    return { ok: false, reason: "busy", message: `board:${name} kept changing while it was saved; try again.` };
  }
}
