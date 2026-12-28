//! Moving the app-wide monitors into Pipeline threads on first start
//! (monitors as pipelines, US-10, C1). Each source's step backs the database
//! up first (one backup per app run, shared by every source's step), then
//! makes its threads and deletes its old configuration in one transaction: an
//! app closed partway starts that source over, and running it again changes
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

/// A point the app could be closed at, for the tests that do.
fn checkpoint(_name: &str) {
    #[cfg(test)]
    tests::reached(_name);
}

fn setting(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
        r.get(0)
    })
    .optional()
    .map_err(|e| e.to_string())
}

/// `work` in one transaction; when it fails, the folders it made for threads
/// go too (only empty ones: nothing written is ever deleted).
fn all_or_nothing<T>(
    conn: &Connection,
    work: impl FnOnce(&mut Vec<String>) -> Result<T, String>,
) -> Result<T, String> {
    let mut folders = vec![];
    let done = crate::db::atomic(conn, || work(&mut folders));
    if done.is_err() {
        for folder in folders {
            let _ = std::fs::remove_dir(folder);
        }
    }
    done
}

/// Set once the sync monitor has become a thread, or there was none: a thread
/// deleted or archived later never comes back.
const SYNC_DONE: &str = "monitors.sync_migrated";

/// What the sync monitor kept in settings, when it kept anything.
#[derive(Default)]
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
/// then the `sync_monitor.*` settings go. A server watched with no key (ADR
/// 040: only its `/health`) gets one too. With a Sync server thread already
/// there, the old settings just go. Done once per database. Returns the
/// thread it made.
pub fn migrate_sync(conn: &Connection, home: &Path) -> Result<Option<String>, String> {
    if setting(conn, SYNC_DONE)?.is_some() {
        return Ok(None);
    }
    let old = sync_settings(conn)?;
    let watched = old.is_some() || sync_monitor::server_url(conn)?.is_some();
    if watched {
        backup(conn)?;
    }
    all_or_nothing(conn, |folders| {
        let made = if watched && sync_monitor::thread(conn)?.is_none() {
            let old = old.unwrap_or_default();
            Some(make_sync_thread(conn, home, old, folders)?)
        } else {
            None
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
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, '1')",
            [SYNC_DONE],
        )
        .map_err(|e| e.to_string())?;
        Ok(made)
    })
}

fn make_sync_thread(
    conn: &Connection,
    home: &Path,
    old: SyncSettings,
    folders: &mut Vec<String>,
) -> Result<String, String> {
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
    folders.push(started.directory.clone());
    let saved = crate::pipelines::pipeline(conn, &started.workstream_id)?
        .ok_or("The Sync server thread has no pipeline.")?;
    let mut config = saved.config;
    checkpoint("sync thread made");
    config.mutes = old.mutes;
    config.thresholds = old.thresholds;
    crate::pipelines::set_config(conn, &started.workstream_id, &config)?;
    checkpoint("sync settings saved");
    Ok(started.workstream_id)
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
    all_or_nothing(conn, |_| migrate_pr_in(conn))
}

fn migrate_pr_in(conn: &Connection) -> Result<Vec<String>, String> {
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
        checkpoint("pr thread made");
        config.mutes = mutes.clone();
        // PR events never went to the phone: they don't now, until turned on.
        config.phone = "none".into();
        crate::pipelines::set_config(conn, &started.workstream_id, &config)?;
        made.push(started.workstream_id);
        // It goes on watching what the old inbox did, from where that was.
        conn.execute(
            "UPDATE pr_watchers SET reviewer_since = NULL, author_since = NULL WHERE workstream_id = ?1",
            [made.last()],
        )
        .map_err(|e| e.to_string())?;
        checkpoint("pr settings saved");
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
        if has_shared_reports(conn)? {
            backup(conn)?;
            crate::db::atomic(conn, || adopt_report_state(conn))?;
        }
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
    all_or_nothing(conn, |folders| migrate_ado_in(conn, home, folders))
}

