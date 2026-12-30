//! Tests of `pipeline_agent.rs`, which includes them under `#[cfg(test)]`.

use super::*;
use crate::agent_protocol::AgentRequest;
use rusqlite::Connection;

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::init_db(&conn).unwrap();
    conn.execute_batch(
        "INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('w1', 'mine', '/mine', 'x', 'x');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('t1', 'w1', 'copilot_session', '{}', 'x', 'x');
         INSERT INTO workstreams (id, name, directory, mode, created_by_session, created_at, updated_at)
           VALUES ('w2', 'digest', '/digest', 'pipeline', 't1', 'x', 'x');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('t2', 'w2', 'pipeline', '{}', 'x', 'x');
         INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('w3', 'other', '/other', 'x', 'x');",
    )
    .unwrap();
    conn
}

fn me() -> Caller {
    Caller::Agent {
        tile_id: "t1".into(),
        workstream_id: "w1".into(),
        process_key: "k".into(),
    }
}

fn call(db: &Connection, cmd: &str, params: Value) -> Result<CommandOutcome, AgentError> {
    let request = AgentRequest {
        cmd: cmd.into(),
        params,
        token: None,
    };
    let caller = me();
    crate::agent_registry::dispatch(
        &request,
        &CommandContext {
            db,
            caller: Some(&caller),
            provisioner: None,
            planning: None,
            prepared: None,
        },
    )
}

#[test]
fn templates_list_the_built_ins() {
    let db = db();
    let out = call(&db, "pipeline.templates", json!({})).unwrap();
    let ids: Vec<&str> = out.data["templates"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["id"].as_str())
        .collect();
    assert_eq!(&ids[..2], ["one-task", "feature"]);
}

#[test]
fn start_runs_now_waits_for_run_now_or_schedules() {
    let db = db();
    let run = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "digest", "input": "Summarise my PRs" }),
    )
    .unwrap();
    assert_eq!(run.data["workstreamId"], "w2");
    assert_eq!(run.data["config"]["inputs"]["prompt"], "Summarise my PRs");
    let id = run.data["id"].as_str().unwrap().to_string();
    assert!(call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "input": "again" })
    )
    .unwrap_err()
    .message
    .contains("already running"));
    call(&db, "pipeline.stop", json!({ "id": id })).unwrap();
    let saved = call(&db, "pipeline.start", json!({ "workstream": "w2", "template": "feature", "input": "Dark mode", "when": "manual" })).unwrap();
    assert_eq!(saved.data["config"]["template"]["id"], "feature");
    assert_eq!(saved.data["frequency"], Value::Null);
    let got = call(&db, "pipeline.get", json!({ "workstream": "w2" })).unwrap();
    assert_eq!(got.data["mode"], "pipeline");
    assert_eq!(got.data["runs"].as_array().unwrap().len(), 1);
    let scheduled = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "input": "x", "frequency": "every:30m" }),
    )
    .unwrap();
    assert_eq!(
        scheduled.data["frequency"],
        json!({ "kind": "interval", "minutes": 30 })
    );
    assert!(scheduled.data["nextRunAt"].is_i64());
    let fast = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "input": "x", "frequency": "every:2m" }),
    )
    .unwrap_err();
    assert_eq!(
        fast.message,
        "A schedule can't run more often than every 5 minutes."
    );
    // A later start step is for a run that starts now; nothing is saved otherwise.
    let later = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "template": "feature", "input": "Other", "when": "manual", "start_at": "plan" }),
    )
    .unwrap_err();
    assert_eq!(
        (later.code.as_str(), later.message.as_str()),
        ("BAD_PARAM", crate::pipelines::START_AT_NEEDS_NOW)
    );
    let kept = call(&db, "pipeline.get", json!({ "workstream": "w2" })).unwrap();
    assert_eq!(kept.data["pipeline"]["config"]["inputs"]["prompt"], "x");
    assert_eq!(
        call(
            &db,
            "pipeline.start",
            json!({ "workstream": "w2", "template": "nope" })
        )
        .unwrap_err()
        .code,
        "NO_TEMPLATE"
    );
    assert_eq!(
        call(
            &db,
            "pipeline.start",
            json!({ "workstream": "other", "input": "x" })
        )
        .unwrap_err()
        .code,
        "OUT_OF_SCOPE"
    );
}

