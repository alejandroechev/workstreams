import { describe, expect, it } from "vitest";
import { fileListEntries, isNarrow, statusLabel, NARROW_WIDTH, togglePane, readPane, playerStatus, baseSpeed, playerKey, speedLabel, lastActionLabel, latestReasoningLine, quickOpenKey, chapterSegments, ringProgress, chapterPreview, miniDiff, waitLabel } from "../view";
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

  it("reads a persisted pane, ignoring anything else; unset opens Changes (ADR 054)", () => {
    expect(readPane("tools")).toBe("tools");
    expect(readPane("changes")).toBe("changes");
    expect(readPane("terminal")).toBeNull();
    expect(readPane(null)).toBeNull();
    expect(readPane(undefined)).toBe("changes");
  });

  it("labels the player: paused, or speed and activity", () => {
    expect(playerStatus({ paused: true, stopping: false, status: "typing", behind: false, speed: 1 })).toBe("Paused");
    expect(playerStatus({ paused: false, stopping: false, status: "speaking", behind: false, speed: 1 })).toBe("1× · Speaking");
    expect(playerStatus({ paused: false, stopping: false, status: "typing", behind: true, speed: 4 })).toBe("4× · Replaying");
    expect(playerStatus({ paused: false, stopping: false, status: "typing", behind: false, speed: 0.75 })).toBe("0.75× · Typing");
    expect(playerStatus({ paused: false, stopping: true, status: "idle", behind: false, speed: 1 })).toBe("Stopping");
  });

  it("maps a stored base speed into the slider's range; v1's Instant becomes the fastest", () => {
    expect(baseSpeed(undefined)).toBe(DEFAULT_SPEED);
    expect(baseSpeed(0)).toBe(MAX_SPEED);
    expect(baseSpeed(1)).toBe(MIN_SPEED);
    expect(baseSpeed(500)).toBe(MAX_SPEED);
    expect(baseSpeed(30)).toBe(30);
  });
});

describe("playerKey (ADR 054)", () => {
  const key = (code: string, over: Partial<Parameters<typeof playerKey>[0]> = {}) => playerKey({ code, altKey: true, shiftKey: false, metaKey: false, ctrlKey: false, repeat: false, ...over });

  it("maps Option+Space, −/=, ←/→ and L to play/pause, slower/faster, start of edit/next edit and live", () => {
    expect(key("Space")).toEqual({ kind: "playPause" });
    expect(key("Minus")).toEqual({ kind: "speed", delta: -1 });
    expect(key("Equal")).toEqual({ kind: "speed", delta: 1 });
    expect(key("ArrowLeft")).toEqual({ kind: "restartEdit" });
    expect(key("ArrowRight")).toEqual({ kind: "nextEdit" });
    expect(key("KeyL")).toEqual({ kind: "live" });
  });

  it("maps Option+↓/↑ to the next and previous change mark", () => {
    expect(key("ArrowDown")).toEqual({ kind: "change", dir: 1 });
    expect(key("ArrowUp")).toEqual({ kind: "change", dir: -1 });
  });

  it("swallows a held key instead of repeating it, except the change jumps", () => {
    expect(key("Space", { repeat: true })).toEqual({ kind: "none" });
    expect(key("ArrowLeft", { repeat: true })).toEqual({ kind: "none" });
    expect(key("ArrowDown", { repeat: true })).toEqual({ kind: "change", dir: 1 });
  });

  it("leaves other keys alone, and Shift (reverse speeds) is gone", () => {
    expect(key("ArrowLeft", { altKey: false })).toBeNull();
    expect(key("ArrowLeft", { metaKey: true })).toBeNull();
    expect(key("ArrowLeft", { ctrlKey: true })).toBeNull();
    expect(key("ArrowLeft", { shiftKey: true })).toBeNull();
    expect(key("KeyK")).toBeNull();
  });
});

describe("quickOpenKey (ADR 054)", () => {
  const k = (over: Partial<Parameters<typeof quickOpenKey>[0]>, mac = true) => quickOpenKey({ code: "KeyP", altKey: false, shiftKey: false, metaKey: false, ctrlKey: false, ...over }, mac);
  it("is Cmd+P on macOS and Ctrl+P elsewhere", () => {
    expect(k({ metaKey: true })).toBe(true);
    expect(k({ ctrlKey: true })).toBe(false);
    expect(k({ ctrlKey: true }, false)).toBe(true);
    expect(k({ metaKey: true, shiftKey: true })).toBe(false);
    expect(k({ metaKey: true, code: "KeyO" })).toBe(false);
  });
});

describe("speedLabel", () => {
  it("prints the speed with ×", () => {
    expect(speedLabel(1)).toBe("1×");
    expect(speedLabel(0.75)).toBe("0.75×");
    expect(speedLabel(1.5)).toBe("1.5×");
  });
});

describe("lastActionLabel (ADR 054)", () => {
  it("summarises the step before the agent's thinking", () => {
    expect(lastActionLabel("run_command", "node --test", "Command `node --test` finished: exit code 0.\nOutput")).toBe("node --test → exit 0");
    expect(lastActionLabel("run_command", "sleep 9", "Command `sleep 9` finished: TIMED OUT after 120 s and was killed.")).toBe("sleep 9 → timed out");
    expect(lastActionLabel("type_code", "a.js", "typed 3 chars into a.js")).toBe("typed a.js");
    expect(lastActionLabel("replace_code", "a.js", "replaced 1 chars with 2 chars in a.js")).toBe("edited a.js");
    expect(lastActionLabel("say", undefined, "said")).toBe("spoke");
    expect(lastActionLabel("ask_navigator", undefined, 'The navigator answered: "yes"')).toBe("your answer");
    expect(lastActionLabel("note", undefined, "view a.js")).toBe("view a.js");
    expect(lastActionLabel("type_code", "a.js", "INTERRUPTED by the navigator.")).toBe("your interruption");
  });
});

