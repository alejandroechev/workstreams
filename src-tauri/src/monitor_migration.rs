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

/// One `pipeline_watches` row, as the migration reads it.
struct Watch {
    id: String,
    organization: String,
    project_name: String,
    definition_id: u64,
    name: String,
    mode: String,
    branches: String,
    schedule: Option<String>,
    triage: String,
    repo_override: Option<String>,
    ado_repo: Option<String>,
    notify_after: Option<String>,
    last_finished_at: Option<String>,
}

/// The old Pipelines dialog's settings and ledgers that went with it.
const ADO_SETTINGS: [&str; 2] = ["pipeline_triage_cap", "pipeline_digest_time"];
const ADO_DEAD_TABLES: [&str; 2] = ["pipeline_triage_starts", "pipeline_auto_starts"];
/// `pipeline_watches` columns that were configuration (the threads' now).
const ADO_CONFIG_COLUMNS: [&str; 6] = [
    "mode",
    "branches",
    "report_schedule",
    "triage",
    "repo_override",
    "auto_investigate",
];

/// The repository a watch's thread works in: its repo set by hand ("none":
/// none), else the first Workstreams repo matching the repo ADO says it builds.
fn watch_repo(conn: &Connection, watch: &Watch) -> Result<Option<String>, String> {
    match watch.repo_override.as_deref() {
        Some("none") => return Ok(None),
        Some(id) => {
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
                    [id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if exists {
                return Ok(Some(id.to_string()));
            }
        }
        None => {}
    }
    Ok(
        crate::pipeline_inbox::repos_matching(conn, watch.ado_repo.clone())?
            .into_iter()
            .next()
            .map(|r| r.id),
    )
}

/// The pipeline watches become ADO pipeline watch threads (US-10, C1): one
/// per watched pipeline, named after it, in topic "ADO pipelines", on the ADO
/// pipeline watch template with its link, branches, mode (`successes` and
/// `both` watched failures too, so they watch failures), report schedule
/// and triage setting, On an event, in Pipeline mode, with no phone notices
/// (pipelines never went to the phone). It works in the pipeline's first
/// linked repository (its own worktree of it is made at its first triage,
/// so this stays fast and offline), else in a folder of its own. A watch that
/// was `off` becomes a paused thread. A pipeline that already has an ADO
/// pipeline watch thread gets no other. The poller's state stays, as
/// `ado_pipelines` (the same ids, so the Inbox's runs, reports and triage
/// entries stay), with each thread taking only runs that finished after the
/// newest one the old watch had seen, and the report window going on where it
/// was; old triage entries point at their thread. Then the configuration
/// columns, the triage cap and its ledgers go, after the shared backup.
/// Returns the threads made.
pub fn migrate_ado(conn: &Connection, home: &Path) -> Result<Vec<String>, String> {
    if !table_exists(conn, "pipeline_watches")? {
        return Ok(vec![]);
    }
    // A fresh database made an empty one at start; one with rows means
    // something went wrong before, and a person should look.
    if table_exists(conn, "ado_pipelines")? {
        let empty: bool = conn
            .query_row("SELECT NOT EXISTS(SELECT 1 FROM ado_pipelines)", [], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())?;
        if !empty {
            return Err("Both pipeline_watches and a non-empty ado_pipelines exist; leaving them for a person to look at.".into());
        }
    }
    backup(conn)?;
    let columns: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('pipeline_watches')")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    let has = |c: &str| columns.iter().any(|x| x == c);
    let column = |c: &str, fallback: &str| {
        if has(c) {
            c.to_string()
        } else {
            fallback.to_string()
        }
    };
    let watches: Vec<Watch> = conn
        .prepare(&format!(
            "SELECT id, organization, project_name, definition_id, name, {}, {}, {}, {}, {}, {}, notify_after, last_finished_at
             FROM pipeline_watches ORDER BY name COLLATE NOCASE, id",
            column("mode", "'failures'"),
            column("branches", "'default'"),
            column("report_schedule", "NULL"),
            column("triage", "'off'"),
            column("repo_override", "NULL"),
            column("ado_repo", "NULL"),
        ))
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(Watch {
                    id: r.get(0)?,
                    organization: r.get(1)?,
                    project_name: r.get(2)?,
                    definition_id: r.get(3)?,
                    name: r.get(4)?,
                    mode: r.get(5)?,
                    branches: r.get(6)?,
                    schedule: r.get(7)?,
                    triage: r.get(8)?,
                    repo_override: r.get(9)?,
                    ado_repo: r.get(10)?,
                    notify_after: r.get(11)?,
                    last_finished_at: r.get(12)?,
                })
            })?
            .collect()
        })
        .map_err(|e| e.to_string())?;
    let has_thread: std::collections::HashSet<String> = crate::pipelines::pipelines(conn)?
        .into_iter()
        .filter(|p| {
            p.config
                .template
                .trigger
                .as_ref()
                .is_some_and(|t| t.event == crate::ado_monitor::SOURCE)
        })
        .filter_map(|p| p.config.trigger.map(|t| t.subject))
        .collect();
    let mut made = vec![];
    let mut subjects: Vec<(String, String)> = vec![];
    for watch in &watches {
        let link = crate::pipeline_inbox::pipeline_url(
            &watch.organization,
            &watch.project_name,
            watch.definition_id,
        );
        let subject =
            crate::pipeline_templates::normalize_subject(crate::ado_monitor::SOURCE, &link);
        subjects.push((watch.id.clone(), subject.clone()));
        if has_thread.contains(&subject) {
            continue;
        }
        let mode = crate::ado_monitor::Mode::parse(&watch.mode);
        let inputs = BTreeMap::from([
            ("pipeline".to_string(), link),
            (
                "branches".to_string(),
                crate::pipeline_inbox::BranchScope::parse(&watch.branches)
                    .unwrap_or(crate::pipeline_inbox::BranchScope::Default)
                    .as_str()
                    .to_string(),
            ),
            ("mode".to_string(), mode.as_str().to_string()),
            (
                "schedule".to_string(),
                crate::pipeline_digest::stored_schedule(watch.schedule.as_deref()).as_str(),
            ),
            (
                "triage".to_string(),
                if watch.triage == "on" { "on" } else { "off" }.to_string(),
            ),
        ]);
        let options = StartOptions {
            goal: format!("Watch the {} pipeline", watch.name),
            name: Some(watch.name.clone()),
            work_mode: Some("pipeline".into()),
            pipeline: Some(PipelineStart {
                template_id: crate::ado_monitor::TEMPLATE.into(),
                inputs,
                when: "event".into(),
                ..PipelineStart::default()
            }),
            ..StartOptions::default()
        };
        let started = match watch_repo(conn, watch)? {
            Some(project) => handoff::start_in_repository(conn, &options, &project)?,
            None => handoff::start_in_own_folder(conn, &options, home)?,
        };
        let id = started.workstream_id;
        let saved = crate::pipelines::pipeline(conn, &id)?
            .ok_or("The ADO pipeline watch thread has no pipeline.")?;
        let mut config = saved.config;
        // Pipelines never went to the phone: they don't now, until turned on.
        config.phone = "none".into();
        crate::pipelines::set_config(conn, &id, &config)?;
        if watch.mode == "off" {
            crate::pipeline_schedule::set_paused(conn, &id, true, crate::pipelines::now_ms())?;
        } else {
            // No replay: it takes only runs after the newest the watch had seen.
            let since = [
                watch.notify_after.as_deref(),
                watch.last_finished_at.as_deref(),
            ]
            .into_iter()
            .flatten()
            .filter_map(crate::pipeline_digest::parse_time)
            .max()
            .map(crate::pipeline_digest::stamp)
            .unwrap_or_else(|| crate::pipeline_digest::Clock::system().stamp());
            let branches = config.inputs.get("branches").cloned().unwrap_or_default();
            conn.execute(
                "INSERT OR REPLACE INTO ado_watchers (workstream_id, subject, config_key, since) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![id, subject, format!("{}|{branches}", mode.as_str()), since],
            )
            .map_err(|e| e.to_string())?;
        }
        conn.execute(
            "UPDATE pipeline_triages SET thread_id = ?2 WHERE watch_id = ?1",
            [&watch.id, &id],
        )
        .map_err(|e| e.to_string())?;
        made.push(id);
    }
    // The poller's state, under its own name, without the configuration.
    if table_exists(conn, "ado_pipelines")? {
        conn.execute_batch(
            "DROP INDEX IF EXISTS ado_pipelines_subject_idx; DROP TABLE ado_pipelines;",
        )
        .map_err(|e| e.to_string())?;
    }
    conn.execute_batch("ALTER TABLE pipeline_watches RENAME TO ado_pipelines;")
        .map_err(|e| e.to_string())?;
    if !has("subject") {
        conn.execute_batch("ALTER TABLE ado_pipelines ADD COLUMN subject TEXT;")
            .map_err(|e| e.to_string())?;
    }
    for (id, subject) in &subjects {
        conn.execute(
            "UPDATE ado_pipelines SET subject = ?2 WHERE id = ?1",
            [id, subject],
        )
        .map_err(|e| e.to_string())?;
    }
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS ado_pipelines_subject_idx ON ado_pipelines (subject);",
    )
    .map_err(|e| e.to_string())?;
    for column in ADO_CONFIG_COLUMNS.iter().filter(|c| has(c)) {
        conn.execute_batch(&format!("ALTER TABLE ado_pipelines DROP COLUMN {column};"))
            .map_err(|e| e.to_string())?;
    }
    for table in ADO_DEAD_TABLES {
        conn.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))
            .map_err(|e| e.to_string())?;
    }
    for key in ADO_SETTINGS {
        conn.execute("DELETE FROM settings WHERE key = ?1", [key])
            .map_err(|e| e.to_string())?;
    }
    Ok(made)
}

