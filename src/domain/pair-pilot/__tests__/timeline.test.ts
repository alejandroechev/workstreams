import { describe, expect, it, vi } from "vitest";
import { BaselineMemo, PLAY_SPEEDS, Playback, Timeline, applyEditor, formatClock } from "../timeline";
import { ManualClock } from "./fake-clock";

function setup() {
  const clock = new ManualClock();
  const tl = new Timeline(clock);
  const at = async (ms: number) => clock.advance(ms - clock.now());
  return { clock, tl, at };
}

/** A short pairing: a sentence, an edit typed in two chunks with its explanation, a command. */
async function scripted() {
  const s = setup();
  const { tl, at } = s;
  await at(100);
  tl.record({ kind: "sentence", text: "Hi! I'll drive." });
  await at(900);
  tl.record({ kind: "sentence_end" });
  await at(1000);
  tl.record({ kind: "open", path: "a.js", content: "" });
  tl.record({ kind: "sentence", text: "Writing a." });
  await at(1200);
  tl.record({ kind: "insert", path: "a.js", at: 0, text: "const a" });
  await at(1400);
  tl.record({ kind: "insert", path: "a.js", at: 7, text: " = 1;\n" });
  await at(1500);
  tl.record({ kind: "sentence_end" });
  tl.record({ kind: "saved", path: "a.js", content: "const a = 1;\n" });
  await at(2000);
  tl.record({ kind: "navigator", text: "why one?" });
  await at(2500);
  tl.record({ kind: "sentence", text: "Because." });
  await at(2600);
  tl.record({ kind: "sentence_end" });
  await at(3000);
  tl.record({ kind: "command", id: "t1", command: "node a.js" });
  await at(3100);
  tl.record({ kind: "output", id: "t1", data: "ok\n" });
  await at(3200);
  tl.record({ kind: "exit", id: "t1", code: 0, timedOut: false, killed: false });
  await at(4000);
  return s;
}

describe("Timeline clock", () => {
  it("advances with the clock, and not while frozen", async () => {
    const { tl, at } = setup();
    await at(1000);
    expect(tl.now()).toBe(1000);
    tl.freeze();
    tl.freeze();
    await at(3000);
    expect(tl.now()).toBe(1000);
    tl.unfreeze();
    await at(3500);
    expect(tl.now()).toBe(1500);
    tl.unfreeze();
    expect(tl.now()).toBe(1500);
  });

  it("stamps each event with the timeline time", async () => {
    const { tl, at } = setup();
    await at(250);
    tl.freeze();
    await at(5000);
    expect(tl.record({ kind: "navigator", text: "hi" })).toBe(250);
    expect(tl.events).toEqual([{ t: 250, kind: "navigator", text: "hi" }]);
  });
});

describe("Timeline beats and markers", () => {
  it("beats are sentence starts, edit starts and command ends", async () => {
    const { tl } = await scripted();
    expect(tl.beats()).toEqual([100, 1000, 2500, 3200]);
  });

  it("markers mark edits, commands and the navigator's messages", async () => {
    const { tl } = await scripted();
    expect(tl.markers()).toEqual([
      { t: 1000, kind: "edit", label: "a.js" },
      { t: 2000, kind: "question", label: "why one?" },
      { t: 3200, kind: "command", label: "node a.js → exit 0" },
    ]);
  });
});

describe("Timeline files", () => {
  it("rebuilds the agent's file at any time from the edit snapshots", async () => {
    const { tl } = await scripted();
    expect(tl.docAt(50)).toBeNull();
    expect(tl.docAt(1000)).toEqual({ path: "a.js", content: "", caret: null, highlight: null });
    expect(tl.docAt(1300)).toEqual({ path: "a.js", content: "const a", caret: 7, highlight: null });
    expect(tl.docAt(1450)?.content).toBe("const a = 1;\n");
    expect(tl.docAt(1500)).toEqual({ path: "a.js", content: "const a = 1;\n", caret: null, highlight: null });
    expect(tl.docAt(3900)?.path).toBe("a.js");
  });

  it("rebuilds a named file, and follows deletes and highlights", async () => {
    const { tl, at } = setup();
    tl.record({ kind: "open", path: "b.js", content: "abcdef" });
    await at(10);
    tl.record({ kind: "highlight", path: "b.js", from: 1, to: 3 });
    await at(20);
    tl.record({ kind: "delete", path: "b.js", from: 2, to: 3 });
    await at(30);
    tl.record({ kind: "open", path: "c.js", content: "c" });
    await at(40);
    tl.record({ kind: "rollback", path: "b.js", content: "abcdef" });
    expect(tl.docAt(10)).toEqual({ path: "b.js", content: "abcdef", caret: null, highlight: { from: 1, to: 3 } });
    // A delete clears the highlight, live and replayed alike (review #8).
    expect(tl.docAt(20)).toEqual({ path: "b.js", content: "abdef", caret: 2, highlight: null });
    expect(tl.docAt(30)?.path).toBe("c.js");
    expect(tl.fileAt("b.js", 30)).toBe("abdef");
    expect(tl.fileAt("b.js", 40)).toBe("abcdef");
    expect(tl.fileAt("b.js", 0)).toBe("abcdef");
    expect(tl.fileAt("zzz.js", 40)).toBeNull();
    expect(tl.hasFile("c.js")).toBe(true);
    expect(tl.hasFile("zzz.js")).toBe(false);
    expect(tl.paths()).toEqual(["b.js", "c.js"]);
  });
});

