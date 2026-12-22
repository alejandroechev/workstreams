use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, Seek, SeekFrom};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SessionStats {
    pub session_id: String,
    pub session_name: Option<String>,
    pub cwd: Option<String>,
    pub turn_count: i32,
    pub summary: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub last_turn_at: Option<String>,
    pub activity_status: String, // "thinking" | "tool_use" | "responding" | "idle" | "offline" | "background_task"
    pub current_tool: Option<String>,
    pub process_alive: bool,
}

/// Watched session entry: tile_id, session_name (for DB lookup), optional session_id (for events.jsonl)
struct WatchEntry {
    tile_id: String,
    session_name: String,
    session_id: Option<String>,
    workstream_id: Option<String>,
}

/// Pending correlation: a tile we spawned agency.exe for but haven't yet
/// identified the session_id of. We match by scanning session-state dirs
/// for an `inuse.<pid>.lock` file matching this PID.
#[derive(Debug, Clone)]
struct PendingCorrelation {
    pid: u32,
    cwd: String,
    spawned_at: Instant,
    /// Wall-clock spawn timestamp, used by `find_session_by_cwd` to filter
    /// out pre-existing session dirs in the same cwd. Independent of
    /// `spawned_at` (which is monotonic for timeout sweeps).
    spawned_at_wall: std::time::SystemTime,
}

const PENDING_CORRELATION_TIMEOUT: Duration = Duration::from_secs(60);

pub struct SessionPoller {
    watched: Mutex<Vec<WatchEntry>>,
    pending: Mutex<HashMap<String, PendingCorrelation>>,
}

impl SessionPoller {
    pub fn new() -> Self {
        Self {
            watched: Mutex::new(Vec::new()),
            pending: Mutex::new(HashMap::new()),
        }
    }

    pub fn watch(&self, tile_id: &str, session_name: &str) {
        let mut watched = self.watched.lock().unwrap();
        watched.retain(|e| e.tile_id != tile_id);
        watched.push(WatchEntry {
            tile_id: tile_id.to_string(),
            session_name: session_name.to_string(),
            session_id: None,
            workstream_id: None,
        });
    }

    /// Register with session_id for direct events.jsonl reading
    pub fn watch_with_id(
        &self,
        tile_id: &str,
        session_name: &str,
        session_id: &str,
        workstream_id: Option<&str>,
    ) {
        let mut watched = self.watched.lock().unwrap();
        watched.retain(|e| e.tile_id != tile_id);
        watched.push(WatchEntry {
            tile_id: tile_id.to_string(),
            session_name: session_name.to_string(),
            session_id: Some(session_id.to_string()),
            workstream_id: workstream_id.map(|s| s.to_string()),
        });
        // If we promoted from pending to known, drop the pending entry.
        self.pending.lock().unwrap().remove(tile_id);
    }

    pub fn unwatch(&self, tile_id: &str) {
        let mut watched = self.watched.lock().unwrap();
        watched.retain(|e| e.tile_id != tile_id);
        self.pending.lock().unwrap().remove(tile_id);
    }

    /// Register that we just spawned a process for this tile and are waiting
    /// to learn which `~/.copilot/session-state/<id>` directory it owns.
    /// The PID is matched against `inuse.<pid>.lock` files emitted by agency.
    pub fn register_pending(&self, tile_id: &str, pid: u32, cwd: &str) {
        let mut pending = self.pending.lock().unwrap();
        pending.insert(
            tile_id.to_string(),
            PendingCorrelation {
                pid,
                cwd: cwd.to_string(),
                spawned_at: Instant::now(),
                spawned_at_wall: std::time::SystemTime::now(),
            },
        );
    }

    pub fn forget_pending(&self, tile_id: &str) {
        self.pending.lock().unwrap().remove(tile_id);
    }

    fn get_pending(&self, tile_id: &str) -> Option<PendingCorrelation> {
        self.pending.lock().unwrap().get(tile_id).cloned()
    }

    /// Sweep timed-out pending entries.
    fn prune_pending(&self) -> Vec<String> {
        let mut pending = self.pending.lock().unwrap();
        let now = Instant::now();
        let timed_out: Vec<String> = pending
            .iter()
            .filter_map(|(k, v)| {
                if now.duration_since(v.spawned_at) > PENDING_CORRELATION_TIMEOUT {
                    Some(k.clone())
                } else {
                    None
                }
            })
            .collect();
        for k in &timed_out {
            pending.remove(k);
        }
        timed_out
    }

    fn get_watched(&self) -> Vec<(String, String, Option<String>, Option<String>)> {
        self.watched
            .lock()
            .unwrap()
            .iter()
            .map(|e| {
                (
                    e.tile_id.clone(),
                    e.session_name.clone(),
                    e.session_id.clone(),
                    e.workstream_id.clone(),
                )
            })
            .collect()
    }
}

