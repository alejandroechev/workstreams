import { describe, expect, it } from "vitest";
import { MemoryPairBoards } from "../../../backend/memory-pair-boards";
import { BoardStore, onBoardsChanged } from "../board-store";
import type { PairBoardsPort } from "../types";

const ws = "/work/ws";
const fresh = () => new MemoryPairBoards({ storage: null });

describe("BoardStore (ADR 062): one workspace's boards over the port", () => {
  it("creates, lists and reads boards; a board's empty content", async () => {
    const boards = new BoardStore(fresh(), ws);
    await boards.create("plan", "notes");
    await boards.create("login", "sketch");
    expect((await boards.list()).map((b) => [b.name, b.type])).toEqual([
      ["login", "sketch"],
      ["plan", "notes"],
    ]);
    expect(await boards.read("plan")).toMatchObject({ type: "notes", content: "" });
    expect(JSON.parse((await boards.read("board:login"))!.content)).toMatchObject({ type: "excalidraw", elements: [] });
  });

  it("refuses a duplicate name (any case) and a bad name", async () => {
    const boards = new BoardStore(fresh(), ws);
    await boards.create("Plan", "notes");
    await expect(boards.create("plan", "sketch")).rejects.toThrow(/already exists/);
    await expect(boards.create("a/b", "notes")).rejects.toThrow(/can't contain/);
  });

  it("shares boards across stores on the same folder, not another", async () => {
    const port = fresh();
    await new BoardStore(port, ws).create("plan", "notes");
    expect((await new BoardStore(port, `${ws}/`).list()).map((b) => b.name)).toEqual(["plan"]);
    expect(await new BoardStore(port, "/work/other").list()).toEqual([]);
  });

  it("renames and deletes by name", async () => {
    const boards = new BoardStore(fresh(), ws);
    await boards.create("plan", "notes");
    await boards.write("plan", "x", "");
    await boards.rename("plan", "roadmap");
    expect((await boards.list()).map((b) => b.name)).toEqual(["roadmap"]);
    expect((await boards.read("roadmap"))!.content).toBe("x");
    expect(await boards.read("plan")).toBeNull();
    await boards.delete("roadmap");
    expect(await boards.list()).toEqual([]);
    await expect(boards.delete("roadmap")).rejects.toThrow(/no board named/);
  });

  it("writes notes only if they are still what the writer last saw", async () => {
    const boards = new BoardStore(fresh(), ws);
    await boards.create("plan", "notes");
    expect(await boards.write("plan", "a", "")).toMatchObject({ ok: true, before: "", content: "a" });
    expect(await boards.write("plan", "b", "")).toMatchObject({ ok: false, reason: "conflict", disk: "a" });
    expect((await boards.read("plan"))!.content).toBe("a");
    // Null: no check (Keep mine).
    expect(await boards.write("plan", "b", null)).toMatchObject({ ok: true, before: "a", content: "b" });
  });

  it("a missing board is never written", async () => {
    const boards = new BoardStore(fresh(), ws);
    expect(await boards.write("nope", "a", "")).toMatchObject({ ok: false, reason: "missing" });
  });

  it("merges sketches per element (last write wins) when the scene changed meanwhile", async () => {
    const boards = new BoardStore(fresh(), ws);
    await boards.create("s", "sketch");
    const base = (await boards.read("s"))!.content;
    const el = (id: string, x: number) => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version: 1, isDeleted: false });
    const scene = (els: unknown[]) => JSON.stringify({ ...JSON.parse(base), elements: els });
    expect((await boards.write("s", scene([el("A", 0)]), base)).ok).toBe(true);
    const out = await boards.write("s", scene([el("B", 50)]), base);
    expect(out.ok).toBe(true);
    // The merged content is what was committed (and what the writer is told).
    const ids = JSON.parse((await boards.read("s"))!.content).elements.map((e: { id: string }) => e.id).sort();
    expect(ids).toEqual(["A", "B"]);
    expect(out.ok && JSON.parse(out.content).elements.length).toBe(2);
  });

  it("a sketch save adding an id another save added meanwhile is a conflict, nothing dropped", async () => {
    const boards = new BoardStore(fresh(), ws);
    await boards.create("s", "sketch");
    const base = (await boards.read("s"))!.content;
    const scene = (id: string, x: number) => JSON.stringify({ ...JSON.parse(base), elements: [{ id, type: "rectangle", x, y: 0, width: 10, height: 10, version: 1 }] });
    expect((await boards.write("s", scene("email", 0), base)).ok).toBe(true);
    expect(await boards.write("s", scene("email", 99), base)).toMatchObject({ ok: false, reason: "conflict" });
    expect(JSON.parse((await boards.read("s"))!.content).elements[0].x).toBe(0);
  });

  it("a write meant for a board deleted and re-created under its name, or of the wrong type, is refused", async () => {
    const boards = new BoardStore(fresh(), ws);
    const first = await boards.create("plan", "notes");
    await boards.delete("plan");
    await boards.create("plan", "sketch");
    expect(await boards.write("plan", "# x", "", { id: first.id })).toMatchObject({ ok: false, reason: "missing" });
    expect((await boards.read("plan"))!.type).toBe("sketch");
    const now = (await boards.read("plan"))!;
    expect((await boards.write("plan", now.content, now.content, { id: now.id })).ok).toBe(true);
    // A sketch scene is never written into a note.
    await boards.create("notes", "notes");
    expect(await boards.write("notes", now.content, "", { type: "sketch" })).toMatchObject({ ok: false, reason: "missing" });
  });

  it("the size limit applies to what would be committed (a merge included)", async () => {
    const boards = new BoardStore(fresh(), ws, { maxBytes: 400 });
    await boards.create("s", "sketch");
    const base = (await boards.read("s"))!.content;
    const scene = (id: string) => JSON.stringify({ ...JSON.parse(base), elements: [{ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10, pad: "x".repeat(120) }] });
    expect((await boards.write("s", scene("A"), base)).ok).toBe(true);
    // Mine alone fits; merged with theirs it does not.
    expect(await boards.write("s", scene("B"), base)).toMatchObject({ ok: false, reason: "io", message: expect.stringMatching(/too big/) });
  });

  it("re-checks the store before committing: a save racing another from the same version merges (sketch) or conflicts (notes)", async () => {
    const port = fresh();
    const boards = new BoardStore(port, ws);
    await boards.create("plan", "notes");
    for (let i = 0; i < 5; i++) {
      const base = (await boards.read("plan"))!.content;
      const outs = await Promise.all([boards.write("plan", `a${i}`, base), boards.write("plan", `b${i}`, base)]);
      expect(outs.filter((o) => o.ok).length).toBe(1);
    }
  });

  it("a commit that keeps racing gives up as busy (tried again later), not as a conflict", async () => {
    const port = fresh();
    const boards = new BoardStore(port, ws);
    await boards.create("s", "sketch");
    const racing: PairBoardsPort = { ...port, listBoards: (r) => port.listBoards(r), getBoard: (r, n) => port.getBoard(r, n), createBoard: (r, n, t) => port.createBoard(r, n, t), renameBoard: (r, i, n) => port.renameBoard(r, i, n), deleteBoard: (r, i) => port.deleteBoard(r, i), writeBinaryFile: (r, p, d) => port.writeBinaryFile(r, p, d), saveBoard: async () => ({ status: "conflict", content: "", hash: "x" }) };
    const base = (await boards.read("s"))!.content;
    expect(await new BoardStore(racing, ws).write("s", base, base)).toMatchObject({ ok: false, reason: "busy" });
  });

  it("tells listeners when a workspace's boards change", async () => {
    const seen: string[] = [];
    const off = onBoardsChanged((w) => seen.push(w));
    const boards = new BoardStore(fresh(), `${ws}/`);
    await boards.create("plan", "notes");
    await boards.write("plan", "a", "");
    off();
    await boards.rename("plan", "x");
    expect(seen).toEqual([ws, ws]);
  });
});

