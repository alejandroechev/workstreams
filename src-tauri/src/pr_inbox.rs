use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug)]
pub struct AdoRepo {
    organization: String,
    project: String,
    repository: String,
}

impl AdoRepo {
    pub fn parse(remote: &str) -> Result<Self, String> {
        let remote = remote.trim();
        let ssh = remote
            .strip_prefix("git@ssh.dev.azure.com:v3/")
            .or_else(|| remote.strip_prefix("ssh://git@ssh.dev.azure.com/v3/"));
        let parts: Vec<String>;
        if let Some(path) = ssh {
            parts = path
                .split('/')
                .map(crate::pull_requests::percent_decode)
                .collect();
        } else {
            let url =
                reqwest::Url::parse(remote).map_err(|_| "A valid ADO clone URL is required")?;
            if url.scheme() != "https"
                || url.port().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return Err("Use an HTTPS or SSH Azure DevOps clone URL".into());
            }
            let path: Vec<_> = url
                .path()
                .trim_end_matches('/')
                .trim_start_matches('/')
                .split('/')
                .map(crate::pull_requests::percent_decode)
                .collect();
            let host = url.host_str().unwrap_or("");
            parts = if host == "dev.azure.com" && path.len() == 4 && path[2] == "_git" {
                vec![path[0].clone(), path[1].clone(), path[3].clone()]
            } else if let Some(org) = host.strip_suffix(".visualstudio.com") {
                if org.contains('.') || path.len() != 3 || path[1] != "_git" {
                    return Err("Unsupported Azure DevOps clone URL".into());
                }
                vec![org.into(), path[0].clone(), path[2].clone()]
            } else {
                return Err(
                    "PR notifications currently support Azure DevOps repositories only".into(),
                );
            };
        }
        if parts.len() != 3
            || parts.iter().any(|s| {
                s.is_empty()
                    || s == "."
                    || s == ".."
                    || s.contains(['/', '\\'])
                    || s.chars().any(char::is_control)
            })
        {
            return Err("Invalid Azure DevOps organization, project, or repository".into());
        }
        Ok(Self {
            organization: parts[0].clone(),
            project: parts[1].clone(),
            repository: parts[2].clone(),
        })
    }

    /// Organization, project and repository, as the remote names them.
    pub fn parts(&self) -> (&str, &str, &str) {
        (&self.organization, &self.project, &self.repository)
    }

    pub(super) fn url(&self, segments: &[&str]) -> reqwest::Url {
        let mut url = reqwest::Url::parse("https://dev.azure.com/").expect("constant URL");
        url.path_segments_mut()
            .expect("HTTPS base")
            .pop_if_empty()
            .push(&self.organization)
            .extend(segments.iter().copied());
        url
    }

    pub fn web_url(&self, id: u64) -> String {
        self.url(&[
            &self.project,
            "_git",
            &self.repository,
            "pullrequest",
            &id.to_string(),
        ])
        .to_string()
    }
}

/// A repository the poller checks: one with a PR reviews thread watching it
/// (monitors as pipelines). Several threads on one repo widen its mode.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub project_id: String,
    pub remote: String,
    pub mode: WatchMode,
}

/// The event source PR events are delivered to threads as; the subject is the
/// repository's project id.
pub const SOURCE: &str = "pr_event";

/// Which pull requests a repository is watched for.
///
/// Stored as text rather than a pair of booleans because the roles are not
/// independent in the UI -- "off" is a mode, not an unchecked pair -- and
/// because each role keeps its own silent baseline, so widening a repo has to
/// be a legible transition rather than an inferred one.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WatchMode {
    Off,
    Reviewer,
    Author,
    Both,
}

impl WatchMode {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "off" | "none" | "" => Ok(Self::Off),
            "reviewer" => Ok(Self::Reviewer),
            "author" | "authored" => Ok(Self::Author),
            "both" | "all" => Ok(Self::Both),
            other => Err(format!(
                "Unknown watch mode '{other}'; expected off, reviewer, author or both"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Reviewer => "reviewer",
            Self::Author => "author",
            Self::Both => "both",
        }
    }

    pub fn watches(self, role: PrRole) -> bool {
        matches!(
            (self, role),
            (Self::Both, _) | (Self::Reviewer, PrRole::Reviewer) | (Self::Author, PrRole::Author)
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrRole {
    Reviewer,
    Author,
}

impl PrRole {
    fn as_str(self) -> &'static str {
        match self {
            Self::Reviewer => "reviewer",
            Self::Author => "author",
        }
    }
}

/// One pull request as observed in a single poll.
///
/// `deep` is absent when the pass did not spend requests on this PR -- either
/// it fell outside the deep-poll cap or it is no longer active. An absent
/// `deep` leaves the stored comment/vote/policy watermarks untouched, so a
/// skipped pass delays notifications rather than losing them.
#[derive(Clone, Debug)]
pub struct WatchedPr {
    pub id: u64,
    pub title: String,
    pub author: String,
    pub role: PrRole,
    /// One of mine that also names me as a reviewer: threads watching either
    /// role get its events.
    pub also_reviewer: bool,
    pub status: String,
    pub deep: Option<PrDetail>,
}

impl WatchedPr {
    fn roles(&self) -> Vec<PrRole> {
        let mut roles = vec![self.role];
        if self.also_reviewer && self.role != PrRole::Reviewer {
            roles.push(PrRole::Reviewer);
        }
        roles
    }
}

#[derive(Clone, Debug, Default)]
pub struct PrDetail {
    pub comments: Vec<PrComment>,
    pub votes: Vec<PrVote>,
    pub policies: Vec<PrPolicy>,
}

#[derive(Clone, Debug)]
pub struct PrComment {
    pub thread_id: i64,
    pub id: i64,
    /// ADO comment ids restart at 1 inside every thread, so the watermark that
    /// separates "already seen" from "new" has to be the publication time.
    pub published_at: String,
    pub author_id: String,
    pub author: String,
    pub text: String,
    /// ADO writes vote changes, pushes and policy prose into the same thread
    /// list as human discussion. Those are reported through their own events.
    pub is_system: bool,
    /// When the comment's thread is resolved (fixed, closed, won't fix, by
    /// design): the thread's last update, which is when it was resolved.
    pub thread_resolved_at: Option<String>,
}

/// A thread resolved this soon after a comment was posted was never meant to
/// need anyone: AI reviewers post "no feedback" and close it straight away.
const CLOSED_QUICKLY_SECS: i64 = 60;

fn is_resolved_status(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "fixed" | "closed" | "wontfix" | "bydesign"
    )
}

/// Seconds since the epoch for ADO's `2026-01-02T10:00:00.1234567Z` (UTC).
fn epoch_secs(timestamp: &str) -> Option<i64> {
    let t = timestamp.trim().trim_end_matches('Z');
    let (date, time) = t.split_once('T')?;
    let mut d = date.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let time = time.split('.').next()?;
    let mut tt = time.split(':').map(|p| p.parse::<i64>().ok());
    let (hh, mm, ss) = (tt.next()??, tt.next()??, tt.next()??);
    // Days from civil (Howard Hinnant).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3_600 + mm * 60 + ss)
}

/// Whether a comment's thread was resolved within the grace after it was posted.
fn closed_within_grace(published_at: &str, resolved_at: Option<&str>) -> bool {
    match (epoch_secs(published_at), resolved_at.and_then(epoch_secs)) {
        (Some(posted), Some(resolved)) => (0..=CLOSED_QUICKLY_SECS).contains(&(resolved - posted)),
        _ => false,
    }
}

#[derive(Clone, Debug)]
pub struct PrVote {
    pub reviewer_id: String,
    pub reviewer: String,
    /// ADO scale: 10 approved, 5 approved with suggestions, 0 none,
    /// -5 waiting for author, -10 rejected.
    pub vote: i64,
}

#[derive(Clone, Debug)]
pub struct PrPolicy {
    pub id: String,
    pub name: String,
    pub status: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct InboxItem {
    pub id: String,
    pub project_id: String,
    pub repo_name: String,
    pub pr_id: u64,
    pub kind: String,
    pub title: String,
    pub author: String,
    pub summary: String,
    pub url: String,
    pub is_read: bool,
    pub discovered_at: String,
    /// What a mute rule matches on, besides `kind`: the gate name, reviewer,
    /// comment author, or (for assignments and closures) the PR author.
    pub subject: String,
    /// The gate status, vote value or closure state; empty when the kind has none.
    pub outcome: String,
}

/// "Stop telling me about events like this" (ADR 036), now a mute in the
/// repo's PR reviews threads' settings (`key`, until it is lifted there).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct MuteRule {
    pub kind: String,
    pub subject: String,
    pub outcome: String,
    pub key: String,
    pub workstream_ids: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct RepoStatus {
    pub project_id: String,
    pub repo_name: String,
    /// A PR reviews thread watches it now.
    pub enabled: bool,
    pub mode: WatchMode,
    pub last_checked: Option<String>,
    pub error: Option<String>,
    /// The PR reviews thread it is configured in, if any.
    #[serde(default)]
    pub workstream_id: Option<String>,
}

/// Why one of the Inbox's sources isn't working; the others go on.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct InboxProblem {
    pub source: String,
    pub message: String,
}

const PROBLEM_KEY: &str = "monitors.problem.";

/// Keeps (or, with None, clears) what is wrong with a source, at one point of
/// its work (`at`: its migration, its poll), for the Inbox to show.
pub fn note_problem(db: &Connection, source: &str, at: &str, message: Option<&str>) {
    let key = format!("{PROBLEM_KEY}{at}.{source}");
    let saved = match message {
        Some(message) => db.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value IS NOT excluded.value",
            [&key, message],
        ),
        None => db.execute("DELETE FROM settings WHERE key=?1", [&key]),
    };
    if let Err(error) = saved {
        eprintln!("[inbox] couldn't note a problem of {source}: {error}");
    }
}

fn problems(db: &Connection) -> Result<Vec<InboxProblem>, String> {
    db.prepare("SELECT key, value FROM settings WHERE substr(key, 1, length(?1))=?1 ORDER BY key")
        .and_then(|mut s| {
            s.query_map([PROBLEM_KEY], |r| {
                let key: String = r.get(0)?;
                Ok(InboxProblem {
                    source: key.rsplit('.').next().unwrap_or_default().to_string(),
                    message: r.get(1)?,
                })
            })?
            .collect()
        })
        .map_err(|e| e.to_string())
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct InboxSnapshot {
    /// The sources that aren't working, with why.
    #[serde(default)]
    pub problems: Vec<InboxProblem>,
    pub items: Vec<InboxItem>,
    pub repos: Vec<RepoStatus>,
    /// Pipelines ADO pipeline watch threads watch, as the poller last saw
    /// them, and the failed runs threads with triage off keep (ADR 038).
    #[serde(default)]
    pub pipelines: Vec<crate::pipeline_inbox::PipelineStatus>,
    #[serde(default)]
    pub pipeline_items: Vec<crate::pipeline_inbox::PipelineItem>,
    /// Messages agents sent (ADR 041).
    #[serde(default)]
    pub agent_messages: Vec<crate::inbox_messages::AgentMessage>,
    /// Failure reports a thread with triage off took (ADR 045, ADR 047).
    #[serde(default)]
    pub pipeline_digests: Vec<crate::pipeline_digest::PipelineDigest>,
    /// Triages that found an issue or couldn't decide, from ADO pipeline
    /// watch threads (and old headless ones, ADR 047).
    #[serde(default)]
    pub pipeline_triages: Vec<crate::pipeline_triage::TriageEntry>,
    /// Mute all (ADR 045).
    #[serde(default)]
    pub mute: crate::inbox_mute::MuteState,
}

/// Which pull requests a thread watches: its `watch` input, else both roles
/// (as when the event was picked for a template without a trigger).
fn watch_of(p: &crate::pipelines::Pipeline) -> WatchMode {
    p.config
        .source_input("watch")
        .map(|m| WatchMode::parse(m).unwrap_or(WatchMode::Both))
        .unwrap_or(WatchMode::Both)
}

/// The PR reviews threads that watch now (On an event of `pr_event`, not
/// paused, not archived): (thread, repository, watch mode).
pub fn threads(db: &Connection) -> Result<Vec<(String, String, WatchMode)>, String> {
    let mut found = vec![];
    for p in crate::pipelines::pipelines(db)? {
        let Some(trigger) = p.config.trigger.as_ref().filter(|t| t.source == SOURCE) else {
            continue;
        };
        if p.paused || trigger.subject.trim().is_empty() {
            continue;
        }
        let archived: bool = db
            .query_row(
                "SELECT status = 'archived' FROM workstreams WHERE id = ?1",
                [&p.workstream_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(true);
        if archived {
            continue;
        }
        let mode = watch_of(&p);
        found.push((p.workstream_id, trigger.subject.clone(), mode));
    }
    Ok(found)
}

/// The repositories to poll: each one a PR reviews thread watches, once.
pub fn targets(db: &Connection) -> Result<Vec<Target>, String> {
    let mut by_project: std::collections::BTreeMap<String, WatchMode> = Default::default();
    for (_, project, mode) in threads(db)? {
        if mode == WatchMode::Off {
            continue;
        }
        let widened = match by_project.get(&project) {
            Some(old) if *old != mode => WatchMode::Both,
            _ => mode,
        };
        by_project.insert(project, widened);
    }
    let mut found = vec![];
    for (project_id, mode) in by_project {
        let remote: Option<String> = db
            .query_row(
                "SELECT COALESCE(git_remote,'') FROM projects WHERE id=?1",
                [&project_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(remote) = remote {
            found.push(Target {
                project_id,
                remote,
                mode,
            });
        }
    }
    Ok(found)
}

/// A PR reviews thread was made, paused, resumed, archived, restored, or its
/// trigger, repository or roles changed at `at`, in the caller's transaction:
/// it takes only what happens from then on in the roles it didn't watch
/// before (`pr_watchers`). Other threads on the repository keep theirs.
pub fn watch_changed(db: &Connection, workstream: &str, at: &str) -> Result<(), String> {
    let err = |e: rusqlite::Error| e.to_string();
    let now = threads(db)?
        .into_iter()
        .find(|(ws, _, mode)| ws == workstream && *mode != WatchMode::Off);
    let Some((_, project, mode)) = now else {
        return db
            .execute(
                "DELETE FROM pr_watchers WHERE workstream_id=?1",
                [workstream],
            )
            .map(|_| ())
            .map_err(err);
    };
    let before: Option<(String, WatchMode, WatchedSince)> = db
        .query_row(
            "SELECT project_id, mode, reviewer_since, author_since FROM pr_watchers WHERE workstream_id=?1",
            [workstream],
            |r| {
                Ok((
                    r.get(0)?,
                    WatchMode::parse(&r.get::<_, String>(1)?).unwrap_or(WatchMode::Off),
                    WatchedSince {
                        reviewer: r.get(2)?,
                        author: r.get(3)?,
                    },
                ))
            },
        )
        .optional()
        .map_err(err)?;
    let since = |role: PrRole| match &before {
        Some((old, watched, since)) if *old == project && watched.watches(role) => {
            since.of(role).map(str::to_string)
        }
        _ => Some(at.to_string()),
    };
    db.execute(
        "INSERT OR REPLACE INTO pr_watchers (workstream_id, project_id, mode, reviewer_since, author_since)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            workstream,
            project,
            mode.as_str(),
            since(PrRole::Reviewer),
            since(PrRole::Author)
        ],
    )
    .map(|_| ())
    .map_err(err)
}

/// Since when a thread watches each role; None: from before this was kept.
#[derive(Default)]
struct WatchedSince {
    reviewer: Option<String>,
    author: Option<String>,
}

impl WatchedSince {
    fn of(&self, role: PrRole) -> Option<&str> {
        match role {
            PrRole::Reviewer => self.reviewer.as_deref(),
            PrRole::Author => self.author.as_deref(),
        }
    }
}

fn watched_since(
    db: &Connection,
) -> Result<std::collections::HashMap<String, WatchedSince>, String> {
    db.prepare("SELECT workstream_id, reviewer_since, author_since FROM pr_watchers")
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok((
                    r.get(0)?,
                    WatchedSince {
                        reviewer: r.get(1)?,
                        author: r.get(2)?,
                    },
                ))
            })?
            .collect()
        })
        .map_err(|e| e.to_string())
}

/// A poll's result is kept only while its repo is still watched as it was.
fn still_current(db: &Connection, target: &Target) -> Result<bool, String> {
    Ok(targets(db)?.contains(target))
}

