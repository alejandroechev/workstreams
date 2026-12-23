//! Read-write access to a workstream's bound Copilot session's `session.db`
//! (`~/.copilot/session-state/<session-id>/session.db`), where the Repo
//! Explorer's inline file comments live — NOT the Workstreams DB — so the agent
//! can read/write them with its own native `sql` tool (no MCP). This module must
//! never touch the Copilot CLI's own tables.
//!
//! Concurrency is safe (spike-proven): we open read-write with a busy timeout
//! and only ever `CREATE TABLE IF NOT EXISTS` / write our own tables while the
//! CLI holds the same DB open (WAL, one writer at a time).

pub mod file_comments;

use crate::AppState;
use rusqlite::Connection;
use std::path::{Component, PathBuf};
use std::time::Duration;
use tauri::State;

/// How long a write blocks waiting for the CLI's write lock before erroring.
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// Absolute path to a Copilot session's `session.db`.
pub fn session_state_root() -> Option<PathBuf> {
    std::env::var_os("WORKSTREAMS_SESSION_STATE_ROOT")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".copilot").join("session-state")))
}

pub fn session_state_dir_path(session_id: &str) -> Result<PathBuf, String> {
    let root = session_state_root().ok_or_else(|| "no session-state root".to_string())?;
    session_state_dir_path_in(&root, session_id)
}

fn session_state_dir_path_in(root: &std::path::Path, session_id: &str) -> Result<PathBuf, String> {
    let session_path = PathBuf::from(session_id);
    let mut components = session_path.components();
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return Err("session id must be one path component".to_string());
    }
    let canonical_root = root
        .canonicalize()
        .map_err(|error| format!("resolve session-state root: {error}"))?;
    let candidate = root.join(session_id);
    let canonical = candidate
        .canonicalize()
        .map_err(|error| format!("session-state dir not found for {session_id}: {error}"))?;
    let has_session_metadata =
        canonical.join("workspace.yaml").is_file() || canonical.join("session.db").is_file();
    if !canonical.starts_with(&canonical_root) || !has_session_metadata {
        return Err(format!("invalid session-state dir for {session_id}"));
    }
    Ok(canonical)
}

/// Open a session's `session.db` **read-write** with a busy timeout. Errors
/// clearly if the session (hence its DB) does not exist yet — a linked session
/// is a prerequisite for file comments.
pub fn open_session_db_rw(session_id: &str) -> Result<Connection, String> {
    let path = session_state_dir_path(session_id)
        .map_err(|error| format!("session.db not found for session {session_id}: {error}"))?
        .join("session.db");
    if !path.is_file() {
        return Err(format!(
            "session.db not found for session {session_id} — open a Copilot session in this workstream first"
        ));
    }
    let conn = Connection::open(&path).map_err(|e| format!("open session.db: {e}"))?;
    conn.busy_timeout(BUSY_TIMEOUT)
        .map_err(|e| format!("set busy_timeout: {e}"))?;
    Ok(conn)
}

/// Resolve a workstream's bound Copilot session (ADR 014 §6). The link a user
/// establishes lives in the `copilot_session` tile's `config_json`
/// (`copilot_session_id`, or legacy `resume_by_id`) — the same source the
/// frontend uses to show the "Linked" badge. We prefer the pinned session tile,
/// then the most-recently-updated tile. Returns None when no linked session
/// exists yet.
pub fn resolve_bound_session(
    ws_db: &Connection,
    workstream_id: &str,
) -> rusqlite::Result<Option<String>> {
    // Primary source: the workstream's copilot_session tiles' config_json.
    let mut stmt = ws_db.prepare(
        "SELECT config_json
         FROM tiles
         WHERE workstream_id = ?1 AND tile_type = 'copilot_session'
         ORDER BY updated_at DESC",
    )?;
    let mut best: Option<String> = None;
    let mut best_pinned = false;
    let rows = stmt.query_map([workstream_id], |r| r.get::<_, String>(0))?;
    for cfg_json in rows {
        let cfg: serde_json::Value = match serde_json::from_str(&cfg_json.unwrap_or_default()) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let session_id = cfg
            .get("copilot_session_id")
            .and_then(|v| v.as_str())
            .or_else(|| cfg.get("resume_by_id").and_then(|v| v.as_str()));
        let Some(session_id) = session_id.filter(|s| !s.is_empty()) else {
            continue;
        };
        let pinned = cfg.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
        // Rows are already ordered newest-first; take the first match, but let a
        // pinned tile win over a merely-newer non-pinned one.
        if best.is_none() || (pinned && !best_pinned) {
            best = Some(session_id.to_string());
            best_pinned = pinned;
            if pinned {
                break;
            }
        }
    }
    Ok(best)
}

// ── Tauri command wrappers ────────────────────────────────────────────────

/// The workstream's bound Copilot session id (most-recently-linked), or None.
#[tauri::command]
pub fn resolve_workstream_session(
    state: State<'_, AppState>,
    workstream_id: String,
) -> Result<Option<String>, String> {
    let db = state.db.lock().unwrap();
    resolve_bound_session(&db, &workstream_id).map_err(|e| format!("DB error: {e}"))
}

// ── Shared helpers ────────────────────────────────────────────────────────

