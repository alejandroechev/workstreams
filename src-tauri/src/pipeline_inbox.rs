//! The ADO pipeline poller (ADR 038, monitors as pipelines).
//!
//! Which pipelines are watched, and how, is the ADO pipeline watch threads'
//! business (`ado_monitor`): this polls each watched pipeline once, app-wide,
//! in the PR inbox's poller pass, with the same Azure CLI token and HTTP rules
//! (ADR 030), and keeps the poller's state per pipeline (`ado_pipelines`: the
//! last run, the quiet period, the failure report's window). Each failed run
//! goes to the threads watching that pipeline in Failures mode, as an
//! `ado_run_failed` event; a thread with triage off also keeps the run in the
//! Inbox's Pipelines section, as before. Nothing here holds the database lock
//! during network work.

use crate::pr_inbox::JsonTransport;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

/// Which branches' runs notify: by default only the repo's default branch, so
/// experiments on feature branches stay out of the Inbox.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BranchScope {
    Default,
    All,
}

impl BranchScope {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "default" | "default_branch" => Ok(Self::Default),
            "all" | "any" => Ok(Self::All),
            other => Err(format!(
                "Unknown branch scope '{other}'; expected default or all"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::All => "all",
        }
    }

    /// Without a known default branch, `main` and `master` count as default.
    pub fn includes(self, branch: &str, default_branch: Option<&str>) -> bool {
        match (self, default_branch) {
            (Self::All, _) => true,
            (Self::Default, Some(default)) => branch == default,
            (Self::Default, None) => branch == "main" || branch == "master",
        }
    }
}

/// `refs/heads/main` as `main`.
fn short_branch(branch: &str) -> String {
    branch
        .strip_prefix("refs/heads/")
        .unwrap_or(branch)
        .to_string()
}

// ── Repos ───────────────────────────────────────────────────────────────

/// The repo ADO says a pipeline builds: Azure Repos (`kind` "azure") or GitHub
/// (`kind` "github", `name` = owner/repo).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct AdoRepoRef {
    pub id: String,
    pub kind: String,
    pub organization: String,
    pub project: String,
    pub name: String,
}

impl AdoRepoRef {
    /// "Project/repo" for Azure Repos, "owner/repo" for GitHub.
    pub fn display(&self) -> String {
        if self.kind == "github" {
            self.name.clone()
        } else {
            format!("{}/{}", self.project, self.name)
        }
    }

    /// What a git remote must normalize to, to be this repo.
    pub fn key(&self) -> String {
        if self.kind == "github" {
            format!("github:{}", self.name).to_lowercase()
        } else {
            format!("azure:{}/{}/{}", self.organization, self.project, self.name).to_lowercase()
        }
    }
}

fn github_name(text: &str) -> Option<String> {
    let path = text
        .trim()
        .strip_prefix("git@github.com:")
        .or_else(|| text.trim().strip_prefix("https://github.com/"))
        .or_else(|| text.trim().strip_prefix("ssh://git@github.com/"))?;
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let parts: Vec<&str> = path.split('/').collect();
    (parts.len() == 2
        && parts
            .iter()
            .all(|p| !p.is_empty() && *p != "." && *p != ".."))
    .then(|| path.to_string())
}

/// A git remote as a repo key (see [`AdoRepoRef::key`]), or `None` when it
/// isn't an Azure Repos or GitHub remote.
pub fn remote_key(remote: &str) -> Option<String> {
    if let Ok(repo) = crate::pr_inbox::AdoRepo::parse(remote) {
        let (org, project, name) = repo.parts();
        return Some(format!("azure:{org}/{project}/{name}").to_lowercase());
    }
    github_name(remote).map(|name| format!("github:{name}").to_lowercase())
}

/// Reads ADO's `repository` object (a definition's or a run's). Without a
/// usable URL, an Azure repo is taken to live in the pipeline's own
/// organization and project.
pub(crate) fn repository_of(
    value: &serde_json::Value,
    organization: &str,
    project: &str,
) -> Option<AdoRepoRef> {
    let text = |key: &str| {
        value[key]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let id = text("id")?;
    let kind = text("type").unwrap_or_default();
    if kind.eq_ignore_ascii_case("GitHub") {
        let name = text("url")
            .and_then(|u| github_name(&u))
            .or_else(|| text("name").filter(|n| n.split('/').count() == 2))?;
        return Some(AdoRepoRef {
            id,
            kind: "github".into(),
            organization: String::new(),
            project: String::new(),
            name,
        });
    }
    if !kind.eq_ignore_ascii_case("TfsGit") {
        return None;
    }
    if let Some(repo) = text("url").and_then(|u| crate::pr_inbox::AdoRepo::parse(&u).ok()) {
        let (org, proj, name) = repo.parts();
        return Some(AdoRepoRef {
            id,
            kind: "azure".into(),
            organization: org.into(),
            project: proj.into(),
            name: name.into(),
        });
    }
    Some(AdoRepoRef {
        id,
        kind: "azure".into(),
        organization: organization.into(),
        project: project.into(),
        name: text("name")?,
    })
}

/// A Workstreams repo a pipeline is linked to.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct RepoRef {
    pub id: String,
    pub name: String,
}

/// Every Workstreams repo, with its remote as a repo key.
struct KnownRepos(Vec<(RepoRef, Option<String>)>);

impl KnownRepos {
    fn load(db: &Connection) -> Result<Self, String> {
        let mut stmt = db
            .prepare("SELECT id, name, git_remote FROM projects WHERE archived = 0 ORDER BY created_at, id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let remote: Option<String> = r.get(2)?;
                Ok((
                    RepoRef {
                        id: r.get(0)?,
                        name: r.get(1)?,
                    },
                    remote.as_deref().and_then(remote_key),
                ))
            })
            .map_err(|e| e.to_string())?;
        Ok(Self(
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?,
        ))
    }

    /// The Workstreams repos ADO's repo matches.
    fn matching(&self, ado: Option<&AdoRepoRef>) -> Vec<RepoRef> {
        let Some(repo) = ado else {
            return Vec::new();
        };
        let key = repo.key();
        self.0
            .iter()
            .filter(|(_, k)| k.as_deref() == Some(key.as_str()))
            .map(|(r, _)| r.clone())
            .collect()
    }

    /// What a pipeline's repo chip says: a repo name ("+N" for more), ADO's
    /// repo when none matches, or nothing.
    fn label(&self, ado: Option<&AdoRepoRef>) -> Option<String> {
        match self.matching(ado).as_slice() {
            [] => ado.map(AdoRepoRef::display),
            [only] => Some(only.name.clone()),
            [first, rest @ ..] => Some(format!("{} +{}", first.name, rest.len())),
        }
    }
}

