import { describe, expect, it } from "vitest";
import { PairController, type PairVoice } from "../controller";
import type { CommitOutcome, PairAgentHandlers, PairCliRequest, PairCommandResult, PairPilotPort, PairSendRequest } from "../types";
import { MemoryPairBoards } from "../../../backend/memory-pair-boards";
import { RICH_RESULT_PREFIX, parseRichToolResult } from "../boards";
import { emptyScene, parseScene, serializeScene, shapeElement, boundText } from "../sketch";
import type { RenderReply, RenderRequest } from "../tool-host";
import { ManualClock, flush } from "./fake-clock";

/** A port the test drives by hand, its files in memory. */
class StubPort implements PairPilotPort {
  handlers: PairAgentHandlers | null = null;
  cli: ((req: PairCliRequest) => Promise<unknown>) | null = null;
  sends: PairSendRequest[] = [];
  files = new Map<string, string>();
  listModels = async () => ["m"];
  connect(_t: string, h: PairAgentHandlers) {
    this.handlers = h;
    return () => (this.handlers = null);
  }
  async send(_t: string, req: PairSendRequest) {
    this.sends.push(req);
    return { sessionId: "sess-1" };
  }
  async abort() {
    return 1;
  }
  async close() {}
  async readFile(_r: string, p: string) {
    const content = this.files.get(p);
    return content === undefined ? null : { content, hash: `h:${content}` };
  }
  async commitFile(_r: string, p: string, c: string, expectedHash: string | null): Promise<CommitOutcome> {
    const now = this.files.get(p);
    if (expectedHash === null ? now !== undefined : `h:${now}` !== expectedHash) return "conflict";
    this.files.set(p, c);
    return "committed";
  }
  async cancelOp() {}
  async listFiles() {
    return [...this.files.keys()].map((p) => p.replace(/^\/ws\//, ""));
  }
  async snapshot() {
    return {};
  }
  runCommand(): Promise<PairCommandResult> {
    return Promise.resolve({ code: 0, output: "", timedOut: false, killed: false });
  }
  async deletePath() {
    return null;
  }
  async killCommand() {}
  onCliRequest(_t: string, h: (req: PairCliRequest) => Promise<unknown>) {
    this.cli = h;
    return () => (this.cli = null);
  }
  async release() {
    return null;
  }
  onSwitchRequest() {
    return () => {};
  }
}

const voice = (): PairVoice => ({ speak: async () => {}, pause() {}, resume() {}, cancel() {}, setMuted() {} });
const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 1));
const render = async (req: RenderRequest): Promise<RenderReply> => (req.kind === "png" ? { ok: true, data: png } : req.kind === "svg" ? { ok: true, data: "<svg></svg>" } : { ok: false, error: "no mermaid here" });

function setup(opts: { boards?: MemoryPairBoards; workspace?: string } = {}) {
  const port = new StubPort();
  const boardsPort = opts.boards ?? new MemoryPairBoards({ storage: null, writeFile: (p, c) => void port.files.set(p, c) });
  const clock = new ManualClock();
  const c = new PairController({ tileId: "t1", workspace: opts.workspace ?? "/ws", port, voice: voice(), clock, rng: () => 0.5, boards: boardsPort, render, initial: { pauseMs: 0, changePauseMs: 0 } });
  c.connect();
  return { c, port, clock, boardsPort };
}

async function runUntil(clock: ManualClock, done: () => boolean, max = 600) {
  for (let i = 0; i < max && !done(); i++) {
    await flush();
    await clock.advance(50);
  }
}

const sceneWith = (...els: ReturnType<typeof shapeElement>[]) => serializeScene({ ...emptyScene(), elements: els });

