import { describe, expect, it } from "vitest";
import { fileListEntries, recentFirst, touchRecent, isNarrow, statusLabel, NARROW_WIDTH, togglePane, readPane, playerStatus, baseSpeed, captionSize, DEFAULT_CAPTION_SIZE, MAX_CAPTION_SIZE, MIN_CAPTION_SIZE, speedLabel, lastActionLabel, reasoningText, chapterSegments, ringProgress, chapterPreview, miniDiff, waitLabel, explorerRows, matchPath, createCandidate, explorerTreeText } from "../view";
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
    expect(readPane("files")).toBe("files");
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

describe("captionSize", () => {
  it("keeps the agent strip's font size whole and in range; the default when unset", () => {
    expect(captionSize(undefined)).toBe(DEFAULT_CAPTION_SIZE);
    expect(captionSize(Number.NaN)).toBe(DEFAULT_CAPTION_SIZE);
    expect(captionSize(1)).toBe(MIN_CAPTION_SIZE);
    expect(captionSize(99)).toBe(MAX_CAPTION_SIZE);
    expect(captionSize(18.4)).toBe(18);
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
    expect(lastActionLabel("show_file", "src/a.js", "showing src/a.js lines 2–3")).toBe("showed src/a.js");
    expect(lastActionLabel("run_command", "sleep 9", "Command `sleep 9` finished: TIMED OUT after 120 s and was killed.")).toBe("sleep 9 → timed out");
    expect(lastActionLabel("type_code", "a.js", "typed 3 chars into a.js")).toBe("typed a.js");
    expect(lastActionLabel("replace_code", "a.js", "replaced 1 chars with 2 chars in a.js")).toBe("edited a.js");
    expect(lastActionLabel("say", undefined, "said")).toBe("spoke");
    expect(lastActionLabel("ask_navigator", undefined, 'The navigator answered: "yes"')).toBe("your answer");
    expect(lastActionLabel("note", undefined, "view a.js")).toBe("view a.js");
    expect(lastActionLabel("type_code", "a.js", "INTERRUPTED by the navigator.")).toBe("your interruption");
  });
});

