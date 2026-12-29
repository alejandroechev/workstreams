//! Asking the agent of a Pipeline or Pairing workstream (ADR 063).
//!
//! A brief or a Finish is typed into a Conversation's terminal. The other
//! modes have none, so the app runs one headless turn on the workstream's own
//! session, as a pipeline step does, without changing its mode. While it runs
//! the session is *held*: no pipeline step, pairing message or mode switch may
//! use it, as two processes on one session would damage it.

use crate::handoff::{self, Ask};
use crate::periodic_runner::{self, Clock, LaunchSpec, Launcher, Progress};
use crate::pipelines;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(15 * 60);
pub const HELD: &str =
    "Its agent is answering a request (a brief, or what to keep). Try again when it has answered.";

struct Held {
    ask: String,
    workstream: String,
    session: String,
    pid: Option<u32>,
    stopped: bool,
}

static TURNS: Mutex<Vec<Held>> = Mutex::new(Vec::new());

fn turns() -> std::sync::MutexGuard<'static, Vec<Held>> {
    TURNS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether a turn started here is using the session.
pub fn holds(session: &str) -> bool {
    turns().iter().any(|t| t.session == session)
}

/// Whether anything uses the session: a process that opened it, or a turn
/// started here that may not have opened it yet.
pub fn session_busy(session: &str) -> bool {
    holds(session)
        || crate::session_poller::session_state_dir(session)
            .map(|dir| crate::session_poller::check_process_alive(&dir))
            .unwrap_or(false)
}

fn stop(which: impl Fn(&Held) -> bool) {
    for turn in turns().iter_mut().filter(|t| which(t)) {
        turn.stopped = true;
        if let Some(pid) = turn.pid {
            periodic_runner::kill_tree(pid);
        }
    }
}

/// Archived or deleted: nothing goes on working in its folder.
pub fn stop_workstream(workstream: &str) {
    stop(|t| t.workstream == workstream);
}

pub fn stop_all() {
    stop(|_| true);
}

/// A turn about to run. The session is let go when this is dropped.
#[derive(Debug)]
pub struct AgentTurn {
    pub ask: String,
    pub workstream: String,
    pub session: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
}

impl Drop for AgentTurn {
    fn drop(&mut self) {
        turns().retain(|t| t.ask != self.ask);
    }
}

struct Target {
    workstream: String,
    session: Option<String>,
}

fn target(db: &Connection, tile_id: &str) -> Result<Target, String> {
    db.query_row(
        "SELECT workstream_id, config_json FROM tiles WHERE id = ?1",
        [tile_id],
        |r| Ok((r.get(0)?, r.get::<_, String>(1)?)),
    )
    .optional()
    .map_err(|e| e.to_string())?
    .map(|(workstream, config)| Target {
        workstream,
        session: pipelines::session_in(&config),
    })
    .ok_or_else(|| "The session it was meant for is no longer open here.".into())
}

fn in_use(db: &Connection, target: &Target, taken: &dyn Fn(&str) -> bool) -> Result<bool, String> {
    let step = pipelines::current(db, &target.workstream)?.is_some_and(|run| {
        run.engine.running.is_some()
            || (!run.engine.paused
                && run.engine.gate.is_none()
                && pipelines::runtime().is_some_and(|r| r.is_driving(&run.id)))
    });
    Ok(step
        || target
            .session
            .as_deref()
            .is_some_and(|s| holds(s) || taken(s)))
}

/// `busy` while a step, another request or `taken` uses the tile's session,
/// otherwise `stopped`: it can be asked by starting a turn.
pub fn state(
    db: &Connection,
    tile_id: &str,
    taken: &dyn Fn(&str) -> bool,
) -> Result<&'static str, String> {
    let busy = in_use(db, &target(db, tile_id)?, taken)?;
    Ok(if busy { "busy" } else { "stopped" })
}

const ONE_OFF: &str =
    " This is a one-off turn: once that command has run, stop. Don't go on with earlier work.";