fn parse_stored(raw: Option<String>) -> Option<AdoRepoRef> {
    raw.and_then(|r| serde_json::from_str(&r).ok())
}

/// The Workstreams repos an ADO repo (as stored, JSON) matches: the first is
/// where a migrated thread works.
pub fn repos_matching(db: &Connection, ado_repo: Option<String>) -> Result<Vec<RepoRef>, String> {
    Ok(KnownRepos::load(db)?.matching(parse_stored(ado_repo).as_ref()))
}

/// Stores the repo ADO now reports for a pipeline, if the pipeline is still
/// the one that was checked.
fn save_detected(
    db: &Connection,
    target: &PipelineTarget,
    repo: &AdoRepoRef,
) -> Result<(), String> {
    let json = serde_json::to_string(repo).map_err(|e| e.to_string())?;
    db.execute(
        "UPDATE ado_pipelines SET ado_repo = ?2 WHERE id = ?1 AND revision = ?3",
        params![target.id, json, target.revision],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// `https://dev.azure.com/<org>/<project>/<segments…>`. Requests always go to
/// dev.azure.com, whatever host the pasted link used, and never follow a URL
/// the provider returned.
pub(crate) fn ado_url(organization: &str, project: &str, segments: &[&str]) -> reqwest::Url {
    let mut url = reqwest::Url::parse("https://dev.azure.com/").expect("constant URL");
    url.path_segments_mut()
        .expect("HTTPS base")
        .pop_if_empty()
        .push(organization)
        .push(project)
        .extend(segments.iter().copied());
    url
}

pub(crate) fn api_get(
    http: &dyn JsonTransport,
    mut url: reqwest::Url,
) -> Result<serde_json::Value, String> {
    url.query_pairs_mut().append_pair("api-version", "7.1");
    http.get(url).map_err(|error| {
        if error.contains("HTTP 404") {
            "That pipeline or run wasn't found, or your Azure CLI account can't see it.".into()
        } else {
            error
        }
    })
}

/// How default branches are read; watches saved by an older way are read again once.
/// 1: the definition's `repository.defaultBranch`. 2: the repository's own default branch.
pub(crate) const DEFAULT_BRANCH_VERSION: i64 = 2;

/// A pipeline's default branch: its Azure Repos repository's default branch.
/// The definition's `repository.defaultBranch` is only the pipeline's branch for
/// manual and scheduled runs (often the branch it was created from), so it is the
/// fallback when the repository isn't Azure Repos or can't be read.
pub(crate) fn default_branch_of(
    http: &dyn JsonTransport,
    organization: &str,
    project: &str,
    definition: &serde_json::Value,
) -> Option<String> {
    let repo = &definition["repository"];
    let from_repo = repo["id"]
        .as_str()
        .filter(|id| !id.is_empty() && repo["type"].as_str() == Some("TfsGit"))
        .and_then(|id| {
            api_get(
                http,
                ado_url(organization, project, &["_apis", "git", "repositories", id]),
            )
            .ok()
        })
        .and_then(|r| r["defaultBranch"].as_str().map(str::to_owned));
    from_repo
        .or_else(|| repo["defaultBranch"].as_str().map(str::to_owned))
        .filter(|b| !b.is_empty())
        .map(|b| short_branch(&b))
}

// ── Store ───────────────────────────────────────────────────────────────

/// A watched pipeline as the poller last saw it (the Inbox shows its check
/// errors).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PipelineStatus {
    pub id: String,
    pub organization: String,
    pub project: String,
    pub definition_id: u64,
    pub name: String,
    /// The pipeline's page in ADO.
    pub url: String,
    /// The repo's default branch, when ADO has said.
    pub default_branch: Option<String>,
    pub last_result: Option<String>,
    pub last_run_number: Option<String>,
    pub last_run_url: Option<String>,
    pub last_finished_at: Option<String>,
    pub last_checked: Option<String>,
    pub error: Option<String>,
    /// The repo ADO says it builds, when known.
    pub ado_repo: Option<AdoRepoRef>,
    /// What the repo chip says.
    pub repo_label: Option<String>,
    /// The ADO pipeline watch threads watching it.
    pub threads: Vec<String>,
}

/// One notification: a run that finished with a result the mode watches.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PipelineItem {
    pub id: String,
    pub pipeline_id: String,
    pub pipeline_name: String,
    pub project: String,
    pub run_id: u64,
    pub run_number: String,
    pub result: String,
    pub branch: String,
    pub trigger: String,
    pub finished_at: String,
    /// The run's results page in ADO.
    pub url: String,
    pub is_read: bool,
    pub discovered_at: String,
    /// The pipeline's repo, as its chip shows it.
    pub repo: Option<String>,
    /// The workstream investigating this run, when there is one.
    pub investigation: Option<String>,
}

pub(crate) fn pipeline_url(org: &str, project: &str, definition_id: u64) -> String {
    let mut url = ado_url(org, project, &["_build"]);
    url.query_pairs_mut()
        .append_pair("definitionId", &definition_id.to_string());
    url.to_string()
}

pub(crate) fn run_url(org: &str, project: &str, run_id: u64) -> String {
    let mut url = ado_url(org, project, &["_build", "results"]);
    url.query_pairs_mut()
        .append_pair("buildId", &run_id.to_string());
    url.to_string()
}

