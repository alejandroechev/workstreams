//! Topics and starting workstreams with the **real Copilot CLI** (ADR 063).
//! Costs a few model turns, so it is ignored; run it after a CLI update, since
//! a full fork depends on how the CLI stores sessions:
//!
//! `cargo test --manifest-path src-tauri/Cargo.toml --test topics_smoke -- --ignored --nocapture`
//!
//! Set `WS_SMOKE_SESSION` to a session folder to also copy and open that one.
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use workstreams_lib::agent_registry::{
    self as registry, CommandContext, DerivedWorktree, IdentityRegistry, Provisioner, TOKEN_ENV_VAR,
};
use workstreams_lib::agent_socket::{
    AgentRequest, AgentResponse, AgentSocketServer, SOCKET_ENV_VAR,
};
use workstreams_lib::{handoff, topics};

/// Your home folder, where the CLI finds its login, before a test moves `HOME`.
fn real_home() -> &'static String {
    static HOME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    HOME.get_or_init(|| std::env::var("HOME").unwrap())
}

struct Git;

fn git(dir: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).to_string())
    }
}

impl Provisioner for Git {
    fn derive_worktree_path(&self, project: &str, branch: &str) -> Result<DerivedWorktree, String> {
        let path = format!("{project}-{}", branch.replace('/', "-"));
        Ok(DerivedWorktree {
            exists: Path::new(&path).exists(),
            path,
        })
    }
    fn create_worktree(
        &self,
        project: &str,
        branch: &str,
        base: Option<&str>,
    ) -> Result<String, String> {
        let path = self.derive_worktree_path(project, branch)?.path;
        git(
            project,
            &[
                "worktree",
                "add",
                "-b",
                branch,
                &path,
                base.unwrap_or("HEAD"),
            ],
        )?;
        Ok(path)
    }
    fn resolve_commit(&self, dir: &str, rev: &str) -> Option<String> {
        git(dir, &["rev-parse", rev]).ok()
    }
    fn uncommitted_files(&self, dir: &str) -> usize {
        git(dir, &["status", "--porcelain"])
            .map(|s| s.lines().count())
            .unwrap_or(0)
    }
}

struct App {
    home: PathBuf,
    db: Arc<Mutex<Connection>>,
    identities: Arc<IdentityRegistry>,
    socket: PathBuf,
    _server: AgentSocketServer,
}