/// The configured command, allowed to run `workstreams` and nothing else that
/// asks. Nobody watches this turn, and its session may hold text from others:
/// a PR under review (ADR 069) could ask for anything.
fn restricted(command: Option<&str>) -> String {
    const ALLOW_ALL: [&str; 5] = [
        "--yolo",
        "--allow-all",
        "--allow-all-tools",
        "--allow-all-paths",
        "--allow-all-urls",
    ];
    let command = command.unwrap_or(periodic_runner::DEFAULT_COMMAND);
    let kept = command
        .split_whitespace()
        .filter(|part| !ALLOW_ALL.contains(&part.split('=').next().unwrap_or(part)));
    kept.chain(["--allow-tool=shell(workstreams:*)"])
        .collect::<Vec<_>>()
        .join(" ")
}

/// Takes the session for a waiting request. `None` when it is in use: the
/// request goes on waiting. Called with the database locked, as is the check
/// before a pipeline step, so only one of them gets the session.
pub fn claim(
    db: &Connection,
    ask_id: &str,
    sessions_root: &Path,
    taken: &dyn Fn(&str) -> bool,
) -> Result<Option<AgentTurn>, String> {
    let ask: Ask = handoff::get_ask(db, ask_id)?;
    let target = target(db, ask.tile_id.as_deref().unwrap_or_default())?;
    if in_use(db, &target, taken)? {
        return Ok(None);
    }
    let session = target
        .session
        .filter(|s| pipelines::session_exists(sessions_root, s))
        .ok_or("Its agent hasn't run yet, so there is nobody to ask.")?;
    let cwd: String = db
        .query_row(
            "SELECT directory FROM workstreams WHERE id = ?1",
            params![target.workstream],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let prompt = ask.data["prompt"].as_str().unwrap_or_default();
    let (program, args) = periodic_runner::headless_argv(
        Some(&restricted(
            pipelines::copilot_command(db, &target.workstream)?.as_deref(),
        )),
        &format!("{prompt}{ONE_OFF}"),
        &session,
        false,
    )?;
    handoff::mark_sending(db, ask_id)?;
    handoff::mark_asked(db, ask_id)?;
    turns().push(Held {
        ask: ask.id.clone(),
        workstream: target.workstream.clone(),
        session: session.clone(),
        pid: None,
        stopped: false,
    });
    Ok(Some(AgentTurn {
        ask: ask.id,
        workstream: target.workstream,
        session,
        program,
        args,
        cwd,
    }))
}

/// Runs the turn to its end. The agent answers with a command while it runs;
/// a request it left unanswered fails with the reason, so it can be retried.
pub fn run(
    db: &Mutex<Connection>,
    launcher: &dyn Launcher,
    clock: &dyn Clock,
    turn: AgentTurn,
    env: Vec<(String, String)>,
) {
    let spec = LaunchSpec {
        program: turn.program.clone(),
        args: turn.args.clone(),
        cwd: turn.cwd.clone(),
        env,
    };
    let result = periodic_runner::execute(
        launcher,
        clock,
        &spec,
        TIMEOUT.as_millis() as u64,
        None,
        &mut |progress| {
            if let Progress::Spawned(pid) = progress {
                if let Some(held) = turns().iter_mut().find(|t| t.ask == turn.ask) {
                    held.pid = Some(pid);
                    if held.stopped {
                        periodic_runner::kill_tree(pid);
                    }
                }
            }
        },
    );
    let why = match result.status.as_str() {
        "timed_out" => format!(
            "Its agent didn't answer within {} minutes.",
            TIMEOUT.as_secs() / 60
        ),
        "failed" => format!(
            "Its agent couldn't be asked. {}",
            pipelines::clip(result.error.as_deref().unwrap_or_default(), 300)
        ),
        _ => "Its agent ended its turn without answering.".into(),
    };
    if let Ok(db) = db.lock() {
        if handoff::get_ask(&db, &turn.ask).is_ok_and(|a| a.status == "asked") {
            let _ = handoff::fail_ask(&db, &turn.ask, &why);
        }
    }
}

#[cfg(test)]
#[path = "agent_turn_tests.rs"]
mod tests;