fn columns_of(conn: &Connection, table: &str) -> Result<Vec<String>, String> {
    conn.prepare("SELECT name FROM pragma_table_info(?1)")
        .and_then(|mut s| s.query_map([table], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())
}

/// Set while a conversion an older build left half done starts over: its
/// threads may lack settings, so the migration sets them again.
const ADO_RESTARTED: &str = "monitors.ado_restarted";

/// Takes a conversion to `ado_pipelines` that stopped after the rename (only a
/// build from before it was one transaction could) back to the old pipeline
/// watches, so the migration starts it over. The configuration columns still
/// there tell.
pub fn undo_half_conversion(conn: &Connection) -> Result<(), String> {
    let columns = columns_of(conn, "ado_pipelines")?;
    let has = |c: &str| columns.iter().any(|x| x == c);
    if table_exists(conn, "pipeline_watches")? || !ADO_CONFIG_COLUMNS.iter().any(|c| has(c)) {
        return Ok(());
    }
    crate::db::atomic(conn, || {
        let mut sql = String::from("DROP INDEX IF EXISTS ado_pipelines_subject_idx;");
        if has("subject") {
            sql.push_str("ALTER TABLE ado_pipelines DROP COLUMN subject;");
        }
        sql.push_str("ALTER TABLE ado_pipelines RENAME TO pipeline_watches;");
        conn.execute_batch(&sql).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, '1')",
            [ADO_RESTARTED],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
}

/// Gives every pipeline's state its subject in the one form its threads use
/// (they were saved as typed once). Runs before the index on it is made.
pub fn settle_subjects(conn: &Connection) -> Result<(), String> {
    let rows: Vec<(String, String)> = conn
        .prepare("SELECT id, subject FROM ado_pipelines WHERE subject IS NOT NULL")
        .and_then(|mut s| s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .map_err(|e| e.to_string())?;
    for (id, subject) in rows {
        let settled =
            crate::pipeline_templates::normalize_subject(crate::ado_monitor::SOURCE, &subject);
        if settled != subject {
            conn.execute(
                "UPDATE OR IGNORE ado_pipelines SET subject = ?2 WHERE id = ?1",
                [id, settled],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Whether report state is still kept per pipeline, not per thread.
fn has_shared_reports(conn: &Connection) -> Result<bool, String> {
    Ok(columns_of(conn, "ado_pipelines")?
        .iter()
        .any(|c| c == "digest_since")
        || columns_of(conn, "pipeline_digest_runs")?
            .iter()
            .any(|c| c == "digest_id"))
}

/// Each pipeline's report state becomes its failure-report threads': the open
/// window goes on where it was, with the runs kept for it, and what was
/// reported stays reported. Runs older than the window (but for one seen
/// late) are behind the thread's no-replay point: the old record of reported
/// runs kept 14 days only. Each report keeps its runs (`pipeline_digest_members`).
fn adopt_report_state(conn: &Connection) -> Result<(), String> {
    use crate::pipeline_digest::{parse_time, stamp};
    let run = |sql: &str| conn.execute_batch(sql).map_err(|e| e.to_string());
    let kept = columns_of(conn, "pipeline_digest_runs")?
        .iter()
        .any(|c| c == "digest_id");
    let windowed = columns_of(conn, "ado_pipelines")?
        .iter()
        .any(|c| c == "digest_since");
    let consumed = table_exists(conn, "pipeline_digest_consumed")?;
    let watched: Vec<(String, String)> = conn
        .prepare(
            "SELECT w.workstream_id, p.id FROM ado_watchers w JOIN ado_pipelines p ON p.subject = w.subject
             WHERE w.config_key LIKE 'failure_report|%' AND w.report_since IS NULL",
        )
        .and_then(|mut s| s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .map_err(|e| e.to_string())?;
    let time = |sql: &str, id: &str| -> Result<Option<chrono::DateTime<chrono::Utc>>, String> {
        conn.query_row(sql, [id], |r| r.get::<_, Option<String>>(0))
            .map(|t| t.as_deref().and_then(parse_time))
            .map_err(|e| e.to_string())
    };
    for (thread, pipeline) in &watched {
        let window = if windowed {
            time(
                "SELECT digest_since FROM ado_pipelines WHERE id = ?1",
                pipeline,
            )?
        } else {
            None
        }
        .unwrap_or_else(chrono::Utc::now);
        // A run seen just after the last report, which it finished before. An
        // older one was reported: its record expired (after 14 days), and a
        // later check kept it again.
        let day_before = window - chrono::Duration::days(1);
        let waiting: Option<chrono::DateTime<chrono::Utc>> = if kept {
            conn.prepare("SELECT finished_at FROM pipeline_digest_runs WHERE watch_id = ?1 AND digest_id IS NULL")
                .and_then(|mut s| {
                    s.query_map([pipeline], |r| r.get::<_, String>(0))?
                        .collect::<Result<Vec<_>, _>>()
                })
                .map_err(|e| e.to_string())?
                .iter()
                .filter_map(|at| parse_time(at))
                .filter(|at| *at >= day_before)
                .min()
        } else {
            None
        };
        // Just before the oldest run still waiting, when that is earlier.
        let floor = waiting
            .map(|at| at - chrono::Duration::milliseconds(1))
            .map_or(window, |at| at.min(window));
        let quiet = time(
            "SELECT notify_after FROM ado_pipelines WHERE id = ?1",
            pipeline,
        )?;
        conn.execute(
            "UPDATE ado_watchers SET since = ?2, report_since = ?3 WHERE workstream_id = ?1",
            [
                thread,
                &stamp(quiet.map_or(floor, |quiet| quiet.max(floor))),
                &stamp(window),
            ],
        )
        .map_err(|e| e.to_string())?;
        if consumed {
            conn.execute(
                "INSERT OR IGNORE INTO ado_report_consumed (workstream_id, run_id, finished_at)
                 SELECT ?1, run_id, finished_at FROM pipeline_digest_consumed WHERE watch_id = ?2",
                [thread, pipeline],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    if kept {
        run(
            "INSERT OR IGNORE INTO pipeline_digest_members
               (digest_id, watch_id, run_id, run_number, result, branch, trigger_label, finished_at, commit_sha, step, step_state)
               SELECT digest_id, watch_id, run_id, run_number, result, branch, trigger_label, finished_at, commit_sha, step, step_state
               FROM pipeline_digest_runs
               WHERE digest_id IS NOT NULL AND digest_id <> 'dropped';
             DROP TRIGGER IF EXISTS pipeline_digest_runs_consumed;
             ALTER TABLE pipeline_digest_runs DROP COLUMN digest_id;",
        )?;
        checkpoint("ado reports moved");
    }
    run("DROP TABLE IF EXISTS pipeline_digest_consumed;")?;
    if windowed {
        run("ALTER TABLE ado_pipelines DROP COLUMN digest_since;")?;
    }
    let pipelines: Vec<String> = conn
        .prepare("SELECT id FROM ado_pipelines")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    for id in pipelines {
        crate::pipeline_digest::drop_unwanted(conn, &id)?;
    }
    Ok(())
}

fn migrate_ado_in(
    conn: &Connection,
    home: &Path,
    folders: &mut Vec<String>,
) -> Result<Vec<String>, String> {
    let columns = columns_of(conn, "pipeline_watches")?;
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
    let threads: HashMap<String, String> = crate::pipelines::pipelines(conn)?
        .into_iter()
        .filter(|p| {
            p.config
                .template
                .trigger
                .as_ref()
                .is_some_and(|t| t.event == crate::ado_monitor::SOURCE)
        })
        .filter_map(|p| {
            let id = p.workstream_id;
            p.config.trigger.map(|t| (t.subject, id))
        })
        .collect();
    let restarted = setting(conn, ADO_RESTARTED)?.is_some();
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
        let existing = threads.get(&subject);
        if existing.is_some() && !restarted {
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
        // What the watch still says; the rest is in the thread already.
        let mut said = inputs.clone();
        for (input, column) in [
            ("mode", "mode"),
            ("branches", "branches"),
            ("schedule", "report_schedule"),
            ("triage", "triage"),
        ] {
            if !has(column) {
                said.remove(input);
            }
        }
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
        let id = match existing {
            Some(id) => id.clone(),
            None => match watch_repo(conn, watch)? {
                Some(project) => {
                    handoff::start_in_repository(conn, &options, &project)?.workstream_id
                }
                None => {
                    let started = handoff::start_in_own_folder(conn, &options, home)?;
                    folders.push(started.directory.clone());
                    started.workstream_id
                }
            },
        };
        let saved = crate::pipelines::pipeline(conn, &id)?
            .ok_or("The ADO pipeline watch thread has no pipeline.")?;
        let mut config = saved.config;
        checkpoint("ado thread made");
        // Pipelines never went to the phone: they don't now, until turned on.
        config.phone = "none".into();
        config.inputs.extend(said);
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
            let input = |id: &str| config.inputs.get(id).map(String::as_str).unwrap_or("");
            let mode = crate::ado_monitor::Mode::parse(input("mode"));
            conn.execute(
                "INSERT OR REPLACE INTO ado_watchers (workstream_id, subject, config_key, since) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![id, subject, format!("{}|{}", mode.as_str(), input("branches")), since],
            )
            .map_err(|e| e.to_string())?;
        }
        conn.execute(
            "UPDATE pipeline_triages SET thread_id = ?2 WHERE watch_id = ?1",
            [&watch.id, &id],
        )
        .map_err(|e| e.to_string())?;
        made.push(id);
        checkpoint("ado settings saved");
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
    checkpoint("ado table renamed");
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
        checkpoint("ado subject filled");
    }
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS ado_pipelines_subject_idx ON ado_pipelines (subject);",
    )
    .map_err(|e| e.to_string())?;
    for column in ADO_CONFIG_COLUMNS.iter().filter(|c| has(c)) {
        conn.execute_batch(&format!("ALTER TABLE ado_pipelines DROP COLUMN {column};"))
            .map_err(|e| e.to_string())?;
        checkpoint("ado column dropped");
    }
    adopt_report_state(conn)?;
    for table in ADO_DEAD_TABLES {
        conn.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))
            .map_err(|e| e.to_string())?;
    }
    for key in ADO_SETTINGS.into_iter().chain([ADO_RESTARTED]) {
        conn.execute("DELETE FROM settings WHERE key = ?1", [key])
            .map_err(|e| e.to_string())?;
    }
    Ok(made)
}

/// Every source's migration, at start: the sync server, then PR reviews, then
/// ADO pipelines, each on its own. A failure leaves the old configuration for
/// the next start, and the Inbox says so until then.
pub fn migrate_all(conn: &Connection, home: &Path) {
    let done: [(&str, Result<Vec<String>, String>); 3] = [
        (
            "Sync server",
            migrate_sync(conn, home).map(|id| id.into_iter().collect()),
        ),
        ("PR reviews", migrate_pr(conn)),
        ("ADO pipelines", migrate_ado(conn, home)),
    ];
    for (source, result) in done {
        let problem = match result {
            Ok(made) => {
                if !made.is_empty() {
                    eprintln!("[monitors] {source}: now threads: {}", made.join(", "));
                }
                None
            }
            Err(error) => {
                eprintln!("[monitors] {source}: couldn't become threads: {error}");
                Some(format!("Couldn't be moved to threads, so nothing is checked. Your settings are kept, and Workstreams tries again when it next starts. ({error})"))
            }
        };
        crate::pr_inbox::note_problem(conn, source, "migration", problem.as_deref());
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

    type Hook = Box<dyn FnMut(&str)>;
    thread_local! {
        static HOOK: std::cell::RefCell<Option<Hook>> = const { std::cell::RefCell::new(None) };
    }

    pub(super) fn reached(name: &str) {
        HOOK.with(|hook| {
            if let Some(hook) = hook.borrow_mut().as_mut() {
                hook(name);
            }
        });
    }

    /// A database from before monitor threads, with all three monitors set up.
    fn legacy_db(dir: &Path) -> Connection {
        let conn = file_db(dir);
        legacy_pr_inbox(&conn);
        legacy_pipeline_watches(&conn);
        set(&conn, sync_monitor::KEY_SETTING, "k-123");
        set(
            &conn,
            sync_monitor::MUTES_SETTING,
            r#"{"doc_size": 4102444800000}"#,
        );
        set(
            &conn,
            sync_monitor::THRESHOLDS_SETTING,
            r#"{"cpuPercent": 90}"#,
        );
        conn
    }

    /// Everything the migration makes or keeps, without ids it draws and folders.
    fn outcome(conn: &Connection) -> Vec<String> {
        let rows = |sql: &str| -> Vec<String> {
            conn.prepare(sql)
                .unwrap()
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        let mut all = rows(
            "SELECT t.name || '|' || w.name || '|' || w.mode || '|' || p.paused || '|' || p.config_json
             FROM workstreams w JOIN topics t ON t.id = w.topic_id JOIN pipelines p ON p.workstream_id = w.id ORDER BY 1",
        );
        all.extend(rows("SELECT 'ws|' || COUNT(*) FROM workstreams"));
        all.extend(rows("SELECT 'tiles|' || COUNT(*) FROM tiles"));
        all.extend(rows(
            "SELECT 'column|' || name FROM pragma_table_info('ado_pipelines') ORDER BY 1",
        ));
        all.extend(rows("SELECT 'pipeline|' || id || '|' || COALESCE(subject, 'none') || '|' || notify_after || '|' || COALESCE(covered_back_to, '-') FROM ado_pipelines ORDER BY 1"));
        all.extend(rows("SELECT 'watcher|' || w.name || '|' || a.subject || '|' || a.config_key || '|' || (CASE WHEN a.since > '2026-12-24' THEN 'now' ELSE a.since END)
             FROM ado_watchers a JOIN workstreams w ON w.id = a.workstream_id ORDER BY 1"));
        all.extend(rows("SELECT 'window|' || w.name || '|' || a.report_since || '|' || a.since FROM ado_watchers a JOIN workstreams w ON w.id = a.workstream_id WHERE a.report_since IS NOT NULL"));
        all.extend(rows("SELECT 'reported|' || w.name || '|' || c.run_id FROM ado_report_consumed c JOIN workstreams w ON w.id = c.workstream_id ORDER BY 1"));
        all.extend(rows(
            "SELECT 'kept|' || run_id FROM pipeline_digest_runs ORDER BY 1",
        ));
        all.extend(rows("SELECT 'member|' || digest_id || '|' || run_id FROM pipeline_digest_members ORDER BY 1"));
        all.extend(rows("SELECT 'triage|' || t.id || '|' || w.name FROM pipeline_triages t JOIN workstreams w ON w.id = t.thread_id"));
        all.extend(rows("SELECT 'repo|' || project_id || '|' || COALESCE(error, '-') FROM pr_inbox_state ORDER BY 1"));
        all.extend(rows(
            "SELECT 'table|' || name FROM sqlite_master WHERE type = 'table' ORDER BY 1",
        ));
        all.extend(rows("SELECT 'setting|' || key FROM settings WHERE key <> 'companion.folder_root' ORDER BY 1"));
        all
    }

    /// The app closed at any point of the migration: the next start opens the
    /// database and ends where an uninterrupted migration does.
    #[test]
    fn a_migration_interrupted_anywhere_ends_like_an_uninterrupted_one() {
        let dir = temp_dir();
        let conn = legacy_db(&dir);
        let images: std::rc::Rc<std::cell::RefCell<Vec<(String, std::path::PathBuf)>>> =
            Default::default();
        let (taken, from) = (images.clone(), dir.clone());
        HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |name| {
                let n = taken.borrow().len();
                let image = from.join(format!("crash-{n}"));
                std::fs::create_dir_all(&image).unwrap();
                for file in ["ws.db", "ws.db-wal", "ws.db-journal"] {
                    if from.join(file).exists() {
                        std::fs::copy(from.join(file), image.join(file)).unwrap();
                    }
                }
                taken.borrow_mut().push((name.to_string(), image));
            }))
        });
        migrate_all(&conn, &dir);
        HOOK.with(|hook| *hook.borrow_mut() = None);
        let expected = outcome(&conn);
        assert!(!table_exists(&conn, "pipeline_watches").unwrap());
        assert!(images.borrow().len() >= 12);
        let mut wrong = vec![];
        for (name, image) in images.borrow().iter() {
            let conn = match crate::db::open_db(&image.join("ws.db")) {
                Ok(conn) => conn,
                Err(error) => {
                    wrong.push(format!("{name}: the database doesn't open: {error}"));
                    continue;
                }
            };
            for start in ["next", "second"] {
                migrate_all(&conn, image);
                if outcome(&conn) != expected {
                    wrong.push(format!("{name}: differs after the {start} start"));
                }
            }
        }
        assert!(wrong.is_empty(), "closed at:\n{}", wrong.join("\n"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Each ADO thread: name, paused, mode, branches, schedule, triage.
    fn ado_threads(conn: &Connection) -> Vec<[String; 6]> {
        conn.prepare(
            "SELECT w.name, p.paused, p.config_json FROM workstreams w JOIN pipelines p ON p.workstream_id = w.id
             JOIN topics t ON t.id = w.topic_id WHERE t.name = 'ADO pipelines' ORDER BY 1",
        )
        .unwrap()
        .query_map([], |r| {
            let config: String = r.get(2)?;
            let config: serde_json::Value = serde_json::from_str(&config).unwrap();
            let input = |id: &str| config["inputs"][id].as_str().unwrap_or("").to_string();
            Ok([
                r.get(0)?,
                (r.get::<_, i64>(1)? == 1).to_string(),
                input("mode"),
                input("branches"),
                input("schedule"),
                input("triage"),
            ])
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    }

    /// A database a build from before the conversion was one transaction left
    /// half done, right after the rename or with some threads made and not yet
    /// configured: when it opens, the migration starts over, and every watch
    /// has one thread with its settings.
    #[test]
    fn a_conversion_left_half_done_starts_over_and_every_watch_gets_its_settings() {
        let complete = temp_dir();
        let conn = legacy_db(&complete);
        migrate_all(&conn, &complete);
        let expected = ado_threads(&conn);
        assert_eq!(expected.len(), 4);
        for threads_made in [false, true] {
            let dir = temp_dir();
            let conn = legacy_db(&dir);
            if threads_made {
                // The threads were made with the template's defaults only.
                let columns = columns_of(&conn, "ado_pipelines").unwrap();
                assert!(columns.iter().any(|c| c == "subject"));
                conn.execute_batch("CREATE TABLE kept AS SELECT * FROM pipeline_watches; UPDATE pipeline_watches SET mode='failures', branches='default', report_schedule=NULL, triage='on';")
                    .unwrap();
                migrate_ado(&conn, &dir).unwrap();
                conn.execute_batch("DROP TABLE ado_pipelines; ALTER TABLE kept RENAME TO ado_pipelines; ALTER TABLE ado_pipelines ADD COLUMN subject TEXT;")
                    .unwrap();
                assert_ne!(ado_threads(&conn), expected);
            } else {
                conn.execute_batch("DROP TABLE ado_pipelines; ALTER TABLE pipeline_watches RENAME TO ado_pipelines;")
                    .unwrap();
            }
            drop(conn);
            for start in ["next", "second"] {
                let conn = crate::db::open_db(&dir.join("ws.db")).unwrap();
                migrate_all(&conn, &dir);
                assert_eq!(ado_threads(&conn), expected, "{threads_made} {start}");
                assert_eq!(setting(&conn, ADO_RESTARTED).unwrap(), None);
                assert_eq!(crate::ado_monitor::watchers(&conn).unwrap().len(), 3);
            }
            half_done_subjects(&crate::db::open_db(&dir.join("ws.db")).unwrap());
            std::fs::remove_dir_all(&dir).ok();
        }
        std::fs::remove_dir_all(&complete).ok();
    }

    fn half_done_subjects(conn: &Connection) {
        let subjects: Vec<String> = conn
            .prepare("SELECT subject FROM ado_pipelines ORDER BY 1")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            subjects,
            [
                "skype/scc/13548",
                "skype/scc/32415",
                "skype/scc/33995",
                "skype/scc/34000"
            ]
        );
        let columns = columns_of(conn, "ado_pipelines").unwrap();
        assert!(!columns.iter().any(|c| c == "mode" || c == "digest_since"));
    }

    /// ADO's migration failing leaves the other sources working, and the
    /// Inbox says what is wrong until a later start gets it done.
    #[test]
    fn a_source_that_cannot_be_migrated_never_stops_the_others_and_says_so() {
        let dir = temp_dir();
        let conn = legacy_db(&dir);
        conn.execute_batch("CREATE TRIGGER boom BEFORE INSERT ON ado_watchers BEGIN SELECT RAISE(ABORT, 'no room'); END;")
            .unwrap();
        // As on a database that never had it.
        conn.execute_batch("DROP TABLE ado_pipelines;").unwrap();
        drop(conn);
        let conn = crate::db::open_db(&dir.join("ws.db")).unwrap();
        migrate_all(&conn, &dir);
        assert_eq!(crate::pr_inbox::targets(&conn).unwrap().len(), 2);
        assert_eq!(crate::pipeline_inbox::targets(&conn).unwrap().len(), 0);
        crate::inbox_retention::expire(&conn, "2026-12-29T00:00:00Z").unwrap();
        crate::inbox_mute::mute(&conn, None).unwrap();
        crate::inbox_mute::unmute(&conn).unwrap();
        let inbox = crate::pr_inbox::snapshot(&conn).unwrap();
        assert_eq!(inbox.items.len(), 1);
        let [problem] = inbox.problems.as_slice() else {
            panic!("{:?}", inbox.problems);
        };
        assert_eq!(problem.source, "ADO pipelines");
        assert!(problem.message.contains("no room"), "{}", problem.message);
        conn.execute_batch("DROP TRIGGER boom").unwrap();
        migrate_all(&conn, &dir);
        assert_eq!(ado_threads(&conn).len(), 4);
        assert_eq!(crate::pr_inbox::snapshot(&conn).unwrap().problems, []);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A migration that fails takes back what it did, its new folders too.
    #[test]
    fn a_failed_migration_leaves_the_old_configuration_and_no_empty_folder() {
        let dir = temp_dir();
        let conn = legacy_db(&dir);
        conn.execute_batch("CREATE TRIGGER boom BEFORE INSERT ON ado_watchers BEGIN SELECT RAISE(ABORT, 'no'); END;")
            .unwrap();
        migrate_ado(&conn, &dir).unwrap_err();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM workstreams"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM pipeline_watches"), 4);
        let folders = std::fs::read_dir(dir.join("folders")).map_or(0, |d| d.count());
        assert_eq!(folders, 0);
        conn.execute_batch("DROP TRIGGER boom").unwrap();
        assert_eq!(migrate_ado(&conn, &dir).unwrap().len(), 4);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// ADR 040: with no key set, the companion's server was still checked.
    #[test]
    fn a_sync_server_watched_without_a_key_gets_its_thread_once() {
        let dir = temp_dir();
        let conn = file_db(&dir);
        set(&conn, "companion.server_url", "https://sync.example");
        let id = migrate_sync(&conn, &dir).unwrap().expect("a thread");
        assert_eq!(
            sync_monitor::watched(&conn).unwrap(),
            Some(("https://sync.example".to_string(), None))
        );
        assert_eq!(migrate_sync(&conn, &dir).unwrap(), None);
        // Archived, then deleted: it doesn't come back.
        conn.execute(
            "UPDATE workstreams SET status = 'archived' WHERE id = ?1",
            [&id],
        )
        .unwrap();
        assert_eq!(migrate_sync(&conn, &dir).unwrap(), None);
        conn.execute("DELETE FROM workstreams WHERE id = ?1", [&id])
            .unwrap();
        assert_eq!(migrate_sync(&conn, &dir).unwrap(), None);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM workstreams"), 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Only what was watched when monitors became threads: a server set up
    /// later is watched by a thread the user starts.
    #[test]
    fn a_sync_server_set_up_after_the_migration_gets_no_thread_by_itself() {
        let dir = temp_dir();
        let conn = file_db(&dir);
        assert_eq!(migrate_sync(&conn, &dir).unwrap(), None);
        set(&conn, "companion.server_url", "https://sync.example");
        assert_eq!(migrate_sync(&conn, &dir).unwrap(), None);
        std::fs::remove_dir_all(&dir).ok();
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
        let found = crate::pr_inbox::apply_snapshot(
            &conn,
            &alpha,
            "me",
            &[crate::pr_inbox::WatchedPr {
                id: 7,
                title: "Fix".into(),
                author: "Ana".into(),
                role: crate::pr_inbox::PrRole::Reviewer,
                also_reviewer: false,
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
             DROP TABLE pipeline_digest_runs;
             CREATE TABLE pipeline_digest_runs (watch_id TEXT NOT NULL, run_id INTEGER NOT NULL, run_number TEXT NOT NULL, result TEXT NOT NULL,
                branch TEXT NOT NULL, trigger_label TEXT NOT NULL, finished_at TEXT NOT NULL, commit_sha TEXT NOT NULL DEFAULT '', step TEXT,
                step_state TEXT NOT NULL DEFAULT 'none', fetch_day TEXT, digest_id TEXT, seen_at TEXT NOT NULL, PRIMARY KEY (watch_id, run_id));
             CREATE TABLE pipeline_digest_consumed (watch_id TEXT NOT NULL, run_id INTEGER NOT NULL, finished_at TEXT NOT NULL, PRIMARY KEY (watch_id, run_id));
             CREATE TRIGGER pipeline_digest_runs_consumed AFTER UPDATE OF digest_id ON pipeline_digest_runs WHEN NEW.digest_id IS NOT NULL
                BEGIN INSERT OR IGNORE INTO pipeline_digest_consumed VALUES (NEW.watch_id, NEW.run_id, NEW.finished_at); END;
             INSERT INTO pipeline_digest_runs (watch_id, run_id, run_number, result, branch, trigger_label, finished_at, seen_at) VALUES
                ('w-report', 9, '9', 'failed', 'main', 'CI', '2026-12-05T10:00:00Z', 'x'),
                ('w-report', 11, '11', 'failed', 'main', 'CI', '2026-12-23T18:00:00Z', 'x'),
                ('w-report', 12, '12', 'failed', 'main', 'CI', '2026-12-23T17:00:00Z', 'x'),
                ('w-report', 13, '13', 'failed', 'main', 'CI', '2026-12-23T19:20:10Z', 'x'),
                ('w-report', 14, '14', 'failed', 'main', 'CI', '2026-12-23T19:40:00Z', 'x');
             UPDATE pipeline_digest_runs SET digest_id = 'd1' WHERE run_id = 11;
             UPDATE pipeline_digest_runs SET digest_id = 'dropped' WHERE run_id = 12;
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
                "SELECT p.subject, w.report_since FROM ado_pipelines p JOIN ado_watchers w ON w.subject = p.subject WHERE p.id='w-report'",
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
        let reports = crate::pipeline_digest::digests(&conn).unwrap();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].runs.len(), 1, "with its runs");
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
            None,
            "2026-12-23",
            &mut vec![],
        )
        .unwrap();
        assert!(crate::pipelines::list(&conn, Some(&failures.0))
            .unwrap()
            .is_empty());
        // The report thread's window goes on: ADO lists everything again, and
        // the next report has only what the old watch hadn't reported (13,
        // seen late, and 14), not what it had (11, 12), nor 9: reported long
        // ago, its record expired after 14 days, and kept again since.
        let target = crate::pipeline_inbox::targets(&conn)
            .unwrap()
            .into_iter()
            .find(|t| t.id == "w-report")
            .unwrap();
        let listed: Vec<_> = [
            (9, "2026-12-05T10:00:00Z"),
            (11, "2026-12-23T18:00:00Z"),
            (12, "2026-12-23T17:00:00Z"),
            (13, "2026-12-23T19:20:10Z"),
            (14, "2026-12-23T19:40:00Z"),
            (15, "2026-12-23T22:00:00Z"),
        ]
        .into_iter()
        .map(|(id, at)| crate::ado_monitor::tests::run(id, "failed", at))
        .collect();
        crate::pipeline_inbox::apply_runs_on(
            &conn,
            Path::new("/nonexistent"),
            &target,
            &listed,
            None,
            "2026-12-23",
            &mut vec![],
        )
        .unwrap();
        conn.execute(
            "UPDATE ado_pipelines SET covered_at='2026-12-23T23:21:00.000Z' WHERE id='w-report'",
            [],
        )
        .unwrap();
        let clock = crate::pipeline_digest::Clock {
            now: crate::pipeline_digest::parse_time("2026-12-23T23:21:00Z").unwrap(),
            zone: &crate::pipeline_digest::SystemZone,
        };
        let made =
            crate::pipeline_digest::run_due(&conn, Path::new("/nonexistent"), &clock, &mut vec![])
                .unwrap();
        let next = crate::pipeline_digest::digest_by_id(&conn, &made[0].digest_id)
            .unwrap()
            .unwrap();
        let ids: Vec<u64> = next.runs.iter().map(|r| r.run_id).collect();
        assert_eq!(ids, [15, 14, 13]);
        // The backup has the old table; a second run changes nothing.
        let old = Connection::open(dir.join("ws.db.before-monitors.bak")).unwrap();
        assert_eq!(count(&old, "SELECT COUNT(*) FROM pipeline_watches"), 4);
        let before = count(&conn, "SELECT COUNT(*) FROM workstreams");
        assert_eq!(migrate_ado(&conn, &dir).unwrap(), Vec::<String>::new());
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM workstreams"), before);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// ADO's times have seven decimals: the newest run a watch had seen, and
    /// any before it, never run after the migration; the next one does.
    #[test]
    fn the_first_poll_after_the_migration_starts_nothing_the_watch_had_seen() {
        let dir = temp_dir();
        let conn = file_db(&dir);
        legacy_pipeline_watches(&conn);
        conn.execute(
            "UPDATE pipeline_watches SET last_finished_at='2026-12-23T08:10:44.2179804Z' WHERE id='w-fail'",
            [],
        )
        .unwrap();
        migrate_ado(&conn, &dir).unwrap();
        let poll = |id: u64, at: &str| {
            let target = crate::pipeline_inbox::targets(&conn)
                .unwrap()
                .into_iter()
                .find(|t| t.id == "w-fail")
                .unwrap();
            crate::pipeline_inbox::apply_runs_on(
                &conn,
                Path::new("/nonexistent"),
                &target,
                &[crate::ado_monitor::tests::run(id, "failed", at)],
                None,
                "2026-12-23",
                &mut vec![],
            )
            .unwrap()
            .len()
        };
        assert_eq!(poll(1, "2026-12-23T08:10:44.2179803Z"), 0, "just before");
        assert_eq!(poll(2, "2026-12-23T08:10:44.2179804Z"), 0, "the same");
        assert_eq!(poll(3, "2026-12-23T08:10:44.2179805Z"), 1, "just after");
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
        // The first poll after it lists what each watch had seen: nothing starts.
        for t in crate::pipeline_inbox::targets(&conn).unwrap() {
            let seen: Vec<crate::pipeline_inbox::Run> = conn
                .prepare(
                    "SELECT last_run_id, last_finished_at FROM ado_pipelines WHERE id=?1 AND last_run_id IS NOT NULL
                     UNION SELECT run_id, finished_at FROM pipeline_digest_members WHERE watch_id=?1
                     UNION SELECT c.run_id, c.finished_at FROM ado_report_consumed c JOIN ado_watchers w ON w.workstream_id=c.workstream_id
                       JOIN ado_pipelines p ON p.subject=w.subject WHERE p.id=?1",
                )
                .unwrap()
                .query_map([&t.id], |r| {
                    Ok(crate::ado_monitor::tests::run(
                        r.get(0)?,
                        "failed",
                        &r.get::<_, String>(1)?,
                    ))
                })
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let started = crate::pipeline_inbox::apply_runs_on(
                &conn,
                Path::new("/nonexistent"),
                &t,
                &seen,
                None,
                "2026-12-28",
                &mut vec![],
            )
            .unwrap();
            println!(
                "{}: {} runs seen before, {} started",
                t.subject,
                seen.len(),
                started.len()
            );
            assert_eq!(started.len(), 0, "{}", t.subject);
        }
        assert_eq!(entries, inbox(&conn), "nothing is announced again");
        // The state the poller would use.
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
