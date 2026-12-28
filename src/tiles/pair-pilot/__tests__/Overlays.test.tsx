import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CountdownRing, EditCard, STEER_HINT_MS, ThinkingCard, planText } from "../Overlays";
import type { Chapter, EditStage } from "../../../domain/pair-pilot/timeline";

afterEach(cleanup);

const stage = (over: Partial<Chapter> = {}, phase: EditStage["phase"] = "card"): EditStage => ({
  chapter: { index: 3, t: 1000, end: null, file: "src/fizzbuzz.js", title: "Handle multiples of 15 first", mode: "replace", startLine: 4, endLine: 5, switched: false, previous: "src/fizzbuzz.js", explanation: "Checking fifteen first.", before: "", after: "", added: 0, removed: 0, plan: { added: 3, removed: 2, modified: 1 }, ...over },
  phase,
  since: 1000,
  ms: 1200,
});

describe("EditCard (ADR 054)", () => {
  it("names the edit, its file and lines, its title and what it will do, with the countdown ring", () => {
    render(<EditCard stage={stage()} position={1300} total={7} />);
    expect(screen.getByTestId("pp-edit-card-head").textContent).toBe("Edit 3 of 7 · fizzbuzz.js · lines 4–5");
    expect(screen.getByTestId("pp-edit-card-title").textContent).toBe("Handle multiples of 15 first");
    expect(screen.getByTestId("pp-edit-card").textContent).toContain("replace 2 lines · +2 −1 ~1");
    expect(screen.getByTestId("pp-ring").getAttribute("data-progress")).toBe("0.25");
    expect(screen.queryByTestId("pp-file-switch")).toBeNull();
  });

  it("a move to another file is first an interstitial: the old path struck, the new one, the explanation", () => {
    render(<EditCard stage={stage({ switched: true, previous: "src/fizzbuzz.js", file: "test/fizzbuzz.test.js", mode: "new" })} position={1000} total={7} />);
    const sw = screen.getByTestId("pp-file-switch");
    expect(sw.getAttribute("data-file")).toBe("test/fizzbuzz.test.js");
    expect(sw.textContent).toContain("src/fizzbuzz.js");
    expect(sw.textContent).toContain("test/fizzbuzz.test.js· new file");
    expect(sw.textContent).toContain("“Checking fifteen first.”");
    cleanup();
    // Narrating, it is the card again.
    render(<EditCard stage={stage({ switched: true, file: "b.js" }, "narrate")} position={1000} total={7} />);
    expect(screen.getByTestId("pp-edit-card").getAttribute("data-phase")).toBe("narrate");
  });

  it("words new files, single lines and plans without changes", () => {
    expect(planText(stage({ mode: "new", plan: { added: 4, removed: 0, modified: 0 } }))).toBe("new file · +4");
    expect(planText(stage({ mode: "append", startLine: 9, endLine: 9, plan: undefined }))).toBe("append 1 line");
    expect(planText(stage({ mode: "delete", startLine: 1, endLine: 3, plan: { added: 0, removed: 3, modified: 0 } }))).toBe("deletes the file · −3");
    render(<EditCard stage={stage({ startLine: 2, endLine: 2 })} position={1000} total={1} />);
    expect(screen.getByTestId("pp-edit-card-head").textContent).toContain("line 2");
  });

  it("the ring empties as the beat passes", () => {
    render(<CountdownRing progress={1} phase="narrate" />);
    expect(screen.getByTestId("pp-ring").getAttribute("aria-label")).toBe("Narrating before typing");
  });
});

describe("ThinkingCard (ADR 054)", () => {
  it("shows the timer, the last action and the reasoning line, and a hint to steer after 20 s", () => {
    const { rerender } = render(<ThinkingCard thinking={{ elapsedMs: 7_000, lastAction: "node --test → exit 0", reasoning: "Deciding how to cover the edge cases" }} />);
    expect(screen.getByTestId("pp-thinking-time").textContent).toBe("0:07");
    expect(screen.getByTestId("pp-thinking-after").textContent).toBe("after: node --test → exit 0");
    expect(screen.getByTestId("pp-thinking-reasoning").textContent).toBe("Deciding how to cover the edge cases");
    expect(screen.getByTestId("pp-thinking-shimmer")).toBeTruthy();
    expect(screen.queryByTestId("pp-thinking-hint")).toBeNull();
    rerender(<ThinkingCard thinking={{ elapsedMs: STEER_HINT_MS, lastAction: null, reasoning: null }} />);
    expect(screen.getByTestId("pp-thinking-hint").textContent).toBe("Still working — type to steer");
    expect(screen.queryByTestId("pp-thinking-after")).toBeNull();
    expect(screen.queryByTestId("pp-thinking-reasoning")).toBeNull();
  });
});

describe("ThinkingCard: my message on it (user-requested)", () => {
  it("shows my last message as a quoted You line above its label", () => {
    render(<ThinkingCard thinking={{ elapsedMs: 2_000, lastAction: null, reasoning: "Checking", }} you="why fifteen first?" fontSize={20} />);
    expect(screen.getByTestId("pp-thinking-you").textContent).toBe("You: why fifteen first?");
    // My message and the reasoning use the strip's font size from Settings.
    expect(screen.getByTestId("pp-thinking-you").parentElement!.style.fontSize).toBe("20px");
  });
});

describe("ThinkingCard: the reasoning in full (user-requested)", () => {
  it("shows every line, wrapping, never clamped or cut, with its own scroll when very long", () => {
    const long = "Planning the tests\n" + "Deciding how to cover every edge case of the runner, one by one. ".repeat(12);
    render(<ThinkingCard thinking={{ elapsedMs: 1_000, lastAction: null, reasoning: long }} />);
    const r = screen.getByTestId("pp-thinking-reasoning");
    expect(r.textContent).toBe(long);
    expect(r.style.whiteSpace).toBe("pre-wrap");
    expect(r.style.overflowY).toBe("auto");
    expect(r.style.webkitLineClamp).toBe("");
    expect(r.style.textAlign).toBe("left");
  });
});

describe("ThinkingCard: what the agent waits on (user-reported)", () => {
  it("shows the state's label with its time, and the command beneath it, smaller and dimmer; Thinking… by default", () => {
    const { rerender } = render(<ThinkingCard thinking={{ elapsedMs: 12_000, lastAction: null, reasoning: null, kind: "command", label: "Running a command…", detail: "node --test" }} />);
    expect(screen.getByTestId("pp-thinking-label").textContent).toBe("Running a command… 0:12");
    const detail = screen.getByTestId("pp-thinking-detail");
    expect(detail.textContent).toBe("node --test");
    expect(detail.style.fontFamily).toContain("monospace");
    expect(detail.style.fontSize).toBe("11px");
    expect(screen.getByTestId("pp-thinking").getAttribute("data-kind")).toBe("command");
    rerender(<ThinkingCard thinking={{ elapsedMs: 1_000, lastAction: null, reasoning: null }} />);
    expect(screen.getByTestId("pp-thinking-label").textContent).toBe("Thinking… 0:01");
    expect(screen.queryByTestId("pp-thinking-detail")).toBeNull();
  });
});
