import { describe, expect, it } from "vitest";
import {
  compareNames,
  decideUnarchive,
  isSingle,
  LIST_FILTERS,
  matchesFilter,
  tagColor,
  topicRows,
  type ListFilter,
  type Topic,
  type TopicListInput,
} from "../topics";
import type { Workstream, WorkstreamStatus } from "../types";

function ws(id: string, name = id): Workstream {
  return {
    id, name, description: null, directory: null, git_repo: null, git_branch: null, status: "active", project_id: null,
    workstream_type: "standalone", worktree_branch: null, topic_id: "t", created_at: "1", updated_at: "1",
  };
}

describe("compareNames", () => {
  it("ignores case, so lowercase names are not filed in a second alphabet", () => {
    // Case-sensitive ordering would put every lowercase repo name after every
    // capitalised one, which is not how anyone reads a list.
    const names = ["Zebra", "media_components", "Alpha"].sort(compareNames);
    expect(names).toEqual(["Alpha", "media_components", "Zebra"]);
  });

  it("sorts embedded numbers numerically", () => {
    const names = ["PR 10", "PR 9", "PR 100"].sort(compareNames);
    expect(names).toEqual(["PR 9", "PR 10", "PR 100"]);
  });

  it("handles accented names without crashing or mis-filing them", () => {
    const names = ["Zoe", "Émile", "Alice"].sort(compareNames);
    expect(names[0]).toBe("Alice");
    expect(names).toContain("Émile");
  });
});

describe("topicRows", () => {
  const topic = (id: string, over: Partial<Topic> = {}): Topic => ({
    id, name: id, status: "active", default_project_id: null, tag_ids: [], project_ids: [], links: [], log_count: 0, ...over,
  });
  const member = (name: string, topicId: string, status: WorkstreamStatus = "active"): Workstream =>
    ({ ...ws(name), name, status, topic_id: topicId });
  const list = (input: Partial<TopicListInput>) =>
    topicRows({ topics: [], workstreams: [], filter: "not_archived", ...input }).map((r) => [r.topic.id, r.workstreams.map((w) => w.name).join()]);

  it("lists topics by name, each once, with its workstreams by name", () => {
    const topics = [topic("madrid", { tag_ids: ["a", "b"] }), topic("Kaksin")];
    const workstreams = [member("Flights", "madrid"), member("airbnb", "madrid"), member("Kaksin", "Kaksin")];
    expect(list({ topics, workstreams })).toEqual([["Kaksin", "Kaksin"], ["madrid", "airbnb,Flights"]]);
    expect(list({ topics, workstreams, tagId: "b" })).toEqual([["madrid", "airbnb,Flights"]]);
    expect(topicRows({ topics, workstreams, filter: "all" }).map(isSingle)).toEqual([true, false]);
  });

  it("hides archived one-offs until All, and keeps a topic that has a log", () => {
    const topics = [topic("one-off", { status: "archived" }), topic("known", { log_count: 2 })];
    const workstreams = [member("a", "one-off", "archived"), member("b", "known", "archived")];
    expect(list({ topics, workstreams })).toEqual([["known", ""]]);
    expect(list({ topics, workstreams, filter: "loaded" })).toEqual([]);
    expect(list({ topics, workstreams, filter: "all" })).toEqual([["known", "b"], ["one-off", "a"]]);
  });

  it("finds by workstream, topic or repo name, within the tag and filter", () => {
    const topics = [topic("Madrid", { tag_ids: ["a"] }), topic("Kaksin"), topic("Empty")];
    const workstreams = [member("Flights", "Madrid"), member("Airbnb", "Madrid"), { ...member("x", "Kaksin"), project_id: "p" }];
    expect(list({ topics, workstreams, search: "fli" })).toEqual([["Madrid", "Flights"]]);
    expect(list({ topics, workstreams, search: "madrid" })).toEqual([["Madrid", "Airbnb,Flights"]]);
    expect(list({ topics, workstreams, search: "repo", repoName: (id) => (id ? "My repo" : undefined) })).toEqual([["Kaksin", "x"]]);
    expect(list({ topics, workstreams, search: "kaksin", tagId: "a" })).toEqual([]);
    expect(list({ topics, workstreams, search: "empty" })).toEqual([["Empty", ""]]);
  });

  it("shows a workstream whose topic isn't loaded, on its own", () => {
    const rows = topicRows({ topics: [], workstreams: [member("a", "gone"), member("b", "gone")], filter: "not_archived" });
    expect(rows.map((r) => [r.topic.name, isSingle(r)])).toEqual([["a", true], ["b", true]]);
  });

  it("never hides a failed creation", () => {
    const topics = [topic("t")];
    const workstreams = [member("broken", "t", "create_failed")];
    expect(list({ topics, workstreams, filter: "loaded", tagId: "other", search: "zzz" })).toEqual([["t", "broken"]]);
  });
});

