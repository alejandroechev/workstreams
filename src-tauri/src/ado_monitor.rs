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
//! A thread on any other template can watch a pipeline too (an event picked for
//! it, ADR 067): in Failures mode, on the default branch, read from none of its
//! inputs, and its failures aren't listed in the Inbox: its run tells the user.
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

/// A thread that watches an ADO pipeline now (not paused, not archived).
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
    let input = |id: &str| p.config.source_input(id).unwrap_or("");
    Some(Watcher {
        workstream_id: p.workstream_id.clone(),
        subject: trigger.subject.clone(),
        mode: Mode::parse(input("mode")),
        branches: BranchScope::parse(input("branches")).unwrap_or(BranchScope::Default),
        // An event picked for a template has an agent look at it, as triage does.
        triage: p.config.template.trigger.is_none() || input("triage") == "on",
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

/// A thread as a watcher, when it watches now.
fn watcher(db: &Connection, workstream: &str) -> Result<Option<Watcher>, String> {
    let live: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM workstreams WHERE id=?1 AND status <> 'archived')",
            [workstream],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !live {
        return Ok(None);
    }
    Ok(crate::pipelines::pipeline(db, workstream)?
        .as_ref()
        .and_then(watcher_of))
}

/// The failure-report threads on a pipeline whose settings can't be read now,
/// with the branches they had: what they have yet to report is kept.
pub(crate) fn unreadable_reporters(
    db: &Connection,
    subject: &str,
) -> Result<Vec<(String, BranchScope)>, String> {
    let mut found = vec![];
    for (id, _, _) in crate::pipelines::unreadable(db)? {
        let key: Option<String> = db
            .query_row(
                "SELECT config_key FROM ado_watchers WHERE workstream_id=?1 AND subject=?2",
                [id.as_str(), subject],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((mode, branches)) = key.as_deref().and_then(|k| k.split_once('|')) else {
            continue;
        };
        if Mode::parse(mode) == Mode::FailureReport {
            let branches = BranchScope::parse(branches).unwrap_or(BranchScope::Default);
            found.push((id, branches));
        }
    }
    Ok(found)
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

/// Whether the old pipeline watches are still to be converted (the migration
/// failed, and the next start tries again): until then no pipeline is polled
/// and no state is written that would be in its way.
pub fn unconverted(db: &Connection) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='pipeline_watches')",
        [],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

/// A thread was made, paused, resumed, archived, restored, or its trigger,
/// pipeline, mode or branches changed at `at`, in the caller's transaction:
/// it takes only what finishes from then on (a failure-report one opens its
/// window then), or it is forgotten when it stopped watching. Nothing changes
/// for a thread that watches as it did, one in another mode included.
pub fn watch_changed(db: &Connection, workstream: &str, at: &str) -> Result<(), String> {
    note_problem(db, workstream, None);
    settle_watch(db, workstream, watcher(db, workstream)?.as_ref(), at)
}

fn settle_watch(
    db: &Connection,
    workstream: &str,
    now: Option<&Watcher>,
    at: &str,
) -> Result<(), String> {
    let seen: Option<(String, String)> = db
        .query_row(
            "SELECT config_key, subject FROM ado_watchers WHERE workstream_id=?1",
            [workstream],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(w) = now else {
        if seen.is_some() {
            db.execute(
                "DELETE FROM ado_watchers WHERE workstream_id=?1",
                [workstream],
            )
            .map_err(|e| e.to_string())?;
            crate::pipeline_digest::forget_thread(db, workstream)?;
        }
        return Ok(());
    };
    let same = seen.as_ref().is_some_and(|(key, subject)| {
        *key == w.config_key()
            && crate::pipeline_templates::normalize_subject(SOURCE, subject) == w.subject
    });
    if !same {
        let report_since = (w.mode == Mode::FailureReport).then_some(at);
        db.execute(
            "INSERT OR REPLACE INTO ado_watchers (workstream_id, subject, config_key, since, report_since) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![w.workstream_id, w.subject, w.config_key(), at, report_since],
        )
        .map_err(|e| e.to_string())?;
        // It takes nothing that finished by now, so what it reported is moot.
        crate::pipeline_digest::forget_thread(db, workstream)?;
    } else if seen.is_some_and(|(_, subject)| subject != w.subject) {
        db.execute(
            "UPDATE ado_watchers SET subject=?2 WHERE workstream_id=?1",
            [workstream, &w.subject],
        )
        .map_err(|e| e.to_string())?;
    }
    ensure_state(db, w)
}

/// The poller's state row of a thread's pipeline, made when it has none, its
/// quiet period starting when the thread began to watch.
fn ensure_state(db: &Connection, w: &Watcher) -> Result<(), String> {
    if unconverted(db)? || state_id(db, &w.subject)?.is_some() {
        return Ok(());
    }
    let Some((org, project, definition)) = parse_subject(&w.subject) else {
        return Ok(());
    };
    // The organization and project as the link writes them, for links shown.
    let (org, project) = crate::pipeline_templates::ado_link_parts(&w.link)
        .map(|(o, p, _)| (o, p))
        .unwrap_or((org, project));
    db.execute(
        "INSERT INTO ado_pipelines (id, subject, organization, project_id, project_name, definition_id, name, created_at, notify_after)
         SELECT ?1, ?2, ?3, ?4, ?4, ?5, COALESCE((SELECT name FROM workstreams WHERE id=?6), ?2), w.since, w.since
         FROM ado_watchers w WHERE w.workstream_id=?6
         ON CONFLICT DO UPDATE SET subject=excluded.subject",
        params![
            uuid::Uuid::new_v4().to_string(),
            w.subject,
            org,
            project,
            definition,
            w.workstream_id
        ],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// How a thread says why its pipeline isn't checked (its last error).
const NOT_CHECKED: &str = "Not checked: ";

fn note_problem(db: &Connection, workstream: &str, problem: Option<&str>) {
    let saved = match problem {
        Some(problem) => {
            let text = format!("{NOT_CHECKED}{problem}");
            db.execute(
                "UPDATE pipelines SET last_error=?2, revision=revision+1 WHERE workstream_id=?1 AND last_error IS NOT ?2",
                [workstream, &text],
            )
        }
        None => db.execute(
            "UPDATE pipelines SET last_error=NULL, revision=revision+1
             WHERE workstream_id=?1 AND substr(last_error, 1, length(?2))=?2",
            [workstream, NOT_CHECKED],
        ),
    };
    if let Err(error) = saved {
        eprintln!("[ado-monitor] couldn't note why {workstream} isn't checked: {error}");
    }
}

/// Brings the poller's state up to date with the threads (each poll, before
/// the checks). Every change was already recorded when it was made
/// ([`watch_changed`]); this catches what wasn't. A thread that can't be
/// followed says why, and the others go on.
pub fn sync(db: &Connection) -> Result<Vec<Watcher>, String> {
    sync_at(db, &now_stamp())
}

pub fn sync_at(db: &Connection, now: &str) -> Result<Vec<Watcher>, String> {
    let watchers = watchers(db)?;
    let mut following = vec![];
    for w in &watchers {
        let settled = crate::db::atomic(db, || settle_watch(db, &w.workstream_id, Some(w), now));
        note_problem(
            db,
            &w.workstream_id,
            settled.as_ref().err().map(String::as_str),
        );
        if settled.is_ok() {
            following.push(w.clone());
        }
    }
    for p in crate::pipelines::pipelines(db)? {
        let unreadable = p
            .config
            .trigger
            .as_ref()
            .filter(|t| !p.paused && t.source == SOURCE && parse_subject(&t.subject).is_none());
        if let Some(trigger) = unreadable {
            let problem = format!(
                "“{}” isn't an Azure DevOps pipeline link (…/_build?definitionId=<number>).",
                trigger.subject
            );
            note_problem(db, &p.workstream_id, Some(&problem));
        }
    }
    let known: Vec<String> = db
        .prepare("SELECT workstream_id FROM ado_watchers")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    let unreadable = crate::pipelines::unreadable(db)?;
    for id in known.into_iter().filter(|id| {
        !watchers.iter().any(|w| w.workstream_id == *id)
            && !unreadable.iter().any(|(other, _, _)| other == id)
    }) {
        if let Err(error) = crate::db::atomic(db, || settle_watch(db, &id, None, now)) {
            eprintln!("[ado-monitor] couldn't forget {id}: {error}");
        }
    }
    Ok(following)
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

/// Where a failure-report thread's open window started.
pub fn report_since(db: &Connection, workstream: &str) -> Result<Option<String>, String> {
    db.query_row(
        "SELECT report_since FROM ado_watchers WHERE workstream_id=?1",
        [workstream],
        |r| r.get(0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(|e| e.to_string())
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

pub(crate) fn later(a: Option<String>, b: Option<String>) -> Option<chrono::DateTime<chrono::Utc>> {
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
/// also keeps each in the Inbox's Pipelines section. In the caller's
/// transaction; it starts the deliveries returned once that is committed.
pub fn queue_runs(
    db: &Connection,
    target: &PipelineTarget,
    watchers: &[Watcher],
    runs: &[Run],
    default_branch: Option<&str>,
    notices: &mut Vec<Notice>,
) -> Result<Vec<pipeline_events::Delivery>, String> {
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
    let mut deliveries = vec![];
    for w in watchers.iter().filter(|w| w.mode == Mode::Failures) {
        // A thread that can't take them is offered them again at the next
        // poll, and never keeps them from the others.
        let queued = crate::db::atomic(db, || {
            queue_for(
                db,
                target,
                w,
                &name,
                &notify_after,
                &ordered,
                default_branch,
                notices,
            )
        });
        match queued {
            Ok(delivery) => deliveries.extend(delivery),
            Err(error) => eprintln!(
                "[ado-monitor] {} couldn't take its runs: {error}",
                w.workstream_id
            ),
        }
    }
    Ok(deliveries)
}

#[allow(clippy::too_many_arguments)]
fn queue_for(
    db: &Connection,
    target: &PipelineTarget,
    w: &Watcher,
    name: &str,
    notify_after: &Option<String>,
    ordered: &[&Run],
    default_branch: Option<&str>,
    notices: &mut Vec<Notice>,
) -> Result<Option<pipeline_events::Delivery>, String> {
    let since: Option<String> = db
        .query_row(
            "SELECT since FROM ado_watchers WHERE workstream_id=?1",
            [&w.workstream_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(floor) = later(notify_after.clone(), since) else {
        return Ok(None);
    };
    let mut found: Vec<(&Run, Event)> = vec![];
    for run in ordered {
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
            found.push((run, run_event(target, name, run)));
        }
    }
    if found.is_empty() {
        return Ok(None);
    }
    let events: Vec<Event> = found.iter().map(|(_, e)| e.clone()).collect();
    let delivery =
        pipeline_events::queue_batch(db, &events, &|p, _| p.workstream_id == w.workstream_id)?;
    let shown = !w.triage && delivery.queued.contains(&w.workstream_id);
    if !shown {
        return Ok(Some(delivery));
    }
    for (run, _) in &found {
        show_run(
            db,
            &target.id,
            run.id,
            [&run.number, &run.branch, &run.trigger, &run.finished_at],
        )?;
    }
    notices.push(Notice::Inbox);
    Ok(Some(delivery))
}

/// Keeps a failed run in the Inbox's Pipelines section, once. `about` is its
/// number, branch, trigger and finish time.
fn show_run(db: &Connection, state: &str, run: u64, about: [&str; 4]) -> Result<bool, String> {
    let [number, branch, trigger, finished_at] = about;
    db.execute(
        "INSERT OR IGNORE INTO pipeline_events(id,watch_id,run_id,run_number,result,branch,trigger_label,finished_at,created_at)
         VALUES (?1,?2,?3,?4,'failed',?5,?6,?7,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        params![uuid::Uuid::new_v4().to_string(), state, run, number, branch, trigger, finished_at],
    )
    .map(|added| added > 0)
    .map_err(|e| e.to_string())
}

/// With triage off, a thread's waiting failures and reports are in the Inbox.
/// Those queued to be triaged aren't yet, so turning triage off puts them
/// there, in the transaction that saves it (`config`): once, and not one that
/// was read and expired. While the Inbox is muted it waits; the thread's next
/// pass does it (`pipeline_events::drain`). Returns whether it added any.
pub fn show_untriaged(
    db: &Connection,
    workstream: &str,
    config: &crate::pipeline_templates::Config,
) -> Result<bool, String> {
    let ours = config
        .template
        .trigger
        .as_ref()
        .is_some_and(|t| t.event == SOURCE);
    if !ours || config.inputs.get("triage").map(String::as_str) == Some("on") {
        return Ok(false);
    }
    let waiting = pipeline_events::queued(db, workstream)?;
    if waiting.is_empty() || crate::inbox_mute::is_muted(db)? {
        return Ok(false);
    }
    let mut added = false;
    for event in waiting.iter().filter(|e| e.source == SOURCE) {
        let text = |key: &str| event.payload.get(key).and_then(|v| v.as_str());
        if let Some(report) = text("report") {
            added |= db
                .execute(
                    "UPDATE pipeline_digests SET triage_id=NULL, is_read=0 WHERE id=?1 AND triage_id='thread'",
                    [report],
                )
                .map_err(|e| e.to_string())?
                > 0;
            continue;
        }
        let Some(run) = event.payload.get("runId").and_then(|v| v.as_u64()) else {
            continue;
        };
        let Some(state) = state_id(db, &event.subject)? else {
            continue;
        };
        // Only what the poller queued, not an event sent by hand.
        let key = crate::inbox_retention::pipeline_key(&state, run, "failed");
        if event.dedup_key != key || crate::inbox_retention::tombstoned(db, &key)? {
            continue;
        }
        let about =
            ["runNumber", "branch", "trigger", "finishedAt"].map(|k| text(k).unwrap_or_default());
        added |= show_run(db, &state, run, about)?;
    }
    Ok(added)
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

/// Queues a thread's due report for it, in the caller's transaction.
/// Returns the delivery to start once that is committed, and whether the
/// Inbox shows the report itself (triage off; otherwise only a triage that
/// finds something does).
pub fn queue_report(
    db: &Connection,
    w: &Watcher,
    report: &PipelineDigest,
) -> Result<(pipeline_events::Delivery, bool), String> {
    let delivery =
        pipeline_events::queue_batch(db, &[report_event(&w.subject, report)], &|p, _| {
            p.workstream_id == w.workstream_id
        })?;
    let shown = !w.triage && delivery.queued.contains(&w.workstream_id);
    Ok((delivery, shown))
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
    /// What a worktree that wasn't finished left behind, logged even when the
    /// turn was stopped.
    pub left: Option<String>,
}

/// How long git may take to place a turn, all of it together (within its
/// step's own timeout).
pub const GIT_LIMIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);
/// How long finishing or undoing a change already begun may take on top.
const SETTLE_LIMIT: std::time::Duration = std::time::Duration::from_secs(60);

/// What placing a turn is held to: one deadline for all its git, and the
/// step's Stop (or the app quitting).
pub struct Placing<'a> {
    pub deadline: std::time::Instant,
    pub stopped: &'a dyn Fn() -> bool,
}

impl Placing<'_> {
    /// Whether placing goes on: not stopped, and time is left.
    fn goes_on(&self) -> Result<(), String> {
        if (self.stopped)() {
            Err("stopped".into())
        } else if std::time::Instant::now() >= self.deadline {
            Err("out of time".into())
        } else {
            Ok(())
        }
    }

    fn git(&self, dir: &str, args: &[&str]) -> Result<String, String> {
        self.goes_on()
            .map_err(|e| format!("git {}: {e}", args[0]))?;
        git_until(dir, args, self.deadline, self.stopped)
    }
}

fn git_until(
    dir: &str,
    args: &[&str],
    deadline: std::time::Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<String, String> {
    let mut command = crate::git_command();
    command.args(args).current_dir(dir);
    run_git(command, args, deadline, stopped)
}

fn run_git(
    command: std::process::Command,
    args: &[&str],
    deadline: std::time::Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<String, String> {
    let out = crate::pipeline_triage::run_until(command, deadline, stopped)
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

/// Git that ends or undoes what was begun: a stop doesn't cut it, so no
/// worktree is left half changed.
fn settle_git(dir: &str, args: &[&str]) -> Result<String, String> {
    git_until(dir, args, std::time::Instant::now() + SETTLE_LIMIT, &|| {
        false
    })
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
/// it is clean and that is a fast-forward; otherwise it stays as it is. A
/// fast-forward that has begun ends, whatever stops the step.
pub fn update_worktree(path: &str, default: &str, placing: &Placing) -> Update {
    let refspec = format!("+refs/heads/{default}:refs/remotes/origin/{default}");
    if let Err(error) = placing.git(path, &["fetch", "origin", &refspec]) {
        return Update::NoFetch(error);
    }
    let tip = match placing.git(path, &["rev-parse", &format!("origin/{default}")]) {
        Ok(tip) => tip,
        Err(error) => return Update::NoFetch(error),
    };
    let head = placing
        .git(path, &["rev-parse", "HEAD"])
        .unwrap_or_default();
    let behind = head == tip
        || placing
            .git(path, &["merge-base", "--is-ancestor", "HEAD", &tip])
            .is_ok();
    // Read last, so nothing changed since is written over.
    match placing.git(path, &["status", "--porcelain"]) {
        Ok(changes) if !changes.is_empty() => return Update::Dirty,
        Err(error) => return Update::NoFetch(error),
        Ok(_) => {}
    }
    if head == tip {
        return Update::AtTip(short(&tip));
    }
    if !behind {
        return Update::Diverged;
    }
    if let Err(error) = placing.goes_on() {
        return Update::NoFetch(error);
    }
    match settle_git(path, &["merge", "--ff-only", &tip]) {
        Ok(_) => Update::Moved(short(&tip)),
        Err(error) => Update::NoFetch(error),
    }
}

/// The repo's default branch: origin's HEAD, else what ADO says, else main
/// or master.
fn default_branch(repo: &str, ado: Option<&str>, placing: &Placing) -> Option<String> {
    placing
        .git(
            repo,
            &[
                "symbolic-ref",
                "--quiet",
                "--short",
                "refs/remotes/origin/HEAD",
            ],
        )
        .ok()
        .map(|head| head.strip_prefix("origin/").unwrap_or(&head).to_string())
        .or_else(|| ado.map(str::to_string))
        .or_else(|| {
            ["main", "master"]
                .into_iter()
                .find(|b| {
                    placing
                        .git(repo, &["rev-parse", "--verify", "--quiet", b])
                        .is_ok()
                })
                .map(str::to_string)
        })
}

/// A worktree and branch this step made, and the commit both were made at.
#[derive(Debug, PartialEq)]
pub struct Made {
    pub path: String,
    pub branch: String,
    start: String,
}

/// Why a worktree wasn't made, and what is left of it, when anything is.
#[derive(Debug, PartialEq)]
pub struct NotMade {
    pub why: String,
    pub left: Option<String>,
}

impl From<String> for NotMade {
    fn from(why: String) -> NotMade {
        NotMade { why, left: None }
    }
}

/// Makes a thread's own worktree of a repo, once: a new branch
/// `monitor/<name>` (numbered when taken) at `origin/<default>` (fetched
/// first), where the app puts worktrees. One that couldn't be finished is
/// taken away, as far as it is surely this step's: the folder and the branch
/// are each made by a call that fails when they are there already.
pub fn create_worktree(
    repo: &str,
    name: &str,
    default: &str,
    placing: &Placing,
) -> Result<Made, NotMade> {
    let root = placing
        .git(repo, &["rev-parse", "--show-toplevel"])
        .unwrap_or_else(|_| repo.to_string());
    let common = placing
        .git(
            &root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .ok();
    let refspec = format!("+refs/heads/{default}:refs/remotes/origin/{default}");
    placing.git(repo, &["fetch", "origin", &refspec])?;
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
        let reference = format!("refs/heads/{branch}");
        // Nothing listed: free. An error isn't, or a stop would look like it.
        let taken = !placing.git(repo, &["for-each-ref", &reference])?.is_empty();
        if taken {
            continue;
        }
        let path = crate::worktree_path(repo, &root, common.as_deref(), &branch)?;
        match std::fs::create_dir(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("couldn't make {path}: {e}").into()),
        }
        // Not cut by a stop: a moment, and then it is known whose branch it is.
        let start = settle_git(repo, &["branch", &branch, &format!("origin/{default}")])
            .and_then(|_| settle_git(repo, &["rev-parse", &reference]));
        let start = match start {
            Ok(start) => start,
            Err(error) => {
                let _ = std::fs::remove_dir(&path);
                return Err(error.into());
            }
        };
        let made = Made {
            path,
            branch,
            start,
        };
        let added = placing
            .git(repo, &["worktree", "add", &made.path, &made.branch])
            .and_then(|_| placing.goes_on());
        return match added {
            Ok(()) => Ok(made),
            Err(why) => Err(NotMade {
                why,
                left: take_back(repo, &made),
            }),
        };
    }
    Err(format!("Couldn't find a free branch name for {slug}").into())
}

/// Whether what is at `made.path` is the worktree this step made there, with
/// nothing in it but its checkout, whole or half written; else why not.
fn only_ours(made: &Made) -> Result<(), String> {
    let settle = |args: &[&str]| settle_git(&made.path, args);
    let real = |p: &str| std::fs::canonicalize(p).map_err(|e| e.to_string());
    if real(&settle(&["rev-parse", "--show-toplevel"])?)? != real(&made.path)?
        || settle(&["symbolic-ref", "--short", "HEAD"])? != made.branch
        || settle(&["rev-parse", "HEAD"])? != made.start
    {
        return Err("it isn't what this step made".into());
    }
    // An index of its own: git cut short leaves the worktree's locked or empty.
    let index = Path::new(&settle(&["rev-parse", "--absolute-git-dir"])?).join("index.unfinished");
    let with_index = |args: &[&str]| {
        let mut command = crate::git_command();
        command
            .args(args)
            .current_dir(&made.path)
            .env("GIT_INDEX_FILE", &index);
        let deadline = std::time::Instant::now() + SETTLE_LIMIT;
        run_git(command, args, deadline, &|| false)
    };
    let state = with_index(&["read-tree", "HEAD"]).and_then(|_| {
        with_index(&[
            "status",
            "--porcelain",
            "--ignored",
            "--untracked-files=all",
        ])
    });
    let _ = std::fs::remove_file(&index);
    // The output is trimmed, so is each line: a file not written yet is a "D".
    if state?.lines().any(|l| !l.trim_start().starts_with("D ")) {
        return Err("it has files that may be someone's".into());
    }
    Ok(())
}

/// Takes back the worktree and branch this step made and no thread has. What
/// may not be only its own stays; returns what does, for the run's log.
fn take_back(repo: &str, made: &Made) -> Option<String> {
    let Made {
        path,
        branch,
        start,
    } = made;
    // Never begun: the folder is still empty.
    let empty = std::fs::remove_dir(path).is_ok() || !Path::new(path).exists();
    // Forced twice: git locks a worktree while it adds it, and files not
    // written yet count as changes.
    let tree = if empty {
        Ok(())
    } else {
        only_ours(made).and_then(|()| {
            settle_git(repo, &["worktree", "remove", "--force", "--force", path]).map(|_| ())
        })
    };
    // Git refuses to delete a branch some worktree is on.
    let at = settle_git(repo, &["rev-parse", &format!("refs/heads/{branch}")]);
    let deleted = match at {
        Ok(at) if at == *start => settle_git(repo, &["branch", "-D", branch]).map(|_| ()),
        Ok(_) => Err("it has moved since".into()),
        Err(why) => Err(why),
    };
    let (what, why) = match (tree, deleted) {
        (Err(why), _) => (format!("what is at {path} (branch {branch})"), why),
        (_, Err(why)) => (format!("the branch {branch}"), why),
        _ => return None,
    };
    Some(format!(
        "Left {what} after its worktree wasn't finished: {}. Remove it when you don't need it.",
        untrusted_capped(&why, 300)
    ))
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

/// Moves a thread to the worktree made for it, its tiles included, if it is
/// still where it was when that began.
fn record_worktree(db: &Connection, place: &Place, path: &str, branch: &str) -> Result<(), String> {
    crate::db::atomic(db, || {
        let moved = db
            .execute(
                "UPDATE workstreams SET directory=?2, workstream_type='worktree', worktree_branch=?3
                 WHERE id=?1 AND status <> 'archived' AND COALESCE(directory, '')=?4",
                params![place.workstream_id, path, branch, place.directory],
            )
            .map_err(|e| e.to_string())?;
        if moved == 0 {
            return Err("the thread was moved, archived or deleted meanwhile".into());
        }
        db.execute(
            "UPDATE tiles SET config_json=json_set(config_json, '$.cwd', ?2)
             WHERE workstream_id=?1 AND json_valid(config_json) AND json_extract(config_json, '$.cwd') IS NOT NULL",
            params![place.workstream_id, path],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
}

/// Places a triage turn of an ADO pipeline watch thread (the runner's hook,
/// before each spawn, without the database lock while git runs): in the
/// thread's own worktree of its repo, made the first time, and brought to the
/// default branch's tip when it is clean, within `placing`; when it has changes of its own, or
/// git fails, the turn works on it as it is and its prompt and log say so. A
/// thread without a repo works in its own folder. None for other turns.
pub fn prepare_turn(
    db: &Mutex<Connection>,
    run: &PipelineRun,
    spawn: &crate::pipeline_engine::Spawn,
    placing: &Placing,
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
    let Some(default) = default_branch(&repo_dir, place.ado_default.as_deref(), placing) else {
        let note = format!("Couldn't tell {repo_name}'s default branch, so this thread's checkout at {} wasn't updated: you are working on it as it is.", place.directory);
        return Some(TurnPrep {
            cwd: None,
            log: Some(note.clone()),
            note: Some(note),
            left: None,
        });
    };
    if !place.own {
        let made = create_worktree(&repo_dir, &place.name, &default, placing).and_then(|made| {
            let recorded = placing.goes_on().and_then(|()| {
                let db = db.lock().map_err(|e| e.to_string())?;
                record_worktree(&db, &place, &made.path, &made.branch)
            });
            match recorded {
                Ok(()) => Ok(made),
                Err(why) => Err(NotMade {
                    why,
                    left: take_back(&repo_dir, &made),
                }),
            }
        });
        return Some(match made {
            Ok(Made { path, branch, .. }) => {
                TurnPrep {
                    cwd: Some(path.clone()),
                    note: None,
                    left: None,
                    log: Some(format!(
                        "Made this thread's worktree of {repo_name} at {path}, on {branch} from origin/{default}."
                    )),
                }
            }
            Err(NotMade { why: error, left }) => {
                let note = format!(
                    "Couldn't make this thread's worktree of {repo_name} ({}), so you are in {} as it is.",
                    untrusted_capped(&error, 300),
                    place.directory
                );
                TurnPrep {
                    cwd: None,
                    log: Some(note.clone()),
                    note: Some(note),
                    left,
                }
            }
        });
    }
    let path = place.directory.clone();
    let (note, log) = match update_worktree(&path, &default, placing) {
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
        left: None,
    })
}

#[cfg(test)]
#[path = "ado_monitor_tests.rs"]
pub(crate) mod tests;
