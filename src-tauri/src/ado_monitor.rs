//! ADO pipeline watch threads (ADR 067).
//!
//! Each Pipeline-mode thread on the **ADO pipeline watch** template watches
//! one pipeline (its `pipeline` input, the trigger's subject
//! `org/project/definitionId`) in one of two modes:
//!
//! - **Failures**: each failed run on its branches is an `ado_run_failed`
//!   event; the runs one poll finds are one batch.
//! - **Failure report**: the poller keeps the pipeline's runs, and on the
//!   thread's own schedule (ADR 047) one report of the failures since the last
//!   one is an event.
//!
//! The thread's steps decide what happens: triage on (an agent step in the
//! thread's one session and its own long-lived worktree, which posts an Inbox
//! triage entry only for ISSUE or when it can't tell) or off (a Notify step;
//! the Inbox keeps the run or the report in its Pipelines section, as before).
//!
//! The poller's state per pipeline is `ado_pipelines` (`pipeline_inbox`); here
//! are the threads, the events, the triage entries and the worktree.

use crate::pipeline_digest::{parse_time, stamp, DigestRun, PipelineDigest, Schedule};
use crate::pipeline_events::{self, Event};
use crate::pipeline_inbox::{BranchScope, PipelineTarget, Run};
use crate::pipeline_investigate::{untrusted, untrusted_capped};
use crate::pipelines::{Notice, PipelineRun};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

pub const SOURCE: &str = "ado_run_failed";
pub const TEMPLATE: &str = "ado-pipeline-watch";

/// What a thread does with a pipeline's failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Each batch of failed runs.
    Failures,
    /// A report of the failures since the last one, on its schedule.
    FailureReport,
}

impl Mode {
    pub fn parse(text: &str) -> Mode {
        match text.trim().to_ascii_lowercase().as_str() {
            "failure_report" | "failure-report" | "report" => Mode::FailureReport,
            _ => Mode::Failures,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Failures => "failures",
            Mode::FailureReport => "failure_report",
        }
    }
}

/// An ADO pipeline watch thread that watches now (not paused, not archived).
#[derive(Debug, Clone, PartialEq)]
pub struct Watcher {
    pub workstream_id: String,
    /// `org/project/definitionId`, lowercase.
    pub subject: String,
    pub mode: Mode,
    pub branches: BranchScope,
    pub triage: bool,
    pub schedule: Schedule,
    /// Its pipeline link, as typed (for the organization's and project's case).
    pub link: String,
}

impl Watcher {
    /// What resets the runs it takes when it changes: its mode and branches.
    pub fn config_key(&self) -> String {
        format!("{}|{}", self.mode.as_str(), self.branches.as_str())
    }
}

/// `org/project/definitionId` as its three parts.
pub fn parse_subject(subject: &str) -> Option<(String, String, u64)> {
    let parts: Vec<&str> = subject.split('/').collect();
    match parts.as_slice() {
        [org, project, id] if !org.is_empty() && !project.is_empty() => {
            Some((org.to_string(), project.to_string(), id.parse().ok()?))
        }
        _ => None,
    }
}

fn watcher_of(p: &crate::pipelines::Pipeline) -> Option<Watcher> {
    let trigger = p.config.trigger.as_ref()?;
    if p.paused || trigger.source != SOURCE {
        return None;
    }
    parse_subject(&trigger.subject)?;
    let input = |id: &str| p.config.inputs.get(id).map(String::as_str).unwrap_or("");
    Some(Watcher {
        workstream_id: p.workstream_id.clone(),
        subject: trigger.subject.clone(),
        mode: Mode::parse(input("mode")),
        branches: BranchScope::parse(input("branches")).unwrap_or(BranchScope::Default),
        triage: input("triage") == "on",
        schedule: crate::pipeline_digest::stored_schedule(Some(input("schedule"))),
        link: input("pipeline").to_string(),
    })
}