describe("matchesFilter", () => {
  const withStatus = (status: Workstream["status"]) => ({ ...ws("a", "Alpha"), status });
  const loaded = new Set(["a"]);

  it("loaded means tiles are open, which is narrower than not archived", () => {
    const active = withStatus("active");
    expect(matchesFilter(active, "loaded", loaded)).toBe(true);
    expect(matchesFilter(active, "loaded", new Set())).toBe(false);
    // Same workstream, same status — only the runtime fact differs.
    expect(matchesFilter(active, "not_archived", new Set())).toBe(true);
  });

  it("hides archived until All", () => {
    for (const status of ["archived", "archiving"] as const) {
      const row = withStatus(status);
      expect(matchesFilter(row, "loaded", loaded)).toBe(false);
      expect(matchesFilter(row, "not_archived", loaded)).toBe(false);
      expect(matchesFilter(row, "all", loaded)).toBe(true);
    }
  });

  /**
   * The regression this guards: `create_failed` is the state that most needs
   * action and has no other signal. A filter that hid it would make a broken
   * workstream silently disappear.
   */
  it("never hides creating or create_failed, under any filter", () => {
    for (const status of ["creating", "create_failed"] as const) {
      for (const filter of LIST_FILTERS) {
        expect(
          matchesFilter(withStatus(status), filter, new Set()),
          `${status} under ${filter}`,
        ).toBe(true);
      }
    }
  });

  it("covers every status without throwing", () => {
    const statuses: Workstream["status"][] = [
      "active",
      "working",
      "blocked",
      "in_review",
      "archived",
      "creating",
      "create_failed",
      "archiving",
    ];
    for (const status of statuses) {
      for (const filter of LIST_FILTERS) {
        expect(typeof matchesFilter(withStatus(status), filter, loaded)).toBe("boolean");
      }
    }
  });

  it("treats a missing loaded set as nothing loaded", () => {
    expect(matchesFilter(ws("a", "Alpha"), "loaded", undefined)).toBe(false);
    expect(matchesFilter(ws("a", "Alpha"), "not_archived", undefined)).toBe(true);
  });

  it("exposes exactly three stops", () => {
    const stops: ListFilter[] = [...LIST_FILTERS];
    expect(stops).toEqual(["loaded", "not_archived", "all"]);
  });
});

describe("decideUnarchive", () => {
  it("opens a workstream that is not archived", () => {
    expect(decideUnarchive({ status: "active", directory: "/w" }, true)).toEqual({
      action: "open",
    });
  });

  it("asks before unarchiving, so a misclick does not mutate state", () => {
    expect(decideUnarchive({ status: "archived", directory: "/w" }, true)).toEqual({
      action: "confirm",
    });
  });

  /**
   * The failure this exists to prevent: archiving offers to delete the
   * worktree, so unarchiving can open a workstream pointing at nothing — the
   * same empty-workspace bug already fixed in ws.create.
   */
  it("offers to recreate when the worktree is gone", () => {
    expect(decideUnarchive({ status: "archived", directory: "/gone" }, false)).toEqual({
      action: "recreate",
      directory: "/gone",
    });
  });

  it("refuses while the archive cleanup is still running", () => {
    const outcome = decideUnarchive({ status: "archiving", directory: "/w" }, true);
    expect(outcome.action).toBe("blocked");
  });

  it("refuses an archived workstream that never had a directory", () => {
    const outcome = decideUnarchive({ status: "archived", directory: null }, true);
    expect(outcome.action).toBe("blocked");
  });
});

it("gives each tag a steady colour, spread over the palette", () => {
  expect(tagColor("tag-1")).toBe(tagColor("tag-1"));
  expect(new Set(["a", "b", "c", "d", "e", "f"].map(tagColor)).size).toBe(6);
});
