//! Sync server monitoring (ADR 040), an event source of the Sync server
//! thread (monitors as pipelines). Checks the shared sync server's `/health`
//! and, with the thread's monitor key, its read-only `/health/vitals`; keeps
//! 24 hours of checks and the open problems in SQLite, and delivers each
//! problem that starts or clears to the thread as a `sync_problem` event. The
//! alert rules themselves live in TypeScript (`src/domain/sync-monitor.ts`);
//! this side does the network, the storage, the delivery and the agent
//! commands. With no Sync server thread (or a paused one) nothing is checked.

use crate::pipelines::{Notice, Pipeline};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

const SERVER_SETTING: &str = "companion.server_url";
const KEEP_MS: i64 = 24 * 60 * 60 * 1000;
/// A health answer slower than this is a bad check even when it succeeds.
pub const HEALTH_TIMEOUT_SECS: u64 = 10;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Check {
    /// Milliseconds since the epoch.
    pub at: i64,
    /// `/health` answered 200.
    pub reachable: bool,
    pub latency_ms: i64,
    pub error: Option<String>,
    /// The vitals, when a monitor key is set and they could be read.
    pub vitals: Option<Value>,
    /// Why vitals are missing despite a key (e.g. "Invalid monitor key").
    pub vitals_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Problem {
    /// "unreachable", "cpu", "memory", "disk", "logins", "doc_size:<doc>", "doc_growth:<doc>".
    pub kind: String,
    /// "critical" or "warning".
    pub severity: String,
    pub started_at: i64,
    pub message: String,
    pub hint: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub id: String,
    pub kind: String,
    /// "started" or "resolved".
    pub event: String,
    pub at: i64,
    pub message: String,
    pub hint: String,
    #[serde(default)]
    pub is_read: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct State {
    /// A sync server is set up (the companion's server URL) and a Sync
    /// server thread watches it.
    pub configured: bool,
    pub server_url: Option<String>,
    pub has_key: bool,
    /// JSON object, from the thread's settings; empty means the defaults.
    pub thresholds: Value,
    /// Base problem kind → muted until (ms since the epoch).
    pub mutes: std::collections::BTreeMap<String, i64>,
    /// The Sync server thread, where the monitor is configured.
    pub workstream_id: Option<String>,
    pub checks: Vec<Check>,
    pub problems: Vec<Problem>,
    pub events: Vec<Event>,
}

/// What the network side does, so tests can stub it.
pub trait Probe {
    /// `/health`: Ok(latency ms) on a 200, Err(message) otherwise.
    fn health(&self, base: &str) -> Result<i64, String>;
    /// `/health/vitals` with the monitor key.
    fn vitals(&self, base: &str, key: &str) -> Result<Value, String>;
}

pub struct HttpProbe;

impl Probe for HttpProbe {
    fn health(&self, base: &str) -> Result<i64, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(HEALTH_TIMEOUT_SECS))
            .build()
            .map_err(|e| e.to_string())?;
        let start = std::time::Instant::now();
        let response = client
            .get(format!("{}/health", base.trim_end_matches('/')))
            .send()
            .map_err(|e| {
                if e.is_timeout() {
                    format!("No answer within {HEALTH_TIMEOUT_SECS} s")
                } else {
                    "Couldn't connect".to_string()
                }
            })?;
        let latency = start.elapsed().as_millis() as i64;
        if !response.status().is_success() {
            return Err(format!("Answered HTTP {}", response.status().as_u16()));
        }
        Ok(latency)
    }

    fn vitals(&self, base: &str, key: &str) -> Result<Value, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(HEALTH_TIMEOUT_SECS))
            .build()
            .map_err(|e| e.to_string())?;
        let response = client
            .get(format!("{}/health/vitals", base.trim_end_matches('/')))
            .bearer_auth(key)
            .send()
            .map_err(|_| "Couldn't read the vitals".to_string())?;
        match response.status().as_u16() {
            200 => response
                .json()
                .map_err(|_| "The vitals weren't valid JSON".to_string()),
            401 => Err("Invalid monitor key".into()),
            503 => Err("The server has no MONITOR_KEY configured".into()),
            code => Err(format!("Vitals answered HTTP {code}")),
        }
    }
}

// ── The Sync server thread ──────────────────────────────────────────

