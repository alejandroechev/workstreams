//! Scheduled pipelines (ADR 064, after ADR 044/046): a pipeline runs by hand
//! (Run now) or on a schedule, in its workstream and on its session every
//! time. At least every 5 minutes; a time missed while the app was closed or
//! asleep is not caught up; a due time while the workstream is busy (another
//! mode, a run under way, or its session open elsewhere) is recorded as
//! skipped; three runs in a row that can't start pause the schedule.

use crate::pipelines;
use chrono::{Datelike, Local, TimeZone};
use rusqlite::{params, Connection};
use serde_json::Value;
use std::path::Path;

pub const MIN_INTERVAL_MINUTES: i64 = 5;
pub const MAX_CONSECUTIVE_FAILURES: i64 = 3;
/// Ticks further apart than this mean the scheduler wasn't running in between.
pub const MAX_TICK_GAP_MS: i64 = 2 * 60 * 1000;
pub const TICK_MS: u64 = 20_000;

fn is_time(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 5 || bytes[2] != b':' {
        return false;
    }
    let digits = text[..2]
        .chars()
        .chain(text[3..].chars())
        .all(|c| c.is_ascii_digit());
    let (Ok(h), Ok(m)) = (text[..2].parse::<u32>(), text[3..].parse::<u32>()) else {
        return false;
    };
    digits && h < 24 && m < 60
}

/// Why a frequency is refused, with the same wording as the frontend.
pub fn validate_frequency(frequency: &Value) -> Result<(), String> {
    let time_ok = || {
        frequency
            .get("time")
            .and_then(Value::as_str)
            .is_some_and(is_time)
    };
    match frequency.get("kind").and_then(Value::as_str) {
        Some("interval") => {
            let minutes = frequency
                .get("minutes")
                .and_then(Value::as_f64)
                .ok_or("The interval must be a whole number of minutes.")?;
            if minutes < MIN_INTERVAL_MINUTES as f64 {
                return Err(format!(
                    "A schedule can't run more often than every {MIN_INTERVAL_MINUTES} minutes."
                ));
            }
            if minutes.fract() != 0.0 {
                return Err("The interval must be a whole number of minutes.".into());
            }
            Ok(())
        }
        Some("daily") if time_ok() => Ok(()),
        Some("daily") => Err("The time must be HH:MM (24-hour).".into()),
        Some("weekly") => {
            if !matches!(frequency.get("day").and_then(Value::as_i64), Some(0..=6)) {
                return Err("The day must be 0 (Sunday) to 6 (Saturday).".into());
            }
            if time_ok() {
                Ok(())
            } else {
                Err("The time must be HH:MM (24-hour).".into())
            }
        }
        other => Err(format!("Unknown frequency: {}", other.unwrap_or("(none)"))),
    }
}

const DAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/// The agent CLI's frequency: `hourly`, `every:2h`, `every:30m`,
/// `daily:09:00` or `weekly:mon:09:00`, validated.
pub fn parse_frequency(text: &str) -> Result<Value, String> {
    const SHAPE: &str =
        "Use hourly, every:<N>h, every:<N>m, daily:HH:MM or weekly:<day>:HH:MM (day = sun..sat).";
    let text = text.trim().to_ascii_lowercase();
    let unknown = || format!("Unknown frequency: {text}. {SHAPE}");
    let value = if text == "hourly" {
        serde_json::json!({ "kind": "interval", "minutes": 60 })
    } else if let Some(rest) = text.strip_prefix("every:") {
        let (number, scale) = if let Some(n) = rest.strip_suffix('h') {
            (n, 60)
        } else if let Some(n) = rest.strip_suffix('m') {
            (n, 1)
        } else {
            return Err(unknown());
        };
        let n: i64 = number.parse().map_err(|_| unknown())?;
        serde_json::json!({ "kind": "interval", "minutes": n * scale })
    } else if let Some(time) = text.strip_prefix("daily:") {
        serde_json::json!({ "kind": "daily", "time": time })
    } else if let Some(rest) = text.strip_prefix("weekly:") {
        let (day, time) = rest.split_once(':').ok_or_else(unknown)?;
        let day = DAYS
            .iter()
            .position(|d| day.starts_with(d))
            .ok_or_else(|| format!("Unknown day: {day}. {SHAPE}"))?;
        serde_json::json!({ "kind": "weekly", "day": day, "time": time })
    } else {
        return Err(unknown());
    };
    validate_frequency(&value)?;
    Ok(value)
}

