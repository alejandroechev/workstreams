import { describe, expect, it } from "vitest";
import { PathError, normalizeRel, relativeTo, resolveInWorkspace } from "../paths";

describe("resolveInWorkspace", () => {
  const root = "/work/space";
  it("resolves relative paths inside the workspace", () => {
    expect(resolveInWorkspace(root, "src/a.js")).toBe("/work/space/src/a.js");
    expect(resolveInWorkspace(root, "./b.js")).toBe("/work/space/b.js");
    expect(resolveInWorkspace(root, "src/../c.js")).toBe("/work/space/c.js");
  });
  it.each(["../x.js", "../../etc/passwd", "/etc/passwd", "src/../../x", ".", "", "a\0b"])("rejects %j", (p) => {
    expect(() => resolveInWorkspace(root, p)).toThrow(PathError);
  });
  it("rejects sibling folders sharing the prefix", () => {
    expect(() => resolveInWorkspace(root, "../space-evil/x")).toThrow(PathError);
  });
});

describe("normalizeRel / relativeTo", () => {
  it("normalises separators, dots and parent steps", () => {
    expect(normalizeRel("./src\\a.js")).toBe("src/a.js");
    expect(normalizeRel("src/x/../a.js")).toBe("src/a.js");
    expect(normalizeRel("../a.js")).toBe("../a.js");
  });
  it("gives the workspace-relative path, or null outside it", () => {
    expect(relativeTo("/work/space/", "/work/space/src/a.js")).toBe("src/a.js");
    expect(relativeTo("/work/space", "/work/other/a.js")).toBeNull();
  });
  it("rejects Windows drive paths", () => {
    expect(() => resolveInWorkspace("/w", "C:\\x.js")).toThrow(PathError);
  });
});
