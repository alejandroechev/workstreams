#[cfg(unix)]
mod agent_cli;
pub mod agent_protocol;
pub mod agent_registry;
pub mod pr_inbox;
pub mod pull_requests;
// Unix domain sockets only, for now. Windows needs named pipes, which have a
// different permission model (a security descriptor at creation rather than a
// chmod) -- see ADR 026. Gated so the desktop app still builds and ships on
// Windows without the agent channel, rather than failing to compile at all.
mod ado_planning;
#[cfg(unix)]
pub mod agent_socket;
mod code_review;
pub mod companion_messages;
pub mod db;
mod devlog;
pub mod diagram_image;
pub mod diagrams;
pub mod diff_order;
pub mod feature_run_engine;
pub mod feature_runs;
mod file_io;
mod fs_watcher;
pub mod handoff;
mod inbox_messages;
pub mod inbox_mute;
mod inbox_retention;
pub mod learning_ai;
pub mod learning_jobs;
pub mod learning_packs;
pub mod learning_runner;
mod loop_agent;
mod loop_cli;
mod loop_definition;
mod loop_verifier;
mod loops;
pub mod native_speech;
mod orphan_prs;
pub mod pair_boards;
pub mod pair_pilot;
pub mod periodic_runner;
pub mod periodic_runs;
pub mod periodic_schedules;
pub mod pipeline_agent;
mod pipeline_commands;
pub mod pipeline_digest;
pub mod pipeline_engine;
mod pipeline_inbox;
mod pipeline_investigate;
pub mod pipeline_schedule;
pub mod pipeline_templates;
mod pipeline_triage;
pub mod pipelines;
mod pty;
mod repo_create;
mod session_fork;
mod session_link;
mod session_poller;
mod shell_env;
mod sync_monitor;
mod tasks;
mod topic_commands;
pub mod topics;
mod trace_record;

use db::open_db;
use fs_watcher::FsWatcher;
use pty::PtyManager;
use rusqlite::{Connection, Row};
use serde::{Deserialize, Serialize};
use session_poller::SessionPoller;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

/// `workstreams pipeline validate <file> | list` (ADR 064).
pub fn run_pipeline_cli(args: &[String]) -> Result<String, String> {
    pipeline_templates::run_cli(args)
}

pub fn run_loop_cli(args: Vec<String>) -> Result<(), String> {
    loop_cli::run(args)
}

#[cfg(unix)]
pub fn run_agent_cli(args: Vec<String>) -> Result<(), String> {
    agent_cli::run(args)
}

#[cfg(not(unix))]
pub fn run_agent_cli(_args: Vec<String>) -> Result<(), String> {
    Err("The agent channel is not available on this platform yet (see ADR 026).".to_string())
}

// ── Types ──────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub directory: String,
    pub git_remote: Option<String>,
    pub color: String,
    /// Optional per-project Copilot command override. NULL/None = inherit the
    /// global `app.copilot_command` setting. See ADR / grill notes.
    pub copilot_command: Option<String>,
    /// Archived repositories remain stored and can be restored.
    pub archived: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Workstream {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub directory: Option<String>,
    pub git_repo: Option<String>,
    pub git_branch: Option<String>,
    pub status: String,
    pub project_id: Option<String>,
    pub workstream_type: String,
    pub worktree_branch: Option<String>,
    /// The topic it is in (ADR 063). The database fills it on insert.
    pub topic_id: String,
    /// The workstream it was started from, if any.
    pub parent_id: Option<String>,
    /// What it achieved, kept when it is finished.
    pub outcome: Option<String>,
    /// How it is worked on: conversation, pairing or pipeline (ADR 064).
    pub mode: String,
    /// Whether this workstream was open when the app last closed.
    ///
    /// The set is restored at startup; the tiles are not. A restored row shows
    /// as loaded in the sidebar and mounts its tiles on first visit.
    pub is_loaded: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize)]
struct ChangeWorktreeResult {
    workstream: Workstream,
    affected_tile_ids: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Tile {
    pub id: String,
    pub workstream_id: String,
    pub tile_type: String,
    pub title: Option<String>,
    pub config_json: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct WorkstreamLayout {
    pub workstream_id: String,
    pub layout_mode: String,
    pub focused_tile_id: Option<String>,
    pub fullscreen_tile_id: Option<String>,
    pub tile_order_json: String,
    pub updated_at: String,
}

struct AppState {
    db: Arc<Mutex<Connection>>,
    _inbox_poller: pr_inbox::InboxPoller,
    _inbox_retention: inbox_retention::RetentionWorker,
    _learning_worker: learning_jobs::LearningWorker,
    pty: PtyManager,
    loop_manager: Arc<loops::LoopManager>,
    session_poller: Arc<SessionPoller>,
    fs_watcher: Arc<FsWatcher>,
    /// Monotonic counter shared by every search; bumping this cancels in-flight searches.
    search_epoch: Arc<std::sync::atomic::AtomicU64>,
    /// Per-session polling threads for the redesigned Plan tile. Stats
    /// `<session>/files/features/` + the session DB every 1s and emits
    /// `session-features-changed` when either advances. See ADR forthcoming.
    features_watchers: Arc<Mutex<std::collections::HashMap<String, FeaturesWatcherHandle>>>,
    /// Socket that lets an agent drive this instance. Held so the listener lives
    /// as long as the app and unlinks its path on shutdown.
    #[cfg(unix)]
    agent_socket: Mutex<Option<agent_socket::AgentSocketServer>>,
    /// Tokens this instance has issued to sessions it spawned. A request proves
    /// who it is by presenting one; it can never simply name an identity.
    agent_identities: Arc<agent_registry::IdentityRegistry>,
    /// Headless periodic runs going now, one per tile (ADR 046).
    periodic_runs: Arc<periodic_runner::RunManager>,
}

struct FeaturesWatcherHandle {
    stop: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for FeaturesWatcherHandle {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Saves the session the poller found for a tile, and tells the UI.
pub(crate) fn link_tile_session(
    app: &tauri::AppHandle,
    tile_id: &str,
    session_id: &str,
    summary: Option<&str>,
) {
    use tauri::Manager;
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let linked = match state.db.lock() {
        Ok(db) => session_link::link_found_session(&db, tile_id, session_id, summary, &now()),
        Err(e) => Err(e.to_string()),
    };
    match linked {
        Ok(Some(tile)) => {
            let _ = app.emit("tile-updated", &tile);
        }
        Ok(None) => {}
        Err(e) => eprintln!("[poller] couldn't save the session link of tile {tile_id}: {e}"),
    }
}

fn now() -> String {
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    format!("{t}")
}

pub fn rewrite_tile_cwd(
    config_json: &str,
    tile_type: &str,
    new_cwd: &str,
) -> Result<String, String> {
    let mut value: serde_json::Value =
        serde_json::from_str(config_json).map_err(|e| format!("Invalid tile config JSON: {e}"))?;

    if matches!(tile_type, "terminal" | "copilot_session") {
        let object = value.as_object_mut().ok_or_else(|| {
            format!("Tile type {tile_type} requires an object config to rewrite cwd")
        })?;
        object.insert(
            "cwd".to_string(),
            serde_json::Value::String(new_cwd.to_string()),
        );
    }

    serde_json::to_string(&value).map_err(|e| format!("Failed to serialize tile config JSON: {e}"))
}

fn workstream_from_row(row: &Row<'_>) -> rusqlite::Result<Workstream> {
    Ok(Workstream {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        directory: row.get(3)?,
        git_repo: row.get(4)?,
        git_branch: row.get(5)?,
        status: row.get(6)?,
        project_id: row.get(7)?,
        workstream_type: row.get(8)?,
        worktree_branch: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
        topic_id: row.get(12)?,
        is_loaded: row.get::<_, i64>(13)? != 0,
        parent_id: row.get(14)?,
        outcome: row.get(15)?,
        mode: row.get(16)?,
    })
}

fn get_workstream_by_id(db: &Connection, id: &str) -> Result<Workstream, String> {
    db.query_row(
        "SELECT id, name, description, directory, git_repo, git_branch, status,
                project_id, workstream_type, worktree_branch, created_at, updated_at,
                topic_id, is_loaded, parent_id, outcome, mode
         FROM workstreams WHERE id = ?1",
        [id],
        workstream_from_row,
    )
    .map_err(|e| format!("DB error: {e}"))
}

/// Give a child the repaired PATH, or leave its environment untouched.
///
/// `None` means the inherited PATH is already good — a terminal launch — and
/// must not be overridden. Setting it anyway would break the only case that
/// was never broken.
fn apply_repaired_path(cmd: &mut std::process::Command, repaired: Option<String>) {
    if let Some(path) = repaired {
        cmd.env("PATH", path);
    }
}

/// Create a child command that doesn't flash a console window on Windows.
///
/// Also repairs `PATH`. A GUI app launched from Finder or the Dock inherits
/// launchd's `PATH=/usr/bin:/bin:/usr/sbin:/sbin` — the login shell's profile
/// never runs — so Homebrew, `~/.cargo/bin` and every version-manager shim are
/// invisible to anything the app spawns. `shell_env` already solved this for
/// PTYs; doing it here means every helper inherits the fix instead of each
/// call site having to remember.
///
/// This is not hypothetical: `git worktree add` on a repo with
/// `filter.lfs.required = true` failed with `git-lfs: command not found`, while
/// the identical command pasted into a terminal succeeded.
///
/// Workstreams is a GUI process. `cargo test --no-run` and each built test
/// binary are long-lived enough that a visible console is especially
/// disruptive, but the same rule applies to every short helper too.
fn hidden_command<S: AsRef<std::ffi::OsStr>>(program: S) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    apply_repaired_path(&mut cmd, shell_env::resolved_path(&pty::default_shell()));
    cmd
}

/// Create a git Command that doesn't show a console window on Windows.
fn git_cmd() -> std::process::Command {
    hidden_command("git")
}

/// Console-window-free `git`, exposed for sibling modules.
pub(crate) fn git_command() -> std::process::Command {
    git_cmd()
}

// ── Project Commands ──────────────────────────────────────────────────

#[tauri::command]
fn get_pr_inbox(state: State<'_, AppState>) -> Result<pr_inbox::InboxSnapshot, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pr_inbox::snapshot(&db)
}

/// The saved reading order for a diff, for the Repo Explorer (ADR 032). The
/// DB lock is released before git runs, so a large diff never stalls other
/// commands.
/// Records that the phone companion started this Copilot tile (ADR 033).
#[tauri::command]
fn companion_record_session(
    state: State<'_, AppState>,
    tile_id: String,
    workstream_id: String,
    request_id: String,
    prompt: String,
    created_at: i64,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    companion_messages::record_session(
        &db,
        &tile_id,
        &workstream_id,
        &request_id,
        &prompt,
        created_at,
    )
}

/// Makes a tile the phone messaged a phone session (companion conversations).
#[tauri::command]
fn companion_claim_session(
    state: State<'_, AppState>,
    tile_id: String,
    workstream_id: String,
    request_id: String,
    prompt: String,
    created_at: i64,
    expected_session_id: String,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    companion_messages::claim_session(
        &db,
        &tile_id,
        &workstream_id,
        &request_id,
        &prompt,
        created_at,
        &expected_session_id,
    )
}

/// Records what the phone sent to a session, for its thread.
#[tauri::command]
fn companion_add_prompt(
    state: State<'_, AppState>,
    tile_id: String,
    id: String,
    text: String,
    at: i64,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    companion_messages::add_prompt(&db, &tile_id, &id, &text, at)
}

/// Stops a tile from messaging the phone: it was re-linked to another session.
/// With `request_id` (a resume rolling back), only the thread that request
/// claimed is revoked. Either way the tile's running process loses the right
/// to send (ADR 044); its next process gets it back.
#[tauri::command]
fn companion_revoke_session(
    state: State<'_, AppState>,
    tile_id: String,
    request_id: Option<String>,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    // Under the DB lock, as every agent send is: a send from a process barred
    // here can't slip in after the re-link. A rollback (request_id) only
    // revokes the thread its own claim created, never a process.
    match request_id {
        Some(request_id) => {
            companion_messages::revoke_claim(&db, &tile_id, &request_id)?;
        }
        None => {
            let running = state.agent_identities.process_keys(&tile_id);
            companion_messages::revoke_tile(&db, &tile_id, &running)?;
        }
    }
    Ok(())
}

/// Forgets a phone session whose launch was refused before the agent started.
#[tauri::command]
fn companion_delete_session(state: State<'_, AppState>, tile_id: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    companion_messages::delete(&db, &tile_id)
}

/// Every phone session with its messages, for the companion publisher.
#[tauri::command]
fn companion_list_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<companion_messages::StoredSession>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    companion_messages::list(&db)
}

/// Drops phone sessions with no activity for `retention_ms`; returns how many.
#[tauri::command]
fn companion_prune_sessions(
    state: State<'_, AppState>,
    now: i64,
    retention_ms: i64,
) -> Result<usize, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    companion_messages::prune(&db, now, retention_ms)
}

// ── Periodic Copilot sessions (ADR 044) ─────────────────────────────

#[tauri::command]
fn schedule_list(state: State<'_, AppState>) -> Result<Vec<periodic_schedules::Schedule>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    periodic_schedules::list(&db)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn schedule_create(
    state: State<'_, AppState>,
    tile_id: String,
    workstream_id: String,
    prompt: String,
    frequency: serde_json::Value,
    notify_inbox: bool,
    notify_phone: bool,
    next_run_at: Option<i64>,
    created_at: i64,
    session_id: Option<String>,
) -> Result<periodic_schedules::Schedule, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    periodic_schedules::create(
        &db,
        &periodic_schedules::NewSchedule {
            tile_id: &tile_id,
            workstream_id: &workstream_id,
            prompt: &prompt,
            frequency: &frequency,
            notify_inbox,
            notify_phone,
            next_run_at,
            created_at,
            session_id: session_id.as_deref(),
        },
    )
}

#[tauri::command]
fn schedule_update(
    state: State<'_, AppState>,
    id: String,
    patch: serde_json::Value,
    expected_revision: Option<i64>,
    alert: Option<periodic_schedules::Alert>,
) -> Result<periodic_schedules::Schedule, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    periodic_schedules::update_with_alert(&db, &id, &patch, expected_revision, alert.as_ref())
}

/// Links a tile to another Copilot session (ADR 044): config, thread
/// revocation and barring the old session's processes in one transaction.
#[tauri::command]
fn relink_tile_session(
    state: State<'_, AppState>,
    tile_id: String,
    config_json: String,
    title: Option<String>,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let running = state.agent_identities.process_keys(&tile_id);
    companion_messages::relink_tile(&db, &tile_id, &config_json, title.as_deref(), &running)
}

/// Deletes a schedule and its Periodic session tile, stopping a run going there.
#[tauri::command]
fn schedule_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    if let Some(schedule) = periodic_schedules::get(&db, &id)? {
        state.periodic_runs.kill_tile(&schedule.tile_id);
        state.agent_identities.forget_tile(&schedule.tile_id);
    }
    periodic_schedules::delete(&db, &id).map(|_| ())
}

/// Where a periodic run's JSONL events are kept, next to the database.
fn periodic_events_path(run_id: &str) -> std::path::PathBuf {
    db::resolve_db_path()
        .parent()
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("periodic-runs")
        .join(format!("{run_id}.jsonl"))
}

/// The `periodic-run` event: a run's state as it changes, and once it ended.
#[derive(Clone, Serialize)]
struct PeriodicRunEvent {
    run: periodic_runs::Run,
    finished: bool,
}

/// Starts one headless run of a Periodic session tile (ADR 046): the
/// configured Copilot command with `-p`, on the tile's session, as a plain
/// child process in `cwd`. Refused while a run is going in the tile or a tile
/// is open interactively on the session. Returns at once; the run streams as
/// `periodic-run` events and stores its end itself.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn periodic_run_start(
    app: AppHandle,
    state: State<'_, AppState>,
    tile_id: String,
    kind: String,
    prompt: String,
    command: Option<String>,
    cwd: String,
    started_at: i64,
) -> Result<periodic_runs::Run, String> {
    let run_id = uuid::Uuid::new_v4().to_string();
    let events = periodic_events_path(&run_id);
    let (schedule, run, env) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let schedule = periodic_schedules::for_tile(&db, &tile_id)?
            .ok_or_else(|| format!("No schedule for tile {tile_id}"))?;
        if schedule.interactive_tile_id.is_some() {
            return Err("Paused while open interactively.".into());
        }
        state.periodic_runs.reserve(&tile_id, &run_id)?;
        let run = periodic_runs::insert_running(
            &db,
            &periodic_runs::NewRun {
                id: &run_id,
                schedule_id: &schedule.id,
                tile_id: &tile_id,
                kind: &kind,
                prompt: &prompt,
                started_at,
                events_path: events.to_str(),
            },
        );
        let run = match run {
            Ok(run) => run,
            Err(error) => {
                state.periodic_runs.release(&tile_id, &run_id);
                return Err(error);
            }
        };
        let env = workstream_env_from_db(&db, &tile_id, &state.agent_identities);
        (schedule, run, env)
    };
    let session_id = schedule
        .session_id
        .clone()
        .ok_or("This schedule has no Copilot session.")?;
    let (program, args) = periodic_runner::headless_argv(
        command.as_deref(),
        &periodic_runner::compose_prompt(&prompt),
        &session_id,
        !schedule.session_started,
    )?;
    let spec = periodic_runner::LaunchSpec {
        program,
        args,
        cwd,
        env: env.unwrap_or_default().into_iter().collect(),
    };
    let db = Arc::clone(&state.db);
    let manager = Arc::clone(&state.periodic_runs);
    let started = run.clone();
    std::thread::spawn(move || {
        let mut live = started.clone();
        let outcome = periodic_runner::execute(
            &periodic_runner::SystemLauncher,
            &periodic_runner::SystemClock,
            &spec,
            periodic_runner::RUN_TIMEOUT_MS,
            Some(&events),
            &mut |progress| match progress {
                periodic_runner::Progress::Spawned(pid) => manager.set_pid(&live.tile_id, pid),
                periodic_runner::Progress::SessionStarted => {}
                periodic_runner::Progress::Changed {
                    tools,
                    messages,
                    answer,
                } => {
                    // Saved first, so a run log read mid-run (a remounted
                    // tile, a re-read on a schedule change) shows it too.
                    if let Ok(db) = db.lock() {
                        let _ = periodic_runs::save_progress(
                            &db,
                            &live.id,
                            &tools,
                            &messages,
                            answer.as_deref(),
                        );
                    }
                    live.tools = tools;
                    live.messages = messages;
                    live.answer = answer;
                    let _ = app.emit(
                        "periodic-run",
                        PeriodicRunEvent {
                            run: live.clone(),
                            finished: false,
                        },
                    );
                }
            },
        );
        let finished = {
            let db = db.lock().unwrap();
            if outcome.session_started {
                let _ = periodic_schedules::mark_session_started(&db, &schedule.id);
            }
            periodic_runs::finish(&db, &started.id, &outcome, now_ms())
        };
        manager.release(&started.tile_id, &started.id);
        match finished {
            Ok(run) => {
                let _ = app.emit(
                    "periodic-run",
                    PeriodicRunEvent {
                        run,
                        finished: true,
                    },
                );
            }
            Err(error) => eprintln!("[periodic] couldn't store run {}: {error}", started.id),
        }
    });
    Ok(run)
}

#[tauri::command]
fn periodic_run_list(
    state: State<'_, AppState>,
    tile_id: String,
) -> Result<Vec<periodic_runs::Run>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    periodic_runs::list_for_tile(&db, &tile_id)
}

#[tauri::command]
fn periodic_run_get(
    state: State<'_, AppState>,
    id: String,
) -> Result<Option<periodic_runs::Run>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    periodic_runs::get(&db, &id)
}

/// Records a slot, Run now or reply skipped because a run was going.
#[tauri::command]
fn periodic_run_skip(
    state: State<'_, AppState>,
    tile_id: String,
    kind: String,
    prompt: String,
    at: i64,
) -> Result<periodic_runs::Run, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let schedule = periodic_schedules::for_tile(&db, &tile_id)?
        .ok_or_else(|| format!("No schedule for tile {tile_id}"))?;
    let id = uuid::Uuid::new_v4().to_string();
    periodic_runs::insert_skipped(
        &db,
        &periodic_runs::NewRun {
            id: &id,
            schedule_id: &schedule.id,
            tile_id: &tile_id,
            kind: &kind,
            prompt: &prompt,
            started_at: at,
            events_path: None,
        },
    )
}

/// The app posts a periodic run's prompt or answer to the tile's phone thread.
#[tauri::command]
fn companion_post_app_message(
    state: State<'_, AppState>,
    tile_id: String,
    workstream_id: String,
    kind: String,
    text: String,
    at: i64,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    companion_messages::post_app_message(&db, &tile_id, &workstream_id, &kind, &text, at)
}

/// An Inbox entry the app raises itself (a schedule pausing after failures).
#[tauri::command]
fn inbox_post_app_message(
    state: State<'_, AppState>,
    workstream_id: String,
    tile_id: String,
    level: String,
    title: String,
    body: String,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    inbox_messages::post_from_app(&db, &workstream_id, &tile_id, &level, &title, &body).map(|_| ())
}

// ── Feature runs (ADR 049) ──────────────────────────────────────────

/// Turns what a feature run changed into the events the UI listens for.
fn emit_feature_notice(app: &AppHandle, notice: feature_runs::Notice) {
    use feature_runs::Notice;
    let _ = match notice {
        Notice::Run(id) => app.emit("feature-run", serde_json::json!({ "id": id })),
        Notice::Inbox => app.emit(
            "state-changed",
            serde_json::json!({"entity": "agent_message", "id": "", "action": "added"}),
        ),
        Notice::Phone => app.emit(
            "state-changed",
            serde_json::json!({"entity": "companion_message", "id": "", "action": "added"}),
        ),
        Notice::Workstreams => app.emit(
            "state-changed",
            serde_json::json!({"entity": "workstream", "id": "", "action": "created"}),
        ),
    };
}

fn announce_feature(app: &AppHandle, notices: Vec<feature_runs::Notice>) {
    let mut seen = vec![];
    for notice in notices {
        if !seen.contains(&notice) {
            emit_feature_notice(app, notice.clone());
            seen.push(notice);
        }
    }
}

/// Starts a feature run. A new worktree is made without the database lock
/// (ADR 011); the run then goes on its own thread.
#[tauri::command]
fn feature_run_start(
    app: AppHandle,
    state: State<'_, AppState>,
    origin_workstream_id: String,
    plan_tile_id: Option<String>,
    config: feature_run_engine::Config,
) -> Result<feature_runs::FeatureRun, String> {
    let mut plan = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        feature_runs::plan_start(&db, &origin_workstream_id, plan_tile_id.as_deref(), config)?
    };
    feature_runs::provision(&mut plan, &AppProvisioner { app: app.clone() })?;
    let mut notices = vec![];
    let run = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        feature_runs::record_start(&db, plan, &mut notices)?
    };
    announce_feature(&app, notices);
    feature_runs::kick(&run.id);
    Ok(run)
}

#[tauri::command]
fn feature_run_list(
    state: State<'_, AppState>,
    origin_workstream_id: Option<String>,
) -> Result<Vec<feature_runs::FeatureRun>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    feature_runs::list(&db, origin_workstream_id.as_deref())
}

#[tauri::command]
fn feature_run_get(
    state: State<'_, AppState>,
    id: String,
) -> Result<feature_runs::RunDetail, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    feature_runs::detail(&db, &id)
}

fn feature_run_action(
    app: &AppHandle,
    state: &State<'_, AppState>,
    id: &str,
    action: feature_runs::Action,
    gate_id: Option<String>,
) -> Result<feature_runs::FeatureRun, String> {
    let mut notices = vec![];
    let run = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        feature_runs::act(&db, id, action, gate_id.as_deref(), &mut notices)?
    };
    announce_feature(app, notices);
    feature_runs::kick(id);
    Ok(run)
}

#[tauri::command]
fn feature_run_approve(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    gate_id: Option<String>,
) -> Result<feature_runs::FeatureRun, String> {
    feature_run_action(&app, &state, &id, feature_runs::Action::Approve, gate_id)
}

#[tauri::command]
fn feature_run_request_changes(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    text: String,
    gate_id: Option<String>,
) -> Result<feature_runs::FeatureRun, String> {
    feature_run_action(
        &app,
        &state,
        &id,
        feature_runs::Action::RequestChanges(text),
        gate_id,
    )
}

#[tauri::command]
fn feature_run_answer(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    text: String,
    gate_id: Option<String>,
) -> Result<feature_runs::FeatureRun, String> {
    feature_run_action(
        &app,
        &state,
        &id,
        feature_runs::Action::Answer(text),
        gate_id,
    )
}

#[tauri::command]
fn feature_run_stop(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<feature_runs::FeatureRun, String> {
    // Run-level: stops whatever the run is doing, at any gate or none.
    feature_run_action(&app, &state, &id, feature_runs::Action::Stop, None)
}

#[tauri::command]
fn feature_run_retry_stage(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    gate_id: Option<String>,
) -> Result<feature_runs::FeatureRun, String> {
    feature_run_action(&app, &state, &id, feature_runs::Action::Retry, gate_id)
}

#[tauri::command]
fn feature_run_resume(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    text: String,
    gate_id: Option<String>,
) -> Result<feature_runs::FeatureRun, String> {
    feature_run_action(
        &app,
        &state,
        &id,
        feature_runs::Action::Resume(text),
        gate_id,
    )
}

#[tauri::command]
fn feature_run_update_config(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    config: feature_run_engine::Config,
) -> Result<feature_runs::FeatureRun, String> {
    feature_run_action(
        &app,
        &state,
        &id,
        feature_runs::Action::UpdateConfig(Box::new(config)),
        None,
    )
}

#[tauri::command]
fn feature_run_kill_stage(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    execution: u64,
) -> Result<feature_runs::FeatureRun, String> {
    let mut notices = vec![];
    let run = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        feature_runs::kill_stage(&db, &id, execution, &mut notices)?
    };
    announce_feature(&app, notices);
    Ok(run)
}

/// A phone reply to a run's notification (ADR 049, US-8).
#[tauri::command]
fn feature_run_phone_reply(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    text: String,
    gate_id: Option<String>,
) -> Result<feature_runs::FeatureRun, String> {
    let mut notices = vec![];
    let run = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        feature_runs::phone_reply(&db, &id, &text, gate_id.as_deref(), &mut notices)?
    };
    announce_feature(&app, notices);
    feature_runs::kick(&id);
    Ok(run)
}

/// Where a run could change code, for the start dialog, with whether the
/// workstream's folder has uncommitted changes.
#[tauri::command]
fn feature_run_workspace(
    state: State<'_, AppState>,
    workstream_id: String,
) -> Result<serde_json::Value, String> {
    let info = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        feature_runs::workspace_info(&db, &workstream_id)?
    };
    let dirty = info.directory.as_deref().is_some_and(|dir| {
        git_cmd()
            .args(["status", "--porcelain"])
            .current_dir(dir)
            .output()
            .map(|out| out.status.success() && !out.stdout.is_empty())
            .unwrap_or(false)
    });
    let mut value = serde_json::to_value(info).map_err(|e| e.to_string())?;
    value["dirty"] = serde_json::json!(dirty);
    Ok(value)
}

/// Pair Pilot design boards (ADR 062): the folder's boards, by name.
#[tauri::command]
fn pair_boards_list(
    state: State<'_, AppState>,
    root: String,
) -> Result<Vec<pair_boards::BoardMeta>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pair_boards::list(&db, &root)
}

#[tauri::command]
fn pair_board_get(
    state: State<'_, AppState>,
    root: String,
    name: String,
) -> Result<Option<pair_boards::BoardRecord>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pair_boards::get(&db, &root, &name)
}

#[tauri::command]
fn pair_board_create(
    state: State<'_, AppState>,
    root: String,
    name: String,
    board_type: String,
) -> Result<pair_boards::BoardMeta, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pair_boards::create(
        &db,
        &root,
        &uuid::Uuid::new_v4().to_string(),
        &name,
        &board_type,
        now_ms(),
    )
}

#[tauri::command]
fn pair_board_rename(
    state: State<'_, AppState>,
    root: String,
    id: String,
    name: String,
) -> Result<pair_boards::BoardMeta, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pair_boards::rename(&db, &root, &id, &name, now_ms())
}

#[tauri::command]
fn pair_board_delete(state: State<'_, AppState>, root: String, id: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pair_boards::delete(&db, &root, &id)
}

/// A board save, conditional on its id, type and content hash (ADR 062).
#[tauri::command]
fn pair_board_save(
    state: State<'_, AppState>,
    root: String,
    id: String,
    board_type: String,
    content: String,
    expected_hash: String,
) -> Result<pair_boards::SaveOutcome, String> {
    let mut db = state.db.lock().map_err(|e| e.to_string())?;
    pair_boards::save(
        &mut db,
        &root,
        &id,
        &board_type,
        &content,
        &expected_hash,
        now_ms(),
    )
}

/// A board's PNG export into the workspace (confined), off the IPC thread.
#[tauri::command]
async fn pair_board_write_binary(root: String, path: String, base64: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        pair_boards::write_export_binary(&root, &path, &base64)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn diagram_list_boards(
    state: State<'_, AppState>,
    tile_id: String,
) -> Result<Vec<diagrams::Board>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    diagrams::list_boards(&db, &tile_id)
}

#[tauri::command]
fn diagram_create_board(
    state: State<'_, AppState>,
    tile_id: String,
    name: String,
) -> Result<diagrams::Board, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    diagrams::create_board(
        &db,
        &uuid::Uuid::new_v4().to_string(),
        &tile_id,
        &name,
        &now(),
    )
}

#[tauri::command]
fn diagram_rename_board(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    diagrams::rename_board(&db, &id, &name, &now())
}

/// Deletes a board; its running Prompt image runs are killed first (ADR 048).
#[tauri::command]
fn diagram_delete_board(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    diagram_image::delete_board(&state.db, &diagram_image::jobs(), &id, image_notifier(app))
}

#[tauri::command]
fn diagram_save_scene(
    state: State<'_, AppState>,
    id: String,
    scene_json: String,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    diagrams::save_scene(&db, &id, &scene_json, &now())
}

#[tauri::command]
fn diagram_additions(
    state: State<'_, AppState>,
    board_id: String,
) -> Result<Vec<diagrams::Addition>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    diagrams::additions(&db, &board_id)
}

#[tauri::command]
fn diagram_resolve_addition(
    state: State<'_, AppState>,
    id: String,
    error: Option<String>,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    diagrams::resolve_addition(&db, &id, error.as_deref())
}

/// Tells the open Diagram tile a generation ended (ADR 048).
fn image_notifier(app: AppHandle) -> Box<dyn Fn(&str) + Send> {
    Box::new(move |board_id: &str| {
        let _ = app.emit(
            "state-changed",
            agent_registry::StateChange::new("diagram", board_id, "image_finished"),
        );
    })
}

/// Prompt image's Generate: queues a generation and starts it (ADR 048).
#[tauri::command]
fn diagram_prompt_image(
    app: AppHandle,
    state: State<'_, AppState>,
    board_id: String,
    prompt: String,
    shape: String,
    quality: Option<String>,
    reference: Option<serde_json::Value>,
) -> Result<diagrams::Addition, String> {
    diagram_image::queue_and_start(
        &state.db,
        &diagram_image::jobs(),
        &diagram_image::Runtime::system(),
        &board_id,
        &prompt,
        diagram_image::Shape::parse(&shape)?,
        diagram_image::Quality::parse(quality.as_deref().unwrap_or_default())?,
        reference,
        image_notifier(app),
    )
}

/// Starts an agent's queued generation, or retries a failed one.
#[tauri::command]
fn diagram_image_start(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<diagrams::Addition, String> {
    diagram_image::start(
        &state.db,
        &diagram_image::jobs(),
        &diagram_image::Runtime::system(),
        &id,
        image_notifier(app),
    )
}

/// Cancels a generation: its run is killed by PID and nothing is inserted.
#[tauri::command]
fn diagram_image_cancel(state: State<'_, AppState>, id: String) -> Result<(), String> {
    diagram_image::cancel(&state.db, &diagram_image::jobs(), &id).map(|_| ())
}

#[tauri::command]
fn get_diff_order(
    state: State<'_, AppState>,
    workstream_id: String,
    directory: String,
    mode: String,
    base_ref: Option<String>,
) -> Result<Option<diff_order::OrderView>, String> {
    let key = diff_order::DiffKey::new(&workstream_id, &mode, base_ref.as_deref())?;
    let stored = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        diff_order::load(&db, &key)?
    };
    diff_order::view(stored, &directory, &key)
}

#[tauri::command]
fn configure_pr_inbox(
    state: State<'_, AppState>,
    project_id: String,
    mode: String,
) -> Result<(), String> {
    let mode = pr_inbox::WatchMode::parse(&mode)?;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pr_inbox::configure(&db, &project_id, mode)
}

#[tauri::command]
fn set_pr_inbox_read(state: State<'_, AppState>, id: String, is_read: bool) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pr_inbox::set_read(&db, &id, is_read)
}

#[tauri::command]
fn mute_pr_inbox_event(
    state: State<'_, AppState>,
    id: String,
) -> Result<pr_inbox::MuteRule, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pr_inbox::mute(&db, &id)
}

// ── Planning (ADR 039) ─────────────────────────────────────────────────

#[derive(serde::Serialize)]
struct PlanningState {
    connection: Option<ado_planning::PlanningConnection>,
    selected_sprint: Option<String>,
    draft: Vec<ado_planning::Change>,
}

#[tauri::command]
fn planning_state(state: State<'_, AppState>) -> Result<PlanningState, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    Ok(PlanningState {
        connection: ado_planning::load_connection(&db)?,
        selected_sprint: ado_planning::selected_sprint(&db)?,
        draft: ado_planning::load_draft(&db)?,
    })
}

/// Connects Planning to the team a pasted sprint or backlog link names. Asks
/// ADO, so it runs off the IPC thread and without the DB lock.
#[tauri::command]
async fn planning_connect(
    state: State<'_, AppState>,
    url: String,
) -> Result<ado_planning::PlanningConnection, String> {
    use ado_planning::PlanningGateway;
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = ado_planning::AdoPlanning.connect(&url)?;
        let db = db.lock().map_err(|e| e.to_string())?;
        ado_planning::save_connection(&db, &conn)?;
        Ok(conn)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn now_ms() -> i64 {
    sync_monitor_now()
}

/// Milliseconds since the epoch, for sync monitoring.
pub(crate) fn sync_monitor_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// One sync server check (ADR 040), stored; None when no server is configured.
/// The request runs off the IPC thread and without the DB lock.
#[tauri::command]
async fn sync_monitor_check(
    state: State<'_, AppState>,
) -> Result<Option<sync_monitor::Check>, String> {
    let (server, key) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        (
            sync_monitor::server_url(&db)?,
            sync_monitor::monitor_key(&db)?,
        )
    };
    let Some(server) = server else {
        return Ok(None);
    };
    let check = tauri::async_runtime::spawn_blocking(move || {
        sync_monitor::run_check(&sync_monitor::HttpProbe, &server, key.as_deref(), now_ms())
    })
    .await
    .map_err(|e| e.to_string())?;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    sync_monitor::store_check(&db, &check)?;
    Ok(Some(check))
}

#[tauri::command]
fn sync_monitor_state(state: State<'_, AppState>) -> Result<sync_monitor::State, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    sync_monitor::state(&db, now_ms())
}

/// Saves the open problems and new alert events, and shows a desktop
/// notification for each event in `notify`.
#[tauri::command]
fn sync_monitor_apply(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    problems: Vec<sync_monitor::Problem>,
    events: Vec<sync_monitor::Event>,
    notify: Vec<sync_monitor::Event>,
) -> Result<(), String> {
    let inserted = {
        let mut db = state.db.lock().map_err(|e| e.to_string())?;
        sync_monitor::apply(&mut db, &problems, &events)?
    };
    use tauri_plugin_notification::NotificationExt;
    // Only events recorded just now: a repeat never notifies twice.
    for event in notify.iter().filter(|e| inserted.contains(&e.id)) {
        // A refused permission leaves the Inbox and the status dot.
        let _ = app
            .notification()
            .builder()
            .title(&event.message)
            .body(&event.hint)
            .show();
    }
    Ok(())
}

#[tauri::command]
fn sync_monitor_set_key(state: State<'_, AppState>, key: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    sync_monitor::set_monitor_key(&db, &key)
}

#[tauri::command]
fn sync_monitor_set_thresholds(
    state: State<'_, AppState>,
    thresholds: serde_json::Value,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    sync_monitor::set_thresholds(&db, &thresholds)
}

#[tauri::command]
fn sync_monitor_mute(state: State<'_, AppState>, kind: String, hours: u32) -> Result<i64, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    sync_monitor::mute(&db, &kind, hours, now_ms())
}

#[tauri::command]
fn sync_monitor_set_read(
    state: State<'_, AppState>,
    id: String,
    is_read: bool,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    sync_monitor::set_read(&db, &id, is_read)
}

/// Your orphaned PRs in the saved range, with what is hidden (ADR 039).
#[tauri::command]
async fn planning_orphans(state: State<'_, AppState>) -> Result<orphan_prs::OrphanReport, String> {
    use ado_planning::PlanningGateway;
    let (conn, days) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        (
            ado_planning::load_connection(&db)?.ok_or("Planning isn't connected to a team yet")?,
            orphan_prs::load_days(&db)?,
        )
    };
    let prs = tauri::async_runtime::spawn_blocking(move || {
        ado_planning::AdoPlanning.orphans(&conn.organization, days)
    })
    .await
    .map_err(|e| e.to_string())??;
    // Read after the requests, so a Hide made meanwhile is included.
    let hidden = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        orphan_prs::load_hidden(&db)?
    };
    Ok(orphan_prs::OrphanReport { days, prs, hidden })
}

/// The configured KTLO feature as ADO has it now, or `None` when none is set.
#[tauri::command]
async fn planning_ktlo(
    state: State<'_, AppState>,
) -> Result<Option<ado_planning::KtloFeature>, String> {
    use ado_planning::PlanningGateway;
    let (conn, id) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        (
            ado_planning::load_connection(&db)?.ok_or("Planning isn't connected to a team yet")?,
            ado_planning::ktlo_id(&db)?,
        )
    };
    let Some(id) = id else { return Ok(None) };
    tauri::async_runtime::spawn_blocking(move || ado_planning::AdoPlanning.ktlo(&conn, id))
        .await
        .map_err(|e| e.to_string())?
        .map(Some)
}

/// Sets the KTLO feature from its link, if ADO confirms it is an open Feature
/// in Planning's project. A refused link leaves the setting unchanged.
#[tauri::command]
async fn planning_set_ktlo(
    state: State<'_, AppState>,
    link: String,
) -> Result<ado_planning::KtloFeature, String> {
    use ado_planning::PlanningGateway;
    let conn = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        ado_planning::load_connection(&db)?.ok_or("Planning isn't connected to a team yet")?
    };
    let feature = tauri::async_runtime::spawn_blocking(move || {
        ado_planning::AdoPlanning.check_ktlo(&conn, &link)
    })
    .await
    .map_err(|e| e.to_string())??;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    ado_planning::save_ktlo(&db, feature.id)?;
    Ok(feature)
}

#[tauri::command]
fn planning_set_orphan_days(state: State<'_, AppState>, days: u32) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    orphan_prs::save_days(&db, days)
}

/// Hides a PR (`kind` "pr", id = PR id) or a repo (`kind` "repo", id = repository id).
#[tauri::command]
fn planning_hide_orphan(
    state: State<'_, AppState>,
    kind: String,
    id: String,
    label: String,
) -> Result<orphan_prs::Hidden, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    orphan_prs::hide(&db, &kind, orphan_prs::HiddenEntry { id, label })
}

#[tauri::command]
fn planning_unhide_orphan(
    state: State<'_, AppState>,
    kind: String,
    id: String,
) -> Result<orphan_prs::Hidden, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    orphan_prs::unhide(&db, &kind, &id)
}

#[tauri::command]
async fn planning_fetch(state: State<'_, AppState>) -> Result<ado_planning::PlanningData, String> {
    use ado_planning::PlanningGateway;
    let (conn, selected) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        (
            ado_planning::load_connection(&db)?.ok_or("Planning isn't connected to a team yet")?,
            ado_planning::selected_sprint(&db)?,
        )
    };
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        let data = ado_planning::AdoPlanning.fetch(&conn, selected.as_deref())?;
        if selected.is_none() {
            let db = db.lock().map_err(|e| e.to_string())?;
            ado_planning::remember_default_sprint(&db, &conn, &data.selected_sprint)?;
        }
        Ok(data)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn planning_select_sprint(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    ado_planning::select_sprint(&db, &path)
}

#[tauri::command]
fn planning_add_change(
    state: State<'_, AppState>,
    change: ado_planning::Change,
) -> Result<Vec<ado_planning::Change>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    ado_planning::add_to_draft(&db, change)
}

/// Replaces the draft (dropping changes, or Discard with an empty list), if it
/// is still `base`, the draft the view edited.
#[tauri::command]
fn planning_set_draft(
    state: State<'_, AppState>,
    draft: Vec<ado_planning::Change>,
    base: Option<Vec<ado_planning::Change>>,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    ado_planning::replace_draft(&db, &draft, base.as_deref())
}

/// Publishes the draft against fresh ADO data; what conflicts or fails stays.
#[tauri::command]
async fn planning_publish(
    state: State<'_, AppState>,
) -> Result<ado_planning::PublishResult, String> {
    use ado_planning::PlanningGateway;
    let db = Arc::clone(&state.db);
    // From the snapshot on, no planning change can land, so what the publish
    // leaves in the draft is exactly what it didn't write.
    let (guard, conn, selected, draft) = {
        let db = db.lock().map_err(|e| e.to_string())?;
        let conn =
            ado_planning::load_connection(&db)?.ok_or("Planning isn't connected to a team yet")?;
        let selected = ado_planning::selected_sprint(&db)?;
        let (guard, draft) = ado_planning::start_publish(&db)?;
        (guard, conn, selected, draft)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let data = ado_planning::AdoPlanning.fetch(&conn, selected.as_deref())?;
        let result = ado_planning::AdoPlanning.publish(&data, &draft)?;
        let db = db.lock().map_err(|e| e.to_string())?;
        ado_planning::save_draft(&db, &result.remaining)?;
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Starts watching the pipeline a pasted link points at (ADR 038). Resolving
/// the link asks ADO, so it runs off the IPC thread and without the DB lock.
#[tauri::command]
async fn add_pipeline_watch(
    state: State<'_, AppState>,
    url: String,
    mode: Option<String>,
) -> Result<pipeline_inbox::PipelineStatus, String> {
    use pipeline_inbox::PipelineResolver;
    let mode = mode
        .as_deref()
        .map(pipeline_inbox::PipelineMode::parse)
        .transpose()?;
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = pipeline_inbox::AdoResolver.resolve(&url)?;
        let db = db.lock().map_err(|e| e.to_string())?;
        pipeline_inbox::add(&db, &resolved, mode)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn set_pipeline_watch_mode(
    state: State<'_, AppState>,
    id: String,
    mode: String,
    schedule: Option<String>,
) -> Result<(), String> {
    let mode = pipeline_inbox::PipelineMode::parse(&mode)?;
    let schedule = schedule
        .as_deref()
        .map(pipeline_digest::Schedule::parse)
        .transpose()?;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipeline_inbox::set_mode_with(&db, &id, mode, schedule.as_ref())
}

#[tauri::command]
fn set_pipeline_watch_branches(
    state: State<'_, AppState>,
    id: String,
    branches: String,
) -> Result<(), String> {
    let branches = pipeline_inbox::BranchScope::parse(&branches)?;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipeline_inbox::set_branches(&db, &id, branches)
}

/// Sets a pipeline's repo by hand: a repo id, "none", or "auto" to follow ADO.
#[tauri::command]
fn set_pipeline_watch_repo(
    state: State<'_, AppState>,
    id: String,
    repo: String,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipeline_inbox::set_repo(&db, &id, &repo)
}

/// Mute all (ADR 045): on (until turned off, or until `until`), or off.
#[tauri::command]
fn set_inbox_mute(
    state: State<'_, AppState>,
    muted: bool,
    until: Option<String>,
) -> Result<inbox_mute::MuteState, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    if muted {
        inbox_mute::mute(&db, until.as_deref())
    } else {
        inbox_mute::unmute(&db)
    }
}

/// Whether a Failure-report pipeline's due reports are triaged first (ADR 047).
#[tauri::command]
fn set_pipeline_triage(
    state: State<'_, AppState>,
    id: String,
    value: String,
) -> Result<(), String> {
    let value = pipeline_triage::TriageSetting::parse(&value)?;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipeline_triage::set_triage(&db, &id, value)
}

/// The cap on automatic triages per rolling 24 hours (ADR 047).
#[tauri::command]
fn set_pipeline_triage_cap(state: State<'_, AppState>, value: i64) -> Result<i64, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipeline_triage::set_cap(&db, value)
}

/// Triage now (ADR 047): a headless triage of a run notification, a report or
/// a pipeline's current failures; returns its id. It runs in the background.
#[tauri::command]
fn triage_pipeline_now(state: State<'_, AppState>, source: String) -> Result<String, String> {
    let id = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        pipeline_triage::begin_now(&db, &source, &pipeline_digest::Clock::system())?
    };
    pipeline_triage::start(&id);
    Ok(id)
}

/// Open in new workstream (ADR 047): makes (once) the workstream on a
/// triage's worktree, or standalone at home; the app adds the tile resuming
/// its session.
#[tauri::command]
fn open_triage_workstream(
    state: State<'_, AppState>,
    id: String,
) -> Result<pipeline_triage::Opened, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipeline_triage::open_workstream(&db, &id, &pipeline_investigate::home_dir())
}

/// Sets a Failure-report pipeline's schedule (ADR 047).
#[tauri::command]
fn set_pipeline_report_schedule(
    state: State<'_, AppState>,
    id: String,
    schedule: String,
) -> Result<(), String> {
    let schedule = pipeline_digest::Schedule::parse(&schedule)?;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipeline_digest::set_schedule(&db, &id, &schedule)
}

#[tauri::command]
fn remove_pipeline_watch(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipeline_inbox::remove(&db, &id)
}

#[tauri::command]
fn reset_pr_inbox_mutes(state: State<'_, AppState>) -> Result<usize, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pr_inbox::reset_mutes(&db)
}

#[tauri::command]
fn create_project(
    state: State<'_, AppState>,
    name: String,
    directory: String,
    color: Option<String>,
) -> Result<Project, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let ts = now();
    let c = color.unwrap_or_else(|| "#89b4fa".into());
    let db = state.db.lock().unwrap();

    // Auto-detect git remote
    let git_remote = detect_git_remote(&directory);

    db.execute(
        "INSERT INTO projects (id, name, directory, git_remote, color, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        (&id, &name, &directory, &git_remote, &c, &ts),
    )
    .map_err(|e| format!("DB error: {e}"))?;

    Ok(Project {
        id,
        name,
        directory,
        git_remote,
        color: c,
        copilot_command: None,
        archived: false,
        created_at: ts.clone(),
        updated_at: ts,
    })
}

#[tauri::command]
fn list_projects(state: State<'_, AppState>) -> Result<Vec<Project>, String> {
    let db = state.db.lock().unwrap();
    read_projects(&db)
}

/// Read every project. Shared so callers that already hold the DB lock (e.g.
/// `change_workstream_worktree`) do not duplicate the column list.
fn read_projects(db: &Connection) -> Result<Vec<Project>, String> {
    let mut stmt = db
        .prepare("SELECT id, name, directory, git_remote, color, copilot_command, archived, created_at, updated_at FROM projects ORDER BY name")
        .map_err(|e| format!("DB error: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(Project {
                id: row.get(0)?,
                name: row.get(1)?,
                directory: row.get(2)?,
                git_remote: row.get(3)?,
                color: row.get(4)?,
                copilot_command: row.get(5)?,
                archived: row.get::<_, i64>(6)? != 0,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })
        .map_err(|e| format!("DB error: {e}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("DB error: {e}"))
}

#[tauri::command]
fn update_project(
    state: State<'_, AppState>,
    id: String,
    name: Option<String>,
    color: Option<String>,
    copilot_command: Option<String>,
    archived: Option<bool>,
) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    let ts = now();
    if let Some(n) = name {
        db.execute(
            "UPDATE projects SET name = ?1, updated_at = ?2 WHERE id = ?3",
            (&n, &ts, &id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    if let Some(c) = color {
        db.execute(
            "UPDATE projects SET color = ?1, updated_at = ?2 WHERE id = ?3",
            (&c, &ts, &id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    // Per-project Copilot command override. An empty/whitespace value clears the
    // override (stores NULL = inherit the global command); a non-empty value is
    // stored trimmed. Omitted (None) leaves the current value untouched.
    if let Some(cmd) = copilot_command {
        let trimmed = cmd.trim();
        let value: Option<&str> = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        };
        db.execute(
            "UPDATE projects SET copilot_command = ?1, updated_at = ?2 WHERE id = ?3",
            (value, &ts, &id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    if let Some(value) = archived {
        db.execute(
            "UPDATE projects SET archived = ?1, updated_at = ?2 WHERE id = ?3",
            (value, &ts, &id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn delete_project(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    // Unlink workstreams first (don't delete them)
    db.execute(
        "UPDATE workstreams SET project_id = NULL WHERE project_id = ?1",
        [&id],
    )
    .map_err(|e| format!("DB error: {e}"))?;
    db.execute("DELETE FROM projects WHERE id = ?1", [&id])
        .map_err(|e| format!("DB error: {e}"))?;
    Ok(())
}

/// Detect git remote URL from a directory
fn detect_git_remote(directory: &str) -> Option<String> {
    let git_config = std::path::Path::new(directory).join(".git").join("config");
    let content = std::fs::read_to_string(git_config).ok()?;
    // Simple parse: find [remote "origin"] section and extract url
    let mut in_origin = false;
    for line in content.lines() {
        if line.trim() == "[remote \"origin\"]" {
            in_origin = true;
            continue;
        }
        if in_origin {
            if line.starts_with('[') {
                break;
            }
            if let Some(url) = line.trim().strip_prefix("url = ") {
                return Some(url.to_string());
            }
        }
    }
    None
}

// ── Workstream Commands ────────────────────────────────────────────────

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn create_workstream(
    state: State<'_, AppState>,
    name: String,
    directory: Option<String>,
    description: Option<String>,
    project_id: Option<String>,
    workstream_type: Option<String>,
    worktree_branch: Option<String>,
    topic_id: Option<String>,
) -> Result<Workstream, String> {
    let db = state.db.lock().unwrap();
    insert_workstream(
        &db,
        NewWorkstream {
            name,
            directory,
            description,
            project_id,
            workstream_type,
            worktree_branch,
            // A workstream made through the UI has no creating session, and that
            // absence is meaningful: scope checks treat it as nobody's.
            created_by_session: None,
            topic_id,
            parent_id: None,
        },
    )
}

/// What it takes to create a workstream, independent of who is asking.
pub struct NewWorkstream {
    pub name: String,
    pub directory: Option<String>,
    pub description: Option<String>,
    pub project_id: Option<String>,
    pub workstream_type: Option<String>,
    pub worktree_branch: Option<String>,
    pub created_by_session: Option<String>,
    /// The topic to join; without one the database makes it its own.
    pub topic_id: Option<String>,
    pub parent_id: Option<String>,
}

/// Creates a workstream and its default layout.
///
/// Shared by the UI command and the agent registry so the two cannot drift: a
/// workstream made by an agent gets the same layout row, the same defaults and
/// the same shape as one made by a person.
pub fn insert_workstream(db: &Connection, input: NewWorkstream) -> Result<Workstream, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let ts = now();

    db.execute(
        "INSERT INTO workstreams (id, name, description, directory, status, project_id, workstream_type,
            worktree_branch, created_by_session, topic_id, parent_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
        rusqlite::params![
            id,
            input.name,
            input.description,
            input.directory,
            input.project_id,
            input.workstream_type.as_deref().unwrap_or("standalone"),
            input.worktree_branch,
            input.created_by_session,
            input.topic_id,
            input.parent_id,
            ts,
        ],
    )
    .map_err(|e| format!("DB error: {e}"))?;
    if let (Some(topic), Some(project)) = (&input.topic_id, &input.project_id) {
        topics::add_repo(db, topic, project)?;
    }

    db.execute(
        "INSERT INTO workstream_layouts (workstream_id, layout_mode, tile_order_json, updated_at)
         VALUES (?1, 'adaptive', '[]', ?2)",
        (&id, &ts),
    )
    .map_err(|e| format!("DB error: {e}"))?;

    get_workstream_by_id(db, &id)
}

#[tauri::command]
fn list_workstreams(state: State<'_, AppState>) -> Result<Vec<Workstream>, String> {
    let db = state.db.lock().unwrap();
    let mut stmt = db
        .prepare(
            "SELECT id, name, description, directory, git_repo, git_branch, status,
                    project_id, workstream_type, worktree_branch, created_at, updated_at,
                    topic_id, is_loaded, parent_id, outcome, mode
             FROM workstreams ORDER BY created_at ASC",
        )
        .map_err(|e| format!("DB error: {e}"))?;

    let rows = stmt
        .query_map([], workstream_from_row)
        .map_err(|e| format!("DB error: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("DB error: {e}"))
}

/// Record whether a workstream is currently open.
///
/// Deliberately does **not** bump `updated_at`: opening a window is
/// bookkeeping about the app, not an edit to the workstream, and letting it
/// move the timestamp would reorder every "recently touched" view for no
/// reason the user would recognise.
fn set_loaded(db: &Connection, id: &str, loaded: bool) -> Result<(), String> {
    db.execute(
        "UPDATE workstreams SET is_loaded = ?1 WHERE id = ?2",
        (if loaded { 1 } else { 0 }, id),
    )
    .map_err(|e| format!("DB error: {e}"))?;
    Ok(())
}

/// Persist the open/closed state of a workstream so the set survives a restart.
#[tauri::command]
fn set_workstream_loaded(
    state: State<'_, AppState>,
    id: String,
    loaded: bool,
) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    set_loaded(&db, &id, loaded)
}

#[tauri::command]
fn update_workstream(
    state: State<'_, AppState>,
    id: String,
    name: Option<String>,
    status: Option<String>,
    description: Option<String>,
) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    let ts = now();
    if let Some(n) = name {
        db.execute(
            "UPDATE workstreams SET name = ?1, updated_at = ?2 WHERE id = ?3",
            (&n, &ts, &id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    if let Some(s) = status {
        db.execute(
            "UPDATE workstreams SET status = ?1, updated_at = ?2 WHERE id = ?3",
            (&s, &ts, &id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
        // Archiving pauses its schedules (ADR 044); unarchiving leaves them paused.
        if s == "archived" {
            periodic_schedules::pause_workstream(&db, &id)?;
        }
    }
    if let Some(d) = description {
        db.execute(
            "UPDATE workstreams SET description = ?1, updated_at = ?2 WHERE id = ?3",
            (&d, &ts, &id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn delete_workstream(state: State<'_, AppState>, id: String) -> Result<(), String> {
    // Close any active PTYs for this workstream's tiles
    let db = state.db.lock().unwrap();
    let mut stmt = db
        .prepare("SELECT id FROM tiles WHERE workstream_id = ?1 AND tile_type = 'terminal'")
        .map_err(|e| format!("DB error: {e}"))?;
    let tile_ids: Vec<String> = stmt
        .query_map([&id], |row| row.get(0))
        .map_err(|e| format!("DB error: {e}"))?
        .filter_map(|r| r.ok())
        .collect();
    drop(stmt);

    for tid in &tile_ids {
        state.pty.close(tid)?;
    }

    // Revoke every tile's identity, not just the terminals closed above. The
    // query there filters tile_type = 'terminal', but it is the *session* tiles
    // that hold tokens -- and a token outliving its workstream would let a
    // surviving process keep acting on other workstreams that tile created,
    // since created_by_session is plain text and does not cascade.
    {
        let mut all_tiles = db
            .prepare("SELECT id FROM tiles WHERE workstream_id = ?1")
            .map_err(|e| format!("DB error: {e}"))?;
        let every_tile: Vec<String> = all_tiles
            .query_map([&id], |row| row.get(0))
            .map_err(|e| format!("DB error: {e}"))?
            .filter_map(|r| r.ok())
            .collect();
        drop(all_tiles);
        // Its Diagram tiles' generations stop, under the same DB lock.
        diagram_image::cancel_tiles(&diagram_image::jobs(), &every_tile);
        for tid in &every_tile {
            state.agent_identities.forget_tile(tid);
        }
    }

    db.execute("DELETE FROM workstreams WHERE id = ?1", [&id])
        .map_err(|e| format!("DB error: {e}"))?;
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn change_workstream_worktree(
    app: AppHandle,
    state: State<'_, AppState>,
    ws_id: String,
    mode: String,
    directory: Option<String>,
    branch_name: Option<String>,
    folder_name: Option<String>,
    pull_base_first: Option<bool>,
) -> Result<ChangeWorktreeResult, String> {
    // `project_id`/`git_repo` are Some only when the mode can change repo.
    let (final_dir, final_branch, new_project_id, new_git_repo) = match mode.as_str() {
        "switch_existing" => {
            let dir = directory.ok_or("directory is required for switch_existing")?;
            if !std::path::Path::new(&dir).exists() {
                return Err(format!("Directory does not exist: {dir}"));
            }
            let info = detect_worktree_info(dir.clone())?;

            // The chosen directory may belong to a DIFFERENT repo than the
            // workstream currently points at -- switching repo is the same
            // gesture as switching worktree. Resolve it here so the repo move
            // is committed in the same transaction as the directory move; a
            // workstream whose directory and project_id disagree would show
            // the wrong repo colour and spawn tiles against the wrong root.
            let (resolved, had_repo) = {
                let db = state.db.lock().unwrap();
                let projects = read_projects(&db)?;
                let hit = resolve_project_for_repo(
                    &projects,
                    info.parent_repo_path.as_deref(),
                    info.git_remote.as_deref(),
                )
                .map(|p| p.id.clone());
                let had_repo = get_workstream_by_id(&db, &ws_id)?.project_id.is_some();
                (hit, had_repo)
            };
            match resolved {
                Some(project_id) => (dir, info.branch, Some(project_id), info.git_remote),
                // Refuse rather than importing: silently creating a project row
                // would turn a mistyped path into a stray repo. Only when there
                // is a binding to lose, though -- a workstream created without a
                // repo could always switch freely, and blocking that would be a
                // regression unrelated to changing repo.
                None if had_repo => {
                    return Err(format!(
                        "{dir} is not part of any repo Workstreams knows about — import the repo first, then switch to it"
                    ))
                }
                None => (dir, info.branch, None, None),
            }
        }
        "create_new" => {
            let branch = branch_name.ok_or("branch_name is required for create_new")?;
            let current_dir = {
                let db = state.db.lock().unwrap();
                get_workstream_by_id(&db, &ws_id)?
                    .directory
                    .ok_or("workstream has no directory, cannot create worktree")?
            };
            let info = detect_worktree_info(current_dir.clone())?;
            let repo_root = if info.is_worktree {
                info.parent_repo_path
                    .ok_or("worktree parent repo path was not detected")?
            } else if std::path::Path::new(&current_dir).join(".git").is_dir() {
                current_dir
            } else {
                return Err("workstream is not in a git repo, cannot create worktree".into());
            };
            let created_dir = create_worktree_inner(
                &app,
                &ws_id,
                &repo_root,
                &branch,
                folder_name.as_deref(),
                pull_base_first.unwrap_or(false),
            )?;
            // create_new branches from the workstream's existing repo, so the
            // repo cannot change here.
            (created_dir, Some(branch), None, None)
        }
        _ => return Err(format!("Unknown worktree change mode: {mode}")),
    };

    let ts = now();
    let mut db = state.db.lock().unwrap();
    let tx = db.transaction().map_err(|e| format!("DB error: {e}"))?;
    tx.execute(
        "UPDATE workstreams SET directory = ?1, worktree_branch = ?2, updated_at = ?3 WHERE id = ?4",
        (&final_dir, &final_branch, &ts, &ws_id),
    )
    .map_err(|e| format!("DB error: {e}"))?;

    // Same transaction as the directory move: a committed directory with a
    // stale project_id would render the wrong repo colour and group the
    // workstream under a repo it no longer lives in.
    if let Some(project_id) = &new_project_id {
        tx.execute(
            "UPDATE workstreams SET project_id = ?1, git_repo = ?2 WHERE id = ?3",
            (project_id, &new_git_repo, &ws_id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }

    let tile_rows: Vec<(String, String, String)> = {
        let mut stmt = tx
            .prepare(
                "SELECT id, tile_type, config_json FROM tiles
                 WHERE workstream_id = ?1 AND tile_type IN ('terminal','copilot_session')",
            )
            .map_err(|e| format!("DB error: {e}"))?;
        let rows = stmt
            .query_map([&ws_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| format!("DB error: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("DB error: {e}"))?;
        rows
    };

    let mut affected_tile_ids = Vec::new();
    for (tile_id, tile_type, config_json) in tile_rows {
        let rewritten = rewrite_tile_cwd(&config_json, &tile_type, &final_dir)?;
        tx.execute(
            "UPDATE tiles SET config_json = ?1, updated_at = ?2 WHERE id = ?3",
            (&rewritten, &ts, &tile_id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
        affected_tile_ids.push(tile_id);
    }

    tx.commit().map_err(|e| format!("DB error: {e}"))?;
    let workstream = get_workstream_by_id(&db, &ws_id)?;
    Ok(ChangeWorktreeResult {
        workstream,
        affected_tile_ids,
    })
}

// ── Tile Commands ──────────────────────────────────────────────────────

#[tauri::command]
fn create_tile(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
    tile_type: String,
    title: Option<String>,
    config_json: Option<String>,
) -> Result<Tile, String> {
    let tile = {
        let db = state.db.lock().unwrap();
        insert_tile(&db, &workstream_id, &tile_type, title, config_json)?
    };
    let _ = app.emit("tile-created", &tile);
    Ok(tile)
}

/// Inserts a tile and appends it to the workstream's layout order.
///
/// Shared with the agent registry so a workstream an agent creates is furnished
/// the same way the UI furnishes one -- a pinned session tile that is actually
/// in the layout, rather than a workstream that opens empty.
pub fn insert_tile(
    db: &Connection,
    workstream_id: &str,
    tile_type: &str,
    title: Option<String>,
    config_json: Option<String>,
) -> Result<Tile, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let ts = now();
    let config = config_json.unwrap_or_else(|| "{}".into());

    db.execute(
        "INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        (&id, &workstream_id, &tile_type, &title, &config, &ts),
    )
    .map_err(|e| format!("DB error: {e}"))?;

    // Add to layout tile order
    let mut order: Vec<String> = {
        let order_json: String = db
            .query_row(
                "SELECT tile_order_json FROM workstream_layouts WHERE workstream_id = ?1",
                [workstream_id],
                |row| row.get(0),
            )
            .unwrap_or_else(|_| "[]".into());
        serde_json::from_str(&order_json).unwrap_or_default()
    };
    order.push(id.clone());
    let new_order = serde_json::to_string(&order).unwrap();
    db.execute(
        "UPDATE workstream_layouts SET tile_order_json = ?1, updated_at = ?2 WHERE workstream_id = ?3",
        (&new_order, &ts, workstream_id),
    )
    .map_err(|e| format!("DB error: {e}"))?;

    Ok(Tile {
        id,
        workstream_id: workstream_id.to_string(),
        tile_type: tile_type.to_string(),
        title,
        config_json: config,
        created_at: ts.clone(),
        updated_at: ts,
    })
}

#[tauri::command]
fn list_tiles(state: State<'_, AppState>, workstream_id: String) -> Result<Vec<Tile>, String> {
    let db = state.db.lock().unwrap();
    let mut stmt = db
        .prepare(
            "SELECT id, workstream_id, tile_type, title, config_json, created_at, updated_at
             FROM tiles WHERE workstream_id = ?1",
        )
        .map_err(|e| format!("DB error: {e}"))?;

    let rows = stmt
        .query_map([&workstream_id], |row| {
            Ok(Tile {
                id: row.get(0)?,
                workstream_id: row.get(1)?,
                tile_type: row.get(2)?,
                title: row.get(3)?,
                config_json: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })
        .map_err(|e| format!("DB error: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("DB error: {e}"))
}

#[tauri::command]
fn delete_tile(state: State<'_, AppState>, tile_id: String) -> Result<(), String> {
    state.pty.close(&tile_id)?;
    state.periodic_runs.kill_tile(&tile_id);
    // Revoke the tile's identity as it goes. A token copied out of the
    // environment would otherwise keep working until the app exits, letting a
    // leftover process act as a tile that no longer exists.
    state.agent_identities.forget_tile(&tile_id);
    let db = state.db.lock().unwrap();
    // Under the DB lock, as generations start under it (ADR 048).
    diagram_image::cancel_tiles(&diagram_image::jobs(), std::slice::from_ref(&tile_id));
    remove_tile_row(&db, &tile_id)
}

/// Deletes a tile's row (its schedule and runs go with it) and takes it out
/// of its workstream's layout order.
pub fn remove_tile_row(db: &Connection, tile_id: &str) -> Result<(), String> {
    let tile_id = tile_id.to_string();
    let ws_id: Option<String> = db
        .query_row(
            "SELECT workstream_id FROM tiles WHERE id = ?1",
            [&tile_id],
            |row| row.get(0),
        )
        .ok();

    db.execute("DELETE FROM tiles WHERE id = ?1", [&tile_id])
        .map_err(|e| format!("DB error: {e}"))?;

    if let Some(ws_id) = ws_id {
        let ts = now();
        let order_json: String = db
            .query_row(
                "SELECT tile_order_json FROM workstream_layouts WHERE workstream_id = ?1",
                [&ws_id],
                |row| row.get(0),
            )
            .unwrap_or_else(|_| "[]".into());
        let mut order: Vec<String> = serde_json::from_str(&order_json).unwrap_or_default();
        order.retain(|id| id != &tile_id);
        let new_order = serde_json::to_string(&order).unwrap();
        db.execute(
            "UPDATE workstream_layouts SET tile_order_json = ?1, updated_at = ?2 WHERE workstream_id = ?3",
            (&new_order, &ts, &ws_id),
        )
        .ok();
    }

    Ok(())
}

#[tauri::command]
fn update_tile_config(
    state: State<'_, AppState>,
    tile_id: String,
    config_json: String,
    title: Option<String>,
) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    let ts = now();
    db.execute(
        "UPDATE tiles SET config_json = ?1, updated_at = ?2 WHERE id = ?3",
        (&config_json, &ts, &tile_id),
    )
    .map_err(|e| format!("DB error: {e}"))?;
    if let Some(t) = title {
        db.execute("UPDATE tiles SET title = ?1 WHERE id = ?2", (&t, &tile_id))
            .map_err(|e| format!("DB error: {e}"))?;
    }
    Ok(())
}

// ── Layout Commands ────────────────────────────────────────────────────

#[tauri::command]
fn get_layout(
    state: State<'_, AppState>,
    workstream_id: String,
) -> Result<WorkstreamLayout, String> {
    let db = state.db.lock().unwrap();
    db.query_row(
        "SELECT workstream_id, layout_mode, focused_tile_id, fullscreen_tile_id, tile_order_json, updated_at
         FROM workstream_layouts WHERE workstream_id = ?1",
        [&workstream_id],
        |row| {
            Ok(WorkstreamLayout {
                workstream_id: row.get(0)?,
                layout_mode: row.get(1)?,
                focused_tile_id: row.get(2)?,
                fullscreen_tile_id: row.get(3)?,
                tile_order_json: row.get(4)?,
                updated_at: row.get(5)?,
            })
        },
    )
    .map_err(|e| format!("DB error: {e}"))
}

#[tauri::command]
fn update_layout(
    state: State<'_, AppState>,
    workstream_id: String,
    focused_tile_id: Option<String>,
    fullscreen_tile_id: Option<String>,
    tile_order_json: Option<String>,
) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    let ts = now();
    // Ensure a layout row exists for this workstream — protects against
    // workstreams created outside create_workstream (e.g. seeded directly
    // into the DB). Without this, all UPDATE statements below silently
    // no-op and tile order is never persisted.
    db.execute(
        "INSERT OR IGNORE INTO workstream_layouts (workstream_id, layout_mode, tile_order_json, updated_at)
         VALUES (?1, 'adaptive', '[]', ?2)",
        (&workstream_id, &ts),
    )
    .map_err(|e| format!("DB error: {e}"))?;
    if let Some(f) = &focused_tile_id {
        db.execute(
            "UPDATE workstream_layouts SET focused_tile_id = ?1, updated_at = ?2 WHERE workstream_id = ?3",
            (f, &ts, &workstream_id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    if let Some(f) = &fullscreen_tile_id {
        let val: Option<&str> = if f.is_empty() { None } else { Some(f) };
        db.execute(
            "UPDATE workstream_layouts SET fullscreen_tile_id = ?1, updated_at = ?2 WHERE workstream_id = ?3",
            (&val, &ts, &workstream_id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    if let Some(o) = &tile_order_json {
        db.execute(
            "UPDATE workstream_layouts SET tile_order_json = ?1, updated_at = ?2 WHERE workstream_id = ?3",
            (o, &ts, &workstream_id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    }
    Ok(())
}

// ── PTY Commands ───────────────────────────────────────────────────────

/// Builds a HashMap of env vars to inject into PTY-spawned child processes
/// so skills can detect which workstream they belong to and connect back to
/// the Tauri command bridge.
///
/// Looks up the workstream id from the tile via the DB. Returns None if the
/// tile is not found — terminals can still spawn, the env var just won't
/// be present (matches dev behavior before this was added).
/// Answers one request from an agent.
///
/// Identity is resolved from the presented token before anything else runs, so
/// a handler is never reachable without one and can never be handed an identity
/// through its parameters.
/// Real provisioning for agent commands, on the app's own git code path.
///
/// Holds an `AppHandle` so worktree creation emits the same `worktree-progress`
/// events the UI shows; an agent-provisioned worktree is therefore visible in
/// the app while it runs, not just after it lands.
struct AppProvisioner {
    app: AppHandle,
}

impl agent_registry::Provisioner for AppProvisioner {
    fn derive_worktree_path(
        &self,
        project_directory: &str,
        branch: &str,
    ) -> Result<agent_registry::DerivedWorktree, String> {
        let derived = derive_worktree_path(project_directory.to_string(), branch.to_string())?;
        Ok(agent_registry::DerivedWorktree {
            path: derived.path,
            exists: derived.exists,
        })
    }

    fn create_worktree(
        &self,
        project_directory: &str,
        branch: &str,
        base_branch: Option<&str>,
    ) -> Result<String, String> {
        // Synchronous, unlike the UI's fire-and-forget command: the agent is
        // blocking on the answer, and telling it "created" before git has run
        // is what produced a workstream pointing at a directory that did not
        // exist. Pull the base first so a new branch starts from the real tip.
        // A base on origin (an investigation's) was just fetched; pulling it
        // as a local branch would fail and only add a request.
        let pull = !base_branch.is_some_and(|b| b.starts_with("origin/"));
        create_worktree_inner(
            &self.app,
            "agent",
            project_directory,
            branch,
            base_branch,
            pull,
        )
    }

    fn create_fresh_worktree(
        &self,
        project_directory: &str,
        branch: &str,
        base_commit: &str,
    ) -> Result<String, String> {
        create_fresh_worktree_git(project_directory, branch, base_commit)
    }

    fn branch_exists(&self, project_directory: &str, branch: &str) -> bool {
        local_branch_exists(project_directory, branch)
            || remote_branch_ref(project_directory, branch).is_some()
    }

    fn resolve_commit(&self, directory: &str, rev: &str) -> Option<String> {
        git_cmd()
            .args(["rev-parse", "--verify", &format!("{rev}^{{commit}}")])
            .current_dir(directory)
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|sha| !sha.is_empty())
    }

    fn uncommitted_files(&self, directory: &str) -> usize {
        git_cmd()
            .args(["status", "--porcelain"])
            .current_dir(directory)
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).lines().count())
            .unwrap_or(0)
    }

    fn remove_unchanged_worktree(
        &self,
        project_directory: &str,
        path: &str,
        branch: &str,
        commit: &str,
    ) -> Result<(), String> {
        remove_unchanged_worktree_git(project_directory, path, branch, commit)
    }

    fn delete_branch_at(&self, project_directory: &str, branch: &str, commit: &str) {
        // `update-ref -d` with the old value: a branch that moved is kept.
        let _ = git_cmd()
            .args(["update-ref", "-d", &format!("refs/heads/{branch}"), commit])
            .current_dir(project_directory)
            .output();
    }

    fn default_branch(&self, project_directory: &str) -> Option<String> {
        detect_default_remote_branch(project_directory)
            .or_else(|| detect_local_default_branch(project_directory))
    }

    fn rollback_worktree(
        &self,
        project_directory: &str,
        path: &str,
        branch: &str,
    ) -> Result<(), String> {
        rollback_worktree_inner(project_directory, path, branch)
    }

    fn fetch_branch(&self, project_directory: &str, branch: &str) -> Result<(), String> {
        fetch_branch_inner(project_directory, branch)
    }
}

fn remove_unchanged_worktree_git(
    project_directory: &str,
    path: &str,
    branch: &str,
    commit: &str,
) -> Result<(), String> {
    let git = |directory: &str, args: &[&str]| -> Result<String, String> {
        let out = git_cmd()
            .args(args)
            .current_dir(directory)
            .output()
            .map_err(|e| format!("git {} failed: {e}", args[0]))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    };
    // `git worktree remove` would delete ignored files, such as an `.env`.
    let files = git(
        path,
        &[
            "status",
            "--porcelain",
            "--ignored",
            "--untracked-files=all",
        ],
    )?;
    if !files.is_empty()
        || git(path, &["symbolic-ref", "--short", "HEAD"])? != branch
        || git(path, &["rev-parse", "HEAD"])? != commit
    {
        return Err("Something changed in it.".into());
    }
    git(project_directory, &["worktree", "remove", path]).map(|_| ())
}

/// Removes a worktree an investigation made but won't use, and its branch
/// only when the branch has no commits that aren't on a remote (ADR 045).
fn rollback_worktree_inner(
    project_directory: &str,
    path: &str,
    branch: &str,
) -> Result<(), String> {
    let git = |args: &[&str]| {
        git_cmd()
            .args(args)
            .current_dir(project_directory)
            .output()
            .map_err(|e| format!("git {} failed: {e}", args[0]))
    };
    let removed = git(&["worktree", "remove", "--force", path])?;
    if !removed.status.success() {
        return Err(format!(
            "git worktree remove failed: {}",
            String::from_utf8_lossy(&removed.stderr).trim()
        ));
    }
    // Only a branch we made that has no commits of its own goes.
    let own = git(&["rev-list", "--count", branch, "--not", "--remotes"])?;
    if own.status.success() && String::from_utf8_lossy(&own.stdout).trim() == "0" {
        git(&["branch", "-D", branch])?;
    }
    Ok(())
}

fn fetch_branch_inner(project_directory: &str, branch: &str) -> Result<(), String> {
    // An explicit refspec: a single-branch clone's fetch mapping would
    // otherwise update only FETCH_HEAD, leaving origin/<branch> stale.
    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    let out = git_cmd()
        .args(["fetch", "origin", &refspec])
        .current_dir(project_directory)
        .output()
        .map_err(|e| format!("git fetch failed: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!(
            "git fetch origin {branch} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

#[cfg(unix)]
fn serve_agent_request(
    app: &AppHandle,
    db: &Arc<Mutex<Connection>>,
    identities: &agent_registry::IdentityRegistry,
    pair_cli: &pair_pilot::CliRelay,
    request: agent_socket::AgentRequest,
) -> agent_socket::AgentResponse {
    // Resolve, but do not fail yet: a connectivity check must answer even when
    // the identity is missing or stale. Keep the resolution error so that when a
    // command *does* need identity, the caller learns which of the two it was —
    // "never had one" and "the app forgot you" have different fixes.
    let resolved = identities.resolve(request.token.as_deref());
    let requires_identity = agent_registry::find(&request.cmd)
        .map(|command| command.requires_identity)
        .unwrap_or(false);
    let caller = match (resolved, requires_identity) {
        (Ok(caller), _) => Some(caller),
        (Err(error), true) => return agent_socket::AgentResponse::failed(error),
        (Err(_), false) => None,
    };

    // Copying a conversation or making a worktree takes seconds, so those
    // commands take the lock themselves, only while they need it.
    if let Some(result) = agent_registry::dispatch_unlocked(
        &request,
        db,
        caller.as_ref(),
        &AppProvisioner { app: app.clone() },
    ) {
        if let Ok(conn) = db.lock() {
            agent_registry::log_command(
                &conn,
                &request.cmd,
                caller.as_ref(),
                &request.params,
                &result,
                0,
            );
        }
        if let Some(change) = result.as_ref().ok().and_then(|o| o.change.as_ref()) {
            let _ = app.emit("state-changed", change);
        }
        let _ = app.emit("agent-asks", ());
        return agent_registry::respond(result);
    }

    // File reads and image decoding happen before the app-wide lock.
    let prepared = agent_registry::prepare(&request);
    let Ok(conn) = db.lock() else {
        return agent_socket::AgentResponse::failed(agent_socket::AgentError::new(
            "APP_BUSY",
            "The app's database is temporarily unavailable",
            "Retry in a moment.",
        ));
    };
    let started = std::time::Instant::now();
    let result = agent_registry::dispatch(
        &request,
        &agent_registry::CommandContext {
            db: &conn,
            caller: caller.as_ref(),
            provisioner: Some(&AppProvisioner { app: app.clone() }),
            pipelines: Some(&pipeline_inbox::AdoResolver),
            planning: Some(&ado_planning::AdoPlanning),
            prepared: Some(&prepared),
        },
    );
    agent_registry::log_command(
        &conn,
        &request.cmd,
        caller.as_ref(),
        &request.params,
        &result,
        started.elapsed().as_millis(),
    );

    // pair.* is answered by the Pair Pilot tile itself, after the lock is
    // released: the tile may need the database to answer (ADR 051).
    drop(conn);
    let result = agent_registry::complete_pair_relay(result, Some(pair_cli));

    // Tell the UI something moved. Without this an agent's write stays
    // invisible until the user happens to click something, because the app
    // listens for one event and polls only loop summaries.
    if let Ok(outcome) = &result {
        if let Some(change) = &outcome.change {
            let _ = app.emit("state-changed", change);
        }
    }
    agent_registry::respond(result)
}

fn build_workstream_env(
    state: &State<'_, AppState>,
    tile_id: &str,
) -> Option<std::collections::HashMap<String, String>> {
    let db = state.db.lock().ok()?;
    workstream_env_from_db(&db, tile_id, &state.agent_identities)
}

/// Pure helper: builds the env-var map from a DB connection + tile id.
/// Returns None when the tile is unknown.
// `identities` and the token id are only read on Unix, where the agent socket
// exists. Silence the unused warnings on other platforms rather than splitting
// the function in two.
#[cfg_attr(not(unix), allow(unused_variables))]
fn workstream_env_from_db(
    db: &rusqlite::Connection,
    tile_id: &str,
    identities: &agent_registry::IdentityRegistry,
) -> Option<std::collections::HashMap<String, String>> {
    let ws_id: String = db
        .query_row(
            "SELECT workstream_id FROM tiles WHERE id = ?1",
            [tile_id],
            |row| row.get(0),
        )
        .ok()?;
    #[cfg_attr(not(unix), allow(unused_variables))]
    let ws_id_for_token = ws_id.clone();
    let mut env = std::collections::HashMap::new();
    env.insert("WORKSTREAMS_ACTIVE_WS".to_string(), ws_id);
    env.insert("WORKSTREAMS_ACTIVE_TILE".to_string(), tile_id.to_string());
    // Points the agent CLI at *this* instance. Injecting per session rather than
    // relying on a well-known path is what keeps two running apps from stealing
    // each other's sessions, and it means a session started outside Workstreams
    // simply has no way in.
    #[cfg(unix)]
    env.insert(
        agent_socket::SOCKET_ENV_VAR.to_string(),
        agent_socket::resolve_socket_path()
            .to_string_lossy()
            .into_owned(),
    );
    // One socket serves every session of this instance, so the socket alone
    // cannot say who is calling. The token can: the app mints it here and keeps
    // the mapping, which is why a request presents an identity instead of
    // naming one.
    #[cfg(unix)]
    env.insert(
        agent_registry::TOKEN_ENV_VAR.to_string(),
        identities.issue(tile_id, &ws_id_for_token),
    );
    Some(env)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn spawn_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    tile_id: String,
    cwd: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    rows: Option<u16>,
    cols: Option<u16>,
) -> Result<Option<u32>, String> {
    let env = build_workstream_env(&state, &tile_id);
    state.pty.spawn(
        &app,
        &tile_id,
        &cwd,
        command.as_deref(),
        args,
        rows.unwrap_or(30),
        cols.unwrap_or(120),
        env,
    )
}

/// The session a Copilot process opens.
enum Target<'a> {
    Resume(&'a str),
    /// A new session with an id chosen by us.
    New(&'a str),
    Unnamed,
}

/// Program and argv for a Copilot session tile.
///
/// The command template is whitespace-split (it is a setting, not user text).
/// An initial prompt is appended as `-i <prompt>`, a single argv entry, so it
/// never passes through a shell or gets split.
fn copilot_launch(
    command: Option<&str>,
    target: Target,
    initial_prompt: Option<&str>,
) -> Result<(String, Vec<String>), String> {
    let template = command
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("agency copilot --yolo");
    let mut parts = template.split_whitespace();
    let program = parts
        .next()
        .ok_or("empty copilot command template")?
        .to_string();
    let mut args: Vec<String> = parts.map(|s| s.to_string()).collect();
    match target {
        Target::Resume(id) => args.push(format!("--resume={id}")),
        Target::New(id) => args.push(format!("--session-id={id}")),
        Target::Unnamed => {}
    }
    if let Some(prompt) = initial_prompt.filter(|p| !p.trim().is_empty()) {
        args.push("-i".to_string());
        args.push(prompt.to_string());
    }
    Ok((program, args))
}

/// Spawn a copilot session CLI and register a pending PID-based
/// correlation with the poller so it can find the resulting
/// `~/.copilot/session-state/<id>` directory by scanning `inuse.<pid>.lock`.
///
/// `command` (optional) is a full command line (e.g. `agency copilot --yolo`
/// or `copilot --yolo`). It is whitespace-split into program + args. When
/// `None`, the compiled-in default `agency copilot --yolo` is used so
/// existing callers keep working unchanged.
///
/// If `resume_session_id` is Some, the CLI is invoked with `--resume=<id>`.
/// `initial_prompt` (phone companion, ADR 033) is passed as `-i <prompt>`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn spawn_copilot_session(
    app: AppHandle,
    state: State<'_, AppState>,
    tile_id: String,
    cwd: String,
    resume_session_id: Option<String>,
    rows: Option<u16>,
    cols: Option<u16>,
    command: Option<String>,
    initial_prompt: Option<String>,
) -> Result<Option<u32>, String> {
    // The link check and the token are under one lock: a resume that read the
    // link before a re-link can't start (and get a token for) the old session.
    // An investigation tile runs the configured command as it is; the user
    // owns its permissions (ADR 045).
    // A first message kept for this session (ADR 063), whoever starts it. The
    // session's id is chosen here, so whether it arrived can always be told.
    let session = resume_session_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let session_dir = session_poller::session_state_dir(&session)?;
    let (env, delivery, linked) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        if let Some(session_id) = resume_session_id.as_deref() {
            companion_messages::check_resume_target(&db, &tile_id, session_id)?;
        }
        let delivery = match &initial_prompt {
            Some(_) => None,
            None => handoff::take_start_prompt(
                &db,
                &tile_id,
                &session,
                session_fork::history_size(&session_dir),
            )?,
        };
        let linked = match &delivery {
            Some(_) => session_link::link_found_session(&db, &tile_id, &session, None, &now())?,
            None => None,
        };
        (
            workstream_env_from_db(&db, &tile_id, &state.agent_identities),
            delivery,
            linked,
        )
    };
    if let Some(tile) = linked {
        let _ = app.emit("tile-updated", &tile);
    }
    // A session that never got a message may not exist yet, or can't be resumed.
    let target = match (&resume_session_id, &delivery) {
        (Some(id), Some(_)) if session_fork::has_message(&session_dir, 0) => Target::Resume(id),
        (_, Some(_)) => Target::New(&session),
        (Some(id), None) => Target::Resume(id),
        (None, None) => Target::Unnamed,
    };
    let (program, args) = copilot_launch(
        command.as_deref(),
        target,
        delivery
            .as_ref()
            .map(|d| d.prompt.as_str())
            .or(initial_prompt.as_deref()),
    )?;
    let pid = state.pty.spawn(
        &app,
        &tile_id,
        &cwd,
        Some(program.as_str()),
        Some(args),
        rows.unwrap_or(30),
        cols.unwrap_or(120),
        env,
    );
    let pid = match pid {
        Ok(pid) => pid,
        Err(error) => {
            // It never got its first message: keep it for the next start.
            if let (Some(delivery), Ok(db)) = (&delivery, state.db.lock()) {
                let _ = handoff::release_start_prompt(&db, delivery.claim);
            }
            topic_commands::fork_did_not_start(&app, &tile_id, &error);
            return Err(error);
        }
    };
    if let Some(delivery) = &delivery {
        topic_commands::watch_start_prompt(&app, delivery.claim, pid);
    }
    topic_commands::watch_fork(&app, &tile_id, pid);
    // Only register pending if we don't already know the session_id (resume
    // case has the id up front so the regular watch_with_id path is enough).
    if resume_session_id.is_none() {
        if let Some(p) = pid {
            state.session_poller.register_pending(&tile_id, p, &cwd);
        }
    }
    Ok(pid)
}

/// Before resuming a Copilot session, removes the lock files a dead CLI left
/// in its session folder. Otherwise the CLI asks, at start, whether to take
/// over a session "another CLI" is running, and waits for an answer.
#[tauri::command]
fn clear_stale_session_locks(session_id: String) -> Result<usize, String> {
    let dir = session_poller::session_state_dir(&session_id)?;
    Ok(session_poller::clear_stale_locks(&dir))
}

/// What switching a session between a session tile and Pair Pilot needs
/// (ADR 053): whether a turn is in flight, its live owners, its last model.
#[tauri::command]
fn session_handoff_state(session_id: String) -> Result<session_poller::HandoffState, String> {
    let dir = session_poller::session_state_dir(&session_id)?;
    Ok(session_poller::handoff_state(&dir))
}

/// Switches a Copilot session tile to a Pair Pilot tile or back, in place (ADR 053).
#[tauri::command]
fn switch_tile_type(
    state: State<'_, AppState>,
    tile_id: String,
    tile_type: String,
    config_json: String,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db::switch_tile_type(&db, &tile_id, &tile_type, &config_json, &now())
}

/// Turns a Copilot session has started and ended (ADR 044: a periodic run's
/// own turn is the first one after the cursor read before launching it).
#[tauri::command]
fn session_turn_state(session_id: String) -> Result<session_poller::TurnCursor, String> {
    let dir = session_poller::session_state_dir(&session_id)?;
    Ok(session_poller::turn_cursor(&dir))
}

#[tauri::command]
fn write_to_pty(state: State<'_, AppState>, tile_id: String, data: String) -> Result<(), String> {
    state.pty.write(&tile_id, data.as_bytes())
}

#[tauri::command]
fn resize_pty(
    state: State<'_, AppState>,
    tile_id: String,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    state.pty.resize(&tile_id, rows, cols)
}

#[tauri::command]
fn close_terminal(state: State<'_, AppState>, tile_id: String) -> Result<(), String> {
    // The process that held this tile's token is going away; the token should
    // go with it rather than outliving the session it names.
    state.agent_identities.forget_tile(&tile_id);
    state.pty.close(&tile_id)
}

// ── Scrollback Commands ────────────────────────────────────────────────

#[tauri::command]
fn save_scrollback(
    state: State<'_, AppState>,
    tile_id: String,
    scrollback: String,
) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    let ts = now();
    db.execute(
        "INSERT OR REPLACE INTO terminal_scrollback (tile_id, scrollback_blob, encoding, saved_at)
         VALUES (?1, ?2, 'plain', ?3)",
        (&tile_id, scrollback.as_bytes(), &ts),
    )
    .map_err(|e| format!("DB error: {e}"))?;
    Ok(())
}

#[tauri::command]
fn load_scrollback(state: State<'_, AppState>, tile_id: String) -> Result<Option<String>, String> {
    let db = state.db.lock().unwrap();
    let result: Result<Vec<u8>, _> = db.query_row(
        "SELECT scrollback_blob FROM terminal_scrollback WHERE tile_id = ?1",
        [&tile_id],
        |row| row.get(0),
    );
    match result {
        Ok(blob) => Ok(Some(String::from_utf8_lossy(&blob).to_string())),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(format!("DB error: {e}")),
    }
}

// ── Session Enrichment ─────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CopilotSessionInfo {
    pub session_id: String,
    pub cwd: Option<String>,
    pub repository: Option<String>,
    pub branch: Option<String>,
    pub summary: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

/// Read Copilot CLI session-store.db for enrichment data
#[tauri::command]
fn get_copilot_sessions(limit: Option<u32>) -> Result<Vec<CopilotSessionInfo>, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let db_path = home.join(".copilot").join("session-store.db");
    if !db_path.exists() {
        return Ok(vec![]);
    }

    let conn = Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Cannot read session-store.db: {e}"))?;

    let lim = limit.unwrap_or(50);
    let mut stmt = conn
        .prepare(
            "SELECT id, cwd, repository, branch, summary, created_at, updated_at
             FROM sessions ORDER BY updated_at DESC LIMIT ?1",
        )
        .map_err(|e| format!("Query error: {e}"))?;

    let rows = stmt
        .query_map([lim], |row| {
            Ok(CopilotSessionInfo {
                session_id: row.get(0)?,
                cwd: row.get(1)?,
                repository: row.get(2)?,
                branch: row.get(3)?,
                summary: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })
        .map_err(|e| format!("Query error: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Query error: {e}"))
}

/// Read a single Copilot CLI session's current info by id from
/// session-store.db. Returns None when the store or the session is
/// missing. Used to re-sync a linked session's (possibly renamed)
/// summary when a workstream is opened.
#[tauri::command]
fn get_copilot_session_by_id(session_id: String) -> Result<Option<CopilotSessionInfo>, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let db_path = home.join(".copilot").join("session-store.db");
    if !db_path.exists() {
        return Ok(None);
    }

    let conn = Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Cannot read session-store.db: {e}"))?;

    let result = conn.query_row(
        "SELECT id, cwd, repository, branch, summary, created_at, updated_at
         FROM sessions WHERE id = ?1",
        [&session_id],
        |row| {
            Ok(CopilotSessionInfo {
                session_id: row.get(0)?,
                cwd: row.get(1)?,
                repository: row.get(2)?,
                branch: row.get(3)?,
                summary: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        },
    );
    match result {
        Ok(info) => Ok(Some(info)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(format!("DB error: {e}")),
    }
}

/// Link a tile to a Copilot CLI session (best-effort match)
#[tauri::command]
fn link_copilot_session(
    state: State<'_, AppState>,
    tile_id: String,
    copilot_session_id: String,
    context_percent: Option<f64>,
    turn_count: Option<i32>,
    summary: Option<String>,
) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    let ts = now();
    db.execute(
        "INSERT OR REPLACE INTO copilot_session_links (tile_id, copilot_session_id, context_percent, turn_count, summary, linked_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        (&tile_id, &copilot_session_id, &context_percent, &turn_count, &summary, &ts),
    )
    .map_err(|e| format!("DB error: {e}"))?;
    Ok(())
}

/// Get Copilot session link for a tile
#[tauri::command]
fn get_copilot_link(
    state: State<'_, AppState>,
    tile_id: String,
) -> Result<Option<CopilotSessionInfo>, String> {
    let db = state.db.lock().unwrap();
    let result = db.query_row(
        "SELECT copilot_session_id, context_percent, turn_count, summary, linked_at
         FROM copilot_session_links WHERE tile_id = ?1",
        [&tile_id],
        |row| {
            Ok(CopilotSessionInfo {
                session_id: row.get(0)?,
                cwd: None,
                repository: None,
                branch: None,
                summary: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: None,
            })
        },
    );
    match result {
        Ok(info) => Ok(Some(info)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(format!("DB error: {e}")),
    }
}

// ── Filesystem Watcher Commands ────────────────────────────────────────

#[tauri::command]
fn watch_directory(state: State<'_, AppState>, path: String) -> Result<(), String> {
    state.fs_watcher.watch(&path)
}

#[tauri::command]
fn unwatch_directory(state: State<'_, AppState>, path: String) -> Result<(), String> {
    state.fs_watcher.unwatch(&path)
}

// ── Session Poller Commands ────────────────────────────────────────────

/// Register a copilot session tile for stats polling
#[tauri::command]
fn watch_session(
    state: State<'_, AppState>,
    tile_id: String,
    session_name: String,
    session_id: Option<String>,
    workstream_id: Option<String>,
) -> Result<(), String> {
    if let Some(ref sid) = session_id {
        state
            .session_poller
            .watch_with_id(&tile_id, &session_name, sid, workstream_id.as_deref());
    } else {
        state.session_poller.watch(&tile_id, &session_name);
    }
    Ok(())
}

/// Stop watching a copilot session tile
#[tauri::command]
fn unwatch_session(state: State<'_, AppState>, tile_id: String) -> Result<(), String> {
    state.session_poller.unwatch(&tile_id);
    Ok(())
}

// ── File System Commands ───────────────────────────────────────────────

/// Read a file's content for the code viewer
#[tauri::command]
fn read_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("Cannot read file: {e}"))
}

/// Quick existence check for a path. Returns true when something exists at
/// the path (file or directory), false otherwise. Used by Workbench tiles
/// to surface stale entries that the user added but later deleted on disk.
#[tauri::command]
fn path_exists(path: String) -> Result<bool, String> {
    Ok(std::path::Path::new(&path).exists())
}

/// Read a binary file and return as base64
#[tauri::command]
fn read_file_base64(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("Cannot read file: {e}"))?;
    use base64::Engine;
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

/// List files in a directory (non-recursive, for file picker)
#[derive(Debug, Serialize, Deserialize)]
struct DirEntry {
    name: String,
    is_dir: bool,
    modified_epoch: u64,
    /// Modification time in nanoseconds, as a string (it exceeds JS's safe
    /// integers). Whole seconds miss a file rewritten within the same second,
    /// which is how the acceptance Review mode notices a redrawn frame (ADR 037).
    modified_ns: String,
    /// Byte size for files; 0 for directories.
    size: u64,
}

#[tauri::command]
fn list_directory(path: String) -> Result<Vec<DirEntry>, String> {
    let entries = std::fs::read_dir(&path).map_err(|e| format!("Cannot read dir: {e}"))?;
    let mut dirs: Vec<DirEntry> = Vec::new();
    let mut files: Vec<DirEntry> = Vec::new();
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            let metadata = entry.metadata().ok();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let modified = metadata
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
            let modified_epoch = modified.map(|d| d.as_secs()).unwrap_or(0);
            let modified_ns = modified.map(|d| d.as_nanos()).unwrap_or(0).to_string();
            let size = if is_dir {
                0
            } else {
                metadata.as_ref().map(|m| m.len()).unwrap_or(0)
            };
            let entry = DirEntry {
                name: name.to_string(),
                is_dir,
                modified_epoch,
                modified_ns,
                size,
            };
            if is_dir {
                dirs.push(entry);
            } else {
                files.push(entry);
            }
        }
    }
    // Folders first (alpha), then files (alpha)
    dirs.sort_by_key(|a| a.name.to_lowercase());
    files.sort_by_key(|a| a.name.to_lowercase());
    dirs.extend(files);
    Ok(dirs)
}

/// Create a new, empty file at `path`. Fails if the file already exists so
/// the user never silently clobbers existing content. Parent directories
/// must already exist.
#[tauri::command]
fn create_file(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if p.exists() {
        return Err(format!("A file or folder already exists at {path}"));
    }
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(format!(
                "Parent directory does not exist: {}",
                parent.display()
            ));
        }
    }
    std::fs::write(p, b"").map_err(|e| format!("Cannot create file: {e}"))
}

/// Create a new directory at `path` (and any missing parents). Fails if the
/// path already exists.
#[tauri::command]
fn create_directory(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if p.exists() {
        return Err(format!("A file or folder already exists at {path}"));
    }
    std::fs::create_dir_all(p).map_err(|e| format!("Cannot create directory: {e}"))
}

// ── File search ─────────────────────────────────────────────────────────
//
// Both `search_files` (filename match) and `search_in_files` (content match)
// share:
//   • a skip-dirs set (node_modules, target, .git, dist, .next, …),
//   • cancellation via `AppState.search_epoch` — each new search bumps the
//     atomic counter, and the running walker bails on its next iteration if
//     its epoch is stale. This prevents a slow walk from blocking the IPC
//     queue and freezing the UI.
//   • for content search, an extension whitelist so we never `open()` a
//     2 GB sqlite blob just to read 0 lines from it.

const SEARCH_SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    ".git",
    "dist",
    ".next",
    "__pycache__",
    ".venv",
    "venv",
    ".turbo",
    ".cargo",
    ".dev",
    "build",
    "out",
    ".vite",
    "coverage",
];

/// Max content-search matches collected per file. A short/common query matches
/// many lines in one file; we cap how many we collect per file so a single
/// noisy file can't crowd out matches from others. The frontend surfaces when a
/// file hit this cap. Kept in sync with `CONTENT_SEARCH_MAX_PER_FILE` in
/// src/domain/content-search.ts.
const CONTENT_SEARCH_MAX_PER_FILE: usize = 50;

/// Extensions we consider safe (and worth) reading line-by-line. Anything
/// else is treated as binary/noise and skipped by the content search.
const CONTENT_SEARCH_EXTS: &[&str] = &[
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "rs", "go", "py", "rb", "php", "lua",
    "java", "kt", "scala", "swift", "dart", "c", "h", "cpp", "cc", "cxx", "hpp", "hh", "hxx", "cs",
    "csx", "json", "jsonc", "json5", "toml", "yaml", "yml", "xml", "html", "htm", "css", "scss",
    "sass", "less", "md", "mdx", "markdown", "txt", "log", "sh", "bash", "zsh", "fish", "ps1",
    "psm1", "bat", "cmd", "sql", "graphql", "gql", "proto", "ini", "conf", "env",
];

fn is_text_extension(name: &str) -> bool {
    let lower = name.to_lowercase();
    if let Some(dot) = lower.rfind('.') {
        let ext = &lower[dot + 1..];
        return CONTENT_SEARCH_EXTS.contains(&ext);
    }
    // Common extensionless config files
    matches!(
        lower.as_str(),
        "dockerfile" | "makefile" | "readme" | "license" | "agents.md"
    )
}

/// Cancel any in-flight searches. Call this before launching a new search
/// so the previous walker bails on its next iteration. Cheap; the running
/// walker just observes the bumped epoch and returns early.
#[tauri::command]
fn cancel_searches(state: State<'_, AppState>) -> Result<u64, String> {
    let new = state
        .search_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    Ok(new)
}

/// Trivial IPC ping for latency benchmarking. Returns the current epoch in ms.
#[tauri::command]
fn ping() -> Result<u64, String> {
    Ok(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0))
}

/// Recursively search for files matching a query (case-insensitive filename match).
/// Cancels on epoch bump. Returns whatever it has found at the cancellation point.
///
/// NON-BLOCKING: the actual filesystem walk runs on a blocking worker thread via
/// `spawn_blocking`, so it never occupies Tauri's main/IPC thread. A synchronous
/// command would walk inline on that thread and freeze every other
/// tile/workstream command until the walk finished (the whole-app hang we
/// explicitly prevent). We only clone the lock-free `search_epoch` Arc out of
/// `state` here (cheap, on the command thread); the walk holds no shared lock.
#[tauri::command]
async fn search_files(
    state: State<'_, AppState>,
    directory: String,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<String>, String> {
    let my_epoch = state
        .search_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    let epoch_ref = state.search_epoch.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let is_cancelled = move || epoch_ref.load(std::sync::atomic::Ordering::Relaxed) != my_epoch;
        search_files_impl(
            &directory,
            &query,
            limit.unwrap_or(200) as usize,
            &is_cancelled,
        )
    })
    .await
    .map_err(|e| format!("search_files task failed: {e}"))
}

/// Pure helper for `search_files`. Tested directly; the tauri command is a thin wrapper.
pub(crate) fn search_files_impl(
    directory: &str,
    query: &str,
    max: usize,
    is_cancelled: &dyn Fn() -> bool,
) -> Vec<String> {
    use std::collections::VecDeque;
    let query_lower = query.to_lowercase();
    let skip_dirs: std::collections::HashSet<&str> = SEARCH_SKIP_DIRS.iter().copied().collect();

    let mut results = Vec::new();
    let mut queue = VecDeque::new();
    queue.push_back(std::path::PathBuf::from(directory));

    while let Some(dir) = queue.pop_front() {
        if is_cancelled() || results.len() >= max {
            break;
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            if is_cancelled() || results.len() >= max {
                break;
            }
            let path = entry.path();
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if path.is_dir() {
                if !skip_dirs.contains(name_str.as_ref()) && !name_str.starts_with('.') {
                    queue.push_back(path);
                }
            } else if name_str.to_lowercase().contains(&query_lower) {
                results.push(path.to_string_lossy().to_string());
            }
        }
    }
    results
}

/// Result row for cross-file content search
#[derive(Debug, Serialize, Deserialize)]
struct FileSearchMatch {
    path: String,
    line_number: u32,
    line_text: String,
}

/// Query semantics for content search. Defaults to case-insensitive literal
/// substring (parity with the original behavior).
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContentSearchOptions {
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    regex: bool,
}

/// Recursively search for content matches inside files. Default is a
/// case-insensitive literal substring; `options` enables case-sensitive and/or
/// regex matching. Cancels on epoch bump.
///
/// NON-BLOCKING: like `search_files`, the walk runs on a blocking worker thread
/// via `spawn_blocking` so it never occupies Tauri's main/IPC thread — a content
/// search over a large tree must not freeze unrelated tile/workstream commands.
/// Only the lock-free `search_epoch` Arc is read from `state` on the command
/// thread; the walk holds no shared lock.
#[tauri::command]
async fn search_in_files(
    state: State<'_, AppState>,
    directory: String,
    query: String,
    limit: Option<u32>,
    options: Option<ContentSearchOptions>,
) -> Result<Vec<FileSearchMatch>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let opts = options.unwrap_or_default();
    // Surface invalid user regex as an error so the UI can show it (rather than
    // silently returning no results).
    if opts.regex {
        if let Err(e) = grep_regex::RegexMatcher::new(&query) {
            return Err(format!("Invalid regex: {e}"));
        }
    }
    let my_epoch = state
        .search_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    let epoch_ref = state.search_epoch.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let is_cancelled = move || epoch_ref.load(std::sync::atomic::Ordering::Relaxed) != my_epoch;
        search_in_files_impl_opts(
            &directory,
            &query,
            limit.unwrap_or(200) as usize,
            opts,
            &is_cancelled,
        )
    })
    .await
    .map_err(|e| format!("search_in_files task failed: {e}"))
}

/// Default-options wrapper (case-insensitive literal substring). Kept so the
/// many existing tests stay unchanged; only used from tests now.
#[cfg(test)]
pub(crate) fn search_in_files_impl(
    directory: &str,
    query: &str,
    max_total: usize,
    is_cancelled: &(dyn Fn() -> bool + Sync),
) -> Vec<FileSearchMatch> {
    search_in_files_impl_opts(
        directory,
        query,
        max_total,
        ContentSearchOptions::default(),
        is_cancelled,
    )
}

/// Pure helper for `search_in_files`. Tested directly; the tauri command is a
/// thin wrapper. Uses the ripgrep library crates: `ignore` for a `.gitignore`-
/// aware directory walk and `grep-searcher`/`grep-regex` for fast line matching.
pub(crate) fn search_in_files_impl_opts(
    directory: &str,
    query: &str,
    max_total: usize,
    options: ContentSearchOptions,
    is_cancelled: &(dyn Fn() -> bool + Sync),
) -> Vec<FileSearchMatch> {
    use grep_regex::RegexMatcherBuilder;
    use grep_searcher::sinks::UTF8;
    use grep_searcher::SearcherBuilder;
    use ignore::WalkState;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    if query.trim().is_empty() {
        return Vec::new();
    }
    let max_per_file = CONTENT_SEARCH_MAX_PER_FILE;
    let max_file_size = 1_048_576u64; // 1 MB
    let skip_dirs: std::collections::HashSet<&str> = SEARCH_SKIP_DIRS.iter().copied().collect();

    // Build the matcher. For non-regex queries the query is regex-escaped so it
    // matches literally; case-insensitive unless the caller opts into
    // case-sensitive matching. An invalid regex yields no results (the command
    // validates + surfaces regex errors before reaching here).
    let pattern = if options.regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    let matcher = match RegexMatcherBuilder::new()
        .case_insensitive(!options.case_sensitive)
        .build(&pattern)
    {
        Ok(m) => m,
        Err(_) => return Vec::new(),
    };

    let results: Arc<Mutex<Vec<FileSearchMatch>>> = Arc::new(Mutex::new(Vec::new()));
    let total = Arc::new(AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));

    // Parallel `.gitignore`-aware walk (ripgrep's `ignore` crate). Each worker
    // thread searches a file into a thread-local Vec (so a file's matches stay
    // contiguous and lock hold time is minimal), then merges under a Mutex
    // respecting `max_total`. Cancellation (epoch bump) and the total cap stop
    // the whole walk via `WalkState::Quit`.
    let walker = ignore::WalkBuilder::new(directory)
        .hidden(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .parents(true)
        .max_filesize(Some(max_file_size))
        .build_parallel();

    walker.run(|| {
        let results = Arc::clone(&results);
        let total = Arc::clone(&total);
        let stop = Arc::clone(&stop);
        let matcher = matcher.clone();
        let skip_dirs = &skip_dirs;
        let mut searcher = SearcherBuilder::new().line_number(true).build();

        Box::new(move |dent| {
            if stop.load(Ordering::Relaxed)
                || is_cancelled()
                || total.load(Ordering::Relaxed) >= max_total
            {
                stop.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            let dent = match dent {
                Ok(d) => d,
                Err(_) => return WalkState::Continue,
            };
            if !dent.file_type().map(|t| t.is_file()).unwrap_or(false) {
                return WalkState::Continue;
            }
            let path = dent.path();
            // Force-skip known build/output dirs even when not gitignored.
            if path
                .components()
                .any(|c| skip_dirs.contains(c.as_os_str().to_string_lossy().as_ref()))
            {
                return WalkState::Continue;
            }
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            if !is_text_extension(&name) {
                return WalkState::Continue;
            }

            let path_str = path.to_string_lossy().to_string();
            let mut local: Vec<FileSearchMatch> = Vec::new();
            let _ = searcher.search_path(
                &matcher,
                path,
                UTF8(|lnum, line| {
                    if is_cancelled() || local.len() >= max_per_file {
                        return Ok(false);
                    }
                    let text = line.strip_suffix('\n').unwrap_or(line);
                    let line_text = if text.chars().count() > 240 {
                        text.chars().take(240).collect()
                    } else {
                        text.to_string()
                    };
                    local.push(FileSearchMatch {
                        path: path_str.clone(),
                        line_number: lnum as u32,
                        line_text,
                    });
                    Ok(true)
                }),
            );

            if !local.is_empty() {
                let mut guard = results.lock().unwrap();
                let remaining = max_total.saturating_sub(guard.len());
                if remaining == 0 {
                    stop.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                let take = local.len().min(remaining);
                guard.extend(local.drain(..take));
                total.store(guard.len(), Ordering::Relaxed);
                if guard.len() >= max_total {
                    stop.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
            }
            WalkState::Continue
        })
    });

    let mut results = Arc::try_unwrap(results)
        .map(|m| m.into_inner().unwrap())
        .unwrap_or_else(|arc| std::mem::take(&mut *arc.lock().unwrap()));

    // Parallel traversal yields nondeterministic file order; sort by (path,
    // line) so results are stable across runs and naturally grouped per file.
    results.sort_by(|a, b| a.path.cmp(&b.path).then(a.line_number.cmp(&b.line_number)));
    results
}

// ── Git log / branch commands ─────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
struct GitCommit {
    hash: String,
    short_hash: String,
    message: String,
    author: String,
    date: String,
}

#[tauri::command]
fn git_log(directory: String, limit: Option<u32>) -> Result<Vec<GitCommit>, String> {
    let n = limit.unwrap_or(50);
    let output = git_cmd()
        .args(["log", "--format=%H|%h|%s|%an|%ar", "-n", &n.to_string()])
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git error: {stderr}"));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let commits = stdout
        .lines()
        .filter(|l| !l.is_empty())
        .filter_map(|line| {
            let parts: Vec<&str> = line.splitn(5, '|').collect();
            if parts.len() == 5 {
                Some(GitCommit {
                    hash: parts[0].to_string(),
                    short_hash: parts[1].to_string(),
                    message: parts[2].to_string(),
                    author: parts[3].to_string(),
                    date: parts[4].to_string(),
                })
            } else {
                None
            }
        })
        .collect();
    Ok(commits)
}

#[derive(Debug, Serialize, Deserialize)]
struct TodoCommit {
    hash: String,
    short_hash: String,
    /// The subject line.
    message: String,
    author: String,
    date: String,
    /// The whole message, where a todo id may sit in the body.
    body: String,
}

/// Commits that may name a plan's todos, with their whole messages (ADR 050,
/// f16): every commit of `range` (a run's `base..HEAD`), or, with no range,
/// the commits whose message contains one of `ids` (`git log --grep`), so a
/// long history isn't cut at a page. The caller matches whole ids.
fn git_todo_commits_inner(
    directory: &str,
    range: Option<&str>,
    ids: &[String],
) -> Result<Vec<TodoCommit>, String> {
    let mut args: Vec<String> = vec![
        "log".into(),
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ar%x1f%B%x1e".into(),
    ];
    match range {
        Some(range) => {
            if range.starts_with('-') {
                return Err("A commit range can't start with '-'.".into());
            }
            args.push(range.to_string());
        }
        None => {
            if ids.is_empty() {
                return Ok(vec![]);
            }
            args.push("--fixed-strings".into());
            args.extend(ids.iter().map(|id| format!("--grep={id}")));
        }
    }
    args.push("--".into());
    let output = git_cmd()
        .args(&args)
        .current_dir(directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "git error: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout
        .split('\u{1e}')
        .filter_map(|record| {
            let parts: Vec<&str> = record
                .trim_start_matches('\n')
                .splitn(6, '\u{1f}')
                .collect();
            (parts.len() == 6).then(|| TodoCommit {
                hash: parts[0].to_string(),
                short_hash: parts[1].to_string(),
                message: parts[2].to_string(),
                author: parts[3].to_string(),
                date: parts[4].to_string(),
                body: parts[5].trim_end().to_string(),
            })
        })
        .collect())
}

#[tauri::command]
async fn git_todo_commits(
    directory: String,
    range: Option<String>,
    ids: Vec<String>,
) -> Result<Vec<TodoCommit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_todo_commits_inner(&directory, range.as_deref(), &ids)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn git_show_commit(directory: String, hash: String) -> Result<String, String> {
    let output = git_cmd()
        .args(["show", &hash, "--stat", "--patch"])
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git error: {stderr}"));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[tauri::command]
fn git_current_branch(directory: String) -> Result<String, String> {
    let output = git_cmd()
        .args(["branch", "--show-current"])
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git error: {stderr}"));
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Tracking info for the current branch against its origin counterpart.
/// Returns (ahead, behind, remote_head_short_hash). `remote_head_short_hash`
/// is empty if origin doesn't have the branch.
#[tauri::command]
fn git_branch_tracking_info(directory: String) -> Result<(u32, u32, String), String> {
    let branch_out = git_cmd()
        .args(["branch", "--show-current"])
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    if !branch_out.status.success() {
        return Ok((0, 0, String::new()));
    }
    let branch = String::from_utf8_lossy(&branch_out.stdout)
        .trim()
        .to_string();
    if branch.is_empty() {
        return Ok((0, 0, String::new()));
    }
    let remote_ref = format!("origin/{branch}");
    // Check origin/<branch> exists.
    let exists = git_cmd()
        .args(["rev-parse", "--verify", &remote_ref])
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    if !exists.status.success() {
        return Ok((0, 0, String::new()));
    }
    let remote_hash = String::from_utf8_lossy(&exists.stdout).trim().to_string();
    let short = remote_hash.chars().take(7).collect::<String>();
    // ahead/behind via rev-list --left-right --count <remote>...<local>
    let counts = git_cmd()
        .args([
            "rev-list",
            "--left-right",
            "--count",
            &format!("{remote_ref}...HEAD"),
        ])
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    if !counts.status.success() {
        return Ok((0, 0, short));
    }
    let raw = String::from_utf8_lossy(&counts.stdout);
    let mut parts = raw.split_whitespace();
    let behind: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let ahead: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    Ok((ahead, behind, short))
}

/// Pure folder-naming rule for worktrees, shared by `create_worktree` and
/// `derive_worktree_path`. Mirrors `deriveWorktreeFolderName` in
/// `src/domain/worktree-path.ts`. The branch suffix is the last
/// `/`-separated segment; the repo name is prefixed unless the suffix
/// already starts with `<repo>-`.
/// How a new worktree should get its branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BranchPlan {
    /// The branch already exists locally: check it out rather than recreating
    /// it. `git worktree add -b` fails outright on an existing branch, which is
    /// what made "make a worktree for this PR branch" impossible.
    CheckoutLocal,
    /// The branch exists only on a remote: create a local branch tracking it,
    /// so the worktree starts at the published tip.
    TrackRemote(String),
    /// No such branch anywhere: create it from the base branch.
    CreateNew,
}

/// Chooses how to attach `branch` to a new worktree.
///
/// Pure so the decision is testable without a git fixture; the caller supplies
/// what git reported.
pub fn plan_worktree_branch(exists_locally: bool, remote_ref: Option<&str>) -> BranchPlan {
    if exists_locally {
        BranchPlan::CheckoutLocal
    } else if let Some(remote) = remote_ref {
        BranchPlan::TrackRemote(remote.to_string())
    } else {
        BranchPlan::CreateNew
    }
}

/// Builds the `git worktree add` arguments for a plan.
pub fn worktree_add_args(
    worktree_path: &str,
    branch: &str,
    plan: &BranchPlan,
    base_branch: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "worktree".to_string(),
        "add".to_string(),
        worktree_path.to_string(),
    ];
    match plan {
        BranchPlan::CheckoutLocal => args.push(branch.to_string()),
        BranchPlan::TrackRemote(remote) => {
            args.push("-b".to_string());
            args.push(branch.to_string());
            args.push(remote.clone());
        }
        BranchPlan::CreateNew => {
            args.push("-b".to_string());
            args.push(branch.to_string());
            if let Some(base) = base_branch {
                args.push(base.to_string());
            }
        }
    }
    args
}

fn derive_worktree_folder_name(base_repo_name: Option<&str>, branch_name: &str) -> String {
    let branch_suffix = branch_name.rsplit('/').next().unwrap_or(branch_name);
    match base_repo_name {
        Some(repo) if !repo.is_empty() && !branch_suffix.starts_with(&format!("{repo}-")) => {
            format!("{repo}-{branch_suffix}")
        }
        _ => branch_suffix.to_string(),
    }
}

/// Fast, non-blocking derivation of the worktree directory a `create_worktree`
/// call *would* produce, so the UI can create the workstream record with its
/// final directory up front (before the slow fetch + `git worktree add`). Runs
/// only a single local `git rev-parse` (microseconds, no network), then pure
/// path math. Returns the absolute path and whether something already exists
/// there.
#[derive(Debug, Serialize, Deserialize)]
struct DerivedWorktreePath {
    path: String,
    exists: bool,
}

#[tauri::command]
fn derive_worktree_path(
    project_directory: String,
    branch_name: String,
) -> Result<DerivedWorktreePath, String> {
    let project_dir = std::path::Path::new(&project_directory);
    let parent = project_dir
        .parent()
        .ok_or("Cannot determine parent directory")?;
    let git_root_output = git_cmd()
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(&project_directory)
        .output()
        .map_err(|e| format!("git rev-parse failed: {e}"))?;
    let git_root = if git_root_output.status.success() {
        String::from_utf8_lossy(&git_root_output.stdout)
            .trim()
            .to_string()
    } else {
        project_directory.clone()
    };
    let base_repo_name = canonical_repo_name(&git_root, project_dir);
    let folder_name = derive_worktree_folder_name(base_repo_name.as_deref(), &branch_name);
    let worktree_path = parent.join(&folder_name);
    Ok(DerivedWorktreePath {
        exists: worktree_path.exists(),
        path: worktree_path.to_string_lossy().to_string(),
    })
}

/// Synchronous worktree-creation work (optional base fast-forward, then
/// `git worktree add`), emitting id-keyed `worktree-progress` running events.
/// Returns the created worktree path. Extracted so the non-blocking command
/// and any future reconciliation share one implementation.
/// Whether `branch` exists as a local branch in `git_root`.
fn local_branch_exists(git_root: &str, branch: &str) -> bool {
    git_cmd()
        .args([
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ])
        .current_dir(git_root)
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

/// The remote-tracking ref for `branch`, if some remote publishes it.
///
/// Checked so an agent asked to work on a published branch gets that branch's
/// actual tip, not an empty new branch that merely shares its name.
fn remote_branch_ref(git_root: &str, branch: &str) -> Option<String> {
    for remote in ["origin", "upstream"] {
        let candidate = format!("refs/remotes/{remote}/{branch}");
        let found = git_cmd()
            .args(["rev-parse", "--verify", "--quiet", &candidate])
            .current_dir(git_root)
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false);
        if found {
            return Some(format!("{remote}/{branch}"));
        }
    }
    None
}

/// A feature run's worktree (ADR 049): always a new branch, created at the
/// given commit by one `git worktree add -b`, which refuses a branch that
/// already exists, so a branch made meanwhile fails the start instead of
/// being reused.
fn create_fresh_worktree_git(
    project_directory: &str,
    branch_name: &str,
    base_commit: &str,
) -> Result<String, String> {
    let project_dir = std::path::Path::new(project_directory);
    let parent = project_dir
        .parent()
        .ok_or("Cannot determine parent directory")?;
    let git_root_output = git_cmd()
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(project_directory)
        .output()
        .map_err(|e| format!("git rev-parse failed: {e}"))?;
    let git_root = if git_root_output.status.success() {
        String::from_utf8_lossy(&git_root_output.stdout)
            .trim()
            .to_string()
    } else {
        project_directory.to_string()
    };
    let base_repo_name = canonical_repo_name(&git_root, project_dir);
    let folder_name = derive_worktree_folder_name(base_repo_name.as_deref(), branch_name);
    let worktree_path = parent.join(&folder_name);
    if worktree_path.exists() {
        return Err(format!(
            "There is already a folder at {}; choose another name.",
            worktree_path.display()
        ));
    }
    if base_commit.starts_with('-') || branch_name.starts_with('-') {
        return Err("Invalid branch or base commit.".into());
    }
    let output = git_cmd()
        .args(["worktree", "add", "-b", branch_name])
        .arg(&worktree_path)
        .arg(base_commit)
        .current_dir(&git_root)
        .output()
        .map_err(|e| format!("git worktree add failed: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("already exists") {
            return Err(format!(
                "A branch {branch_name} already exists; choose another name for the run."
            ));
        }
        return Err(format!("git worktree add failed: {stderr}"));
    }
    Ok(worktree_path.to_string_lossy().to_string())
}

fn create_worktree_inner(
    app: &AppHandle,
    workstream_id: &str,
    project_directory: &str,
    branch_name: &str,
    base_branch: Option<&str>,
    pull_base_first: bool,
) -> Result<String, String> {
    let emit = |phase: &str, detail: &str, status: &str| {
        let _ = app.emit(
            "worktree-progress",
            serde_json::json!({
                "workstreamId": workstream_id,
                "op": "create",
                "phase": phase,
                "detail": detail,
                "status": status,
            }),
        );
    };
    emit("resolving", "Resolving repository root", "running");

    let project_dir = std::path::Path::new(project_directory);
    let parent = project_dir
        .parent()
        .ok_or("Cannot determine parent directory")?;

    let git_root_output = git_cmd()
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(project_directory)
        .output()
        .map_err(|e| format!("git rev-parse failed: {e}"))?;
    let git_root = if git_root_output.status.success() {
        String::from_utf8_lossy(&git_root_output.stdout)
            .trim()
            .to_string()
    } else {
        project_directory.to_string()
    };

    let base_repo_name = canonical_repo_name(&git_root, project_dir);
    let folder_name = derive_worktree_folder_name(base_repo_name.as_deref(), branch_name);
    let worktree_path = parent.join(&folder_name);

    if worktree_path.exists() {
        return Err(format!(
            "Directory already exists: {}",
            worktree_path.display()
        ));
    }

    // Optional fast-forward of the local base branch. Non-fatal: a missing /
    // offline remote logs a warning and proceeds from the local base.
    if pull_base_first {
        let effective_base = base_branch
            .map(|s| s.to_string())
            .or_else(|| detect_default_remote_branch(&git_root))
            .or_else(|| detect_local_default_branch(&git_root));
        if let Some(base) = effective_base {
            emit(
                "pulling-base",
                &format!("Pulling latest {base} from origin"),
                "running",
            );
            if let Err(e) = fetch_and_fast_forward_local_branch(&git_root, &base) {
                eprintln!("[create_worktree] base pull skipped: {e}");
                emit("pull-skipped", &e, "running");
            } else {
                emit(
                    "pulled-base",
                    &format!("Local {base} now at origin tip"),
                    "running",
                );
            }
        }
    }

    emit(
        "creating",
        &format!("git worktree add → {}", worktree_path.display()),
        "running",
    );

    // Work out whether the branch already exists before assuming it must be
    // created. Always passing `-b` meant a worktree for an existing branch --
    // reviewing a colleague's PR, say -- failed with "branch already exists".
    let plan = plan_worktree_branch(
        local_branch_exists(&git_root, branch_name),
        remote_branch_ref(&git_root, branch_name).as_deref(),
    );
    if let BranchPlan::TrackRemote(remote) = &plan {
        emit(
            "tracking-remote",
            &format!("Branching {branch_name} from {remote}"),
            "running",
        );
    }
    let args = worktree_add_args(
        &worktree_path.to_string_lossy(),
        branch_name,
        &plan,
        base_branch,
    );

    let output = git_cmd()
        .args(args.iter().map(|s| s.as_str()))
        .current_dir(&git_root)
        .output()
        .map_err(|e| format!("git worktree add failed: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }

    Ok(worktree_path.to_string_lossy().to_string())
}

/// Creates a git worktree. **Non-blocking**: returns immediately and runs the
/// fetch + `git worktree add` on a background thread, emitting id-keyed
/// `worktree-progress` events ending in a terminal `created` (done) or
/// `create-failed` (error). The caller derives the path up front (via
/// `derive_worktree_path`) and creates the workstream record in a `creating`
/// state before invoking this.
#[tauri::command]
fn create_worktree(
    app: AppHandle,
    workstream_id: String,
    project_directory: String,
    branch_name: String,
    base_branch: Option<String>,
    pull_base_first: Option<bool>,
) -> Result<(), String> {
    std::thread::spawn(move || {
        let emit = |phase: &str, detail: &str, status: &str| {
            let _ = app.emit(
                "worktree-progress",
                serde_json::json!({
                    "workstreamId": workstream_id,
                    "op": "create",
                    "phase": phase,
                    "detail": detail,
                    "status": status,
                }),
            );
        };
        match create_worktree_inner(
            &app,
            &workstream_id,
            &project_directory,
            &branch_name,
            base_branch.as_deref(),
            pull_base_first.unwrap_or(false),
        ) {
            Ok(path) => emit("created", &path, "done"),
            Err(e) => emit("create-failed", &e, "error"),
        }
    });
    Ok(())
}

/// Synchronous worktree removal — the actual `git worktree remove --force`
/// work. Extracted so both the non-blocking command and startup
/// reconciliation can reuse it. Runs from the parent repo so it works even
/// when the worktree has untracked / modified files.
fn remove_worktree_inner(directory: &str) -> Result<(), String> {
    let info = detect_worktree_info(directory.to_string())?;
    if !info.is_worktree {
        return Err(format!("Not a worktree directory: {directory}"));
    }
    let repo_root = info
        .parent_repo_path
        .ok_or("worktree parent repo path was not detected")?;
    let out = git_cmd()
        .args(["worktree", "remove", "--force", directory])
        .current_dir(&repo_root)
        .output()
        .map_err(|e| format!("git worktree remove failed: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git worktree remove failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

/// Removes a git worktree directory (used when archiving a workstream with
/// "delete worktree" checked). **Non-blocking**: returns immediately and runs
/// the git work on a background thread, emitting id-keyed `worktree-progress`
/// events (`removing` → `removed` / `remove-failed`). The archive itself has
/// already happened in the DB; this is best-effort housekeeping, so failure is
/// surfaced as a non-fatal warning on the row (never blocks the UI).
#[tauri::command]
fn remove_worktree(app: AppHandle, workstream_id: String, directory: String) -> Result<(), String> {
    std::thread::spawn(move || {
        let emit = |phase: &str, detail: &str, status: &str| {
            let _ = app.emit(
                "worktree-progress",
                serde_json::json!({
                    "workstreamId": workstream_id,
                    "op": "archive",
                    "phase": phase,
                    "detail": detail,
                    "status": status,
                }),
            );
        };
        emit("removing", &directory, "running");
        match remove_worktree_inner(&directory) {
            Ok(()) => emit("removed", &directory, "done"),
            Err(e) => emit("remove-failed", &e, "error"),
        }
    });
    Ok(())
}

/// Resolves the canonical repository name for folder-naming. Uses
/// `git rev-parse --git-common-dir` to find the **main** worktree's
/// `.git` (works even when `project_dir` is itself a linked worktree),
/// then takes that repo directory's folder name. Falls back to the
/// git_root's own folder name, then `project_dir`'s.
fn canonical_repo_name(git_root: &str, project_dir: &std::path::Path) -> Option<String> {
    let common = git_cmd()
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .current_dir(git_root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    if let Some(common_dir) = common {
        // common_dir is `<main-repo>/.git`; its parent is the repo dir.
        if let Some(repo_dir) = std::path::Path::new(&common_dir).parent() {
            if let Some(name) = repo_dir.file_name().and_then(|n| n.to_str()) {
                if !name.is_empty() && name != ".git" {
                    return Some(name.to_string());
                }
            }
        }
    }
    std::path::Path::new(git_root)
        .file_name()
        .and_then(|n| n.to_str())
        .or_else(|| project_dir.file_name().and_then(|n| n.to_str()))
        .map(String::from)
}

/// Resolves `origin/HEAD` to the remote's default branch name (e.g.
/// `master`, `main`, `trunk`). Returns None when there's no remote or
/// the ref isn't set (e.g. fresh clone without `git remote set-head`).
fn detect_default_remote_branch(git_root: &str) -> Option<String> {
    let out = git_cmd()
        .args([
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ])
        .current_dir(git_root)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    // strip the "origin/" prefix
    raw.strip_prefix("origin/").map(String::from).or(Some(raw))
}

/// Falls back to local-only HEAD detection when no remote is set.
fn detect_local_default_branch(git_root: &str) -> Option<String> {
    // Try `main` then `master` — the two common defaults. We don't try
    // to read git config because it's the same answer in 99% of cases.
    for candidate in ["main", "master"] {
        let out = git_cmd()
            .args(["rev-parse", "--verify", "--quiet", candidate])
            .current_dir(git_root)
            .output()
            .ok()?;
        if out.status.success() {
            return Some(candidate.to_string());
        }
    }
    None
}

/// `git fetch origin <branch>` then advance the local `<branch>` ref to
/// `origin/<branch>` if it's strictly fast-forwardable. Uses `update-ref`
/// directly so this works even when the branch isn't currently checked
/// out (the common case — we'll check out a different branch in the new
/// worktree). Diverged branches are left untouched (caller sees stderr).
fn fetch_and_fast_forward_local_branch(git_root: &str, branch: &str) -> Result<(), String> {
    let fetch = git_cmd()
        .args(["fetch", "origin", branch])
        .current_dir(git_root)
        .output()
        .map_err(|e| format!("git fetch failed: {e}"))?;
    if !fetch.status.success() {
        return Err(format!(
            "git fetch origin {branch} failed: {}",
            String::from_utf8_lossy(&fetch.stderr).trim()
        ));
    }
    // Check that origin/<branch> is an ancestor of itself (sanity) and
    // that local <branch> is reachable from origin/<branch>.
    let local_ref = format!("refs/heads/{branch}");
    let remote_ref = format!("refs/remotes/origin/{branch}");
    // If local doesn't exist, create it pointing at origin/<branch>.
    let local_exists = git_cmd()
        .args(["rev-parse", "--verify", "--quiet", &local_ref])
        .current_dir(git_root)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !local_exists {
        let create = git_cmd()
            .args(["branch", branch, &remote_ref])
            .current_dir(git_root)
            .output()
            .map_err(|e| format!("git branch failed: {e}"))?;
        if !create.status.success() {
            return Err(format!(
                "creating local {branch} failed: {}",
                String::from_utf8_lossy(&create.stderr).trim()
            ));
        }
        return Ok(());
    }
    // Local exists. Is it fast-forwardable to origin/<branch>?
    let merge_base = git_cmd()
        .args(["merge-base", "--is-ancestor", &local_ref, &remote_ref])
        .current_dir(git_root)
        .status()
        .map_err(|e| format!("git merge-base failed: {e}"))?;
    if !merge_base.success() {
        return Err(format!(
            "local {branch} diverged from origin/{branch}; skipping fast-forward"
        ));
    }
    // Fast-forward via update-ref so it works without checking out.
    let new_sha = git_cmd()
        .args(["rev-parse", &remote_ref])
        .current_dir(git_root)
        .output()
        .map_err(|e| format!("git rev-parse failed: {e}"))?;
    if !new_sha.status.success() {
        return Err("could not resolve remote sha".into());
    }
    let sha = String::from_utf8_lossy(&new_sha.stdout).trim().to_string();
    let update = git_cmd()
        .args(["update-ref", &local_ref, &sha])
        .current_dir(git_root)
        .output()
        .map_err(|e| format!("git update-ref failed: {e}"))?;
    if !update.status.success() {
        return Err(format!(
            "git update-ref failed: {}",
            String::from_utf8_lossy(&update.stderr).trim()
        ));
    }
    Ok(())
}

/// List branches for a git repository
#[tauri::command]
fn git_list_branches(directory: String) -> Result<Vec<String>, String> {
    let output = git_cmd()
        .args(["branch", "--list", "--format=%(refname:short)"])
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("git branch failed: {e}"))?;

    if !output.status.success() {
        return Ok(Vec::new());
    }

    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect())
}

fn resolve_custom_diff_ref(directory: &str, base_ref: Option<&str>) -> Result<String, String> {
    let base = base_ref
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("A target branch is required for custom branch diff")?;
    let commit_ref = format!("{base}^{{commit}}");
    let output = git_cmd()
        .args(["rev-parse", "--verify", "--quiet", &commit_ref])
        .current_dir(directory)
        .output()
        .map_err(|e| format!("Failed to validate target branch: {e}"))?;
    if !output.status.success() {
        return Err(format!("Target branch does not exist: {base}"));
    }
    Ok(base.to_string())
}

fn resolve_diff_merge_base(directory: &str, base_ref: &str) -> Result<String, String> {
    let output = git_cmd()
        .args(["merge-base", base_ref, "HEAD"])
        .current_dir(directory)
        .output()
        .map_err(|e| format!("Failed to resolve merge base for {base_ref}: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "Cannot find a merge base between {base_ref} and HEAD: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let merge_base = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if merge_base.is_empty() {
        return Err(format!(
            "Cannot find a merge base between {base_ref} and HEAD"
        ));
    }
    Ok(merge_base)
}

/// Get list of changed files for a diff mode
#[tauri::command]
fn git_diff_files(
    directory: String,
    mode: String,
    base_ref: Option<String>,
) -> Result<Vec<String>, String> {
    let args: Vec<&str> = match mode.as_str() {
        "unstaged" => {
            let tracked = git_cmd()
                .args(["diff", "--name-only"])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if !tracked.status.success() {
                let stderr = String::from_utf8_lossy(&tracked.stderr);
                return Err(format!("git error: {stderr}"));
            }
            let untracked = git_cmd()
                .args(["ls-files", "--others", "--exclude-standard"])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if !untracked.status.success() {
                let stderr = String::from_utf8_lossy(&untracked.stderr);
                return Err(format!("git error: {stderr}"));
            }
            let mut files: Vec<String> = Vec::new();
            for chunk in [&tracked.stdout, &untracked.stdout] {
                for line in String::from_utf8_lossy(chunk).lines() {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let owned = trimmed.to_string();
                    if !files.contains(&owned) {
                        files.push(owned);
                    }
                }
            }
            files.sort();
            return Ok(files);
        }
        "last_commit" => vec!["diff", "HEAD~1", "--name-only"],
        "branch_vs_master" => {
            // Try master first, fall back to main
            let output = git_cmd()
                .args(["diff", "master...HEAD", "--name-only"])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                return Ok(stdout
                    .lines()
                    .filter(|l| !l.is_empty())
                    .map(|l| l.to_string())
                    .collect());
            }
            // Fallback to main
            vec!["diff", "main...HEAD", "--name-only"]
        }
        // A feature run's Changes (ADR 049): exactly the run's base commit
        // vs HEAD, no merge base, so a reset or rebase can't hide the base.
        "custom_branch" | "exact_base" => {
            let base = resolve_custom_diff_ref(&directory, base_ref.as_deref())?;
            let range = if mode == "exact_base" {
                format!("{base}..HEAD")
            } else {
                format!("{base}...HEAD")
            };
            let output = git_cmd()
                .args(["diff", &range, "--name-only"])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if !output.status.success() {
                return Err(format!(
                    "git error: {}",
                    String::from_utf8_lossy(&output.stderr)
                ));
            }
            return Ok(String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter(|line| !line.is_empty())
                .map(str::to_string)
                .collect());
        }
        _ => return Err(format!("Unknown diff mode: {mode}")),
    };

    let output = git_cmd()
        .args(&args)
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git error: {stderr}"));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect())
}

/// Get diff content for a specific file
#[tauri::command]
fn git_diff_file(
    directory: String,
    file_path: String,
    mode: String,
    base_ref: Option<String>,
) -> Result<String, String> {
    let base_args: Vec<&str> = match mode.as_str() {
        "unstaged" => {
            let ls = git_cmd()
                .args([
                    "ls-files",
                    "--others",
                    "--exclude-standard",
                    "--",
                    &file_path,
                ])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            let is_untracked =
                ls.status.success() && !String::from_utf8_lossy(&ls.stdout).trim().is_empty();
            if is_untracked {
                // `git diff --no-index` exits with status 1 when files differ;
                // that's not an error for us — just return stdout.
                let output = git_cmd()
                    .args(["diff", "--no-index", "--", "/dev/null", &file_path])
                    .current_dir(&directory)
                    .output()
                    .map_err(|e| format!("Failed to run git: {e}"))?;
                return Ok(String::from_utf8_lossy(&output.stdout).to_string());
            }
            vec!["diff"]
        }
        "last_commit" => vec!["diff", "HEAD~1"],
        "branch_vs_master" => {
            // Try master, fallback to main
            let mut args = vec!["diff", "master...HEAD", "--", &file_path];
            let output = git_cmd()
                .args(&args)
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if output.status.success() {
                return Ok(String::from_utf8_lossy(&output.stdout).to_string());
            }
            args = vec!["diff", "main...HEAD", "--", &file_path];
            let output2 = git_cmd()
                .args(&args)
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            return Ok(String::from_utf8_lossy(&output2.stdout).to_string());
        }
        "custom_branch" | "exact_base" => {
            let base = resolve_custom_diff_ref(&directory, base_ref.as_deref())?;
            let range = if mode == "exact_base" {
                format!("{base}..HEAD")
            } else {
                format!("{base}...HEAD")
            };
            let output = git_cmd()
                .args(["diff", &range, "--", &file_path])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if !output.status.success() {
                return Err(format!(
                    "git error: {}",
                    String::from_utf8_lossy(&output.stderr)
                ));
            }
            return Ok(String::from_utf8_lossy(&output.stdout).to_string());
        }
        _ => return Err(format!("Unknown diff mode: {mode}")),
    };
    let mut args = base_args;
    args.push("--");
    args.push(&file_path);

    let output = git_cmd()
        .args(&args)
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git error: {stderr}"));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Returns the full content of a file at a specific git revision, or empty
/// string if the file doesn't exist at that revision.
fn read_git_show(directory: &str, revision: &str, file_path: &str) -> Result<String, String> {
    let spec = format!("{revision}:{file_path}");
    let output = git_cmd()
        .args(["show", &spec])
        .current_dir(directory)
        .output()
        .map_err(|e| format!("Failed to run git show: {e}"))?;
    if !output.status.success() {
        return Ok(String::new());
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Returns both sides of a diff (before/after) as full file contents so the
/// frontend can render them in a regular DiffEditor without synthesising
/// from a unified-diff text.
#[tauri::command]
fn git_diff_file_sides(
    directory: String,
    file_path: String,
    mode: String,
    base_ref: Option<String>,
) -> Result<(String, String), String> {
    match mode.as_str() {
        "unstaged" => {
            let before = read_git_show(&directory, "HEAD", &file_path)?;
            let abs = std::path::Path::new(&directory).join(&file_path);
            let after = std::fs::read_to_string(&abs).unwrap_or_default();
            Ok((before, after))
        }
        "last_commit" => {
            let before = read_git_show(&directory, "HEAD~1", &file_path)?;
            let after = read_git_show(&directory, "HEAD", &file_path)?;
            Ok((before, after))
        }
        "branch_vs_master" => {
            let mut before = read_git_show(&directory, "master", &file_path)?;
            if before.is_empty() {
                // Distinguish "no master branch" from "file not on master".
                // Try main; if that also empty, leave before as "".
                before = read_git_show(&directory, "main", &file_path)?;
            }
            let after = read_git_show(&directory, "HEAD", &file_path)?;
            Ok((before, after))
        }
        "custom_branch" => {
            let base = resolve_custom_diff_ref(&directory, base_ref.as_deref())?;
            let merge_base = resolve_diff_merge_base(&directory, &base)?;
            let before = read_git_show(&directory, &merge_base, &file_path)?;
            let after = read_git_show(&directory, "HEAD", &file_path)?;
            Ok((before, after))
        }
        "exact_base" => {
            let base = resolve_custom_diff_ref(&directory, base_ref.as_deref())?;
            let before = read_git_show(&directory, &base, &file_path)?;
            let after = read_git_show(&directory, "HEAD", &file_path)?;
            Ok((before, after))
        }
        _ => Err(format!("Unknown diff mode: {mode}")),
    }
}

/// Returns the changed files along with their status: "A" added, "M"
/// modified, "D" deleted, "R" renamed.
#[tauri::command]
fn git_diff_files_with_status(
    directory: String,
    mode: String,
    base_ref: Option<String>,
) -> Result<Vec<(String, String)>, String> {
    fn parse_name_status(out: &str) -> Vec<(String, String)> {
        let mut v = Vec::new();
        for line in out.lines() {
            let line = line.trim_end();
            if line.is_empty() {
                continue;
            }
            let mut parts = line.split('\t');
            let raw_status = parts.next().unwrap_or("");
            let status_char = raw_status.chars().next().unwrap_or('M');
            let kind = match status_char {
                'A' => "A",
                'D' => "D",
                'R' => "R",
                'C' => "R",
                _ => "M",
            }
            .to_string();
            let path = if status_char == 'R' || status_char == 'C' {
                parts.nth(1).unwrap_or("").to_string()
            } else {
                parts.next().unwrap_or("").to_string()
            };
            if !path.is_empty() {
                v.push((path, kind));
            }
        }
        v
    }

    let args_owned: Vec<String> = match mode.as_str() {
        "unstaged" => {
            let tracked = git_cmd()
                .args(["diff", "--name-status"])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if !tracked.status.success() {
                return Err(format!(
                    "git error: {}",
                    String::from_utf8_lossy(&tracked.stderr)
                ));
            }
            let mut files = parse_name_status(&String::from_utf8_lossy(&tracked.stdout));
            let untracked = git_cmd()
                .args(["ls-files", "--others", "--exclude-standard"])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if untracked.status.success() {
                for line in String::from_utf8_lossy(&untracked.stdout).lines() {
                    let p = line.trim();
                    if !p.is_empty() && !files.iter().any(|(pp, _)| pp == p) {
                        files.push((p.to_string(), "A".to_string()));
                    }
                }
            }
            files.sort_by(|a, b| a.0.cmp(&b.0));
            return Ok(files);
        }
        "last_commit" => vec!["diff".into(), "HEAD~1".into(), "--name-status".into()],
        "branch_vs_master" => {
            let output = git_cmd()
                .args(["diff", "master...HEAD", "--name-status"])
                .current_dir(&directory)
                .output()
                .map_err(|e| format!("Failed to run git: {e}"))?;
            if output.status.success() {
                return Ok(parse_name_status(&String::from_utf8_lossy(&output.stdout)));
            }
            vec!["diff".into(), "main...HEAD".into(), "--name-status".into()]
        }
        "custom_branch" => {
            let base = resolve_custom_diff_ref(&directory, base_ref.as_deref())?;
            vec![
                "diff".into(),
                format!("{base}...HEAD"),
                "--name-status".into(),
            ]
        }
        "exact_base" => {
            let base = resolve_custom_diff_ref(&directory, base_ref.as_deref())?;
            vec![
                "diff".into(),
                format!("{base}..HEAD"),
                "--name-status".into(),
            ]
        }
        _ => return Err(format!("Unknown diff mode: {mode}")),
    };
    let arg_refs: Vec<&str> = args_owned.iter().map(String::as_str).collect();
    let output = git_cmd()
        .args(&arg_refs)
        .current_dir(&directory)
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "git error: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(parse_name_status(&String::from_utf8_lossy(&output.stdout)))
}
#[tauri::command]
fn detect_git_info(directory: String) -> Result<(Option<String>, Option<String>), String> {
    let dir = std::path::Path::new(&directory);

    // Find .git directory by walking up
    let mut current = Some(dir);
    let mut git_dir = None;
    while let Some(d) = current {
        let candidate = d.join(".git");
        if candidate.exists() {
            git_dir = Some(d.to_path_buf());
            break;
        }
        current = d.parent();
    }

    let repo_root = match git_dir {
        Some(r) => r,
        None => return Ok((None, None)),
    };

    // Get repo name from directory name
    let repo_name = repo_root
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string());

    // Get branch from HEAD
    let head_path = repo_root.join(".git").join("HEAD");
    let branch = std::fs::read_to_string(head_path).ok().and_then(|content| {
        content
            .strip_prefix("ref: refs/heads/")
            .map(|b| b.trim().to_string())
    });

    Ok((repo_name, branch))
}

/// Create a new git repository on disk (optionally with a GitHub remote).
#[allow(clippy::too_many_arguments)]
/// Create a new git repo in the background. **Non-blocking**: returns
/// immediately and runs the scaffold + git init/commit + optional GitHub remote
/// on a background thread, emitting `repo-create-progress` events keyed by
/// `request_id` (`{ requestId, phase, detail, status }`). A terminal event is
/// always emitted: on success `status:"done"` with `result`
/// `{ directory, gitRemote, branch }`; on failure `status:"error"` with the
/// message in `detail`. The frontend listens (filtered by its request id) and
/// drives the create modal's per-step UI. Running it off-thread keeps the whole
/// app responsive during the (potentially slow, network-bound) remote create +
/// push.
#[tauri::command]
fn create_git_repo(
    app: AppHandle,
    request_id: String,
    parent: String,
    name: String,
    default_branch: String,
    create_readme: bool,
    create_gitignore: bool,
    initial_commit: bool,
    create_github_remote: bool,
    github_owner: Option<String>,
    github_visibility: Option<String>,
) -> Result<(), String> {
    let opts = repo_create::CreateRepoOptions {
        parent,
        name,
        default_branch,
        create_readme,
        create_gitignore,
        initial_commit,
        create_github_remote,
        github_owner,
        github_visibility,
    };
    std::thread::spawn(move || {
        let emit = |phase: &str,
                    detail: &str,
                    status: &str,
                    result: Option<&repo_create::CreateRepoResult>| {
            let _ = app.emit(
                "repo-create-progress",
                serde_json::json!({
                    "requestId": request_id,
                    "phase": phase,
                    "detail": detail,
                    "status": status,
                    "result": result,
                }),
            );
        };
        let provider = repo_create::GhCliRemoteProvider;
        let mut running =
            |phase: &str, detail: &str, status: &str| emit(phase, detail, status, None);
        match repo_create::create_git_repo_with_progress(&opts, &provider, &mut running) {
            Ok(result) => emit("done", "Repository created", "done", Some(&result)),
            Err(e) => emit("create-failed", &e, "error", None),
        }
    });
    Ok(())
}

/// Detect if a directory is a git worktree and return parent repo info
#[derive(Debug, Serialize, Deserialize)]
struct WorktreeInfo {
    is_worktree: bool,
    parent_repo_path: Option<String>,
    parent_repo_name: Option<String>,
    branch: Option<String>,
    git_remote: Option<String>,
}

/// Normalize a filesystem path for comparison.
///
/// A folder picker and a stored project path routinely differ by a trailing
/// separator, and macOS and Windows are both case-insensitive in practice, so
/// a raw string compare would report "unknown repo" for a directory the user
/// can plainly see in their repo list.
fn normalize_repo_path(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

/// Find the project a repo root belongs to.
///
/// Matches on the repo root path first and the git remote second: two projects
/// can legitimately share a remote (a fork, or a second clone kept on purpose),
/// so the path is the more specific answer. Returns `None` for a directory that
/// belongs to no known project -- the caller refuses rather than importing,
/// because silently creating a repo entry would turn a mistyped path into a
/// stray project.
fn resolve_project_for_repo<'a>(
    projects: &'a [Project],
    repo_root: Option<&str>,
    git_remote: Option<&str>,
) -> Option<&'a Project> {
    let root = repo_root?;
    let key = normalize_repo_path(root);
    if let Some(hit) = projects
        .iter()
        .find(|p| normalize_repo_path(&p.directory) == key)
    {
        return Some(hit);
    }

    // Only a non-empty remote can match, or every remote-less project would
    // match every remote-less repo.
    let remote = git_remote.map(str::trim).filter(|r| !r.is_empty())?;
    projects.iter().find(|p| {
        p.git_remote
            .as_deref()
            .map(str::trim)
            .filter(|r| !r.is_empty())
            .is_some_and(|r| r.eq_ignore_ascii_case(remote))
    })
}

#[tauri::command]
fn detect_worktree_info(directory: String) -> Result<WorktreeInfo, String> {
    let dir = std::path::Path::new(&directory);
    let git_path = dir.join(".git");

    // In a worktree, .git is a FILE containing "gitdir: /path/to/main/.git/worktrees/<name>"
    // In a normal repo, .git is a DIRECTORY
    if git_path.is_file() {
        let content =
            std::fs::read_to_string(&git_path).map_err(|e| format!("Cannot read .git: {e}"))?;
        if let Some(gitdir) = content.trim().strip_prefix("gitdir: ") {
            // Parse parent repo from gitdir path
            // e.g., "C:/repos/myproject/.git/worktrees/my-worktree"
            let gitdir_path = std::path::Path::new(gitdir);
            // Walk up to find the .git directory (parent of "worktrees/<name>")
            let mut parent = gitdir_path;
            while let Some(p) = parent.parent() {
                if p.file_name().map(|n| n == ".git").unwrap_or(false) {
                    let repo_root = p.parent();
                    if let Some(root) = repo_root {
                        let repo_name = root
                            .file_name()
                            .and_then(|n| n.to_str())
                            .map(|s| s.to_string());
                        let remote = detect_git_remote(&root.to_string_lossy());
                        let branch = git_cmd()
                            .args(["branch", "--show-current"])
                            .current_dir(&directory)
                            .output()
                            .ok()
                            .and_then(|o| String::from_utf8(o.stdout).ok())
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());

                        return Ok(WorktreeInfo {
                            is_worktree: true,
                            parent_repo_path: Some(root.to_string_lossy().to_string()),
                            parent_repo_name: repo_name,
                            branch,
                            git_remote: remote,
                        });
                    }
                }
                parent = p;
            }
        }
    }

    // Not a worktree — check if it's a normal git repo
    if git_path.is_dir() {
        let repo_name = dir
            .file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.to_string());
        let branch = git_cmd()
            .args(["branch", "--show-current"])
            .current_dir(&directory)
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let remote = detect_git_remote(&directory);

        return Ok(WorktreeInfo {
            is_worktree: false,
            parent_repo_path: Some(directory),
            parent_repo_name: repo_name,
            branch,
            git_remote: remote,
        });
    }

    Ok(WorktreeInfo {
        is_worktree: false,
        parent_repo_path: None,
        parent_repo_name: None,
        branch: None,
        git_remote: None,
    })
}

// ── Copilot Config Discovery ───────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
struct CopilotConfigItem {
    name: String,
    category: String,
    source: String,
    path: String,
    description: Option<String>,
}

/// Read the first non-frontmatter line from a SKILL.md as description
fn read_skill_description(path: &std::path::Path) -> Option<String> {
    let content = std::fs::read_to_string(path).ok()?;
    let mut in_frontmatter = false;
    let mut past_frontmatter = false;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed == "---" {
            if !in_frontmatter && !past_frontmatter {
                in_frontmatter = true;
                continue;
            }
            if in_frontmatter {
                in_frontmatter = false;
                past_frontmatter = true;
                continue;
            }
        }
        if in_frontmatter {
            continue;
        }
        if past_frontmatter && !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    // No frontmatter — return first non-empty line
    content
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .map(|s| s.to_string())
}

// ── Settings ───────────────────────────────────────────────────────────

/// Rust Pocket relay (ADR 042): queues a verified phone request.
#[tauri::command]
fn learning_enqueue(
    state: State<'_, AppState>,
    request: serde_json::Value,
) -> Result<learning_jobs::Job, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    learning_jobs::enqueue_json(&db, request)
}

/// Rust Pocket relay: one job and its result, if it exists.
#[tauri::command]
fn learning_job(
    state: State<'_, AppState>,
    id: String,
) -> Result<Option<learning_jobs::Job>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    learning_jobs::get(&db, &id)
}

#[tauri::command]
fn get_setting(state: State<'_, AppState>, key: String) -> Result<Option<String>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let result = db.query_row("SELECT value FROM settings WHERE key = ?1", [&key], |row| {
        row.get::<_, Option<String>>(0)
    });
    match result {
        Ok(val) => Ok(val),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn set_setting(state: State<'_, AppState>, key: String, value: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
        [&key, &value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ── Git Hooks Discovery ────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GitHookEntry {
    pub name: String,
    pub path: String,
    pub content_preview: String,
}

#[tauri::command]
fn list_git_hooks(directory: String) -> Result<Vec<GitHookEntry>, String> {
    let dir = std::path::Path::new(&directory);

    // Check core.hooksPath first (e.g., husky v9 sets this)
    let configured_hooks_dir = git_cmd()
        .args(["config", "core.hooksPath"])
        .current_dir(&directory)
        .output()
        .ok()
        .and_then(|o| {
            if o.status.success() {
                let path_str = String::from_utf8_lossy(&o.stdout).trim().to_string();
                if !path_str.is_empty() {
                    // Resolve relative paths against repo root
                    let p = std::path::Path::new(&path_str);
                    if p.is_absolute() {
                        Some(p.to_path_buf())
                    } else {
                        Some(dir.join(&path_str))
                    }
                } else {
                    None
                }
            } else {
                None
            }
        });

    // Find the effective .git/hooks directory (fallback). Use
    // `git rev-parse --git-path hooks`, which correctly resolves to the
    // *common* git dir's hooks even inside a linked worktree (where .git
    // is a file pointing at <main>/.git/worktrees/<name> and that per-
    // worktree dir has no hooks/ of its own). Fall back to manual .git
    // parsing only if git isn't available.
    let default_hooks_dir = git_cmd()
        .args(["rev-parse", "--path-format=absolute", "--git-path", "hooks"])
        .current_dir(&directory)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| std::path::PathBuf::from(String::from_utf8_lossy(&o.stdout).trim().to_string()))
        .or_else(|| {
            let git_path = dir.join(".git");
            if git_path.is_dir() {
                Some(git_path.join("hooks"))
            } else if git_path.is_file() {
                std::fs::read_to_string(&git_path).ok().and_then(|content| {
                    content
                        .trim()
                        .strip_prefix("gitdir: ")
                        .map(|gitdir| std::path::PathBuf::from(gitdir).join("hooks"))
                })
            } else {
                None
            }
        });

    // Also check .husky directory (common hook manager)
    let husky_dir = dir.join(".husky");

    // Collect all hook directories to scan (deduplicated)
    let mut hook_dirs: Vec<(std::path::PathBuf, &str)> = Vec::new();
    if let Some(ref cfg_dir) = configured_hooks_dir {
        hook_dirs.push((cfg_dir.clone(), "active"));
    }
    if let Some(ref def_dir) = default_hooks_dir {
        if configured_hooks_dir.as_ref() != Some(def_dir) {
            hook_dirs.push((def_dir.clone(), "git"));
        }
    }
    if configured_hooks_dir.as_ref() != Some(&husky_dir) {
        hook_dirs.push((husky_dir, "husky"));
    }

    let mut hooks = Vec::new();

    for (hooks_path, source) in &hook_dirs {
        if !hooks_path.is_dir() {
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(hooks_path) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                // Skip .sample files and underscore dirs
                if name.ends_with(".sample") || name.starts_with('_') || name.starts_with('.') {
                    continue;
                }

                // Read content and check if it has actual commands (not just comments)
                if let Ok(content) = std::fs::read_to_string(&path) {
                    let has_commands = content.lines().any(|line| {
                        let trimmed = line.trim();
                        !trimmed.is_empty()
                            && !trimmed.starts_with('#')
                            && !trimmed.starts_with("#!/")
                    });
                    if !has_commands {
                        continue;
                    }

                    // Get first few non-comment lines as preview
                    let preview: String = content
                        .lines()
                        .filter(|l| {
                            let t = l.trim();
                            !t.is_empty() && !t.starts_with('#') && !t.starts_with("#!/")
                        })
                        .take(3)
                        .collect::<Vec<_>>()
                        .join(" | ");

                    hooks.push(GitHookEntry {
                        name: format!("{} ({})", name, source),
                        path: path.to_string_lossy().to_string(),
                        content_preview: if preview.len() > 120 {
                            format!("{}…", &preview[..120])
                        } else {
                            preview
                        },
                    });
                }
            }
        }
    }

    hooks.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(hooks)
}

#[tauri::command]
fn discover_copilot_config(
    workstream_dir: Option<String>,
) -> Result<Vec<CopilotConfigItem>, String> {
    let mut items = Vec::new();
    let home = dirs::home_dir().ok_or("No home directory")?;
    let copilot_dir = home.join(".copilot");

    // ── Global skills ──
    let skills_dir = copilot_dir.join("skills");
    if skills_dir.is_dir() {
        if let Ok(entries) = std::fs::read_dir(&skills_dir) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    let skill_md = entry.path().join("SKILL.md");
                    // Only show folders that actually contain a SKILL.md
                    if !skill_md.exists() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy().to_string();
                    let desc = read_skill_description(&skill_md);
                    items.push(CopilotConfigItem {
                        name,
                        category: "skill".into(),
                        source: "global".into(),
                        path: entry.path().to_string_lossy().to_string(),
                        description: desc,
                    });
                }
            }
        }
    }

    // ── Global extensions ──
    let ext_dir = copilot_dir.join("extensions");
    if ext_dir.is_dir() {
        if let Ok(entries) = std::fs::read_dir(&ext_dir) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    items.push(CopilotConfigItem {
                        name: entry.file_name().to_string_lossy().to_string(),
                        category: "extension".into(),
                        source: "global".into(),
                        path: entry.path().to_string_lossy().to_string(),
                        description: None,
                    });
                }
            }
        }
    }

    // ── Global agents ──
    let agents_dir = copilot_dir.join("agents");
    if agents_dir.is_dir() {
        if let Ok(entries) = std::fs::read_dir(&agents_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.ends_with(".agent.md") {
                    items.push(CopilotConfigItem {
                        name: name.trim_end_matches(".agent.md").to_string(),
                        category: "agent".into(),
                        source: "global".into(),
                        path: entry.path().to_string_lossy().to_string(),
                        description: None,
                    });
                }
            }
        }
    }

    // ── Global MCP servers ──
    let mcp_config = copilot_dir.join("mcp-config.json");
    if mcp_config.is_file() {
        if let Ok(content) = std::fs::read_to_string(&mcp_config) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&content) {
                // Traverse mcpServers or servers key
                let servers = json.get("mcpServers").or_else(|| json.get("servers"));
                if let Some(serde_json::Value::Object(map)) = servers {
                    for key in map.keys() {
                        items.push(CopilotConfigItem {
                            name: key.clone(),
                            category: "mcp_server".into(),
                            source: "global".into(),
                            path: mcp_config.to_string_lossy().to_string(),
                            description: None,
                        });
                    }
                }
            }
        }
    }

    // ── Global plugins (expand into skills/extensions/agents) ──
    let plugins_dir = copilot_dir.join("installed-plugins");
    if plugins_dir.is_dir() {
        // Walk into each plugin provider (e.g., copilot-plugins, rtmspi-marketplace)
        fn scan_plugin_dir(dir: &std::path::Path, items: &mut Vec<CopilotConfigItem>) {
            if let Ok(entries) = std::fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_dir() {
                        continue;
                    }

                    // Check for skills/ subdirectory
                    let skills_sub = path.join("skills");
                    if skills_sub.is_dir() {
                        if let Ok(skill_entries) = std::fs::read_dir(&skills_sub) {
                            for skill_entry in skill_entries.flatten() {
                                if skill_entry.path().is_dir() {
                                    let skill_md = skill_entry.path().join("SKILL.md");
                                    if skill_md.exists() {
                                        let name =
                                            skill_entry.file_name().to_string_lossy().to_string();
                                        let desc = read_skill_description(&skill_md);
                                        items.push(CopilotConfigItem {
                                            name,
                                            category: "skill".into(),
                                            source: "plugin".into(),
                                            path: skill_entry.path().to_string_lossy().to_string(),
                                            description: desc,
                                        });
                                    }
                                }
                            }
                        }
                    }

                    // Check for extensions/ subdirectory
                    let ext_sub = path.join("extensions");
                    if ext_sub.is_dir() {
                        if let Ok(ext_entries) = std::fs::read_dir(&ext_sub) {
                            for ext_entry in ext_entries.flatten() {
                                if ext_entry.path().is_dir() {
                                    items.push(CopilotConfigItem {
                                        name: ext_entry.file_name().to_string_lossy().to_string(),
                                        category: "extension".into(),
                                        source: "plugin".into(),
                                        path: ext_entry.path().to_string_lossy().to_string(),
                                        description: None,
                                    });
                                }
                            }
                        }
                    }

                    // Check for agents/ subdirectory
                    let agents_sub = path.join("agents");
                    if agents_sub.is_dir() {
                        if let Ok(agent_entries) = std::fs::read_dir(&agents_sub) {
                            for agent_entry in agent_entries.flatten() {
                                let aname = agent_entry.file_name().to_string_lossy().to_string();
                                if aname.ends_with(".agent.md") {
                                    items.push(CopilotConfigItem {
                                        name: aname.trim_end_matches(".agent.md").to_string(),
                                        category: "agent".into(),
                                        source: "plugin".into(),
                                        path: agent_entry.path().to_string_lossy().to_string(),
                                        description: None,
                                    });
                                }
                            }
                        }
                    }

                    // Recurse into subdirectories (providers contain multiple plugins)
                    scan_plugin_dir(&path, items);
                }
            }
        }
        scan_plugin_dir(&plugins_dir, &mut items);
    }

    // ── Global instructions ──
    let global_instructions = copilot_dir.join("copilot-instructions.md");
    if global_instructions.is_file() {
        items.push(CopilotConfigItem {
            name: "copilot-instructions.md".into(),
            category: "instruction".into(),
            source: "global".into(),
            path: global_instructions.to_string_lossy().to_string(),
            description: None,
        });
    }

    // ── Repo-level scanning ──
    if let Some(ref ws_dir) = workstream_dir {
        let ws_path = std::path::Path::new(ws_dir);

        // .github/extensions/
        let repo_ext = ws_path.join(".github").join("extensions");
        if repo_ext.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&repo_ext) {
                for entry in entries.flatten() {
                    if entry.path().is_dir() {
                        items.push(CopilotConfigItem {
                            name: entry.file_name().to_string_lossy().to_string(),
                            category: "extension".into(),
                            source: "repo".into(),
                            path: entry.path().to_string_lossy().to_string(),
                            description: None,
                        });
                    }
                }
            }
        }

        // .github/copilot-instructions.md
        let repo_instructions = ws_path.join(".github").join("copilot-instructions.md");
        if repo_instructions.is_file() {
            items.push(CopilotConfigItem {
                name: "copilot-instructions.md".into(),
                category: "instruction".into(),
                source: "repo".into(),
                path: repo_instructions.to_string_lossy().to_string(),
                description: None,
            });
        }

        // .github/instructions/**/*.instructions.md
        let instructions_dir = ws_path.join(".github").join("instructions");
        if instructions_dir.is_dir() {
            fn walk_instructions(dir: &std::path::Path, items: &mut Vec<CopilotConfigItem>) {
                if let Ok(entries) = std::fs::read_dir(dir) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.is_dir() {
                            walk_instructions(&path, items);
                        } else {
                            let name = entry.file_name().to_string_lossy().to_string();
                            if name.ends_with(".instructions.md") {
                                items.push(CopilotConfigItem {
                                    name: name.trim_end_matches(".instructions.md").to_string(),
                                    category: "instruction".into(),
                                    source: "repo".into(),
                                    path: path.to_string_lossy().to_string(),
                                    description: None,
                                });
                            }
                        }
                    }
                }
            }
            walk_instructions(&instructions_dir, &mut items);
        }

        // AGENTS.md
        let agents_md = ws_path.join("AGENTS.md");
        if agents_md.is_file() {
            items.push(CopilotConfigItem {
                name: "AGENTS.md".into(),
                category: "instruction".into(),
                source: "repo".into(),
                path: agents_md.to_string_lossy().to_string(),
                description: None,
            });
        }
    }

    Ok(items)
}

// ── Session Files & Todos from session-store.db ────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SessionFileEntry {
    pub file_path: String,
    pub tool_name: Option<String>,
    pub turn_index: Option<i32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SessionTodoEntry {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    /// Plan ownership (added for Plan tile). NULL on legacy DBs that
    /// haven't run the discipline-extension migration yet — we coerce
    /// to None on read so the frontend doesn't have to special-case
    /// missing column.
    pub plan_id: Option<String>,
}

/// One acceptance test, as `after-grill` records it.
///
/// `acceptance.md` is the human artifact and wins on conflict; this table is a
/// derived index. The tile reads the index because it carries the parts the
/// prose does not: current status, evidence and notes.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AcceptanceTestEntry {
    pub id: String,
    pub plan_id: String,
    pub at_id: String,
    pub title: String,
    pub validates: Option<String>,
    /// `agent` | `agent-partial` | `human-only`. Advisory: a runner attempts
    /// every test regardless of the tag.
    pub automation: Option<String>,
    /// `not_run` | `pass` | `pass_unverified` | `fail` | `blocked`.
    pub status: String,
    pub last_run_at: Option<String>,
    pub evidence: Option<String>,
    pub notes: Option<String>,
}

/// Read a file from within a session-state directory
#[tauri::command]
fn read_session_file(session_id: String, relative_path: String) -> Result<String, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let file_path = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join(&relative_path);

    if !file_path.exists() {
        return Err(format!("File not found: {}", relative_path));
    }

    std::fs::read_to_string(&file_path).map_err(|e| format!("Cannot read {}: {}", relative_path, e))
}

/// Write a file within a session-state directory. Rejects paths that try to
/// escape the session-state root via `..` components.
#[tauri::command]
fn write_session_file(
    session_id: String,
    relative_path: String,
    contents: String,
) -> Result<(), String> {
    if relative_path.split(['/', '\\']).any(|seg| seg == "..") {
        return Err("Invalid relative path".to_string());
    }
    let home = dirs::home_dir().ok_or("No home directory")?;
    let file_path = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join(&relative_path);

    if let Some(parent) = file_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Cannot create dir for {}: {}", relative_path, e))?;
    }

    std::fs::write(&file_path, contents)
        .map_err(|e| format!("Cannot write {}: {}", relative_path, e))
}

/// ── Code walkthrough trace index ──────────────────────────────────────
///
/// A recorded walkthrough lives in a JSON file written by
/// `scripts/trace-record.mjs`; that file is the source of truth. This table is
/// only an index, so the UI can list traces without parsing every file, and so
/// a trace produced by the CLI — which knows nothing about this database — can
/// be adopted after the fact.
///
/// The `*_in` functions take a `Connection` directly so they are unit-testable
/// against an in-memory database without standing up Tauri state.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CodeTrace {
    pub id: String,
    pub workstream_id: Option<String>,
    pub test_name: String,
    pub trace_path: String,
    pub commit_sha: String,
    pub step_count: i64,
    pub truncated: bool,
    pub recorded_at: String,
}

fn code_trace_from_row(row: &rusqlite::Row) -> rusqlite::Result<CodeTrace> {
    Ok(CodeTrace {
        id: row.get(0)?,
        workstream_id: row.get(1)?,
        test_name: row.get(2)?,
        trace_path: row.get(3)?,
        commit_sha: row.get(4)?,
        step_count: row.get(5)?,
        truncated: row.get::<_, i64>(6)? != 0,
        recorded_at: row.get(7)?,
    })
}

const CODE_TRACE_COLUMNS: &str =
    "id, workstream_id, test_name, trace_path, commit_sha, step_count, truncated, recorded_at";

fn upsert_code_trace_in(conn: &rusqlite::Connection, trace: &CodeTrace) -> Result<(), String> {
    // INSERT OR REPLACE: re-recording a trace should update it in place rather
    // than accumulate near-duplicate rows for the same id.
    conn.execute(
        "INSERT OR REPLACE INTO code_traces
         (id, workstream_id, test_name, trace_path, commit_sha, step_count, truncated, recorded_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![
            trace.id,
            trace.workstream_id,
            trace.test_name,
            trace.trace_path,
            trace.commit_sha,
            trace.step_count,
            i64::from(trace.truncated),
            trace.recorded_at,
        ],
    )
    .map_err(|e| format!("DB error: {e}"))?;
    Ok(())
}

fn list_code_traces_in(
    conn: &rusqlite::Connection,
    workstream_id: Option<&str>,
) -> Result<Vec<CodeTrace>, String> {
    // Newest first: the picker should surface the most recent recording, not
    // whichever happened to be inserted first.
    let rows = match workstream_id {
        Some(ws) => {
            // Unscoped traces are included deliberately: the recorder CLI
            // has no workstream context, so filtering them out would make
            // every CLI-recorded trace invisible in the UI.
            let sql = format!(
                "SELECT {CODE_TRACE_COLUMNS} FROM code_traces
                 WHERE workstream_id = ?1 OR workstream_id IS NULL
                 ORDER BY recorded_at DESC"
            );
            let mut stmt = conn.prepare(&sql).map_err(|e| format!("DB error: {e}"))?;
            let mapped = stmt
                .query_map([ws], code_trace_from_row)
                .map_err(|e| format!("DB error: {e}"))?;
            mapped.collect::<Result<Vec<_>, _>>()
        }
        None => {
            let sql =
                format!("SELECT {CODE_TRACE_COLUMNS} FROM code_traces ORDER BY recorded_at DESC");
            let mut stmt = conn.prepare(&sql).map_err(|e| format!("DB error: {e}"))?;
            let mapped = stmt
                .query_map([], code_trace_from_row)
                .map_err(|e| format!("DB error: {e}"))?;
            mapped.collect::<Result<Vec<_>, _>>()
        }
    };
    rows.map_err(|e| format!("DB error: {e}"))
}

fn get_code_trace_in(conn: &rusqlite::Connection, id: &str) -> Result<Option<CodeTrace>, String> {
    let sql = format!("SELECT {CODE_TRACE_COLUMNS} FROM code_traces WHERE id = ?1");
    match conn.query_row(&sql, [id], code_trace_from_row) {
        Ok(t) => Ok(Some(t)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(format!("DB error: {e}")),
    }
}

fn delete_code_trace_in(conn: &rusqlite::Connection, id: &str) -> Result<(), String> {
    // Deleting an already-absent row is not an error: the UI may be removing
    // something a concurrent re-record already replaced.
    conn.execute("DELETE FROM code_traces WHERE id = ?1", [id])
        .map_err(|e| format!("DB error: {e}"))?;
    Ok(())
}

#[tauri::command]
fn list_code_traces(
    state: State<'_, AppState>,
    workstream_id: Option<String>,
) -> Result<Vec<CodeTrace>, String> {
    let db = state.db.lock().unwrap();
    list_code_traces_in(&db, workstream_id.as_deref())
}

#[tauri::command]
fn get_code_trace(state: State<'_, AppState>, id: String) -> Result<Option<CodeTrace>, String> {
    let db = state.db.lock().unwrap();
    get_code_trace_in(&db, &id)
}

#[tauri::command]
fn delete_code_trace(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    delete_code_trace_in(&db, &id)
}

/// Register a trace file that the recorder CLI just wrote.
///
/// Reads the file to derive the indexed fields rather than trusting the
/// caller, so the index cannot drift from the file it points at.
#[tauri::command]
fn index_code_trace(
    state: State<'_, AppState>,
    trace_path: String,
    workstream_id: Option<String>,
) -> Result<CodeTrace, String> {
    let raw = std::fs::read_to_string(&trace_path)
        .map_err(|e| format!("Cannot read trace {trace_path}: {e}"))?;
    let parsed: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Trace {trace_path} is not valid JSON: {e}"))?;

    let version = parsed.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
    if version != 1 {
        return Err(format!(
            "Trace {trace_path} declares version {version}; this build supports version 1."
        ));
    }
    let field = |name: &str| -> Result<String, String> {
        parsed
            .get(name)
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .ok_or_else(|| format!("Trace {trace_path} is missing \"{name}\""))
    };

    let trace = CodeTrace {
        // Path-keyed: re-recording to the same file updates that row in place.
        id: trace_path.clone(),
        workstream_id,
        test_name: field("test")?,
        trace_path: trace_path.clone(),
        commit_sha: field("commitSha")?,
        step_count: parsed
            .get("steps")
            .and_then(|s| s.as_array())
            .map(|s| s.len() as i64)
            .unwrap_or(0),
        truncated: parsed
            .get("truncated")
            .and_then(|t| t.as_bool())
            .unwrap_or(false),
        recorded_at: field("recordedAt")?,
    };

    let db = state.db.lock().unwrap();
    upsert_code_trace_in(&db, &trace)?;
    Ok(trace)
}

/// How far a recorded trace has drifted from the working tree.
///
/// Replay is never blocked on this: the UI shows a banner and offers a
/// re-record. Remapping line numbers was rejected — silently pointing at the
/// wrong line is worse than an honest warning.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TraceStaleness {
    Fresh,
    /// HEAD has moved since the recording.
    HeadMoved,
    /// HEAD matches but there are uncommitted edits.
    TreeDirty,
    /// Not enough information to judge (e.g. git unavailable at record time).
    Unknown,
}

/// Pure staleness rule, split out so it is testable without a git repository.
fn classify_trace_staleness(recorded_sha: &str, head_sha: &str, dirty: bool) -> TraceStaleness {
    // The recorder writes "unknown" when git was unavailable. Asserting
    // staleness on no evidence would train the user to ignore the banner.
    if recorded_sha.is_empty()
        || head_sha.is_empty()
        || recorded_sha == "unknown"
        || head_sha == "unknown"
    {
        return TraceStaleness::Unknown;
    }
    // Compare by prefix: a trace may hold a short sha while `git rev-parse`
    // returns the full one, and a literal comparison would call every trace
    // stale.
    let matches = recorded_sha.starts_with(head_sha) || head_sha.starts_with(recorded_sha);
    if !matches {
        // Both conditions can hold at once; report the larger divergence.
        return TraceStaleness::HeadMoved;
    }
    if dirty {
        return TraceStaleness::TreeDirty;
    }
    TraceStaleness::Fresh
}

#[tauri::command]
fn trace_staleness(repo_dir: String, recorded_sha: String) -> Result<TraceStaleness, String> {
    let head = std::process::Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&repo_dir)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    let dirty = std::process::Command::new("git")
        .args(["status", "--porcelain"])
        .current_dir(&repo_dir)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| !String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false);

    Ok(classify_trace_staleness(&recorded_sha, &head, dirty))
}

/// Parse `--list` output from a libtest binary into test names.
///
/// Only `: test` entries are usable: a benchmark would launch but never reach
/// the breakpoint the recorder sets.
fn parse_test_list(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .filter_map(|line| line.trim().strip_suffix(": test"))
        .map(str::to_string)
        .collect()
}

fn rust_test_build_args(package: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "test".to_string(),
        "--no-run".to_string(),
        "--message-format=json".to_string(),
    ];
    if let Some(package) = package.filter(|p| !p.trim().is_empty()) {
        args.push("-p".to_string());
        args.push(package.trim().to_string());
    }
    args
}

fn rust_test_list_args(filter: Option<&str>) -> Vec<String> {
    let mut args = vec!["--list".to_string()];
    if let Some(filter) = filter.filter(|f| !f.trim().is_empty()) {
        args.push(filter.trim().to_string());
    }
    args
}

fn select_test_executables(stdout: &str) -> Vec<String> {
    let mut executables = Vec::new();
    for line in stdout.lines() {
        let Ok(msg) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let is_test = msg
            .get("profile")
            .and_then(|p| p.get("test"))
            .and_then(|t| t.as_bool())
            == Some(true);
        let Some(executable) = msg.get("executable").and_then(|e| e.as_str()) else {
            continue;
        };
        if is_test && !executables.iter().any(|e| e == executable) {
            executables.push(executable.to_string());
        }
    }
    executables
}

/// List the tests in a crate, for the walkthrough's entry-point picker.
///
/// Uses cargo's own listing rather than parsing Rust source, so the result is
/// authoritative and needs no syntax handling.
#[tauri::command]
async fn list_rust_tests(
    manifest_dir: String,
    package: Option<String>,
    filter: Option<String>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        list_rust_tests_blocking(&manifest_dir, package.as_deref(), filter.as_deref())
    })
    .await
    .map_err(|e| format!("Test discovery task failed: {e}"))?
}

fn list_rust_tests_blocking(
    manifest_dir: &str,
    package: Option<&str>,
    filter: Option<&str>,
) -> Result<Vec<String>, String> {
    // The caller passes a repo root; the crate is often in a subdirectory
    // (src-tauri/ for a Tauri app), so locate the manifest rather than
    // assuming cargo can run at the top.
    let manifest_dir = trace_record::find_cargo_manifest_dir(manifest_dir).ok_or_else(|| {
        format!("No Cargo.toml found in {manifest_dir} or its immediate subdirectories.")
    })?;
    let mut env = std::collections::HashMap::new();
    if let Some(path) = shell_env::resolved_path(&pty::default_shell()) {
        env.insert("PATH".to_string(), path);
    }
    let build_args = rust_test_build_args(package);
    let mut cargo = hidden_command("cargo");
    cargo
        .args(&build_args)
        .envs(&env)
        .current_dir(&manifest_dir);
    let build = cargo
        .output()
        .map_err(|e| format!("Cannot run cargo in {manifest_dir}: {e}"))?;
    if !build.status.success() {
        return Err(format!(
            "cargo {} failed: {}",
            build_args.join(" "),
            String::from_utf8_lossy(&build.stderr)
                .lines()
                .last()
                .unwrap_or("")
        ));
    }

    let executables = select_test_executables(&String::from_utf8_lossy(&build.stdout));
    if executables.is_empty() {
        return Err("cargo produced no test executable".to_string());
    }

    let list_args = rust_test_list_args(filter);
    let mut tests = Vec::new();
    for executable in executables {
        let mut command = hidden_command(&executable);
        command
            .args(&list_args)
            .envs(&env)
            .current_dir(&manifest_dir);
        let listed = command
            .output()
            .map_err(|e| format!("Cannot list tests in {executable}: {e}"))?;
        if !listed.status.success() {
            return Err(format!(
                "{} {} failed: {}",
                executable,
                list_args.join(" "),
                String::from_utf8_lossy(&listed.stderr)
                    .lines()
                    .last()
                    .unwrap_or("")
            ));
        }
        for test in parse_test_list(&String::from_utf8_lossy(&listed.stdout)) {
            if !tests.contains(&test) {
                tests.push(test);
            }
        }
    }
    tests.sort();
    Ok(tests)
}

/// Record a code walkthrough trace for `test_name`, writing the JSON under the
/// owning Copilot session (`session-state/<id>/files/traces/`) and indexing it.
///
/// Runs on a blocking thread so it never occupies Tauri's main/IPC thread: a
/// recording drives a debugger step by step and takes seconds to minutes.
/// Progress is emitted as `trace-record-progress` events so the tile can show
/// something other than a frozen button.
///
/// The environment is repaired via `shell_env` first. A Dock-launched app
/// inherits launchd's stunted PATH (ADR 017), which would hide `cargo`, `git`
/// and the debug adapter and make this fail with a confusing "not found".
#[tauri::command]
async fn record_code_trace(
    app: AppHandle,
    test_name: String,
    manifest_dir: String,
    repo_root: String,
    session_id: Option<String>,
    max_steps: Option<u32>,
    package: Option<String>,
) -> Result<String, String> {
    let manifest_dir = trace_record::find_cargo_manifest_dir(&manifest_dir).ok_or_else(|| {
        format!("No Cargo.toml found in {manifest_dir} or its immediate subdirectories.")
    })?;
    let opts = trace_record::RecordOptions {
        test: test_name,
        manifest_dir,
        repo_root: repo_root.clone(),
        package,
        max_steps: max_steps.unwrap_or(2000),
    };

    tauri::async_runtime::spawn_blocking(move || {
        let mut env = std::collections::HashMap::new();
        if let Some(path) = shell_env::resolved_path(&pty::default_shell()) {
            env.insert("PATH".to_string(), path);
        }
        let env = if env.is_empty() { None } else { Some(env) };

        let app_for_progress = app.clone();
        let trace = trace_record::record_trace(&opts, env, move |phase, steps| {
            let _ = app_for_progress.emit(
                "trace-record-progress",
                serde_json::json!({ "phase": phase, "steps": steps }),
            );
        })?;

        // Traces live under the Copilot session, never in the repo: they are a
        // personal reading aid, and writing them into the working tree would
        // pollute `git status` in every repo the user opens.
        let home = dirs::home_dir().ok_or("No home directory")?;
        let dir = trace_record::trace_output_dir(&home, session_id.as_deref());
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
        let safe_name = opts.test.replace("::", "__");
        let path = dir.join(format!("{safe_name}.json"));
        let json = serde_json::to_string_pretty(&trace)
            .map_err(|e| format!("Cannot serialise trace: {e}"))?;
        std::fs::write(&path, json).map_err(|e| format!("Cannot write {}: {e}", path.display()))?;

        Ok(path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Recording task failed: {e}"))?
}

/// Returns the absolute path of `~/.copilot/session-state/<id>` so the
/// frontend can list it with the regular list_directory + read_file APIs.
/// Errors if the directory doesn't exist.
#[tauri::command]
fn session_state_dir(session_id: String) -> Result<String, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let dir = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id);
    if !dir.is_dir() {
        return Err(format!("session-state dir not found for {session_id}"));
    }
    Ok(dir.to_string_lossy().to_string())
}

/// List checkpoints for a session
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CheckpointEntry {
    pub number: i32,
    pub title: String,
    pub file_name: String,
}

#[tauri::command]
fn list_session_checkpoints(session_id: String) -> Result<Vec<CheckpointEntry>, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let cp_dir = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join("checkpoints");

    if !cp_dir.exists() {
        return Ok(Vec::new());
    }

    // Parse index.md for checkpoint list
    let index_path = cp_dir.join("index.md");
    if !index_path.exists() {
        return Ok(Vec::new());
    }

    let content =
        std::fs::read_to_string(&index_path).map_err(|e| format!("Cannot read index.md: {e}"))?;

    let mut entries = Vec::new();
    for line in content.lines() {
        // Parse table rows: "| 1 | Title | filename.md |"
        let parts: Vec<&str> = line.split('|').map(|s| s.trim()).collect();
        if parts.len() >= 4 {
            if let Ok(num) = parts[1].parse::<i32>() {
                entries.push(CheckpointEntry {
                    number: num,
                    title: parts[2].to_string(),
                    file_name: parts[3].to_string(),
                });
            }
        }
    }
    Ok(entries)
}

/// Read recent events from events.jsonl
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct EventEntry {
    pub event_type: String,
    pub timestamp: String,
    pub tool: Option<String>,
    pub summary: Option<String>,
}

#[tauri::command]
fn list_session_events(
    session_id: String,
    limit: Option<usize>,
) -> Result<Vec<EventEntry>, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let events_path = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join("events.jsonl");

    if !events_path.exists() {
        return Ok(Vec::new());
    }

    let lines = crate::session_poller::tail_file(&events_path, limit.unwrap_or(200));
    let mut entries = Vec::new();

    for line in &lines {
        let event: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };

        let event_type = event
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let timestamp = event
            .get("timestamp")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        // Skip hook events (too noisy)
        if event_type.starts_with("hook.") {
            continue;
        }

        let tool = event
            .get("data")
            .and_then(|d| d.get("toolName"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        let summary = match event_type.as_str() {
            "tool.execution_start" => tool.as_ref().map(|t| format!("Running {t}")),
            "tool.execution_complete" => {
                let success = event
                    .get("data")
                    .and_then(|d| d.get("success"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                Some(if success {
                    "✓ Done".into()
                } else {
                    "✗ Failed".into()
                })
            }
            "assistant.message" => {
                let tools = event
                    .get("data")
                    .and_then(|d| d.get("toolRequests"))
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                if tools > 0 {
                    Some(format!(
                        "{tools} tool call{}",
                        if tools > 1 { "s" } else { "" }
                    ))
                } else {
                    Some("Response".into())
                }
            }
            "user.message" => Some("User prompt".into()),
            "subagent.started" => Some("Background agent started".into()),
            "subagent.completed" => Some("Background agent done".into()),
            "session.start" | "session.resume" => Some("Session started".into()),
            "skill.invoked" => event
                .get("data")
                .and_then(|d| d.get("skillName"))
                .and_then(|v| v.as_str())
                .map(|s| format!("Skill: {s}")),
            _ => None,
        };

        entries.push(EventEntry {
            event_type,
            timestamp,
            tool,
            summary,
        });
    }

    // Reverse so newest first
    entries.reverse();
    Ok(entries)
}

#[tauri::command]
fn query_session_files(session_id: String) -> Result<Vec<SessionFileEntry>, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let files_dir = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join("files");

    if !files_dir.exists() || !files_dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut entries = Vec::new();
    fn walk_files(dir: &std::path::Path, entries: &mut Vec<SessionFileEntry>) {
        if let Ok(read) = std::fs::read_dir(dir) {
            for entry in read.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk_files(&path, entries);
                } else if path.is_file() {
                    let size = path.metadata().map(|m| m.len()).unwrap_or(0);
                    entries.push(SessionFileEntry {
                        file_path: path.to_string_lossy().to_string(),
                        tool_name: Some(format_file_size(size)),
                        turn_index: None,
                    });
                }
            }
        }
    }
    walk_files(&files_dir, &mut entries);
    Ok(entries)
}

fn format_file_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes}B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1}KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1}MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

#[tauri::command]
fn query_session_todos(session_id: String) -> Result<Vec<SessionTodoEntry>, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let session_db_path = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join("session.db");

    if !session_db_path.exists() {
        return Ok(Vec::new());
    }

    let conn = Connection::open_with_flags(
        &session_db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())?;

    let table_exists: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type='table' AND name='todos'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(false);

    if !table_exists {
        return Ok(Vec::new());
    }

    // The `plan_id` column may or may not exist depending on whether
    // the discipline-guardian migration has run. Probe sqlite_master and
    // pick the right SELECT.
    let has_plan_id: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('todos') WHERE name='plan_id'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(false);
    let sql = if has_plan_id {
        "SELECT id, title, description, status, plan_id FROM todos ORDER BY created_at DESC"
    } else {
        "SELECT id, title, description, status, NULL AS plan_id FROM todos ORDER BY created_at DESC"
    };

    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            Ok(SessionTodoEntry {
                id: row.get(0)?,
                title: row.get(1)?,
                description: row.get(2)?,
                status: row.get(3)?,
                plan_id: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut entries = Vec::new();
    for entry in rows.flatten() {
        entries.push(entry);
    }
    Ok(entries)
}

// ── Plan tile commands ─────────────────────────────────────────────────
//
// These read the session DB (RO) for the data the Plan tile needs:
//   - all plans (active + superseded) for the History tab
//   - which plan_id is current (singleton row in current_plan)
//   - todo dependency edges for the Graph tab
//
// They all gracefully return empty/None when the corresponding tables or
// columns are missing — older session DBs predate the discipline
// extension's migration.

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PlanEntry {
    pub id: String,
    pub title: Option<String>,
    pub status: String,
    pub created_at: String,
    pub superseded_at: Option<String>,
    pub plan_md_snapshot: Option<String>,
}

fn open_session_db_ro(session_id: &str) -> Option<Connection> {
    let home = dirs::home_dir()?;
    let path = home
        .join(".copilot")
        .join("session-state")
        .join(session_id)
        .join("session.db");
    if !path.exists() {
        return None;
    }
    Connection::open_with_flags(
        &path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type='table' AND name = ?1",
        [name],
        |row| row.get(0),
    )
    .unwrap_or(false)
}

/// All plans (active + superseded), most recent first.
#[tauri::command]
fn query_session_plans(session_id: String) -> Result<Vec<PlanEntry>, String> {
    let conn = match open_session_db_ro(&session_id) {
        Some(c) => c,
        None => return Ok(Vec::new()),
    };
    query_session_plans_impl(&conn)
}

fn query_session_plans_impl(conn: &Connection) -> Result<Vec<PlanEntry>, String> {
    if !table_exists(conn, "plans") {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(
            "SELECT id, title, status, created_at, superseded_at, plan_md_snapshot
             FROM plans ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(PlanEntry {
                id: row.get(0)?,
                title: row.get(1)?,
                status: row.get(2)?,
                created_at: row.get(3)?,
                superseded_at: row.get(4)?,
                plan_md_snapshot: row.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    for r in rows.flatten() {
        entries.push(r);
    }
    Ok(entries)
}

/// The id of the plan referenced by `current_plan` (singleton row id=1),
/// or None if the table is missing / empty.
#[tauri::command]
fn query_session_current_plan(session_id: String) -> Result<Option<String>, String> {
    let conn = match open_session_db_ro(&session_id) {
        Some(c) => c,
        None => return Ok(None),
    };
    Ok(query_session_current_plan_impl(&conn))
}

fn query_session_current_plan_impl(conn: &Connection) -> Option<String> {
    if !table_exists(conn, "current_plan") {
        return None;
    }
    conn.query_row("SELECT plan_id FROM current_plan WHERE id = 1", [], |row| {
        row.get(0)
    })
    .ok()
}

/// A row of the session's `plan_review_findings` (adversarial-review skill),
/// for the Plan graph's drill-down (ADR 050).
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReviewFindingEntry {
    pub id: String,
    pub plan_id: String,
    pub severity: Option<String>,
    pub file: Option<String>,
    pub line: Option<i64>,
    pub body: String,
    pub status: String,
    pub todo_id: Option<String>,
}

#[tauri::command]
fn query_session_review_findings(session_id: String) -> Result<Vec<ReviewFindingEntry>, String> {
    match open_session_db_ro(&session_id) {
        Some(conn) => query_session_review_findings_impl(&conn),
        None => Ok(Vec::new()),
    }
}

/// `todo_id` is a later column of the table: older session.dbs lack it.
fn query_session_review_findings_impl(
    conn: &Connection,
) -> Result<Vec<ReviewFindingEntry>, String> {
    if !table_exists(conn, "plan_review_findings") {
        return Ok(Vec::new());
    }
    let has_todo_id = conn
        .prepare(
            "SELECT name FROM pragma_table_info('plan_review_findings') WHERE name = 'todo_id'",
        )
        .and_then(|mut stmt| stmt.exists([]))
        .unwrap_or(false);
    let sql = format!(
        "SELECT id, plan_id, severity, file, line, body, status, {} FROM plan_review_findings ORDER BY created_at, id",
        if has_todo_id { "todo_id" } else { "NULL" }
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ReviewFindingEntry {
                id: row.get(0)?,
                plan_id: row.get(1)?,
                severity: row.get(2)?,
                file: row.get(3)?,
                line: row.get(4)?,
                body: row.get(5)?,
                status: row.get(6)?,
                todo_id: row.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TodoDepEntry {
    pub todo_id: String,
    pub depends_on: String,
}

/// Edges in the todo dependency graph: `depends_on` must be done before
/// `todo_id` can be started.
#[tauri::command]
fn query_session_todo_deps(session_id: String) -> Result<Vec<TodoDepEntry>, String> {
    let conn = match open_session_db_ro(&session_id) {
        Some(c) => c,
        None => return Ok(Vec::new()),
    };
    query_session_todo_deps_impl(&conn)
}

/// A session's todos as (id, status), for a feature run's status history.
fn session_todo_statuses(conn: &Connection) -> Vec<(String, String)> {
    if !table_exists(conn, "todos") {
        return Vec::new();
    }
    let Ok(mut stmt) = conn.prepare("SELECT id, status FROM todos ORDER BY rowid") else {
        return Vec::new();
    };
    stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
}

fn query_session_todo_deps_impl(conn: &Connection) -> Result<Vec<TodoDepEntry>, String> {
    if !table_exists(conn, "todo_deps") {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare("SELECT todo_id, depends_on FROM todo_deps")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(TodoDepEntry {
                todo_id: row.get(0)?,
                depends_on: row.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    for r in rows.flatten() {
        entries.push(r);
    }
    Ok(entries)
}

// ── Session features (Plan tile redesign) ──────────────────────────────

/// Per-feature summary the redesigned Plan tile renders. Joins folder
/// state under `<session>/files/features/<name>/` with the session's
/// `plans` + `todos` SQLite tables. Field names are camelCase via serde
/// to match the TS `FeatureSummary` interface.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeatureSummary {
    pub name: String,
    pub has_grill_me: bool,
    pub has_plan: bool,
    pub grill_me_path: Option<String>,
    pub plan_path: Option<String>,
    /// `<feature>/acceptance.md`, found on its own (a run may skip the grill).
    #[serde(default)]
    pub acceptance_path: Option<String>,
    pub plan_id: Option<String>,
    pub plan_title: Option<String>,
    pub plan_status: Option<String>,
    pub plan_created_at: Option<String>,
    pub derived_status: String,
    pub todos_total: i64,
    pub todos_done: i64,
    pub todos_in_progress: i64,
    pub todos_blocked: i64,
    pub last_touched_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionFeaturesPayload {
    pub features: Vec<FeatureSummary>,
    pub current_plan_id: Option<String>,
}

/// Raw plan row read from the session DB. We keep the parsed shape
/// internal so the reconciliation logic can operate on simple types.
#[derive(Debug, Clone)]
struct RawPlanRow {
    id: String,
    feature_name: String,
    title: String,
    status: String,
    created_at: String,
    todos_last_updated_at: Option<String>,
    todos_total: i64,
    todos_done: i64,
    todos_in_progress: i64,
    todos_blocked: i64,
}

/// Raw folder row stat'd from disk.
#[derive(Debug, Clone)]
struct RawFolderRow {
    name: String,
    has_grill_me: bool,
    has_plan: bool,
    grill_me_path: Option<String>,
    plan_path: Option<String>,
    acceptance_path: Option<String>,
    files_last_mtime: Option<String>,
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> bool {
    let q = format!(
        "SELECT COUNT(*) > 0 FROM pragma_table_info('{}') WHERE name = ?1",
        table
    );
    conn.query_row(&q, [column], |row| row.get::<_, bool>(0))
        .unwrap_or(false)
}

/// Reads `plans` joined with todo status counts. Returns empty when the
/// `plans` table doesn't exist OR the `feature_name` column hasn't been
/// added yet (only the feature-plan skill creates it; pre-skill DBs
/// don't have it).
fn read_session_plans(conn: &Connection) -> Vec<RawPlanRow> {
    if !table_exists(conn, "plans") {
        return Vec::new();
    }
    if !column_exists(conn, "plans", "feature_name") {
        return Vec::new();
    }
    let has_todos = table_exists(conn, "todos");
    let mut stmt = match conn.prepare(
        "SELECT id, feature_name, title, status, created_at FROM plans WHERE feature_name IS NOT NULL",
    ) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
        ))
    });
    let mut out = Vec::new();
    let iter = match rows {
        Ok(it) => it,
        Err(_) => return out,
    };
    for r in iter.flatten() {
        let (id, feature_name, title, status, created_at) = r;
        let Some(feature_name) = feature_name else {
            continue;
        };
        let row = RawPlanRow {
            id: id.clone(),
            feature_name,
            title: title.unwrap_or_else(|| id.clone()),
            status: status.unwrap_or_else(|| "active".to_string()),
            created_at: created_at.unwrap_or_default(),
            todos_last_updated_at: None,
            todos_total: 0,
            todos_done: 0,
            todos_in_progress: 0,
            todos_blocked: 0,
        };
        out.push(row);
    }
    if has_todos {
        for row in out.iter_mut() {
            populate_todo_counts(conn, row);
        }
    }
    out
}

fn populate_todo_counts(conn: &Connection, row: &mut RawPlanRow) {
    // status counts
    let mut stmt = match conn
        .prepare("SELECT status, COUNT(*) FROM todos WHERE plan_id = ?1 GROUP BY status")
    {
        Ok(s) => s,
        Err(_) => return,
    };
    let iter = stmt.query_map([&row.id], |r| {
        Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?))
    });
    if let Ok(it) = iter {
        for r in it.flatten() {
            let (status, count) = r;
            row.todos_total += count;
            match status.as_deref() {
                Some("done") => row.todos_done += count,
                Some("in_progress") => row.todos_in_progress += count,
                Some("blocked") => row.todos_blocked += count,
                _ => {}
            }
        }
    }
    // latest updated_at (column may not exist on legacy todos tables)
    if column_exists(conn, "todos", "updated_at") {
        if let Ok(latest) = conn.query_row::<Option<String>, _, _>(
            "SELECT MAX(updated_at) FROM todos WHERE plan_id = ?1",
            [&row.id],
            |r| r.get(0),
        ) {
            row.todos_last_updated_at = latest;
        }
    }
}

/// Resolves `current_plan_id` from `session_state` (feature-plan skill)
/// or falls back to `current_plan.plan_id` (legacy discipline extension).
fn read_current_plan_id(conn: &Connection) -> Option<String> {
    if table_exists(conn, "session_state") {
        if let Ok(v) = conn.query_row::<Option<String>, _, _>(
            "SELECT value FROM session_state WHERE key = 'current_plan_id'",
            [],
            |r| r.get(0),
        ) {
            if v.is_some() {
                return v;
            }
        }
    }
    query_session_current_plan_impl(conn)
}

/// Walks `<session>/files/features/*` and returns one row per directory.
fn list_feature_folders(features_dir: &std::path::Path) -> Vec<RawFolderRow> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(features_dir) {
        Ok(e) => e,
        Err(_) => return out,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
            continue;
        };
        let grill = path.join("grill-me.md");
        let plan = path.join("plan.md");
        let has_grill_me = grill.is_file();
        let has_plan = plan.is_file();
        let grill_me_path = if has_grill_me {
            Some(grill.to_string_lossy().to_string())
        } else {
            None
        };
        let plan_path = if has_plan {
            Some(plan.to_string_lossy().to_string())
        } else {
            None
        };
        let acceptance = path.join("acceptance.md");
        let acceptance_path = acceptance
            .is_file()
            .then(|| acceptance.to_string_lossy().to_string());
        let files_last_mtime = newest_mtime_iso(&[&grill, &plan, &acceptance]);
        out.push(RawFolderRow {
            name,
            has_grill_me,
            has_plan,
            grill_me_path,
            plan_path,
            acceptance_path,
            files_last_mtime,
        });
    }
    out
}

fn newest_mtime_iso(paths: &[&std::path::Path]) -> Option<String> {
    let mut newest: Option<std::time::SystemTime> = None;
    for p in paths {
        if let Ok(meta) = std::fs::metadata(p) {
            if let Ok(m) = meta.modified() {
                newest = Some(match newest {
                    Some(prev) if prev > m => prev,
                    _ => m,
                });
            }
        }
    }
    newest.and_then(system_time_to_iso)
}

fn system_time_to_iso(t: std::time::SystemTime) -> Option<String> {
    let dur = t.duration_since(std::time::UNIX_EPOCH).ok()?;
    let secs = dur.as_secs() as i64;
    let nanos = dur.subsec_nanos();
    // Minimal ISO-8601 UTC; same string-compare ordering as the TS side.
    let (year, month, day, hour, min, sec) = epoch_to_ymd_hms(secs);
    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year,
        month,
        day,
        hour,
        min,
        sec,
        nanos / 1_000_000
    ))
}

/// Pure helper: epoch seconds → (year, month, day, hour, min, sec) in UTC.
/// Hand-rolled because we don't want a `chrono` dependency for one timestamp.
fn epoch_to_ymd_hms(secs: i64) -> (i32, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let seconds_in_day = secs.rem_euclid(86_400) as u32;
    let hour = seconds_in_day / 3600;
    let min = (seconds_in_day % 3600) / 60;
    let sec = seconds_in_day % 60;
    // Days since 1970-01-01 → civil date (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if m <= 2 { y + 1 } else { y } as i32;
    (year, m, d, hour, min, sec)
}

/// Reconciles folder list + plan list into the final summaries.
/// Mirrors the TS `reconcileFeatures` in `src/domain/feature-discovery.ts`.
fn reconcile_features(folders: Vec<RawFolderRow>, plans: Vec<RawPlanRow>) -> Vec<FeatureSummary> {
    // Latest-wins per feature_name.
    let mut latest: std::collections::HashMap<String, RawPlanRow> =
        std::collections::HashMap::new();
    for p in plans {
        let key = p.feature_name.clone();
        if let Some(existing) = latest.get(&key) {
            if p.created_at > existing.created_at {
                latest.insert(key, p);
            }
        } else {
            latest.insert(key, p);
        }
    }
    let folder_names: std::collections::HashSet<String> =
        folders.iter().map(|f| f.name.clone()).collect();

    let mut sorted_folders = folders;
    sorted_folders.sort_by(|a, b| a.name.cmp(&b.name));

    let mut out = Vec::new();
    for folder in &sorted_folders {
        let plan = latest.get(&folder.name).cloned();
        out.push(make_summary(folder, plan.as_ref()));
    }
    let mut orphans: Vec<RawPlanRow> = latest
        .into_values()
        .filter(|p| !folder_names.contains(&p.feature_name))
        .collect();
    orphans.sort_by(|a, b| a.feature_name.cmp(&b.feature_name));
    for p in orphans {
        out.push(make_orphan_summary(&p));
    }
    out
}

fn make_summary(folder: &RawFolderRow, plan: Option<&RawPlanRow>) -> FeatureSummary {
    let derived_status = match plan.map(|p| p.status.as_str()) {
        Some("completed") => "completed",
        Some("archived") => "archived",
        Some("active") | Some(_) if plan.is_some() => "active",
        _ => "drafting",
    }
    .to_string();
    let last_touched_at = compute_last_touched(folder.files_last_mtime.as_deref(), plan);
    FeatureSummary {
        name: folder.name.clone(),
        has_grill_me: folder.has_grill_me,
        has_plan: folder.has_plan,
        grill_me_path: folder.grill_me_path.clone(),
        plan_path: folder.plan_path.clone(),
        acceptance_path: folder.acceptance_path.clone(),
        plan_id: plan.map(|p| p.id.clone()),
        plan_title: plan.map(|p| p.title.clone()),
        plan_status: plan.map(|p| p.status.clone()),
        plan_created_at: plan.map(|p| p.created_at.clone()),
        derived_status,
        todos_total: plan.map(|p| p.todos_total).unwrap_or(0),
        todos_done: plan.map(|p| p.todos_done).unwrap_or(0),
        todos_in_progress: plan.map(|p| p.todos_in_progress).unwrap_or(0),
        todos_blocked: plan.map(|p| p.todos_blocked).unwrap_or(0),
        last_touched_at,
    }
}

fn make_orphan_summary(p: &RawPlanRow) -> FeatureSummary {
    FeatureSummary {
        name: p.feature_name.clone(),
        has_grill_me: false,
        has_plan: false,
        grill_me_path: None,
        plan_path: None,
        acceptance_path: None,
        plan_id: Some(p.id.clone()),
        plan_title: Some(p.title.clone()),
        plan_status: Some(p.status.clone()),
        plan_created_at: Some(p.created_at.clone()),
        derived_status: "orphan".to_string(),
        todos_total: p.todos_total,
        todos_done: p.todos_done,
        todos_in_progress: p.todos_in_progress,
        todos_blocked: p.todos_blocked,
        last_touched_at: p
            .todos_last_updated_at
            .clone()
            .unwrap_or_else(|| p.created_at.clone()),
    }
}

fn compute_last_touched(files_mtime: Option<&str>, plan: Option<&RawPlanRow>) -> String {
    let candidates: Vec<&str> = [
        files_mtime,
        plan.and_then(|p| p.todos_last_updated_at.as_deref()),
        plan.map(|p| p.created_at.as_str()),
    ]
    .into_iter()
    .flatten()
    .filter(|s| !s.is_empty())
    .collect();
    if candidates.is_empty() {
        return String::new();
    }
    candidates
        .into_iter()
        .max()
        .map(String::from)
        .unwrap_or_default()
}

#[tauri::command]
fn list_session_features(session_id: String) -> Result<SessionFeaturesPayload, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let session_dir = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id);
    if !session_dir.is_dir() {
        return Ok(SessionFeaturesPayload {
            features: Vec::new(),
            current_plan_id: None,
        });
    }
    let features_dir = session_dir.join("files").join("features");
    let folders = if features_dir.is_dir() {
        list_feature_folders(&features_dir)
    } else {
        Vec::new()
    };
    let (plans, current_plan_id) = match open_session_db_ro(&session_id) {
        Some(conn) => (read_session_plans(&conn), read_current_plan_id(&conn)),
        None => (Vec::new(), None),
    };
    let features = reconcile_features(folders, plans);
    Ok(SessionFeaturesPayload {
        features,
        current_plan_id,
    })
}

/// Highest mtime across the features dir tree + the session DB. Used by
/// the per-session polling loop to detect "something changed".
fn session_features_signature(session_id: &str) -> Option<std::time::SystemTime> {
    let home = dirs::home_dir()?;
    let session_dir = home.join(".copilot").join("session-state").join(session_id);
    let mut newest: Option<std::time::SystemTime> = None;
    let mut bump = |t: std::time::SystemTime| {
        newest = Some(match newest {
            Some(prev) if prev > t => prev,
            _ => t,
        });
    };
    // Session DB mtime.
    let db = session_dir.join("session.db");
    if let Ok(meta) = std::fs::metadata(&db) {
        if let Ok(m) = meta.modified() {
            bump(m);
        }
    }
    // Features dir tree: just iterate the immediate folder + 1 level
    // of files (grill-me.md, plan.md). That covers the skill's writes
    // without paying for a recursive walk.
    let features_dir = session_dir.join("files").join("features");
    if let Ok(entries) = std::fs::read_dir(&features_dir) {
        for e in entries.flatten() {
            if let Ok(meta) = std::fs::metadata(e.path()) {
                if let Ok(m) = meta.modified() {
                    bump(m);
                }
            }
            if let Ok(inner) = std::fs::read_dir(e.path()) {
                for f in inner.flatten() {
                    if let Ok(meta) = std::fs::metadata(f.path()) {
                        if let Ok(m) = meta.modified() {
                            bump(m);
                        }
                    }
                }
            }
        }
    }
    newest
}

#[tauri::command]
fn watch_session_features(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let mut guard = state.features_watchers.lock().unwrap();
    if guard.contains_key(&session_id) {
        return Ok(()); // idempotent
    }
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_clone = stop.clone();
    let session = session_id.clone();
    let app_clone = app.clone();
    std::thread::spawn(move || {
        // Baseline so the first tick doesn't emit if nothing has changed
        // since the watcher was started.
        let mut last = session_features_signature(&session);
        while !stop_clone.load(std::sync::atomic::Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_secs(1));
            if stop_clone.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            let current = session_features_signature(&session);
            if current != last {
                last = current;
                let _ = app_clone.emit(
                    "session-features-changed",
                    serde_json::json!({ "sessionId": session.clone() }),
                );
            }
        }
    });
    guard.insert(session_id, FeaturesWatcherHandle { stop });
    Ok(())
}

#[tauri::command]
fn unwatch_session_features(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let mut guard = state.features_watchers.lock().unwrap();
    guard.remove(&session_id); // Drop impl signals the thread to stop
    Ok(())
}

/// Marks a feature plan completed from the Plan tile: flips
/// `plans.status` to 'completed', clears `session_state.current_plan_id`
/// when it points at this plan, and rewrites the `plan.md` front-matter
/// (`status: completed` + `completed_at`). Mirrors the
/// `complete-feature-plan` skill so the UI button and the skill stay in
/// sync. Best-effort on the file rewrite — a missing plan.md doesn't
/// fail the SQL update.
/// Lists a plan's acceptance tests.
///
/// Returns empty rather than erroring when the table is absent: a feature
/// planned before `after-grill` existed simply has no tests, and the tile hides
/// the tab rather than showing a failure.
#[tauri::command]
fn query_session_acceptance_tests(
    session_id: String,
    plan_id: String,
) -> Result<Vec<AcceptanceTestEntry>, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let db_path = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join("session.db");
    if !db_path.exists() {
        return Ok(Vec::new());
    }
    let conn = Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())?;
    if !table_exists(&conn, "acceptance_tests") {
        return Ok(Vec::new());
    }
    read_acceptance_tests(&conn, &plan_id)
}

fn read_acceptance_tests(
    conn: &Connection,
    plan_id: &str,
) -> Result<Vec<AcceptanceTestEntry>, String> {
    let mut statement = conn
        .prepare(
            "SELECT id, plan_id, at_id, title, validates, automation, status,
                    last_run_at, evidence, notes
             FROM acceptance_tests WHERE plan_id = ?1",
        )
        .map_err(|e| format!("DB error: {e}"))?;
    let rows = statement
        .query_map([plan_id], |row| {
            Ok(AcceptanceTestEntry {
                id: row.get(0)?,
                plan_id: row.get(1)?,
                at_id: row.get(2)?,
                title: row.get(3)?,
                validates: row.get(4)?,
                automation: row.get(5)?,
                status: row.get(6)?,
                last_run_at: row.get(7)?,
                evidence: row.get(8)?,
                notes: row.get(9)?,
            })
        })
        .map_err(|e| format!("DB error: {e}"))?;
    let mut tests = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("DB error: {e}"))?;
    // `AT-10` must follow `AT-9`, so sort on the number rather than the string.
    tests.sort_by_key(|test| acceptance_sort_key(&test.at_id));
    Ok(tests)
}

/// Orders `AT-n` ids numerically, keeping anything unparseable at the end.
fn acceptance_sort_key(at_id: &str) -> (u32, String) {
    let digits: String = at_id.chars().filter(|c| c.is_ascii_digit()).collect();
    match digits.parse::<u32>() {
        Ok(number) => (number, at_id.to_string()),
        Err(_) => (u32::MAX, at_id.to_string()),
    }
}

/// Statuses an acceptance test may hold.
///
/// `pass_unverified` is a pass the agent reached by its own judgement of a
/// screenshot rather than a mechanical signal. It is kept distinct from `pass`
/// on purpose: a judgement-based pass is what would let a validation loop
/// declare itself finished on a guess, so it needs a human to promote it.
const ACCEPTANCE_STATUSES: &[&str] = &["not_run", "pass", "pass_unverified", "fail", "blocked"];

/// Records the outcome of running an acceptance test.
///
/// Writes only `status`, `last_run_at`, `evidence` and `notes` -- never the
/// title or body. `after-grill` is explicit that a test's prose belongs to the
/// user: if a test is wrong, it gets said out loud, not edited underneath them.
#[tauri::command]
fn set_session_acceptance_status(
    session_id: String,
    test_id: String,
    status: String,
    notes: Option<String>,
) -> Result<(), String> {
    if !ACCEPTANCE_STATUSES.contains(&status.as_str()) {
        return Err(format!(
            "Unknown acceptance status: {status}. Expected one of {}.",
            ACCEPTANCE_STATUSES.join(", ")
        ));
    }
    let home = dirs::home_dir().ok_or("No home directory")?;
    let db_path = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join("session.db");
    if !db_path.exists() {
        return Err("No session.db found".into());
    }
    let conn = Connection::open(&db_path).map_err(|e| format!("DB error: {e}"))?;
    if !table_exists(&conn, "acceptance_tests") {
        return Err("This plan has no acceptance tests".into());
    }

    // `not_run` clears the run metadata: it means "never run", so leaving a
    // timestamp behind would contradict the status it sits beside.
    let changed = if status == "not_run" {
        conn.execute(
            "UPDATE acceptance_tests
             SET status = ?2, last_run_at = NULL, notes = ?3, updated_at = datetime('now')
             WHERE id = ?1",
            rusqlite::params![test_id, status, notes],
        )
    } else {
        conn.execute(
            "UPDATE acceptance_tests
             SET status = ?2, last_run_at = datetime('now'), notes = ?3,
                 updated_at = datetime('now')
             WHERE id = ?1",
            rusqlite::params![test_id, status, notes],
        )
    }
    .map_err(|e| format!("DB error: {e}"))?;
    if changed == 0 {
        return Err(format!("No acceptance test with id {test_id}"));
    }
    Ok(())
}

#[tauri::command]
fn complete_session_plan(session_id: String, plan_id: String) -> Result<(), String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let db_path = home
        .join(".copilot")
        .join("session-state")
        .join(&session_id)
        .join("session.db");
    if !db_path.exists() {
        return Err("No session.db found".into());
    }
    let conn = Connection::open(&db_path).map_err(|e| format!("DB error: {e}"))?;

    // Resolve the feature_name (for the plan.md path) before mutating.
    let feature_name: Option<String> = if column_exists(&conn, "plans", "feature_name") {
        conn.query_row(
            "SELECT feature_name FROM plans WHERE id = ?1",
            [&plan_id],
            |row| row.get(0),
        )
        .ok()
        .flatten()
    } else {
        None
    };

    conn.execute(
        "UPDATE plans SET status = 'completed' WHERE id = ?1",
        [&plan_id],
    )
    .map_err(|e| format!("DB error: {e}"))?;
    // Touch updated_at if the column exists (feature-plan schema).
    if column_exists(&conn, "plans", "updated_at") {
        let _ = conn.execute(
            "UPDATE plans SET updated_at = datetime('now') WHERE id = ?1",
            [&plan_id],
        );
    }

    // Clear the active-plan pointer if it points at this plan.
    if table_exists(&conn, "session_state") {
        let _ = conn.execute(
            "DELETE FROM session_state WHERE key = 'current_plan_id' AND value = ?1",
            [&plan_id],
        );
    }

    // Best-effort plan.md front-matter rewrite.
    if let Some(feature) = feature_name {
        let plan_md = home
            .join(".copilot")
            .join("session-state")
            .join(&session_id)
            .join("files")
            .join("features")
            .join(&feature)
            .join("plan.md");
        if let Ok(contents) = std::fs::read_to_string(&plan_md) {
            let updated = mark_plan_md_completed(&contents);
            let _ = std::fs::write(&plan_md, updated);
        }
    }

    Ok(())
}

/// Pure helper: rewrite a plan.md YAML front-matter block to set
/// `status: completed` and add a `completed_at` line. Leaves the body
/// untouched. If there's no recognizable front-matter, returns the
/// input unchanged.
fn mark_plan_md_completed(contents: &str) -> String {
    let now = {
        // Reuse the same minimal ISO-8601 UTC formatter used elsewhere.
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let (y, m, d, hh, mm, ss) = epoch_to_ymd_hms(secs);
        format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
    };
    if !contents.starts_with("---") {
        return contents.to_string();
    }
    // Split into front-matter and body on the second `---` line.
    let mut lines = contents.lines();
    let _ = lines.next(); // opening ---
    let mut fm: Vec<String> = Vec::new();
    let mut found_close = false;
    let mut body_start_idx = 0usize;
    for (i, line) in contents.lines().enumerate().skip(1) {
        if line.trim() == "---" {
            found_close = true;
            body_start_idx = i + 1;
            break;
        }
        fm.push(line.to_string());
    }
    if !found_close {
        return contents.to_string();
    }
    // Rewrite status, append completed_at if absent.
    let mut has_completed_at = false;
    for line in fm.iter_mut() {
        if line.trim_start().starts_with("status:") {
            *line = "status: completed".to_string();
        }
        if line.trim_start().starts_with("completed_at:") {
            *line = format!("completed_at: {now}");
            has_completed_at = true;
        }
    }
    if !has_completed_at {
        fm.push(format!("completed_at: {now}"));
    }
    let body: Vec<&str> = contents.lines().skip(body_start_idx).collect();
    let mut out = String::from("---\n");
    out.push_str(&fm.join("\n"));
    out.push_str("\n---\n");
    out.push_str(&body.join("\n"));
    // Preserve a trailing newline if the original had one.
    if contents.ends_with('\n') && !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

// ── Session DB Explorer ────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SessionDbTable {
    pub name: String,
    pub row_count: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SessionDbTableData {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
}

fn open_db_readonly(path: &std::path::Path) -> Result<Connection, String> {
    if !path.exists() {
        return Err(format!("File not found: {}", path.display()));
    }
    Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())
}

fn open_session_db(session_id: &str) -> Result<Connection, String> {
    let home = dirs::home_dir().ok_or("No home directory")?;
    let session_db_path = home
        .join(".copilot")
        .join("session-state")
        .join(session_id)
        .join("session.db");

    if !session_db_path.exists() {
        return Err("No session.db found".into());
    }
    open_db_readonly(&session_db_path)
}

fn list_db_tables_at(conn: &Connection) -> Result<Vec<SessionDbTable>, String> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .map_err(|e| e.to_string())?;

    let table_names: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    let mut tables = Vec::new();
    for name in table_names {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM [{}]", name), [], |row| {
                row.get(0)
            })
            .unwrap_or(0);
        tables.push(SessionDbTable {
            name,
            row_count: count,
        });
    }
    Ok(tables)
}

fn query_db_table_at(
    conn: &Connection,
    table_name: &str,
    limit: i64,
) -> Result<SessionDbTableData, String> {
    let col_stmt = conn
        .prepare(&format!("SELECT * FROM [{}] LIMIT 0", table_name))
        .map_err(|e| e.to_string())?;
    let columns: Vec<String> = col_stmt
        .column_names()
        .iter()
        .map(|s| s.to_string())
        .collect();
    drop(col_stmt);

    let mut stmt = conn
        .prepare(&format!("SELECT * FROM [{}] LIMIT {}", table_name, limit))
        .map_err(|e| e.to_string())?;
    let col_count = columns.len();
    let mut rows_out = Vec::new();

    let mut db_rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = db_rows.next().map_err(|e| e.to_string())? {
        let mut row_vals = Vec::new();
        for i in 0..col_count {
            let val: rusqlite::types::Value = row.get_unwrap(i);
            let json_val = match val {
                rusqlite::types::Value::Null => serde_json::Value::Null,
                rusqlite::types::Value::Integer(n) => serde_json::Value::Number(n.into()),
                rusqlite::types::Value::Real(f) => serde_json::json!(f),
                rusqlite::types::Value::Text(s) => serde_json::Value::String(s),
                rusqlite::types::Value::Blob(_) => serde_json::Value::String("[blob]".into()),
            };
            row_vals.push(json_val);
        }
        rows_out.push(row_vals);
    }

    Ok(SessionDbTableData {
        columns,
        rows: rows_out,
    })
}

#[tauri::command]
fn list_session_db_tables(session_id: String) -> Result<Vec<SessionDbTable>, String> {
    let conn = open_session_db(&session_id)?;
    list_db_tables_at(&conn)
}

#[tauri::command]
fn query_session_db_table(
    session_id: String,
    table_name: String,
    limit: Option<i64>,
) -> Result<SessionDbTableData, String> {
    let conn = open_session_db(&session_id)?;
    query_db_table_at(&conn, &table_name, limit.unwrap_or(100))
}

/// Read-only SQLite browsing for arbitrary files (used by Repo Explorer).
#[tauri::command]
fn list_db_tables(path: String) -> Result<Vec<SessionDbTable>, String> {
    let conn = open_db_readonly(std::path::Path::new(&path))?;
    list_db_tables_at(&conn)
}

#[tauri::command]
fn query_db_table(
    path: String,
    table_name: String,
    limit: Option<i64>,
) -> Result<SessionDbTableData, String> {
    let conn = open_db_readonly(std::path::Path::new(&path))?;
    query_db_table_at(&conn, &table_name, limit.unwrap_or(100))
}

/// Sniff the SQLite magic header ("SQLite format 3\0") at offset 0 to
/// confirm whether a file is a SQLite database. Cheap (16 bytes read),
/// catches files with non-standard extensions.
#[tauri::command]
fn is_sqlite_file(path: String) -> Result<bool, String> {
    use std::io::Read;
    let mut file = match std::fs::File::open(&path) {
        Ok(f) => f,
        Err(_) => return Ok(false),
    };
    let mut header = [0u8; 16];
    match file.read_exact(&mut header) {
        Ok(()) => Ok(&header == b"SQLite format 3\0"),
        Err(_) => Ok(false),
    }
}

// ── App Setup ──────────────────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let db_path = db::resolve_db_path();
    eprintln!("[workstreams] using DB: {}", db_path.display());

    let conn = open_db(&db_path).expect("Failed to initialize database");
    // Triages left running died with the app (ADR 047); before the poller
    // can start new ones.
    if let Err(error) = pipeline_triage::interrupt_running(&conn, &pipeline_digest::Clock::system())
    {
        eprintln!("[triage] Startup reconciliation failed: {error}");
    }
    // Briefs, forks and first messages the last run left half-way (ADR 063).
    if let Ok(root) = session_fork::sessions_root() {
        if let Err(error) = handoff::recover(&conn, &root) {
            eprintln!("[topics] Startup recovery failed: {error}");
        }
        std::thread::spawn(move || session_fork::remove_unfinished(&root));
    }
    if topics::needs_scrub(&conn).unwrap_or(false) {
        topic_commands::scrub_until_done(conn.path().map(str::to_string));
    }

    let poller = Arc::new(SessionPoller::new());
    let fs_watcher = Arc::new(FsWatcher::new());
    let fs_watcher_clone = fs_watcher.clone();

    let db = Arc::new(Mutex::new(conn));
    {
        let db = Arc::clone(&db);
        pipeline_triage::install(move |id| pipeline_triage::spawn_system(Arc::clone(&db), id));
    }
    let app_state = AppState {
        _inbox_poller: pr_inbox::InboxPoller::start(Arc::clone(&db)),
        _inbox_retention: inbox_retention::RetentionWorker::start(Arc::clone(&db)),
        _learning_worker: learning_jobs::LearningWorker::start(Arc::clone(&db)),
        db,
        pty: PtyManager::new(),
        loop_manager: Arc::new(loops::LoopManager::new()),
        session_poller: poller.clone(),
        fs_watcher,
        search_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        features_watchers: Arc::new(Mutex::new(std::collections::HashMap::new())),
        #[cfg(unix)]
        agent_socket: Mutex::new(None),
        agent_identities: Arc::new(agent_registry::IdentityRegistry::new()),
        periodic_runs: Arc::new(periodic_runner::RunManager::new()),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .manage(app_state)
        .manage(file_io::WatcherState::new())
        .setup(move |app| {
            {
                let state = app.state::<AppState>();
                let conn = state.db.lock().unwrap();
                if let Err(error) = loops::reconcile_interrupted_runs(&conn) {
                    eprintln!("[loop] Startup reconciliation failed: {error}");
                }
                // Headless periodic runs die with the app (ADR 046).
                if let Err(error) = periodic_runs::interrupt_stale(&conn, now_ms()) {
                    eprintln!("[periodic] Startup reconciliation failed: {error}");
                }
                // A feature run left mid-turn stops at a failure gate (ADR 049).
                if let Err(error) = feature_runs::interrupt_stale(&conn) {
                    eprintln!("[feature-run] Startup reconciliation failed: {error}");
                }
                // A pipeline run left mid-step stops at a failure gate (ADR 064).
                if let Err(error) = pipelines::interrupt_stale(&conn) {
                    eprintln!("[pipeline] Startup reconciliation failed: {error}");
                }
                // Prompt image runs die with the app too (ADR 048).
                if let Err(error) = diagrams::interrupt_running_images(&conn) {
                    eprintln!("[diagram] Startup reconciliation failed: {error}");
                }
                // This instance's runs root, locked for its lifetime; whatever a
                // crashed run left there goes. Held by another instance: not swept.
                if let Err(error) = diagram_image::claim_app_runs_root() {
                    eprintln!("[diagram] Run folder claim failed: {error}");
                }
            }
            // The feature-run stage runner (ADR 049).
            {
                let state = app.state::<AppState>();
                let handle = app.handle().clone();
                let identities = Arc::clone(&state.agent_identities);
                let events_root = db::resolve_db_path()
                    .parent()
                    .map(std::path::Path::to_path_buf)
                    .unwrap_or_else(|| std::path::PathBuf::from("."))
                    .join("feature-runs");
                let release_ids = Arc::clone(&identities);
                feature_runs::install(feature_runs::Runtime::new(
                    Arc::clone(&state.db),
                    Arc::new(periodic_runner::SystemLauncher),
                    Arc::new(periodic_runner::SystemClock),
                    feature_runs::RuntimeHooks {
                        events_root,
                        session_root: diagram_image::default_state_root()
                            .unwrap_or_else(|| std::path::PathBuf::from(".copilot-state")),
                        notify: Arc::new(move |notice| emit_feature_notice(&handle, notice)),
                        // A fresh identity per turn, for the run itself (f13).
                        env: Arc::new(move |_db, run| {
                            #[cfg(unix)]
                            let socket = Some(
                                agent_socket::resolve_socket_path()
                                    .to_string_lossy()
                                    .into_owned(),
                            );
                            #[cfg(not(unix))]
                            let socket = None;
                            feature_runs::run_env(run, &identities, socket)
                        }),
                        release: Arc::new(move |run_id| {
                            release_ids.forget_tile(&feature_runs::phone_thread(run_id))
                        }),
                        todos: Arc::new(|session_id| {
                            open_session_db_ro(session_id)
                                .map(|conn| session_todo_statuses(&conn))
                                .unwrap_or_default()
                        }),
                    },
                ));
            }
            // The pipeline step runner (ADR 064).
            {
                let state = app.state::<AppState>();
                let handle = app.handle().clone();
                let identities = Arc::clone(&state.agent_identities);
                let events_root = db::resolve_db_path()
                    .parent()
                    .map(std::path::Path::to_path_buf)
                    .unwrap_or_else(|| std::path::PathBuf::from("."))
                    .join("pipeline-runs");
                let release_ids = Arc::clone(&identities);
                pipelines::install(pipelines::Runtime::new(
                    Arc::clone(&state.db),
                    Arc::new(periodic_runner::SystemLauncher),
                    Arc::new(periodic_runner::SystemClock),
                    pipelines::RuntimeHooks {
                        events_root,
                        session_root: pipeline_commands::session_root(),
                        notify: Arc::new(move |notice| {
                            pipeline_commands::emit_notice(&handle, notice)
                        }),
                        env: Arc::new(move |_db, run| {
                            #[cfg(unix)]
                            let socket = Some(
                                agent_socket::resolve_socket_path()
                                    .to_string_lossy()
                                    .into_owned(),
                            );
                            #[cfg(not(unix))]
                            let socket = None;
                            pipelines::run_env(run, &identities, socket)
                        }),
                        release: Arc::new(move |run_id| {
                            release_ids.forget_tile(&pipelines::phone_thread(run_id))
                        }),
                        todos: Arc::new(|session_id| {
                            open_session_db_ro(session_id)
                                .map(|conn| session_todo_statuses(&conn))
                                .unwrap_or_default()
                        }),
                        // Never two processes on one session (ADR 053).
                        busy: Arc::new(|session_id| {
                            session_poller::session_state_dir(session_id)
                                .map(|dir| session_poller::check_process_alive(&dir))
                                .unwrap_or(false)
                        }),
                    },
                ));
            }
            pipeline_commands::spawn_scheduler(
                app.handle().clone(),
                Arc::clone(&app.state::<AppState>().db),
            );
            // Open the agent channel. A failure here must not stop the app:
            // everything else still works, the agent surface is simply absent,
            // and the reason is on stderr rather than in a crash.
            // Pair Pilot's engine, command runner and CLI relay (ADR 051).
            app.manage(pair_pilot::PairPilotState::new(
                app.handle().clone(),
                shell_env::resolved_path(&pty::default_shell()),
            ));
            #[cfg(unix)]
            {
                let state = app.state::<AppState>();
                let path = agent_socket::resolve_socket_path();
                let db = Arc::clone(&state.db);
                let identities = Arc::clone(&state.agent_identities);
                let pair_cli = Arc::clone(&app.state::<pair_pilot::PairPilotState>().cli);
                let handle = app.handle().clone();
                let server = agent_socket::AgentSocketServer::start(path.clone(), move |request| {
                    serve_agent_request(&handle, &db, &identities, &pair_cli, request)
                });
                match server {
                    Ok(server) => {
                        *state.agent_socket.lock().unwrap() = Some(server);
                    }
                    Err(error) => {
                        eprintln!("[agent] Socket unavailable at {}: {error}", path.display())
                    }
                }
            }
            // Start the session stats poller background thread
            session_poller::start_poller(app.handle().clone(), poller);
            // Phone sessions earlier versions left unlinked (ADR 033).
            if let Some(home) = dirs::home_dir() {
                let state = app.state::<AppState>();
                let db = state.db.lock().unwrap();
                match session_link::repair_phone_tiles(&db, &home, &now()) {
                    Ok(tiles) if !tiles.is_empty() => {
                        eprintln!(
                            "[companion] linked {} phone session(s) to their Copilot sessions",
                            tiles.len()
                        )
                    }
                    Err(e) => eprintln!("[companion] couldn't repair phone session links: {e}"),
                    _ => {}
                }
            }
            // Start the filesystem watcher
            fs_watcher_clone.start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pair_pilot::pair_list_models,
            pair_pilot::pair_send,
            pair_pilot::pair_tool_result,
            pair_pilot::pair_tool_ack,
            pair_pilot::pair_abort,
            pair_pilot::pair_close,
            pair_pilot::pair_release,
            pair_pilot::pair_read_file,
            pair_pilot::pair_commit_file,
            pair_pilot::pair_delete_path,
            pair_pilot::pair_cancel_op,
            pair_pilot::pair_list_files,
            pair_pilot::pair_snapshot,
            pair_pilot::pair_run_command,
            pair_pilot::pair_kill_command,
            pair_pilot::pair_cli_reply,
            native_speech::speech_list_voices,
            native_speech::speech_speak,
            native_speech::speech_stop,
            native_speech::speech_pause,
            native_speech::speech_resume,
            get_pr_inbox,
            configure_pr_inbox,
            add_pipeline_watch,
            planning_state,
            planning_connect,
            planning_fetch,
            planning_select_sprint,
            planning_add_change,
            planning_set_draft,
            planning_publish,
            planning_orphans,
            sync_monitor_check,
            sync_monitor_state,
            sync_monitor_apply,
            sync_monitor_set_key,
            sync_monitor_set_thresholds,
            sync_monitor_mute,
            sync_monitor_set_read,
            planning_set_orphan_days,
            planning_ktlo,
            planning_set_ktlo,
            planning_hide_orphan,
            planning_unhide_orphan,
            set_pipeline_watch_mode,
            set_pipeline_watch_branches,
            set_pipeline_watch_repo,
            remove_pipeline_watch,
            set_pipeline_report_schedule,
            set_pipeline_triage,
            set_pipeline_triage_cap,
            triage_pipeline_now,
            open_triage_workstream,
            set_inbox_mute,
            set_pr_inbox_read,
            mute_pr_inbox_event,
            reset_pr_inbox_mutes,
            // Projects
            create_project,
            list_projects,
            update_project,
            delete_project,
            // Workstream
            create_workstream,
            list_workstreams,
            topic_commands::list_topics,
            topic_commands::list_tags,
            topic_commands::create_topic,
            topic_commands::rename_topic,
            topic_commands::set_topic_archived,
            topic_commands::move_workstream_to_topic,
            topic_commands::create_tag,
            topic_commands::rename_tag,
            topic_commands::delete_tag,
            topic_commands::set_topic_tags,
            topic_commands::set_topic_repos,
            topic_commands::set_topic_default_repo,
            topic_commands::add_topic_link,
            topic_commands::remove_topic_link,
            topic_commands::list_topic_log,
            topic_commands::add_topic_log,
            topic_commands::erase_topic_log,
            topic_commands::give_topic_context,
            topic_commands::list_agent_asks,
            topic_commands::workstreams_waiting_to_start,
            topic_commands::ask_for_brief,
            topic_commands::ask_to_finish,
            topic_commands::mark_agent_asked,
            topic_commands::dismiss_agent_ask,
            topic_commands::finish_workstream,
            topic_commands::queue_agent_ask,
            topic_commands::mark_agent_sending,
            topic_commands::preview_start,
            topic_commands::start_workstream,
            topic_commands::start_without_brief,
            topic_commands::session_agent_state,
            topic_commands::fail_agent_ask,
            update_workstream,
            set_workstream_loaded,
            delete_workstream,
            change_workstream_worktree,
            // Tiles
            create_tile,
            list_tiles,
            delete_tile,
            update_tile_config,
            // Layout
            get_layout,
            update_layout,
            // PTY
            spawn_terminal,
            spawn_copilot_session,
            write_to_pty,
            resize_pty,
            close_terminal,
            // Manual coding goal loops
            loops::get_workstream_loop_snapshot,
            loops::list_workstream_loop_runs,
            loops::get_loop_run_snapshot,
            loops::list_loop_definitions,
            loops::get_workstream_loop_progress_version,
            loops::save_workstream_loop,
            loops::set_workstream_loop_enabled,
            loops::list_workstream_loop_summaries,
            loops::run_workstream_loop_now,
            loops::run_loop_definition_now,
            loops::decide_loop_human_approval,
            loops::resume_workstream_loop,
            loops::control_workstream_loop,
            // Scrollback
            save_scrollback,
            load_scrollback,
            // Session enrichment
            get_copilot_sessions,
            get_copilot_session_by_id,
            link_copilot_session,
            get_copilot_link,
            // Session poller
            watch_session,
            unwatch_session,
            // File system
            read_file,
            read_file_base64,
            path_exists,
            list_directory,
            create_file,
            create_directory,
            detect_git_info,
            create_git_repo,
            detect_worktree_info,
            search_files,
            search_in_files,
            cancel_searches,
            file_io::read_text_file,
            file_io::write_text_file,
            file_io::canonicalize_path,
            file_io::watch_file_changes,
            file_io::unwatch_file_changes,
            ping,
            // Git diff
            git_diff_files,
            git_diff_file,
            git_diff_files_with_status,
            git_diff_file_sides,
            get_diff_order,
            pair_boards_list,
            pair_board_get,
            pair_board_create,
            pair_board_rename,
            pair_board_delete,
            pair_board_save,
            pair_board_write_binary,
            diagram_list_boards,
            diagram_create_board,
            diagram_rename_board,
            diagram_delete_board,
            diagram_save_scene,
            diagram_additions,
            diagram_resolve_addition,
            diagram_prompt_image,
            diagram_image_start,
            diagram_image_cancel,
            file_io::write_binary_file,
            file_io::read_diagram_file,
            companion_record_session,
            companion_list_sessions,
            companion_revoke_session,
            companion_claim_session,
            clear_stale_session_locks,
            companion_add_prompt,
            companion_delete_session,
            companion_prune_sessions,
            schedule_list,
            session_turn_state,
            session_handoff_state,
            switch_tile_type,
            relink_tile_session,
            schedule_create,
            schedule_update,
            schedule_delete,
            periodic_run_start,
            feature_run_start,
            feature_run_list,
            feature_run_get,
            feature_run_approve,
            feature_run_request_changes,
            feature_run_answer,
            feature_run_stop,
            feature_run_retry_stage,
            feature_run_resume,
            feature_run_update_config,
            feature_run_kill_stage,
            feature_run_phone_reply,
            feature_run_workspace,
            pipeline_commands::pipeline_templates,
            pipeline_commands::pipeline_template_save,
            pipeline_commands::pipeline_settings,
            pipeline_commands::pipeline_set_settings,
            pipeline_commands::pipeline_existing_files,
            pipeline_commands::pipeline_start,
            pipeline_commands::pipeline_runs,
            pipeline_commands::pipeline_run,
            pipeline_commands::pipeline_approve,
            pipeline_commands::pipeline_request_changes,
            pipeline_commands::pipeline_answer,
            pipeline_commands::pipeline_stop,
            pipeline_commands::pipeline_retry,
            pipeline_commands::pipeline_resume,
            pipeline_commands::pipeline_continue,
            pipeline_commands::pipeline_update_config,
            pipeline_commands::pipeline_kill_step,
            pipeline_commands::workstream_set_mode,
            pipeline_commands::pipeline_set_schedule,
            pipeline_commands::pipeline_pause_schedule,
            pipeline_commands::pipeline_run_now,
            periodic_run_list,
            periodic_run_get,
            periodic_run_skip,
            companion_post_app_message,
            inbox_post_app_message,
            // Copilot config
            discover_copilot_config,
            // Session files & todos & DB
            read_session_file,
            write_session_file,
            session_state_dir,
            list_code_traces,
            get_code_trace,
            delete_code_trace,
            index_code_trace,
            trace_staleness,
            list_rust_tests,
            record_code_trace,
            list_session_checkpoints,
            list_session_events,
            query_session_files,
            query_session_todos,
            query_session_acceptance_tests,
            set_session_acceptance_status,
            query_session_plans,
            query_session_current_plan,
            query_session_todo_deps,
            query_session_review_findings,
            list_session_features,
            watch_session_features,
            unwatch_session_features,
            complete_session_plan,
            list_session_db_tables,
            query_session_db_table,
            list_db_tables,
            query_db_table,
            is_sqlite_file,
            // Git log & branch
            git_log,
            git_todo_commits,
            git_branch_tracking_info,
            git_show_commit,
            git_current_branch,
            create_worktree,
            derive_worktree_path,
            remove_worktree,
            git_list_branches,
            // Settings
            get_setting,
            learning_enqueue,
            learning_job,
            set_setting,
            // Git hooks
            list_git_hooks,
            // Filesystem watcher
            watch_directory,
            unwatch_directory,
            code_review::code_review_diff_files,
            code_review::code_review_diff_file_sides,
            code_review::resolve_workstream_session,
            code_review::create_review,
            code_review::get_active_review,
            code_review::list_reviews,
            code_review::add_review_comment,
            code_review::list_review_comments,
            code_review::set_review_comment_status,
            code_review::complete_code_review,
            code_review::file_comments::list_session_file_comments,
            code_review::file_comments::list_session_file_comments_all,
            code_review::file_comments::add_session_file_comment,
            code_review::file_comments::reply_session_file_comment,
            code_review::file_comments::update_session_file_comment,
            code_review::file_comments::set_session_file_comment_status,
            code_review::file_comments::delete_session_file_comment,
            code_review::file_comments::delete_session_file_comment_thread,
            tasks::list_tasks,
            tasks::create_task,
            tasks::update_task,
            tasks::delete_task,
            tasks::list_labels,
            tasks::set_task_labels,
            tasks::create_subtask,
            tasks::update_subtask,
            tasks::delete_subtask,
            tasks::list_task_events,
            tasks::add_task_event,
            tasks::delete_task_event,
            devlog::export_devlog_day,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                let state = app_handle.state::<AppState>();
                if let Err(error) = tauri::async_runtime::block_on(state.loop_manager.abort_all()) {
                    eprintln!("[loop] Failed to stop every active loop: {error}");
                }
                state.pty.close_all();
                state.periodic_runs.kill_all();
                // Pair Pilot's run_command process groups (ADR 051).
                if let Some(pair) = app_handle.try_state::<pair_pilot::PairPilotState>() {
                    pair.commands.kill_all();
                }
                if let Some(runtime) = feature_runs::runtime() {
                    runtime.kill_all(std::time::Duration::from_secs(2));
                }
                if let Some(runtime) = pipelines::runtime() {
                    runtime.kill_all(std::time::Duration::from_secs(2));
                }
                // Nothing new starts, every generation is cancelled, and their
                // workers get up to 2 s to remove their run folders (ADR 048).
                diagram_image::jobs().shutdown(std::time::Duration::from_secs(2));
                pipeline_triage::kill_all();
            }
        });
}

#[cfg(test)]
mod tests {
    /// A prompt from the phone companion (ADR 033) reaches Copilot as one
    /// argv entry after `-i`, never through a shell and never split, so
    /// quotes, newlines or `$(...)` in it are just text.
    #[test]
    fn a_worktree_is_only_removed_while_nothing_in_it_changed() {
        let root = std::env::temp_dir().join(format!("ws-wt-{}", uuid::Uuid::new_v4()));
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo = repo.to_str().unwrap();
        let git = |dir: &str, args: &[&str]| {
            let out = git_cmd()
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .current_dir(dir)
                .output()
                .unwrap();
            assert!(out.status.success(), "{args:?}");
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(repo, &["init", "-q"]);
        std::fs::write(root.join("repo/.gitignore"), ".env\n").unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-qm", "init"]);
        let commit = git(repo, &["rev-parse", "HEAD"]);
        let path = root.join("wt");
        let wt = path.to_str().unwrap();
        git(repo, &["worktree", "add", "-q", "-b", "mine", wt]);
        let remove = || remove_unchanged_worktree_git(repo, wt, "mine", &commit);
        std::fs::write(path.join(".env"), "KEY=1").unwrap();
        assert!(remove().is_err(), "an ignored file is someone's work too");
        std::fs::remove_file(path.join(".env")).unwrap();
        git(wt, &["commit", "-q", "--allow-empty", "-m", "work"]);
        assert!(remove().is_err(), "a commit");
        git(wt, &["reset", "-q", "--hard", &commit]);
        git(wt, &["switch", "-qc", "other"]);
        assert!(remove().is_err(), "another branch");
        git(wt, &["switch", "-q", "mine"]);
        remove().unwrap();
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn copilot_launch_passes_an_initial_prompt_as_a_single_argument() {
        let prompt = "Fix it\nthen \"say\" $(whoami) done";
        let (program, args) = copilot_launch(
            Some("agency copilot --yolo"),
            Target::New("x"),
            Some(prompt),
        )
        .unwrap();
        assert_eq!(program, "agency");
        assert_eq!(
            args,
            vec!["copilot", "--yolo", "--session-id=x", "-i", prompt]
        );
    }

    #[test]
    fn copilot_launch_keeps_resume_and_default_behaviour() {
        assert_eq!(
            copilot_launch(None, Target::Resume("abc"), None).unwrap(),
            (
                "agency".to_string(),
                vec![
                    "copilot".to_string(),
                    "--yolo".to_string(),
                    "--resume=abc".to_string()
                ]
            )
        );
        assert_eq!(
            copilot_launch(Some("  copilot  "), Target::Unnamed, Some("   ")).unwrap(),
            ("copilot".to_string(), Vec::<String>::new()),
            "a blank prompt adds nothing"
        );
    }

    use super::*;
    use std::io::Write;

    fn project(id: &str, dir: &str, remote: Option<&str>) -> Project {
        Project {
            id: id.into(),
            name: id.into(),
            directory: dir.into(),
            git_remote: remote.map(|r| r.into()),
            color: "#89b4fa".into(),
            copilot_command: None,
            archived: false,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn resolve_project_matches_on_repo_root_path() {
        let projects = vec![
            project("waimea", "/Code/waimea", None),
            project("other", "/Code/other", None),
        ];
        let hit = resolve_project_for_repo(&projects, Some("/Code/waimea"), None);
        assert_eq!(hit.map(|p| p.id.as_str()), Some("waimea"));
    }

    #[test]
    fn resolve_project_ignores_trailing_slashes_and_case_on_the_path() {
        // A folder picker and a stored path routinely differ by a trailing
        // separator, and macOS/Windows paths are case-insensitive in practice.
        let projects = vec![project("waimea", "/Code/waimea/", None)];
        assert!(resolve_project_for_repo(&projects, Some("/code/WAIMEA"), None).is_some());
    }

    #[test]
    fn resolve_project_falls_back_to_the_git_remote() {
        // The same repo cloned twice sits at two paths but is one project.
        let projects = vec![project(
            "waimea",
            "/Code/waimea",
            Some("https://example.com/waimea.git"),
        )];
        let hit = resolve_project_for_repo(
            &projects,
            Some("/elsewhere/waimea-clone"),
            Some("https://example.com/waimea.git"),
        );
        assert_eq!(hit.map(|p| p.id.as_str()), Some("waimea"));
    }

    #[test]
    fn resolve_project_prefers_a_path_match_over_a_remote_match() {
        // Two projects can share a remote (a fork, or a second clone kept on
        // purpose); the path is the more specific answer.
        let projects = vec![
            project("clone-a", "/Code/a", Some("https://example.com/x.git")),
            project("clone-b", "/Code/b", Some("https://example.com/x.git")),
        ];
        let hit = resolve_project_for_repo(
            &projects,
            Some("/Code/b"),
            Some("https://example.com/x.git"),
        );
        assert_eq!(hit.map(|p| p.id.as_str()), Some("clone-b"));
    }

    #[test]
    fn resolve_project_returns_none_for_an_unknown_repo() {
        // Refusing is the point: silently importing would let a typo'd path
        // create a stray repo entry.
        let projects = vec![project("waimea", "/Code/waimea", None)];
        assert!(resolve_project_for_repo(&projects, Some("/Code/unknown"), None).is_none());
    }

    #[test]
    fn resolve_project_returns_none_when_the_directory_is_not_a_repo() {
        let projects = vec![project("waimea", "/Code/waimea", None)];
        assert!(resolve_project_for_repo(&projects, None, None).is_none());
    }

    #[test]
    fn resolve_project_ignores_an_empty_remote() {
        // A project row with no remote must not match every repo that also
        // reports none.
        let projects = vec![project("waimea", "/Code/waimea", None)];
        assert!(resolve_project_for_repo(&projects, Some("/Code/elsewhere"), None).is_none());
    }

    fn switch_repo_conn() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::db::init_db(&c).unwrap();
        c.execute(
            "INSERT INTO projects (id, name, directory, color, created_at, updated_at)
             VALUES ('waimea', 'waimea', '/Code/waimea', '#89b4fa', '', ''),
                    ('sdk', 'sdk', '/Code/sdk', '#f38ba8', '', '')",
            [],
        )
        .unwrap();
        c.execute(
            "INSERT INTO workstreams (id, name, directory, project_id, created_at, updated_at)
             VALUES ('w1', 'ws', '/Code/waimea', 'waimea', '', '')",
            [],
        )
        .unwrap();
        c
    }

    #[test]
    fn switching_to_another_repos_directory_moves_the_project_too() {
        // The gesture is "change worktree", but the chosen directory can belong
        // to a different repo. Leaving project_id behind would show the wrong
        // repo colour and group the workstream under a repo it left.
        let c = switch_repo_conn();
        let projects = read_projects(&c).unwrap();
        let hit = resolve_project_for_repo(&projects, Some("/Code/sdk"), None).unwrap();
        assert_eq!(hit.id, "sdk");

        c.execute(
            "UPDATE workstreams SET directory = ?1, project_id = ?2 WHERE id = 'w1'",
            ("/Code/sdk", &hit.id),
        )
        .unwrap();

        let (dir, project): (String, String) = c
            .query_row(
                "SELECT directory, project_id FROM workstreams WHERE id = 'w1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(dir, "/Code/sdk");
        assert_eq!(project, "sdk");
    }

    #[test]
    fn switching_within_the_same_repo_keeps_the_project() {
        let c = switch_repo_conn();
        let projects = read_projects(&c).unwrap();
        let hit = resolve_project_for_repo(&projects, Some("/Code/waimea"), None).unwrap();
        assert_eq!(hit.id, "waimea");
    }

    #[test]
    fn read_projects_returns_every_row() {
        let c = switch_repo_conn();
        assert_eq!(read_projects(&c).unwrap().len(), 2);
    }

    #[test]
    fn rewrite_tile_cwd_updates_terminal_cwd() {
        let out = rewrite_tile_cwd(r#"{"cwd":"C:/old","shell":"pwsh"}"#, "terminal", "C:/new")
            .expect("terminal config should rewrite");
        let json: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(json["cwd"], "C:/new");
        assert_eq!(json["shell"], "pwsh");
    }

    #[test]
    fn rewrite_tile_cwd_adds_cwd_when_missing() {
        let out = rewrite_tile_cwd(r#"{"shell":"pwsh"}"#, "terminal", "C:/new")
            .expect("terminal config should rewrite");
        let json: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(json["cwd"], "C:/new");
        assert_eq!(json["shell"], "pwsh");
    }

    #[test]
    fn rewrite_tile_cwd_updates_copilot_session_cwd() {
        let out = rewrite_tile_cwd(
            r#"{"cwd":"C:/old","sessionName":"main"}"#,
            "copilot_session",
            "C:/new",
        )
        .expect("copilot session config should rewrite");
        let json: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(json["cwd"], "C:/new");
        assert_eq!(json["sessionName"], "main");
    }

    #[test]
    fn rewrite_tile_cwd_leaves_other_types_alone() {
        let out = rewrite_tile_cwd(r#"{"root":"C:/repo"}"#, "file_explorer", "C:/new")
            .expect("non-cwd tile config should parse");
        let json: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(json["root"], "C:/repo");
        assert!(json.get("cwd").is_none());
    }

    #[test]
    fn rewrite_tile_cwd_errors_on_malformed_json() {
        let err = rewrite_tile_cwd("{ not json", "terminal", "C:/new").unwrap_err();
        assert!(err.contains("Invalid tile config JSON"));
    }

    #[test]
    fn a_fresh_worktree_is_created_only_on_a_new_branch_at_the_given_commit() {
        // f3 (round 2): create-only; a branch made meanwhile is a failed
        // start, never reused.
        let root_dir = std::env::temp_dir().join(format!("ws-fresh-wt-{}", std::process::id()));
        std::fs::remove_dir_all(&root_dir).ok();
        let repo = root_dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let root = repo.to_string_lossy().to_string();
        let git = |args: &[&str]| {
            git_cmd()
                .args(args)
                .current_dir(&root)
                .output()
                .expect("git")
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "Test"]);
        git(&["commit", "-q", "--allow-empty", "-m", "base"]);
        let base = String::from_utf8(git(&["rev-parse", "HEAD"]).stdout)
            .unwrap()
            .trim()
            .to_string();
        git(&["commit", "-q", "--allow-empty", "-m", "later"]);

        let path = create_fresh_worktree_git(&root, "feature/fresh", &base).unwrap();
        let head = git_cmd()
            .args(["rev-parse", "HEAD"])
            .current_dir(&path)
            .output()
            .unwrap();
        assert_eq!(String::from_utf8(head.stdout).unwrap().trim(), base);

        // The branch exists now (as if made between the check and the create).
        git(&["branch", "feature/raced", &base]);
        let err = create_fresh_worktree_git(&root, "feature/raced", &base).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        assert!(!std::path::Path::new(&path)
            .with_file_name(derive_worktree_folder_name(Some("repo"), "feature/raced"))
            .exists());
        std::fs::remove_dir_all(&root_dir).ok();
    }

    #[test]
    fn todo_commits_read_whole_messages_over_a_range_or_by_grep() {
        // f16: the todo id may sit in the body, and the run's commits may be
        // more than any fixed page.
        let dir = std::env::temp_dir().join(format!("ws-todo-commits-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().to_string();
        let git = |args: &[&str]| {
            git_cmd()
                .args(args)
                .current_dir(&root)
                .output()
                .expect("git")
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "Test"]);
        git(&[
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "Before the run\n\nfr-old",
        ]);
        let base = String::from_utf8(git(&["rev-parse", "HEAD"]).stdout).unwrap();
        git(&[
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "Add the store\n\nTodo: fr-run-store",
        ]);
        for i in 0..205 {
            git(&["commit", "-q", "--allow-empty", "-m", &format!("noise {i}")]);
        }
        git(&[
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "Not it\n\nfr-run-store-extra",
        ]);

        let range = format!("{}..HEAD", base.trim());
        let all = git_todo_commits_inner(&root, Some(&range), &[]).unwrap();
        assert_eq!(all.len(), 207, "every commit of the range, no page limit");
        assert!(all.iter().all(|c| !c.body.contains("fr-old")));
        let store = all.iter().find(|c| c.message == "Add the store").unwrap();
        assert!(store.body.contains("Todo: fr-run-store"));

        // An interactive session: git greps the whole history for the ids.
        let grep =
            git_todo_commits_inner(&root, None, &["fr-run-store".into(), "fr-old".into()]).unwrap();
        let subjects: Vec<_> = grep.iter().map(|c| c.message.as_str()).collect();
        assert_eq!(subjects, ["Not it", "Add the store", "Before the run"]);
        assert!(git_todo_commits_inner(&root, None, &[]).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn branch_detection_matches_real_git() {
        // The unit tests above pin the decision; this pins the facts it is fed,
        // because the reported bug was git rejecting `-b` on a branch that
        // already existed.
        let dir = std::env::temp_dir().join(format!("ws-branch-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().to_string();
        let git = |args: &[&str]| {
            git_cmd()
                .args(args)
                .current_dir(&root)
                .output()
                .expect("git")
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "Test"]);
        std::fs::write(dir.join("f.txt"), "x").unwrap();
        git(&["add", "."]);
        git(&["commit", "-qm", "init"]);
        git(&["branch", "eralvare/add-read-chunks"]);

        assert!(
            local_branch_exists(&root, "eralvare/add-read-chunks"),
            "a slashed branch name must be detected"
        );
        assert!(!local_branch_exists(&root, "does/not-exist"));
        // No remote is configured, so nothing should be claimed.
        assert_eq!(remote_branch_ref(&root, "eralvare/add-read-chunks"), None);

        // The decision that follows is the one that was broken.
        assert_eq!(
            plan_worktree_branch(
                local_branch_exists(&root, "eralvare/add-read-chunks"),
                remote_branch_ref(&root, "eralvare/add-read-chunks").as_deref()
            ),
            BranchPlan::CheckoutLocal
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn plan_worktree_branch_prefers_an_existing_branch_over_recreating_it() {
        // The bug this encodes: `-b` on an existing branch fails outright, so a
        // worktree for a colleague's PR branch was impossible.
        assert_eq!(
            plan_worktree_branch(true, Some("origin/feature")),
            BranchPlan::CheckoutLocal
        );
        assert_eq!(
            plan_worktree_branch(false, Some("origin/feature")),
            BranchPlan::TrackRemote("origin/feature".to_string())
        );
        assert_eq!(plan_worktree_branch(false, None), BranchPlan::CreateNew);
    }

    #[test]
    fn worktree_add_args_match_the_plan() {
        // Existing local branch: check it out, never -b.
        assert_eq!(
            worktree_add_args(
                "/w/path",
                "feature",
                &BranchPlan::CheckoutLocal,
                Some("main")
            ),
            vec!["worktree", "add", "/w/path", "feature"]
        );
        // Published but not local: create a local branch at the remote tip, so
        // the worktree holds the real work rather than an empty namesake.
        assert_eq!(
            worktree_add_args(
                "/w/path",
                "feature",
                &BranchPlan::TrackRemote("origin/feature".to_string()),
                Some("main")
            ),
            vec![
                "worktree",
                "add",
                "/w/path",
                "-b",
                "feature",
                "origin/feature"
            ]
        );
        // Brand new: branch from the base.
        assert_eq!(
            worktree_add_args("/w/path", "feature", &BranchPlan::CreateNew, Some("main")),
            vec!["worktree", "add", "/w/path", "-b", "feature", "main"]
        );
        assert_eq!(
            worktree_add_args("/w/path", "feature", &BranchPlan::CreateNew, None),
            vec!["worktree", "add", "/w/path", "-b", "feature"]
        );
    }

    #[test]
    fn derive_worktree_folder_name_rules() {
        // Repo prefix added.
        assert_eq!(
            derive_worktree_folder_name(Some("workstreams"), "feature-x"),
            "workstreams-feature-x"
        );
        // Only the last branch segment is used.
        assert_eq!(
            derive_worktree_folder_name(Some("workstreams"), "alejandroe/feature-x"),
            "workstreams-feature-x"
        );
        // No double-prefix when the suffix already starts with `<repo>-`.
        assert_eq!(
            derive_worktree_folder_name(Some("workstreams"), "workstreams-feature-x"),
            "workstreams-feature-x"
        );
        // No repo name → bare suffix.
        assert_eq!(
            derive_worktree_folder_name(None, "alejandroe/feature-x"),
            "feature-x"
        );
        assert_eq!(
            derive_worktree_folder_name(Some(""), "feature-x"),
            "feature-x"
        );
    }

    #[test]
    fn create_file_creates_empty_file_and_rejects_duplicates() {
        let mut dir = std::env::temp_dir();
        dir.push(format!("ws_create_file_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("new.txt");
        let target_str = target.to_string_lossy().to_string();

        create_file(target_str.clone()).expect("first create should succeed");
        assert!(target.exists());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "");

        let err = create_file(target_str).unwrap_err();
        assert!(err.contains("already exists"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn create_directory_creates_dir_and_rejects_duplicates() {
        let mut dir = std::env::temp_dir();
        dir.push(format!("ws_create_dir_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("sub").join("nested");
        let target_str = target.to_string_lossy().to_string();

        create_directory(target_str.clone()).expect("first create should succeed");
        assert!(target.is_dir());

        let err = create_directory(target_str).unwrap_err();
        assert!(err.contains("already exists"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn list_git_hooks_finds_common_dir_hooks_from_a_worktree() {
        // Regression: in a linked worktree, .git is a file pointing at
        // <main>/.git/worktrees/<name> (which has no hooks/ of its own).
        // list_git_hooks must resolve to the common dir's hooks via
        // `git rev-parse --git-path hooks` and still find the hook.
        let base = std::env::temp_dir().join(format!("ws_hooks_wt_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let main = base.join("main");
        std::fs::create_dir_all(&main).unwrap();

        let run = |args: &[&str], cwd: &std::path::Path| {
            git_cmd()
                .args(args)
                .current_dir(cwd)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        };

        // Init a repo with one commit so a worktree can be added.
        if !run(&["init"], &main)
            || !run(&["config", "user.email", "t@t.t"], &main)
            || !run(&["config", "user.name", "t"], &main)
        {
            std::fs::remove_dir_all(&base).ok();
            return; // git unavailable — skip
        }
        std::fs::write(main.join("README.md"), b"x").unwrap();
        run(&["add", "."], &main);
        if !run(&["commit", "-m", "init"], &main) {
            std::fs::remove_dir_all(&base).ok();
            return;
        }

        // Write a hook into the common hooks dir (the place git uses).
        let hooks_dir = git_cmd()
            .args(["rev-parse", "--path-format=absolute", "--git-path", "hooks"])
            .current_dir(&main)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                std::path::PathBuf::from(String::from_utf8_lossy(&o.stdout).trim().to_string())
            });
        let hooks_dir = match hooks_dir {
            Some(d) => d,
            None => {
                std::fs::remove_dir_all(&base).ok();
                return;
            }
        };
        std::fs::create_dir_all(&hooks_dir).unwrap();
        std::fs::write(hooks_dir.join("pre-commit"), b"#!/bin/sh\necho hi\n").unwrap();

        // Add a linked worktree on a new branch.
        let wt = base.join("wt");
        if !run(
            &[
                "worktree",
                "add",
                "-b",
                "feature",
                &wt.to_string_lossy(),
                "HEAD",
            ],
            &main,
        ) {
            std::fs::remove_dir_all(&base).ok();
            return;
        }

        let hooks = list_git_hooks(wt.to_string_lossy().to_string())
            .expect("list_git_hooks should succeed for a worktree");
        // The hook name carries a " (source)" suffix indicating where it was
        // found (e.g. "pre-commit (git)" for the common .git/hooks dir).
        assert!(
            hooks.iter().any(|h| h.name.starts_with("pre-commit")),
            "expected pre-commit hook to be discovered from the worktree, got: {:?}",
            hooks.iter().map(|h| &h.name).collect::<Vec<_>>()
        );

        std::fs::remove_dir_all(&base).ok();
    }

    /// r2-f3: a rolled-back investigation worktree goes, and its branch too
    /// unless it has commits of its own.
    #[test]
    fn rolling_back_an_investigation_worktree_keeps_a_branch_with_new_commits() {
        let base = std::env::temp_dir().join(format!("ws_rollback_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let origin = base.join("origin.git");
        let main = base.join("main");
        std::fs::create_dir_all(&base).unwrap();
        let run = |args: &[&str], cwd: &std::path::Path| {
            git_cmd()
                .args(args)
                .current_dir(cwd)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        };
        if !run(
            &["init", "--bare", "-b", "main", origin.to_str().unwrap()],
            &base,
        ) || !run(
            &["clone", origin.to_str().unwrap(), main.to_str().unwrap()],
            &base,
        ) {
            std::fs::remove_dir_all(&base).ok();
            return; // git unavailable — skip
        }
        run(&["config", "user.email", "t@t.t"], &main);
        run(&["config", "user.name", "t"], &main);
        std::fs::write(main.join("README.md"), b"x").unwrap();
        run(&["add", "."], &main);
        run(&["commit", "-m", "init"], &main);
        assert!(run(&["push", "origin", "HEAD:main"], &main));
        run(&["fetch", "origin"], &main);
        let branch_exists = |b: &str| run(&["rev-parse", "--verify", "--quiet", b], &main);
        for (name, commit) in [("investigate/clean", false), ("investigate/worked", true)] {
            let wt = base.join(name.replace('/', "-"));
            assert!(run(
                &[
                    "worktree",
                    "add",
                    "-b",
                    name,
                    wt.to_str().unwrap(),
                    "origin/main"
                ],
                &main
            ));
            if commit {
                std::fs::write(wt.join("note.md"), b"y").unwrap();
                run(&["add", "."], &wt);
                run(&["commit", "-m", "work"], &wt);
            }
            rollback_worktree_inner(main.to_str().unwrap(), wt.to_str().unwrap(), name).unwrap();
            assert!(!wt.exists(), "{name}: worktree removed");
            assert_eq!(
                branch_exists(name),
                commit,
                "{name}: branch kept only with its own commits"
            );
        }
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn remove_worktree_inner_removes_a_linked_worktree() {
        let base = std::env::temp_dir().join(format!("ws_rm_wt_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let main = base.join("main");
        std::fs::create_dir_all(&main).unwrap();

        let run = |args: &[&str], cwd: &std::path::Path| {
            git_cmd()
                .args(args)
                .current_dir(cwd)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        };

        if !run(&["init"], &main)
            || !run(&["config", "user.email", "t@t.t"], &main)
            || !run(&["config", "user.name", "t"], &main)
        {
            std::fs::remove_dir_all(&base).ok();
            return; // git unavailable — skip
        }
        std::fs::write(main.join("README.md"), b"x").unwrap();
        run(&["add", "."], &main);
        if !run(&["commit", "-m", "init"], &main) {
            std::fs::remove_dir_all(&base).ok();
            return;
        }

        let wt = base.join("wt");
        if !run(
            &[
                "worktree",
                "add",
                "-b",
                "feature",
                &wt.to_string_lossy(),
                "HEAD",
            ],
            &main,
        ) {
            std::fs::remove_dir_all(&base).ok();
            return;
        }
        assert!(wt.exists());

        remove_worktree_inner(&wt.to_string_lossy())
            .expect("remove_worktree_inner should remove the worktree");
        assert!(!wt.exists(), "worktree dir should be gone after removal");

        // Removing a non-worktree directory is rejected.
        let err = remove_worktree_inner(&main.to_string_lossy()).unwrap_err();
        assert!(err.contains("Not a worktree"));

        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn search_in_files_finds_matches_case_insensitive() {
        let tmp = std::env::temp_dir().join(format!("rxs-search-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let f1 = tmp.join("alpha.txt");
        let f2 = tmp.join("beta.txt");
        {
            let mut h = std::fs::File::create(&f1).unwrap();
            writeln!(h, "Hello World").unwrap();
            writeln!(h, "another line").unwrap();
        }
        {
            let mut h = std::fs::File::create(&f2).unwrap();
            writeln!(h, "nothing here").unwrap();
            writeln!(h, "wOrLd peace").unwrap();
        }
        let never_cancel = || false;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "world", 200, &never_cancel);
        assert_eq!(res.len(), 2, "should find two matches (case-insensitive)");
        assert!(res
            .iter()
            .any(|m| m.path.contains("alpha.txt") && m.line_number == 1));
        assert!(res
            .iter()
            .any(|m| m.path.contains("beta.txt") && m.line_number == 2));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_empty_query_returns_empty() {
        let never_cancel = || false;
        let res = search_in_files_impl(".", "", 200, &never_cancel);
        assert!(res.is_empty());
    }

    #[test]
    fn search_in_files_respects_cancellation() {
        let tmp = std::env::temp_dir().join(format!("rxs-cancel-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let f = tmp.join("alpha.txt");
        let mut h = std::fs::File::create(&f).unwrap();
        for i in 0..1000 {
            writeln!(h, "needle on line {i}").unwrap();
        }
        drop(h);
        // Cancel immediately
        let always_cancel = || true;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "needle", 200, &always_cancel);
        assert!(res.is_empty(), "cancellation should yield empty results");
        std::fs::remove_dir_all(&tmp).ok();
    }

    // ── No-hang guarantee (phase1-no-hang-test) ───────────────────────────
    //
    // The hard requirement: no tile/workstream operation may hang the whole
    // app. The search commands enforce this by (a) running the filesystem walk
    // on a `spawn_blocking` worker thread so it never occupies Tauri's main/IPC
    // thread, and (b) observing cancellation frequently (per line) so a
    // superseded search stops almost immediately. The two tests below lock in
    // both properties.

    #[test]
    fn search_offload_does_not_serialize_blocking_tasks() {
        // Mechanism behind the no-hang guarantee: the search command offloads
        // its walk via `spawn_blocking`, so a long-running search runs on its
        // own blocking thread while a concurrent command still makes progress
        // (it is NOT queued behind the search). If blocking tasks serialized,
        // `fast` could not finish while `slow` is still running.
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let release = Arc::new(AtomicBool::new(false));
        let slow_done = Arc::new(AtomicBool::new(false));
        let release_a = release.clone();
        let slow_done_a = slow_done.clone();

        tauri::async_runtime::block_on(async move {
            let slow = tauri::async_runtime::spawn_blocking(move || {
                // Spin until released, with a hard safety cap so a broken
                // assumption can never hang the test suite.
                let start = std::time::Instant::now();
                while !release_a.load(Ordering::Relaxed) {
                    if start.elapsed() > std::time::Duration::from_secs(5) {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                slow_done_a.store(true, Ordering::Relaxed);
            });

            // A concurrent, unrelated "command" completes immediately even while
            // `slow` is still spinning.
            let fast = tauri::async_runtime::spawn_blocking(|| 42u32);
            let fast_val = fast.await.expect("fast blocking task should join");
            assert_eq!(fast_val, 42);
            assert!(
                !slow_done.load(Ordering::Relaxed),
                "slow task should still be running; blocking tasks must not serialize"
            );

            release.store(true, Ordering::Relaxed);
            slow.await.expect("slow blocking task should join");
            assert!(slow_done.load(Ordering::Relaxed));
        });
    }

    #[test]
    fn search_in_files_cancellation_observed_mid_file() {
        // The walk must observe cancellation *per line*, not only at file/dir
        // boundaries, so a superseded search bails early instead of collecting
        // up to the per-file cap. We trip cancellation after a handful of polls
        // and assert the result is well under the per-file cap (which it would
        // hit if cancellation were ignored). Uses an atomic counter so the
        // closure is `Sync` (required by the parallel walker).
        use std::sync::atomic::{AtomicU32, Ordering};

        let tmp = std::env::temp_dir().join(format!("rxs-midfile-cancel-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let f = tmp.join("huge.txt");
        let mut h = std::fs::File::create(&f).unwrap();
        for i in 0..50_000 {
            writeln!(h, "needle {i}").unwrap();
        }
        drop(h);

        // Trip cancellation after ~10 polls. Because is_cancelled is checked
        // once per matching line, the search must stop after ~10 matches — far
        // below both the 50-per-file cap and the 50k lines in the file.
        let polls = AtomicU32::new(0);
        let is_cancelled = || polls.fetch_add(1, Ordering::Relaxed) >= 10;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "needle", 100_000, &is_cancelled);
        assert!(
            res.len() < CONTENT_SEARCH_MAX_PER_FILE,
            "cancelled search must bail early (got {} matches, cap is {})",
            res.len(),
            CONTENT_SEARCH_MAX_PER_FILE
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_skips_binary_extensions() {
        let tmp = std::env::temp_dir().join(format!("rxs-binskip-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let txt = tmp.join("text.txt");
        let bin = tmp.join("blob.bin");
        std::fs::write(&txt, "hello needle world").unwrap();
        std::fs::write(&bin, "hello needle world").unwrap();
        let never_cancel = || false;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "needle", 200, &never_cancel);
        assert_eq!(
            res.len(),
            1,
            "only the .txt file should match; .bin is skipped"
        );
        assert!(res[0].path.contains("text.txt"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_respects_gitignore() {
        // The ignore-crate engine must honor .gitignore: a gitignored file and a
        // gitignored directory are excluded, while a tracked file is found.
        let tmp = std::env::temp_dir().join(format!("rxs-gitignore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join(".git")).unwrap(); // mark as a repo root
        std::fs::write(tmp.join(".gitignore"), "ignored.txt\nbuilddir/\n").unwrap();
        std::fs::write(tmp.join("kept.txt"), "needle here").unwrap();
        std::fs::write(tmp.join("ignored.txt"), "needle here").unwrap();
        std::fs::create_dir_all(tmp.join("builddir")).unwrap();
        std::fs::write(tmp.join("builddir").join("x.txt"), "needle here").unwrap();

        let never_cancel = || false;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "needle", 200, &never_cancel);
        assert!(
            res.iter().any(|m| m.path.contains("kept.txt")),
            "tracked file should be found"
        );
        assert!(
            !res.iter().any(|m| m.path.contains("ignored.txt")),
            "gitignored file should be excluded"
        );
        assert!(
            !res.iter().any(|m| m.path.contains("builddir")),
            "gitignored directory should be excluded"
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_force_skips_node_modules() {
        // node_modules is force-skipped even when there is no .gitignore.
        let tmp = std::env::temp_dir().join(format!("rxs-nm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("node_modules")).unwrap();
        std::fs::write(tmp.join("node_modules").join("junk.txt"), "needle").unwrap();
        std::fs::write(tmp.join("src.txt"), "needle").unwrap();
        let never_cancel = || false;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "needle", 200, &never_cancel);
        assert!(res.iter().any(|m| m.path.contains("src.txt")));
        assert!(
            !res.iter().any(|m| m.path.contains("node_modules")),
            "node_modules must be force-skipped"
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_case_sensitive_option() {
        let tmp = std::env::temp_dir().join(format!("rxs-case-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("a.txt"), "Needle\nneedle\nNEEDLE").unwrap();
        let never = || false;

        // Case-insensitive (default): matches all three lines.
        let ci = search_in_files_impl(tmp.to_str().unwrap(), "needle", 200, &never);
        assert_eq!(ci.len(), 3);

        // Case-sensitive: matches only the exact-case "needle" (line 2).
        let cs = search_in_files_impl_opts(
            tmp.to_str().unwrap(),
            "needle",
            200,
            ContentSearchOptions {
                case_sensitive: true,
                regex: false,
            },
            &never,
        );
        assert_eq!(cs.len(), 1);
        assert_eq!(cs[0].line_number, 2);
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_regex_option() {
        let tmp = std::env::temp_dir().join(format!("rxs-regex-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("a.txt"), "foo123\nfooXYZ\nbar123").unwrap();
        let never = || false;

        // Regex: `foo\d+` matches "foo123" only (line 1).
        let res = search_in_files_impl_opts(
            tmp.to_str().unwrap(),
            r"foo\d+",
            200,
            ContentSearchOptions {
                case_sensitive: false,
                regex: true,
            },
            &never,
        );
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].line_number, 1);

        // Without regex, the same query is a literal substring → no match.
        let lit = search_in_files_impl(tmp.to_str().unwrap(), r"foo\d+", 200, &never);
        assert!(lit.is_empty());
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_caps_matches_per_file() {
        // A file with more matching lines than the per-file cap returns exactly
        // the cap (so one noisy file can't crowd out others); the frontend
        // surfaces the cap via the "NN+" badge.
        let tmp = std::env::temp_dir().join(format!("rxs-perfile-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let mut content = String::new();
        for _ in 0..(CONTENT_SEARCH_MAX_PER_FILE + 25) {
            content.push_str("needle\n");
        }
        std::fs::write(tmp.join("a.txt"), content).unwrap();
        let never = || false;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "needle", 10_000, &never);
        assert_eq!(
            res.len(),
            CONTENT_SEARCH_MAX_PER_FILE,
            "a single file should be capped at CONTENT_SEARCH_MAX_PER_FILE matches"
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_total_cap_across_files() {
        // The total cap bounds results across many files even when each file is
        // under the per-file cap.
        let tmp = std::env::temp_dir().join(format!("rxs-total-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        for i in 0..20 {
            let mut content = String::new();
            for _ in 0..10 {
                content.push_str("needle\n");
            }
            std::fs::write(tmp.join(format!("f{i}.txt")), content).unwrap();
        }
        // 20 files * 10 = 200 potential matches; cap the total at 50.
        let never = || false;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "needle", 50, &never);
        assert_eq!(res.len(), 50, "total results must respect max_total");
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_in_files_results_are_sorted_by_path_then_line() {
        // The parallel walk yields nondeterministic file order; results must be
        // sorted by (path, line) so they are stable and grouped per file.
        let tmp = std::env::temp_dir().join(format!("rxs-sort-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("b.txt"), "x\nneedle\n").unwrap();
        std::fs::write(tmp.join("a.txt"), "needle\nneedle\n").unwrap();
        let never = || false;
        let res = search_in_files_impl(tmp.to_str().unwrap(), "needle", 200, &never);
        let keys: Vec<(String, u32)> = res
            .iter()
            .map(|m| {
                let name = std::path::Path::new(&m.path)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_string();
                (name, m.line_number)
            })
            .collect();
        assert_eq!(
            keys,
            vec![
                ("a.txt".to_string(), 1),
                ("a.txt".to_string(), 2),
                ("b.txt".to_string(), 2),
            ]
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn search_files_skips_hidden_and_skip_dirs() {
        let tmp = std::env::temp_dir().join(format!("rxs-skipdirs-{}", std::process::id()));
        let nested = tmp.join("node_modules");
        let hidden = tmp.join(".git");
        let visible = tmp.join("src");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(&hidden).unwrap();
        std::fs::create_dir_all(&visible).unwrap();
        std::fs::write(nested.join("needle.ts"), "").unwrap();
        std::fs::write(hidden.join("needle.txt"), "").unwrap();
        std::fs::write(visible.join("needle.rs"), "").unwrap();
        let never_cancel = || false;
        let res = search_files_impl(tmp.to_str().unwrap(), "needle", 50, &never_cancel);
        assert_eq!(res.len(), 1, "only src/needle.rs should be found");
        assert!(res[0].contains("needle.rs"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn is_text_extension_recognizes_common_code_files() {
        assert!(is_text_extension("foo.ts"));
        assert!(is_text_extension("Foo.CS"));
        assert!(is_text_extension("script.py"));
        assert!(is_text_extension("Dockerfile"));
        assert!(!is_text_extension("blob.bin"));
        assert!(!is_text_extension("image.png"));
        assert!(!is_text_extension("compiled.exe"));
    }

    #[test]
    fn now_returns_non_empty_string() {
        let n = now();
        assert!(!n.is_empty());
        // Should parse as a u64 (epoch seconds)
        assert!(n.parse::<u64>().is_ok());
    }

    #[test]
    fn now_is_recent() {
        let n: u64 = now().parse().unwrap();
        let actual = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        // Within 5 seconds
        assert!((actual as i64 - n as i64).abs() < 5);
    }

    #[test]
    fn format_file_size_bytes() {
        assert_eq!(format_file_size(0), "0B");
        assert_eq!(format_file_size(500), "500B");
        assert_eq!(format_file_size(1023), "1023B");
    }

    #[test]
    fn format_file_size_kilobytes() {
        assert_eq!(format_file_size(1024), "1.0KB");
        assert_eq!(format_file_size(2048), "2.0KB");
        assert_eq!(format_file_size(1024 * 1024 - 1), "1024.0KB");
    }

    #[test]
    fn format_file_size_megabytes() {
        assert_eq!(format_file_size(1024 * 1024), "1.0MB");
        assert_eq!(format_file_size(5 * 1024 * 1024), "5.0MB");
    }

    #[test]
    fn detect_git_remote_returns_none_for_missing_dir() {
        let result = detect_git_remote("/nonexistent/path/to/repo");
        assert!(result.is_none());
    }

    #[test]
    fn detect_git_remote_parses_origin_url() {
        let tmp = std::env::temp_dir().join(format!("ws_git_test_{}", std::process::id()));
        let git_dir = tmp.join(".git");
        std::fs::create_dir_all(&git_dir).ok();
        let config_content = r#"[remote "origin"]
    url = https://github.com/user/repo.git
    fetch = +refs/heads/*:refs/remotes/origin/*
"#;
        std::fs::write(git_dir.join("config"), config_content).ok();
        let result = detect_git_remote(tmp.to_str().unwrap());
        assert_eq!(result, Some("https://github.com/user/repo.git".to_string()));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn detect_git_remote_returns_none_for_no_origin() {
        let tmp = std::env::temp_dir().join(format!("ws_git_no_origin_{}", std::process::id()));
        let git_dir = tmp.join(".git");
        std::fs::create_dir_all(&git_dir).ok();
        std::fs::write(git_dir.join("config"), "[core]\n").ok();
        let result = detect_git_remote(tmp.to_str().unwrap());
        assert!(result.is_none());
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_skill_description_extracts_from_frontmatter() {
        let tmp = std::env::temp_dir().join(format!("ws_skill_{}.md", std::process::id()));
        let content = r#"---
name: test-skill
description: A test skill for unit tests
---
# Test Skill
Body here.
"#;
        std::fs::write(&tmp, content).ok();
        let desc = read_skill_description(&tmp);
        // Frontmatter parsing returns the first line after the closing ---
        assert!(desc.is_some());
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn read_skill_description_returns_none_for_missing_file() {
        let desc = read_skill_description(std::path::Path::new("/nonexistent/skill.md"));
        assert!(desc.is_none());
    }

    #[test]
    fn read_skill_description_falls_back_to_first_line() {
        let tmp = std::env::temp_dir().join(format!("ws_skill_no_fm_{}.md", std::process::id()));
        std::fs::write(&tmp, "# My Skill\nThis is the body").ok();
        let desc = read_skill_description(&tmp);
        assert_eq!(desc, Some("# My Skill".to_string()));
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn git_cmd_returns_git_command() {
        let cmd = git_cmd();
        assert_eq!(cmd.get_program(), "git");
    }

    #[test]
    fn list_session_checkpoints_returns_empty_for_missing_dir() {
        let result = list_session_checkpoints("nonexistent-session-id-12345".to_string());
        assert!(result.is_ok());
        assert_eq!(result.unwrap().len(), 0);
    }

    #[test]
    fn list_session_checkpoints_parses_index_md() {
        let session_id = format!("ws_cp_test_{}", std::process::id());
        let home = dirs::home_dir().expect("home dir");
        let cp_dir = home
            .join(".copilot")
            .join("session-state")
            .join(&session_id)
            .join("checkpoints");
        std::fs::create_dir_all(&cp_dir).ok();
        let content = r#"# Checkpoint History

| # | Title | File |
|---|-------|------|
| 1 | First checkpoint | 001-first.md |
| 2 | Second checkpoint | 002-second.md |
"#;
        std::fs::write(cp_dir.join("index.md"), content).ok();
        let result = list_session_checkpoints(session_id.clone()).unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].number, 1);
        assert_eq!(result[0].title, "First checkpoint");
        assert_eq!(result[0].file_name, "001-first.md");
        assert_eq!(result[1].number, 2);
        // Cleanup
        std::fs::remove_dir_all(
            home.join(".copilot")
                .join("session-state")
                .join(&session_id),
        )
        .ok();
    }

    #[test]
    fn list_session_events_returns_empty_for_missing_file() {
        let result = list_session_events("nonexistent-session-id-12345".to_string(), Some(10));
        assert!(result.is_ok());
        assert_eq!(result.unwrap().len(), 0);
    }

    #[test]
    fn list_session_events_parses_jsonl() {
        let session_id = format!("ws_events_test_{}", std::process::id());
        let home = dirs::home_dir().expect("home dir");
        let session_dir = home
            .join(".copilot")
            .join("session-state")
            .join(&session_id);
        std::fs::create_dir_all(&session_dir).ok();
        let events_path = session_dir.join("events.jsonl");
        let mut f = std::fs::File::create(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"type":"user.message","timestamp":"2026-01-01T00:00:00Z"}}"#
        )
        .unwrap();
        writeln!(f, r#"{{"type":"tool.execution_start","timestamp":"2026-01-01T00:00:01Z","data":{{"toolName":"powershell"}}}}"#).unwrap();
        writeln!(
            f,
            r#"{{"type":"hook.start","timestamp":"2026-01-01T00:00:02Z"}}"#
        )
        .unwrap();
        drop(f);

        let events = list_session_events(session_id.clone(), Some(100)).unwrap();
        // Hook events filtered out
        assert!(events.iter().all(|e| !e.event_type.starts_with("hook.")));
        // Should have user.message and tool.execution_start
        assert!(events.iter().any(|e| e.event_type == "user.message"));
        let tool_evt = events
            .iter()
            .find(|e| e.event_type == "tool.execution_start");
        assert!(tool_evt.is_some());
        assert_eq!(tool_evt.unwrap().tool, Some("powershell".to_string()));
        std::fs::remove_dir_all(session_dir).ok();
    }

    #[test]
    fn query_session_files_lists_files_dir() {
        let session_id = format!("ws_files_test_{}", std::process::id());
        let home = dirs::home_dir().expect("home dir");
        let files_dir = home
            .join(".copilot")
            .join("session-state")
            .join(&session_id)
            .join("files");
        std::fs::create_dir_all(&files_dir).ok();
        std::fs::write(files_dir.join("notes.md"), "test content").ok();
        std::fs::write(files_dir.join("data.json"), "{}").ok();

        let files = query_session_files(session_id.clone()).unwrap();
        assert_eq!(files.len(), 2);
        let names: Vec<String> = files
            .iter()
            .map(|f| {
                f.file_path
                    .split(['\\', '/'])
                    .next_back()
                    .unwrap_or("")
                    .to_string()
            })
            .collect();
        assert!(names.contains(&"notes.md".to_string()));
        assert!(names.contains(&"data.json".to_string()));

        std::fs::remove_dir_all(
            home.join(".copilot")
                .join("session-state")
                .join(&session_id),
        )
        .ok();
    }

    #[test]
    fn query_session_files_returns_empty_for_missing_dir() {
        let result = query_session_files("nonexistent-session-id-67890".to_string());
        assert!(result.is_ok());
        assert_eq!(result.unwrap().len(), 0);
    }

    #[test]
    fn write_session_file_roundtrips_and_creates_dirs() {
        let session_id = format!("ws_write_test_{}", std::process::id());
        let home = dirs::home_dir().expect("home dir");
        let rel = "files/features/demo/grill-me.md";
        write_session_file(session_id.clone(), rel.to_string(), "# edited".to_string()).unwrap();
        let read = read_session_file(session_id.clone(), rel.to_string()).unwrap();
        assert_eq!(read, "# edited");
        std::fs::remove_dir_all(
            home.join(".copilot")
                .join("session-state")
                .join(&session_id),
        )
        .ok();
    }

    #[test]
    fn write_session_file_rejects_path_traversal() {
        let result = write_session_file(
            "any-session".to_string(),
            "../../escape.md".to_string(),
            "x".to_string(),
        );
        assert!(result.is_err());
    }

    // ── Plan-tile backend tests ─────────────────────────────────────────
    //
    // We test the `_impl` helpers (which take a Connection directly) so
    // we don't depend on dirs::home_dir(). The integration with the file
    // path lives in the tauri command shells (untested here, exercised
    // by CDP + Playwright instead).

    fn fresh_mem_db() -> Connection {
        Connection::open_in_memory().unwrap()
    }

    #[test]
    fn query_session_plans_returns_rows_newest_first() {
        let conn = fresh_mem_db();
        conn.execute_batch(
            "CREATE TABLE plans (id TEXT PRIMARY KEY, title TEXT, status TEXT NOT NULL,
             created_at TEXT NOT NULL, superseded_at TEXT, plan_md_snapshot TEXT);
             INSERT INTO plans VALUES ('plan-1','First','superseded','2026-01-01',NULL,'old md');
             INSERT INTO plans VALUES ('plan-2','Second','active','2026-02-01',NULL,'new md');",
        )
        .unwrap();
        let plans = query_session_plans_impl(&conn).unwrap();
        assert_eq!(plans.len(), 2);
        assert_eq!(plans[0].id, "plan-2"); // newest first
        assert_eq!(plans[0].status, "active");
        assert_eq!(plans[1].id, "plan-1");
        assert_eq!(plans[1].plan_md_snapshot.as_deref(), Some("old md"));
    }

    #[test]
    fn query_session_plans_returns_empty_when_table_missing() {
        let conn = fresh_mem_db();
        let plans = query_session_plans_impl(&conn).unwrap();
        assert!(plans.is_empty());
    }

    #[test]
    fn query_session_current_plan_returns_singleton_value() {
        let conn = fresh_mem_db();
        conn.execute_batch(
            "CREATE TABLE current_plan (id INTEGER PRIMARY KEY, plan_id TEXT);
             INSERT INTO current_plan (id, plan_id) VALUES (1, 'plan-abc');",
        )
        .unwrap();
        assert_eq!(
            query_session_current_plan_impl(&conn),
            Some("plan-abc".to_string())
        );
    }

    #[test]
    fn query_session_current_plan_returns_none_when_table_missing() {
        let conn = fresh_mem_db();
        assert_eq!(query_session_current_plan_impl(&conn), None);
    }

    #[test]
    fn query_session_current_plan_returns_none_when_table_empty() {
        let conn = fresh_mem_db();
        conn.execute_batch("CREATE TABLE current_plan (id INTEGER PRIMARY KEY, plan_id TEXT);")
            .unwrap();
        assert_eq!(query_session_current_plan_impl(&conn), None);
    }

    #[test]
    fn query_session_todo_deps_returns_edges() {
        let conn = fresh_mem_db();
        conn.execute_batch(
            "CREATE TABLE todo_deps (todo_id TEXT, depends_on TEXT);
             INSERT INTO todo_deps VALUES ('a','b');
             INSERT INTO todo_deps VALUES ('a','c');
             INSERT INTO todo_deps VALUES ('b','d');",
        )
        .unwrap();
        let deps = query_session_todo_deps_impl(&conn).unwrap();
        assert_eq!(deps.len(), 3);
        let edge_set: std::collections::HashSet<_> = deps
            .iter()
            .map(|d| (d.todo_id.clone(), d.depends_on.clone()))
            .collect();
        assert!(edge_set.contains(&("a".to_string(), "b".to_string())));
        assert!(edge_set.contains(&("a".to_string(), "c".to_string())));
        assert!(edge_set.contains(&("b".to_string(), "d".to_string())));
    }

    #[test]
    fn query_session_review_findings_reads_rows_with_or_without_todo_id() {
        let conn = fresh_mem_db();
        assert!(query_session_review_findings_impl(&conn)
            .unwrap()
            .is_empty());
        conn.execute_batch(
            "CREATE TABLE plan_review_findings (id TEXT PRIMARY KEY, review_id TEXT NOT NULL,
               plan_id TEXT NOT NULL, severity TEXT, file TEXT, line INTEGER, body TEXT NOT NULL,
               status TEXT NOT NULL DEFAULT 'open', resolution TEXT,
               created_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO plan_review_findings (id, review_id, plan_id, severity, file, line, body)
               VALUES ('f1', 'r1', 'p1', 'high', 'a.rs', 3, 'queue-payload drops a field');",
        )
        .unwrap();
        let rows = query_session_review_findings_impl(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].body, "queue-payload drops a field");
        assert_eq!(rows[0].todo_id, None);
        conn.execute_batch(
            "ALTER TABLE plan_review_findings ADD COLUMN todo_id TEXT;
             UPDATE plan_review_findings SET todo_id = 'queue-payload';",
        )
        .unwrap();
        let rows = query_session_review_findings_impl(&conn).unwrap();
        assert_eq!(rows[0].todo_id.as_deref(), Some("queue-payload"));
        assert_eq!(rows[0].line, Some(3));
    }

    #[test]
    fn session_todo_statuses_reads_ids_and_statuses() {
        let conn = fresh_mem_db();
        assert!(session_todo_statuses(&conn).is_empty());
        conn.execute_batch(
            "CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, status TEXT);
             INSERT INTO todos VALUES ('a', 'A', 'done');
             INSERT INTO todos VALUES ('b', 'B', 'pending');",
        )
        .unwrap();
        assert_eq!(
            session_todo_statuses(&conn),
            vec![
                ("a".to_string(), "done".to_string()),
                ("b".to_string(), "pending".to_string())
            ]
        );
    }

    #[test]
    fn query_session_todo_deps_returns_empty_when_table_missing() {
        let conn = fresh_mem_db();
        let deps = query_session_todo_deps_impl(&conn).unwrap();
        assert!(deps.is_empty());
    }

    // ── Acceptance tests ───────────────────────────────────────────────

    fn acceptance_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE acceptance_tests (
                id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, at_id TEXT NOT NULL,
                title TEXT NOT NULL, validates TEXT, automation TEXT,
                status TEXT NOT NULL DEFAULT 'not_run', last_run_at TEXT,
                evidence TEXT, notes TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now')));",
        )
        .unwrap();
        conn
    }

    fn seed_test(conn: &Connection, id: &str, plan: &str, at_id: &str) {
        conn.execute(
            "INSERT INTO acceptance_tests (id, plan_id, at_id, title, automation)
             VALUES (?1, ?2, ?3, ?3, 'agent')",
            rusqlite::params![id, plan, at_id],
        )
        .unwrap();
    }

    /// `AT-10` must follow `AT-9`. String ordering puts it second.
    #[test]
    fn acceptance_tests_sort_numerically_not_lexically() {
        let conn = acceptance_db();
        for (index, at) in ["AT-10", "AT-2", "AT-1", "AT-9"].iter().enumerate() {
            seed_test(&conn, &format!("p-{index}"), "plan-1", at);
        }
        let tests = read_acceptance_tests(&conn, "plan-1").expect("read");
        assert_eq!(
            tests.iter().map(|t| t.at_id.as_str()).collect::<Vec<_>>(),
            vec!["AT-1", "AT-2", "AT-9", "AT-10"]
        );
    }

    #[test]
    fn acceptance_tests_are_scoped_to_their_plan() {
        let conn = acceptance_db();
        seed_test(&conn, "a", "plan-1", "AT-1");
        seed_test(&conn, "b", "plan-2", "AT-1");
        assert_eq!(
            read_acceptance_tests(&conn, "plan-1").expect("read").len(),
            1
        );
    }

    #[test]
    fn an_unparseable_test_id_sorts_last_rather_than_being_dropped() {
        let conn = acceptance_db();
        seed_test(&conn, "a", "plan-1", "AT-2");
        seed_test(&conn, "b", "plan-1", "smoke");
        let tests = read_acceptance_tests(&conn, "plan-1").expect("read");
        assert_eq!(tests.len(), 2, "nothing may be silently dropped");
        assert_eq!(tests[1].at_id, "smoke");
    }

    #[test]
    fn only_the_five_known_statuses_are_accepted() {
        for status in ["not_run", "pass", "pass_unverified", "fail", "blocked"] {
            assert!(ACCEPTANCE_STATUSES.contains(&status), "{status}");
        }
        assert!(!ACCEPTANCE_STATUSES.contains(&"passed"));
    }

    /// A judgement-based pass is deliberately not `pass`: it still ran, so it
    /// carries a `last_run_at`, but it must never be spelled the same as a
    /// mechanically verified pass. See `after-grill`, "What may decide pass/fail".
    #[test]
    fn pass_unverified_is_distinct_from_pass() {
        assert!(ACCEPTANCE_STATUSES.contains(&"pass_unverified"));
        assert_ne!("pass", "pass_unverified");
    }

    // ── Spawned-process PATH ───────────────────────────────────────────

    /// A GUI app launched from Finder or the Dock inherits launchd's stunted
    /// `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, so Homebrew and per-user tool
    /// directories are invisible to everything it shells out to.
    ///
    /// The bug that produced this test: `git worktree add` on a repo with
    /// `filter.lfs.required = true` died with `git-lfs: command not found`
    /// because git-lfs lives in `/opt/homebrew/bin`. The identical command
    /// pasted into a terminal worked, which makes it a miserable thing to
    /// diagnose from the symptom alone.
    ///
    /// Takes the resolved PATH as an argument rather than reading the ambient
    /// one: under `cargo test` the inherited PATH is already good, so a test
    /// that consulted the environment would pass by doing nothing.
    #[test]
    fn a_repaired_path_is_applied_to_the_child() {
        let mut cmd = std::process::Command::new("git");
        apply_repaired_path(&mut cmd, Some("/opt/homebrew/bin:/usr/bin".to_string()));
        assert_eq!(
            child_path(&cmd).as_deref(),
            Some("/opt/homebrew/bin:/usr/bin")
        );
    }

    /// `None` means "the inherited PATH is already correct" — a terminal
    /// launch. Overriding it with anything, including an empty string, would
    /// break the case that was never broken.
    #[test]
    fn no_repair_leaves_the_inherited_environment_alone() {
        let mut cmd = std::process::Command::new("git");
        apply_repaired_path(&mut cmd, None);
        assert_eq!(child_path(&cmd), None, "PATH must not be set at all");
    }

    /// Guards the seam rather than one call site. `git` is the one that failed
    /// in the wild, but `cargo` is equally invisible from `~/.cargo/bin`, and a
    /// helper added later should not have to rediscover this.
    #[cfg(unix)]
    #[test]
    fn every_spawned_helper_goes_through_the_repair() {
        let repaired = shell_env::resolved_path(&pty::default_shell());
        for program in ["git", "cargo", "anything-else"] {
            let cmd = hidden_command(program);
            assert_eq!(child_path(&cmd), repaired, "{program}");
        }
    }

    /// The end of the causal chain, on this machine.
    ///
    /// The unit tests above prove the wiring; `shell_env` proves the repair
    /// enriches a GUI PATH. This proves the repaired PATH can actually resolve
    /// the binary whose absence broke `git worktree add` — which is the claim
    /// that matters and the one neither of the others makes.
    #[cfg(unix)]
    #[test]
    fn the_repaired_path_can_find_the_helper_git_needs() {
        let Some(lfs) = std::env::var_os("PATH").and_then(|path| {
            std::env::split_paths(&path).find(|dir| dir.join("git-lfs").is_file())
        }) else {
            // No git-lfs installed: nothing to prove, and nothing to break.
            return;
        };
        let Some(repaired) =
            shell_env::resolve_for(Some("/usr/bin:/bin:/usr/sbin:/sbin"), &pty::default_shell())
        else {
            // Sandboxed shell with no profile to source.
            return;
        };
        assert!(
            std::env::split_paths(&repaired).any(|dir| dir == lfs),
            "repaired PATH must contain {}, got {repaired}",
            lfs.display()
        );
    }

    /// The child's PATH override, or `None` when the child simply inherits.
    fn child_path(cmd: &std::process::Command) -> Option<String> {
        cmd.get_envs()
            .find(|(key, _)| *key == std::ffi::OsStr::new("PATH"))
            .and_then(|(_, value)| value)
            .map(|value| value.to_string_lossy().to_string())
    }

    // ── Loaded workstreams ─────────────────────────────────────────────

    /// "Loaded" used to live only in React state, so every restart began with
    /// an empty desk: the workstreams representing in-progress work had to be
    /// found and reopened by hand before the app reflected reality again.
    /// Persisting the flag is what lets the set survive a restart.
    #[test]
    fn a_workstream_is_not_loaded_until_something_says_so() {
        let db = loaded_db();
        seed_ws(&db, "w1");
        assert!(
            !read_loaded(&db, "w1"),
            "a freshly created workstream must not claim to be loaded"
        );
    }

    #[test]
    fn marking_a_workstream_loaded_round_trips() {
        let db = loaded_db();
        seed_ws(&db, "w1");
        set_loaded(&db, "w1", true).expect("mark loaded");
        assert!(read_loaded(&db, "w1"));
        set_loaded(&db, "w1", false).expect("unmark");
        assert!(!read_loaded(&db, "w1"), "closing must clear the flag");
    }

    /// The flag rides along with the workstream read, so restoring the set at
    /// startup needs no second query -- and cannot disagree with the list it
    /// would have been joined against.
    #[test]
    fn the_loaded_flag_is_part_of_the_workstream_row() {
        let db = loaded_db();
        seed_ws(&db, "w1");
        seed_ws(&db, "w2");
        set_loaded(&db, "w2", true).expect("mark loaded");

        let w1 = get_workstream_by_id(&db, "w1").expect("read w1");
        let w2 = get_workstream_by_id(&db, "w2").expect("read w2");
        assert!(!w1.is_loaded, "w1 was never loaded");
        assert!(w2.is_loaded, "w2 was marked loaded");
    }

    /// Marking a workstream loaded is bookkeeping about the window, not an
    /// edit the user made. Bumping `updated_at` would push it to the top of
    /// every "recently touched" ordering just for being open.
    #[test]
    fn marking_loaded_does_not_count_as_touching_the_workstream() {
        let db = loaded_db();
        seed_ws(&db, "w1");
        let before = get_workstream_by_id(&db, "w1").unwrap().updated_at;
        set_loaded(&db, "w1", true).expect("mark loaded");
        let after = get_workstream_by_id(&db, "w1").unwrap().updated_at;
        assert_eq!(before, after, "updated_at must not move");
    }

    fn loaded_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();
        conn
    }

    fn seed_ws(db: &Connection, id: &str) {
        db.execute(
            "INSERT INTO workstreams (id, name, status, workstream_type, created_at, updated_at)
             VALUES (?1, ?1, 'active', 'standalone', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [id],
        )
        .unwrap();
    }

    fn read_loaded(db: &Connection, id: &str) -> bool {
        db.query_row(
            "SELECT is_loaded FROM workstreams WHERE id = ?1",
            [id],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
            != 0
    }

    // ── PTY env injection ──────────────────────────────────────────────

    fn setup_tiles_table(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE tiles (id TEXT PRIMARY KEY, workstream_id TEXT NOT NULL);
             INSERT INTO tiles VALUES ('tile-1','ws-abc');
             INSERT INTO tiles VALUES ('tile-2','ws-xyz');",
        )
        .unwrap();
    }

    #[test]
    fn workstream_env_returns_active_ws_and_tile_for_known_tile() {
        let conn = fresh_mem_db();
        setup_tiles_table(&conn);
        let env = workstream_env_from_db(
            &conn,
            "tile-1",
            &crate::agent_registry::IdentityRegistry::new(),
        )
        .expect("env should be Some");
        assert_eq!(
            env.get("WORKSTREAMS_ACTIVE_WS").map(String::as_str),
            Some("ws-abc")
        );
        assert_eq!(
            env.get("WORKSTREAMS_ACTIVE_TILE").map(String::as_str),
            Some("tile-1")
        );
    }

    /// Deleting a workstream must retire every tile's identity, including the
    /// session tiles the terminal-only close loop above never touches. A token
    /// that outlives its workstream keeps working against other workstreams
    /// that tile created, because `created_by_session` is plain text.
    #[test]
    fn revoking_a_workstreams_tiles_covers_sessions_not_just_terminals() {
        let conn = fresh_mem_db();
        conn.execute_batch(
            "CREATE TABLE tiles (id TEXT PRIMARY KEY, workstream_id TEXT NOT NULL, tile_type TEXT NOT NULL);
             INSERT INTO tiles VALUES ('tile-term','ws-doomed','terminal');
             INSERT INTO tiles VALUES ('tile-session','ws-doomed','copilot_session');
             INSERT INTO tiles VALUES ('tile-other','ws-kept','copilot_session');",
        )
        .unwrap();
        let identities = crate::agent_registry::IdentityRegistry::new();
        let doomed_session = identities.issue("tile-session", "ws-doomed");
        let doomed_term = identities.issue("tile-term", "ws-doomed");
        let survivor = identities.issue("tile-other", "ws-kept");

        // Mirrors the revocation query in delete_workstream.
        let mut statement = conn
            .prepare("SELECT id FROM tiles WHERE workstream_id = ?1")
            .unwrap();
        let ids: Vec<String> = statement
            .query_map(["ws-doomed"], |row| row.get(0))
            .unwrap()
            .filter_map(|row| row.ok())
            .collect();
        drop(statement);
        for id in &ids {
            identities.forget_tile(id);
        }

        assert!(
            identities.resolve(Some(&doomed_session)).is_err(),
            "session token survived"
        );
        assert!(
            identities.resolve(Some(&doomed_term)).is_err(),
            "terminal token survived"
        );
        assert!(
            identities.resolve(Some(&survivor)).is_ok(),
            "an unrelated workstream's token must not be collateral"
        );
    }

    #[cfg(unix)]
    #[test]
    fn workstream_env_carries_the_socket_of_the_instance_that_spawned_the_session() {
        let conn = fresh_mem_db();
        setup_tiles_table(&conn);
        let env = workstream_env_from_db(
            &conn,
            "tile-1",
            &crate::agent_registry::IdentityRegistry::new(),
        )
        .expect("env should be Some");
        let socket = env
            .get(crate::agent_socket::SOCKET_ENV_VAR)
            .map(String::as_str)
            .expect("the socket path must be injected");
        // Per-session injection is what makes multi-instance work: a session
        // reaches the app that spawned it, not whichever instance happens to
        // hold a well-known path. A session spawned outside Workstreams gets no
        // variable and therefore no access, which is the behaviour we want.
        assert_eq!(
            socket,
            crate::agent_socket::resolve_socket_path().to_string_lossy()
        );
        assert!(crate::agent_socket::fits_sun_path(std::path::Path::new(
            socket
        )));
    }

    /// The token is what makes a request's identity provable, so it has to
    /// reach the session the same way the workstream id does.
    #[cfg(unix)]
    #[test]
    fn workstream_env_carries_a_token_that_resolves_to_this_tile() {
        let conn = fresh_mem_db();
        setup_tiles_table(&conn);
        let identities = crate::agent_registry::IdentityRegistry::new();
        let env = workstream_env_from_db(&conn, "tile-1", &identities).expect("env should be Some");

        let token = env
            .get(crate::agent_registry::TOKEN_ENV_VAR)
            .map(String::as_str)
            .expect("a token must be issued");
        assert_eq!(
            identities.resolve(Some(token)).expect("resolve"),
            crate::agent_registry::Caller::Agent {
                tile_id: "tile-1".to_string(),
                workstream_id: "ws-abc".to_string(),
                process_key: match identities.resolve(Some(token)).unwrap() {
                    crate::agent_registry::Caller::Agent { process_key, .. } => process_key,
                    crate::agent_registry::Caller::Human => unreachable!(),
                },
            }
        );

        // Two tiles must not be able to act as each other.
        let other = workstream_env_from_db(&conn, "tile-2", &identities).expect("env");
        assert_ne!(
            other.get(crate::agent_registry::TOKEN_ENV_VAR),
            env.get(crate::agent_registry::TOKEN_ENV_VAR)
        );
    }

    #[test]
    fn workstream_env_returns_none_for_unknown_tile() {
        let conn = fresh_mem_db();
        setup_tiles_table(&conn);
        assert!(workstream_env_from_db(
            &conn,
            "tile-missing",
            &crate::agent_registry::IdentityRegistry::new()
        )
        .is_none());
    }

    #[test]
    fn workstream_env_returns_none_when_tiles_table_missing() {
        let conn = fresh_mem_db();
        assert!(workstream_env_from_db(
            &conn,
            "tile-1",
            &crate::agent_registry::IdentityRegistry::new()
        )
        .is_none());
    }

    #[test]
    fn git_diff_files_unstaged_includes_untracked() {
        let tmp = std::env::temp_dir().join(format!(
            "ws-gitdiff-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let dir_str = tmp.to_string_lossy().to_string();

        let run = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(&tmp)
                .output()
                .expect("git invoke")
        };

        assert!(run(&["init", "-q"]).status.success());
        run(&["config", "user.email", "t@t"]);
        run(&["config", "user.name", "t"]);
        // Commit a tracked file
        std::fs::write(tmp.join("kept.txt"), "v1\n").unwrap();
        run(&["add", "kept.txt"]);
        run(&["commit", "-q", "-m", "init"]);
        // Modify tracked + add untracked
        std::fs::write(tmp.join("kept.txt"), "v2\n").unwrap();
        std::fs::write(tmp.join("brand-new.txt"), "hello\n").unwrap();

        let files = git_diff_files(dir_str.clone(), "unstaged".into(), None)
            .expect("git_diff_files unstaged");
        assert!(
            files.iter().any(|f| f == "kept.txt"),
            "modified tracked should be listed: {files:?}"
        );
        assert!(
            files.iter().any(|f| f == "brand-new.txt"),
            "untracked file should be listed: {files:?}"
        );

        let diff = git_diff_file(dir_str, "brand-new.txt".into(), "unstaged".into(), None)
            .expect("git_diff_file unstaged for untracked");
        assert!(
            diff.contains("brand-new.txt") && diff.contains("hello"),
            "untracked diff should contain filename + content; got: {diff}"
        );

        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn git_diff_files_with_status_and_sides() {
        let tmp = std::env::temp_dir().join(format!(
            "ws-gitsides-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let dir_str = tmp.to_string_lossy().to_string();
        let run = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(&tmp)
                .output()
                .expect("git invoke")
        };
        assert!(run(&["init", "-q"]).status.success());
        run(&["config", "user.email", "t@t"]);
        run(&["config", "user.name", "t"]);
        std::fs::write(tmp.join("kept.txt"), "v1\nshared\n").unwrap();
        run(&["add", "kept.txt"]);
        run(&["commit", "-q", "-m", "init"]);
        std::fs::write(tmp.join("kept.txt"), "v2\nshared\n").unwrap();
        std::fs::write(tmp.join("new.txt"), "brand new\n").unwrap();

        let files = git_diff_files_with_status(dir_str.clone(), "unstaged".into(), None)
            .expect("with_status");
        let kept = files.iter().find(|(p, _)| p == "kept.txt").expect("kept");
        assert_eq!(kept.1, "M");
        let added = files.iter().find(|(p, _)| p == "new.txt").expect("new");
        assert_eq!(added.1, "A");

        let (before, after) =
            git_diff_file_sides(dir_str.clone(), "kept.txt".into(), "unstaged".into(), None)
                .expect("sides");
        assert!(before.contains("v1") && !before.contains("v2"));
        assert!(after.contains("v2") && !after.contains("v1"));

        let (before2, after2) =
            git_diff_file_sides(dir_str.clone(), "new.txt".into(), "unstaged".into(), None)
                .expect("sides untracked");
        assert_eq!(before2, "");
        assert!(after2.contains("brand new"));

        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn exact_base_diff_compares_the_two_endpoints_without_a_merge_base() {
        // f7 (round 3): after a reset or rebase the run's base commit isn't an
        // ancestor of HEAD; Changes must still be base vs HEAD exactly.
        let tmp = std::env::temp_dir().join(format!(
            "ws-exact-diff-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let dir = tmp.to_string_lossy().to_string();
        let run = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(&tmp)
                .output()
                .expect("git invoke")
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.email", "t@t"]);
        run(&["config", "user.name", "t"]);
        std::fs::write(tmp.join("a.txt"), "root\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "root"]);
        std::fs::write(tmp.join("a.txt"), "started\n").unwrap();
        run(&["commit", "-qam", "where the run started"]);
        let base = String::from_utf8(run(&["rev-parse", "HEAD"]).stdout)
            .unwrap()
            .trim()
            .to_string();
        // The branch is reset behind the start and moves on elsewhere.
        run(&["reset", "-q", "--hard", "HEAD~1"]);
        std::fs::write(tmp.join("b.txt"), "new\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "after the reset"]);

        let mode = || "exact_base".to_string();
        let files = git_diff_files_with_status(dir.clone(), mode(), Some(base.clone())).unwrap();
        assert_eq!(
            files,
            vec![
                ("a.txt".to_string(), "M".to_string()),
                ("b.txt".to_string(), "A".to_string())
            ]
        );
        assert_eq!(
            git_diff_files(dir.clone(), mode(), Some(base.clone())).unwrap(),
            vec!["a.txt", "b.txt"]
        );
        let patch = git_diff_file(dir.clone(), "a.txt".into(), mode(), Some(base.clone())).unwrap();
        assert!(
            patch.contains("-started") && patch.contains("+root"),
            "{patch}"
        );
        let (before, after) =
            git_diff_file_sides(dir.clone(), "a.txt".into(), mode(), Some(base.clone())).unwrap();
        assert_eq!((before.as_str(), after.as_str()), ("started\n", "root\n"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn custom_branch_diff_uses_the_requested_merge_base() {
        let tmp = std::env::temp_dir().join(format!(
            "ws-custom-diff-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let dir_str = tmp.to_string_lossy().to_string();
        let run = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(&tmp)
                .output()
                .expect("git invoke")
        };
        assert!(run(&["init", "-q", "-b", "main"]).status.success());
        run(&["config", "user.email", "t@t"]);
        run(&["config", "user.name", "t"]);
        std::fs::write(tmp.join("shared.txt"), "base\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "base"]);
        run(&["branch", "release/1.0"]);
        std::fs::write(tmp.join("shared.txt"), "feature\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "feature"]);
        run(&["checkout", "-q", "release/1.0"]);
        std::fs::write(tmp.join("shared.txt"), "release\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "release"]);
        run(&["checkout", "-q", "main"]);

        let files = git_diff_files_with_status(
            dir_str.clone(),
            "custom_branch".into(),
            Some("release/1.0".into()),
        )
        .expect("custom branch files");
        assert_eq!(files, vec![("shared.txt".into(), "M".into())]);
        assert_eq!(
            git_diff_files(
                dir_str.clone(),
                "custom_branch".into(),
                Some("release/1.0".into()),
            )
            .expect("custom branch file names"),
            vec!["shared.txt"]
        );
        let patch = git_diff_file(
            dir_str.clone(),
            "shared.txt".into(),
            "custom_branch".into(),
            Some("release/1.0".into()),
        )
        .expect("custom branch patch");
        assert!(patch.contains("-base") && patch.contains("+feature"));
        assert!(!patch.contains("release"));

        let (before, after) = git_diff_file_sides(
            dir_str.clone(),
            "shared.txt".into(),
            "custom_branch".into(),
            Some("release/1.0".into()),
        )
        .expect("custom branch sides");
        assert_eq!(before, "base\n");
        assert_eq!(after, "feature\n");

        assert!(git_diff_files_with_status(
            dir_str,
            "custom_branch".into(),
            Some("missing".into()),
        )
        .is_err());
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn git_branch_tracking_info_reports_ahead_behind_and_remote_head() {
        let tmp = std::env::temp_dir().join(format!(
            "ws-tracking-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let dir_str = tmp.to_string_lossy().to_string();
        let run = |cwd: &std::path::Path, args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(cwd)
                .output()
                .expect("git invoke")
        };

        // Set up bare remote + local clone simulating "origin".
        let remote = tmp.join("remote.git");
        std::fs::create_dir_all(&remote).unwrap();
        assert!(run(&remote, &["init", "--bare", "-q"]).status.success());

        let local = tmp.join("local");
        std::fs::create_dir_all(&local).unwrap();
        assert!(run(&local, &["init", "-q", "-b", "main"]).status.success());
        run(&local, &["config", "user.email", "t@t"]);
        run(&local, &["config", "user.name", "t"]);
        std::fs::write(local.join("a.txt"), "1\n").unwrap();
        run(&local, &["add", "."]);
        run(&local, &["commit", "-q", "-m", "c1"]);
        run(
            &local,
            &["remote", "add", "origin", remote.to_string_lossy().as_ref()],
        );
        run(&local, &["push", "-q", "-u", "origin", "main"]);

        // Now local is even with origin/main.
        let (ahead, behind, short) =
            git_branch_tracking_info(local.to_string_lossy().to_string()).expect("tracking");
        assert_eq!(ahead, 0);
        assert_eq!(behind, 0);
        assert_eq!(short.len(), 7);

        // Add one local commit -> ahead 1, behind 0.
        std::fs::write(local.join("a.txt"), "2\n").unwrap();
        run(&local, &["add", "."]);
        run(&local, &["commit", "-q", "-m", "c2"]);
        let (ahead2, behind2, _) =
            git_branch_tracking_info(local.to_string_lossy().to_string()).expect("tracking");
        assert_eq!(ahead2, 1);
        assert_eq!(behind2, 0);

        // No-branch directory returns empty short hash.
        let empty = tmp.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        run(&empty, &["init", "-q"]);
        let (_, _, short_empty) =
            git_branch_tracking_info(empty.to_string_lossy().to_string()).expect("tracking");
        assert_eq!(short_empty, "");

        std::fs::remove_dir_all(&tmp).ok();
        let _ = dir_str; // silence unused warning
    }

    #[test]
    fn is_sqlite_file_detects_magic_header() {
        let tmp = std::env::temp_dir().join(format!(
            "ws-sqlite-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        let real_db = tmp.join("real.db");
        std::fs::write(&real_db, b"SQLite format 3\0extra payload").unwrap();
        assert!(is_sqlite_file(real_db.to_string_lossy().to_string()).unwrap());

        let plain = tmp.join("plain.txt");
        std::fs::write(&plain, b"# just markdown\nhello").unwrap();
        assert!(!is_sqlite_file(plain.to_string_lossy().to_string()).unwrap());

        let too_short = tmp.join("short.bin");
        std::fs::write(&too_short, b"abc").unwrap();
        assert!(!is_sqlite_file(too_short.to_string_lossy().to_string()).unwrap());

        // Non-existent path returns Ok(false) instead of an error.
        assert!(!is_sqlite_file(tmp.join("missing").to_string_lossy().to_string()).unwrap());

        std::fs::remove_dir_all(&tmp).ok();
    }

    // ── list_session_features tests ────────────────────────────────────

    fn fresh_features_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        // Mimics what the feature-plan skill creates on first run.
        conn.execute_batch(
            "CREATE TABLE plans (
                id TEXT PRIMARY KEY,
                title TEXT,
                status TEXT,
                created_at TEXT,
                superseded_at TEXT,
                plan_md_snapshot TEXT,
                feature_name TEXT,
                updated_at TEXT
             );
             CREATE TABLE todos (
                id TEXT PRIMARY KEY,
                title TEXT,
                description TEXT,
                status TEXT,
                plan_id TEXT,
                updated_at TEXT
             );
             CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE current_plan (id INTEGER PRIMARY KEY, plan_id TEXT);",
        )
        .unwrap();
        conn
    }

    #[test]
    fn read_session_plans_returns_empty_when_table_missing() {
        let conn = Connection::open_in_memory().unwrap();
        assert!(read_session_plans(&conn).is_empty());
    }

    #[test]
    fn read_session_plans_returns_empty_when_feature_name_column_missing() {
        let conn = Connection::open_in_memory().unwrap();
        // Schema that pre-dates the feature-plan skill ALTER.
        conn.execute_batch(
            "CREATE TABLE plans (id TEXT PRIMARY KEY, title TEXT, status TEXT,
             created_at TEXT, superseded_at TEXT, plan_md_snapshot TEXT);
             INSERT INTO plans VALUES ('legacy','x','active','2026-01-01',NULL,NULL);",
        )
        .unwrap();
        assert!(read_session_plans(&conn).is_empty());
    }

    #[test]
    fn read_session_plans_skips_rows_with_null_feature_name() {
        let conn = fresh_features_db();
        conn.execute_batch(
            "INSERT INTO plans (id,title,status,created_at,feature_name)
             VALUES ('a','tit','active','2026-01-01',NULL),
                    ('b','tit2','active','2026-01-02','beta');",
        )
        .unwrap();
        let rows = read_session_plans(&conn);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "b");
    }

    #[test]
    fn read_session_plans_populates_todo_counts() {
        let conn = fresh_features_db();
        conn.execute_batch(
            "INSERT INTO plans (id,title,status,created_at,feature_name)
                 VALUES ('p1','t','active','2026-01-01','alpha');
             INSERT INTO todos (id,title,status,plan_id,updated_at) VALUES
                 ('t1','a','pending','p1','2026-01-02'),
                 ('t2','b','done','p1','2026-01-03'),
                 ('t3','c','in_progress','p1','2026-01-04'),
                 ('t4','d','blocked','p1','2026-01-05');",
        )
        .unwrap();
        let rows = read_session_plans(&conn);
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!(r.todos_total, 4);
        assert_eq!(r.todos_done, 1);
        assert_eq!(r.todos_in_progress, 1);
        assert_eq!(r.todos_blocked, 1);
        assert_eq!(r.todos_last_updated_at.as_deref(), Some("2026-01-05"));
    }

    #[test]
    fn read_current_plan_id_prefers_session_state() {
        let conn = fresh_features_db();
        conn.execute_batch(
            "INSERT INTO session_state VALUES ('current_plan_id', 'new-plan');
             INSERT INTO current_plan VALUES (1, 'legacy-plan');",
        )
        .unwrap();
        assert_eq!(read_current_plan_id(&conn).as_deref(), Some("new-plan"));
    }

    #[test]
    fn read_current_plan_id_falls_back_to_legacy_current_plan() {
        let conn = fresh_features_db();
        conn.execute_batch("INSERT INTO current_plan VALUES (1, 'legacy-plan');")
            .unwrap();
        assert_eq!(read_current_plan_id(&conn).as_deref(), Some("legacy-plan"));
    }

    #[test]
    fn read_current_plan_id_returns_none_when_neither_set() {
        let conn = fresh_features_db();
        assert_eq!(read_current_plan_id(&conn), None);
    }

    #[test]
    fn reconcile_features_drafting_when_folder_only() {
        let folders = vec![RawFolderRow {
            name: "alpha".into(),
            has_grill_me: true,
            has_plan: false,
            grill_me_path: Some("/x/alpha/grill-me.md".into()),
            plan_path: None,
            acceptance_path: None,
            files_last_mtime: Some("2026-06-01T00:00:00.000Z".into()),
        }];
        let out = reconcile_features(folders, Vec::new());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].derived_status, "drafting");
        assert!(out[0].plan_id.is_none());
    }

    #[test]
    fn reconcile_features_orphan_when_plan_only() {
        let plans = vec![RawPlanRow {
            id: "p1".into(),
            feature_name: "ghost".into(),
            title: "Ghost".into(),
            status: "active".into(),
            created_at: "2026-06-01T00:00:00.000Z".into(),
            todos_last_updated_at: None,
            todos_total: 3,
            todos_done: 1,
            todos_in_progress: 0,
            todos_blocked: 0,
        }];
        let out = reconcile_features(Vec::new(), plans);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].derived_status, "orphan");
        assert_eq!(out[0].todos_total, 3);
    }

    #[test]
    fn reconcile_features_mirrors_plan_status() {
        let folders = vec![
            RawFolderRow {
                name: "a".into(),
                has_grill_me: true,
                has_plan: true,
                grill_me_path: None,
                plan_path: None,
                acceptance_path: None,
                files_last_mtime: None,
            },
            RawFolderRow {
                name: "b".into(),
                has_grill_me: true,
                has_plan: true,
                grill_me_path: None,
                plan_path: None,
                acceptance_path: None,
                files_last_mtime: None,
            },
        ];
        let plans = vec![
            RawPlanRow {
                id: "pa".into(),
                feature_name: "a".into(),
                title: "A".into(),
                status: "completed".into(),
                created_at: "2026-01-01".into(),
                todos_last_updated_at: None,
                todos_total: 0,
                todos_done: 0,
                todos_in_progress: 0,
                todos_blocked: 0,
            },
            RawPlanRow {
                id: "pb".into(),
                feature_name: "b".into(),
                title: "B".into(),
                status: "archived".into(),
                created_at: "2026-01-02".into(),
                todos_last_updated_at: None,
                todos_total: 0,
                todos_done: 0,
                todos_in_progress: 0,
                todos_blocked: 0,
            },
        ];
        let out = reconcile_features(folders, plans);
        assert_eq!(out[0].derived_status, "completed");
        assert_eq!(out[1].derived_status, "archived");
    }

    #[test]
    fn reconcile_features_latest_wins_for_duplicate_feature_name() {
        let folders = vec![RawFolderRow {
            name: "alpha".into(),
            has_grill_me: true,
            has_plan: true,
            grill_me_path: None,
            plan_path: None,
            acceptance_path: None,
            files_last_mtime: None,
        }];
        let plans = vec![
            RawPlanRow {
                id: "old".into(),
                feature_name: "alpha".into(),
                title: "old".into(),
                status: "active".into(),
                created_at: "2026-01-01".into(),
                todos_last_updated_at: None,
                todos_total: 0,
                todos_done: 0,
                todos_in_progress: 0,
                todos_blocked: 0,
            },
            RawPlanRow {
                id: "new".into(),
                feature_name: "alpha".into(),
                title: "new".into(),
                status: "active".into(),
                created_at: "2026-12-01".into(),
                todos_last_updated_at: None,
                todos_total: 0,
                todos_done: 0,
                todos_in_progress: 0,
                todos_blocked: 0,
            },
        ];
        let out = reconcile_features(folders, plans);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].plan_id.as_deref(), Some("new"));
        assert_eq!(out[0].plan_title.as_deref(), Some("new"));
    }

    #[test]
    fn reconcile_features_matches_feature_names_case_sensitively() {
        let folders = vec![RawFolderRow {
            name: "user-auth".into(),
            has_grill_me: true,
            has_plan: false,
            grill_me_path: None,
            plan_path: None,
            acceptance_path: None,
            files_last_mtime: None,
        }];
        let plans = vec![RawPlanRow {
            id: "p".into(),
            feature_name: "User-Auth".into(),
            title: "X".into(),
            status: "active".into(),
            created_at: "2026-01-01".into(),
            todos_last_updated_at: None,
            todos_total: 0,
            todos_done: 0,
            todos_in_progress: 0,
            todos_blocked: 0,
        }];
        let out = reconcile_features(folders, plans);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].name, "user-auth");
        assert_eq!(out[0].derived_status, "drafting");
        assert_eq!(out[1].name, "User-Auth");
        assert_eq!(out[1].derived_status, "orphan");
    }

    #[test]
    fn list_feature_folders_skips_files_and_handles_missing_dir() {
        let tmp = std::env::temp_dir().join(format!(
            "ws-feat-folders-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).ok();
        // Missing features dir → empty list, no error.
        let missing = tmp.join("missing");
        assert!(list_feature_folders(&missing).is_empty());

        let features = tmp.join("features");
        std::fs::create_dir_all(features.join("alpha")).unwrap();
        std::fs::write(features.join("alpha").join("grill-me.md"), b"a").unwrap();
        std::fs::write(features.join("alpha").join("plan.md"), b"a").unwrap();
        std::fs::create_dir_all(features.join("beta")).unwrap();
        std::fs::write(features.join("beta").join("grill-me.md"), b"b").unwrap();
        // A bare file → ignored.
        std::fs::write(features.join("loose.md"), b"x").unwrap();

        let mut folders = list_feature_folders(&features);
        folders.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(folders.len(), 2);
        assert_eq!(folders[0].name, "alpha");
        assert!(folders[0].has_grill_me && folders[0].has_plan);
        assert_eq!(folders[1].name, "beta");
        assert!(folders[1].has_grill_me && !folders[1].has_plan);
        assert!(folders[1].plan_path.is_none());
        assert!(folders[1].acceptance_path.is_none());

        // f12: a run that skipped the grill has acceptance.md without grill-me.md or plan.md.
        std::fs::create_dir_all(features.join("gamma")).unwrap();
        std::fs::write(features.join("gamma").join("acceptance.md"), b"c").unwrap();
        let folders = list_feature_folders(&features);
        let gamma = folders.iter().find(|f| f.name == "gamma").unwrap();
        assert!(!gamma.has_grill_me && !gamma.has_plan);
        assert!(gamma
            .acceptance_path
            .as_deref()
            .unwrap()
            .ends_with("gamma/acceptance.md"));

        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn list_directory_reports_sub_second_modification_times() {
        let tmp = std::env::temp_dir().join(format!("ws-listdir-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join("frame.html");
        std::fs::write(&file, "a").unwrap();
        let expected = std::fs::metadata(&file)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
            .to_string();
        let entries = list_directory(tmp.to_string_lossy().into_owned()).unwrap();
        assert_eq!(entries[0].modified_ns, expected);
        assert_eq!(entries[0].size, 1);
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn list_session_features_returns_empty_for_missing_session() {
        let out = list_session_features("nonexistent-session-id-xyz-99999".into()).unwrap();
        assert!(out.features.is_empty());
        assert!(out.current_plan_id.is_none());
    }

    #[test]
    fn epoch_to_ymd_hms_unix_epoch_is_1970_01_01() {
        assert_eq!(epoch_to_ymd_hms(0), (1970, 1, 1, 0, 0, 0));
    }

    #[test]
    fn epoch_to_ymd_hms_handles_year_2026_correctly() {
        // 2026-06-12T00:00:00Z is 1781222400
        let secs = 1_781_222_400;
        let (y, m, d, _, _, _) = epoch_to_ymd_hms(secs);
        assert_eq!((y, m, d), (2026, 6, 12));
    }

    #[test]
    fn mark_plan_md_completed_flips_status_and_adds_completed_at() {
        let input = "---\nid: foo-abc123\nfeature: foo\nstatus: active\n---\n\n# Foo\n\nbody\n";
        let out = mark_plan_md_completed(input);
        assert!(out.contains("status: completed"));
        assert!(out.contains("completed_at: "));
        assert!(out.contains("# Foo"));
        assert!(out.contains("body"));
        // status: active must be gone
        assert!(!out.contains("status: active"));
    }

    #[test]
    fn mark_plan_md_completed_replaces_existing_completed_at() {
        let input = "---\nstatus: active\ncompleted_at: 2020-01-01T00:00:00Z\n---\nbody\n";
        let out = mark_plan_md_completed(input);
        assert!(!out.contains("2020-01-01"));
        // exactly one completed_at line
        assert_eq!(out.matches("completed_at:").count(), 1);
    }

    #[test]
    fn mark_plan_md_completed_noop_without_frontmatter() {
        let input = "# Just a heading\n\nno front matter here\n";
        assert_eq!(mark_plan_md_completed(input), input);
    }

    #[test]
    fn mark_plan_md_completed_noop_without_closing_fence() {
        let input = "---\nstatus: active\nno closing fence\n";
        assert_eq!(mark_plan_md_completed(input), input);
    }

    // ── Code walkthrough trace index ───────────────────────────────────

    fn trace_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE code_traces (
                id TEXT PRIMARY KEY,
                workstream_id TEXT,
                test_name TEXT NOT NULL,
                trace_path TEXT NOT NULL,
                commit_sha TEXT NOT NULL,
                step_count INTEGER NOT NULL DEFAULT 0,
                truncated INTEGER NOT NULL DEFAULT 0,
                recorded_at TEXT NOT NULL
            );",
        )
        .unwrap();
        conn
    }

    fn sample_trace(id: &str, test: &str) -> CodeTrace {
        CodeTrace {
            id: id.to_string(),
            workstream_id: Some("ws-1".to_string()),
            test_name: test.to_string(),
            trace_path: format!("/traces/{id}.json"),
            commit_sha: "abc1234".to_string(),
            step_count: 12,
            truncated: false,
            recorded_at: "2026-08-10T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn upsert_and_list_code_traces_roundtrips() {
        let conn = trace_db();
        upsert_code_trace_in(&conn, &sample_trace("t1", "a::b")).unwrap();

        let all = list_code_traces_in(&conn, None).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].test_name, "a::b");
        assert_eq!(all[0].step_count, 12);
        assert!(!all[0].truncated);
    }

    #[test]
    fn upsert_code_trace_replaces_an_earlier_recording() {
        // Re-recording the same trace id must not accumulate duplicates —
        // the newest recording of a given trace is the only interesting one.
        let conn = trace_db();
        upsert_code_trace_in(&conn, &sample_trace("t1", "a::b")).unwrap();
        let mut updated = sample_trace("t1", "a::b");
        updated.step_count = 99;
        updated.truncated = true;
        upsert_code_trace_in(&conn, &updated).unwrap();

        let all = list_code_traces_in(&conn, None).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].step_count, 99);
        assert!(all[0].truncated, "truncated must survive the round trip");
    }

    #[test]
    fn list_code_traces_can_scope_to_a_workstream() {
        let conn = trace_db();
        upsert_code_trace_in(&conn, &sample_trace("t1", "a::b")).unwrap();
        let mut other = sample_trace("t2", "c::d");
        other.workstream_id = Some("ws-2".to_string());
        upsert_code_trace_in(&conn, &other).unwrap();

        let scoped = list_code_traces_in(&conn, Some("ws-2")).unwrap();
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].id, "t2");
    }

    #[test]
    fn list_code_traces_includes_unscoped_traces() {
        // The recorder CLI knows nothing about workstreams, so it writes rows
        // with a NULL workstream. Scoping them away would hide every trace
        // recorded outside the app.
        let conn = trace_db();
        let mut unscoped = sample_trace("cli", "from::cli");
        unscoped.workstream_id = None;
        upsert_code_trace_in(&conn, &unscoped).unwrap();

        let scoped = list_code_traces_in(&conn, Some("ws-1")).unwrap();
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].id, "cli");
    }

    #[test]
    fn list_code_traces_returns_newest_first() {
        // The picker shows the most recent recording at the top; ordering by
        // insertion would surface stale traces first.
        let conn = trace_db();
        let mut older = sample_trace("old", "a::b");
        older.recorded_at = "2026-01-01T00:00:00Z".to_string();
        let mut newer = sample_trace("new", "c::d");
        newer.recorded_at = "2026-08-01T00:00:00Z".to_string();
        upsert_code_trace_in(&conn, &older).unwrap();
        upsert_code_trace_in(&conn, &newer).unwrap();

        let all = list_code_traces_in(&conn, None).unwrap();
        assert_eq!(all[0].id, "new");
    }

    #[test]
    fn get_code_trace_returns_none_for_unknown_id() {
        let conn = trace_db();
        assert!(get_code_trace_in(&conn, "nope").unwrap().is_none());
    }

    #[test]
    fn delete_code_trace_removes_only_the_named_row() {
        let conn = trace_db();
        upsert_code_trace_in(&conn, &sample_trace("t1", "a::b")).unwrap();
        upsert_code_trace_in(&conn, &sample_trace("t2", "c::d")).unwrap();

        delete_code_trace_in(&conn, "t1").unwrap();

        let all = list_code_traces_in(&conn, None).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, "t2");
    }

    #[test]
    fn delete_code_trace_is_a_noop_for_an_unknown_id() {
        // The UI may delete a row that a concurrent re-record already
        // replaced; that should not surface as an error.
        let conn = trace_db();
        assert!(delete_code_trace_in(&conn, "ghost").is_ok());
    }

    // ── Trace staleness ────────────────────────────────────────────────

    #[test]
    fn trace_is_fresh_when_head_matches_and_tree_is_clean() {
        assert_eq!(
            classify_trace_staleness("abc1234", "abc1234def", false),
            TraceStaleness::Fresh
        );
    }

    #[test]
    fn trace_staleness_compares_by_prefix() {
        // A trace may store a short sha while `git rev-parse HEAD` returns the
        // full one; comparing them literally would call every trace stale.
        assert_eq!(
            classify_trace_staleness("abc1234", "abc1234000000000000", false),
            TraceStaleness::Fresh
        );
        assert_eq!(
            classify_trace_staleness("abc1234000000000000", "abc1234", false),
            TraceStaleness::Fresh
        );
    }

    #[test]
    fn trace_is_stale_when_head_moved() {
        assert_eq!(
            classify_trace_staleness("abc1234", "999ffff", false),
            TraceStaleness::HeadMoved
        );
    }

    #[test]
    fn a_dirty_tree_is_reported_even_when_head_matches() {
        // Uncommitted edits shift line numbers just as effectively as a new
        // commit, so the banner has to appear for them too.
        assert_eq!(
            classify_trace_staleness("abc1234", "abc1234", true),
            TraceStaleness::TreeDirty
        );
    }

    #[test]
    fn a_moved_head_outranks_a_dirty_tree() {
        // Both are true; reporting the bigger divergence is the honest choice.
        assert_eq!(
            classify_trace_staleness("abc1234", "999ffff", true),
            TraceStaleness::HeadMoved
        );
    }

    #[test]
    fn an_unknown_commit_is_never_judged_stale() {
        // The recorder writes "unknown" when git is unavailable. Claiming
        // staleness on no evidence would train the user to ignore the banner.
        assert_eq!(
            classify_trace_staleness("unknown", "abc1234", false),
            TraceStaleness::Unknown
        );
        assert_eq!(
            classify_trace_staleness("", "abc1234", false),
            TraceStaleness::Unknown
        );
        assert_eq!(
            classify_trace_staleness("abc1234", "", false),
            TraceStaleness::Unknown
        );
    }

    // ── Test listing ───────────────────────────────────────────────────

    #[test]
    fn parses_test_names_from_libtest_list_output() {
        let out = "pty::tests::resolves_shell: test\n                   shell_env::tests::merge_paths: test\n\n                   2 tests, 0 benchmarks\n";
        assert_eq!(
            parse_test_list(out),
            vec![
                "pty::tests::resolves_shell".to_string(),
                "shell_env::tests::merge_paths".to_string()
            ]
        );
    }

    #[test]
    fn test_list_ignores_benchmarks_and_summary_lines() {
        // Only `: test` entries can be traced; a benchmark would launch but
        // never hit the breakpoint.
        let out = "a::b: test\nc::d: benchmark\n1 test, 1 benchmark\n";
        assert_eq!(parse_test_list(out), vec!["a::b".to_string()]);
    }

    #[test]
    fn test_list_of_empty_output_is_empty() {
        assert!(parse_test_list("").is_empty());
        assert!(parse_test_list("0 tests, 0 benchmarks").is_empty());
    }

    #[test]
    fn rust_test_build_args_scope_to_a_package_when_requested() {
        assert_eq!(
            rust_test_build_args(Some("core-lib")),
            vec![
                "test",
                "--no-run",
                "--message-format=json",
                "-p",
                "core-lib"
            ]
        );
        assert_eq!(
            rust_test_build_args(None),
            vec!["test", "--no-run", "--message-format=json"]
        );
    }

    #[test]
    fn rust_test_list_args_apply_the_discovery_filter() {
        assert_eq!(
            rust_test_list_args(Some("shell path")),
            vec!["--list", "shell path"]
        );
        assert_eq!(rust_test_list_args(None), vec!["--list"]);
    }

    #[test]
    fn collects_every_distinct_test_executable_from_cargo_output() {
        let out = [
            r#"{"profile":{"test":true},"target":{"name":"crate_a"},"executable":"/t/a"}"#,
            r#"{"profile":{"test":true},"target":{"name":"crate_b"},"executable":"/t/b"}"#,
            r#"{"profile":{"test":true},"target":{"name":"crate_a"},"executable":"/t/a"}"#,
            r#"{"profile":{"test":false},"target":{"name":"dep"},"executable":"/t/dep"}"#,
        ]
        .join("\n");
        assert_eq!(
            select_test_executables(&out),
            vec!["/t/a".to_string(), "/t/b".to_string()]
        );
    }
}