#[test]
fn schedules_pause_resume_clear_and_run_now() {
    let db = db();
    call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "input": "x", "when": "manual" }),
    )
    .unwrap();
    let out = call(
        &db,
        "pipeline.schedule",
        json!({ "workstream": "w2", "frequency": "daily:09:00", "paused": "true" }),
    )
    .unwrap();
    assert_eq!(
        (
            out.data["frequency"]["kind"].as_str(),
            out.data["paused"].as_bool()
        ),
        (Some("daily"), Some(true))
    );
    let off = call(
        &db,
        "pipeline.schedule",
        json!({ "workstream": "w2", "frequency": "off" }),
    )
    .unwrap();
    assert_eq!(off.data["frequency"], Value::Null);
    assert!(call(
        &db,
        "pipeline.schedule",
        json!({ "workstream": "w2", "paused": "maybe" })
    )
    .is_err());
    let run = call(&db, "pipeline.run_now", json!({ "workstream": "w2" })).unwrap();
    assert_eq!(run.data["trigger"], "manual");
    let list = call(&db, "pipeline.list", json!({})).unwrap();
    assert_eq!(
        list.data["runs"][0]["headline"], "Running",
        "no runner has started its step"
    );
}

#[test]
fn gate_actions_need_the_gate_and_change_the_run() {
    let db = db();
    let config = json!({ "skip": { "grill": true, "grill-gate": true, "spec": true } });
    let run = call(&db, "pipeline.start", json!({ "workstream": "w2", "template": "feature", "input": "Dark mode", "config": config.to_string() })).unwrap();
    let id = run.data["id"].as_str().unwrap().to_string();
    // As the runner would: the acceptance gate is first.
    {
        let mut stored = pipelines::get(&db, &id).unwrap().unwrap();
        let effects = crate::pipeline_engine::advance(&mut stored.engine, &stored.config);
        pipelines::commit(&db, &mut stored, &effects, &mut vec![]).unwrap();
    }
    let got = call(&db, "pipeline.get", json!({ "id": id })).unwrap();
    let gate = got.data["run"]["engine"]["gate"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        call(&db, "pipeline.approve", json!({ "id": id }))
            .unwrap_err()
            .code,
        "MISSING_PARAM"
    );
    assert!(call(
        &db,
        "pipeline.request_changes",
        json!({ "id": id, "gate": gate, "text": "More tests" }),
    )
    .unwrap_err()
    .message
    .contains("nothing to change"));
    call(&db, "pipeline.approve", json!({ "id": id, "gate": gate })).unwrap();
    assert!(
        call(&db, "pipeline.approve", json!({ "id": id, "gate": gate })).is_err(),
        "the gate moved on"
    );
    let changed = call(
        &db,
        "pipeline.update_config",
        json!({ "id": id, "config": { "phone": "none" } }),
    )
    .unwrap();
    assert_eq!(changed.data["config"]["phone"], "none");
    assert_eq!(
        call(&db, "pipeline.update_config", json!({ "id": id }))
            .unwrap_err()
            .code,
        "MISSING_PARAM"
    );
    assert!(call(&db, "pipeline.kill_step", json!({ "id": id })).is_err());
    assert!(call(
        &db,
        "pipeline.answer",
        json!({ "id": id, "gate": "g9", "text": "x" })
    )
    .is_err());
    assert!(call(&db, "pipeline.retry", json!({ "id": id, "gate": "g9" })).is_err());
    assert!(call(
        &db,
        "pipeline.resume",
        json!({ "id": id, "gate": "g9", "text": "x" })
    )
    .is_err());
    call(&db, "pipeline.continue", json!({ "id": id })).unwrap();
    assert_eq!(
        call(&db, "pipeline.get", json!({ "id": "nope" }))
            .unwrap_err()
            .code,
        "NO_SUCH_RUN"
    );
}

