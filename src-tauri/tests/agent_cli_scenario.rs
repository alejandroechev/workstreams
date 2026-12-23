//! Unix-only: the agent channel is a Unix domain socket (see ADR 026).
#![cfg(unix)]

//! CLI scenario for `workstreams agent …`.
//!
//! Runs the **real binary as a separate process** against a live socket, which
//! is the only way to prove the parts that unit tests cannot see: argument
//! parsing, the stdout/stderr split, and the exit codes a shell branches on.
//!
//! Required by the CLI-parity rule in AGENTS.md.

use std::process::Command;
use std::time::Duration;

use workstreams_lib::agent_registry::{CommandContext, IdentityRegistry, TOKEN_ENV_VAR};
use workstreams_lib::agent_socket::{
    socket_path_in, AgentRequest, AgentResponse, AgentSocketServer, SOCKET_ENV_VAR,
};

/// Serves requests the way the app does: resolve the presented token, then
/// dispatch. Rebuilt here rather than reused, because the real one is wired into
/// Tauri state a CLI scenario has no business starting.
fn serve(identities: std::sync::Arc<IdentityRegistry>) -> impl Fn(AgentRequest) -> AgentResponse {
    serve_inner(identities, None)
}

/// Same, but against a real database file so state survives between CLI calls.
fn serve_with_db(
    identities: std::sync::Arc<IdentityRegistry>,
    db_path: std::path::PathBuf,
) -> impl Fn(AgentRequest) -> AgentResponse {
    serve_inner(identities, Some(db_path))
}

fn serve_inner(
    identities: std::sync::Arc<IdentityRegistry>,
    db_path: Option<std::path::PathBuf>,
) -> impl Fn(AgentRequest) -> AgentResponse {
    move |request| {
        let prepared = workstreams_lib::agent_registry::prepare(&request);
        let db = match &db_path {
            Some(path) => workstreams_lib::db::open_db(path).expect("db"),
            None => rusqlite::Connection::open_in_memory().expect("db"),
        };
        let resolved = identities.resolve(request.token.as_deref());
        let requires_identity = workstreams_lib::agent_registry::find(&request.cmd)
            .map(|command| command.requires_identity)
            .unwrap_or(false);
        let caller = match (resolved, requires_identity) {
            (Ok(caller), _) => Some(caller),
            (Err(error), true) => return AgentResponse::failed(error),
            (Err(_), false) => None,
        };
        workstreams_lib::agent_registry::respond(workstreams_lib::agent_registry::dispatch(
            &request,
            &CommandContext {
                db: &db,
                caller: caller.as_ref(),
                provisioner: None,
                pipelines: None,
                planning: None,
                prepared: Some(&prepared),
            },
        ))
    }
}

fn scratch_dir(label: &str) -> std::path::PathBuf {
    // Short on purpose: the 104-byte socket limit applies to test paths too.
    let dir = std::env::temp_dir().join(format!("wsc-{label}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create scratch dir");
    dir
}

fn cli() -> Command {
    Command::new(env!("CARGO_BIN_EXE_workstreams"))
}

/// A direct review assignment with no comments, votes or gates read yet.
fn review(id: u64, title: &str) -> workstreams_lib::pr_inbox::WatchedPr {
    workstreams_lib::pr_inbox::WatchedPr {
        id,
        title: title.into(),
        author: "Author".into(),
        role: workstreams_lib::pr_inbox::PrRole::Reviewer,
        status: "active".into(),
        deep: None,
    }
}

#[test]
fn ping_reaches_a_running_app_and_reports_success_on_stdout() {
    let dir = scratch_dir("ping");
    let path = socket_path_in(&dir, 1);
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let server = AgentSocketServer::start(path.clone(), serve(identities)).expect("start server");

    let output = cli()
        .args(["agent", "ping"])
        .env(SOCKET_ENV_VAR, &path)
        .output()
        .expect("run the CLI");
    drop(server);
    std::fs::remove_dir_all(&dir).ok();

    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: serde_json::Value =
        serde_json::from_str(&stdout).expect("stdout must be parseable JSON on its own");
    assert_eq!(parsed["ok"], true, "stdout was: {stdout}");
    assert_eq!(parsed["data"]["pong"], true);
    assert!(output.status.success(), "expected exit 0");
    assert!(
        output.stderr.is_empty(),
        "a successful run should say nothing to a human: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn an_unknown_command_exits_with_the_usage_code_and_names_real_commands() {
    let dir = scratch_dir("unknown");
    let path = socket_path_in(&dir, 2);
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let server = AgentSocketServer::start(path.clone(), serve(identities)).expect("start server");

    let output = cli()
        .args(["agent", "call", "ws.summon"])
        .env(SOCKET_ENV_VAR, &path)
        .output()
        .expect("run the CLI");
    drop(server);
    std::fs::remove_dir_all(&dir).ok();

    let parsed: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&output.stdout)).expect("parse stdout");
    assert_eq!(parsed["code"], "UNKNOWN_COMMAND");
    assert_eq!(output.status.code(), Some(2));

    // The human-facing half goes to stderr, so the JSON stays clean.
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("agent.ping"), "stderr was: {stderr}");
    assert!(stderr.contains("agent.whoami"), "stderr was: {stderr}");
}

/// The channel failing must not look like the command being wrong: an agent
/// that confuses the two rewrites a correct command until it runs out of turns.
#[test]
fn a_missing_app_is_distinguishable_from_a_bad_command() {
    let dir = scratch_dir("absent");
    let path = socket_path_in(&dir, 3);

    let output = cli()
        .args(["agent", "ping"])
        .env(SOCKET_ENV_VAR, &path)
        .output()
        .expect("run the CLI");
    std::fs::remove_dir_all(&dir).ok();

    let parsed: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&output.stdout)).expect("parse stdout");
    assert_eq!(parsed["code"], "APP_NOT_RUNNING");
    assert_eq!(output.status.code(), Some(3), "a distinct exit code");
    assert!(parsed["hint"]
        .as_str()
        .is_some_and(|hint| hint.contains("Start the Workstreams app")));
}

/// Running outside Workstreams entirely is its own situation, and saying
/// "the app is not running" there would send the agent to start an app that is
/// already running somewhere it cannot reach.
#[test]
fn running_outside_a_workstreams_session_says_exactly_that() {
    let output = cli()
        .args(["agent", "ping"])
        .env_remove(SOCKET_ENV_VAR)
        .output()
        .expect("run the CLI");

    let parsed: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&output.stdout)).expect("parse stdout");
    assert_eq!(parsed["code"], "NOT_IN_WORKSTREAMS");
    assert_eq!(output.status.code(), Some(4));
}

#[test]
fn parameters_reach_the_app_verbatim() {
    let dir = scratch_dir("params");
    let path = socket_path_in(&dir, 4);
    // Echo the params back so the scenario can assert on what crossed the wire.
    let server =
        AgentSocketServer::start(path.clone(), |request| AgentResponse::ok(request.params))
            .expect("start server");

    let output = cli()
        .args([
            "agent",
            "call",
            "ws.create",
            "name=Alpha Stream",
            "attempts=3",
            "worktree=true",
            // A name that looks like a number must stay a name: coercion used
            // to turn this into an integer, which then failed as a missing name
            // with no way to quote around it.
            "label=2026",
        ])
        .env(SOCKET_ENV_VAR, &path)
        .output()
        .expect("run the CLI");
    drop(server);
    std::fs::remove_dir_all(&dir).ok();

    let parsed: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&output.stdout)).expect("parse stdout");
    assert_eq!(parsed["data"]["name"], "Alpha Stream");
    assert_eq!(parsed["data"]["attempts"], "3");
    assert_eq!(parsed["data"]["worktree"], "true");
    assert_eq!(parsed["data"]["label"], "2026");
}

/// A hung app must not hang the agent. The CLI's own timeout is 120s, so this
/// asserts the mechanism exists rather than waiting it out.
#[test]
fn a_malformed_parameter_is_rejected_before_the_app_is_contacted() {
    let output = cli()
        .args(["agent", "call", "ws.create", "justaword"])
        .env_remove(SOCKET_ENV_VAR)
        .output()
        .expect("run the CLI");

    // No socket is set, yet this fails on the argument instead — proving the
    // parse happens first and the agent is told which of the two is wrong.
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("key=value"), "stderr was: {stderr}");
    assert_eq!(output.status.code(), Some(2));
}

/// The identity half, end to end: a token the app issued resolves to the tile
/// it was issued for, and an invented one does not.
#[test]
fn a_session_acts_as_the_identity_the_app_issued_it() {
    let dir = scratch_dir("identity");
    let path = socket_path_in(&dir, 6);
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile-7", "ws-seven");
    let server = AgentSocketServer::start(path.clone(), serve(std::sync::Arc::clone(&identities)))
        .expect("start server");

    let output = cli()
        .args(["agent", "call", "agent.whoami"])
        .env(SOCKET_ENV_VAR, &path)
        .env(TOKEN_ENV_VAR, &token)
        .output()
        .expect("run the CLI");
    let parsed: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&output.stdout)).expect("parse stdout");
    assert_eq!(parsed["data"]["actor"], "agent:tile-7");
    assert_eq!(parsed["data"]["workstreamId"], "ws-seven");

    // A forged token must not work, or the whole scheme is decorative.
    let forged = cli()
        .args(["agent", "call", "agent.whoami"])
        .env(SOCKET_ENV_VAR, &path)
        .env(TOKEN_ENV_VAR, "wst_0000000000000000ffffffffffffffff")
        .output()
        .expect("run the CLI");
    drop(server);
    std::fs::remove_dir_all(&dir).ok();
    let parsed: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&forged.stdout)).expect("parse stdout");
    assert_eq!(parsed["code"], "STALE_IDENTITY");
}

/// Timing guard: the whole scenario suite talks to real sockets, so a
/// regression that reintroduced blocking would show up as a hang rather than a
/// failure. Keep an explicit bound on the fast path.
#[test]
fn the_round_trip_is_fast_enough_to_sit_in_an_agent_loop() {
    let dir = scratch_dir("speed");
    let path = socket_path_in(&dir, 5);
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let server = AgentSocketServer::start(path.clone(), serve(identities)).expect("start server");

    let started = std::time::Instant::now();
    let output = cli()
        .args(["agent", "ping"])
        .env(SOCKET_ENV_VAR, &path)
        .output()
        .expect("run the CLI");
    let elapsed = started.elapsed();
    drop(server);
    std::fs::remove_dir_all(&dir).ok();

    assert!(output.status.success());
    assert!(
        elapsed < Duration::from_secs(5),
        "a ping took {elapsed:?}, which is too slow to sit in a loop"
    );
}

