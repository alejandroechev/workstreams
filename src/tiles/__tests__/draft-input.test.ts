import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetDraft, hasDraft, noteInput, sendInput, whileHoldingInput } from "../draft-input";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { forgetDraft("t"); vi.useRealTimers(); });

/** As it is once the last keystroke has settled. */
const settled = () => { vi.advanceTimersByTime(2_000); return hasDraft("t"); };

describe("draft input", () => {
  it("holds a draft until it is sent or cleared, and a moment longer", () => {
    for (const end of ["\r", "\u0003", "\u0015"]) {
      noteInput("t", "hel");
      noteInput("t", "lo");
      expect(settled()).toBe(true);
      expect(hasDraft("other")).toBe(false);
      noteInput("t", end);
      expect(hasDraft("t")).toBe(true);
      expect(settled()).toBe(false);
    }
  });

  it("ends when everything is deleted", () => {
    noteInput("t", "ab");
    noteInput("t", "\u007f\u007f\u007f");
    expect(settled()).toBe(false);
  });

  it("ignores mouse and focus reports, and counts a paste", () => {
    noteInput("t", "\u001b[I");
    noteInput("t", "\u001b[<0;10;5M");
    expect(hasDraft("t")).toBe(false);
    noteInput("t", "\u001b[200~two\rlines\u001b[201~");
    expect(settled()).toBe(true);
  });

  it("counts a message recalled from the history until it is sent", () => {
    for (const recall of ["\u001b[A", "\u001bOA", "\u0010", "\u0012"]) {
      noteInput("t", recall);
      noteInput("t", "\u007f");
      expect(settled()).toBe(true);
      noteInput("t", "\r");
      expect(settled()).toBe(false);
    }
  });

  it("no longer trusts deletions once the cursor moved or a word was completed", () => {
    for (const edit of ["\u001b[H", "\u001b[D", "\u001bb", "\u0001", "\t"]) {
      noteInput("t", "abc");
      noteInput("t", edit);
      noteInput("t", "\u007f\u007f\u007f\u0015");
      expect(settled(), JSON.stringify(edit)).toBe(true);
      noteInput("t", "\u0003");
      expect(settled()).toBe(false);
    }
  });

  it("knows that Enter on a file or command suggestion doesn't send", () => {
    noteInput("t", "look at @READ");
    noteInput("t", "\r");
    expect(settled()).toBe(true);
    noteInput("t", "\r");
    expect(settled()).toBe(false);
  });

  it("holds your keystrokes while the app types, then sends them in order", async () => {
    const sent: string[] = [];
    const write = (data: string) => { sent.push(data); };
    await whileHoldingInput("t", async () => {
      sent.push("app");
      sendInput("t", "a", write);
      sendInput("other", "x", write);
      sendInput("t", "b", write);
      expect(hasDraft("t")).toBe(false);
      sent.push("enter");
    });
    expect(sent).toEqual(["app", "x", "enter", "a", "b"]);
    expect(hasDraft("t")).toBe(true);
    await expect(whileHoldingInput("t", async () => { sendInput("t", "c", write); throw new Error("gone"); })).rejects.toThrow("gone");
    expect(sent.slice(-1)).toEqual(["c"]);
  });
});