/// The first run strictly after `now`: intervals follow `anchor + k·interval`
/// (missed slots are skipped, not caught up); daily and weekly use local time.
pub fn next_run_after(frequency: &Value, anchor: i64, now: i64) -> i64 {
    if frequency["kind"] == "interval" {
        let step = frequency["minutes"]
            .as_i64()
            .unwrap_or(60)
            .max(MIN_INTERVAL_MINUTES)
            * 60_000;
        let k = (now - anchor).div_euclid(step) + 1;
        return anchor + k * step;
    }
    let time = frequency["time"].as_str().unwrap_or("09:00");
    let (h, m) = (
        time[..2].parse::<u32>().unwrap_or(9),
        time[3..].parse::<u32>().unwrap_or(0),
    );
    let today = Local
        .timestamp_millis_opt(now)
        .single()
        .unwrap_or_else(Local::now)
        .date_naive();
    for offset in 0..=7 {
        let day = today + chrono::Days::new(offset);
        if frequency["kind"] == "weekly"
            && day.weekday().num_days_from_sunday() as i64 != frequency["day"].as_i64().unwrap_or(0)
        {
            continue;
        }
        let Some(at) = day.and_hms_opt(h, m, 0).and_then(|t| {
            // A time the clocks skip (spring forward) runs an hour later, as in TS.
            Local.from_local_datetime(&t).earliest().or_else(|| {
                Local
                    .from_local_datetime(&(t + chrono::Duration::hours(1)))
                    .earliest()
            })
        }) else {
            continue;
        };
        if at.timestamp_millis() > now {
            return at.timestamp_millis();
        }
    }
    now + 86_400_000
}

#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    Wait,
    Plan,
    Missed,
    Skip(&'static str),
    Run,
}

/// Why a due run can't start now, if it can't.
pub struct Busy {
    pub archived: bool,
    pub other_mode: bool,
    pub running: bool,
    pub session_open: bool,
}

pub fn decide(
    p: &pipelines::Pipeline,
    now: i64,
    active_since: Option<i64>,
    busy: &Busy,
) -> Decision {
    if p.frequency.is_none() || p.paused || busy.archived {
        return Decision::Wait;
    }
    let Some(next) = p.next_run_at else {
        return Decision::Plan;
    };
    if now < next {
        return Decision::Wait;
    }
    if active_since.is_none_or(|since| next <= since) {
        return Decision::Missed;
    }
    if busy.other_mode {
        Decision::Skip("Skipped: the workstream was in another mode.")
    } else if busy.running {
        Decision::Skip("Skipped: the previous run was still going.")
    } else if busy.session_open {
        Decision::Skip("Skipped: the session was open in another tile.")
    } else {
        Decision::Run
    }
}

/// Sets or clears a workstream's schedule; the next run is planned from now.
pub fn set_schedule(
    conn: &Connection,
    workstream: &str,
    frequency: Option<&Value>,
    now: i64,
) -> Result<pipelines::Pipeline, String> {
    if pipelines::pipeline(conn, workstream)?.is_none() {
        return Err("Choose the pipeline's template and inputs first.".into());
    }
    if let Some(f) = frequency {
        validate_frequency(f)?;
    }
    let next = frequency.map(|f| next_run_after(f, now, now));
    crate::db::atomic(conn, || {
        conn.execute(
            "UPDATE pipelines SET frequency_json = ?2, next_run_at = ?3, paused = 0, failures = 0,
               updated_at = ?4, revision = revision + 1 WHERE workstream_id = ?1",
            params![workstream, frequency.map(Value::to_string), next, now],
        )
        .map_err(|e| e.to_string())?;
        crate::pipeline_events::watching_changed(conn, workstream, now)
    })?;
    pipelines::pipeline(conn, workstream)?.ok_or_else(|| "The pipeline went away.".into())
}

