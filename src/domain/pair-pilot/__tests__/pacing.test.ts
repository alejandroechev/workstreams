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

describe("realClock and aborts", () => {
  it("sleeps for real, resolves at once for 0 ms or an aborted signal, and early on abort", async () => {
    const { realClock } = await import("../pacing");
    const ac = new AbortController();
    ac.abort();
    await realClock.sleep(10_000, ac.signal);
    await realClock.sleep(0);
    await realClock.sleep(5);
    const later = new AbortController();
    const p = realClock.sleep(10_000, later.signal);
    later.abort();
    await p;
    expect(realClock.now()).toBeGreaterThan(0);
  });

  it("typeOut stops at once when aborted before it starts, or while paused", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await typeOut("abc", { speed: () => 10, clock: new InstantClock(), gate: new PauseGate(), signal: ac.signal, onChunk: () => {} })).toBe(0);
    const gate = new PauseGate();
    gate.pause();
    const ac2 = new AbortController();
    const p = typeOut("abc", { speed: () => 10, clock: new InstantClock(), gate, signal: ac2.signal, onChunk: () => {} });
    ac2.abort();
    expect(await p).toBe(0);
  });

  it("backspaceOut stops when aborted, and deletes nothing for an empty snippet", async () => {
    const deletions: number[] = [];
    expect(await backspaceOut(0, { speed: () => 10, clock: new InstantClock(), gate: new PauseGate(), onDelete: (k) => deletions.push(k) })).toBe(0);
    const ac = new AbortController();
    ac.abort();
    expect(await backspaceOut(10, { speed: () => 10, clock: new InstantClock(), gate: new PauseGate(), signal: ac.signal, onDelete: (k) => deletions.push(k) })).toBe(0);
    const clock = new ManualClock();
    const ac2 = new AbortController();
    const p = backspaceOut(10, { speed: () => 10, clock, gate: new PauseGate(), signal: ac2.signal, onDelete: (k) => deletions.push(k) });
    ac2.abort();
    expect(await p).toBe(0);
    expect(deletions).toEqual([]);
  });
});

describe("backspaceOut honours the pause gate (f11)", () => {
  it("Instant mode waits for Resume before deleting, and stops if aborted meanwhile", async () => {
    const gate = new PauseGate();
    gate.pause();
    const deletions: number[] = [];
    const p = backspaceOut(5, { speed: () => 0, clock: new InstantClock(), gate, onDelete: (k) => deletions.push(k) });
    await flush();
    expect(deletions).toEqual([]);
    gate.resume();
    expect(await p).toBe(5);
    expect(deletions).toEqual([5]);
    gate.pause();
    const ac = new AbortController();
    const q = backspaceOut(5, { speed: () => 0, clock: new InstantClock(), gate, signal: ac.signal, onDelete: (k) => deletions.push(k) });
    ac.abort();
    expect(await q).toBe(0);
    expect(deletions).toEqual([5]);
  });

  it("a pause that lands during a step's sleep holds that step's delete", async () => {
    const clock = new ManualClock();
    const gate = new PauseGate();
    const deletions: number[] = [];
    const p = backspaceOut(4, { speed: () => 10, clock, gate, onDelete: (k) => deletions.push(k), maxMs: 1000 });
    await flush();
    gate.pause();
    await clock.advance(500);
    expect(deletions).toEqual([]);
    gate.resume();
    await clock.runAll();
    expect(await p).toBe(4);
  });
});

describe("PauseGate effects (review round 2 #1)", () => {
  it("grants an effect token only while open, synchronously", () => {
    const g = new PauseGate();
    const release = g.tryEnter("step");
    expect(release).toBeTypeOf("function");
    expect(g.busy).toBe(true);
    release!();
    release!();
    expect(g.busy).toBe(false);
    g.pause();
    expect(g.tryEnter("step")).toBeNull();
  });

  it("knows which long effects are in flight, and when they have all ended", async () => {
    const g = new PauseGate();
    const command = g.tryEnter("command")!;
    const write = g.tryEnter("write")!;
    expect(g.inFlight()).toEqual(["command", "write"]);
    let drained = false;
    void g.drained().then(() => (drained = true));
    command();
    await flush();
    expect([drained, g.inFlight()]).toEqual([false, ["write"]]);
    write();
    await flush();
    expect(drained).toBe(true);
    await expect(g.drained()).resolves.toBeUndefined();
  });
});

