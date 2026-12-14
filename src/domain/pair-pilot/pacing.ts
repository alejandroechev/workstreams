/**
 * Human-pace typing for Pair Pilot (ADR 051), adapted from the PairPilot
 * prototype: a clock seam, a pause gate shared by typing and speech, and the
 * paced typing / backspacing loops.
 */

/** Typing speed in characters per second; 0 means "instant". */
export type Speed = number;

export const DEFAULT_SPEED: Speed = 18;
export const MIN_SPEED: Speed = 5;
export const MAX_SPEED: Speed = 80;

/** Shortest interval between UI updates; faster typing is batched into chunks. */
export const MIN_TICK_MS = 30;

export type Rng = () => number;

/** Time abstraction so pacing logic can be tested with a fake clock. */
export interface Clock {
  now(): number;
  /** Resolves after `ms`, or early (without throwing) when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted || ms <= 0) return resolve();
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        signal?.removeEventListener("abort", done);
        resolve();
      }
      signal?.addEventListener("abort", done, { once: true });
    }),
};

/** What an effect token is for: an instant step, or a long one a rewind must wait for. */
export type EffectKind = "step" | "write" | "command";

/**
 * Pause/resume gate shared by typing, speech and reading delays. It is also
 * the single decision point for "live" (ADR 052): an effect — a frame, a
 * speech start, a write, a command, a result — takes a token with
 * {@link tryEnter} in the same synchronous step as it acts, and a rewind
 * (which pauses the gate) waits until the long effects in flight end.
 */
export class PauseGate {
  private _paused = false;
  private waiters: Array<() => void> = [];
  private readonly tokens: EffectKind[] = [];
  private drainWaiters: Array<() => void> = [];

  /** Takes an effect token if the gate is open, else null. Release it when the effect ends (instantly, for an instant one). */
  tryEnter(kind: EffectKind): (() => void) | null {
    if (this.paused) return null;
    this.tokens.push(kind);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.tokens.splice(this.tokens.indexOf(kind), 1);
      if (this.tokens.length === 0) for (const w of this.drainWaiters.splice(0)) w();
    };
  }

  /** An effect is in flight. */
  get busy(): boolean {
    return this.tokens.length > 0;
  }

  /** The kinds of the effects in flight. */
  inFlight(): EffectKind[] {
    return [...this.tokens];
  }

  /** Resolves once no effect is in flight. */
  drained(): Promise<void> {
    return this.tokens.length === 0 ? Promise.resolve() : new Promise((r) => this.drainWaiters.push(r));
  }

  get paused(): boolean {
    return this._paused;
  }

  pause(): void {
    this._paused = true;
  }

  resume(): void {
    this._paused = false;
    const w = this.waiters;
    this.waiters = [];
    for (const fn of w) fn();
  }

