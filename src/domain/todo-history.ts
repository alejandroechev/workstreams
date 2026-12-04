/**
 * A todo's story for the Plan graph's drill-down (ADR 050): the status
 * history a run records, the agent's activity while the todo was in
 * progress, the commits naming it and the review findings about it.
 */
import type { SessionReviewFinding } from "../backend/types";
import type { FeatureRunLogEntry } from "./feature-run-engine";

/** A todo seen with a status at a time (ms). */
export interface TodoTransition {
  todoId: string;
  status: string;
  at: number;
}

export interface GitCommit {
  hash: string;
  short_hash: string;
  message: string;
  author: string;
  date: string;
  /** The whole message, when read (a todo id may sit in the body). */
  body?: string;
}

/**
 * The transitions to record: each todo whose status differs from the last one
 * seen, or that is seen for the first time. Mirrors
 * `record_todo_statuses` in `src-tauri/src/feature_runs.rs`.
 */
export function recordTodoStatuses(
  history: TodoTransition[],
  todos: Array<{ id: string; status: string }>,
  at: number,
): TodoTransition[] {
  const last = new Map<string, string>();
  for (const entry of history) last.set(entry.todoId, entry.status);
  return todos
    .filter((todo) => last.get(todo.id) !== todo.status)
    .map((todo) => ({ todoId: todo.id, status: todo.status, at }));
}

/** Each stretch the todo spent in progress; the last one runs until `now`. */
export function inProgressWindows(history: TodoTransition[], todoId: string, now: number): Array<{ start: number; end: number }> {
  const windows: Array<{ start: number; end: number }> = [];
  let start: number | null = null;
  for (const entry of history) {
    if (entry.todoId !== todoId) continue;
    if (entry.status === "in_progress") {
      start ??= entry.at;
    } else if (start !== null) {
      windows.push({ start, end: entry.at });
      start = null;
    }
  }
  if (start !== null) windows.push({ start, end: now });
  return windows;
}

/** The agent's messages (with their tool calls) while the todo was in progress. */
export function activityFor(log: FeatureRunLogEntry[], history: TodoTransition[], todoId: string, now: number): FeatureRunLogEntry[] {
  const windows = inProgressWindows(history, todoId, now);
  return log.filter((entry) => entry.kind === "message" && windows.some((w) => entry.at >= w.start && entry.at <= w.end));
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether the text names the todo id as a whole word (ids use `-`). */
export function mentionsTodo(text: string, todoId: string): boolean {
  return new RegExp(`(^|[^\\w-])${escape(todoId)}($|[^\\w-])`).test(text);
}

export function commitsForTodo<C extends GitCommit>(commits: C[], todoId: string): C[] {
  return commits.filter((commit) => mentionsTodo(commit.body ?? commit.message, todoId));
}

export function findingsForTodo(findings: SessionReviewFinding[], todoId: string): SessionReviewFinding[] {
  return findings.filter((f) => f.todo_id === todoId || mentionsTodo(f.body, todoId));
}

/** The graph's fallback poll: a minute; E2E tests may shorten it. */
export function graphPollMs(): number {
  const override = typeof window === "undefined" ? undefined : (window as { __WS_PLAN_GRAPH_POLL_MS__?: number }).__WS_PLAN_GRAPH_POLL_MS__;
  return typeof override === "number" && override > 0 ? override : 60_000;
}