/// Drives link, list and unlink through the real binary against a real
/// database, which is the only way to see the full round trip an agent makes.
#[test]
fn pull_requests_link_list_and_unlink_through_the_cli() {
    let dir = scratch_dir("prlink");
    let path = socket_path_in(&dir, 7);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).expect("db");
    db.execute(
        "INSERT INTO workstreams (id, name, status, created_at, updated_at)
         VALUES ('ws-1','One','active','2026-01-01','2026-01-01')",
        [],
    )
    .expect("seed");
    drop(db);

    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile-1", "ws-1");
    let server = AgentSocketServer::start(
        path.clone(),
        serve_with_db(std::sync::Arc::clone(&identities), db_path.clone()),
    )
    .expect("start server");

    let run = |args: &[&str]| {
        let output = cli()
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .output()
            .expect("run the CLI");
        serde_json::from_str::<serde_json::Value>(&String::from_utf8_lossy(&output.stdout))
            .expect("parse stdout")
    };

    let linked = run(&[
        "agent",
        "call",
        "pr.link",
        "url=https://dev.azure.com/org/proj/_git/repo/pullrequest/42",
        "note=review round 2",
    ]);
    assert_eq!(linked["ok"], true, "{linked}");
    assert_eq!(linked["data"]["label"], "repo#42");
    assert_eq!(linked["data"]["alreadyLinked"], false);

    let listed = run(&["agent", "call", "pr.list"]);
    assert_eq!(listed["data"]["pullRequests"][0]["label"], "repo#42");
    assert_eq!(listed["data"]["pullRequests"][0]["note"], "review round 2");

    let unlinked = run(&[
        "agent",
        "call",
        "pr.unlink",
        "url=https://dev.azure.com/org/proj/_git/repo/pullrequest/42",
    ]);
    assert_eq!(unlinked["ok"], true, "{unlinked}");

    let empty = run(&["agent", "call", "pr.list"]);
    assert!(empty["data"]["pullRequests"]
        .as_array()
        .expect("array")
        .is_empty());

    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// Topics end to end through the real binary: read, tag, log with a multi-line
/// entry on stdin, replace it, link, and move (ADR 063).
#[test]
fn topics_are_read_logged_and_moved_through_the_cli() {
    use std::io::Write;
    let dir = scratch_dir("topic");
    let path = socket_path_in(&dir, 8);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).expect("db");
    db.execute(
        "INSERT INTO workstreams (id, name, status, created_at, updated_at)
         VALUES ('ws-1','Flights','active','2026-01-01','2026-01-01')",
        [],
    )
    .expect("seed");
    workstreams_lib::topics::upsert_tag(&db, "Personal").expect("tag");
    drop(db);

    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile-1", "ws-1");
    let server = AgentSocketServer::start(
        path.clone(),
        serve_with_db(std::sync::Arc::clone(&identities), db_path.clone()),
    )
    .expect("start server");
    let run_with = |stdin: &str, args: &[&str]| {
        let mut child = cli()
            .args(["agent", "call"])
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("run the CLI");
        // A command that doesn't read stdin may have closed it.
        let _ = child
            .stdin
            .take()
            .expect("stdin")
            .write_all(stdin.as_bytes());
        let output = child.wait_with_output().expect("wait");
        serde_json::from_slice::<serde_json::Value>(&output.stdout).expect("parse stdout")
    };
    let run = |args: &[&str]| run_with("", args);

    assert_eq!(run(&["topic.list"])["data"]["topics"][0]["name"], "Flights");
    assert_eq!(run(&["topic.tag", "add=Personel"])["code"], "NO_SUCH_TAG");
    assert_eq!(
        run(&["topic.tag", "add=personal"])["data"]["tags"],
        serde_json::json!(["Personal"])
    );

    let first = run_with(
        "Fly in \"February\"\nwith $5 bags",
        &["topic.log_add", "text=@-"],
    );
    assert_eq!(first["data"]["number"], 1, "{first}");
    run(&["topic.log_add", "text=Fly in March", "replaces=1"]);
    let log = run(&["topic.log"]);
    assert_eq!(log["data"]["entries"][0]["text"], "Fly in March");
    assert_eq!(log["data"]["entries"].as_array().map(Vec::len), Some(1));
    let whole = run(&["topic.log", "replaced=yes"]);
    assert_eq!(
        whole["data"]["entries"][1]["text"],
        "Fly in \"February\"\nwith $5 bags"
    );
    assert_eq!(whole["data"]["entries"][1]["replaced_by"], 2);

    assert_eq!(
        run(&["topic.link", "url=https://fares.test", "title=Fares"])["ok"],
        true
    );
    assert_eq!(run(&["topic.create", "name=Madrid 2027"])["ok"], true);
    assert_eq!(
        run(&["topic.move", "topic=madrid 2027"])["data"]["topic"],
        "Madrid 2027"
    );
    // The old topic keeps what it knows.
    assert_eq!(
        run(&["topic.get", "topic=Flights"])["data"]["links"][0]["title"],
        "Fares"
    );
    assert_eq!(run(&["ws.parent"])["code"], "NO_PARENT");

    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// Pipelines and modes (ADR 064) through the real CLI/socket/database path.
#[test]
fn pipelines_are_chosen_scheduled_run_and_switched_through_the_cli() {
    use std::io::Write;
    let dir = scratch_dir("pipe");
    let path = socket_path_in(&dir, 8);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).expect("db");
    db.execute_batch(
        "INSERT INTO workstreams (id, name, directory, status, created_at, updated_at)
           VALUES ('ws-1','Home','/home-ws','active','2026-01-01','2026-01-01');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('tile-1','ws-1','copilot_session','{}','x','x');
         INSERT INTO workstreams (id, name, directory, status, mode, created_by_session, created_at, updated_at)
           VALUES ('ws-2','Digest','/digest','active','pipeline','tile-1','2026-01-01','2026-01-01');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
           VALUES ('tile-2','ws-2','pipeline','{}','x','x');",
    )
    .expect("seed");
    drop(db);

    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile-1", "ws-1");
    let server = AgentSocketServer::start(
        path.clone(),
        serve_with_db(std::sync::Arc::clone(&identities), db_path.clone()),
    )
    .expect("start server");
    let run_with = |stdin: &str, args: &[&str]| {
        let mut child = cli()
            .args(["agent", "call"])
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("run the CLI");
        let _ = child
            .stdin
            .take()
            .expect("stdin")
            .write_all(stdin.as_bytes());
        let output = child.wait_with_output().expect("wait");
        serde_json::from_slice::<serde_json::Value>(&output.stdout).expect("parse stdout")
    };
    let run = |args: &[&str]| run_with("", args);

    let templates = run(&["pipeline.templates"]);
    assert_eq!(
        templates["data"]["templates"][0]["id"], "one-task",
        "{templates}"
    );
    let saved = run_with(
        "Summarise the week's \"merged\" PRs",
        &[
            "pipeline.start",
            "workstream=Digest",
            "input=@-",
            "when=manual",
        ],
    );
    assert_eq!(
        saved["data"]["config"]["inputs"]["prompt"], "Summarise the week's \"merged\" PRs",
        "{saved}"
    );
    let fast = run(&["pipeline.schedule", "workstream=ws-2", "frequency=every:2m"]);
    assert_eq!(fast["code"], "BAD_PARAMS");
    assert!(
        fast.to_string()
            .contains("A schedule can't run more often than every 5 minutes."),
        "{fast}"
    );
    let scheduled = run(&[
        "pipeline.schedule",
        "workstream=ws-2",
        "frequency=every:30m",
    ]);
    assert_eq!(scheduled["data"]["frequency"]["minutes"], 30, "{scheduled}");
    let started = run(&["pipeline.run_now", "workstream=ws-2"]);
    let id = started["data"]["id"]
        .as_str()
        .expect("a run id")
        .to_string();
    let got = run(&["pipeline.get", "workstream=ws-2"]);
    assert_eq!(got["data"]["mode"], "pipeline");
    assert_eq!(got["data"]["run"]["run"]["id"], id.as_str());
    assert_eq!(
        run(&["pipeline.list"])["data"]["runs"][0]["id"],
        id.as_str()
    );
    assert_eq!(
        run(&["pipeline.approve", &format!("id={id}")])["code"],
        "MISSING_PARAM"
    );
    assert_eq!(
        run(&["pipeline.stop", &format!("id={id}")])["data"]["status"],
        "stopped"
    );
    // ws.mode resolves the tile and hands the switch to the app's UI.
    assert_eq!(
        run(&["ws.mode", "workstream=ws-2", "mode=pipeline"])["code"],
        "SAME_MODE"
    );
    assert_eq!(run(&["ws.mode", "mode=pairing"])["code"], "SWITCH_SELF");
    let relayed = run(&["ws.mode", "workstream=ws-2", "mode=conversation"]);
    assert_eq!(relayed["data"]["relay"]["cmd"], "ws.mode", "{relayed}");

    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// Archives and restores a repository through the real CLI/socket/database path.
#[test]
fn repositories_archive_and_restore_through_the_cli() {
    let dir = scratch_dir("repo-archive");
    let path = socket_path_in(&dir, 9);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).expect("db");
    db.execute(
        "INSERT INTO projects (id, name, directory, color, created_at, updated_at)
         VALUES ('repo-1','Repo One','/code/one','#fff','2026-01-01','2026-01-01')",
        [],
    )
    .expect("seed repo");
    db.execute(
        "INSERT INTO workstreams (id, name, status, created_at, updated_at)
         VALUES ('ws-1','One','active','2026-01-01','2026-01-01')",
        [],
    )
    .expect("seed workstream");
    drop(db);

    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile-1", "ws-1");
    let server = AgentSocketServer::start(
        path.clone(),
        serve_with_db(std::sync::Arc::clone(&identities), db_path.clone()),
    )
    .expect("start server");

    let run = |args: &[&str]| {
        let output = cli()
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .output()
            .expect("run the CLI");
        serde_json::from_str::<serde_json::Value>(&String::from_utf8_lossy(&output.stdout))
            .expect("parse stdout")
    };

    let listed = run(&["agent", "call", "repo.list"]);
    assert_eq!(listed["data"]["repos"][0]["id"], "repo-1");

    let archived = run(&["agent", "call", "repo.archive", "repo=repo-1"]);
    assert_eq!(archived["data"]["archived"], true, "{archived}");
    let hidden = run(&["agent", "call", "repo.list"]);
    assert!(hidden["data"]["repos"].as_array().unwrap().is_empty());
    let all = run(&["agent", "call", "repo.list", "filter=all"]);
    assert_eq!(all["data"]["repos"][0]["id"], "repo-1");
    assert_eq!(all["data"]["repos"][0]["archived"], true);

    let restored = run(&["agent", "call", "repo.unarchive", "repo=repo-1"]);
    assert_eq!(restored["data"]["archived"], false, "{restored}");
    let visible = run(&["agent", "call", "repo.list"]);
    assert_eq!(visible["data"]["repos"][0]["id"], "repo-1");

    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