impl App {
    fn start() -> Self {
        real_home();
        let home = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("wst-{}", std::process::id()));
        std::fs::create_dir_all(home.join(".copilot/session-state")).unwrap();
        // Agents know the commands from the `ws` skill, as in real use.
        let skill = Path::new(real_home()).join(".copilot/skills/ws");
        std::fs::create_dir_all(home.join(".copilot/skills")).unwrap();
        assert!(Command::new("cp")
            .arg("-R")
            .arg(skill)
            .arg(home.join(".copilot/skills/ws"))
            .status()
            .unwrap()
            .success());
        // The same account as in real use: another may not have the model.
        let config =
            std::fs::read_to_string(Path::new(real_home()).join(".copilot/config.json")).unwrap();
        let config: String = config
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect();
        let config: serde_json::Value = serde_json::from_str(&config).unwrap();
        let account = serde_json::json!({ "lastLoggedInUser": config["lastLoggedInUser"], "loggedInUsers": config["loggedInUsers"] });
        std::fs::write(home.join(".copilot/config.json"), account.to_string()).unwrap();
        // The app finds sessions under the home folder; the CLI is pointed there too.
        std::env::set_var("HOME", &home);
        let db = Arc::new(Mutex::new(
            workstreams_lib::db::open_db(&home.join("ws.db")).unwrap(),
        ));
        let identities = Arc::new(IdentityRegistry::new());
        let socket = home.join("s.sock");
        let (served, known) = (Arc::clone(&db), Arc::clone(&identities));
        let server = AgentSocketServer::start(socket.clone(), move |request: AgentRequest| {
            let caller = match known.resolve(request.token.as_deref()) {
                Ok(caller) => caller,
                Err(error) => return AgentResponse::failed(error),
            };
            if let Some(result) =
                registry::dispatch_unlocked(&request, &served, Some(&caller), &Git)
            {
                return registry::respond(result);
            }
            let db = served.lock().unwrap();
            registry::respond(registry::dispatch(
                &request,
                &CommandContext {
                    db: &db,
                    caller: Some(&caller),
                    provisioner: Some(&Git),
                    pipelines: None,
                    planning: None,
                    prepared: None,
                },
            ))
        })
        .unwrap();
        App {
            home,
            db,
            identities,
            socket,
            _server: server,
        }
    }

    /// A repo with one commit, as a project of the app.
    fn repo(&self, name: &str) -> String {
        let dir = self.home.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("settings.txt"), "title = Settings\n").unwrap();
        let dir = dir.to_string_lossy().to_string();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["add", "."],
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-qm",
                "first",
            ],
        ] {
            git(&dir, args).unwrap();
        }
        self.db.lock().unwrap().execute("INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES (?1, ?1, ?2, '1', '1')", [name, &dir]).unwrap();
        dir
    }

    fn workstream(&self, id: &str, name: &str, dir: &str, project: &str, session: &str) {
        let db = self.db.lock().unwrap();
        db.execute("INSERT INTO workstreams (id, name, directory, project_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, '1', '1')", [id, name, dir, project]).unwrap();
        db.execute(
            "INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES ('tile-' || ?1, ?1, 'copilot_session', json_object('copilot_session_id', ?2), '1', '1')",
            [id, session],
        )
        .unwrap();
    }

    /// One turn of a tile's agent, as the app starts it.
    fn turn(
        &self,
        tile: &str,
        workstream: &str,
        dir: &str,
        session: &str,
        resume: bool,
        prompt: &str,
    ) -> String {
        let bin = Path::new(env!("CARGO_BIN_EXE_workstreams"))
            .parent()
            .unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let out = Command::new("copilot")
            .args([
                "-p",
                prompt,
                "--allow-all",
                "--no-ask-user",
                "--disable-builtin-mcps",
                "-s",
            ])
            .args([
                "--model",
                &std::env::var("WS_SMOKE_MODEL").unwrap_or_else(|_| "claude-sonnet-5.6".into()),
            ])
            .arg(format!(
                "--{}={session}",
                if resume { "resume" } else { "session-id" }
            ))
            .current_dir(dir)
            .env("PATH", path)
            .env("HOME", real_home())
            .env("COPILOT_HOME", self.home.join(".copilot"))
            .env(SOCKET_ENV_VAR, &self.socket)
            .env(TOKEN_ENV_VAR, self.identities.issue(tile, workstream))
            .env("WORKSTREAMS_ACTIVE_WS", workstream)
            .env("WORKSTREAMS_ACTIVE_TILE", tile)
            .output()
            .expect("copilot");
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        println!(
            "\n── {workstream}: {}\n{}",
            prompt
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(110)
                .collect::<String>(),
            text.trim()
        );
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        text
    }

    fn one<T: rusqlite::types::FromSql>(&self, sql: &str) -> T {
        self.db
            .lock()
            .unwrap()
            .query_row(sql, [], |r| r.get(0))
            .unwrap()
    }

    fn first_message(&self, tile: &str) -> String {
        handoff::take_start_prompt(&self.db.lock().unwrap(), tile, "s", 0)
            .unwrap()
            .expect("a first message")
            .prompt
    }
}

