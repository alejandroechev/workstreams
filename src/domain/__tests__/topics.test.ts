import { describe, expect, it } from "vitest";
import {
  compareNames,
  decideUnarchive,
  isPlaceholderTopic,
  matchesFilter,
  tagColor,
  topicRows,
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
    topicRows({ topics: [], workstreams: [], ...input }).map((r) => [r.topic.id, r.workstreams.map((w) => w.name).join()]);

  it("lists topics by name, each once, with its workstreams by name", () => {
    const topics = [topic("madrid", { tag_ids: ["a", "b"] }), topic("Kaksin")];
    const workstreams = [member("Flights", "madrid"), member("airbnb", "madrid"), member("Kaksin", "Kaksin")];
    expect(list({ topics, workstreams })).toEqual([["Kaksin", "Kaksin"], ["madrid", "airbnb,Flights"]]);
    expect(list({ topics, workstreams, tagId: "b" })).toEqual([["madrid", "airbnb,Flights"]]);
  });

  it("never shows an archived topic or an archived workstream; keeps an active topic with no workstreams left", () => {
    const topics = [
      topic("one-off", { status: "archived" }),
      topic("known", { status: "archived", log_count: 2 }),
      topic("mixed"),
      topic("kept", { log_count: 1 }),
    ];
    const workstreams = [
      member("a", "one-off", "archived"),
      member("b", "known", "archived"),
      member("live", "mixed"),
      member("done", "mixed", "archived"),
    ];
    expect(list({ topics, workstreams })).toEqual([["kept", ""], ["mixed", "live"]]);
    expect(list({ topics, workstreams, search: "known" })).toEqual([]);
    expect(list({ topics, workstreams, search: "done" })).toEqual([]);
  });

  it("Loaded shows only workstreams whose tiles are open", () => {
    const topics = [topic("t"), topic("u"), topic("kept", { log_count: 1 })];
    const workstreams = [member("open", "t"), member("idle", "t"), member("other", "u")];
    const loadedWsIds = new Set([workstreams[0].id]);
    expect(list({ topics, workstreams, view: "loaded", loadedWsIds })).toEqual([["t", "open"]]);
    expect(list({ topics, workstreams, view: "all", loadedWsIds })).toEqual([["kept", ""], ["t", "idle,open"], ["u", "other"]]);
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
    const rows = topicRows({ topics: [], workstreams: [member("a", "gone"), member("b", "gone")] });
    expect(rows.map((r) => [r.topic.name, r.workstreams.length, isPlaceholderTopic(r.topic)])).toEqual([["a", 1, true], ["b", 1, true]]);
    expect(isPlaceholderTopic(topic("gone"))).toBe(false);
  });

  it("never hides a failed creation", () => {
    const topics = [topic("t")];
    const workstreams = [member("broken", "t", "create_failed")];
    expect(list({ topics, workstreams, view: "loaded", tagId: "other", search: "zzz" })).toEqual([["t", "broken"]]);
  });
});

describe("matchesFilter", () => {
  const withStatus = (status: Workstream["status"]) => ({ ...ws("a", "Alpha"), status });
  const loaded = new Set(["a"]);

  it("Loaded means tiles are open; All means every unarchived workstream", () => {
    const active = withStatus("active");
    expect(matchesFilter(active, "loaded", { loadedWsIds: loaded })).toBe(true);
    expect(matchesFilter(active, "loaded", { loadedWsIds: new Set() })).toBe(false);
    expect(matchesFilter(active, "all", { loadedWsIds: new Set() })).toBe(true);
  });

  it("Automatic means its pipeline runs on its own, loaded or not", () => {
    const active = withStatus("active");
    expect(matchesFilter(active, "automatic", { automaticWsIds: new Set(["a"]) })).toBe(true);
    expect(matchesFilter(active, "automatic", { loadedWsIds: loaded })).toBe(false);
  });

  it("never shows an archived workstream, but shows one whose worktree is still being removed", () => {
    expect(matchesFilter(withStatus("archived"), "all", { loadedWsIds: loaded })).toBe(false);
    expect(matchesFilter(withStatus("archived"), "loaded", { loadedWsIds: loaded })).toBe(false);
    expect(matchesFilter(withStatus("archiving"), "loaded", { loadedWsIds: new Set() })).toBe(true);
  });

  /**
   * The regression this guards: `create_failed` is the state that most needs
   * action and has no other signal. A filter that hid it would make a broken
   * workstream silently disappear.
   */
  it("never hides creating or create_failed", () => {
    for (const status of ["creating", "create_failed"] as const) {
      for (const view of ["all", "loaded", "automatic"] as const) expect(matchesFilter(withStatus(status), view, { loadedWsIds: new Set() }), `${status}`).toBe(true);
    }
  });

  it("treats a missing loaded set as nothing loaded", () => {
    expect(matchesFilter(ws("a", "Alpha"), "loaded", { loadedWsIds: undefined })).toBe(false);
    expect(matchesFilter(ws("a", "Alpha"), "all", { loadedWsIds: undefined })).toBe(true);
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