const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/// Every pipeline the poller keeps state for, by name.
pub fn list(db: &Connection) -> Result<Vec<PipelineStatus>, String> {
    let known = KnownRepos::load(db)?;
    let watchers = crate::ado_monitor::watchers(db)?;
    let mut stmt = db
        .prepare(
            "SELECT id,organization,project_name,definition_id,name,last_result,last_run_number,
            last_run_id,last_finished_at,last_checked,error,ado_repo,default_branch,subject
            FROM ado_pipelines ORDER BY name COLLATE NOCASE, id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let org: String = r.get(1)?;
            let project: String = r.get(2)?;
            let definition_id: u64 = r.get(3)?;
            let last_run: Option<u64> = r.get(7)?;
            let subject: Option<String> = r.get(13)?;
            Ok((
                parse_stored(r.get(11)?),
                subject,
                PipelineStatus {
                    id: r.get(0)?,
                    url: pipeline_url(&org, &project, definition_id),
                    last_run_url: last_run.map(|run| run_url(&org, &project, run)),
                    organization: org,
                    project,
                    definition_id,
                    name: r.get(4)?,
                    last_result: r.get(5)?,
                    last_run_number: r.get(6)?,
                    last_finished_at: r.get(8)?,
                    last_checked: r.get(9)?,
                    error: r.get(10)?,
                    ado_repo: None,
                    repo_label: None,
                    default_branch: r.get(12)?,
                    threads: Vec::new(),
                },
            ))
        })
        .map_err(|e| e.to_string())?;
    let rows = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(ado_repo, subject, mut status)| {
            status.repo_label = known.label(ado_repo.as_ref());
            status.ado_repo = ado_repo;
            status.threads = watchers
                .iter()
                .filter(|w| Some(&w.subject) == subject.as_ref())
                .map(|w| w.workstream_id.clone())
                .collect();
            status
        })
        .collect())
}

/// Every pipeline notification, newest run first.
pub fn items(db: &Connection) -> Result<Vec<PipelineItem>, String> {
    let known = KnownRepos::load(db)?;
    let mut stmt = db
        .prepare(
            "SELECT e.id,w.id,w.name,w.organization,w.project_name,e.run_id,e.run_number,e.result,
            e.branch,e.trigger_label,e.finished_at,e.is_read,e.created_at,w.ado_repo,ws.id
            FROM pipeline_events e JOIN ado_pipelines w ON w.id=e.watch_id
            LEFT JOIN pipeline_investigations i ON i.event_id=e.id
            LEFT JOIN workstreams ws ON ws.id=i.workstream_id
            ORDER BY julianday(e.finished_at) DESC, e.run_id DESC, e.created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let org: String = r.get(3)?;
            let project: String = r.get(4)?;
            let run_id: u64 = r.get(5)?;
            let item = PipelineItem {
                id: r.get(0)?,
                pipeline_id: r.get(1)?,
                pipeline_name: r.get(2)?,
                url: run_url(&org, &project, run_id),
                project,
                run_id,
                run_number: r.get(6)?,
                result: r.get(7)?,
                branch: r.get(8)?,
                trigger: r.get(9)?,
                finished_at: r.get(10)?,
                is_read: r.get(11)?,
                discovered_at: r.get(12)?,
                repo: None,
                investigation: r.get(14)?,
            };
            Ok((parse_stored(r.get(13)?), item))
        })
        .map_err(|e| e.to_string())?;
    let rows = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(ado_repo, mut item)| {
            item.repo = known.label(ado_repo.as_ref());
            item
        })
        .collect())
}

/// A watched pipeline as a report shows it: organization, project, name and
/// the repo chip's label.
pub(crate) struct WatchView {
    pub organization: String,
    pub project: String,
    pub name: String,
    pub label: Option<String>,
}

pub(crate) fn watch_view(db: &Connection, id: &str) -> Result<Option<WatchView>, String> {
    type Row = (String, String, String, Option<String>);
    let row: Option<Row> = db
        .query_row(
            "SELECT organization, project_name, name, ado_repo FROM ado_pipelines WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((organization, project, name, ado)) = row else {
        return Ok(None);
    };
    Ok(Some(WatchView {
        organization,
        project,
        name,
        label: KnownRepos::load(db)?.label(parse_stored(ado).as_ref()),
    }))
}

/// Marks a pipeline notification (a run, a report or a triage entry) read or
/// unread. `false` when there is no such notification, so the caller can try
/// the PR events.
pub fn set_read(db: &Connection, id: &str, is_read: bool) -> Result<bool, String> {
    let mut changed = 0;
    for table in ["pipeline_events", "pipeline_digests"] {
        changed += db
            .execute(
                &format!("UPDATE {table} SET is_read=?2 WHERE id=?1"),
                params![id, is_read],
            )
            .map_err(|e| e.to_string())?;
    }
    if crate::pipeline_triage::set_read(db, id, is_read)? {
        changed += 1;
    }
    Ok(changed > 0)
}

// ── Checking ────────────────────────────────────────────────────────────

/// One watched pipeline as the poller sees it, at one state revision.
#[derive(Clone, Debug)]
pub struct PipelineTarget {
    pub id: String,
    /// `org/project/definitionId`, as its threads name it.
    pub subject: String,
    pub organization: String,
    pub project_id: String,
    pub definition_id: u64,
    revision: i64,
    /// ADO's project name, for repos a run names without a URL.
    project_name: String,
    /// No repo stored and its definition not yet asked.
    needs_backfill: bool,
    /// No default branch stored and its definition not yet asked for one.
    needs_default_branch: bool,
    /// The start of the oldest failure-report window a thread has open on it:
    /// the check pages back to it (ADR 047).
    report_since: Option<String>,
    /// How far back every run is known as of the last check, and when that was.
    covered_back_to: Option<String>,
    covered_at: Option<String>,
    /// The newest run a check that worked has seen.
    last_finished_at: Option<String>,
    /// Its threads' modes and branches, so a change is polled at once.
    watching: String,
}

impl PipelineTarget {
    /// Whether the next check reads the pipeline's definition (once).
    pub fn needs_definition(&self) -> bool {
        self.needs_backfill || self.needs_default_branch
    }

    /// What the poller compares to notice a change within seconds.
    pub fn fingerprint(&self) -> (String, String, i64) {
        (
            format!("pipeline:{}", self.id),
            self.watching.clone(),
            self.revision,
        )
    }
}