fn now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    format_epoch_iso8601(secs)
}

/// Format Unix seconds as ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SSZ`).
///
/// Timestamps in `file_comments` are shared with agents and
/// importers (the `file-comments` and `ado-file-comments` skills), which write
/// ISO-8601. Writing raw epoch seconds here produced a mixed-format column, so
/// any `ORDER BY created_at` (text) sorted every tile-authored row before every
/// agent-authored one — a reply could appear above the reply it answered.
/// One canonical format keeps SQL ordering chronological.
fn format_epoch_iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let tod = secs % 86_400;
    let (hour, minute, second) = (tod / 3600, (tod % 3600) / 60, tod % 60);

    // Civil-from-days (Howard Hinnant's algorithm), shifted to a 0000-03-01 era.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_state_paths_reject_traversal_and_nested_ids() {
        let root =
            std::env::temp_dir().join(format!("workstreams-session-root-{}", uuid::Uuid::new_v4()));
        let session = root.join("session-1");
        std::fs::create_dir_all(&session).expect("create session directory");
        std::fs::write(session.join("workspace.yaml"), "id: session-1\n")
            .expect("create session metadata");

        let resolved = session_state_dir_path_in(&root, "session-1").expect("resolve safe session");
        assert_eq!(resolved, session.canonicalize().expect("canonical session"));
        assert!(session_state_dir_path_in(&root, "../outside").is_err());
        assert!(session_state_dir_path_in(&root, "nested/session").is_err());

        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn format_epoch_iso8601_matches_the_agent_timestamp_format() {
        // Expectations cross-checked against `new Date(s * 1000).toISOString()`.
        assert_eq!(format_epoch_iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_epoch_iso8601(1_787_000_000), "2026-08-17T20:53:20Z");
        // Leap days must not drift, including the 400-year rule.
        assert_eq!(format_epoch_iso8601(1_709_164_800), "2024-02-29T00:00:00Z");
        assert_eq!(format_epoch_iso8601(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_epoch_iso8601(4_102_444_800), "2100-01-01T00:00:00Z");
    }

    #[test]
    fn now_is_sortable_as_text_against_iso_timestamps() {
        let ts = now();
        assert_eq!(ts.len(), 20, "expected YYYY-MM-DDTHH:MM:SSZ, got {ts}");
        assert!(ts.ends_with('Z'));
        // The bug: epoch-second text sorted before every ISO string, so a
        // tile-written reply preceded an earlier agent reply.
        assert!(ts.as_str() > "2020-01-01T00:00:00Z");
    }

    #[test]
    fn open_rw_errors_when_session_db_missing() {
        let err = open_session_db_rw("definitely-not-a-real-session-id-xyz").unwrap_err();
        assert!(err.contains("session.db not found"), "got: {err}");
    }

    #[test]
    fn resolve_bound_session_is_none_without_a_linked_session_tile() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO workstreams (id,name,status,workstream_type,created_at,updated_at)
                VALUES ('w1','WS','active','standalone','t','t');
             INSERT INTO tiles (id,workstream_id,tile_type,config_json,created_at,updated_at)
                VALUES ('t1','w1','copilot_session','{}','t','t');",
        )
        .unwrap();
        assert_eq!(resolve_bound_session(&conn, "w1").unwrap(), None);
    }

    #[test]
    fn resolve_bound_session_reads_tile_config_json() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO workstreams (id,name,status,workstream_type,created_at,updated_at)
                VALUES ('w1','WS','active','standalone','t','t');
             -- Newer, non-pinned tile linked via config_json (legacy resume_by_id).
             INSERT INTO tiles (id,workstream_id,tile_type,config_json,created_at,updated_at)
                VALUES ('t2','w1','copilot_session','{\"resume_by_id\":\"sess-side\"}','t','2026-02-01');
             -- Older, PINNED tile linked via copilot_session_id → should win.
             INSERT INTO tiles (id,workstream_id,tile_type,config_json,created_at,updated_at)
                VALUES ('t1','w1','copilot_session','{\"copilot_session_id\":\"sess-pinned\",\"pinned\":true}','t','2026-01-01');",
        )
        .unwrap();
        // Pinned tile wins over the merely-newer non-pinned one.
        assert_eq!(
            resolve_bound_session(&conn, "w1").unwrap().as_deref(),
            Some("sess-pinned")
        );

        // Without a pinned tile, the most-recently-updated linked tile wins.
        let conn2 = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn2).unwrap();
        conn2
            .execute_batch(
                "INSERT INTO workstreams (id,name,status,workstream_type,created_at,updated_at)
                    VALUES ('w1','WS','active','standalone','t','t');
                 INSERT INTO tiles (id,workstream_id,tile_type,config_json,created_at,updated_at)
                    VALUES ('a','w1','copilot_session','{\"copilot_session_id\":\"old\"}','t','2026-01-01');
                 INSERT INTO tiles (id,workstream_id,tile_type,config_json,created_at,updated_at)
                    VALUES ('b','w1','copilot_session','{\"copilot_session_id\":\"new\"}','t','2026-03-01');",
            )
            .unwrap();
        assert_eq!(
            resolve_bound_session(&conn2, "w1").unwrap().as_deref(),
            Some("new")
        );
    }
}
