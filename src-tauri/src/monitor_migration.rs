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

fn table_exists(conn: &Connection, table: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

/// One `pr_inbox_config` row, with its repository's name.
struct PrRepo {
    project_id: String,
    name: String,
    enabled: bool,
    mode: String,
}

/// The PR inbox's repos become PR reviews threads (US-10, C1): one per
/// enabled repo, named after it, in topic "PR reviews", on the PR reviews
/// template (its repository and watch mode as inputs), On an event, in
/// Pipeline mode, working in the repository itself (it never runs an agent,
/// so it needs no folder of its own), with no phone notices (PR events never
/// went to the phone; the thread's settings turn them on). The global mutes (ADR 036: every repo)
/// go into every thread's settings, until lifted there. The poller's state
/// per repo moves to `pr_inbox_state`; `pr_inbox_seen` and
/// `pr_inbox_baselines` stay as they are (keyed by repo, ADO source and
/// account, not by configuration), so nothing seen before is announced
/// again. Then `pr_inbox_config` and `pr_inbox_mutes` go, after the shared
/// backup. A repo that already has a PR reviews thread gets no other. Returns
/// the threads made.
pub fn migrate_pr(conn: &Connection) -> Result<Vec<String>, String> {
    if !table_exists(conn, "pr_inbox_config")? {
        return Ok(vec![]);
    }
    backup(conn)?;
    let repos: Vec<PrRepo> = conn
        .prepare(
            "SELECT c.project_id, p.name, c.enabled, c.watch_mode FROM pr_inbox_config c
             JOIN projects p ON p.id = c.project_id ORDER BY p.name",
        )
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(PrRepo {
                    project_id: r.get(0)?,
                    name: r.get(1)?,
                    enabled: r.get(2)?,
                    mode: r.get(3)?,
                })
            })?
            .collect()
        })
        .map_err(|e| e.to_string())?;
    let mutes: BTreeMap<String, i64> = if table_exists(conn, "pr_inbox_mutes")? {
        conn.prepare("SELECT kind, subject, outcome FROM pr_inbox_mutes")
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(crate::pr_inbox::mute_key(
                        &r.get::<_, String>(0)?,
                        &r.get::<_, String>(1)?,
                        &r.get::<_, String>(2)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()
            })
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|key| (key, crate::pipeline_templates::FOREVER))
            .collect()
    } else {
        BTreeMap::new()
    };
    conn.execute(
        "INSERT OR IGNORE INTO pr_inbox_state (project_id, current_identity, current_source, last_checked, error)
         SELECT project_id, current_identity, current_source, last_checked, error FROM pr_inbox_config",
        [],
    )
    .map_err(|e| e.to_string())?;
    let has_thread: std::collections::HashSet<String> = crate::pipelines::pipelines(conn)?
        .into_iter()
        .filter(|p| {
            p.config
                .template
                .trigger
                .as_ref()
                .is_some_and(|t| t.event == crate::pr_inbox::SOURCE)
        })
        .filter_map(|p| p.config.trigger.map(|t| t.subject))
        .collect();
    let mut made = vec![];
    for repo in repos
        .iter()
        .filter(|r| r.enabled && r.mode != "off" && !has_thread.contains(&r.project_id))
    {
        let inputs = BTreeMap::from([
            ("repository".to_string(), repo.project_id.clone()),
            ("watch".to_string(), repo.mode.clone()),
        ]);
        let started = handoff::start_in_repository(
            conn,
            &StartOptions {
                goal: format!("Watch the pull requests in {}", repo.name),
                name: Some(repo.name.clone()),
                work_mode: Some("pipeline".into()),
                pipeline: Some(PipelineStart {
                    template_id: "pr-reviews".into(),
                    inputs,
                    when: "event".into(),
                    ..PipelineStart::default()
                }),
                ..StartOptions::default()
            },
            &repo.project_id,
        )?;
        let saved = crate::pipelines::pipeline(conn, &started.workstream_id)?
            .ok_or("The PR reviews thread has no pipeline.")?;
        let mut config = saved.config;
        config.mutes = mutes.clone();
        // PR events never went to the phone: they don't now, until turned on.
        config.phone = "none".into();
        crate::pipelines::set_config(conn, &started.workstream_id, &config)?;
        made.push(started.workstream_id);
    }
    conn.execute_batch("DROP TABLE pr_inbox_config; DROP TABLE IF EXISTS pr_inbox_mutes;")
        .map_err(|e| e.to_string())?;
    Ok(made)
}