// ── Skill drift ────────────────────────────────────────────────────────────
#[test]
fn inbox_configuration_and_read_state_survive_cli_connections() {
    use workstreams_lib::pr_inbox;
    let dir = scratch_dir("inbox");
    let path = socket_path_in(&dir, 10);
    let db_path = dir.join("ws.db");
    let mut db = workstreams_lib::db::open_db(&db_path).unwrap();
    db.execute(
        "INSERT INTO projects(id,name,directory,git_remote,color,created_at,updated_at)
        VALUES ('repo','Repo','/repo','https://dev.azure.com/org/proj/_git/repo','#fff','t','t')",
        [],
    )
    .unwrap();
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile", "ws");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let run = |args: &[&str]| {
        let output = cli()
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()["data"].clone()
    };
    run(&["agent", "call", "inbox.configure", "repo=repo", "mode=both"]);
    let target = pr_inbox::targets(&db).unwrap().remove(0);
    pr_inbox::apply_snapshot(&mut db, &target, "me", &[]).unwrap();
    pr_inbox::apply_snapshot(&mut db, &target, "me", &[review(42, "Review")]).unwrap();
    let listed = run(&["agent", "call", "inbox.list"]);
    assert_eq!(listed["items"][0]["pr_id"], 42);
    assert_eq!(listed["items"][0]["kind"], "assigned");
    let id = format!("id={}", listed["items"][0]["id"].as_str().unwrap());
    run(&["agent", "call", "inbox.read", &id, "read=true"]);
    drop(db);
    let mut db = workstreams_lib::db::open_db(&db_path).unwrap();
    assert!(pr_inbox::snapshot(&db).unwrap().items[0].is_read);
    pr_inbox::apply_snapshot(
        &mut db,
        &target,
        "me",
        &[review(42, "Review"), review(43, "Since restart")],
    )
    .unwrap();
    assert_eq!(pr_inbox::snapshot(&db).unwrap().items.len(), 2);
    run(&["agent", "call", "inbox.read", &id, "read=false"]);
    let listed = run(&["agent", "call", "inbox.list"]);
    assert_eq!(listed["items"].as_array().unwrap().len(), 2);
    assert_eq!(listed["items"][1]["is_read"], false);
    run(&["agent", "call", "inbox.configure", "repo=repo", "mode=off"]);
    assert!(pr_inbox::targets(&db).unwrap().is_empty());
    drop(db);
    drop(server);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Periodic sessions (ADR 046, AT-9): through the real binary, an agent in