/// Saves a pipeline's settings and its schedule (none: Run by hand) together,
/// so the scheduler never sees the new settings on the old schedule. A
/// monitor or schedule that was paused stays paused on the same template.
pub fn configure(
    conn: &Connection,
    workstream: &str,
    config: &crate::pipeline_templates::Config,
    frequency: Option<&Value>,
    now: i64,
) -> Result<pipelines::Pipeline, String> {
    if let Some(f) = frequency {
        validate_frequency(f)?;
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    // Settings that can't be read are replaced: choosing again mends them.
    let before = pipelines::pipeline(&tx, workstream).unwrap_or_default();
    let paused = before.is_some_and(|p| {
        p.paused
            && (p.frequency.is_some() || p.config.trigger.is_some())
            && p.config.template.id == config.template.id
    });
    pipelines::set_config_at(&tx, workstream, config, now)?;
    set_schedule(&tx, workstream, frequency, now)?;
    if paused && (frequency.is_some() || config.trigger.is_some()) {
        set_paused(&tx, workstream, true, now)?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    pipelines::pipeline(conn, workstream)?.ok_or_else(|| "The pipeline went away.".into())
}

pub fn set_paused(
    conn: &Connection,
    workstream: &str,
    paused: bool,
    now: i64,
) -> Result<(), String> {
    let p = pipelines::pipeline(conn, workstream)?.ok_or("This workstream has no pipeline.")?;
    // Resumed: planned afresh, so a slot passed while paused doesn't run at once.
    let next = match (&p.frequency, paused) {
        (Some(f), false) => Some(next_run_after(f, now, now)),
        _ => p.next_run_at,
    };
    crate::db::atomic(conn, || {
        conn.execute(
            "UPDATE pipelines SET paused = ?2, next_run_at = ?3, failures = CASE WHEN ?2 THEN failures ELSE 0 END,
               updated_at = ?4, revision = revision + 1 WHERE workstream_id = ?1",
            params![workstream, paused, next, now],
        )
        .map_err(|e| e.to_string())?;
        crate::pipeline_events::watching_changed(conn, workstream, now)
    })
}

#[allow(clippy::too_many_arguments)]
fn record(
    conn: &Connection,
    workstream: &str,
    next: Option<i64>,
    result: Option<&str>,
    error: Option<&str>,
    failures: i64,
    paused: bool,
    ran_at: Option<i64>,
) -> Result<(), String> {
    conn.execute(
        "UPDATE pipelines SET next_run_at = ?2, last_result = COALESCE(?3, last_result), last_error = ?4,
           failures = ?5, paused = ?6, last_run_at = COALESCE(?7, last_run_at), revision = revision + 1
         WHERE workstream_id = ?1",
        params![workstream, next, result, error, failures, paused, ran_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Archives, restores or otherwise moves a workstream to `status` at `now`,
/// what follows for its pipeline included, or changes nothing.
pub fn set_workstream_status(
    conn: &Connection,
    workstream: &str,
    status: &str,
    now: i64,
) -> Result<(), String> {
    crate::db::atomic(conn, || {
        conn.execute(
            "UPDATE workstreams SET status = ?2, updated_at = ?3 WHERE id = ?1",
            params![workstream, status, crate::now()],
        )
        .map_err(|e| e.to_string())?;
        if status == "archived" {
            pause_workstream(conn, workstream)?;
        }
        crate::pipeline_events::watching_changed(conn, workstream, now)
    })
}

/// Archiving a workstream pauses its schedule; unarchiving leaves it paused.
/// A monitor isn't paused: archived it watches nothing, and restored it
/// watches from then on.
pub fn pause_workstream(conn: &Connection, workstream: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE pipelines SET paused = 1, revision = revision + 1 WHERE workstream_id = ?1 AND frequency_json IS NOT NULL",
        [workstream],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Runs Run now: the pipeline's saved settings, started at once.
pub fn run_now(
    conn: &Connection,
    session_root: &Path,
    workstream: &str,
    notices: &mut Vec<pipelines::Notice>,
) -> Result<pipelines::PipelineRun, String> {
    let p = pipelines::pipeline(conn, workstream)?
        .ok_or("Choose the pipeline's template and inputs first.")?;
    pipelines::start(
        conn,
        session_root,
        workstream,
        p.config,
        None,
        "manual",
        notices,
    )
}

/// One scheduler pass. A pipeline that fails here never stops the others, and
/// every run that started is returned, to be driven.
pub fn tick(
    conn: &Connection,
    session_root: &Path,
    now: i64,
    active_since: Option<i64>,
    session_open: &dyn Fn(&str) -> bool,
    notices: &mut Vec<pipelines::Notice>,
) -> Result<Vec<String>, String> {
    let mut started = vec![];
    for p in pipelines::pipelines(conn)? {
        let passed = pass(
            conn,
            session_root,
            &p,
            now,
            active_since,
            session_open,
            &mut started,
            notices,
        );
        if let Err(error) = passed {
            eprintln!("[pipeline] {}'s schedule: {error}", p.workstream_id);
        }
    }
    // Events queued while a thread couldn't run go on once it can.
    match crate::pipeline_events::drain_all(conn, session_root, now, notices) {
        Ok(runs) => started.extend(runs),
        Err(error) => eprintln!("[pipeline] queued events wait: {error}"),
    }
    if !started.is_empty() {
        notices.push(pipelines::Notice::Workstreams);
    }
    Ok(started)
}

/// One pipeline's part of a pass; a run it starts is in `started` even when
/// what follows fails.
#[allow(clippy::too_many_arguments)]
fn pass(
    conn: &Connection,
    session_root: &Path,
    p: &pipelines::Pipeline,
    now: i64,
    active_since: Option<i64>,
    session_open: &dyn Fn(&str) -> bool,
    started: &mut Vec<String>,
    notices: &mut Vec<pipelines::Notice>,
) -> Result<(), String> {
    let Some(frequency) = p.frequency.clone() else {
        return Ok(());
    };
    let (status, mode): (String, String) = conn
        .query_row(
            "SELECT status, mode FROM workstreams WHERE id = ?1",
            [&p.workstream_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let current = pipelines::current(conn, &p.workstream_id)?;
    let session = pipelines::session_of(conn, &p.workstream_id).ok();
    let busy = Busy {
        archived: status == "archived",
        other_mode: mode != "pipeline",
        running: current.is_some(),
        session_open: current.is_none() && session.as_deref().is_some_and(session_open),
    };
    let next = next_run_after(&frequency, p.next_run_at.unwrap_or(now), now);
    match decide(p, now, active_since, &busy) {
        Decision::Wait => {}
        Decision::Plan | Decision::Missed => record(
            conn,
            &p.workstream_id,
            Some(next),
            None,
            p.last_error.as_deref(),
            p.failures,
            p.paused,
            None,
        )?,
        Decision::Skip(why) => record(
            conn,
            &p.workstream_id,
            Some(next),
            Some("skipped"),
            Some(why),
            p.failures,
            p.paused,
            Some(now),
        )?,
        Decision::Run => match pipelines::start(
            conn,
            session_root,
            &p.workstream_id,
            p.config.clone(),
            None,
            "schedule",
            notices,
        ) {
            Ok(run) => {
                started.push(run.id);
                record(
                    conn,
                    &p.workstream_id,
                    Some(next),
                    Some("ok"),
                    None,
                    0,
                    false,
                    Some(now),
                )?;
            }
            Err(error) => {
                let failures = p.failures + 1;
                let pause = failures >= MAX_CONSECUTIVE_FAILURES;
                record(
                    conn,
                    &p.workstream_id,
                    Some(next),
                    Some("failed"),
                    Some(&error),
                    failures,
                    pause,
                    Some(now),
                )?;
                if pause {
                    let tile = pipelines::main_tile(conn, &p.workstream_id)?
                        .map(|t| t.0)
                        .unwrap_or_default();
                    crate::inbox_messages::post_mandatory(
                        conn,
                        &p.workstream_id,
                        &tile,
                        "needs-you",
                        "A scheduled pipeline paused itself",
                        &format!("It couldn't start {MAX_CONSECUTIVE_FAILURES} times in a row. Last error: {error}"),
                    )?;
                    notices.push(pipelines::Notice::Inbox);
                }
            }
        },
    }
    Ok(())
}

#[cfg(test)]
#[path = "pipeline_schedule_tests.rs"]
mod tests;