describe("Timeline subtitles and chips", () => {
  it("shows the agent's sentence while it is spoken", async () => {
    const { tl } = await scripted();
    expect(tl.subtitleAt(50)).toBeNull();
    expect(tl.subtitleAt(500)).toEqual({ role: "agent", text: "Hi! I'll drive." });
    expect(tl.subtitleAt(950)).toBeNull();
    expect(tl.subtitleAt(1100)).toEqual({ role: "agent", text: "Writing a." });
  });

  it("shows my message until the agent answers", async () => {
    const { tl } = await scripted();
    expect(tl.subtitleAt(2200)).toEqual({ role: "navigator", text: "why one?" });
    expect(tl.subtitleAt(2499)).toEqual({ role: "navigator", text: "why one?" });
    expect(tl.subtitleAt(2550)).toEqual({ role: "agent", text: "Because." });
  });

  it("keeps the agent's question up until I answer", async () => {
    const { tl, at } = setup();
    tl.record({ kind: "sentence", text: "Shall I?" });
    await at(500);
    tl.record({ kind: "sentence_end" });
    tl.record({ kind: "question", text: "Shall I?" });
    await at(9000);
    expect(tl.subtitleAt(8000)).toEqual({ role: "question", text: "Shall I?" });
    tl.record({ kind: "navigator", text: "yes" });
    expect(tl.subtitleAt(9000)).toEqual({ role: "navigator", text: "yes" });
    expect(tl.subtitleAt(8999)).toEqual({ role: "question", text: "Shall I?" });
  });

  it("shows the latest command as a chip, until the agent edits again", async () => {
    const { tl, at } = await scripted();
    expect(tl.commandAt(2999)).toBeNull();
    expect(tl.commandAt(3050)).toEqual({ id: "t1", command: "node a.js", output: "", code: null, done: false, timedOut: false, killed: false });
    expect(tl.commandAt(3900)).toEqual({ id: "t1", command: "node a.js", output: "ok\n", code: 0, done: true, timedOut: false, killed: false });
    tl.record({ kind: "open", path: "a.js", content: "x" });
    await at(4100);
    expect(tl.commandAt(4100)).toBeNull();
  });

  it("lists the sentences that start in a span, for replaying speech", async () => {
    const { tl } = await scripted();
    expect(tl.sentencesIn(0, 1000).map((e) => e.text)).toEqual(["Hi! I'll drive.", "Writing a."]);
    expect(tl.sentencesIn(100, 2500).map((e) => e.text)).toEqual(["Writing a.", "Because."]);
  });
});

describe("Playback", () => {
  it("is live until it steps back, then steps beat by beat and back to live", async () => {
    const { tl } = await scripted();
    const p = new Playback();
    const L = tl.now();
    expect(p.position(L)).toBe(4000);
    expect(p.behind).toBe(false);
    p.step(tl, -1, L);
    expect(p.position(L)).toBe(3200);
    p.step(tl, -1, L);
    expect(p.position(L)).toBe(2500);
    p.step(tl, 1, L);
    expect(p.position(L)).toBe(3200);
    p.step(tl, 1, L);
    expect(p.behind).toBe(false);
    p.step(tl, 1, L);
    expect(p.behind).toBe(false);
  });

  it("steps back to the start and no further", async () => {
    const { tl } = await scripted();
    const p = new Playback();
    for (let i = 0; i < 10; i++) p.step(tl, -1, tl.now());
    expect(p.position(tl.now())).toBe(0);
    p.step(tl, 1, tl.now());
    expect(p.position(tl.now())).toBe(100);
  });

  it("seeks, clamping into [0, live]", () => {
    const p = new Playback();
    p.seek(-5, 1000);
    expect(p.position(1000)).toBe(0);
    p.seek(400, 1000);
    expect([p.position(1000), p.behindMs(1000)]).toEqual([400, 600]);
    p.seek(1000, 1000);
    expect(p.behind).toBe(false);
    expect(p.behindMs(1000)).toBe(0);
  });

  it("steps its speed through 0.5× … 16×, clamped at both ends", () => {
    const p = new Playback();
    expect(p.speed).toBe(1);
    const up: number[] = [];
    for (let i = 0; i < 10; i++) up.push(p.stepSpeed(1));
    expect(up).toEqual([1.25, 1.5, 2, 3, 4, 6, 8, 12, 16, 16]);
    const down: number[] = [];
    for (let i = 0; i < 13; i++) down.push(p.stepSpeed(-1));
    expect(down).toEqual([12, 8, 6, 4, 3, 2, 1.5, 1.25, 1, 0.75, 0.5, 0.5, 0.5]);
    expect(PLAY_SPEEDS).toEqual([0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16]);
  });

  it("sets a speed from the list and refuses others", () => {
    const p = new Playback();
    expect(p.setSpeed(3)).toBe(true);
    expect(p.speed).toBe(3);
    expect(p.setSpeed(16)).toBe(true);
    expect(p.setSpeed(32)).toBe(false);
    expect(p.setSpeed(5)).toBe(false);
    expect(p.setSpeed(-1)).toBe(false);
    expect(p.speed).toBe(16);
  });

  it("advances at its speed and stops at the live edge, keeping its speed", () => {
    const p = new Playback();
    p.seek(1000, 10_000);
    p.setSpeed(4);
    expect(p.tick(500, 10_000)).toEqual({ from: 1000, to: 3000, reachedLive: false });
    expect(p.tick(5000, 10_000)).toEqual({ from: 3000, to: 10_000, reachedLive: true });
    expect([p.behind, p.speed]).toEqual([false, 4]);
    expect(p.tick(100, 10_000)).toEqual({ from: 10_000, to: 10_000, reachedLive: false });
  });

  it("goes live keeping the chosen speed", () => {
    const p = new Playback();
    p.seek(10, 100);
    p.setSpeed(0.5);
    p.live();
    expect([p.behind, p.speed]).toEqual([false, 0.5]);
  });
});