/// Start the background poller thread
pub fn start_poller(app: AppHandle, poller: Arc<SessionPoller>) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_secs(5));

            let watched = poller.get_watched();
            if watched.is_empty() {
                continue;
            }

            let home = match dirs::home_dir() {
                Some(h) => h,
                None => continue,
            };

            // Open session-store.db for turn counts/summary (still useful metadata)
            let db_path = home.join(".copilot").join("session-store.db");
            let conn = if db_path.exists() {
                Connection::open_with_flags(
                    &db_path,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                        | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )
                .ok()
            } else {
                None
            };

            // Track workstream aggregate status: ws_id -> best_status
            let mut ws_statuses: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();

            // Sweep timed-out pending correlations and emit a no-session
            // event for any of them that are still being watched.
            let timed_out = poller.prune_pending();

            // Snapshot of session ids already claimed by some tile this
            // cycle. Used by `find_session_by_cwd` to avoid two tiles in
            // the same cwd grabbing the same new session.
            let already_linked: std::collections::HashSet<String> = watched
                .iter()
                .filter_map(|(_, _, sid, _)| sid.clone())
                .collect();

            for (tile_id, session_name, session_id_opt, ws_id_opt) in &watched {
                // Try events.jsonl approach first if we have a session_id
                let stats = if let Some(sid) = session_id_opt {
                    let session_dir = home.join(".copilot").join("session-state").join(sid);
                    if session_dir.exists() {
                        let events_status = read_events_status(&session_dir);
                        let process_alive = check_process_alive(&session_dir);
                        let db_meta = conn.as_ref().and_then(|c| query_session_meta(c, sid));

                        let activity = if !process_alive {
                            "offline".to_string()
                        } else {
                            events_status.status
                        };

                        Some(SessionStats {
                            session_id: sid.clone(),
                            session_name: Some(session_name.clone()),
                            cwd: db_meta.as_ref().and_then(|m| m.cwd.clone()),
                            turn_count: db_meta.as_ref().map(|m| m.turn_count).unwrap_or(0),
                            summary: db_meta.as_ref().and_then(|m| m.summary.clone()),
                            created_at: db_meta.as_ref().and_then(|m| m.created_at.clone()),
                            updated_at: db_meta.as_ref().and_then(|m| m.updated_at.clone()),
                            last_turn_at: events_status.last_event_at,
                            activity_status: activity,
                            current_tool: events_status.current_tool,
                            process_alive,
                        })
                    } else {
                        // Session dir vanished — report no-session.
                        Some(no_session_stats())
                    }
                } else if let Some(pending) = poller.get_pending(tile_id) {
                    // We have a pending correlation: try to find the session
                    // dir owned by our PID. On match, promote the tile to a
                    // known session_id; otherwise fall back to cwd+timestamp
                    // matching (handles the common Windows case where
                    // child.process_id() returns the agency.exe wrapper PID
                    // but the inuse.<pid>.lock is written by an inner
                    // copilot.exe child — making the PID match never fire).
                    let found_sid = find_session_by_pid(&home, pending.pid).or_else(|| {
                        find_session_by_cwd(
                            &home,
                            &pending.cwd,
                            pending.spawned_at_wall,
                            &already_linked,
                        )
                    });
                    match found_sid {
                        Some(found_sid) => {
                            poller.forget_pending(tile_id);
                            // Promote: update the watch entry so subsequent
                            // polls take the fast path.
                            poller.watch_with_id(
                                tile_id,
                                session_name,
                                &found_sid,
                                ws_id_opt.as_deref(),
                            );
                            let session_dir =
                                home.join(".copilot").join("session-state").join(&found_sid);
                            let events_status = read_events_status(&session_dir);
                            let db_meta = conn
                                .as_ref()
                                .and_then(|c| query_session_meta(c, &found_sid));
                            // Save the link here, not in the tile's UI: that only runs
                            // for the workstream on screen, so a session started in a
                            // background workstream (from the phone) was never linked.
                            crate::link_tile_session(
                                &app,
                                tile_id,
                                &found_sid,
                                db_meta.as_ref().and_then(|m| m.summary.as_deref()),
                            );
                            Some(SessionStats {
                                session_id: found_sid.clone(),
                                session_name: Some(session_name.clone()),
                                cwd: db_meta
                                    .as_ref()
                                    .and_then(|m| m.cwd.clone())
                                    .or_else(|| Some(pending.cwd.clone())),
                                turn_count: db_meta.as_ref().map(|m| m.turn_count).unwrap_or(0),
                                summary: db_meta.as_ref().and_then(|m| m.summary.clone()),
                                created_at: db_meta.as_ref().and_then(|m| m.created_at.clone()),
                                updated_at: db_meta.as_ref().and_then(|m| m.updated_at.clone()),
                                last_turn_at: events_status.last_event_at,
                                activity_status: events_status.status,
                                current_tool: events_status.current_tool,
                                process_alive: true,
                            })
                        }
                        None => Some(no_session_stats_pending(&pending.cwd)),
                    }
                } else {
                    // No session_id and no pending correlation. Report no-session
                    // so the UI can prompt the user to link manually.
                    Some(no_session_stats())
                };

                if let Some(s) = &stats {
                    let _ = app.emit(&format!("copilot-stats-{tile_id}"), s);

                    // Aggregate for workstream
                    if let Some(ws_id) = ws_id_opt {
                        let current_best = ws_statuses.get(ws_id).cloned().unwrap_or_default();
                        let new_status = &s.activity_status;
                        if status_priority(new_status) > status_priority(&current_best) {
                            ws_statuses.insert(ws_id.clone(), new_status.clone());
                        }
                    }
                }
            }

            // Log any timed-out pending entries so future debugging is easier.
            for t in &timed_out {
                eprintln!("[poller] pending correlation timed out for tile_id={t}");
            }

            // Emit workstream-level status
            for (ws_id, status) in &ws_statuses {
                let _ = app.emit(&format!("workstream-activity-{ws_id}"), status);
            }
        }
    });
}

/// Priority: higher = more "active"
fn status_priority(s: &str) -> u8 {
    match s {
        "thinking" => 5,
        "tool_use" => 5,
        "responding" => 4,
        "background_task" => 3,
        "idle" => 2,
        "offline" => 1,
        _ => 0,
    }
}

// ── Events.jsonl parsing ───────────────────────────────────────────────

/// How many turns a session's events file has started and ended, over the
/// whole file. A periodic run (ADR 044) reads it before launching, so the
/// first turn after that is its own, whenever the poller gets to see it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct TurnCursor {
    pub starts: u64,
    pub ends: u64,
    /// The latest turn started and nothing has closed it: no end, abort,
    /// shutdown, or the process restarting since (sub-agents keep it open).
    pub open: bool,
}

pub fn turn_cursor(session_dir: &std::path::Path) -> TurnCursor {
    use std::io::BufRead;
    let mut cursor = TurnCursor {
        starts: 0,
        ends: 0,
        open: false,
    };
    let Ok(file) = std::fs::File::open(session_dir.join("events.jsonl")) else {
        return cursor;
    };
    for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
        // The event's own type, never a word inside its payload.
        let Ok(event) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        match event.get("type").and_then(|v| v.as_str()).unwrap_or("") {
            "assistant.turn_start" => {
                cursor.starts += 1;
                cursor.open = true;
            }
            "assistant.turn_end" => {
                cursor.ends += 1;
                cursor.open = false;
            }
            "session.shutdown"
            | "session.start"
            | "session.resume"
            | "session.error"
            | "session.task_complete"
            | "abort" => cursor.open = false,
            _ => {}
        }
    }
    cursor
}

