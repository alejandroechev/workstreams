//! The app's own commands for topics and for starting workstreams (ADR 063).

use crate::handoff::{self, Ask, Preview, Proposal, StartOptions, Started};
use crate::topics::{self, LogEntry, Tag, Topic, TopicLink};
use crate::{agent_turn, session_fork, session_poller, AppProvisioner, AppState};
use rusqlite::Connection;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

type Db = Arc<Mutex<Connection>>;

fn with<T>(
    state: &State<'_, AppState>,
    work: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    work(&*state.db.lock().map_err(|e| e.to_string())?)
}

macro_rules! commands {
    ($($name:ident($($arg:ident: $kind:ty),*) -> $out:ty = $call:expr;)*) => {
        $(#[tauri::command]
        pub fn $name(state: State<'_, AppState>, $($arg: $kind),*) -> Result<$out, String> {
            #[allow(clippy::redundant_closure_call)]
            with(&state, |db| ($call)(db, $(&$arg),*))
        })*
    };
}

commands! {
    list_topics() -> Vec<Topic> = topics::list_topics;
    list_tags() -> Vec<Tag> = topics::list_tags;
    create_topic(name: String) -> Topic = |db, name: &String| topics::create_topic(db, name, None);
    rename_topic(id: String, name: String) -> () = |db, id: &String, name: &String| topics::rename_topic(db, id, name);
    set_topic_archived(id: String, archived: bool) -> () = |db, id: &String, archived: &bool| topics::set_topic_archived(db, id, *archived);
    move_workstream_to_topic(workstream_id: String, topic_id: String) -> () = |db, ws: &String, topic: &String| topics::move_workstream(db, ws, topic);
    create_tag(name: String) -> Tag = |db, name: &String| topics::upsert_tag(db, name);
    rename_tag(id: String, name: String) -> () = |db, id: &String, name: &String| topics::rename_tag(db, id, name);
    delete_tag(id: String) -> () = |db: &Connection, id: &String| db.execute("DELETE FROM tags WHERE id = ?1", [id]).map(|_| ()).map_err(|e| e.to_string());
    set_topic_tags(topic_id: String, tag_ids: Vec<String>) -> () = |db, topic: &String, tags: &Vec<String>| topics::set_tags(db, topic, tags);
    set_topic_repos(topic_id: String, project_ids: Vec<String>) -> () = |db, topic: &String, ids: &Vec<String>| topics::set_repos(db, topic, ids);
    set_topic_auto_remember(topic_id: String, on: bool) -> () = |db, topic: &String, on: &bool| topics::set_auto_remember(db, topic, *on);
    set_topic_default_repo(topic_id: String, project_id: Option<String>) -> () = |db, topic: &String, id: &Option<String>| topics::set_default_repo(db, topic, id.as_deref());
    add_topic_link(topic_id: String, title: String, url: String) -> TopicLink = |db, topic: &String, title: &String, url: &String| topics::add_link(db, topic, title, url);
    remove_topic_link(id: String) -> () = |db: &Connection, id: &String| db.execute("DELETE FROM topic_links WHERE id = ?1", [id]).map(|_| ()).map_err(|e| e.to_string());
    list_topic_log(topic_id: String) -> Vec<LogEntry> = |db, topic: &String| topics::list_log(db, topic);
    add_topic_log(topic_id: String, text: String, replaces: Option<i64>) -> LogEntry = |db, topic: &String, text: &String, replaces: &Option<i64>| topics::add_log(db, topic, text, *replaces, None);
    give_topic_context(workstream_id: String, tile_id: String) -> () = |db, ws: &String, tile: &String| handoff::give_topic_context(db, ws, tile);
    list_agent_asks() -> Vec<Ask> = handoff::list_asks;
    workstreams_waiting_to_start() -> Vec<String> = handoff::waiting_to_start;
    ask_for_brief(options: StartOptions) -> Ask = handoff::ask_for_brief;
    ask_to_finish(workstream_id: String, tile_id: String) -> Ask = |db, ws: &String, tile: &String| handoff::ask_to_finish(db, ws, tile);
    mark_agent_sending(id: String) -> () = |db, id: &String| handoff::mark_sending(db, id);
    mark_agent_asked(id: String) -> () = |db, id: &String| handoff::mark_asked(db, id);
    fail_agent_ask(id: String, error: String) -> () = |db, id: &String, error: &String| handoff::fail_ask(db, id, error);
    dismiss_agent_ask(id: String) -> () = |db, id: &String| handoff::remove_ask(db, id);
    finish_workstream(workstream_id: String, kept: Proposal) -> () = |db, ws: &String, kept: &Proposal| handoff::finish(db, ws, kept);
    queue_agent_ask(id: String, tile_id: String) -> bool = |db, id: &String, tile: &String| handoff::queue_ask(db, id, tile);
}

