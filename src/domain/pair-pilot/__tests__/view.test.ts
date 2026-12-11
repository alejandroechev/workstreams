import { describe, expect, it } from "vitest";
import { fileListEntries, isNarrow, statusLabel, NARROW_WIDTH, togglePane, readPane, playerStatus, baseSpeed } from "../view";
import { DEFAULT_SPEED, MAX_SPEED, MIN_SPEED } from "../pacing";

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

describe("v2 view helpers (ADR 052)", () => {
  it("toggles a pane: the same icon closes it, another replaces it", () => {
    expect(togglePane(null, "chat")).toBe("chat");
    expect(togglePane("chat", "settings")).toBe("settings");
    expect(togglePane("settings", "settings")).toBeNull();
  });

  it("reads a persisted pane, ignoring anything else", () => {
    expect(readPane("tools")).toBe("tools");
    expect(readPane("terminal")).toBeNull();
    expect(readPane(undefined)).toBeNull();
  });

  it("labels the player: paused, or speed and activity", () => {
    expect(playerStatus({ paused: true, stopping: false, status: "typing", behind: false, speed: 1, direction: 1 })).toBe("Paused");
    expect(playerStatus({ paused: false, stopping: false, status: "speaking", behind: false, speed: 1, direction: 1 })).toBe("1× · Speaking");
    expect(playerStatus({ paused: false, stopping: false, status: "typing", behind: true, speed: 4, direction: 1 })).toBe("4× · Replaying");
    expect(playerStatus({ paused: false, stopping: false, status: "typing", behind: true, speed: 2, direction: -1 })).toBe("2× reverse · Replaying");
    expect(playerStatus({ paused: false, stopping: true, status: "idle", behind: false, speed: 1, direction: 1 })).toBe("Stopping");
  });

  it("maps a stored base speed into the slider's range; v1's Instant becomes the fastest", () => {
    expect(baseSpeed(undefined)).toBe(DEFAULT_SPEED);
    expect(baseSpeed(0)).toBe(MAX_SPEED);
    expect(baseSpeed(1)).toBe(MIN_SPEED);
    expect(baseSpeed(500)).toBe(MAX_SPEED);
    expect(baseSpeed(30)).toBe(30);
  });
});