/// Whether the latest turn marker in `lines` (oldest first) opened a turn that
/// nothing has closed yet. With no marker in the window (a turn longer than
/// the tail), tool or assistant activity means one is open.
fn turn_is_open(lines: &[String]) -> bool {
    let mut activity = false;
    for line in lines.iter().rev() {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        match event.get("type").and_then(|v| v.as_str()).unwrap_or("") {
            "assistant.turn_start" => return true,
            "assistant.turn_end"
            | "session.task_complete"
            | "session.shutdown"
            | "session.error" => return false,
            t if t.starts_with("tool.") || t.starts_with("assistant.") => activity = true,
            _ => {}
        }
    }
    activity
}

struct EventsStatus {
    status: String,
    current_tool: Option<String>,
    last_event_at: Option<String>,
}

fn read_events_status(session_dir: &std::path::Path) -> EventsStatus {
    let events_path = session_dir.join("events.jsonl");
    if !events_path.exists() {
        return EventsStatus {
            status: "idle".into(),
            current_tool: None,
            last_event_at: None,
        };
    }

    // Read last ~30 lines from events.jsonl (tail read)
    let lines = tail_file(&events_path, 30);
    if lines.is_empty() {
        return EventsStatus {
            status: "idle".into(),
            current_tool: None,
            last_event_at: None,
        };
    }

    // Parse events in reverse to find the most recent meaningful state
    let mut status = "idle".to_string();
    let mut current_tool: Option<String> = None;
    let mut last_event_at: Option<String> = None;
    let has_open_turn = turn_is_open(&lines);
    let mut has_background = false;

    for line in lines.iter().rev() {
        let event: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };

        let event_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let timestamp = event.get("timestamp").and_then(|v| v.as_str());

        if last_event_at.is_none() {
            last_event_at = timestamp.map(|s| s.to_string());
        }

        match event_type {
            "tool.execution_start" => {
                let tool_name = event
                    .get("data")
                    .and_then(|d| d.get("toolName"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                status = "tool_use".into();
                current_tool = tool_name;
                break;
            }
            "tool.execution_complete" => {
                // Tool finished — agent is thinking about result
                if has_open_turn {
                    status = "thinking".into();
                }
                break;
            }
            "assistant.turn_start" => {
                status = "thinking".into();
                break;
            }
            "assistant.turn_end" => {
                status = "idle".into();
                break;
            }
            "assistant.message" => {
                let has_tools = event
                    .get("data")
                    .and_then(|d| d.get("toolRequests"))
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                if has_tools {
                    // Tool request emitted, about to execute
                    let tool_name = event
                        .get("data")
                        .and_then(|d| d.get("toolRequests"))
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.first())
                        .and_then(|t| t.get("name"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    status = "tool_use".into();
                    current_tool = tool_name;
                } else {
                    status = "responding".into();
                }
                break;
            }
            "user.message" => {
                status = "thinking".into();
                break;
            }
            "subagent.started" => {
                has_background = true;
                status = "background_task".into();
                break;
            }
            "subagent.completed" => {
                // Sub-agent done — probably thinking
                if has_open_turn {
                    status = "thinking".into();
                }
                break;
            }
            "session.task_complete" | "session.shutdown" => {
                status = "idle".into();
                break;
            }
            "session.error" => {
                status = "idle".into();
                break;
            }
            "hook.start" | "hook.end" => {
                // Hooks are transient — keep looking
                continue;
            }
            _ => continue,
        }
    }

    // If we found background activity but main status is idle, show background
    if has_background && status == "idle" {
        status = "background_task".into();
    }

    EventsStatus {
        status,
        current_tool,
        last_event_at,
    }
}

/// Read last N lines from a file efficiently
pub fn tail_file(path: &std::path::Path, n: usize) -> Vec<String> {
    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return Vec::new(),
    };
    let file_len = match file.metadata() {
        Ok(m) => m.len(),
        Err(_) => return Vec::new(),
    };

    // Read last 32KB (enough for ~30 events)
    let read_size = std::cmp::min(file_len, 32768) as usize;
    let mut reader = std::io::BufReader::new(file);
    if file_len > read_size as u64 {
        let _ = reader.seek(SeekFrom::End(-(read_size as i64)));
        // Skip partial first line
        let mut skip = String::new();
        let _ = reader.read_line(&mut skip);
    }

    let mut lines = Vec::new();
    for line in reader.lines().map_while(Result::ok) {
        if !line.trim().is_empty() {
            lines.push(line);
        }
    }

    // Keep only last N
    if lines.len() > n {
        lines.drain(..lines.len() - n);
    }
    lines
}

// ── Process liveness check via lock files ──────────────────────────────

pub fn check_process_alive(session_dir: &std::path::Path) -> bool {
    // Look for inuse.*.lock files
    let entries = match std::fs::read_dir(session_dir) {
        Ok(e) => e,
        Err(_) => return false,
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with("inuse.") && name.ends_with(".lock") {
            // Extract PID: "inuse.12345.lock"
            let pid_str = name
                .strip_prefix("inuse.")
                .and_then(|s| s.strip_suffix(".lock"));
            if let Some(pid_str) = pid_str {
                if let Ok(pid) = pid_str.parse::<u32>() {
                    return is_pid_alive(pid);
                }
            }
        }
    }
    false
}

/// The pid in an `inuse.<pid>.lock` / `inuse.<pid>.hold` file name.
fn lock_pid(name: &str) -> Option<u32> {
    let rest = name.strip_prefix("inuse.")?;
    let pid = rest
        .strip_suffix(".lock")
        .or_else(|| rest.strip_suffix(".hold"))?;
    pid.parse().ok()
}

/// Removes the `inuse.<pid>.lock` / `.hold` files a dead process left in a
/// session folder, so resuming it doesn't ask whether another CLI is running
/// it. A live process's lock is kept. Returns how many files were removed.
pub fn clear_stale_locks(session_dir: &std::path::Path) -> usize {
    let Ok(entries) = std::fs::read_dir(session_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            matches!(lock_pid(&name), Some(pid) if !is_pid_alive(pid))
        })
        .filter(|entry| std::fs::remove_file(entry.path()).is_ok())
        .count()
}