/// Every pipeline an active ADO pipeline watch thread watches, its state
/// brought up to date with the threads first (`ado_monitor::sync`).
pub fn targets(db: &Connection) -> Result<Vec<PipelineTarget>, String> {
    if crate::ado_monitor::unconverted(db)? {
        return Ok(vec![]);
    }
    let watchers = crate::ado_monitor::sync(db)?;
    let mut stmt = db
        .prepare(
            "SELECT id,organization,project_id,definition_id,revision,project_name,
            ado_repo IS NULL AND repo_backfilled = 0,
            (default_branch IS NULL AND default_branch_checked = 0) OR default_branch_version < ?1,
            (SELECT MIN(w.report_since) FROM ado_watchers w WHERE w.subject = ado_pipelines.subject),
            covered_back_to, covered_at, last_finished_at, subject
            FROM ado_pipelines WHERE subject IS NOT NULL ORDER BY id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([DEFAULT_BRANCH_VERSION], |r| {
            Ok(PipelineTarget {
                id: r.get(0)?,
                organization: r.get(1)?,
                project_id: r.get(2)?,
                definition_id: r.get(3)?,
                revision: r.get(4)?,
                project_name: r.get(5)?,
                needs_backfill: r.get(6)?,
                needs_default_branch: r.get(7)?,
                report_since: r.get(8)?,
                covered_back_to: r.get(9)?,
                covered_at: r.get(10)?,
                last_finished_at: r.get(11)?,
                subject: r.get(12)?,
                watching: String::new(),
            })
        })
        .map_err(|e| e.to_string())?;
    let rows = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .filter_map(|mut target| {
            let mine: Vec<String> = watchers
                .iter()
                .filter(|w| w.subject == target.subject)
                .map(|w| format!("{}:{}", w.workstream_id, w.config_key()))
                .collect();
            if mine.is_empty() {
                return None;
            }
            target.watching = mine.join(",");
            Some(target)
        })
        .collect())
}

/// A finished run.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub id: u64,
    pub number: String,
    pub result: String,
    pub branch: String,
    pub trigger: String,
    pub finished_at: String,
    /// The repo this run built, when ADO says.
    pub repository: Option<AdoRepoRef>,
    /// The commit it built (`sourceVersion`), or "".
    pub commit: String,
}

fn trigger_label(reason: &str, requester: Option<&str>) -> String {
    match reason {
        "schedule" => "Scheduled".into(),
        "manual" => match requester.filter(|n| !n.is_empty()) {
            Some(name) => format!("Manual · {name}"),
            None => "Manual".into(),
        },
        "individualCI" | "batchedCI" => "CI".into(),
        "pullRequest" => "PR".into(),
        "resourceTrigger" | "buildCompletion" => "Pipeline trigger".into(),
        "" => "Unknown".into(),
        other => other.into(),
    }
}

/// The newest finished runs of a pipeline (one request). These pipelines run
/// rarely, so 50 always covers the gap between two checks.
/// Runs per page of a pipeline's completed runs.
pub(crate) const PAGE: usize = 50;
/// Pages a check asks beyond the first, back towards a report's window.
pub(crate) const MAX_EXTRA_PAGES: usize = 10;
pub(crate) const EPOCH: &str = "1970-01-01T00:00:00.000Z";

/// One page of completed runs, newest first.
pub(crate) struct Page {
    pub runs: Vec<Run>,
    /// How many runs ADO returned (a short page is the last one).
    pub raw: usize,
    /// The oldest finish time on the page.
    pub oldest: Option<String>,
}

#[cfg(test)]
pub(crate) fn fetch_runs(
    http: &dyn JsonTransport,
    target: &PipelineTarget,
) -> Result<Vec<Run>, String> {
    fetch_page(http, target, None).map(|page| page.runs)
}

/// The newest page of runs; for a Failure-report pipeline, then earlier pages
/// (up to [`MAX_EXTRA_PAGES`]) until every run back to its open window's start
/// is known, or they join what an earlier check that worked knew; the next
/// check carries on from where this one stopped. Returns the
/// runs and, for such a pipeline, how far back every run is now known.
pub(crate) fn fetch_covering(
    http: &dyn JsonTransport,
    target: &PipelineTarget,
) -> Result<(Vec<Run>, Option<String>), String> {
    use crate::pipeline_digest::{parse_time, stamp};
    let first = fetch_page(http, target, None)?;
    let Some(since) = target.report_since.as_deref().and_then(parse_time) else {
        return Ok((first.runs, None));
    };
    let epoch = parse_time(EPOCH).expect("valid");
    let time = |t: &Option<String>| t.as_deref().and_then(parse_time);
    let mut covered = if first.raw < PAGE {
        epoch
    } else {
        time(&first.oldest).unwrap_or(epoch)
    };
    // What the last check that worked knew: every run from `previous` to the
    // newest it saw. A page reaching back to that leaves no gap. (Neither a
    // check that failed, nor one while no thread reported, extends it.)
    let known = match (
        time(&target.covered_back_to),
        time(&target.covered_at),
        time(&target.last_finished_at),
    ) {
        (Some(previous), Some(at), Some(newest)) => Some((previous, at.min(newest))),
        _ => None,
    };
    let joined = |covered: chrono::DateTime<chrono::Utc>| match known {
        Some((previous, until)) if covered <= until => covered.min(previous),
        _ => covered,
    };
    covered = joined(covered);
    let mut runs = first.runs;
    let mut pages = 0;
    while covered > since && covered > epoch && pages < MAX_EXTRA_PAGES {
        pages += 1;
        let Ok(page) = fetch_page(http, target, Some(&stamp(covered))) else {
            break;
        };
        runs.extend(page.runs);
        if page.raw < PAGE {
            covered = epoch;
            break;
        }
        match time(&page.oldest) {
            Some(oldest) if oldest < covered => covered = joined(oldest),
            _ => break,
        }
    }
    Ok((runs, Some(stamp(covered))))
}