describe("show_file's focus (user-requested)", () => {
  it("outlines the shown lines until the agent's next editor step, command or edit; it is a marker, and the file replays", async () => {
    const clock = new ManualClock();
    const tl = new Timeline(clock);
    await clock.advance(100);
    tl.record({ kind: "open", path: "a.js", content: "1\n2\n3\n" });
    tl.record({ kind: "focus", path: "a.js", startLine: 2, endLine: 3 });
    await clock.advance(100);
    tl.record({ kind: "sentence", text: "Here." });
    tl.record({ kind: "sentence_end" });
    expect(tl.focusAt(150)).toEqual({ path: "a.js", startLine: 2, endLine: 3 });
    expect(tl.focusAt(250)).toEqual({ path: "a.js", startLine: 2, endLine: 3 });
    expect(tl.docAt(250)?.content).toBe("1\n2\n3\n");
    expect(tl.markers().filter((m) => m.kind === "tool").map((m) => m.label)).toEqual(["Showed a.js · lines 2–3"]);
    await clock.advance(100);
    tl.record({ kind: "command", id: "c1", command: "npm test" });
    expect(tl.focusAt(350)).toBeNull();
    expect(tl.focusAt(50)).toBeNull();
  });
});

describe("applyEditor", () => {
  it("opening a file sets no caret, so the view does not jump to its end before the edit starts", () => {
    const doc = { path: "a.ts", content: "one\ntwo\n", caret: 4, highlight: null };
    const opened = applyEditor(doc, { kind: "open", path: "a.ts", content: "one\ntwo\n" });
    expect(opened.caret).toBeNull();
    expect(applyEditor(opened, { kind: "insert", path: "a.ts", at: 4, text: "x" }).caret).toBe(5);
  });
});

describe("formatClock", () => {
  it("formats minutes and seconds", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(72_400)).toBe("1:12");
    expect(formatClock(3_725_000)).toBe("62:05");
    expect(formatClock(-5)).toBe("0:00");
  });
});

describe("review round 1", () => {
  it("#9 a sentence and a message at the same time: the later event wins", () => {
    const { tl } = setup();
    tl.record({ kind: "navigator", text: "why?" });
    tl.record({ kind: "sentence", text: "Because." });
    expect(tl.subtitleAt(0)).toEqual({ role: "agent", text: "Because." });
    tl.record({ kind: "sentence_end" });
    tl.record({ kind: "navigator", text: "ok" });
    expect(tl.subtitleAt(0)).toEqual({ role: "navigator", text: "ok" });
  });

  it("#8 steps many beats in one move, clamped at the start and at live", async () => {
    const { tl } = await scripted();
    const p = new Playback();
    const L = tl.now();
    p.step(tl, -2, L);
    expect(p.position(L)).toBe(2500);
    p.step(tl, 1, L);
    expect(p.position(L)).toBe(3200);
    p.step(tl, -3, L);
    expect(p.position(L)).toBe(100);
    p.step(tl, -Number.MAX_SAFE_INTEGER, L);
    expect(p.position(L)).toBe(0);
    p.step(tl, 3, L);
    expect(p.position(L)).toBe(2500);
    p.step(tl, Number.MAX_SAFE_INTEGER, L);
    expect(p.behind).toBe(false);
    p.step(tl, 0, L);
    expect(p.behind).toBe(false);
  });

  it("#4 knows a file's version before its first edit: absent, a known original, or no history", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "open", path: "new.js", content: "", original: null });
    tl.record({ kind: "open", path: "old.js", content: "", original: "OLD" });
    await at(200);
    tl.record({ kind: "insert", path: "old.js", at: 0, text: "x" });
    expect(tl.versionAt("new.js", 50)).toEqual({ state: "absent" });
    expect(tl.versionAt("old.js", 50)).toEqual({ state: "known", content: "OLD" });
    expect(tl.versionAt("old.js", 200)).toEqual({ state: "known", content: "x" });
    expect(tl.versionAt("new.js", 150)).toEqual({ state: "known", content: "" });
    expect(tl.versionAt("other.js", 150)).toEqual({ state: "unknown" });
    // An open without a recorded original (replace_code opens the file as it is) is its own baseline.
    tl.record({ kind: "open", path: "r.js", content: "R" });
    expect(tl.versionAt("r.js", 0)).toEqual({ state: "known", content: "R" });
  });
});

