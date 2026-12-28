import { describe, it, expect } from "vitest";
import {
  branchScopeIncludes,
  isBranchScope,
  compareTimes,
  countUnreadInbox,
  groupPipelineItems,
  pipelineRepoLabel,
  remoteKey,
  repoKey,
  type AdoRepoRef,
  resultLabel,
  type PipelineItem,
} from "../pipeline-inbox";
import type { PrInboxItem } from "../pr-inbox";

const item = (over: Partial<PipelineItem>): PipelineItem => ({
  id: "e", pipeline_id: "p", pipeline_name: "Nightly", project: "SCC", run_id: 1, run_number: "1",
  result: "failed", branch: "main", trigger: "Scheduled", finished_at: "2026-10-26T08:00:00Z",
  url: "https://dev.azure.com/o/SCC/_build/results?buildId=1", is_read: false, discovered_at: "2026-10-26T08:01:00Z",
  ...over,
});

describe("pipeline results", () => {
  it("names results the way the inbox shows them", () => {
    expect(["failed", "succeeded", "partiallySucceeded", "canceled", "weird"].map(resultLabel))
      .toEqual(["Failed", "Succeeded", "Partially succeeded", "Canceled", "weird"]);
  });
});

describe("pipeline branch scope", () => {
  it("notifies only the default branch by default, falling back to main and master", () => {
    expect(branchScopeIncludes("default", "develop", "develop")).toBe(true);
    expect(branchScopeIncludes("default", "main", "develop")).toBe(false);
    expect(branchScopeIncludes("default", "users/ana/experiment", null)).toBe(false);
    expect(branchScopeIncludes("default", "main", null)).toBe(true);
    expect(branchScopeIncludes("default", "master", null)).toBe(true);
    expect(branchScopeIncludes("all", "users/ana/experiment", "main")).toBe(true);
    expect(isBranchScope("all")).toBe(true);
    expect(isBranchScope("feature")).toBe(false);
  });
});

describe("grouping pipeline notifications", () => {
  it("groups by pipeline, newest run first, newest pipeline first", () => {
    const groups = groupPipelineItems([
      item({ id: "a1", pipeline_id: "a", pipeline_name: "Weekly", run_id: 1, finished_at: "2026-10-19T08:00:00Z", is_read: true }),
      item({ id: "b1", pipeline_id: "b", pipeline_name: "Watchdog", run_id: 5, finished_at: "2026-10-26T07:00:00Z" }),
      item({ id: "a2", pipeline_id: "a", pipeline_name: "Weekly", run_id: 2, finished_at: "2026-10-26T08:00:00Z", is_read: true }),
      item({ id: "b2", pipeline_id: "b", pipeline_name: "Watchdog", run_id: 6, finished_at: "2026-10-26T19:00:00Z" }),
    ]);
    expect(groups.map((g) => [g.pipeline_id, g.unread, g.items.map((i) => i.id)])).toEqual([
      ["b", true, ["b2", "b1"]],
      ["a", false, ["a2", "a1"]],
    ]);
    expect(groups[0]).toMatchObject({ pipeline_name: "Watchdog", project: "SCC" });
  });
});

describe("ordering by time, not text", () => {
  it("puts a run with fractional seconds after one at the whole second before it", () => {
    const [group] = groupPipelineItems([
      item({ id: "whole", run_id: 1, finished_at: "2026-10-26T08:00:00Z" }),
      item({ id: "frac", run_id: 2, finished_at: "2026-10-26T08:00:00.1Z" }),
      item({ id: "seven", run_id: 3, finished_at: "2026-10-26T07:59:59.9999999Z" }),
    ]);
    expect(group.items.map((i) => i.id)).toEqual(["frac", "whole", "seven"]);
    expect(group.latest).toBe("2026-10-26T08:00:00.1Z");
    expect(compareTimes("2026-10-26T08:00:00Z", "2026-10-26T08:00:00.000Z")).toBe(0);
    expect(compareTimes("2026-10-26T08:00:00.5Z", "2026-10-26T08:00:00.4999999Z")).toBeGreaterThan(0);
  });
});

describe("the Inbox badge", () => {
  it("counts unread PRs (not events) plus unread pipeline runs", () => {
    const pr = (id: string, pr_id: number, is_read: boolean) => ({ id, project_id: "r", pr_id, is_read }) as PrInboxItem;
    expect(countUnreadInbox({
      items: [pr("1", 7, false), pr("2", 7, false), pr("3", 8, true)],
      pipeline_items: [item({ id: "x" }), item({ id: "y" }), item({ id: "z", is_read: true })],
    })).toBe(3);
    expect(countUnreadInbox({ items: [] })).toBe(0);
    expect(countUnreadInbox({ items: [], pipeline_digests: [{ is_read: false }, { is_read: false }, { is_read: true }] })).toBe(2);
  });
});

describe("pipeline repos", () => {
  const ado: AdoRepoRef = { id: "g", kind: "azure", organization: "skype", project: "SCC", name: "Media_Components" };
  const repos = [
    { id: "r1", name: "media_components", git_remote: "git@ssh.dev.azure.com:v3/skype/SCC/media_components" },
    { id: "r2", name: "mc 2nd", git_remote: "https://skype.visualstudio.com/SCC/_git/media_components" },
    { id: "r3", name: "media_components", git_remote: null },
    { id: "acs", name: "acs_media_sdk", git_remote: "https://dev.azure.com/skype/SCC/_git/acs_media_sdk" },
  ];

  it("normalizes Azure Repos and GitHub remotes, never folders", () => {
    expect(remoteKey("https://skype@dev.azure.com/skype/scc/_git/media_components")).toBe(repoKey(ado));
    expect(remoteKey("git@github.com:Org/Tool.git")).toBe(repoKey({ id: "x", kind: "github", organization: "", project: "", name: "org/tool" }));
    expect(remoteKey("/Users/me/media_components")).toBeNull();
  });

  it("labels a pipeline with every matching repo, else with ADO's repo", () => {
    expect(pipelineRepoLabel(ado, repos)).toBe("media_components +1");
    expect(pipelineRepoLabel({ ...ado, name: "engaine" }, repos)).toBe("SCC/engaine");
    expect(pipelineRepoLabel(null, repos)).toBeNull();
    const archived = [...repos.slice(1), { id: "old", name: "old checkout", git_remote: repos[0].git_remote, archived: true }];
    expect(pipelineRepoLabel(ado, archived)).toBe("mc 2nd");
  });
});