#[test]
fn ws_mode_relays_to_the_app_and_refuses_what_it_cant_switch() {
    let db = db();
    let out = call(
        &db,
        "ws.mode",
        json!({ "workstream": "w2", "mode": "conversation" }),
    )
    .unwrap();
    assert_eq!(
        out.data["relay"],
        json!({ "tile_id": "t2", "cmd": "ws.mode", "params": { "mode": "conversation", "force": false } })
    );
    assert_eq!(
        call(
            &db,
            "ws.mode",
            json!({ "workstream": "w2", "mode": "pipeline" })
        )
        .unwrap_err()
        .code,
        "SAME_MODE"
    );
    assert_eq!(
        call(&db, "ws.mode", json!({ "mode": "pairing" }))
            .unwrap_err()
            .code,
        "SWITCH_SELF"
    );
    assert_eq!(
        call(
            &db,
            "ws.mode",
            json!({ "workstream": "w2", "mode": "drawing" })
        )
        .unwrap_err()
        .code,
        "BAD_PARAMS"
    );
    // A pipeline mid-step refuses before anything stops.
    let run = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "input": "x" }),
    )
    .unwrap();
    let mut stored = pipelines::get(&db, run.data["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    crate::pipeline_engine::advance(&mut stored.engine, &stored.config);
    crate::pipeline_engine::begin_step(&mut stored.engine, &stored.config).unwrap();
    pipelines::save(&db, &mut stored).unwrap();
    assert_eq!(
        call(
            &db,
            "ws.mode",
            json!({ "workstream": "w2", "mode": "conversation" })
        )
        .unwrap_err()
        .code,
        "SWITCH_BUSY"
    );
}

#[test]
fn a_monitor_thread_is_made_configured_fed_and_read_through_the_cli() {
    let db = db();
    let saved = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "digest", "template": "pr-reviews", "inputs": "{\"repository\":\"repo-1\"}",
                "config": { "limits": { "cap24h": 2 }, "phone": "none" } }),
    )
    .unwrap();
    assert_eq!(
        saved.data["config"]["trigger"]["subject"], "repo-1",
        "{}",
        saved.data
    );
    assert!(
        crate::pipelines::list(&db, Some("w2")).unwrap().is_empty(),
        "it waits for events"
    );
    let topic: String = db
        .query_row(
            "SELECT t.name FROM workstreams w JOIN topics t ON t.id = w.topic_id WHERE w.id = 'w2'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(topic, "PR reviews");
    let delivered = call(
        &db,
        "pipeline.event",
        json!({ "source": "pr_event", "subject": "repo-1", "title": "A vote on PR 9", "key": "v9",
                "payload": "{\"detail\":\"Approved\"}" }),
    )
    .unwrap();
    assert_eq!(delivered.data["queued"], json!(["w2"]));
    assert_eq!(delivered.data["started"].as_array().unwrap().len(), 1);
    let got = call(&db, "pipeline.get", json!({ "workstream": "w2" })).unwrap();
    assert_eq!(got.data["trigger"]["source"], "pr_event");
    assert_eq!(
        got.data["limits"],
        json!({ "cap24h": 2, "timeoutMinutes": 60, "keepRuns": 10 })
    );
    assert_eq!(got.data["events"][0]["title"], "A vote on PR 9");
    assert_eq!(got.data["runs"][0]["trigger"], "event");
    let bad = call(
        &db,
        "pipeline.event",
        json!({ "source": "mail", "subject": "x", "title": "t" }),
    );
    assert!(bad.is_err());
    let unsaid = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "template": "one-task", "input": "x", "when": "event" }),
    );
    assert_eq!(
        unsaid.unwrap_err().message,
        "Choose the event that starts it, and what to watch."
    );
}