describe("Timeline chapters (ADR 054)", () => {
  /** Two edits of a.js and one of b.js, each a card, a narration and typing. */
  async function chaptered() {
    const s = setup();
    const { tl, at } = s;
    const edit = async (t0: number, file: string, before: string | null, after: string, title: string, previous: string | null) => {
      await at(t0);
      tl.record({ kind: "chapter", file, title, mode: before === null ? "new" : "replace", startLine: 1, endLine: 2, switched: previous !== null && previous !== file, previous, explanation: `${title}.` });
      tl.record({ kind: "open", path: file, content: before ?? "", ...(before === null ? { original: null } : {}) });
      tl.record({ kind: "phase", phase: "card", ms: 1200 });
      await at(t0 + 1200);
      tl.record({ kind: "phase", phase: "narrate", ms: 2000 });
      await at(t0 + 3000);
      tl.record({ kind: "phase", phase: "type" });
      tl.record({ kind: "delete", path: file, from: 0, to: (before ?? "").length });
      tl.record({ kind: "insert", path: file, at: 0, text: after });
      await at(t0 + 3500);
      tl.record({ kind: "saved", path: file, content: after });
    };
    await edit(1000, "a.js", null, "a\nb\n", "Create a", null);
    await edit(10_000, "a.js", "a\nb\n", "a\nB\nc\n", "Change b", "a.js");
    await edit(20_000, "b.js", null, "x\n", "Add b", "a.js");
    await at(30_000);
    return s;
  }

  it("lists one chapter per edit, with its span and +/- lines", async () => {
    const { tl } = await chaptered();
    const ch = tl.chapters();
    expect(ch.map((c) => [c.index, c.t, c.end, c.file, c.title, c.switched])).toEqual([
      [1, 1000, 10_000, "a.js", "Create a", false],
      [2, 10_000, 20_000, "a.js", "Change b", false],
      [3, 20_000, null, "b.js", "Add b", true],
    ]);
    expect(ch.map((c) => [c.added, c.removed])).toEqual([
      [2, 0],
      [2, 1],
      [1, 0],
    ]);
    expect(ch[1]!.before).toBe("a\nb\n");
    expect(ch[1]!.after).toBe("a\nB\nc\n");
  });

  it("finds the chapter at a time, and none before the first", async () => {
    const { tl } = await chaptered();
    expect(tl.chapterAt(500)).toBeNull();
    expect(tl.chapterAt(1000)?.index).toBe(1);
    expect(tl.chapterAt(15_000)?.index).toBe(2);
    expect(tl.chapterAt(29_000)?.index).toBe(3);
  });

  it("shows the edit's card, then its narration, then nothing while it types", async () => {
    const { tl } = await chaptered();
    expect(tl.editStageAt(10_500)).toMatchObject({ phase: "card", since: 10_000, ms: 1200, chapter: { index: 2 } });
    expect(tl.editStageAt(12_000)).toMatchObject({ phase: "narrate", since: 11_200, ms: 2000 });
    expect(tl.editStageAt(13_200)).toBeNull();
    expect(tl.editStageAt(500)).toBeNull();
  });

  it("at the very start of a chapter, its card shows even if stamped a moment later", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "chapter", file: "c.js", title: "C", mode: "new", startLine: 1, endLine: 1, switched: false, previous: null, explanation: "" });
    await at(101);
    tl.record({ kind: "phase", phase: "card", ms: 1200 });
    expect(tl.editStageAt(100)).toMatchObject({ phase: "card", since: 101, ms: 1200, chapter: { index: 1 } });
    await at(200);
    tl.record({ kind: "chapter", file: "d.js", title: "D", mode: "new", startLine: 1, endLine: 1, switched: true, previous: "c.js", explanation: "" });
    expect(tl.editStageAt(200)).toBeNull();
  });

  it("an edit still typing counts its lines so far", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "chapter", file: "c.js", title: "C", mode: "new", startLine: 1, endLine: 1, switched: false, previous: null, explanation: "" });
    tl.record({ kind: "open", path: "c.js", content: "", original: null });
    tl.record({ kind: "insert", path: "c.js", at: 0, text: "1\n2\n" });
    await at(200);
    expect(tl.chapters()[0]).toMatchObject({ added: 2, removed: 0, end: null, after: "1\n2\n" });
  });
});

