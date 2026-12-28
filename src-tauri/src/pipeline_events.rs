//! Monitor events (ADR 067): the router the
//! native pollers (sync server, PR inbox, ADO pipeline runs) hand their
//! events to. An event reaches only the Pipeline threads whose saved
//! settings run "On an event" of its source and subject. Each thread keeps a
//! queue (`monitor_events`, deduplicated per thread): a run starts at once
//! when the thread is idle, in Pipeline mode, not archived and under its
//! 24-hour cap, and takes every queued event as one batch (`{{events}}`).
//! Otherwise the events wait, and the next run takes them when the current
//! one ends or the thread is back in Pipeline mode. An event over the cap is
//! recorded as skipped, with the reason, and stays out of the queue. The
//! table is made in `db.rs`, and `prune` drops the handled events no source
//! can deliver again (ADR 067).

use crate::pipeline_templates::{self as templates, BatchEvent};
use crate::pipelines::{self, Notice};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// What a poller delivers. `subject` names what is watched: an ADO pipeline
/// as `org/project/definitionId` (or its link), a repository's project id, or
/// `server` for the app's sync server. `dedup_key` is unique per event (a
/// thread ignores one it has seen); `payload` carries `detail` and `url`,
/// shown under the title, and whatever else the source wants to keep.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub source: String,
    pub subject: String,
    pub dedup_key: String,
    pub title: String,
    #[serde(default)]
    pub payload: Value,
    pub at: i64,
}

/// A thread's event as stored: queued, taken by `run_id`, or `skipped` with why.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredEvent {
    pub id: i64,
    pub workstream_id: String,
    pub source: String,
    pub subject: String,
    pub dedup_key: String,
    pub title: String,
    pub payload: Value,
    pub received_at: i64,
    pub run_id: Option<String>,
    pub skipped: Option<String>,
}

/// What a delivery did, by thread.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    /// Threads that stored it (it runs now or waits).
    pub queued: Vec<String>,
    /// Runs it started.
    pub started: Vec<String>,
    /// Threads that recorded it as skipped (over their cap).
    pub skipped: Vec<String>,
    /// Threads that had seen it already.
    pub duplicates: Vec<String>,
    /// Threads whose settings mute its kind (`payload.kind`): nothing is kept.
    pub muted: Vec<String>,
    /// Each event stored, as (thread, dedup key), for the source's own records.
    #[serde(skip)]
    pub stored: Vec<(String, String)>,
    /// Each event a thread had seen already, as (thread, dedup key).
    #[serde(skip)]
    pub seen: Vec<(String, String)>,
}

impl Delivery {
    /// Whether a thread stored the event now or before.
    pub fn has(&self, key: &str) -> bool {
        self.stored
            .iter()
            .chain(&self.seen)
            .any(|(_, stored)| stored == key)
    }

    /// Whether a thread stored the event now and runs it, or will.
    pub fn accepted(&self, key: &str) -> bool {
        self.stored
            .iter()
            .any(|(thread, stored)| stored == key && !self.skipped.contains(thread))
    }
}

pub fn cap_reason(cap: i64) -> String {
    format!("Skipped: this thread's cap of {cap} event-triggered runs in 24 hours was reached.")
}

fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredEvent> {
    let payload: String = row.get(6)?;
    Ok(StoredEvent {
        id: row.get(0)?,
        workstream_id: row.get(1)?,
        source: row.get(2)?,
        subject: row.get(3)?,
        dedup_key: row.get(4)?,
        title: row.get(5)?,
        payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
        received_at: row.get(7)?,
        run_id: row.get(8)?,
        skipped: row.get(9)?,
    })
}

const COLUMNS: &str =
    "id, workstream_id, source, subject, dedup_key, title, payload_json, received_at, run_id, skipped";

/// A thread's events, newest first.
pub fn events(conn: &Connection, workstream: &str, limit: i64) -> Result<Vec<StoredEvent>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM monitor_events WHERE workstream_id = ?1 ORDER BY id DESC LIMIT ?2"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![workstream, limit], from_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