#[test]
fn any_template_runs_on_the_event_an_agent_picks_and_keeps_it_until_told_otherwise() {
    let db = db();
    db.execute(
        "INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p1', 'app', '/app', 'x', 'x')",
        [],
    )
    .unwrap();
    let trigger = |out: CommandOutcome| out.data["config"]["trigger"].clone();
    let on_app = json!({ "source": "pr_event", "subject": "p1" });
    let saved = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "input": "Reply to reviewers", "event": "pr_event", "subject": "app" }),
    )
    .unwrap();
    assert_eq!(trigger(saved), on_app, "a repository by its name too");
    let delivered = call(
        &db,
        "pipeline.event",
        json!({ "source": "pr_event", "subject": "p1", "title": "A comment on PR 9", "key": "c9" }),
    )
    .unwrap();
    let run = delivered.data["started"][0].as_str().unwrap();
    call(&db, "pipeline.stop", json!({ "id": run })).unwrap();
    // Its task changes; what it watches stays.
    let again = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "input": "Only thank them" }),
    )
    .unwrap();
    assert_eq!(again.data["config"]["inputs"]["prompt"], "Only thank them");
    assert_eq!(trigger(again), on_app);
    let update = |params: Value| call(&db, "pipeline.update_config", params);
    let moved = update(json!({ "workstream": "w2", "event": "ado_run_failed", "subject": "https://dev.azure.com/O/P/_build?definitionId=3" })).unwrap();
    assert_eq!(
        trigger(moved),
        json!({ "source": "ado_run_failed", "subject": "o/p/3" })
    );
    let off = update(json!({ "workstream": "w2", "when": "manual" })).unwrap();
    assert_eq!(trigger(off), Value::Null);
    assert!(update(json!({ "workstream": "w2", "when": "event" }))
        .unwrap_err()
        .message
        .starts_with("Choose the event"));
    let refused = |params: Value| call(&db, "pipeline.start", params).unwrap_err();
    for (params, why) in [
        (
            json!({ "event": "pr_event" }),
            "Missing required parameter: subject",
        ),
        (
            json!({ "subject": "app" }),
            "Missing required parameter: event",
        ),
        (
            json!({ "event": "pr_event", "subject": "nope" }),
            "No repository matches nope",
        ),
        (
            json!({ "event": "pr_event", "subject": "app", "when": "manual" }),
            "only when it runs on an event",
        ),
        (
            json!({ "event": "sync_problem", "subject": "server" }),
            "Sync server template",
        ),
        (
            json!({ "event": "pr_event", "subject": "app", "template": "ado-pipeline-watch" }),
            "has its own event",
        ),
    ] {
        let mut params = params;
        params["workstream"] = "w2".into();
        params["input"] = "x".into();
        let error = refused(params);
        assert!(error.message.contains(why), "{}", error.message);
    }
}

/// The Sync server thread's monitor key never shows in the CLI's output, and
/// writing the masked value back keeps the key.
#[test]
fn a_secret_input_is_masked_in_the_cli_and_kept_when_written_back_masked() {
    let db = db();
    let saved = call(
        &db,
        "pipeline.start",
        json!({ "workstream": "digest", "template": "sync-server", "inputs": "{\"key\":\"s3cret\"}" }),
    )
    .unwrap();
    assert!(!saved.data.to_string().contains("s3cret"), "{}", saved.data);
    let got = call(&db, "pipeline.get", json!({ "workstream": "w2" })).unwrap();
    assert!(!got.data.to_string().contains("s3cret"), "{}", got.data);
    assert_eq!(
        got.data["pipeline"]["config"]["inputs"]["key"],
        templates::SECRET_MASK
    );
    call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "template": "sync-server", "inputs": got.data["pipeline"]["config"]["inputs"].to_string(),
                "config": { "mutes": { "cpu": 99 } } }),
    )
    .unwrap();
    let kept = crate::pipelines::pipeline(&db, "w2").unwrap().unwrap();
    assert_eq!(kept.config.inputs["key"], "s3cret");
    assert_eq!(
        kept.config.mutes["cpu"], 99,
        "mutes are set like any setting"
    );
}

