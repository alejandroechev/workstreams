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
    )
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
    directory, branch, base_branch, session_id, command, config_json, engine_json, status, created_at, updated_at";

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
    })
}

pub fn insert(conn: &Connection, run: &FeatureRun) -> Result<(), String> {
    conn.execute(
        &format!("INSERT INTO feature_runs ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)"),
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

/// The id of a run's phone thread (a companion session without a tile).
pub fn phone_thread(run_id: &str) -> String {
    format!("feature-run:{run_id}")
}

/// Posts a run's notice to its phone thread, opening it named after the run.
fn post_phone(conn: &Connection, run: &FeatureRun, text: &str) -> Result<(), String> {
    let thread = phone_thread(&run.id);
    crate::companion_messages::post_app_message(
        conn,
        &thread,
        &run.origin_workstream_id,
        "result",
        text,
        now_ms(),
    )?;
    conn.execute(
        "UPDATE companion_sessions SET prompt = ?2 WHERE tile_id = ?1",
        params![thread, format!("Feature run: {}", run.name)],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Stores the engine's effects: log lines, and for each gate, question and
/// failure an Inbox needs-you item (always) and a phone message (per the
/// run's setting); the finish only goes to the phone.
pub fn apply_effects(
    conn: &Connection,
    run: &FeatureRun,
    effects: &[Effect],
    notices: &mut Vec<Notice>,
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
            } => {
                let headline = match *event {
                    "finish" => format!("Feature run “{}” finished", run.name),
                    "failure" => format!("Feature run “{}”: {title}", run.name),
                    _ => format!("Feature run “{}” is waiting: {title}", run.name),
                };
                let body = format!("{} · {}\n\n{text}", stage.label(), run.directory);
                if *event != "finish" {
                    let tile = run
                        .plan_tile_id
                        .clone()
                        .unwrap_or_else(|| phone_thread(&run.id));
                    let headline: String = headline.chars().take(120).collect();
                    crate::inbox_messages::post_from_app(
                        conn,
                        &run.origin_workstream_id,
                        &tile,
                        "needs-you",
                        &headline,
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
                    post_phone(conn, run, &format!("{headline}\n{text}{reply}"))?;
                    notices.push(Notice::Phone);
                }
            }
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
        command,
    })
}

/// Creates a new-worktree run's worktree and branch; the git work runs
/// without the database lock when the caller can arrange it.
pub fn provision(plan: &mut StartPlan, provisioner: &dyn Provisioner) -> Result<(), String> {
    if plan.config.where_kind != "new_worktree" {
        return Ok(());
    }
    let project = plan.project_directory.clone().unwrap_or_default();
    let branch = plan.branch.clone().unwrap_or_default();
    if plan.base_branch.is_none() {
        plan.base_branch = provisioner.default_branch(&project);
    }
    let derived = provisioner.derive_worktree_path(&project, &branch)?;
    if derived.exists {
        return Err(format!(
            "There is already a folder at {}; choose another name.",
            derived.path
        ));
    }
    let path = provisioner.create_worktree(&project, &branch, None)?;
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
    let mut child = None;
    let mut plan_tile = plan.plan_tile_id.clone();
    if plan.config.where_kind == "new_worktree" {
        let ws = crate::insert_workstream(
            conn,
            crate::NewWorkstream {
                name: format!("feature: {}", plan.config.name),
                directory: Some(directory.clone()),
                description: Some(format!("Feature run: {}", plan.config.idea)),
                project_id: plan.project_id.clone(),
                workstream_type: Some("worktree".into()),
                worktree_branch: plan.branch.clone(),
                created_by_session: None,
            },
        )?;
        let tile = crate::insert_tile(
            conn,
            &ws.id,
            "plan",
            Some("Plan".into()),
            Some(serde_json::json!({ "featureRunId": plan.id }).to_string()),
        )?;
        crate::insert_tile(
            conn,
            &ws.id,
            "file_explorer",
            Some("Repo Explorer".into()),
            Some("{}".into()),
        )?;
        plan_tile = Some(tile.id);
        child = Some(ws.id);
        notices.push(Notice::Workstreams);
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
        session_id: uuid::Uuid::new_v4().to_string(),
        command: plan.command.clone(),
        config: plan.config,
        engine: engine::new_engine(),
        status: "running".into(),
        created_at: now,
        updated_at: now,
    };
    insert(conn, &run)?;
    append_log(
        conn,
        &run.id,
        Stage::Idea,
        "config",
        &format!(
            "Started “{}” in {}{}.",
            run.name,
            run.directory,
            run.branch
                .as_deref()
                .map(|b| format!(" on {b}"))
                .unwrap_or_default()
        ),
        &[],
    )?;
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

/// Applies a person's action to a run, stores it, and says what changed.
/// The caller kicks the runner (`kick`) so the run goes on.
pub fn act(
    conn: &Connection,
    id: &str,
    action: Action,
    notices: &mut Vec<Notice>,
) -> Result<FeatureRun, String> {
    let mut run = require(conn, id)?;
    let effects = match action {
        Action::Approve => engine::approve_gate(&mut run.engine, &run.config)?,
        Action::RequestChanges(text) => {
            engine::request_changes(&mut run.engine, &run.config, &text)?
        }
        Action::Answer(text) => engine::answer_question(&mut run.engine, &run.config, &text)?,
        Action::Retry => engine::retry_stage(&mut run.engine, &run.config)?,
        Action::Resume(text) => {
            engine::resume_with_instructions(&mut run.engine, &run.config, &text)?
        }
        Action::Stop => {
            let effects = engine::stop_run(&mut run.engine)?;
            if let Some(runtime) = runtime() {
                runtime.kill_process(id);
            }
            effects
        }
        Action::UpdateConfig(config) => {
            let problems = engine::validate_events(&config.events);
            if !problems.is_empty() {
                return Err(problems.join(" "));
            }
            let mut next = *config;
            // What a run is, and where, is fixed once it started.
            next.idea = run.config.idea.clone();
            next.name = run.config.name.clone();
            next.where_kind = run.config.where_kind.clone();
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
    apply_effects(conn, &run, &effects, notices)?;
    save(conn, &mut run)?;
    notices.push(Notice::Run(id.to_string()));
    Ok(run)
}

/// A phone reply to a run's notification: "approve" or "stop" at a gate,
/// otherwise the answer to the agent's question.
pub fn phone_reply(
    conn: &Connection,
    id: &str,
    text: &str,
    notices: &mut Vec<Notice>,
) -> Result<FeatureRun, String> {
    let run = require(conn, id)?;
    let word = text.trim().trim_end_matches(['.', '!']).to_lowercase();
    if word == "stop" {
        return act(conn, id, Action::Stop, notices);
    }
    let kind = run.engine.gate.as_ref().map(|g| g.kind.clone());
    match kind.as_deref() {
        Some("question") => act(conn, id, Action::Answer(text.trim().to_string()), notices),
        Some("grill" | "acceptance" | "plan" | "ship") if word == "approve" => {
            act(conn, id, Action::Approve, notices)
        }
        Some("grill" | "acceptance" | "plan" | "ship") => {
            Err("This run is waiting at a gate: reply “approve” or “stop”.".into())
        }
        _ => Err("This run isn't waiting for a reply.".into()),
    }
}

/// Kill stage: stops the running turn's process group (by PID). The runner
/// then records the stage failed at a failure gate. With no runner (the app
/// restarted meanwhile), the kill is recorded at once.
pub fn kill_stage(
    conn: &Connection,
    id: &str,
    notices: &mut Vec<Notice>,
) -> Result<FeatureRun, String> {
    let mut run = require(conn, id)?;
    if run.engine.running.is_none() {
        return Err("No stage is running.".into());
    }
    if runtime().is_some_and(|r| r.kill_process(id)) {
        return Ok(run);
    }
    let effects = engine::complete_step(&mut run.engine, &run.config, Outcome::Killed);
    apply_effects(conn, &run, &effects, notices)?;
    save(conn, &mut run)?;
    notices.push(Notice::Run(id.to_string()));
    Ok(run)
}

/// At app start: a run left mid-turn lost that turn, so it stops at a
/// failure gate. Returns the runs changed.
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
        apply_effects(conn, &run, &effects, &mut notices)?;
        save(conn, &mut run)?;
        changed.push(run.id.clone());
    }
    Ok(changed)
}

// ── The stage runner ─────────────────────────────────────────────────

#[derive(Default)]
struct Active {
    pid: Option<u32>,
    /// An action arrived while the runner was finishing: look again.
    dirty: bool,
    killed: bool,
}

/// Builds a run's Copilot environment (the agent socket and identity).
pub type EnvFn = dyn Fn(&Connection, &FeatureRun) -> Vec<(String, String)> + Send + Sync;
pub type NotifyFn = dyn Fn(Notice) + Send + Sync;
/// A session's todos as (id, status), read from its session.db.
pub type TodosFn = dyn Fn(&str) -> Vec<(String, String)> + Send + Sync;

/// Runs each run's turns, one at a time per run, any number of runs at once.
pub struct Runtime {
    pub db: Arc<Mutex<Connection>>,
    pub launcher: Arc<dyn Launcher>,
    pub clock: Arc<dyn Clock>,
    /// Where each run's JSONL events are kept.
    pub events_root: PathBuf,
    pub notify: Arc<NotifyFn>,
    /// The environment a run's Copilot process gets (the agent socket).
    pub env: Arc<EnvFn>,
    /// Reads a run's session todos, to record their status history.
    pub todos: Arc<TodosFn>,
    active: Mutex<HashMap<String, Active>>,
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

impl Runtime {
    pub fn new(
        db: Arc<Mutex<Connection>>,
        launcher: Arc<dyn Launcher>,
        clock: Arc<dyn Clock>,
        events_root: PathBuf,
        notify: Arc<NotifyFn>,
        env: Arc<EnvFn>,
        todos: Arc<TodosFn>,
    ) -> Arc<Self> {
        Arc::new(Runtime {
            db,
            launcher,
            clock,
            events_root,
            notify,
            env,
            todos,
            active: Mutex::new(HashMap::new()),
        })
    }

    /// Re-reads the run's session todos and records what changed; true when
    /// something did. Called on stage changes and after each finished tool
    /// call, since a tool call (sql, or a shell sqlite3) is how todos change.
    fn observe_todos(&self, id: &str, session_id: &str) -> bool {
        let todos = (self.todos)(session_id);
        match self.db.lock() {
            Ok(db) => record_todo_statuses(&db, id, &todos).unwrap_or(false),
            Err(_) => false,
        }
    }

    pub fn kick(self: &Arc<Self>, id: &str) {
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

    /// Kills the run's running turn by PID; false when this runner isn't
    /// driving the run. A turn not spawned yet is killed as it spawns.
    pub fn kill_process(&self, id: &str) -> bool {
        let mut active = self.active.lock().unwrap();
        match active.get_mut(id) {
            Some(entry) => {
                entry.killed = true;
                if let Some(pid) = entry.pid {
                    periodic_runner::kill_tree(pid);
                }
                true
            }
            None => false,
        }
    }

    pub fn is_driving(&self, id: &str) -> bool {
        self.active.lock().unwrap().contains_key(id)
    }

    pub fn kill_all(&self) {
        for entry in self.active.lock().unwrap().values() {
            if let Some(pid) = entry.pid {
                periodic_runner::kill_tree(pid);
            }
        }
    }

    fn emit(&self, notices: Vec<Notice>) {
        let mut seen: Vec<Notice> = vec![];
        for notice in notices {
            if !seen.contains(&notice) {
                (self.notify)(notice.clone());
                seen.push(notice);
            }
        }
    }

    /// Takes the run's next turn, under the lock; None when it waits or ended.
    fn next_turn(&self, id: &str) -> Option<(FeatureRun, engine::Spawn, LaunchSpec)> {
        let db = self.db.lock().ok()?;
        let mut run = get(&db, id).ok()??;
        let mut notices = vec![];
        let mut effects = engine::advance(&mut run.engine, &run.config);
        let spawn = engine::begin_step(&mut run.engine, &run.config);
        let launch = spawn.as_ref().map(|spawn| {
            turn_argv(run.command.as_deref(), spawn, &run.session_id).map(|(program, args)| {
                LaunchSpec {
                    program,
                    args,
                    cwd: run.directory.clone(),
                    env: (self.env)(&db, &run),
                }
            })
        });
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
        let _ = apply_effects(&db, &run, &effects, &mut notices);
        let _ = save(&db, &mut run);
        notices.push(Notice::Run(id.to_string()));
        drop(db);
        self.observe_todos(id, &run.session_id);
        self.emit(notices);
        match (spawn, launch) {
            (Some(spawn), Some(Ok(launch))) => Some((run, spawn, launch)),
            (Some(_), Some(Err(error))) => {
                self.finish_turn(
                    id,
                    Outcome::Failed {
                        error,
                        no_retry: true,
                        session_started: false,
                    },
                );
                self.next_turn(id)
            }
            _ => None,
        }
    }

    fn finish_turn(&self, id: &str, outcome: Outcome) {
        let mut notices = vec![];
        let mut session = None;
        if let Ok(db) = self.db.lock() {
            if let Ok(Some(mut run)) = get(&db, id) {
                let effects = engine::complete_step(&mut run.engine, &run.config, outcome);
                let _ = apply_effects(&db, &run, &effects, &mut notices);
                let _ = save(&db, &mut run);
                session = Some(run.session_id);
            }
        }
        if let Some(session) = session {
            self.observe_todos(id, &session);
        }
        notices.push(Notice::Run(id.to_string()));
        self.emit(notices);
    }

    fn drive(self: Arc<Self>, id: &str) {
        loop {
            let Some((run, spawn, launch)) = self.next_turn(id) else {
                let mut active = self.active.lock().unwrap();
                match active.get_mut(id) {
                    Some(entry) if entry.dirty => {
                        entry.dirty = false;
                        continue;
                    }
                    _ => {
                        active.remove(id);
                        return;
                    }
                }
            };
            let events = self.events_root.join(format!("{}.jsonl", run.id));
            let mut logged_messages = 0usize;
            let mut logged_tools = 0usize;
            let mut finished_tools = 0usize;
            let mut pending_tools: Vec<String> = vec![];
            let stage = spawn.stage;
            let result = periodic_runner::execute(
                self.launcher.as_ref(),
                self.clock.as_ref(),
                &launch,
                u64::MAX,
                Some(&events),
                &mut |progress| match progress {
                    Progress::Spawned(pid) => {
                        if let Some(entry) = self.active.lock().unwrap().get_mut(id) {
                            entry.pid = Some(pid);
                            if entry.killed {
                                periodic_runner::kill_tree(pid);
                            }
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
                                (self.notify)(Notice::Run(id.to_string()));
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
                            (self.notify)(Notice::Run(id.to_string()));
                        }
                    }
                },
            );
            if !pending_tools.is_empty() {
                if let Ok(db) = self.db.lock() {
                    let _ = append_log(&db, id, stage, "message", "Tool calls", &pending_tools);
                }
            }
            let killed = {
                let mut active = self.active.lock().unwrap();
                let entry = active.entry(id.to_string()).or_default();
                entry.pid = None;
                std::mem::take(&mut entry.killed)
            };
            let outcome = if killed {
                Outcome::Killed
            } else {
                match result.status.as_str() {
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
                        session_started: result.session_started || result.exit_code.is_some(),
                    },
                }
            };
            self.finish_turn(id, outcome);
        }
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
    }

    impl Provisioner for FakeProvisioner {
        fn derive_worktree_path(&self, _: &str, branch: &str) -> Result<DerivedWorktree, String> {
            Ok(DerivedWorktree {
                path: format!("/wt/{}", branch.replace('/', "-")),
                exists: branch.ends_with("taken"),
            })
        }
        fn create_worktree(
            &self,
            project: &str,
            branch: &str,
            _: Option<&str>,
        ) -> Result<String, String> {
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
            act(&conn, &run.id, Action::Approve, &mut vec![]).unwrap();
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
            act(&conn, &run.id, Action::Retry, &mut vec![]).unwrap();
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
        assert!(phone_reply(&conn, &run.id, "sure", &mut vec![])
            .unwrap_err()
            .contains("approve"));
        let moved = phone_reply(&conn, &run.id, "Approve", &mut vec![]).unwrap();
        assert!(moved.engine.gate.is_none());
        settle(&conn, &run.id);
        // Acceptance gate next: request changes, then a config edit, then stop.
        let gated = get(&conn, &run.id).unwrap().unwrap();
        assert_eq!(gated.engine.gate.as_ref().unwrap().kind, "acceptance");
        act(
            &conn,
            &run.id,
            Action::RequestChanges("More tests".into()),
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
            &mut vec![]
        )
        .unwrap_err()
        .contains("a → b → a"));
        let stopped = phone_reply(&conn, &run.id, "stop", &mut vec![]).unwrap();
        assert_eq!(stopped.status, "stopped");
        assert!(act(&conn, &run.id, Action::Approve, &mut vec![]).is_err());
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
        let killed = kill_stage(&conn, &run.id, &mut vec![]).unwrap();
        assert_eq!(
            killed.engine.gate.as_ref().unwrap().title,
            "You killed the Grill stage"
        );
        assert_eq!(killed.engine.stages[&Stage::Grill], StageState::Failed);
        assert!(kill_stage(&conn, &run.id, &mut vec![])
            .unwrap_err()
            .contains("No stage"));
        act(&conn, &run.id, Action::Retry, &mut vec![]).unwrap();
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
        let answered = phone_reply(&conn, &run.id, "Reuse it", &mut vec![]).unwrap();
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
                    "sleep 600".to_string()
                } else {
                    r#"echo '{"type":"tool.execution_start","data":{"toolCallId":"c1","toolName":"bash"}}'; echo '{"type":"assistant.message","data":{"content":"Done.","phase":"final_answer"}}'"#.to_string()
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
            panic!("the run never got there")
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
            let db = Arc::new(Mutex::new(conn));
            let todos = Arc::new(Mutex::new(vec![("a".to_string(), "pending".to_string())]));
            let read = Arc::clone(&todos);
            let runtime = Runtime::new(
                Arc::clone(&db),
                Arc::new(TodoFake {
                    todos: Arc::clone(&todos),
                }),
                Arc::new(periodic_runner::SystemClock),
                dir.clone(),
                Arc::new(|_| {}),
                Arc::new(|_, _| vec![]),
                Arc::new(move |_| read.lock().unwrap().clone()),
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
            while !runtime.kill_process(&run.id) {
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
                dir.clone(),
                Arc::new(move |n| sink.lock().unwrap().push(n)),
                Arc::new(|_, _| vec![]),
                Arc::new(|_| vec![]),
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
                if runtime.kill_process(&run.id) {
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
                act(
                    &db,
                    &run.id,
                    Action::Resume("Continue with less".into()),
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