/// One page of completed runs finished before `before` (all, without it).
pub(crate) fn fetch_page(
    http: &dyn JsonTransport,
    target: &PipelineTarget,
    before: Option<&str>,
) -> Result<Page, String> {
    let mut url = ado_url(
        &target.organization,
        &target.project_id,
        &["_apis", "build", "builds"],
    );
    url.query_pairs_mut()
        .append_pair("definitions", &target.definition_id.to_string())
        .append_pair("statusFilter", "completed")
        .append_pair("queryOrder", "finishTimeDescending")
        .append_pair("$top", &PAGE.to_string());
    if let Some(before) = before {
        url.query_pairs_mut().append_pair("maxTime", before);
    }
    let body = api_get(http, url)?;
    let runs = body["value"].as_array().ok_or("ADO returned no run list")?;
    let oldest = runs
        .iter()
        .filter_map(|run| run["finishTime"].as_str())
        .filter_map(|t| crate::pipeline_digest::parse_time(t).map(|at| (at, t)))
        .min_by_key(|(at, _)| *at)
        .map(|(_, t)| t.to_string());
    let raw = runs.len();
    let runs = runs
        .iter()
        .filter_map(|run| {
            let text = |key: &str| run[key].as_str().unwrap_or("").to_string();
            let result = text("result");
            let finished_at = text("finishTime");
            if result.is_empty() || finished_at.is_empty() {
                return None;
            }
            Some(Run {
                id: run["id"].as_u64()?,
                number: text("buildNumber"),
                result,
                branch: short_branch(&text("sourceBranch")),
                trigger: trigger_label(
                    &text("reason"),
                    run["requestedFor"]["displayName"].as_str(),
                ),
                finished_at,
                repository: repository_of(
                    &run["repository"],
                    &target.organization,
                    &target.project_name,
                ),
                commit: text("sourceVersion"),
            })
        })
        .collect();
    Ok(Page { runs, raw, oldest })
}

/// A finish time as something that orders by time: ADO writes up to seven
/// fractional digits, sometimes none, so the text alone sorts "08:00:00Z"
/// after "08:00:00.1Z".
fn time_key(timestamp: &str) -> (String, String) {
    let trimmed = timestamp.trim_end_matches('Z');
    let (base, fraction) = trimmed.split_once('.').unwrap_or((trimmed, ""));
    let mut fraction: String = fraction.chars().take(9).collect();
    while fraction.len() < 9 {
        fraction.push('0');
    }
    (base.to_string(), fraction)
}

fn still_current(db: &Connection, target: &PipelineTarget) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM ado_pipelines WHERE id=?1 AND revision=?2)",
        params![target.id, target.revision],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