/// Every ADO pipeline watch thread that watches now, oldest first.
pub fn watchers(db: &Connection) -> Result<Vec<Watcher>, String> {
    let live: Vec<String> = db
        .prepare("SELECT id FROM workstreams WHERE status <> 'archived' ORDER BY created_at, rowid")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    let found: BTreeMap<String, Watcher> = crate::pipelines::pipelines(db)?
        .iter()
        .filter_map(watcher_of)
        .map(|w| (w.workstream_id.clone(), w))
        .collect();
    Ok(live
        .into_iter()
        .filter_map(|id| found.get(&id).cloned())
        .collect())
}

/// The threads watching one pipeline.
pub fn watchers_of(db: &Connection, subject: &str) -> Result<Vec<Watcher>, String> {
    Ok(watchers(db)?
        .into_iter()
        .filter(|w| w.subject == subject)
        .collect())
}

fn now_stamp() -> String {
    crate::pipeline_digest::Clock::system().stamp()
}

/// Brings the poller's state up to date with the threads (each poll, before
/// the checks): a pipeline a thread watches gets its state row (its quiet
/// period starting now); a pipeline with a failure-report thread watching has
/// an open report window, one without has none (its kept runs dropped, so a
/// report thread resumed after a pause starts a new window); a thread new
/// to the poller, or whose mode or branches changed, takes only runs that
/// finish from now on, and one that stopped watching (paused, archived) is
/// forgotten, so resuming it never replays what finished meanwhile.
pub fn sync(db: &Connection) -> Result<Vec<Watcher>, String> {
    sync_at(db, &now_stamp())
}