/// Erases an entry's text, then removes its traces from the database's files.
/// Rewriting those takes a moment, so it runs apart from the app's own
/// connection.
#[tauri::command(async)]
pub fn erase_topic_log(
    state: State<'_, AppState>,
    topic_id: String,
    number: i64,
) -> Result<(), String> {
    let path = with(&state, |db| {
        topics::erase_log(db, &topic_id, number)?;
        Ok(db.path().map(str::to_string))
    })?;
    scrub_until_done(path);
    Ok(())
}

/// Finishes it in the background when the database is in use; what the app's
/// closing interrupts is taken up at the next start.
pub(crate) fn scrub_until_done(path: Option<String>) {
    let Some(path) = path.filter(|p| !p.is_empty()) else {
        return;
    };
    std::thread::spawn(move || {
        for _ in 0..10 {
            if topics::scrub(&path).unwrap_or(false) {
                return;
            }
            std::thread::sleep(Duration::from_secs(30));
        }
    });
}

/// Whether deleting a worktree would lose nothing: no uncommitted or untracked
/// file, and its commit is on some branch. Anything unclear counts as no.
#[tauri::command(async)]
pub fn worktree_has_nothing_to_lose(directory: String) -> bool {
    let git = |args: &[&str]| {
        crate::git_cmd()
            .args(args)
            .current_dir(&directory)
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    git(&["status", "--porcelain"]).is_some_and(|files| files.is_empty())
        && git(&[
            "for-each-ref",
            "--contains",
            "HEAD",
            "--count=1",
            "refs/heads",
            "refs/remotes",
        ])
        .is_some_and(|branch| !branch.is_empty())
}

/// A repository's existing worktrees, for the Start dialog's "Works in".
#[tauri::command(async)]
pub fn list_repo_worktrees(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Vec<handoff::ExistingWorktree>, String> {
    with(&state, |db| {
        handoff::repo_worktrees(db, &AppProvisioner { app: app.clone() }, &project_id)
    })
}

/// Where a workstream would work, for the dialog.
#[tauri::command(async)]
pub fn preview_start(
    app: AppHandle,
    state: State<'_, AppState>,
    options: StartOptions,
) -> Result<Preview, String> {
    let mut options = options;
    if options.goal.trim().is_empty() {
        // Shown before the goal is typed; it doesn't change the place.
        options.goal = "x".into();
    }
    let plan = with(&state, |db| handoff::plan(db, &options))?;
    Ok(plan.preview(&AppProvisioner { app: app.clone() }))
}

fn start(app: &AppHandle, db: &Db, options: &StartOptions) -> Result<Started, String> {
    let with_db =
        |work: &mut dyn FnMut(&Connection) -> Result<(), crate::agent_protocol::AgentError>| {
            let db = db.lock().map_err(|_| {
                crate::agent_protocol::AgentError::new(
                    "APP_BUSY",
                    "The database is unavailable",
                    "",
                )
            })?;
            work(&db)
        };
    crate::agent_registry::start_workstream(
        &with_db,
        options,
        &AppProvisioner { app: app.clone() },
        None,
    )
    .map(|(started, _)| started)
}

/// Starts a workstream now: a one-off, or a full fork.
#[tauri::command(async)]
pub fn start_workstream(
    app: AppHandle,
    state: State<'_, AppState>,
    options: StartOptions,
) -> Result<Started, String> {
    start(&app, &state.db.clone(), &options)
}

/// Start without a brief: the agent's late brief then finds nothing to start.
#[tauri::command(async)]
pub fn start_without_brief(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<Started, String> {
    let db = state.db.clone();
    let options = with(&state, |db| handoff::claim_brief(db, &id))?;
    let started = start(&app, &db, &options);
    let db = db.lock().map_err(|e| e.to_string())?;
    match &started {
        Ok(_) => handoff::remove_ask(&db, &id)?,
        Err(error) => handoff::fail_ask(&db, &id, error)?,
    }
    started
}

/// Whether a session's agent can be asked something: `stopped` when its tile
/// runs no process, `idle` between turns, otherwise `busy`. The lock tells that
/// the process has opened the session: one still starting would lose what is
/// typed.
#[tauri::command(async)]
pub fn session_agent_state(
    state: State<'_, AppState>,
    tile_id: String,
    session_id: String,
) -> Result<&'static str, String> {
    if !state.pty.is_active(&tile_id) {
        return Ok("stopped");
    }
    let dir = session_poller::session_state_dir(&session_id)?;
    let idle = session_poller::check_process_alive(&dir) && session_fork::is_idle(&dir);
    Ok(if idle { "idle" } else { "busy" })
}

/// Whether a process uses the session in a way asking its agent must wait for.
/// Pair Pilot keeps its session open between turns and hands it over.
fn session_taken(session_id: &str, pairing: bool) -> bool {
    let Ok(dir) = session_poller::session_state_dir(session_id) else {
        return false;
    };
    session_poller::check_process_alive(&dir)
        && (!pairing || session_poller::handoff_state(&dir).open)
}

fn is_pairing(db: &Connection, tile_id: &str) -> bool {
    db.query_row(
        "SELECT tile_type = 'pair_pilot' FROM tiles WHERE id = ?1",
        [tile_id],
        |r| r.get(0),
    )
    .unwrap_or(false)
}

/// As [`session_agent_state`], for a Pipeline or Pairing tile: `stopped` when
/// its agent can be asked with [`run_agent_ask`].
#[tauri::command(async)]
pub fn headless_agent_state(
    state: State<'_, AppState>,
    tile_id: String,
) -> Result<&'static str, String> {
    with(&state, |db| {
        let pairing = is_pairing(db, &tile_id);
        agent_turn::state(db, &tile_id, &|session| session_taken(session, pairing))
    })
}

/// Asks a Pipeline or Pairing agent in one headless turn on its session.
/// Returns once the turn has started; in use after all, the request waits.
#[tauri::command]
pub async fn run_agent_ask(app: AppHandle, id: String) -> Result<(), String> {
    let state = app.state::<AppState>();
    let sessions = session_fork::sessions_root()?;
    let (turn, tile_id, pairing) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let tile_id = handoff::get_ask(&db, &id)?.tile_id.unwrap_or_default();
        let pairing = is_pairing(&db, &tile_id);
        let taken = |session: &str| session_taken(session, pairing);
        let turn = agent_turn::claim(&db, &id, &sessions, &taken)?;
        (turn, tile_id, pairing)
    };
    let Some(turn) = turn else { return Ok(()) };
    if pairing {
        // Held already, so no message can open it again meanwhile.
        if let Some(pair) = app.try_state::<crate::pair_pilot::PairPilotState>() {
            pair.engine.release(&tile_id).await;
        }
        if session_taken(&turn.session, false) {
            return Err(
                "Another process still has its session open. Close it and try again.".into(),
            );
        }
    }
    let caller = format!("ask-{id}");
    #[allow(unused_mut)]
    let mut env = vec![
        ("WORKSTREAMS_ACTIVE_WS".to_string(), turn.workstream.clone()),
        ("WORKSTREAMS_ACTIVE_TILE".to_string(), caller.clone()),
        (
            crate::agent_registry::TOKEN_ENV_VAR.to_string(),
            state.agent_identities.issue(&caller, &turn.workstream),
        ),
    ];
    #[cfg(unix)]
    env.push((
        crate::agent_socket::SOCKET_ENV_VAR.to_string(),
        crate::agent_socket::resolve_socket_path()
            .to_string_lossy()
            .into_owned(),
    ));
    let _ = app.emit("agent-asks", ());
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        agent_turn::run(
            &state.db,
            &crate::periodic_runner::SystemLauncher,
            &crate::periodic_runner::SystemClock,
            turn,
            env,
        );
        state.agent_identities.forget_tile(&caller);
        let _ = app.emit("agent-asks", ());
    });
    Ok(())
}