describe("Timeline change baselines (ADR 054)", () => {
  async function history() {
    const s = setup();
    const { tl, at } = s;
    await at(100);
    tl.record({ kind: "chapter", file: "a.js", title: "One", mode: "replace", startLine: 1, endLine: 1, switched: false, previous: null, explanation: "" });
    tl.record({ kind: "open", path: "a.js", content: "v0\n", original: "v0\n" });
    tl.record({ kind: "saved", path: "a.js", content: "v1\n" });
    await at(200);
    tl.record({ kind: "navigator", text: "ok" });
    await at(300);
    tl.record({ kind: "chapter", file: "a.js", title: "Two", mode: "replace", startLine: 1, endLine: 1, switched: false, previous: "a.js", explanation: "" });
    tl.record({ kind: "open", path: "a.js", content: "v1\n" });
    tl.record({ kind: "saved", path: "a.js", content: "v2\n" });
    await at(400);
    tl.record({ kind: "chapter", file: "new.js", title: "New", mode: "new", startLine: 1, endLine: 1, switched: true, previous: "a.js", explanation: "" });
    tl.record({ kind: "open", path: "new.js", content: "", original: null });
    tl.record({ kind: "saved", path: "new.js", content: "n\n" });
    await at(500);
    return s;
  }

  it("since the session start: the file before the agent first touched it", async () => {
    const { tl } = await history();
    expect(tl.baselineFor("a.js", 450, "session")).toBe("v0\n");
    expect(tl.baselineFor("new.js", 450, "session")).toBe("");
    expect(tl.baselineFor("untouched.js", 450, "session")).toBeNull();
  });

  it("since my last message: the file as it was when I sent it", async () => {
    const { tl } = await history();
    expect(tl.baselineFor("a.js", 450, "message")).toBe("v1\n");
    // Before any message: the session start.
    expect(tl.baselineFor("a.js", 150, "message")).toBe("v0\n");
  });

  it("this edit: the file as the edit at the playhead (or its latest in that file) started", async () => {
    const { tl } = await history();
    expect(tl.baselineFor("a.js", 350, "edit")).toBe("v1\n");
    expect(tl.baselineFor("a.js", 450, "edit")).toBe("v1\n");
    expect(tl.baselineFor("new.js", 450, "edit")).toBe("");
    expect(tl.baselineFor("a.js", 50, "edit")).toBeNull();
  });
});

describe("Timeline review round 1 (ADR 054)", () => {
  it("#8 a replayed delete clears the target highlight, as live does", async () => {
    const { tl, at } = setup();
    tl.record({ kind: "open", path: "a.js", content: "abc\n" });
    tl.record({ kind: "highlight", path: "a.js", from: 0, to: 3 });
    expect(tl.docAt(0)?.highlight).toEqual({ from: 0, to: 3 });
    await at(10);
    tl.record({ kind: "delete", path: "a.js", from: 2, to: 3 });
    expect(tl.docAt(10)).toEqual({ path: "a.js", content: "ab\n", caret: 2, highlight: null });
  });

  const opening = (tl: Timeline, phase: "card" | "narrate") => {
    tl.record({ kind: "chapter", file: "a.js", title: "A", mode: "replace", startLine: 1, endLine: 1, switched: true, previous: "b.js", explanation: "x" });
    tl.record({ kind: "open", path: "a.js", content: "old\n" });
    tl.record({ kind: "phase", phase: "card", ms: 1200 });
    if (phase === "narrate") tl.record({ kind: "phase", phase: "narrate", ms: 900 });
  };

  for (const phase of ["card", "narrate"] as const) {
    it(`#3 an edit rolled back during its ${phase} ends its stage (live and replayed)`, async () => {
      const { tl, at } = setup();
      await at(100);
      opening(tl, phase);
      await at(200);
      expect(tl.editStageAt(150)).toMatchObject({ phase });
      tl.record({ kind: "rollback", path: "a.js", content: "old\n" });
      await at(300);
      expect(tl.editStageAt(tl.now())).toBeNull();
      expect(tl.editStageAt(250)).toBeNull();
      // Replaying the moment before the rollback still shows it.
      expect(tl.editStageAt(150)).toMatchObject({ phase });
    });

    it(`#3 an explicit end phase also ends a ${phase}`, async () => {
      const { tl, at } = setup();
      await at(100);
      opening(tl, phase);
      await at(200);
      tl.record({ kind: "phase", phase: "end" });
      expect(tl.editStageAt(tl.now())).toBeNull();
    });
  }

  it("#5 frames of a long edit stay cheap: the chapter's doc is kept incrementally", async () => {
    const { tl } = setup();
    const big = Array.from({ length: 1750 }, (_, i) => `  line(${i}); // ${"x".repeat(20)}\n`).join("");
    tl.record({ kind: "chapter", file: "big.js", title: "Big", mode: "replace", startLine: 1, endLine: 1750, switched: false, previous: null, explanation: "" });
    tl.record({ kind: "open", path: "big.js", content: big });
    // A replacement of the whole file, typed line by line: nothing in common with the old lines.
    tl.record({ kind: "delete", path: "big.js", from: 0, to: big.length });
    const typed = Array.from({ length: 1500 }, (_, i) => `  fresh(${i}); // ${"y".repeat(20)}\n`).join("");
    tl.record({ kind: "insert", path: "big.js", at: 0, text: typed });
    let at = typed.length;
    const started = performance.now();
    for (let i = 0; i < 100; i++) {
      const line = `  more(${i});\n`;
      tl.record({ kind: "insert", path: "big.js", at, text: line });
      at += line.length;
      tl.chapters();
      tl.editStageAt(tl.now());
    }
    const perFrame = (performance.now() - started) / 100;
    expect(perFrame).toBeLessThan(5);
    // Exact stats once it settles.
    const after = tl.chapters()[0]!.after;
    expect(after.length).toBe(at);
    tl.record({ kind: "saved", path: "big.js", content: after });
    expect(tl.chapters()[0]).toMatchObject({ added: 1600, removed: 1750 });
  });
});

