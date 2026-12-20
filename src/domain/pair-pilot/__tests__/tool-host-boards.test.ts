import { describe, expect, it } from "vitest";
import { PauseGate, gatedSleep } from "../pacing";
import { InterruptRouter } from "../router";
import { POP_MS, ToolHost, type PairUiEvent, type RenderReply, type RenderRequest, type SpeechPort, type UiPort, type WorkspaceIo } from "../tool-host";
import { readingTimeMs } from "../sentences";
import { BoardStore } from "../board-store";
import { shapeElement } from "../sketch";
import { MemoryPairBoards } from "../../../backend/memory-pair-boards";
import type { CommitOutcome, PairCommandResult, PairFile, PairSettings, PairStatus, TranscriptRole } from "../types";
import { ManualClock } from "./fake-clock";

const ws = "/work/space";
const at = (rel: string) => `${ws}/${rel}`;

class RecordingUi implements UiPort {
  messages: PairUiEvent[] = [];
  transcriptLog: Array<{ role: TranscriptRole; text: string }> = [];
  broadcast(msg: PairUiEvent) {
    this.messages.push(msg);
  }
  setStatus(_s: PairStatus) {}
  transcript(role: TranscriptRole, text: string) {
    this.transcriptLog.push({ role, text });
  }
  filesChanged() {}
  of<T extends PairUiEvent["type"]>(type: T): Extract<PairUiEvent, { type: T }>[] {
    return this.messages.filter((m) => m.type === type) as Extract<PairUiEvent, { type: T }>[];
  }
  last<T extends PairUiEvent["type"]>(type: T): Extract<PairUiEvent, { type: T }> | undefined {
    const all = this.of(type);
    return all[all.length - 1];
  }
}

const hashOf = (c: string) => `h${c.length}:${c}`;