/// The event source the monitor delivers to, and what it watches.
pub const SOURCE: &str = "sync_problem";
pub const SUBJECT: &str = "server";
/// The settings the monitor kept before it became a thread; only the
/// migration reads them now (`monitor_migration`).
pub const KEY_SETTING: &str = "sync_monitor.key";
pub const THRESHOLDS_SETTING: &str = "sync_monitor.thresholds";
pub const MUTES_SETTING: &str = "sync_monitor.mutes";

fn get(db: &Connection, key: &str) -> Result<Option<String>, String> {
    db.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
        r.get(0)
    })
    .optional()
    .map_err(|e| e.to_string())
}

/// The sync server to watch: the companion's server, if set.
pub fn server_url(db: &Connection) -> Result<Option<String>, String> {
    Ok(get(db, SERVER_SETTING)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()))
}

/// A thread that takes the sync server's problems now: its trigger on, not paused.
pub fn watching(p: &Pipeline) -> bool {
    !p.paused
        && p.config
            .trigger
            .as_ref()
            .is_some_and(|t| t.source == SOURCE)
}

/// The Sync server thread: a Pipeline thread, not archived, on a template that
/// runs on sync problems; one that is watching comes first.
pub fn thread(db: &Connection) -> Result<Option<Pipeline>, String> {
    let mut found = vec![];
    for p in crate::pipelines::pipelines(db)? {
        if !p
            .config
            .template
            .trigger
            .as_ref()
            .is_some_and(|t| t.event == SOURCE)
        {
            continue;
        }
        let archived: bool = db
            .query_row(
                "SELECT status = 'archived' FROM workstreams WHERE id = ?1",
                [&p.workstream_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(true);
        if !archived {
            found.push(p);
        }
    }
    found.sort_by_key(|p| !watching(p));
    Ok(found.into_iter().next())
}

/// The monitor key: the watching Sync server thread's `key` input.
pub fn monitor_key(db: &Connection) -> Result<Option<String>, String> {
    Ok(thread(db)?
        .filter(watching)
        .and_then(|p| p.config.inputs.get("key").cloned())
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty()))
}

/// What to check, when anything: the companion's server, while a Sync server
/// thread watches it (with no thread, or a paused one, nothing is polled).
pub fn watched(db: &Connection) -> Result<Option<(String, Option<String>)>, String> {
    let Some(server) = server_url(db)? else {
        return Ok(None);
    };
    if !thread(db)?.is_some_and(|p| watching(&p)) {
        return Ok(None);
    }
    Ok(Some((server, monitor_key(db)?)))
}

/// The base kind of a problem ("doc_size:abc" → "doc_size").
pub fn base_kind(kind: &str) -> &str {
    kind.split(':').next().unwrap_or(kind)
}

pub const KINDS: [&str; 7] = [
    "unreachable",
    "cpu",
    "memory",
    "disk",
    "logins",
    "doc_size",
    "doc_growth",
];

/// Mutes a problem kind's alerts for `hours` from `now`, in the Sync server
/// thread's settings. Returns the thread and until when.
pub fn mute(db: &Connection, kind: &str, hours: u32, now: i64) -> Result<(String, i64), String> {
    let base = base_kind(kind);
    if !KINDS.contains(&base) {
        return Err(format!(
            "Unknown problem kind {kind}; one of {}",
            KINDS.join(", ")
        ));
    }
    if hours == 0 || hours > 24 * 7 {
        return Err("Mute for 1 to 168 hours".into());
    }
    let p = thread(db)?.ok_or(NO_THREAD)?;
    let mut config = p.config;
    config.mutes.retain(|_, until| *until > now);
    let until = now + i64::from(hours) * 3_600_000;
    config.mutes.insert(base.to_string(), until);
    crate::pipelines::set_config(db, &p.workstream_id, &config)?;
    Ok((p.workstream_id, until))
}

pub const NO_THREAD: &str =
    "No Sync server thread: start a Pipeline workstream from the Sync server template.";

// ── Checks ──────────────────────────────────────────────────────────────

/// Runs one check against a server: `/health`, then the vitals when a key is
/// set and the server answered.
pub fn run_check(probe: &dyn Probe, server: &str, key: Option<&str>, now: i64) -> Check {
    let (reachable, latency_ms, error) = match probe.health(server) {
        Ok(latency) => (true, latency, None),
        Err(e) => (false, 0, Some(e)),
    };
    let (vitals, vitals_error) = match (reachable, key) {
        (true, Some(key)) => match probe.vitals(server, key) {
            Ok(v) => (Some(v), None),
            Err(e) => (None, Some(e)),
        },
        _ => (None, None),
    };
    Check {
        at: now,
        reachable,
        latency_ms,
        error,
        vitals,
        vitals_error,
    }
}

pub fn store_check(db: &Connection, check: &Check) -> Result<(), String> {
    db.execute(
        "INSERT OR REPLACE INTO sync_checks (at, reachable, latency_ms, error, vitals, vitals_error) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            check.at,
            check.reachable,
            check.latency_ms,
            check.error,
            check.vitals.as_ref().map(Value::to_string),
            check.vitals_error,
        ],
    )
    .map_err(|e| e.to_string())?;
    db.execute(
        "DELETE FROM sync_checks WHERE at < ?1",
        [check.at - KEEP_MS],
    )
    .map_err(|e| e.to_string())?;
    // Alerts are never pruned here: read ones expire with the rest of the
    // Inbox (ADR 041), and unread ones stay until read.
    Ok(())
}

