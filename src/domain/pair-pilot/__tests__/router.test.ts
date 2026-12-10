import { describe, expect, it, vi } from "vitest";
import { InterruptRouter, type Interruptible } from "../router";

function setup() {
  const sent: string[] = [];
  const router = new InterruptRouter({ sendPrompt: (t) => sent.push(t) });
  return { router, sent };
}

describe("InterruptRouter", () => {
  it("idle: an utterance becomes a new prompt", () => {
    const { router, sent } = setup();
    expect(router.onUtterance("  hello  ")).toBe("sent");
    expect(sent).toEqual(["hello"]);
    expect(router.state).toBe("thinking");
  });

  it("tool active: the utterance interrupts the tool", () => {
    const { router, sent } = setup();
    router.turnStarted();
    const tool: Interruptible = { interrupt: vi.fn() };
    expect(router.beginTool(tool)).toBeUndefined();
    expect(router.state).toBe("tool");
    expect(router.onUtterance("wait, why?")).toBe("interrupted");
    expect(tool.interrupt).toHaveBeenCalledWith("wait, why?");
    expect(sent).toEqual([]);
    router.endTool(tool);
    expect(router.state).toBe("thinking");
  });

  it("asking: the utterance answers ask_navigator", async () => {
    const { router } = setup();
    router.turnStarted();
    const answer = router.waitForAnswer();
    expect(router.state).toBe("asking");
    expect(router.onUtterance("yes please")).toBe("answered");
    await expect(answer).resolves.toBe("yes please");
    expect(router.state).toBe("thinking");
  });

  it("thinking: queued utterance cancels the next paced tool before it starts", () => {
    const { router, sent } = setup();
    router.turnStarted();
    expect(router.onUtterance("use TypeScript")).toBe("queued");
    expect(router.onUtterance("and tabs")).toBe("queued");
    const tool: Interruptible = { interrupt: vi.fn() };
    expect(router.beginTool(tool)).toBe("use TypeScript and tabs");
    expect(router.state).toBe("thinking");
    expect(tool.interrupt).not.toHaveBeenCalled();
    expect(router.queued).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("thinking: queued utterance is sent as a prompt if the turn ends first", () => {
    const { router, sent } = setup();
    router.turnStarted();
    router.onUtterance("one more thing");
    router.turnEnded();
    expect(sent).toEqual(["one more thing"]);
    expect(router.state).toBe("thinking");
  });

  it("thinking: a queued utterance answers the next ask_navigator immediately", async () => {
    const { router } = setup();
    router.turnStarted();
    router.onUtterance("go with option B");
    await expect(router.waitForAnswer()).resolves.toBe("go with option B");
  });

  it("turn end without queue goes idle", () => {
    const { router, sent } = setup();
    router.turnStarted();
    router.turnEnded();
    expect(router.state).toBe("idle");
    expect(sent).toEqual([]);
  });

  it("reset (Stop) releases a waiting ask with an empty answer and drops the queue", async () => {
    const { router } = setup();
    router.turnStarted();
    const answer = router.waitForAnswer();
    expect(router.reset()).toEqual([]);
    await expect(answer).resolves.toBe("");
    router.turnStarted();
    router.onUtterance("x");
    expect(router.reset()).toEqual(["x"]);
    expect(router.state).toBe("idle");
  });

  it("ignores endTool for a stale tool", () => {
    const { router } = setup();
    router.turnStarted();
    const a: Interruptible = { interrupt: vi.fn() };
    const b: Interruptible = { interrupt: vi.fn() };
    router.beginTool(a);
    router.endTool(b);
    expect(router.state).toBe("tool");
  });
});

describe("InterruptRouter state guards", () => {
  it("turnStarted keeps a non-idle state, and ending a tool outside the tool state keeps it", async () => {
    const { router } = setup();
    router.turnStarted();
    const tool: Interruptible = { interrupt: vi.fn() };
    router.beginTool(tool);
    router.turnStarted();
    expect(router.state).toBe("tool");
    const answer = router.waitForAnswer();
    router.endTool(tool);
    expect(router.state).toBe("asking");
    router.onUtterance("ok");
    await answer;
  });
});