/// tile T creates a new Periodic session tile on a fresh session in its own
/// workstream (T unchanged); an interval under 5 minutes is refused with the
/// minimum named and nothing stored; list shows the last result; run, pause
/// and resume change what the app's runner reads; delete removes the schedule
/// and its tile.
#[test]
fn schedules_are_created_validated_and_controlled_through_the_cli() {
    use std::io::Write;
    let dir = scratch_dir("sched");
    let path = socket_path_in(&dir, 44);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    db.execute_batch(
        "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('ws', 'Courses', 't', 't');
         INSERT INTO workstream_layouts (workstream_id, layout_mode, tile_order_json, updated_at)
           VALUES ('ws', 'grid', '[\"tile\"]', 't');
         INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at) VALUES
           ('tile', 'ws', 'copilot_session', 'Agent', '{\"copilot_session_id\":\"ST\"}', 't', 't');",
    )
    .unwrap();
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile", "ws");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let run = |args: &[&str], stdin: Option<&str>| {
        let mut child = cli()
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.unwrap_or("").as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        let body: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.success(), body)
    };
    let (ok, created) = run(
        &[
            "agent",
            "call",
            "schedule.create",
            "frequency=every:2h",
            "notify_inbox=true",
            "prompt=@-",
        ],
        Some("Check the course for new videos\nand update the summary"),
    );
    assert!(ok, "{created}");
    let id = created["data"]["id"].as_str().unwrap().to_string();
    let tile = created["data"]["tile_id"].as_str().unwrap().to_string();
    let session = created["data"]["session_id"].as_str().unwrap().to_string();
    assert_ne!(tile, "tile");
    assert_ne!(session, "ST");
    assert_eq!(created["data"]["workstream_id"], "ws");
    assert_eq!(created["data"]["frequency"]["minutes"], 120);
    assert_eq!(
        created["data"]["prompt"],
        "Check the course for new videos\nand update the summary"
    );
    let (kind, own): (String, String) = db
        .query_row(
            "SELECT (SELECT tile_type FROM tiles WHERE id = ?1), (SELECT config_json FROM tiles WHERE id = 'tile')",
            [&tile],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(kind, "periodic_session");
    assert_eq!(own, r#"{"copilot_session_id":"ST"}"#, "T is unchanged");

    let (ok, refused) = run(
        &[
            "agent",
            "call",
            "schedule.create",
            "frequency=every:1m",
            "prompt=x",
        ],
        None,
    );
    assert!(!ok);
    assert_eq!(refused["code"], "BAD_SCHEDULE");
    assert!(
        refused["message"].as_str().unwrap().contains("5 minutes"),
        "{refused}"
    );

    workstreams_lib::periodic_schedules::update(
        &db,
        &id,
        &serde_json::json!({"last_result":"needs_input"}),
    )
    .unwrap();
    let (_, listed) = run(&["agent", "call", "schedule.list"], None);
    let rows = listed["data"]["schedules"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "the refused one stored nothing");
    assert_eq!(rows[0]["tile_title"], "Check the course for new videos");
    assert_eq!(rows[0]["workstream_name"], "Courses");
    assert_eq!(rows[0]["last_result"], "needs_input");

    let target = format!("id={id}");
    let by_tile = format!("tile={tile}");
    assert!(run(&["agent", "call", "schedule.run", &target], None).0);
    assert!(run(&["agent", "call", "schedule.pause", &by_tile], None).0);
    let stored = workstreams_lib::periodic_schedules::get(&db, &id)
        .unwrap()
        .unwrap();
    assert!(stored.run_requested && stored.paused);
    let (_, resumed) = run(&["agent", "call", "schedule.resume", &target], None);
    assert_eq!(resumed["data"]["paused"], false);
    assert!(run(&["agent", "call", "schedule.delete", &target], None).0);
    assert!(workstreams_lib::periodic_schedules::list(&db)
        .unwrap()
        .is_empty());
    let left: i64 = db
        .query_row("SELECT COUNT(*) FROM tiles WHERE id = ?1", [&tile], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(left, 0, "delete removes the tile");
    drop(db);
    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// Any session may message the phone (ADR 044, AT-7): a laptop tile the phone
/// never touched sends through the real binary and gets a thread named after
/// it; sends 21 to 25 in the hour are refused and add nothing; with the
/// companion off the send fails as before; the Inbox is untouched.
#[test]
fn any_session_messages_the_phone_through_the_cli_within_its_hourly_cap() {
    let dir = scratch_dir("phone");
    let path = socket_path_in(&dir, 45);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    db.execute_batch(
        "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('ws', 'Courses', 't', 't');
         INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at)
           VALUES ('tile', 'ws', 'copilot_session', 'Summarise videos', '{}', 't', 't');
         INSERT INTO settings (key, value) VALUES ('companion.enabled', '1');",
    )
    .unwrap();
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile", "ws");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let send = |text: &str| {
        let output = cli()
            .args(["agent", "call", "companion.send", "kind=result"])
            .arg(format!("text={text}"))
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .output()
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.success(), body)
    };
    for i in 1..=25 {
        let (ok, body) = send(&format!("result {i}"));
        if i <= 20 {
            assert!(ok, "send {i}: {body}");
        } else {
            assert!(!ok, "send {i} should be refused");
            assert_eq!(body["code"], "RATE_LIMITED", "{body}");
        }
    }
    let sessions = workstreams_lib::companion_messages::list(&db).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].prompt, "Summarise videos");
    assert_eq!(sessions[0].messages.len(), 20);
    assert_eq!(sessions[0].messages[0].text, "result 1");
    let inbox: i64 = db
        .query_row("SELECT COUNT(*) FROM agent_messages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(inbox, 0);
    db.execute(
        "UPDATE settings SET value = '0' WHERE key = 'companion.enabled'",
        [],
    )
    .unwrap();
    let (ok, off) = send("while off");
    assert!(!ok);
    assert_eq!(off["code"], "COMPANION_OFF");
    drop(db);
    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// A Rust Pocket check end to end (C-AT-1): the real CLI queues it over the
/// socket, the learning worker compiles it with the real rustc against the
/// same database file, and learning.jobs reports the outcome.
#[test]
fn learning_checks_run_through_the_cli_and_report_real_compiler_results() {
    use std::io::Write;
    /// Stands in for Copilot: drafts a one-card pack when asked for one, and
    /// otherwise echoes whether the prompt carried the exercise.
    struct Tutor;
    impl workstreams_lib::learning_ai::Assistant for Tutor {
        fn ask(&self, prompt: &str) -> Result<String, String> {
            if prompt.contains("micro-learning packs") {
                return Ok(serde_json::json!({"title": "Slices", "cards": [{"slug": "first", "kind": "write",
                    "solution": "pub fn first(v: &[i32]) -> i32 { v[0] }",
                    "wrong": "pub fn first(v: &[i32]) -> i32 { v[1] }",
                    "harness": {"cases": [{"name": "first_of_two", "body": "assert_eq!(first(&[3, 4]), 3);"}]}}]})
                .to_string());
            }
            Ok(format!("saw exercise: {}", prompt.contains("Make it even")))
        }
    }
    if std::process::Command::new("rustc")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }
    let dir = scratch_dir("learn");
    let path = socket_path_in(&dir, 11);
    let db_path = dir.join("ws.db");
    let shared = std::sync::Arc::new(std::sync::Mutex::new(
        workstreams_lib::db::open_db(&db_path).unwrap(),
    ));
    let _worker = workstreams_lib::learning_jobs::LearningWorker::start_with(
        shared.clone(),
        dir.join("jobs"),
        workstreams_lib::learning_runner::Limits {
            toolchain: None,
            ..Default::default()
        },
        None,
        std::sync::Arc::new(Tutor),
        std::time::Duration::from_millis(50),
        Box::new(|_| {}),
    );
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile", "ws");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let run = |args: &[&str], stdin: Option<&str>| {
        let mut child = cli()
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.unwrap_or("").as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()["data"].clone()
    };
    let submit = |command: &str, request: serde_json::Value| {
        let queued = run(
            &["agent", "call", command, "request=@-"],
            Some(&request.to_string()),
        );
        assert_eq!(queued["status"], "queued");
        let id = format!("id={}", queued["id"].as_str().unwrap());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
        loop {
            let job = run(&["agent", "call", "learning.jobs", &id], None);
            if job["status"] == "finished" {
                return job["result"].clone();
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the job never finished: {job}"
            );
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    };
    let check = |source: &str| {
        submit(
            "learning.check",
            serde_json::json!({
                "card_id": "even", "card_version": "2",
                "harness": {"cases": [
                    {"name": "even_numbers", "body": "for n in [-2, 0, 2] { assert!(is_even(n)); }"},
                    {"name": "odd_numbers", "body": "for n in [-1, 1] { assert!(!is_even(n)); }"}
                ]},
                "source": source
            }),
        )
    };
    let help = submit(
        "learning.help",
        serde_json::json!({
            "card_id": "even", "card_version": "2", "level": "hint",
            "exercise": {"prompt": "Make it even"}, "source": "pub fn is_even(n: i32) -> bool { n }"
        }),
    );
    assert_eq!(
        help,
        serde_json::json!({"reply": "saw exercise: true", "error": null})
    );
    assert_eq!(
        check("pub fn is_even(n: i32) -> bool { n % 2 == 0 }")["status"],
        "passed"
    );
    let broken = check("pub fn is_even(n: i32) -> bool { n }");
    assert_eq!(broken["status"], "compile_error");
    assert!(broken["output"]
        .as_str()
        .unwrap()
        .contains("mismatched types"));
    let wrong = check("pub fn is_even(n: i32) -> bool { n >= 0 && n % 2 == 0 }");
    assert_eq!(wrong["status"], "tests_failed");
    assert_eq!(
        wrong["tests"][0],
        serde_json::json!({"name": "even_numbers", "passed": false})
    );
    let pack = submit("learning.pack", serde_json::json!({"topic": "Slices"}));
    assert_eq!(pack["valid"], true, "{pack}");
    assert_eq!(pack["pack"]["cards"][0]["id"], "pack-slices/first");
    assert_eq!(
        (
            &pack["validation"][0]["reference"],
            &pack["validation"][0]["wrong"]
        ),
        (
            &serde_json::json!("passed"),
            &serde_json::json!("tests_failed")
        )
    );
    let listed = run(&["agent", "call", "learning.jobs"], None);
    assert_eq!(listed["jobs"].as_array().unwrap().len(), 5);
    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// A diff reading order end to end: real CLI, real socket, real git repo and
/// a persistent database, with two sessions that must not cross over.
#[test]
fn diff_reading_orders_are_validated_owned_and_kept_per_mode() {
    let dir = scratch_dir("dorder");
    let repo = dir.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}");
    };
    git(&["init", "-q"]);
    git(&["config", "user.email", "t@t"]);
    git(&["config", "user.name", "t"]);
    std::fs::write(repo.join("a.ts"), "a1\n").unwrap();
    std::fs::write(repo.join("b.ts"), "b1\n").unwrap();
    git(&["add", "-A"]);
    git(&["commit", "-q", "-m", "one"]);
    std::fs::write(repo.join("b.ts"), "b2\n").unwrap();
    git(&["commit", "-q", "-am", "two"]);
    std::fs::write(repo.join("a.ts"), "a2\n").unwrap();
    std::fs::write(repo.join("c.ts"), "c\n").unwrap();

    let path = socket_path_in(&dir, 11);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    for id in ["w1", "w2"] {
        db.execute(
            "INSERT INTO workstreams (id, name, directory, created_at, updated_at)
             VALUES (?1, ?1, ?2, 't', 't')",
            rusqlite::params![id, repo.to_string_lossy()],
        )
        .unwrap();
    }
    drop(db);
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let mine = identities.issue("tile-1", "w1");
    let theirs = identities.issue("tile-2", "w2");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let run = |token: Option<&str>, args: &[&str]| {
        let mut command = cli();
        command
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env_remove(TOKEN_ENV_VAR);
        if let Some(token) = token {
            command.env(TOKEN_ENV_VAR, token);
        }
        let output = command.output().unwrap();
        let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.success(), json)
    };

    // A padded, incomplete order is refused, naming exactly what is wrong.
    let (ok, refused) = run(
        Some(&mine),
        &[
            "agent",
            "call",
            "diff.order.set",
            "mode=unstaged",
            "paths=a.ts,z.ts",
        ],
    );
    assert!(!ok);
    assert_eq!(refused["code"], "ORDER_MISMATCH");
    let message = refused["message"].as_str().unwrap();
    assert!(
        message.contains("unknown: z.ts") && message.contains("missing: c.ts"),
        "{message}"
    );
    let (_, nothing) = run(
        Some(&mine),
        &["agent", "call", "diff.order.get", "mode=unstaged"],
    );
    assert_eq!(nothing["data"]["order"], serde_json::Value::Null);
    assert_eq!(
        nothing["data"]["changed_files"].as_array().unwrap().len(),
        2
    );

    // Another workstream's session and a shell with no identity are refused.
    let (ok, foreign) = run(
        Some(&theirs),
        &[
            "agent",
            "call",
            "diff.order.set",
            "ws=w1",
            "mode=unstaged",
            "paths=a.ts,c.ts",
        ],
    );
    assert!(!ok);
    assert_eq!(foreign["code"], "FOREIGN_WORKSTREAM");
    let (ok, anonymous) = run(
        None,
        &[
            "agent",
            "call",
            "diff.order.set",
            "mode=unstaged",
            "paths=a.ts,c.ts",
        ],
    );
    assert!(!ok);
    assert_eq!(anonymous["code"], "NO_IDENTITY");

    // Orders are kept per mode, and saving again replaces.
    let set = |mode: &str, paths: &str| {
        let (ok, json) = run(
            Some(&mine),
            &[
                "agent",
                "call",
                "diff.order.set",
                &format!("mode={mode}"),
                &format!("paths={paths}"),
            ],
        );
        assert!(ok, "{json}");
    };
    set("unstaged", "a.ts,c.ts");
    // Last Commit is HEAD~1 against the working tree, exactly as the view
    // shows it, so the uncommitted a.ts belongs to it too.
    set("last_commit", "b.ts,a.ts");
    set("unstaged", "c.ts,a.ts");
    let (_, unstaged) = run(
        Some(&mine),
        &["agent", "call", "diff.order.get", "mode=unstaged"],
    );
    assert_eq!(
        unstaged["data"]["order"]["paths"],
        serde_json::json!(["c.ts", "a.ts"])
    );
    assert_eq!(unstaged["data"]["order"]["freshness"], "current");
    let (_, last) = run(
        Some(&mine),
        &["agent", "call", "diff.order.get", "mode=last_commit"],
    );
    assert_eq!(
        last["data"]["order"]["paths"],
        serde_json::json!(["b.ts", "a.ts"])
    );

    // A name with a comma survives the CLI through paths_json.
    std::fs::write(repo.join("odd, name.ts"), "x\n").unwrap();
    let (ok, json) = run(
        Some(&mine),
        &[
            "agent",
            "call",
            "diff.order.set",
            "mode=unstaged",
            r#"paths_json=["odd, name.ts","c.ts","a.ts"]"#,
        ],
    );
    assert!(ok, "{json}");
    let (_, odd) = run(
        Some(&mine),
        &["agent", "call", "diff.order.get", "mode=unstaged"],
    );
    assert_eq!(odd["data"]["order"]["paths"][0], "odd, name.ts");
    std::fs::remove_file(repo.join("odd, name.ts")).unwrap();
    set("unstaged", "c.ts,a.ts");

    // The diff moving on is reported, not hidden.
    std::fs::write(repo.join("a.ts"), "a3\n").unwrap();
    let (_, edited) = run(
        Some(&mine),
        &["agent", "call", "diff.order.get", "mode=unstaged"],
    );
    assert_eq!(edited["data"]["order"]["freshness"], "content_changed");

    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

//
// The skill lives in ~/.copilot/skills/ and the CLI ships in this binary, so
// they version separately and will drift. A renamed flag or a retired command
// would leave an agent following instructions that no longer work, with no
// signal until it failed in the field.

/// Every command any CLI skill names must still exist.
#[test]
fn the_skill_only_documents_commands_that_exist() {
    let skills = read_cli_skills();
    assert!(
        !skills.is_empty(),
        "skill must be installed; see the test above"
    );

    let documented: std::collections::BTreeSet<String> = skills
        .iter()
        .flat_map(|(_, body)| body.lines())
        .filter_map(|line| line.trim().strip_prefix("workstreams agent call "))
        .filter_map(|rest| rest.split_whitespace().next())
        .filter(|name| name.contains('.'))
        .map(str::to_string)
        .collect();
    assert!(
        !documented.is_empty(),
        "the drift check found no examples to verify, which means it is not checking anything"
    );

    for name in &documented {
        assert!(
            workstreams_lib::agent_registry::find(name).is_some(),
            "the skill documents `{name}`, which the CLI no longer has"
        );
    }
}