describe("PairController: design boards (ADR 062)", () => {
  it("lists the folder's boards in its snapshot, kept fresh across tiles on the same folder; another folder sees none", async () => {
    const shared = new MemoryPairBoards({ storage: null });
    const a = setup({ boards: shared });
    const b = setup({ boards: shared });
    const other = setup({ boards: shared, workspace: "/elsewhere" });
    await a.c.createBoard("plan", "notes");
    await flush();
    await flush();
    expect(a.c.snapshot().boards.map((x) => x.name)).toEqual(["plan"]);
    expect(b.c.snapshot().boards.map((x) => x.name)).toEqual(["plan"]);
    expect(other.c.snapshot().boards).toEqual([]);
  });

  it("every prompt carries a short board list", async () => {
    const { c, port } = setup();
    await c.createBoard("checkout", "sketch");
    await flush();
    c.start("Build it");
    expect(port.sends[0]!.prompt).toMatch(/\[Boards\] checkout \(sketch, changed just now\)\. Address one as board:<name>\.$/);
  });

  it("runs the board tools: create_board, list_boards, draw_on_board; read_board's result carries the PNG for the engine", async () => {
    const { c, port, clock } = setup();
    c.start("x");
    const created = port.handlers!.onToolCall({ callId: "1", name: "create_board", args: { name: "login", type: "sketch" } });
    await runUntil(clock, () => c.snapshot().boards.length > 0);
    expect(await created).toBe("created the Sketch board board:login (draw on it with draw_on_board).");
    const drawn = port.handlers!.onToolCall({ callId: "2", name: "draw_on_board", args: { board: "login", explanation: "", elements: [{ type: "rectangle", id: "a", label: "A" }] } });
    let result = "";
    void drawn.then((r) => (result = r));
    await runUntil(clock, () => result !== "");
    expect(result).toMatch(/^drew 1 element on board:login/);
    expect(c.snapshot().liveDoc?.path).toBe("board:login");
    const read = port.handlers!.onToolCall({ callId: "3", name: "read_board", args: { board: "board:login" } });
    let out = "";
    void read.then((r) => (out = r));
    await runUntil(clock, () => out !== "");
    expect(out.startsWith(RICH_RESULT_PREFIX)).toBe(true);
    expect(parseRichToolResult(out)).toMatchObject({ text: expect.stringContaining('- a: rectangle "A"'), images: [{ data: png, mimeType: "image/png" }] });
    const listed = port.handlers!.onToolCall({ callId: "4", name: "list_boards", args: {} });
    let list = "";
    void listed.then((r) => (list = r));
    await runUntil(clock, () => list !== "");
    expect(list).toMatch(/^1 board:\n- login \(sketch, changed just now/);
    // The Tools pane shows read_board's text, never the picture's bytes.
    expect(c.snapshot().toolCalls.find((t) => t.tool === "read_board")!.result).not.toContain(RICH_RESULT_PREFIX);
  });

  it("show_board's outline is in the view at the playhead (rewound too); a board's type at the playhead", async () => {
    const { c, port, clock, boardsPort } = setup();
    await c.createBoard("s", "sketch");
    const id = (await boardsPort.getBoard("/ws", "s"))!;
    await boardsPort.saveBoard("/ws", { id: id.id, type: "sketch", content: sceneWith(shapeElement("rectangle", "a", 0, 0, 10, 10)), expectedHash: id.hash });
    c.start("x");
    const shown = port.handlers!.onToolCall({ callId: "1", name: "show_board", args: { board: "s", ids: ["a"], explanation: "This one." } });
    let r = "";
    void shown.then((x) => (r = x));
    await runUntil(clock, () => r !== "");
    expect(r).toBe("showing 1 element on board:s");
    expect(c.snapshot().view.point).toEqual({ path: "board:s", ids: ["a"] });
    expect(c.snapshot().playback.chapters).toEqual([]);
    expect(c.boardTypeAt("board:s")).toBe("sketch");
    expect(c.boardTypeAt("a.js")).toBeUndefined();
  });

  it("CLI parity: pair.boards, pair.board, pair.board.create and pair.board.export", async () => {
    const { c, port } = setup();
    expect(await port.cli!({ requestId: "1", cmd: "pair.board.create", params: { type: "notes", name: "plan" } })).toMatchObject({ board: { name: "plan", type: "notes" } });
    await expect(port.cli!({ requestId: "2", cmd: "pair.board.create", params: { type: "doc", name: "x" } })).rejects.toThrow(/notes or sketch/);
    await expect(port.cli!({ requestId: "2", cmd: "pair.board.create", params: { type: "notes", name: "PLAN" } })).rejects.toThrow(/already exists/);
    await c.boardEdit({ path: "board:plan", content: "# Plan\n- a\n" });
    expect(await c.flushBoardSaves(3000)).toEqual({ ok: true });
    expect(await port.cli!({ requestId: "3", cmd: "pair.boards", params: {} })).toMatchObject({ boards: [{ name: "plan", type: "notes", updated_at: expect.any(Number) }] });
    expect(await port.cli!({ requestId: "4", cmd: "pair.board", params: { name: "plan" } })).toEqual({ name: "plan", type: "notes", text: "# Plan\n- a\n" });
    await expect(port.cli!({ requestId: "5", cmd: "pair.board", params: { name: "nope" } })).rejects.toThrow(/no board named "nope"/);
    expect(await port.cli!({ requestId: "6", cmd: "pair.board.export", params: { name: "plan", format: "md" } })).toEqual({ path: "design/plan.md" });
    expect(port.files.get("/ws/design/plan.md")).toBe("# Plan\n- a\n");
    expect(await port.cli!({ requestId: "7", cmd: "pair.board.export", params: { name: "plan", format: "md", dir: "docs" } })).toEqual({ path: "docs/plan.md" });
    await expect(port.cli!({ requestId: "8", cmd: "pair.board.export", params: { name: "plan", format: "png" } })).rejects.toThrow(/exports as md/);
    // The export is a normal file change: a step in Changes.
    expect(c.snapshot().playback.chapters.map((ch) => ch.title)).toEqual(["Exported board:plan → design/plan.md", "Exported board:plan → docs/plan.md"]);
  });

  it("my own edits with the agent idle are saved to the board (debounced); a sketch merges with another tile's save", async () => {
    const shared = new MemoryPairBoards({ storage: null });
    const { c, clock } = setup({ boards: shared });
    const other = setup({ boards: shared });
    await c.createBoard("s", "sketch");
    const base = (await shared.getBoard("/ws", "s"))!.content;
    const mine = sceneWith(shapeElement("rectangle", "mine", 0, 0, 10, 10));
    await c.boardEdit({ path: "board:s", content: mine, base });
    expect(c.snapshot().boardDrafts["board:s"]).toMatchObject({ content: mine, saving: true });
    expect(c.boardSavesPending()).toBe(true);
    // Meanwhile another tile saves its own element.
    await other.c.boardEdit({ path: "board:s", content: sceneWith(shapeElement("rectangle", "theirs", 50, 0, 10, 10)), base });
    expect(await other.c.flushBoardSaves(3000)).toEqual({ ok: true });
    await runUntil(clock, () => !c.snapshot().boardDrafts["board:s"]?.saving, 40);
    const ids = parseScene((await shared.getBoard("/ws", "s"))!.content).elements.map((e) => e.id).sort();
    expect(ids).toEqual(["mine", "theirs"]);
    expect(c.boardSavesPending()).toBe(false);
    // The draft shows what was committed (both).
    expect(parseScene(c.snapshot().boardDrafts["board:s"]!.content).elements.length).toBe(2);
  });

  it("a note changed meanwhile is a conflict: my draft takes what's there now and the barrier says it wasn't saved", async () => {
    const shared = new MemoryPairBoards({ storage: null });
    const { c } = setup({ boards: shared });
    const other = setup({ boards: shared });
    await c.createBoard("plan", "notes");
    await c.boardEdit({ path: "board:plan", content: "mine", base: "" });
    await other.c.boardEdit({ path: "board:plan", content: "theirs", base: "" });
    expect(await other.c.flushBoardSaves(3000)).toEqual({ ok: true });
    expect(await c.flushBoardSaves(3000)).toMatchObject({ ok: false, reason: "refused" });
    expect(c.snapshot().boardDrafts["board:plan"]!.content).toBe("theirs");
    expect(c.snapshot().boardNotice).toMatch(/changed meanwhile/);
  });

  it("drawing on a sketch while the agent works takes the wheel; the drawing lands once I drive, and the hand back describes it", async () => {
    const { c, port, clock, boardsPort } = setup();
    const header = shapeElement("rectangle", "header", 0, 0, 200, 40);
    await c.createBoard("s", "sketch");
    const rec = (await boardsPort.getBoard("/ws", "s"))!;
    const base = sceneWith({ ...header, boundElements: [{ id: "header-label", type: "text" }] }, boundText(header, "header-label", "Header"));
    await boardsPort.saveBoard("/ws", { id: rec.id, type: "sketch", content: base, expectedHash: rec.hash });
    c.start("x");
    await flush();
    const search = shapeElement("rectangle", "search", 0, 100, 160, 40);
    const drawn = serializeScene({ ...parseScene(base), elements: [...parseScene(base).elements.map((e) => (e.id === "header" ? { ...e, x: 40 } : e.id === "header-label" ? { ...e, x: e.x + 40 } : e)), { ...search, boundElements: [{ id: "search-label", type: "text" }] }, boundText(search, "search-label", "Search")] });
    await c.boardEdit({ path: "board:s", content: drawn, base, boardId: rec.id });
    await runUntil(clock, () => c.snapshot().wheel.state === "driving", 40);
    expect(c.snapshot().wheel.state).toBe("driving");
    const atWheel = () => parseScene(c.snapshot().wheel.files["board:s"]?.content ?? "").elements;
    await runUntil(clock, () => atWheel().some((e) => e.id === "search"), 40);
    expect(atWheel().map((e) => e.id).sort()).toEqual(["header", "header-label", "search", "search-label"]);
    expect(atWheel().find((e) => e.id === "header")!.x).toBe(40);
    expect(await c.handBack("add search")).toBe(true);
    // The agent's next call is not run: its result tells what I changed.
    const prompt = await port.handlers!.onToolCall({ callId: "9", name: "say", args: { text: "next" } });
    expect(prompt).toMatch(/^NOT RUN: the navigator took the wheel/);
    expect(prompt).toContain('added rectangle "Search" (search)');
    expect(prompt).toContain('rectangle "Header" (header): moved');
    expect(prompt).toContain("add search");
    expect(parseScene((await boardsPort.getBoard("/ws", "s"))!.content).elements.some((e) => e.id === "search")).toBe(true);
  });

  it("typing on a note while the agent works takes the wheel and keeps the keystroke", async () => {
    const { c, clock, boardsPort } = setup();
    await c.createBoard("plan", "notes");
    const rec = (await boardsPort.getBoard("/ws", "plan"))!;
    await boardsPort.saveBoard("/ws", { id: rec.id, type: "notes", content: "- a\n", expectedHash: rec.hash });
    c.start("x");
    await flush();
    c.boardKeyTakeover({ path: "board:plan", sel: { from: 4, to: 4 }, edit: { kind: "insert", text: "-" } });
    c.boardKeyTakeover({ path: "board:plan", sel: { from: 4, to: 4 }, edit: { kind: "insert", text: " b" } });
    await runUntil(clock, () => c.snapshot().wheel.files["board:plan"]?.content === "- a\n- b", 40);
    expect(c.snapshot().wheel.state).toBe("driving");
    expect(c.snapshot().wheel.files["board:plan"]!.content).toBe("- a\n- b");
  });

  it("the navigator's export flushes my edits first and is of that board as saved; renaming and deleting are the navigator's", async () => {
    const { c, port, boardsPort } = setup();
    await c.createBoard("plan", "notes");
    await c.boardEdit({ path: "board:plan", content: "# saved first", base: "" });
    expect(await c.exportBoard("board:plan", "md", "design")).toEqual({ ok: true, path: "design/plan.md" });
    expect(port.files.get("/ws/design/plan.md")).toBe("# saved first");
    await c.renameBoard("board:plan", "roadmap");
    expect((await boardsPort.listBoards("/ws")).map((b) => b.name)).toEqual(["roadmap"]);
    await c.deleteBoard("board:roadmap");
    expect(await boardsPort.listBoards("/ws")).toEqual([]);
    expect(await c.exportBoard("board:roadmap", "md", "design")).toMatchObject({ ok: false });
  });

  it("a board's view content: fetched once, from the board listed under its name now", async () => {
    const { c, boardsPort } = setup();
    await c.createBoard("plan", "notes");
    const rec = (await boardsPort.getBoard("/ws", "plan"))!;
    await boardsPort.saveBoard("/ws", { id: rec.id, type: "notes", content: "v1", expectedHash: rec.hash });
    expect(c.boardView("board:plan")).toBeNull();
    await flush();
    await flush();
    expect(c.boardView("board:plan")).toMatchObject({ content: "v1", id: rec.id, type: "notes" });
    // Deleted and made again under its name: the old content is never the new board's.
    await c.deleteBoard("board:plan");
    await c.createBoard("plan", "sketch");
    await flush();
    await flush();
    const now = c.boardView("board:plan");
    expect(now === null || now.type === "sketch").toBe(true);
  });
});
