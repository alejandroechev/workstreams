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

function setup(opts: { speed?: number; playSpeed?: number; render?: (req: RenderRequest) => Promise<RenderReply>; boards?: BoardStore; io?: WorkspaceIo & { files?: Map<string, string> }; withoutBoards?: boolean } = {}) {
  const clock = new ManualClock();
  const gate = new PauseGate();
  const ui = new RecordingUi();
  const io = (opts.io ?? new MemIo()) as MemIo;
  const router = new InterruptRouter({ sendPrompt: () => {} });
  const settings: PairSettings = { speed: (opts.speed ?? 10) * (opts.playSpeed ?? 1), muted: true, playSpeed: opts.playSpeed ?? 1 };
  const speech: SpeechPort = { speak: (text, signal) => (text.trim() ? gatedSleep(clock, gate, readingTimeMs(text), signal) : Promise.resolve()) };
  const boards = opts.boards ?? new BoardStore(new MemoryPairBoards({ storage: null }), ws);
  const host = new ToolHost({ workspace: ws, clock, gate, router, speech, ui, io, settings: () => settings, rng: () => 0.5, ...(opts.withoutBoards ? {} : { boards }), ...(opts.render ? { render: opts.render } : {}) });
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
    // Never held by the gate that holds the agent (the player paused, or the navigator at the wheel).
    t.gate.pause();
    expect(await t.host.exportForNavigator({ board: "login", format: "svg", boardId: meta.id, content })).toEqual({ ok: true, path: "design/login.svg" });
    t.gate.resume();
    expect(await t.host.exportForNavigator({ board: "login", format: "svg", boardId: "someone-else", content })).toEqual({ ok: false, error: expect.stringMatching(/replaced/) });
    expect(await t.host.exportForNavigator({ board: "login", format: "svg", boardId: meta.id, content: `${content} ` })).toEqual({ ok: false, error: expect.stringMatching(/changed/) });
  });
});

