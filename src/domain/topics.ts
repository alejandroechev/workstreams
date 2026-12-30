/**
 * Topics (ADR 063): what the sidebar lists. A topic holds workstreams, tags,
 * repos, links and an append-only log; every workstream is in exactly one.
 */
import type { Workstream } from "./types";
import { isSearching, matchesText, type RepoNameLookup } from "./workstream-search";

export interface Tag {
  id: string;
  name: string;
}

export interface TopicLink {
  id: string;
  title: string;
  url: string;
}

export interface Topic {
  id: string;
  name: string;
  status: "active" | "archived";
  default_project_id: string | null;
  tag_ids: string[];
  project_ids: string[];
  links: TopicLink[];
  log_count: number;
  /** A finished workstream's brief is kept without asking. */
  auto_remember?: boolean;
}

export interface LogEntry {
  number: number;
  /** `null` once erased. */
  text: string | null;
  replaces: number | null;
  /** The newest entry that says it replaces this one. */
  replaced_by: number | null;
  author_workstream_id: string | null;
  author_name: string | null;
  created_at: string;
  erased: boolean;
}

/** An entry's first line, short: a finished workstream's says what it achieved. */
export function headline(text: string): string {
  const line = [...(text.trim().split("\n")[0] ?? "").trim()];
  return line.length > 140 ? `${line.slice(0, 140).join("")}…` : line.join("");
}

/**
 * Compares two display names.
 *
 * Case-insensitive with numeric collation, because the alternative is worse in
 * two specific ways users hit immediately: case-sensitive ordering files every
 * lowercase repo name (`media_components`) in a second alphabet after the
 * capitalised ones, and non-numeric collation sorts `PR 10` before `PR 9`.
 */
