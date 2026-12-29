import { describe, expect, it } from "vitest";
import { ChangeSet } from "../changes";
import { placementFor, placementNote, withPlace } from "../comments";

const text = Array.from({ length: 20 }, (_, i) => `${i + 1}\n`).join("");
const set = new ChangeSet([{ path: "a", oldPath: null, status: "modified", before: text, after: text.replace("\n10\n", "\nten\n"), binary: false, tooBig: false, generated: false }]);
const at = (startLine: number, endLine = startLine, side: "new" | "old" = "new") => ({ side, startLine, endLine });

describe("where a comment goes", () => {
  it("is always its lines on Azure DevOps", () => {
    expect(placementFor("ado", set, "a", at(1))).toBe("line");
    expect(placementFor("ado", set, "elsewhere", at(1))).toBe("line");
  });

  it("is its lines on GitHub only when the diff shows every one", () => {
    expect(placementFor("github", set, "a", at(7, 13))).toBe("line");
    expect(placementFor("github", set, "a", at(6, 10))).toBe("file");
    expect(placementFor("github", set, "b", at(10))).toBe("pr");
  });

  it("is named in the text when it isn't the line", () => {
    expect(withPlace("Why?", "a", at(3), "line")).toBe("Why?");
    expect(withPlace("Why?", "a", at(3, 4, "old"), "file")).toBe("Old lines 3–4: Why?");
    expect(withPlace("Why?", "a", at(3), "pr")).toBe("`a`, line 3: Why?");
    expect([placementNote({ placement: "line" }), placementNote({ placement: "file" }), placementNote({ placement: "pr" })]).toEqual([null, expect.stringContaining("on the file"), expect.stringContaining("on the PR")]);
  });
});