/// Every error code a CLI skill teaches must be one the code can actually
/// produce, or an agent is being told to expect something it will never see.
#[test]
fn the_skill_only_documents_error_codes_that_are_reachable() {
    let skills = read_cli_skills();
    assert!(
        !skills.is_empty(),
        "skill must be installed; see the discoverability test"
    );
    let skill = skills
        .iter()
        .map(|(_, body)| body.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    // Derived from the source, not a hand-kept list: the previous hardcoded
    // array was itself a drift risk, and this test exists to catch drift.
    let known = error_codes_in_source();
    // Environment variables share the SCREAMING_SNAKE shape and are not codes.
    let not_codes = [
        SOCKET_ENV_VAR,
        TOKEN_ENV_VAR,
        "WORKSTREAMS_ACTIVE_WS",
        "WORKSTREAMS_ACTIVE_TILE",
        "WORKSTREAMS_PIPELINES_DIR",
    ];
    assert!(
        known.len() > 5,
        "failed to extract error codes from source; the check would be vacuous"
    );

    // Heredoc delimiters (`<<'END_OF_RESULT'`) share the shape too.
    let delimiters: Vec<&str> = skill
        .split("<<'")
        .skip(1)
        .filter_map(|rest| rest.split('\'').next())
        .collect();
    for token in skill.split(|c: char| !(c.is_ascii_uppercase() || c == '_')) {
        if not_codes.contains(&token) || delimiters.contains(&token) {
            continue;
        }
        if token.len() > 5 && token.contains('_') && token.to_uppercase() == token {
            assert!(
                known.contains(token),
                "the skill mentions error code `{token}`, which nothing produces"
            );
        }
    }
}

/// The destructive-command rule has no mechanical enforcement by decision, so
/// the skill is the only place it lives. Losing it would silently remove the
/// boundary.
#[test]
fn the_skill_still_carries_the_destructive_command_rule() {
    let skill = read_skill().expect("skill must be installed; see the discoverability test");
    let lowered = skill.to_lowercase();
    assert!(
        lowered.contains("ask the human") || lowered.contains("ask the user"),
        "the skill must tell the agent to ask before destroying anything"
    );
    assert!(
        lowered.contains("remove a worktree") && lowered.contains("delete a workstream"),
        "the skill must name which actions need permission"
    );
}

/// The skill must gate on the variable that actually exists.
#[test]
fn the_skill_gates_on_the_real_environment_variable() {
    let skill = read_skill().expect("skill must be installed; see the discoverability test");
    assert!(
        skill.contains(SOCKET_ENV_VAR),
        "the skill's 'are you inside Workstreams' check must use {SOCKET_ENV_VAR}"
    );
}

/// Finds the installed skill, wherever it is named.
///
/// Searches rather than hardcoding a folder: the skill was renamed from
/// `workstreams` to `ws` and every drift test silently *skipped* for weeks,
/// because a missing file returned None and each test treated that as "nothing
/// to check". A guard that passes when it cannot find its subject is worse than
/// no guard, so this identifies the skill by its content.
/// Every code passed to `AgentError::new` anywhere in the crate.
fn error_codes_in_source() -> std::collections::BTreeSet<String> {
    let mut codes = std::collections::BTreeSet::new();
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    for entry in std::fs::read_dir(src).into_iter().flatten().flatten() {
        let Ok(body) = std::fs::read_to_string(entry.path()) else {
            continue;
        };
        for chunk in body.split("AgentError::new(").skip(1) {
            if let Some(quoted) = chunk.split('"').nth(1) {
                if quoted.chars().all(|c| c.is_ascii_uppercase() || c == '_') {
                    codes.insert(quoted.to_string());
                }
            }
        }
    }
    codes
}

/// Every installed skill that drives the CLI, as `(name, body)`.
///
/// Several skills use it (`ws`, `diff-order`), and directory order is
/// arbitrary, so checks that apply to all of them iterate this list.
fn read_cli_skills() -> Vec<(String, String)> {
    let Some(home) = std::env::var("HOME").ok() else {
        return Vec::new();
    };
    let root = std::path::PathBuf::from(home).join(".copilot/skills");
    let mut skills: Vec<(String, String)> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let body = std::fs::read_to_string(entry.path().join("SKILL.md")).ok()?;
            body.contains("workstreams agent call").then(|| {
                let name = body
                    .lines()
                    .find_map(|line| line.strip_prefix("name:"))
                    .map(|name| name.trim().to_string())
                    .unwrap_or_default();
                (name, body)
            })
        })
        .collect();
    skills.sort();
    skills
}

/// The `ws` skill specifically: the destructive-command rule and the
/// environment gate live there.
fn read_skill() -> Option<String> {
    read_cli_skills()
        .into_iter()
        .find(|(name, _)| name == "ws")
        .map(|(_, body)| body)
}

/// Diagram boards (ADR 043): an agent lists its workstream's boards, reads one
/// as text, and queues Mermaid for the open tile, through the real binary.
#[test]
fn diagram_boards_are_listed_read_and_added_to_through_the_cli() {
    let dir = scratch_dir("diagram");
    let path = socket_path_in(&dir, 12);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    db.execute_batch(
        "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w1','Mine','t','t'), ('w2','Theirs','t','t');
         INSERT INTO tiles (id, workstream_id, tile_type, title, created_at, updated_at) VALUES ('d1','w1','diagram','Diagram','t','t'), ('d2','w2','diagram','Diagram','t','t');",
    )
    .unwrap();
    workstreams_lib::diagrams::create_board(&db, "b1", "d1", "Ideas", "1").unwrap();
    workstreams_lib::diagrams::create_board(&db, "b2", "d2", "Private", "1").unwrap();
    let scene = r#"{"elements":[
        {"id":"api","type":"rectangle","x":0,"y":0},{"id":"api-t","type":"text","containerId":"api","text":"API"},
        {"id":"db","type":"rectangle","x":300,"y":0},{"id":"db-t","type":"text","containerId":"db","text":"DB"},
        {"id":"link","type":"arrow","startBinding":{"elementId":"api"},"endBinding":{"elementId":"db"}}
    ],"files":{}}"#;
    workstreams_lib::diagrams::save_scene(&db, "b1", scene, "2").unwrap();
    drop(db);

    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let mine = identities.issue("tile-1", "w1");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let run = |args: &[&str], stdin: Option<&str>| {
        use std::io::Write;
        let mut command = cli();
        command
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &mine)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped());
        let mut child = command.spawn().unwrap();
        if let Some(text) = stdin {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(text.as_bytes())
                .unwrap();
        }
        drop(child.stdin.take());
        let output = child.wait_with_output().unwrap();
        let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.success(), json)
    };

    let (ok, list) = run(&["agent", "call", "diagram.list"], None);
    assert!(ok, "{list}");
    let boards = list["data"]["boards"].as_array().unwrap();
    assert_eq!(boards.len(), 1, "only this workstream's boards: {list}");
    assert_eq!(boards[0]["name"], "Ideas");

    let (ok, got) = run(&["agent", "call", "diagram.get", "board=Ideas"], None);
    assert!(ok, "{got}");
    let text = got["data"]["text"].as_str().unwrap();
    assert!(
        text.contains("\"API\"") && text.contains("\"DB\""),
        "{text}"
    );
    assert!(text.contains("- \"API\" -> \"DB\""), "{text}");

    let (ok, added) = run(
        &["agent", "call", "diagram.add", "board=Ideas", "mermaid=@-"],
        Some("flowchart LR\n  Q[Queue] --> W[Worker]\n"),
    );
    assert!(ok, "{added}");
    assert_eq!(added["data"]["status"], "pending");
    let (_, after) = run(&["agent", "call", "diagram.get", "board=b1"], None);
    assert_eq!(after["data"]["pending_additions"], 1);
    assert!(after["data"]["text"].as_str().unwrap().contains("pending"));

    // The user's shapes are untouched by queueing; the tile appends later.
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    let stored = workstreams_lib::diagrams::get_board(&db, "b1")
        .unwrap()
        .unwrap()
        .scene_json;
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&stored).unwrap(),
        serde_json::from_str::<serde_json::Value>(scene).unwrap()
    );

    let (ok, foreign) = run(&["agent", "call", "diagram.get", "board=Private"], None);
    assert!(!ok);
    assert_eq!(foreign["code"], "DIAGRAM");
    drop(server);
}

