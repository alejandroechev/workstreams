import { describe, it, expect, afterEach } from "vitest";
import {
  commitsForTodo,
  graphPollMs,
  mentionsTodo,
  recordTodoStatuses,
  type TodoTransition,
} from "../todo-history";

const t = (todoId: string, status: string, at: number): TodoTransition => ({ todoId, status, at });

describe("recordTodoStatuses", () => {
  it("records a todo seen for the first time or with a new status", () => {
    const history = [t("a", "pending", 1), t("b", "pending", 1), t("a", "in_progress", 2)];
    expect(recordTodoStatuses(history, [{ id: "a", status: "in_progress" }, { id: "b", status: "done" }, { id: "c", status: "pending" }], 5))
      .toEqual([t("b", "done", 5), t("c", "pending", 5)]);
    expect(recordTodoStatuses(history, [{ id: "a", status: "in_progress" }], 5)).toEqual([]);
  });
});

describe("mentionsTodo", () => {
  it("matches the id as a whole word only", () => {
    expect(mentionsTodo("feat: queue-payload done", "queue-payload")).toBe(true);
    expect(mentionsTodo("Todo: queue-payload", "queue-payload")).toBe(true);
    expect(mentionsTodo("queue-payload-v2", "queue-payload")).toBe(false);
    expect(mentionsTodo("my-queue-payload", "queue-payload")).toBe(false);
    expect(mentionsTodo("a.b (x)", "a.b")).toBe(true);
  });
});

describe("commitsForTodo", () => {
  it("keeps commits whose message names the todo", () => {
    const commits = [
      { hash: "1", short_hash: "1", message: "feat: x\n\nTodo: queue-payload", author: "", date: "" },
      { hash: "2", short_hash: "2", message: "chore: unrelated", author: "", date: "" },
    ];
    expect(commitsForTodo(commits, "queue-payload").map((c) => c.hash)).toEqual(["1"]);
  });

  it("reads the whole message when the commit has one (f16)", () => {
    const commits = [
      { hash: "1", short_hash: "1", message: "feat: x", body: "feat: x\n\nTodo: queue-payload", author: "", date: "" },
      { hash: "2", short_hash: "2", message: "feat: y", body: "feat: y\n\nTodo: queue-payload-extra", author: "", date: "" },
    ];
    expect(commitsForTodo(commits, "queue-payload").map((c) => c.hash)).toEqual(["1"]);
  });

});

describe("graphPollMs", () => {
  afterEach(() => { delete (window as { __WS_PLAN_GRAPH_POLL_MS__?: number }).__WS_PLAN_GRAPH_POLL_MS__; });
  it("polls every minute unless a test overrides it", () => {
    expect(graphPollMs()).toBe(60_000);
    (window as { __WS_PLAN_GRAPH_POLL_MS__?: number }).__WS_PLAN_GRAPH_POLL_MS__ = 500;
    expect(graphPollMs()).toBe(500);
  });
});
