//! Tests of `pipelines.rs`, which includes them under `#[cfg(test)]`.

use super::*;

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::init_db(&conn).unwrap();
    conn.execute_batch(
        "INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES ('w1', 'research', '/work', 'pipeline', 'x', 'x');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('t1', 'w1', 'pipeline', '{}', 'x', 'x');
         INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at) VALUES ('w2', 'pairing', '/pair', 'pairing', 'x', 'x');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('t2', 'w2', 'pair_pilot', '{\"pair\":{\"sessionId\":\"11111111-1111-4111-8111-111111111111\"}}', 'x', 'x');",
    )
    .unwrap();
    conn
}

fn template(id: &str) -> templates::PipelineTemplate {
    templates::builtins()
        .into_iter()
        .find(|t| t.id == id)
        .unwrap()
}

fn one_task(prompt: &str) -> Config {
    Config::new(
        template("one-task"),
        [("prompt".to_string(), prompt.to_string())].into(),
    )
}

fn feature() -> Config {
    Config::new(
        template("feature"),
        [("idea".to_string(), "Dark mode".to_string())].into(),
    )
}

fn temp_root() -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target/tmp")
        .join(format!("ws-pipe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    root
}

fn tile_config(conn: &Connection, tile: &str) -> serde_json::Value {
    let json: String = conn
        .query_row("SELECT config_json FROM tiles WHERE id = ?1", [tile], |r| {
            r.get(0)
        })
        .unwrap();
    serde_json::from_str(&json).unwrap()
}

fn runtime_with(
    conn: Connection,
    launcher: Arc<dyn Launcher>,
    root: PathBuf,
    busy: bool,
) -> (Arc<Mutex<Connection>>, Arc<Runtime>) {
    let db = Arc::new(Mutex::new(conn));
    let runtime = Runtime::new(
        Arc::clone(&db),
        launcher,
        Arc::new(periodic_runner::SystemClock),
        RuntimeHooks {
            events_root: root.clone(),
            session_root: root,
            notify: Arc::new(|_| {}),
            env: Arc::new(|_, _| vec![]),
            release: Arc::new(|_| {}),
            todos: Arc::new(|_| vec![]),
            busy: Arc::new(move |_| busy),
            prepare: Arc::new(|_, _, _, _| None),
        },
    );
    (db, runtime)
}

struct Counting(std::sync::atomic::AtomicUsize);

impl Launcher for Counting {
    fn launch(&self, _: &LaunchSpec) -> std::io::Result<Child> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Err(std::io::Error::other("counted"))
    }
}

