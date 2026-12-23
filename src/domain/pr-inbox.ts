import type { AgentMessage } from "./agent-messages";
import type { PipelineItem, PipelineStatus } from "./pipeline-inbox";
import type { PipelineDigest } from "./pipeline-digest";
import type { TriageEntry } from "./pipeline-triage";
import type { InboxMuteState } from "./inbox-mute";
/** Which pull requests a repo is watched for. Mirrors the native `WatchMode`. */
export type PrWatchMode = "off" | "reviewer" | "author" | "both";

export const PR_WATCH_MODES: PrWatchMode[] = ["off", "reviewer", "author", "both"];

export function isPrWatchMode(value: string): value is PrWatchMode {
  return (PR_WATCH_MODES as string[]).includes(value);
}

/**
 * What a PR did, not merely that it exists. A single pull request now produces
 * a stream of these, so the kind is what tells "someone approved" apart from
 * "the build broke".
 */
export type PrEventKind = "assigned" | "comment" | "vote" | "policy" | "closed";

export interface PrInboxItem {
  id: string;
  project_id: string;
  repo_name: string;
  pr_id: number;
  kind: PrEventKind;
  title: string;
  author: string;
  summary: string;
  url: string;
  is_read: boolean;
  discovered_at: string;
  /** What a mute matches on: gate name, reviewer, comment author, or PR author. */
  subject: string;
  /** Gate status, vote value or closure state; "" when the kind has none. */
  outcome: string;
}

/**
 * "Stop tracking events like this" (ADR 036): a mute in the repo's PR reviews
 * threads' settings, under `key`. Events are matched by kind, subject and
 * outcome, so muting "CI passed" keeps "CI failed".
 */
export interface PrInboxMute {
  kind: PrEventKind;
  subject: string;
  outcome: string;
  /** The thread's mute key (`prMuteKey`). */
  key: string;
  /** The PR reviews threads it was muted in. */
  workstream_ids: string[];
}

/** A rule as a thread's mute key (`pr_inbox::mute_key`): `kind:subject`, and `:outcome` when there is one. */
export function prMuteKey(rule: Pick<PrInboxMute, "kind" | "subject" | "outcome">): string {
  return rule.outcome ? `${rule.kind}:${rule.subject}:${rule.outcome}` : `${rule.kind}:${rule.subject}`;
}

const WITH_OUTCOME: readonly string[] = ["policy", "vote", "closed"];

/** A thread's PR mute key in words; the key itself when it isn't a rule. */
export function describeMuteKey(key: string): string {
  const at = key.indexOf(":");
  const kind = key.slice(0, at);
  if (at < 0 || !(kind in PR_EVENT_LABELS)) return key;
  const rest = key.slice(at + 1);
  const last = rest.lastIndexOf(":");
  const [subject, outcome] = WITH_OUTCOME.includes(kind) && last > 0 ? [rest.slice(0, last), rest.slice(last + 1)] : [rest, ""];
  return describeMute({ kind: kind as PrEventKind, subject, outcome });
}

const GATE_OUTCOMES: Record<string, string> = { approved: "passed", rejected: "failed", broken: "errored" };
const VOTE_OUTCOMES: Record<string, string> = {
  "10": "approved",
  "5": "approved with suggestions",
  "-5": "is waiting for the author",
  "-10": "rejected the changes",
};

/** A mute rule in the words the inbox uses for the events it silences. */
export function describeMute(rule: Pick<PrInboxMute, "kind" | "subject" | "outcome">): string {
  switch (rule.kind) {
    case "policy":
      return `Build gate "${rule.subject}" ${GATE_OUTCOMES[rule.outcome] ?? rule.outcome}`;
    case "vote":
      return `${rule.subject} ${VOTE_OUTCOMES[rule.outcome] ?? `voted ${rule.outcome}`}`;
    case "comment":
      return `Comments by ${rule.subject}`;
    case "assigned":
      return `Review requests on PRs by ${rule.subject}`;
    case "closed":
      return `PRs by ${rule.subject} ${rule.outcome}`;
  }
}

export interface PrInboxRepo {
  project_id: string;
  repo_name: string;
  enabled: boolean;
  mode: PrWatchMode;
  last_checked: string | null;
  error: string | null;
  /** The PR reviews thread it is configured in, if any. */
  workstream_id?: string | null;
}

export const PR_WATCH_MODE_LABELS: Record<PrWatchMode, string> = {
  off: "No notifications",
  reviewer: "PRs I review",
  author: "PRs I authored",
  both: "Both",
};