/// What switching a session between a session tile and Pair Pilot needs to
/// know (ADR 053): whether a turn is in flight, which live processes still
/// hold it, and the model it last ran with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HandoffState {
    pub open: bool,
    pub owners: Vec<u32>,
    pub model: Option<String>,
}

/// Reads a session folder for a hand-off, first removing locks dead
/// processes left (so `owners` are live processes only).
pub fn handoff_state(session_dir: &std::path::Path) -> HandoffState {
    use std::io::BufRead;
    clear_stale_locks(session_dir);
    let mut owners: Vec<u32> = std::fs::read_dir(session_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            name.ends_with(".lock").then(|| lock_pid(&name)).flatten()
        })
        .filter(|pid| is_pid_alive(*pid))
        .collect();
    owners.sort_unstable();
    owners.dedup();
    let mut model = None;
    if let Ok(file) = std::fs::File::open(session_dir.join("events.jsonl")) {
        for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(event) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            let key = match event.get("type").and_then(|v| v.as_str()) {
                Some("session.start" | "session.resume") => "selectedModel",
                Some("session.model_change") => "newModel",
                _ => continue,
            };
            if let Some(m) = event["data"].get(key).and_then(|v| v.as_str()) {
                model = Some(m.to_string());
            }
        }
    }
    HandoffState {
        open: turn_cursor(session_dir).open,
        owners,
        model,
    }
}

/// `~/.copilot/session-state/<id>`, refusing ids that could name another folder.
pub fn session_state_dir(session_id: &str) -> Result<std::path::PathBuf, String> {
    let valid = !session_id.is_empty()
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return Err(format!("invalid session id: {session_id:?}"));
    }
    let home = dirs::home_dir().ok_or("no home directory")?;
    Ok(home.join(".copilot").join("session-state").join(session_id))
}

#[cfg(windows)]
pub fn is_pid_alive(pid: u32) -> bool {
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    unsafe {
        let handle = windows_sys::Win32::System::Threading::OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        );
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = windows_sys::Win32::System::Threading::GetExitCodeProcess(handle, &mut exit_code);
        windows_sys::Win32::Foundation::CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(windows))]
pub fn is_pid_alive(pid: u32) -> bool {
    // On Unix, signal 0 checks existence
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// Scan `~/.copilot/session-state/*/` for a directory containing
/// `inuse.<pid>.lock` matching the given PID. Returns the session id (dir name).
pub fn find_session_by_pid(home: &std::path::Path, pid: u32) -> Option<String> {
    let needle = format!("inuse.{pid}.lock");
    let root = home.join(".copilot").join("session-state");
    let entries = std::fs::read_dir(&root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if path.join(&needle).exists() {
            return path.file_name().map(|n| n.to_string_lossy().to_string());
        }
    }
    None
}

/// Parse the `cwd:` field from a session's `workspace.yaml`. Returns None
/// if the file is missing, unreadable, or has no `cwd:` line. Tolerant of
/// extra fields, comments, and trailing whitespace.
pub fn read_workspace_cwd(workspace_yaml_path: &std::path::Path) -> Option<String> {
    let contents = std::fs::read_to_string(workspace_yaml_path).ok()?;
    for line in contents.lines() {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("cwd:") {
            let v = rest.trim().trim_matches('"').trim_matches('\'').to_string();
            if v.is_empty() {
                return None;
            }
            return Some(v);
        }
    }
    None
}

/// Fallback for auto-link when `find_session_by_pid` fails (the lock file
/// is written by an inner copilot.exe child, not by the agency.exe wrapper
/// whose PID we registered). Scans every session-state directory, reads
/// `workspace.yaml.cwd`, and returns the OLDEST session dir whose:
///   - workspace.yaml.cwd matches `target_cwd` (case-insensitive on Windows)
///   - directory was created/modified after `spawned_after` (so we don't
///     accidentally link to a pre-existing session in the same cwd)
///   - is not in `already_linked_session_ids` (so two tiles in the same
///     workstream don't both grab the same new session)
///
/// "Oldest" means smallest mtime — matches the pending entry that has been
/// waiting longest, which is the right choice when multiple new sessions
/// were spawned in the same cwd within a short window.
pub fn find_session_by_cwd(
    home: &std::path::Path,
    target_cwd: &str,
    spawned_after: std::time::SystemTime,
    already_linked_session_ids: &std::collections::HashSet<String>,
) -> Option<String> {
    let root = home.join(".copilot").join("session-state");
    let entries = std::fs::read_dir(&root).ok()?;
    let normalized_target = normalize_path_for_compare(target_cwd);
    let mut best: Option<(std::time::SystemTime, String)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let id = match path.file_name().map(|n| n.to_string_lossy().to_string()) {
            Some(n) => n,
            None => continue,
        };
        if already_linked_session_ids.contains(&id) {
            continue;
        }
        let workspace_path = path.join("workspace.yaml");
        let cwd = match read_workspace_cwd(&workspace_path) {
            Some(c) => c,
            None => continue,
        };
        if normalize_path_for_compare(&cwd) != normalized_target {
            continue;
        }
        let mtime = match std::fs::metadata(&workspace_path).and_then(|m| m.modified()) {
            Ok(t) => t,
            Err(_) => continue,
        };
        if mtime < spawned_after {
            continue;
        }
        match &best {
            Some((cur_mtime, _)) if mtime >= *cur_mtime => {} // we want oldest match
            _ => best = Some((mtime, id)),
        }
    }
    best.map(|(_, id)| id)
}

fn normalize_path_for_compare(p: &str) -> String {
    // Windows is case-insensitive and uses backslashes; the workspace.yaml
    // sometimes stores forward slashes. Compare case-insensitively with
    // separators normalized.
    p.replace('/', "\\").to_lowercase()
}

fn no_session_stats() -> SessionStats {
    SessionStats {
        session_id: String::new(),
        session_name: None,
        cwd: None,
        turn_count: 0,
        summary: None,
        created_at: None,
        updated_at: None,
        last_turn_at: None,
        activity_status: "no-session".to_string(),
        current_tool: None,
        process_alive: false,
    }
}

