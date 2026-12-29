//! Tests of `agent_turn.rs`, which includes them under `#[cfg(test)]`.

use super::*;
use crate::handoff::{ask_for_brief, ask_to_finish, finish, recover, save_proposal, Proposal};
use crate::handoff::{Entry, StartOptions};
use serde_json::json;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;

/// Each test has its own session, as what holds one is known app-wide.
struct World {
    db: Arc<Mutex<Connection>>,
    root: PathBuf,
    session: String,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn world(tile_type: &str) -> World {
    let session = uuid::Uuid::new_v4().to_string();
    let root = std::env::temp_dir().join(format!("ws-turn-{session}"));
    std::fs::create_dir_all(root.join(&session)).unwrap();
    std::fs::write(root.join(&session).join("events.jsonl"), "{}\n").unwrap();
    let db = Connection::open_in_memory().unwrap();
    crate::db::init_db(&db).unwrap();
    let config = if tile_type == "pair_pilot" {
        json!({ "pair": { "sessionId": session } })
    } else {
        json!({ "copilot_session_id": session })
    };
    db.execute(
        "INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('w1', 'Tour', ?1, '1', '1')",
        [root.to_string_lossy()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES ('t1', 'w1', ?1, ?2, '1', '1')",
        [tile_type, &config.to_string()],
    )
    .unwrap();
    World {
        db: Arc::new(Mutex::new(db)),
        root,
        session,
    }
}

impl World {
    fn claim(&self, ask: &str) -> Result<Option<AgentTurn>, String> {
        claim(&self.db.lock().unwrap(), ask, &self.root, &|_| false)
    }
    fn ask(&self) -> String {
        ask_to_finish(&self.db.lock().unwrap(), "w1", "t1")
            .unwrap()
            .id
    }
    fn status(&self, ask: &str) -> (String, Option<String>) {
        let ask = handoff::get_ask(&self.db.lock().unwrap(), ask).unwrap();
        (ask.status, ask.error)
    }
}

/// Runs a shell script in place of Copilot.
struct Script(String);

impl Launcher for Script {
    fn launch(&self, spec: &LaunchSpec) -> std::io::Result<std::process::Child> {
        let mut command = Command::new("sh");
        command
            .args(["-c", &self.0])
            .current_dir(&spec.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        command.spawn()
    }
}

#[test]
fn a_brief_can_be_asked_of_a_workstream_in_any_mode() {
    for tile_type in ["pipeline", "pair_pilot", "copilot_session"] {
        let w = world(tile_type);
        let options = StartOptions {
            goal: "Next".into(),
            parent_workstream_id: Some("w1".into()),
            parent_tile_id: Some("t1".into()),
            ..Default::default()
        };
        let ask = ask_for_brief(&w.db.lock().unwrap(), &options);
        assert!(ask.is_ok(), "{tile_type}: {ask:?}");
    }
}

#[test]
fn one_turn_resumes_the_workstreams_own_session_and_holds_it() {
    let w = world("pipeline");
    let ask = w.ask();
    let turn = w.claim(&ask).unwrap().expect("it is free");
    assert_eq!(turn.cwd, w.root.to_string_lossy());
    assert!(turn.args.contains(&format!("--resume={}", w.session)));
    assert!(turn.args.iter().any(|a| a.contains("ws.finish_proposal")));
    assert_eq!(w.status(&ask).0, "asked");
    assert!(holds(&w.session));
    let db = w.db.lock().unwrap();
    assert_eq!(state(&db, "t1", &|_| false).unwrap(), "busy");
    let refused =
        crate::pipelines::set_mode(&db, "w1", "t1", "conversation", "{}", &mut vec![]).unwrap_err();
    assert!(refused.contains("answering"), "{refused}");
    drop(db);
    drop(turn);
    assert!(!holds(&w.session), "let go with the turn");
}

#[test]
fn the_turn_may_only_run_the_workstreams_command() {
    assert_eq!(
        restricted(Some(
            "agency copilot --yolo --model m --allow-all-tools=true"
        )),
        "agency copilot --model m --allow-tool=shell(workstreams:*)"
    );
    assert!(!restricted(None).contains("--yolo"));
}

#[test]
fn it_waits_while_something_else_uses_the_session() {
    let w = world("pipeline");
    let ask = w.ask();
    {
        let db = w.db.lock().unwrap();
        assert_eq!(state(&db, "t1", &|_| true).unwrap(), "busy");
        assert!(claim(&db, &ask, &w.root, &|_| true).unwrap().is_none());
    }
    assert_eq!(w.status(&ask).0, "waiting");
    assert!(!holds(&w.session));
    assert_eq!(
        state(&w.db.lock().unwrap(), "t1", &|_| false).unwrap(),
        "stopped"
    );
}

#[test]
fn a_pipeline_that_never_ran_has_nobody_to_ask() {
    let w = world("pipeline");
    std::fs::remove_dir_all(w.root.join(&w.session)).unwrap();
    let error = w.claim(&w.ask()).expect_err("refused");
    assert!(error.contains("hasn't run yet"), "{error}");
    assert!(!holds(&w.session));
}

#[cfg(unix)]
#[test]
fn an_agent_that_ends_without_answering_says_so_and_an_answer_stays() {
    let w = world("pipeline");
    let clock = crate::periodic_runner::SystemClock;
    let ask = w.ask();
    let turn = w.claim(&ask).unwrap().unwrap();
    run(&w.db, &Script("true".into()), &clock, turn, vec![]);
    let (status, error) = w.status(&ask);
    assert_eq!(status, "failed");
    assert!(error.unwrap().contains("without answering"));

    let ask = w.ask();
    let turn = w.claim(&ask).unwrap().unwrap();
    run(
        &w.db,
        &Script("echo no login >&2; exit 3".into()),
        &clock,
        turn,
        vec![],
    );
    assert!(w.status(&ask).1.unwrap().contains("no login"));

    let ask = w.ask();
    let turn = w.claim(&ask).unwrap().unwrap();
    save_proposal(
        &w.db.lock().unwrap(),
        &ask,
        "w1",
        &Proposal {
            outcome: "Done".into(),
            ..Default::default()
        },
    )
    .unwrap();
    run(&w.db, &Script("exit 1".into()), &clock, turn, vec![]);
    assert_eq!(w.status(&ask).0, "ready", "its answer had arrived");
}

#[cfg(unix)]
#[test]
fn archiving_the_workstream_stops_the_turn() {
    let w = world("pipeline");
    let ask = w.ask();
    let turn = w.claim(&ask).unwrap().unwrap();
    let db = Arc::clone(&w.db);
    let worker = std::thread::spawn(move || {
        run(
            &db,
            &Script("sleep 60".into()),
            &crate::periodic_runner::SystemClock,
            turn,
            vec![],
        )
    });
    let started = std::time::Instant::now();
    std::thread::sleep(Duration::from_millis(300));
    finish(&w.db.lock().unwrap(), "w1", &Proposal::default()).unwrap();
    worker.join().unwrap();
    assert!(started.elapsed() < Duration::from_secs(20));
    assert!(!holds(&w.session));
}

#[test]
fn an_app_that_closed_mid_turn_asks_again_only_where_the_turn_was_its_own() {
    for (tile_type, expected) in [
        ("pipeline", "waiting"),
        ("pair_pilot", "waiting"),
        ("copilot_session", "asked"),
    ] {
        let w = world(tile_type);
        let ask = w.ask();
        let db = w.db.lock().unwrap();
        handoff::mark_sending(&db, &ask).unwrap();
        handoff::mark_asked(&db, &ask).unwrap();
        recover(&db, &w.root).unwrap();
        assert_eq!(
            handoff::get_ask(&db, &ask).unwrap().status,
            expected,
            "{tile_type}"
        );
    }
}

#[test]
fn what_it_achieved_reaches_later_agents_through_the_log() {
    let w = world("pipeline");
    let db = w.db.lock().unwrap();
    let topic = crate::topics::topic_of(&db, "w1").unwrap();
    let kept = Proposal {
        outcome: " Review mode shipped ".into(),
        entries: vec![Entry {
            text: "Comments need approval".into(),
            replaces: None,
        }],
        links: vec![],
    };
    finish(&db, "w1", &kept).unwrap();
    let log: Vec<_> = crate::topics::list_log(&db, &topic)
        .unwrap()
        .into_iter()
        .map(|e| (e.text.unwrap(), e.author_name.unwrap()))
        .collect();
    assert_eq!(
        log,
        [
            ("Finished: Review mode shipped".into(), "Tour".into()),
            ("Comments need approval".to_string(), "Tour".to_string())
        ]
    );
    let told = handoff::log_section(&db, &topic).unwrap().unwrap();
    assert!(told.contains("Finished: Review mode shipped"));
}