  /** Resolves immediately when not paused; otherwise when resumed or aborted. */
  wait(signal?: AbortSignal): Promise<void> {
    if (!this._paused || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        signal?.removeEventListener("abort", done);
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve();
      };
      this.waiters.push(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}

/** Runs `effect` only if the gate grants a token now (the check and the act in one step). */
function act(gate: PauseGate, effect: () => void): boolean {
  const release = gate.tryEnter("step");
  if (!release) return false;
  try {
    effect();
  } finally {
    release();
  }
  return true;
}

/** Sleep `ms` of un-paused time (pausing stretches the wait). */
export async function gatedSleep(clock: Clock, gate: PauseGate, ms: number, signal?: AbortSignal): Promise<void> {
  let remaining = ms;
  while (remaining > 0 && !signal?.aborted) {
    await gate.wait(signal);
    const step = Math.min(remaining, 100);
    await clock.sleep(step, signal);
    if (!gate.paused) remaining -= step;
  }
}

/**
 * Delay (ms) to wait before typing the next char, given the previously typed
 * one: natural jitter (±25%) plus pauses after newlines and punctuation.
 */
export function charDelay(prev: string | undefined, cps: number, rng: Rng): number {
  const base = 1000 / cps;
  let d = base * (0.75 + rng() * 0.5);
  if (prev === "\n") d += base * 4;
  else if (prev !== undefined && ".,;:)}]".includes(prev)) d += base * 1.5;
  return d;
}

export interface TypeOutOptions {
  /** Read on every chunk so the speed control takes effect mid-typing. 0 = instant. */
  speed: () => Speed;
  clock: Clock;
  gate: PauseGate;
  signal?: AbortSignal;
  rng?: Rng;
  onChunk: (chunk: string, offset: number) => void;
}

/**
 * Emits `text` progressively at the configured pace. Resolves with the number
 * of characters emitted (less than text.length when aborted).
 */
export async function typeOut(text: string, opts: TypeOutOptions): Promise<number> {
  const rng = opts.rng ?? Math.random;
  let i = 0;
  while (i < text.length) {
    if (opts.signal?.aborted) return i;
    await opts.gate.wait(opts.signal);
    if (opts.signal?.aborted) return i;
    const speed = opts.speed();
    if (speed <= 0) {
      // The whole text at once, but only in a live moment: checked and done in one step.
      if (!act(opts.gate, () => opts.onChunk(text.slice(i), i))) continue;
      return text.length;
    }
    let delay = 0;
    let j = i;
    while (j < text.length && (j === i || delay < MIN_TICK_MS)) {
      delay += charDelay(j > 0 ? text[j - 1] : undefined, speed, rng);
      j++;
      // A chunk never ends inside a surrogate pair (review #1): an interruption saves whole characters.
      if (j < text.length && isHighSurrogate(text.charCodeAt(j - 1))) j++;
      // Nor between a CR and its LF (review addendum d).
      if (text[j - 1] === "\r" && text[j] === "\n") j++;
      if (text[j - 1] === "\n") break;
    }
    await opts.clock.sleep(delay, opts.signal);
    if (opts.signal?.aborted) return i;
    // Checked right before acting: a pause during the sleep holds this chunk.
    if (!act(opts.gate, () => opts.onChunk(text.slice(i, j), i))) continue;
    i = j;
  }
  return i;
}

/** Visibly deletes `length` chars (fast backspace), capped at about `maxMs` in total. */
const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;

export async function backspaceOut(
  length: number,
  /** `text`: what is being deleted, so a step never splits a surrogate pair (review #1). */
  opts: Omit<TypeOutOptions, "onChunk" | "rng"> & { onDelete: (count: number) => void; maxMs?: number; text?: string },
): Promise<number> {
  if (length === 0) return 0;
  const speed = opts.speed();
  if (speed <= 0) {
    for (;;) {
      await opts.gate.wait(opts.signal);
      if (opts.signal?.aborted) return 0;
      if (act(opts.gate, () => opts.onDelete(length))) return length;
    }
  }
  const maxMs = opts.maxMs ?? 1200;
  const stepDelay = Math.max(8, Math.min(MIN_TICK_MS, 1000 / (speed * 4)));
  const steps = Math.max(1, Math.min(length, Math.floor(maxMs / stepDelay)));
  const perStep = Math.ceil(length / steps);
  let deleted = 0;
  while (deleted < length) {
    if (opts.signal?.aborted) return deleted;
    await opts.gate.wait(opts.signal);
    await opts.clock.sleep(stepDelay, opts.signal);
    if (opts.signal?.aborted) return deleted;
    // Checked right before deleting: a pause during the sleep holds this step.
    let n = Math.min(perStep, length - deleted);
    // Deleting from the end: what remains must not end with half of a surrogate pair.
    const rest = length - deleted - n;
    if (opts.text !== undefined && rest > 0 && (isHighSurrogate(opts.text.charCodeAt(rest - 1)) || (opts.text[rest - 1] === "\r" && opts.text[rest] === "\n"))) n++;
    if (!act(opts.gate, () => opts.onDelete(n))) continue;
    deleted += n;
  }
  return deleted;
}