impl Drop for App {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

#[test]
#[ignore = "runs the real Copilot CLI"]
fn a_real_agent_branches_off_looks_things_up_logs_and_finishes() {
    let app = App::start();
    let repo = app.repo("app");
    app.repo("Kaksin");
    let s = uuid::Uuid::new_v4().to_string();
    app.workstream("w1", "Editor", &repo, "app", &s);
    let parent = |prompt: &str, resume| app.turn("tile-w1", "w1", &repo, &s, resume, prompt);

    parent(
        "Some decisions for later, just acknowledge in one line. 1) The settings page will be called Preferences. 2) The file to change is settings.txt. \
         3) Unrelated: the office plant is named Bertram. 4) Unrelated: the backup server is host zx-81.",
        false,
    );
    assert_eq!(
        app.one::<i64>("SELECT COUNT(*) FROM topic_log"),
        0,
        "never logs unasked"
    );

    // The dialog's request, answered by the agent.
    let options = handoff::StartOptions {
        goal: "Rename the settings page".into(),
        parent_workstream_id: Some("w1".into()),
        parent_tile_id: Some("tile-w1".into()),
        ..Default::default()
    };
    let ask = handoff::ask_for_brief(&app.db.lock().unwrap(), &options).unwrap();
    parent(ask.data["prompt"].as_str().unwrap(), true);
    assert!(
        handoff::list_asks(&app.db.lock().unwrap())
            .unwrap()
            .is_empty(),
        "the brief was handed in"
    );
    let child: String = app.one("SELECT id FROM workstreams WHERE parent_id = 'w1'");
    let child_dir: String = app.one("SELECT directory FROM workstreams WHERE parent_id = 'w1'");
    let child_tile: String = app.one("SELECT t.id FROM tiles t JOIN workstreams w ON w.id = t.workstream_id WHERE w.parent_id = 'w1'");
    let first = app.first_message(&child_tile);
    println!(
        "\n── first message ({} words)\n{first}",
        first.split_whitespace().count()
    );
    let brief = first
        .split("## Brief")
        .nth(1)
        .expect("a brief")
        .split("You were started from")
        .next()
        .unwrap();
    assert!(
        brief.contains("Preferences") && brief.contains("settings.txt"),
        "the relevant decisions"
    );
    assert!(
        !brief.contains("Bertram") && !brief.contains("zx-81"),
        "nothing unrelated"
    );
    assert!(
        brief.split_whitespace().count() <= 420,
        "about 400 words at most"
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&repo).join("settings.txt")).unwrap(),
        "title = Settings\n",
        "the parent didn't do the work"
    );

    // The child looks up what the brief left out, only when it needs to.
    let c = uuid::Uuid::new_v4().to_string();
    app.turn(&child_tile, &child, &child_dir, &c, false, &first);
    assert!(
        std::fs::read_to_string(Path::new(&child_dir).join("settings.txt"))
            .unwrap()
            .contains("Preferences"),
        "it did the work in its own folder"
    );
    let events = || {
        std::fs::read(
            app.home
                .join(".copilot/session-state")
                .join(&s)
                .join("events.jsonl"),
        )
        .unwrap()
    };
    let before = events();
    let answer = app.turn(
        &child_tile,
        &child,
        &child_dir,
        &c,
        true,
        "What is the office plant called?",
    );
    for line in std::fs::read_to_string(
        app.home
            .join(".copilot/session-state")
            .join(&c)
            .join("events.jsonl"),
    )
    .unwrap()
    .lines()
    {
        let event: serde_json::Value = serde_json::from_str(line).unwrap();
        if event["type"] == "tool.execution_start" {
            println!(
                "ran: {}",
                event["data"]["arguments"]
                    .to_string()
                    .chars()
                    .take(200)
                    .collect::<String>()
            );
        } else if event["type"] == "session.start" || event["type"] == "session.model_change" {
            println!(
                "model: {} {}",
                event["data"]["selectedModel"], event["data"]["newModel"]
            );
        }
    }
    assert!(
        answer.contains("Bertram"),
        "found in the parent's conversation"
    );
    assert!(events() == before, "the parent wasn't touched");

    // In chat, to a topic that doesn't exist yet.
    parent(
        "Start a Kaksin workstream from here to add an npx command.",
        true,
    );
    let made: String = app.one("SELECT t.name || '|' || w.directory FROM workstreams w JOIN topics t ON t.id = w.topic_id ORDER BY w.rowid DESC LIMIT 1");
    assert!(
        made.eq_ignore_ascii_case(&format!("Kaksin|{}", app.home.join("Kaksin").display())),
        "{made}"
    );

    parent(
        "Add what we decided about the settings page's name to the topic.",
        true,
    );
    let db = app.db.lock().unwrap();
    let log = topics::list_log(&db, "topic-w1").unwrap();
    println!("\n── log: {log:?}");
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].author_name.as_deref(), Some("Editor"));
    assert!(log[0].text.as_deref().unwrap().contains("Preferences"));
    let ask = handoff::ask_to_finish(&db, "w1", "tile-w1").unwrap();
    drop(db);
    parent(ask.data["prompt"].as_str().unwrap(), true);
    let ready = handoff::get_ask(&app.db.lock().unwrap(), &ask.id).unwrap();
    println!("\n── proposal: {}", ready.data["proposal"]);
    assert_eq!(ready.status, "ready");
    assert!(!ready.data["proposal"]["outcome"]
        .as_str()
        .unwrap()
        .is_empty());
}

