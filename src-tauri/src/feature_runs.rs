//! Feature runs (ADR 049): the store, the workspace a run changes code in,
//! the actions on a run, its notifications, and the stage runner that drives
//! one headless Copilot session per run on the ADR 046 runner.
//!
//! The rules (stages, gates, event prompts) are `feature_run_engine`; this
//! module persists the engine's state (restart-safe), applies its effects
//! (the typed run log, Inbox items, phone messages) and runs its turns.

use crate::agent_registry::Provisioner;
use crate::feature_run_engine::{self as engine, Config, Effect, EngineState, Outcome, Stage};
use crate::periodic_runner::{self, Clock, LaunchSpec, Launcher, Progress};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Child;
use std::sync::{Arc, Mutex, OnceLock};

pub fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS feature_runs (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            origin_workstream_id TEXT NOT NULL,
            child_workstream_id TEXT,
            plan_tile_id TEXT,
            where_kind TEXT NOT NULL,
            directory TEXT NOT NULL,
            branch TEXT,
            base_branch TEXT,
            base_commit TEXT,
            session_id TEXT NOT NULL,
            command TEXT,
            config_json TEXT NOT NULL,
            engine_json TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS feature_runs_origin_idx ON feature_runs (origin_workstream_id, created_at);
        -- The typed run log: agent messages (with their tool calls), gate actions,
        -- event prompts, errors, config changes and assumptions.
        CREATE TABLE IF NOT EXISTS feature_run_log (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL REFERENCES feature_runs(id) ON DELETE CASCADE,
            stage TEXT NOT NULL,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            tools_json TEXT NOT NULL DEFAULT '[]',
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS feature_run_log_run_idx ON feature_run_log (run_id, seq);
        -- Each todo status the run saw, when it saw it (ADR 050): the session's
        -- todos table keeps no history, so the runner records observed changes.
        CREATE TABLE IF NOT EXISTS feature_run_todo_history (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL REFERENCES feature_runs(id) ON DELETE CASCADE,
            todo_id TEXT NOT NULL,
            status TEXT NOT NULL,
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS feature_run_todo_history_run_idx ON feature_run_todo_history (run_id, seq);",
    )?;
    // Runs stored before the immutable diff base existed (f11).
    let has_base: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('feature_runs') WHERE name = 'base_commit'",
        [],
        |r| r.get(0),
    )?;
    if has_base == 0 {
        conn.execute("ALTER TABLE feature_runs ADD COLUMN base_commit TEXT", [])?;
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeatureRun {
    pub id: String,
    pub name: String,
    pub origin_workstream_id: String,
    pub child_workstream_id: Option<String>,
    pub plan_tile_id: Option<String>,
    #[serde(rename = "where")]
    pub where_kind: String,
    pub directory: String,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    /// The commit the run started from: Changes and commits are base..HEAD.
    pub base_commit: Option<String>,
    pub session_id: String,
    #[serde(skip)]
    pub command: Option<String>,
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
    pub stage: Stage,
    pub kind: String,
    pub text: String,
    pub tools: Vec<String>,
    pub at: i64,
}

/// A todo seen with a status at a time (ms).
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
    pub run: FeatureRun,
    pub log: Vec<LogEntry>,
    pub todo_history: Vec<TodoTransition>,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

const COLUMNS: &str = "id, name, origin_workstream_id, child_workstream_id, plan_tile_id, where_kind,
    directory, branch, base_branch, session_id, command, config_json, engine_json, status, created_at, updated_at,
    base_commit";

fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<FeatureRun> {
    let config: String = row.get(11)?;
    let engine_json: String = row.get(12)?;
    let bad = |e: serde_json::Error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    };
    Ok(FeatureRun {
        id: row.get(0)?,
        name: row.get(1)?,
        origin_workstream_id: row.get(2)?,
        child_workstream_id: row.get(3)?,
        plan_tile_id: row.get(4)?,
        where_kind: row.get(5)?,
        directory: row.get(6)?,
        branch: row.get(7)?,
        base_branch: row.get(8)?,
        session_id: row.get(9)?,
        command: row.get(10)?,
        config: serde_json::from_str(&config).map_err(bad)?,
        engine: serde_json::from_str(&engine_json).map_err(bad)?,
        status: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        base_commit: row.get(16)?,
    })
}

pub fn insert(conn: &Connection, run: &FeatureRun) -> Result<(), String> {
    conn.execute(
        &format!("INSERT INTO feature_runs ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)"),
        params![
            run.id,
            run.name,
            run.origin_workstream_id,
            run.child_workstream_id,
            run.plan_tile_id,
            run.where_kind,
            run.directory,
            run.branch,
            run.base_branch,
            run.session_id,
            run.command,
            serde_json::to_string(&run.config).map_err(|e| e.to_string())?,
            serde_json::to_string(&run.engine).map_err(|e| e.to_string())?,
            run.engine.status,
            run.created_at,
            run.updated_at,
            run.base_commit,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn get(conn: &Connection, id: &str) -> Result<Option<FeatureRun>, String> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM feature_runs WHERE id = ?1"),
        [id],
        from_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn require(conn: &Connection, id: &str) -> Result<FeatureRun, String> {
    get(conn, id)?.ok_or_else(|| format!("No feature run {id}"))
}

/// Runs, newest first; only those started from `origin` when given.
pub fn list(conn: &Connection, origin: Option<&str>) -> Result<Vec<FeatureRun>, String> {
    let sql = format!(
        "SELECT {COLUMNS} FROM feature_runs WHERE (?1 IS NULL OR origin_workstream_id = ?1)
         ORDER BY created_at DESC, rowid DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![origin], from_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

/// Stores the run's engine state (and config); its status follows the engine.
pub fn save(conn: &Connection, run: &mut FeatureRun) -> Result<(), String> {
    run.status = run.engine.status.clone();
    conn.execute(
        "UPDATE feature_runs SET config_json = ?2, engine_json = ?3, status = ?4, updated_at = ?5 WHERE id = ?1",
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
    stage: Stage,
    kind: &str,
    text: &str,
    tools: &[String],
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO feature_run_log (run_id, stage, kind, text, tools_json, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            run_id,
            stage.key(),
            kind,
            text,
            serde_json::to_string(tools).map_err(|e| e.to_string())?,
            now_ms()
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn read_log(conn: &Connection, run_id: &str) -> Result<Vec<LogEntry>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT seq, stage, kind, text, tools_json, at FROM feature_run_log WHERE run_id = ?1 ORDER BY seq",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([run_id], |row| {
            let stage: String = row.get(1)?;
            let tools: String = row.get(4)?;
            Ok(LogEntry {
                seq: row.get(0)?,
                stage: serde_json::from_value(serde_json::Value::String(stage))
                    .unwrap_or(Stage::Ship),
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
    let run = require(conn, id)?;
    let log = read_log(conn, id)?;
    let todo_history = read_todo_history(conn, id)?;
    Ok(RunDetail {
        run,
        log,
        todo_history,
    })
}

/// Records each todo whose status differs from the last one seen (or that is
/// seen for the first time); true when anything was recorded.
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
            "INSERT INTO feature_run_todo_history (run_id, todo_id, status, at) VALUES (?1, ?2, ?3, ?4)",
            params![run_id, id, status, at],
        )
        .map_err(|e| e.to_string())?;
        changed = true;
    }
    Ok(changed)
}

pub fn read_todo_history(conn: &Connection, run_id: &str) -> Result<Vec<TodoTransition>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT todo_id, status, at FROM feature_run_todo_history WHERE run_id = ?1 ORDER BY seq",
        )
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

// ── Notifications ────────────────────────────────────────────────────

/// What changed, so the app can tell the UI.
#[derive(Debug, Clone, PartialEq)]
pub enum Notice {
    Run(String),
    Inbox,
    Phone,
    Workstreams,
}

/// The id of a run's phone thread (a companion session without a tile), and
/// of its agent identity.
pub fn phone_thread(run_id: &str) -> String {
    format!("feature-run:{run_id}")
}

/// The longest text a run puts in a notification, well under the 20 000
/// characters the Inbox and the phone accept.
pub const NOTIFY_MAX: usize = 4000;

/// `text` cut to `max` characters, with an ellipsis when cut.
pub fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Posts a run's notice to its phone thread, opening it named after the run.
fn post_phone(conn: &Connection, run: &FeatureRun, text: &str) -> Result<(), String> {
    let thread = phone_thread(&run.id);
    crate::companion_messages::post_app_message(
        conn,
        &thread,
        &run.origin_workstream_id,
        "result",
        &clip(text, NOTIFY_MAX),
        now_ms(),
    )?;
    conn.execute(
        "UPDATE companion_sessions SET prompt = ?2 WHERE tile_id = ?1",
        params![thread, format!("Feature run: {}", run.name)],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Where a run's Inbox item opens: the run's own workstream (the child of a
/// new-worktree run) and its Plan tile.
pub fn inbox_destination(run: &FeatureRun) -> (String, String) {
    let workstream = run
        .child_workstream_id
        .clone()
        .unwrap_or_else(|| run.origin_workstream_id.clone());
    let tile = run
        .plan_tile_id
        .clone()
        .unwrap_or_else(|| phone_thread(&run.id));
    (workstream, tile)
}

/// Stores the engine's effects: log lines, and for each gate, question and
/// failure an Inbox needs-you item (always, even when the Inbox is muted) and
/// a phone message (per the run's setting); the finish only goes to the
/// phone. Payloads are bounded.
pub fn apply_effects(
    conn: &Connection,
    run: &FeatureRun,
    effects: &[Effect],
    notices: &mut Vec<Notice>,
) -> Result<(), String> {
    let mut phone = vec![];
    store_effects(conn, run, effects, notices, &mut phone)?;
    for text in phone {
        post_phone(conn, run, &text)?;
    }
    Ok(())
}

/// Stores log lines and Inbox items; phone texts are returned in `phone`,
/// to post once the run's state is committed (the companion thread keeps
/// its own transaction).
fn store_effects(
    conn: &Connection,
    run: &FeatureRun,
    effects: &[Effect],
    notices: &mut Vec<Notice>,
    phone: &mut Vec<String>,
) -> Result<(), String> {
    for effect in effects {
        match effect {
            Effect::Log { stage, entry, text } => {
                append_log(conn, &run.id, *stage, entry, text, &[])?;
            }
            Effect::Notify {
                event,
                stage,
                title,
                text,
                gate_id,
            } => {
                let headline = match *event {
                    "finish" => format!("Feature run “{}” finished", run.name),
                    "failure" => format!("Feature run “{}”: {title}", run.name),
                    _ => format!("Feature run “{}” is waiting: {title}", run.name),
                };
                let text = clip(text, NOTIFY_MAX);
                if *event != "finish" {
                    let (workstream, tile) = inbox_destination(run);
                    // The marker lets the Plan tile show this run when the item opens.
                    let body = format!(
                        "{} · {}\n\n{text}\n\n({})",
                        stage.label(),
                        run.directory,
                        phone_thread(&run.id)
                    );
                    crate::inbox_messages::post_mandatory(
                        conn,
                        &workstream,
                        &tile,
                        "needs-you",
                        &clip(&headline, 120),
                        &body,
                    )?;
                    notices.push(Notice::Inbox);
                }
                if engine::phone_wants(&run.config.phone, event) {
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

/// Applies effects and stores the run in one transaction: all of it, or
/// nothing (f15).
pub fn commit(
    conn: &Connection,
    run: &mut FeatureRun,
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
                "[feature-run] couldn't post to the phone thread of {}: {error}",
                run.id
            );
        }
    }
    Ok(())
}

// ── Workspace ────────────────────────────────────────────────────────

/// What the start dialog needs to know about where a run could go.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub directory: Option<String>,
    pub is_worktree: bool,
    pub has_repo: bool,
    pub branch: Option<String>,
}

struct Origin {
    directory: Option<String>,
    project_id: Option<String>,
    project_directory: Option<String>,
    workstream_type: String,
    branch: Option<String>,
    command: Option<String>,
}

fn origin(conn: &Connection, workstream_id: &str) -> Result<Origin, String> {
    conn.query_row(
        "SELECT w.directory, w.project_id, p.directory, w.workstream_type,
                COALESCE(w.worktree_branch, w.git_branch), p.copilot_command
         FROM workstreams w LEFT JOIN projects p ON p.id = w.project_id WHERE w.id = ?1",
        [workstream_id],
        |row| {
            Ok(Origin {
                directory: row.get(0)?,
                project_id: row.get(1)?,
                project_directory: row.get(2)?,
                workstream_type: row.get(3)?,
                branch: row.get(4)?,
                command: row.get(5)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("No workstream {workstream_id}"))
}

fn copilot_command(conn: &Connection, origin: &Origin) -> Result<Option<String>, String> {
    let global: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'app.copilot_command'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(origin
        .command
        .clone()
        .filter(|c| !c.trim().is_empty())
        .or(global.filter(|c| !c.trim().is_empty())))
}

pub fn workspace_info(conn: &Connection, workstream_id: &str) -> Result<WorkspaceInfo, String> {
    let origin = origin(conn, workstream_id)?;
    Ok(WorkspaceInfo {
        directory: origin.directory.clone(),
        is_worktree: origin.workstream_type == "worktree",
        has_repo: origin.project_directory.is_some(),
        branch: origin.branch,
    })
}

/// What starting a run will do, read before any git work runs.
pub struct StartPlan {
    pub id: String,
    pub origin_workstream_id: String,
    pub plan_tile_id: Option<String>,
    pub config: Config,
    pub directory: Option<String>,
    pub project_id: Option<String>,
    pub project_directory: Option<String>,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub base_commit: Option<String>,
    pub command: Option<String>,
}

/// Checks a start and reads what it needs; nothing is written.
pub fn plan_start(
    conn: &Connection,
    origin_workstream_id: &str,
    plan_tile_id: Option<&str>,
    config: Config,
) -> Result<StartPlan, String> {
    let problems = engine::validate_config(&config);
    if !problems.is_empty() {
        return Err(problems.join(" "));
    }
    let origin = origin(conn, origin_workstream_id)?;
    let command = copilot_command(conn, &origin)?;
    let id = uuid::Uuid::new_v4().to_string();
    let (directory, branch) = match config.where_kind.as_str() {
        "new_worktree" => {
            if origin.project_directory.is_none() {
                return Err("This workstream has no repository, so a run can't get a new worktree. Choose This workstream's folder.".into());
            }
            (None, Some(format!("feature/{}", config.name)))
        }
        "worktree" => {
            if origin.workstream_type != "worktree" {
                return Err("This workstream isn't a worktree.".into());
            }
            (origin.directory.clone(), origin.branch.clone())
        }
        _ => (origin.directory.clone(), origin.branch.clone()),
    };
    if config.where_kind != "new_worktree" && directory.is_none() {
        return Err("This workstream has no folder.".into());
    }
    Ok(StartPlan {
        id,
        origin_workstream_id: origin_workstream_id.to_string(),
        plan_tile_id: plan_tile_id.map(str::to_string),
        config,
        directory,
        project_id: origin.project_id,
        project_directory: origin.project_directory,
        branch,
        base_branch: origin.branch,
        base_commit: None,
        command,
    })
}

/// Creates a new-worktree run's worktree on a fresh branch from an explicitly
/// resolved base (an existing `feature/<name>` is refused), and records the
/// commit the run starts from; the git work runs without the database lock
/// when the caller can arrange it.
pub fn provision(plan: &mut StartPlan, provisioner: &dyn Provisioner) -> Result<(), String> {
    if plan.config.where_kind != "new_worktree" {
        let dir = plan.directory.clone().unwrap_or_default();
        plan.base_commit = provisioner.resolve_commit(&dir, "HEAD");
        return Ok(());
    }
    let project = plan.project_directory.clone().unwrap_or_default();
    let branch = plan.branch.clone().unwrap_or_default();
    if provisioner.branch_exists(&project, &branch) {
        return Err(format!(
            "A branch {branch} already exists; choose another name for the run."
        ));
    }
    let base = plan
        .base_branch
        .clone()
        .or_else(|| provisioner.default_branch(&project))
        .ok_or("Couldn't tell which branch the run should start from.")?;
    plan.base_branch = Some(base.clone());
    let derived = provisioner.derive_worktree_path(&project, &branch)?;
    if derived.exists {
        return Err(format!(
            "There is already a folder at {}; choose another name.",
            derived.path
        ));
    }
    // The base's tip on origin when it can be fetched, else the local one,
    // resolved to a commit before anything is created.
    let _ = provisioner.fetch_branch(&project, &base);
    let base_commit = provisioner
        .resolve_commit(&project, &format!("origin/{base}"))
        .or_else(|| provisioner.resolve_commit(&project, &base))
        .ok_or_else(|| format!("Couldn't find the commit of {base} to start the run from."))?;
    // Create-only: a branch made since the check fails the start (f3).
    let path = provisioner.create_fresh_worktree(&project, &branch, &base_commit)?;
    plan.base_commit = Some(base_commit);
    plan.directory = Some(path);
    Ok(())
}

/// Records the run (and a new-worktree run's child workstream with a Plan
/// tile on the run and a Repo Explorer on the worktree).
pub fn record_start(
    conn: &Connection,
    plan: StartPlan,
    notices: &mut Vec<Notice>,
) -> Result<FeatureRun, String> {
    let directory = plan
        .directory
        .clone()
        .ok_or("The run has no folder to work in.")?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut child = None;
    let mut plan_tile = plan.plan_tile_id.clone();
    if plan.config.where_kind == "new_worktree" {
        let ws = crate::insert_workstream(
            &tx,
            crate::NewWorkstream {
                name: format!("feature: {}", plan.config.name),
                directory: Some(directory.clone()),
                description: Some(format!("Feature run: {}", plan.config.idea)),
                project_id: plan.project_id.clone(),
                workstream_type: Some("worktree".into()),
                worktree_branch: plan.branch.clone(),
                created_by_session: None,
                topic_id: None,
                parent_id: None,
            },
        )?;
        let tile = crate::insert_tile(
            &tx,
            &ws.id,
            "plan",
            Some("Plan".into()),
            Some(serde_json::json!({ "featureRunId": plan.id }).to_string()),
        )?;
        crate::insert_tile(
            &tx,
            &ws.id,
            "file_explorer",
            Some("Repo Explorer".into()),
            Some("{}".into()),
        )?;
        plan_tile = Some(tile.id);
        child = Some(ws.id);
    }
    let now = now_ms();
    let run = FeatureRun {
        id: plan.id.clone(),
        name: plan.config.name.clone(),
        origin_workstream_id: plan.origin_workstream_id.clone(),
        child_workstream_id: child,
        plan_tile_id: plan_tile,
        where_kind: plan.config.where_kind.clone(),
        directory,
        branch: plan.branch.clone(),
        base_branch: plan.base_branch.clone(),
        base_commit: plan.base_commit.clone(),
        session_id: uuid::Uuid::new_v4().to_string(),
        command: plan.command.clone(),
        config: plan.config,
        engine: engine::new_engine(),
        status: "running".into(),
        created_at: now,
        updated_at: now,
    };
    insert(&tx, &run)?;
    append_log(
        &tx,
        &run.id,
        Stage::Idea,
        "config",
        &format!(
            "Started “{}” in {}{}{}.",
            run.name,
            run.directory,
            run.branch
                .as_deref()
                .map(|b| format!(" on {b}"))
                .unwrap_or_default(),
            run.base_commit
                .as_deref()
                .map(|c| format!(" from {}", &c[..c.len().min(10)]))
                .unwrap_or_default()
        ),
        &[],
    )?;
    tx.commit().map_err(|e| e.to_string())?;
    if run.child_workstream_id.is_some() {
        notices.push(Notice::Workstreams);
    }
    notices.push(Notice::Run(run.id.clone()));
    Ok(run)
}

/// The whole start under one lock (the agent CLI's path).
pub fn start(
    conn: &Connection,
    provisioner: &dyn Provisioner,
    origin_workstream_id: &str,
    plan_tile_id: Option<&str>,
    config: Config,
    notices: &mut Vec<Notice>,
) -> Result<FeatureRun, String> {
    let mut plan = plan_start(conn, origin_workstream_id, plan_tile_id, config)?;
    provision(&mut plan, provisioner)?;
    record_start(conn, plan, notices)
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
}

/// Why a gate action without a gate id is refused.
pub const GATE_REQUIRED: &str =
    "Say which gate you are acting on: pass its id (engine.gate.id in feature_run.get).";

/// Applies a person's action to a run, stores it, and says what changed.
/// Gate actions (approve, request changes, answer, retry, resume) must name
/// the gate they were made for, and are refused unless it is still the one
/// open (a delayed reply or a stale screen); Stop and config edits are
/// run-level. The caller kicks the runner (`kick`) so the run goes on.
pub fn act(
    conn: &Connection,
    id: &str,
    action: Action,
    expected_gate: Option<&str>,
    notices: &mut Vec<Notice>,
) -> Result<FeatureRun, String> {
    let mut run = require(conn, id)?;
    let expected = expected_gate.filter(|g| !g.is_empty());
    let gate_bound = !matches!(action, Action::Stop | Action::UpdateConfig(_));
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
        Action::Retry => engine::retry_stage(&mut run.engine, &run.config, expected)?,
        Action::Resume(text) => {
            engine::resume_with_instructions(&mut run.engine, &run.config, &text, expected)?
        }
        Action::Stop => engine::stop_run(&mut run.engine, None)?,
        Action::UpdateConfig(config) => {
            let mut next = *config;
            // What a run is, and where, is fixed once it started.
            next.idea = run.config.idea.clone();
            next.name = run.config.name.clone();
            next.where_kind = run.config.where_kind.clone();
            let problems = engine::validate_config(&next);
            if !problems.is_empty() {
                return Err(problems.join(" "));
            }
            let stage = run
                .engine
                .running
                .as_ref()
                .map(engine::Step::stage)
                .or(run.engine.gate.as_ref().map(|g| g.stage))
                .unwrap_or(Stage::Idea);
            let changes = engine::config_changes(&run.config, &next);
            run.config = next;
            changes
                .into_iter()
                .map(|text| Effect::Log {
                    stage,
                    entry: "config",
                    text,
                })
                .collect()
        }
    };
    commit(conn, &mut run, &effects, notices)?;
    // Only once the stop is stored: a failed write leaves the turn running.
    if stopping {
        if let Some(runtime) = runtime() {
            runtime.kill_process(id, None);
        }
    }
    notices.push(Notice::Run(id.to_string()));
    Ok(run)
}

/// A phone reply to a run's notification: "approve" or "stop" at a gate,
/// otherwise the answer to the agent's question. `gate` is the gate the
/// phone saw; a reply without one, or for an earlier gate, is refused (a
/// "stop" too: it answers that notification).
pub fn phone_reply(
    conn: &Connection,
    id: &str,
    text: &str,
    gate: Option<&str>,
    notices: &mut Vec<Notice>,
) -> Result<FeatureRun, String> {
    let run = require(conn, id)?;
    let Some(gate) = gate.filter(|g| !g.is_empty()) else {
        return Err(
            "This reply doesn't say which gate it answers: reply to the run's latest message."
                .into(),
        );
    };
    let gate = Some(gate);
    let word = text.trim().trim_end_matches(['.', '!']).to_lowercase();
    if word == "stop" {
        if run.engine.gate.as_ref().map(|g| g.id.as_str()) != gate {
            return Err(engine::STALE_GATE.into());
        }
        return act(conn, id, Action::Stop, None, notices);
    }
    let kind = run.engine.gate.as_ref().map(|g| g.kind.clone());
    match kind.as_deref() {
        Some("question") => act(
            conn,
            id,
            Action::Answer(text.trim().to_string()),
            gate,
            notices,
        ),
        Some("grill" | "acceptance" | "plan" | "ship") if word == "approve" => {
            act(conn, id, Action::Approve, gate, notices)
        }
        Some("grill" | "acceptance" | "plan" | "ship") => {
            Err("This run is waiting at a gate: reply “approve” or “stop”.".into())
        }
        _ => Err("This run isn't waiting for a reply.".into()),
    }
}

/// Kill stage: stops the running turn's process group (by PID). The kill
/// names the turn it was meant for (`engine.execution`): a kill for a turn
/// that already ended is refused. The runner then records the stage failed
/// at a failure gate. With no runner driving the run (the app restarted
/// meanwhile), the kill is recorded at once.
pub fn kill_stage(
    conn: &Connection,
    id: &str,
    execution: u64,
    notices: &mut Vec<Notice>,
) -> Result<FeatureRun, String> {
    let mut run = require(conn, id)?;
    if run.engine.running.is_none() {
        return Err("No stage is running.".into());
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
/// recoverable failure gate. Returns the runs changed.
pub fn interrupt_stale(conn: &Connection) -> Result<Vec<String>, String> {
    let mut changed = vec![];
    for mut run in list(conn, None)? {
        if run.engine.running.is_none() && run.engine.status != "running" {
            continue;
        }
        let effects = engine::interrupt(&mut run.engine, &run.config);
        if effects.is_empty() {
            continue;
        }
        let mut notices = vec![];
        commit(conn, &mut run, &effects, &mut notices)?;
        changed.push(run.id.clone());
    }
    Ok(changed)
}

/// Whether the run's session left acceptance.md under `session_root`.
pub fn acceptance_written(session_root: &std::path::Path, run: &FeatureRun) -> bool {
    session_root
        .join(&run.session_id)
        .join("files/features")
        .join(&run.name)
        .join("acceptance.md")
        .is_file()
}

/// The environment of one turn of a run: the agent socket, and a fresh
/// identity for the run (tile `feature-run:<id>`) scoped to the run's own
/// workstream, so concurrent runs never revoke each other's (f13).
pub fn run_env(
    run: &FeatureRun,
    identities: &crate::agent_registry::IdentityRegistry,
    socket: Option<String>,
) -> Vec<(String, String)> {
    let (workstream, _) = inbox_destination(run);
    let tile = phone_thread(&run.id);
    let mut env = vec![
        ("WORKSTREAMS_ACTIVE_WS".to_string(), workstream.clone()),
        ("WORKSTREAMS_ACTIVE_TILE".to_string(), tile.clone()),
        (
            crate::agent_registry::TOKEN_ENV_VAR.to_string(),
            identities.issue(&tile, &workstream),
        ),
    ];
    if let Some(socket) = socket {
        env.push((crate::agent_socket::SOCKET_ENV_VAR.to_string(), socket));
    }
    env
}

// ── The stage runner ─────────────────────────────────────────────────

#[derive(Default)]
struct Active {
    /// The turn executing now (its `engine.execution`), if any.
    executing: Option<u64>,
    pid: Option<u32>,
    /// The turn a Kill stage was asked for; only that turn is killed.
    killed: Option<u64>,
    /// An action arrived while the runner was finishing: look again.
    dirty: bool,
}

/// Builds a run's Copilot environment (the agent socket and identity).
pub type EnvFn = dyn Fn(&Connection, &FeatureRun) -> Vec<(String, String)> + Send + Sync;
/// Revokes what `EnvFn` issued for a run, once its turn ended.
pub type ReleaseFn = dyn Fn(&str) + Send + Sync;
pub type NotifyFn = dyn Fn(Notice) + Send + Sync;
/// A session's todos as (id, status), read from its session.db.
pub type TodosFn = dyn Fn(&str) -> Vec<(String, String)> + Send + Sync;

/// What a runner needs besides the database, launcher and clock.
pub struct RuntimeHooks {
    /// Where each run's JSONL events are kept.
    pub events_root: PathBuf,
    /// Where Copilot keeps sessions (`~/.copilot/session-state`).
    pub session_root: PathBuf,
    pub notify: Arc<NotifyFn>,
    pub env: Arc<EnvFn>,
    pub release: Arc<ReleaseFn>,
    pub todos: Arc<TodosFn>,
}

/// Runs each run's turns, one at a time per run, any number of runs at once.
pub struct Runtime {
    pub db: Arc<Mutex<Connection>>,
    pub launcher: Arc<dyn Launcher>,
    pub clock: Arc<dyn Clock>,
    hooks: RuntimeHooks,
    active: Mutex<HashMap<String, Active>>,
    /// Set when the app quits: nothing new spawns and no outcome is recorded.
    shutting_down: std::sync::atomic::AtomicBool,
}

static RUNTIME: OnceLock<Arc<Runtime>> = OnceLock::new();

/// The app's runner, installed at startup; absent in tests.
pub fn runtime() -> Option<Arc<Runtime>> {
    RUNTIME.get().cloned()
}

pub fn install(runtime: Arc<Runtime>) {
    let _ = RUNTIME.set(runtime);
}

/// Tells the app what changed (no-op without the app's runner).
pub fn announce(notices: Vec<Notice>) {
    if let Some(runtime) = runtime() {
        runtime.emit(notices);
    }
}

/// Lets the app's runner go on with a run (after a start or an action).
pub fn kick(id: &str) {
    if let Some(runtime) = runtime() {
        runtime.kick(id);
    }
}

/// Whether a command template already chooses the model.
fn sets_model(command: Option<&str>) -> bool {
    command
        .unwrap_or_default()
        .split_whitespace()
        .any(|part| part == "--model" || part.starts_with("--model="))
}

/// Program and argv of a run's turn: the headless argv on the run's session,
/// plus `--model` when the stage has one and the command doesn't set it.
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

/// The turn a runner handed out.
struct Turn {
    id: u64,
    run: FeatureRun,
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

    /// Re-reads the run's session todos and records what changed; true when
    /// something did. Called on stage changes and after each finished tool
    /// call, since a tool call (sql, or a shell sqlite3) is how todos change.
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

    /// Kills the run's executing turn by PID (a turn not spawned yet never
    /// launches); false when no turn of the run executes here, or it isn't
    /// `execution` (None: whichever executes, for Stop). Callers hold the
    /// database lock, as the runner does when it hands a turn out and
    /// records its end, so a late kill can't reach the next turn.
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

    /// App shutdown: nothing new spawns, every running turn is killed by PID,
    /// and its end is not recorded (the next start reconciles it). Waits up
    /// to `wait` for the runners to stop.
    pub fn kill_all(&self, wait: std::time::Duration) {
        {
            // Under the lock every launch takes: no turn launches after this.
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

    /// Takes the run's next turn, under the lock; None when it waits, ended,
    /// the app is quitting, or its state couldn't be stored (then nothing
    /// spawns).
    fn next_turn(&self, id: &str) -> Option<Turn> {
        if self.quitting() {
            return None;
        }
        let db = self.db.lock().ok()?;
        let mut run = get(&db, id).ok()??;
        if run.engine.running.is_some() {
            // The end of its last turn wasn't stored: nothing goes on until
            // that turn is resolved (a Kill stage, or the next app start).
            eprintln!("[feature-run] run {id} has an unresolved turn; not going on");
            return None;
        }
        let mut notices = vec![];
        let mut effects = engine::advance(&mut run.engine, &run.config);
        // The Plan→Implement check: acceptance.md must still be there (f8).
        while engine::pending_acceptance_check(&run.engine) {
            let exists = acceptance_written(&self.hooks.session_root, &run);
            effects.extend(engine::resolve_acceptance_check(
                &mut run.engine,
                &run.config,
                exists,
            ));
            effects.extend(engine::advance(&mut run.engine, &run.config));
        }
        let spawn = engine::begin_step(&mut run.engine, &run.config);
        if let Some(spawn) = &spawn {
            effects.push(Effect::Log {
                stage: spawn.stage,
                entry: if spawn.kind == "event" {
                    "event"
                } else {
                    "stage"
                },
                text: match &spawn.event_id {
                    Some(event) => engine::event_start_text(&run.config, event),
                    None => format!(
                        "Turn started{}.",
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
            eprintln!("[feature-run] couldn't store run {id}; nothing spawns: {error}");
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

    /// Records a turn's end, under the database lock: a Kill stage for this
    /// turn makes it killed; a kill that came after the end is a no-op. While
    /// the app quits nothing is recorded (the next start reconciles it).
    /// False when the end couldn't be stored: the runner stops there.
    /// `evidence`: the session-start signal arrived during the turn; merged
    /// here too, whatever the end, in case storing it on arrival failed.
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
            (self.hooks.release)(id);
            if self.quitting() {
                return false;
            }
            if let Ok(Some(mut run)) = get(&db, id) {
                if evidence {
                    run.engine.session_started = true;
                }
                let outcome = if killed {
                    // Only explicit evidence; the arrival signal was stored already.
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
                    let exists = acceptance_written(&self.hooks.session_root, &run);
                    engine::acceptance_guard(&run.engine, &run.config, outcome, exists)
                };
                let effects = engine::complete_step(&mut run.engine, &run.config, outcome);
                if let Err(error) = commit(&db, &mut run, &effects, &mut notices) {
                    eprintln!("[feature-run] couldn't store the end of a turn of {id}; the run stops here: {error}");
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

    /// Launches a turn only if it may still run: not while the app quits and
    /// not once killed, decided under the lock `kill_all` and `kill_process`
    /// take, and the PID registered under it too (f5).
    fn launch_turn(&self, id: &str, turn: u64, spec: &LaunchSpec) -> std::io::Result<Child> {
        let mut active = self.active.lock().unwrap();
        let may_run = !self.quitting()
            && active
                .get(id)
                .is_some_and(|e| e.executing == Some(turn) && e.killed != Some(turn));
        if !may_run {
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

    /// Stores that the session exists, as soon as the turn shows it does, so
    /// a retry resumes it even after a kill or a restart (f9).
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

    fn drive(self: Arc<Self>, id: &str) {
        loop {
            let Some(Turn {
                id: turn,
                run,
                spawn,
                launch,
            }) = self.next_turn(id)
            else {
                let mut active = self.active.lock().unwrap();
                match active.get_mut(id) {
                    Some(entry) if entry.dirty && !self.quitting() => {
                        entry.dirty = false;
                        continue;
                    }
                    _ => {
                        active.remove(id);
                        return;
                    }
                }
            };
            let events = self.hooks.events_root.join(format!("{}.jsonl", run.id));
            let mut logged_messages = 0usize;
            let mut logged_tools = 0usize;
            let mut finished_tools = 0usize;
            let mut pending_tools: Vec<String> = vec![];
            let mut evidence = run.engine.session_started;
            let stage = spawn.stage;
            let guarded = TurnLauncher {
                runtime: self.as_ref(),
                id,
                turn,
            };
            let result = periodic_runner::execute(
                &guarded,
                self.clock.as_ref(),
                &launch,
                u64::MAX,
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
                    // Persisted as it arrives, apart from how the turn ends (f7).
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
                                        stage,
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
                    let _ = append_log(&db, id, stage, "message", "Tool calls", &pending_tools);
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

/// The runner's launcher for one turn: `Runtime::launch_turn`.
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
mod tests {
    use super::*;
    use crate::agent_registry::DerivedWorktree;
    use crate::feature_run_engine::{EventPrompt, Gates, StageState};

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p1', 'repo', '/repo', 'x', 'x');
             INSERT INTO workstreams (id, name, directory, project_id, workstream_type, git_branch, created_at, updated_at)
               VALUES ('w1', 'workstreams', '/repo', 'p1', 'base_repo', 'master', 'x', 'x');
             INSERT INTO workstreams (id, name, directory, project_id, workstream_type, worktree_branch, created_at, updated_at)
               VALUES ('w2', 'wt', '/repo-wt', 'p1', 'worktree', 'topic', 'x', 'x');
             INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('w3', 'loose', '/loose', 'x', 'x');",
        )
        .unwrap();
        conn
    }

    #[derive(Default)]
    struct FakeProvisioner {
        made: Mutex<Vec<(String, String)>>,
        bases: Mutex<Vec<Option<String>>>,
    }

    impl Provisioner for FakeProvisioner {
        fn derive_worktree_path(&self, _: &str, branch: &str) -> Result<DerivedWorktree, String> {
            Ok(DerivedWorktree {
                path: format!("/wt/{}", branch.replace('/', "-")),
                exists: branch.ends_with("taken"),
            })
        }
        fn branch_exists(&self, _: &str, branch: &str) -> bool {
            branch.ends_with("existing")
        }
        fn resolve_commit(&self, directory: &str, rev: &str) -> Option<String> {
            Some(format!("sha:{directory}:{rev}"))
        }
        fn create_fresh_worktree(
            &self,
            project: &str,
            branch: &str,
            base_commit: &str,
        ) -> Result<String, String> {
            // A branch made between the check and the create.
            if branch.ends_with("raced") {
                return Err(format!(
                    "A branch {branch} already exists; choose another name for the run."
                ));
            }
            self.create_worktree(project, branch, Some(base_commit))
        }
        fn create_worktree(
            &self,
            project: &str,
            branch: &str,
            base: Option<&str>,
        ) -> Result<String, String> {
            self.bases.lock().unwrap().push(base.map(str::to_string));
            self.made
                .lock()
                .unwrap()
                .push((project.to_string(), branch.to_string()));
            Ok(format!("/wt/{}", branch.replace('/', "-")))
        }
    }

    fn config(name: &str, where_kind: &str) -> Config {
        Config {
            idea: "Add a CONTRIBUTING.md".into(),
            name: name.into(),
            where_kind: where_kind.into(),
            ..Config::default()
        }
    }

    #[test]
    fn a_new_worktree_run_gets_a_branch_a_worktree_and_a_child_workstream() {
        let conn = db();
        let provisioner = FakeProvisioner::default();
        let mut notices = vec![];
        let run = start(
            &conn,
            &provisioner,
            "w1",
            Some("t-origin"),
            config("demo-run", "new_worktree"),
            &mut notices,
        )
        .unwrap();
        assert_eq!(
            provisioner.made.lock().unwrap().as_slice(),
            [("/repo".to_string(), "feature/demo-run".to_string())]
        );
        assert_eq!(run.directory, "/wt/feature-demo-run");
        assert_eq!(run.branch.as_deref(), Some("feature/demo-run"));
        assert_eq!(run.base_branch.as_deref(), Some("master"));
        let child = run.child_workstream_id.clone().unwrap();
        let (name, kind, dir): (String, String, String) = conn
            .query_row(
                "SELECT name, workstream_type, directory FROM workstreams WHERE id = ?1",
                [&child],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            (name.as_str(), kind.as_str(), dir.as_str()),
            ("feature: demo-run", "worktree", "/wt/feature-demo-run")
        );
        let tiles: Vec<(String, String)> = conn
            .prepare(
                "SELECT tile_type, config_json FROM tiles WHERE workstream_id = ?1 ORDER BY rowid",
            )
            .unwrap()
            .query_map([&child], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(tiles[0].0, "plan");
        assert!(tiles[0].1.contains(&run.id));
        assert_eq!(tiles[1].0, "file_explorer");
        assert!(notices.contains(&Notice::Workstreams));
        // Stored and listed under its origin, newest first.
        let again = start(
            &conn,
            &provisioner,
            "w1",
            None,
            config("second", "folder"),
            &mut vec![],
        )
        .unwrap();
        let listed: Vec<String> = list(&conn, Some("w1"))
            .unwrap()
            .into_iter()
            .map(|r| r.name)
            .collect();
        assert_eq!(listed, ["second", "demo-run"]);
        assert_eq!(get(&conn, &again.id).unwrap().unwrap(), again);
        assert!(list(&conn, Some("w2")).unwrap().is_empty());
    }

    #[test]
    fn where_the_code_changes_is_checked() {
        let conn = db();
        let provisioner = FakeProvisioner::default();
        let folder = start(
            &conn,
            &provisioner,
            "w1",
            None,
            config("in-place", "folder"),
            &mut vec![],
        )
        .unwrap();
        assert_eq!(
            (
                folder.directory.as_str(),
                folder.child_workstream_id.clone()
            ),
            ("/repo", None)
        );
        let wt = start(
            &conn,
            &provisioner,
            "w2",
            None,
            config("in-wt", "worktree"),
            &mut vec![],
        )
        .unwrap();
        assert_eq!(wt.directory, "/repo-wt");
        assert_eq!(
            start(
                &conn,
                &provisioner,
                "w1",
                None,
                config("x", "worktree"),
                &mut vec![]
            )
            .unwrap_err(),
            "This workstream isn't a worktree."
        );
        assert!(start(
            &conn,
            &provisioner,
            "w3",
            None,
            config("x", "new_worktree"),
            &mut vec![]
        )
        .unwrap_err()
        .contains("no repository"));
        assert!(start(
            &conn,
            &provisioner,
            "w1",
            None,
            config("taken", "new_worktree"),
            &mut vec![]
        )
        .unwrap_err()
        .contains("already a folder"));
        assert!(start(
            &conn,
            &provisioner,
            "w1",
            None,
            config("Bad Name", "folder"),
            &mut vec![]
        )
        .unwrap_err()
        .contains("lowercase"));
        let info = workspace_info(&conn, "w2").unwrap();
        assert!(info.is_worktree && info.has_repo);
        assert!(!workspace_info(&conn, "w1").unwrap().is_worktree);
        assert!(!workspace_info(&conn, "w3").unwrap().has_repo);
    }

    /// Plays a run's turns without processes: every turn answers "Done.".
    fn settle(conn: &Connection, id: &str) {
        for _ in 0..50 {
            let mut run = get(conn, id).unwrap().unwrap();
            let mut effects = engine::advance(&mut run.engine, &run.config);
            // As the runner does when acceptance.md is there.
            while engine::pending_acceptance_check(&run.engine) {
                effects.extend(engine::resolve_acceptance_check(
                    &mut run.engine,
                    &run.config,
                    true,
                ));
                effects.extend(engine::advance(&mut run.engine, &run.config));
            }
            let spawn = engine::begin_step(&mut run.engine, &run.config);
            apply_effects(conn, &run, &effects, &mut vec![]).unwrap();
            save(conn, &mut run).unwrap();
            if spawn.is_none() {
                return;
            }
            let mut run = get(conn, id).unwrap().unwrap();
            effects = engine::complete_step(
                &mut run.engine,
                &run.config,
                Outcome::Ok {
                    answer: Some("Done.".into()),
                },
            );
            apply_effects(conn, &run, &effects, &mut vec![]).unwrap();
            save(conn, &mut run).unwrap();
        }
    }

    /// The id of the gate the run waits at.
    fn gate_of(conn: &Connection, id: &str) -> String {
        get(conn, id).unwrap().unwrap().engine.gate.unwrap().id
    }

    fn phone_count(conn: &Connection, id: &str) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM companion_messages WHERE tile_id = ?1",
            [phone_thread(id)],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn inbox_count(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM agent_messages WHERE level = 'needs-you'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn gates_notify_the_inbox_always_and_the_phone_per_setting() {
        for (phone, expected) in [("none", 0), ("finish", 2), ("every", 3)] {
            let conn = db();
            let mut c = config("notify", "folder");
            c.phone = phone.into();
            c.gates = Gates {
                grill: true,
                acceptance: false,
                plan: false,
                ship: false,
            };
            let run = start(
                &conn,
                &FakeProvisioner::default(),
                "w1",
                Some("t1"),
                c,
                &mut vec![],
            )
            .unwrap();
            settle(&conn, &run.id);
            assert_eq!(
                get(&conn, &run.id)
                    .unwrap()
                    .unwrap()
                    .engine
                    .gate
                    .unwrap()
                    .kind,
                "grill"
            );
            let g = gate_of(&conn, &run.id);
            act(&conn, &run.id, Action::Approve, Some(&g), &mut vec![]).unwrap();
            // A failure, then a retry to the end.
            let mut stored = get(&conn, &run.id).unwrap().unwrap();
            engine::advance(&mut stored.engine, &stored.config);
            engine::begin_step(&mut stored.engine, &stored.config).unwrap();
            let effects = engine::complete_step(
                &mut stored.engine,
                &stored.config,
                Outcome::Failed {
                    error: "boom".into(),
                    no_retry: true,
                    session_started: true,
                },
            );
            apply_effects(&conn, &stored, &effects, &mut vec![]).unwrap();
            save(&conn, &mut stored).unwrap();
            let g = gate_of(&conn, &run.id);
            act(&conn, &run.id, Action::Retry, Some(&g), &mut vec![]).unwrap();
            settle(&conn, &run.id);
            assert_eq!(get(&conn, &run.id).unwrap().unwrap().status, "done");
            assert_eq!(phone_count(&conn, &run.id), expected, "phone {phone}");
            assert_eq!(inbox_count(&conn), 2, "inbox {phone}");
        }
        // The thread is named after the run.
        let conn = db();
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            config("named", "folder"),
            &mut vec![],
        )
        .unwrap();
        settle(&conn, &run.id);
        let title: String = conn
            .query_row(
                "SELECT prompt FROM companion_sessions WHERE tile_id = ?1",
                [phone_thread(&run.id)],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(title, "Feature run: named");
    }

    #[test]
    fn actions_and_phone_replies_move_the_run_and_the_log_tells_the_story() {
        let conn = db();
        let mut c = config("acts", "folder");
        c.gates.grill = true;
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            c,
            &mut vec![],
        )
        .unwrap();
        settle(&conn, &run.id);
        let g = gate_of(&conn, &run.id);
        // A reply that doesn't say which gate it answers is refused (f6).
        assert!(phone_reply(&conn, &run.id, "Approve", None, &mut vec![])
            .unwrap_err()
            .contains("which gate"));
        assert!(act(&conn, &run.id, Action::Approve, None, &mut vec![])
            .unwrap_err()
            .contains("which gate"));
        assert!(phone_reply(&conn, &run.id, "sure", Some(&g), &mut vec![])
            .unwrap_err()
            .contains("approve"));
        let moved = phone_reply(&conn, &run.id, "Approve", Some(&g), &mut vec![]).unwrap();
        assert!(moved.engine.gate.is_none());
        settle(&conn, &run.id);
        // Acceptance gate next: request changes, then a config edit, then stop.
        let gated = get(&conn, &run.id).unwrap().unwrap();
        assert_eq!(gated.engine.gate.as_ref().unwrap().kind, "acceptance");
        act(
            &conn,
            &run.id,
            Action::RequestChanges("More tests".into()),
            Some(&gated.engine.gate.as_ref().unwrap().id),
            &mut vec![],
        )
        .unwrap();
        let mut edited = gated.config.clone();
        edited.gates.ship = false;
        edited.events.push(EventPrompt {
            id: "note".into(),
            when: "after:review".into(),
            text: "Note it.".into(),
        });
        edited.name = "renamed".into();
        let updated = act(
            &conn,
            &run.id,
            Action::UpdateConfig(Box::new(edited)),
            None,
            &mut vec![],
        )
        .unwrap();
        assert_eq!(updated.config.name, "acts");
        assert!(!updated.config.gates.ship);
        let mut cyclic = updated.config.clone();
        cyclic.events = vec![
            EventPrompt {
                id: "a".into(),
                when: "event:b".into(),
                text: "x".into(),
            },
            EventPrompt {
                id: "b".into(),
                when: "event:a".into(),
                text: "y".into(),
            },
        ];
        assert!(act(
            &conn,
            &run.id,
            Action::UpdateConfig(Box::new(cyclic)),
            None,
            &mut vec![]
        )
        .unwrap_err()
        .contains("a → b → a"));
        // Stop is run-level: no gate needed, whatever the run is doing.
        let stopped = act(&conn, &run.id, Action::Stop, None, &mut vec![]).unwrap();
        assert_eq!(stopped.status, "stopped");
        assert!(act(&conn, &run.id, Action::Approve, Some("g1"), &mut vec![]).is_err());
        let log = read_log(&conn, &run.id).unwrap();
        let kinds: Vec<&str> = log.iter().map(|e| e.kind.as_str()).collect();
        assert!(kinds.contains(&"config") && kinds.contains(&"gate") && kinds.contains(&"error"));
        assert!(log
            .iter()
            .any(|e| e.text == "Gate “Before ship” turned off."));
        assert!(log.iter().any(|e| e.text.contains("You approved")));
        assert_eq!(detail(&conn, &run.id).unwrap().log.len(), log.len());
    }

    #[test]
    fn a_question_is_answered_from_the_phone_and_kill_without_a_runner_is_recorded() {
        let conn = db();
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            {
                let mut c = config("ask", "folder");
                c.gates.grill = false;
                c
            },
            &mut vec![],
        )
        .unwrap();
        let mut stored = get(&conn, &run.id).unwrap().unwrap();
        engine::advance(&mut stored.engine, &stored.config);
        engine::begin_step(&mut stored.engine, &stored.config).unwrap();
        save(&conn, &mut stored).unwrap();
        // A kill names its turn; one for another turn is refused (f4).
        assert_eq!(
            kill_stage(&conn, &run.id, stored.engine.execution + 1, &mut vec![]).unwrap_err(),
            engine::STALE_EXECUTION
        );
        let killed = kill_stage(&conn, &run.id, stored.engine.execution, &mut vec![]).unwrap();
        assert_eq!(
            killed.engine.gate.as_ref().unwrap().title,
            "You killed the Grill stage"
        );
        assert_eq!(killed.engine.stages[&Stage::Grill], StageState::Failed);
        assert!(kill_stage(&conn, &run.id, 1, &mut vec![])
            .unwrap_err()
            .contains("No stage"));
        let g = gate_of(&conn, &run.id);
        act(&conn, &run.id, Action::Retry, Some(&g), &mut vec![]).unwrap();
        let mut stored = get(&conn, &run.id).unwrap().unwrap();
        engine::advance(&mut stored.engine, &stored.config);
        engine::begin_step(&mut stored.engine, &stored.config).unwrap();
        let effects = engine::complete_step(
            &mut stored.engine,
            &stored.config,
            Outcome::NeedsInput {
                answer: "NEEDS INPUT: Which?".into(),
                question: "Which?".into(),
            },
        );
        apply_effects(&conn, &stored, &effects, &mut vec![]).unwrap();
        save(&conn, &mut stored).unwrap();
        let g = gate_of(&conn, &run.id);
        let answered = phone_reply(&conn, &run.id, "Reuse it", Some(&g), &mut vec![]).unwrap();
        assert!(answered.engine.gate.is_none());
        let mut stored = answered.clone();
        engine::advance(&mut stored.engine, &stored.config);
        let spawn = engine::begin_step(&mut stored.engine, &stored.config).unwrap();
        assert!(spawn.prompt.contains("Reuse it"));
    }

    #[test]
    fn a_run_left_mid_turn_at_startup_stops_at_a_failure_gate() {
        let conn = db();
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            config("stale", "folder"),
            &mut vec![],
        )
        .unwrap();
        let mut stored = get(&conn, &run.id).unwrap().unwrap();
        engine::advance(&mut stored.engine, &stored.config);
        engine::begin_step(&mut stored.engine, &stored.config).unwrap();
        save(&conn, &mut stored).unwrap();
        assert_eq!(interrupt_stale(&conn).unwrap(), [run.id.as_str()]);
        let after = get(&conn, &run.id).unwrap().unwrap();
        assert_eq!(after.status, "failed");
        assert!(after.engine.gate.unwrap().text.contains("app closed"));
        assert!(interrupt_stale(&conn).unwrap().is_empty());
    }

    #[test]
    fn a_turn_passes_the_stage_model_unless_the_command_sets_one() {
        let spawn = engine::Spawn {
            kind: "turn",
            stage: Stage::Review,
            event_id: None,
            prompt: "P".into(),
            model: Some("gpt-y".into()),
            first: false,
        };
        let (_, args) = turn_argv(Some("copilot --yolo"), &spawn, "S").unwrap();
        assert!(args.contains(&"--resume=S".to_string()));
        assert_eq!(&args[args.len() - 2..], ["--model", "gpt-y"]);
        let (_, args) = turn_argv(Some("copilot --model x"), &spawn, "S").unwrap();
        assert_eq!(args.iter().filter(|a| *a == "--model").count(), 1);
    }

    #[test]
    fn todo_statuses_are_recorded_as_they_change() {
        let conn = db();
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            config("history", "folder"),
            &mut vec![],
        )
        .unwrap();
        let todos = |list: &[(&str, &str)]| -> Vec<(String, String)> {
            list.iter()
                .map(|(id, status)| (id.to_string(), status.to_string()))
                .collect()
        };
        assert!(record_todo_statuses(
            &conn,
            &run.id,
            &todos(&[("a", "pending"), ("b", "pending")])
        )
        .unwrap());
        assert!(!record_todo_statuses(
            &conn,
            &run.id,
            &todos(&[("a", "pending"), ("b", "pending")])
        )
        .unwrap());
        assert!(record_todo_statuses(
            &conn,
            &run.id,
            &todos(&[("a", "in_progress"), ("b", "pending")])
        )
        .unwrap());
        let history = detail(&conn, &run.id).unwrap().todo_history;
        assert_eq!(
            history
                .iter()
                .map(|t| (t.todo_id.as_str(), t.status.as_str()))
                .collect::<Vec<_>>(),
            vec![("a", "pending"), ("b", "pending"), ("a", "in_progress")]
        );
        assert!(history.iter().all(|t| t.at > 0));
    }

    #[test]
    fn f10_f11_a_new_worktree_starts_fresh_from_its_resolved_base_and_records_the_commit() {
        let conn = db();
        let provisioner = FakeProvisioner::default();
        let run = start(
            &conn,
            &provisioner,
            "w1",
            None,
            config("fresh", "new_worktree"),
            &mut vec![],
        )
        .unwrap();
        // Created at the base's commit, resolved before anything is made.
        assert_eq!(
            provisioner.bases.lock().unwrap().as_slice(),
            [Some("sha:/repo:origin/master".to_string())]
        );
        assert_eq!(run.base_commit.as_deref(), Some("sha:/repo:origin/master"));
        assert_eq!(
            get(&conn, &run.id).unwrap().unwrap().base_commit,
            run.base_commit
        );
        let refused = start(
            &conn,
            &provisioner,
            "w1",
            None,
            config("existing", "new_worktree"),
            &mut vec![],
        )
        .unwrap_err();
        assert_eq!(
            refused,
            "A branch feature/existing already exists; choose another name for the run."
        );
        assert_eq!(provisioner.made.lock().unwrap().len(), 1);
        // Made meanwhile: a failed start, nothing recorded (f3, round 2).
        let raced = start(
            &conn,
            &provisioner,
            "w1",
            None,
            config("raced", "new_worktree"),
            &mut vec![],
        )
        .unwrap_err();
        assert!(raced.contains("already exists"));
        assert!(list(&conn, None).unwrap().iter().all(|r| r.name != "raced"));
        // In place: the folder's commit at the start, not its moving branch.
        let here = start(
            &conn,
            &provisioner,
            "w1",
            None,
            config("here", "folder"),
            &mut vec![],
        )
        .unwrap();
        assert_eq!(here.base_commit.as_deref(), Some("sha:/repo:HEAD"));
    }

    #[test]
    fn f14_a_child_runs_gate_item_opens_its_own_workstream_even_when_muted_and_f15_bounds_it() {
        let conn = db();
        crate::inbox_mute::mute(&conn, None).unwrap();
        assert!(crate::inbox_mute::is_muted(&conn).unwrap());
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            Some("t-origin"),
            config("child", "new_worktree"),
            &mut vec![],
        )
        .unwrap();
        let mut stored = get(&conn, &run.id).unwrap().unwrap();
        engine::advance(&mut stored.engine, &stored.config);
        engine::begin_step(&mut stored.engine, &stored.config).unwrap();
        let long = "x".repeat(30_000);
        let effects = engine::complete_step(
            &mut stored.engine,
            &stored.config,
            Outcome::NeedsInput {
                answer: format!("NEEDS INPUT: {long}"),
                question: long,
            },
        );
        commit(&conn, &mut stored, &effects, &mut vec![]).unwrap();
        let (ws, tile, body): (String, String, String) = conn
            .query_row(
                "SELECT workstream_id, tile_id, body FROM agent_messages WHERE level = 'needs-you'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(Some(ws), run.child_workstream_id);
        assert_eq!(Some(tile), run.plan_tile_id);
        assert!(body.chars().count() < 4_500, "{}", body.len());
        assert!(body.contains('…'));
        assert!(body.ends_with(&format!("({})", phone_thread(&run.id))));
        let phone: String = conn
            .query_row(
                "SELECT text FROM companion_messages WHERE tile_id = ?1",
                [phone_thread(&run.id)],
                |r| r.get(0),
            )
            .unwrap();
        assert!(phone.chars().count() <= NOTIFY_MAX);
        assert!(phone.contains(&format!("[{}]", stored.engine.gate.as_ref().unwrap().id)));
    }

    #[test]
    fn f8_a_phone_reply_for_an_earlier_gate_is_refused() {
        let conn = db();
        let mut c = config("stale", "folder");
        c.gates.grill = true;
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            c,
            &mut vec![],
        )
        .unwrap();
        settle(&conn, &run.id);
        let grill = get(&conn, &run.id)
            .unwrap()
            .unwrap()
            .engine
            .gate
            .unwrap()
            .id;
        phone_reply(&conn, &run.id, "approve", Some(&grill), &mut vec![]).unwrap();
        settle(&conn, &run.id);
        let refused =
            phone_reply(&conn, &run.id, "approve", Some(&grill), &mut vec![]).unwrap_err();
        assert_eq!(refused, engine::STALE_GATE);
        assert_eq!(
            phone_reply(&conn, &run.id, "stop", Some(&grill), &mut vec![]).unwrap_err(),
            engine::STALE_GATE
        );
        let current = get(&conn, &run.id)
            .unwrap()
            .unwrap()
            .engine
            .gate
            .unwrap()
            .id;
        assert_eq!(
            phone_reply(&conn, &run.id, "stop", Some(&current), &mut vec![])
                .unwrap()
                .status,
            "stopped"
        );
    }

    #[test]
    fn f13_each_run_gets_its_own_identity_scoped_to_its_workstream() {
        let conn = db();
        let provisioner = FakeProvisioner::default();
        let a = start(
            &conn,
            &provisioner,
            "w1",
            Some("t-origin"),
            config("a", "folder"),
            &mut vec![],
        )
        .unwrap();
        let b = start(
            &conn,
            &provisioner,
            "w1",
            Some("t-origin"),
            config("b", "new_worktree"),
            &mut vec![],
        )
        .unwrap();
        let identities = crate::agent_registry::IdentityRegistry::new();
        let token = |env: &[(String, String)]| {
            env.iter()
                .find(|(k, _)| k == crate::agent_registry::TOKEN_ENV_VAR)
                .unwrap()
                .1
                .clone()
        };
        let ta = token(&run_env(&a, &identities, None));
        let tb = token(&run_env(&b, &identities, None));
        let ws = |t: &str| {
            identities
                .resolve(Some(t))
                .unwrap()
                .workstream_id()
                .map(str::to_string)
        };
        assert_eq!(ws(&ta).as_deref(), Some("w1"));
        assert_eq!(ws(&tb), b.child_workstream_id);
        identities.forget_tile(&phone_thread(&a.id));
        assert!(identities.resolve(Some(&ta)).is_err());
        assert!(identities.resolve(Some(&tb)).is_ok());
    }

    fn bare_runtime(conn: Connection) -> (Arc<Mutex<Connection>>, Arc<Runtime>) {
        let db = Arc::new(Mutex::new(conn));
        let runtime = Runtime::new(
            Arc::clone(&db),
            Arc::new(periodic_runner::SystemLauncher),
            Arc::new(periodic_runner::SystemClock),
            RuntimeHooks {
                events_root: PathBuf::from("."),
                session_root: PathBuf::from("."),
                notify: Arc::new(|_| {}),
                env: Arc::new(|_, _| vec![]),
                release: Arc::new(|_| {}),
                todos: Arc::new(|_| vec![]),
            },
        );
        (db, runtime)
    }

    fn running_run(conn: &Connection) -> String {
        let mut c = config("turns", "folder");
        c.gates.grill = false;
        let run = start(
            conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            c,
            &mut vec![],
        )
        .unwrap();
        let mut stored = get(conn, &run.id).unwrap().unwrap();
        engine::advance(&mut stored.engine, &stored.config);
        engine::begin_step(&mut stored.engine, &stored.config).unwrap();
        save(conn, &mut stored).unwrap();
        run.id
    }

    #[test]
    fn f3_a_kill_only_reaches_the_turn_it_was_meant_for() {
        let conn = db();
        let id = running_run(&conn);
        let (db, runtime) = bare_runtime(conn);
        // No turn executing: a late kill does nothing and is remembered nowhere.
        runtime
            .active
            .lock()
            .unwrap()
            .insert(id.clone(), Active::default());
        assert!(!runtime.kill_process(&id, None));
        assert_eq!(runtime.active.lock().unwrap()[&id].killed, None);
        // A kill for turn 1 doesn't make turn 2 killed.
        {
            let mut active = runtime.active.lock().unwrap();
            let entry = active.get_mut(&id).unwrap();
            entry.executing = Some(1);
        }
        assert!(runtime.kill_process(&id, Some(1)));
        runtime
            .active
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .executing = Some(2);
        runtime.finish_turn(
            &id,
            2,
            Outcome::Ok {
                answer: Some("Done.".into()),
            },
            false,
        );
        let run = get(&db.lock().unwrap(), &id).unwrap().unwrap();
        assert!(run.engine.running.is_none());
        assert_ne!(run.engine.stages[&Stage::Grill], StageState::Failed);
        assert!(run.engine.gate.is_none(), "turn 2 finished, not killed");
    }

    #[test]
    fn f4_while_the_app_quits_no_turn_starts_and_no_end_is_recorded() {
        let conn = db();
        let id = running_run(&conn);
        let (db, runtime) = bare_runtime(conn);
        runtime.kill_all(std::time::Duration::from_millis(0));
        runtime.finish_turn(
            &id,
            1,
            Outcome::Failed {
                error: "killed".into(),
                no_retry: false,
                session_started: false,
            },
            false,
        );
        let run = get(&db.lock().unwrap(), &id).unwrap().unwrap();
        assert!(run.engine.running.is_some(), "the next start reconciles it");
        assert!(runtime.next_turn(&id).is_none());
        runtime.kick(&id);
        assert!(!runtime.is_driving(&id));
        // The next start: a recoverable failure gate, no automatic retry.
        interrupt_stale(&db.lock().unwrap()).unwrap();
        let run = get(&db.lock().unwrap(), &id).unwrap().unwrap();
        assert_eq!(run.engine.gate.unwrap().kind, "failure");
    }

    #[test]
    fn f15_a_state_that_cant_be_stored_spawns_nothing() {
        let conn = db();
        let mut c = config("nostore", "folder");
        c.gates.grill = false;
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            c,
            &mut vec![],
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER no_saves BEFORE UPDATE ON feature_runs BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        )
        .unwrap();
        let (db, runtime) = bare_runtime(conn);
        assert!(runtime.next_turn(&run.id).is_none());
        assert!(runtime
            .active
            .lock()
            .unwrap()
            .get(&run.id)
            .is_none_or(|e| e.executing.is_none()));
        let log = read_log(&db.lock().unwrap(), &run.id).unwrap();
        assert_eq!(
            log.len(),
            1,
            "the turn's log line was rolled back with the state"
        );
    }

    /// Counts launches; never starts anything.
    struct Counting(std::sync::atomic::AtomicUsize);

    impl Launcher for Counting {
        fn launch(&self, _: &LaunchSpec) -> std::io::Result<Child> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err(std::io::Error::other("counted"))
        }
    }

    fn counting_runtime(conn: Connection) -> (Arc<Counting>, Arc<Runtime>) {
        let launcher = Arc::new(Counting(Default::default()));
        let runtime = Runtime::new(
            Arc::new(Mutex::new(conn)),
            launcher.clone(),
            Arc::new(periodic_runner::SystemClock),
            RuntimeHooks {
                events_root: PathBuf::from("."),
                session_root: PathBuf::from("."),
                notify: Arc::new(|_| {}),
                env: Arc::new(|_, _| vec![]),
                release: Arc::new(|_| {}),
                todos: Arc::new(|_| vec![]),
            },
        );
        (launcher, runtime)
    }

    #[test]
    fn r2_f1_an_end_that_cant_be_stored_stops_the_runner_short_of_done() {
        let conn = db();
        let id = running_run(&conn);
        // The run's last step would finish it if anything advanced.
        let mut stored = get(&conn, &id).unwrap().unwrap();
        stored.engine.queue = vec![engine::Step::Finish];
        save(&conn, &mut stored).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER no_saves BEFORE UPDATE ON feature_runs BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        )
        .unwrap();
        let (db, runtime) = bare_runtime(conn);
        runtime.active.lock().unwrap().insert(
            id.clone(),
            Active {
                executing: Some(stored.engine.execution),
                ..Active::default()
            },
        );
        assert!(!runtime.finish_turn(
            &id,
            stored.engine.execution,
            Outcome::Ok {
                answer: Some("Done.".into())
            },
            false,
        ));
        db.lock()
            .unwrap()
            .execute_batch("DROP TRIGGER no_saves;")
            .unwrap();
        // The unresolved turn holds the run: nothing advances to done.
        assert!(runtime.next_turn(&id).is_none());
        let run = get(&db.lock().unwrap(), &id).unwrap().unwrap();
        assert_eq!(run.status, "running");
        assert!(run.engine.running.is_some());
    }

    #[test]
    fn r2_f4_a_kill_for_another_execution_reaches_nothing() {
        let conn = db();
        let id = running_run(&conn);
        let (_, runtime) = bare_runtime(conn);
        runtime.active.lock().unwrap().insert(
            id.clone(),
            Active {
                executing: Some(2),
                ..Active::default()
            },
        );
        assert!(!runtime.kill_process(&id, Some(1)));
        assert_eq!(runtime.active.lock().unwrap()[&id].killed, None);
        assert!(runtime.kill_process(&id, Some(2)));
        assert_eq!(runtime.active.lock().unwrap()[&id].killed, Some(2));
    }

    #[test]
    fn r2_f5_no_turn_launches_once_the_app_quits_or_it_was_killed() {
        let conn = db();
        let id = running_run(&conn);
        let (launcher, runtime) = counting_runtime(conn);
        let spec = LaunchSpec {
            program: "true".into(),
            args: vec![],
            cwd: ".".into(),
            env: vec![],
        };
        runtime.active.lock().unwrap().insert(
            id.clone(),
            Active {
                executing: Some(1),
                ..Active::default()
            },
        );
        // Killed before it launched.
        assert!(runtime.kill_process(&id, Some(1)));
        assert!(runtime.launch_turn(&id, 1, &spec).is_err());
        // Quitting, between the hand-out and the launch.
        runtime.active.lock().unwrap().get_mut(&id).unwrap().killed = None;
        runtime.kill_all(std::time::Duration::from_millis(0));
        let err = runtime.launch_turn(&id, 1, &spec).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::Interrupted);
        assert_eq!(launcher.0.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[test]
    fn r3_f3_the_session_evidence_is_merged_into_the_turn_end() {
        // Even when storing it on arrival failed, the turn's end records it.
        let conn = db();
        let id = running_run(&conn);
        let (db, runtime) = bare_runtime(conn);
        let execution = get(&db.lock().unwrap(), &id)
            .unwrap()
            .unwrap()
            .engine
            .execution;
        runtime.active.lock().unwrap().insert(
            id.clone(),
            Active {
                executing: Some(execution),
                ..Active::default()
            },
        );
        assert!(runtime.finish_turn(
            &id,
            execution,
            Outcome::Ok {
                answer: Some("Done.".into())
            },
            true,
        ));
        assert!(
            get(&db.lock().unwrap(), &id)
                .unwrap()
                .unwrap()
                .engine
                .session_started
        );
    }

    #[test]
    fn r3_f8_the_runner_checks_acceptance_before_implement() {
        let conn = db();
        let mut c = config("checked", "folder");
        c.gates.grill = false;
        let run = start(
            &conn,
            &FakeProvisioner::default(),
            "w1",
            None,
            c,
            &mut vec![],
        )
        .unwrap();
        // Planning done; the after-Plan prompts ran; the check is next.
        let mut stored = get(&conn, &run.id).unwrap().unwrap();
        stored.engine.queue = vec![
            engine::Step::AcceptanceCheck,
            engine::Step::StageDone { stage: Stage::Plan },
        ];
        stored
            .engine
            .stages
            .insert(Stage::Plan, StageState::Running);
        save(&conn, &mut stored).unwrap();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target/tmp")
            .join(format!("ws-check-{}", uuid::Uuid::new_v4()));
        let (db, runtime) = rooted_runtime(conn, root.clone());
        assert!(runtime.next_turn(&run.id).is_none(), "nothing spawns");
        let failed = get(&db.lock().unwrap(), &run.id).unwrap().unwrap();
        let gate = failed.engine.gate.clone().unwrap();
        assert_eq!((gate.kind.as_str(), gate.stage), ("failure", Stage::Plan));
        // Restored, then retried: the check passes and Implement starts.
        let feature = root
            .join(&run.session_id)
            .join("files/features")
            .join(&run.name);
        std::fs::create_dir_all(&feature).unwrap();
        std::fs::write(feature.join("acceptance.md"), "# Acceptance\n").unwrap();
        act(
            &db.lock().unwrap(),
            &run.id,
            Action::Retry,
            Some(&gate.id),
            &mut vec![],
        )
        .unwrap();
        let turn = runtime.next_turn(&run.id).expect("Implement starts");
        assert_eq!(turn.spawn.stage, Stage::Implement);
        std::fs::remove_dir_all(&root).ok();
    }

    fn rooted_runtime(conn: Connection, root: PathBuf) -> (Arc<Mutex<Connection>>, Arc<Runtime>) {
        let db = Arc::new(Mutex::new(conn));
        let runtime = Runtime::new(
            Arc::clone(&db),
            Arc::new(Counting(Default::default())),
            Arc::new(periodic_runner::SystemClock),
            RuntimeHooks {
                events_root: root.clone(),
                session_root: root,
                notify: Arc::new(|_| {}),
                env: Arc::new(|_, _| vec![]),
                release: Arc::new(|_| {}),
                todos: Arc::new(|_| vec![]),
            },
        );
        (db, runtime)
    }

    #[cfg(unix)]
    mod process {
        use super::*;
        use std::process::Child;
        use std::time::Duration;

        /// Answers every turn with one final message; a turn whose prompt
        /// says "Stage: Implement" hangs until it is killed.
        struct Fake {
            seen: Mutex<Vec<LaunchSpec>>,
        }

        impl Launcher for Fake {
            fn launch(&self, spec: &LaunchSpec) -> std::io::Result<Child> {
                self.seen.lock().unwrap().push(spec.clone());
                let prompt =
                    spec.args[spec.args.iter().position(|a| a == "-p").unwrap() + 1].clone();
                let script = if prompt.contains("Stage: Implement") && !prompt.contains("Continue")
                {
                    r#"echo '{"type":"session.start","data":{"sessionId":"S"}}'; sleep 600"#
                        .to_string()
                } else {
                    r#"echo '{"type":"session.start","data":{"sessionId":"S"}}'; echo '{"type":"tool.execution_start","data":{"toolCallId":"c1","toolName":"bash"}}'; echo '{"type":"assistant.message","data":{"content":"Done.","phase":"final_answer"}}'"#.to_string()
                };
                let mut real = spec.clone();
                real.program = "sh".into();
                real.args = vec!["-c".into(), script];
                periodic_runner::SystemLauncher.launch(&real)
            }
        }

        fn wait_for(
            db: &Arc<Mutex<Connection>>,
            id: &str,
            what: impl Fn(&FeatureRun) -> bool,
        ) -> FeatureRun {
            for _ in 0..400 {
                if let Some(run) = get(&db.lock().unwrap(), id).unwrap() {
                    if what(&run) {
                        return run;
                    }
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            let last = get(&db.lock().unwrap(), id).unwrap().unwrap();
            panic!(
                "the run never got there: {} {:?} {:?} {:?}",
                last.status, last.engine.running, last.engine.gate, last.engine.stages
            )
        }

        /// Marks todo `a` done as the Implement turn starts, then reports a
        /// finished `sql` tool call and holds the turn open.
        struct TodoFake {
            todos: Arc<Mutex<Vec<(String, String)>>>,
        }

        impl Launcher for TodoFake {
            fn launch(&self, spec: &LaunchSpec) -> std::io::Result<Child> {
                let prompt =
                    spec.args[spec.args.iter().position(|a| a == "-p").unwrap() + 1].clone();
                let script = if prompt.contains("Stage: Implement") {
                    *self.todos.lock().unwrap() = vec![("a".into(), "done".into())];
                    r#"echo '{"type":"tool.execution_start","data":{"toolCallId":"c1","toolName":"sql"}}'; echo '{"type":"tool.execution_complete","data":{"toolCallId":"c1","success":true}}'; sleep 600"#
                } else {
                    r#"echo '{"type":"assistant.message","data":{"content":"Done.","phase":"final_answer"}}'"#
                };
                let mut real = spec.clone();
                real.program = "sh".into();
                real.args = vec!["-c".into(), script.into()];
                periodic_runner::SystemLauncher.launch(&real)
            }
        }

        #[test]
        fn a_tool_call_that_changes_a_todo_is_recorded_and_announced_mid_turn() {
            let conn = db();
            let mut c = config("todos", "folder");
            c.gates = Gates {
                grill: false,
                acceptance: false,
                plan: false,
                ship: false,
            };
            let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target/tmp")
                .join(format!("ws-feature-run-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let run = start(
                &conn,
                &FakeProvisioner::default(),
                "w1",
                None,
                c,
                &mut vec![],
            )
            .unwrap();
            conn.execute(
                "UPDATE feature_runs SET directory = ?2 WHERE id = ?1",
                params![run.id, dir.to_string_lossy()],
            )
            .unwrap();
            // What the planning turn leaves for the acceptance check.
            let feature = dir
                .join(&run.session_id)
                .join("files/features")
                .join(&run.name);
            std::fs::create_dir_all(&feature).unwrap();
            std::fs::write(feature.join("acceptance.md"), "# Acceptance\n").unwrap();
            let db = Arc::new(Mutex::new(conn));
            let todos = Arc::new(Mutex::new(vec![("a".to_string(), "pending".to_string())]));
            let read = Arc::clone(&todos);
            let runtime = Runtime::new(
                Arc::clone(&db),
                Arc::new(TodoFake {
                    todos: Arc::clone(&todos),
                }),
                Arc::new(periodic_runner::SystemClock),
                RuntimeHooks {
                    events_root: dir.clone(),
                    session_root: dir.clone(),
                    notify: Arc::new(|_| {}),
                    env: Arc::new(|_, _| vec![]),
                    release: Arc::new(|_| {}),
                    todos: Arc::new(move |_| read.lock().unwrap().clone()),
                },
            );
            runtime.kick(&run.id);
            let mut history = vec![];
            for _ in 0..400 {
                history = read_todo_history(&db.lock().unwrap(), &run.id).unwrap();
                if history.len() == 2 {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            assert_eq!(
                history
                    .iter()
                    .map(|t| (t.todo_id.as_str(), t.status.as_str()))
                    .collect::<Vec<_>>(),
                vec![("a", "pending"), ("a", "done")]
            );
            // Still in the Implement turn: the change was seen mid-turn.
            let current = get(&db.lock().unwrap(), &run.id).unwrap().unwrap();
            assert!(current.engine.running.is_some());
            while !runtime.kill_process(&run.id, None) {
                std::thread::sleep(Duration::from_millis(10));
            }
            wait_for(&db, &run.id, |r| r.status == "failed");
            std::fs::remove_dir_all(&dir).ok();
        }

        #[test]
        fn r2_f7_the_session_start_is_stored_as_it_arrives() {
            let conn = db();
            let mut c = config("arrives", "folder");
            c.gates = Gates {
                grill: false,
                acceptance: false,
                plan: false,
                ship: false,
            };
            let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target/tmp")
                .join(format!("ws-feature-run-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let run = start(
                &conn,
                &FakeProvisioner::default(),
                "w1",
                None,
                c,
                &mut vec![],
            )
            .unwrap();
            conn.execute(
                "UPDATE feature_runs SET directory = ?2 WHERE id = ?1",
                params![run.id, dir.to_string_lossy()],
            )
            .unwrap();
            struct Starts;
            impl Launcher for Starts {
                fn launch(&self, spec: &LaunchSpec) -> std::io::Result<Child> {
                    let mut real = spec.clone();
                    real.program = "sh".into();
                    real.args = vec![
                        "-c".into(),
                        r#"echo '{"type":"session.start","data":{"sessionId":"S"}}'; sleep 600"#
                            .into(),
                    ];
                    periodic_runner::SystemLauncher.launch(&real)
                }
            }
            let db = Arc::new(Mutex::new(conn));
            let runtime = Runtime::new(
                Arc::clone(&db),
                Arc::new(Starts),
                Arc::new(periodic_runner::SystemClock),
                RuntimeHooks {
                    events_root: dir.clone(),
                    session_root: dir.clone(),
                    notify: Arc::new(|_| {}),
                    env: Arc::new(|_, _| vec![]),
                    release: Arc::new(|_| {}),
                    todos: Arc::new(|_| vec![]),
                },
            );
            runtime.kick(&run.id);
            // Mid-turn, before any answer: the evidence is already stored.
            let seen = wait_for(&db, &run.id, |r| r.engine.session_started);
            assert!(seen.engine.running.is_some());
            while !runtime.kill_process(&run.id, None) {
                std::thread::sleep(Duration::from_millis(10));
            }
            wait_for(&db, &run.id, |r| r.status == "failed");
            std::fs::remove_dir_all(&dir).ok();
        }

        #[test]
        fn the_runner_drives_one_session_and_kill_stage_stops_the_process() {
            let conn = db();
            let mut c = config("driven", "folder");
            c.gates = Gates {
                grill: false,
                acceptance: false,
                plan: false,
                ship: false,
            };
            c.model = Some("m1".into());
            let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target/tmp")
                .join(format!("ws-feature-run-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let run = start(
                &conn,
                &FakeProvisioner::default(),
                "w1",
                None,
                c,
                &mut vec![],
            )
            .unwrap();
            conn.execute(
                "UPDATE feature_runs SET directory = ?2 WHERE id = ?1",
                params![run.id, dir.to_string_lossy()],
            )
            .unwrap();
            // What the planning turn leaves for the acceptance check.
            let feature = dir
                .join(&run.session_id)
                .join("files/features")
                .join(&run.name);
            std::fs::create_dir_all(&feature).unwrap();
            std::fs::write(feature.join("acceptance.md"), "# Acceptance\n").unwrap();
            let db = Arc::new(Mutex::new(conn));
            let fake = Arc::new(Fake {
                seen: Mutex::new(vec![]),
            });
            let notices = Arc::new(Mutex::new(vec![]));
            let sink = Arc::clone(&notices);
            let runtime = Runtime::new(
                Arc::clone(&db),
                fake.clone(),
                Arc::new(periodic_runner::SystemClock),
                RuntimeHooks {
                    events_root: dir.clone(),
                    session_root: dir.clone(),
                    notify: Arc::new(move |n| sink.lock().unwrap().push(n)),
                    env: Arc::new(|_, _| vec![]),
                    release: Arc::new(|_| {}),
                    todos: Arc::new(|_| vec![]),
                },
            );
            runtime.kick(&run.id);
            let running = wait_for(&db, &run.id, |r| {
                r.engine
                    .running
                    .as_ref()
                    .is_some_and(|s| s.stage() == Stage::Implement)
            });
            // Give the process a moment to be spawned before killing it.
            for _ in 0..200 {
                if runtime.kill_process(&run.id, None) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let failed = wait_for(&db, &run.id, |r| r.status == "failed");
            assert_eq!(
                failed.engine.gate.as_ref().unwrap().title,
                "You killed the Implement stage"
            );
            assert_eq!(failed.engine.stages[&Stage::Implement], StageState::Failed);
            assert!(running.engine.running.is_some());
            {
                let db = db.lock().unwrap();
                let g = failed.engine.gate.as_ref().unwrap().id.clone();
                act(
                    &db,
                    &run.id,
                    Action::Resume("Continue with less".into()),
                    Some(&g),
                    &mut vec![],
                )
                .unwrap();
            }
            runtime.kick(&run.id);
            let done = wait_for(&db, &run.id, |r| r.status == "done");
            assert_eq!(done.engine.stages[&Stage::Validate], StageState::Done);
            let seen = fake.seen.lock().unwrap();
            let sessions: Vec<&String> = seen
                .iter()
                .map(|s| {
                    s.args
                        .iter()
                        .find(|a| a.starts_with("--session-id=") || a.starts_with("--resume="))
                        .unwrap()
                })
                .collect();
            assert_eq!(sessions[0], &format!("--session-id={}", run.session_id));
            assert!(sessions[1..]
                .iter()
                .all(|s| **s == format!("--resume={}", run.session_id)));
            assert!(seen
                .iter()
                .all(|s| s.args.windows(2).any(|w| w[0] == "--model" && w[1] == "m1")));
            let log = read_log(&db.lock().unwrap(), &run.id).unwrap();
            assert!(log
                .iter()
                .any(|e| e.kind == "message" && e.text == "Done." && e.tools == ["bash"]));
            assert!(notices
                .lock()
                .unwrap()
                .contains(&Notice::Run(run.id.clone())));
            std::fs::remove_dir_all(&dir).ok();
        }
    }
}
