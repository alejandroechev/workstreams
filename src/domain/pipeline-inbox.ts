import { countUnreadPrs, parseAdoRemote, type PrInboxItem } from "./pr-inbox";

/**
 * The ADO pipeline poller's view (ADR 038, monitors as pipelines): which
 * pipelines ADO pipeline watch threads watch, as last polled, and the failed
 * runs threads with triage off keep in the Inbox. Mirrors
 * `src-tauri/src/pipeline_inbox.rs`.
 */

/** Whose runs notify: the repo's default branch (the default), or every branch. */
export type BranchScope = "default" | "all";

export const BRANCH_SCOPES: BranchScope[] = ["default", "all"];

export function isBranchScope(value: string): value is BranchScope {
  return (BRANCH_SCOPES as string[]).includes(value);
}

/** Without a known default branch, `main` and `master` count as default (as on the native side). */
export function branchScopeIncludes(scope: BranchScope, branch: string, defaultBranch: string | null): boolean {
  if (scope === "all") return true;
  return defaultBranch ? branch === defaultBranch : branch === "main" || branch === "master";
}

const RESULT_LABELS: Record<string, string> = {
  failed: "Failed",
  succeeded: "Succeeded",
  partiallySucceeded: "Partially succeeded",
  canceled: "Canceled",
};

export function resultLabel(result: string): string {
  return RESULT_LABELS[result] ?? result;
}

/** The repo ADO says a pipeline builds (`kind` "azure", or "github" with `name` = owner/repo). */
export interface AdoRepoRef {
  id: string;
  kind: "azure" | "github";
  organization: string;
  project: string;
  name: string;
}

/** A Workstreams repo a pipeline is linked to. */
export interface RepoRef {
  id: string;
  name: string;
}

/** "Project/repo" for Azure Repos, "owner/repo" for GitHub. */
export function adoRepoDisplay(repo: AdoRepoRef): string {
  return repo.kind === "github" ? repo.name : `${repo.project}/${repo.name}`;
}

/** What a git remote must normalize to, to be this repo. */
export function repoKey(repo: AdoRepoRef): string {
  return (repo.kind === "github" ? `github:${repo.name}` : `azure:${repo.organization}/${repo.project}/${repo.name}`).toLowerCase();
}

/** A git remote as a repo key, or null when it isn't an Azure Repos or GitHub remote. */
export function remoteKey(remote: string | null): string | null {
  const ado = parseAdoRemote(remote);
  if (ado) return `azure:${ado.join("/")}`.toLowerCase();
  const gh = remote?.trim().match(/^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return gh ? `github:${gh[1]}/${gh[2]}`.toLowerCase() : null;
}

/** What a pipeline's repo chip says: the Workstreams repos matching ADO's, else ADO's own name. */
export function pipelineRepoLabel(
  ado: AdoRepoRef | null,
  repos: Array<{ id: string; name: string; git_remote: string | null; archived?: boolean }>,
): string | null {
  const key = ado ? repoKey(ado) : null;
  const shown = key ? repos.filter((r) => !r.archived && remoteKey(r.git_remote) === key) : [];
  if (shown.length === 0) return ado ? adoRepoDisplay(ado) : null;
  return shown.length === 1 ? shown[0].name : `${shown[0].name} +${shown.length - 1}`;
}

/** A pipeline ADO pipeline watch threads watch, as the poller last saw it. */
export interface PipelineStatus {
  id: string;
  organization: string;
  project: string;
  definition_id: number;
  name: string;
  url: string;
  /** The repo's default branch, when ADO has said. */
  default_branch: string | null;
  last_result: string | null;
  last_run_number: string | null;
  last_run_url: string | null;
  last_finished_at: string | null;
  last_checked: string | null;
  error: string | null;
  /** The repo ADO says it builds, when known. */
  ado_repo: AdoRepoRef | null;
  /** The repo chip's text, or null for no repo. */
  repo_label: string | null;
  /** The threads watching it. */
  threads: string[];
}

/** One notification: a failed run a thread with triage off took. */
export interface PipelineItem {
  id: string;
  pipeline_id: string;
  pipeline_name: string;
  project: string;
  run_id: number;
  run_number: string;
  result: string;
  branch: string;
  trigger: string;
  finished_at: string;
  url: string;
  is_read: boolean;
  discovered_at: string;
  /** The pipeline's repo, as its chip shows it. */
  repo?: string | null;
  /** The workstream investigating this run, when there is one. */
  investigation?: string | null;
}

export interface PipelineGroup {
  pipeline_id: string;
  pipeline_name: string;
  project: string;
  latest: string;
  unread: boolean;
  items: PipelineItem[];
}

/**
 * Orders two ADO finish times by time. ADO writes up to seven fractional
 * digits, sometimes none, so plain text comparison puts "08:00:00Z" after
 * "08:00:00.1Z". Both are UTC ("Z").
 */
export function compareTimes(a: string, b: string): number {
  const key = (t: string) => {
    const [base, fraction = ""] = t.replace(/Z$/, "").split(".");
    return `${base}.${fraction.slice(0, 9).padEnd(9, "0")}`;
  };
  const [x, y] = [key(a), key(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Runs grouped under their pipeline, newest run first; the pipeline with the newest run first. */
export function groupPipelineItems(items: PipelineItem[]): PipelineGroup[] {
  const groups = new Map<string, PipelineGroup>();
  for (const item of items) {
    const group = groups.get(item.pipeline_id);
    if (group) {
      group.items.push(item);
      if (compareTimes(item.finished_at, group.latest) > 0) group.latest = item.finished_at;
      group.unread ||= !item.is_read;
    } else {
      groups.set(item.pipeline_id, {
        pipeline_id: item.pipeline_id,
        pipeline_name: item.pipeline_name,
        project: item.project,
        latest: item.finished_at,
        unread: !item.is_read,
        items: [item],
      });
    }
  }
  const ordered = [...groups.values()].sort((a, b) => compareTimes(b.latest, a.latest));
  for (const group of ordered) {
    group.items.sort((a, b) => compareTimes(b.finished_at, a.finished_at) || b.run_id - a.run_id);
  }
  return ordered;
}

/**
 * The one Inbox badge: pull requests needing attention (three comments on one
 * PR are one thing to look at) plus unread pipeline runs, failure reports and
 * triage entries (each is its own) and agent messages.
 */
export function countUnreadInbox(snapshot: {
  items: PrInboxItem[];
  pipeline_items?: PipelineItem[];
  pipeline_digests?: Array<{ is_read: boolean }>;
  pipeline_triages?: Array<{ is_read: boolean }>;
  agent_messages?: Array<{ is_read: boolean }>;
}): number {
  const unread = (list: Array<{ is_read: boolean }> | undefined) => (list ?? []).filter((entry) => !entry.is_read).length;
  return countUnreadPrs(snapshot.items) + unread(snapshot.pipeline_items) + unread(snapshot.pipeline_digests)
    + unread(snapshot.pipeline_triages) + unread(snapshot.agent_messages);
}