export function compareNames(left: string, right: string): number {
  return left.localeCompare(right, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

const ARCHIVED_STATUSES: ReadonlySet<Workstream["status"]> = new Set([
  "archived",
  "archiving",
]);

/**
 * Statuses that stay visible under every filter.
 *
 * A workstream mid-creation, or one whose creation failed, is the case that
 * most needs the operator's attention — and `create_failed` in particular is
 * invisible in every other way. Filtering either away would hide the only
 * signal that something needs doing.
 */
const ALWAYS_VISIBLE: ReadonlySet<Workstream["status"]> = new Set([
  "creating",
  "create_failed",
]);

/** What the sidebar lists: every live workstream, those with open tiles, or those whose pipeline runs on its own. */
export type SidebarView = "all" | "loaded" | "automatic";

/** What a view needs to know about each workstream. */
export interface ViewSets {
  loadedWsIds?: ReadonlySet<string> | null;
  /** Workstreams whose pipeline runs on a schedule or on events, paused ones included. */
  automaticWsIds?: ReadonlySet<string> | null;
}

/**
 * Whether a workstream shows in the sidebar. Archived ones don't (an archived
 * workstream of an active topic is reached from the topic's page), except
 * while its worktree is still being removed: that progress, and a removal that
 * failed, have no other place to show. The view narrows the rest; one that is
 * both loaded and automatic shows in either.
 */
export function matchesFilter(
  workstream: Workstream,
  view: SidebarView,
  { loadedWsIds, automaticWsIds }: ViewSets,
): boolean {
  if (ALWAYS_VISIBLE.has(workstream.status) || workstream.status === "archiving") return true;
  if (ARCHIVED_STATUSES.has(workstream.status)) return false;
  if (view === "loaded") return !!loadedWsIds?.has(workstream.id);
  if (view === "automatic") return !!automaticWsIds?.has(workstream.id);
  return true;
}

/** One line of the list: a topic, and the workstreams of it that show. */
export interface TopicRow {
  topic: Topic;
  workstreams: Workstream[];
}

export interface TopicListInput extends ViewSets {
  topics: readonly Topic[];
  workstreams: readonly Workstream[];
  view?: SidebarView;
  /** Shown whatever else holds: an archived one whose worktree removal failed. */
  alwaysShow?: ReadonlySet<string>;
  /** Show only topics with this tag; `null` for all. */
  tagId?: string | null;
  search?: string;
  repoName?: RepoNameLookup;
}

/**
 * The list, flat and by name. A topic shows when one of its workstreams does;
 * an archived topic never does. An active topic with no workstream left (they
 * were deleted, but it has a log) still shows, or it could never be picked
 * back up.
 */
export function topicRows(input: TopicListInput): TopicRow[] {
  const { topics, workstreams, view = "all", alwaysShow, tagId = null, search = "", loadedWsIds, automaticWsIds, repoName } = input;
  // Nothing hides these: they need doing something about, and show nowhere else.
  const needsYou = (ws: Workstream) => ws.status === "create_failed" || ws.status === "archiving" || !!alwaysShow?.has(ws.id);
  const byTopic = new Map<string, Workstream[]>();
  for (const ws of workstreams) {
    const siblings = byTopic.get(ws.topic_id);
    if (siblings) siblings.push(ws);
    else byTopic.set(ws.topic_id, [ws]);
  }
  const needle = search.trim().toLowerCase();
  const rows: TopicRow[] = [];
  // A workstream whose topic isn't loaded (yet) still shows, under its own
  // name: losing a row is far worse than a moment without its topic.
  const known = new Set(topics.map((t) => t.id));
  const unknown = [...byTopic].filter(([id]) => !known.has(id)).flatMap(([, members]) => members);
  for (const ws of unknown) byTopic.set(`${PLACEHOLDER_PREFIX}${ws.id}`, [ws]);
  for (const topic of [...topics, ...unknown.map(placeholderTopic)]) {
    const members = byTopic.get(topic.id) ?? [];
    if (topic.status === "archived" && !members.some(needsYou)) continue;
    const named = isSearching(search) && topic.name.toLowerCase().includes(needle);
    const tagged = tagId === null || topic.tag_ids.includes(tagId);
    const shown = members.filter((ws) =>
      // A failed creation or worktree removal has no other signal in the app, so nothing hides it.
      needsYou(ws) ||
      (tagged && matchesFilter(ws, view, { loadedWsIds, automaticWsIds }) && (named || matchesText(ws, search, repoName))));
    const quiet = tagged && view === "all" && (named || !isSearching(search)) && members.length === 0;
    if (shown.length > 0 || quiet) {
      rows.push({ topic, workstreams: shown.sort((a, b) => compareNames(a.name, b.name)) });
    }
  }
  return rows.sort((a, b) => compareNames(a.topic.name, b.topic.name));
}

const PLACEHOLDER_PREFIX = "ws:";

/** Whether a row's topic stands in for one that isn't loaded: it has no header or page to show. */
export function isPlaceholderTopic(topic: Pick<Topic, "id">): boolean {
  return topic.id.startsWith(PLACEHOLDER_PREFIX);
}

function placeholderTopic(ws: Workstream): Topic {
  return { id: `${PLACEHOLDER_PREFIX}${ws.id}`, name: ws.name, status: isArchived(ws) ? "archived" : "active", default_project_id: null, tag_ids: [], project_ids: [], links: [], log_count: 0 };
}

export function isArchived(workstream: Pick<Workstream, "status">): boolean {
  return ARCHIVED_STATUSES.has(workstream.status);
}

/** What clicking an archived workstream should do. */
export type UnarchiveOutcome =
  | { action: "open" }
  | { action: "confirm" }
  | { action: "recreate"; directory: string }
  | { action: "blocked"; reason: string };

/**
 * Decides what a click on a workstream means.
 *
 * Archived rows are now in the same list as live ones, so a click has to do
 * something sensible rather than nothing. Unarchiving is guarded twice:
 *
 * - by a confirmation, because a misclick while scanning a list should not
 *   silently mutate state;
 * - by a directory check, because archiving offers to delete the worktree, so
 *   an unarchived workstream can otherwise open onto a path that no longer
 *   exists and render an empty, broken-looking workspace.
 */
export function decideUnarchive(
  workstream: Pick<Workstream, "status" | "directory">,
  directoryExists: boolean,
): UnarchiveOutcome {
  if (workstream.status === "archiving") {
    // Its worktree is mid-deletion; unarchiving now would race the cleanup.
    return { action: "blocked", reason: "This workstream is still being archived." };
  }
  if (workstream.status !== "archived") return { action: "open" };
  if (!workstream.directory) {
    return { action: "blocked", reason: "This workstream has no directory to open." };
  }
  if (!directoryExists) {
    return { action: "recreate", directory: workstream.directory };
  }
  return { action: "confirm" };
}

/**
 * A tag's colour, from its id: it has one the moment it exists, and keeps it
 * when renamed. The phone app has its own copy of this palette and hash.
 */
const TAG_COLORS = ["#89b4fa", "#a6e3a1", "#f9e2af", "#cba6f7", "#fab387", "#f38ba8"] as const;

export function tagColor(tagId: string): string {
  let hash = 0;
  for (let index = 0; index < tagId.length; index += 1) {
    hash = (hash << 5) - hash + tagId.charCodeAt(index);
    hash |= 0;
  }
  return TAG_COLORS[Math.abs(hash) % TAG_COLORS.length];
}

/** The workstream this one was started from, and the ones started from it. */
export function relatives<T extends { id: string; parent_id?: string | null }>(workstream: T, all: readonly T[]): { parent: T | null; children: T[] } {
  return {
    parent: (workstream.parent_id && all.find((w) => w.id === workstream.parent_id)) || null,
    children: all.filter((w) => w.parent_id === workstream.id),
  };
}