describe("latestReasoningLine", () => {
  it("is the last non-empty line, plain and capped", () => {
    expect(latestReasoningLine("**Planning**\n\nDeciding how to cover the edge cases.\n")).toBe("Deciding how to cover the edge cases.");
    expect(latestReasoningLine("   ")).toBeNull();
    expect(latestReasoningLine("x".repeat(300))!.length).toBeLessThanOrEqual(120);
  });
});

describe("chapterSegments", () => {
  it("splits the timeline into one segment per chapter, merging ones too short to see", () => {
    const ch = (index: number, t: number) => ({ index, t });
    expect(chapterSegments([ch(1, 100), ch(2, 500), ch(3, 505)], 1000, 0.02)).toEqual([
      { from: 0, to: 100, chapters: [] },
      { from: 100, to: 500, chapters: [1] },
      { from: 500, to: 1000, chapters: [2, 3] },
    ]);
    expect(chapterSegments([], 1000, 0.02)).toEqual([{ from: 0, to: 1000, chapters: [] }]);
    expect(chapterSegments([ch(1, 0)], 0, 0.02)).toEqual([]);
  });
});

describe("ringProgress", () => {
  it("is the share of a beat already shown, clamped", () => {
    expect(ringProgress(1000, 1300, 1200)).toBeCloseTo(0.25);
    expect(ringProgress(1000, 9000, 1200)).toBe(1);
    expect(ringProgress(1000, 1000, 0)).toBe(1);
  });
});

describe("pending rewind (review round 2 #2)", () => {
  it("says a rewind waits for a command or a save", () => {
    const base = { paused: false, stopping: false, status: "running" as const, behind: false, speed: 1 };
    expect(playerStatus({ ...base, pending: "command" })).toBe("Rewind after command finishes…");
    expect(playerStatus({ ...base, pending: "write" })).toBe("Rewind after save…");
    expect(playerStatus({ ...base, pending: null })).toBe("1× · Running");
  });
});

describe("chapterPreview", () => {
  it("is the first changed lines of an edit, as they read after it", () => {
    expect(chapterPreview("a\nb\nc\n", "a\nB\nc\nd\ne\nf\n", 3)).toEqual(["B", "d", "e"]);
    expect(chapterPreview("a\n", "a\n", 3)).toEqual([]);
  });
});

describe("miniDiff", () => {
  it("lists an edit's changes as +, ~ and − lines, capped", () => {
    expect(miniDiff("a\nb\nc\n", "a\nB\nnew\n", 5)).toEqual([
      { sign: "~", text: "B" },
      { sign: "~", text: "new" },
    ]);
    expect(miniDiff("a\nb\n", "a\nb\nc\n", 5)).toEqual([{ sign: "+", text: "c" }]);
    expect(miniDiff("a\nb\n", "a\nB\nc\n", 5)).toEqual([
      { sign: "~", text: "B" },
      { sign: "+", text: "c" },
    ]);
    expect(miniDiff("a\nb\n", "a\n", 5)).toEqual([{ sign: "−", text: "b" }]);
    expect(miniDiff("", "1\n2\n3\n", 2)).toEqual([
      { sign: "+", text: "1" },
      { sign: "+", text: "2" },
    ]);
  });
});

describe("playerKey: take the wheel (ADR 055)", () => {
  it("Option+H takes the wheel (or hands back), on the physical key", () => {
    expect(playerKey({ code: "KeyH", altKey: true, shiftKey: false, metaKey: false, ctrlKey: false, repeat: false })).toEqual({ kind: "wheel" });
    expect(playerKey({ code: "KeyH", altKey: true, shiftKey: false, metaKey: false, ctrlKey: false, repeat: true })).toEqual({ kind: "none" });
    expect(playerKey({ code: "KeyH", altKey: false, shiftKey: false, metaKey: false, ctrlKey: false, repeat: false })).toBeNull();
  });
});

describe("waitLabel: what a built-in tool is doing (user-reported)", () => {
  it("names reads, searches and finds; anything else is the generic state", () => {
    expect(waitLabel("view src/a.js")).toBe("Reading src/a.js…");
    expect(waitLabel("grep fizzbuzz")).toBe("Searching for `fizzbuzz`…");
    expect(waitLabel("glob **/*.js")).toBe("Finding `**/*.js`…");
    expect(waitLabel("view")).toBe("Reading a file…");
    expect(waitLabel("lsp x")).toBe("Waiting for a tool…");
  });
});

describe("waitLabel: the opened tool set (ADR 057)", () => {
  it("names web, MCP, sub-agent and shell tools", () => {
    expect(waitLabel("web_search fizzbuzz rules")).toBe("Searching the web…");
    expect(waitLabel("web_fetch https://example.com/a")).toBe("Fetching https://example.com/a…");
    expect(waitLabel("mcp github/list_issues")).toBe("Calling github/list_issues…");
    expect(waitLabel("task explore the repo")).toBe("Running a sub-agent…");
    expect(waitLabel("read_agent a1")).toBe("Running a sub-agent…");
    expect(waitLabel("bash node --test")).toBe("Running `node --test`…");
    expect(waitLabel("powershell dir")).toBe("Running `dir`…");
  });
});