/// Which PRs this repo is already following, for the current account.
///
/// Read before the network pass so the provider can tell a PR that was merged
/// from one that merely fell out of the active search.
pub fn watching(db: &Connection, target: &Target) -> Result<Vec<u64>, String> {
    let mut stmt = db
        .prepare(
            "SELECT s.pr_id FROM pr_inbox_seen s JOIN pr_inbox_state c ON c.project_id=s.project_id
        WHERE s.project_id=?1 AND s.identity=c.current_identity AND s.source=c.current_source
        AND s.pr_status='active' ORDER BY s.pr_id DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([&target.project_id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// State carried between polls for a single watched PR.
struct StoredPr {
    deep_synced: bool,
    status: String,
    comment_watermark: String,
    votes: std::collections::BTreeMap<String, i64>,
    policies: std::collections::BTreeMap<String, String>,
    last_seen: Option<String>,
    last_deep: Option<String>,
}

fn decode_map<V: serde::de::DeserializeOwned + Ord>(
    raw: &str,
) -> std::collections::BTreeMap<String, V> {
    serde_json::from_str(raw).unwrap_or_default()
}

/// One event a poll found, before its repo's threads decide on it.
#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub project_id: String,
    pub source: String,
    pub identity: String,
    pub pr_id: u64,
    pub kind: String,
    pub dedupe_key: String,
    pub title: String,
    pub author: String,
    pub summary: String,
    pub url: String,
    pub subject: String,
    pub outcome: String,
    pub is_read: bool,
    /// What the PR is to me: a thread takes only the roles it watches.
    pub roles: Vec<PrRole>,
    /// It happened after this: a comment's own time, else when what changed
    /// was last read.
    pub after: Option<String>,
}

impl Found {
    /// Whether it happened while a thread that watches since `since` did. What
    /// has no time of its own, and may be from before, isn't.
    fn while_watched(&self, since: Option<&str>) -> bool {
        let time = |at: Option<&str>| at.and_then(crate::pipeline_digest::parse_time);
        match (time(self.after.as_deref()), time(since)) {
            (Some(after), Some(since)) => after > since,
            _ => true,
        }
    }

    /// The event's retention key, which a thread dedups on.
    pub fn key(&self) -> String {
        crate::inbox_retention::pr_key(
            &self.project_id,
            &self.source,
            &self.identity,
            self.pr_id,
            &self.kind,
            &self.dedupe_key,
        )
    }

    /// What a thread's mute matches it on: `kind:subject[:outcome]`.
    pub fn mute_key(&self) -> String {
        mute_key(&self.kind, &self.subject, &self.outcome)
    }
}

/// A mute rule (ADR 036) as a thread's mute key: `kind:subject`, and
/// `:outcome` when the kind has one. `vote` alone mutes every vote.
pub fn mute_key(kind: &str, subject: &str, outcome: &str) -> String {
    if outcome.is_empty() {
        format!("{kind}:{subject}")
    } else {
        format!("{kind}:{subject}:{outcome}")
    }
}

#[allow(clippy::too_many_arguments)]
fn record_event(
    tx: &Connection,
    found: &mut Vec<Found>,
    target: &Target,
    source: &str,
    identity: &str,
    pr: &WatchedPr,
    url: &str,
    kind: &str,
    dedupe_key: &str,
    summary: &str,
    rule: (&str, &str),
    after: Option<&str>,
) -> Result<(), String> {
    record_event_read(
        tx, found, target, source, identity, pr, url, kind, dedupe_key, summary, rule, after,
        false, false,
    )
}

/// As [`record_event`], recording the event already read when `is_read`.
#[allow(clippy::too_many_arguments)]
fn record_event_read(
    tx: &Connection,
    found: &mut Vec<Found>,
    target: &Target,
    source: &str,
    identity: &str,
    pr: &WatchedPr,
    url: &str,
    kind: &str,
    dedupe_key: &str,
    summary: &str,
    rule: (&str, &str),
    after: Option<&str>,
    is_read: bool,
    all_muted: bool,
) -> Result<(), String> {
    let (subject, outcome) = rule;
    // Mute all, resolved once per snapshot by the caller (ADR 045).
    if all_muted {
        return Ok(());
    }
    // An expired event is not reported again (ADR 041).
    let key = crate::inbox_retention::pr_key(
        &target.project_id,
        source,
        identity,
        pr.id,
        kind,
        dedupe_key,
    );
    if crate::inbox_retention::tombstoned(tx, &key)? {
        return Ok(());
    }
    found.push(Found {
        project_id: target.project_id.clone(),
        source: source.to_string(),
        identity: identity.to_string(),
        pr_id: pr.id,
        kind: kind.to_string(),
        dedupe_key: dedupe_key.to_string(),
        title: pr.title.clone(),
        author: pr.author.clone(),
        summary: summary.to_string(),
        url: url.to_string(),
        subject: subject.to_string(),
        outcome: outcome.to_string(),
        is_read,
        roles: pr.roles(),
        after: after.map(str::to_string),
    });
    Ok(())
}

/// Queues the events a poll found, as one batch, for their repo's PR reviews
/// threads, each as a `pr_event` (the key a thread dedups on is the event's
/// retention key), and records each in the Inbox's Pull requests section when
/// a PR reviews thread took it (one whose event was picked for its template
/// tells the user in its run): a thread takes the roles its `watch` input names, from
/// when it began to watch them (`pr_watchers`), and nothing its settings mute (`kind:subject:outcome`, see [`mute_key`]). In
/// the caller's transaction.
fn record_found(
    db: &Connection,
    found: &[Found],
) -> Result<crate::pipeline_events::Delivery, String> {
    let events: Vec<crate::pipeline_events::Event> = found
        .iter()
        .map(|f| crate::pipeline_events::Event {
            source: SOURCE.into(),
            subject: f.project_id.clone(),
            dedup_key: f.key(),
            title: format!("PR #{} {}", f.pr_id, f.title),
            payload: serde_json::json!({
                "kind": f.mute_key(),
                "event": f.kind,
                "pr": f.pr_id,
                "detail": f.summary,
                "url": f.url,
            }),
            at: crate::pipelines::now_ms(),
        })
        .collect();
    let by_key: std::collections::HashMap<String, &Found> =
        found.iter().map(|f| (f.key(), f)).collect();
    let since = watched_since(db)?;
    let delivery = crate::pipeline_events::queue_batch(db, &events, &|thread, event| {
        let watch = watch_of(thread);
        let since = since.get(&thread.workstream_id);
        by_key.get(&event.dedup_key).is_some_and(|f| {
            f.roles.iter().any(|role| {
                watch.watches(*role) && f.while_watched(since.and_then(|s| s.of(*role)))
            })
        })
    })?;
    let listing: std::collections::HashSet<String> = crate::pipelines::pipelines(db)?
        .into_iter()
        .filter(|p| p.config.template.trigger.is_some())
        .map(|p| p.workstream_id)
        .collect();
    let listed = |f: &&Found| delivery.has(f.key().trim(), |thread| listing.contains(thread));
    for f in found.iter().filter(listed) {
        db.execute(
            "INSERT INTO pr_inbox_events
            (id,project_id,source,identity,pr_id,kind,title,author,summary,url,created_at,dedupe_key,subject,outcome,is_read)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,strftime('%Y-%m-%dT%H:%M:%SZ','now'),?11,?12,?13,?14)
            ON CONFLICT(project_id,source,identity,pr_id,kind,dedupe_key) DO NOTHING",
            params![
                uuid::Uuid::new_v4().to_string(),
                f.project_id,
                f.source,
                f.identity,
                f.pr_id,
                f.kind,
                f.title,
                f.author,
                f.summary,
                f.url,
                f.dedupe_key,
                f.subject,
                f.outcome,
                f.is_read
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(delivery)
}

/// Starts what [`record_found`] queued, once it is committed. Returns the
/// runs started (the caller kicks them); each thread's Notify step tells the
/// phone.
fn start_found(
    db: &Connection,
    session_root: &std::path::Path,
    mut delivery: crate::pipeline_events::Delivery,
    notices: &mut Vec<crate::pipelines::Notice>,
) -> Vec<String> {
    if !delivery.stored.is_empty() || !delivery.seen.is_empty() {
        notices.push(crate::pipelines::Notice::Inbox);
    }
    crate::pipeline_events::start_queued(db, session_root, &mut delivery, notices);
    delivery.started
}

/// A poll's result, end to end: the state it moves ([`apply_snapshot`]) and
/// the events it found ([`record_found`]), together or not at all, so the app
/// closing in between never loses one; then the threads' runs.
pub fn apply_and_publish(
    db: &Connection,
    session_root: &std::path::Path,
    target: &Target,
    identity: &str,
    prs: &[WatchedPr],
    notices: &mut Vec<crate::pipelines::Notice>,
) -> Result<Vec<String>, String> {
    let delivery = crate::db::atomic(db, || {
        let found = apply_snapshot(db, target, identity, prs)?;
        record_found(db, &found)
    })?;
    Ok(start_found(db, session_root, delivery, notices))
}

/// Turns one poll's observations into notifications.
///
/// Silence is layered, because there are two different "first times". A role
/// baseline per (repo, account, role) stops the first successful check from
/// announcing every PR that already exists -- and because it is keyed by role,
/// switching a repo from reviewer to both does not announce the user's entire
/// back catalogue of authored PRs. A per-PR `deep_synced` flag then does the
/// same for the inside of a PR: the first time its comments, votes and gates
/// are read, they are recorded rather than reported. In the caller's transaction.
pub(crate) fn apply_snapshot(
    tx: &Connection,
    target: &Target,
    identity: &str,
    prs: &[WatchedPr],
) -> Result<Vec<Found>, String> {
    if identity.trim().is_empty() {
        return Err("ADO did not identify the acting user".into());
    }
    let repo = AdoRepo::parse(&target.remote)?;
    let source = repo.web_url(0).to_lowercase();
    let identity = identity.to_lowercase();
    let mut found = vec![];
    if !still_current(tx, target)? {
        return Ok(found);
    }
    // Mute all (ADR 045), resolved once (a mute past its end lifts here, as
    // of its end) and fixed for the whole snapshot.
    let muted = crate::inbox_mute::is_muted(tx)?;
    // When a PR was last seen (or its detail last read) before the end of a
    // mute, its transitions with no time of their own (assignments, closures,
    // votes, gates) can't be told from what happened while muted, so they are
    // recorded silently as the new baseline. A PR not seen yet goes by the
    // repo's last successful poll.
    let last_checked: Option<String> = tx
        .query_row(
            "SELECT last_checked FROM pr_inbox_state WHERE project_id=?1",
            [&target.project_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    let stale = |at: Option<&str>| -> Result<bool, String> {
        match at {
            Some(at) => crate::inbox_mute::unmuted_since(tx, at),
            None => Ok(false),
        }
    };
    let rebaseline_new = stale(last_checked.as_deref())?;
    for pr in prs {
        let url = repo.web_url(pr.id);
        let baseline: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pr_inbox_baselines
            WHERE project_id=?1 AND source=?2 AND identity=?3 AND role=?4)",
                params![target.project_id, source, identity, pr.role.as_str()],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let stored = tx
            .query_row(
                "SELECT deep_synced,pr_status,comment_watermark,votes_json,policies_json,last_seen,last_deep
                FROM pr_inbox_seen WHERE project_id=?1 AND source=?2 AND identity=?3 AND pr_id=?4",
                params![target.project_id, source, identity, pr.id],
                |r| {
                    let votes: String = r.get(3)?;
                    let policies: String = r.get(4)?;
                    Ok(StoredPr {
                        deep_synced: r.get(0)?,
                        status: r.get(1)?,
                        comment_watermark: r.get(2)?,
                        votes: decode_map(&votes),
                        policies: decode_map(&policies),
                        last_seen: r.get(5)?,
                        last_deep: r.get(6)?,
                    })
                },
            )
            .ok();

        if stored.is_none() {
            tx.execute(
                "INSERT INTO pr_inbox_seen
                (id,project_id,source,identity,pr_id,title,author,url,notified,discovered_at,role,pr_status)
                VALUES (?1,?2,?3,?4,?5,?6,?7,?8,1,strftime('%Y-%m-%dT%H:%M:%SZ','now'),?9,?10)
                ON CONFLICT(project_id,source,identity,pr_id) DO NOTHING",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    target.project_id,
                    source,
                    identity,
                    pr.id,
                    pr.title,
                    pr.author,
                    url,
                    pr.role.as_str(),
                    pr.status
                ],
            )
            .map_err(|e| e.to_string())?;
            // Only a review assignment is an arrival worth announcing. The user
            // opening their own PR is not news to them.
            if baseline && pr.role == PrRole::Reviewer && !rebaseline_new && !muted {
                record_event(
                    tx,
                    &mut found,
                    target,
                    &source,
                    &identity,
                    pr,
                    &url,
                    "assigned",
                    "",
                    "Assigned to you as reviewer",
                    (&pr.author, ""),
                    last_checked.as_deref(),
                )?;
            }
        } else {
            tx.execute(
                "UPDATE pr_inbox_seen SET title=?5,pr_status=?6 WHERE project_id=?1
                AND source=?2 AND identity=?3 AND pr_id=?4",
                params![
                    target.project_id,
                    source,
                    identity,
                    pr.id,
                    pr.title,
                    pr.status
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        let previous = stored.unwrap_or(StoredPr {
            deep_synced: false,
            status: pr.status.clone(),
            comment_watermark: String::new(),
            votes: Default::default(),
            policies: Default::default(),
            last_seen: None,
            last_deep: None,
        });
        let last_seen = previous.last_seen.as_deref().or(last_checked.as_deref());
        let last_deep = previous.last_deep.as_deref().or(last_checked.as_deref());
        let rebaseline_seen = stale(last_seen)?;
        let rebaseline_deep = stale(last_deep)?;
        tx.execute(
            "UPDATE pr_inbox_seen SET last_seen=strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE project_id=?1 AND source=?2 AND identity=?3 AND pr_id=?4",
            params![target.project_id, source, identity, pr.id],
        )
        .map_err(|e| e.to_string())?;

        if !previous.status.eq_ignore_ascii_case(&pr.status)
            && !pr.status.eq_ignore_ascii_case("active")
            && !rebaseline_seen
            && !muted
        {
            let summary = if pr.status.eq_ignore_ascii_case("completed") {
                "Pull request completed"
            } else {
                "Pull request abandoned"
            };
            let outcome = pr.status.to_ascii_lowercase();
            record_event(
                tx,
                &mut found,
                target,
                &source,
                &identity,
                pr,
                &url,
                "closed",
                &pr.status,
                summary,
                (&pr.author, &outcome),
                last_seen,
            )?;
        }

        let Some(detail) = pr.deep.as_ref() else {
            continue;
        };

        // The watermark advances past filtered entries too. Otherwise a system
        // note or the user's own reply sitting at the head of the thread would
        // be re-examined on every poll forever.
        let time = crate::pipeline_digest::parse_time;
        let watermark_time = time(&previous.comment_watermark);
        let watermark = detail
            .comments
            .iter()
            .map(|c| c.published_at.clone())
            .max_by_key(|at| time(at))
            .filter(|latest| time(latest) > watermark_time)
            .unwrap_or_else(|| previous.comment_watermark.clone());
        let votes: std::collections::BTreeMap<String, i64> = detail
            .votes
            .iter()
            .map(|v| (v.reviewer_id.to_lowercase(), v.vote))
            .collect();
        let policies: std::collections::BTreeMap<String, String> = detail
            .policies
            .iter()
            .map(|p| (p.id.clone(), p.status.clone()))
            .collect();

        if previous.deep_synced {
            for comment in &detail.comments {
                // A comment posted while muted is dropped, whenever it is seen.
                if time(&comment.published_at) > watermark_time
                    && !comment.is_system
                    && !comment.author_id.eq_ignore_ascii_case(&identity)
                    && !muted
                    && !crate::inbox_mute::was_muted_at(tx, &comment.published_at)?
                {
                    // Closed straight after posting ("no feedback" from an AI
                    // reviewer): kept, but already read, so nothing rings.
                    let closed_quickly = closed_within_grace(
                        &comment.published_at,
                        comment.thread_resolved_at.as_deref(),
                    );
                    record_event_read(
                        tx,
                        &mut found,
                        target,
                        &source,
                        &identity,
                        pr,
                        &url,
                        "comment",
                        &format!("{}:{}", comment.thread_id, comment.id),
                        &format!("{} commented: {}", comment.author, excerpt(&comment.text)),
                        (&comment.author, ""),
                        Some(&comment.published_at),
                        closed_quickly,
                        muted,
                    )?;
                }
            }
            // A check that landed between the post and the close notified;
            // once the thread shows it was closed within the grace, that
            // notification is marked read. Only recent events, so a thread
            // the user later marks unread again stays unread.
            for comment in &detail.comments {
                if comment.is_system
                    || !closed_within_grace(
                        &comment.published_at,
                        comment.thread_resolved_at.as_deref(),
                    )
                {
                    continue;
                }
                tx.execute(
                    "UPDATE pr_inbox_events SET is_read=1
                    WHERE project_id=?1 AND source=?2 AND identity=?3 AND pr_id=?4 AND kind='comment'
                    AND dedupe_key=?5 AND is_read=0
                    AND julianday(created_at) > julianday('now') - (10.0 / 1440)",
                    params![
                        target.project_id,
                        source,
                        identity,
                        pr.id,
                        format!("{}:{}", comment.thread_id, comment.id)
                    ],
                )
                .map_err(|e| e.to_string())?;
            }
            for vote in &detail.votes {
                let key = vote.reviewer_id.to_lowercase();
                if previous.votes.get(&key).copied().unwrap_or(0) == vote.vote
                    || vote.vote == 0
                    || rebaseline_deep
                    || muted
                {
                    continue;
                }
                record_event(
                    tx,
                    &mut found,
                    target,
                    &source,
                    &identity,
                    pr,
                    &url,
                    "vote",
                    &format!("{key}:{}", vote.vote),
                    &format!("{} {}", vote.reviewer, vote_label(vote.vote)),
                    (&vote.reviewer, &vote.vote.to_string()),
                    last_deep,
                )?;
            }
            for policy in &detail.policies {
                let settled = matches!(
                    policy.status.to_ascii_lowercase().as_str(),
                    "approved" | "rejected" | "broken"
                );
                if !settled
                    || previous.policies.get(&policy.id) == Some(&policy.status)
                    || rebaseline_deep
                    || muted
                {
                    continue;
                }
                record_event(
                    tx,
                    &mut found,
                    target,
                    &source,
                    &identity,
                    pr,
                    &url,
                    "policy",
                    &format!("{}:{}", policy.id, policy.status),
                    &format!("{} {}", policy.name, policy_label(&policy.status)),
                    (&policy.name, &policy.status.to_ascii_lowercase()),
                    last_deep,
                )?;
            }
        }

        tx.execute(
            "UPDATE pr_inbox_seen SET deep_synced=1,comment_watermark=?5,votes_json=?6,policies_json=?7,
            last_deep=strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE project_id=?1 AND source=?2 AND identity=?3 AND pr_id=?4",
            params![
                target.project_id,
                source,
                identity,
                pr.id,
                watermark,
                serde_json::to_string(&votes).unwrap_or_else(|_| "{}".into()),
                serde_json::to_string(&policies).unwrap_or_else(|_| "{}".into())
            ],
        )
        .map_err(|e| e.to_string())?;
    }

    for role in [PrRole::Reviewer, PrRole::Author] {
        if target.mode.watches(role) {
            tx.execute(
                "INSERT INTO pr_inbox_baselines(project_id,source,identity,role)
                VALUES (?1,?2,?3,?4) ON CONFLICT DO NOTHING",
                params![target.project_id, source, identity, role.as_str()],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.execute(
        "INSERT INTO pr_inbox_state(project_id,current_identity,current_source,last_checked,error)
        VALUES (?1,?2,?3,strftime('%Y-%m-%dT%H:%M:%fZ','now'),NULL)
        ON CONFLICT(project_id) DO UPDATE SET current_identity=excluded.current_identity,
        current_source=excluded.current_source,last_checked=excluded.last_checked,error=NULL",
        params![target.project_id, identity, source],
    )
    .map_err(|e| e.to_string())?;
    Ok(found)
}

fn vote_label(vote: i64) -> &'static str {
    match vote {
        10 => "approved",
        5 => "approved with suggestions",
        -5 => "is waiting for the author",
        -10 => "rejected the changes",
        _ => "reset their vote",
    }
}

fn policy_label(status: &str) -> &'static str {
    match status.to_ascii_lowercase().as_str() {
        "approved" => "passed",
        "rejected" => "failed",
        "broken" => "errored",
        _ => "changed",
    }
}

/// Comment bodies are unbounded Markdown; the inbox shows one line per event.
fn excerpt(text: &str) -> String {
    let flattened = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flattened.chars().count() <= 140 {
        return flattened;
    }
    let cut: String = flattened.chars().take(139).collect();
    format!("{}…", cut.trim_end())
}

pub fn record_error(db: &Connection, target: &Target, error: &str) -> Result<(), String> {
    if still_current(db, target)? {
        db.execute(
            "INSERT INTO pr_inbox_state(project_id,error) VALUES (?1,?2)
            ON CONFLICT(project_id) DO UPDATE SET error=excluded.error",
            params![target.project_id, error],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn set_read(db: &Connection, id: &str, is_read: bool) -> Result<(), String> {
    if crate::pipeline_inbox::set_read(db, id, is_read)?
        || crate::inbox_messages::set_read(db, id, is_read)?
    {
        return Ok(());
    }
    let changed = db
        .execute(
            "UPDATE pr_inbox_events SET is_read=?2 WHERE id=?1",
            params![id, is_read],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err("Notification not found".into());
    }
    Ok(())
}

/// The PR reviews threads of a repository, paused ones too (not archived).
fn repo_threads(db: &Connection, project_id: &str) -> Result<Vec<String>, String> {
    let mut found = vec![];
    for p in crate::pipelines::pipelines(db)? {
        let on_repo = p
            .config
            .template
            .trigger
            .as_ref()
            .is_some_and(|t| t.event == SOURCE)
            && p.config
                .trigger
                .as_ref()
                .is_some_and(|t| t.subject == project_id);
        let archived: bool = db
            .query_row(
                "SELECT status = 'archived' FROM workstreams WHERE id = ?1",
                [&p.workstream_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(true);
        if on_repo && !archived {
            found.push(p.workstream_id);
        }
    }
    Ok(found)
}

pub const NO_THREAD: &str = "No PR reviews thread watches this repository: start one from the PR reviews template (pipeline.start template=pr-reviews).";

/// "Stop tracking" an event: mutes every event like it (ADR 036) in its
/// repo's PR reviews threads' settings, until lifted there, and marks the
/// ones like it already in that repo's inbox read.
pub fn mute(db: &Connection, event_id: &str) -> Result<MuteRule, String> {
    let (project_id, kind, subject, outcome): (String, String, String, String) = db
        .query_row(
            "SELECT project_id,kind,subject,outcome FROM pr_inbox_events WHERE id=?1",
            [event_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|_| "Notification not found".to_string())?;
    if subject.is_empty() {
        return Err(
            "This notification cannot be muted: it does not say who or what it is about".into(),
        );
    }
    let threads = repo_threads(db, &project_id)?;
    if threads.is_empty() {
        return Err(NO_THREAD.into());
    }
    let key = mute_key(&kind, &subject, &outcome);
    for workstream in &threads {
        let Some(p) = crate::pipelines::pipeline(db, workstream)? else {
            continue;
        };
        let mut config = p.config;
        config
            .mutes
            .insert(key.clone(), crate::pipeline_templates::FOREVER);
        crate::pipelines::set_config(db, workstream, &config)?;
    }
    db.execute(
        "UPDATE pr_inbox_events SET is_read=1
        WHERE project_id=?1 AND kind=?2 AND subject=?3 COLLATE NOCASE AND outcome=?4",
        params![project_id, kind, subject, outcome],
    )
    .map_err(|e| e.to_string())?;
    Ok(MuteRule {
        kind,
        subject,
        outcome,
        key,
        workstream_ids: threads,
    })
}

/// Fills `subject` and `outcome` for events recorded before muting existed,
/// from their summaries, which were always written from fixed templates.
pub fn backfill_mute_keys(db: &Connection) -> rusqlite::Result<()> {
    let rows: Vec<(String, String, String, String)> = db
        .prepare("SELECT id,kind,summary,author FROM pr_inbox_events WHERE subject=''")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<Result<_, _>>()?;
    for (id, kind, summary, author) in rows {
        let Some((subject, outcome)) = legacy_mute_key(&kind, &summary, &author) else {
            continue;
        };
        db.execute(
            "UPDATE pr_inbox_events SET subject=?2,outcome=?3 WHERE id=?1",
            params![id, subject, outcome],
        )?;
    }
    Ok(())
}

fn legacy_mute_key(kind: &str, summary: &str, author: &str) -> Option<(String, String)> {
    match kind {
        "policy" => [
            ("passed", "approved"),
            ("failed", "rejected"),
            ("errored", "broken"),
        ]
        .iter()
        .find_map(|(label, status)| {
            summary
                .strip_suffix(&format!(" {label}"))
                .map(|name| (name.to_string(), status.to_string()))
        }),
        "vote" => [10, 5, -5, -10, 0]
            .iter()
            // Longest labels first, so "approved with suggestions" is not read as "approved".
            .map(|v| (*v, vote_label(*v)))
            .collect::<Vec<_>>()
            .into_iter()
            .filter_map(|(v, label)| {
                summary
                    .strip_suffix(&format!(" {label}"))
                    .map(|name| (label.len(), name.to_string(), v.to_string()))
            })
            .max_by_key(|(len, _, _)| *len)
            .map(|(_, name, v)| (name, v)),
        "comment" => summary
            .split_once(" commented: ")
            .map(|(name, _)| (name.to_string(), String::new())),
        "assigned" => Some((author.to_string(), String::new())),
        "closed" => Some((
            author.to_string(),
            if summary.ends_with("abandoned") {
                "abandoned"
            } else {
                "completed"
            }
            .to_string(),
        )),
        _ => None,
    }
    .filter(|(subject, _)| !subject.is_empty())
}

/// Every repo a PR reviews thread watches, and every repo polled before
/// (its events stay listed, "Notifications off" when no thread watches it).
pub fn repos(db: &Connection) -> Result<Vec<RepoStatus>, String> {
    let watched = threads(db)?;
    let targets = targets(db)?;
    let mut stmt = db
        .prepare(
            "SELECT p.id,p.name,s.last_checked,s.error FROM projects p
        LEFT JOIN pr_inbox_state s ON s.project_id=p.id ORDER BY p.name",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let polled: std::collections::HashSet<String> = db
        .prepare("SELECT project_id FROM pr_inbox_state")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    let mut repos = vec![];
    for (project_id, repo_name, last_checked, error) in rows {
        let target = targets.iter().find(|t| t.project_id == project_id);
        if target.is_none() && !polled.contains(&project_id) {
            continue;
        }
        let workstream_id = watched
            .iter()
            .find(|(_, project, _)| *project == project_id)
            .map(|(ws, _, _)| ws.clone())
            .or_else(|| repo_threads(db, &project_id).ok()?.into_iter().next());
        repos.push(RepoStatus {
            enabled: target.is_some(),
            mode: target.map(|t| t.mode).unwrap_or(WatchMode::Off),
            project_id,
            repo_name,
            last_checked,
            error,
            workstream_id,
        });
    }
    Ok(repos)
}

/// The Inbox. A source that can't be read is left empty and named in
/// `problems`; it never empties the others.
pub fn snapshot(db: &Connection) -> Result<InboxSnapshot, String> {
    fn or_problem<T: Default>(
        problems: &mut Vec<InboxProblem>,
        source: &str,
        part: Result<T, String>,
    ) -> T {
        part.unwrap_or_else(|error| {
            if !problems.iter().any(|p| p.source == source) {
                problems.push(InboxProblem {
                    source: source.into(),
                    message: format!("Couldn't be read: {error}"),
                });
            }
            T::default()
        })
    }
    const PRS: &str = "PR reviews";
    const ADO: &str = "ADO pipelines";
    let mut found = problems(db).unwrap_or_default();
    let problems = &mut found;
    for (_, name, error) in or_problem(problems, "Pipelines", crate::pipelines::unreadable(db)) {
        problems.push(InboxProblem {
            source: name,
            message: format!("Its settings can't be read, so nothing runs in it. Where it was is kept: choose its pipeline again, or archive it. ({error})"),
        });
    }
    let mut snapshot = InboxSnapshot {
        items: or_problem(problems, PRS, items(db)),
        repos: or_problem(problems, PRS, repos(db)),
        pipelines: or_problem(problems, ADO, crate::pipeline_inbox::list(db)),
        pipeline_items: or_problem(problems, ADO, crate::pipeline_inbox::items(db)),
        agent_messages: or_problem(problems, "Agent messages", crate::inbox_messages::list(db)),
        pipeline_digests: or_problem(problems, ADO, crate::pipeline_digest::digests(db)),
        pipeline_triages: or_problem(problems, ADO, crate::pipeline_triage::entries(db)),
        mute: or_problem(problems, "Mute all", crate::inbox_mute::state(db)),
        problems: vec![],
    };
    snapshot.problems = found;
    Ok(snapshot)
}

fn items(db: &Connection) -> Result<Vec<InboxItem>, String> {
    let mut stmt = db
        .prepare(
            "SELECT e.id,e.project_id,p.name,e.pr_id,e.kind,e.title,e.author,e.summary,
        e.url,e.is_read,e.created_at,e.subject,e.outcome
        FROM pr_inbox_events e JOIN projects p ON p.id=e.project_id
        JOIN pr_inbox_state c ON c.project_id=p.id
        WHERE e.identity=c.current_identity AND e.source=c.current_source
        ORDER BY e.created_at DESC,e.pr_id DESC,e.rowid DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(InboxItem {
                id: r.get(0)?,
                project_id: r.get(1)?,
                repo_name: r.get(2)?,
                pr_id: r.get(3)?,
                kind: r.get(4)?,
                title: r.get(5)?,
                author: r.get(6)?,
                summary: r.get(7)?,
                url: r.get(8)?,
                is_read: r.get(9)?,
                discovered_at: r.get(10)?,
                subject: r.get(11)?,
                outcome: r.get(12)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub(crate) trait JsonTransport {
    fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String>;
}

pub(crate) struct AdoTransport {
    client: reqwest::blocking::Client,
    token: String,
}

impl AdoTransport {
    pub(crate) fn connect() -> Result<Self, String> {
        Ok(Self {
            client: reqwest::blocking::Client::builder()
                .timeout(std::time::Duration::from_secs(30))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| "Could not initialize the ADO connection")?,
            token: azure_token()?,
        })
    }
}

impl AdoTransport {
    /// One request with the inbox's rules: bearer token, no redirects, 30 s
    /// timeout, 8 MiB cap, and no provider body or credential in any error.
    pub(crate) fn send_json(
        &self,
        method: reqwest::Method,
        url: reqwest::Url,
        body: Option<(&serde_json::Value, &str)>,
    ) -> Result<serde_json::Value, String> {
        use std::io::Read;
        let mut request = self.client.request(method, url).bearer_auth(&self.token);
        if let Some((json, content_type)) = body {
            request = request
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(json.to_string());
        }
        let response = request
            .send()
            .map_err(|_| "ADO connection failed or timed out. Check your network and VPN.")?;
        let status = response.status();
        if matches!(status.as_u16(), 401 | 403) {
            return Err(
                "ADO access denied. Run az login for the account with access to this repo.".into(),
            );
        }
        if !status.is_success() {
            return Err(format!(
                "ADO returned HTTP {}. Check repository access and retry.",
                status.as_u16()
            ));
        }
        // Bound the response and never include provider bodies or credentials in errors.
        let mut bytes = Vec::new();
        response
            .take(8 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Could not read the ADO response")?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err("ADO response exceeded the size limit; sync was not applied".into());
        }
        serde_json::from_slice(&bytes).map_err(|_| "ADO returned an invalid JSON response".into())
    }
}

impl JsonTransport for AdoTransport {
    fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String> {
        self.send_json(reqwest::Method::GET, url, None)
    }
}

fn azure_token() -> Result<String, String> {
    read_azure_token(
        &mut azure_cli_command(cfg!(windows)),
        std::time::Duration::from_secs(30),
    )
}

fn azure_cli_command(windows: bool) -> std::process::Command {
    let mut command = if windows {
        let mut cmd = crate::hidden_command("cmd.exe");
        // Azure CLI ships an az.cmd launcher. Only fixed arguments enter the shell.
        cmd.args(["/D", "/C", "az"]);
        cmd
    } else {
        crate::hidden_command("az")
    };
    command.args([
        "account",
        "get-access-token",
        "--resource",
        "499b84ac-1321-427f-aa17-267ca6975798",
        "--output",
        "json",
    ]);
    command
}

fn read_azure_token(
    command: &mut std::process::Command,
    timeout: std::time::Duration,
) -> Result<String, String> {
    use std::io::Read;
    use std::process::Stdio;
    use std::time::{Duration, Instant};
    let guidance =
        "Azure CLI authentication failed. Install az and run az login for your ADO account.";
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| guidance)?;
    let stdout = child.stdout.take().ok_or(guidance)?;
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout.take(65537).read_to_end(&mut bytes).map(|_| bytes);
        let _ = send.send(result);
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(guidance.into());
                }
                break;
            }
            Ok(None) if start.elapsed() < timeout => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(
                    "Azure CLI timed out or could not be read. Run az login and try again.".into(),
                );
            }
        }
    }
    let bytes = receive
        .recv_timeout(Duration::from_secs(1))
        .map_err(|_| guidance)?
        .map_err(|_| guidance)?;
    if bytes.len() > 65536 {
        return Err(guidance.into());
    }
    let payload: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| guidance)?;
    payload
        .get("accessToken")
        .and_then(|v| v.as_str())
        .filter(|token| !token.is_empty() && !token.chars().any(char::is_whitespace))
        .map(str::to_owned)
        .ok_or_else(|| guidance.into())
}

/// How many PRs per repo get their comments and gates read each pass.
///
/// The list search costs one request per repo per role; everything else costs
/// two more per PR. Without a cap a repo where the user has forty open PRs
/// would spend well over a hundred requests every two minutes. PRs are ranked
/// newest-id-first, which is the closest thing to "most recently opened" the
/// list payload offers without a second round trip.
const DEEP_POLL_CAP: usize = 25;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireReviewer {
    id: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    vote: i64,
    #[serde(default)]
    is_container: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireAuthor {
    #[serde(default)]
    id: String,
    display_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireProject {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireRepository {
    project: WireProject,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePr {
    pull_request_id: u64,
    title: String,
    created_by: WireAuthor,
    status: String,
    #[serde(default)]
    is_draft: bool,
    #[serde(default)]
    reviewers: Vec<WireReviewer>,
    repository: WireRepository,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireComment {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    author: Option<WireAuthor>,
    #[serde(default)]
    content: String,
    #[serde(default)]
    comment_type: String,
    #[serde(default)]
    published_date: String,
    #[serde(default)]
    is_deleted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireThread {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    is_deleted: bool,
    #[serde(default)]
    status: String,
    #[serde(default)]
    last_updated_date: String,
    #[serde(default)]
    comments: Vec<WireComment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireEvaluation {
    #[serde(default)]
    evaluation_id: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    configuration: Option<WireEvaluationConfig>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireEvaluationConfig {
    #[serde(default)]
    settings: Option<serde_json::Value>,
    #[serde(default)]
    r#type: Option<WirePolicyType>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePolicyType {
    #[serde(default)]
    display_name: String,
}

fn fetch_identity(http: &dyn JsonTransport, repo: &AdoRepo) -> Result<String, String> {
    let mut identity_url = repo.url(&["_apis", "connectionData"]);
    identity_url
        .query_pairs_mut()
        .append_pair("api-version", "7.1-preview.1");
    let connection = http.get(identity_url)?;
    connection
        .pointer("/authenticatedUser/id")
        .and_then(|v| v.as_str())
        .filter(|id| !id.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "ADO did not identify the authenticated user".to_string())
}

/// Pages one active-PR search to completion.
///
/// A partial page set is never returned: a mid-pagination failure or a repeated
/// id means the list shifted under us, and half a list read as "these are all
/// the PRs" would silently close out everything missing from it.
fn search_prs(
    http: &dyn JsonTransport,
    repo: &AdoRepo,
    criterion: &str,
    identity: &str,
) -> Result<Vec<WirePr>, String> {
    let mut seen = std::collections::HashSet::new();
    let mut result = Vec::new();
    let mut skip = 0;
    for _ in 0..100 {
        let mut url = repo.url(&[
            &repo.project,
            "_apis",
            "git",
            "repositories",
            &repo.repository,
            "pullrequests",
        ]);
        url.query_pairs_mut()
            .append_pair("api-version", "7.1")
            .append_pair("searchCriteria.status", "active")
            .append_pair(criterion, identity)
            .append_pair("$top", "100")
            .append_pair("$skip", &skip.to_string());
        let page = http.get(url)?;
        let values = page
            .get("value")
            .and_then(|v| v.as_array())
            .ok_or("ADO returned an invalid PR page")?;
        if values.is_empty() {
            return Ok(result);
        }
        skip += values.len();
        for value in values {
            let pr: WirePr = serde_json::from_value(value.clone())
                .map_err(|_| "ADO returned an invalid PR entry")?;
            if !seen.insert(pr.pull_request_id) {
                return Err("ADO pagination changed during sync; retrying on the next poll".into());
            }
            result.push(pr);
        }
    }
    Err("ADO pagination limit reached; no partial sync was applied".into())
}

fn fetch_pr(http: &dyn JsonTransport, repo: &AdoRepo, id: u64) -> Result<WirePr, String> {
    let mut url = repo.url(&[
        &repo.project,
        "_apis",
        "git",
        "repositories",
        &repo.repository,
        "pullrequests",
        &id.to_string(),
    ]);
    url.query_pairs_mut().append_pair("api-version", "7.1");
    serde_json::from_value(http.get(url)?).map_err(|_| "ADO returned an invalid PR entry".into())
}

fn fetch_comments(
    http: &dyn JsonTransport,
    repo: &AdoRepo,
    id: u64,
) -> Result<Vec<PrComment>, String> {
    let mut url = repo.url(&[
        &repo.project,
        "_apis",
        "git",
        "repositories",
        &repo.repository,
        "pullRequests",
        &id.to_string(),
        "threads",
    ]);
    url.query_pairs_mut().append_pair("api-version", "7.1");
    let payload = http.get(url)?;
    let threads = payload
        .get("value")
        .and_then(|v| v.as_array())
        .ok_or("ADO returned an invalid comment thread page")?;
    let mut comments = Vec::new();
    for thread in threads {
        let thread: WireThread = serde_json::from_value(thread.clone())
            .map_err(|_| "ADO returned an invalid comment thread")?;
        if thread.is_deleted {
            continue;
        }
        let resolved_at = (is_resolved_status(&thread.status)
            && !thread.last_updated_date.is_empty())
        .then(|| thread.last_updated_date.clone());
        for comment in thread.comments {
            if comment.is_deleted || comment.published_date.is_empty() {
                continue;
            }
            let author = comment.author.unwrap_or(WireAuthor {
                id: String::new(),
                display_name: "Azure DevOps".into(),
            });
            comments.push(PrComment {
                thread_id: thread.id,
                id: comment.id,
                published_at: comment.published_date,
                author_id: author.id,
                author: author.display_name,
                text: comment.content,
                // Everything ADO writes on the user's behalf -- vote changes,
                // pushes, policy prose -- arrives as `system`. Those transitions
                // are reported as vote and policy events instead, so counting
                // them as discussion would notify twice for one thing.
                is_system: !comment.comment_type.is_empty()
                    && !comment.comment_type.eq_ignore_ascii_case("text"),
                thread_resolved_at: resolved_at.clone(),
            });
        }
    }
    Ok(comments)
}

fn fetch_policies(
    http: &dyn JsonTransport,
    repo: &AdoRepo,
    project_guid: &str,
    id: u64,
) -> Result<Vec<PrPolicy>, String> {
    if project_guid.is_empty() {
        return Ok(Vec::new());
    }
    let mut url = repo.url(&[&repo.project, "_apis", "policy", "evaluations"]);
    url.query_pairs_mut()
        .append_pair("api-version", "7.1-preview.1")
        .append_pair(
            "artifactId",
            &format!("vstfs:///CodeReview/CodeReviewId/{project_guid}/{id}"),
        );
    let payload = http.get(url)?;
    let values = payload
        .get("value")
        .and_then(|v| v.as_array())
        .ok_or("ADO returned an invalid policy evaluation page")?;
    let mut policies = Vec::new();
    for value in values {
        let evaluation: WireEvaluation = serde_json::from_value(value.clone())
            .map_err(|_| "ADO returned an invalid policy evaluation")?;
        if evaluation.evaluation_id.is_empty() {
            continue;
        }
        let configuration = evaluation.configuration;
        let display = configuration
            .as_ref()
            .and_then(|c| c.settings.as_ref())
            .and_then(|s| s.get("displayName"))
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .or_else(|| {
                configuration
                    .as_ref()
                    .and_then(|c| c.r#type.as_ref())
                    .map(|t| t.display_name.clone())
            })
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "Policy".into());
        policies.push(PrPolicy {
            id: evaluation.evaluation_id,
            name: display,
            status: evaluation.status,
        });
    }
    Ok(policies)
}

fn to_votes(reviewers: &[WireReviewer]) -> Vec<PrVote> {
    reviewers
        .iter()
        .filter(|r| !r.is_container && !r.id.is_empty())
        .map(|r| PrVote {
            reviewer_id: r.id.clone(),
            reviewer: if r.display_name.is_empty() {
                "A reviewer".into()
            } else {
                r.display_name.clone()
            },
            vote: r.vote,
        })
        .collect()
}

/// Reads one repository's watched pull requests.
///
/// Whether a PR names me as a reviewer myself, not through a group.
fn is_direct_reviewer(reviewers: &[WireReviewer], identity: &str) -> bool {
    reviewers
        .iter()
        .any(|r| !r.is_container && r.id.eq_ignore_ascii_case(identity))
}

/// `watching` is the set this repo was already following. PRs in that set which
/// no longer appear in the active search are fetched individually, because the
/// only way to learn that a PR was completed or abandoned is to look at the PR
/// that just stopped being active.
fn fetch_watched(
    http: &dyn JsonTransport,
    repo: &AdoRepo,
    mode: WatchMode,
    watching: &[u64],
) -> Result<(String, Vec<WatchedPr>), String> {
    let identity = fetch_identity(http, repo)?;
    // Authored first, so a PR the user both opened and was added to as reviewer
    // keeps the role that explains why they care about it.
    let mut candidates: Vec<(PrRole, WirePr)> = Vec::new();
    if mode.watches(PrRole::Author) {
        for pr in search_prs(http, repo, "searchCriteria.creatorId", &identity)? {
            candidates.push((PrRole::Author, pr));
        }
    }
    if mode.watches(PrRole::Reviewer) {
        for pr in search_prs(http, repo, "searchCriteria.reviewerId", &identity)? {
            // A group's membership is not a direct assignment, and a draft is
            // not yet a request -- both stay silent until they become real.
            if is_direct_reviewer(&pr.reviewers, &identity) && !pr.is_draft {
                candidates.push((PrRole::Reviewer, pr));
            }
        }
    }

    let mut merged: Vec<(PrRole, WirePr)> = Vec::new();
    let mut claimed = std::collections::HashSet::new();
    for (role, pr) in candidates {
        if claimed.insert(pr.pull_request_id) {
            merged.push((role, pr));
        }
    }
    merged.sort_by_key(|a| std::cmp::Reverse(a.1.pull_request_id));

    let active: std::collections::HashSet<u64> =
        merged.iter().map(|(_, pr)| pr.pull_request_id).collect();
    let mut watched = Vec::new();
    for (index, (role, pr)) in merged.into_iter().enumerate() {
        let deep = if index < DEEP_POLL_CAP {
            Some(PrDetail {
                comments: fetch_comments(http, repo, pr.pull_request_id)?,
                votes: to_votes(&pr.reviewers),
                policies: fetch_policies(
                    http,
                    repo,
                    &pr.repository.project.id,
                    pr.pull_request_id,
                )?,
            })
        } else {
            None
        };
        watched.push(WatchedPr {
            id: pr.pull_request_id,
            title: pr.title,
            author: pr.created_by.display_name,
            role,
            also_reviewer: role == PrRole::Author
                && !pr.is_draft
                && is_direct_reviewer(&pr.reviewers, &identity),
            status: pr.status,
            deep,
        });
    }

    for id in watching.iter().filter(|id| !active.contains(id)) {
        let pr = fetch_pr(http, repo, *id)?;
        let mine = pr.created_by.id.eq_ignore_ascii_case(&identity);
        watched.push(WatchedPr {
            id: pr.pull_request_id,
            title: pr.title,
            author: pr.created_by.display_name,
            role: if mine {
                PrRole::Author
            } else {
                PrRole::Reviewer
            },
            also_reviewer: mine && is_direct_reviewer(&pr.reviewers, &identity),
            status: pr.status,
            deep: None,
        });
    }

    Ok((identity, watched))
}

/// Owns the poller's lifetime. Network and Azure CLI work never holds the DB lock.
pub struct InboxPoller {
    stop: std::sync::mpsc::Sender<()>,
}

impl InboxPoller {
    pub fn start(db: std::sync::Arc<std::sync::Mutex<Connection>>) -> Self {
        Self::start_with(
            db,
            crate::pipeline_commands::session_root(),
            AdoTransport::connect,
            std::time::Duration::from_secs(120),
            std::time::Duration::from_secs(2),
        )
    }

    fn start_with<F, T>(
        db: std::sync::Arc<std::sync::Mutex<Connection>>,
        session_root: std::path::PathBuf,
        mut connect: F,
        poll_interval: std::time::Duration,
        check_interval: std::time::Duration,
    ) -> Self
    where
        F: FnMut() -> Result<T, String> + Send + 'static,
        T: JsonTransport,
    {
        let (stop, stopped) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            use std::time::Instant;
            let mut last = Instant::now() - poll_interval;
            let mut previous = Vec::new();
            loop {
                // Each source on its own: one that can't be read says so in the
                // Inbox, and the other is still polled.
                let selected = db.lock().map_err(|e| e.to_string()).map(|db| {
                    fn read<T>(
                        db: &Connection,
                        source: &str,
                        found: Result<Vec<T>, String>,
                    ) -> Vec<T> {
                        let problem = found
                            .as_ref()
                            .err()
                            .map(|error| format!("Couldn't be checked: {error}"));
                        note_problem(db, source, "poll", problem.as_deref());
                        found.unwrap_or_default()
                    }
                    (
                        read(&db, "PR reviews", targets(&db)),
                        read(&db, "ADO pipelines", crate::pipeline_inbox::targets(&db)),
                    )
                });
                match selected {
                    Ok((selected, pipelines)) => {
                        let fingerprint: Vec<_> = selected
                            .iter()
                            .map(|t| {
                                (
                                    t.project_id.clone(),
                                    format!("{}|{}", t.remote, t.mode.as_str()),
                                    0,
                                )
                            })
                            .chain(pipelines.iter().map(|p| p.fingerprint()))
                            .collect();
                        if !(selected.is_empty() && pipelines.is_empty())
                            && (fingerprint != previous || last.elapsed() >= poll_interval)
                        {
                            let transport = connect();
                            for target in &selected {
                                if stopped.try_recv() != Err(std::sync::mpsc::TryRecvError::Empty) {
                                    return;
                                }
                                let following = db
                                    .lock()
                                    .map_err(|e| e.to_string())
                                    .and_then(|db| watching(&db, target))
                                    .unwrap_or_default();
                                let result =
                                    transport.as_ref().map_err(Clone::clone).and_then(|http| {
                                        AdoRepo::parse(&target.remote).and_then(|repo| {
                                            fetch_watched(http, &repo, target.mode, &following)
                                        })
                                    });
                                // Each event goes to the repo's PR reviews threads
                                // (monitors as pipelines), whose Notify step runs now.
                                let mut notices = vec![];
                                let saved =
                                    db.lock().map_err(|e| e.to_string()).and_then(
                                        |db| match result {
                                            Ok((identity, prs)) => apply_and_publish(
                                                &db,
                                                &session_root,
                                                target,
                                                &identity,
                                                &prs,
                                                &mut notices,
                                            ),
                                            Err(error) => {
                                                record_error(&db, target, &error).map(|_| vec![])
                                            }
                                        },
                                    );
                                crate::pipelines::announce(notices);
                                match saved {
                                    Ok(started) => {
                                        for run in &started {
                                            crate::pipelines::kick(run);
                                        }
                                    }
                                    Err(error) => {
                                        eprintln!("[pr-inbox] Could not save poll: {error}")
                                    }
                                }
                            }
                            // Pipelines after PRs, each on its own (ADR 038).
                            if stopped.try_recv() != Err(std::sync::mpsc::TryRecvError::Empty) {
                                return;
                            }
                            crate::pipeline_inbox::check_all(
                                &db,
                                &session_root,
                                transport
                                    .as_ref()
                                    .map(|t| t as &dyn JsonTransport)
                                    .map_err(String::as_str),
                                &pipelines,
                            );
                            last = Instant::now();
                        }
                        previous = fingerprint;
                    }
                    Err(error) => eprintln!("[pr-inbox] Could not read configuration: {error}"),
                }
                // A mute whose end has passed lifts, and failure reports that
                // are due go to their threads (ADR 045, ADR 047); after the
                // checks, so a missed report covers what the first check at
                // startup saw.
                let mut notices = vec![];
                let reported = db.lock().map_err(|e| e.to_string()).and_then(|db| {
                    if let Err(error) = crate::inbox_mute::state(&db) {
                        eprintln!("[inbox] Could not lift a mute: {error}");
                    }
                    crate::pipeline_digest::run_due(
                        &db,
                        &session_root,
                        &crate::pipeline_digest::Clock::system(),
                        &mut notices,
                    )
                });
                crate::pipelines::announce(notices);
                match reported {
                    Ok(posted) => {
                        for run in posted.iter().flat_map(|p| &p.started) {
                            crate::pipelines::kick(run);
                        }
                    }
                    Err(error) => eprintln!("[pipeline-digest] Could not make reports: {error}"),
                }
                // Old headless triages' unopened worktrees still go after 7 days.
                crate::pipeline_triage::clean_stale(
                    &db,
                    &crate::pipeline_triage::SystemGit::new(),
                    &crate::pipeline_triage::worktree_root(),
                    &crate::pipeline_digest::Clock::system(),
                );
                if stopped.recv_timeout(check_interval)
                    != Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                {
                    break;
                }
            }
        });
        Self { stop }
    }
}

impl Drop for InboxPoller {
    fn drop(&mut self) {
        let _ = self.stop.send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn inbox_azure_cli_command_supports_windows_cmd_launchers() {
        let windows = azure_cli_command(true);
        assert_eq!(windows.get_program(), "cmd.exe");
        let args: Vec<_> = windows.get_args().map(|s| s.to_str().unwrap()).collect();
        assert_eq!(&args[..3], &["/D", "/C", "az"]);
        assert_eq!(
            &args[3..],
            &[
                "account",
                "get-access-token",
                "--resource",
                "499b84ac-1321-427f-aa17-267ca6975798",
                "--output",
                "json"
            ]
        );
        let unix = azure_cli_command(false);
        assert_eq!(unix.get_program(), "az");
        assert_eq!(unix.get_args().next().unwrap(), "account");
    }

    #[test]
    fn inbox_worker_checks_watched_pipelines_even_with_no_pr_repos() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};
        struct Builds;
        impl JsonTransport for Builds {
            fn get(&self, _: reqwest::Url) -> Result<serde_json::Value, String> {
                Ok(
                    json!({"value":[{"id":5,"buildNumber":"5","result":"failed","sourceBranch":"refs/heads/main","reason":"schedule","finishTime":"2026-01-01T00:00:00Z"}]}),
                )
            }
        }
        let db = Arc::new(Mutex::new(db()));
        let connects = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&connects);
        let _poller = InboxPoller::start_with(
            Arc::clone(&db),
            std::path::PathBuf::from("/nonexistent"),
            move || {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok(Builds)
            },
            Duration::from_secs(60),
            Duration::from_millis(5),
        );
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(
            connects.load(Ordering::SeqCst),
            0,
            "nothing watched, no credentials"
        );
        crate::ado_monitor::tests::thread(&db.lock().unwrap(), 1, "nightly", &[]);
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let rows = crate::pipeline_inbox::list(&db.lock().unwrap()).unwrap();
            if rows.first().and_then(|r| r.last_result.as_deref()) == Some("failed") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "a newly added pipeline was not checked promptly"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(
            snapshot(&db.lock().unwrap())
                .unwrap()
                .pipeline_items
                .is_empty(),
            "the first check is silent"
        );
    }

    #[test]
    fn inbox_worker_polls_only_opted_in_repos_without_locking_db_during_network() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};
        struct UnlockedTransport(Arc<Mutex<Connection>>);
        impl JsonTransport for UnlockedTransport {
            fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String> {
                assert!(
                    self.0.try_lock().is_ok(),
                    "DB must be available during HTTP work"
                );
                if url.path().ends_with("connectionData") {
                    Ok(json!({"authenticatedUser":{"id":"me"}}))
                } else {
                    Ok(json!({"value":[]}))
                }
            }
        }
        let db = Arc::new(Mutex::new(db()));
        let connects = Arc::new(AtomicUsize::new(0));
        let factory_db = Arc::clone(&db);
        let factory_connects = Arc::clone(&connects);
        let poller = InboxPoller::start_with(
            Arc::clone(&db),
            std::path::PathBuf::from("/nonexistent"),
            move || {
                factory_connects.fetch_add(1, Ordering::SeqCst);
                Ok(UnlockedTransport(Arc::clone(&factory_db)))
            },
            Duration::from_millis(100),
            Duration::from_millis(5),
        );
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(
            connects.load(Ordering::SeqCst),
            0,
            "no credentials requested without opt-in"
        );
        configure(&db.lock().unwrap(), "p", WatchMode::Reviewer).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while connects.load(Ordering::SeqCst) < 2 {
            assert!(Instant::now() < deadline, "periodic poll did not run");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(snapshot(&db.lock().unwrap()).unwrap().repos[0]
            .last_checked
            .is_some());
        configure(&db.lock().unwrap(), "p", WatchMode::Off).unwrap();
        std::thread::sleep(Duration::from_millis(30));
        let count = connects.load(Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(130));
        assert_eq!(connects.load(Ordering::SeqCst), count);
        drop(poller);
        std::thread::sleep(Duration::from_millis(30));
        configure(&db.lock().unwrap(), "p", WatchMode::Reviewer).unwrap();
        std::thread::sleep(Duration::from_millis(130));
        assert_eq!(
            connects.load(Ordering::SeqCst),
            count,
            "dropping app worker stops polls"
        );
    }

    #[test]
    #[ignore = "Read-only live ADO check; requires az login and PR_INBOX_LIVE_REMOTE"]
    fn inbox_live_provider_reads_authenticated_assignments() {
        let remote = std::env::var("PR_INBOX_LIVE_REMOTE").expect("explicit ADO clone URL");
        let repo = AdoRepo::parse(&remote).unwrap();
        let transport = AdoTransport::connect().unwrap();
        let (identity, prs) = fetch_watched(&transport, &repo, WatchMode::Both, &[]).unwrap();
        assert!(!identity.is_empty());
        for pr in &prs {
            let detail = pr.deep.as_ref();
            println!(
                "PR {} [{}] {} -- {} comments, {} votes, {} gates",
                pr.id,
                pr.role.as_str(),
                pr.title,
                detail.map(|d| d.comments.len()).unwrap_or(0),
                detail.map(|d| d.votes.len()).unwrap_or(0),
                detail.map(|d| d.policies.len()).unwrap_or(0),
            );
        }
        println!("Live ADO identity resolved; {} watched PRs", prs.len());
    }

    struct FakeTransport {
        responses:
            std::cell::RefCell<std::collections::VecDeque<Result<serde_json::Value, String>>>,
        urls: std::cell::RefCell<Vec<reqwest::Url>>,
    }

    impl JsonTransport for FakeTransport {
        fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String> {
            self.urls.borrow_mut().push(url);
            self.responses
                .borrow_mut()
                .pop_front()
                .expect("unexpected request")
        }
    }

    fn transport(pages: Vec<Result<serde_json::Value, String>>) -> FakeTransport {
        FakeTransport {
            responses: std::cell::RefCell::new(pages.into()),
            urls: Default::default(),
        }
    }

    fn wire_pr(id: u64, reviewer: &str, draft: bool, group: bool) -> serde_json::Value {
        json!({"pullRequestId":id,"title":"Title","createdBy":{"id":"author","displayName":"Author"},
            "status":"active","isDraft":draft,
            "repository":{"project":{"id":"guid"}},
            "reviewers":[{"id":reviewer,"displayName":"Reviewer","vote":0,"isContainer":group}]})
    }

    /// Threads and policy evaluations for one deep-polled PR, in the order
    /// `fetch_watched` asks for them.
    fn wire_detail() -> Vec<Result<serde_json::Value, String>> {
        vec![Ok(json!({"value":[]})), Ok(json!({"value":[]}))]
    }

    #[test]
    fn inbox_provider_pages_and_filters_direct_ready_assignments() {
        let mut pages = vec![
            Ok(json!({"authenticatedUser":{"id":"me"}})),
            Ok(json!({"value":[wire_pr(1,"me",false,false),wire_pr(2,"me",true,false)]})),
            Ok(
                json!({"value":[wire_pr(3,"me",false,true),wire_pr(4,"other",false,false),wire_pr(5,"ME",false,false)]}),
            ),
            Ok(json!({"value":[]})),
        ];
        // PR 5 then PR 1: deep polling runs newest first.
        pages.extend(wire_detail());
        pages.extend(wire_detail());
        let http = transport(pages);
        let (identity, prs) = fetch_watched(
            &http,
            &AdoRepo::parse("https://dev.azure.com/org/proj/_git/repo").unwrap(),
            WatchMode::Reviewer,
            &[],
        )
        .unwrap();
        assert_eq!(identity, "me");
        assert_eq!(prs.iter().map(|p| p.id).collect::<Vec<_>>(), vec![5, 1]);
        assert!(prs.iter().all(|p| p.role == PrRole::Reviewer));
        let urls = http.urls.borrow();
        assert!(urls[1]
            .query()
            .unwrap()
            .contains("searchCriteria.reviewerId=me"));
        assert!(urls[2].query().unwrap().contains("%24skip=2"));
        assert!(urls[3].query().unwrap().contains("%24skip=5"));
        assert!(urls[4].path().ends_with("/pullRequests/5/threads"));
        assert!(urls[5].query().unwrap().contains("CodeReviewId"));
    }

    #[test]
    fn inbox_provider_searches_authored_prs_and_prefers_the_author_role() {
        let mut pages = vec![
            Ok(json!({"authenticatedUser":{"id":"me"}})),
            // Authored search: PR 9 is mine and still a draft, which is fine --
            // comments on my own draft are exactly what I want to hear about.
            Ok(json!({"value":[wire_pr(9,"me",true,false)]})),
            Ok(json!({"value":[]})),
            // Reviewer search returns the same PR; the author role must win.
            Ok(json!({"value":[wire_pr(9,"me",false,false)]})),
            Ok(json!({"value":[]})),
        ];
        pages.extend(wire_detail());
        let http = transport(pages);
        let (_, prs) = fetch_watched(
            &http,
            &AdoRepo::parse("https://dev.azure.com/org/proj/_git/repo").unwrap(),
            WatchMode::Both,
            &[],
        )
        .unwrap();
        assert_eq!(prs.len(), 1);
        assert_eq!(prs[0].role, PrRole::Author);
        assert!(http.urls.borrow()[1]
            .query()
            .unwrap()
            .contains("searchCriteria.creatorId=me"));
    }

    #[test]
    fn inbox_provider_resolves_pull_requests_that_left_the_active_search() {
        let http = transport(vec![
            Ok(json!({"authenticatedUser":{"id":"me"}})),
            Ok(json!({"value":[]})),
            Ok(
                json!({"pullRequestId":7,"title":"Merged","createdBy":{"displayName":"Author"},
                "status":"completed","repository":{"project":{"id":"guid"}},"reviewers":[]}),
            ),
        ]);
        let (_, prs) = fetch_watched(
            &http,
            &AdoRepo::parse("https://dev.azure.com/org/proj/_git/repo").unwrap(),
            WatchMode::Reviewer,
            &[7],
        )
        .unwrap();
        assert_eq!(prs[0].status, "completed");
        assert!(
            prs[0].deep.is_none(),
            "a closed PR is not worth two more requests"
        );
    }

    /// What a PR is to me, for the threads that watch one role: mine stays
    /// mine once it leaves the active search, and one of mine that names me as
    /// a reviewer is both.
    #[test]
    fn inbox_provider_tells_my_prs_from_the_ones_i_review_open_or_closed() {
        let closed = |id: u64, author: &str| {
            json!({"pullRequestId":id,"title":"T","createdBy":{"id":author,"displayName":"A"},
                "status":"completed","repository":{"project":{"id":"guid"}},"reviewers":[]})
        };
        let mut both = wire_pr(3, "me", false, false);
        both["createdBy"]["id"] = json!("me");
        let mut pages = vec![
            Ok(json!({"authenticatedUser":{"id":"me"}})),
            Ok(json!({"value":[both]})),
            Ok(json!({"value":[]})),
            Ok(json!({"value":[both]})),
            Ok(json!({"value":[]})),
        ];
        pages.extend(wire_detail());
        pages.extend([Ok(closed(7, "ME")), Ok(closed(8, "ana"))]);
        let (_, prs) = fetch_watched(
            &transport(pages),
            &AdoRepo::parse("https://dev.azure.com/org/proj/_git/repo").unwrap(),
            WatchMode::Both,
            &[7, 8],
        )
        .unwrap();
        let roles: Vec<_> = prs.iter().map(|p| (p.id, p.roles())).collect();
        assert_eq!(
            roles,
            [
                (3, vec![PrRole::Author, PrRole::Reviewer]),
                (7, vec![PrRole::Author]),
                (8, vec![PrRole::Reviewer])
            ]
        );
    }

    #[test]
    fn inbox_provider_caps_how_many_pull_requests_are_read_in_depth() {
        let listed: Vec<_> = (1..=DEEP_POLL_CAP as u64 + 3)
            .map(|id| wire_pr(id, "me", false, false))
            .collect();
        let mut pages = vec![
            Ok(json!({"authenticatedUser":{"id":"me"}})),
            Ok(json!({ "value": listed })),
            Ok(json!({"value":[]})),
        ];
        for _ in 0..DEEP_POLL_CAP {
            pages.extend(wire_detail());
        }
        let http = transport(pages);
        let (_, prs) = fetch_watched(
            &http,
            &AdoRepo::parse("https://dev.azure.com/org/proj/_git/repo").unwrap(),
            WatchMode::Reviewer,
            &[],
        )
        .unwrap();
        assert_eq!(prs.len(), DEEP_POLL_CAP + 3);
        assert_eq!(
            prs.iter().filter(|p| p.deep.is_some()).count(),
            DEEP_POLL_CAP
        );
        // Newest first, so the cap drops the stalest PRs rather than arbitrary ones.
        assert!(prs[..DEEP_POLL_CAP].iter().all(|p| p.id > 3));
    }

    #[test]
    fn inbox_provider_reads_threads_votes_and_gates_and_labels_system_entries() {
        let mut pages = vec![
            Ok(json!({"authenticatedUser":{"id":"me"}})),
            Ok(json!({"value":[wire_pr(1,"me",false,false)]})),
            Ok(json!({"value":[]})),
            Ok(json!({"value":[
                {"id":4,"isDeleted":false,"status":"closed","lastUpdatedDate":"2026-01-02T00:00:30Z","comments":[
                    {"id":1,"commentType":"text","content":"Looks good","publishedDate":"2026-01-02T00:00:00Z",
                        "author":{"id":"dev","displayName":"Dev"}},
                    {"id":2,"commentType":"system","content":"Dev voted 10","publishedDate":"2026-01-03T00:00:00Z",
                        "author":{"id":"dev","displayName":"Dev"}},
                    {"id":3,"commentType":"text","content":"gone","publishedDate":"2026-01-04T00:00:00Z",
                        "isDeleted":true,"author":{"id":"dev","displayName":"Dev"}}]},
                {"id":5,"isDeleted":true,"comments":[
                    {"id":1,"commentType":"text","content":"hidden","publishedDate":"2026-01-05T00:00:00Z",
                        "author":{"id":"dev","displayName":"Dev"}}]}]})),
            Ok(json!({"value":[
                {"evaluationId":"e1","status":"rejected",
                    "configuration":{"settings":{"displayName":"CI build"},"type":{"displayName":"Build"}}},
                {"evaluationId":"e2","status":"queued","configuration":{"type":{"displayName":"Required reviewers"}}},
                {"status":"approved"}]})),
        ];
        pages.truncate(5);
        let http = transport(pages);
        let (_, prs) = fetch_watched(
            &http,
            &AdoRepo::parse("https://dev.azure.com/org/proj/_git/repo").unwrap(),
            WatchMode::Reviewer,
            &[],
        )
        .unwrap();
        let detail = prs[0].deep.as_ref().unwrap();
        assert_eq!(detail.comments.len(), 2);
        assert_eq!(detail.comments[0].thread_id, 4);
        assert_eq!(
            detail.comments[0].thread_resolved_at.as_deref(),
            Some("2026-01-02T00:00:30Z")
        );
        assert!(!detail.comments[0].is_system);
        assert!(detail.comments[1].is_system);
        assert_eq!(detail.votes.len(), 1);
        assert_eq!(
            detail
                .policies
                .iter()
                .map(|p| (p.name.as_str(), p.status.as_str()))
                .collect::<Vec<_>>(),
            vec![("CI build", "rejected"), ("Required reviewers", "queued")]
        );
    }

    #[test]
    fn inbox_provider_never_accepts_failed_or_malformed_partial_snapshots() {
        let repo = AdoRepo::parse("https://dev.azure.com/org/proj/_git/repo").unwrap();
        for last in [
            Err("Connection failed".into()),
            Ok(json!({"unexpected":[]})),
            Ok(json!({"value":[wire_pr(1,"me",false,false)]})),
        ] {
            let http = transport(vec![
                Ok(json!({"authenticatedUser":{"id":"me"}})),
                Ok(json!({"value":[wire_pr(1,"me",false,false)]})),
                last,
            ]);
            assert!(fetch_watched(&http, &repo, WatchMode::Reviewer, &[]).is_err());
        }
        // A thread or gate read that fails must sink the whole pass: a PR
        // reported with an empty comment list would silently move its watermark
        // forward and swallow the discussion it could not read.
        for detail in [Err("Threads unavailable".into()), Ok(json!({"nope":[]}))] {
            let http = transport(vec![
                Ok(json!({"authenticatedUser":{"id":"me"}})),
                Ok(json!({"value":[wire_pr(1,"me",false,false)]})),
                Ok(json!({"value":[]})),
                detail,
            ]);
            assert!(fetch_watched(&http, &repo, WatchMode::Reviewer, &[]).is_err());
        }
        let http = transport(vec![Ok(json!({"authenticatedUser":{"id":""}}))]);
        assert!(fetch_watched(&http, &repo, WatchMode::Reviewer, &[]).is_err());
    }

    #[test]
    fn inbox_failed_poll_does_not_establish_baseline_and_drafts_can_become_ready() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        record_error(&db, &target, "Run az login").unwrap();
        assert_eq!(
            snapshot(&db).unwrap().repos[0].error.as_deref(),
            Some("Run az login")
        );
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        assert!(snapshot(&db).unwrap().items.is_empty());
        // The provider omits draft PR 2 until ready.
        apply(&mut db, &target, "me", &[pr(1), pr(2)]).unwrap();
        let state = snapshot(&db).unwrap();
        assert_eq!(state.items[0].pr_id, 2);
        assert!(state.repos[0].error.is_none());
        assert!(state.repos[0].last_checked.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn inbox_token_command_is_bounded_and_never_returns_raw_credentials_in_errors() {
        use std::process::Command;
        use std::time::Duration;
        let mut valid = Command::new("sh");
        valid.args(["-c", "printf '{\"accessToken\":\"test-token\"}'"]);
        assert_eq!(
            read_azure_token(&mut valid, Duration::from_secs(1)).unwrap(),
            "test-token"
        );
        for script in [
            "printf 'SECRET malformed output'",
            "printf 'SECRET stderr' >&2; exit 1",
            "printf '{\"accessToken\":\"\"}'",
        ] {
            let mut command = Command::new("sh");
            command.args(["-c", script]);
            let error = read_azure_token(&mut command, Duration::from_secs(1)).unwrap_err();
            assert!(error.contains("az login"));
            assert!(!error.contains("SECRET"));
        }
        let mut slow = Command::new("sh");
        slow.args(["-c", "exec sleep 2"]);
        assert!(read_azure_token(&mut slow, Duration::from_millis(20))
            .unwrap_err()
            .contains("timed out"));
    }

    #[test]
    fn inbox_http_transport_sends_bearer_and_refuses_redirects_and_auth_errors() {
        use std::io::{Read, Write};
        for (status, body) in [
            ("200 OK", "{\"value\":[]}"),
            ("302 Found", "SECRET"),
            ("401 Unauthorized", "SECRET"),
            ("200 OK", "SECRET"),
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buffer = [0; 4096];
                let len = stream.read(&mut buffer).unwrap();
                let request = String::from_utf8_lossy(&buffer[..len]).to_ascii_lowercase();
                assert!(request.contains("authorization: bearer test-token"));
                write!(stream,"HTTP/1.1 {status}\r\nContent-Length: {}\r\nLocation: https://example.invalid/\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            });
            let http = AdoTransport {
                client: reqwest::blocking::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(std::time::Duration::from_secs(2))
                    .build()
                    .unwrap(),
                token: "test-token".into(),
            };
            let result = http.get(reqwest::Url::parse(&url).unwrap());
            if body == "{\"value\":[]}" {
                assert!(result.is_ok());
            } else {
                let error = result.unwrap_err();
                assert!(!error.contains("SECRET"));
                if status.starts_with("401") {
                    assert!(error.contains("az login"));
                }
                if status.starts_with("302") {
                    assert!(error.contains("302"));
                }
            }
            server.join().unwrap();
        }
    }

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        crate::db::init_db(&db).unwrap();
        db.execute("INSERT INTO projects (id,name,directory,git_remote,color,created_at,updated_at)
            VALUES ('p','Repo','/repo','https://dev.azure.com/org/project/_git/repo','#fff','t','t')", []).unwrap();
        db
    }

    /// Watches a repo as its PR reviews thread does (`thread-<project>`), in
    /// `mode`; `Off` pauses the thread.
    fn configure(db: &Connection, project: &str, mode: WatchMode) -> Result<(), String> {
        let id = format!("thread-{project}");
        db.execute(
            "INSERT OR IGNORE INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES (?1, ?1, '/repo', 'pipeline', 'x', 'x')",
            [&id],
        )
        .unwrap();
        db.execute(
            "INSERT OR IGNORE INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES ('tile-' || ?1, ?1, 'pipeline', '{}', 'x', 'x')",
            [&id],
        )
        .unwrap();
        let template = crate::pipeline_templates::builtins()
            .into_iter()
            .find(|t| t.id == "pr-reviews")
            .unwrap();
        let mut config = crate::pipelines::pipeline(db, &id)?
            .map(|p| p.config)
            .unwrap_or_else(|| {
                crate::pipeline_templates::Config::new(
                    template,
                    [("repository".to_string(), project.to_string())].into(),
                )
            });
        if mode != WatchMode::Off {
            config
                .inputs
                .insert("watch".into(), mode.as_str().to_string());
        }
        crate::pipelines::set_config(db, &id, &config)?;
        // As if it had always watched: these tests are set in the past.
        db.execute(
            "UPDATE pr_watchers SET reviewer_since=NULL, author_since=NULL",
            [],
        )
        .unwrap();
        db.execute(
            "UPDATE pipelines SET paused = ?2 WHERE workstream_id = ?1",
            params![id, mode == WatchMode::Off],
        )
        .unwrap();
        Ok(())
    }

    /// One poll's result, through the repo's threads (no runtime: the runs
    /// it starts wait).
    fn apply(
        db: &mut Connection,
        target: &Target,
        identity: &str,
        prs: &[WatchedPr],
    ) -> Result<(), String> {
        apply_and_publish(
            db,
            std::path::Path::new("/nonexistent"),
            target,
            identity,
            prs,
            &mut vec![],
        )
        .map(|_| ())
    }

    /// A review assignment with no deep state read yet.
    fn pr(id: u64) -> WatchedPr {
        WatchedPr {
            id,
            title: format!("PR {id}"),
            author: "Author".into(),
            role: PrRole::Reviewer,
            also_reviewer: false,
            status: "active".into(),
            deep: None,
        }
    }

    fn mine(id: u64) -> WatchedPr {
        WatchedPr {
            role: PrRole::Author,
            ..pr(id)
        }
    }

    fn comment(thread: i64, id: i64, author: &str, at: &str) -> PrComment {
        PrComment {
            thread_id: thread,
            id,
            published_at: at.into(),
            author_id: author.into(),
            author: format!("{author} display"),
            text: format!("Comment {id}"),
            is_system: false,
            thread_resolved_at: None,
        }
    }

    /// A comment whose thread was resolved at `resolved` (ISO time).
    fn resolved(c: PrComment, resolved: &str) -> PrComment {
        PrComment {
            thread_resolved_at: Some(resolved.into()),
            ..c
        }
    }

    fn comment_items(db: &Connection) -> Vec<(String, bool)> {
        snapshot(db)
            .unwrap()
            .items
            .into_iter()
            .filter(|i| i.kind == "comment")
            .map(|i| (i.summary, i.is_read))
            .collect()
    }

    fn with_detail(pr: WatchedPr, detail: PrDetail) -> WatchedPr {
        WatchedPr {
            deep: Some(detail),
            ..pr
        }
    }

    fn kinds(db: &Connection) -> Vec<(String, u64)> {
        snapshot(db)
            .unwrap()
            .items
            .into_iter()
            .map(|i| (i.kind, i.pr_id))
            .collect()
    }

    #[test]
    fn inbox_baselines_silently_then_deduplicates_and_preserves_read_state() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        assert!(snapshot(&db).unwrap().items.is_empty());
        apply(&mut db, &target, "me", &[pr(1), pr(2)]).unwrap();
        let item = snapshot(&db).unwrap().items.remove(0);
        assert_eq!(item.pr_id, 2);
        assert!(!item.is_read);
        set_read(&db, &item.id, true).unwrap();
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(&mut db, &target, "me", &[pr(2)]).unwrap();
        let items = snapshot(&db).unwrap().items;
        assert_eq!(items.len(), 1);
        assert!(items[0].is_read);
        set_read(&db, &item.id, false).unwrap();
        assert!(!snapshot(&db).unwrap().items[0].is_read);
    }

    #[test]
    fn inbox_paused_or_changed_threads_reject_in_flight_results() {
        let mut db = db();
        assert!(targets(&db).unwrap().is_empty());
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let old = targets(&db).unwrap().remove(0);
        configure(&db, "p", WatchMode::Off).unwrap();
        apply(&mut db, &old, "me", &[]).unwrap();
        configure(&db, "p", WatchMode::Both).unwrap();
        apply(&mut db, &old, "me", &[]).unwrap();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let current = targets(&db).unwrap().remove(0);
        apply(&mut db, &current, "me", &[pr(1)]).unwrap();
        assert!(
            snapshot(&db).unwrap().items.is_empty(),
            "stale result must not establish baseline"
        );
    }

    #[test]
    fn inbox_identity_changes_start_a_silent_separate_baseline() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        apply(&mut db, &target, "other", &[pr(2)]).unwrap();
        assert!(snapshot(&db).unwrap().items.is_empty());
        apply(&mut db, &target, "other", &[pr(2), pr(3)]).unwrap();
        assert_eq!(snapshot(&db).unwrap().items[0].pr_id, 3);
    }

    #[test]
    fn inbox_an_expired_event_is_not_reported_again() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        assert_eq!(kinds(&db), vec![("assigned".into(), 1)]);
        db.execute_batch("UPDATE pr_inbox_events SET is_read=1, created_at='2000-01-01T00:00:00Z'")
            .unwrap();
        crate::inbox_retention::expire(&db, "2026-01-01T00:00:00Z").unwrap();
        assert!(kinds(&db).is_empty());
        // The poller forgets the PR and sees it again: still nothing new.
        db.execute_batch("DELETE FROM pr_inbox_seen").unwrap();
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        assert!(kinds(&db).is_empty());
    }

    #[test]
    fn inbox_reports_comments_from_others_once_and_never_the_users_own() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        // First sight of the PR *and* of its thread: both silent.
        let first = with_detail(
            pr(1),
            PrDetail {
                comments: vec![comment(1, 1, "dev", "2026-01-01T00:00:00Z")],
                ..Default::default()
            },
        );
        apply(&mut db, &target, "me", std::slice::from_ref(&first)).unwrap();
        assert_eq!(kinds(&db), vec![("assigned".into(), 1)]);

        let second = with_detail(
            pr(1),
            PrDetail {
                comments: vec![
                    comment(1, 1, "dev", "2026-01-01T00:00:00Z"),
                    comment(1, 2, "dev", "2026-01-02T00:00:00Z"),
                    comment(2, 1, "ME", "2026-01-03T00:00:00Z"),
                    PrComment {
                        is_system: true,
                        ..comment(2, 2, "dev", "2026-01-04T00:00:00Z")
                    },
                ],
                ..Default::default()
            },
        );
        apply(&mut db, &target, "me", std::slice::from_ref(&second)).unwrap();
        let items = snapshot(&db).unwrap().items;
        let comments: Vec<_> = items.iter().filter(|i| i.kind == "comment").collect();
        assert_eq!(comments.len(), 1, "own and system entries stay quiet");
        assert!(comments[0].summary.contains("dev display commented"));

        // Replaying the same page must not repeat the notification, and the
        // watermark must have cleared the user's own later comment too.
        apply(&mut db, &target, "me", &[second]).unwrap();
        assert_eq!(
            snapshot(&db)
                .unwrap()
                .items
                .iter()
                .filter(|i| i.kind == "comment")
                .count(),
            1
        );
    }

    #[test]
    fn a_comment_closed_within_a_minute_of_posting_arrives_already_read() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        let empty = with_detail(pr(1), PrDetail::default());
        apply(&mut db, &target, "me", std::slice::from_ref(&empty)).unwrap();

        let page = with_detail(
            pr(1),
            PrDetail {
                comments: vec![
                    // An AI reviewer: "no feedback", thread closed 20 s later.
                    resolved(
                        comment(1, 1, "bot", "2026-01-02T10:00:00.1234567Z"),
                        "2026-01-02T10:00:20Z",
                    ),
                    // A person's thread resolved an hour later still notifies.
                    resolved(
                        comment(2, 1, "dev", "2026-01-02T11:00:00Z"),
                        "2026-01-02T12:00:00Z",
                    ),
                    // An open thread notifies as before.
                    comment(3, 1, "dev", "2026-01-02T13:00:00Z"),
                ],
                ..Default::default()
            },
        );
        apply(&mut db, &target, "me", &[page]).unwrap();
        let mut items = comment_items(&db);
        items.sort();
        assert_eq!(
            items,
            vec![
                ("bot display commented: Comment 1".into(), true),
                ("dev display commented: Comment 1".into(), false),
                ("dev display commented: Comment 1".into(), false),
            ]
        );
    }

    #[test]
    fn a_comment_seen_open_is_marked_read_once_its_thread_closes_within_a_minute() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(1), PrDetail::default())],
        )
        .unwrap();
        // The check lands between the bot's post and its close.
        let open = comment(1, 1, "bot", "2026-01-02T10:00:00Z");
        let late = comment(2, 1, "dev", "2026-01-02T10:00:00Z");
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(
                pr(1),
                PrDetail {
                    comments: vec![open.clone(), late.clone()],
                    ..Default::default()
                },
            )],
        )
        .unwrap();
        assert!(comment_items(&db).iter().all(|(_, read)| !read));

        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(
                pr(1),
                PrDetail {
                    comments: vec![
                        resolved(open, "2026-01-02T10:00:45Z"),
                        resolved(late, "2026-01-02T10:05:00Z"),
                    ],
                    ..Default::default()
                },
            )],
        )
        .unwrap();
        let read = comment_items(&db).iter().filter(|(_, read)| *read).count();
        assert_eq!(read, 1, "only the thread closed within a minute");
    }

    #[test]
    fn closed_within_reads_ado_times_and_resolved_statuses() {
        assert!(closed_within_grace(
            "2026-01-02T10:00:00.1234567Z",
            Some("2026-01-02T10:00:59.9Z")
        ));
        assert!(!closed_within_grace(
            "2026-01-02T10:00:00Z",
            Some("2026-01-02T10:01:01Z")
        ));
        assert!(!closed_within_grace("2026-01-02T10:00:00Z", None));
        assert!(closed_within_grace(
            "2026-01-02T23:59:50Z",
            Some("2026-01-03T00:00:20Z")
        ));
        assert!(!closed_within_grace(
            "garbage",
            Some("2026-01-03T00:00:20Z")
        ));
        for status in ["fixed", "closed", "wontFix", "byDesign"] {
            assert!(is_resolved_status(status), "{status}");
        }
        for status in ["active", "pending", "unknown", ""] {
            assert!(!is_resolved_status(status), "{status}");
        }
    }

    #[test]
    fn inbox_reports_vote_and_build_gate_transitions_but_not_unsettled_ones() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        let base = PrDetail {
            votes: vec![PrVote {
                reviewer_id: "dev".into(),
                reviewer: "Dev".into(),
                vote: 0,
            }],
            policies: vec![PrPolicy {
                id: "e1".into(),
                name: "CI build".into(),
                status: "queued".into(),
            }],
            ..Default::default()
        };
        apply(&mut db, &target, "me", &[with_detail(pr(1), base.clone())]).unwrap();
        apply(&mut db, &target, "me", &[with_detail(pr(1), base)]).unwrap();
        assert_eq!(kinds(&db), vec![("assigned".into(), 1)], "nothing changed");

        let moved = PrDetail {
            votes: vec![PrVote {
                reviewer_id: "DEV".into(),
                reviewer: "Dev".into(),
                vote: 10,
            }],
            policies: vec![
                PrPolicy {
                    id: "e1".into(),
                    name: "CI build".into(),
                    status: "rejected".into(),
                },
                PrPolicy {
                    id: "e2".into(),
                    name: "Linting".into(),
                    status: "running".into(),
                },
            ],
            ..Default::default()
        };
        apply(&mut db, &target, "me", &[with_detail(pr(1), moved.clone())]).unwrap();
        let items = snapshot(&db).unwrap().items;
        let vote = items.iter().find(|i| i.kind == "vote").unwrap();
        assert_eq!(vote.summary, "Dev approved");
        let gates: Vec<_> = items.iter().filter(|i| i.kind == "policy").collect();
        assert_eq!(gates.len(), 1, "queued and running are not outcomes");
        assert_eq!(gates[0].summary, "CI build failed");

        apply(&mut db, &target, "me", &[with_detail(pr(1), moved)]).unwrap();
        assert_eq!(
            snapshot(&db)
                .unwrap()
                .items
                .iter()
                .filter(|i| i.kind == "vote" || i.kind == "policy")
                .count(),
            2
        );
    }

    fn gate(name: &str, status: &str) -> PrDetail {
        PrDetail {
            policies: vec![PrPolicy {
                id: format!("{name}-id"),
                name: name.into(),
                status: status.into(),
            }],
            ..Default::default()
        }
    }

    /// Reads a PR's gate as queued first, so the settled outcome that follows
    /// is a reported transition rather than part of the silent first read.
    fn settle_gate(db: &mut Connection, target: &Target, id: u64, name: &str, status: &str) {
        apply(
            db,
            target,
            "me",
            &[with_detail(pr(id), gate(name, "queued"))],
        )
        .unwrap();
        apply(db, target, "me", &[with_detail(pr(id), gate(name, status))]).unwrap();
    }

    #[test]
    fn inbox_muting_a_gate_outcome_silences_it_everywhere_and_reads_the_old_ones() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        settle_gate(&mut db, &target, 1, "Comment requirements", "approved");
        settle_gate(&mut db, &target, 2, "Comment requirements", "approved");
        let items = snapshot(&db).unwrap().items;
        let passed: Vec<_> = items.iter().filter(|i| i.kind == "policy").collect();
        assert_eq!(passed.len(), 2);
        assert_eq!(passed[0].subject, "Comment requirements");
        assert_eq!(passed[0].outcome, "approved");

        let rule = mute(&db, &passed[0].id).unwrap();
        assert_eq!(
            (
                rule.kind.as_str(),
                rule.subject.as_str(),
                rule.outcome.as_str()
            ),
            ("policy", "Comment requirements", "approved")
        );
        assert_eq!(rule.workstream_ids, ["thread-p"]);
        let thread = crate::pipelines::pipeline(&db, "thread-p")
            .unwrap()
            .unwrap();
        assert_eq!(
            thread.config.mutes.keys().collect::<Vec<_>>(),
            ["policy:Comment requirements:approved"],
            "in the repo's thread's settings"
        );
        let after = snapshot(&db).unwrap();
        assert!(
            after
                .items
                .iter()
                .filter(|i| i.kind == "policy")
                .all(|i| i.is_read),
            "every existing event of the muted kind is marked read"
        );
        assert!(
            after
                .items
                .iter()
                .any(|i| i.kind == "assigned" && !i.is_read),
            "others untouched"
        );

        // A later PR passing the same gate is not recorded at all.
        settle_gate(&mut db, &target, 3, "comment REQUIREMENTS", "approved");
        // The same gate failing is a different outcome, so it still notifies.
        settle_gate(&mut db, &target, 4, "Comment requirements", "rejected");
        let gates: Vec<_> = snapshot(&db)
            .unwrap()
            .items
            .into_iter()
            .filter(|i| i.kind == "policy")
            .map(|i| (i.pr_id, i.outcome))
            .collect();
        assert!(!gates.iter().any(|(id, _)| *id == 3));
        assert!(gates.contains(&(4, "rejected".into())));
    }

    /// Mute all (ADR 045): a PR event while muted is dropped, and its
    /// watermark advances, so nothing replays after unmuting.
    #[test]
    fn inbox_mute_all_drops_pr_events_and_nothing_replays() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(3), PrDetail::default())],
        )
        .unwrap();
        let before = snapshot(&db).unwrap().items.len();
        crate::inbox_mute::mute(&db, None).unwrap();
        let commented = PrDetail {
            comments: vec![comment(1, 1, "dev", "2026-01-02T00:00:00Z")],
            ..Default::default()
        };
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(3), commented.clone()), pr(4)],
        )
        .unwrap();
        assert_eq!(
            snapshot(&db).unwrap().items.len(),
            before,
            "nothing recorded while muted"
        );
        crate::inbox_mute::unmute(&db).unwrap();
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(3), commented), pr(4)],
        )
        .unwrap();
        assert_eq!(
            snapshot(&db).unwrap().items.len(),
            before,
            "the muted comment never appears"
        );
        apply(&mut db, &target, "me", &[pr(3), pr(4), pr(5)]).unwrap();
        assert_eq!(
            snapshot(&db).unwrap().items.len(),
            before + 1,
            "new events record again"
        );
    }

    /// f8: with the app closed (or polls failing) through a mute, the first
    /// poll after it drops comments posted during the mute and silently
    /// re-baselines transitions that carry no time (votes, gates, closures,
    /// assignments); later ones notify as usual.
    #[test]
    fn inbox_events_from_a_mute_the_app_never_polled_through_never_appear() {
        let at = |t: &str| crate::pipeline_digest::parse_time(t).unwrap();
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(3), PrDetail::default())],
        )
        .unwrap();
        let before = snapshot(&db).unwrap().items.len();
        // The last successful poll was before the mute; then the app closed.
        db.execute_batch(
            "UPDATE pr_inbox_state SET last_checked='2026-03-01T09:00:00Z';
            UPDATE pr_inbox_seen SET last_seen='2026-03-01T09:00:00Z', last_deep='2026-03-01T09:00:00Z';",
        )
        .unwrap();
        crate::inbox_mute::mute_at(&db, None, at("2026-03-01T10:00:00Z")).unwrap();
        crate::inbox_mute::unmute_at(&db, at("2026-03-05T10:00:00Z")).unwrap();
        let vote = |v: i64| PrVote {
            reviewer_id: "dev".into(),
            reviewer: "Dev".into(),
            vote: v,
        };
        let away = PrDetail {
            comments: vec![
                comment(1, 1, "dev", "2026-03-02T00:00:00Z"),
                comment(1, 2, "dev", "2026-03-05T11:00:00Z"),
            ],
            votes: vec![vote(10)],
            ..Default::default()
        };
        apply(&mut db, &target, "me", &[with_detail(pr(3), away), pr(4)]).unwrap();
        let summaries: Vec<String> = snapshot(&db)
            .unwrap()
            .items
            .into_iter()
            .map(|i| i.summary)
            .collect();
        assert_eq!(summaries.len(), before + 1, "{summaries:?}");
        assert!(
            summaries[0].contains("Comment 2"),
            "only the comment after the mute: {summaries:?}"
        );
        // Later transitions notify again.
        let later = PrDetail {
            comments: vec![comment(1, 2, "dev", "2026-03-05T11:00:00Z")],
            votes: vec![vote(-10)],
            ..Default::default()
        };
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(3), later), pr(4), pr(5)],
        )
        .unwrap();
        let kinds: Vec<String> = snapshot(&db)
            .unwrap()
            .items
            .into_iter()
            .map(|i| i.kind)
            .collect();
        assert!(kinds.contains(&"vote".to_string()), "{kinds:?}");
        assert_eq!(
            kinds.iter().filter(|k| *k == "assigned").count(),
            2,
            "{kinds:?}"
        );
    }

    /// r2-f5: a mute whose end passed while the app was closed is resolved at
    /// the start of the snapshot: untimed transitions re-baseline, and a
    /// comment after its end still notifies.
    #[test]
    fn inbox_a_mute_expired_while_closed_is_resolved_before_the_snapshot() {
        let at = |t: &str| crate::pipeline_digest::parse_time(t).unwrap();
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(3), PrDetail::default())],
        )
        .unwrap();
        let before = snapshot(&db).unwrap().items.len();
        db.execute_batch(
            "UPDATE pr_inbox_state SET last_checked='2026-03-01T09:00:00Z';
            UPDATE pr_inbox_seen SET last_seen='2026-03-01T09:00:00Z', last_deep='2026-03-01T09:00:00Z';",
        )
        .unwrap();
        crate::inbox_mute::mute_at(
            &db,
            Some("2026-03-05T10:00:00Z"),
            at("2026-03-01T10:00:00Z"),
        )
        .unwrap();
        let away = PrDetail {
            comments: vec![
                comment(1, 1, "dev", "2026-03-02T00:00:00Z"),
                comment(1, 2, "dev", "2026-03-05T11:00:00Z"),
            ],
            votes: vec![PrVote {
                reviewer_id: "dev".into(),
                reviewer: "Dev".into(),
                vote: 10,
            }],
            ..Default::default()
        };
        apply(&mut db, &target, "me", &[with_detail(pr(3), away)]).unwrap();
        let summaries: Vec<String> = snapshot(&db)
            .unwrap()
            .items
            .into_iter()
            .map(|i| i.summary)
            .collect();
        assert_eq!(summaries.len(), before + 1, "{summaries:?}");
        assert!(summaries[0].contains("Comment 2"), "{summaries:?}");
    }

    /// r2-f5: the baseline is per PR: one whose detail wasn't read since the
    /// mute (outside the deep-poll cap) doesn't replay its transitions later.
    #[test]
    fn inbox_a_pr_outside_the_deep_poll_cap_rebaselines_when_next_read() {
        let at = |t: &str| crate::pipeline_digest::parse_time(t).unwrap();
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(3), PrDetail::default())],
        )
        .unwrap();
        let before = snapshot(&db).unwrap().items.len();
        db.execute_batch(
            "UPDATE pr_inbox_state SET last_checked='2026-03-01T09:00:00Z';
            UPDATE pr_inbox_seen SET last_seen='2026-03-01T09:00:00Z', last_deep='2026-03-01T09:00:00Z';",
        )
        .unwrap();
        crate::inbox_mute::mute_at(&db, None, at("2026-03-01T10:00:00Z")).unwrap();
        crate::inbox_mute::unmute_at(&db, at("2026-03-05T10:00:00Z")).unwrap();
        // First poll after: PR 3 is past the deep-poll cap; its detail isn't read.
        apply(&mut db, &target, "me", &[pr(3)]).unwrap();
        let voted = PrDetail {
            votes: vec![PrVote {
                reviewer_id: "dev".into(),
                reviewer: "Dev".into(),
                vote: 10,
            }],
            ..Default::default()
        };
        apply(&mut db, &target, "me", &[with_detail(pr(3), voted)]).unwrap();
        assert_eq!(
            snapshot(&db).unwrap().items.len(),
            before,
            "the vote from the mute isn't replayed"
        );
        let rejected = PrDetail {
            votes: vec![PrVote {
                reviewer_id: "dev".into(),
                reviewer: "Dev".into(),
                vote: -10,
            }],
            ..Default::default()
        };
        apply(&mut db, &target, "me", &[with_detail(pr(3), rejected)]).unwrap();
        assert_eq!(
            snapshot(&db).unwrap().items.len(),
            before + 1,
            "a later vote notifies"
        );
    }

    #[test]
    fn inbox_mutes_cover_votes_comments_assignments_and_closures() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        let bot = |id: u64| WatchedPr {
            author: "Bot".into(),
            ..pr(id)
        };
        apply(&mut db, &target, "me", &[bot(1)]).unwrap();
        let assigned = snapshot(&db).unwrap().items.remove(0);
        assert_eq!(
            (assigned.kind.as_str(), assigned.subject.as_str()),
            ("assigned", "Bot")
        );
        mute(&db, &assigned.id).unwrap();
        apply(&mut db, &target, "me", &[bot(1), bot(2), pr(3)]).unwrap();
        let assigned: Vec<_> = snapshot(&db)
            .unwrap()
            .items
            .into_iter()
            .filter(|i| i.kind == "assigned")
            .map(|i| i.pr_id)
            .collect();
        assert_eq!(
            assigned,
            vec![3, 1],
            "Bot's PRs no longer announce assignments"
        );

        let vote = |v: i64| PrDetail {
            votes: vec![PrVote {
                reviewer_id: "dev".into(),
                reviewer: "Dev".into(),
                vote: v,
            }],
            comments: vec![comment(
                1,
                v.unsigned_abs() as i64 + 1,
                "dev",
                &format!("2026-01-0{}T00:00:00Z", v.unsigned_abs() % 9 + 1),
            )],
            ..Default::default()
        };
        apply(&mut db, &target, "me", &[with_detail(pr(3), vote(0))]).unwrap();
        apply(&mut db, &target, "me", &[with_detail(pr(3), vote(10))]).unwrap();
        let items = snapshot(&db).unwrap().items;
        let approved = items.iter().find(|i| i.kind == "vote").unwrap();
        assert_eq!(
            (approved.subject.as_str(), approved.outcome.as_str()),
            ("Dev", "10")
        );
        let said = items.iter().find(|i| i.kind == "comment").unwrap();
        assert_eq!(
            (said.subject.as_str(), said.outcome.as_str()),
            ("dev display", "")
        );
        mute(&db, &approved.id).unwrap();
        mute(&db, &said.id).unwrap();
        apply(&mut db, &target, "me", &[with_detail(pr(3), vote(-5))]).unwrap();
        apply(&mut db, &target, "me", &[with_detail(pr(3), vote(10))]).unwrap();
        let items = snapshot(&db).unwrap().items;
        let votes: Vec<_> = items
            .iter()
            .filter(|i| i.kind == "vote")
            .map(|i| i.outcome.clone())
            .collect();
        assert_eq!(
            votes,
            vec!["-5".to_string(), "10".to_string()],
            "a muted vote value stays quiet; others notify"
        );
        assert_eq!(
            items.iter().filter(|i| i.kind == "comment").count(),
            1,
            "dev's comments stay quiet"
        );

        let done = WatchedPr {
            status: "completed".into(),
            ..pr(3)
        };
        apply(&mut db, &target, "me", &[done]).unwrap();
        let closed = snapshot(&db)
            .unwrap()
            .items
            .into_iter()
            .find(|i| i.kind == "closed")
            .unwrap();
        assert_eq!(
            (closed.subject.as_str(), closed.outcome.as_str()),
            ("Author", "completed")
        );
    }

    #[test]
    fn inbox_lifting_a_mute_in_the_thread_tracks_again_without_replaying_what_was_skipped() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        settle_gate(&mut db, &target, 1, "CI", "approved");
        let id = snapshot(&db)
            .unwrap()
            .items
            .into_iter()
            .find(|i| i.kind == "policy")
            .unwrap()
            .id;
        mute(&db, &id).unwrap();
        settle_gate(&mut db, &target, 2, "CI", "approved");
        let mut config = crate::pipelines::pipeline(&db, "thread-p")
            .unwrap()
            .unwrap()
            .config;
        assert_eq!(config.mutes.len(), 1);
        config.mutes.clear();
        crate::pipelines::set_config(&db, "thread-p", &config).unwrap();
        apply(
            &mut db,
            &target,
            "me",
            &[with_detail(pr(2), gate("CI", "approved"))],
        )
        .unwrap();
        let gates = |db: &Connection| {
            snapshot(db)
                .unwrap()
                .items
                .into_iter()
                .filter(|i| i.kind == "policy")
                .map(|i| i.pr_id)
                .collect::<Vec<_>>()
        };
        assert_eq!(gates(&db), vec![1], "the skipped outcome is not replayed");
        settle_gate(&mut db, &target, 5, "CI", "approved");
        assert_eq!(gates(&db), vec![5, 1], "new outcomes notify again");
        assert!(mute(&db, "missing").is_err());
    }

    /// AT-13: what the first poll after a start finds runs once, as one batch.
    #[test]
    fn the_events_one_poll_finds_run_as_one_batch_and_only_taken_ones_are_recorded() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        let mut config = crate::pipelines::pipeline(&db, "thread-p")
            .unwrap()
            .unwrap()
            .config;
        config
            .mutes
            .insert("assigned:Muted".into(), crate::pipeline_templates::FOREVER);
        crate::pipelines::set_config(&db, "thread-p", &config).unwrap();
        let muted = WatchedPr {
            author: "Muted".into(),
            ..pr(3)
        };
        apply(&mut db, &target, "me", &[pr(1), pr(2), muted]).unwrap();
        let runs = crate::pipelines::list(&db, Some("thread-p")).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].config.batch.len(), 2);
        let mut recorded = kinds(&db);
        recorded.sort();
        assert_eq!(
            recorded,
            [("assigned".to_string(), 1), ("assigned".to_string(), 2)]
        );
    }

    /// ADO drops a time's trailing zeros, so as text ".5Z" is after ".53Z".
    #[test]
    fn a_comment_a_moment_after_the_last_one_seen_is_still_newer() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        let mut comments = vec![comment(1, 1, "dev", "2026-01-01T00:00:10.5Z")];
        for count in [0, 1] {
            let detail = PrDetail {
                comments: comments.clone(),
                ..Default::default()
            };
            apply(&mut db, &target, "me", &[with_detail(pr(1), detail)]).unwrap();
            assert_eq!(comment_items(&db).len(), count);
            comments.push(comment(1, 2, "dev", "2026-01-01T00:00:10.53Z"));
        }
    }

    /// Each thread takes what happened while it watched, whichever other
    /// thread kept the repository polled, and a change with no time of its
    /// own that may be from before is left out.
    #[test]
    fn a_thread_paused_between_polls_gets_nothing_from_the_pause() {
        let mut db = db();
        configure(&db, "p", WatchMode::Both).unwrap();
        crate::ado_monitor::tests::copy_thread(&db, "thread-p", "other");
        let target = targets(&db).unwrap().remove(0);
        let ms = |at: &str| {
            crate::pipeline_digest::parse_time(at)
                .unwrap()
                .timestamp_millis()
        };
        let detail = |comments: Vec<PrComment>, vote: i64| {
            with_detail(
                pr(1),
                PrDetail {
                    comments,
                    votes: vec![PrVote {
                        reviewer_id: "r".into(),
                        reviewer: "Rev".into(),
                        vote,
                    }],
                    ..Default::default()
                },
            )
        };
        apply(&mut db, &target, "me", &[detail(vec![], 0)]).unwrap();
        db.execute_batch("UPDATE pr_inbox_seen SET last_deep='2026-03-02T10:00:00.000Z'")
            .unwrap();
        let pause = |paused: bool, at: &str| {
            crate::pipeline_schedule::set_paused(&db, "thread-p", paused, ms(at)).unwrap()
        };
        pause(true, "2026-03-02T10:01:00Z");
        pause(false, "2026-03-02T10:03:00Z");
        let seen = [
            comment(1, 1, "dev", "2026-03-02T10:02:00Z"),
            comment(1, 2, "dev", "2026-03-02T10:04:00Z"),
        ];
        apply(&mut db, &target, "me", &[detail(seen.to_vec(), 10)]).unwrap();
        let took = |db: &Connection, ws: &str| {
            let mut all: Vec<String> = crate::pipeline_events::events(db, ws, 9)
                .unwrap()
                .iter()
                .map(|e| e.payload["detail"].as_str().unwrap().to_string())
                .collect();
            all.sort();
            all
        };
        assert_eq!(took(&db, "thread-p"), ["dev display commented: Comment 2"]);
        assert_eq!(took(&db, "other").len(), 3);
        // Its other settings leave what it takes alone; a new role starts now.
        let since = |db: &Connection| -> (Option<String>, Option<String>) {
            db.query_row(
                "SELECT reviewer_since, author_since FROM pr_watchers WHERE workstream_id='thread-p'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        let mut config = crate::pipelines::pipeline(&db, "thread-p")
            .unwrap()
            .unwrap()
            .config;
        for (watch, at) in [
            ("reviewer", "2026-03-02T11:00:00Z"),
            ("both", "2026-03-02T12:00:00Z"),
        ] {
            config.inputs.insert("watch".into(), watch.into());
            crate::pipelines::set_config_at(&db, "thread-p", &config, ms(at)).unwrap();
        }
        assert_eq!(
            since(&db),
            (
                Some("2026-03-02T10:03:00.000Z".into()),
                Some("2026-03-02T12:00:00.000Z".into())
            )
        );
    }

    /// A source that can't be read says so in the Inbox, and the other is
    /// still listed and polled.
    #[test]
    fn a_source_that_cannot_be_read_never_empties_or_stops_the_other() {
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};
        struct Quiet;
        impl JsonTransport for Quiet {
            fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String> {
                if url.path().ends_with("connectionData") {
                    Ok(json!({"authenticatedUser":{"id":"me"}}))
                } else {
                    Ok(json!({"value":[]}))
                }
            }
        }
        let db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        db.execute_batch("ALTER TABLE ado_pipelines RENAME TO elsewhere;")
            .unwrap();
        let db = Arc::new(Mutex::new(db));
        let _poller = InboxPoller::start_with(
            Arc::clone(&db),
            std::path::PathBuf::from("/nonexistent"),
            || Ok(Quiet),
            Duration::from_secs(60),
            Duration::from_millis(5),
        );
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let inbox = snapshot(&db.lock().unwrap()).unwrap();
            if inbox.repos[0].last_checked.is_some() {
                assert_eq!(inbox.problems[0].source, "ADO pipelines");
                assert!(inbox.problems[0].message.starts_with("Couldn't be checked"));
                break;
            }
            assert!(Instant::now() < deadline, "the repository wasn't polled");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// The app closing (or a write failing) between a poll's state and its
    /// events loses nothing: both are kept or neither, and the next poll
    /// finds the events again.
    #[test]
    fn a_poll_that_fails_to_queue_its_events_keeps_none_of_its_state() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        for table in ["monitor_events", "pr_inbox_events"] {
            db.execute_batch(&format!(
                "CREATE TRIGGER boom BEFORE INSERT ON {table} BEGIN SELECT RAISE(ABORT, 'closed'); END;"
            ))
            .unwrap();
            apply(&mut db, &target, "me", &[pr(1)]).unwrap_err();
            db.execute_batch("DROP TRIGGER boom").unwrap();
            assert_eq!(
                crate::pipeline_events::events(&db, "thread-p", 9).unwrap(),
                []
            );
        }
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        assert_eq!(kinds(&db), [("assigned".to_string(), 1)]);
        assert_eq!(
            crate::pipelines::list(&db, Some("thread-p")).unwrap().len(),
            1
        );
    }

    /// Two threads on one repo, one for the PRs I review and one for mine:
    /// the poll reads both roles once, and each thread gets its own.
    #[test]
    fn each_thread_of_a_repo_gets_only_the_prs_of_the_role_it_watches() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        db.execute_batch(
            "INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES ('mine', 'mine', '/repo', 'pipeline', 'x', 'x');
             INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES ('tile-mine', 'mine', 'pipeline', '{}', 'x', 'x');",
        )
        .unwrap();
        let mut config = crate::pipelines::pipeline(&db, "thread-p")
            .unwrap()
            .unwrap()
            .config;
        config.inputs.insert("watch".into(), "author".into());
        crate::pipelines::set_config(&db, "mine", &config).unwrap();
        let all = targets(&db).unwrap();
        assert_eq!((all.len(), all[0].mode), (1, WatchMode::Both), "one poll");
        apply(&mut db, &all[0], "me", &[pr(1), mine(2)]).unwrap();
        let closed = |pr: WatchedPr| WatchedPr {
            status: "completed".into(),
            ..pr
        };
        apply(&mut db, &all[0], "me", &[closed(pr(1)), closed(mine(2))]).unwrap();
        let titles = |ws: &str| -> Vec<String> {
            crate::pipeline_events::events(&db, ws, 9)
                .unwrap()
                .into_iter()
                .map(|e| e.title)
                .collect()
        };
        assert_eq!(titles("thread-p"), ["PR #1 PR 1"]);
        assert_eq!(titles("mine"), ["PR #2 PR 2"]);
        assert_eq!(kinds(&db).len(), 2, "the Inbox lists both");
    }

    /// An event picked for a template without a trigger: every role, whatever
    /// its own inputs are called, and its run tells the user, not the Inbox.
    #[test]
    fn a_picked_pr_event_reads_no_input_and_lists_nothing_in_the_inbox() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let mut template = crate::pipeline_templates::builtins().remove(0);
        template.inputs.push(
            serde_json::from_value(
                serde_json::json!({ "id": "watch", "label": "Watch", "default": "author" }),
            )
            .unwrap(),
        );
        let mut config = crate::pipeline_templates::Config::new(
            template,
            [("prompt".to_string(), "Answer them".to_string())].into(),
        );
        config.trigger = Some(crate::pipeline_templates::EventTrigger {
            source: SOURCE.into(),
            subject: "p".into(),
        });
        crate::pipelines::set_config(&db, "thread-p", &config).unwrap();
        let target = targets(&db).unwrap().remove(0);
        assert_eq!(target.mode, WatchMode::Both);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        let events = crate::pipeline_events::events(&db, "thread-p", 9).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].title, "PR #1 PR 1");
        assert!(kinds(&db).is_empty());
    }

    /// AT-8: each repo's thread mutes its own kinds; Mute all silences
    /// every repo; a Notify step runs, never a Copilot turn.
    #[test]
    fn each_repos_thread_mutes_its_own_kinds_and_mute_all_silences_every_repo() {
        let mut db = db();
        db.execute("INSERT INTO projects (id,name,directory,git_remote,color,created_at,updated_at)
            VALUES ('b','Other','/other','https://dev.azure.com/org/project/_git/other','#fff','t','t')", []).unwrap();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        configure(&db, "b", WatchMode::Reviewer).unwrap();
        let mut config = crate::pipelines::pipeline(&db, "thread-p")
            .unwrap()
            .unwrap()
            .config;
        config
            .mutes
            .insert("vote".into(), crate::pipeline_templates::FOREVER);
        crate::pipelines::set_config(&db, "thread-p", &config).unwrap();
        let all = targets(&db).unwrap();
        let (a, b) = (&all[1], &all[0]);
        assert_eq!((a.project_id.as_str(), b.project_id.as_str()), ("p", "b"));
        let voted = |at: &str| PrDetail {
            votes: vec![PrVote {
                reviewer_id: "dev".into(),
                reviewer: "Dev".into(),
                vote: 10,
            }],
            comments: vec![comment(1, 1, "dev", at)],
            ..Default::default()
        };
        for t in [a, b] {
            apply(&mut db, t, "me", &[]).unwrap();
            apply(&mut db, t, "me", &[with_detail(pr(1), PrDetail::default())]).unwrap();
        }
        apply(
            &mut db,
            a,
            "me",
            &[with_detail(pr(1), voted("2026-01-02T00:00:00Z"))],
        )
        .unwrap();
        let mut detail = voted("2026-01-02T00:00:00Z");
        detail.comments.clear();
        apply(&mut db, b, "me", &[with_detail(pr(1), detail)]).unwrap();
        let items = snapshot(&db).unwrap().items;
        let of = |project: &str| {
            items
                .iter()
                .filter(|i| i.project_id == project && i.kind != "assigned")
                .map(|i| i.kind.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(of("p"), ["comment"], "A: the comment, not the vote");
        assert_eq!(of("b"), ["vote"], "B: the vote");
        // What each thread took, for its Notify step (the first run, on the
        // assignment, holds the rest in its queue: no runtime here).
        let taken = |ws: &str| {
            let mut kinds: Vec<String> = crate::pipeline_events::events(&db, ws, 10)
                .unwrap()
                .into_iter()
                .map(|e| e.payload["kind"].as_str().unwrap().to_string())
                .collect();
            kinds.sort();
            kinds
        };
        assert_eq!(
            taken("thread-p"),
            ["assigned:Author", "comment:dev display"]
        );
        assert_eq!(taken("thread-b"), ["assigned:Author", "vote:Dev:10"]);
        let run = &crate::pipelines::list(&db, Some("thread-p")).unwrap()[0];
        assert!(
            run.config.template.steps.iter().all(|s| s.is_notify()),
            "no Copilot turn"
        );

        crate::inbox_mute::mute(&db, None).unwrap();
        let before = snapshot(&db).unwrap().items.len();
        let later = PrDetail {
            comments: vec![comment(2, 1, "dev", "2099-01-03T00:00:00Z")],
            ..voted("2026-01-02T00:00:00Z")
        };
        apply(&mut db, b, "me", &[with_detail(pr(1), later)]).unwrap();
        assert_eq!(
            snapshot(&db).unwrap().items.len(),
            before,
            "Mute all: nothing"
        );
    }

    #[test]
    fn a_repo_no_thread_watches_is_not_polled_and_cant_be_muted_from_the_inbox() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        let id = snapshot(&db).unwrap().items[0].id.clone();
        configure(&db, "p", WatchMode::Off).unwrap();
        assert!(
            targets(&db).unwrap().is_empty(),
            "a paused thread polls nothing"
        );
        let repo = &snapshot(&db).unwrap().repos[0];
        assert_eq!(
            (repo.enabled, repo.workstream_id.as_deref()),
            (false, Some("thread-p")),
            "its events stay listed, the thread still says where it's configured"
        );
        db.execute("DELETE FROM pipelines", []).unwrap();
        assert_eq!(mute(&db, &id).unwrap_err(), NO_THREAD);
        // In-flight results of a poll no thread wants any more are dropped.
        assert_eq!(
            apply_snapshot(&db, &target, "me", &[pr(2)]).unwrap(),
            Vec::<Found>::new()
        );
    }

    #[test]
    fn inbox_backfills_mute_keys_for_events_recorded_before_muting_existed() {
        let db = db();
        let legacy = [
            ("e1", "policy", "Comment requirements passed", "A"),
            ("e2", "policy", "Build failed", "A"),
            ("e3", "vote", "Dev Name approved with suggestions", "A"),
            ("e4", "vote", "Dev Name is waiting for the author", "A"),
            ("e5", "comment", "Pat commented: looks good: ship it", "A"),
            ("e6", "assigned", "Assigned to you as reviewer", "Bot"),
            ("e7", "closed", "Pull request abandoned", "Bot"),
        ];
        for (id, kind, summary, author) in legacy {
            db.execute(
                "INSERT INTO pr_inbox_events (id,project_id,source,identity,pr_id,kind,title,author,summary,url,created_at,dedupe_key)
                VALUES (?1,'p','s','me',1,?2,'t',?4,?3,'u','2026-01-01T00:00:00Z',?1)",
                params![id, kind, summary, author],
            ).unwrap();
        }
        backfill_mute_keys(&db).unwrap();
        let keys: Vec<(String, String, String)> = db
            .prepare("SELECT id,subject,outcome FROM pr_inbox_events ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let expect = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
        assert_eq!(
            keys,
            vec![
                expect("e1", "Comment requirements", "approved"),
                expect("e2", "Build", "rejected"),
                expect("e3", "Dev Name", "5"),
                expect("e4", "Dev Name", "-5"),
                expect("e5", "Pat", ""),
                expect("e6", "Bot", ""),
                expect("e7", "Bot", "abandoned"),
            ]
        );
    }

    #[test]
    fn inbox_announces_closure_once_when_a_watched_pr_leaves_the_active_set() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        apply(&mut db, &target, "me", &[]).unwrap();
        apply(&mut db, &target, "me", &[pr(1)]).unwrap();
        assert_eq!(watching(&db, &target).unwrap(), vec![1]);

        let completed = WatchedPr {
            status: "completed".into(),
            ..pr(1)
        };
        apply(&mut db, &target, "me", std::slice::from_ref(&completed)).unwrap();
        apply(&mut db, &target, "me", &[completed]).unwrap();
        let closed: Vec<_> = snapshot(&db)
            .unwrap()
            .items
            .into_iter()
            .filter(|i| i.kind == "closed")
            .collect();
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].summary, "Pull request completed");
        assert!(
            watching(&db, &target).unwrap().is_empty(),
            "a closed PR is no longer followed"
        );
    }

    #[test]
    fn inbox_widening_to_authored_prs_starts_its_own_silent_baseline() {
        let mut db = db();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let reviewer_only = targets(&db).unwrap().remove(0);
        apply(&mut db, &reviewer_only, "me", &[]).unwrap();
        apply(&mut db, &reviewer_only, "me", &[pr(1)]).unwrap();
        assert_eq!(kinds(&db), vec![("assigned".into(), 1)]);

        // Turning on authored PRs must not announce the back catalogue.
        configure(&db, "p", WatchMode::Both).unwrap();
        let both = targets(&db).unwrap().remove(0);
        assert_eq!(both.mode, WatchMode::Both);
        apply(&mut db, &both, "me", &[pr(1), mine(2), mine(3)]).unwrap();
        assert_eq!(kinds(&db), vec![("assigned".into(), 1)]);

        // Authored PRs never produce an arrival event -- the user opened them --
        // but they are watched from here on.
        apply(&mut db, &both, "me", &[pr(1), mine(2), mine(3), mine(4)]).unwrap();
        assert_eq!(kinds(&db), vec![("assigned".into(), 1)]);
        assert_eq!(watching(&db, &both).unwrap(), vec![4, 3, 2, 1]);
    }

    #[test]
    fn inbox_watch_modes_round_trip_and_reject_nonsense() {
        for (text, mode) in [
            ("off", WatchMode::Off),
            ("Reviewer", WatchMode::Reviewer),
            ("authored", WatchMode::Author),
            ("both", WatchMode::Both),
        ] {
            assert_eq!(WatchMode::parse(text).unwrap(), mode);
            assert_eq!(WatchMode::parse(mode.as_str()).unwrap(), mode);
        }
        assert!(WatchMode::parse("sometimes").is_err());
        assert!(WatchMode::Reviewer.watches(PrRole::Reviewer));
        assert!(!WatchMode::Reviewer.watches(PrRole::Author));
        assert!(WatchMode::Author.watches(PrRole::Author));
        assert!(!WatchMode::Author.watches(PrRole::Reviewer));
        assert!(
            WatchMode::Both.watches(PrRole::Reviewer) && WatchMode::Both.watches(PrRole::Author)
        );
        assert!(!WatchMode::Off.watches(PrRole::Reviewer));
    }

    #[test]
    fn inbox_comment_excerpts_stay_to_a_single_bounded_line() {
        assert_eq!(excerpt("  hello\n  world  "), "hello world");
        let long = "x".repeat(400);
        let short = excerpt(&long);
        assert_eq!(short.chars().count(), 140);
        assert!(short.ends_with('…'));
    }

    #[test]
    fn a_thread_on_an_unknown_or_non_ado_repository_gets_nothing_polled() {
        let mut db = db();
        configure(&db, "missing", WatchMode::Reviewer).unwrap();
        assert!(targets(&db).unwrap().is_empty(), "no such repository");
        db.execute(
            "UPDATE projects SET git_remote='https://github.com/org/repo'",
            [],
        )
        .unwrap();
        configure(&db, "p", WatchMode::Reviewer).unwrap();
        let target = targets(&db).unwrap().remove(0);
        assert!(apply(&mut db, &target, "me", &[])
            .unwrap_err()
            .contains("Azure DevOps"));
    }

    #[test]
    fn inbox_remote_parser_accepts_ado_clone_formats_only() {
        for remote in [
            "https://user@dev.azure.com/org/project/_git/repo",
            "https://org.visualstudio.com/project/_git/repo",
            "git@ssh.dev.azure.com:v3/org/project/repo",
            "ssh://git@ssh.dev.azure.com/v3/org/project/repo",
        ] {
            let repo = AdoRepo::parse(remote).unwrap();
            assert_eq!(
                repo.web_url(42),
                "https://dev.azure.com/org/project/_git/repo/pullrequest/42"
            );
        }
        for remote in [
            "https://github.com/org/project/_git/repo",
            "https://dev.azure.com.evil.example/org/project/_git/repo",
            "http://dev.azure.com/org/project/_git/repo",
            "https://dev.azure.com/org/project/_git/repo/extra",
        ] {
            assert!(AdoRepo::parse(remote).is_err(), "{remote}");
        }
    }
}
