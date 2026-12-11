import { PauseGate, type Clock } from "../pacing";

/** Virtual clock: sleeps resolve only when the test advances time. */
export class ManualClock implements Clock {
  private t = 0;
  private timers: Array<{ at: number; resolve: () => void; signal?: AbortSignal }> = [];
  readonly sleeps: number[] = [];

  now(): number {
    return this.t;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    this.sleeps.push(ms);
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = { at: this.t + Math.max(0, ms), resolve, signal };
      this.timers.push(timer);
      signal?.addEventListener(
        "abort",
        () => {
          this.timers = this.timers.filter((x) => x !== timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  /** Advance virtual time, resolving due timers in order and letting microtasks run. */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      await flush();
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.t = next.at;
      next.resolve();
    }
    this.t = target;
    await flush();
  }

  /** Run until no timers remain (bounded). */
  async runAll(maxMs = 10 * 60_000): Promise<void> {
    const end = this.t + maxMs;
    while (this.t < end) {
      await flush();
      if (this.timers.length === 0) return;
      this.timers.sort((a, b) => a.at - b.at);
      await this.advance(Math.max(0, this.timers[0]!.at - this.t));
    }
  }
}

/** Clock whose sleeps resolve immediately (on a microtask) while recording durations. */
export class InstantClock implements Clock {
  private t = 0;
  readonly sleeps: number[] = [];
  now() {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.t += ms;
    await Promise.resolve();
  }
}

export async function flush(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

/**
 * A gate that "rewinds" right after anyone sees it open: a pause lands in the
 * next microtask (and lifts on the next macrotask). An effect that awaits
 * between its check and its act is caught acting while paused.
 */
export class HostileGate extends PauseGate {
  hostile = true;
  get paused(): boolean {
    const p = super.paused;
    if (!p && this.hostile)
      queueMicrotask(() => {
        if (super.paused) return;
        this.pause();
        setTimeout(() => this.resume(), 0);
      });
    return p;
  }
  /** The state, without provoking a rewind. */
  get raw(): boolean {
    return super.paused;
  }
}