export const PR_EVENT_LABELS: Record<PrEventKind, string> = {
  assigned: "Review requested",
  comment: "Comment",
  vote: "Vote",
  policy: "Build gate",
  closed: "Closed",
};

/**
 * Notifications arrive per event but are read per pull request, so the inbox
 * groups them. A PR sorts by its newest event, and a group counts as unread
 * while any event in it is.
 */
export function groupPrInboxItems(items: PrInboxItem[]): PrInboxGroup[] {
  const groups = new Map<string, PrInboxGroup>();
  for (const item of items) {
    const key = `${item.project_id}#${item.pr_id}`;
    const group = groups.get(key);
    if (group) {
      group.events.push(item);
      if (item.discovered_at > group.latest) {
        group.latest = item.discovered_at;
        group.title = item.title;
      }
      group.unread ||= !item.is_read;
    } else {
      groups.set(key, {
        key,
        project_id: item.project_id,
        repo_name: item.repo_name,
        pr_id: item.pr_id,
        title: item.title,
        author: item.author,
        url: item.url,
        latest: item.discovered_at,
        unread: !item.is_read,
        events: [item],
      });
    }
  }
  const ordered = [...groups.values()].sort(
    (a, b) => b.latest.localeCompare(a.latest) || b.pr_id - a.pr_id,
  );
  for (const group of ordered) {
    group.events.sort(
      (a, b) => b.discovered_at.localeCompare(a.discovered_at) || b.id.localeCompare(a.id),
    );
  }
  return ordered;
}

export interface PrInboxGroup {
  key: string;
  project_id: string;
  repo_name: string;
  pr_id: number;
  title: string;
  author: string;
  url: string;
  latest: string;
  unread: boolean;
  events: PrInboxItem[];
}

export interface PrInboxSnapshot {
  items: PrInboxItem[];
  /** Repos a PR reviews thread watches, and ones polled before. */
  repos: PrInboxRepo[];
  /** Watched pipelines and their run notifications (ADR 038). */
  pipelines?: PipelineStatus[];
  pipeline_items?: PipelineItem[];
  /** Messages agents sent (ADR 041). */
  agent_messages?: AgentMessage[];
  /** Failure reports of Failure-report pipelines (ADR 045, ADR 047). */
  pipeline_digests?: PipelineDigest[];
  /** Triages that found an issue or couldn't decide (ADR 047). */
  pipeline_triages?: TriageEntry[];
  /** The cap on automatic triages per rolling 24 hours. */
  triage_cap?: number;
  /** Mute all (ADR 045). */
  mute?: InboxMuteState;
}

/** UI eligibility only; native code independently validates every HTTP destination. */
export function supportsPrInbox(remote: string | null): boolean {
  return parseAdoRemote(remote) !== null;
}

/** An Azure Repos clone URL (HTTPS in either host form, or SSH) as [organization, project, repository], decoded. */
export function parseAdoRemote(remote: string | null): [string, string, string] | null {
  if (!remote) return null;
  try {
    const ssh = remote.trim().match(/^(?:git@ssh\.dev\.azure\.com:v3\/|ssh:\/\/git@ssh\.dev\.azure\.com\/v3\/)(.*)$/);
    let parts: string[];
    if (ssh) {
      parts = ssh[1].split("/");
    } else {
      const url = new URL(remote.trim());
      if (url.protocol !== "https:" || url.port || url.search || url.hash) return null;
      const path = url.pathname.replace(/\/$/, "").slice(1).split("/");
      if (url.hostname === "dev.azure.com" && path.length === 4 && path[2] === "_git") {
        parts = [path[0], path[1], path[3]];
      } else if (/^[^.]+\.visualstudio\.com$/.test(url.hostname) && path.length === 3 && path[1] === "_git") {
        parts = [url.hostname.split(".")[0], path[0], path[2]];
      } else return null;
    }
    if (parts.length !== 3) return null;
    const decoded = parts.map((part) => decodeURIComponent(part));
    const valid = decoded.every((part) => part.length > 0 && part !== "." && part !== ".."
      && !part.includes("/") && !part.includes("\\")
      && !Array.from(part).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127));
    return valid ? [decoded[0], decoded[1], decoded[2]] : null;
  } catch (error) {
    if (error instanceof TypeError || error instanceof URIError) return null;
    throw error;
  }
}

/**
 * The sidebar badge counts pull requests needing attention, not events: three
 * comments on one PR are one thing to go look at.
 */
export function countUnreadPrs(items: PrInboxItem[]): number {
  return new Set(
    items.filter((item) => !item.is_read).map((item) => `${item.project_id}\u0000${item.pr_id}`),
  ).size;
}
