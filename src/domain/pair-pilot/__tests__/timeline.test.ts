import { describe, expect, it } from "vitest";
import { Playback, Timeline, formatClock } from "../timeline";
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
    expect(tl.docAt(1000)).toEqual({ path: "a.js", content: "", caret: 0, highlight: null });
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
    expect(tl.docAt(10)).toEqual({ path: "b.js", content: "abcdef", caret: 6, highlight: { from: 1, to: 3 } });
    expect(tl.docAt(20)).toEqual({ path: "b.js", content: "abdef", caret: 2, highlight: { from: 1, to: 3 } });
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

  it("cycles 2x, 4x, 8x in a direction, and play returns to 1x forward", () => {
    const p = new Playback();
    p.seek(0, 60_000);
    p.cycle(1, 60_000);
    expect([p.speed, p.direction]).toEqual([2, 1]);
    p.cycle(1, 60_000);
    p.cycle(1, 60_000);
    expect(p.speed).toBe(8);
    p.cycle(1, 60_000);
    expect(p.speed).toBe(2);
    p.cycle(-1, 60_000);
    expect([p.speed, p.direction]).toEqual([2, -1]);
    p.cycle(-1, 60_000);
    expect([p.speed, p.direction]).toEqual([4, -1]);
    p.normal();
    expect([p.speed, p.direction]).toEqual([1, 1]);
  });

  it("fast forward at live stays at 1x: there is nothing ahead", () => {
    const p = new Playback();
    p.cycle(1, 5000);
    expect([p.speed, p.direction, p.behind]).toEqual([1, 1, false]);
    p.cycle(-1, 5000);
    expect([p.speed, p.direction, p.behind]).toEqual([2, -1, true]);
    expect(p.position(5000)).toBe(5000);
  });

  it("advances at its speed, drops to 1x at the live edge, and never passes it", () => {
    const p = new Playback();
    p.seek(1000, 10_000);
    p.cycle(1, 10_000);
    p.cycle(1, 10_000);
    expect(p.tick(500, 10_000)).toEqual({ from: 1000, to: 3000, reachedLive: false, reachedStart: false });
    expect(p.tick(5000, 10_000)).toEqual({ from: 3000, to: 10_000, reachedLive: true, reachedStart: false });
    expect([p.behind, p.speed, p.direction]).toEqual([false, 1, 1]);
    expect(p.tick(100, 10_000)).toEqual({ from: 10_000, to: 10_000, reachedLive: false, reachedStart: false });
  });

  it("rewinds to the start and stops there", () => {
    const p = new Playback();
    p.seek(1000, 10_000);
    p.cycle(-1, 10_000);
    expect(p.tick(300, 10_000)).toEqual({ from: 1000, to: 400, reachedLive: false, reachedStart: false });
    expect(p.tick(300, 10_000)).toEqual({ from: 400, to: 0, reachedLive: false, reachedStart: true });
    expect(p.position(10_000)).toBe(0);
  });

  it("sets a speed and direction directly", () => {
    const p = new Playback();
    p.set(4, 1, 100);
    expect([p.speed, p.behind]).toEqual([1, false]);
    p.set(4, -1, 100);
    expect([p.speed, p.direction, p.position(100)]).toEqual([4, -1, 100]);
    p.set(8, 1, 100);
    expect([p.speed, p.direction]).toEqual([8, 1]);
    p.set(1, -1, 100);
    expect([p.speed, p.direction]).toEqual([1, -1]);
  });

  it("goes live at 1x", () => {
    const p = new Playback();
    p.seek(10, 100);
    p.cycle(-1, 100);
    p.live();
    expect([p.behind, p.speed, p.direction]).toEqual([false, 1, 1]);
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

  it("#10 1x reverse is honoured; 1x forward behind live plays forward", () => {
    const p = new Playback();
    p.set(1, -1, 100);
    expect([p.speed, p.direction, p.behind]).toEqual([1, -1, true]);
    p.set(1, 1, 100);
    expect([p.speed, p.direction, p.behind]).toEqual([1, 1, true]);
    p.live();
    p.set(1, 1, 100);
    expect(p.behind).toBe(false);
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
