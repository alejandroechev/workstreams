import { describe, it, expect, afterEach } from "vitest";
import {
  activityFor,
  commitsForTodo,
  findingsForTodo,
  graphPollMs,
  inProgressWindows,
  mentionsTodo,
  recordTodoStatuses,
  type TodoTransition,
} from "../todo-history";
import type { FeatureRunLogEntry } from "../feature-run-engine";

const t = (todoId: string, status: string, at: number): TodoTransition => ({ todoId, status, at });

describe("recordTodoStatuses", () => {
  it("records a todo seen for the first time or with a new status", () => {
    const history = [t("a", "pending", 1), t("b", "pending", 1), t("a", "in_progress", 2)];
    expect(recordTodoStatuses(history, [{ id: "a", status: "in_progress" }, { id: "b", status: "done" }, { id: "c", status: "pending" }], 5))
      .toEqual([t("b", "done", 5), t("c", "pending", 5)]);
    expect(recordTodoStatuses(history, [{ id: "a", status: "in_progress" }], 5)).toEqual([]);
  });
});

describe("inProgressWindows", () => {
  it("spans each in-progress stretch, open-ended until now", () => {
    const history = [t("a", "pending", 1), t("a", "in_progress", 10), t("b", "in_progress", 12), t("a", "done", 20), t("a", "in_progress", 30)];
    expect(inProgressWindows(history, "a", 99)).toEqual([{ start: 10, end: 20 }, { start: 30, end: 99 }]);
    expect(inProgressWindows(history, "c", 99)).toEqual([]);
  });
});

describe("activityFor", () => {
  const entry = (seq: number, at: number, kind: FeatureRunLogEntry["kind"] = "message"): FeatureRunLogEntry =>
    ({ seq, stage: "implement", kind, text: `m${seq}`, tools: [], at });
  it("keeps the agent's messages inside the todo's in-progress windows, ends included", () => {
    const history = [t("a", "in_progress", 10), t("a", "done", 20)];
    const log = [entry(1, 5), entry(2, 10), entry(3, 15), entry(4, 15, "gate"), entry(5, 20), entry(6, 21)];
    expect(activityFor(log, history, "a", 99).map((e) => e.seq)).toEqual([2, 3, 5]);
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

describe("commitsForTodo / findingsForTodo", () => {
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

  it("keeps findings for the todo, by todo_id or by naming it", () => {
    const f = (id: string, todo_id: string | null, body: string) => ({ id, plan_id: "p", severity: null, file: null, line: null, body, status: "open", todo_id });
    const findings = [f("1", "queue-payload", "x"), f("2", null, "queue-payload drops a field"), f("3", "other", "y")];
    expect(findingsForTodo(findings, "queue-payload").map((x) => x.id)).toEqual(["1", "2"]);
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
