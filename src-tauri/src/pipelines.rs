//! Pipelines (ADR 064): a workstream in Pipeline mode, its runs, the actions
//! on a run, its notifications, and the step runner. Each step is a headless
//! turn on the workstream's own Copilot session (the one Conversation and
//! Pairing use too), on the ADR 046 runner. Generalised from feature runs
//! (ADR 049); the rules are `pipeline_engine`.

use crate::periodic_runner::{self, Clock, LaunchSpec, Launcher, Progress};
use crate::pipeline_engine::{self as engine, Effect, EngineState, Outcome};
use crate::pipeline_templates::{self as templates, Config};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::{Arc, Mutex, OnceLock};

pub const MODES: [&str; 3] = ["conversation", "pairing", "pipeline"];

/// Adds `workstreams.mode` once (ADR 064). Only then is it backfilled: a
/// workstream whose only Copilot tile is Pair Pilot is pairing, the rest are
/// conversations; a later switch is never overwritten.
pub fn migrate_mode(conn: &Connection) -> rusqlite::Result<bool> {
    let has: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('workstreams') WHERE name = 'mode'")?
        .exists([])?;
    if has {
        return Ok(false);
    }
    conn.execute_batch(
        "ALTER TABLE workstreams ADD COLUMN mode TEXT NOT NULL DEFAULT 'conversation';
         UPDATE workstreams SET mode = 'pairing'
          WHERE EXISTS (SELECT 1 FROM tiles t WHERE t.workstream_id = workstreams.id AND t.tile_type = 'pair_pilot')
            AND NOT EXISTS (SELECT 1 FROM tiles t WHERE t.workstream_id = workstreams.id AND t.tile_type = 'copilot_session');",
    )?;
    Ok(true)
}

/// The tables of feature runs (ADR 049), Periodic sessions (ADR 044/046) and
/// goal loops (ADR 022), children first.
pub const RETIRED_TABLES: [&str; 13] = [
    "feature_run_log",
    "feature_run_todo_history",
    "feature_runs",
    "periodic_runs",
    "periodic_schedules",
    "loop_verifications",
    "loop_evaluations",
    "loop_approvals",
    "loop_events",
    "loop_tasks",
    "loop_stages",
    "loop_runs",
    "loop_specs",
];

/// Retires what pipelines replaced (ADR 064, D9/D10): once, when any of the
/// old tables is still there. A file database is copied next to itself first
/// (`<db>.before-pipelines.bak`) and nothing is dropped if that fails. Their
/// tiles (Periodic session, Goal Loop) go too; loop YAML files are left alone.
/// Returns the backup's path, when one was made.
pub fn retire_old_runs(conn: &Connection) -> Result<Option<String>, String> {
    let present: Vec<&str> = RETIRED_TABLES
        .iter()
        .copied()
        .filter(|t| {
            conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1")
                .and_then(|mut s| s.exists([t]))
                .unwrap_or(false)
        })
        .collect();
    if present.is_empty() {
        return Ok(None);
    }
    let file: String = conn
        .query_row(
            "SELECT file FROM pragma_database_list WHERE name = 'main'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let backup = if file.is_empty() {
        None
    } else {
        let mut path = format!("{file}.before-pipelines.bak");
        if Path::new(&path).exists() {
            path = format!("{file}.before-pipelines-{}.bak", now_ms());
        }
        conn.execute("VACUUM INTO ?1", [&path])
            .map_err(|e| format!("couldn't back up the database to {path}: {e}"))?;
        Some(path)
    };
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM tiles WHERE tile_type IN ('periodic_session', 'loop_control')",
        [],
    )
    .map_err(|e| e.to_string())?;
    for table in present {
        tx.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(backup)
}