pub fn sync_at(db: &Connection, now: &str) -> Result<Vec<Watcher>, String> {
    let watchers = watchers(db)?;
    let mut by_subject: BTreeMap<&str, Vec<&Watcher>> = BTreeMap::new();
    for w in &watchers {
        by_subject.entry(w.subject.as_str()).or_default().push(w);
    }
    for (subject, mine) in &by_subject {
        let Some((org, project, definition)) = parse_subject(subject) else {
            continue;
        };
        // The organization and project as the link writes them, for links shown.
        let (org, project) = crate::pipeline_templates::ado_link_parts(&mine[0].link)
            .map(|(o, p, _)| (o, p))
            .unwrap_or((org, project));
        let id = state_id(db, subject)?;
        let id = match id {
            Some(id) => id,
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                let name: String = db
                    .query_row(
                        "SELECT name FROM workstreams WHERE id=?1",
                        [&mine[0].workstream_id],
                        |r| r.get(0),
                    )
                    .unwrap_or_else(|_| subject.to_string());
                db.execute(
                    "INSERT INTO ado_pipelines (id, subject, organization, project_id, project_name, definition_id, name, created_at, notify_after)
                     VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?7)",
                    params![id, subject, org, project, definition, name, now],
                )
                .map_err(|e| e.to_string())?;
                id
            }
        };
        if mine.iter().any(|w| w.mode == Mode::FailureReport) {
            db.execute(
                "UPDATE ado_pipelines SET digest_since=COALESCE(digest_since, ?2) WHERE id=?1",
                params![id, now],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    let open: Vec<(String, String)> = db
        .prepare("SELECT id, subject FROM ado_pipelines WHERE digest_since IS NOT NULL AND subject IS NOT NULL")
        .and_then(|mut s| s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .map_err(|e| e.to_string())?;
    for (id, subject) in open {
        let reported = watchers
            .iter()
            .any(|w| w.subject == subject && w.mode == Mode::FailureReport);
        if !reported {
            db.execute(
                "UPDATE ado_pipelines SET digest_since=NULL WHERE id=?1",
                [&id],
            )
            .map_err(|e| e.to_string())?;
            crate::pipeline_digest::drop_undigested(db, &id)?;
        }
    }
    for w in &watchers {
        let seen: Option<(String, String)> = db
            .query_row(
                "SELECT config_key, subject FROM ado_watchers WHERE workstream_id=?1",
                [&w.workstream_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if seen.as_ref() != Some(&(w.config_key(), w.subject.clone())) {
            db.execute(
                "INSERT OR REPLACE INTO ado_watchers (workstream_id, subject, config_key, since) VALUES (?1, ?2, ?3, ?4)",
                params![w.workstream_id, w.subject, w.config_key(), now],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    let gone: Vec<String> = db
        .prepare("SELECT workstream_id FROM ado_watchers")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    for id in gone
        .into_iter()
        .filter(|id| !watchers.iter().any(|w| w.workstream_id == *id))
    {
        db.execute("DELETE FROM ado_watchers WHERE workstream_id=?1", [&id])
            .map_err(|e| e.to_string())?;
    }
    Ok(watchers)
}

/// Moves a thread's no-replay point up to a run it took (never back): what
/// finished by then is never delivered to it again, even once its events are
/// pruned. A thread the poller doesn't know starts from now anyway.
pub fn raise_since(
    db: &Connection,
    workstream: &str,
    subject: &str,
    finished_at: &str,
) -> Result<(), String> {
    let since: Option<String> = db
        .query_row(
            "SELECT since FROM ado_watchers WHERE workstream_id=?1 AND subject=?2",
            params![workstream, subject],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if since.is_some_and(|since| parse_time(&since) < parse_time(finished_at)) {
        db.execute(
            "UPDATE ado_watchers SET since=?2 WHERE workstream_id=?1",
            params![workstream, finished_at],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The poller's state row of a pipeline, by subject.
pub fn state_id(db: &Connection, subject: &str) -> Result<Option<String>, String> {
    db.query_row(
        "SELECT id FROM ado_pipelines WHERE subject=?1",
        [subject],
        |r| r.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn later(a: Option<String>, b: Option<String>) -> Option<chrono::DateTime<chrono::Utc>> {
    let a = a.as_deref().and_then(parse_time);
    let b = b.as_deref().and_then(parse_time);
    match (a, b) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    }
}

/// A failed run as its event: the title and lines its batch shows (ADO text
/// bounded and made one line, ADR 045), its link, and what a triage entry's
/// report is built from.
pub fn run_event(target: &PipelineTarget, name: &str, run: &Run) -> Event {
    let branch = untrusted(&run.branch);
    let mut detail = vec![
        format!("Branch: {branch}"),
        format!("Trigger: {}", untrusted(&run.trigger)),
        format!("Finished: {}", untrusted(&run.finished_at)),
    ];
    if !run.commit.trim().is_empty() {
        detail.push(format!("Commit: {}", untrusted(&run.commit)));
    }
    let url = crate::pipeline_inbox::run_url(&target.organization, &target.project_id, run.id);
    Event {
        source: SOURCE.into(),
        subject: target.subject.clone(),
        dedup_key: crate::inbox_retention::pipeline_key(&target.id, run.id, "failed"),
        title: format!("Run {} failed on {branch}", untrusted(&run.number)),
        payload: json!({
            "detail": detail.join("\n"),
            "url": url,
            "pipeline": untrusted(name),
            "runId": run.id,
            "runNumber": untrusted(&run.number),
            "branch": branch,
            "trigger": untrusted(&run.trigger),
            "finishedAt": run.finished_at,
            "commit": untrusted(&run.commit),
        }),
        at: crate::pipelines::now_ms(),
    }
}

/// Hands one check's failed runs to the pipeline's Failures threads: each
/// thread takes the failed runs on its branches that finished after the
/// pipeline's quiet period and since it watches as it does, not expired from
/// the Inbox and not taken before, all in one batch. A thread with triage off
/// also keeps each in the Inbox's Pipelines section. Returns the runs started.
pub fn deliver_runs(
    db: &Connection,
    session_root: &Path,
    target: &PipelineTarget,
    watchers: &[Watcher],
    runs: &[Run],
    default_branch: Option<&str>,
    notices: &mut Vec<Notice>,
) -> Result<Vec<String>, String> {
    let (notify_after, name): (Option<String>, String) = db
        .query_row(
            "SELECT notify_after, name FROM ado_pipelines WHERE id=?1",
            [&target.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let mut ordered: Vec<&Run> = runs.iter().filter(|r| r.result == "failed").collect();
    ordered.sort_by(|a, b| {
        parse_time(&a.finished_at)
            .cmp(&parse_time(&b.finished_at))
            .then(a.id.cmp(&b.id))
    });
    let mut started = vec![];
    for w in watchers.iter().filter(|w| w.mode == Mode::Failures) {
        let since: Option<String> = db
            .query_row(
                "SELECT since FROM ado_watchers WHERE workstream_id=?1",
                [&w.workstream_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(floor) = later(notify_after.clone(), since) else {
            continue;
        };
        let mut found: Vec<(&Run, Event)> = vec![];
        for run in &ordered {
            if !w.branches.includes(&run.branch, default_branch)
                || parse_time(&run.finished_at).is_none_or(|at| at <= floor)
            {
                continue;
            }
            let key = crate::inbox_retention::pipeline_key(&target.id, run.id, "failed");
            if crate::inbox_retention::tombstoned(db, &key)? {
                continue;
            }
            let taken: bool = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM monitor_events WHERE workstream_id=?1 AND dedup_key=?2)",
                    params![w.workstream_id, key],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if !taken {
                found.push((run, run_event(target, &name, run)));
            }
        }
        if found.is_empty() {
            continue;
        }
        let events: Vec<Event> = found.iter().map(|(_, e)| e.clone()).collect();
        let delivery = pipeline_events::deliver_batch_to(
            db,
            session_root,
            &events,
            &|p| p.workstream_id == w.workstream_id,
            notices,
        )?;
        started.extend(delivery.started);
        if w.triage || !delivery.queued.contains(&w.workstream_id) {
            continue;
        }
        for (run, _) in &found {
            db.execute(
                "INSERT OR IGNORE INTO pipeline_events(id,watch_id,run_id,run_number,result,branch,trigger_label,finished_at,created_at)
                 VALUES (?1,?2,?3,?4,'failed',?5,?6,?7,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    target.id,
                    run.id,
                    run.number,
                    run.branch,
                    run.trigger,
                    run.finished_at
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        notices.push(Notice::Inbox);
    }
    Ok(started)
}

/// "Failure report — CI-Main · last 4 h" (`reportTitle` in TS).
pub fn report_title(report: &PipelineDigest) -> String {
    if report.period.is_empty() {
        format!("Failure report — {}", report.pipeline_name)
    } else {
        format!(
            "Failure report — {} · {}",
            report.pipeline_name, report.period
        )
    }
}

/// A due report as its event: its counts, and each failed run with its
/// failing step and link.
pub fn report_event(subject: &str, report: &PipelineDigest) -> Event {
    let state = if report.state == "passed_since" {
        "passed since"
    } else {
        "still failing"
    };
    let mut lines = vec![format!(
        "{} of {} runs failed in the {}; {state}.",
        report.failed,
        report.total,
        if report.period.is_empty() {
            "window".to_string()
        } else {
            report.period.clone()
        }
    )];
    for run in &report.runs {
        let step = match (run.step.as_deref(), run.step_state.as_str()) {
            (Some(step), _) => format!("failing step: {}", untrusted(step)),
            (None, "not_fetched") => "failing step not fetched (over today's limit)".into(),
            _ => "failing step unknown".into(),
        };
        lines.push(format!(
            "- Run {} on {} ({}), {}: {step}. {}",
            untrusted(&run.run_number),
            untrusted(&run.branch),
            untrusted(&run.trigger),
            untrusted(&run.finished_at),
            run.url
        ));
    }
    Event {
        source: SOURCE.into(),
        subject: subject.to_string(),
        dedup_key: format!("report:{}", report.id),
        title: untrusted_capped(&report_title(report), 200),
        payload: json!({
            "detail": lines.join("\n"),
            "report": report.id,
            "pipeline": untrusted(&report.pipeline_name),
        }),
        at: crate::pipelines::now_ms(),
    }
}

/// Hands a due report to the pipeline's Failure-report threads. Returns the
/// runs started, and whether a thread with triage off took it (the Inbox then
/// shows the report itself; otherwise only a triage that finds something
/// does).
pub fn deliver_report(
    db: &Connection,
    session_root: &Path,
    subject: &str,
    report: &PipelineDigest,
    notices: &mut Vec<Notice>,
) -> Result<(Vec<String>, bool), String> {
    let reporting: Vec<Watcher> = watchers_of(db, subject)?
        .into_iter()
        .filter(|w| w.mode == Mode::FailureReport)
        .collect();
    let delivery = pipeline_events::deliver_batch_to(
        db,
        session_root,
        &[report_event(subject, report)],
        &|p| reporting.iter().any(|w| w.workstream_id == p.workstream_id),
        notices,
    )?;
    let shown = reporting
        .iter()
        .any(|w| !w.triage && delivery.queued.contains(&w.workstream_id));
    Ok((delivery.started, shown))
}

// ── Triage entries ──────────────────────────────────────────────────────

fn trim_lead(text: &str) -> &str {
    text.trim_start_matches(|c: char| c.is_whitespace() || c == '*' || c == '_')
}

/// What a triage looked at, from its run's events: the report a report event
/// names, and the runs run events carry.
fn triaged_report(
    db: &Connection,
    run: &PipelineRun,
    state: Option<&str>,
    name: &str,
) -> Result<PipelineDigest, String> {
    let subject = run
        .config
        .trigger
        .as_ref()
        .map(|t| t.subject.clone())
        .unwrap_or_default();
    let (org, project, _) = parse_subject(&subject).unwrap_or_default();
    let view = match state {
        Some(id) => crate::pipeline_inbox::watch_view(db, id)?,
        None => None,
    };
    let now = now_stamp();
    let mut report = PipelineDigest {
        id: run.id.clone(),
        pipeline_id: state.unwrap_or(&subject).to_string(),
        pipeline_name: name.to_string(),
        project: view.as_ref().map(|v| v.project.clone()).unwrap_or(project),
        organization: view.as_ref().map(|v| v.organization.clone()).unwrap_or(org),
        repo: view.and_then(|v| v.label),
        window_start: now.clone(),
        window_end: now.clone(),
        period: String::new(),
        total: 0,
        failed: 0,
        state: "still_failing".into(),
        runs: vec![],
        is_read: false,
        created_at: now,
        investigation: None,
    };
    for event in &run.config.batch {
        let payload = &event.payload;
        if let Some(id) = payload.get("report").and_then(|r| r.as_str()) {
            if let Some(found) = crate::pipeline_digest::digest_by_id(db, id)? {
                report.total += found.total;
                report.failed += found.failed;
                report.period = found.period.clone();
                report.state = found.state.clone();
                report.window_start = found.window_start.clone();
                report.runs.extend(found.runs);
            }
            continue;
        }
        let text = |key: &str| {
            payload
                .get(key)
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string()
        };
        let Some(run_id) = payload.get("runId").and_then(|v| v.as_u64()) else {
            continue;
        };
        report.total += 1;
        report.failed += 1;
        report.runs.push(DigestRun {
            run_id,
            run_number: text("runNumber"),
            branch: text("branch"),
            trigger: text("trigger"),
            finished_at: text("finishedAt"),
            commit: text("commit"),
            url: text("url"),
            step: None,
            step_state: "none".into(),
            investigation: None,
        });
    }
    report
        .runs
        .sort_by_key(|r| std::cmp::Reverse(parse_time(&r.finished_at)));
    if let Some(first) = report.runs.last() {
        if report.period.is_empty() {
            report.window_start = first.finished_at.clone();
        }
    }
    Ok(report)
}

/// A triage step's notice (`entry: triage`) as the Inbox's triage entry: Issue
/// found (its answer starts with the step's marker) or Triage inconclusive
/// (anything else that notifies), with the report it looked at, the thread's
/// session and the thread, for Fix in a new workstream and Open thread.
/// Silent while the Inbox is muted. Returns whether it posted.
pub fn post_triage(
    db: &Connection,
    run: &PipelineRun,
    step: &crate::pipeline_templates::TemplateStep,
    answer: &str,
) -> Result<bool, String> {
    if crate::inbox_mute::is_muted(db)? {
        return Ok(false);
    }
    let marker = run
        .config
        .step_notify(step)
        .and_then(|n| n.marker)
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| "ISSUE:".into());
    let quiet = run
        .config
        .step_notify(step)
        .and_then(|n| n.quiet)
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| "NO_ISSUE:".into());
    let trimmed = trim_lead(answer);
    let (status, verdict, reason, summary) = match trimmed.strip_prefix(marker.as_str()) {
        Some(rest) => (
            "issue",
            Some("ISSUE"),
            None,
            trim_lead(rest).trim().to_string(),
        ),
        None => (
            "inconclusive",
            None,
            Some(format!(
                "The triage's reply didn't start with {marker} or {quiet}"
            )),
            answer.trim().to_string(),
        ),
    };
    let subject = run
        .config
        .trigger
        .as_ref()
        .map(|t| t.subject.clone())
        .unwrap_or_default();
    let state = state_id(db, &subject)?;
    let name: String = match &state {
        Some(id) => db
            .query_row("SELECT name FROM ado_pipelines WHERE id=?1", [id], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())?,
        None => db
            .query_row(
                "SELECT name FROM workstreams WHERE id=?1",
                [&run.workstream_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| subject.clone()),
    };
    let report = triaged_report(db, run, state.as_deref(), &name)?;
    let (org, project, definition) = parse_subject(&subject).unwrap_or_default();
    let started = chrono::DateTime::from_timestamp_millis(run.created_at)
        .map(stamp)
        .unwrap_or_else(now_stamp);
    db.execute(
        "INSERT INTO pipeline_triages (id, watch_id, source, automatic, status, verdict, reason, summary, session_id,
            report_json, cwd, in_inbox, is_read, started_at, ended_at, thread_id, ado_organization, ado_project, ado_definition)
         VALUES (?1, ?2, 'thread', 1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, 0, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![
            uuid::Uuid::new_v4().to_string(),
            state.unwrap_or(subject),
            status,
            verdict,
            reason,
            summary,
            run.session_id,
            serde_json::to_string(&report).map_err(|e| e.to_string())?,
            run.directory,
            started,
            now_stamp(),
            run.workstream_id,
            org,
            project,
            definition
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

// ── The thread's worktree ───────────────────────────────────────────────

/// How a turn of an ADO pipeline watch thread's triage is placed: where it
/// runs, what its prompt is told first, and what its run's log says.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TurnPrep {
    pub cwd: Option<String>,
    pub note: Option<String>,
    pub log: Option<String>,
}

/// How long git may take to place a turn (fetch, worktree add, update).
const GIT_LIMIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);

fn git(dir: &str, args: &[&str]) -> Result<String, String> {
    let mut command = crate::git_command();
    command.args(args).current_dir(dir);
    let out = crate::pipeline_triage::run_bounded(command, GIT_LIMIT)
        .map_err(|e| format!("git {}: {e}", args[0]))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(format!(
            "git {} failed: {}",
            args[0],
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

/// What bringing a worktree to its default branch's tip did.
#[derive(Debug, Clone, PartialEq)]
pub enum Update {
    /// Already at the tip.
    AtTip(String),
    /// Behind and clean: fast-forwarded to the tip.
    Moved(String),
    /// Uncommitted changes: left as it is.
    Dirty,
    /// Commits the tip doesn't have: left as it is.
    Diverged,
    /// The fetch failed: left as it is.
    NoFetch(String),
}

fn short(commit: &str) -> String {
    commit.chars().take(8).collect()
}

/// Brings a worktree to `origin/<default>`'s tip (fetched first), only when
/// it is clean and that is a fast-forward; otherwise it stays as it is.
pub fn update_worktree(path: &str, default: &str) -> Update {
    let refspec = format!("+refs/heads/{default}:refs/remotes/origin/{default}");
    if let Err(error) = git(path, &["fetch", "origin", &refspec]) {
        return Update::NoFetch(error);
    }
    match git(path, &["status", "--porcelain"]) {
        Ok(changes) if !changes.is_empty() => return Update::Dirty,
        Err(error) => return Update::NoFetch(error),
        Ok(_) => {}
    }
    let tip = match git(path, &["rev-parse", &format!("origin/{default}")]) {
        Ok(tip) => tip,
        Err(error) => return Update::NoFetch(error),
    };
    let head = git(path, &["rev-parse", "HEAD"]).unwrap_or_default();
    if head == tip {
        return Update::AtTip(short(&tip));
    }
    if git(path, &["merge-base", "--is-ancestor", "HEAD", &tip]).is_err() {
        return Update::Diverged;
    }
    match git(path, &["merge", "--ff-only", &tip]) {
        Ok(_) => Update::Moved(short(&tip)),
        Err(error) => Update::NoFetch(error),
    }
}

/// The repo's default branch: origin's HEAD, else what ADO says, else main
/// or master.
fn default_branch(repo: &str, ado: Option<&str>) -> Option<String> {
    crate::detect_default_remote_branch(repo)
        .or_else(|| ado.map(str::to_string))
        .or_else(|| crate::detect_local_default_branch(repo))
}

/// Makes a thread's own worktree of a repo, once: a new branch
/// `monitor/<name>` (numbered when taken) at `origin/<default>` (fetched
/// first), where the app puts worktrees. Returns its path and branch.
pub fn create_worktree(repo: &str, name: &str, default: &str) -> Result<(String, String), String> {
    let refspec = format!("+refs/heads/{default}:refs/remotes/origin/{default}");
    git(repo, &["fetch", "origin", &refspec])?;
    let slug = crate::pipeline_investigate::slug(&name.to_lowercase());
    let slug = if slug.is_empty() {
        "pipeline".into()
    } else {
        slug
    };
    for attempt in 1..=50 {
        let branch = if attempt == 1 {
            format!("monitor/{slug}")
        } else {
            format!("monitor/{slug}-{attempt}")
        };
        let taken = git(
            repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/heads/{branch}"),
            ],
        )
        .is_ok();
        let derived = crate::derive_worktree_path(repo.to_string(), branch.clone())?;
        if taken || derived.exists {
            continue;
        }
        git(
            repo,
            &[
                "worktree",
                "add",
                "-b",
                &branch,
                &derived.path,
                &format!("origin/{default}"),
            ],
        )?;
        return Ok((derived.path, branch));
    }
    Err(format!("Couldn't find a free branch name for {slug}"))
}

/// What a turn needs to know about its thread, read under the lock.
struct Place {
    workstream_id: String,
    name: String,
    directory: String,
    own: bool,
    repo: Option<(String, String)>,
    ado_default: Option<String>,
}

fn place_of(db: &Connection, run: &PipelineRun) -> Result<Option<Place>, String> {
    type Row = (String, Option<String>, Option<String>, Option<String>);
    let row: Option<Row> = db
        .query_row(
            "SELECT name, directory, workstream_type, project_id FROM workstreams WHERE id=?1",
            [&run.workstream_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((name, directory, kind, project)) = row else {
        return Ok(None);
    };
    let repo = match project {
        Some(id) => db
            .query_row(
                "SELECT name, directory FROM projects WHERE id=?1",
                [&id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?,
        None => None,
    };
    let subject = run
        .config
        .trigger
        .as_ref()
        .map(|t| t.subject.clone())
        .unwrap_or_default();
    let ado_default: Option<String> = db
        .query_row(
            "SELECT default_branch FROM ado_pipelines WHERE subject=?1",
            [&subject],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    let directory = directory.unwrap_or_default();
    Ok(Some(Place {
        workstream_id: run.workstream_id.clone(),
        name,
        own: matches!(kind.as_deref(), Some("worktree") | Some("import_worktree"))
            && Path::new(&directory).is_dir(),
        directory,
        repo,
        ado_default,
    }))
}

/// Moves a thread to the worktree made for it, its tiles included.
fn record_worktree(
    db: &Connection,
    workstream: &str,
    path: &str,
    branch: &str,
) -> Result<(), String> {
    db.execute(
        "UPDATE workstreams SET directory=?2, workstream_type='worktree', worktree_branch=?3 WHERE id=?1",
        params![workstream, path, branch],
    )
    .map_err(|e| e.to_string())?;
    db.execute(
        "UPDATE tiles SET config_json=json_set(config_json, '$.cwd', ?2)
         WHERE workstream_id=?1 AND json_valid(config_json) AND json_extract(config_json, '$.cwd') IS NOT NULL",
        params![workstream, path],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Places a triage turn of an ADO pipeline watch thread (the runner's hook,
/// before each spawn, without the database lock while git runs): in the
/// thread's own worktree of its repo, made the first time, and brought to the
/// default branch's tip when it is clean; when it has changes of its own, or
/// git fails, the turn works on it as it is and its prompt and log say so. A
/// thread without a repo works in its own folder. None for other turns.
pub fn prepare_turn(
    db: &Mutex<Connection>,
    run: &PipelineRun,
    spawn: &crate::pipeline_engine::Spawn,
) -> Option<TurnPrep> {
    let is_triage = run
        .config
        .template
        .trigger
        .as_ref()
        .is_some_and(|t| t.event == SOURCE)
        && spawn.kind == "turn"
        && run.config.step(&spawn.step).is_some_and(|s| s.is_prompt());
    if !is_triage {
        return None;
    }
    let place = {
        let db = db.lock().ok()?;
        place_of(&db, run).ok()??
    };
    let Some((repo_name, repo_dir)) = place.repo.clone() else {
        return Some(TurnPrep {
            note: Some("This thread has no repository, so this folder has no checkout of the pipeline's code: work from Azure DevOps.".into()),
            ..TurnPrep::default()
        });
    };
    let Some(default) = default_branch(&repo_dir, place.ado_default.as_deref()) else {
        let note = format!("Couldn't tell {repo_name}'s default branch, so this thread's checkout at {} wasn't updated: you are working on it as it is.", place.directory);
        return Some(TurnPrep {
            cwd: None,
            log: Some(note.clone()),
            note: Some(note),
        });
    };
    if !place.own {
        return Some(match create_worktree(&repo_dir, &place.name, &default) {
            Ok((path, branch)) => {
                if let Ok(db) = db.lock() {
                    if let Err(error) = record_worktree(&db, &place.workstream_id, &path, &branch) {
                        eprintln!(
                            "[ado-monitor] couldn't record the worktree of {}: {error}",
                            place.workstream_id
                        );
                    }
                }
                TurnPrep {
                    cwd: Some(path.clone()),
                    note: None,
                    log: Some(format!(
                        "Made this thread's worktree of {repo_name} at {path}, on {branch} from origin/{default}."
                    )),
                }
            }
            Err(error) => {
                let note = format!(
                    "Couldn't make this thread's worktree of {repo_name} ({}), so you are in {} as it is.",
                    untrusted_capped(&error, 300),
                    place.directory
                );
                TurnPrep {
                    cwd: None,
                    log: Some(note.clone()),
                    note: Some(note),
                }
            }
        });
    }
    let path = place.directory.clone();
    let (note, log) = match update_worktree(&path, &default) {
        Update::AtTip(tip) => (
            None,
            format!("The worktree is at origin/{default}'s tip ({tip})."),
        ),
        Update::Moved(tip) => (
            None,
            format!("Brought the worktree to origin/{default}'s tip ({tip})."),
        ),
        Update::Dirty => {
            let note = format!("This thread's worktree at {path} has local changes, so it wasn't brought to origin/{default}'s tip: you are working on it as it is.");
            (Some(note.clone()), note)
        }
        Update::Diverged => {
            let note = format!("This thread's worktree at {path} has commits origin/{default} doesn't have, so it wasn't brought to its tip: you are working on it as it is.");
            (Some(note.clone()), note)
        }
        Update::NoFetch(error) => {
            let note = format!(
                "Couldn't bring this thread's worktree at {path} to origin/{default}'s tip ({}): you are working on it as it is.",
                untrusted_capped(&error, 300)
            );
            (Some(note.clone()), note)
        }
    };
    Some(TurnPrep {
        cwd: Some(path),
        note,
        log: Some(log),
    })
}

#[cfg(test)]
#[path = "ado_monitor_tests.rs"]
pub(crate) mod tests;