/// How long a large conversation may take to open.
const OPEN_TIMEOUT: Duration = Duration::from_secs(120);

/// Checks that a full fork's session opens, once its process has started. The
/// format it was copied in isn't a documented one, so a CLI update could break
/// it: then the copy is taken back out and you are told (R3 A5).
pub(crate) fn watch_fork(app: &AppHandle, tile_id: &str, pid: Option<u32>) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let ask = match state.db.lock() {
        Ok(db) => handoff::opening_fork(&db, tile_id).ok().flatten(),
        Err(_) => None,
    };
    let Some(ask) = ask else { return };
    let (app, tile_id) = (app.clone(), tile_id.to_string());
    std::thread::spawn(move || {
        let session = ask.data["made"]["sessionId"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let result = wait_until_open(
            &session,
            ask.data["made"]["copiedBytes"].as_u64().unwrap_or(0),
            pid,
            OPEN_TIMEOUT,
        );
        if let Err(error) = result {
            withdraw_fork(&app, &tile_id, &ask, &error);
        } else {
            if let Ok(db) = app.state::<AppState>().db.lock() {
                let _ = handoff::remove_ask(&db, &ask.id);
            }
            let _ = app.emit("agent-asks", ());
        }
    });
}

fn withdraw_fork(app: &AppHandle, tile_id: &str, ask: &Ask, error: &str) {
    let state = app.state::<AppState>();
    let _ = state.pty.close(tile_id);
    let made = match state.db.lock() {
        Ok(db) => handoff::withdraw_fork(&db, ask, error),
        Err(e) => Err(e.to_string()),
    };
    if let (Ok(made), Ok(root)) = (made, session_fork::sessions_root()) {
        if let Some(kept) = handoff::undo(&made, &AppProvisioner { app: app.clone() }, &root) {
            if let Ok(db) = state.db.lock() {
                let _ = handoff::fail_ask(
                    &db,
                    &ask.id,
                    &format!("{error} Something had changed in {kept}, so that folder was kept."),
                );
            }
        }
    }
    let _ = app.emit(
        "state-changed",
        crate::agent_registry::StateChange::new(
            "workstream",
            ask.data["workstreamId"].as_str().unwrap_or_default(),
            "removed",
        ),
    );
    let _ = app.emit("agent-asks", ());
}

