/**
 * The in-memory board store (ADR 062): the same contract as the native
 * `pair_board_*` commands — boards per canonical workspace folder, unique
 * names (any case), immutable ids, saves conditional on the version hash, of
 * the same board and type, within the size limit — persisted in localStorage
 * when there is one, so a reload (E2E's restart) keeps them.
 */
import { MAX_BOARD_BYTES, boardNameProblem, emptyBoardContent, sameBoardName, type BoardMeta, type BoardType } from "../domain/pair-pilot/boards";
import { relativeTo } from "../domain/pair-pilot/paths";
import type { PairBoardRecord, PairBoardSaveOutcome, PairBoardsPort } from "../domain/pair-pilot/types";
import { fakeHash } from "./memory-pair-pilot";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface Row {
  id: string;
  workspace: string;
  name: string;
  type: BoardType;
  content: string;
  createdAt: number;
  updatedAt: number;
}

const KEY = "ws-memory-pair-boards";

/** The folder as the native side canonicalises it (no trailing slash). */
export function canonicalFolder(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  return trimmed || root;
}

export class MemoryPairBoards implements PairBoardsPort {
  private rows: Row[];
  private seq = 0;
  /** Distinct times, so "last change" orders saves even within one millisecond. */
  private last = 0;

  constructor(private readonly deps: { storage: StorageLike | null; writeFile?(path: string, content: string): void }) {
    let rows: unknown;
    try {
      rows = JSON.parse(deps.storage?.getItem(KEY) ?? "[]");
    } catch {
      rows = [];
    }
    this.rows = Array.isArray(rows) ? (rows as Row[]) : [];
  }

  private persist(): void {
    this.deps.storage?.setItem(KEY, JSON.stringify(this.rows));
  }

  private now(): number {
    this.last = Math.max(Date.now(), this.last + 1);
    return this.last;
  }

  private meta(r: Row): BoardMeta {
    return { id: r.id, name: r.name, type: r.type, createdAt: r.createdAt, updatedAt: r.updatedAt };
  }

  private of(root: string): Row[] {
    const ws = canonicalFolder(root);
    return this.rows.filter((r) => r.workspace === ws);
  }

  async listBoards(root: string): Promise<BoardMeta[]> {
    return this.of(root)
      .map((r) => this.meta(r))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  async getBoard(root: string, name: string): Promise<PairBoardRecord | null> {
    const r = this.of(root).find((x) => sameBoardName(x.name, name));
    return r ? { ...this.meta(r), content: r.content, hash: fakeHash(r.content) } : null;
  }

  async createBoard(root: string, name: string, type: BoardType): Promise<BoardMeta> {
    const problem = boardNameProblem(name);
    if (problem) throw new Error(problem);
    if (type !== "notes" && type !== "sketch") throw new Error("A board is either notes or sketch.");
    const clean = name.trim();
    if (this.of(root).some((r) => sameBoardName(r.name, clean))) throw new Error(`A board named "${clean}" already exists.`);
    const at = this.now();
    const row: Row = { id: `board-${at.toString(36)}-${++this.seq}-${Math.random().toString(36).slice(2, 8)}`, workspace: canonicalFolder(root), name: clean, type, content: emptyBoardContent(type), createdAt: at, updatedAt: at };
    this.rows.push(row);
    this.persist();
    return this.meta(row);
  }

  async renameBoard(root: string, id: string, name: string): Promise<BoardMeta> {
    const problem = boardNameProblem(name);
    if (problem) throw new Error(problem);
    const mine = this.of(root);
    const row = mine.find((r) => r.id === id);
    if (!row) throw new Error("That board no longer exists.");
    if (mine.some((r) => r.id !== id && sameBoardName(r.name, name))) throw new Error(`A board named "${name.trim()}" already exists.`);
    row.name = name.trim();
    row.updatedAt = this.now();
    this.persist();
    return this.meta(row);
  }

  async deleteBoard(root: string, id: string): Promise<void> {
    const ws = canonicalFolder(root);
    this.rows = this.rows.filter((r) => !(r.workspace === ws && r.id === id));
    this.persist();
  }

  async saveBoard(root: string, req: { id: string; type: BoardType; content: string; expectedHash: string }): Promise<PairBoardSaveOutcome> {
    const row = this.of(root).find((r) => r.id === req.id);
    if (!row || row.type !== req.type) return { status: "missing" };
    if (new TextEncoder().encode(req.content).length > MAX_BOARD_BYTES) return { status: "refused", message: `board:${row.name} is too big to save (over ${MAX_BOARD_BYTES / 1024 / 1024} MB).` };
    if (fakeHash(row.content) !== req.expectedHash) return { status: "conflict", content: row.content, hash: fakeHash(row.content) };
    row.content = req.content;
    row.updatedAt = this.now();
    this.persist();
    return { status: "saved", hash: fakeHash(row.content), updatedAt: row.updatedAt };
  }

  async writeBinaryFile(root: string, path: string, base64: string): Promise<void> {
    const rel = relativeTo(root, path);
    if (rel === null || rel === "") throw new Error(`${path} is outside the workspace.`);
    // The memory workspace keeps text: the bytes as a binary string (a PNG starts "\x89PNG").
    this.deps.writeFile?.(path, atob(base64));
  }
}