/// Records a check, in one transaction: the newest run becomes the last
/// result, and `covered` how far back every run is known (a report's window is
/// only finished from a check that reached its start); runs a failure-report thread may report on are kept for its report;
/// and each failed run is queued for the threads watching the pipeline in
/// Failures mode ([`crate::ado_monitor::queue_runs`]). Then those threads'
/// runs start. Nothing is written if the
/// pipeline's state changed meanwhile, and nothing is kept or delivered while
/// the Inbox is muted (ADR 045). Returns the runs it started (the caller kicks
/// them).
pub fn apply_runs_on(
    db: &Connection,
    session_root: &std::path::Path,
    target: &PipelineTarget,
    runs: &[Run],
    covered: Option<&str>,
    local_day: &str,
    notices: &mut Vec<crate::pipelines::Notice>,
) -> Result<Vec<String>, String> {
    if !still_current(db, target)? {
        return Ok(vec![]);
    }
    let default_branch: Option<String> = db
        .query_row(
            "SELECT default_branch FROM ado_pipelines WHERE id=?1",
            [&target.id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let watchers = crate::ado_monitor::watchers_of(db, &target.subject)?;
    // Mute all (ADR 045): nothing is delivered or kept for a report; the
    // last result still shows. Unmuting restarts the quiet period, so these
    // runs never replay.
    let muted = crate::inbox_mute::is_muted(db)?;
    let deliveries = crate::db::atomic(db, || {
        save_check(db, target, runs)?;
        if let Some(covered) = covered {
            db.execute(
                &format!(
                    "UPDATE ado_pipelines SET covered_back_to=?2, covered_at={NOW} WHERE id=?1"
                ),
                params![target.id, covered],
            )
            .map_err(|e| e.to_string())?;
        }
        if muted {
            return Ok(vec![]);
        }
        crate::pipeline_digest::store_runs(db, &target.id, runs, local_day)?;
        crate::ado_monitor::queue_runs(
            db,
            target,
            &watchers,
            runs,
            default_branch.as_deref(),
            notices,
        )
    })?;
    let mut started = vec![];
    for mut delivery in deliveries {
        crate::pipeline_events::start_queued(db, session_root, &mut delivery, notices);
        started.extend(delivery.started);
    }
    Ok(started)
}

/// What a check says about the pipeline itself: its newest run's result and
/// repo, and when it was checked.
fn save_check(db: &Connection, target: &PipelineTarget, runs: &[Run]) -> Result<(), String> {
    let newest = runs.iter().max_by(|a, b| {
        time_key(&a.finished_at)
            .cmp(&time_key(&b.finished_at))
            .then(a.id.cmp(&b.id))
    });
    // The newest run's repo is what the pipeline builds now; a run that
    // doesn't say keeps what is stored.
    if let Some(repo) = newest.and_then(|run| run.repository.as_ref()) {
        save_detected(db, target, repo)?;
    }
    if let Some(run) = newest {
        db.execute(
            "UPDATE ado_pipelines SET last_run_id=?2,last_run_number=?3,last_result=?4,last_finished_at=?5 WHERE id=?1",
            params![target.id, run.id, run.number, run.result, run.finished_at],
        )
        .map_err(|e| e.to_string())?;
    }
    db.execute(
        &format!("UPDATE ado_pipelines SET last_checked={NOW}, error=NULL WHERE id=?1"),
        [&target.id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Shows why a check failed, on that pipeline only.
pub fn record_error(db: &Connection, target: &PipelineTarget, error: &str) -> Result<(), String> {
    if still_current(db, target)? {
        db.execute(
            &format!("UPDATE ado_pipelines SET error=?2, last_checked={NOW} WHERE id=?1"),
            params![target.id, error],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Checks every watched pipeline once, each on its own: one failure is
/// recorded on that pipeline and never stops the others. The runs its
/// events start are kicked.
pub(crate) fn check_all(
    db: &std::sync::Mutex<Connection>,
    session_root: &std::path::Path,
    http: Result<&dyn JsonTransport, &str>,
    targets: &[PipelineTarget],
) {
    check_all_on(db, session_root, http, targets, &|| {
        crate::pipeline_digest::Clock::system().local_day()
    })
}

/// [`check_all`] with a given clock for the local day, which failure-report
/// step fetches are capped in; it is read at each use, so a poll that runs
/// past midnight charges later requests to the new day.
pub(crate) fn check_all_on(
    db: &std::sync::Mutex<Connection>,
    session_root: &std::path::Path,
    http: Result<&dyn JsonTransport, &str>,
    targets: &[PipelineTarget],
    local_day: &dyn Fn() -> String,
) {
    for target in targets {
        let result = http
            .map_err(str::to_owned)
            .and_then(|http| fetch_covering(http, target));
        // A pipeline whose runs don't say which repo they build, or whose
        // default branch isn't known: its definition is asked, once. Whatever
        // comes back (a repo, none, an error) it isn't asked again; a later
        // run naming a repo still sets it.
        let wants_repo = target.needs_backfill
            && matches!(&result, Ok((runs, _)) if runs.iter().all(|r| r.repository.is_none()));
        let definition = match (&result, http) {
            (Ok(_), Ok(http))
                if target.needs_definition() && (wants_repo || target.needs_default_branch) =>
            {
                Some(
                    api_get(
                        http,
                        ado_url(
                            &target.organization,
                            &target.project_id,
                            &[
                                "_apis",
                                "build",
                                "definitions",
                                &target.definition_id.to_string(),
                            ],
                        ),
                    )
                    .ok(),
                )
            }
            _ => None,
        };
        // Read before taking the DB lock: it may cost one more request.
        let branch = match (&definition, http) {
            (Some(Some(found)), Ok(http)) if target.needs_default_branch => {
                default_branch_of(http, &target.organization, &target.project_id, found)
            }
            _ => None,
        };
        if let Some(found) = &definition {
            let saved = db.lock().map_err(|e| e.to_string()).and_then(|db| {
                if let Some(name) = found
                    .as_ref()
                    .and_then(|d| d["name"].as_str())
                    .filter(|n| !n.trim().is_empty())
                {
                    db.execute(
                        "UPDATE ado_pipelines SET name = ?2 WHERE id = ?1",
                        params![target.id, name.trim()],
                    )
                    .map_err(|e| e.to_string())?;
                }
                if wants_repo {
                    let repo = found.as_ref().and_then(|d| {
                        repository_of(&d["repository"], &target.organization, &target.project_name)
                    });
                    if let Some(repo) = &repo {
                        save_detected(&db, target, repo)?;
                    }
                    db.execute(
                        "UPDATE ado_pipelines SET repo_backfilled = 1 WHERE id = ?1 AND revision = ?2",
                        params![target.id, target.revision],
                    )
                    .map_err(|e| e.to_string())?;
                }
                if target.needs_default_branch {
                    db.execute(
                        "UPDATE ado_pipelines SET default_branch = COALESCE(?2, default_branch), default_branch_checked = 1, default_branch_version = ?3 WHERE id = ?1",
                        params![target.id, branch, DEFAULT_BRANCH_VERSION],
                    )
                    .map_err(|e| e.to_string())?;
                }
                Ok(())
            });
            if let Err(error) = saved {
                eprintln!("[pipeline-inbox] Could not save a pipeline's definition: {error}");
            }
        }
        let mut notices = vec![];
        let saved = db
            .lock()
            .map_err(|e| e.to_string())
            .and_then(|db| match &result {
                Ok((runs, covered)) => apply_runs_on(
                    &db,
                    session_root,
                    target,
                    runs,
                    covered.as_deref(),
                    &local_day(),
                    &mut notices,
                ),
                Err(error) => record_error(&db, target, error).map(|_| vec![]),
            });
        crate::pipelines::announce(notices);
        match saved {
            Ok(started) => {
                for run in &started {
                    crate::pipelines::kick(run);
                }
            }
            Err(error) => eprintln!("[pipeline-inbox] Could not save check: {error}"),
        }
        // A failure-report pipeline's new failed runs learn their failing step
        // (ADR 045); other pipelines never have one waiting.
        if let Ok(http) = http {
            crate::pipeline_digest::fetch_steps(db, http, target, local_day);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::ado_monitor::tests::{db, run, thread, thread_of, watch};
    use crate::ado_monitor::Mode;
    use serde_json::json;
    use std::cell::RefCell;
    use std::path::Path;

    /// Serves canned JSON by URL path, and records what was asked.
    struct Stub {
        routes: Vec<(&'static str, Result<serde_json::Value, String>)>,
        asked: RefCell<Vec<String>>,
    }
    impl Stub {
        fn new(routes: Vec<(&'static str, Result<serde_json::Value, String>)>) -> Self {
            Self {
                routes,
                asked: RefCell::new(Vec::new()),
            }
        }
    }
    impl JsonTransport for Stub {
        fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String> {
            self.asked.borrow_mut().push(url.to_string());
            self.routes
                .iter()
                .find(|(path, _)| url.path().ends_with(path))
                .map(|(_, v)| v.clone())
                .unwrap_or_else(|| Err(format!("ADO returned HTTP 404. ({})", url.path())))
        }
    }

    fn definition(id: u64, name: &str) -> serde_json::Value {
        json!({"id": id, "name": name, "project": {"id": "proj-guid", "name": "SCC"}})
    }

    fn azure(project: &str, name: &str) -> AdoRepoRef {
        AdoRepoRef {
            id: format!("{name}-guid"),
            kind: "azure".into(),
            organization: "skype".into(),
            project: project.into(),
            name: name.into(),
        }
    }

    fn workstreams_repo(db: &Connection, id: &str, name: &str, remote: Option<&str>) {
        db.execute(
            "INSERT INTO projects (id, name, directory, git_remote, created_at, updated_at) VALUES (?1, ?2, '/x', ?3, 'now', 'now')",
            params![id, name, remote],
        )
        .unwrap();
    }

    #[test]
    fn reads_a_pipelines_repository_from_ado_in_every_form() {
        let r = |v: serde_json::Value| repository_of(&v, "skype", "SCC");
        let want = azure("SCC", "media_components");
        assert_eq!(
            r(
                json!({"id": "media_components-guid", "type": "TfsGit", "name": "media_components",
                "url": "https://dev.azure.com/skype/SCC/_git/media_components"})
            ),
            Some(want.clone())
        );
        assert_eq!(
            r(json!({"id": "media_components-guid", "type": "TfsGit", "name": "media_components"})),
            Some(want.clone()),
            "no URL: the pipeline's organization and project"
        );
        let other = r(json!({"id": "g", "type": "TfsGit", "name": "x",
            "url": "https://skype.visualstudio.com/Other%20Proj/_git/lib"}))
        .unwrap();
        assert_eq!(
            (other.project.as_str(), other.name.as_str()),
            ("Other Proj", "lib")
        );
        let gh = r(
            json!({"id": "Org/Tool", "type": "GitHub", "name": "Org/Tool",
            "url": "https://github.com/Org/Tool.git"}),
        )
        .unwrap();
        assert_eq!(
            (gh.kind.as_str(), gh.name.as_str(), gh.display()),
            ("github", "Org/Tool", "Org/Tool".to_string())
        );
        assert_eq!(r(json!({})), None);
        assert_eq!(r(json!({"type": "TfsGit"})), None);
        assert_eq!(want.display(), "SCC/media_components");
    }

    #[test]
    fn matches_remotes_in_any_form_and_never_by_folder_name() {
        let key = azure("SCC", "Media_Components").key();
        for remote in [
            "https://dev.azure.com/skype/SCC/_git/media_components",
            "https://skype@dev.azure.com/skype/scc/_git/media_components",
            "https://skype.visualstudio.com/SCC/_git/media_components",
            "git@ssh.dev.azure.com:v3/skype/SCC/media_components",
        ] {
            assert_eq!(
                remote_key(remote).as_deref(),
                Some(key.as_str()),
                "{remote}"
            );
        }
        let gh = AdoRepoRef {
            id: "Org/Tool".into(),
            kind: "github".into(),
            organization: String::new(),
            project: String::new(),
            name: "Org/Tool".into(),
        };
        for remote in [
            "https://github.com/org/tool.git",
            "git@github.com:Org/Tool.git",
            "https://github.com/Org/Tool",
        ] {
            assert_eq!(
                remote_key(remote).as_deref(),
                Some(gh.key().as_str()),
                "{remote}"
            );
        }
        assert_eq!(remote_key("/Users/me/media_components"), None);
    }

    fn check(db: &std::sync::Mutex<Connection>, http: Result<&dyn JsonTransport, &str>) {
        let all = targets(&db.lock().unwrap()).unwrap();
        check_all(db, Path::new("/nonexistent"), http, &all);
    }

    #[test]
    fn the_default_branch_is_the_repositorys_not_the_pipelines() {
        let mut def = definition(35166, "engAIne - IcM Investigation Telemetry");
        def["repository"] = json!({"id": "engaine-guid", "type": "TfsGit", "name": "engaine",
            "defaultBranch": "refs/heads/users/alejandroe/icm-run-telemetry-mvp"});
        let stub = Stub::new(vec![(
            "/_apis/git/repositories/engaine-guid",
            Ok(
                json!({"id": "engaine-guid", "name": "engaine", "defaultBranch": "refs/heads/main"}),
            ),
        )]);
        assert_eq!(
            default_branch_of(&stub, "skype", "SCC", &def).as_deref(),
            Some("main")
        );
        // Without the repository (not Azure Repos, or not readable) the pipeline's own branch is kept.
        let none = Stub::new(vec![]);
        assert_eq!(
            default_branch_of(&none, "skype", "SCC", &def).as_deref(),
            Some("users/alejandroe/icm-run-telemetry-mvp")
        );
    }

    /// A new thread's pipeline: its definition is read once, for its name,
    /// its repository and its default branch; then one request a check.
    #[test]
    fn a_new_pipelines_definition_is_read_once_for_its_name_repo_and_default_branch() {
        let db = db();
        thread(&db, 33995, "My watch", &[]);
        let mut def = definition(33995, "Agency NgcServer Update");
        def["repository"] = json!({"id": "mc-guid", "type": "TfsGit", "name": "media_components",
            "defaultBranch": "refs/heads/master"});
        let stub = Stub::new(vec![
            ("/_apis/build/builds", Ok(json!({"value": []}))),
            ("/_apis/build/definitions/33995", Ok(def)),
        ]);
        let shared = std::sync::Mutex::new(db);
        check(&shared, Ok(&stub));
        {
            let db = shared.lock().unwrap();
            let row = &list(&db).unwrap()[0];
            assert_eq!(row.name, "Agency NgcServer Update");
            assert_eq!(
                row.ado_repo.as_ref().map(|r| r.name.as_str()),
                Some("media_components")
            );
            assert_eq!(
                row.default_branch.as_deref(),
                Some("master"),
                "the fallback: no repository read"
            );
            assert_eq!(row.threads.len(), 1);
        }
        let asked = stub.asked.borrow().len();
        check(&shared, Ok(&stub));
        assert_eq!(
            stub.asked.borrow().len(),
            asked + 1,
            "then one request a check"
        );
    }

    #[test]
    fn reads_finished_runs_from_the_build_api() {
        let stub = Stub::new(vec![(
            "/_apis/build/builds",
            Ok(json!({"value": [
                {"id": 9, "buildNumber": "20261026.3", "result": "failed", "status": "completed",
                 "sourceBranch": "refs/heads/main", "reason": "schedule", "finishTime": "2026-10-26T08:10:44.2179804Z",
                 "requestedFor": {"displayName": "Microsoft.VisualStudio.Services.TFS"}},
                {"id": 8, "buildNumber": "8", "result": "succeeded", "sourceBranch": "refs/pull/12/merge",
                 "reason": "manual", "finishTime": "2026-10-25T08:00:00Z", "requestedFor": {"displayName": "Ana"}},
                {"id": 7, "buildNumber": "7", "result": "failed", "sourceBranch": "refs/heads/dev", "reason": "individualCI", "finishTime": "2026-10-24T08:00:00Z"},
                {"id": 6, "buildNumber": "6", "result": "failed", "sourceBranch": "refs/heads/dev", "reason": "pullRequest", "finishTime": "2026-10-23T08:00:00Z"},
                {"id": 5, "buildNumber": "5", "sourceBranch": "refs/heads/dev", "reason": "manual"}
            ]})),
        )]);
        let db = db();
        let id = watch(&db, 33995, "p", Mode::Failures);
        let target = crate::ado_monitor::tests::target(&db, &id);
        let runs = fetch_runs(&stub, &target).unwrap();
        assert_eq!(
            runs.iter()
                .map(|r| (r.id, r.branch.as_str(), r.trigger.as_str()))
                .collect::<Vec<_>>(),
            vec![
                (9, "main", "Scheduled"),
                (8, "refs/pull/12/merge", "Manual · Ana"),
                (7, "dev", "CI"),
                (6, "dev", "PR"),
            ]
        );
        let asked = stub.asked.borrow()[0].clone();
        assert!(
            asked.starts_with("https://dev.azure.com/skype/SCC/_apis/build/builds?"),
            "{asked}"
        );
        for part in [
            "definitions=33995",
            "statusFilter=completed",
            "queryOrder=finishTimeDescending",
        ] {
            assert!(asked.contains(part), "{asked}");
        }
    }

    /// AT-1: two threads on one pipeline and one on another: one list
    /// request per watched pipeline, not per thread.
    #[test]
    fn each_watched_pipeline_is_polled_once_whatever_its_threads() {
        let db = db();
        watch(&db, 1, "X", Mode::Failures);
        thread(&db, 1, "X too", &[("mode", "failure_report")]);
        watch(&db, 2, "Y", Mode::Failures);
        let stub = Stub::new(vec![("/_apis/build/builds", Ok(json!({"value": []})))]);
        let shared = std::sync::Mutex::new(db);
        check(&shared, Ok(&stub));
        let lists = stub
            .asked
            .borrow()
            .iter()
            .filter(|u| u.contains("/_apis/build/builds?"))
            .count();
        assert_eq!(lists, 2);
    }

    #[test]
    fn the_newest_run_is_chosen_by_time_not_by_text_and_a_stale_target_writes_nothing() {
        let conn = db();
        let id = watch(&conn, 1, "p", Mode::Failures);
        crate::ado_monitor::tests::apply(
            &conn,
            &id,
            &[
                run(1, "failed", "2026-10-26T08:00:00Z"),
                run(2, "succeeded", "2026-10-26T08:00:00.1Z"),
                run(3, "canceled", "2026-10-26T07:59:59.9999999Z"),
            ],
        );
        assert_eq!(
            list(&conn).unwrap()[0].last_result.as_deref(),
            Some("succeeded")
        );
        let target = crate::ado_monitor::tests::target(&conn, &id);
        let before = items(&conn).unwrap().len();
        conn.execute("UPDATE ado_pipelines SET revision = revision + 1", [])
            .unwrap();
        apply_runs_on(
            &conn,
            Path::new("/nonexistent"),
            &target,
            &[run(4, "failed", "2026-10-27T08:00:00Z")],
            None,
            "2026-10-27",
            &mut vec![],
        )
        .unwrap();
        record_error(&conn, &target, "boom").unwrap();
        assert_eq!(items(&conn).unwrap().len(), before);
        assert!(list(&conn).unwrap()[0].error.is_none());
    }

    #[test]
    fn notifications_carry_the_pipelines_repo() {
        let db = db();
        workstreams_repo(
            &db,
            "r1",
            "Media",
            Some("https://dev.azure.com/skype/SCC/_git/media_components"),
        );
        let id = watch(&db, 1, "p", Mode::Failures);
        db.execute(
            "UPDATE ado_pipelines SET ado_repo=?1",
            [serde_json::to_string(&azure("SCC", "media_components")).unwrap()],
        )
        .unwrap();
        crate::ado_monitor::tests::apply(&db, &id, &[run(1, "failed", "2026-10-26T08:00:00Z")]);
        let item = &items(&db).unwrap()[0];
        assert_eq!(item.repo.as_deref(), Some("Media"));
        assert_eq!(
            repos_matching(
                &db,
                Some(serde_json::to_string(&azure("SCC", "media_components")).unwrap())
            )
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect::<Vec<_>>(),
            ["r1"]
        );
        assert!(set_read(&db, &item.id, true).unwrap());
        assert!(items(&db).unwrap()[0].is_read);
        assert_eq!(thread_of(&db, &id).len(), 36);
    }

    #[test]
    fn one_failing_pipeline_does_not_stop_the_others() {
        let conn = db();
        watch(&conn, 1, "broken", Mode::Failures);
        watch(&conn, 2, "fine", Mode::Failures);
        let stub = Stub::new(vec![(
            "/_apis/build/builds",
            Ok(json!({"value": [
                {"id": 21, "buildNumber": "21", "result": "failed", "sourceBranch": "refs/heads/main", "reason": "schedule", "finishTime": "2026-10-26T08:00:00Z"}
            ]})),
        )]);
        struct Picky<'a>(&'a Stub);
        impl JsonTransport for Picky<'_> {
            fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String> {
                if url.query().unwrap_or("").contains("definitions=1&") {
                    return Err(
                        "ADO connection failed or timed out. Check your network and VPN.".into(),
                    );
                }
                self.0.get(url)
            }
        }
        let shared = std::sync::Mutex::new(conn);
        check(&shared, Ok(&Picky(&stub)));
        {
            let conn = shared.lock().unwrap();
            let rows = list(&conn).unwrap();
            let broken = rows.iter().find(|p| p.name == "broken").unwrap();
            let fine = rows.iter().find(|p| p.name == "fine").unwrap();
            assert!(broken.error.as_deref().unwrap().contains("timed out"));
            assert!(fine.error.is_none());
            assert_eq!(
                items(&conn)
                    .unwrap()
                    .into_iter()
                    .map(|i| (i.pipeline_name, i.run_id))
                    .collect::<Vec<_>>(),
                [("fine".to_string(), 21)]
            );
        }
        // Without a token, every pipeline shows why.
        check(&shared, Err("Azure CLI authentication failed. Install az and run az login for your ADO account."));
        let conn = shared.lock().unwrap();
        assert!(list(&conn).unwrap().iter().all(|p| p
            .error
            .as_deref()
            .unwrap_or("")
            .contains("az login")));
    }
}
