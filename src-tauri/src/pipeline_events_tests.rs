//! Tests of `pipeline_events.rs` (the monitor event router), which includes
//! them under `#[cfg(test)]`. They cover AT-1..AT-5 of monitors-as-pipelines
//! at the engine level; the real sources come in later phases.

use super::*;
use crate::periodic_runner::{self, Clock, LaunchSpec, Launcher};
use crate::pipeline_templates::{builtins, Config, Limits};
use crate::pipelines::{Runtime, RuntimeHooks};
use std::path::PathBuf;
use std::process::Child;
use std::sync::{Arc, Mutex};

const T0: i64 = 1_800_000_000_000;
const HOUR: i64 = 60 * 60 * 1000;

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::init_db(&conn).unwrap();
    conn
}

fn temp_root() -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target/tmp")
        .join(format!("ws-events-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    root
}

fn template(id: &str) -> templates::PipelineTemplate {
    builtins().into_iter().find(|t| t.id == id).unwrap()
}

/// A Pipeline thread on `template` with `inputs`, subscribed to its events.
fn thread(conn: &Connection, id: &str, template_id: &str, inputs: &[(&str, &str)]) -> Config {
    conn.execute(
        "INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES (?1, ?1, '/work', 'pipeline', 'x', 'x')",
        [id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES (?1, ?2, 'pipeline', '{}', 'x', 'x')",
        params![format!("tile-{id}"), id],
    )
    .unwrap();
    let inputs = inputs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let config = Config::new(template(template_id), inputs);
    pipelines::set_config(conn, id, &config).unwrap();
    config
}

fn failed_run(definition: &str, run: u32, branch: &str, at: i64) -> Event {
    Event {
        source: "ado_run_failed".into(),
        subject: definition.into(),
        dedup_key: format!("{definition}:{run}"),
        title: format!("Run {run} failed on {branch}"),
        payload: serde_json::json!({ "detail": format!("Branch: {branch}"), "url": format!("https://ado/run/{run}") }),
        at,
    }
}

fn pr_event(repo: &str, key: &str, at: i64) -> Event {
    Event {
        source: "pr_event".into(),
        subject: repo.into(),
        dedup_key: key.into(),
        title: format!("New comment on PR {key}"),
        payload: serde_json::json!({ "detail": "Looks good, one nit." }),
        at,
    }
}

fn runs(conn: &Connection, workstream: &str) -> Vec<pipelines::PipelineRun> {
    pipelines::list(conn, Some(workstream)).unwrap()
}

/// Ends a run as the runner would (no process in these tests).
fn finish(conn: &Connection, id: &str) {
    pipelines::act(conn, id, pipelines::Action::Stop, None, &mut vec![]).unwrap();
}

fn count(conn: &Connection, sql: &str) -> i64 {
    conn.query_row(sql, [], |r| r.get(0)).unwrap()
}

const X: &str = "https://dev.azure.com/contoso/app/_build?definitionId=11";
const Y: &str = "https://dev.azure.com/contoso/app/_build?definitionId=22";

#[test]
fn an_event_runs_only_the_thread_that_watches_it_with_the_event_as_its_input() {
    let conn = db();
    let root = temp_root();
    thread(&conn, "x", "ado-pipeline-watch", &[("pipeline", X)]);
    thread(&conn, "y", "ado-pipeline-watch", &[("pipeline", Y)]);
    assert_eq!(subscribers(&conn, "ado_run_failed", X).unwrap(), ["x"]);
    let delivery = deliver_event(
        &conn,
        &root,
        &failed_run("contoso/app/11", 7, "main", T0),
        &mut vec![],
    )
    .unwrap();
    assert_eq!(delivery.queued, ["x"]);
    assert_eq!(delivery.started.len(), 1);
    assert!(runs(&conn, "y").is_empty());
    let run = &runs(&conn, "x")[0];
    assert_eq!(run.trigger, "event");
    assert_eq!(run.config.batch.len(), 1);
    let mut state = run.engine.clone();
    crate::pipeline_engine::advance(&mut state, &run.config);
    let spawn = crate::pipeline_engine::begin_step(&mut state, &run.config).unwrap();
    assert!(
        spawn
            .prompt
            .contains("1. Run 7 failed on main\n   Branch: main\n   https://ado/run/7"),
        "{}",
        spawn.prompt
    );
    let again = deliver_event(
        &conn,
        &root,
        &failed_run("contoso/app/11", 7, "main", T0 + 1),
        &mut vec![],
    )
    .unwrap();
    assert_eq!(again.duplicates, ["x"], "the same event is ignored");
    let log = pipelines::read_log(&conn, &run.id).unwrap();
    assert!(log[0].text.ends_with("for 1 event."), "{}", log[0].text);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn events_wait_while_a_run_goes_or_the_thread_is_in_another_mode_then_run_as_one_batch() {
    let conn = db();
    let root = temp_root();
    thread(&conn, "x", "ado-pipeline-watch", &[("pipeline", X)]);
    let first = deliver_event(
        &conn,
        &root,
        &failed_run("contoso/app/11", 1, "main", T0),
        &mut vec![],
    )
    .unwrap()
    .started
    .remove(0);
    for n in 2..=4 {
        let held = deliver_event(
            &conn,
            &root,
            &failed_run("contoso/app/11", n, "main", T0 + n as i64),
            &mut vec![],
        )
        .unwrap();
        assert!(held.started.is_empty(), "the run is going: it waits");
    }
    assert_eq!(queued(&conn, "x").unwrap().len(), 3);
    finish(&conn, &first);
    let second = drain(&conn, &root, "x", T0 + 10, &mut vec![])
        .unwrap()
        .unwrap();
    let batch = &pipelines::get(&conn, &second)
        .unwrap()
        .unwrap()
        .config
        .batch;
    assert_eq!(
        batch.iter().map(|e| e.title.as_str()).collect::<Vec<_>>(),
        [
            "Run 2 failed on main",
            "Run 3 failed on main",
            "Run 4 failed on main"
        ]
    );
    finish(&conn, &second);
    // In Conversation, events wait; a schedule due meanwhile is skipped as before.
    conn.execute(
        "UPDATE workstreams SET mode = 'conversation' WHERE id = 'x'",
        [],
    )
    .unwrap();
    for n in 5..=6 {
        let held = deliver_event(
            &conn,
            &root,
            &failed_run("contoso/app/11", n, "main", T0 + 20 + n as i64),
            &mut vec![],
        )
        .unwrap();
        assert!(held.started.is_empty());
    }
    crate::pipeline_schedule::set_schedule(
        &conn,
        "x",
        Some(&serde_json::json!({ "kind": "interval", "minutes": 5 })),
        T0,
    )
    .unwrap();
    let due = T0 + 6 * 60 * 1000;
    crate::pipeline_schedule::tick(&conn, &root, due, Some(T0), &|_| false, &mut vec![]).unwrap();
    let p = pipelines::pipeline(&conn, "x").unwrap().unwrap();
    assert_eq!(p.last_result.as_deref(), Some("skipped"));
    assert_eq!(
        p.last_error.as_deref(),
        Some("Skipped: the workstream was in another mode.")
    );
    assert_eq!(runs(&conn, "x").len(), 2);
    conn.execute(
        "UPDATE workstreams SET mode = 'pipeline', status = 'active' WHERE id = 'x'",
        [],
    )
    .unwrap();
    crate::pipeline_schedule::set_schedule(&conn, "x", None, due).unwrap();
    let third = settle(&conn, &root, "x", &mut vec![]).unwrap().unwrap();
    let batch = &pipelines::get(&conn, &third).unwrap().unwrap().config.batch;
    assert_eq!(batch.len(), 2, "both events, one run");
    assert_eq!(runs(&conn, "x").len(), 3);
    assert!(queued(&conn, "x").unwrap().is_empty());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn over_its_cap_an_event_is_skipped_with_the_reason_and_stays_out_of_the_queue() {
    let conn = db();
    let root = temp_root();
    let mut config = thread(&conn, "x", "ado-pipeline-watch", &[("pipeline", X)]);
    config.limits = Some(Limits {
        cap_24h: 2,
        timeout_minutes: 1,
        keep_runs: 10,
    });
    pipelines::set_config(&conn, "x", &config).unwrap();
    for (n, at) in [(1, T0), (2, T0 + 6 * HOUR)] {
        let run = deliver_event(
            &conn,
            &root,
            &failed_run("contoso/app/11", n, "main", at),
            &mut vec![],
        )
        .unwrap()
        .started
        .remove(0);
        finish(&conn, &run);
    }
    let third = deliver_event(
        &conn,
        &root,
        &failed_run("contoso/app/11", 3, "main", T0 + 12 * HOUR),
        &mut vec![],
    )
    .unwrap();
    assert!(third.started.is_empty());
    assert_eq!(third.skipped, ["x"]);
    assert_eq!(runs(&conn, "x").len(), 2);
    let stored = events(&conn, "x", 10).unwrap();
    assert_eq!(stored[0].skipped.as_deref(), Some(cap_reason(2).as_str()));
    assert!(queued(&conn, "x").unwrap().is_empty());
    assert_eq!(
        pipelines::pipeline(&conn, "x").unwrap().unwrap().last_error,
        Some(cap_reason(2))
    );
    // A day after the first, the window has room again.
    let later = deliver_event(
        &conn,
        &root,
        &failed_run("contoso/app/11", 4, "main", T0 + 25 * HOUR),
        &mut vec![],
    )
    .unwrap();
    assert_eq!(later.started.len(), 1);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_thread_keeps_its_newest_runs_only() {
    let conn = db();
    let root = temp_root();
    let mut config = thread(&conn, "x", "pr-reviews", &[("repository", "repo-1")]);
    config.limits = Some(Limits {
        cap_24h: 100,
        timeout_minutes: 60,
        keep_runs: 2,
    });
    pipelines::set_config(&conn, "x", &config).unwrap();
    for n in 0..4 {
        let run = deliver_event(
            &conn,
            &root,
            &pr_event("repo-1", &format!("c{n}"), T0 + n),
            &mut vec![],
        )
        .unwrap()
        .started
        .remove(0);
        finish(&conn, &run);
    }
    assert_eq!(runs(&conn, "x").len(), 2);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM pipeline_run_log WHERE run_id NOT IN (SELECT id FROM pipeline_runs)"), 0);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn paused_archived_and_unsubscribed_threads_get_nothing_and_a_bad_event_is_refused() {
    let conn = db();
    let root = temp_root();
    thread(&conn, "paused", "pr-reviews", &[("repository", "repo-1")]);
    thread(&conn, "gone", "pr-reviews", &[("repository", "repo-1")]);
    let mut manual = thread(&conn, "manual", "pr-reviews", &[("repository", "repo-1")]);
    crate::pipeline_schedule::set_paused(&conn, "paused", true, T0).unwrap();
    conn.execute(
        "UPDATE workstreams SET status = 'archived' WHERE id = 'gone'",
        [],
    )
    .unwrap();
    manual.trigger = None;
    pipelines::set_config(&conn, "manual", &manual).unwrap();
    let delivery = deliver_event(&conn, &root, &pr_event("repo-1", "c1", T0), &mut vec![]).unwrap();
    assert_eq!(delivery, Delivery::default());
    let mut bad = pr_event("repo-1", "c2", T0);
    bad.source = "mail".into();
    assert!(deliver_event(&conn, &root, &bad, &mut vec![])
        .unwrap_err()
        .contains("Unknown event source"));
    std::fs::remove_dir_all(&root).ok();
}

fn runtime(
    conn: Connection,
    launcher: Arc<dyn Launcher>,
    clock: Arc<dyn Clock>,
    root: PathBuf,
) -> (Arc<Mutex<Connection>>, Arc<Runtime>) {
    let db = Arc::new(Mutex::new(conn));
    let runtime = Runtime::new(
        Arc::clone(&db),
        launcher,
        clock,
        RuntimeHooks {
            events_root: root.clone(),
            session_root: root,
            notify: Arc::new(|_| {}),
            env: Arc::new(|_, _| vec![]),
            release: Arc::new(|_| {}),
            todos: Arc::new(|_| vec![]),
            busy: Arc::new(|_| false),
            prepare: Arc::new(|_, _, _| None),
        },
    );
    (db, runtime)
}

fn wait_until(db: &Arc<Mutex<Connection>>, runtime: &Runtime, run: &str, status: &str) -> String {
    let mut now = String::new();
    for _ in 0..400 {
        now = pipelines::get(&db.lock().unwrap(), run)
            .unwrap()
            .unwrap()
            .status;
        if now == status && !runtime.is_driving(run) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    now
}

struct Counting(std::sync::atomic::AtomicUsize);

impl Launcher for Counting {
    fn launch(&self, _: &LaunchSpec) -> std::io::Result<Child> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Err(std::io::Error::other("counted"))
    }
}

/// Delivers one event to a Notify-only thread and runs it: (Inbox posts, phone
/// messages, the body posted, Copilot processes launched).
fn notify_only(
    template_id: &str,
    inputs: &[(&str, &str)],
    phone: Option<&str>,
    event: Event,
) -> (i64, i64, String, usize) {
    let conn = db();
    let root = temp_root();
    let mut config = thread(&conn, "x", template_id, inputs);
    if let Some(phone) = phone {
        config.phone = phone.into();
        pipelines::set_config(&conn, "x", &config).unwrap();
    }
    let run = deliver_event(&conn, &root, &event, &mut vec![])
        .unwrap()
        .started
        .remove(0);
    let launcher = Arc::new(Counting(Default::default()));
    let (db, runtime) = runtime(
        conn,
        launcher.clone(),
        Arc::new(periodic_runner::SystemClock),
        root.clone(),
    );
    runtime.kick(&run);
    assert_eq!(wait_until(&db, &runtime, &run, "done"), "done");
    let conn = db.lock().unwrap();
    let posted = count(
        &conn,
        "SELECT COUNT(*) FROM agent_messages WHERE workstream_id = 'x'",
    );
    let phone = count(
        &conn,
        "SELECT COUNT(*) FROM companion_messages WHERE tile_id = 'pipeline:x'",
    );
    let body: String = conn
        .query_row(
            "SELECT COALESCE((SELECT body FROM agent_messages WHERE workstream_id = 'x'), (SELECT text FROM companion_messages WHERE tile_id = 'pipeline:x'), '')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    drop(conn);
    std::fs::remove_dir_all(&root).ok();
    (
        posted,
        phone,
        body,
        launcher.0.load(std::sync::atomic::Ordering::SeqCst),
    )
}

#[test]
fn a_notify_step_posts_to_the_inbox_and_phone_without_a_copilot_process() {
    let problem = Event {
        source: "sync_problem".into(),
        subject: "server".into(),
        dedup_key: "cpu-1-started".into(),
        title: "CPU at 95%".into(),
        payload: serde_json::json!({ "kind": "cpu", "detail": "Look at the box." }),
        at: T0,
    };
    let (posted, phone, body, launched) = notify_only("sync-server", &[], None, problem);
    assert_eq!(
        (posted, phone, launched),
        (1, 1, 0),
        "no Copilot process ran"
    );
    assert!(
        body.contains("1. CPU at 95%\n   Look at the box."),
        "{body}"
    );
}

#[test]
fn the_pr_reviews_notify_step_goes_to_the_phone_only_and_only_once_turned_on() {
    let quiet = notify_only(
        "pr-reviews",
        &[("repository", "repo-1")],
        None,
        pr_event("repo-1", "c1", T0),
    );
    assert_eq!(
        (quiet.0, quiet.1, quiet.3),
        (0, 0, 0),
        "by default the PR inbox's entry is all, as before"
    );
    let (posted, phone, body, launched) = notify_only(
        "pr-reviews",
        &[("repository", "repo-1")],
        Some("every"),
        pr_event("repo-1", "c1", T0),
    );
    assert_eq!((posted, phone, launched), (0, 1, 0));
    assert!(
        body.contains("1. New comment on PR c1\n   Looks good, one nit."),
        "{body}"
    );
}

#[cfg(unix)]
mod process {
    use super::*;

    /// A Copilot that answers with the text in `ANSWER`, or hangs on `hang`.
    struct Says(&'static str);

    impl Launcher for Says {
        fn launch(&self, spec: &LaunchSpec) -> std::io::Result<Child> {
            let mut real = spec.clone();
            real.program = "sh".into();
            real.args = if self.0 == "hang" {
                vec!["-c".into(), "sleep 30".into()]
            } else {
                vec![
                    "-c".into(),
                    format!(
                        r#"echo '{{"type":"session.start","data":{{"sessionId":"S"}}}}'; echo '{{"type":"assistant.message","data":{{"content":"{}","phase":"final_answer"}}}}'"#,
                        self.0
                    ),
                ]
            };
            periodic_runner::SystemLauncher.launch(&real)
        }
    }

    fn triage_run(answer: &'static str) -> (Arc<Mutex<Connection>>, Arc<Runtime>, String, PathBuf) {
        let conn = db();
        let root = temp_root();
        thread(&conn, "x", "ado-pipeline-watch", &[("pipeline", X)]);
        conn.execute(
            "UPDATE workstreams SET directory = ?1 WHERE id = 'x'",
            [root.to_string_lossy()],
        )
        .unwrap();
        let run = deliver_event(
            &conn,
            &root,
            &failed_run("contoso/app/11", 1, "main", T0),
            &mut vec![],
        )
        .unwrap()
        .started
        .remove(0);
        let (db, runtime) = runtime(
            conn,
            Arc::new(Says(answer)),
            Arc::new(periodic_runner::SystemClock),
            root.clone(),
        );
        runtime.kick(&run);
        (db, runtime, run, root)
    }

    #[test]
    fn a_no_issue_triage_leaves_no_trace_and_an_issue_posts_one_triage_entry_and_tells_the_phone() {
        let (db, runtime, run, root) = triage_run("NO_ISSUE: flaky network");
        assert_eq!(wait_until(&db, &runtime, &run, "done"), "done");
        let conn = db.lock().unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM agent_messages"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_messages"), 0);
        drop(conn);
        std::fs::remove_dir_all(&root).ok();

        let (db, runtime, run, root) = triage_run("ISSUE: the build script broke");
        assert_eq!(wait_until(&db, &runtime, &run, "done"), "done");
        let conn = db.lock().unwrap();
        // An ADO pipeline watch's ISSUE is the Inbox's triage entry (Phase 4).
        let entries = crate::pipeline_triage::entries(&conn).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].brief.status, "issue");
        assert_eq!(
            entries[0].brief.summary.as_deref(),
            Some("the build script broke")
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM agent_messages"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_messages"), 1);
        drop(conn);
        std::fs::remove_dir_all(&root).ok();
    }

    /// Time runs a thousand times faster, so a one-minute timeout passes in 60 ms.
    struct Fast(std::time::Instant);

    impl Clock for Fast {
        fn now_ms(&self) -> u64 {
            self.0.elapsed().as_millis() as u64 * 1000
        }
        fn poll(&self) -> std::time::Duration {
            std::time::Duration::from_millis(10)
        }
    }

    #[test]
    fn a_step_that_runs_past_its_threads_timeout_is_stopped_and_the_run_fails() {
        let conn = db();
        let root = temp_root();
        let mut config = thread(&conn, "x", "ado-pipeline-watch", &[("pipeline", X)]);
        config.limits = Some(Limits {
            cap_24h: 10,
            timeout_minutes: 1,
            keep_runs: 10,
        });
        pipelines::set_config(&conn, "x", &config).unwrap();
        conn.execute(
            "UPDATE workstreams SET directory = ?1 WHERE id = 'x'",
            [root.to_string_lossy()],
        )
        .unwrap();
        let run = deliver_event(
            &conn,
            &root,
            &failed_run("contoso/app/11", 1, "main", T0),
            &mut vec![],
        )
        .unwrap()
        .started
        .remove(0);
        let (db, runtime) = runtime(
            conn,
            Arc::new(Says("hang")),
            Arc::new(Fast(std::time::Instant::now())),
            root.clone(),
        );
        runtime.kick(&run);
        assert_eq!(wait_until(&db, &runtime, &run, "failed"), "failed");
        let stored = pipelines::get(&db.lock().unwrap(), &run).unwrap().unwrap();
        assert_eq!(
            stored.engine.gate.unwrap().text,
            pipelines::timed_out_text(1)
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_finished_run_starts_the_next_with_the_events_that_waited() {
        let conn = db();
        let root = temp_root();
        thread(&conn, "x", "ado-pipeline-watch", &[("pipeline", X)]);
        conn.execute(
            "UPDATE workstreams SET directory = ?1 WHERE id = 'x'",
            [root.to_string_lossy()],
        )
        .unwrap();
        let run = deliver_event(
            &conn,
            &root,
            &failed_run("contoso/app/11", 1, "main", T0),
            &mut vec![],
        )
        .unwrap()
        .started
        .remove(0);
        // Queued while the first run goes: picked up when it ends.
        deliver_event(
            &conn,
            &root,
            &failed_run("contoso/app/11", 2, "main", T0 + 1),
            &mut vec![],
        )
        .unwrap();
        let (db, runtime) = runtime(
            conn,
            Arc::new(Says("NO_ISSUE: fine")),
            Arc::new(periodic_runner::SystemClock),
            root.clone(),
        );
        runtime.kick(&run);
        let mut all = vec![];
        for _ in 0..400 {
            all = runs(&db.lock().unwrap(), "x");
            if all.len() == 2
                && all
                    .iter()
                    .all(|r| r.status == "done" && !runtime.is_driving(&r.id))
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert_eq!(all.len(), 2);
        let next = all.iter().find(|r| r.id != run).unwrap();
        assert_eq!(next.status, "done");
        assert_eq!(next.config.batch[0].title, "Run 2 failed on main");
        std::fs::remove_dir_all(&root).ok();
    }
}

fn sync_problem(kind: &str, key: &str, at: i64) -> Event {
    Event {
        source: "sync_problem".into(),
        subject: "server".into(),
        dedup_key: key.into(),
        title: format!("Sync server {kind}"),
        payload: serde_json::json!({ "kind": kind, "detail": "What to check." }),
        at,
    }
}

/// C3: a kind muted in a thread's settings delivers nothing to it, until the mute ends.
#[test]
fn a_kind_muted_in_a_thread_delivers_nothing_to_it() {
    let conn = db();
    let root = temp_root();
    let mut config = thread(&conn, "sync", "sync-server", &[]);
    config.mutes.insert("doc_size".into(), T0 + HOUR);
    pipelines::set_config(&conn, "sync", &config).unwrap();
    let muted = deliver_event(
        &conn,
        &root,
        &sync_problem("doc_size:abc", "doc_size:abc-1-started", T0),
        &mut vec![],
    )
    .unwrap();
    assert_eq!(muted.muted, ["sync"]);
    assert!(muted.queued.is_empty());
    assert_eq!(
        count(&conn, "SELECT COUNT(*) FROM monitor_events"),
        0,
        "nothing is kept"
    );
    let other = deliver_event(
        &conn,
        &root,
        &sync_problem("cpu", "cpu-1-started", T0),
        &mut vec![],
    )
    .unwrap();
    assert_eq!(other.queued, ["sync"]);
    let later = deliver_event(
        &conn,
        &root,
        &sync_problem("doc_size:abc", "doc_size:abc-2-started", T0 + 2 * HOUR),
        &mut vec![],
    )
    .unwrap();
    assert_eq!(later.queued, ["sync"], "the mute has ended");
}
