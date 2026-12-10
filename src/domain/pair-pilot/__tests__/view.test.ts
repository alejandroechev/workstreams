import { describe, expect, it } from "vitest";
import { fileListEntries, isNarrow, statusLabel, NARROW_WIDTH } from "../view";

describe("fileListEntries", () => {
  it("marks the file being typed and unfinished ones, listing them even before they exist", () => {
    expect(fileListEntries(["b.js", "a.js"], "new.js", ["b.js"])).toEqual([
      { path: "a.js", marker: null },
      { path: "b.js", marker: "unfinished" },
      { path: "new.js", marker: "typing" },
    ]);
  });
  it("typing wins over unfinished for the same file", () => {
    expect(fileListEntries(["a.js"], "a.js", ["a.js"])).toEqual([{ path: "a.js", marker: "typing" }]);
  });
});

describe("statusLabel", () => {
  it("names each status, with Paused taking precedence", () => {
    expect(statusLabel("idle", false)).toBe("Idle");
    expect(statusLabel("waiting", false)).toBe("Waiting for you");
    expect(statusLabel("typing", true)).toBe("Paused");
    expect(statusLabel("thinking", false)).toBe("Thinking");
    expect(statusLabel("speaking", false)).toBe("Speaking");
    expect(statusLabel("running", false)).toBe("Running");
    expect(statusLabel("typing", false)).toBe("Typing");
  });
});

describe("isNarrow", () => {
  it("collapses the transcript below the breakpoint", () => {
    expect(isNarrow(NARROW_WIDTH - 1)).toBe(true);
    expect(isNarrow(NARROW_WIDTH)).toBe(false);
    expect(isNarrow(0)).toBe(false);
  });
});

describe("fileListEntries without work", () => {
  it("lists plain files when nothing is mid-work", () => {
    expect(fileListEntries(["a.js"], null, [])).toEqual([{ path: "a.js", marker: null }]);
  });
});

describe("statusLabel while stopping (f3)", () => {
  it("says Stopping until the engine acknowledges", () => {
    expect(statusLabel("idle", false, true)).toBe("Stopping");
    expect(statusLabel("idle", true, true)).toBe("Stopping");
  });
});