/// Every source's migration, at start: the sync server, then PR reviews, then
/// ADO pipelines. A failure is logged and leaves the old configuration for
/// the next start.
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
    match migrate_ado(conn, home) {
        Ok(made) if !made.is_empty() => eprintln!(
            "[monitors] the pipeline watches are now ADO pipeline watch threads: {}",
            made.join(", ")
        ),
        Ok(_) => {}
        Err(error) => eprintln!("[monitors] couldn't migrate the pipeline watches: {error}"),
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

    /// The Pipelines dialog's table as it was before ADO pipeline watch
    /// threads: four watches (a failure report with triage in a repo that
    /// matches, failures, successes, off), a report window, a run notified,
    /// a kept report and an old triage entry, the cap and its ledger.
    fn legacy_pipeline_watches(conn: &Connection) {
        // As on a database from before: its runs reference the watches.
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        conn.execute_batch(
            "CREATE TABLE pipeline_watches (
                id TEXT PRIMARY KEY, organization TEXT NOT NULL, project_id TEXT NOT NULL, project_name TEXT NOT NULL,
                definition_id INTEGER NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'failures',
                revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, notify_after TEXT NOT NULL,
                last_run_id INTEGER, last_run_number TEXT, last_result TEXT, last_finished_at TEXT, last_checked TEXT, error TEXT,
                ado_repo TEXT, repo_override TEXT, repo_backfilled INTEGER NOT NULL DEFAULT 0,
                branches TEXT NOT NULL DEFAULT 'default', default_branch TEXT, default_branch_checked INTEGER NOT NULL DEFAULT 0,
                default_branch_version INTEGER NOT NULL DEFAULT 0, digest_since TEXT, auto_investigate TEXT NOT NULL DEFAULT 'off',
                report_schedule TEXT, triage TEXT NOT NULL DEFAULT 'off', covered_back_to TEXT, covered_at TEXT,
                UNIQUE(organization COLLATE NOCASE, project_id COLLATE NOCASE, definition_id));
             CREATE TABLE pipeline_triage_starts (id TEXT PRIMARY KEY, at TEXT NOT NULL);
             INSERT INTO pipeline_triage_starts VALUES ('t0', 'x');
             INSERT INTO settings (key, value) VALUES ('pipeline_triage_cap', '7');
             INSERT INTO projects (id, name, directory, git_remote, created_at, updated_at) VALUES
                ('p-mc', 'media_components', '/code/mc', 'https://dev.azure.com/skype/SCC/_git/media_components', 'x', 'x');
             INSERT INTO pipeline_watches (id, organization, project_id, project_name, definition_id, name, mode, created_at, notify_after,
                last_finished_at, ado_repo, branches, default_branch, digest_since, report_schedule, triage, covered_back_to, covered_at) VALUES
                ('w-report', 'skype', 'guid', 'SCC', 32415, 'media_components_agency', 'failure_report', 'x', '2026-11-27T21:13:23.105Z',
                 '2026-12-23T18:00:00Z', '{\"id\":\"g\",\"kind\":\"azure\",\"organization\":\"skype\",\"project\":\"SCC\",\"name\":\"media_components\"}',
                 'default', 'main', '2026-12-23T19:20:20.918Z', 'hours:4', 'on', '2026-12-23T19:20:20.918Z', '2026-12-23T19:30:00.000Z'),
                ('w-fail', 'skype', 'guid', 'SCC', 33995, 'Agency NgcServer Update', 'failures', 'x', '2026-11-27T21:11:52.246Z',
                 '2026-12-23T17:00:00Z', NULL, 'all', 'master', NULL, 'days:1@09:00', 'off', NULL, NULL),
                ('w-both', 'skype', 'guid', 'SCC', 34000, 'Both', 'both', 'x', '2026-11-01T00:00:00.000Z',
                 NULL, NULL, 'default', 'main', NULL, NULL, 'off', NULL, NULL),
                ('w-off', 'skype', 'guid', 'SCC', 13548, 'Flake Detector', 'off', 'x', '2026-11-24T19:06:14.851Z',
                 NULL, NULL, 'default', 'master', NULL, NULL, 'off', NULL, NULL);
             INSERT INTO pipeline_events (id, watch_id, run_id, run_number, result, branch, trigger_label, finished_at, created_at)
                VALUES ('e1', 'w-fail', 5, '5', 'failed', 'main', 'CI', '2026-12-23T17:00:00Z', 'x');
             INSERT INTO pipeline_digests (id, watch_id, window_start, window_end, total, failed, newest_result, created_at)
                VALUES ('d1', 'w-report', 'a', 'b', 2, 1, 'failed', '2026-12-23T19:20:20.918Z');
             INSERT INTO pipeline_triages (id, watch_id, source, status, verdict, summary, session_id, report_json, in_inbox, started_at)
                VALUES ('t1', 'w-report', 'report', 'issue', 'ISSUE', 'broke', 's',
                '{\"id\":\"d0\",\"pipeline_id\":\"w-report\",\"pipeline_name\":\"media_components_agency\",\"project\":\"SCC\",\"organization\":\"skype\",\"repo\":null,\"window_start\":\"a\",\"window_end\":\"b\",\"total\":1,\"failed\":1,\"state\":\"still_failing\",\"runs\":[],\"is_read\":false,\"created_at\":\"b\",\"investigation\":null}',
                1, '2026-12-20T00:00:00.000Z');",
        )
        .unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    }

    fn input(conn: &Connection, ws: &str, key: &str) -> String {
        crate::pipelines::pipeline(conn, ws)
            .unwrap()
            .unwrap()
            .config
            .inputs[key]
            .clone()
    }

    /// AT-11 (ADO part): one thread per watch, its settings kept, the off one
    /// paused, the poller's state kept under its new name, no replay, the old
    /// configuration gone after the backup, and a second run changes nothing.
    #[test]
    fn the_pipeline_watches_become_ado_pipeline_watch_threads_and_nothing_replays() {
        let dir = temp_dir();
        let conn = file_db(&dir);
        legacy_pipeline_watches(&conn);
        let made = migrate_ado(&conn, &dir).unwrap();
        assert_eq!(made.len(), 4);
        let threads: Vec<(String, String, String, String, String, Option<String>)> = conn
            .prepare(
                "SELECT w.id, w.name, w.mode, t.name, w.directory, w.project_id FROM workstreams w
                 JOIN topics t ON t.id = w.topic_id ORDER BY w.name",
            )
            .unwrap()
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let named = |name: &str| threads.iter().find(|t| t.1 == name).unwrap().clone();
        for t in &threads {
            assert_eq!(
                (t.2.as_str(), t.3.as_str()),
                ("pipeline", "ADO pipelines"),
                "{}",
                t.1
            );
        }
        let report = named("media_components_agency");
        assert_eq!(
            (report.4.as_str(), report.5.as_deref()),
            ("/code/mc", Some("p-mc")),
            "its repo"
        );
        assert_eq!(input(&conn, &report.0, "mode"), "failure_report");
        assert_eq!(input(&conn, &report.0, "schedule"), "hours:4");
        assert_eq!(input(&conn, &report.0, "triage"), "on");
        assert_eq!(
            input(&conn, &report.0, "pipeline"),
            "https://dev.azure.com/skype/SCC/_build?definitionId=32415"
        );
        let failures = named("Agency NgcServer Update");
        assert!(
            failures
                .4
                .starts_with(&*dir.join("folders").to_string_lossy()),
            "no repo: its own folder"
        );
        assert_eq!(input(&conn, &failures.0, "mode"), "failures");
        assert_eq!(input(&conn, &failures.0, "branches"), "all");
        assert_eq!(input(&conn, &failures.0, "triage"), "off");
        assert_eq!(
            input(&conn, &named("Both").0, "mode"),
            "failures",
            "both watched failures too"
        );
        let flake = crate::pipelines::pipeline(&conn, &named("Flake Detector").0)
            .unwrap()
            .unwrap();
        assert!(flake.paused, "off: a paused thread");
        for t in &threads {
            let p = crate::pipelines::pipeline(&conn, &t.0).unwrap().unwrap();
            assert_eq!(p.config.template.id, "ado-pipeline-watch");
            assert_eq!(p.config.phone, "none");
            assert_eq!(p.config.trigger.as_ref().unwrap().source, "ado_run_failed");
        }
        // The poller's state, renamed, with the same ids and no configuration.
        assert!(!table_exists(&conn, "pipeline_watches").unwrap());
        let columns: Vec<String> = conn
            .prepare("SELECT name FROM pragma_table_info('ado_pipelines')")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        for gone in [
            "mode",
            "branches",
            "report_schedule",
            "triage",
            "repo_override",
            "auto_investigate",
        ] {
            assert!(!columns.iter().any(|c| c == gone), "{gone}");
        }
        let (subject, since): (String, String) = conn
            .query_row(
                "SELECT subject, digest_since FROM ado_pipelines WHERE id='w-report'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (subject.as_str(), since.as_str()),
            ("skype/scc/32415", "2026-12-23T19:20:20.918Z")
        );
        let watched_since: String = conn
            .query_row(
                "SELECT since FROM ado_watchers WHERE workstream_id=?1",
                [&failures.0],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            watched_since, "2026-12-23T17:00:00.000Z",
            "after the newest run the watch saw"
        );
        // The Inbox's entries stay, and the old triage points at its thread.
        assert_eq!(crate::pipeline_inbox::items(&conn).unwrap().len(), 1);
        assert_eq!(crate::pipeline_digest::digests(&conn).unwrap().len(), 1);
        let entry = &crate::pipeline_triage::entries(&conn).unwrap()[0];
        assert_eq!(entry.thread_id.as_deref(), Some(report.0.as_str()));
        assert_eq!(entry.pipeline_name, "media_components_agency");
        assert!(!table_exists(&conn, "pipeline_triage_starts").unwrap());
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM settings WHERE key = 'pipeline_triage_cap'"
            ),
            0
        );
        // The next poll's state: the paused thread is not watched; nothing replays.
        let watched = crate::ado_monitor::sync(&conn).unwrap();
        assert_eq!(watched.len(), 3);
        let runs = [crate::ado_monitor::tests::run(
            5,
            "failed",
            "2026-12-23T17:00:00Z",
        )];
        let target = crate::pipeline_inbox::targets(&conn)
            .unwrap()
            .into_iter()
            .find(|t| t.id == "w-fail")
            .unwrap();
        crate::pipeline_inbox::apply_runs_on(
            &conn,
            Path::new("/nonexistent"),
            &target,
            &runs,
            "2026-12-23",
            &mut vec![],
        )
        .unwrap();
        assert!(crate::pipelines::list(&conn, Some(&failures.0))
            .unwrap()
            .is_empty());
        // The backup has the old table; a second run changes nothing.
        let old = Connection::open(dir.join("ws.db.before-monitors.bak")).unwrap();
        assert_eq!(count(&old, "SELECT COUNT(*) FROM pipeline_watches"), 4);
        let before = count(&conn, "SELECT COUNT(*) FROM workstreams");
        assert_eq!(migrate_ado(&conn, &dir).unwrap(), Vec::<String>::new());
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM workstreams"), before);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// AT-11 on a copy of a real database (never the real one):
    /// `WS_MIGRATION_DB=<copy> cargo test --lib real_database_copy -- --ignored --nocapture`.
    /// Folders of their own go next to the copy.
    #[test]
    #[ignore]
    fn real_database_copy_migrates_once() {
        let path =
            std::env::var("WS_MIGRATION_DB").expect("WS_MIGRATION_DB = a copy of the database");
        let path = Path::new(&path);
        let home = path.parent().unwrap().join("home");
        let conn = crate::db::open_db(path).unwrap();
        let before = |conn: &Connection, sql: &str| {
            conn.query_row(sql, [], |r| r.get::<_, i64>(0))
                .unwrap_or(-1)
        };
        let inbox = |conn: &Connection| {
            [
                "SELECT COUNT(*) FROM pr_inbox_events",
                "SELECT COUNT(*) FROM pipeline_events",
                "SELECT COUNT(*) FROM pipeline_digests",
                "SELECT COUNT(*) FROM pipeline_triages WHERE in_inbox=1",
                "SELECT COUNT(*) FROM agent_messages",
                "SELECT COUNT(*) FROM sync_events",
            ]
            .map(|sql| before(conn, sql))
        };
        let entries = inbox(&conn);
        println!(
            "watches before: {}",
            before(&conn, "SELECT COUNT(*) FROM pipeline_watches")
        );
        migrate_all(&conn, &home);
        let threads: Vec<(String, String, String, String)> = conn
            .prepare(
                "SELECT t.name, w.name, w.directory, p.config_json FROM workstreams w JOIN topics t ON t.id = w.topic_id
                 JOIN pipelines p ON p.workstream_id = w.id WHERE t.name IN ('ADO pipelines', 'PR reviews', 'Sync server')
                 ORDER BY t.name, w.name",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        for (topic, name, dir, config) in &threads {
            let config: serde_json::Value = serde_json::from_str(config).unwrap();
            let inputs = &config["inputs"];
            let paused: bool = conn
                .query_row(
                    "SELECT p.paused FROM pipelines p JOIN workstreams w ON w.id = p.workstream_id WHERE w.name = ?1",
                    [name],
                    |r| r.get(0),
                )
                .unwrap();
            println!(
                "{topic} | {name} | mode={} branches={} schedule={} triage={} watch={} mutes={} phone={} paused={paused} | {dir}",
                inputs["mode"], inputs["branches"], inputs["schedule"], inputs["triage"], inputs["watch"],
                config["mutes"].as_object().map_or(0, |m| m.len()), config["phone"]
            );
        }
        let gone: Vec<&str> = [
            "pipeline_watches",
            "pr_inbox_config",
            "pr_inbox_mutes",
            "pipeline_triage_starts",
            "pipeline_auto_starts",
        ]
        .into_iter()
        .filter(|t| table_exists(&conn, t).unwrap())
        .collect();
        println!("old tables left: {gone:?}");
        println!(
            "settings left: {}",
            before(&conn, "SELECT COUNT(*) FROM settings WHERE key LIKE 'sync_monitor.%' OR key IN ('pipeline_triage_cap', 'pipeline_digest_time')")
        );
        println!("inbox entries before {entries:?} after {:?}", inbox(&conn));
        assert_eq!(entries, inbox(&conn), "Inbox entries stay");
        let count_threads = |conn: &Connection| before(conn, "SELECT COUNT(*) FROM pipelines");
        let made = count_threads(&conn);
        migrate_all(&conn, &home);
        assert_eq!(count_threads(&conn), made, "a second run changes nothing");
        // The first poll after it: the state the poller would use.
        let watched = crate::ado_monitor::sync(&conn).unwrap();
        println!("ADO threads watching: {}", watched.len());
        for t in crate::pipeline_inbox::targets(&conn).unwrap() {
            println!("target {} report_since={:?}", t.subject, t.fingerprint());
        }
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
        assert_eq!(
            migrate_ado(&conn, Path::new("/nonexistent")).unwrap(),
            Vec::<String>::new()
        );
    }
}
