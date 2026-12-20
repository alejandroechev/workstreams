import { describe, it, expect } from "vitest";
import { SaveBarrier } from "../save-barrier";

/** A fake clock and save queue: `inflight` saves unanswered, `unsaved` handed over on the next flush. */
function rig() {
  const timers = new Map<number, { at: number; fn: () => void }>();
  let now = 0;
  let id = 0;
  const s = { inflight: 0, unsaved: 0 };
  const barrier = new SaveBarrier({
    flush: () => {
      s.inflight += s.unsaved;
      s.unsaved = 0;
    },
    saving: () => s.inflight > 0,
    setTimer: (fn, ms) => {
      timers.set(++id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (i) => void timers.delete(i),
  });
  const advance = (ms: number) => {
    now += ms;
    for (const [i, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(i);
        t.fn();
      }
    }
  };
  const answer = () => {
    s.inflight--;
    barrier.answered();
  };
  return { barrier, s, advance, answer };
}

describe("review r3: the save barrier", () => {
  it("nothing to save: done at once", async () => {
    const { barrier } = rig();
    expect(await barrier.wait(1000)).toEqual({ ok: true });
  });

  it("f6: one deadline across rounds — a save typed meanwhile that's never answered still ends the wait, as a timeout", async () => {
    const { barrier, s, advance, answer } = rig();
    s.unsaved = 1;
    let out: unknown = null;
    void barrier.wait(1000).then((r) => (out = r));
    advance(600);
    // Typed on meanwhile: the first answer hands that over too, and it's never answered.
    s.unsaved = 1;
    answer();
    advance(500);
    await Promise.resolve();
    expect(out).toEqual({ ok: false, reason: "timeout", message: expect.any(String) });
  });

  it("f6: every round answered before the deadline: saved", async () => {
    const { barrier, s, advance, answer } = rig();
    s.unsaved = 1;
    const p = barrier.wait(1000);
    s.unsaved = 1;
    answer();
    advance(300);
    answer();
    expect(await p).toEqual({ ok: true });
  });

  it("f4: a refused save ends the wait as refused (the export / message must not go as if saved)", async () => {
    const { barrier, s } = rig();
    s.unsaved = 1;
    const p = barrier.wait(1000);
    s.inflight = 0;
    barrier.refused("board:plan changed meanwhile");
    expect(await p).toEqual({ ok: false, reason: "refused", message: "board:plan changed meanwhile" });
  });
});
