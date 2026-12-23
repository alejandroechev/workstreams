import { describe, expect, it } from "vitest";
import { headlessArgv, needsInputQuestion } from "../headless-turn";

describe("a headless turn (mirror of periodic_runner.rs)", () => {
  it("creates the session on the first run and resumes it after", () => {
    expect(headlessArgv("my-copilot --yolo --model x", "P", "S", true)).toEqual({
      program: "my-copilot",
      args: ["--yolo", "--model", "x", "-p", "P", "--session-id=S", "--no-ask-user", "--output-format", "json"],
    });
    expect(headlessArgv("my-copilot", "P", "S", false).args).toContain("--resume=S");
    expect(headlessArgv("  ", "P", "S", false).program).toBe("agency");
  });

  it("reads the needs-input question from an explicit prefix only", () => {
    expect(needsInputQuestion("  \nNEEDS INPUT: Skip it or report it?")).toBe("Skip it or report it?");
    expect(needsInputQuestion("**NEEDS INPUT:** Which?")).toBe("Which?");
    expect(needsInputQuestion("All green. NEEDS INPUT: no")).toBeNull();
    expect(needsInputQuestion("needs input: x")).toBeNull();
  });
});
