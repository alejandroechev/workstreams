import { describe, expect, it } from "vitest";
import { MIN_TICK_MS, backspaceOut, charDelay, typeOut } from "../pacing";
import { PauseGate, gatedSleep } from "../pacing";
import { InstantClock, ManualClock, flush } from "./fake-clock";

const fixed = () => 0.5; // jitter factor exactly 1.0

describe("charDelay", () => {
  it("uses 1000/cps with jitter around the base", () => {
    expect(charDelay("a", 20, fixed)).toBeCloseTo(50);
    expect(charDelay("a", 20, () => 0)).toBeCloseTo(37.5);
    expect(charDelay("a", 20, () => 0.999)).toBeCloseTo(62.5, 0);
  });
  it("pauses longer after newlines and punctuation", () => {
    const plain = charDelay("a", 20, fixed);
    expect(charDelay("\n", 20, fixed)).toBeCloseTo(plain + 200);
    expect(charDelay(";", 20, fixed)).toBeCloseTo(plain + 75);
    expect(charDelay("}", 20, fixed)).toBeGreaterThan(plain);
  });
});

describe("typeOut", () => {
  it("emits the whole text progressively, one char per tick at slow speeds", async () => {
    const clock = new InstantClock();
    const chunks: string[] = [];
    const n = await typeOut("abc", { speed: () => 10, clock, gate: new PauseGate(), rng: fixed, onChunk: (c) => chunks.push(c) });
    expect(n).toBe(3);
    expect(chunks).toEqual(["a", "b", "c"]);
    expect(clock.sleeps).toEqual([100, 100, 100]);
  });

  it("total time roughly matches the configured characters per second", async () => {
    const clock = new InstantClock();
    const text = "x".repeat(180);
    await typeOut(text, { speed: () => 18, clock, gate: new PauseGate(), rng: fixed, onChunk: () => {} });
    expect(clock.now()).toBeGreaterThan(9_500);
    expect(clock.now()).toBeLessThan(10_500);
  });

  it("batches fast typing into chunks no shorter than one tick", async () => {
    const clock = new InstantClock();
    const chunks: string[] = [];
    await typeOut("abcdefghijklmnopqrstuvwxyz", { speed: () => 200, clock, gate: new PauseGate(), rng: fixed, onChunk: (c) => chunks.push(c) });
    expect(chunks.join("")).toBe("abcdefghijklmnopqrstuvwxyz");
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.length).toBeLessThan(26);
    for (const d of clock.sleeps.slice(0, -1)) expect(d).toBeGreaterThanOrEqual(MIN_TICK_MS);
  });

  it("adds a punctuation/newline pause and breaks chunks at newlines", async () => {
    const clock = new InstantClock();
    const chunks: string[] = [];
    await typeOut("ab\ncd", { speed: () => 10, clock, gate: new PauseGate(), rng: fixed, onChunk: (c) => chunks.push(c) });
    expect(chunks).toEqual(["a", "b", "\n", "c", "d"]);
    expect(clock.sleeps[3]).toBe(500); // after newline: base + 4*base
  });

  it("instant mode (speed 0) emits everything at once", async () => {
    const clock = new InstantClock();
    const chunks: string[] = [];
    await typeOut("hello\nworld", { speed: () => 0, clock, gate: new PauseGate(), onChunk: (c) => chunks.push(c) });
    expect(chunks).toEqual(["hello\nworld"]);
    expect(clock.sleeps).toEqual([]);
  });

  it("stops when aborted and reports how much was typed", async () => {
    const clock = new ManualClock();
    const ac = new AbortController();
    const chunks: string[] = [];
    const p = typeOut("abcdef", { speed: () => 10, clock, gate: new PauseGate(), rng: fixed, signal: ac.signal, onChunk: (c) => chunks.push(c) });
    await clock.advance(250);
    expect(chunks.join("")).toBe("ab");
    ac.abort();
    expect(await p).toBe(2);
    expect(chunks.join("")).toBe("ab");
  });

  it("pause holds typing and resume continues", async () => {
    const clock = new ManualClock();
    const gate = new PauseGate();
    const chunks: string[] = [];
    const p = typeOut("abcd", { speed: () => 10, clock, gate, rng: fixed, onChunk: (c) => chunks.push(c) });
    await clock.advance(150);
    expect(chunks.join("")).toBe("a");
    gate.pause();
    await clock.advance(1000);
    expect(chunks.join("")).toBe("a"); // the in-flight char is held back while paused
    gate.resume();
    await clock.runAll();
    expect(await p).toBe(4);
    expect(chunks.join("")).toBe("abcd");
  });

  it("re-reads the speed on every chunk", async () => {
    const clock = new InstantClock();
    let speed = 10;
    await typeOut("abcd", {
      speed: () => speed,
      clock,
      gate: new PauseGate(),
      rng: fixed,
      onChunk: (c) => {
        if (c === "b") speed = 20;
      },
    });
    expect(clock.sleeps).toEqual([100, 100, 50, 50]);
  });
});

describe("backspaceOut", () => {
  it("deletes everything in several visible steps within the cap", async () => {
    const clock = new InstantClock();
    const deletions: number[] = [];
    const n = await backspaceOut(100, { speed: () => 18, clock, gate: new PauseGate(), onDelete: (k) => deletions.push(k), maxMs: 600 });
    expect(n).toBe(100);
    expect(deletions.reduce((a, b) => a + b, 0)).toBe(100);
    expect(deletions.length).toBeGreaterThan(5);
    expect(clock.now()).toBeLessThanOrEqual(700);
  });
  it("is a single step in instant mode", async () => {
    const deletions: number[] = [];
    await backspaceOut(40, { speed: () => 0, clock: new InstantClock(), gate: new PauseGate(), onDelete: (k) => deletions.push(k) });
    expect(deletions).toEqual([40]);
  });
});

describe("gatedSleep", () => {
  it("does not count paused time", async () => {
    const clock = new ManualClock();
    const gate = new PauseGate();
    let done = false;
    void gatedSleep(clock, gate, 500, undefined).then(() => (done = true));
    await clock.advance(200);
    gate.pause();
    await clock.advance(2000);
    expect(done).toBe(false);
    gate.resume();
    await clock.advance(400);
    await flush();
    expect(done).toBe(true);
  });
});