/// US-13: a thread's saved settings change one key at a time, with no run
/// under way and without giving its inputs again.
#[test]
fn a_threads_saved_settings_change_through_update_config_and_read_back_in_get() {
    let db = db();
    let update = |params: Value| call(&db, "pipeline.update_config", params);
    let none = update(json!({ "workstream": "w2", "config": { "phone": "every" } })).unwrap_err();
    assert_eq!(none.code, "NO_PIPELINE");
    call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "template": "sync-server", "inputs": "{\"key\":\"s3cret\"}",
                "config": { "mutes": { "cpu": 99 }, "limits": { "cap24h": 5, "timeoutMinutes": 7, "keepRuns": 3 } } }),
    )
    .unwrap();
    let saved = update(json!({ "workstream": "w2", "config":
        "{\"mutes\":{\"disk\":77},\"limits\":{\"cap24h\":2},\"phone\":\"none\",\"thresholds\":{\"cpuPercent\":90}}" }))
    .unwrap();
    assert!(!saved.data.to_string().contains("s3cret"), "{}", saved.data);
    call(
        &db,
        "pipeline.schedule",
        json!({ "workstream": "w2", "paused": "true" }),
    )
    .unwrap();
    let got = call(&db, "pipeline.get", json!({ "workstream": "w2" }))
        .unwrap()
        .data;
    assert_eq!(
        got["template"],
        json!({ "id": "sync-server", "name": "Sync server" })
    );
    assert_eq!(got["trigger"]["source"], "sync_problem");
    assert_eq!(got["mutes"], json!({ "cpu": 99, "disk": 77 }));
    assert_eq!(got["thresholds"], json!({ "cpuPercent": 90.0 }));
    assert_eq!(
        got["limits"],
        json!({ "cap24h": 2, "timeoutMinutes": 7, "keepRuns": 3 })
    );
    assert_eq!(
        (&got["phone"], &got["paused"]),
        (&json!("none"), &json!(true))
    );
    assert_eq!(got["inputs"]["key"], templates::SECRET_MASK);

    // null lifts one mute, or puts a whole setting back to its default.
    update(json!({ "workstream": "w2", "config": { "mutes": { "cpu": null }, "limits": null, "inputs": { "key": templates::SECRET_MASK } } })).unwrap();
    let config = crate::pipelines::pipeline(&db, "w2")
        .unwrap()
        .unwrap()
        .config;
    assert_eq!(config.mutes, [("disk".to_string(), 77)].into());
    assert_eq!(config.limits, None);
    assert_eq!(config.inputs["key"], "s3cret");

    // The event trigger, off and on again.
    update(json!({ "workstream": "w2", "when": "manual" })).unwrap();
    assert_eq!(
        crate::pipelines::pipeline(&db, "w2")
            .unwrap()
            .unwrap()
            .config
            .trigger,
        None
    );
    let on = update(json!({ "workstream": "w2", "when": "event" })).unwrap();
    assert_eq!(on.data["config"]["trigger"]["subject"], "server");
    for bad in [
        json!({ "workstream": "w2" }),
        json!({ "workstream": "w2", "when": "daily" }),
        json!({ "workstream": "w2", "config": { "phone": "sometimes" } }),
    ] {
        assert!(update(bad.clone()).is_err(), "{bad}");
    }
}