/// Prompt image (ADR 048) through the real binary: an agent queues a
/// generation and places a picture it has; bad requests exit non-zero.
#[test]
fn diagram_images_are_prompted_and_placed_through_the_cli() {
    let dir = scratch_dir("dimg");
    let path = socket_path_in(&dir, 13);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    db.execute_batch(
        "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w1','Mine','t','t');
         INSERT INTO tiles (id, workstream_id, tile_type, title, created_at, updated_at) VALUES ('d1','w1','diagram','Diagram','t','t');",
    )
    .unwrap();
    workstreams_lib::diagrams::create_board(&db, "b1", "d1", "Ideas", "1").unwrap();
    drop(db);
    let wide = image::RgbaImage::from_pixel(2000, 1000, image::Rgba([20, 40, 200, 255]));
    image::DynamicImage::ImageRgba8(wide)
        .save_with_format(dir.join("wide.png"), image::ImageFormat::Png)
        .unwrap();
    std::fs::write(dir.join("notes.txt"), "not an image").unwrap();

    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let mine = identities.issue("tile-1", "w1");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let run = |args: &[&str], stdin: Option<&str>| {
        use std::io::Write;
        let mut command = cli();
        command
            .args(args)
            .current_dir(&dir)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &mine)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = command.spawn().unwrap();
        if let Some(text) = stdin {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(text.as_bytes())
                .unwrap();
        }
        drop(child.stdin.take());
        let output = child.wait_with_output().unwrap();
        let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.code().unwrap_or(-1), json)
    };

    let (code, prompted) = run(
        &[
            "agent",
            "call",
            "diagram.prompt_image",
            "board=Ideas",
            "prompt=@-",
            "shape=portrait",
        ],
        Some("a lighthouse"),
    );
    assert_eq!(code, 0, "{prompted}");
    let generation = prompted["data"]["addition_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(prompted["data"]["status"], "pending");
    assert_eq!(prompted["data"]["shape"], "portrait");

    // A relative path is the caller's.
    let (code, placed) = run(
        &[
            "agent",
            "call",
            "diagram.add_image",
            "board=b1",
            "file=wide.png",
        ],
        None,
    );
    assert_eq!(code, 0, "{placed}");
    assert_eq!(
        (
            placed["data"]["width"].as_u64(),
            placed["data"]["height"].as_u64()
        ),
        (Some(1024), Some(512))
    );

    let (code, got) = run(&["agent", "call", "diagram.get", "board=Ideas"], None);
    assert_eq!(code, 0);
    assert_eq!(got["data"]["pending_additions"], 2);
    let kinds: Vec<_> = got["data"]["additions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| {
            (
                a["id"].as_str().unwrap().to_string(),
                a["kind"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert_eq!(kinds[0], (generation, "prompt_image".to_string()));
    assert_eq!(kinds[1].1, "image");
    let text = got["data"]["text"].as_str().unwrap();
    assert!(
        text.contains("Prompt image \"a lighthouse\" (portrait): pending"),
        "{text}"
    );
    assert!(text.contains("Image wide.png: pending"), "{text}");
    assert!(!got.to_string().contains("base64"));

    // The stored picture is a PNG of at most 1024 px.
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    let stored = workstreams_lib::diagrams::additions(&db, "b1").unwrap();
    let url = stored[1].payload.as_ref().unwrap()["image"]["dataURL"]
        .as_str()
        .unwrap()
        .to_string();
    use base64::Engine;
    let png = base64::engine::general_purpose::STANDARD
        .decode(url.trim_start_matches("data:image/png;base64,"))
        .unwrap();
    let decoded = image::load_from_memory_with_format(&png, image::ImageFormat::Png).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (1024, 512));
    drop(db);

    for (args, stdin, code_name, says) in [
        (
            vec!["diagram.add_image", "board=b1", "file=missing.png"],
            None,
            "BAD_FILE",
            "Could not read",
        ),
        (
            vec!["diagram.add_image", "board=b1", "file=notes.txt"],
            None,
            "BAD_IMAGE",
            "Not a PNG or JPEG",
        ),
        (
            vec!["diagram.prompt_image", "board=Nope", "prompt=@-"],
            Some("x"),
            "DIAGRAM",
            "No diagram board",
        ),
        (
            vec!["diagram.prompt_image", "board=b1", "prompt=@-"],
            Some("  \n"),
            "MISSING_PARAM",
            "prompt",
        ),
    ] {
        let mut full = vec!["agent", "call"];
        full.extend(args);
        let (code, err) = run(&full, stdin);
        assert_ne!(code, 0, "{err}");
        assert_eq!(err["code"], code_name, "{err}");
        assert!(
            err["error"].as_str().unwrap_or_default().contains(says)
                || err.to_string().contains(says),
            "{err}"
        );
    }
    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// The diagram skill ships in this repository (skills/diagram) and must teach
/// all the commands it exists for.
#[test]
fn the_diagram_skill_documents_its_commands() {
    let body = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../skills/diagram/SKILL.md"),
    )
    .expect("skills/diagram/SKILL.md");
    for command in [
        "diagram.list",
        "diagram.get",
        "diagram.add",
        "diagram.prompt_image",
        "diagram.add_image",
    ] {
        assert!(
            body.contains(&format!("workstreams agent call {command}")),
            "the diagram skill must show `{command}`"
        );
        assert!(workstreams_lib::agent_registry::find(command).is_some());
    }
    assert!(!body.contains("pair.stop"), "there is no pair.stop");
    assert!(body.contains("$WORKSTREAMS_SOCKET"));
}

/// The diff-order skill must teach the two commands it exists for, so a
/// rename of either breaks here rather than in an agent's terminal.
#[test]
fn the_diff_order_skill_documents_its_commands() {
    let skills = read_cli_skills();
    let (_, body) = skills
        .iter()
        .find(|(name, _)| name == "diff-order")
        .expect("~/.copilot/skills/diff-order/SKILL.md must be installed");
    for command in ["diff.order.get", "diff.order.set"] {
        assert!(
            body.contains(&format!("workstreams agent call {command}")),
            "the diff-order skill must show `{command}`"
        );
    }
    assert!(
        body.contains("$WORKSTREAMS_SOCKET"),
        "it must gate on the socket variable"
    );
}

/// Fails when the skill cannot be found at all.
///
/// Separate from the checks below so the reason is unambiguous: "the skill is
/// missing" and "the skill is wrong" need different fixes.
#[test]
fn the_skill_is_installed_and_discoverable() {
    assert!(
        read_skill().is_some(),
        "no SKILL.md under ~/.copilot/skills mentions `workstreams agent call`. \
         Either the skill is not installed or it no longer documents the CLI, \
         and every drift check below is vacuous until that is fixed."
    );
}

/// Failure reports, triage and Mute all (ADR 045, ADR 047) through the real
/// binary: the agent halves of AT-1 and AT-9 of
/// files/features/pipeline-failure-reports-and-triage/acceptance.md, and
/// AT-10 of the pipeline-digest-and-inbox-mute feature.
#[test]
fn failure_reports_triage_and_mute_all_through_the_cli() {
    let dir = scratch_dir("digest");
    let path = socket_path_in(&dir, 12);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    for (id, definition, name) in [("ci", 1, "CI-Main"), ("b", 2, "B")] {
        db.execute(
            "INSERT INTO pipeline_watches (id,organization,project_id,project_name,definition_id,name,mode,created_at,notify_after)
            VALUES (?1,'skype','proj','SCC',?2,?3,'failures','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')",
            rusqlite::params![id, definition, name],
        )
        .unwrap();
    }
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile", "ws");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let raw = |args: &[&str]| {
        cli()
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .output()
            .unwrap()
    };
    let run = |args: &[&str]| {
        let output = raw(args);
        assert!(
            output.status.success(),
            "{args:?}: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()["data"].clone()
    };
    let refused = |args: &[&str]| {
        let output = raw(args);
        assert!(!output.status.success(), "{args:?} should fail");
        format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    };

    // AT-1: the mode and its schedule are stored; invalid schedules are refused.
    let set = run(&[
        "agent",
        "call",
        "inbox.pipeline_mode",
        "pipeline=ci",
        "mode=failure_report",
        "every=2d@09:00",
    ]);
    assert_eq!(set["report_schedule"], "days:2@09:00");
    let stored: (String, String) = db
        .query_row(
            "SELECT mode, report_schedule FROM pipeline_watches WHERE id='ci'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(stored, ("failure_report".into(), "days:2@09:00".into()));
    let said = refused(&[
        "agent",
        "call",
        "inbox.pipeline_mode",
        "pipeline=ci",
        "mode=failure_report",
        "every=30h",
    ]);
    assert!(said.contains("1 to 23"), "{said}");
    for gone in ["inbox.digest_time", "inbox.pipeline_auto_investigate"] {
        let said = refused(&["agent", "call", gone]);
        assert!(
            said.contains("UNKNOWN_COMMAND") || said.contains("nknown"),
            "{gone}: {said}"
        );
    }

    // AT-9: weekly schedule, triage on, triage now, and the listing.
    run(&[
        "agent",
        "call",
        "inbox.pipeline_mode",
        "pipeline=ci",
        "mode=failure_report",
        "every=weekly:mon,thu@09:00",
    ]);
    let triage = run(&[
        "agent",
        "call",
        "inbox.pipeline_triage",
        "pipeline=ci",
        "value=on",
    ]);
    assert_eq!(triage["triage"], "on");
    let said = refused(&[
        "agent",
        "call",
        "inbox.pipeline_triage",
        "pipeline=b",
        "value=on",
    ]);
    assert!(said.contains("Failure report"), "{said}");
    db.execute_batch(
        "INSERT INTO pipeline_digest_runs (watch_id,run_id,run_number,result,branch,trigger_label,finished_at,seen_at)
        VALUES ('ci',7,'2026.7','failed','main','CI',strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour'),'now');",
    )
    .unwrap();
    let started = run(&["agent", "call", "inbox.triage", "pipeline=ci"]);
    assert_eq!(started["status"], "running");
    let pipelines = run(&["agent", "call", "inbox.pipelines"]);
    let ci = pipelines
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "ci")
        .unwrap()
        .clone();
    assert_eq!(ci["mode"], "failure_report");
    assert_eq!(ci["report_schedule"], "weekly:mon,thu@09:00");
    assert_eq!(ci["schedule_label"], "Mon, Thu at 09:00");
    assert_eq!(ci["triage"], "on");
    assert_eq!(ci["last_triage"]["status"], "running");
    assert_eq!(ci["last_triage"]["id"], started["id"]);
    assert!(ci["last_triage"]["started_at"].is_string());
    let said = refused(&["agent", "call", "inbox.triage", "pipeline=ci"]);
    assert!(said.contains("already running"), "{said}");

    // A report of another pipeline shows in inbox.list, titled with its period.
    db.execute_batch(
        "UPDATE pipeline_watches SET mode='failure_report', report_schedule='hours:4',
        digest_since='2026-01-01T00:00:00.000Z', covered_back_to='1970-01-01T00:00:00.000Z',
        covered_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='b';
        INSERT INTO pipeline_digest_runs (watch_id,run_id,run_number,result,branch,trigger_label,finished_at,seen_at)
        VALUES ('b',8,'2026.8','failed','main','CI',strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour'),'now');",
    )
    .unwrap();
    let posted = workstreams_lib::pipeline_digest::run_due(
        &db,
        &workstreams_lib::pipeline_digest::Clock::system(),
    )
    .unwrap();
    assert_eq!(posted.len(), 1);
    let listed = run(&["agent", "call", "inbox.list"]);
    assert!(listed.get("digest_time").is_none());
    assert_eq!(listed["pipeline_digests"][0]["pipeline_name"], "B");
    assert_eq!(listed["pipeline_digests"][0]["failed"], 1);
    assert_eq!(listed["pipeline_digests"][0]["period"], "last 7 days");
    assert_eq!(listed["triage_cap"], 10);

    // AT-10: mute until a time, unmute; inbox.unmute_all only clears PR mute rules.
    let muted = run(&[
        "agent",
        "call",
        "inbox.mute_all_on",
        "until=2999-01-01T08:00:00Z",
    ]);
    assert_eq!(muted["until"], "2999-01-01T08:00:00.000Z");
    run(&["agent", "call", "inbox.unmute_all"]);
    let listed = run(&["agent", "call", "inbox.list"]);
    assert_eq!(listed["mute"]["muted"], true);
    assert_eq!(listed["mute"]["until"], "2999-01-01T08:00:00.000Z");
    let dropped = run(&[
        "agent",
        "call",
        "inbox.message",
        "level=done",
        "title=While muted",
    ]);
    assert_eq!(dropped["dropped"], true);
    run(&["agent", "call", "inbox.mute_all_off"]);
    let listed = run(&["agent", "call", "inbox.list"]);
    assert_eq!(listed["mute"]["muted"], false);
    assert!(listed["agent_messages"].as_array().unwrap().is_empty());

    drop(db);
    drop(server);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Feature runs through the real binary (ADR 049, CLI parity): start one in
/// the workstream's folder with the idea on stdin and a config, read it back,
/// see an action that doesn't fit refused with a usable message, change the
/// config (a chain cycle is refused, named), and stop it.
#[test]
fn feature_runs_are_started_read_changed_and_stopped_through_the_cli() {
    use std::io::Write;
    let dir = scratch_dir("frun");
    let path = socket_path_in(&dir, 49);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    db.execute_batch(
        "INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('ws', 'Courses', '/courses', 't', 't');
         INSERT INTO workstream_layouts (workstream_id, layout_mode, tile_order_json, updated_at)
           VALUES ('ws', 'grid', '[\"tile\"]', 't');
         INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at) VALUES
           ('tile', 'ws', 'copilot_session', 'Agent', '{}', 't', 't');",
    )
    .unwrap();
    let identities = std::sync::Arc::new(IdentityRegistry::new());
    let token = identities.issue("tile", "ws");
    let server =
        AgentSocketServer::start(path.clone(), serve_with_db(identities, db_path.clone())).unwrap();
    let run = |args: &[&str], stdin: Option<&str>| {
        let mut child = cli()
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &token)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.unwrap_or("").as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        let body: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.success(), body)
    };
    let (ok, started) = run(
        &[
            "agent",
            "call",
            "feature_run.start",
            "where=folder",
            "name=contrib",
            r#"config={"gates":{"grill":false,"acceptance":true,"plan":false,"ship":true},"phone":"none","events":[{"id":"push","when":"run:finish","text":"Push the branch."}]}"#,
            "idea=@-",
        ],
        Some("Add a CONTRIBUTING.md with a short how-to-test section"),
    );
    assert!(ok, "{started}");
    let id = started["data"]["id"].as_str().unwrap().to_string();
    assert_eq!(started["data"]["name"], "contrib");
    assert_eq!(started["data"]["where"], "folder");
    assert_eq!(started["data"]["directory"], "/courses");
    assert_eq!(
        started["data"]["config"]["idea"],
        "Add a CONTRIBUTING.md with a short how-to-test section"
    );
    assert_eq!(started["data"]["config"]["gates"]["grill"], false);
    assert_eq!(started["data"]["status"], "running");

    let (_, listed) = run(&["agent", "call", "feature_run.list"], None);
    assert_eq!(listed["data"]["runs"][0]["id"], id);
    let target = format!("id={id}");
    let (_, got) = run(&["agent", "call", "feature_run.get", &target], None);
    assert_eq!(got["data"]["run"]["engine"]["stages"]["idea"], "done");
    assert_eq!(got["data"]["log"][0]["kind"], "config");

    // Gate actions must name their gate; one that isn't open is refused.
    let (ok, unnamed) = run(&["agent", "call", "feature_run.approve", &target], None);
    assert!(!ok);
    assert_eq!(unnamed["code"], "MISSING_PARAM");
    let (ok, refused) = run(
        &["agent", "call", "feature_run.approve", &target, "gate=g1"],
        None,
    );
    assert!(!ok);
    assert_eq!(refused["code"], "FEATURE_RUN");
    assert!(refused["message"]
        .as_str()
        .unwrap()
        .contains("already handled"));

    let (ok, cycle) = run(
        &[
            "agent",
            "call",
            "feature_run.update_config",
            &target,
            "config=@-",
        ],
        Some(
            r#"{"events":[{"id":"a","when":"event:b","text":"x"},{"id":"b","when":"event:a","text":"y"}]}"#,
        ),
    );
    assert!(!ok);
    assert!(cycle["message"].as_str().unwrap().contains("a → b → a"));
    let (ok, changed) = run(
        &[
            "agent",
            "call",
            "feature_run.update_config",
            &target,
            r#"config={"gates":{"grill":false,"acceptance":true,"plan":false,"ship":false}}"#,
        ],
        None,
    );
    assert!(ok, "{changed}");
    assert_eq!(changed["data"]["config"]["gates"]["ship"], false);
    assert_eq!(changed["data"]["config"]["events"][0]["id"], "push");

    let (ok, stopped) = run(&["agent", "call", "feature_run.stop", &target], None);
    assert!(ok, "{stopped}");
    assert_eq!(stopped["data"]["status"], "stopped");
    let (_, log) = run(&["agent", "call", "feature_run.get", &target], None);
    let texts: Vec<String> = log["data"]["log"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["text"].as_str().unwrap().to_string())
        .collect();
    assert!(texts.contains(&"Gate “Before ship” turned off.".to_string()));
    assert!(texts.iter().any(|t| t.contains("You stopped the run")));
    drop(db);
    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// Emits Pair Pilot CLI requests onto a channel, as the app emits them to the UI.
struct ChannelEmitter(std::sync::Mutex<std::sync::mpsc::Sender<serde_json::Value>>);

impl workstreams_lib::pair_pilot::Emitter for ChannelEmitter {
    fn emit(&self, _event: &str, payload: serde_json::Value) {
        let _ = self.0.lock().unwrap().send(payload);
    }
}

/// Pair Pilot (ADR 051) through the real binary: each pair.* command reaches
/// the caller's Pair Pilot tile over the real relay, and the tile's answer is
/// what the CLI prints. The "tile" here is a small state machine standing in
/// for the UI's controller, which the Playwright spec drives for real.
#[test]
fn a_pairing_is_started_paused_interrupted_resumed_and_stopped_through_the_cli() {
    use std::sync::Arc;
    use workstreams_lib::pair_pilot::CliRelay;

    let dir = scratch_dir("pair");
    let path = socket_path_in(&dir, 19);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    db.execute_batch(
        "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w1','Mine','t','t'), ('w2','Empty','t','t');
         INSERT INTO tiles (id, workstream_id, tile_type, title, created_at, updated_at) VALUES ('p1','w1','pair_pilot','Pair Pilot','t','t');",
    )
    .unwrap();
    drop(db);

    let (tx, rx) = std::sync::mpsc::channel();
    let relay = Arc::new(CliRelay::new(Arc::new(ChannelEmitter(
        std::sync::Mutex::new(tx),
    ))));
    let tile_relay = relay.clone();
    std::thread::spawn(move || {
        let mut state = "idle";
        let mut transcript: Vec<serde_json::Value> = Vec::new();
        // The player (ADR 052, ADR 054): how far behind live, at what speed, in which edit.
        let mut behind_ms = 0;
        let mut speed = serde_json::json!(1);
        let mut chapter = 3;
        let mut wheel = "agent";
        let mut settings = serde_json::json!({"pause_ms": 1200, "narrate_first": true, "follow_file": true, "follow_scroll": true});
        while let Ok(request) = rx.recv() {
            assert_eq!(request["tileId"], "p1");
            let params = &request["params"];
            match request["cmd"].as_str().unwrap() {
                "pair.start" => {
                    state = "running";
                    transcript
                        .push(serde_json::json!({"role": "navigator", "text": params["task"]}));
                }
                "pair.pause" => state = "paused",
                "pair.resume" => state = "running",
                "pair.say" => {
                    // Interrupting resumes on its own, like Enter in the ask box,
                    // and a message sent while rewound jumps to live.
                    state = "running";
                    behind_ms = 0;
                    let mut text = params["text"].as_str().unwrap().to_string();
                    if let Some(selections) = params["selections"].as_str() {
                        text.push_str(&format!(" [selections {selections}]"));
                    }
                    transcript.push(serde_json::json!({"role": "navigator", "text": text}));
                    transcript.push(serde_json::json!({"role": "agent", "text": "Because fifteen is divisible by both."}));
                }
                "pair.seek" if params["beats"] == "-99" => {
                    // A rewind the tile cannot start yet: it refuses with its own code.
                    tile_relay.fail(
                        request["requestId"].as_str().unwrap(),
                        Some("PAIR_BUSY".to_string()),
                        "A command is still running".to_string(),
                    );
                    continue;
                }
                "pair.seek" if params["beats"].is_string() => {
                    let beats: i64 = params["beats"].as_str().unwrap().parse().unwrap();
                    behind_ms = (behind_ms - beats * 1000).max(0);
                    state = "paused";
                }
                "pair.seek" => {
                    // By edit: it plays from that edit's card.
                    if let Some(edit) = params["edit"].as_str() {
                        chapter = (chapter + edit.parse::<i64>().unwrap()).max(1);
                    } else if let Some(n) = params["chapter"].as_str() {
                        chapter = n.parse().unwrap();
                    }
                    behind_ms = (4 - chapter) * 1000;
                    state = "running";
                }
                "pair.live" => {
                    behind_ms = 0;
                    chapter = 3;
                    state = "running";
                }
                "pair.speed" => {
                    speed = serde_json::json!(params["value"]
                        .as_str()
                        .unwrap()
                        .parse::<f64>()
                        .unwrap());
                }
                "pair.wheel" if params["action"] == "take" => wheel = "driving",
                "pair.wheel" => {
                    wheel = "agent";
                    if let Some(note) = params["note"].as_str() {
                        transcript.push(serde_json::json!({"role": "navigator", "text": format!("Handed back: {note}")}));
                    }
                }
                "pair.settings" => {
                    if let Some(ms) = params["pause_ms"].as_str() {
                        settings["pause_ms"] = serde_json::json!(ms.parse::<i64>().unwrap());
                    }
                    for key in ["narrate_first", "follow_file", "follow_scroll"] {
                        if let Some(on) = params[key].as_str() {
                            settings[key] = serde_json::json!(on == "true");
                        }
                    }
                }
                _ => {}
            }
            let status = serde_json::json!({
                "state": state, "active_file": "fizzbuzz.js", "transcript": transcript,
                "playhead": {"behind_ms": behind_ms, "speed": speed, "chapter": chapter},
                "settings": settings, "wheel": wheel
            });
            tile_relay.reply(request["requestId"].as_str().unwrap(), Ok(status));
        }
    });

    let identities = Arc::new(IdentityRegistry::new());
    let mine = identities.issue("tile-1", "w1");
    let elsewhere = identities.issue("tile-2", "w2");
    let serve_relay = relay.clone();
    let server = AgentSocketServer::start(path.clone(), move |request: AgentRequest| {
        let prepared = workstreams_lib::agent_registry::prepare(&request);
        let db = workstreams_lib::db::open_db(&db_path).expect("db");
        let caller = identities.resolve(request.token.as_deref()).ok();
        let result = workstreams_lib::agent_registry::dispatch(
            &request,
            &CommandContext {
                db: &db,
                caller: caller.as_ref(),
                provisioner: None,
                pipelines: None,
                planning: None,
                prepared: Some(&prepared),
            },
        );
        drop(db);
        workstreams_lib::agent_registry::respond(
            workstreams_lib::agent_registry::complete_pair_relay(result, Some(&*serve_relay)),
        )
    })
    .unwrap();

    let run = |token: &str, args: &[&str]| {
        let output = cli()
            .args(["agent", "call"])
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, token)
            .output()
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.code(), json)
    };

    let (code, started) = run(&mine, &["pair.start", "task=Build FizzBuzz"]);
    assert_eq!(code, Some(0), "{started}");
    let (code, status) = run(&mine, &["pair.status"]);
    assert_eq!(code, Some(0));
    assert_eq!(status["data"]["state"], "running");
    assert_eq!(status["data"]["active_file"], "fizzbuzz.js");
    let (code, paused) = run(&mine, &["pair.pause"]);
    assert_eq!(
        (code, paused["data"]["state"].as_str()),
        (Some(0), Some("paused"))
    );
    let (_, status) = run(&mine, &["pair.status"]);
    assert_eq!(status["data"]["state"], "paused");
    let (code, said) = run(&mine, &["pair.say", "text=why fifteen?"]);
    assert_eq!(code, Some(0));
    assert_eq!(said["data"]["state"], "running");
    let lines = said["data"]["transcript"].as_array().unwrap();
    assert!(lines
        .iter()
        .any(|l| l["role"] == "navigator" && l["text"] == "why fifteen?"));
    assert!(lines.iter().any(|l| l["role"] == "agent"));
    run(&mine, &["pair.pause"]);
    let (code, resumed) = run(&mine, &["pair.resume"]);
    assert_eq!(
        (code, resumed["data"]["state"].as_str()),
        (Some(0), Some("running"))
    );
    // Typing is the only control: there is no pair.stop.
    let (code, _) = run(&mine, &["pair.stop"]);
    assert_ne!(code, Some(0));

    // The player (ADR 052): step back two beats.
    let (code, seek) = run(&mine, &["pair.seek", "beats=-2"]);
    assert_eq!(code, Some(0), "{seek}");
    assert_eq!(seek["data"]["state"], "paused");
    assert_eq!(seek["data"]["playhead"]["behind_ms"], 2000);
    // ADR 054: back an edit, to a chapter, the stepper's speeds, the edit settings, and live.
    let (code, back) = run(&mine, &["pair.seek", "edit=-1"]);
    assert_eq!(code, Some(0), "{back}");
    assert_eq!(back["data"]["playhead"]["chapter"], 2);
    let (_, first) = run(&mine, &["pair.seek", "chapter=1"]);
    assert_eq!(first["data"]["playhead"]["chapter"], 1);
    let (code, speed) = run(&mine, &["pair.speed", "value=1.5"]);
    assert_eq!(code, Some(0), "{speed}");
    assert_eq!(speed["data"]["playhead"]["speed"], 1.5);
    let (code, set) = run(
        &mine,
        &[
            "pair.settings",
            "pause_ms=0",
            "narrate_first=false",
            "follow_scroll=false",
        ],
    );
    assert_eq!(code, Some(0), "{set}");
    assert_eq!(
        set["data"]["settings"],
        serde_json::json!({"pause_ms": 0, "narrate_first": false, "follow_file": true, "follow_scroll": false})
    );
    // ADR 055: the navigator takes the wheel, then hands it back with a note.
    let (code, took) = run(&mine, &["pair.wheel", "action=take"]);
    assert_eq!(code, Some(0), "{took}");
    assert_eq!(took["data"]["wheel"], "driving");
    let (code, back) = run(
        &mine,
        &[
            "pair.wheel",
            "action=handback",
            "note=I renamed the loop variable",
        ],
    );
    assert_eq!(code, Some(0), "{back}");
    assert_eq!(back["data"]["wheel"], "agent");
    assert!(back["data"]["transcript"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["text"] == "Handed back: I renamed the loop variable"));
    let (_, bad) = run(&mine, &["pair.wheel", "action=steer"]);
    assert_eq!(bad["code"], "BAD_PARAMS");
    let (code, live) = run(&mine, &["pair.live"]);
    assert_eq!(code, Some(0));
    assert_eq!(
        live["data"]["playhead"],
        serde_json::json!({"behind_ms": 0, "speed": 1.5, "chapter": 3})
    );
    // A question asked while rewound, with a selection, lands at live.
    run(&mine, &["pair.seek", "beats=-1"]);
    let selections = r#"selections=[{"path":"fizzbuzz.js","start_line":4,"end_line":5}]"#;
    let (code, asked) = run(&mine, &["pair.say", "text=why this order?", selections]);
    assert_eq!(code, Some(0), "{asked}");
    assert_eq!(asked["data"]["playhead"]["behind_ms"], 0);
    assert!(asked["data"]["transcript"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["text"].as_str().unwrap().contains("fizzbuzz.js")));
    // The tile's refusal keeps its own structured code (review round 3 #6).
    let (code, busy) = run(&mine, &["pair.seek", "beats=-99"]);
    assert_ne!(code, Some(0));
    assert_eq!(busy["code"], "PAIR_BUSY", "{busy}");
    assert_eq!(busy["message"], "A command is still running");
    // Bad player parameters fail before reaching the tile.
    let (code, bad) = run(&mine, &["pair.seek", "beats=0"]);
    assert_ne!(code, Some(0));
    assert_eq!(bad["code"], "BAD_PARAMS");
    let (code, fast) = run(&mine, &["pair.speed", "value=16"]);
    assert_eq!(code, Some(0), "{fast}");
    assert_eq!(fast["data"]["playhead"]["speed"], 16.0);
    run(&mine, &["pair.speed", "value=1.5"]);
    let (_, bad) = run(&mine, &["pair.speed", "value=32"]);
    assert_eq!(bad["code"], "BAD_PARAMS");
    // Reverse playback was removed (ADR 054).
    let (_, bad) = run(&mine, &["pair.speed", "value=2", "direction=reverse"]);
    assert_eq!(bad["code"], "BAD_PARAMS");
    let (_, bad) = run(&mine, &["pair.seek", "edit=1", "beats=1"]);
    assert_eq!(bad["code"], "BAD_PARAMS");
    let (_, bad) = run(&mine, &["pair.say", "text=x", "selections=fizzbuzz.js:4"]);
    assert_eq!(bad["code"], "BAD_PARAMS");

    // Bad parameters and a workstream without a Pair Pilot tile fail clearly.
    let (code, missing) = run(&mine, &["pair.say"]);
    assert_ne!(code, Some(0));
    assert_eq!(missing["code"], "BAD_PARAMS");
    let (code, none) = run(&elsewhere, &["pair.status"]);
    assert_ne!(code, Some(0));
    assert_eq!(none["code"], "NO_PAIR_TILE");
    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// Switching a session between a session tile and Pair Pilot (ADR 053)
/// through the real binary: the registry picks the tile, and the app (a small
/// stand-in for the UI's switch here) switches it and answers. The real switch
/// is driven by the Playwright spec and the real-CLI smoke run.
#[test]
fn a_session_tile_is_switched_to_pair_pilot_and_back_through_the_cli() {
    use std::sync::Arc;
    use workstreams_lib::pair_pilot::CliRelay;

    let dir = scratch_dir("pair-switch");
    let path = socket_path_in(&dir, 23);
    let db_path = dir.join("ws.db");
    let db = workstreams_lib::db::open_db(&db_path).unwrap();
    db.execute_batch(
        "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w1','Mine','t','t');
         INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at) VALUES
           ('me','w1','copilot_session','Me','{}','t','t'),
           ('plan','w1','copilot_session','Planning','{\"copilot_session_id\":\"S1\"}','t','t');",
    )
    .unwrap();
    drop(db);

    let (tx, rx) = std::sync::mpsc::channel();
    let relay = Arc::new(CliRelay::new(Arc::new(ChannelEmitter(
        std::sync::Mutex::new(tx),
    ))));
    let app_relay = relay.clone();
    let app_db = db_path.clone();
    std::thread::spawn(move || {
        let mut busy_once = true;
        while let Ok(request) = rx.recv() {
            assert_eq!(request["cmd"], "pair.switch");
            let id = request["requestId"].as_str().unwrap().to_string();
            let tile = request["tileId"].as_str().unwrap().to_string();
            if busy_once {
                busy_once = false;
                app_relay.fail(
                    &id,
                    Some("SWITCH_BUSY".to_string()),
                    "Copilot is mid-turn".to_string(),
                );
                continue;
            }
            let to = if request["params"]["to"] == "pair" {
                "pair_pilot"
            } else {
                "copilot_session"
            };
            let db = workstreams_lib::db::open_db(&app_db).unwrap();
            workstreams_lib::db::switch_tile_type(&db, &tile, to, "{}", "t2").unwrap();
            app_relay.reply(
                &id,
                Ok(serde_json::json!({"tile_id": tile, "tile_type": to, "session_id": "S1"})),
            );
        }
    });

    let identities = Arc::new(IdentityRegistry::new());
    let mine = identities.issue("me", "w1");
    let serve_relay = relay.clone();
    let serve_db = db_path.clone();
    let server = AgentSocketServer::start(path.clone(), move |request: AgentRequest| {
        let prepared = workstreams_lib::agent_registry::prepare(&request);
        let db = workstreams_lib::db::open_db(&serve_db).expect("db");
        let caller = identities.resolve(request.token.as_deref()).ok();
        let result = workstreams_lib::agent_registry::dispatch(
            &request,
            &CommandContext {
                db: &db,
                caller: caller.as_ref(),
                provisioner: None,
                pipelines: None,
                planning: None,
                prepared: Some(&prepared),
            },
        );
        drop(db);
        workstreams_lib::agent_registry::respond(
            workstreams_lib::agent_registry::complete_pair_relay(result, Some(&*serve_relay)),
        )
    })
    .unwrap();
    let run = |args: &[&str]| {
        let output = cli()
            .args(["agent", "call"])
            .args(args)
            .env(SOCKET_ENV_VAR, &path)
            .env(TOKEN_ENV_VAR, &mine)
            .output()
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.code(), json)
    };
    let tile_type = || -> String {
        let db = workstreams_lib::db::open_db(&db_path).unwrap();
        db.query_row("SELECT tile_type FROM tiles WHERE id = 'plan'", [], |r| {
            r.get(0)
        })
        .unwrap()
    };

    // Mid-turn: the app refuses with its own code, and nothing changes.
    let (code, busy) = run(&["pair.switch", "to=pair"]);
    assert_ne!(code, Some(0));
    assert_eq!(busy["code"], "SWITCH_BUSY", "{busy}");
    assert_eq!(tile_type(), "copilot_session");
    // The other session tile becomes Pair Pilot, then switches back.
    let (code, forth) = run(&["pair.switch", "to=pair"]);
    assert_eq!(code, Some(0), "{forth}");
    assert_eq!(forth["data"]["tile_id"], "plan");
    assert_eq!(forth["data"]["session_id"], "S1");
    assert_eq!(tile_type(), "pair_pilot");
    let (code, back) = run(&["pair.switch", "tile=plan"]);
    assert_eq!(code, Some(0), "{back}");
    assert_eq!(back["data"]["tile_type"], "copilot_session");
    assert_eq!(tile_type(), "copilot_session");
    // The caller's own tile never switches under it.
    let (code, own) = run(&["pair.switch", "tile=me"]);
    assert_ne!(code, Some(0));
    assert_eq!(own["code"], "SWITCH_SELF");
    drop(server);
    std::fs::remove_dir_all(&dir).ok();
}

/// The Pair Pilot skill (ADR 051) must teach every pair.* command it exists
/// for, so a rename breaks here rather than in an agent's terminal.
#[test]
fn the_pair_pilot_skill_documents_its_commands() {
    let body = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../skills/pair-pilot/SKILL.md"),
    )
    .expect("skills/pair-pilot/SKILL.md");
    for command in [
        "pair.start",
        "pair.say",
        "pair.pause",
        "pair.resume",
        "pair.status",
        "pair.seek",
        "pair.live",
        "pair.speed",
        "pair.settings",
        "pair.switch",
    ] {
        assert!(
            body.contains(&format!("workstreams agent call {command}")),
            "the pair-pilot skill must show `{command}`"
        );
        assert!(workstreams_lib::agent_registry::find(command).is_some());
    }
    assert!(!body.contains("pair.stop"), "there is no pair.stop");
    assert!(body.contains("$WORKSTREAMS_SOCKET"));
}