pub fn checks_since(db: &Connection, since: i64) -> Result<Vec<Check>, String> {
    let mut stmt = db
        .prepare("SELECT at, reachable, latency_ms, error, vitals, vitals_error FROM sync_checks WHERE at >= ?1 ORDER BY at")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([since], |r| {
            let vitals: Option<String> = r.get(4)?;
            Ok(Check {
                at: r.get(0)?,
                reachable: r.get(1)?,
                latency_ms: r.get(2)?,
                error: r.get(3)?,
                vitals: vitals.and_then(|v| serde_json::from_str(&v).ok()),
                vitals_error: r.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

// ── Problems and events ─────────────────────────────────────────────────

pub fn problems(db: &Connection) -> Result<Vec<Problem>, String> {
    let mut stmt = db
        .prepare("SELECT kind, severity, started_at, message, hint FROM sync_problems ORDER BY started_at")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Problem {
                kind: r.get(0)?,
                severity: r.get(1)?,
                started_at: r.get(2)?,
                message: r.get(3)?,
                hint: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

pub fn events(db: &Connection, limit: u32) -> Result<Vec<Event>, String> {
    let mut stmt = db
        .prepare("SELECT id, kind, event, at, message, hint, is_read FROM sync_events ORDER BY at DESC, id DESC LIMIT ?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([limit], |r| {
            Ok(Event {
                id: r.get(0)?,
                kind: r.get(1)?,
                event: r.get(2)?,
                at: r.get(3)?,
                message: r.get(4)?,
                hint: r.get(5)?,
                is_read: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// What applying a check did: the alerts delivered to a Sync server thread
/// (the only ones worth a desktop notification) and the runs they started.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Applied {
    pub delivered: Vec<String>,
    pub started: Vec<String>,
}

/// Replaces the open problems, and in the same transaction delivers a check's new alerts, as one batch,
/// to the Sync server thread, each as a `sync_problem` event (its id is the dedup key, so applying
/// twice is harmless), where the thread's Notify step posts it. A kind muted
/// in the thread's settings delivers nothing; while the Inbox is muted
/// (ADR 045) nothing is delivered. The caller kicks the runs started.
pub fn apply(
    db: &Connection,
    session_root: &Path,
    open: &[Problem],
    new_events: &[Event],
    notices: &mut Vec<Notice>,
) -> Result<Applied, String> {
    // Mute all drops sync alerts like every other Inbox source (ADR 045).
    let muted = crate::inbox_mute::is_muted(db)?;
    let found: Vec<crate::pipeline_events::Event> = new_events
        .iter()
        .filter(|_| !muted)
        .map(|e| crate::pipeline_events::Event {
            source: SOURCE.into(),
            subject: SUBJECT.into(),
            dedup_key: e.id.clone(),
            title: e.message.clone(),
            payload: serde_json::json!({ "kind": e.kind, "event": e.event, "detail": e.hint }),
            at: e.at,
        })
        .collect();
    let mut delivery = crate::db::atomic(db, || {
        db.execute("DELETE FROM sync_problems", [])
            .map_err(|e| e.to_string())?;
        for p in open {
            db.execute(
                "INSERT INTO sync_problems (kind, severity, started_at, message, hint) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![p.kind, p.severity, p.started_at, p.message, p.hint],
            )
            .map_err(|e| e.to_string())?;
        }
        crate::pipeline_events::queue_batch(db, &found, &|_, _| true)
    })?;
    crate::pipeline_events::start_queued(db, session_root, &mut delivery, notices);
    Ok(Applied {
        delivered: new_events
            .iter()
            .filter(|e| delivery.accepted(e.id.trim()))
            .map(|e| e.id.clone())
            .collect(),
        started: delivery.started,
    })
}

/// Marks an alert recorded before the monitor became a thread read or unread
/// (they stay in the Inbox until they expire, ADR 041).
pub fn set_read(db: &Connection, id: &str, is_read: bool) -> Result<(), String> {
    db.execute(
        "UPDATE sync_events SET is_read = ?2 WHERE id = ?1",
        params![id, is_read],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

pub fn state(db: &Connection, now: i64) -> Result<State, String> {
    let server_url = server_url(db)?;
    let thread = thread(db)?;
    let on = thread.as_ref().is_some_and(watching);
    let (thresholds, mut mutes) = thread
        .as_ref()
        .map(|p| (p.config.thresholds.clone(), p.config.mutes.clone()))
        .unwrap_or_default();
    mutes.retain(|_, until| *until > now);
    Ok(State {
        configured: server_url.is_some() && on,
        server_url,
        has_key: monitor_key(db)?.is_some(),
        thresholds: serde_json::to_value(thresholds).unwrap_or_default(),
        mutes,
        workstream_id: thread.map(|p| p.workstream_id),
        checks: checks_since(db, now - KEEP_MS)?,
        problems: problems(db)?,
        events: events(db, 100)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    struct Stub {
        health: RefCell<Result<i64, String>>,
        vitals: RefCell<Result<Value, String>>,
        calls: RefCell<Vec<String>>,
    }

    impl Probe for Stub {
        fn health(&self, base: &str) -> Result<i64, String> {
            self.calls.borrow_mut().push(format!("health {base}"));
            self.health.borrow().clone()
        }
        fn vitals(&self, base: &str, key: &str) -> Result<Value, String> {
            self.calls.borrow_mut().push(format!("vitals {base} {key}"));
            self.vitals.borrow().clone()
        }
    }

    fn stub() -> Stub {
        Stub {
            health: RefCell::new(Ok(90)),
            vitals: RefCell::new(Ok(json!({"box": {"cpuPercent": 2.0}}))),
            calls: RefCell::default(),
        }
    }

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        crate::db::init_db(&db).unwrap();
        db
    }

    #[test]
    fn a_check_reads_vitals_only_with_a_key_and_a_reachable_server() {
        let s = stub();
        let c = run_check(&s, "https://sync.example", None, 1000);
        assert_eq!(
            (c.reachable, c.latency_ms, c.vitals.is_none()),
            (true, 90, true)
        );
        let c = run_check(&s, "https://sync.example", Some("k"), 2000);
        assert_eq!(c.vitals.unwrap()["box"]["cpuPercent"], 2.0);
        *s.health.borrow_mut() = Err("No answer within 10 s".into());
        let c = run_check(&s, "https://sync.example", Some("k"), 3000);
        assert_eq!(
            (c.reachable, c.error.as_deref(), c.vitals.is_none()),
            (false, Some("No answer within 10 s"), true)
        );
        assert_eq!(
            s.calls
                .borrow()
                .iter()
                .filter(|c| c.starts_with("vitals"))
                .count(),
            1
        );
        *s.health.borrow_mut() = Ok(50);
        *s.vitals.borrow_mut() = Err("Invalid monitor key".into());
        let c = run_check(&s, "https://sync.example", Some("bad"), 4000);
        assert_eq!(c.vitals_error.as_deref(), Some("Invalid monitor key"));
    }

    #[test]
    fn keeps_24_hours_of_checks_and_reads_them_back() {
        let db = db();
        let s = stub();
        let hour = 3_600_000;
        for i in 0..30 {
            store_check(&db, &run_check(&s, "u", Some("k"), i * hour)).unwrap();
        }
        let kept = checks_since(&db, 0).unwrap();
        assert_eq!(
            kept.first().unwrap().at,
            5 * hour,
            "older than 24 h are dropped"
        );
        assert_eq!(kept.len(), 25);
        assert_eq!(kept[0].vitals.as_ref().unwrap()["box"]["cpuPercent"], 2.0);
    }

    /// A Sync server thread `id` (Pipeline mode, its trigger on), with `key`.
    fn sync_thread(db: &Connection, id: &str, key: &str) -> crate::pipeline_templates::Config {
        db.execute(
            "INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES (?1, ?1, '/work', 'pipeline', 'x', 'x')",
            [id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES (?1, ?2, 'pipeline', '{}', 'x', 'x')",
            params![format!("tile-{id}"), id],
        )
        .unwrap();
        let template = crate::pipeline_templates::builtins()
            .into_iter()
            .find(|t| t.id == "sync-server")
            .unwrap();
        let config = crate::pipeline_templates::Config::new(
            template,
            [("key".to_string(), key.to_string())].into(),
        );
        crate::pipelines::set_config(db, id, &config).unwrap();
        config
    }

    fn root() -> std::path::PathBuf {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target/tmp")
            .join(format!("ws-sync-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn started(kind: &str, at: i64) -> Event {
        Event {
            id: format!("{kind}-{at}-started"),
            kind: kind.into(),
            event: "started".into(),
            at,
            message: format!("Sync server {kind}"),
            hint: "What to check.".into(),
            is_read: false,
        }
    }

    fn set_server(db: &Connection) {
        db.execute(
            "INSERT INTO settings (key, value) VALUES (?1, 'https://sync.example')",
            [SERVER_SETTING],
        )
        .unwrap();
    }

    #[test]
    fn only_a_watching_sync_server_thread_is_checked_with_its_key() {
        let db = db();
        set_server(&db);
        assert_eq!(watched(&db).unwrap(), None, "no thread, nothing polled");
        assert!(!state(&db, 0).unwrap().configured);
        let mut config = sync_thread(&db, "sync", " k1 ");
        assert_eq!(
            watched(&db).unwrap(),
            Some(("https://sync.example".into(), Some("k1".into())))
        );
        let st = state(&db, 0).unwrap();
        assert!(st.configured && st.has_key);
        assert_eq!(st.workstream_id.as_deref(), Some("sync"));
        crate::pipeline_schedule::set_paused(&db, "sync", true, 0).unwrap();
        assert_eq!(watched(&db).unwrap(), None, "a paused thread polls nothing");
        let st = state(&db, 0).unwrap();
        assert!(!st.configured);
        assert_eq!(
            st.workstream_id.as_deref(),
            Some("sync"),
            "the dot still opens it"
        );
        crate::pipeline_schedule::set_paused(&db, "sync", false, 0).unwrap();
        config.trigger = None;
        crate::pipelines::set_config(&db, "sync", &config).unwrap();
        assert_eq!(watched(&db).unwrap(), None, "its trigger is off");
        db.execute(
            "UPDATE workstreams SET status = 'archived' WHERE id = 'sync'",
            [],
        )
        .unwrap();
        assert_eq!(state(&db, 0).unwrap().workstream_id, None);
    }

    #[test]
    fn each_alert_is_delivered_to_the_thread_once_and_a_muted_kind_not_at_all() {
        let db = db();
        let root = root();
        sync_thread(&db, "sync", "");
        let cpu = Problem {
            kind: "cpu".into(),
            severity: "critical".into(),
            started_at: 5,
            message: "Sync server cpu".into(),
            hint: "h".into(),
        };
        let applied = apply(
            &db,
            &root,
            std::slice::from_ref(&cpu),
            &[started("cpu", 5)],
            &mut vec![],
        )
        .unwrap();
        assert_eq!(applied.delivered, ["cpu-5-started"]);
        assert_eq!(applied.started.len(), 1);
        assert_eq!(problems(&db).unwrap(), vec![cpu.clone()]);
        let stored = crate::pipeline_events::events(&db, "sync", 10).unwrap();
        assert_eq!(stored[0].title, "Sync server cpu");
        assert_eq!(stored[0].payload["kind"], "cpu");
        assert_eq!(stored[0].payload["detail"], "What to check.");
        let again = apply(
            &db,
            &root,
            std::slice::from_ref(&cpu),
            &[started("cpu", 5)],
            &mut vec![],
        )
        .unwrap();
        assert_eq!(again, Applied::default(), "nothing new to notify");
        let (ws, until) = mute(&db, "doc_size:abc", 24, 0).unwrap();
        assert_eq!((ws.as_str(), until), ("sync", 24 * 3_600_000));
        let muted = apply(&db, &root, &[], &[started("doc_size:abc", 9)], &mut vec![]).unwrap();
        assert!(muted.delivered.is_empty());
        assert_eq!(
            crate::pipeline_events::events(&db, "sync", 10)
                .unwrap()
                .len(),
            1
        );
        assert!(problems(&db).unwrap().is_empty());
        std::fs::remove_dir_all(&root).ok();
    }

    /// AT-13: the problems the first check after a start finds run once, as one batch.
    #[test]
    fn the_problems_one_check_finds_run_as_one_batch_and_each_is_notified() {
        let db = db();
        let root = root();
        sync_thread(&db, "sync", "");
        mute(&db, "memory", 24, 0).unwrap();
        let found = [started("cpu", 5), started("memory", 5), started("disk", 5)];
        let applied = apply(&db, &root, &[], &found, &mut vec![]).unwrap();
        assert_eq!(applied.delivered, ["cpu-5-started", "disk-5-started"]);
        assert_eq!(applied.started.len(), 1);
        let runs = crate::pipelines::list(&db, Some("sync")).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].config.batch.len(), 2);
        std::fs::remove_dir_all(&root).ok();
    }

    /// A check's problems and its alerts are kept together or not at all: a
    /// problem recorded without its alert would never be announced.
    #[test]
    fn a_check_that_fails_to_queue_its_alerts_keeps_none_of_its_problems() {
        let db = db();
        let root = root();
        sync_thread(&db, "sync", "");
        let cpu = Problem {
            kind: "cpu".into(),
            severity: "critical".into(),
            started_at: 5,
            message: "m".into(),
            hint: "h".into(),
        };
        db.execute_batch("CREATE TRIGGER boom BEFORE INSERT ON monitor_events BEGIN SELECT RAISE(ABORT, 'closed'); END;").unwrap();
        let open = std::slice::from_ref(&cpu);
        apply(&db, &root, open, &[started("cpu", 5)], &mut vec![]).unwrap_err();
        assert!(problems(&db).unwrap().is_empty());
        db.execute_batch("DROP TRIGGER boom").unwrap();
        let again = apply(&db, &root, open, &[started("cpu", 7)], &mut vec![]).unwrap();
        assert_eq!(again.delivered, ["cpu-7-started"]);
        std::fs::remove_dir_all(&root).ok();
    }

    /// Mute all (ADR 045): sync alerts are dropped while the Inbox is muted.
    #[test]
    fn no_alert_is_delivered_while_the_inbox_is_muted() {
        let db = db();
        let root = root();
        sync_thread(&db, "sync", "");
        crate::inbox_mute::mute(&db, None).unwrap();
        let applied = apply(&db, &root, &[], &[started("cpu", 7)], &mut vec![]).unwrap();
        assert_eq!(applied, Applied::default());
        assert!(crate::pipeline_events::events(&db, "sync", 10)
            .unwrap()
            .is_empty());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn mutes_live_in_the_thread_and_state_reads_them_with_its_thresholds() {
        let db = db();
        let now = 10_000_000;
        assert_eq!(mute(&db, "cpu", 24, now).unwrap_err(), NO_THREAD);
        let mut config = sync_thread(&db, "sync", "k");
        config.thresholds.insert("cpuPercent".into(), 90.0);
        crate::pipelines::set_config(&db, "sync", &config).unwrap();
        assert!(mute(&db, "weather", 24, now)
            .unwrap_err()
            .contains("Unknown problem kind"));
        assert!(mute(&db, "cpu", 0, now).is_err());
        mute(&db, "doc_size:abc", 24, now).unwrap();
        let saved = crate::pipelines::pipeline(&db, "sync").unwrap().unwrap();
        assert_eq!(saved.config.mutes["doc_size"], now + 24 * 3_600_000);
        let st = state(&db, now).unwrap();
        assert_eq!(st.thresholds["cpuPercent"], 90.0);
        assert_eq!(st.mutes.get("doc_size"), Some(&(now + 24 * 3_600_000)));
        assert!(
            state(&db, now + 25 * 3_600_000).unwrap().mutes.is_empty(),
            "expired mutes are gone"
        );
    }

    #[test]
    fn checks_never_delete_alerts_recorded_before_the_thread() {
        let db = db();
        db.execute(
            "INSERT INTO sync_events (id, kind, event, at, message, hint, is_read) VALUES ('cpu-1-started', 'cpu', 'started', 1, 'm', 'h', 0)",
            [],
        )
        .unwrap();
        let s = stub();
        store_check(&db, &run_check(&s, "u", Some("k"), 30 * KEEP_MS)).unwrap();
        assert_eq!(events(&db, 10).unwrap().len(), 1, "an unread alert stays");
        set_read(&db, "cpu-1-started", true).unwrap();
        assert!(events(&db, 10).unwrap()[0].is_read);
    }
}
