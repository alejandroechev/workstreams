/**
 * Waiting for my own board saves before something that must see them (my message, an
 * export): pending edits are handed over, and every answer waited for — what I typed while
 * a save was in flight goes too.
 */

export interface BarrierDeps {
  /** Hands over what's unsaved now. */
  flush(): void;
  /** A save is still unanswered. */
  saving(): boolean;
  setTimer(fn: () => void, ms: number): number;
  clearTimer(id: number): void;
}

export type BarrierResult = { ok: true } | { ok: false; reason: "timeout" | "refused"; message: string };

interface Waiter {
  answered(): void;
  refused(message: string): void;
}

export class SaveBarrier {
  private waiters: Waiter[] = [];

  constructor(private readonly deps: BarrierDeps) {}

  /** Hands over my pending saves and waits for their answers, `timeoutMs` at most. */
  wait(timeoutMs: number): Promise<BarrierResult> {
    this.deps.flush();
    if (!this.deps.saving()) return Promise.resolve({ ok: true });
    return new Promise((resolve) => {
      // One deadline for every round (a save typed while another was in flight included).
      const timer = this.deps.setTimer(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve({ ok: false, reason: "timeout", message: "saving took too long" });
      }, timeoutMs);
      const waiter: Waiter = {
        answered: () => {
          this.deps.flush();
          if (this.deps.saving()) this.waiters.push(waiter);
          else {
            this.deps.clearTimer(timer);
            resolve({ ok: true });
          }
        },
        refused: (message) => {
          this.deps.clearTimer(timer);
          resolve({ ok: false, reason: "refused", message });
        },
      };
      this.waiters.push(waiter);
    });
  }

  /** A save was answered (written or refused): the waiters check again once none is in flight. */
  answered(): void {
    if (this.deps.saving()) return;
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f.answered();
  }

  /** A save was refused: every waiter ends with it (what it waited for isn't saved). */
  refused(message: string): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f.refused(message);
  }
}