describe("change baselines at the exact playhead (review #7)", () => {
  it("an edit starting at 75 ms is the baseline at 85 ms, and the lookup is cached by the event it resolves to", async () => {
    const { tl, at } = setup();
    await at(75);
    tl.record({ kind: "chapter", file: "a.js", title: "A", mode: "replace", startLine: 1, endLine: 1, switched: false, previous: null, explanation: "" });
    tl.record({ kind: "open", path: "a.js", content: "v0\n", original: "v0\n" });
    tl.record({ kind: "saved", path: "a.js", content: "v1\n" });
    await at(300);
    const memo = new BaselineMemo();
    expect(memo.get(tl, "a.js", 85, "edit")).toBe("v0\n");
    expect(memo.get(tl, "a.js", 60, "edit")).toBeNull();
    expect(tl.baselineKey("a.js", 85, "edit")).toBe(tl.baselineKey("a.js", 290, "edit"));
    const spy = vi.spyOn(tl, "baselineFor");
    memo.get(tl, "a.js", 200, "edit");
    memo.get(tl, "a.js", 250, "edit");
    expect(spy).toHaveBeenCalledTimes(1);
    // A message sets the "message" baseline from its moment on.
    await at(400);
    tl.record({ kind: "navigator", text: "hm" });
    await at(500);
    expect(memo.get(tl, "a.js", 399, "message")).toBe("v0\n");
    expect(memo.get(tl, "a.js", 400, "message")).toBe("v1\n");
    expect(tl.baselineKey("a.js", 399, "message")).not.toBe(tl.baselineKey("a.js", 450, "message"));
  });
});

describe("the session-start baseline is set once (review addendum c)", () => {
  it("a later open never overwrites it, and a file created this session keeps its null", async () => {
    const { tl, at } = setup();
    tl.record({ kind: "open", path: "a.js", content: "", original: "v0\n" });
    tl.record({ kind: "saved", path: "a.js", content: "v1\n" });
    tl.record({ kind: "open", path: "new.js", content: "", original: null });
    tl.record({ kind: "saved", path: "new.js", content: "n\n" });
    await at(10);
    tl.record({ kind: "open", path: "a.js", content: "v1\n", original: "v1\n" });
    tl.record({ kind: "open", path: "new.js", content: "n\n", original: "n\n" });
    expect(tl.baselineFor("a.js", 20, "session")).toBe("v0\n");
    expect(tl.baselineFor("new.js", 20, "session")).toBe("");
    expect(tl.versionAt("new.js", -1)).toEqual({ state: "absent" });
  });
});