/// A full fork whose process couldn't even start is taken back out as well.
pub(crate) fn fork_did_not_start(app: &AppHandle, tile_id: &str, error: &str) {
    let ask = match app.state::<AppState>().db.lock() {
        Ok(db) => handoff::opening_fork(&db, tile_id).ok().flatten(),
        Err(_) => None,
    };
    if let Some(ask) = ask {
        let (app, tile_id, error) = (app.clone(), tile_id.to_string(), error.to_string());
        std::thread::spawn(move || {
            withdraw_fork(
                &app,
                &tile_id,
                &ask,
                &format!("Copilot couldn't be started: {error}."),
            )
        });
    }
}

/// Keeps a session's first message until its agent has it, so closing the app
/// or a CLI that ends early doesn't lose what you typed.
pub(crate) fn watch_start_prompt(app: &AppHandle, claim: i64, pid: Option<u32>) {
    if let Ok(db) = app.state::<AppState>().db.lock() {
        let _ = handoff::start_prompt_given(&db, claim, pid);
    }
    let app = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        // Asked before looking for the message, which may be its last act.
        let ended = pid.is_none_or(|pid| !session_poller::is_pid_alive(pid));
        let Ok(root) = session_fork::sessions_root() else {
            return;
        };
        let state = app.state::<AppState>();
        let Ok(db) = state.db.lock() else { return };
        let settled = match handoff::start_prompt_arrived(&db, claim, &root) {
            Ok(Some(true)) => handoff::start_prompt_read(&db, claim),
            Ok(Some(false)) if ended => handoff::release_start_prompt(&db, claim),
            Ok(Some(false)) => continue,
            Ok(None) | Err(_) => return,
        };
        if settled.is_ok() {
            return;
        }
    });
}

fn wait_until_open(
    session: &str,
    copied: u64,
    pid: Option<u32>,
    timeout: Duration,
) -> Result<(), String> {
    let dir = session_poller::session_state_dir(session)?;
    let started = Instant::now();
    loop {
        if session_fork::has_opened(&dir, copied) {
            return Ok(());
        }
        if pid.is_some_and(|pid| !session_poller::is_pid_alive(pid)) {
            return Err("Copilot couldn't open the copied conversation.".into());
        }
        if started.elapsed() > timeout {
            return Err("Copilot didn't open the copied conversation in time.".into());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_nothing_opens_is_given_up_on() {
        let session = uuid::Uuid::new_v4().to_string();
        let ended = wait_until_open(&session, 0, Some(u32::MAX - 1), OPEN_TIMEOUT);
        assert!(ended.unwrap_err().contains("couldn't open"));
        let running = Some(std::process::id());
        let late = wait_until_open(&session, 0, running, Duration::ZERO);
        assert!(late.unwrap_err().contains("in time"));
        assert!(wait_until_open("../elsewhere", 0, running, Duration::ZERO).is_err());
    }
}