describe("BoardStore: what the native store answers", () => {
  /** A port whose saves answer `outcome` (or throw it). */
  const answering = (outcome: Awaited<ReturnType<PairBoardsPort["saveBoard"]>> | Error) => {
    const port = fresh();
    port.saveBoard = async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    };
    return new BoardStore(port, ws);
  };

  it("a save that fails, a board gone at commit, and a save refused natively are each reported, never retried", async () => {
    const failing = answering(new Error("disk I/O error"));
    await failing.create("plan", "notes");
    expect(await failing.write("plan", "x", "")).toEqual({ ok: false, reason: "io", message: "board:plan could not be saved: disk I/O error" });
    const gone = answering({ status: "missing" });
    await gone.create("plan", "notes");
    expect(await gone.write("plan", "x", "")).toMatchObject({ ok: false, reason: "missing", message: "board:plan was deleted or replaced meanwhile; nothing was written." });
    const refused = answering({ status: "refused", message: "The board is too big." });
    await refused.create("plan", "notes");
    expect(await refused.write("plan", "x", "")).toEqual({ ok: false, reason: "io", message: "The board is too big." });
  });

  it("refuses an unknown type, and a rename to a bad name", async () => {
    const boards = new BoardStore(fresh(), ws);
    await expect(boards.create("x", "canvas" as never)).rejects.toThrow("A board is either notes or sketch.");
    await boards.create("plan", "notes");
    await expect(boards.rename("plan", "a/b")).rejects.toThrow(/can't contain/);
  });

  it("the folder's key ignores a trailing slash; the root stays itself", async () => {
    const { boardsKey } = await import("../board-store");
    expect(boardsKey("/work/ws/")).toBe(boardsKey("/work/ws"));
    expect(boardsKey("/")).toBe("/");
  });
});
