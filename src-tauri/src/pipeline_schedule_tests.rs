//! Tests of `pipeline_schedule.rs`, which includes them under `#[cfg(test)]`.

use super::*;
use crate::pipeline_templates::{self as templates, Config};
use chrono::Timelike;
use std::path::PathBuf;

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::init_db(&conn).unwrap();
    conn.execute_batch(
        "INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES ('w1', 'digest', '/work', 'pipeline', 'x', 'x');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('t1', 'w1', 'pipeline', '{}', 'x', 'x');",
    )
    .unwrap();
    conn
}

fn one_task() -> Config {
    let t = templates::builtins()
        .into_iter()
        .find(|t| t.id == "one-task")
        .unwrap();
    Config::new(
        t,
        [("prompt".to_string(), "Summarise my PRs".to_string())].into(),
    )
}

fn root() -> PathBuf {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target/tmp")
        .join(format!("ws-sched-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    root
}

const MIN: i64 = 60_000;

fn every(minutes: i64) -> Value {
    serde_json::json!({ "kind": "interval", "minutes": minutes })
}

fn finish(conn: &Connection, run: &str) {
    conn.execute(
        "UPDATE pipeline_runs SET status = 'done' WHERE id = ?1",
        [run],
    )
    .unwrap();
}

#[test]
fn schedules_under_five_minutes_are_refused_with_one_message() {
    let message = "A schedule can't run more often than every 5 minutes.";
    assert_eq!(validate_frequency(&every(4)).unwrap_err(), message);
    assert_eq!(parse_frequency("every:4m").unwrap_err(), message);
    let conn = db();
    pipelines::set_config(&conn, "w1", &one_task()).unwrap();
    assert_eq!(
        set_schedule(&conn, "w1", Some(&every(1)), 0).unwrap_err(),
        message
    );
    assert!(parse_frequency("weekly:mon:09:00").is_ok());
    assert!(parse_frequency("daily:25:00").is_err());
}

#[test]
fn configuring_saves_the_settings_and_schedule_together_or_neither() {
    let conn = db();
    let saved = configure(&conn, "w1", &one_task(), Some(&every(30)), 0).unwrap();
    assert_eq!(saved.frequency, Some(every(30)));
    let mut other = one_task();
    other
        .inputs
        .insert("prompt".into(), "Something else".into());
    assert!(configure(&conn, "w1", &other, Some(&every(1)), 0).is_err());
    let kept = pipelines::pipeline(&conn, "w1").unwrap().unwrap();
    assert_eq!(kept.config.inputs["prompt"], "Summarise my PRs");
    assert_eq!(kept.frequency, Some(every(30)));
    let manual = configure(&conn, "w1", &other, None, 0).unwrap();
    assert_eq!(manual.frequency, None);
    assert_eq!(manual.config.inputs["prompt"], "Something else");
}

#[test]
fn a_schedule_needs_a_pipeline_first() {
    let conn = db();
    assert!(set_schedule(&conn, "w1", Some(&every(10)), 0).is_err());
}

#[test]
fn due_runs_share_one_session_and_missed_times_are_not_caught_up() {
    let conn = db();
    let root = root();
    pipelines::set_config(&conn, "w1", &one_task()).unwrap();
    let t0 = 1_000_000_000_000;
    set_schedule(&conn, "w1", Some(&every(10)), t0).unwrap();
    let never = |_: &str| false;
    // Not yet due.
    assert!(
        tick(&conn, &root, t0 + 5 * MIN, Some(t0), &never, &mut vec![])
            .unwrap()
            .is_empty()
    );
    let first = tick(
        &conn,
        &root,
        t0 + 10 * MIN,
        Some(t0 + 9 * MIN),
        &never,
        &mut vec![],
    )
    .unwrap();
    assert_eq!(first.len(), 1);
    finish(&conn, &first[0]);
    let second = tick(
        &conn,
        &root,
        t0 + 20 * MIN,
        Some(t0 + 19 * MIN),
        &never,
        &mut vec![],
    )
    .unwrap();
    assert_eq!(second.len(), 1);
    let session = |id: &str| pipelines::get(&conn, id).unwrap().unwrap().session_id;
    assert_eq!(session(&first[0]), session(&second[0]));
    assert_eq!(
        pipelines::get(&conn, &second[0]).unwrap().unwrap().trigger,
        "schedule"
    );
    finish(&conn, &second[0]);
    // The app was closed past two slots: the first tick plans afresh, nothing runs.
    let late = tick(&conn, &root, t0 + 55 * MIN, None, &never, &mut vec![]).unwrap();
    assert!(late.is_empty());
    let p = pipelines::pipeline(&conn, "w1").unwrap().unwrap();
    assert_eq!(p.next_run_at, Some(t0 + 60 * MIN));
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_due_time_while_busy_is_recorded_as_skipped() {
    let conn = db();
    let root = root();
    pipelines::set_config(&conn, "w1", &one_task()).unwrap();
    let t0 = 1_000_000_000_000;
    set_schedule(&conn, "w1", Some(&every(10)), t0).unwrap();
    let open = |_: &str| true;
    assert!(tick(
        &conn,
        &root,
        t0 + 10 * MIN,
        Some(t0 + 9 * MIN),
        &open,
        &mut vec![]
    )
    .unwrap()
    .is_empty());
    let p = pipelines::pipeline(&conn, "w1").unwrap().unwrap();
    assert_eq!(p.last_result.as_deref(), Some("skipped"));
    assert_eq!(
        p.last_error.as_deref(),
        Some("Skipped: the session was open in another tile.")
    );
    // In another mode.
    conn.execute("UPDATE workstreams SET mode = 'conversation'", [])
        .unwrap();
    assert!(tick(
        &conn,
        &root,
        t0 + 20 * MIN,
        Some(t0 + 19 * MIN),
        &|_| false,
        &mut vec![]
    )
    .unwrap()
    .is_empty());
    let p = pipelines::pipeline(&conn, "w1").unwrap().unwrap();
    assert_eq!(
        p.last_error.as_deref(),
        Some("Skipped: the workstream was in another mode.")
    );
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn three_runs_that_cant_start_pause_the_schedule() {
    let conn = db();
    let root = root();
    pipelines::set_config(&conn, "w1", &one_task()).unwrap();
    let t0 = 1_000_000_000_000;
    set_schedule(&conn, "w1", Some(&every(10)), t0).unwrap();
    // No folder to work in: every start fails.
    conn.execute("UPDATE workstreams SET directory = NULL", [])
        .unwrap();
    for k in 1..=3 {
        tick(
            &conn,
            &root,
            t0 + k * 10 * MIN,
            Some(t0 + (k * 10 - 1) * MIN),
            &|_| false,
            &mut vec![],
        )
        .unwrap();
    }
    let p = pipelines::pipeline(&conn, "w1").unwrap().unwrap();
    assert!(p.paused);
    assert_eq!(p.failures, 3);
    let alerts: i64 = conn
        .query_row("SELECT COUNT(*) FROM agent_messages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(alerts, 1);
    // Resumed, it plans afresh rather than running at once.
    set_paused(&conn, "w1", false, t0 + 100 * MIN).unwrap();
    let p = pipelines::pipeline(&conn, "w1").unwrap().unwrap();
    assert_eq!(
        (p.paused, p.failures, p.next_run_at),
        (false, 0, Some(t0 + 110 * MIN))
    );
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn run_now_starts_the_saved_pipeline() {
    let conn = db();
    let root = root();
    assert!(run_now(&conn, &root, "w1", &mut vec![]).is_err());
    pipelines::set_config(&conn, "w1", &one_task()).unwrap();
    let run = run_now(&conn, &root, "w1", &mut vec![]).unwrap();
    assert_eq!(run.trigger, "manual");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn daily_and_weekly_times_are_local_and_strictly_after_now() {
    let now = Local
        .with_ymd_and_hms(2026, 3, 4, 10, 0, 0)
        .unwrap()
        .timestamp_millis(); // a Wednesday
    let daily = serde_json::json!({ "kind": "daily", "time": "09:00" });
    let next = Local
        .timestamp_millis_opt(next_run_after(&daily, now, now))
        .unwrap();
    assert_eq!((next.day(), next.hour()), (5, 9));
    let weekly = serde_json::json!({ "kind": "weekly", "day": 1, "time": "08:30" });
    let next = Local
        .timestamp_millis_opt(next_run_after(&weekly, now, now))
        .unwrap();
    assert_eq!(
        (
            next.weekday().num_days_from_sunday(),
            next.day(),
            next.minute()
        ),
        (1, 9, 30)
    );
}
