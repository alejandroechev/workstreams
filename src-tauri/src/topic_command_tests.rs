//! Tests of the `topic.*` and starting commands in `agent_registry.rs`, which
//! includes them under `#[cfg(test)]`.

use super::*;
use crate::{handoff, topics};
use serde_json::{json, Value};

struct Git;
impl Provisioner for Git {
    fn derive_worktree_path(&self, _: &str, branch: &str) -> Result<DerivedWorktree, String> {
        Ok(DerivedWorktree {
            path: format!("/wt/{branch}"),
            exists: false,
        })
    }
    fn create_worktree(&self, _: &str, branch: &str, _: Option<&str>) -> Result<String, String> {
        if branch.contains("boom") {
            return Err("git said no".into());
        }
        Ok(format!("/wt/{branch}"))
    }
    fn resolve_commit(&self, _: &str, _: &str) -> Option<String> {
        Some("abc".into())
    }
    fn uncommitted_files(&self, _: &str) -> usize {
        2
    }
}

/// `w1` (repo `app`) is the caller's; `w2` belongs to someone else.
fn db() -> Mutex<Connection> {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    crate::db::init_db(&db).unwrap();
    db.execute_batch(
        "INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p1', 'app', '/app', '1', '1');
         INSERT INTO workstreams (id, name, directory, project_id, created_at, updated_at) VALUES ('w1', 'Mine', '/app', 'p1', '1', '1'), ('w2', 'Theirs', '/x', NULL, '2', '2');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
            VALUES ('t1', 'w1', 'copilot_session', '{\"copilot_session_id\":\"no-such-session\"}', '1', '1');",
    )
    .unwrap();
    Mutex::new(db)
}

fn me() -> Caller {
    Caller::Agent {
        tile_id: "t1".into(),
        workstream_id: "w1".into(),
        process_key: "k".into(),
    }
}

/// As the app serves a request: the slow ones without the lock.
fn ask(db: &Mutex<Connection>, cmd: &str, params: Value) -> Result<CommandOutcome, AgentError> {
    let request = AgentRequest {
        cmd: cmd.into(),
        params,
        token: None,
    };
    let caller = me();
    if let Some(result) = dispatch_unlocked(&request, db, Some(&caller), &Git) {
        return result;
    }
    let db = db.lock().unwrap();
    dispatch(
        &request,
        &CommandContext {
            db: &db,
            caller: Some(&caller),
            provisioner: Some(&Git),
            planning: None,
            prepared: None,
        },
    )
}

fn code(result: Result<CommandOutcome, AgentError>) -> String {
    result.expect_err("an error").code
}

