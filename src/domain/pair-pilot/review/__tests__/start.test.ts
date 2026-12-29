import { describe, expect, it } from "vitest";
import { isPrLink, notImported } from "../start";

describe("starting a review", () => {
  it("knows a PR's link from any other", () => {
    for (const ok of ["https://dev.azure.com/o/My%20P/_git/r/pullrequest/12?_a=files", "https://o.visualstudio.com/P/_git/r/pullRequest/9", " https://github.com/me/app/pull/4/files "]) expect(isPrLink(ok), ok).toBe(true);
    for (const bad of ["", "12", "https://github.com/me/app/issues/4", "https://github.com/me/app/pull/", "http://github.com/me/app/pull/4", "https://evil.com/me/app/pull/4"]) expect(isPrLink(bad), bad).toBe(false);
  });
  it("reads which repository to import", () => {
    expect(notImported("NOT_IMPORTED: media")).toBe("media");
    expect(notImported("The PR couldn't be fetched.")).toBeNull();
  });
});