/// The run under way takes the change too, as when the Pipeline view saves it.
#[test]
fn update_config_on_a_thread_changes_its_current_run_and_notify_when() {
    let db = db();
    let link = "https://dev.azure.com/contoso/app/_build?definitionId=11";
    call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "template": "ado-pipeline-watch", "inputs": { "pipeline": link } }),
    )
    .unwrap();
    call(
        &db,
        "pipeline.event",
        json!({ "source": "ado_run_failed", "subject": link, "title": "Run 1 failed", "key": "1" }),
    )
    .unwrap();
    call(
        &db,
        "pipeline.update_config",
        json!({ "workstream": "w2", "config": { "limits": { "cap24h": 4 }, "stepNotify": { "triage": { "when": "always" } } } }),
    )
    .unwrap();
    let run = crate::pipelines::current(&db, "w2").unwrap().unwrap();
    assert_eq!(run.config.limits.unwrap().cap_24h, 4);
    assert_eq!(run.config.batch.len(), 1, "its events stay");
    let got = call(&db, "pipeline.get", json!({ "workstream": "w2" }))
        .unwrap()
        .data;
    assert_eq!(got["notify"]["triage"]["when"], "always");
    assert_eq!(got["limits"]["cap24h"], 4);
}

/// `pipeline.list` names the threads, so a monitor that hasn't run is found.
#[test]
fn list_shows_monitor_threads_that_never_ran() {
    let db = db();
    call(
        &db,
        "pipeline.start",
        json!({ "workstream": "w2", "template": "pr-reviews", "inputs": "{\"repository\":\"repo-1\"}" }),
    )
    .unwrap();
    let listed = call(&db, "pipeline.list", json!({})).unwrap().data;
    assert_eq!(listed["runs"], json!([]));
    assert_eq!(listed["threads"].as_array().unwrap().len(), 1);
    let thread = &listed["threads"][0];
    assert_eq!(
        (
            &thread["workstreamId"],
            &thread["template"],
            &thread["paused"]
        ),
        (&json!("w2"), &json!("pr-reviews"), &json!(false))
    );
    assert_eq!(thread["trigger"]["subject"], "repo-1");
}

/// Starting the same template again changes what is given and keeps the rest,
/// a pause included; another template starts from its own defaults.
#[test]
fn starting_the_same_template_again_keeps_the_threads_settings_and_its_pause() {
    let db = db();
    let start = |params: Value| call(&db, "pipeline.start", params).unwrap();
    start(
        json!({ "workstream": "w2", "template": "pr-reviews", "inputs": { "repository": "repo-1", "watch": "author" },
        "config": { "limits": { "cap24h": 3 }, "phone": "every", "mutes": { "vote": 99 } } }),
    );
    call(
        &db,
        "pipeline.schedule",
        json!({ "workstream": "w2", "paused": "true" }),
    )
    .unwrap();
    start(
        json!({ "workstream": "w2", "template": "pr-reviews", "inputs": { "repository": "repo-2" } }),
    );
    let saved = crate::pipelines::pipeline(&db, "w2").unwrap().unwrap();
    assert!(saved.paused);
    let config = saved.config;
    assert_eq!(
        (
            config.inputs["repository"].as_str(),
            config.inputs["watch"].as_str()
        ),
        ("repo-2", "author")
    );
    assert_eq!(config.trigger.unwrap().subject, "repo-2");
    assert_eq!(
        (
            config.limits.unwrap().cap_24h,
            config.phone.as_str(),
            config.mutes["vote"]
        ),
        (3, "every", 99)
    );

    call(
        &db,
        "pipeline.update_config",
        json!({ "workstream": "w2", "config": { "inputs": { "watch": "both" } } }),
    )
    .unwrap();
    assert!(
        crate::pipelines::pipeline(&db, "w2")
            .unwrap()
            .unwrap()
            .paused
    );

    start(json!({ "workstream": "w2", "template": "sync-server" }));
    let other = crate::pipelines::pipeline(&db, "w2").unwrap().unwrap();
    assert!(!other.paused);
    assert_eq!(
        (other.config.limits, other.config.phone.as_str()),
        (None, "every")
    );
    assert!(other.config.mutes.is_empty());
}