#[test]
fn an_agent_logs_to_its_own_topic_under_its_own_name() {
    let db = db();
    let added = ask(
        &db,
        "topic.log_add",
        json!({ "text": "Use tabs", "topic": "Theirs" }),
    )
    .unwrap();
    assert_eq!(
        added.data,
        json!({ "topic": "Mine", "number": 1, "replaces": null })
    );
    ask(
        &db,
        "topic.log_add",
        json!({ "text": "Use spaces", "replaces": "#1" }),
    )
    .unwrap();
    assert_eq!(
        code(ask(
            &db,
            "topic.log_add",
            json!({ "text": "x", "replaces": "9" })
        )),
        "TOPIC_ERROR"
    );
    assert_eq!(
        code(ask(
            &db,
            "topic.log_add",
            json!({ "text": "x", "replaces": "one" })
        )),
        "BAD_PARAMS"
    );
    assert_eq!(code(ask(&db, "topic.log_add", json!({}))), "MISSING_PARAM");
    let log = ask(&db, "topic.log", json!({})).unwrap().data;
    assert_eq!(
        log["entries"].as_array().unwrap().len(),
        1,
        "replaced ones are left out"
    );
    assert_eq!(log["entries"][0]["author_name"], "Mine");
    assert_eq!(
        ask(&db, "topic.log", json!({ "replaced": "yes" }))
            .unwrap()
            .data["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn a_long_log_is_read_in_pages() {
    let db = db();
    for n in 1..=5 {
        topics::add_log(
            &db.lock().unwrap(),
            "topic-w1",
            &format!("e{n}"),
            None,
            None,
        )
        .unwrap();
    }
    let numbers = |page: &Value| {
        page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["number"].as_i64().unwrap())
            .collect::<Vec<_>>()
    };
    let first = ask(&db, "topic.log", json!({ "limit": "2" })).unwrap().data;
    assert_eq!(
        (numbers(&first), &first["next_before"]),
        (vec![5, 4], &json!(4))
    );
    let last = ask(&db, "topic.log", json!({ "before": "4" }))
        .unwrap()
        .data;
    assert_eq!(
        (numbers(&last), &last["next_before"]),
        (vec![3, 2, 1], &Value::Null)
    );
}

#[test]
fn there_is_no_way_for_an_agent_to_erase() {
    assert!(COMMANDS
        .iter()
        .filter(|c| c.id.starts_with("topic."))
        .all(|c| !c.id.contains("erase") && !c.id.contains("delete")));
}

#[test]
fn topics_are_listed_created_and_found_with_helpful_errors() {
    let db = db();
    let listed = ask(&db, "topic.list", json!({})).unwrap().data;
    assert_eq!(listed["topics"][0]["repos"], json!(["app"]));
    ask(&db, "topic.create", json!({ "name": "Madrid trip" })).unwrap();
    assert_eq!(
        code(ask(&db, "topic.create", json!({ "name": "madrid TRIP" }))),
        "TOPIC_EXISTS"
    );
    let error = ask(&db, "topic.get", json!({ "topic": "Madrid" })).unwrap_err();
    assert_eq!(error.code, "NO_SUCH_TOPIC");
    assert!(error.hint.contains("Madrid trip"), "{}", error.hint);
    let own = ask(&db, "topic.get", json!({})).unwrap().data;
    assert_eq!(
        (own["name"].as_str(), own["workstreams"][0]["name"].as_str()),
        (Some("Mine"), Some("Mine"))
    );
}

#[test]
fn an_agent_moves_only_workstreams_it_may_act_on() {
    let db = db();
    ask(&db, "topic.create", json!({ "name": "Shared" })).unwrap();
    assert_eq!(
        code(ask(
            &db,
            "topic.move",
            json!({ "topic": "Shared", "ws": "w2" })
        )),
        "OUT_OF_SCOPE"
    );
    assert_eq!(code(ask(&db, "topic.move", json!({}))), "MISSING_PARAM");
    ask(&db, "topic.move", json!({ "topic": "shared" })).unwrap();
    assert_eq!(
        ask(&db, "topic.get", json!({})).unwrap().data["name"],
        "Shared"
    );
}

#[test]
fn an_agent_uses_tags_that_exist() {
    let db = db();
    topics::upsert_tag(&db.lock().unwrap(), "Tools").unwrap();
    let error = ask(&db, "topic.tag", json!({ "add": "Toolz" })).unwrap_err();
    assert!(error.code == "NO_SUCH_TAG" && error.hint.contains("Tools"));
    assert_eq!(
        ask(&db, "topic.tag", json!({ "add": "tools" }))
            .unwrap()
            .data["tags"],
        json!(["Tools"])
    );
    assert_eq!(
        ask(&db, "topic.tag", json!({ "remove": "tools" }))
            .unwrap()
            .data["tags"],
        json!([])
    );
    assert_eq!(code(ask(&db, "topic.tag", json!({}))), "MISSING_PARAM");
}

#[test]
fn branching_off_in_chat_starts_a_child_in_the_named_or_same_topic() {
    let db = db();
    let same = ask(
        &db,
        "ws.branch_off",
        json!({ "goal": "Rename settings", "brief": "Key file: a.ts" }),
    )
    .unwrap();
    assert_eq!(same.data["topic"], "Mine");
    assert_eq!(same.data["branch"], "alejandroe/rename-settings");
    let child = same.data["workstreamId"].clone();
    let parent = ask(&db, "ws.get", json!({ "id": "w1" })).unwrap().data;
    assert_eq!(parent["started"][0]["id"], child);
    assert_eq!(parent["startedFrom"], Value::Null);
    assert!(same.data["warning"].as_str().unwrap().contains("2 files"));
    assert_eq!(same.change.unwrap().action, "started");
    let other = json!({ "goal": "npx", "brief": "b", "topic": "Kaksin", "repo": "app" });
    let first = ask(&db, "ws.branch_off", other.clone()).unwrap().data;
    let second = ask(&db, "ws.branch_off", other).unwrap().data;
    assert_eq!(
        first["topicId"], second["topicId"],
        "created once, then reused"
    );
    let tile = first["tileId"].as_str().unwrap();
    assert!(
        handoff::take_start_prompt(&db.lock().unwrap(), tile, "s", 0)
            .unwrap()
            .unwrap()
            .prompt
            .contains("## Brief")
    );
    // The parent may act on what it started.
    may_act_on(
        &db.lock().unwrap(),
        &me(),
        first["workstreamId"].as_str().unwrap(),
    )
    .unwrap();
}

#[test]
fn branching_off_into_any_template_runs_it_on_the_event_picked() {
    let db = db();
    let params = |event: Value| {
        let mut params = json!({ "goal": "Reply to reviewers", "brief": "Be kind.", "work_mode": "pipeline", "place": "folder" });
        params
            .as_object_mut()
            .unwrap()
            .extend(event.as_object().unwrap().clone());
        params
    };
    let started = ask(
        &db,
        "ws.branch_off",
        params(json!({ "event": "pr_event", "subject": "app" })),
    )
    .unwrap()
    .data;
    let id = started["workstreamId"].as_str().unwrap().to_string();
    let app: String = db
        .lock()
        .unwrap()
        .query_row("SELECT id FROM projects WHERE name = 'app'", [], |r| {
            r.get(0)
        })
        .unwrap();
    let saved = crate::pipelines::pipeline(&db.lock().unwrap(), &id)
        .unwrap()
        .unwrap()
        .config;
    let trigger = saved.trigger.unwrap();
    assert_eq!(
        (trigger.source.as_str(), trigger.subject),
        ("pr_event", app)
    );
    assert_eq!(saved.inputs["prompt"], "Reply to reviewers\n\nBe kind.");
    let nowhere = params(json!({ "event": "pr_event", "subject": "nope" }));
    assert_eq!(code(ask(&db, "ws.branch_off", nowhere)), "NO_SUCH_REPO");
}

#[test]
fn branching_off_refuses_unclear_requests_and_leaves_nothing() {
    let db = db();
    for (params, expected) in [
        (json!({ "goal": "x" }), "MISSING_PARAM"),
        (json!({ "brief": "x" }), "MISSING_PARAM"),
        (
            json!({ "goal": "x", "brief": "b", "mode": "half" }),
            "BAD_PARAMS",
        ),
        (
            json!({ "goal": "x", "brief": "b", "repo": "nope" }),
            "NO_SUCH_REPO",
        ),
        (json!({ "goal": "boom", "brief": "b" }), "BRANCH_OFF_FAILED"),
        (json!({ "goal": "x", "mode": "fork" }), "BRANCH_OFF_FAILED"),
        (
            json!({ "goal": "x", "brief": "b", "ask": "gone" }),
            "BRANCH_OFF_FAILED",
        ),
    ] {
        assert_eq!(
            code(ask(&db, "ws.branch_off", params.clone())),
            expected,
            "{params}"
        );
    }
    let count: i64 = db
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM workstreams", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 2);
}

#[test]
fn a_requested_brief_uses_what_the_dialog_chose_and_only_once() {
    let db = db();
    let options = handoff::StartOptions {
        goal: "Chosen goal".into(),
        new_topic: Some("Chosen topic".into()),
        parent_workstream_id: Some("w1".into()),
        parent_tile_id: Some("t1".into()),
        ..Default::default()
    };
    let id = handoff::ask_for_brief(&db.lock().unwrap(), &options)
        .unwrap()
        .id;
    let started = ask(
        &db,
        "ws.branch_off",
        json!({ "ask": id, "brief": "The brief", "topic": "Ignored" }),
    )
    .unwrap()
    .data;
    assert_eq!(
        (started["name"].as_str(), started["topic"].as_str()),
        (Some("Chosen goal"), Some("Chosen topic"))
    );
    assert_eq!(
        code(ask(
            &db,
            "ws.branch_off",
            json!({ "ask": id, "brief": "Late" })
        )),
        "BRANCH_OFF_FAILED"
    );
    assert!(handoff::list_asks(&db.lock().unwrap()).unwrap().is_empty());

    let failing = handoff::StartOptions {
        goal: "boom".into(),
        new_topic: None,
        ..options
    };
    let id = handoff::ask_for_brief(&db.lock().unwrap(), &failing)
        .unwrap()
        .id;
    assert!(ask(&db, "ws.branch_off", json!({ "ask": id, "brief": "b" })).is_err());
    let kept = handoff::get_ask(&db.lock().unwrap(), &id).unwrap();
    assert_eq!(
        (kept.status.as_str(), kept.error.as_deref()),
        ("failed", Some("git said no"))
    );
}

#[test]
fn a_finish_proposal_must_be_json_for_this_workstream() {
    let db = db();
    let id = handoff::ask_to_finish(&db.lock().unwrap(), "w1", "t1")
        .unwrap()
        .id;
    assert_eq!(
        code(ask(
            &db,
            "ws.finish_proposal",
            json!({ "ask": id, "proposal": "soon" })
        )),
        "BAD_PROPOSAL"
    );
    ask(
        &db,
        "ws.finish_proposal",
        json!({ "ask": id, "proposal": "{\"outcome\":\"Done\",\"brief\":\"What matters\"}" }),
    )
    .unwrap();
    let long = json!({ "outcome": "Done", "brief": "word ".repeat(700) }).to_string();
    assert!(ask(
        &db,
        "ws.finish_proposal",
        json!({ "ask": id, "proposal": long })
    )
    .is_err());
    assert_eq!(
        handoff::get_ask(&db.lock().unwrap(), &id).unwrap().status,
        "ready"
    );
}

#[test]
fn a_workstream_without_a_parent_says_so() {
    assert_eq!(
        code(ask(&db(), "ws.parent", json!({ "query": "x" }))),
        "NO_PARENT"
    );
}

#[test]
fn ws_create_can_join_a_topic_and_gets_its_log() {
    let db = db();
    topics::add_log(&db.lock().unwrap(), "topic-w1", "A fact", None, None).unwrap();
    let params =
        json!({ "name": "More", "type": "standalone", "directory": "/tmp", "topic": "Mine" });
    let made = ask(&db, "ws.create", params).unwrap().data;
    let locked = db.lock().unwrap();
    assert_eq!(
        topics::topic_of(&locked, made["id"].as_str().unwrap()).unwrap(),
        "topic-w1"
    );
    assert!(
        handoff::take_start_prompt(&locked, made["tileId"].as_str().unwrap(), "s", 0)
            .unwrap()
            .is_some()
    );
    drop(locked);
    let wrong =
        json!({ "name": "More", "type": "standalone", "directory": "/tmp", "topic": "Nope" });
    assert_eq!(code(ask(&db, "ws.create", wrong)), "NO_SUCH_TOPIC");
}

#[test]
fn a_brief_that_is_too_long_is_sent_back_before_anything_starts() {
    let db = db();
    let long = "word ".repeat(451);
    let direct = ask(
        &db,
        "ws.branch_off",
        json!({ "goal": "X", "brief": long.clone() }),
    );
    assert_eq!(code(direct), "BAD_PARAMS");
    let asked = handoff::ask_for_brief(
        &db.lock().unwrap(),
        &handoff::StartOptions {
            goal: "X".into(),
            parent_workstream_id: Some("w1".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let answer = ask(
        &db,
        "ws.branch_off",
        json!({ "ask": asked.id, "brief": long }),
    );
    assert_eq!(code(answer), "BAD_PARAMS");
    assert_eq!(
        handoff::get_ask(&db.lock().unwrap(), &asked.id)
            .unwrap()
            .status,
        "waiting",
        "it can be shortened and sent again"
    );
}