#[test]
#[ignore = "runs the real Copilot CLI"]
fn a_full_fork_knows_everything_and_goes_its_own_way() {
    let large = std::env::var("WS_SMOKE_SESSION").ok();
    let app = App::start();
    let repo = app.repo("app");
    let s = uuid::Uuid::new_v4().to_string();
    if let Some(large) = &large {
        let to = app.home.join(".copilot/session-state").join(&s);
        assert!(Command::new("cp")
            .args(["-c", "-R", large])
            .arg(&to)
            .status()
            .unwrap()
            .success());
        println!(
            "copying a session of {} MB",
            std::fs::metadata(to.join("events.jsonl")).unwrap().len() / 1_000_000
        );
    }
    app.workstream("w1", "Editor", &repo, "app", &s);
    if large.is_none() {
        app.turn("tile-w1", "w1", &repo, &s, false, "Remember the codeword FACTA and that settings.txt is in your current folder. Reply OK.");
    }
    let options = handoff::StartOptions {
        goal: "Try another approach: change the title in settings.txt to Forked. Then say every codeword (FACT…) you know.".into(),
        name: Some("Fork".into()),
        mode: Some("fork".into()),
        parent_workstream_id: Some("w1".into()),
        parent_tile_id: Some("tile-w1".into()),
        ..Default::default()
    };
    let started = std::time::Instant::now();
    let with_db = |work: &mut dyn FnMut(
        &Connection,
    ) -> Result<
        (),
        workstreams_lib::agent_protocol::AgentError,
    >| work(&app.db.lock().unwrap());
    let (fork, _) = registry::start_workstream(&with_db, &options, &Git, None).unwrap();
    println!("copied in {:?}", started.elapsed());
    let copy: String = app.one("SELECT json_extract(config_json, '$.copilot_session_id') FROM tiles ORDER BY rowid DESC LIMIT 1");
    assert_ne!(copy, s);
    if large.is_none() {
        app.turn(
            "tile-w1",
            "w1",
            &repo,
            &s,
            true,
            "Remember the codeword FACTC. Reply OK.",
        );
    }
    let said = app.turn(
        &fork.tile_id,
        &fork.workstream_id,
        &fork.directory,
        &copy,
        true,
        &app.first_message(&fork.tile_id),
    );
    assert!(
        std::fs::read_to_string(Path::new(&fork.directory).join("settings.txt"))
            .unwrap()
            .contains("Forked")
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&repo).join("settings.txt")).unwrap(),
        "title = Settings\n",
        "only in its own folder"
    );
    if large.is_none() {
        assert!(said.contains("FACTA") && !said.contains("FACTC"), "{said}");
        let parent = app.turn(
            "tile-w1",
            "w1",
            &repo,
            &s,
            true,
            "Which codewords do you know? Just list them.",
        );
        assert!(
            parent.contains("FACTA") && parent.contains("FACTC"),
            "{parent}"
        );
    }
}

/// `WS_SMOKE_DB` is a copy of a database from before topics.
#[test]
#[ignore = "needs a copy of a real database"]
fn a_real_database_migrates_without_losing_anything() {
    let path = PathBuf::from(std::env::var("WS_SMOKE_DB").expect("WS_SMOKE_DB"));
    let dump = |db: &Connection, sql: &str| -> Vec<String> {
        let mut statement = db.prepare(sql).unwrap();
        let rows = statement.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.map(Result::unwrap).collect()
    };
    let kept = [
        "SELECT id || '|' || name || '|' || status || '|' || COALESCE(directory, '') || '|' || updated_at FROM workstreams ORDER BY id",
        // Tiles of the types ADR 066 removed are dropped on the way, with their
        // place in each layout.
        "SELECT id || '|' || workstream_id || '|' || config_json FROM tiles
         WHERE tile_type NOT IN ('code_review', 'debug_walkthrough', 'workbench', 'code_viewer', 'doc_viewer', 'file_viewer')
         ORDER BY id",
    ];
    let raw = Connection::open(&path).unwrap();
    let before: Vec<_> = kept.iter().map(|sql| dump(&raw, sql)).collect();
    // Each workstream's lane, which becomes its topic's tag; the lane table
    // itself is retired afterwards (ADR 066).
    let lanes = dump(
        &raw,
        "SELECT id || '|' || COALESCE(lane_id, '') FROM workstreams ORDER BY id",
    );
    drop(raw);
    let started = std::time::Instant::now();
    let db = workstreams_lib::db::open_db(&path).unwrap();
    println!(
        "migrated {} workstreams in {:?}",
        before[0].len(),
        started.elapsed()
    );
    for (sql, before) in kept.iter().zip(&before) {
        assert!(dump(&db, sql) == *before, "changed: {sql}");
    }
    let wrong = dump(
        &db,
        "SELECT w.name FROM workstreams w LEFT JOIN topics t ON t.id = w.topic_id
         WHERE t.name IS NOT w.name OR (w.status = 'archived') <> (t.status = 'archived')",
    );
    assert!(wrong.is_empty(), "{wrong:?}");
    let tags = dump(
        &db,
        "SELECT w.id || '|' || COALESCE(g.tag_id, '') FROM workstreams w
         LEFT JOIN topic_tags g ON g.topic_id = w.topic_id ORDER BY w.id",
    );
    assert_eq!(tags, lanes, "each lane became its topic's tag");
    let count = topics::list_topics(&db).unwrap().len();
    assert_eq!(count, before[0].len());
    drop(db);
    assert_eq!(
        topics::list_topics(&workstreams_lib::db::open_db(&path).unwrap())
            .unwrap()
            .len(),
        count
    );
    assert!(PathBuf::from(format!("{}.before-topics", path.display())).exists());
}