describe("Timeline: the navigator's edits while driving (ADR 055)", () => {
  it("one navigator chapter per file per drive, updated as it saves; another drive starts new ones", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "chapter", file: "a.js", title: "Agent edit", mode: "new", startLine: 1, endLine: 1, switched: false, previous: null, explanation: "" });
    tl.record({ kind: "open", path: "a.js", content: "", original: null });
    tl.record({ kind: "saved", path: "a.js", content: "one\ntwo\n" });
    await at(1000);
    tl.recordNavigatorSave(1, "a.js", "one\ntwo\n", "one\nTWO\n");
    await at(1500);
    tl.recordNavigatorSave(1, "a.js", "one\ntwo\n", "one\nTWO\nthree\n");
    let chapters = tl.chapters();
    expect(chapters).toHaveLength(2);
    expect(chapters[1]).toMatchObject({ index: 2, t: 1000, author: "navigator", file: "a.js", title: "Your edit", before: "one\ntwo\n", after: "one\nTWO\nthree\n", added: 2, removed: 1, startLine: 2, endLine: 3 });
    // Another file, then back to the first: still one chapter each.
    await at(2000);
    tl.recordNavigatorSave(1, "notes.md", null, "hi\n");
    await at(2500);
    tl.recordNavigatorSave(1, "a.js", "one\ntwo\n", "ONE\nTWO\nthree\n");
    chapters = tl.chapters();
    expect(chapters.map((c) => [c.file, c.author])).toEqual([
      ["a.js", undefined],
      ["a.js", "navigator"],
      ["notes.md", "navigator"],
    ]);
    expect(chapters[1]).toMatchObject({ after: "ONE\nTWO\nthree\n", added: 3, removed: 2 });
    expect(chapters[2]).toMatchObject({ mode: "new", before: "", after: "hi\n", added: 1, removed: 0 });
    // What the files were at each moment.
    expect(tl.versionAt("a.js", 1200)).toEqual({ state: "known", content: "one\nTWO\n" });
    expect(tl.versionAt("a.js", 2600)).toEqual({ state: "known", content: "ONE\nTWO\nthree\n" });
    expect(tl.versionAt("notes.md", 1900)).toEqual({ state: "absent" });
    expect(tl.baselineFor("notes.md", 3000, "session")).toBe("");
    expect(tl.editStageAt(2600)).toBeNull();
    // A new drive: a new chapter for the same file.
    await at(4000);
    tl.recordNavigatorSave(2, "a.js", "ONE\nTWO\nthree\n", "ONE\n");
    expect(tl.chapters()).toHaveLength(4);
    expect(tl.chapters()[3]).toMatchObject({ author: "navigator", removed: 2 });
  });

  it("the navigator's edits of a file up to a moment, for the change marks' author", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.recordNavigatorSave(1, "a.js", "one\n", "uno\n");
    await at(200);
    tl.recordNavigatorSave(1, "b.js", "x\n", "y\n");
    expect(tl.navigatorEdits("a.js", 150)).toEqual([{ before: "one\n", after: "uno\n" }]);
    expect(tl.navigatorEdits("a.js", 50)).toEqual([]);
    expect(tl.navigatorEdits("c.js", 300)).toEqual([]);
  });
});

describe("Timeline: reasoning sentences (user-reported)", () => {
  it("shows as a 'reasoning' subtitle and replays like narration", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "sentence", text: "Deciding.", reasoning: true });
    await at(500);
    expect(tl.subtitleAt(300)).toEqual({ role: "reasoning", text: "Deciding." });
    tl.record({ kind: "sentence_end" });
    expect(tl.subtitleAt(600)).toBeNull();
    expect(tl.sentencesIn(0, 600).map((e) => e.text)).toEqual(["Deciding."]);
  });
});

describe("Timeline: the agent's other tools (ADR 057)", () => {
  it("records a tool step with its args and (later) result, shown at its moment until the next edit; and marks it", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "tool", id: "t1", tool: "web_search", text: "web_search fizzbuzz", args: '{"query":"fizzbuzz"}' });
    await at(300);
    tl.record({ kind: "tool_end", id: "t1", success: true, result: "Results: FizzBuzz is a game." });
    // Replayed at its start, the step already shows the result it got; it is done only from its end.
    expect(tl.toolAt(200)).toEqual({ id: "t1", tool: "web_search", text: "web_search fizzbuzz", args: '{"query":"fizzbuzz"}', result: "Results: FizzBuzz is a game.", done: false, success: true });
    expect(tl.toolAt(400)).toMatchObject({ result: "Results: FizzBuzz is a game.", done: true, success: true });
    expect(tl.markers()).toContainEqual({ t: 100, kind: "tool", label: "web_search fizzbuzz" });
    await at(500);
    tl.record({ kind: "open", path: "a.js", content: "" });
    expect(tl.toolAt(600)).toBeNull();
  });

  it("records a file a command changed as its own step: a chapter with the file before and after (no typing)", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.recordFileChange("hello.txt", null, "hi\n", "Changed by `echo hi > hello.txt`");
    await at(200);
    tl.recordFileChange("a.js", "one\n", "uno\n", "Changed by `sed`");
    const chapters = tl.chapters();
    expect(chapters.map((c) => [c.file, c.mode, c.title, c.before, c.after, c.added, c.removed])).toEqual([
      ["hello.txt", "new", "Changed by `echo hi > hello.txt`", "", "hi\n", 1, 0],
      ["a.js", "overwrite", "Changed by `sed`", "one\n", "uno\n", 1, 1],
    ]);
    expect(tl.versionAt("a.js", 250)).toEqual({ state: "known", content: "uno\n" });
    expect(tl.versionAt("hello.txt", 50)).toEqual({ state: "absent" });
    expect(tl.editStageAt(250)).toBeNull();
  });

  it("records a deletion as its own step: a Deleted chapter (every line removed); after it the file is absent, before it as it was", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.recordFileChange("old.js", null, "one\ntwo\n", "Changed by `gen`");
    await at(200);
    tl.recordFileDelete("old.js", "one\ntwo\n", "Deleted `old.js`");
    const last = tl.chapters().slice(-1)[0]!;
    expect([last.file, last.mode, last.title, last.before, last.after, last.added, last.removed]).toEqual(["old.js", "delete", "Deleted `old.js`", "one\ntwo\n", "", 0, 2]);
    expect(tl.versionAt("old.js", 150)).toEqual({ state: "known", content: "one\ntwo\n" });
    expect(tl.versionAt("old.js", 250)).toEqual({ state: "absent" });
    // A file it never showed: still a step, with what it held unknown.
    await at(300);
    tl.recordFileDelete("x.txt", null, "Deleted `x.txt`");
    expect(tl.chapters().slice(-1)[0]).toMatchObject({ file: "x.txt", mode: "delete", before: "", after: "" });
    expect(tl.versionAt("x.txt", 350)).toEqual({ state: "absent" });
  });
});

