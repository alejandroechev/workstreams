/**
 * A todo's story for the Plan graph's drill-down (ADR 050): the status
 * history a pipeline run records and the commits naming it.
 */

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
 * seen, or that is seen for the first time.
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

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether the text names the todo id as a whole word (ids use `-`). */
export function mentionsTodo(text: string, todoId: string): boolean {
  return new RegExp(`(^|[^\\w-])${escape(todoId)}($|[^\\w-])`).test(text);
}

export function commitsForTodo<C extends GitCommit>(commits: C[], todoId: string): C[] {
  return commits.filter((commit) => mentionsTodo(commit.body ?? commit.message, todoId));
}

/** The graph's fallback poll: a minute; E2E tests may shorten it. */
export function graphPollMs(): number {
  const override = typeof window === "undefined" ? undefined : (window as { __WS_PLAN_GRAPH_POLL_MS__?: number }).__WS_PLAN_GRAPH_POLL_MS__;
  return typeof override === "number" && override > 0 ? override : 60_000;
}
