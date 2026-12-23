//! Moving the app-wide monitors into Pipeline threads on first start
//! (monitors as pipelines, US-10, C1). Each source's step backs the database
//! up first (one backup per app run, shared by every source's step), makes
//! its threads, and deletes its old configuration. Running it again changes
//! nothing. Existing Inbox entries are left as they are.

use crate::handoff::{self, PipelineStart, StartOptions};
use crate::sync_monitor;
use rusqlite::{Connection, OptionalExtension};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Mutex;

/// The backups made in this app run, by database file.
static BACKUPS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// Backs the database up to `<db>.before-monitors.bak` (numbered when that
/// exists) once per app run: a later source's migration reuses it. None for
/// an in-memory database.
pub fn backup(conn: &Connection) -> Result<Option<String>, String> {
    let file: String = conn
        .query_row(
            "SELECT file FROM pragma_database_list WHERE name = 'main'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if file.is_empty() {
        return Ok(None);
    }
    let mut made = BACKUPS.lock().map_err(|e| e.to_string())?;
    let made = made.get_or_insert_with(HashMap::new);
    if let Some(path) = made.get(&file) {
        return Ok(Some(path.clone()));
    }
    let mut path = format!("{file}.before-monitors.bak");
    let mut n = 2;
    while Path::new(&path).exists() {
        path = format!("{file}.before-monitors-{n}.bak");
        n += 1;
    }
    conn.execute("VACUUM INTO ?1", [&path])
        .map_err(|e| format!("couldn't back up the database to {path}: {e}"))?;
    made.insert(file, path.clone());
    Ok(Some(path))
}

fn setting(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
        r.get(0)
    })
    .optional()
    .map_err(|e| e.to_string())
}

/// What the sync monitor kept in settings, when it kept anything.
struct SyncSettings {
    key: String,
    mutes: BTreeMap<String, i64>,
    thresholds: BTreeMap<String, f64>,
}

fn sync_settings(conn: &Connection) -> Result<Option<SyncSettings>, String> {
    let key = setting(conn, sync_monitor::KEY_SETTING)?;
    let mutes = setting(conn, sync_monitor::MUTES_SETTING)?;
    let thresholds = setting(conn, sync_monitor::THRESHOLDS_SETTING)?;
    if key.is_none() && mutes.is_none() && thresholds.is_none() {
        return Ok(None);
    }
    let thresholds: BTreeMap<String, serde_json::Value> = thresholds
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    Ok(Some(SyncSettings {
        key: key.unwrap_or_default().trim().to_string(),
        mutes: mutes
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default(),
        thresholds: thresholds
            .into_iter()
            .filter_map(|(k, v)| {
                v.as_f64()
                    .filter(|n| n.is_finite() && *n >= 0.0)
                    .map(|n| (k, n))
            })
            .collect(),
    }))
}