describe("Timeline: design boards (ADR 062)", () => {
  const scene = (ids: string[]) => JSON.stringify({ type: "excalidraw", version: 2, source: "t", elements: ids.map((id) => ({ id, type: id.endsWith("-label") ? "text" : "rectangle", x: 0, y: 0, width: 10, height: 10, text: "", containerId: id.endsWith("-label") ? id.replace(/-label$/, "") : null })), appState: {}, files: {} });

  it("a drawing replays: scene frames and a label typed, the view's focus; rewound to the first chapter's end it shows 3 elements, live 6", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "chapter", file: "board:flow", title: "Draw A", mode: "draw", startLine: 1, endLine: 1, switched: false, previous: null, explanation: "" });
    tl.record({ kind: "open", path: "board:flow", content: scene([]), boardType: "sketch" });
    await at(200);
    tl.record({ kind: "scene", path: "board:flow", content: scene(["a", "a-label"]), focus: ["a"] });
    await at(250);
    tl.record({ kind: "label", path: "board:flow", id: "a-label", text: "Lo" });
    await at(300);
    tl.record({ kind: "scene", path: "board:flow", content: scene(["a", "a-label", "b"]), focus: ["b"] });
    tl.record({ kind: "saved", path: "board:flow", content: scene(["a", "a-label", "b"]) });
    await at(1000);
    tl.record({ kind: "chapter", file: "board:flow", title: "Draw B", mode: "draw", startLine: 1, endLine: 1, switched: false, previous: null, explanation: "" });
    tl.record({ kind: "open", path: "board:flow", content: scene(["a", "a-label", "b"]), boardType: "sketch" });
    await at(1100);
    tl.record({ kind: "scene", path: "board:flow", content: scene(["a", "a-label", "b", "c", "d", "e"]), focus: ["e"] });
    tl.record({ kind: "saved", path: "board:flow", content: scene(["a", "a-label", "b", "c", "d", "e"]) });
    const count = (t: number) => JSON.parse(tl.docAt(t)!.content).elements.length;
    expect(count(260)).toBe(2);
    expect(JSON.parse(tl.docAt(260)!.content).elements[1].text).toBe("Lo");
    expect(tl.docAt(260)!.focus).toEqual(["a"]);
    expect(count(tl.chapters()[1]!.t)).toBe(3);
    expect(count(2000)).toBe(6);
    // Each step is a chapter counted in elements, not JSON lines.
    expect(tl.chapters().map((c) => [c.title, c.added, c.removed])).toEqual([
      ["Draw A", 2, 0],
      ["Draw B", 3, 0],
    ]);
  });

  it("a board's type at a moment: a name reused for another type replays as what it was then", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "open", path: "board:x", content: "# a", boardType: "notes" });
    await at(200);
    tl.record({ kind: "open", path: "board:x", content: scene([]), boardType: "sketch" });
    expect(tl.boardTypeAt("board:x", 150)).toBe("notes");
    expect(tl.boardTypeAt("board:x", 250)).toBe("sketch");
    expect(tl.boardTypeAt("board:x", 50)).toBeUndefined();
    expect(tl.boardType("board:x")).toBe("sketch");
    expect(tl.boardType("a.js")).toBeUndefined();
  });

  it("show_board's outline: until the next editor step, edit, command, tool step or question; a 'Showed' marker; it replays", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.record({ kind: "open", path: "board:s", content: scene(["a", "b"]), boardType: "sketch" });
    tl.record({ kind: "point", path: "board:s", ids: ["a", "b"] });
    await at(300);
    tl.record({ kind: "sentence", text: "These two." });
    expect(tl.pointAt(200)).toEqual({ path: "board:s", ids: ["a", "b"] });
    expect(tl.pointAt(400)).toEqual({ path: "board:s", ids: ["a", "b"] });
    expect(tl.focusAt(200)).toBeNull();
    await at(500);
    tl.record({ kind: "question", text: "ok?" });
    expect(tl.pointAt(600)).toBeNull();
    expect(tl.markers().map((m) => [m.kind, m.label])).toEqual([["tool", "Showed board:s · 2 elements"]]);
    expect(tl.chapters()).toEqual([]);
  });

  it("the navigator's save of a sketch is a chapter counted in elements, typed as a sketch", async () => {
    const { tl, at } = setup();
    await at(100);
    tl.recordNavigatorSave(1, "board:s", scene(["a"]), scene(["a", "b"]), "sketch");
    expect(tl.chapters()[0]).toMatchObject({ file: "board:s", author: "navigator", added: 1, removed: 0 });
    expect(tl.boardType("board:s")).toBe("sketch");
  });
});