pub fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
    migrate_mode(conn)?;
    conn.execute_batch(
        "-- A workstream's pipeline: the settings its next run starts with, and its schedule.
        CREATE TABLE IF NOT EXISTS pipelines (
            workstream_id TEXT PRIMARY KEY REFERENCES workstreams(id) ON DELETE CASCADE,
            config_json TEXT NOT NULL,
            frequency_json TEXT,
            paused INTEGER NOT NULL DEFAULT 0,
            next_run_at INTEGER,
            last_run_at INTEGER,
            last_result TEXT,
            last_error TEXT,
            failures INTEGER NOT NULL DEFAULT 0,
            revision INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pipeline_runs (
            id TEXT PRIMARY KEY,
            workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
            directory TEXT NOT NULL,
            session_id TEXT NOT NULL,
            command TEXT,
            trigger TEXT NOT NULL,
            config_json TEXT NOT NULL,
            engine_json TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS pipeline_runs_ws_idx ON pipeline_runs (workstream_id, created_at);
        CREATE TABLE IF NOT EXISTS pipeline_run_log (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
            step TEXT NOT NULL,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            tools_json TEXT NOT NULL DEFAULT '[]',
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS pipeline_run_log_run_idx ON pipeline_run_log (run_id, seq);
        CREATE TABLE IF NOT EXISTS pipeline_run_todo_history (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
            todo_id TEXT NOT NULL,
            status TEXT NOT NULL,
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS pipeline_run_todo_history_run_idx ON pipeline_run_todo_history (run_id, seq);",
    )
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineRun {
    pub id: String,
    pub workstream_id: String,
    pub directory: String,
    pub session_id: String,
    #[serde(skip)]
    pub command: Option<String>,
    /// manual or schedule.
    pub trigger: String,
    pub config: Config,
    pub engine: EngineState,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub seq: i64,
    pub step: String,
    pub kind: String,
    pub text: String,
    pub tools: Vec<String>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoTransition {
    pub todo_id: String,
    pub status: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDetail {
    pub run: PipelineRun,
    pub log: Vec<LogEntry>,
    pub todo_history: Vec<TodoTransition>,
}

/// A workstream's pipeline as the UI shows it: its settings, schedule and runs.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pipeline {
    pub workstream_id: String,
    pub config: Config,
    pub frequency: Option<serde_json::Value>,
    pub paused: bool,
    pub next_run_at: Option<i64>,
    pub last_run_at: Option<i64>,
    pub last_result: Option<String>,
    pub last_error: Option<String>,
    pub failures: i64,
    pub revision: i64,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

const COLUMNS: &str = "id, workstream_id, directory, session_id, command, trigger, config_json, engine_json, status, created_at, updated_at";

fn bad(e: serde_json::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
}

fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PipelineRun> {
    let config: String = row.get(6)?;
    let engine_json: String = row.get(7)?;
    Ok(PipelineRun {
        id: row.get(0)?,
        workstream_id: row.get(1)?,
        directory: row.get(2)?,
        session_id: row.get(3)?,
        command: row.get(4)?,
        trigger: row.get(5)?,
        config: serde_json::from_str(&config).map_err(bad)?,
        engine: serde_json::from_str(&engine_json).map_err(bad)?,
        status: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

pub fn insert(conn: &Connection, run: &PipelineRun) -> Result<(), String> {
    conn.execute(
        &format!("INSERT INTO pipeline_runs ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"),
        params![
            run.id,
            run.workstream_id,
            run.directory,
            run.session_id,
            run.command,
            run.trigger,
            serde_json::to_string(&run.config).map_err(|e| e.to_string())?,
            serde_json::to_string(&run.engine).map_err(|e| e.to_string())?,
            run.engine.status,
            run.created_at,
            run.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn get(conn: &Connection, id: &str) -> Result<Option<PipelineRun>, String> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM pipeline_runs WHERE id = ?1"),
        [id],
        from_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn require(conn: &Connection, id: &str) -> Result<PipelineRun, String> {
    get(conn, id)?.ok_or_else(|| format!("No pipeline run {id}"))
}

/// Runs, newest first; only a workstream's when given.
pub fn list(conn: &Connection, workstream: Option<&str>) -> Result<Vec<PipelineRun>, String> {
    let sql = format!(
        "SELECT {COLUMNS} FROM pipeline_runs WHERE (?1 IS NULL OR workstream_id = ?1)
         ORDER BY created_at DESC, rowid DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![workstream], from_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

/// The run a workstream is on: one not done or stopped, if any.
pub fn current(conn: &Connection, workstream: &str) -> Result<Option<PipelineRun>, String> {
    Ok(list(conn, Some(workstream))?
        .into_iter()
        .find(|r| r.status != "done" && r.status != "stopped"))
}

pub fn save(conn: &Connection, run: &mut PipelineRun) -> Result<(), String> {
    run.status = run.engine.status.clone();
    conn.execute(
        "UPDATE pipeline_runs SET config_json = ?2, engine_json = ?3, status = ?4, updated_at = ?5 WHERE id = ?1",
        params![
            run.id,
            serde_json::to_string(&run.config).map_err(|e| e.to_string())?,
            serde_json::to_string(&run.engine).map_err(|e| e.to_string())?,
            run.engine.status,
            now_ms(),
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn append_log(
    conn: &Connection,
    run_id: &str,
    step: &str,
    kind: &str,
    text: &str,
    tools: &[String],
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO pipeline_run_log (run_id, step, kind, text, tools_json, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![run_id, step, kind, text, serde_json::to_string(tools).map_err(|e| e.to_string())?, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn read_log(conn: &Connection, run_id: &str) -> Result<Vec<LogEntry>, String> {
    let mut stmt = conn
        .prepare("SELECT seq, step, kind, text, tools_json, at FROM pipeline_run_log WHERE run_id = ?1 ORDER BY seq")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([run_id], |row| {
            let tools: String = row.get(4)?;
            Ok(LogEntry {
                seq: row.get(0)?,
                step: row.get(1)?,
                kind: row.get(2)?,
                text: row.get(3)?,
                tools: serde_json::from_str(&tools).unwrap_or_default(),
                at: row.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

pub fn detail(conn: &Connection, id: &str) -> Result<RunDetail, String> {
    Ok(RunDetail {
        run: require(conn, id)?,
        log: read_log(conn, id)?,
        todo_history: read_todo_history(conn, id)?,
    })
}

pub fn record_todo_statuses(
    conn: &Connection,
    run_id: &str,
    todos: &[(String, String)],
) -> Result<bool, String> {
    let mut last: HashMap<String, String> = HashMap::new();
    for t in read_todo_history(conn, run_id)? {
        last.insert(t.todo_id, t.status);
    }
    let at = now_ms();
    let mut changed = false;
    for (id, status) in todos {
        if last.get(id) == Some(status) {
            continue;
        }
        conn.execute(
            "INSERT INTO pipeline_run_todo_history (run_id, todo_id, status, at) VALUES (?1, ?2, ?3, ?4)",
            params![run_id, id, status, at],
        )
        .map_err(|e| e.to_string())?;
        changed = true;
    }
    Ok(changed)
}

pub fn read_todo_history(conn: &Connection, run_id: &str) -> Result<Vec<TodoTransition>, String> {
    let mut stmt = conn
        .prepare("SELECT todo_id, status, at FROM pipeline_run_todo_history WHERE run_id = ?1 ORDER BY seq")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([run_id], |row| {
            Ok(TodoTransition {
                todo_id: row.get(0)?,
                status: row.get(1)?,
                at: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

// ── A workstream's pipeline ──────────────────────────────────────────

fn pipeline_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Pipeline> {
    let config: String = row.get(1)?;
    let frequency: Option<String> = row.get(2)?;
    let mut config = serde_json::from_str::<Config>(&config)
        .map_err(bad)?
        .mended();
    // Saved before subjects had one form.
    if let Some(trigger) = config.trigger.as_mut() {
        trigger.subject = templates::normalize_subject(&trigger.source, &trigger.subject);
    }
    Ok(Pipeline {
        workstream_id: row.get(0)?,
        config,
        frequency: frequency.and_then(|f| serde_json::from_str(&f).ok()),
        paused: row.get::<_, i64>(3)? != 0,
        next_run_at: row.get(4)?,
        last_run_at: row.get(5)?,
        last_result: row.get(6)?,
        last_error: row.get(7)?,
        failures: row.get(8)?,
        revision: row.get(9)?,
    })
}

const PIPELINE_COLUMNS: &str = "workstream_id, config_json, frequency_json, paused, next_run_at, last_run_at, last_result, last_error, failures, revision";

pub fn pipeline(conn: &Connection, workstream: &str) -> Result<Option<Pipeline>, String> {
    conn.query_row(
        &format!("SELECT {PIPELINE_COLUMNS} FROM pipelines WHERE workstream_id = ?1"),
        [workstream],
        pipeline_from_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// A pipeline that runs without you: on a schedule, or on the events it watches.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub workstream_id: String,
    /// `schedule` or `event`.
    pub by: &'static str,
    pub paused: bool,
}

/// The pipelines that run on their own, in workstreams in Pipeline mode (in
/// another mode a schedule skips and events wait).
pub fn automations(conn: &Connection) -> Result<Vec<Automation>, String> {
    let in_mode: std::collections::HashSet<String> = conn
        .prepare("SELECT id FROM workstreams WHERE mode = 'pipeline'")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    Ok(pipelines(conn)?
        .into_iter()
        .filter(|p| in_mode.contains(&p.workstream_id))
        .filter_map(|p| {
            let by = if p.frequency.is_some() {
                "schedule"
            } else if p.config.trigger.is_some() {
                "event"
            } else {
                return None;
            };
            Some(Automation {
                workstream_id: p.workstream_id,
                by,
                paused: p.paused,
            })
        })
        .collect())
}

/// Every workstream's pipeline; one whose settings can't be read is left out,
/// so it never stops the others.
pub fn pipelines(conn: &Connection) -> Result<Vec<Pipeline>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {PIPELINE_COLUMNS} FROM pipelines ORDER BY created_at"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], pipeline_from_row)
        .map_err(|e| e.to_string())?;
    Ok(rows
        .filter_map(|row| {
            row.map_err(|error| eprintln!("[pipeline] a pipeline can't be read: {error}"))
                .ok()
        })
        .collect())
}

/// The workstreams, not archived, whose pipeline's settings can't be read, by
/// name and with why. They are not without a pipeline: nothing about them is
/// forgotten.
pub fn unreadable(conn: &Connection) -> Result<Vec<(String, String, String)>, String> {
    let all: Vec<(String, String)> = conn
        .prepare(
            "SELECT w.id, w.name FROM pipelines p JOIN workstreams w ON w.id = p.workstream_id
             WHERE w.status <> 'archived' ORDER BY w.name",
        )
        .and_then(|mut s| s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .map_err(|e| e.to_string())?;
    Ok(all
        .into_iter()
        .filter_map(|(id, name)| {
            let error = pipeline(conn, &id).err()?;
            Some((id, name, error))
        })
        .collect())
}

/// Saves the settings a workstream's next run starts with (the trigger's
/// subject follows the inputs; a run's events stay with the run).
pub fn set_config(conn: &Connection, workstream: &str, config: &Config) -> Result<(), String> {
    set_config_at(conn, workstream, config, now_ms())
}

/// `set_config` at a given time: when what the thread watches changed, it
/// watches as it now does from then on.
pub fn set_config_at(
    conn: &Connection,
    workstream: &str,
    config: &Config,
    now: i64,
) -> Result<(), String> {
    let config = &config.normalized();
    let problems = templates::validate_config(config);
    if !problems.is_empty() {
        return Err(problems.join(" "));
    }
    let json = serde_json::to_string(config).map_err(|e| e.to_string())?;
    crate::db::atomic(conn, || {
        conn.execute(
            "INSERT INTO pipelines (workstream_id, config_json, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)
             ON CONFLICT(workstream_id) DO UPDATE SET config_json = ?2, updated_at = ?3, revision = revision + 1",
            params![workstream, json, now],
        )
        .map_err(|e| e.to_string())?;
        if let Some(trigger) = &config.trigger {
            crate::pipeline_events::skip_other_subjects(conn, workstream, trigger)?;
        }
        crate::ado_monitor::show_untriaged(conn, workstream, config)?;
        crate::pipeline_events::watching_changed(conn, workstream, now)
    })
}

// ── Notifications ────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub enum Notice {
    Run(String),
    Inbox,
    Phone,
    Workstreams,
}

/// A Pipeline workstream's phone thread and its runs' agent identity (a
/// companion session without a tile): one per workstream, so the phone can
/// reply to a run, and Run now when none is going.
pub fn phone_thread(workstream_id: &str) -> String {
    format!("pipeline:{workstream_id}")
}

/// The workstream a phone thread is of, if it is a pipeline's.
pub fn workstream_of_thread(thread: &str) -> Option<&str> {
    thread.strip_prefix("pipeline:").filter(|w| !w.is_empty())
}

pub const NOTIFY_MAX: usize = 4000;

pub fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn workstream_name(conn: &Connection, id: &str) -> String {
    conn.query_row("SELECT name FROM workstreams WHERE id = ?1", [id], |r| {
        r.get(0)
    })
    .unwrap_or_else(|_| "pipeline".into())
}

fn post_phone(conn: &Connection, run: &PipelineRun, text: &str) -> Result<(), String> {
    let thread = phone_thread(&run.workstream_id);
    crate::companion_messages::post_app_message(
        conn,
        &thread,
        &run.workstream_id,
        "result",
        &clip(text, NOTIFY_MAX),
        now_ms(),
    )?;
    conn.execute(
        "UPDATE companion_sessions SET prompt = ?2 WHERE tile_id = ?1",
        params![
            thread,
            format!("Pipeline: {}", workstream_name(conn, &run.workstream_id))
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// The workstream's main tile, where an Inbox item opens.
pub fn main_tile(
    conn: &Connection,
    workstream: &str,
) -> Result<Option<(String, String, String)>, String> {
    conn.query_row(
        "SELECT id, tile_type, config_json FROM tiles WHERE workstream_id = ?1
           AND tile_type IN ('pipeline', 'copilot_session', 'pair_pilot')
         ORDER BY tile_type = 'pipeline' DESC, created_at, rowid LIMIT 1",
        [workstream],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn store_effects(
    conn: &Connection,
    run: &PipelineRun,
    effects: &[Effect],
    notices: &mut Vec<Notice>,
    phone: &mut Vec<String>,
) -> Result<(), String> {
    for effect in effects {
        match effect {
            Effect::Log { step, entry, text } => append_log(conn, &run.id, step, entry, text, &[])?,
            Effect::Notify {
                event,
                step,
                title,
                text,
                gate_id,
                level,
            } => {
                let name = workstream_name(conn, &run.workstream_id);
                let headline = match *event {
                    "finish" => format!("“{name}” finished"),
                    "failure" | "notice" => format!("“{name}”: {title}"),
                    _ => format!("“{name}” is waiting: {title}"),
                };
                let text = clip(text, NOTIFY_MAX);
                let tile = main_tile(conn, &run.workstream_id)?
                    .map(|t| t.0)
                    .unwrap_or_else(|| phone_thread(&run.workstream_id));
                let body = format!(
                    "{} · {}\n\n{text}",
                    run.config.label(step),
                    run.config.template.name
                );
                let def = run.config.template.step(step);
                let phone_only = *event == "notice" && def.and_then(|d| d.inbox) == Some(false);
                let triage =
                    *event == "notice" && def.and_then(|d| d.entry.as_deref()) == Some("triage");
                if phone_only {
                    // Its events' source keeps their Inbox entries (the PR inbox).
                } else if let (true, Some(def)) = (triage, def) {
                    // An ADO pipeline watch's triage: the Inbox's triage entry.
                    crate::ado_monitor::post_triage(conn, run, def, text.as_str())?;
                } else if *event == "notice" {
                    // A step's own notice (notify-when, a Notify step); muting silences it.
                    let level = match level.as_deref() {
                        Some("failure") => "error",
                        Some("needs-you") => "needs-you",
                        _ => "info",
                    };
                    crate::inbox_messages::post_from_app(
                        conn,
                        &run.workstream_id,
                        &tile,
                        level,
                        &clip(&headline, 120),
                        &body,
                    )?;
                } else if *event == "finish" {
                    // A run's result is always in the Inbox (One task); muting silences it.
                    crate::inbox_messages::post_from_app(
                        conn,
                        &run.workstream_id,
                        &tile,
                        "info",
                        &clip(&headline, 120),
                        &body,
                    )?;
                } else {
                    crate::inbox_messages::post_mandatory(
                        conn,
                        &run.workstream_id,
                        &tile,
                        "needs-you",
                        &clip(&headline, 120),
                        &body,
                    )?;
                }
                if !phone_only {
                    notices.push(Notice::Inbox);
                }
                // Mute all silences what a monitor has to say on the phone as in
                // the Inbox. Its gates, questions and failures still get through,
                // and other pipelines' phone messages are the companion's (ADR 045).
                let muted = run.config.template.trigger.is_some()
                    && matches!(*event, "notice" | "finish")
                    && crate::inbox_mute::is_muted(conn)?;
                if !muted && engine::phone_wants(&run.config.phone, event) {
                    let reply = match *event {
                        "question" => "\n\nReply to answer.",
                        "gate" => "\n\nReply “approve” or “stop”.",
                        _ => "",
                    };
                    let tag = gate_id
                        .as_deref()
                        .map(|id| format!(" [{id}]"))
                        .unwrap_or_default();
                    phone.push(format!("{headline}{tag}\n{text}{reply}"));
                    notices.push(Notice::Phone);
                }
            }
        }
    }
    Ok(())
}

/// Applies effects and stores the run in one transaction.
pub fn commit(
    conn: &Connection,
    run: &mut PipelineRun,
    effects: &[Effect],
    notices: &mut Vec<Notice>,
) -> Result<(), String> {
    let mut phone = vec![];
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    store_effects(&tx, run, effects, notices, &mut phone)?;
    save(&tx, run)?;
    tx.commit().map_err(|e| e.to_string())?;
    for text in phone {
        if let Err(error) = post_phone(conn, run, &text) {
            eprintln!(
                "[pipeline] couldn't post to the phone thread of {}: {error}",
                run.id
            );
        }
    }
    Ok(())
}

// ── Starting a run ───────────────────────────────────────────────────

pub fn copilot_command(conn: &Connection, workstream: &str) -> Result<Option<String>, String> {
    let own: Option<String> = conn
        .query_row(
            "SELECT p.copilot_command FROM workstreams w LEFT JOIN projects p ON p.id = w.project_id WHERE w.id = ?1",
            [workstream],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    let global: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'app.copilot_command'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(own
        .filter(|c| !c.trim().is_empty())
        .or(global.filter(|c| !c.trim().is_empty())))
}

/// The session id a main tile's config names, whatever its type.
pub fn session_in(config: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(config).ok()?;
    value["copilot_session_id"]
        .as_str()
        .or_else(|| value["resume_by_id"].as_str())
        .or_else(|| value["pair"]["sessionId"].as_str())
        .filter(|s| uuid::Uuid::parse_str(s).is_ok())
        .map(str::to_string)
}

/// The Copilot session the workstream's main tile holds, giving it one when
/// it has none yet: every mode drives this session (A2).
pub fn session_of(conn: &Connection, workstream: &str) -> Result<String, String> {
    let (tile, kind, config) = main_tile(conn, workstream)?
        .ok_or("This workstream has no Conversation, Pairing or Pipeline tile.")?;
    let mut value: serde_json::Value =
        serde_json::from_str(&config).unwrap_or_else(|_| serde_json::json!({}));
    let found = value["copilot_session_id"]
        .as_str()
        .or_else(|| value["resume_by_id"].as_str())
        .or_else(|| value["pair"]["sessionId"].as_str())
        .filter(|s| uuid::Uuid::parse_str(s).is_ok())
        .map(str::to_string);
    if let Some(session) = found {
        return Ok(session);
    }
    let session = uuid::Uuid::new_v4().to_string();
    if kind == "pair_pilot" {
        value["pair"]["sessionId"] = serde_json::json!(session);
    } else {
        value["copilot_session_id"] = serde_json::json!(session);
        value["resume_by_id"] = serde_json::json!(session);
    }
    conn.execute(
        "UPDATE tiles SET config_json = ?2 WHERE id = ?1",
        params![tile, value.to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(session)
}

/// Whether a session has a history (so a turn resumes it instead of creating it).
pub fn session_exists(session_root: &Path, session: &str) -> bool {
    session_root.join(session).join("events.jsonl").is_file()
}

pub fn existing_files(
    session_root: &Path,
    session: &str,
    config: &Config,
    before: &str,
) -> BTreeMap<String, Vec<String>> {
    let mut found = BTreeMap::new();
    for step in &config.template.steps {
        if step.id == before {
            break;
        }
        let present: Vec<String> = step
            .produces
            .clone()
            .unwrap_or_default()
            .iter()
            .map(|f| templates::render(f, config, None))
            .filter(|f| session_root.join(session).join(f).is_file())
            .collect();
        if !present.is_empty() {
            found.insert(step.id.clone(), present);
        }
    }
    found
}

/// Starts a run on the workstream's session. Refused while another run of
/// the workstream is under way (one at a time, on one session).
pub fn start(
    conn: &Connection,
    session_root: &Path,
    workstream: &str,
    config: Config,
    start_at: Option<&str>,
    trigger: &str,
    notices: &mut Vec<Notice>,
) -> Result<PipelineRun, String> {
    start_at_time(
        conn,
        session_root,
        workstream,
        config,
        start_at,
        trigger,
        now_ms(),
        notices,
    )
}

/// `start` at a given time (a controlled clock in tests). A run with events
/// (`config.batch`, trigger `event`) takes them from the queue in the same
/// transaction; with limits in force, runs beyond `keepRuns` are trimmed.
#[allow(clippy::too_many_arguments)]
pub fn start_at_time(
    conn: &Connection,
    session_root: &Path,
    workstream: &str,
    config: Config,
    start_at: Option<&str>,
    trigger: &str,
    now: i64,
    notices: &mut Vec<Notice>,
) -> Result<PipelineRun, String> {
    let problems = templates::validate_config(&config);
    if !problems.is_empty() {
        return Err(problems.join(" "));
    }
    if current(conn, workstream)?.is_some() {
        return Err("This workstream's pipeline is already running. Stop that run first.".into());
    }
    let (directory, mode, status): (Option<String>, String, String) = conn
        .query_row(
            "SELECT directory, mode, status FROM workstreams WHERE id = ?1",
            [workstream],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("No workstream {workstream}"))?;
    if status == "archived" {
        return Err("This workstream is archived: restore it to run its pipeline.".into());
    }
    if mode != "pipeline" {
        return Err(format!(
            "This workstream is in {} mode: switch it to Pipeline to run its pipeline.",
            mode_label(&mode)
        ));
    }
    let directory = directory
        .filter(|d| !d.trim().is_empty())
        .ok_or("This workstream has no folder to work in.")?;
    if let Some(step) = start_at {
        if config.step(step).is_none() {
            return Err(format!("The template has no step “{step}”."));
        }
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let session = session_of(&tx, workstream)?;
    let started = session_exists(session_root, &session);
    let first = start_at
        .map(str::to_string)
        .or_else(|| config.order().first().cloned())
        .unwrap_or_default();
    let existing = existing_files(session_root, &session, &config, &first);
    let (state, effects) = engine::new_engine(&config, start_at, started, &existing);
    let mut run = PipelineRun {
        id: uuid::Uuid::new_v4().to_string(),
        workstream_id: workstream.into(),
        directory,
        session_id: session,
        command: copilot_command(&tx, workstream)?,
        trigger: trigger.into(),
        config: config.clone(),
        engine: state,
        status: "running".into(),
        created_at: now,
        updated_at: now,
    };
    insert(&tx, &run)?;
    let events = config.batch.len();
    let start_text = format!(
        "Started “{}” in {}{}.",
        config.template.name,
        run.directory,
        match trigger {
            "schedule" => " on its schedule".to_string(),
            "event" if events == 1 => " for 1 event".to_string(),
            "event" => format!(" for {events} events"),
            _ => String::new(),
        }
    );
    crate::pipeline_events::take(&tx, workstream, &run.id, &config.batch, now)?;
    if let Some(limits) = config.limits_in_force() {
        crate::pipeline_events::trim_runs(&tx, workstream, limits.keep_runs)?;
    }
    append_log(&tx, &run.id, &first, "config", &start_text, &[])?;
    store_effects(&tx, &run, &effects, notices, &mut vec![])?;
    save(&tx, &mut run)?;
    set_config_at(&tx, workstream, &config, now)?;
    tx.commit().map_err(|e| e.to_string())?;
    notices.push(Notice::Run(run.id.clone()));
    Ok(run)
}

// ── Actions ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Approve,
    RequestChanges(String),
    Answer(String),
    Stop,
    Retry,
    Resume(String),
    UpdateConfig(Box<Config>),
    /// Stepped into from another mode: no new step starts.
    Pause,
    /// Back to Pipeline mode: the run goes on at its next step.
    Continue,
}

pub const GATE_REQUIRED: &str =
    "Say which gate you are acting on: pass its id (engine.gate.id in pipeline.get).";

pub fn act(
    conn: &Connection,
    id: &str,
    action: Action,
    expected_gate: Option<&str>,
    notices: &mut Vec<Notice>,
) -> Result<PipelineRun, String> {
    let mut run = require(conn, id)?;
    if action == Action::Continue && mode_of(conn, &run.workstream_id)? != "pipeline" {
        return Err(
            "This workstream is in another mode: switch it to Pipeline and the run goes on.".into(),
        );
    }
    let expected = expected_gate.filter(|g| !g.is_empty());
    let gate_bound = !matches!(
        action,
        Action::Stop | Action::UpdateConfig(_) | Action::Pause | Action::Continue
    );
    if gate_bound && expected.is_none() {
        return Err(GATE_REQUIRED.into());
    }
    let stopping = action == Action::Stop;
    let effects = match action {
        Action::Approve => engine::approve_gate(&mut run.engine, &run.config, expected)?,
        Action::RequestChanges(text) => {
            engine::request_changes(&mut run.engine, &run.config, &text, expected)?
        }
        Action::Answer(text) => {
            engine::answer_question(&mut run.engine, &run.config, &text, expected)?
        }
        Action::Retry => engine::retry_step(&mut run.engine, expected)?,
        Action::Resume(text) => {
            engine::resume_with_instructions(&mut run.engine, &run.config, &text, expected)?
        }
        Action::Stop => engine::stop_run(&mut run.engine, &run.config, None)?,
        Action::Pause => engine::pause(&mut run.engine, &run.config)?,
        Action::Continue => engine::resume(&mut run.engine, &run.config),
        Action::UpdateConfig(config) => {
            let mut next = *config;
            if let Some(problem) = next.no_step_runs() {
                return Err(problem);
            }
            // What a run is, its name and its events are fixed once it started.
            next.template = run.config.template.clone();
            next.inputs = run.config.inputs.clone();
            next.name = run.config.name.clone();
            next.batch = run.config.batch.clone();
            next.trigger = run.config.trigger.clone();
            // Steps left out with inputs this run doesn't have: it keeps its own.
            if next.no_step_runs().is_some() {
                next.skip = run.config.skip.clone();
            }
            let problems = templates::validate_config(&next);
            if !problems.is_empty() {
                return Err(problems.join(" "));
            }
            let at = run
                .engine
                .running
                .as_ref()
                .and_then(|s| s.step_id().map(str::to_string))
                .or(run.engine.gate.as_ref().map(|g| g.step.clone()))
                .unwrap_or_default();
            let changes = config_changes(&run.config, &next);
            run.config = next;
            changes
                .into_iter()
                .map(|text| Effect::Log {
                    step: at.clone(),
                    entry: "config",
                    text,
                })
                .collect()
        }
    };
    commit(conn, &mut run, &effects, notices)?;
    if stopping {
        if let Some(runtime) = runtime() {
            runtime.kill_process(id, None);
        }
    }
    notices.push(Notice::Run(id.to_string()));
    Ok(run)
}

/// One log line per change between two configs (`configChanges` in TS).
pub fn config_changes(before: &Config, after: &Config) -> Vec<String> {
    let mut out = vec![];
    if before.agent_may_ask != after.agent_may_ask {
        out.push(format!(
            "“Let the agent stop and ask me” turned {}.",
            if after.agent_may_ask { "on" } else { "off" }
        ));
    }
    if before.phone != after.phone {
        out.push(format!(
            "Phone notifications set to {}.",
            phone_label(&after.phone)
        ));
    }
    for step in &after.template.steps {
        if before.is_skipped(step) != after.is_skipped(step) {
            out.push(format!(
                "{} {}.",
                step.label,
                if after.is_skipped(step) {
                    "set to Skip"
                } else {
                    "turned on"
                }
            ));
        }
        let b = before
            .step_models
            .get(&step.id)
            .cloned()
            .unwrap_or_default();
        let a = after.step_models.get(&step.id).cloned().unwrap_or_default();
        if a != b {
            out.push(format!(
                "Model for {} set to {}.",
                step.label,
                if a.is_empty() {
                    "the run's model".to_string()
                } else {
                    a
                }
            ));
        }
    }
    if before.model.clone().unwrap_or_default() != after.model.clone().unwrap_or_default() {
        out.push(format!(
            "Model set to {}.",
            after
                .model
                .clone()
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| "the project default".into())
        ));
    }
    for event in &after.events {
        match before.events.iter().find(|e| e.id == event.id) {
            None => out.push(format!(
                "Event prompt {} added ({}).",
                event.id,
                templates::when_label(&event.when, &after.template.steps)
            )),
            Some(old) if old.when != event.when || old.text != event.text => {
                out.push(format!("Event prompt {} changed.", event.id))
            }
            _ => {}
        }
    }
    for event in &before.events {
        if !after.events.iter().any(|e| e.id == event.id) {
            out.push(format!("Event prompt {} removed.", event.id));
        }
    }
    out
}

pub fn phone_label(setting: &str) -> &'static str {
    match setting {
        "none" => "None",
        "finish" => "Only when the run finishes or fails",
        _ => "Every gate, question and failure, and when it finishes",
    }
}

/// A phone reply to a run's notification: "approve" or "stop" at a gate,
/// otherwise the answer to the agent's question.
pub fn phone_reply(
    conn: &Connection,
    id: &str,
    text: &str,
    gate: Option<&str>,
    notices: &mut Vec<Notice>,
) -> Result<PipelineRun, String> {
    let run = require(conn, id)?;
    let gate = gate.filter(|g| !g.is_empty());
    let word = text.trim().trim_end_matches(['.', '!']).to_lowercase();
    // Stop works mid-turn too; with a gate named, only while that gate is open.
    if word == "stop" {
        if gate.is_some() && run.engine.gate.as_ref().map(|g| g.id.as_str()) != gate {
            return Err(engine::STALE_GATE.into());
        }
        return act(conn, id, Action::Stop, None, notices);
    }
    let Some(gate) = gate else {
        return Err(
            "This reply doesn't say which gate it answers: reply to the run's latest message."
                .into(),
        );
    };
    match run.engine.gate.as_ref().map(|g| g.kind.as_str()) {
        Some("question") => act(
            conn,
            id,
            Action::Answer(text.trim().to_string()),
            Some(gate),
            notices,
        ),
        Some("approve") if word == "approve" => act(conn, id, Action::Approve, Some(gate), notices),
        Some("approve") => Err("This run is waiting at a gate: reply “approve” or “stop”.".into()),
        _ => Err("This run isn't waiting for a reply.".into()),
    }
}

/// A later start step belongs to a run that starts now (C3): Run now and
/// scheduled runs always start at the first step.
pub const START_AT_NEEDS_NOW: &str = "Starting from a later step needs the run to start now.";

pub const NOT_MAIN_TILE: &str =
    "Only the workstream's main tile switches its mode: this is a helper tile.";

pub const STALE_RUN: &str = "That run has moved on since the phone saw it. Look at it again.";

/// A reply in a Pipeline workstream's phone thread: "run now" starts its
/// saved pipeline when none is going; otherwise it answers, approves or stops
/// the current run (`phone_reply`). `expected_run`: the run the phone saw
/// (`Some("")`: none was going); a reply meant for another run is refused,
/// since gate ids start again in every run. Returns the run it started or acted on.
pub fn phone_reply_to_workstream(
    conn: &Connection,
    session_root: &Path,
    workstream: &str,
    text: &str,
    gate: Option<&str>,
    expected_run: Option<&str>,
    notices: &mut Vec<Notice>,
) -> Result<PipelineRun, String> {
    let word = text.trim().trim_end_matches(['.', '!']).to_lowercase();
    let now_current = current(conn, workstream)?;
    if let Some(expected) = expected_run {
        let seen = now_current.as_ref().map(|r| r.id.as_str()).unwrap_or("");
        if word != "run now" && seen != expected {
            return Err(STALE_RUN.into());
        }
    }
    match now_current {
        Some(run) if word == "run now" => Err(format!(
            "It is already running: {}.",
            engine::headline(&run.status, &run.engine, &run.config)
        )),
        Some(run) => phone_reply(conn, &run.id, text, gate, notices),
        None if word == "run now" => {
            let saved =
                pipeline(conn, workstream)?.ok_or("This workstream has no pipeline yet.")?;
            start(
                conn,
                session_root,
                workstream,
                saved.config,
                None,
                "manual",
                notices,
            )
        }
        None => Err("No run is going: reply “run now” to start one.".into()),
    }
}

/// Kills the running step's process group (by PID); with no runner driving
/// the run, the kill is recorded at once.
pub fn kill_step(
    conn: &Connection,
    id: &str,
    execution: u64,
    notices: &mut Vec<Notice>,
) -> Result<PipelineRun, String> {
    let mut run = require(conn, id)?;
    if run.engine.running.is_none() {
        return Err("No step is running.".into());
    }
    engine::check_execution(&run.engine, execution)?;
    if runtime().is_some_and(|r| r.kill_process(id, Some(execution))) {
        return Ok(run);
    }
    let effects = engine::complete_step(
        &mut run.engine,
        &run.config,
        Outcome::Killed {
            session_started: false,
        },
    );
    commit(conn, &mut run, &effects, notices)?;
    notices.push(Notice::Run(id.to_string()));
    Ok(run)
}

/// At app start: a run left mid-turn (or between turns) stops at a
/// recoverable failure gate, except an event run between turns, which had
/// nothing cut off and goes on (`unfinished_events`). Returns the runs changed.
pub fn interrupt_stale(conn: &Connection) -> Result<Vec<String>, String> {
    let mut changed = vec![];
    for mut run in list(conn, None)? {
        if run.engine.running.is_none()
            && (run.engine.status != "running" || run.trigger == "event")
        {
            continue;
        }
        let effects = engine::interrupt(&mut run.engine, &run.config);
        if effects.is_empty() {
            continue;
        }
        commit(conn, &mut run, &effects, &mut vec![])?;
        changed.push(run.id.clone());
    }
    Ok(changed)
}

/// The event runs with a next step to take and no turn under way: at app
/// start the caller kicks them, so a monitor never waits behind a notice the
/// app closed on.
pub fn unfinished_events(conn: &Connection) -> Result<Vec<String>, String> {
    Ok(list(conn, None)?
        .into_iter()
        .filter(|r| r.trigger == "event" && r.engine.status == "running")
        .filter(|r| r.engine.running.is_none() && !r.engine.paused)
        .map(|r| r.id)
        .collect())
}

/// The workstream's run, paused for another mode (C2). Refused mid-turn.
pub fn pause_for_switch(
    conn: &Connection,
    workstream: &str,
    notices: &mut Vec<Notice>,
) -> Result<(), String> {
    if let Some(run) = current(conn, workstream)? {
        act(conn, &run.id, Action::Pause, None, notices)?;
    }
    Ok(())
}

/// Archived or deleted: its current run stops, and a running step's process
/// tree is killed, so nothing goes on working for a workstream that is gone.
pub fn stop_for_workstream(conn: &Connection, workstream: &str) -> Result<(), String> {
    crate::agent_turn::stop_workstream(workstream);
    if let Some(run) = current(conn, workstream)? {
        act(conn, &run.id, Action::Stop, None, &mut vec![])?;
    }
    Ok(())
}

/// Back in Pipeline mode: the paused run goes on.
pub fn continue_after_switch(
    conn: &Connection,
    workstream: &str,
    notices: &mut Vec<Notice>,
) -> Result<Option<String>, String> {
    match current(conn, workstream)? {
        Some(run) if run.engine.paused => {
            act(conn, &run.id, Action::Continue, None, notices)?;
            Ok(Some(run.id))
        }
        _ => Ok(None),
    }
}

pub fn tile_type_of(mode: &str) -> Option<&'static str> {
    match mode {
        "conversation" => Some("copilot_session"),
        "pairing" => Some("pair_pilot"),
        "pipeline" => Some("pipeline"),
        _ => None,
    }
}

pub fn mode_of(workstream: &Connection, id: &str) -> Result<String, String> {
    workstream
        .query_row("SELECT mode FROM workstreams WHERE id = ?1", [id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("No workstream {id}"))
}

/// Records a mode switch (ADR 064), after the UI handed the session over: a
/// pipeline run pauses (refused mid-turn, so nothing changes), the main tile
/// takes the new type and config, and entering Pipeline lets a paused run go
/// on. The tile is marked so the agent's next turn opens with a note naming
/// the mode. Returns the run to kick, if any.
pub fn set_mode(
    conn: &Connection,
    workstream: &str,
    tile: &str,
    mode: &str,
    config_json: &str,
    notices: &mut Vec<Notice>,
) -> Result<ModeSwitch, String> {
    let tile_type = tile_type_of(mode)
        .ok_or_else(|| format!("Unknown mode “{mode}”: conversation, pairing or pipeline."))?;
    mode_of(conn, workstream)?;
    let found: Option<(String, String)> = conn
        .query_row(
            "SELECT workstream_id, tile_type FROM tiles WHERE id = ?1",
            [tile],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((_, current_type)) = found.filter(|(owner, _)| owner == workstream) else {
        return Err(format!("Tile {tile} isn't in this workstream."));
    };
    // The main tile says which mode it is in; the column follows it.
    let from = MODES
        .iter()
        .copied()
        .find(|m| tile_type_of(m) == Some(current_type.as_str()))
        .ok_or_else(|| {
            format!("A {current_type} tile can't switch: only a workstream's Conversation, Pairing or Pipeline tile does.")
        })?;
    // A helper Copilot tile switching would change the workstream's mode
    // without pausing its run: only the main tile carries the mode.
    if main_tile(conn, workstream)?.is_some_and(|(main, _, _)| main != tile) {
        return Err(NOT_MAIN_TILE.into());
    }
    if from == mode {
        return Err(format!(
            "This workstream is already in {} mode.",
            mode_label(mode)
        ));
    }
    let mut config: serde_json::Value = serde_json::from_str(config_json)
        .map_err(|e| format!("The tile config isn't JSON: {e}"))?;
    if mode == "pipeline" {
        config["switch_note"] = serde_json::json!(true);
    }
    // The session is the thread's memory: a config built from a stale copy of
    // the tile must not drop the id the runner gave it.
    let stored: String = conn
        .query_row("SELECT config_json FROM tiles WHERE id = ?1", [tile], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    if session_in(&stored).is_some_and(|s| crate::agent_turn::holds(&s)) {
        return Err(crate::agent_turn::HELD.into());
    }
    if let Some(session) = session_in(&stored).filter(|_| session_in(&config.to_string()).is_none())
    {
        if tile_type == "pair_pilot" {
            if !config["pair"].is_object() {
                config["pair"] = serde_json::json!({});
            }
            config["pair"]["sessionId"] = serde_json::json!(session);
        } else {
            config["copilot_session_id"] = serde_json::json!(session);
            config["resume_by_id"] = serde_json::json!(session);
        }
    }
    let mut inner = vec![];
    let mut phone = vec![];
    // Paused (refused mid-turn), switched and the mode recorded in one transaction.
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    // Leaving Pipeline pauses the run (refused mid-turn); entering it lets a
    // paused run go on. Either way in the same transaction as the switch.
    let mut changed = None;
    let mut kick = None;
    if let Some(mut run) = current(&tx, workstream)? {
        let effects = if from == "pipeline" && !run.engine.paused {
            Some(engine::pause(&mut run.engine, &run.config)?)
        } else if mode == "pipeline" && run.engine.paused {
            kick = Some(run.id.clone());
            Some(engine::resume(&mut run.engine, &run.config))
        } else {
            None
        };
        if let Some(effects) = effects {
            store_effects(&tx, &run, &effects, &mut inner, &mut phone)?;
            save(&tx, &mut run)?;
            inner.push(Notice::Run(run.id.clone()));
            changed = Some(run);
        }
    }
    crate::db::switch_tile_type(
        &tx,
        tile,
        tile_type,
        &config.to_string(),
        &chrono::Utc::now().to_rfc3339(),
    )?;
    tx.execute(
        "UPDATE workstreams SET mode = ?2 WHERE id = ?1",
        params![workstream, mode],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    if let Some(run) = &changed {
        for text in phone {
            if let Err(error) = post_phone(conn, run, &text) {
                eprintln!(
                    "[pipeline] couldn't post to the phone thread of {}: {error}",
                    run.id
                );
            }
        }
    }
    notices.extend(inner);
    notices.push(Notice::Workstreams);
    Ok(ModeSwitch {
        config_json: config.to_string(),
        kick,
    })
}

/// What a mode switch committed: the main tile's config (the UI launches its
/// session from this, not from the config it sent), and the run to drive on.
#[derive(Debug, Clone, PartialEq)]
pub struct ModeSwitch {
    pub config_json: String,
    pub kick: Option<String>,
}

pub fn mode_label(mode: &str) -> &'static str {
    match mode {
        "pairing" => "Pairing",
        "pipeline" => "Pipeline",
        _ => "Conversation",
    }
}

/// The note a step's prompt opens with after a switch into Pipeline (C4).
pub fn pipeline_note(config: &Config, step: &str) -> String {
    let order = config.order();
    let n = order
        .iter()
        .position(|s| s == step)
        .map(|i| i + 1)
        .unwrap_or(1);
    format!(
        "[Workstreams: this workstream just switched to Pipeline mode. You are running unattended as step {n} of {} of the {} pipeline: {}. The interactive CLI's and Pair Pilot's tools are not available here.]",
        order.len(),
        config.template.name,
        config.label(step)
    )
}

/// Takes the main tile's switch mark, if set.
fn take_switch_note(conn: &Connection, workstream: &str) -> Result<bool, String> {
    let Some((tile, _, config)) = main_tile(conn, workstream)? else {
        return Ok(false);
    };
    let mut value: serde_json::Value =
        serde_json::from_str(&config).unwrap_or_else(|_| serde_json::json!({}));
    if value.get("switch_note").and_then(|v| v.as_bool()) != Some(true) {
        return Ok(false);
    }
    value.as_object_mut().map(|o| o.remove("switch_note"));
    conn.execute(
        "UPDATE tiles SET config_json = ?2 WHERE id = ?1",
        params![tile, value.to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

/// The session files of `files` that aren't there.
pub fn missing_files(session_root: &Path, session: &str, files: &[String]) -> Vec<String> {
    files
        .iter()
        .filter(|f| !session_root.join(session).join(f).is_file())
        .cloned()
        .collect()
}

pub fn run_env(
    run: &PipelineRun,
    identities: &crate::agent_registry::IdentityRegistry,
    socket: Option<String>,
) -> Vec<(String, String)> {
    let tile = phone_thread(&run.workstream_id);
    let mut env = vec![
        (
            "WORKSTREAMS_ACTIVE_WS".to_string(),
            run.workstream_id.clone(),
        ),
        ("WORKSTREAMS_ACTIVE_TILE".to_string(), tile.clone()),
        (
            crate::agent_registry::TOKEN_ENV_VAR.to_string(),
            identities.issue(&tile, &run.workstream_id),
        ),
    ];
    if let Some(socket) = socket {
        env.push((crate::agent_socket::SOCKET_ENV_VAR.to_string(), socket));
    }
    env
}

// ── The step runner ──────────────────────────────────────────────────

#[derive(Default)]
struct Active {
    executing: Option<u64>,
    pid: Option<u32>,
    killed: Option<u64>,
    dirty: bool,
}

pub type EnvFn = dyn Fn(&Connection, &PipelineRun) -> Vec<(String, String)> + Send + Sync;
pub type ReleaseFn = dyn Fn(&str) + Send + Sync;
pub type NotifyFn = dyn Fn(Notice) + Send + Sync;
pub type TodosFn = dyn Fn(&str) -> Vec<(String, String)> + Send + Sync;
/// Whether a live process other than the runner holds a session open.
pub type BusyFn = dyn Fn(&str) -> bool + Send + Sync;

/// Places a turn before it spawns, without the database lock while it works
/// (an ADO pipeline watch's triage in its thread's worktree): where it runs,
/// what its prompt is told first, and what the run's log says. It is part of
/// the step: held to its deadline and its Stop.
pub type PrepareFn = dyn Fn(
        &Mutex<Connection>,
        &PipelineRun,
        &engine::Spawn,
        &crate::ado_monitor::Placing,
    ) -> Option<crate::ado_monitor::TurnPrep>
    + Send
    + Sync;

pub struct RuntimeHooks {
    pub events_root: PathBuf,
    pub session_root: PathBuf,
    pub notify: Arc<NotifyFn>,
    pub env: Arc<EnvFn>,
    pub release: Arc<ReleaseFn>,
    pub todos: Arc<TodosFn>,
    pub busy: Arc<BusyFn>,
    pub prepare: Arc<PrepareFn>,
}

pub struct Runtime {
    pub db: Arc<Mutex<Connection>>,
    pub launcher: Arc<dyn Launcher>,
    pub clock: Arc<dyn Clock>,
    hooks: RuntimeHooks,
    active: Mutex<HashMap<String, Active>>,
    shutting_down: std::sync::atomic::AtomicBool,
}

static RUNTIME: OnceLock<Arc<Runtime>> = OnceLock::new();

pub fn runtime() -> Option<Arc<Runtime>> {
    RUNTIME.get().cloned()
}

pub fn install(runtime: Arc<Runtime>) {
    let _ = RUNTIME.set(runtime);
}

pub fn announce(notices: Vec<Notice>) {
    if let Some(runtime) = runtime() {
        runtime.emit(notices);
    }
}

pub fn kick(id: &str) {
    if let Some(runtime) = runtime() {
        runtime.kick(id);
    }
}

fn sets_model(command: Option<&str>) -> bool {
    command
        .unwrap_or_default()
        .split_whitespace()
        .any(|part| part == "--model" || part.starts_with("--model="))
}

pub fn turn_argv(
    command: Option<&str>,
    spawn: &engine::Spawn,
    session_id: &str,
) -> Result<(String, Vec<String>), String> {
    let (program, mut args) =
        periodic_runner::headless_argv(command, &spawn.prompt, session_id, spawn.first)?;
    if let Some(model) = &spawn.model {
        if !sets_model(command) {
            args.push("--model".into());
            args.push(model.clone());
        }
    }
    Ok((program, args))
}

/// Why a step was stopped at its thread's timeout.
pub fn timed_out_text(minutes: i64) -> String {
    format!(
        "The step was still going after {minutes} minute{}, its thread's timeout, so it was stopped.",
        if minutes == 1 { "" } else { "s" }
    )
}

pub const SESSION_BUSY: &str = "Paused: the session is open in another tile. Switch the workstream to Pipeline, or close that tile, to go on.";

struct Turn {
    id: u64,
    run: PipelineRun,
    spawn: engine::Spawn,
    launch: LaunchSpec,
}

impl Runtime {
    pub fn new(
        db: Arc<Mutex<Connection>>,
        launcher: Arc<dyn Launcher>,
        clock: Arc<dyn Clock>,
        hooks: RuntimeHooks,
    ) -> Arc<Self> {
        Arc::new(Runtime {
            db,
            launcher,
            clock,
            hooks,
            active: Mutex::new(HashMap::new()),
            shutting_down: std::sync::atomic::AtomicBool::new(false),
        })
    }

    fn quitting(&self) -> bool {
        self.shutting_down.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn observe_todos(&self, id: &str, session_id: &str) -> bool {
        let todos = (self.hooks.todos)(session_id);
        match self.db.lock() {
            Ok(db) => record_todo_statuses(&db, id, &todos).unwrap_or(false),
            Err(_) => false,
        }
    }

    pub fn kick(self: &Arc<Self>, id: &str) {
        if self.quitting() {
            return;
        }
        let mut active = self.active.lock().unwrap();
        if let Some(entry) = active.get_mut(id) {
            entry.dirty = true;
            return;
        }
        active.insert(id.to_string(), Active::default());
        drop(active);
        let me = Arc::clone(self);
        let id = id.to_string();
        std::thread::spawn(move || me.drive(&id));
    }

    pub fn kill_process(&self, id: &str, execution: Option<u64>) -> bool {
        let mut active = self.active.lock().unwrap();
        let Some(entry) = active.get_mut(id) else {
            return false;
        };
        let Some(turn) = entry.executing else {
            return false;
        };
        if execution.is_some_and(|e| e != turn) {
            return false;
        }
        entry.killed = Some(turn);
        if let Some(pid) = entry.pid {
            periodic_runner::kill_tree(pid);
        }
        true
    }

    pub fn is_driving(&self, id: &str) -> bool {
        self.active.lock().unwrap().contains_key(id)
    }

    pub fn kill_all(&self, wait: std::time::Duration) {
        {
            let active = self.active.lock().unwrap();
            self.shutting_down
                .store(true, std::sync::atomic::Ordering::SeqCst);
            for entry in active.values() {
                if let Some(pid) = entry.pid {
                    periodic_runner::kill_tree(pid);
                }
            }
        }
        let deadline = std::time::Instant::now() + wait;
        while std::time::Instant::now() < deadline && !self.active.lock().unwrap().is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    fn emit(&self, notices: Vec<Notice>) {
        let mut seen: Vec<Notice> = vec![];
        for notice in notices {
            if !seen.contains(&notice) {
                (self.hooks.notify)(notice.clone());
                seen.push(notice);
            }
        }
    }

    /// Takes the run's next turn, under the lock; None when it waits, is
    /// paused, ended, the app is quitting, or its state couldn't be stored.
    fn next_turn(&self, id: &str) -> Option<Turn> {
        if self.quitting() {
            return None;
        }
        let db = self.db.lock().ok()?;
        let mut run = get(&db, id).ok()??;
        if run.engine.running.is_some() {
            eprintln!("[pipeline] run {id} has an unresolved turn; not going on");
            return None;
        }
        let mut notices = vec![];
        let mut effects = engine::advance(&mut run.engine, &run.config);
        while let Some((_, files)) = engine::pending_check(&run.engine, &run.config) {
            let missing = missing_files(&self.hooks.session_root, &run.session_id, &files);
            effects.extend(engine::resolve_check(
                &mut run.engine,
                &run.config,
                &missing,
            ));
            effects.extend(engine::advance(&mut run.engine, &run.config));
        }
        // Never two processes on one session: another tile holding it pauses the run.
        let would_spawn = !run.engine.paused
            && run.engine.gate.is_none()
            && matches!(
                run.engine.queue.first(),
                Some(engine::Step::Turn { .. } | engine::Step::Event { .. })
            );
        if would_spawn && (self.hooks.busy)(&run.session_id) {
            if let Ok(more) = engine::pause(&mut run.engine, &run.config) {
                effects.extend(more);
                let at = run.config.order().first().cloned().unwrap_or_default();
                effects.push(Effect::Log {
                    step: at,
                    entry: "error",
                    text: SESSION_BUSY.into(),
                });
            }
        }
        let mut spawn = engine::begin_step(&mut run.engine, &run.config);
        if let Some(spawn) = spawn.as_mut() {
            if take_switch_note(&db, &run.workstream_id).unwrap_or(false) {
                spawn.prompt = format!(
                    "{}\n\n{}",
                    pipeline_note(&run.config, &spawn.step),
                    spawn.prompt
                );
            }
        }
        if let Some(spawn) = &spawn {
            effects.push(Effect::Log {
                step: spawn.step.clone(),
                entry: if spawn.kind == "event" {
                    "event"
                } else {
                    "step"
                },
                text: match &spawn.event_id {
                    Some(event) => engine::event_start_text(&run.config, event, ""),
                    None => format!(
                        "{} started{}.",
                        run.config.label(&spawn.step),
                        spawn
                            .model
                            .as_deref()
                            .map(|m| format!(" (model {m})"))
                            .unwrap_or_default()
                    ),
                },
            });
        }
        if let Err(error) = commit(&db, &mut run, &effects, &mut notices) {
            eprintln!("[pipeline] couldn't store run {id}; nothing spawns: {error}");
            return None;
        }
        let turn = spawn.map(|spawn| {
            let launch = turn_argv(run.command.as_deref(), &spawn, &run.session_id).map(
                |(program, args)| LaunchSpec {
                    program,
                    args,
                    cwd: run.directory.clone(),
                    env: (self.hooks.env)(&db, &run),
                },
            );
            let mut active = self.active.lock().unwrap();
            let entry = active.entry(id.to_string()).or_default();
            entry.executing = Some(run.engine.execution);
            entry.pid = None;
            entry.killed = None;
            (run.engine.execution, spawn, launch)
        });
        notices.push(Notice::Run(id.to_string()));
        drop(db);
        self.observe_todos(id, &run.session_id);
        self.emit(notices);
        match turn {
            Some((turn_id, spawn, Ok(launch))) => Some(Turn {
                id: turn_id,
                run,
                spawn,
                launch,
            }),
            Some((turn_id, _, Err(error))) => {
                if !self.finish_turn(
                    id,
                    turn_id,
                    Outcome::Failed {
                        error,
                        no_retry: true,
                        session_started: false,
                    },
                    false,
                ) {
                    return None;
                }
                self.next_turn(id)
            }
            None => None,
        }
    }

    fn finish_turn(&self, id: &str, turn: u64, outcome: Outcome, evidence: bool) -> bool {
        let mut notices = vec![];
        let mut session = None;
        let mut stored = true;
        if let Ok(db) = self.db.lock() {
            let killed = match self.active.lock().unwrap().get_mut(id) {
                Some(entry) => {
                    let killed = entry.killed == Some(turn);
                    entry.executing = None;
                    entry.pid = None;
                    entry.killed = None;
                    killed
                }
                None => false,
            };
            let found = get(&db, id).ok().flatten();
            if let Some(run) = &found {
                (self.hooks.release)(&phone_thread(&run.workstream_id));
            }
            if self.quitting() {
                return false;
            }
            if let Some(mut run) = found {
                if evidence {
                    run.engine.session_started = true;
                }
                let outcome = if killed {
                    Outcome::Killed {
                        session_started: matches!(
                            outcome,
                            Outcome::Failed {
                                session_started: true,
                                ..
                            }
                        ),
                    }
                } else {
                    let wanted = engine::running_requires(&run.engine, &run.config);
                    let missing = missing_files(&self.hooks.session_root, &run.session_id, &wanted);
                    engine::requires_guard(&run.engine, &run.config, outcome, &missing)
                };
                let effects = engine::complete_step(&mut run.engine, &run.config, outcome);
                if let Err(error) = commit(&db, &mut run, &effects, &mut notices) {
                    eprintln!("[pipeline] couldn't store the end of a turn of {id}; the run stops here: {error}");
                    notices.clear();
                    stored = false;
                }
                session = Some(run.session_id);
            }
        } else {
            stored = false;
        }
        if let Some(session) = session {
            self.observe_todos(id, &session);
        }
        notices.push(Notice::Run(id.to_string()));
        self.emit(notices);
        stored
    }

    /// Whether a turn still goes on: not stopped, and the app isn't quitting.
    fn may_run(&self, id: &str, turn: u64) -> bool {
        self.going(&self.active.lock().unwrap(), id, turn)
    }

    fn going(&self, active: &HashMap<String, Active>, id: &str, turn: u64) -> bool {
        !self.quitting()
            && active
                .get(id)
                .is_some_and(|e| e.executing == Some(turn) && e.killed != Some(turn))
    }

    fn launch_turn(&self, id: &str, turn: u64, spec: &LaunchSpec) -> std::io::Result<Child> {
        let mut active = self.active.lock().unwrap();
        if !self.going(&active, id, turn) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "the turn was stopped before it started",
            ));
        }
        let child = self.launcher.launch(spec)?;
        if let Some(entry) = active.get_mut(id) {
            entry.pid = Some(child.id());
        }
        Ok(child)
    }

    fn mark_session_started(&self, id: &str) {
        if let Ok(db) = self.db.lock() {
            if let Ok(Some(mut run)) = get(&db, id) {
                if !run.engine.session_started {
                    run.engine.session_started = true;
                    let _ = save(&db, &mut run);
                }
            }
        }
    }

    /// The turn as its thread places it (`RuntimeHooks::prepare`): another
    /// folder, a note opening its prompt, a line in the run's log.
    fn prepared(
        &self,
        id: &str,
        turn: u64,
        run: &PipelineRun,
        spawn: &engine::Spawn,
        launch: LaunchSpec,
        limit: std::time::Duration,
    ) -> LaunchSpec {
        let stopped = || !self.may_run(id, turn);
        let placing = crate::ado_monitor::Placing {
            deadline: std::time::Instant::now() + limit.min(crate::ado_monitor::GIT_LIMIT),
            stopped: &stopped,
        };
        let Some(prep) = (self.hooks.prepare)(&self.db, run, spawn, &placing) else {
            return launch;
        };
        if let Some(left) = &prep.left {
            if let Ok(db) = self.db.lock() {
                let _ = append_log(&db, id, &spawn.step, "error", left, &[]);
            }
        }
        if stopped() {
            return launch;
        }
        let mut launch = launch;
        if let Some(cwd) = prep.cwd {
            launch.cwd = cwd;
        }
        if let Some(note) = &prep.note {
            let mut noted = spawn.clone();
            noted.prompt = format!("[Workstreams: {note}]\n\n{}", spawn.prompt);
            if let Ok((program, args)) = turn_argv(run.command.as_deref(), &noted, &run.session_id)
            {
                launch.program = program;
                launch.args = args;
            }
        }
        if let Some(text) = prep.log {
            if let Ok(db) = self.db.lock() {
                let _ = append_log(&db, id, &spawn.step, "config", &text, &[]);
            }
            (self.hooks.notify)(Notice::Run(id.to_string()));
        }
        launch
    }

    /// A run that ended lets the thread's queued events start the next one.
    fn after_run(self: &Arc<Self>, id: &str) {
        if self.quitting() {
            return;
        }
        let mut notices = vec![];
        let started = match self.db.lock() {
            Ok(db) => match get(&db, id) {
                Ok(Some(run)) if run.status == "done" || run.status == "stopped" => {
                    crate::pipeline_events::drain(
                        &db,
                        &self.hooks.session_root,
                        &run.workstream_id,
                        now_ms(),
                        &mut notices,
                    )
                    .unwrap_or_else(|error| {
                        eprintln!(
                            "[pipeline] couldn't start the queued events of {}: {error}",
                            run.workstream_id
                        );
                        None
                    })
                }
                _ => None,
            },
            Err(_) => None,
        };
        self.emit(notices);
        if let Some(next) = started {
            self.kick(&next);
        }
    }

    fn drive(self: Arc<Self>, id: &str) {
        loop {
            let Some(Turn {
                id: turn,
                run,
                spawn,
                launch,
            }) = self.next_turn(id)
            else {
                let again = {
                    let mut active = self.active.lock().unwrap();
                    match active.get_mut(id) {
                        Some(entry) if entry.dirty && !self.quitting() => {
                            entry.dirty = false;
                            true
                        }
                        _ => {
                            active.remove(id);
                            false
                        }
                    }
                };
                if again {
                    continue;
                }
                self.after_run(id);
                return;
            };
            // A thread's limits stop a step that runs too long (monitors), its
            // turn's placing included; others run to their end.
            let timeout_minutes = run
                .config
                .limits_in_force()
                .map(|l| l.timeout_minutes.max(1));
            let timeout_ms = timeout_minutes.map_or(u64::MAX, |m| m as u64 * 60_000);
            let began = self.clock.now_ms();
            let launch = self.prepared(
                id,
                turn,
                &run,
                &spawn,
                launch,
                std::time::Duration::from_millis(timeout_ms),
            );
            let left = timeout_ms.saturating_sub(self.clock.now_ms().saturating_sub(began));
            if left == 0 && self.may_run(id, turn) {
                let outcome = Outcome::Failed {
                    error: timed_out_text(timeout_minutes.unwrap_or(0)),
                    no_retry: true,
                    session_started: run.engine.session_started,
                };
                if !self.finish_turn(id, turn, outcome, run.engine.session_started) {
                    self.active.lock().unwrap().remove(id);
                    return;
                }
                continue;
            }
            let events = self.hooks.events_root.join(format!("{}.jsonl", run.id));
            let mut logged_messages = 0usize;
            let mut logged_tools = 0usize;
            let mut finished_tools = 0usize;
            let mut pending_tools: Vec<String> = vec![];
            let mut evidence = run.engine.session_started;
            let step = spawn.step.clone();
            let guarded = TurnLauncher {
                runtime: self.as_ref(),
                id,
                turn,
            };
            let result = periodic_runner::execute(
                &guarded,
                self.clock.as_ref(),
                &launch,
                left,
                Some(&events),
                &mut |progress| match progress {
                    Progress::Spawned(pid) => {
                        if let Some(entry) = self.active.lock().unwrap().get_mut(id) {
                            entry.pid = Some(pid);
                            if entry.killed == Some(turn) || self.quitting() {
                                periodic_runner::kill_tree(pid);
                            }
                        }
                    }
                    Progress::SessionStarted => {
                        if !evidence {
                            evidence = true;
                            self.mark_session_started(id);
                        }
                    }
                    Progress::Changed {
                        tools, messages, ..
                    } => {
                        for tool in tools.iter().skip(logged_tools) {
                            pending_tools.push(tool.name.clone());
                        }
                        logged_tools = tools.len();
                        let finished = tools.iter().filter(|t| t.status != "running").count();
                        if finished > finished_tools {
                            finished_tools = finished;
                            if self.observe_todos(id, &run.session_id) {
                                (self.hooks.notify)(Notice::Run(id.to_string()));
                            }
                        }
                        if messages.len() > logged_messages {
                            if let Ok(db) = self.db.lock() {
                                for message in &messages[logged_messages..] {
                                    let _ = append_log(
                                        &db,
                                        id,
                                        &step,
                                        "message",
                                        message,
                                        &std::mem::take(&mut pending_tools),
                                    );
                                }
                            }
                            logged_messages = messages.len();
                            (self.hooks.notify)(Notice::Run(id.to_string()));
                        }
                    }
                },
            );
            if !pending_tools.is_empty() {
                if let Ok(db) = self.db.lock() {
                    let _ = append_log(&db, id, &step, "message", "Tool calls", &pending_tools);
                }
            }
            let outcome = match result.status.as_str() {
                "ok" => Outcome::Ok {
                    answer: result.answer.clone(),
                },
                "needs_input" => Outcome::NeedsInput {
                    answer: result.answer.clone().unwrap_or_default(),
                    question: result.question.clone().unwrap_or_default(),
                },
                "timed_out" => Outcome::Failed {
                    error: timed_out_text(timeout_minutes.unwrap_or(0)),
                    no_retry: true,
                    session_started: result.session_started || evidence,
                },
                _ => Outcome::Failed {
                    error: result
                        .error
                        .clone()
                        .unwrap_or_else(|| "The turn failed".into()),
                    no_retry: false,
                    session_started: result.session_started || evidence,
                },
            };
            if !self.finish_turn(id, turn, outcome, result.session_started || evidence) {
                self.active.lock().unwrap().remove(id);
                return;
            }
        }
    }
}

struct TurnLauncher<'a> {
    runtime: &'a Runtime,
    id: &'a str,
    turn: u64,
}

impl Launcher for TurnLauncher<'_> {
    fn launch(&self, spec: &LaunchSpec) -> std::io::Result<Child> {
        self.runtime.launch_turn(self.id, self.turn, spec)
    }
}

#[cfg(test)]
#[path = "pipelines_tests.rs"]
mod tests;
