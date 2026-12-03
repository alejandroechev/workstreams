import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend } from "../memory-backend";

const { downscale } = vi.hoisted(() => ({ downscale: vi.fn(async (image: unknown) => image) }));
vi.mock("../../diagram/image-data", () => ({ downscaleImage: downscale }));
import { applyDemoSeed } from "../demo-seed";

describe("MemoryBackend diagram boards", () => {
  afterEach(() => { delete (window as unknown as { __WS_EMIT__?: unknown }).__WS_EMIT__; });

  it("creates boards in order per tile, renames, saves scenes and deletes", async () => {
    const backend = new MemoryBackend();
    const a = await backend.diagramCreateBoard("t1", "Board 1");
    const b = await backend.diagramCreateBoard("t1", " Ideas ");
    await backend.diagramCreateBoard("t2", "Elsewhere");
    expect((await backend.diagramListBoards("t1")).map((x) => [x.name, x.position])).toEqual([["Board 1", 0], ["Ideas", 1]]);
    await backend.diagramRenameBoard(a.id, "Flow");
    await backend.diagramSaveScene(b.id, '{"elements":[{"id":"x"}],"files":{}}');
    const [first, second] = await backend.diagramListBoards("t1");
    expect(first.name).toBe("Flow");
    expect(second.scene_json).toContain('"x"');
    await expect(backend.diagramSaveScene(b.id, "nope")).rejects.toThrow();
    await expect(backend.diagramCreateBoard("t1", "  ")).rejects.toThrow();
    await backend.diagramDeleteBoard(b.id);
    expect(await backend.diagramListBoards("t1")).toHaveLength(1);
  });

  it("queues agent additions with an announcement, resolves them, and drops boards with their tile", async () => {
    const emitted: Array<[string, unknown]> = [];
    (window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__ = (e, p) => emitted.push([e, p]);
    const backend = new MemoryBackend();
    const ws = await backend.createWorkstream("W", "/w");
    const tile = await backend.createTile(ws.id, "diagram", "Diagram", "{}");
    const board = await backend.diagramCreateBoard(tile.id, "Board 1");
    const one = backend.queueDiagramAddition(board.id, "flowchart LR\nA-->B");
    const two = backend.queueDiagramAddition(board.id, "bad");
    expect(emitted[0]).toEqual(["state-changed", { entity: "diagram", id: board.id, action: "addition_queued" }]);
    await backend.diagramResolveAddition(one.id, null);
    await backend.diagramResolveAddition(two.id, "Parse error");
    expect(await backend.diagramAdditions(board.id)).toEqual([expect.objectContaining({ id: two.id, status: "failed", error: "Parse error" })]);
    await backend.deleteTile(tile.id);
    expect(await backend.diagramListBoards(tile.id)).toEqual([]);
    expect(await backend.diagramAdditions(board.id)).toEqual([]);
  });

  describe("Prompt image (ADR 048)", () => {
    type Log = Array<{ cmd: string; args: Record<string, unknown> }>;
    const log = () => ((window as unknown as { __WS_INVOKE_LOG__?: Log }).__WS_INVOKE_LOG__ ??= []);
    afterEach(() => { delete (window as unknown as { __WS_INVOKE_LOG__?: unknown }).__WS_INVOKE_LOG__; });

    async function setup(command: string | null = "my-copilot --yolo") {
      const backend = new MemoryBackend();
      const project = await backend.createProject("P", "/p");
      if (command) await backend.updateProject(project.id, { copilot_command: command });
      const ws = await backend.createWorkstream("W", "/w", { projectId: project.id });
      const tile = await backend.createTile(ws.id, "diagram", "Diagram", "{}");
      const board = await backend.diagramCreateBoard(tile.id, "Ideas");
      return { backend, board, tile };
    }

    it("starts one run per generation, in a temp folder, with the wrapped prompt and the model", async () => {
      const { backend, board } = await setup();
      const added = await backend.diagramPromptImage(board.id, "a red fox, flat icon", "landscape", null);
      expect(added).toMatchObject({ kind: "prompt_image", status: "running", payload: { prompt: "a red fox, flat icon", shape: "landscape" } });
      const spawns = log().filter((e) => e.cmd === "diagram_image_start");
      expect(spawns).toHaveLength(1);
      const args = spawns[0].args.args as string[];
      expect(spawns[0].args.program).toBe("my-copilot");
      expect(args.slice(-2)).toEqual(["--model", "gpt-6-luna"]);
      expect(args[args.indexOf("-p") + 1]).toContain("<<<PROMPT\na red fox, flat icon\nPROMPT>>>");
      expect(String(spawns[0].args.cwd)).toContain("workstreams-image-");
      await expect(backend.diagramPromptImage(board.id, "  ", "square", null)).rejects.toThrow(/empty/);
    });

    it("stores a chosen quality and asks the tool for it", async () => {
      const { backend, board } = await setup();
      const added = await backend.diagramPromptImage(board.id, "fox", "square", null, "high");
      expect(added.payload).toMatchObject({ quality: "high" });
      const args = log().find((e) => e.cmd === "diagram_image_start")!.args.args as string[];
      expect(args[args.indexOf("-p") + 1]).toContain('pass quality "high"');
    });

    it("keeps a configured --model", async () => {
      const { backend, board } = await setup("my-copilot --model x");
      await backend.diagramPromptImage(board.id, "fox", "square", null);
      const args = log().find((e) => e.cmd === "diagram_image_start")!.args.args as string[];
      expect(args.filter((a) => a === "--model")).toHaveLength(1);
      expect(args).not.toContain("gpt-6-luna");
    });

    it("runs three per tile, refuses a fourth, and Cancel kills its pid and removes it", async () => {
      const { backend, board } = await setup();
      const ids = [];
      for (const p of ["1", "2", "3"]) ids.push((await backend.diagramPromptImage(board.id, p, "square", null)).id);
      await expect(backend.diagramPromptImage(board.id, "4", "square", null)).rejects.toThrow(/3 images/);
      expect(log().filter((e) => e.cmd === "diagram_image_start")).toHaveLength(3);
      const pid = log().filter((e) => e.cmd === "diagram_image_start")[1].args.pid;
      await backend.diagramImageCancel(ids[1]);
      expect(log().filter((e) => e.cmd === "diagram_image_kill")).toEqual([{ cmd: "diagram_image_kill", args: { additionId: ids[1], pid } }]);
      expect((await backend.diagramAdditions(board.id)).map((a) => a.id)).toEqual([ids[0], ids[2]]);
      // A late finish of a cancelled run inserts nothing.
      await backend.finishDiagramImage(ids[1], { image: { dataURL: "data:image/png;base64,AA==", width: 10, height: 10 } });
      expect((await backend.diagramAdditions(board.id)).map((a) => a.id)).toEqual([ids[0], ids[2]]);
      await backend.diagramPromptImage(board.id, "4", "square", null);
    });

    it("finishes with an image, a failure kind, or a timeout (killed); Retry runs again", async () => {
      const emitted: unknown[] = [];
      (window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__ = (_e, p) => emitted.push(p);
      const { backend, board } = await setup();
      const ok = await backend.diagramPromptImage(board.id, "fox", "landscape", { elementId: "e1", dataURL: "data:image/png;base64,AA==" });
      expect(log()[0].args.reference).toBe("data:image/png;base64,AA==");
      expect((log()[0].args.args as string[]).join(" ")).toContain("input_images");
      await backend.finishDiagramImage(ok.id, { image: { dataURL: "data:image/png;base64,BB==", width: 1024, height: 683 }, sentPrompt: "fox!" });
      const [ready] = await backend.diagramAdditions(board.id);
      expect(ready).toMatchObject({ status: "ready", payload: { sentPrompt: "fox!", image: { width: 1024, height: 683 } } });
      expect(ready.kind === "prompt_image" && ready.payload.sessionId && ready.payload.at).toBeTruthy();
      expect(emitted).toContainEqual({ entity: "diagram", id: board.id, action: "image_finished" });
      await backend.diagramResolveAddition(ok.id, null);

      const none = await backend.diagramPromptImage(board.id, "a", "square", null);
      await backend.finishDiagramImage(none.id, { fail: "not_available" });
      const blocked = await backend.diagramPromptImage(board.id, "b", "square", null);
      await backend.finishDiagramImage(blocked.id, { fail: "blocked", message: "blocked by safety" });
      const late = await backend.diagramPromptImage(board.id, "c", "square", null);
      await backend.finishDiagramImage(late.id, { timeout: true });
      const list = await backend.diagramAdditions(board.id);
      expect(list.map((a) => [a.status, a.kind === "prompt_image" ? a.payload.errorKind : null])).toEqual([["failed", "not_available"], ["failed", "blocked"], ["failed", "timed_out"]]);
      expect(list[0].error).toContain("plan or organisation policy");
      expect(list[1].error).toContain("blocked by safety");
      expect(list[2].error).toContain("3 minutes");
      expect(log().filter((e) => e.cmd === "diagram_image_kill").map((e) => e.args.additionId)).toEqual([late.id]);

      const retried = await backend.diagramImageStart(late.id);
      expect(retried).toMatchObject({ status: "running", error: null, payload: { prompt: "c", shape: "square" } });
      expect(retried.kind === "prompt_image" && retried.payload.errorKind).toBeFalsy();
      await expect(backend.diagramImageStart(late.id)).rejects.toThrow(/already running/);
    });

    it("deleting a board kills its runs, frees their slots and tells the tile (r1-f4)", async () => {
      const emitted: unknown[] = [];
      (window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__ = (_e, p) => emitted.push(p);
      const { backend, board, tile } = await setup();
      const other = await backend.diagramCreateBoard(tile.id, "Other");
      const ids = [];
      for (const p of ["1", "2", "3"]) ids.push((await backend.diagramPromptImage(board.id, p, "square", null)).id);
      const waiting = backend.queueDiagramPromptImage(other.id, "a lighthouse", "portrait");
      await expect(backend.diagramImageStart(waiting.id)).rejects.toThrow(/3 images/);
      const pids = log().filter((e) => e.cmd === "diagram_image_start").map((e) => e.args.pid);
      await backend.diagramDeleteBoard(board.id);
      expect(log().filter((e) => e.cmd === "diagram_image_kill").map((e) => [e.args.additionId, e.args.pid])).toEqual(ids.map((id, i) => [id, pids[i]]));
      expect(emitted).toContainEqual({ entity: "diagram", id: tile.id, action: "board_deleted" });
      expect((await backend.diagramImageStart(waiting.id)).status).toBe("running");
    });

    it("Cancel tells the tile a slot is free (r2-f6)", async () => {
      const emitted: unknown[] = [];
      (window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__ = (_e, p) => emitted.push(p);
      const { backend, board, tile } = await setup();
      const g = await backend.diagramPromptImage(board.id, "1", "square", null);
      await backend.diagramImageCancel(g.id);
      expect(emitted).toContainEqual({ entity: "diagram", id: tile.id, action: "image_cancelled" });
    });

    it("an image that doesn't decode fails the generation and tells the tile, but never revives a cancelled one (r3-f8)", async () => {
      const emitted: unknown[] = [];
      (window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__ = (_e, p) => emitted.push(p);
      const { backend, board } = await setup();
      const bad = await backend.diagramPromptImage(board.id, "x", "square", null);
      downscale.mockRejectedValueOnce(new Error("EncodingError: the image could not be decoded"));
      await backend.finishDiagramImage(bad.id, { image: { dataURL: "data:image/png;base64,iVBO", width: 4, height: 4 } });
      const [row] = await backend.diagramAdditions(board.id);
      expect(row).toMatchObject({ id: bad.id, status: "failed", payload: { errorKind: "error" } });
      expect(row.error).toContain("could not be read");
      expect(emitted).toContainEqual({ entity: "diagram", id: board.id, action: "image_finished" });
      // Cancelled while its image was being read: it stays gone.
      const late = await backend.diagramPromptImage(board.id, "y", "square", null);
      let finishRead!: (v: unknown) => void;
      downscale.mockImplementationOnce(() => new Promise((r) => { finishRead = r; }));
      const finishing = backend.finishDiagramImage(late.id, { image: { dataURL: "data:image/png;base64,AA==", width: 4, height: 4 } });
      await backend.diagramImageCancel(late.id);
      finishRead({ dataURL: "data:image/png;base64,AA==", width: 4, height: 4 });
      await finishing;
      expect((await backend.diagramAdditions(board.id)).map((a) => a.id)).toEqual([bad.id]);
    });

    it("an agent's generation waits for the tile, and an agent's image is queued", async () => {
      const emitted: unknown[] = [];
      (window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__ = (_e, p) => emitted.push(p);
      const { backend, board } = await setup();
      const queued = backend.queueDiagramPromptImage(board.id, "a lighthouse", "portrait");
      expect(queued).toMatchObject({ kind: "prompt_image", status: "pending" });
      expect(log()).toEqual([]);
      await backend.diagramImageStart(queued.id);
      expect(log()).toHaveLength(1);
      const image = await backend.queueDiagramImage(board.id, { dataURL: "data:image/png;base64,AA==", width: 20, height: 10 }, "a.png");
      expect(image).toMatchObject({ kind: "image", status: "pending", payload: { name: "a.png", image: { width: 20 } } });
      expect(emitted.filter((p) => (p as { action: string }).action === "addition_queued")).toHaveLength(2);
    });
  });

  it("seeds Diagram boards with their scenes", async () => {
    const backend = new MemoryBackend();
    await applyDemoSeed(backend, {
      workstreams: [{ name: "W", directory: "/w", tiles: [{ type: "diagram", title: "D", boards: [{ name: "Ideas", scene: { elements: [{ id: "a" }], files: {} } }, { name: "Empty" }] }] }],
    });
    const [ws] = await backend.listWorkstreams();
    const [tile] = await backend.listTiles(ws.id);
    const boards = await backend.diagramListBoards(tile.id);
    expect(boards.map((b) => b.name)).toEqual(["Ideas", "Empty"]);
    expect(JSON.parse(boards[0].scene_json).elements).toEqual([{ id: "a" }]);
  });
});