/** The workspace in memory, binary writes included. */
class MemIo implements WorkspaceIo {
  files = new Map<string, string>();
  async readFile(abs: string): Promise<PairFile | null> {
    const content = this.files.get(abs);
    return content === undefined ? null : { content, hash: hashOf(content) };
  }
  async commit(abs: string, content: string, expectedHash: string | null): Promise<CommitOutcome> {
    const now = this.files.get(abs);
    if (expectedHash === null ? now !== undefined : now === undefined || hashOf(now) !== expectedHash) return "conflict";
    this.files.set(abs, content);
    return "committed";
  }
  async cancel() {}
  async writeBinary(abs: string, base64: string) {
    this.files.set(abs, atob(base64));
  }
  runCommand(): Promise<PairCommandResult> {
    return Promise.resolve({ code: 0, output: "", timedOut: false, killed: false });
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(opts: { speed?: number; playSpeed?: number; render?: (req: RenderRequest) => Promise<RenderReply>; boards?: BoardStore; io?: MemIo } = {}) {
  const clock = new ManualClock();
  const gate = new PauseGate();
  const ui = new RecordingUi();
  const io = opts.io ?? new MemIo();
  const router = new InterruptRouter({ sendPrompt: () => {} });
  const settings: PairSettings = { speed: (opts.speed ?? 10) * (opts.playSpeed ?? 1), muted: true, playSpeed: opts.playSpeed ?? 1 };
  const speech: SpeechPort = { speak: (text, signal) => (text.trim() ? gatedSleep(clock, gate, readingTimeMs(text), signal) : Promise.resolve()) };
  const boards = opts.boards ?? new BoardStore(new MemoryPairBoards({ storage: null }), ws);
  const host = new ToolHost({ workspace: ws, clock, gate, router, speech, ui, io, settings: () => settings, rng: () => 0.5, boards, ...(opts.render ? { render: opts.render } : {}) });
  router.turnStarted();
  async function run<T>(p: Promise<T>, stepMs = 50, max = 4000): Promise<T> {
    let done = false;
    let value!: T;
    p.then((v) => {
      done = true;
      value = v;
    });
    for (let i = 0; i < max && !done; i++) {
      await settle();
      await clock.advance(stepMs);
    }
    await settle();
    if (!done) throw new Error("tool did not finish");
    return value;
  }
  return { clock, gate, ui, io, router, settings, host, run, boards };
}

const els = (content: string) => (JSON.parse(content).elements as Array<{ id: string; type: string; text?: string; width: number; isDeleted?: boolean; containerId?: string }>).filter((e) => !e.isDeleted);

describe("text tools on board:<name> (Notes boards, ADR 062)", () => {
  it("type_code types into a Notes board (paced, a chapter) and saves it in the board store, never in the workspace", async () => {
    const t = setup();
    await t.boards.create("plan", "notes");
    const result = await t.run(t.host.typeCode({ path: "board:plan", code: "# Plan\n- Login\n", explanation: "Writing the plan.", title: "The plan" }));
    expect(result).toBe("typed 15 chars into board:plan");
    expect((await t.boards.read("plan"))!.content).toBe("# Plan\n- Login\n");
    expect(t.ui.of("editor_insert").length).toBeGreaterThan(3);
    expect(t.ui.of("edit_chapter")[0]).toMatchObject({ file: "board:plan", title: "The plan" });
    expect(t.ui.of("editor_open")[0]).toMatchObject({ path: "board:plan", boardType: "notes", boardId: expect.any(String) });
    expect(t.ui.last("editor_saved")).toEqual({ type: "editor_saved", path: "board:plan", content: "# Plan\n- Login\n" });
    expect([...t.io.files.keys()]).toEqual([]);
  });

  it("type_code on a board that doesn't exist creates a Notes board", async () => {
    const t = setup({ speed: 0 });
    expect(await t.run(t.host.typeCode({ path: "board:ideas", code: "x", explanation: "" }))).toBe("typed 1 chars into board:ideas");
    expect(await t.boards.read("ideas")).toMatchObject({ type: "notes", content: "x" });
    expect(t.ui.of("edit_chapter")[0]!.mode).toBe("new");
  });

  it("replace_code edits a Notes board", async () => {
    const t = setup({ speed: 0 });
    await t.boards.create("plan", "notes");
    await t.boards.write("plan", "- a\n- b\n", "");
    expect(await t.run(t.host.replaceCode({ path: "board:plan", find: "- b", replace: "- B", explanation: "" }))).toMatch(/^replaced/);
    expect((await t.boards.read("plan"))!.content).toBe("- a\n- B\n");
  });

  it("refuses the text tools on a Sketch board, and a bad name", async () => {
    const t = setup({ speed: 0 });
    await t.boards.create("login", "sketch");
    expect(await t.run(t.host.typeCode({ path: "board:login", code: "x", explanation: "" }))).toMatch(/^ERROR: board:login is a Sketch board/);
    expect(await t.run(t.host.typeCode({ path: "board:a/b", code: "x", explanation: "" }))).toMatch(/^ERROR: .*can't contain/);
    expect(await t.run(t.host.replaceCode({ path: "board:none", find: "a", replace: "b", explanation: "" }))).toMatch(/^ERROR: there's no board named "none"/);
  });

  it("a Notes board changed meanwhile is a conflict, not overwritten", async () => {
    const t = setup();
    await t.boards.create("plan", "notes");
    const p = t.host.typeCode({ path: "board:plan", code: "abcdefghij", explanation: "" });
    await settle();
    await t.clock.advance(300);
    await settle();
    await t.boards.write("plan", "theirs", "");
    expect(await t.run(p)).toMatch(/^ERROR: .*changed/);
    expect((await t.boards.read("plan"))!.content).toBe("theirs");
  });

  it("show_file shows a Notes board's lines", async () => {
    const t = setup({ speed: 0 });
    await t.boards.create("plan", "notes");
    await t.boards.write("plan", "a\nb\nc\n", "");
    expect(await t.run(t.host.showFile({ path: "board:plan", startLine: 2 }))).toBe("showing board:plan line 2");
    expect(t.ui.of("editor_focus")[0]).toEqual({ type: "editor_focus", path: "board:plan", startLine: 2, endLine: 2 });
    expect(await t.run(t.host.showFile({ path: "board:none" }))).toMatch(/^ERROR: there's no board named "none"/);
  });

  it("delete_file never deletes a board", async () => {
    const t = setup({ speed: 0 });
    await t.boards.create("plan", "notes");
    expect(await t.run(t.host.deleteFile({ path: "board:plan" }))).toMatch(/^ERROR: .*only the navigator/);
    expect(await t.boards.read("plan")).not.toBeNull();
  });

  it("an in-flight edit never lands on a note deleted and re-made under its name", async () => {
    const t = setup();
    await t.boards.create("plan", "notes");
    const p = t.host.typeCode({ path: "board:plan", code: "abcdefghijklmnop", explanation: "" });
    for (let i = 0; i < 20 && t.ui.of("editor_insert").length < 2; i++) {
      await settle();
      await t.clock.advance(50);
    }
    await t.boards.delete("plan");
    await t.boards.create("plan", "notes");
    expect(await t.run(p)).toMatch(/^ERROR: .*replaced/);
    expect((await t.boards.read("plan"))!.content).toBe("");
  });
});

describe("draw_on_board", () => {
  it("narrates first, then draws element by element (labels typed, arrows after both ends), a chapter; saved at the end", async () => {
    const t = setup();
    t.settings.narrateFirst = true;
    await t.boards.create("flow", "sketch");
    const result = await t.run(
      t.host.drawOnBoard({ board: "flow", explanation: "The login flow.", title: "Draw the login flow", elements: [{ type: "rectangle", id: "login", label: "Login" }, { type: "rectangle", id: "home", label: "Home" }, { type: "arrow", from: "login", to: "home", label: "ok" }] }),
    );
    expect(result).toMatch(/^drew 3 elements on board:flow/);
    expect(result).toContain('login (rectangle "Login")');
    const order = t.ui.messages.map((m) => m.type);
    expect(order.indexOf("sentence_start")).toBeLessThan(order.indexOf("editor_scene"));
    expect(t.ui.of("edit_chapter")[0]).toMatchObject({ file: "board:flow", mode: "draw", title: "Draw the login flow", plan: { added: 3, removed: 0, modified: 0 } });
    expect(t.ui.of("editor_open")[0]).toMatchObject({ path: "board:flow", boardType: "sketch" });
    const scenes = t.ui.of("editor_scene");
    expect(scenes.length).toBeGreaterThanOrEqual(3);
    const counts = scenes.map((s) => els(s.content).length);
    expect(counts.every((n, i) => i === 0 || n >= counts[i - 1]!)).toBe(true);
    // The arrow appears only once both of its ends are there.
    const arrowAt = scenes.findIndex((s) => els(s.content).some((e) => e.type === "arrow"));
    expect(els(scenes[arrowAt]!.content).filter((e) => e.type === "rectangle").length).toBe(2);
    expect(t.ui.of("editor_label").map((l) => l.text)).toContain("Login");
    expect(scenes[scenes.length - 1]!.focus).toEqual([expect.stringContaining("login-to-home")]);
    const saved = (await t.boards.read("flow"))!.content;
    expect(els(saved).filter((e) => e.type === "text").map((e) => e.text).sort()).toEqual(["Home", "Login", "ok"]);
    expect(t.ui.last("editor_saved")!.content).toBe(saved);
  });

  it("the first element pops in a beat after the card, so a rewind to the step's start shows the board before it", async () => {
    const t = setup();
    await t.boards.create("s", "sketch");
    const at: Record<string, number> = {};
    const broadcast = t.ui.broadcast.bind(t.ui);
    t.ui.broadcast = (m) => {
      if (!(m.type in at)) at[m.type] = t.clock.now();
      broadcast(m);
    };
    await t.run(t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle" }] }));
    expect(at.editor_scene! - at.edit_chapter!).toBeGreaterThanOrEqual(POP_MS);
  });

  it("nothing new appears while held; it carries on when released", async () => {
    const t = setup();
    await t.boards.create("s", "sketch");
    const p = t.host.drawOnBoard({ board: "s", explanation: "", elements: Array.from({ length: 6 }, (_, i) => ({ type: "rectangle" as const, label: `Box ${i}` })) });
    for (let i = 0; i < 30 && t.ui.of("editor_scene").length < 2; i++) {
      await settle();
      await t.clock.advance(50);
    }
    t.gate.pause();
    await settle();
    const frames = t.ui.of("editor_scene").length + t.ui.of("editor_label").length;
    for (let i = 0; i < 40; i++) {
      await settle();
      await t.clock.advance(50);
    }
    expect(t.ui.of("editor_scene").length + t.ui.of("editor_label").length).toBe(frames);
    t.gate.resume();
    expect(await t.run(p)).toMatch(/^drew 6 elements/);
  });

  it("draws faster at 2× than at 1×", async () => {
    const time = async (playSpeed: number) => {
      const t = setup({ playSpeed });
      await t.boards.create("r", "sketch");
      const start = t.clock.now();
      await t.run(t.host.drawOnBoard({ board: "r", explanation: "", elements: Array.from({ length: 6 }, (_, i) => ({ type: "rectangle" as const, label: `Box ${i}` })) }), 25);
      return t.clock.now() - start;
    };
    const one = await time(1);
    const two = await time(2);
    expect(two).toBeLessThanOrEqual(one * 0.7);
  });

  it("draws Mermaid converted in the tile; a failed conversion is an ERROR", async () => {
    const a = shapeElement("rectangle", "ma", 0, 0, 100, 40);
    const b = shapeElement("rectangle", "mb", 0, 100, 100, 40);
    const t = setup({ speed: 0, render: async (req) => (req.kind === "mermaid" ? { ok: true, data: JSON.stringify({ elements: [a, b] }) } : { ok: false, error: "no" }) });
    await t.boards.create("m", "sketch");
    expect(await t.run(t.host.drawOnBoard({ board: "m", explanation: "", mermaid: "flowchart TD\n A-->B" }))).toMatch(/^drew 2 elements/);
    expect(els((await t.boards.read("m"))!.content).map((e) => e.id)).toEqual(["ma", "mb"]);
    const t2 = setup({ speed: 0, boards: t.boards, render: async () => ({ ok: false, error: "Parse error on line 2" }) });
    expect(await t2.run(t2.host.drawOnBoard({ board: "m", explanation: "", mermaid: "flowchart TD\n A-->" }))).toBe("ERROR: couldn't convert the Mermaid diagram: Parse error on line 2");
    const t3 = setup({ speed: 0, boards: t.boards });
    expect(await t3.run(t3.host.drawOnBoard({ board: "m", explanation: "", mermaid: "flowchart TD\n A-->B" }))).toMatch(/^ERROR: couldn't convert the Mermaid diagram: /);
  });

  it("keeps the image files a Mermaid conversion returns", async () => {
    const files = { f1: { id: "f1", mimeType: "image/svg+xml", dataURL: "data:image/svg+xml;base64,AAAA", created: 1 } };
    const t = setup({ speed: 0, render: async () => ({ ok: true, data: JSON.stringify({ elements: [{ ...shapeElement("rectangle", "img", 0, 0, 100, 40), type: "image", fileId: "f1" }], files }) }) });
    await t.boards.create("m", "sketch");
    expect(await t.run(t.host.drawOnBoard({ board: "m", explanation: "", mermaid: "classDiagram\n A <|-- B" }))).toMatch(/^drew 1 element/);
    expect(JSON.parse((await t.boards.read("m"))!.content).files).toEqual(files);
  });

  it("refuses a Notes board; creates a missing Sketch board", async () => {
    const t = setup({ speed: 0 });
    await t.boards.create("plan", "notes");
    expect(await t.run(t.host.drawOnBoard({ board: "plan", explanation: "", elements: [{ type: "rectangle" }] }))).toMatch(/^ERROR: board:plan is a Notes board/);
    expect(await t.run(t.host.drawOnBoard({ board: "board:new one", explanation: "", elements: [{ type: "rectangle" }] }))).toMatch(/^drew 1 element/);
    expect((await t.boards.read("new one"))!.type).toBe("sketch");
  });

  it("an interruption keeps what was drawn (saved) and says what wasn't", async () => {
    const t = setup();
    await t.boards.create("s", "sketch");
    const p = t.host.drawOnBoard({ board: "s", explanation: "", elements: Array.from({ length: 8 }, (_, i) => ({ type: "rectangle" as const, id: `b${i}`, label: `Box ${i}` })) });
    for (let i = 0; i < 60 && t.ui.of("editor_scene").length < 3; i++) {
      await settle();
      await t.clock.advance(50);
    }
    t.router.onUtterance("wait");
    const result = await t.run(p);
    expect(result).toMatch(/^INTERRUPTED by the navigator\. Their words: "wait"\. The drawing on board:s was PARTLY done and saved: \d of 8 elements/);
    expect(result).toContain("NOT drawn yet");
    expect(els((await t.boards.read("s"))!.content).length).toBeGreaterThan(0);
  });

  it("a Stop rolls the drawing back: nothing is saved", async () => {
    const t = setup();
    await t.boards.create("s", "sketch");
    const before = (await t.boards.read("s"))!.content;
    const p = t.host.drawOnBoard({ board: "s", explanation: "", elements: Array.from({ length: 5 }, (_, i) => ({ type: "rectangle" as const, label: `Box ${i}` })) });
    for (let i = 0; i < 60 && t.ui.of("editor_scene").length < 2; i++) {
      await settle();
      await t.clock.advance(50);
    }
    void t.host.cancelActive();
    expect(await t.run(p)).toMatch(/^ABORTED/);
    expect((await t.boards.read("s"))!.content).toBe(before);
    expect(t.ui.last("editor_rollback")).toMatchObject({ path: "board:s", content: before });
  });

  it("a drawing on a sketch replaced by a note meanwhile writes nothing", async () => {
    const t = setup();
    await t.boards.create("s", "sketch");
    const p = t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle", label: "A" }, { type: "rectangle", label: "B" }] });
    for (let i = 0; i < 40 && t.ui.of("editor_scene").length < 1; i++) {
      await settle();
      await t.clock.advance(50);
    }
    await t.boards.delete("s");
    await t.boards.create("s", "notes");
    expect(await t.run(p)).toMatch(/^ERROR: .*replaced/);
    expect((await t.boards.read("s"))!.content).toBe("");
  });

  it("a drawing merges with elements another tile saved meanwhile (the committed scene shows)", async () => {
    const t = setup();
    await t.boards.create("s", "sketch");
    const p = t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle", id: "mine", label: "Mine" }] });
    for (let i = 0; i < 40 && t.ui.of("editor_scene").length < 1; i++) {
      await settle();
      await t.clock.advance(50);
    }
    const now = (await t.boards.read("s"))!;
    await t.boards.write("s", JSON.stringify({ ...JSON.parse(now.content), elements: [shapeElement("rectangle", "theirs", 500, 0, 10, 10)] }), now.content);
    expect(await t.run(p)).toMatch(/^drew 1 element/);
    const saved = (await t.boards.read("s"))!.content;
    expect(els(saved).map((e) => e.id).sort()).toEqual(["mine", "mine-label", "theirs"]);
    expect(t.ui.last("editor_saved")!.content).toBe(saved);
  });
});

describe("update_board_elements / delete_board_elements", () => {
  async function seeded() {
    const t = setup({ speed: 0 });
    await t.boards.create("s", "sketch");
    await t.run(t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle", id: "sidebar", label: "Sidebar", x: 0, y: 0, width: 300, height: 400 }, { type: "rectangle", id: "btn", label: "Old", x: 400, y: 0, width: 120, height: 40 }, { type: "rectangle", id: "third", x: 400, y: 100, width: 50, height: 50 }] }));
    return t.boards;
  }

  it("resizes and relabels by id, paced and narrated, a chapter; deletes by id", async () => {
    const boards = await seeded();
    const t = setup({ boards });
    const r1 = await t.run(t.host.updateBoardElements({ board: "s", explanation: "Making the sidebar narrower and renaming the button.", title: "Narrower sidebar", changes: [{ id: "sidebar", width: 200 }, { id: "btn", label: "Save" }] }));
    expect(r1).toBe('changed 2 elements on board:s: sidebar (resized 300×400 → 200×400), btn (label "Old" → "Save")');
    expect(t.ui.of("sentence_start")[0]!.text).toBe("Making the sidebar narrower and renaming the button.");
    expect(t.ui.of("edit_chapter")[0]).toMatchObject({ mode: "change", title: "Narrower sidebar" });
    expect(t.ui.of("editor_scene").length).toBeGreaterThanOrEqual(4);
    expect(t.ui.of("editor_label").map((l) => l.text)).toContain("Sa");
    const r2 = await t.run(t.host.deleteBoardElements({ board: "s", explanation: "Removing the extra box.", ids: ["third"] }));
    expect(r2).toBe("erased 1 element from board:s: third (rectangle)");
    expect(t.ui.of("edit_chapter")[1]).toMatchObject({ mode: "erase", plan: { removed: 1 } });
    const now = els((await boards.read("s"))!.content);
    expect(now.find((e) => e.id === "sidebar")!.width).toBe(200);
    expect(now.find((e) => e.containerId === "btn")!.text).toBe("Save");
    expect(now.some((e) => e.id === "third")).toBe(false);
  });

  it("an unknown id is an ERROR and changes nothing", async () => {
    const boards = await seeded();
    const before = (await boards.read("s"))!.content;
    const t = setup({ speed: 0, boards });
    expect(await t.run(t.host.updateBoardElements({ board: "s", explanation: "", changes: [{ id: "btn", label: "X" }, { id: "nope", width: 1 }] }))).toMatch(/^ERROR: no element with id "nope"/);
    expect(await t.run(t.host.deleteBoardElements({ board: "s", explanation: "", ids: ["ghost"] }))).toMatch(/^ERROR: no element with id "ghost"/);
    expect((await boards.read("s"))!.content).toBe(before);
    expect(t.ui.of("edit_chapter")).toEqual([]);
  });
});

describe("read_board", () => {
  it("a Notes board reads as its Markdown; the board comes forward (a tool step)", async () => {
    const t = setup({ speed: 0 });
    await t.boards.create("plan", "notes");
    await t.boards.write("plan", "# Plan\n- a\n", "");
    expect(await t.run(t.host.readBoard({ board: "plan" }))).toBe("# Plan\n- a\n");
    expect(t.ui.last("editor_open")).toMatchObject({ path: "board:plan", content: "# Plan\n- a\n", boardType: "notes" });
    expect(t.ui.of("tool_step")[0]).toMatchObject({ phase: "start", tool: "read_board", label: "Read `board:plan`" });
  });

  it("a Sketch board reads as text; with a PNG when asked for (rendered in the tile), else a note", async () => {
    const asked: string[] = [];
    const t = setup({ speed: 0, render: async (req) => (asked.push(req.kind), req.kind === "png" ? { ok: true, data: "iVBORw0KGgo=" } : { ok: false, error: "no" }) });
    await t.boards.create("s", "sketch");
    await t.run(t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle", id: "a", label: "A", x: 0, y: 0, width: 100, height: 50 }, { type: "rectangle", id: "b", label: "B", x: 300, y: 0, width: 100, height: 50 }, { type: "arrow", id: "a1", from: "a", to: "b", label: "go" }] }));
    const text = await t.run(t.host.readBoard({ board: "s" }));
    expect(text).toContain('- a: rectangle "A" at (0, 0) size 100×50');
    expect(text).toContain("- a1: A → B (go) — from a to b");
    expect(asked).toEqual([]);
    const rich = await t.run(t.host.readBoardRich({ board: "s" }));
    expect(rich.image).toEqual({ data: "iVBORw0KGgo=", mimeType: "image/png" });
    expect(rich.text).toContain("A snapshot of the board is attached");
    const t2 = setup({ speed: 0, boards: t.boards, render: async () => ({ ok: false, error: "the canvas could not render it" }) });
    const none = await t2.run(t2.host.readBoardRich({ board: "s" }));
    expect(none.image).toBeUndefined();
    expect(none.text).toContain("(Snapshot unavailable: the canvas could not render it.)");
    expect(await t2.run(t2.host.readBoard({ board: "missing" }))).toMatch(/^ERROR: there's no board named "missing"/);
    // A note never carries a picture.
    await t.boards.create("plan", "notes");
    expect((await t.run(t.host.readBoardRich({ board: "plan" }))).image).toBeUndefined();
  });
});

describe("create_board / list_boards", () => {
  it("creates a board (it opens), refuses a duplicate or a bad type; lists every board with its last change", async () => {
    const t = setup({ speed: 0 });
    expect(await t.run(t.host.createBoard({ name: "checkout", type: "sketch", explanation: "Let me sketch that." }))).toBe("created the Sketch board board:checkout (draw on it with draw_on_board).");
    expect(t.ui.last("editor_open")).toMatchObject({ path: "board:checkout", boardType: "sketch" });
    expect(t.ui.of("sentence_start")[0]!.text).toBe("Let me sketch that.");
    expect(await t.run(t.host.createBoard({ name: "Checkout", type: "notes" }))).toMatch(/^ERROR: A board named "Checkout" already exists/);
    expect(await t.run(t.host.createBoard({ name: "x", type: "canvas" as never }))).toMatch(/^ERROR: type is notes or sketch/);
    await t.run(t.host.createBoard({ name: "plan", type: "notes" }));
    expect(await t.run(t.host.listBoards())).toMatch(/^2 boards:\n- checkout \(sketch, changed just now, \d{4}-\d{2}-\d{2}T[\d:.]+Z\)\n- plan \(notes, changed just now, /);
    await t.boards.delete("checkout");
    await t.boards.delete("plan");
    expect(await t.run(t.host.listBoards())).toBe("No boards yet (create_board makes one).");
  });
});

describe("show_board", () => {
  it("points at elements (the board opens, an outline, the explanation spoken); no chapter, nothing changed", async () => {
    const t = setup({ speed: 0 });
    await t.boards.create("s", "sketch");
    await t.run(t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle", id: "a", x: 0, y: 0, width: 50, height: 50 }, { type: "rectangle", id: "b", x: 3000, y: 2000, width: 50, height: 50 }] }));
    const before = (await t.boards.read("s"))!.content;
    const chapters = t.ui.of("edit_chapter").length;
    expect(await t.run(t.host.showBoard({ board: "s", ids: ["a", "b"], explanation: "These two." }))).toBe("showing 2 elements on board:s");
    expect(t.ui.of("board_show")[0]).toEqual({ type: "board_show", path: "board:s", ids: ["a", "b"] });
    expect(t.ui.last("editor_open")).toMatchObject({ path: "board:s" });
    expect(t.ui.of("sentence_start").map((s) => s.text)).toContain("These two.");
    expect(t.ui.of("edit_chapter").length).toBe(chapters);
    expect(t.ui.of("tool_step").find((s) => s.phase === "start")).toMatchObject({ tool: "show_board", label: "Showed `board:s` · 2 elements" });
    expect((await t.boards.read("s"))!.content).toBe(before);
    expect(await t.run(t.host.showBoard({ board: "s", region: { x: 0, y: 0, width: 100, height: 100 } }))).toBe("showing a region of board:s");
    expect(await t.run(t.host.showBoard({ board: "s", ids: ["zz"] }))).toMatch(/^ERROR: no element with id "zz"/);
    expect(await t.run(t.host.showBoard({ board: "s" }))).toMatch(/^ERROR: give ids or a region/);
  });
});

describe("export_board", () => {
  const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 1, 2));
  const render = async (req: RenderRequest): Promise<RenderReply> => (req.kind === "svg" ? { ok: true, data: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' } : req.kind === "png" ? { ok: true, data: png } : { ok: false, error: "no" });

  it("writes a Notes board as .md and a Sketch board as .excalidraw / .svg / .png into the workspace, each a step", async () => {
    const t = setup({ speed: 0, render });
    await t.boards.create("plan", "notes");
    await t.boards.write("plan", "# Plan\n", "");
    await t.boards.create("login", "sketch");
    await t.run(t.host.drawOnBoard({ board: "login", explanation: "", elements: [{ type: "rectangle", id: "a", label: "Sign in" }] }));
    expect(await t.run(t.host.exportBoard({ board: "plan", format: "md", explanation: "Putting the plan in the repo." }))).toBe("exported board:plan to design/plan.md");
    expect(t.io.files.get(at("design/plan.md"))).toBe("# Plan\n");
    expect(await t.run(t.host.exportBoard({ board: "login", format: "excalidraw" }))).toBe("exported board:login to design/login.excalidraw");
    const file = JSON.parse(t.io.files.get(at("design/login.excalidraw"))!);
    expect(file.type).toBe("excalidraw");
    expect(file.elements.some((e: { text?: string }) => e.text === "Sign in")).toBe(true);
    expect(await t.run(t.host.exportBoard({ board: "login", format: "svg", folder: "docs" }))).toBe("exported board:login to docs/login.svg");
    expect(t.io.files.get(at("docs/login.svg"))!.startsWith("<svg")).toBe(true);
    expect(await t.run(t.host.exportBoard({ board: "login", format: "png" }))).toBe("exported board:login to design/login.png");
    expect(t.io.files.get(at("design/login.png"))!.slice(0, 4)).toBe("\x89PNG");
    expect(t.ui.of("file_changed").map((m) => m.title)).toEqual(["Exported board:plan → design/plan.md", "Exported board:login → design/login.excalidraw", "Exported board:login → docs/login.svg", "Exported board:login → design/login.png"]);
    expect(await t.run(t.host.exportBoard({ board: "plan", format: "png" }))).toMatch(/^ERROR: a Notes board exports as md/);
    expect(await t.run(t.host.exportBoard({ board: "plan", format: "md", folder: "../out" }))).toMatch(/^ERROR: .*folder/);
  });

  it("the navigator's export is a step too, overwrites an earlier one, and is bound to the board and content it was made of", async () => {
    const t = setup({ speed: 0, render });
    const meta = await t.boards.create("login", "sketch");
    const content = (await t.boards.read("login"))!.content;
    expect(await t.host.exportForNavigator({ board: "login", format: "svg", boardId: meta.id, content })).toEqual({ ok: true, path: "design/login.svg" });
    expect(await t.host.exportForNavigator({ board: "login", format: "excalidraw", boardId: meta.id, content })).toEqual({ ok: true, path: "design/login.excalidraw" });
    expect(await t.host.exportForNavigator({ board: "login", format: "excalidraw", boardId: meta.id, content })).toEqual({ ok: true, path: "design/login.excalidraw" });
    expect(t.ui.of("file_changed").length).toBe(3);
    expect(await t.host.exportForNavigator({ board: "login", format: "svg", boardId: "someone-else", content })).toEqual({ ok: false, error: expect.stringMatching(/replaced/) });
    expect(await t.host.exportForNavigator({ board: "login", format: "svg", boardId: meta.id, content: `${content} ` })).toEqual({ ok: false, error: expect.stringMatching(/changed/) });
  });
});