describe("board tools: refusals and failures", () => {
  const sketch = async (t: ReturnType<typeof setup>, name = "s") => {
    await t.boards.create(name, "sketch");
    await t.run(t.host.drawOnBoard({ board: name, explanation: "", elements: [{ type: "rectangle", id: "a", label: "A", x: 0, y: 0, width: 100, height: 50 }, { type: "rectangle", id: "b", x: 300, y: 0, width: 100, height: 50 }] }));
  };

  it("every board tool says so when the session has no boards", async () => {
    const t = setup({ speed: 0, withoutBoards: true });
    const none = "ERROR: boards aren't available in this session.";
    expect(await t.run(t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle" }] }))).toBe(none);
    expect(await t.run(t.host.updateBoardElements({ board: "s", changes: [{ id: "a", x: 1 }] }))).toBe(none);
    expect(await t.run(t.host.showBoard({ board: "s", ids: ["a"] }))).toBe(none);
    expect(await t.run(t.host.createBoard({ name: "s", type: "notes" }))).toBe(none);
    expect(await t.run(t.host.listBoards())).toBe(none);
    expect(await t.run(t.host.readBoard({ board: "s" }))).toBe(none);
    expect(await t.run(t.host.exportBoard({ board: "s", format: "md" }))).toBe(none);
    expect(await t.host.exportForNavigator({ board: "s", format: "md" })).toEqual({ ok: false, error: "boards aren't available here." });
  });

  it("a bad board name is refused by every tool that takes one", async () => {
    const t = setup({ speed: 0 });
    for (const result of [
      await t.run(t.host.drawOnBoard({ board: "a/b", explanation: "", elements: [{ type: "rectangle" }] })),
      await t.run(t.host.deleteBoardElements({ board: "", ids: ["x"] })),
      await t.run(t.host.createBoard({ name: "board:..", type: "notes" })),
      await t.run(t.host.readBoard({ board: "x\u0001" })),
    ])
      expect(result).toMatch(/^ERROR: (A board name can't contain|A board needs a name|That name isn't allowed)/);
  });

  it("update, erase and show refuse a missing board and a Notes board", async () => {
    const t = setup({ speed: 0 });
    await t.boards.create("plan", "notes");
    expect(await t.run(t.host.updateBoardElements({ board: "ghost", changes: [{ id: "a" }] }))).toBe(`ERROR: there's no board named "ghost" (list_boards lists them).`);
    expect(await t.run(t.host.deleteBoardElements({ board: "plan", ids: ["a"] }))).toMatch(/^ERROR: board:plan is a Notes board/);
    expect(await t.run(t.host.showBoard({ board: "board:plan", ids: ["a"] }))).toMatch(/^ERROR: board:plan is a Notes board/);
    expect(await t.run(t.host.showBoard({ board: "ghost", ids: ["a"] }))).toMatch(/^ERROR: there's no board named "ghost"/);
  });

  it("update and erase report what they did, singular or plural", async () => {
    const t = setup({ speed: 0 });
    await sketch(t);
    expect(await t.run(t.host.updateBoardElements({ board: "s", changes: [{ id: "a", x: 20 }], explanation: "" }))).toBe("changed 1 element on board:s: a (moved to (20, 0))");
    expect(await t.run(t.host.deleteBoardElements({ board: "s", ids: ["a", "b"], explanation: "" }))).toBe('erased 2 elements from board:s: a (rectangle "A"), b (rectangle)');
    expect(await t.run(t.host.deleteBoardElements({ board: "s", ids: [] }))).toBe("ERROR: give the ids of the elements to erase.");
  });

  it("a drawing that can't be planned changes nothing", async () => {
    const t = setup({ speed: 0 });
    await sketch(t);
    const before = (await t.boards.read("s"))!.content;
    expect(await t.run(t.host.drawOnBoard({ board: "s", explanation: "", components: [{ component: "slider" as never }] }))).toMatch(/^ERROR: unknown component "slider"/);
    expect(await t.run(t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle", id: "a" }] }))).toBe('ERROR: the id "a" is already on the board.');
    expect((await t.boards.read("s"))!.content).toBe(before);
  });

  it("Mermaid: no canvas, a canvas that throws, an unreadable answer, one that takes too long, or no elements are each an ERROR", async () => {
    const draw = (t: ReturnType<typeof setup>) => t.run(t.host.drawOnBoard({ board: "m", explanation: "", mermaid: "graph TD; A-->B" }), 1000);
    expect(await draw(setup({ speed: 0 }))).toBe("ERROR: couldn't convert the Mermaid diagram: the board canvas isn't available to render it");
    expect(await draw(setup({ speed: 0, render: async () => Promise.reject(new Error("mermaid exploded")) }))).toBe("ERROR: couldn't convert the Mermaid diagram: mermaid exploded");
    expect(await draw(setup({ speed: 0, render: async () => ({ ok: true, data: "{nope" }) }))).toBe("ERROR: couldn't convert the Mermaid diagram: the canvas's answer wasn't readable.");
    expect(await draw(setup({ speed: 0, render: () => new Promise<RenderReply>(() => {}) }))).toBe("ERROR: couldn't convert the Mermaid diagram: rendering took too long");
    expect(await draw(setup({ speed: 0, render: async () => ({ ok: true, data: JSON.stringify({ elements: "x" }) }) }))).toBe("ERROR: the diagram has no elements.");
  });

  it("show_board: a degenerate region still shows (at least 1×1); a region with a non-number isn't one", async () => {
    const t = setup({ speed: 0 });
    await sketch(t);
    expect(await t.run(t.host.showBoard({ board: "s", region: { x: 0, y: 0, width: 0, height: -5 } }))).toBe("showing a region of board:s");
    expect(t.ui.last("board_show")).toEqual({ type: "board_show", path: "board:s", region: { x: 0, y: 0, width: 1, height: 1 } });
    expect(await t.run(t.host.showBoard({ board: "s", region: { x: 0, y: Number.NaN, width: 1, height: 1 } }))).toBe("ERROR: give ids or a region to show.");
    expect(await t.run(t.host.showBoard({ board: "s", ids: ["a"] }))).toBe("showing 1 element on board:s");
  });

  it("create_board: a failing store is an ERROR; list_boards counts one board in the singular", async () => {
    class Failing extends BoardStore {
      override async create(): Promise<never> {
        throw new Error("the disk is full");
      }
    }
    const t = setup({ speed: 0, boards: new Failing(new MemoryPairBoards({ storage: null }), ws) });
    expect(await t.run(t.host.createBoard({ name: "x", type: "notes", explanation: "Making one." }))).toBe("ERROR: the disk is full");
    const u = setup({ speed: 0 });
    await u.boards.create("only", "notes");
    expect(await u.run(u.host.listBoards())).toMatch(/^1 board:\n- only \(notes, /);
  });

  it("read_board's snapshot: rendered once per content, 'empty image' when the canvas gives nothing, a note without a canvas", async () => {
    let renders = 0;
    const t = setup({ speed: 0, render: async () => (renders++, { ok: true, data: "iVBORw0KGgo=" }) });
    await sketch(t);
    await t.run(t.host.readBoardRich({ board: "s" }));
    expect((await t.run(t.host.readBoardRich({ board: "s" }))).image).toBeDefined();
    expect(renders).toBe(1);
    const empty = setup({ speed: 0, boards: t.boards, render: async () => ({ ok: true, data: "" }) });
    expect((await empty.run(empty.host.readBoardRich({ board: "s" }))).text).toContain("(Snapshot unavailable: empty image.)");
    const none = setup({ speed: 0, boards: t.boards });
    expect((await none.run(none.host.readBoardRich({ board: "s" }))).text).toContain("(Snapshot unavailable: the board canvas isn't available to render it.)");
  });
});

describe("export_board: refusals and failures", () => {
  const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 1, 2));
  const withSketch = async (render?: (req: RenderRequest) => Promise<RenderReply>, io?: WorkspaceIo) => {
    const t = setup({ speed: 0, ...(render ? { render } : {}), ...(io ? { io } : {}) });
    await t.boards.create("login", "sketch");
    return t;
  };

  it("a missing board, or a format its type doesn't have", async () => {
    const t = await withSketch();
    expect(await t.run(t.host.exportBoard({ board: "ghost", format: "md" }))).toBe(`ERROR: there's no board named "ghost" (list_boards lists them).`);
    expect(await t.run(t.host.exportBoard({ board: "login", format: "md" }))).toBe("ERROR: a Sketch board exports as excalidraw, svg or png.");
    expect(await t.host.exportForNavigator({ board: "ghost", format: "md" })).toEqual({ ok: false, error: `there's no board named "ghost".` });
    expect(await t.host.exportForNavigator({ board: "login", format: "md" })).toEqual({ ok: false, error: "a Sketch board exports as excalidraw, svg or png." });
  });

  it("a render that fails, gives nothing, or gives the wrong kind of file writes nothing", async () => {
    expect(await (async (t) => t.run(t.host.exportBoard({ board: "login", format: "svg" })))(await withSketch(async () => ({ ok: false, error: "no canvas" })))).toBe("ERROR: couldn't render the SVG: no canvas");
    expect(await (async (t) => t.run(t.host.exportBoard({ board: "login", format: "png" })))(await withSketch(async () => ({ ok: true, data: "" })))).toBe("ERROR: no PNG to write.");
    expect(await (async (t) => t.run(t.host.exportBoard({ board: "login", format: "svg" })))(await withSketch(async () => ({ ok: true, data: "<html></html>" })))).toBe("ERROR: that isn't an SVG.");
    const t = await withSketch(async () => ({ ok: true, data: btoa("GIF89a") }));
    expect(await t.run(t.host.exportBoard({ board: "login", format: "png" }))).toBe("ERROR: that isn't a PNG.");
    expect(t.io.files.size).toBe(0);
  });

  it("a workspace that can't write pictures, an export changed meanwhile, and a failing write", async () => {
    // A workspace with no binary writes (writeBinary is optional on WorkspaceIo).
    const noBinary = Object.defineProperty(new MemIo(), "writeBinary", { value: undefined });
    const t = await withSketch(async () => ({ ok: true, data: png }), noBinary);
    expect(await t.run(t.host.exportBoard({ board: "login", format: "png" }))).toBe("ERROR: writing pictures is not available here.");

    class Racing extends MemIo {
      override async commit(): Promise<CommitOutcome> {
        return "conflict";
      }
    }
    const r = await withSketch(undefined, new Racing());
    expect(await r.run(r.host.exportBoard({ board: "login", format: "excalidraw" }))).toBe("ERROR: design/login.excalidraw changed while it was exported; try again.");
    expect(await r.host.exportForNavigator({ board: "login", format: "excalidraw" })).toEqual({ ok: false, error: "design/login.excalidraw changed while it was exported; try again." });

    class Broken extends MemIo {
      override async commit(): Promise<CommitOutcome> {
        throw new Error("read-only file system");
      }
    }
    const b = await withSketch(undefined, new Broken());
    expect(await b.run(b.host.exportBoard({ board: "login", format: "excalidraw" }))).toBe("ERROR: read-only file system");
  });

  it("the agent's explanation is spoken before it exports", async () => {
    const t = await withSketch();
    expect(await t.run(t.host.exportBoard({ board: "login", format: "excalidraw", explanation: "Saving it to the repo." }))).toBe("exported board:login to design/login.excalidraw");
    expect(t.ui.of("sentence_start").map((s) => s.text)).toContain("Saving it to the repo.");
    expect(t.ui.transcriptLog).toContainEqual({ role: "agent", text: "Saving it to the repo." });
  });
});

describe("board saves the store won't take", () => {
  const untilScenes = async (t: ReturnType<typeof setup>, n: number) => {
    for (let i = 0; i < 60 && t.ui.of("editor_scene").length < n; i++) {
      await settle();
      await t.clock.advance(50);
    }
  };

  it("a drawing too big to save is an ERROR and the board is unchanged", async () => {
    const boards = new BoardStore(new MemoryPairBoards({ storage: null }), ws, { maxBytes: 1500 });
    const t = setup({ speed: 0, boards });
    await boards.create("s", "sketch");
    const before = (await boards.read("s"))!.content;
    expect(await t.run(t.host.drawOnBoard({ board: "s", explanation: "", elements: Array.from({ length: 4 }, (_, i) => ({ type: "rectangle" as const, id: `b${i}`, label: `Box ${i}` })) }))).toMatch(/^ERROR: board:s is too big to save/);
    expect((await boards.read("s"))!.content).toBe(before);
  });

  it("an element id someone else added meanwhile can't be merged: an ERROR that says to read the board again", async () => {
    const t = setup();
    await t.boards.create("s", "sketch");
    const p = t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle", id: "email", label: "Email" }] });
    await untilScenes(t, 1);
    const now = (await t.boards.read("s"))!;
    await t.boards.write("s", JSON.stringify({ ...JSON.parse(now.content), elements: [shapeElement("rectangle", "email", 500, 0, 10, 10)] }), now.content);
    expect(await t.run(p)).toBe("ERROR: board:s changed meanwhile in a way that can't be merged; read it again (read_board) and redo the change.");
    expect(JSON.parse((await t.boards.read("s"))!.content).elements.map((e: { x: number }) => e.x)).toEqual([500]);
  });

  it("an interrupted change whose save is refused says it was NOT saved", async () => {
    const boards = new BoardStore(new MemoryPairBoards({ storage: null }), ws, { maxBytes: 2500 });
    const t = setup({ boards });
    await boards.create("s", "sketch");
    await t.run(t.host.drawOnBoard({ board: "s", explanation: "", elements: [{ type: "rectangle", id: "a", x: 0, y: 0, width: 10, height: 10 }] }));
    const drawn = t.ui.of("editor_scene").length;
    // The first step alone (a restyle) is already too big; it's interrupted before the move.
    const p = t.host.updateBoardElements({ board: "s", explanation: "", changes: [{ id: "a", stroke_color: "x".repeat(3000) }, { id: "a", x: 300 }] });
    await untilScenes(t, drawn + 1);
    t.router.onUtterance("hold on");
    expect(await t.run(p)).toMatch(/^INTERRUPTED by the navigator\. Their words: "hold on"\..*The change to board:s was NOT saved: board:s is too big to save/s);
  });

  it("a note too big to save is an ERROR; typing into a note replaced by a sketch meanwhile is refused", async () => {
    const boards = new BoardStore(new MemoryPairBoards({ storage: null }), ws, { maxBytes: 10 });
    const t = setup({ speed: 0, boards });
    await boards.create("plan", "notes");
    expect(await t.run(t.host.typeCode({ path: "board:plan", code: "far more than ten bytes", explanation: "" }))).toMatch(/^ERROR: board:plan is too big to save/);
    expect(await t.run(t.host.replaceCode({ path: "board:ghost", find: "a", replace: "b", explanation: "" }))).toMatch(/^ERROR: there's no board named "ghost" \(list_boards lists them; type_code creates a Notes board\)\./);
  });
});