/// The sync monitor becomes the Sync server thread (topic "Sync server",
/// template Sync server, its own folder, On an event, in Pipeline mode) with
/// the monitor key as its input and the mutes and thresholds in its settings;
/// then the `sync_monitor.*` settings go. With a Sync server thread already
/// there, the old settings just go. Returns the thread it made.
pub fn migrate_sync(conn: &Connection, home: &Path) -> Result<Option<String>, String> {
    let Some(old) = sync_settings(conn)? else {
        return Ok(None);
    };
    backup(conn)?;
    let made = if sync_monitor::thread(conn)?.is_some() {
        None
    } else {
        let mut inputs = BTreeMap::new();
        if !old.key.is_empty() {
            inputs.insert("key".to_string(), old.key.clone());
        }
        let started = handoff::start_in_own_folder(
            conn,
            &StartOptions {
                goal: "Watch the sync server".into(),
                name: Some("Sync server".into()),
                work_mode: Some("pipeline".into()),
                pipeline: Some(PipelineStart {
                    template_id: "sync-server".into(),
                    inputs,
                    when: "event".into(),
                    ..PipelineStart::default()
                }),
                ..StartOptions::default()
            },
            home,
        )?;
        let saved = crate::pipelines::pipeline(conn, &started.workstream_id)?
            .ok_or("The Sync server thread has no pipeline.")?;
        let mut config = saved.config;
        config.mutes = old.mutes;
        config.thresholds = old.thresholds;
        crate::pipelines::set_config(conn, &started.workstream_id, &config)?;
        Some(started.workstream_id)
    };
    conn.execute(
        "DELETE FROM settings WHERE key IN (?1, ?2, ?3)",
        [
            sync_monitor::KEY_SETTING,
            sync_monitor::MUTES_SETTING,
            sync_monitor::THRESHOLDS_SETTING,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(made)
}

/// Every source's migration, at start (sync server first; PR reviews and ADO
/// pipelines follow in later phases). A failure is logged and leaves the old
/// configuration for the next start.
pub fn migrate_all(conn: &Connection, home: &Path) {
    match migrate_sync(conn, home) {
        Ok(Some(id)) => eprintln!("[monitors] the sync monitor is now the Sync server thread {id}"),
        Ok(None) => {}
        Err(error) => eprintln!("[monitors] couldn't migrate the sync monitor: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> std::path::PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target/tmp")
            .join(format!("ws-monitors-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn file_db(dir: &Path) -> Connection {
        let conn = Connection::open(dir.join("ws.db")).unwrap();
        crate::db::init_db(&conn).unwrap();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('companion.folder_root', ?1)",
            [dir.join("folders").to_string_lossy()],
        )
        .unwrap();
        conn
    }

    fn set(conn: &Connection, key: &str, value: &str) {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)",
            [key, value],
        )
        .unwrap();
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn the_sync_monitor_becomes_the_sync_server_thread_once_after_a_backup() {
        let dir = temp_dir();
        let conn = file_db(&dir);
        set(&conn, sync_monitor::KEY_SETTING, " k-123 ");
        set(
            &conn,
            sync_monitor::MUTES_SETTING,
            r#"{"doc_size": 4102444800000}"#,
        );
        set(
            &conn,
            sync_monitor::THRESHOLDS_SETTING,
            r#"{"cpuPercent": 90, "bad": "x"}"#,
        );
        conn.execute(
            "INSERT INTO sync_events (id, kind, event, at, message, hint, is_read) VALUES ('cpu-1-started', 'cpu', 'started', 1, 'm', 'h', 0)",
            [],
        )
        .unwrap();
        let id = migrate_sync(&conn, &dir).unwrap().expect("a thread");
        let (name, mode, topic, directory): (String, String, String, String) = conn
            .query_row(
                "SELECT w.name, w.mode, t.name, w.directory FROM workstreams w JOIN topics t ON t.id = w.topic_id WHERE w.id = ?1",
                [&id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            (name.as_str(), mode.as_str(), topic.as_str()),
            ("Sync server", "pipeline", "Sync server")
        );
        assert!(
            directory.starts_with(&*dir.join("folders").to_string_lossy()),
            "its own folder: {directory}"
        );
        assert!(Path::new(&directory).is_dir());
        let p = crate::pipelines::pipeline(&conn, &id).unwrap().unwrap();
        assert_eq!(p.config.template.id, "sync-server");
        assert_eq!(p.config.inputs["key"], "k-123");
        assert_eq!(p.config.mutes["doc_size"], 4_102_444_800_000);
        assert_eq!(
            p.config.thresholds,
            BTreeMap::from([("cpuPercent".to_string(), 90.0)])
        );
        assert!(sync_monitor::watching(&p), "its trigger is on");
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM settings WHERE key LIKE 'sync_monitor.%'"
            ),
            0
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM sync_events"),
            1,
            "Inbox entries stay"
        );
        let backup_path = dir.join("ws.db.before-monitors.bak");
        let old = Connection::open(&backup_path).unwrap();
        assert_eq!(
            count(
                &old,
                "SELECT COUNT(*) FROM settings WHERE key LIKE 'sync_monitor.%'"
            ),
            3
        );
        let before = count(&conn, "SELECT COUNT(*) FROM workstreams");
        assert_eq!(
            migrate_sync(&conn, &dir).unwrap(),
            None,
            "a second run is a no-op"
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM workstreams"), before);
        assert_eq!(
            backup(&conn).unwrap().as_deref(),
            Some(&*backup_path.to_string_lossy()),
            "one backup per run"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn with_a_sync_server_thread_already_there_the_old_settings_just_go() {
        let dir = temp_dir();
        let conn = file_db(&dir);
        conn.execute(
            "INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES ('mine', 'Mine', '/w', 'pipeline', 'x', 'x')",
            [],
        )
        .unwrap();
        let template = crate::pipeline_templates::builtins()
            .into_iter()
            .find(|t| t.id == "sync-server")
            .unwrap();
        crate::pipelines::set_config(
            &conn,
            "mine",
            &crate::pipeline_templates::Config::new(template, BTreeMap::new()),
        )
        .unwrap();
        set(&conn, sync_monitor::MUTES_SETTING, "{}");
        assert_eq!(migrate_sync(&conn, &dir).unwrap(), None);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM workstreams"), 1);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM settings WHERE key LIKE 'sync_monitor.%'"
            ),
            0
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn nothing_happens_without_old_settings_or_on_an_in_memory_database() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();
        assert_eq!(
            migrate_sync(&conn, Path::new("/nonexistent")).unwrap(),
            None
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM workstreams"), 0);
        assert_eq!(backup(&conn).unwrap(), None);
    }
}
