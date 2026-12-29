import { describe, expect, it } from "vitest";
import { ChangeSet } from "../changes";
import { sortFindings, tourPrompt } from "../prompts";

const target = { provider: "ado" as const, prId: 7, url: "u", title: "Big", author: "Ana", base: "b".repeat(40), head: "h".repeat(40) };

describe("a review's prompts", () => {
  it("a PR with very many files names some and says how to read the rest", () => {
    const files = Array.from({ length: 100 }, (_, i) => ({ path: `f${i}.ts`, oldPath: null, status: "added" as const, before: null, after: "x\n", binary: false, tooBig: false, generated: i === 0 }));
    const text = tourPrompt(target, new ChangeSet(files));
    expect(text).toContain("It changes 100 files, 100 lines, in 100 changes");
    expect(text).toContain("- f0.ts (added, 1 lines, generated)");
    expect(text).toContain("… and 20 more; list_changes has them all");
    expect(text).not.toContain("f80.ts");
  });

  it("findings go most serious first, otherwise as reported", () => {
    const f = (id: string, severity: "critical" | "high" | "medium" | "low") => ({ id, severity });
    expect(sortFindings([f("a", "low"), f("b", "high"), f("c", "critical"), f("d", "high")]).map((x) => x.id)).toEqual(["c", "b", "d", "a"]);
  });
});