describe("reasoningText", () => {
  it("is the whole reasoning, plain (no markdown marks), never capped (user-requested)", () => {
    expect(reasoningText("**Planning**\n\nDeciding how to cover the edge cases.\n")).toBe("Planning\nDeciding how to cover the edge cases.");
    expect(reasoningText("   ")).toBeNull();
    expect(reasoningText("x".repeat(300))).toHaveLength(300);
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

describe("waitLabel: what a built-in tool is doing (user-reported)", () => {
  it("names reads, searches and finds as a heading, with the target as a quieter detail; anything else is the generic state", () => {
    expect(waitLabel("view src/a.js")).toEqual({ label: "Reading a file…", detail: "src/a.js" });
    expect(waitLabel("grep fizzbuzz")).toEqual({ label: "Searching…", detail: "fizzbuzz" });
    expect(waitLabel("glob **/*.js")).toEqual({ label: "Finding files…", detail: "**/*.js" });
    expect(waitLabel("view")).toEqual({ label: "Reading a file…" });
    expect(waitLabel("lsp x")).toEqual({ label: "Waiting for a tool…" });
  });
});

describe("waitLabel: the opened tool set (ADR 057)", () => {
  it("names web, MCP, sub-agent and shell tools; the URL, tool, query or command is the detail", () => {
    expect(waitLabel("web_search fizzbuzz rules")).toEqual({ label: "Searching the web…", detail: "fizzbuzz rules" });
    expect(waitLabel("web_fetch https://example.com/a")).toEqual({ label: "Fetching a page…", detail: "https://example.com/a" });
    expect(waitLabel("mcp github/list_issues")).toEqual({ label: "Calling a tool…", detail: "github/list_issues" });
    expect(waitLabel("task explore the repo")).toEqual({ label: "Running a sub-agent…" });
    expect(waitLabel("read_agent a1")).toEqual({ label: "Running a sub-agent…" });
    expect(waitLabel("bash node --test")).toEqual({ label: "Running a command…", detail: "node --test" });
    expect(waitLabel("powershell dir")).toEqual({ label: "Running a command…", detail: "dir" });
  });
});

describe("recent files in Open file… (user-requested)", () => {
  it("touchRecent puts a file first, once, keeping at most 8", () => {
    let r: string[] = [];
    for (const f of ["a", "b", "c", "a"]) r = touchRecent(r, f);
    expect(r).toEqual(["a", "c", "b"]);
    for (let i = 0; i < 10; i++) r = touchRecent(r, `f${i}`);
    expect(r).toHaveLength(8);
    expect(r[0]).toBe("f9");
  });

  it("recentFirst splits the entries: recent ones that still exist, newest first, then the rest", () => {
    const e = (path: string) => ({ path, marker: null });
    const out = recentFirst([e("a.js"), e("b.js"), e("c.js")], ["c.js", "gone.js", "a.js"]);
    expect(out.recent.map((f) => f.path)).toEqual(["c.js", "a.js"]);
    expect(out.rest.map((f) => f.path)).toEqual(["b.js"]);
  });
});

describe("the file explorer's rows (ported from Kaksin)", () => {
  const files = ["src/b.js", "src/a.js", "src/lib/deep.js", "README.md", "package.json", "test/a.test.js"];
  const rows = (p: Partial<Parameters<typeof explorerRows>[0]>) =>
    explorerRows({ files, recent: [], query: "", expanded: new Set(), current: null, create: null, ...p }).map(
      (r) => `${"  ".repeat(r.depth)}${r.kind === "dir" ? (r.open ? "▾ " : "▸ ") : r.kind === "group" ? "# " : r.kind === "create" ? "+ " : ""}${r.name}${r.current ? " *" : ""}`,
    );

  it("folders first, then files, alphabetically (case-insensitive); folders collapsed", () => {
    expect(rows({})).toEqual(["▸ src", "▸ test", "package.json", "README.md"]);
  });

  it("an expanded folder shows its children; the shown file's folders are open and it is marked", () => {
    expect(rows({ expanded: new Set(["src"]) })).toEqual(["▾ src", "  ▸ lib", "  a.js", "  b.js", "▸ test", "package.json", "README.md"]);
    expect(rows({ current: "src/lib/deep.js" })).toEqual(["▾ src", "  ▾ lib", "    deep.js *", "  a.js", "  b.js", "▸ test", "package.json", "README.md"]);
    expect(rows({ current: "src/lib/deep.js", collapsed: new Set(["src/lib"]) })).toEqual(["▾ src", "  ▸ lib", "  a.js", "  b.js", "▸ test", "package.json", "README.md"]);
  });

  it("recent files that still exist come first, under Recent, then All files", () => {
    expect(rows({ recent: ["test/a.test.js", "gone.js"] })).toEqual(["# Recent", "test/a.test.js", "# All files", "▸ src", "▸ test", "package.json", "README.md"]);
    expect(rows({ recent: ["README.md"], current: "README.md" })[1]).toBe("README.md *");
  });

  it("searching: only the matching files, their folders open, no groups; at the wheel, Create <path>", () => {
    expect(rows({ query: "/a.", recent: ["README.md"] })).toEqual(["▾ src", "  a.js", "▾ test", "  a.test.js"]);
    expect(rows({ query: "zzz" })).toEqual([]);
    expect(rows({ query: "notes.md", create: "notes.md" })).toEqual(["+ Create notes.md"]);
    expect(rows({ query: "  " })).toEqual(rows({}));
  });

  it("matchPath: every typed fragment, in order, case-insensitive", () => {
    expect(matchPath("test/fizzbuzz.test.js", "fizz test")).toBe(true);
    expect(matchPath("test/fizzbuzz.test.js", "js fizz")).toBe(false);
    expect(matchPath("SRC/A.js", "src/a")).toBe(true);
    expect(matchPath("a.js", "")).toBe(true);
  });

  it("createCandidate: the typed path, unless empty or an existing file", () => {
    expect(createCandidate(" notes/todo.md ", ["a.js"])).toBe("notes/todo.md");
    expect(createCandidate("a.js", ["a.js"])).toBeNull();
    expect(createCandidate("  ", ["a.js"])).toBeNull();
  });

  it("explorerTreeText: the whole tree as indented text, folders with a slash; a query filters it", () => {
    expect(explorerTreeText(files)).toBe(["src/", "  lib/", "    deep.js", "  a.js", "  b.js", "test/", "  a.test.js", "package.json", "README.md"].join("\n"));
    expect(explorerTreeText(files, "deep")).toBe(["src/", "  lib/", "    deep.js"].join("\n"));
    expect(explorerTreeText([], "")).toBe("");
  });
});