fn no_session_stats_pending(cwd: &str) -> SessionStats {
    let mut s = no_session_stats();
    s.cwd = Some(cwd.to_string());
    s.activity_status = "starting".to_string();
    s
}

// ── Session metadata from session-store.db ─────────────────────────────

struct SessionMeta {
    cwd: Option<String>,
    turn_count: i32,
    summary: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

fn query_session_meta(conn: &Connection, session_id: &str) -> Option<SessionMeta> {
    let mut stmt = conn
        .prepare("SELECT cwd, summary, created_at, updated_at FROM sessions WHERE id = ?1")
        .ok()?;

    let result = stmt
        .query_row([session_id], |row| {
            Ok(SessionMeta {
                cwd: row.get(0)?,
                summary: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
                turn_count: 0,
            })
        })
        .ok()?;

    let turn_count: i32 = conn
        .query_row(
            "SELECT COUNT(*) FROM turns WHERE session_id = ?1",
            [session_id],
            |row| row.get(0),
        )
        .unwrap_or(0);

    Some(SessionMeta {
        turn_count,
        ..result
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn status_priority_ranks_active_above_idle() {
        assert!(status_priority("thinking") > status_priority("idle"));
        assert!(status_priority("tool_use") > status_priority("idle"));
        assert!(status_priority("responding") > status_priority("background_task"));
        assert!(status_priority("background_task") > status_priority("idle"));
        assert!(status_priority("idle") > status_priority("offline"));
        assert_eq!(status_priority("unknown"), 0);
    }

    #[test]
    fn status_priority_thinking_and_tool_use_tied() {
        assert_eq!(status_priority("thinking"), status_priority("tool_use"));
    }

    #[test]
    fn tail_file_reads_last_n_lines() {
        let tmp = std::env::temp_dir().join(format!("ws_tail_test_{}.txt", std::process::id()));
        {
            let mut f = std::fs::File::create(&tmp).unwrap();
            for i in 0..50 {
                writeln!(f, "line {i}").unwrap();
            }
        }
        let lines = tail_file(&tmp, 5);
        assert_eq!(lines.len(), 5);
        assert_eq!(lines[4], "line 49");
        assert_eq!(lines[0], "line 45");
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn tail_file_returns_empty_for_missing_file() {
        let lines = tail_file(std::path::Path::new("/nonexistent/path/file.txt"), 10);
        assert_eq!(lines.len(), 0);
    }

    #[test]
    fn tail_file_handles_small_file_with_large_n() {
        let tmp = std::env::temp_dir().join(format!("ws_tail_small_{}.txt", std::process::id()));
        {
            let mut f = std::fs::File::create(&tmp).unwrap();
            writeln!(f, "only line").unwrap();
        }
        let lines = tail_file(&tmp, 100);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0], "only line");
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn read_events_status_returns_idle_for_missing_file() {
        let tmp = std::env::temp_dir().join(format!("ws_events_empty_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let status = read_events_status(&tmp);
        assert_eq!(status.status, "idle");
        assert!(status.current_tool.is_none());
        assert!(status.last_event_at.is_none());
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_events_status_detects_tool_use() {
        let tmp = std::env::temp_dir().join(format!("ws_events_tool_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let events_path = tmp.join("events.jsonl");
        let mut f = std::fs::File::create(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"type":"assistant.turn_start","timestamp":"2026-01-01T00:00:00Z"}}"#
        )
        .unwrap();
        writeln!(f, r#"{{"type":"tool.execution_start","timestamp":"2026-01-01T00:00:01Z","data":{{"toolName":"powershell"}}}}"#).unwrap();
        drop(f);
        let status = read_events_status(&tmp);
        assert_eq!(status.status, "tool_use");
        assert_eq!(status.current_tool, Some("powershell".to_string()));
        std::fs::remove_dir_all(&tmp).ok();
    }

    fn events_status_of(label: &str, lines: &[&str]) -> EventsStatus {
        let tmp = std::env::temp_dir().join(format!("ws_events_{label}_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let mut f = std::fs::File::create(tmp.join("events.jsonl")).unwrap();
        for line in lines {
            writeln!(f, "{line}").unwrap();
        }
        drop(f);
        let status = read_events_status(&tmp);
        std::fs::remove_dir_all(&tmp).ok();
        status
    }

    #[test]
    fn a_tool_completion_inside_an_open_turn_is_thinking_not_idle() {
        let status = events_status_of(
            "open_turn",
            &[
                r#"{"type":"assistant.turn_end","timestamp":"t0"}"#,
                r#"{"type":"assistant.turn_start","timestamp":"t1"}"#,
                r#"{"type":"tool.execution_start","timestamp":"t2","data":{"toolName":"bash"}}"#,
                r#"{"type":"tool.execution_complete","timestamp":"t3"}"#,
            ],
        );
        assert_eq!(status.status, "thinking");
        let subagent = events_status_of(
            "open_subagent",
            &[
                r#"{"type":"assistant.turn_start","timestamp":"t1"}"#,
                r#"{"type":"subagent.completed","timestamp":"t2"}"#,
            ],
        );
        assert_eq!(subagent.status, "thinking");
    }

    #[test]
    fn counts_every_turn_start_and_end_in_the_whole_events_file() {
        let tmp = std::env::temp_dir().join(format!("ws_turns_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        assert_eq!(
            turn_cursor(&tmp),
            TurnCursor {
                starts: 0,
                ends: 0,
                open: false
            }
        );
        let mut f = std::fs::File::create(tmp.join("events.jsonl")).unwrap();
        for _ in 0..40 {
            writeln!(f, r#"{{"type":"assistant.turn_start"}}"#).unwrap();
            writeln!(f, r#"{{"type":"tool.execution_complete"}}"#).unwrap();
            writeln!(f, r#"{{"type":"assistant.turn_end"}}"#).unwrap();
        }
        writeln!(f, r#"{{"type":"assistant.turn_start"}}"#).unwrap();
        writeln!(f, "not json").unwrap();
        drop(f);
        assert_eq!(
            turn_cursor(&tmp),
            TurnCursor {
                starts: 41,
                ends: 40,
                open: true
            }
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn a_turn_is_open_until_its_end_or_the_process_ending_or_restarting() {
        let open_after = |label: &str, lines: &[&str]| {
            let tmp = std::env::temp_dir().join(format!("ws_open_{label}_{}", std::process::id()));
            std::fs::create_dir_all(&tmp).ok();
            let mut f = std::fs::File::create(tmp.join("events.jsonl")).unwrap();
            for line in lines {
                writeln!(f, "{line}").unwrap();
            }
            drop(f);
            let open = turn_cursor(&tmp).open;
            std::fs::remove_dir_all(&tmp).ok();
            open
        };
        let start = r#"{"type":"assistant.turn_start"}"#;
        // A sub-agent running inside the turn keeps it open.
        assert!(open_after(
            "sub",
            &[start, r#"{"type":"subagent.started"}"#]
        ));
        assert!(!open_after(
            "end",
            &[start, r#"{"type":"assistant.turn_end"}"#]
        ));
        assert!(!open_after(
            "shutdown",
            &[start, r#"{"type":"session.shutdown"}"#]
        ));
        assert!(!open_after(
            "resume",
            &[start, r#"{"type":"session.resume"}"#]
        ));
        // r2-f6: only an abort event closes it, not the word in a tool's output.
        assert!(!open_after("abort", &[start, r#"{"type":"abort"}"#]));
        assert!(open_after(
            "word",
            &[
                start,
                r#"{"type":"tool.execution_complete","data":{"result":"git rebase --abort; aborting"}}"#
            ]
        ));
    }

    #[test]
    fn a_tool_completion_after_the_turn_ended_is_idle() {
        let status = events_status_of(
            "closed_turn",
            &[
                r#"{"type":"assistant.turn_start","timestamp":"t1"}"#,
                r#"{"type":"assistant.turn_end","timestamp":"t2"}"#,
                r#"{"type":"tool.execution_complete","timestamp":"t3"}"#,
            ],
        );
        assert_eq!(status.status, "idle");
    }

    #[test]
    fn read_events_status_detects_idle_on_turn_end() {
        let tmp = std::env::temp_dir().join(format!("ws_events_idle_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let events_path = tmp.join("events.jsonl");
        let mut f = std::fs::File::create(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"type":"assistant.turn_end","timestamp":"2026-01-01T00:00:00Z"}}"#
        )
        .unwrap();
        drop(f);
        let status = read_events_status(&tmp);
        assert_eq!(status.status, "idle");
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_events_status_detects_responding() {
        let tmp = std::env::temp_dir().join(format!("ws_events_resp_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let events_path = tmp.join("events.jsonl");
        let mut f = std::fs::File::create(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"type":"assistant.message","timestamp":"2026-01-01T00:00:00Z","data":{{}}}}"#
        )
        .unwrap();
        drop(f);
        let status = read_events_status(&tmp);
        assert_eq!(status.status, "responding");
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_events_status_detects_thinking_from_user_message() {
        let tmp = std::env::temp_dir().join(format!("ws_events_user_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let events_path = tmp.join("events.jsonl");
        let mut f = std::fs::File::create(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"type":"user.message","timestamp":"2026-01-01T00:00:00Z"}}"#
        )
        .unwrap();
        drop(f);
        let status = read_events_status(&tmp);
        assert_eq!(status.status, "thinking");
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_events_status_detects_background_task() {
        let tmp = std::env::temp_dir().join(format!("ws_events_bg_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let events_path = tmp.join("events.jsonl");
        let mut f = std::fs::File::create(&events_path).unwrap();
        writeln!(
            f,
            r#"{{"type":"subagent.started","timestamp":"2026-01-01T00:00:00Z"}}"#
        )
        .unwrap();
        drop(f);
        let status = read_events_status(&tmp);
        assert_eq!(status.status, "background_task");
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_events_status_skips_hook_events() {
        let tmp = std::env::temp_dir().join(format!("ws_events_hook_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let events_path = tmp.join("events.jsonl");
        let mut f = std::fs::File::create(&events_path).unwrap();
        writeln!(f, r#"{{"type":"tool.execution_start","timestamp":"2026-01-01T00:00:00Z","data":{{"toolName":"grep"}}}}"#).unwrap();
        writeln!(
            f,
            r#"{{"type":"hook.start","timestamp":"2026-01-01T00:00:01Z"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"type":"hook.end","timestamp":"2026-01-01T00:00:02Z"}}"#
        )
        .unwrap();
        drop(f);
        let status = read_events_status(&tmp);
        // Should find tool_use (skipping hooks)
        assert_eq!(status.status, "tool_use");
        assert_eq!(status.current_tool, Some("grep".to_string()));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn check_process_alive_returns_false_for_no_lock_files() {
        let tmp = std::env::temp_dir().join(format!("ws_lock_empty_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        assert!(!check_process_alive(&tmp));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn check_process_alive_returns_false_for_dead_pid() {
        let tmp = std::env::temp_dir().join(format!("ws_lock_dead_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        // PID 1 is unlikely to be a running copilot process on Windows
        // PID 99999999 is definitely dead
        std::fs::write(tmp.join("inuse.99999999.lock"), "").ok();
        assert!(!check_process_alive(&tmp));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn clears_only_the_locks_of_dead_processes() {
        let tmp = std::env::temp_dir().join(format!("ws_lock_stale_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let me = std::process::id();
        for name in [
            "inuse.99999999.lock".to_string(),
            "inuse.99999999.hold".to_string(),
            format!("inuse.{me}.lock"),
            format!("inuse.{me}.hold"),
            "inuse.notapid.lock".to_string(),
            "events.jsonl".to_string(),
        ] {
            std::fs::write(tmp.join(name), "").unwrap();
        }
        assert_eq!(clear_stale_locks(&tmp), 2);
        let mut left: Vec<String> = std::fs::read_dir(&tmp)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        left.sort();
        assert_eq!(
            left,
            vec![
                "events.jsonl".to_string(),
                format!("inuse.{me}.hold"),
                format!("inuse.{me}.lock"),
                "inuse.notapid.lock".to_string(),
            ]
        );
        assert_eq!(clear_stale_locks(&tmp.join("missing")), 0);
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn a_handoff_reads_the_turn_the_live_owners_and_the_model() {
        let tmp = std::env::temp_dir().join(format!("ws_handoff_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let me = std::process::id();
        std::fs::write(tmp.join("inuse.99999999.lock"), "").unwrap();
        std::fs::write(tmp.join(format!("inuse.{me}.lock")), "").unwrap();
        std::fs::write(
            tmp.join("events.jsonl"),
            [
                r#"{"type":"session.start","data":{"selectedModel":"claude-sonnet-5.5"}}"#,
                r#"{"type":"assistant.turn_start","data":{}}"#,
                r#"{"type":"assistant.turn_end","data":{}}"#,
                r#"{"type":"session.model_change","data":{"newModel":"gpt-6.2-sol"}}"#,
                r#"{"type":"session.resume","data":{"selectedModel":"claude-opus-5.5"}}"#,
                r#"{"type":"assistant.turn_start","data":{}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        let state = handoff_state(&tmp);
        assert!(state.open, "the last turn has not ended");
        assert_eq!(state.owners, vec![me]);
        assert_eq!(state.model.as_deref(), Some("claude-opus-5.5"));
        // The dead process's lock is gone; the live one stays.
        assert!(!tmp.join("inuse.99999999.lock").exists());
        assert!(tmp.join(format!("inuse.{me}.lock")).exists());

        std::fs::remove_file(tmp.join(format!("inuse.{me}.lock"))).unwrap();
        std::fs::write(
            tmp.join("events.jsonl"),
            r#"{"type":"session.model_change","data":{"newModel":"gpt-6.2-sol"}}"#,
        )
        .unwrap();
        let state = handoff_state(&tmp);
        assert!(!state.open);
        assert!(state.owners.is_empty());
        assert_eq!(state.model.as_deref(), Some("gpt-6.2-sol"));
        std::fs::remove_dir_all(&tmp).ok();
        let missing = handoff_state(&tmp);
        assert!(!missing.open && missing.owners.is_empty() && missing.model.is_none());
    }

    #[test]
    fn session_ids_that_could_leave_the_session_folder_are_refused() {
        assert!(session_state_dir("../etc").is_err());
        assert!(session_state_dir("a/b").is_err());
        assert!(session_state_dir("").is_err());
        assert!(session_state_dir("174fdf77-de9d-4877-b09c-31082f418c58").is_ok());
    }

    #[test]
    fn check_process_alive_detects_running_process() {
        let tmp = std::env::temp_dir().join(format!("ws_lock_alive_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        let my_pid = std::process::id();
        std::fs::write(tmp.join(format!("inuse.{my_pid}.lock")), "").ok();
        assert!(check_process_alive(&tmp));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn session_poller_watch_and_unwatch() {
        let poller = SessionPoller::new();
        poller.watch("tile1", "session1");
        let watched = poller.get_watched();
        assert_eq!(watched.len(), 1);
        assert_eq!(watched[0].0, "tile1");
        poller.unwatch("tile1");
        assert_eq!(poller.get_watched().len(), 0);
    }

    #[test]
    fn session_poller_watch_with_id_includes_ids() {
        let poller = SessionPoller::new();
        poller.watch_with_id("tile1", "session1", "sid-abc", Some("ws-123"));
        let watched = poller.get_watched();
        assert_eq!(watched[0].2, Some("sid-abc".to_string()));
        assert_eq!(watched[0].3, Some("ws-123".to_string()));
    }

    #[test]
    fn session_poller_watch_replaces_existing_tile() {
        let poller = SessionPoller::new();
        poller.watch("tile1", "session1");
        poller.watch("tile1", "session2"); // replaces
        let watched = poller.get_watched();
        assert_eq!(watched.len(), 1);
        assert_eq!(watched[0].1, "session2");
    }

    #[test]
    fn find_session_by_pid_returns_matching_dir() {
        let tmp = std::env::temp_dir().join(format!("ws_corr_match_{}", std::process::id()));
        std::fs::create_dir_all(tmp.join(".copilot").join("session-state").join("sid-1")).ok();
        std::fs::create_dir_all(tmp.join(".copilot").join("session-state").join("sid-2")).ok();
        std::fs::write(
            tmp.join(".copilot")
                .join("session-state")
                .join("sid-2")
                .join("inuse.4242.lock"),
            "",
        )
        .ok();
        let found = find_session_by_pid(&tmp, 4242);
        assert_eq!(found.as_deref(), Some("sid-2"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn find_session_by_pid_returns_none_when_no_match() {
        let tmp = std::env::temp_dir().join(format!("ws_corr_none_{}", std::process::id()));
        std::fs::create_dir_all(tmp.join(".copilot").join("session-state").join("sid-a")).ok();
        std::fs::write(
            tmp.join(".copilot")
                .join("session-state")
                .join("sid-a")
                .join("inuse.1.lock"),
            "",
        )
        .ok();
        assert_eq!(find_session_by_pid(&tmp, 9999), None);
        std::fs::remove_dir_all(&tmp).ok();
    }

    // ── find_session_by_cwd tests ──────────────────────────────────────

    fn write_workspace_yaml(dir: &std::path::Path, cwd: &str) {
        std::fs::create_dir_all(dir).ok();
        std::fs::write(
            dir.join("workspace.yaml"),
            format!("id: x\ncwd: {cwd}\nbranch: main\n"),
        )
        .ok();
    }

    #[test]
    fn read_workspace_cwd_parses_simple_yaml() {
        let tmp = std::env::temp_dir().join(format!("ws_yaml_simple_{}", std::process::id()));
        write_workspace_yaml(&tmp, "C:\\repo\\foo");
        assert_eq!(
            read_workspace_cwd(&tmp.join("workspace.yaml")).as_deref(),
            Some("C:\\repo\\foo"),
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_workspace_cwd_strips_quotes() {
        let tmp = std::env::temp_dir().join(format!("ws_yaml_quoted_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).ok();
        std::fs::write(
            tmp.join("workspace.yaml"),
            "cwd: \"C:/repo\\foo\"\nname: x\n",
        )
        .ok();
        assert_eq!(
            read_workspace_cwd(&tmp.join("workspace.yaml")).as_deref(),
            Some("C:/repo\\foo"),
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_workspace_cwd_returns_none_when_missing() {
        let tmp = std::env::temp_dir().join(format!("ws_yaml_missing_{}", std::process::id()));
        assert_eq!(read_workspace_cwd(&tmp.join("workspace.yaml")), None);
    }

    #[test]
    fn find_session_by_cwd_finds_match_after_spawn_time() {
        let tmp = std::env::temp_dir().join(format!("ws_cwd_match_{}", std::process::id()));
        let root = tmp.join(".copilot").join("session-state");
        std::fs::create_dir_all(&root).ok();
        // Old session with same cwd (should be skipped because of spawned_after).
        write_workspace_yaml(&root.join("sid-old"), "C:\\repo\\foo");
        std::thread::sleep(std::time::Duration::from_millis(20));
        let spawn_time = std::time::SystemTime::now();
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_workspace_yaml(&root.join("sid-new"), "C:\\repo\\foo");
        let empty: std::collections::HashSet<String> = std::collections::HashSet::new();
        let found = find_session_by_cwd(&tmp, "C:\\repo\\foo", spawn_time, &empty);
        assert_eq!(found.as_deref(), Some("sid-new"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn find_session_by_cwd_ignores_already_linked() {
        let tmp = std::env::temp_dir().join(format!("ws_cwd_linked_{}", std::process::id()));
        let root = tmp.join(".copilot").join("session-state");
        std::fs::create_dir_all(&root).ok();
        let spawn_time = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        write_workspace_yaml(&root.join("sid-a"), "C:\\repo\\bar");
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_workspace_yaml(&root.join("sid-b"), "C:\\repo\\bar");
        let mut already: std::collections::HashSet<String> = std::collections::HashSet::new();
        already.insert("sid-a".to_string());
        // sid-a is claimed → only sid-b should be returned
        let found = find_session_by_cwd(&tmp, "C:\\repo\\bar", spawn_time, &already);
        assert_eq!(found.as_deref(), Some("sid-b"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn find_session_by_cwd_matches_case_insensitive_and_normalizes_separators() {
        let tmp = std::env::temp_dir().join(format!("ws_cwd_case_{}", std::process::id()));
        let root = tmp.join(".copilot").join("session-state");
        std::fs::create_dir_all(&root).ok();
        let spawn_time = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        // Stored cwd uses forward slashes + uppercase drive
        write_workspace_yaml(&root.join("sid-c"), "C:/Repo/Foo");
        let empty: std::collections::HashSet<String> = std::collections::HashSet::new();
        // Target uses backslashes + lowercase
        let found = find_session_by_cwd(&tmp, "c:\\repo\\foo", spawn_time, &empty);
        assert_eq!(found.as_deref(), Some("sid-c"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn find_session_by_cwd_returns_none_for_mismatched_cwd() {
        let tmp = std::env::temp_dir().join(format!("ws_cwd_miss_{}", std::process::id()));
        let root = tmp.join(".copilot").join("session-state");
        std::fs::create_dir_all(&root).ok();
        write_workspace_yaml(&root.join("sid-d"), "C:\\other");
        let spawn_time = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        let empty: std::collections::HashSet<String> = std::collections::HashSet::new();
        let found = find_session_by_cwd(&tmp, "C:\\target", spawn_time, &empty);
        assert_eq!(found, None);
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn find_session_by_cwd_picks_oldest_match() {
        // Two NEW sessions both match. The oldest one wins so the
        // longest-waiting pending tile gets the older session.
        let tmp = std::env::temp_dir().join(format!("ws_cwd_oldest_{}", std::process::id()));
        let root = tmp.join(".copilot").join("session-state");
        std::fs::create_dir_all(&root).ok();
        let spawn_time = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        write_workspace_yaml(&root.join("sid-old"), "C:\\repo");
        std::thread::sleep(std::time::Duration::from_millis(30));
        write_workspace_yaml(&root.join("sid-new"), "C:\\repo");
        let empty: std::collections::HashSet<String> = std::collections::HashSet::new();
        let found = find_session_by_cwd(&tmp, "C:\\repo", spawn_time, &empty);
        assert_eq!(found.as_deref(), Some("sid-old"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn session_poller_register_and_forget_pending() {
        let poller = SessionPoller::new();
        poller.register_pending("tile-x", 1234, "C:\\repo");
        assert!(poller.get_pending("tile-x").is_some());
        poller.forget_pending("tile-x");
        assert!(poller.get_pending("tile-x").is_none());
    }

    #[test]
    fn session_poller_watch_with_id_drops_pending() {
        let poller = SessionPoller::new();
        poller.register_pending("tile-y", 1234, "C:\\repo");
        assert!(poller.get_pending("tile-y").is_some());
        poller.watch_with_id("tile-y", "n", "sid-new", None);
        assert!(poller.get_pending("tile-y").is_none());
    }

    #[test]
    fn session_poller_unwatch_clears_pending_too() {
        let poller = SessionPoller::new();
        poller.register_pending("tile-z", 1234, "C:\\repo");
        poller.unwatch("tile-z");
        assert!(poller.get_pending("tile-z").is_none());
    }

    #[test]
    fn prune_pending_removes_expired_entries() {
        let poller = SessionPoller::new();
        poller.register_pending("tile-old", 1, "C:\\");
        // Force the entry's spawned_at into the past by reaching in.
        {
            let mut pending = poller.pending.lock().unwrap();
            let entry = pending.get_mut("tile-old").unwrap();
            entry.spawned_at =
                Instant::now() - PENDING_CORRELATION_TIMEOUT - Duration::from_secs(1);
        }
        let pruned = poller.prune_pending();
        assert_eq!(pruned, vec!["tile-old".to_string()]);
        assert!(poller.get_pending("tile-old").is_none());
    }

    #[test]
    fn prune_pending_keeps_recent_entries() {
        let poller = SessionPoller::new();
        poller.register_pending("tile-fresh", 1, "C:\\");
        let pruned = poller.prune_pending();
        assert!(pruned.is_empty());
        assert!(poller.get_pending("tile-fresh").is_some());
    }

    #[test]
    fn no_session_stats_uses_no_session_activity() {
        let s = no_session_stats();
        assert_eq!(s.activity_status, "no-session");
        assert_eq!(s.session_id, "");
        assert!(!s.process_alive);
    }
}