/// Every source's migration, at start (sync server, then PR reviews; ADO
/// pipelines follow in a later phase). A failure is logged and leaves the old
/// configuration for the next start.
pub fn migrate_all(conn: &Connection, home: &Path) {
    match migrate_sync(conn, home) {
        Ok(Some(id)) => eprintln!("[monitors] the sync monitor is now the Sync server thread {id}"),
        Ok(None) => {}
        Err(error) => eprintln!("[monitors] couldn't migrate the sync monitor: {error}"),
    }
    match migrate_pr(conn) {
        Ok(made) if !made.is_empty() => eprintln!(
            "[monitors] the PR inbox's repos are now PR reviews threads: {}",
            made.join(", ")
        ),
        Ok(_) => {}
        Err(error) => eprintln!("[monitors] couldn't migrate the PR inbox: {error}"),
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

    /// The PR inbox's tables as they were before PR reviews threads, with
    /// two repos watched (one of each mode), one off, and two global mutes.
    fn legacy_pr_inbox(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE pr_inbox_config (
                project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
                enabled INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
                current_identity TEXT, current_source TEXT, last_checked TEXT, error TEXT,
                watch_mode TEXT NOT NULL DEFAULT 'reviewer');
             CREATE TABLE pr_inbox_mutes (kind TEXT NOT NULL, subject TEXT NOT NULL COLLATE NOCASE,
                outcome TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, PRIMARY KEY (kind, subject, outcome));
             INSERT INTO projects (id, name, directory, git_remote, created_at, updated_at) VALUES
                ('p-a', 'Alpha', '/code/alpha', 'https://dev.azure.com/o/p/_git/alpha', 'x', 'x'),
                ('p-b', 'Beta', '/code/beta', 'https://dev.azure.com/o/p/_git/beta', 'x', 'x'),
                ('p-c', 'Gamma', '/code/gamma', 'https://dev.azure.com/o/p/_git/gamma', 'x', 'x');
             INSERT INTO pr_inbox_config VALUES
                ('p-a', 1, 3, 'me', 'https://dev.azure.com/o/p/_git/alpha/pullrequest/0', '2026-12-01T10:00:00.000Z', NULL, 'both'),
                ('p-b', 1, 1, 'me', 'https://dev.azure.com/o/p/_git/beta/pullrequest/0', '2026-12-01T10:00:00.000Z', 'ADO said no', 'reviewer'),
                ('p-c', 0, 1, 'me', 'https://dev.azure.com/o/p/_git/gamma/pullrequest/0', NULL, NULL, 'off');
             INSERT INTO pr_inbox_mutes VALUES
                ('policy', 'Comment requirements', 'approved', 'x'),
                ('vote', 'Ana', '10', 'x');
             INSERT INTO pr_inbox_baselines VALUES
                ('p-a', 'https://dev.azure.com/o/p/_git/alpha/pullrequest/0', 'me', 'reviewer'),
                ('p-a', 'https://dev.azure.com/o/p/_git/alpha/pullrequest/0', 'me', 'author');
             INSERT INTO pr_inbox_seen (id, project_id, source, identity, pr_id, title, author, url, notified, discovered_at, role, pr_status, deep_synced, comment_watermark)
                VALUES ('s1', 'p-a', 'https://dev.azure.com/o/p/_git/alpha/pullrequest/0', 'me', 7, 'Fix', 'Ana',
                        'https://dev.azure.com/o/p/_git/alpha/pullrequest/7', 1, 'x', 'reviewer', 'active', 1, '2026-12-01T09:00:00Z');
             INSERT INTO pr_inbox_events (id, project_id, source, identity, pr_id, kind, title, author, summary, url, created_at, dedupe_key, subject, outcome)
                VALUES ('e1', 'p-a', 'https://dev.azure.com/o/p/_git/alpha/pullrequest/0', 'me', 7, 'comment', 'Fix', 'Ana',
                        'Ana commented: hi', 'https://dev.azure.com/o/p/_git/alpha/pullrequest/7', '2026-12-01T09:00:00Z', '1:1', 'Ana', '');",
        )
        .unwrap();
    }

    #[test]
    fn the_pr_inbox_repos_become_pr_reviews_threads_with_the_mutes_and_nothing_replays() {
        let dir = temp_dir();
        let conn = file_db(&dir);
        legacy_pr_inbox(&conn);
        let made = migrate_pr(&conn).unwrap();
        assert_eq!(made.len(), 2, "the repo that was off gets no thread");
        let threads: Vec<(String, String, String, String, String)> = conn
            .prepare(
                "SELECT w.name, w.mode, t.name, w.directory, COALESCE(w.project_id, '') FROM workstreams w
                 JOIN topics t ON t.id = w.topic_id ORDER BY w.name",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            threads,
            [
                (
                    "Alpha".into(),
                    "pipeline".into(),
                    "PR reviews".into(),
                    "/code/alpha".into(),
                    "p-a".into()
                ),
                (
                    "Beta".into(),
                    "pipeline".into(),
                    "PR reviews".into(),
                    "/code/beta".into(),
                    "p-b".into()
                ),
            ]
        );
        let all_mutes = BTreeMap::from([
            (
                "policy:Comment requirements:approved".to_string(),
                crate::pipeline_templates::FOREVER,
            ),
            (
                "vote:Ana:10".to_string(),
                crate::pipeline_templates::FOREVER,
            ),
        ]);
        for id in &made {
            let p = crate::pipelines::pipeline(&conn, id).unwrap().unwrap();
            assert_eq!(p.config.template.id, "pr-reviews");
            assert_eq!(
                p.config.mutes, all_mutes,
                "the global mutes, in every thread"
            );
            assert_eq!(p.config.phone, "none", "the Inbox only, as before");
            assert!(!p.paused);
        }
        let watched: Vec<(String, String)> = crate::pr_inbox::targets(&conn)
            .unwrap()
            .into_iter()
            .map(|t| (t.project_id, t.mode.as_str().to_string()))
            .collect();
        assert_eq!(
            watched,
            [
                ("p-a".into(), "both".into()),
                ("p-b".into(), "reviewer".into())
            ]
        );
        for table in ["pr_inbox_config", "pr_inbox_mutes"] {
            assert!(!table_exists(&conn, table).unwrap(), "{table} is gone");
        }
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM pr_inbox_state"), 3);
        // The Inbox keeps its entries, listed as before.
        let snapshot = crate::pr_inbox::snapshot(&conn).unwrap();
        assert_eq!(snapshot.items.len(), 1);
        let beta = snapshot
            .repos
            .iter()
            .find(|r| r.project_id == "p-b")
            .unwrap();
        assert_eq!(beta.error.as_deref(), Some("ADO said no"));
        let gamma = snapshot
            .repos
            .iter()
            .find(|r| r.project_id == "p-c")
            .unwrap();
        assert!(!gamma.enabled, "polled before, watched by no thread now");
        // The first poll after it announces nothing it had seen: PR 7 has its
        // baseline, its watermark and its deep sync.
        let alpha = crate::pr_inbox::targets(&conn).unwrap().remove(0);
        let mut conn = conn;
        let found = crate::pr_inbox::apply_snapshot(
            &mut conn,
            &alpha,
            "me",
            &[crate::pr_inbox::WatchedPr {
                id: 7,
                title: "Fix".into(),
                author: "Ana".into(),
                role: crate::pr_inbox::PrRole::Reviewer,
                status: "active".into(),
                deep: None,
            }],
        )
        .unwrap();
        assert_eq!(found, []);
        let old = Connection::open(dir.join("ws.db.before-monitors.bak")).unwrap();
        assert_eq!(count(&old, "SELECT COUNT(*) FROM pr_inbox_config"), 3);
        assert_eq!(count(&old, "SELECT COUNT(*) FROM pr_inbox_mutes"), 2);
        let before = count(&conn, "SELECT COUNT(*) FROM workstreams");
        assert_eq!(
            migrate_pr(&conn).unwrap(),
            Vec::<String>::new(),
            "a second run is a no-op"
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM workstreams"), before);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_repo_with_a_pr_reviews_thread_already_gets_no_other() {
        let dir = temp_dir();
        let conn = file_db(&dir);
        legacy_pr_inbox(&conn);
        conn.execute(
            "INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES ('mine', 'Mine', '/w', 'pipeline', 'x', 'x')",
            [],
        )
        .unwrap();
        let template = crate::pipeline_templates::builtins()
            .into_iter()
            .find(|t| t.id == "pr-reviews")
            .unwrap();
        crate::pipelines::set_config(
            &conn,
            "mine",
            &crate::pipeline_templates::Config::new(
                template,
                BTreeMap::from([("repository".to_string(), "p-a".to_string())]),
            ),
        )
        .unwrap();
        let made = migrate_pr(&conn).unwrap();
        assert_eq!(made.len(), 1);
        let p = crate::pipelines::pipeline(&conn, "mine").unwrap().unwrap();
        assert!(
            p.config.mutes.is_empty(),
            "a thread of its own is left as it is"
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
        assert_eq!(migrate_pr(&conn).unwrap(), Vec::<String>::new());
    }
}
