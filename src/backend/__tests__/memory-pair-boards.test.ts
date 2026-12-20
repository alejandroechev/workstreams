import { describe, expect, it } from "vitest";
import { MemoryPairBoards } from "../memory-pair-boards";
import { MAX_BOARD_BYTES } from "../../domain/pair-pilot/boards";

/** localStorage, in memory. */
function storage() {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), map };
}

describe("MemoryPairBoards (the in-memory board store, ADR 062)", () => {
  it("creates, lists (by name) and reads boards per canonical folder", async () => {
    const port = new MemoryPairBoards({ storage: null });
    await port.createBoard("/work/a/", "plan", "notes");
    await port.createBoard("/work/a", "Login", "sketch");
    expect((await port.listBoards("/work/a")).map((b) => [b.name, b.type])).toEqual([
      ["Login", "sketch"],
      ["plan", "notes"],
    ]);
    expect(await port.listBoards("/work/b")).toEqual([]);
    const plan = await port.getBoard("/work/a", "PLAN");
    expect(plan).toMatchObject({ name: "plan", type: "notes", content: "" });
    expect(plan!.hash).toBeTruthy();
    expect(JSON.parse((await port.getBoard("/work/a", "login"))!.content)).toMatchObject({ type: "excalidraw", elements: [] });
    expect(await port.getBoard("/work/a", "nope")).toBeNull();
  });

  it("refuses a bad name, a duplicate (any case) and an unknown type", async () => {
    const port = new MemoryPairBoards({ storage: null });
    await port.createBoard("/w", "Plan", "notes");
    await expect(port.createBoard("/w", "plan", "sketch")).rejects.toThrow(/already exists/);
    await expect(port.createBoard("/w", "a/b", "notes")).rejects.toThrow(/can't contain/);
    await expect(port.createBoard("/w", "x", "doc" as never)).rejects.toThrow(/notes or sketch/);
  });

  it("saves only on the expected hash, of the same board and type; refuses past the size limit", async () => {
    const port = new MemoryPairBoards({ storage: null });
    const meta = await port.createBoard("/w", "plan", "notes");
    const first = (await port.getBoard("/w", "plan"))!;
    expect(await port.saveBoard("/w", { id: meta.id, type: "notes", content: "a", expectedHash: first.hash })).toMatchObject({ status: "saved" });
    expect(await port.saveBoard("/w", { id: meta.id, type: "notes", content: "b", expectedHash: first.hash })).toMatchObject({ status: "conflict", content: "a" });
    expect(await port.saveBoard("/w", { id: "other", type: "notes", content: "b", expectedHash: first.hash })).toMatchObject({ status: "missing" });
    const now = (await port.getBoard("/w", "plan"))!;
    expect(await port.saveBoard("/w", { id: meta.id, type: "sketch", content: "{}", expectedHash: now.hash })).toMatchObject({ status: "missing" });
    expect(await port.saveBoard("/w", { id: meta.id, type: "notes", content: "x".repeat(MAX_BOARD_BYTES + 1), expectedHash: now.hash })).toMatchObject({ status: "refused" });
    expect((await port.getBoard("/w", "plan"))!.content).toBe("a");
  });

  it("renames (keeping the id and content) and deletes by id", async () => {
    const port = new MemoryPairBoards({ storage: null });
    const meta = await port.createBoard("/w", "plan", "notes");
    await port.createBoard("/w", "other", "notes");
    await expect(port.renameBoard("/w", meta.id, "OTHER")).rejects.toThrow(/already exists/);
    expect(await port.renameBoard("/w", meta.id, "roadmap")).toMatchObject({ id: meta.id, name: "roadmap" });
    expect(await port.getBoard("/w", "plan")).toBeNull();
    await port.deleteBoard("/w", meta.id);
    expect((await port.listBoards("/w")).map((b) => b.name)).toEqual(["other"]);
  });

  it("survives a reload through its storage", async () => {
    const store = storage();
    await new MemoryPairBoards({ storage: store }).createBoard("/w", "plan", "notes");
    expect((await new MemoryPairBoards({ storage: store }).listBoards("/w")).map((b) => b.name)).toEqual(["plan"]);
  });

  it("writes an export's binary bytes into the workspace", async () => {
    const written: Array<[string, string]> = [];
    const port = new MemoryPairBoards({ storage: null, writeFile: (p, c) => void written.push([p, c]) });
    await port.writeBinaryFile("/w", "/w/design/a.png", btoa("\x89PNG"));
    expect(written).toEqual([["/w/design/a.png", "\x89PNG"]]);
    await expect(port.writeBinaryFile("/w", "/etc/x.png", "AA==")).rejects.toThrow(/outside/);
  });
});

describe("MemoryPairBoards: edge cases", () => {
  it("the root folder stays itself; stored junk reads as no boards", async () => {
    const { canonicalFolder } = await import("../memory-pair-boards");
    expect(canonicalFolder("/")).toBe("/");
    expect(canonicalFolder("/work/a//")).toBe("/work/a");
    for (const junk of ["{oops", '{"not":"rows"}']) {
      const s = storage();
      s.setItem("ws-memory-pair-boards", junk);
      expect(await new MemoryPairBoards({ storage: s }).listBoards("/work")).toEqual([]);
    }
  });

  it("renaming refuses a bad name and a board that's gone", async () => {
    const port = new MemoryPairBoards({ storage: null });
    const meta = await port.createBoard("/w", "plan", "notes");
    await expect(port.renameBoard("/w", meta.id, "a/b")).rejects.toThrow(/can't contain/);
    await port.deleteBoard("/w", meta.id);
    await expect(port.renameBoard("/w", meta.id, "roadmap")).rejects.toThrow("That board no longer exists.");
  });
});
