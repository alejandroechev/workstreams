import { countUnreadPrs, parseAdoRemote, type PrInboxItem } from "./pr-inbox";
import type { AutoInvestigate } from "./pipeline-digest";
import type { TriageBrief, TriageSetting } from "./pipeline-triage";

/**
 * Which finished runs of a watched pipeline notify (ADR 038). Mirrors the
 * native `PipelineMode`. Failure report notifies no single run: failed runs
 * are kept for one report entry per pipeline at each slot of its own
 * schedule (ADR 047).
 */
export type PipelineMode = "off" | "failures" | "successes" | "both" | "failure_report";

export const PIPELINE_MODES: PipelineMode[] = ["off", "failures", "successes", "both", "failure_report"];

export const PIPELINE_MODE_LABELS: Record<PipelineMode, string> = {
  off: "Off",
  failures: "Failures",
  successes: "Successes",
  both: "Both",
  failure_report: "Failure report",
};

export function isPipelineMode(value: string): value is PipelineMode {
  return (PIPELINE_MODES as string[]).includes(value);
}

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

/**
 * Only `failed` is a failure and only `succeeded` a success: partial successes
 * and cancels never notify, though they still show as a pipeline's last result.
 */
export function pipelineModeWatches(mode: PipelineMode, result: string): boolean {
  if (result === "failed") return mode === "failures" || mode === "both";
  if (result === "succeeded") return mode === "successes" || mode === "both";
  return false;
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

/** What a pipeline's repo chip shows (computed natively; mirrored here for the in-memory backend). */
export interface PipelineRepoView {
  repos: RepoRef[];
  auto_repos: RepoRef[];
  repo_source: "auto" | "manual";
  repo_label: string | null;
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

/**
 * A pipeline's repos: the override when set (`none`, or a repo id; a repo
 * that no longer exists counts as unset), otherwise every repo whose remote
 * matches ADO's.
 */
export function pipelineRepoView(
  ado: AdoRepoRef | null,
  override: string | null,
  repos: Array<{ id: string; name: string; git_remote: string | null; archived?: boolean }>,
): PipelineRepoView {
  const key = ado ? repoKey(ado) : null;
  // Archived repos never match automatically; an override may still name one.
  const autoRepos = key ? repos.filter((r) => !r.archived && remoteKey(r.git_remote) === key).map(({ id, name }) => ({ id, name })) : [];
  const chosen = override === "none" ? [] : override ? repos.filter((r) => r.id === override).map(({ id, name }) => ({ id, name })) : null;
  const manual = override === "none" || (chosen !== null && chosen.length > 0);
  const shown = manual ? chosen! : autoRepos;
  const label = shown.length === 0
    ? (!manual && ado ? adoRepoDisplay(ado) : null)
    : shown.length === 1 ? shown[0].name : `${shown[0].name} +${shown.length - 1}`;
  return { repos: shown, auto_repos: autoRepos, repo_source: manual ? "manual" : "auto", repo_label: label };
}

/** A watched pipeline, as the Pipelines manager lists it. */
export interface PipelineStatus {
  id: string;
  organization: string;
  project: string;
  definition_id: number;
  name: string;
  url: string;
  mode: PipelineMode;
  /** Whose runs notify: the default branch's, or every branch's. */
  branches: BranchScope;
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
  /** Its Workstreams repos as shown: the override, or the automatic match. */
  repos: RepoRef[];
  /** What Automatic would show. */
  auto_repos: RepoRef[];
  repo_source: "auto" | "manual";
  /** The repo chip's text, or null for no repo. */
  repo_label: string | null;
  /** Whether its daily digest also starts an investigation (ADR 045); only in Daily failures. */
  auto_investigate?: AutoInvestigate;
  /** A Failure-report pipeline's schedule, stored form (`hours:4`, `days:2@09:00`, `weekly:mon,thu@09:00`). */
  report_schedule?: string | null;
  /** The schedule as its row says it: "every 4 h", "Mon, Thu at 09:00". */
  schedule_label?: string | null;
  /** Whether a due report with failures is triaged first (ADR 047); only in Failure report. */
  triage?: TriageSetting;
  /** Its newest triage, for the row's chip. */
  last_triage?: TriageBrief | null;
  /** Its last 10 triages, newest first. */
  triages?: TriageBrief[];
}

/** One notification: a run that finished with a result its pipeline's mode watches. */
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

export interface PipelineLink {
  organization: string;
  project: string;
  target: { kind: "run" | "definition"; id: number };
}

/**
 * What a pasted link points at, or `null` when it isn't an ADO pipeline or
 * run link. The native side parses again and is authoritative; this serves
 * the in-memory backend.
 */
export function parsePipelineLink(text: string): PipelineLink | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username) return null;
  const path = url.pathname.replace(/^\/+|\/+$/g, "").split("/").map((s) => {
    try { return decodeURIComponent(s); } catch { return ""; }
  });
  const host = url.hostname.toLowerCase();
  let organization: string;
  let rest: string[];
  if (host === "dev.azure.com" && path.length >= 3) {
    organization = path[0];
    rest = path.slice(1);
  } else if (host.endsWith(".visualstudio.com") && !host.slice(0, -".visualstudio.com".length).includes(".") && path.length >= 2) {
    organization = host.slice(0, -".visualstudio.com".length);
    rest = path;
  } else return null;
  const project = rest[0];
  const valid = (s: string) => s.length > 0 && s !== "." && s !== ".." && !/[/\\]/.test(s);
  if (rest[1] !== "_build" || !valid(organization) || !valid(project)) return null;
  const param = (key: string) => {
    for (const [k, v] of url.searchParams) if (k.toLowerCase() === key.toLowerCase()) return v;
    return null;
  };
  const run = param("buildId");
  const definition = run === null ? param("definitionId") : null;
  const raw = run ?? definition;
  if (raw === null || !/^\d+$/.test(raw)) return null;
  return { organization, project, target: { kind: run !== null ? "run" : "definition", id: Number(raw) } };
}