#[test]
fn a_run_drives_the_workstreams_own_session_giving_it_one_when_it_has_none() {
    let conn = db();
    let root = temp_root();
    let run = start(
        &conn,
        &root,
        "w1",
        one_task("Summarise"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    let config = tile_config(&conn, "t1");
    assert_eq!(config["copilot_session_id"], run.session_id.as_str());
    assert_eq!(run.directory, "/work");
    assert!(
        !run.engine.session_started,
        "a new session is created by the first turn"
    );
    // A pairing workstream's session is Pair Pilot's, and it runs no pipeline until switched.
    assert_eq!(
        session_of(&conn, "w2").unwrap(),
        "11111111-1111-4111-8111-111111111111"
    );
    let refused = start(
        &conn,
        &root,
        "w2",
        one_task("Go"),
        None,
        "manual",
        &mut vec![],
    );
    assert!(refused.unwrap_err().contains("Pairing mode"));
    conn.execute(
        "UPDATE workstreams SET status = 'archived' WHERE id = 'w1'",
        [],
    )
    .unwrap();
    act(&conn, &run.id, Action::Stop, None, &mut vec![]).unwrap();
    let archived = start(
        &conn,
        &root,
        "w1",
        one_task("Go"),
        None,
        "manual",
        &mut vec![],
    );
    assert!(archived.unwrap_err().contains("archived"));
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_workstream_runs_one_pipeline_at_a_time() {
    let conn = db();
    let root = temp_root();
    start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    let error = start(
        &conn,
        &root,
        "w1",
        one_task("B"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap_err();
    assert!(error.contains("already running"), "{error}");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn starting_at_a_later_step_skips_the_earlier_ones_and_names_their_files() {
    let conn = db();
    let root = temp_root();
    let session = session_of(&conn, "w1").unwrap();
    let dir = root.join(&session).join("files/features/dark-mode");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("grill-me.md"), "# Grill\n").unwrap();
    std::fs::write(root.join(&session).join("events.jsonl"), "").unwrap();
    let run = start(
        &conn,
        &root,
        "w1",
        feature(),
        Some("spec"),
        "manual",
        &mut vec![],
    )
    .unwrap();
    assert!(run.engine.session_started, "an existing session is resumed");
    assert_eq!(run.engine.steps["grill"], engine::StepState::Skipped);
    let log = read_log(&conn, &run.id).unwrap();
    assert!(
        log.iter().any(|e| e.text.contains("grill-me.md")),
        "{:?}",
        log.iter().map(|e| &e.text).collect::<Vec<_>>()
    );
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn an_unknown_start_step_is_refused() {
    let conn = db();
    let root = temp_root();
    let error = start(
        &conn,
        &root,
        "w1",
        feature(),
        Some("nope"),
        "manual",
        &mut vec![],
    )
    .unwrap_err();
    assert!(error.contains("nope"), "{error}");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_finished_run_puts_its_answer_in_the_inbox() {
    let conn = db();
    let root = temp_root();
    let mut run = start(
        &conn,
        &root,
        "w1",
        one_task("Summarise"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    engine::advance(&mut run.engine, &run.config);
    engine::begin_step(&mut run.engine, &run.config).unwrap();
    let mut effects = engine::complete_step(
        &mut run.engine,
        &run.config,
        Outcome::Ok {
            answer: Some("Three findings.".into()),
        },
    );
    effects.extend(engine::advance(&mut run.engine, &run.config));
    commit(&conn, &mut run, &effects, &mut vec![]).unwrap();
    assert_eq!(get(&conn, &run.id).unwrap().unwrap().status, "done");
    let (title, body, tile): (String, String, String) = conn
        .query_row("SELECT title, body, tile_id FROM agent_messages", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .unwrap();
    assert!(title.contains("finished"), "{title}");
    assert!(body.contains("Three findings."), "{body}");
    assert_eq!(tile, "t1", "it opens the workstream's tile");
    let phone: Vec<String> = conn
        .prepare("SELECT text FROM companion_messages WHERE tile_id = ?1")
        .unwrap()
        .query_map([phone_thread(&run.workstream_id)], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(phone.len(), 1, "one phone message");
    assert!(phone[0].contains("Three findings."), "{phone:?}");
    assert!(current(&conn, "w1").unwrap().is_none());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn switching_away_pauses_the_run_and_switching_back_goes_on() {
    let conn = db();
    let root = temp_root();
    let run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    pause_for_switch(&conn, "w1", &mut vec![]).unwrap();
    assert!(get(&conn, &run.id).unwrap().unwrap().engine.paused);
    let (db, runtime) = runtime_with(
        conn,
        Arc::new(Counting(Default::default())),
        root.clone(),
        false,
    );
    assert!(
        runtime.next_turn(&run.id).is_none(),
        "a paused run starts nothing"
    );
    let resumed = continue_after_switch(&db.lock().unwrap(), "w1", &mut vec![]).unwrap();
    assert_eq!(resumed.as_deref(), Some(run.id.as_str()));
    assert!(runtime.next_turn(&run.id).is_some(), "the next step starts");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_refused_switch_changes_nothing_and_a_stale_config_keeps_the_session() {
    let conn = db();
    let root = temp_root();
    let mut run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    engine::advance(&mut run.engine, &run.config);
    engine::begin_step(&mut run.engine, &run.config).unwrap();
    save(&conn, &mut run).unwrap();
    // Mid-step: refused, and neither the tile, the mode nor the run changed.
    let error = set_mode(&conn, "w1", "t1", "conversation", "{}", &mut vec![]).unwrap_err();
    assert_eq!(error, engine::BUSY);
    assert_eq!(mode_of(&conn, "w1").unwrap(), "pipeline");
    let tile_type: String = conn
        .query_row("SELECT tile_type FROM tiles WHERE id = 't1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(tile_type, "pipeline");
    assert!(!get(&conn, &run.id).unwrap().unwrap().engine.paused);
    // Between steps, a config built from the tile as it was before the run
    // gave it a session still names that session.
    let mut run = get(&conn, &run.id).unwrap().unwrap();
    engine::complete_step(
        &mut run.engine,
        &run.config,
        Outcome::Ok {
            answer: Some("Done.".into()),
        },
    );
    save(&conn, &mut run).unwrap();
    let switched = set_mode(
        &conn,
        "w1",
        "t1",
        "conversation",
        "{\"cwd\":\"/work\"}",
        &mut vec![],
    )
    .unwrap();
    // The UI launches from what was committed, so it gets the kept session too.
    let returned: serde_json::Value = serde_json::from_str(&switched.config_json).unwrap();
    assert_eq!(returned["copilot_session_id"], run.session_id.as_str());
    let config = tile_config(&conn, "t1");
    assert_eq!(config["copilot_session_id"], run.session_id.as_str());
    assert_eq!(config["cwd"], "/work");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn only_the_main_tile_switches_the_workstreams_mode() {
    let conn = db();
    conn.execute(
        "INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('helper', 'w1', 'copilot_session', '{}', 'y', 'y')",
        [],
    )
    .unwrap();
    let refused = set_mode(&conn, "w1", "helper", "pairing", "{}", &mut vec![]);
    assert_eq!(refused.unwrap_err(), NOT_MAIN_TILE);
    assert_eq!(mode_of(&conn, "w1").unwrap(), "pipeline");
}

#[test]
fn the_phone_stops_a_run_mid_turn_and_a_reply_for_another_run_is_refused() {
    let conn = db();
    let root = temp_root();
    let mut run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    engine::advance(&mut run.engine, &run.config);
    engine::begin_step(&mut run.engine, &run.config).unwrap();
    save(&conn, &mut run).unwrap();
    let stale = phone_reply_to_workstream(
        &conn,
        &root,
        "w1",
        "stop",
        None,
        Some("an-older-run"),
        &mut vec![],
    );
    assert_eq!(stale.unwrap_err(), STALE_RUN);
    let none_seen = phone_reply_to_workstream(
        &conn,
        &root,
        "w1",
        "approve",
        Some("g1"),
        Some(""),
        &mut vec![],
    );
    assert_eq!(none_seen.unwrap_err(), STALE_RUN);
    let stopped = phone_reply_to_workstream(
        &conn,
        &root,
        "w1",
        "Stop.",
        None,
        Some(&run.id),
        &mut vec![],
    )
    .unwrap();
    assert_eq!(stopped.status, "stopped");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn archiving_or_deleting_stops_the_current_run() {
    let conn = db();
    let root = temp_root();
    let run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    stop_for_workstream(&conn, "w1").unwrap();
    assert_eq!(get(&conn, &run.id).unwrap().unwrap().status, "stopped");
    stop_for_workstream(&conn, "w1").unwrap();
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_paused_run_goes_on_only_in_pipeline_mode() {
    let conn = db();
    let root = temp_root();
    let run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    pause_for_switch(&conn, "w1", &mut vec![]).unwrap();
    conn.execute(
        "UPDATE workstreams SET mode = 'conversation' WHERE id = 'w1'",
        [],
    )
    .unwrap();
    let refused = act(&conn, &run.id, Action::Continue, None, &mut vec![]);
    assert!(refused.unwrap_err().contains("another mode"));
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_switch_is_refused_while_a_step_runs() {
    let conn = db();
    let root = temp_root();
    let mut run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    engine::advance(&mut run.engine, &run.config);
    engine::begin_step(&mut run.engine, &run.config).unwrap();
    save(&conn, &mut run).unwrap();
    let error = pause_for_switch(&conn, "w1", &mut vec![]).unwrap_err();
    assert_eq!(error, engine::BUSY);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_session_open_elsewhere_pauses_the_run_instead_of_spawning() {
    let conn = db();
    let root = temp_root();
    let run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    let launcher = Arc::new(Counting(Default::default()));
    let (db, runtime) = runtime_with(conn, launcher.clone(), root.clone(), true);
    assert!(runtime.next_turn(&run.id).is_none());
    assert_eq!(launcher.0.load(std::sync::atomic::Ordering::SeqCst), 0);
    let stored = get(&db.lock().unwrap(), &run.id).unwrap().unwrap();
    assert!(stored.engine.paused);
    let log = read_log(&db.lock().unwrap(), &run.id).unwrap();
    assert!(log.iter().any(|e| e.text == SESSION_BUSY));
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn gates_are_acted_on_by_id_and_phone_replies_approve_or_stop() {
    let conn = db();
    let root = temp_root();
    let mut config = feature();
    config.skip.insert("grill".into(), true);
    config.skip.insert("grill-gate".into(), true);
    config.skip.insert("spec".into(), true);
    let mut run = start(&conn, &root, "w1", config, None, "manual", &mut vec![]).unwrap();
    let effects = engine::advance(&mut run.engine, &run.config);
    commit(&conn, &mut run, &effects, &mut vec![]).unwrap();
    let gate = run.engine.gate.clone().expect("acceptance gate");
    assert_eq!(
        act(&conn, &run.id, Action::Approve, None, &mut vec![]).unwrap_err(),
        GATE_REQUIRED
    );
    assert!(phone_reply(&conn, &run.id, "maybe", Some(&gate.id), &mut vec![]).is_err());
    phone_reply(&conn, &run.id, "Approve.", Some(&gate.id), &mut vec![]).unwrap();
    let after = get(&conn, &run.id).unwrap().unwrap();
    assert!(after.engine.gate.is_none());
    let error = phone_reply(&conn, &run.id, "stop", Some(&gate.id), &mut vec![]).unwrap_err();
    assert_eq!(error, engine::STALE_GATE);
    act(&conn, &run.id, Action::Stop, None, &mut vec![]).unwrap();
    assert_eq!(get(&conn, &run.id).unwrap().unwrap().status, "stopped");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_config_update_keeps_the_template_and_logs_each_change() {
    let conn = db();
    let root = temp_root();
    let run = start(&conn, &root, "w1", feature(), None, "manual", &mut vec![]).unwrap();
    let mut next = run.config.clone();
    next.phone = "none".into();
    next.template.steps.clear();
    act(
        &conn,
        &run.id,
        Action::UpdateConfig(Box::new(next)),
        None,
        &mut vec![],
    )
    .unwrap();
    let after = get(&conn, &run.id).unwrap().unwrap();
    assert_eq!(after.config.template, run.config.template);
    assert_eq!(after.config.phone, "none");
    let texts: Vec<String> = read_log(&conn, &run.id)
        .unwrap()
        .into_iter()
        .map(|e| e.text)
        .collect();
    assert!(
        texts
            .iter()
            .any(|t| t.starts_with("Phone notifications set to None")),
        "{texts:?}"
    );
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn the_app_starting_stops_a_run_left_mid_step_at_a_failure_gate() {
    let conn = db();
    let root = temp_root();
    let mut run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    engine::advance(&mut run.engine, &run.config);
    engine::begin_step(&mut run.engine, &run.config).unwrap();
    save(&conn, &mut run).unwrap();
    assert_eq!(interrupt_stale(&conn).unwrap(), vec![run.id.clone()]);
    let after = get(&conn, &run.id).unwrap().unwrap();
    assert_eq!(after.engine.gate.unwrap().kind, "failure");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn the_pipeline_settings_are_saved_per_workstream() {
    let conn = db();
    let root = temp_root();
    start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    let saved = pipeline(&conn, "w1").unwrap().unwrap();
    assert_eq!(saved.config.template.id, "one-task");
    assert_eq!(pipelines(&conn).unwrap().len(), 1);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_pipeline_runs_on_its_own_by_schedule_or_event_and_only_in_pipeline_mode() {
    let conn = db();
    set_config(&conn, "w1", &one_task("x")).unwrap();
    assert_eq!(automations(&conn).unwrap(), [], "run by hand");
    crate::pipeline_schedule::set_schedule(
        &conn,
        "w1",
        Some(&serde_json::json!({ "kind": "interval", "minutes": 30 })),
        1_000,
    )
    .unwrap();
    let only = |by: &'static str, paused: bool| {
        vec![Automation {
            workstream_id: "w1".into(),
            by,
            paused,
        }]
    };
    assert_eq!(automations(&conn).unwrap(), only("schedule", false));
    crate::pipeline_schedule::set_paused(&conn, "w1", true, 2_000).unwrap();
    assert_eq!(automations(&conn).unwrap(), only("schedule", true));
    crate::pipeline_schedule::set_schedule(&conn, "w1", None, 3_000).unwrap();
    let mut watching = Config::new(template("sync-server"), Default::default());
    watching.trigger = Some(templates::EventTrigger {
        source: "sync_problem".into(),
        subject: "server".into(),
    });
    set_config(&conn, "w1", &watching).unwrap();
    assert_eq!(automations(&conn).unwrap(), only("event", false));
    conn.execute("UPDATE workstreams SET mode = 'conversation'", [])
        .unwrap();
    assert_eq!(automations(&conn).unwrap(), []);
}

#[test]
fn a_model_flag_is_added_unless_the_command_sets_one() {
    let spawn = engine::Spawn {
        kind: "turn",
        step: "task".into(),
        event_id: None,
        prompt: "Go".into(),
        model: Some("gpt-x".into()),
        first: true,
    };
    let (_, args) = turn_argv(None, &spawn, "s").unwrap();
    assert!(args.windows(2).any(|w| w == ["--model", "gpt-x"]));
    let (_, args) = turn_argv(Some("copilot --model=other"), &spawn, "s").unwrap();
    assert!(!args.iter().any(|a| a == "gpt-x"));
}

#[cfg(unix)]
mod process {
    use super::*;
    use std::time::Duration;

    struct Answers;

    impl Launcher for Answers {
        fn launch(&self, spec: &LaunchSpec) -> std::io::Result<Child> {
            let mut real = spec.clone();
            real.program = "sh".into();
            real.args = vec![
                "-c".into(),
                r#"echo '{"type":"session.start","data":{"sessionId":"S"}}'; echo '{"type":"assistant.message","data":{"content":"All done.","phase":"final_answer"}}'"#.into(),
            ];
            periodic_runner::SystemLauncher.launch(&real)
        }
    }

    #[test]
    fn a_one_task_run_goes_to_done_with_its_answer() {
        let conn = db();
        let root = temp_root();
        conn.execute(
            "UPDATE workstreams SET directory = ?1 WHERE id = 'w1'",
            [root.to_string_lossy()],
        )
        .unwrap();
        let run = start(
            &conn,
            &root,
            "w1",
            one_task("Summarise"),
            None,
            "manual",
            &mut vec![],
        )
        .unwrap();
        let (db, runtime) = runtime_with(conn, Arc::new(Answers), root.clone(), false);
        runtime.kick(&run.id);
        let mut status = String::new();
        for _ in 0..400 {
            status = get(&db.lock().unwrap(), &run.id).unwrap().unwrap().status;
            if status == "done" && !runtime.is_driving(&run.id) {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(status, "done");
        let stored = get(&db.lock().unwrap(), &run.id).unwrap().unwrap();
        assert_eq!(stored.engine.answer.as_deref(), Some("All done."));
        std::fs::remove_dir_all(&root).ok();
    }
}

#[test]
fn the_mode_column_is_backfilled_once_from_the_tiles() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE workstreams (id TEXT PRIMARY KEY);
         CREATE TABLE tiles (id TEXT, workstream_id TEXT, tile_type TEXT);
         INSERT INTO workstreams VALUES ('chat'), ('pair'), ('both'), ('empty');
         INSERT INTO tiles VALUES ('a', 'chat', 'copilot_session'), ('b', 'pair', 'pair_pilot'),
           ('c', 'both', 'pair_pilot'), ('d', 'both', 'copilot_session');",
    )
    .unwrap();
    assert!(migrate_mode(&conn).unwrap());
    let mode = |id: &str| -> String {
        conn.query_row("SELECT mode FROM workstreams WHERE id = ?1", [id], |r| {
            r.get(0)
        })
        .unwrap()
    };
    assert_eq!(
        (mode("chat"), mode("pair"), mode("both"), mode("empty")),
        (
            "conversation".into(),
            "pairing".into(),
            "conversation".into(),
            "conversation".into()
        )
    );
    conn.execute(
        "UPDATE workstreams SET mode = 'pipeline' WHERE id = 'pair'",
        [],
    )
    .unwrap();
    assert!(!migrate_mode(&conn).unwrap());
    assert_eq!(mode("pair"), "pipeline", "a later start keeps the switch");
}

#[test]
fn a_switch_changes_the_main_tile_and_the_mode_and_keeps_the_session() {
    let conn = db();
    let root = temp_root();
    conn.execute(
        "UPDATE workstreams SET mode = 'pipeline' WHERE id = 'w1'",
        [],
    )
    .unwrap();
    let run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    let config = tile_config(&conn, "t1").to_string();
    let away = set_mode(&conn, "w1", "t1", "conversation", &config, &mut vec![]).unwrap();
    assert_eq!(away.kick, None);
    assert_eq!(mode_of(&conn, "w1").unwrap(), "conversation");
    assert!(
        get(&conn, &run.id).unwrap().unwrap().engine.paused,
        "leaving Pipeline pauses the run"
    );
    let kind: String = conn
        .query_row("SELECT tile_type FROM tiles WHERE id = 't1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(kind, "copilot_session");
    assert_eq!(session_of(&conn, "w1").unwrap(), run.session_id);
    let back = set_mode(
        &conn,
        "w1",
        "t1",
        "pipeline",
        &tile_config(&conn, "t1").to_string(),
        &mut vec![],
    )
    .unwrap();
    assert_eq!(
        back.kick.as_deref(),
        Some(run.id.as_str()),
        "entering Pipeline lets the run go on"
    );
    assert_eq!(back.config_json, tile_config(&conn, "t1").to_string());
    assert!(!get(&conn, &run.id).unwrap().unwrap().engine.paused);
    assert_eq!(tile_config(&conn, "t1")["switch_note"], true);
    assert!(set_mode(&conn, "w1", "t1", "pipeline", "{}", &mut vec![])
        .unwrap_err()
        .contains("already"));
    assert!(
        set_mode(&conn, "w1", "t2", "pairing", "{}", &mut vec![]).is_err(),
        "another workstream's tile"
    );
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_switch_away_from_a_step_in_flight_changes_nothing() {
    let conn = db();
    let root = temp_root();
    conn.execute(
        "UPDATE workstreams SET mode = 'pipeline' WHERE id = 'w1'",
        [],
    )
    .unwrap();
    let mut run = start(
        &conn,
        &root,
        "w1",
        one_task("A"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    engine::advance(&mut run.engine, &run.config);
    engine::begin_step(&mut run.engine, &run.config).unwrap();
    save(&conn, &mut run).unwrap();
    let error = set_mode(&conn, "w1", "t1", "conversation", "{}", &mut vec![]).unwrap_err();
    assert_eq!(error, engine::BUSY);
    assert_eq!(mode_of(&conn, "w1").unwrap(), "pipeline");
    let kind: String = conn
        .query_row("SELECT tile_type FROM tiles WHERE id = 't1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(kind, "pipeline");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn the_first_step_after_a_switch_opens_with_a_note_naming_the_mode_and_step() {
    let conn = db();
    let root = temp_root();
    conn.execute(
        "UPDATE tiles SET config_json = '{\"switch_note\":true}' WHERE id = 't1'",
        [],
    )
    .unwrap();
    let run = start(
        &conn,
        &root,
        "w1",
        one_task("Summarise"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    let (_db, runtime) = runtime_with(
        conn,
        Arc::new(Counting(Default::default())),
        root.clone(),
        false,
    );
    let turn = runtime.next_turn(&run.id).unwrap();
    assert!(
        turn.spawn
            .prompt
            .starts_with("[Workstreams: this workstream just switched to Pipeline mode."),
        "{}",
        turn.spawn.prompt
    );
    assert!(turn
        .spawn
        .prompt
        .contains("step 1 of 1 of the One task pipeline: Do the task"));
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn a_phone_reply_in_the_workstream_thread_runs_now_or_acts_on_the_run() {
    let conn = db();
    let root = temp_root();
    assert!(
        phone_reply_to_workstream(&conn, &root, "w1", "run now", None, None, &mut vec![])
            .unwrap_err()
            .contains("no pipeline")
    );
    set_config(&conn, "w1", &one_task("Summarise")).unwrap();
    assert!(phone_reply_to_workstream(
        &conn,
        &root,
        "w1",
        "approve",
        Some("g1"),
        None,
        &mut vec![]
    )
    .unwrap_err()
    .contains("run now"));
    let run =
        phone_reply_to_workstream(&conn, &root, "w1", "Run now.", None, None, &mut vec![]).unwrap();
    assert_eq!(run.trigger, "manual");
    assert!(
        phone_reply_to_workstream(&conn, &root, "w1", "run now", None, None, &mut vec![])
            .unwrap_err()
            .contains("already running")
    );
    let stopped =
        phone_reply_to_workstream(&conn, &root, "w1", "stop", Some("g1"), None, &mut vec![]);
    assert!(stopped.is_err(), "a stale gate is refused");
    assert_eq!(workstream_of_thread("pipeline:w1"), Some("w1"));
    assert_eq!(workstream_of_thread("tile-1"), None);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn the_old_run_tables_are_backed_up_then_dropped_once_with_their_tiles() {
    let dir = temp_root();
    let path = dir.join("ws.db");
    let conn = Connection::open(&path).unwrap();
    crate::db::init_db(&conn).unwrap();
    conn.execute_batch(
        "CREATE TABLE loop_specs (id TEXT PRIMARY KEY);
         INSERT INTO loop_specs VALUES ('spec-1');
         CREATE TABLE feature_runs (id TEXT PRIMARY KEY);
         INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('w9', 'old', '/o', 'x', 'x');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('p1', 'w9', 'periodic_session', '{}', 'x', 'x'), ('l1', 'w9', 'loop_control', '{}', 'x', 'x'), ('c1', 'w9', 'copilot_session', '{}', 'x', 'x');",
    )
    .unwrap();
    let backup = retire_old_runs(&conn).unwrap().expect("a backup");
    assert!(backup.ends_with("ws.db.before-pipelines.bak"), "{backup}");
    let kept = Connection::open(&backup).unwrap();
    let spec: String = kept
        .query_row("SELECT id FROM loop_specs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(spec, "spec-1", "the backup has the loop data");
    let tables: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name IN ('loop_specs', 'feature_runs')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(tables, 0);
    let tiles: Vec<String> = conn
        .prepare("SELECT tile_type FROM tiles WHERE workstream_id = 'w9'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(tiles, ["copilot_session"]);
    assert_eq!(retire_old_runs(&conn).unwrap(), None, "once");
    std::fs::remove_dir_all(&dir).ok();
}

fn ado_watch(triage: &str) -> Config {
    Config::new(
        template("ado-pipeline-watch"),
        [
            ("pipeline".to_string(), "contoso/app/11".to_string()),
            ("triage".to_string(), triage.to_string()),
        ]
        .into(),
    )
}

const NO_STEP: &str = "No step would run with these settings";

/// With triage on, only the triage step runs: skipping it leaves a run that
/// does nothing and tells nobody, so it isn't saved.
#[test]
fn settings_that_leave_no_step_to_run_are_refused() {
    let conn = db();
    let mut config = ado_watch("on");
    config.skip.insert("triage".into(), true);
    // The same words as `noStepRuns` in TypeScript.
    assert_eq!(
        set_config(&conn, "w1", &config).unwrap_err(),
        format!("{NO_STEP}: turn on “Triage”, or set “Triage” to “Off: just tell me”.")
    );
    let root = temp_root();
    let run = start(
        &conn,
        &root,
        "w1",
        ado_watch("on"),
        None,
        "manual",
        &mut vec![],
    )
    .unwrap();
    let update = Action::UpdateConfig(Box::new(config.clone()));
    let error = act(&conn, &run.id, update, None, &mut vec![]).unwrap_err();
    assert!(error.contains(NO_STEP), "{error}");
    // Triage off too: its Notify step runs, and the run keeps its own step.
    config.inputs.insert("triage".into(), "off".into());
    set_config(&conn, "w1", &config).unwrap();
    let update = Action::UpdateConfig(Box::new(config));
    let run = act(&conn, &run.id, update, None, &mut vec![]).unwrap();
    assert!(run
        .config
        .template
        .steps
        .iter()
        .any(|s| !run.config.is_skipped(s) && run.config.input_holds(s)));
    std::fs::remove_dir_all(&root).ok();
}

/// Settings saved that way before it was refused: the thread works, with the
/// step it left on.
#[test]
fn settings_already_saved_with_no_step_to_run_still_start() {
    let conn = db();
    let root = temp_root();
    let mut config = ado_watch("on");
    set_config(&conn, "w1", &config).unwrap();
    config.skip.insert("triage".into(), true);
    conn.execute(
        "UPDATE pipelines SET config_json = ?1 WHERE workstream_id = 'w1'",
        [serde_json::to_string(&config).unwrap()],
    )
    .unwrap();
    let run = crate::pipeline_schedule::run_now(&conn, &root, "w1", &mut vec![]).unwrap();
    assert_eq!(run.config.inputs["triage"], "off");
    assert!(run.config.input_holds(run.config.step("notify").unwrap()));
    std::fs::remove_dir_all(&root).ok();
}