describe("instant paths take the gate too (review round 3 #7)", () => {
  it("an instant insert or delete never lands while the gate is held", async () => {
    const gate = new PauseGate();
    const clock = new InstantClock();
    const acted: boolean[] = [];
    gate.pause();
    const typing = typeOut("abc", { speed: () => 0, clock, gate, onChunk: () => acted.push(gate.paused) });
    const deleting = backspaceOut(3, { speed: () => 0, clock, gate, onDelete: () => acted.push(gate.paused) });
    await flush();
    // The gate opens and a rewind holds it again before the waiting steps get to run.
    gate.resume();
    gate.pause();
    await flush();
    expect(acted).toEqual([]);
    gate.resume();
    await Promise.all([typing, deleting]);
    expect(acted).toEqual([false, false]);
  });
});

describe("surrogate pairs (review #1)", () => {
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it("typeOut never ends a chunk inside a surrogate pair, at any speed", async () => {
    for (const speed of [10, 33, 80]) {
      const clock = new InstantClock();
      const chunks: string[] = [];
      await typeOut("a😀b😁😂c", { speed: () => speed, clock, gate: new PauseGate(), rng: fixed, onChunk: (c) => chunks.push(c) });
      expect(chunks.join("")).toBe("a😀b😁😂c");
      for (const c of chunks) expect(c, `speed ${speed}: ${JSON.stringify(chunks)}`).not.toMatch(LONE);
    }
  });

  it("backspaceOut never deletes half of a surrogate pair", async () => {
    const text = "😀x😁😂";
    const deletes: number[] = [];
    let left = text;
    await backspaceOut(text.length, {
      speed: () => 80,
      clock: new InstantClock(),
      gate: new PauseGate(),
      maxMs: 1000,
      text,
      onDelete: (n) => {
        deletes.push(n);
        left = left.slice(0, left.length - n);
        expect(left).not.toMatch(LONE);
      },
    });
    expect(left).toBe("");
    expect(deletes.reduce((a, b) => a + b, 0)).toBe(text.length);
  });
});

describe("CRLF pairs (review addendum d)", () => {
  it("typeOut never ends a chunk between a CR and its LF", async () => {
    for (const speed of [10, 33, 80]) {
      const chunks: string[] = [];
      const text = "ab\r\ncd\r\n\r\nefgh\r\n";
      await typeOut(text, { speed: () => speed, clock: new InstantClock(), gate: new PauseGate(), rng: fixed, onChunk: (c) => chunks.push(c) });
      expect(chunks.join("")).toBe(text);
      for (const c of chunks) expect(c.endsWith("\r"), `speed ${speed}: ${JSON.stringify(chunks)}`).toBe(false);
    }
  });

  it("backspaceOut never deletes an LF and leaves its CR", async () => {
    const text = "a\r\nb\r\n\r\nc";
    let left = text;
    await backspaceOut(text.length, {
      speed: () => 80,
      clock: new InstantClock(),
      gate: new PauseGate(),
      maxMs: 1000,
      text,
      onDelete: (n) => {
        left = left.slice(0, left.length - n);
        expect(left.endsWith("\r"), JSON.stringify(left)).toBe(false);
      },
    });
    expect(left).toBe("");
  });
});

describe("very fast typing (16×)", () => {
  it("batches into chunks no more often than one per tick, so the UI is not flooded", async () => {
    const clock = new InstantClock();
    const chunks: string[] = [];
    // The fastest base speed (80) at 16×.
    await typeOut("x".repeat(5000), { speed: () => 80 * 16, clock, gate: new PauseGate(), rng: fixed, onChunk: (c) => chunks.push(c) });
    expect(chunks.join("")).toHaveLength(5000);
    // Every chunk but the last (the remainder) waits at least one tick.
    for (const d of clock.sleeps.slice(0, -1)) expect(d).toBeGreaterThanOrEqual(MIN_TICK_MS);
    expect(chunks.length).toBeLessThanOrEqual(Math.ceil(clock.now() / MIN_TICK_MS) + 1);
    // About 3.9 s of typing, in about 130 frames.
    expect(clock.now()).toBeLessThan(4_500);
  });
});