/// The events waiting for a run, oldest first.
pub fn queued(conn: &Connection, workstream: &str) -> Result<Vec<StoredEvent>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM monitor_events
             WHERE workstream_id = ?1 AND run_id IS NULL AND skipped IS NULL ORDER BY id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([workstream], from_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

/// The Pipeline threads an event of `source` about `subject` reaches: those
/// whose saved settings run on it, not paused, not archived.
pub fn subscribers(conn: &Connection, source: &str, subject: &str) -> Result<Vec<String>, String> {
    let subject = templates::normalize_subject(source, subject);
    let mut found = vec![];
    for p in pipelines::pipelines(conn)? {
        let Some(trigger) = &p.config.trigger else {
            continue;
        };
        if p.paused || trigger.source != source || trigger.subject != subject {
            continue;
        }
        let archived: bool = conn
            .query_row(
                "SELECT status = 'archived' FROM workstreams WHERE id = ?1",
                [&p.workstream_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(true);
        if !archived {
            found.push(p.workstream_id);
        }
    }
    Ok(found)
}

/// Event-triggered runs a thread started in the 24 hours up to `now`, counted
/// from the events they took: `trim_runs` may have deleted the runs already.
pub fn runs_in_window(conn: &Connection, workstream: &str, now: i64) -> Result<i64, String> {
    conn.query_row(
        "SELECT COUNT(DISTINCT run_id) FROM monitor_events WHERE workstream_id = ?1
           AND run_started_at > ?2 AND run_started_at <= ?3",
        params![workstream, now - DAY_MS, now],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

/// Routes one event (the entry point the native pollers call): stores it in
/// each subscribed thread's queue (a duplicate is ignored) and starts a run
/// there when it can. The caller kicks the runs started (`pipelines::kick`).
pub fn deliver_event(
    conn: &Connection,
    session_root: &Path,
    event: &Event,
    notices: &mut Vec<Notice>,
) -> Result<Delivery, String> {
    deliver_batch_to(
        conn,
        session_root,
        std::slice::from_ref(event),
        &|_| true,
        notices,
    )
}

/// What a source checks a thread against before it takes an event: its
/// mode or branches, for a source whose threads watch one subject in
/// different ways (the ADO pipeline watch).
pub type Accept<'a> = &'a dyn Fn(&pipelines::Pipeline) -> bool;

/// Routes events a poll found together: each goes to the subscribed threads
/// `accept` takes, and then each thread that stored one starts one run with
/// all of them when it can (two failures in one poll are one batch).
pub fn deliver_batch_to(
    conn: &Connection,
    session_root: &Path,
    events: &[Event],
    accept: Accept<'_>,
    notices: &mut Vec<Notice>,
) -> Result<Delivery, String> {
    let mut delivery = Delivery::default();
    let mut stored_in: Vec<(String, i64)> = vec![];
    for event in events {
        if !templates::EVENT_SOURCES.contains(&event.source.as_str()) {
            return Err(format!(
                "Unknown event source “{}”: {}.",
                event.source,
                templates::EVENT_SOURCES.join(", ")
            ));
        }
        if event.dedup_key.trim().is_empty() || event.title.trim().is_empty() {
            return Err("An event needs a dedup key and a title.".into());
        }
        let subject = templates::normalize_subject(&event.source, &event.subject);
        let kind = event.payload.get("kind").and_then(Value::as_str);
        for workstream in subscribers(conn, &event.source, &subject)? {
            let config = pipelines::pipeline(conn, &workstream)?;
            if !config.as_ref().is_some_and(accept) {
                continue;
            }
            if let Some(kind) = kind {
                if config.is_some_and(|p| p.config.muted(kind, event.at)) {
                    delivery.muted.push(workstream);
                    continue;
                }
            }
            let stored = conn
                .execute(
                    "INSERT OR IGNORE INTO monitor_events (workstream_id, source, subject, dedup_key, title, payload_json, received_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        workstream,
                        event.source,
                        subject,
                        event.dedup_key.trim(),
                        event.title.trim(),
                        event.payload.to_string(),
                        event.at
                    ],
                )
                .map_err(|e| e.to_string())?;
            let entry = (workstream.clone(), event.dedup_key.trim().to_string());
            if stored == 0 {
                delivery.seen.push(entry);
                if !delivery.duplicates.contains(&workstream) {
                    delivery.duplicates.push(workstream);
                }
                continue;
            }
            delivery.stored.push(entry);
            if !delivery.queued.contains(&workstream) {
                delivery.queued.push(workstream.clone());
            }
            match stored_in.iter_mut().find(|(w, _)| *w == workstream) {
                Some((_, at)) => *at = (*at).max(event.at),
                None => stored_in.push((workstream, event.at)),
            }
        }
    }
    for (workstream, at) in stored_in {
        let before = skipped_count(conn, &workstream)?;
        match drain(conn, session_root, &workstream, at, notices)? {
            Some(run) => delivery.started.push(run),
            None if skipped_count(conn, &workstream)? > before => delivery.skipped.push(workstream),
            None => {}
        }
    }
    Ok(delivery)
}

fn skipped_count(conn: &Connection, workstream: &str) -> Result<i64, String> {
    conn.query_row(
        "SELECT COUNT(*) FROM monitor_events WHERE workstream_id = ?1 AND skipped IS NOT NULL",
        [workstream],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

fn skip_queued(conn: &Connection, workstream: &str, reason: &str, now: i64) -> Result<(), String> {
    conn.execute(
        "UPDATE monitor_events SET skipped = ?2 WHERE workstream_id = ?1 AND run_id IS NULL AND skipped IS NULL",
        params![workstream, reason],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE pipelines SET last_result = 'skipped', last_error = ?2, last_run_at = ?3, revision = revision + 1
         WHERE workstream_id = ?1",
        params![workstream, reason, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Starts a run with every queued event of a thread when it can: idle, in
/// Pipeline mode, not archived or paused, and under its 24-hour cap (over it,
/// the queue is recorded as skipped). Returns the run it started.
pub fn drain(
    conn: &Connection,
    session_root: &Path,
    workstream: &str,
    now: i64,
    notices: &mut Vec<Notice>,
) -> Result<Option<String>, String> {
    let waiting = queued(conn, workstream)?;
    if waiting.is_empty() {
        return Ok(None);
    }
    let Some(p) = pipelines::pipeline(conn, workstream)? else {
        return Ok(None);
    };
    if p.config.trigger.is_none() {
        return Ok(None);
    }
    let limits = p.config.limits_in_force().unwrap_or_default();
    if runs_in_window(conn, workstream, now)? >= limits.cap_24h {
        skip_queued(conn, workstream, &cap_reason(limits.cap_24h), now)?;
        notices.push(Notice::Workstreams);
        return Ok(None);
    }
    let (mode, status): (String, String) = conn
        .query_row(
            "SELECT mode, status FROM workstreams WHERE id = ?1",
            [workstream],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    if p.paused
        || status == "archived"
        || mode != "pipeline"
        || pipelines::current(conn, workstream)?.is_some()
    {
        return Ok(None);
    }
    let mut config = p.config.clone();
    config.batch = waiting
        .into_iter()
        .map(|e| BatchEvent {
            id: e.id,
            source: e.source,
            subject: e.subject,
            dedup_key: e.dedup_key,
            title: e.title,
            payload: e.payload,
            at: e.received_at,
        })
        .collect();
    match pipelines::start_at_time(
        conn,
        session_root,
        workstream,
        config,
        None,
        "event",
        now,
        notices,
    ) {
        Ok(run) => {
            notices.push(Notice::Workstreams);
            Ok(Some(run.id))
        }
        Err(error) => {
            // It would fail again on every pass: say why, and let the next events try.
            skip_queued(
                conn,
                workstream,
                &format!("Skipped: the run couldn't start: {error}"),
                now,
            )?;
            notices.push(Notice::Workstreams);
            Ok(None)
        }
    }
}

/// `drain` for every thread with queued events (the scheduler's pass, so
/// nothing waits once its thread can run). Returns the runs started.
pub fn drain_all(
    conn: &Connection,
    session_root: &Path,
    now: i64,
    notices: &mut Vec<Notice>,
) -> Result<Vec<String>, String> {
    let threads: Vec<String> = conn
        .prepare(
            "SELECT DISTINCT workstream_id FROM monitor_events WHERE run_id IS NULL AND skipped IS NULL",
        )
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    let mut started = vec![];
    for workstream in threads {
        if let Some(run) = drain(conn, session_root, &workstream, now, notices)? {
            started.push(run);
        }
    }
    Ok(started)
}

/// A run started at `now` takes its events (in `start`'s transaction).
pub fn take(
    conn: &Connection,
    workstream: &str,
    run_id: &str,
    batch: &[BatchEvent],
    now: i64,
) -> Result<(), String> {
    for event in batch {
        conn.execute(
            "UPDATE monitor_events SET run_id = ?3, run_started_at = ?4 WHERE id = ?1 AND workstream_id = ?2 AND run_id IS NULL",
            params![event.id, workstream, run_id, now],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Keeps a thread's newest `keep` runs: older finished ones go, with their logs.
pub fn trim_runs(conn: &Connection, workstream: &str, keep: i64) -> Result<(), String> {
    let old: Vec<String> = conn
        .prepare(
            "SELECT id FROM pipeline_runs WHERE workstream_id = ?1 AND status IN ('done', 'stopped')
               AND id NOT IN (SELECT id FROM pipeline_runs WHERE workstream_id = ?1
                              ORDER BY created_at DESC, rowid DESC LIMIT ?2)",
        )
        .and_then(|mut s| {
            s.query_map(params![workstream, keep.max(1)], |r| r.get(0))?
                .collect()
        })
        .map_err(|e| e.to_string())?;
    for id in old {
        for table in ["pipeline_run_log", "pipeline_run_todo_history"] {
            conn.execute(&format!("DELETE FROM {table} WHERE run_id = ?1"), [&id])
                .map_err(|e| e.to_string())?;
        }
        conn.execute("DELETE FROM pipeline_runs WHERE id = ?1", [&id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// How long a handled event stays at least, for the thread's recent events.
pub const KEEP_EVENTS_MS: i64 = 30 * DAY_MS;

/// Whether an event's source can never deliver its key again, and what to do
/// first for that to hold.
enum Horizon {
    /// The key may come back, or isn't one the app's sources make: kept.
    Open,
    /// The key was made for that one delivery.
    Past,
    /// An ADO run finished then: past once the thread takes only later runs.
    AdoRun(String),
}

fn horizon(event: &StoredEvent, completed_prs: &HashSet<String>) -> Horizon {
    let key = event.dedup_key.as_str();
    let text = |field: &str| event.payload.get(field).and_then(Value::as_str);
    let past = |holds: bool| if holds { Horizon::Past } else { Horizon::Open };
    match event.source.as_str() {
        // `<kind>-<check time>-<started|resolved>`: a check's time never repeats.
        "sync_problem" => past(
            matches!((text("kind"), text("event")), (Some(kind), Some(what))
            if key == format!("{kind}-{}-{what}", event.received_at)),
        ),
        "ado_run_failed" => {
            if let Some(report) = text("report") {
                return past(key == format!("report:{report}"));
            }
            match text("finishedAt") {
                Some(at) if key.starts_with("pipeline|") => Horizon::AdoRun(at.to_string()),
                _ => Horizon::Open,
            }
        }
        // `pr|project|source|identity|PR|kind|…`: a completed PR can't be
        // reactivated, and is never read again.
        "pr_event" => past(
            key.match_indices('|')
                .nth(4)
                .is_some_and(|(end, _)| completed_prs.contains(&key[..end])),
        ),
        _ => Horizon::Open,
    }
}

/// Drops the handled events (their run over, or skipped) older than
/// [`KEEP_EVENTS_MS`] whose source can't deliver them again, so a thread
/// never runs one twice. ADO lists a pipeline's newest runs whatever their
/// age, so pruning one also moves its thread's no-replay point
/// (`ado_watchers.since`) past it. Returns how many went.
pub fn prune(conn: &Connection, now: i64) -> Result<usize, String> {
    let cutoff = now - KEEP_EVENTS_MS;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let old: Vec<StoredEvent> = tx
        .prepare(&format!(
            "SELECT {COLUMNS} FROM monitor_events
             WHERE received_at < ?1 AND (skipped IS NOT NULL OR (run_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM pipeline_runs r
                               WHERE r.id = run_id AND r.status NOT IN ('done', 'stopped'))))"
        ))
        .and_then(|mut s| s.query_map([cutoff], from_row)?.collect())
        .map_err(|e| e.to_string())?;
    if old.is_empty() {
        return Ok(0);
    }
    let completed_prs: HashSet<String> = tx
        .prepare(
            "SELECT 'pr|'||project_id||'|'||source||'|'||identity||'|'||pr_id FROM pr_inbox_seen
             WHERE lower(pr_status) = 'completed'",
        )
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    let mut dropped = 0;
    for event in &old {
        match horizon(event, &completed_prs) {
            Horizon::Open => continue,
            Horizon::Past => {}
            Horizon::AdoRun(finished) => {
                let over = crate::pipeline_digest::parse_time(&finished)
                    .is_some_and(|at| at.timestamp_millis() < cutoff);
                if !over {
                    continue;
                }
                crate::ado_monitor::raise_since(
                    &tx,
                    &event.workstream_id,
                    &event.subject,
                    &finished,
                )?;
            }
        }
        dropped += tx
            .execute("DELETE FROM monitor_events WHERE id = ?1", [event.id])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(dropped)
}

/// After a run ended, a stop or a switch back to Pipeline: queued events go on now.
pub fn settle(
    conn: &Connection,
    session_root: &Path,
    workstream: &str,
    notices: &mut Vec<Notice>,
) -> Result<Option<String>, String> {
    drain(conn, session_root, workstream, pipelines::now_ms(), notices)
}

#[cfg(test)]
#[path = "pipeline_events_tests.rs"]
mod tests;
