//! Tests of `handoff.rs`, which includes them under `#[cfg(test)]`.

use super::*;
use crate::agent_registry::DerivedWorktree;
use std::sync::Mutex;

struct Fake {
    root: PathBuf,
    taken: Vec<String>,
    dirty: usize,
    has_commits: bool,
    calls: Mutex<Vec<String>>,
    worktrees: Vec<ExistingWorktree>,
}

impl Provisioner for Fake {
    fn derive_worktree_path(&self, _: &str, branch: &str) -> Result<DerivedWorktree, String> {
        let path = self.root.join(branch.replace('/', "-"));
        Ok(DerivedWorktree {
            exists: path.exists(),
            path: path.to_string_lossy().into(),
        })
    }
    fn create_worktree(
        &self,
        project: &str,
        branch: &str,
        base: Option<&str>,
    ) -> Result<String, String> {
        let path = self.derive_worktree_path(project, branch)?.path;
        std::fs::create_dir_all(&path).unwrap();
        self.calls
            .lock()
            .unwrap()
            .push(format!("create {project} {branch} {}", base.unwrap_or("-")));
        Ok(path)
    }
    fn branch_exists(&self, _: &str, branch: &str) -> bool {
        self.taken.iter().any(|b| b == branch)
    }
    fn resolve_commit(&self, directory: &str, _: &str) -> Option<String> {
        self.has_commits.then(|| format!("head-of-{directory}"))
    }
    fn uncommitted_files(&self, _: &str) -> usize {
        self.dirty
    }
    fn remove_unchanged_worktree(
        &self,
        _: &str,
        path: &str,
        _: &str,
        _: &str,
    ) -> Result<(), String> {
        let name = Path::new(path).file_name().unwrap().to_string_lossy();
        self.calls.lock().unwrap().push(format!("remove {name}"));
        if std::fs::read_dir(path).is_ok_and(|mut d| d.next().is_some()) {
            return Err("contains modified or untracked files".into());
        }
        std::fs::remove_dir_all(path).map_err(|e| e.to_string())
    }
    fn list_worktrees(&self, _: &str) -> Vec<ExistingWorktree> {
        self.worktrees.clone()
    }
    fn delete_branch_at(&self, _: &str, branch: &str, commit: &str) {
        self.calls
            .lock()
            .unwrap()
            .push(format!("delete {branch} {commit}"));
    }
}

struct World {
    db: Connection,
    home: PathBuf,
    git: Fake,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

/// "Parent" (repo `app`, session `s1`) in the topic "App"; repos `app` and `Kaksin`.
fn world() -> World {
    let home = std::env::temp_dir().join(format!("ws-handoff-{}", uuid::Uuid::new_v4()));
    let session = home.join("sessions/s1");
    std::fs::create_dir_all(&session).unwrap();
    let line = |kind: &str, data: Value, id: &str| {
        json!({ "type": kind, "data": data, "id": id, "timestamp": "2026-01-01T00:00:00.000Z" })
            .to_string()
    };
    std::fs::write(
        session.join("events.jsonl"),
        [
            line("session.start", json!({ "sessionId": "s1" }), "a"),
            line("user.message", json!({ "content": "Hello" }), "b"),
            line("assistant.message", json!({ "content": "Hi" }), "c"),
            line("assistant.turn_end", json!({}), "d"),
        ]
        .map(|l| l + "\n")
        .concat(),
    )
    .unwrap();
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    crate::db::init_db(&db).unwrap();
    db.execute_batch(
        "INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p1', 'app', '/app', '1', '1'), ('p2', 'Kaksin', '/kaksin', '1', '1');
         INSERT INTO workstreams (id, name, directory, project_id, created_at, updated_at) VALUES ('w1', 'Parent', '/app-wt', 'p1', '1', '1');
         INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
            VALUES ('t1', 'w1', 'copilot_session', '{\"copilot_session_id\":\"s1\"}', '1', '1');",
    )
    .unwrap();
    let git = Fake {
        root: home.join("worktrees"),
        taken: vec![],
        dirty: 3,
        has_commits: true,
        calls: Mutex::default(),
        worktrees: vec![],
    };
    World { db, home, git }
}

fn from_parent(goal: &str) -> StartOptions {
    StartOptions {
        goal: goal.into(),
        parent_workstream_id: Some("w1".into()),
        parent_tile_id: Some("t1".into()),
        ..Default::default()
    }
}

const SESSION: &str = "5a3c1f0e-0000-4000-8000-000000000001";

fn take(db: &Connection, tile: &str) -> Option<Delivery> {
    take_start_prompt(db, tile, SESSION, 0).unwrap()
}

impl World {
    fn start(&self, options: &StartOptions) -> Result<Started, String> {
        let plan = plan(&self.db, options)?;
        let made = make(&plan, &self.git, &self.home, &self.home.join("sessions"))?;
        record(&self.db, &plan, &made, None)
    }
    fn prompt(&self, tile: &str) -> String {
        take(&self.db, tile).expect("a first message").prompt
    }
    fn preview(&self, options: &StartOptions) -> Preview {
        plan(&self.db, options).unwrap().preview(&self.git)
    }
    fn sessions(&self) -> usize {
        std::fs::read_dir(self.home.join("sessions"))
            .unwrap()
            .count()
    }
}

#[test]
fn a_one_off_gets_its_own_topic_folder_and_name_and_starts_on_the_text() {
    let w = world();
    let goal = "compare three e-readers for travel, then recommend one of them\nand why";
    let first = w
        .start(&StartOptions {
            goal: goal.into(),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(first.name, "Compare three e-readers for travel, then");
    assert_eq!(first.topic, first.name);
    assert!(
        first
            .directory
            .ends_with("/Workstreams/compare-three-e-readers-for-travel-then"),
        "{}",
        first.directory
    );
    assert_eq!(w.prompt(&first.tile_id), goal);
    assert_eq!(take(&w.db, &first.tile_id), None, "handed over once");
    let again = w
        .start(&StartOptions {
            goal: goal.into(),
            ..Default::default()
        })
        .unwrap();
    assert!(again.directory.ends_with("-2"), "never an existing folder");
    assert!(w
        .start(&StartOptions {
            goal: " ".into(),
            ..Default::default()
        })
        .is_err());
}

#[test]
fn names_come_from_the_first_words() {
    assert_eq!(auto_name("  fix it. "), "Fix it");
    assert_eq!(auto_name("élan vital"), "Élan vital");
    assert_eq!(auto_name("..."), "New workstream");
    assert!(auto_name(&"x".repeat(200)).len() == 48);
    assert_eq!(slug("Añadir ../../etc: ñandú"), "anadir-etc-nandu");
    assert_eq!(slug("日本"), "workstream");
}

#[test]
fn the_same_repo_gets_a_new_worktree_from_where_the_parent_is() {
    let mut w = world();
    w.git.taken = vec!["alejandroe/rename-settings".into()];
    let options = from_parent("Rename settings");
    assert_eq!(
        w.preview(&options),
        Preview {
            place: "worktree",
            project_id: Some("p1".into()),
            topic_id: Some("topic-w1".into()),
            left_behind: 3
        }
    );
    let started = w.start(&options).unwrap();
    assert_eq!(
        started.branch.as_deref(),
        Some("alejandroe/rename-settings-2")
    );
    assert_eq!(started.topic, "Parent");
    assert_eq!(
        *w.git.calls.lock().unwrap(),
        ["create /app alejandroe/rename-settings-2 head-of-/app-wt"]
    );
    let parent: Option<String> =
        w.db.query_row(
            "SELECT parent_id FROM workstreams WHERE id = ?1",
            [&started.workstream_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(parent.as_deref(), Some("w1"));
}

#[test]
fn reads_a_repos_other_worktrees_from_git() {
    let porcelain = "worktree /app\nHEAD aaa\nbranch refs/heads/main\n\n\
                     worktree /app-wt/dark-mode\nHEAD bbb\nbranch refs/heads/alejandroe/dark-mode\n\n\
                     worktree /app-wt/detached\nHEAD ccc\ndetached\n\n\
                     worktree /app-wt/gone\nHEAD ddd\nbranch refs/heads/gone\nprunable gitdir file points to non-existent location\n";
    assert_eq!(
        parse_worktrees(porcelain),
        [
            ExistingWorktree {
                path: "/app-wt/dark-mode".into(),
                branch: Some("alejandroe/dark-mode".into())
            },
            ExistingWorktree {
                path: "/app-wt/detached".into(),
                branch: None
            },
        ]
    );
    assert_eq!(parse_worktrees(""), []);
}

#[test]
fn an_existing_worktree_is_worked_in_as_it_is_and_never_removed() {
    let mut w = world();
    let path = w.home.join("dark-mode");
    std::fs::create_dir_all(&path).unwrap();
    let path = path.to_string_lossy().to_string();
    w.git.worktrees = vec![ExistingWorktree {
        path: path.clone(),
        branch: Some("alejandroe/dark-mode".into()),
    }];
    assert_eq!(
        repo_worktrees(&w.db, &w.git, "p1").unwrap(),
        w.git.worktrees
    );
    let existing = |worktree: Option<&str>| StartOptions {
        goal: "Finish dark mode".into(),
        project_id: Some("p1".into()),
        place: Some("existing".into()),
        worktree_path: worktree.map(str::to_string),
        ..Default::default()
    };
    assert_eq!(
        plan(&w.db, &existing(None)).unwrap_err(),
        "Choose one of the repository's worktrees."
    );
    assert!(w
        .start(&existing(Some("/elsewhere")))
        .unwrap_err()
        .contains("isn't one of app's worktrees"));
    assert_eq!(w.preview(&existing(Some(&path))).place, "existing");
    let started = w.start(&existing(Some(&path))).unwrap();
    assert_eq!(started.directory, path);
    assert_eq!(started.branch.as_deref(), Some("alejandroe/dark-mode"));
    let kind: String =
        w.db.query_row(
            "SELECT workstream_type FROM workstreams WHERE id = ?1",
            [&started.workstream_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(kind, "import_worktree");
    // Undoing a start in it leaves the worktree and its branch alone.
    let made = make(
        &plan(&w.db, &existing(Some(&path))).unwrap(),
        &w.git,
        &w.home,
        &w.home.join("sessions"),
    )
    .unwrap();
    assert_eq!(undo(&made, &w.git, &w.home.join("sessions")), None);
    assert!(Path::new(&path).exists());
    assert!(
        w.git.calls.lock().unwrap().is_empty(),
        "nothing was created or removed"
    );
}

#[test]
fn a_new_topic_named_after_a_repo_works_in_that_repo_as_it_is() {
    let w = world();
    let options = StartOptions {
        new_topic: Some("kaksin".into()),
        ..from_parent("Add an npx command")
    };
    let started = w.start(&options).unwrap();
    assert_eq!(
        (started.topic.as_str(), started.directory.as_str()),
        ("kaksin", "/kaksin")
    );
    assert_eq!(started.branch, None);
    let topic = topics::get_topic(&w.db, &started.topic_id).unwrap();
    assert_eq!(topic.default_project_id.as_deref(), Some("p2"));
    // An existing topic is reused, and works in its default repo.
    let next = w
        .start(&StartOptions {
            topic_id: Some(topic.id.clone()),
            ..from_parent("Second")
        })
        .unwrap();
    assert_eq!(
        (next.topic_id, next.directory.as_str()),
        (topic.id, "/kaksin")
    );
}

#[test]
fn a_topic_without_a_repo_gets_a_folder_and_a_choice_by_hand_wins() {
    let w = world();
    let madrid = topics::create_topic(&w.db, "Madrid", None).unwrap();
    let elsewhere = StartOptions {
        topic_id: Some(madrid.id),
        ..from_parent("Trains")
    };
    assert_eq!(w.preview(&elsewhere).place, "folder");
    let place = |place: &str, project: Option<&str>| {
        let options = StartOptions {
            place: Some(place.into()),
            project_id: project.map(str::to_string),
            ..from_parent("X")
        };
        plan(&w.db, &options).map(|p| p.preview(&w.git))
    };
    assert_eq!(place("folder", None).unwrap().project_id, None);
    assert_eq!(place("worktree", Some("p2")).unwrap().place, "worktree");
    assert_eq!(place("repo", None).unwrap().place, "repo");
    assert!(place("moon", None).is_err());
    let no_repo = StartOptions {
        place: Some("worktree".into()),
        ..elsewhere
    };
    assert!(plan(&w.db, &no_repo).is_err());
}

#[test]
fn a_repo_without_commits_is_refused_before_anything_is_made() {
    let mut w = world();
    w.git.has_commits = false;
    assert!(w
        .start(&from_parent("X"))
        .unwrap_err()
        .contains("no commit"));
    assert_eq!(topics::list_topics(&w.db).unwrap().len(), 1);
}

#[test]
fn the_first_message_has_the_goal_brief_current_log_and_parent() {
    let w = world();
    let log = |text: &str, replaces| {
        topics::add_log(&w.db, "topic-w1", text, replaces, Some("w1")).unwrap()
    };
    log("Ship in February", None);
    log("Ship in March", Some(1));
    log("The password is hunter2", None);
    topics::erase_log(&w.db, "topic-w1", 3).unwrap();
    let options = StartOptions {
        brief: Some("Key file: a.ts".into()),
        ..from_parent("Rename settings")
    };
    let prompt = w.prompt(&w.start(&options).unwrap().tile_id);
    for part in [
        "## Goal\nRename settings",
        "Key file: a.ts",
        "#2",
        "Ship in March",
        "from \"Parent\"",
        "ws.parent",
    ] {
        assert!(prompt.contains(part), "{part} in {prompt}");
    }
    for part in ["February", "hunter2", "not shown"] {
        assert!(!prompt.contains(part), "{part} in {prompt}");
    }
}

#[test]
fn a_long_log_is_given_newest_first_within_the_limit() {
    let w = world();
    for n in 1..=30 {
        topics::add_log(
            &w.db,
            "topic-w1",
            &format!("fact{n} {}", "word ".repeat(95)),
            None,
            None,
        )
        .unwrap();
    }
    let section = log_section(&w.db, "topic-w1").unwrap().unwrap();
    assert!(
        words(&section) <= LOG_WORDS + 400,
        "{} words",
        words(&section)
    );
    assert!(section.find("fact30 ").unwrap() < section.find("fact29 ").unwrap());
    assert!(
        section.contains("- #10: fact10 word")
            && section.contains("topic.log before=<number + 1> limit=1`"),
        "{section}"
    );
}

#[test]
fn the_form_gives_context_only_when_the_topic_knows_something() {
    let w = world();
    give_topic_context(&w.db, "w1", "t1").unwrap();
    assert_eq!(take(&w.db, "t1"), None);
    topics::add_log(&w.db, "topic-w1", "A fact", None, None).unwrap();
    give_topic_context(&w.db, "w1", "t1").unwrap();
    assert_eq!(waiting_to_start(&w.db).unwrap(), ["w1"]);
    let prompt = w.prompt("t1");
    assert!(prompt.contains("A fact") && prompt.contains("wait for my request"));
}

#[test]
fn a_full_fork_resumes_a_copy_and_says_which_folder_is_its_own() {
    let w = world();
    topics::add_log(&w.db, "topic-w1", "A fact", None, None).unwrap();
    let options = StartOptions {
        mode: Some("fork".into()),
        ..from_parent("Another approach")
    };
    let started = w.start(&options).unwrap();
    let config: String =
        w.db.query_row(
            "SELECT config_json FROM tiles WHERE id = ?1",
            [&started.tile_id],
            |r| r.get(0),
        )
        .unwrap();
    let config: Value = serde_json::from_str(&config).unwrap();
    let copy = config["copilot_session_id"].as_str().unwrap();
    assert_ne!(copy, "s1");
    assert_eq!(
        (&config["resume_by_id"], &config["is_resumed"]),
        (&json!(copy), &json!(true))
    );
    assert!(w
        .home
        .join("sessions")
        .join(copy)
        .join("events.jsonl")
        .exists());
    let prompt = w.prompt(&started.tile_id);
    assert!(
        prompt.contains(&started.directory)
            && prompt.contains("/app-wt")
            && prompt.contains("Another approach")
    );
    assert_eq!(
        topics::list_log(&w.db, "topic-w1").unwrap().len(),
        1,
        "never logged"
    );
    let ask = opening_fork(&w.db, &started.tile_id)
        .unwrap()
        .expect("checked once it opens");

    // It doesn't open: everything is taken back, and the request is kept.
    let made = withdraw_fork(&w.db, &ask, "The CLI refused it").unwrap();
    undo(&made, &w.git, &w.home.join("sessions"));
    assert_eq!(w.sessions(), 1, "only the parent's conversation");
    assert!(!Path::new(&started.directory).exists());
    let gone: i64 =
        w.db.query_row("SELECT COUNT(*) FROM workstreams", [], |r| r.get(0))
            .unwrap();
    assert_eq!(gone, 1);
    let kept = get_ask(&w.db, &ask.id).unwrap();
    assert_eq!(
        (kept.status.as_str(), kept.error.as_deref()),
        ("failed", Some("The CLI refused it"))
    );
    assert_eq!(kept.data["options"]["goal"], "Another approach");
}

#[test]
fn a_conversation_that_cannot_be_copied_undoes_the_worktree() {
    let w = world();
    std::fs::write(w.home.join("sessions/s1/events.jsonl"), "broken\n").unwrap();
    let options = StartOptions {
        mode: Some("fork".into()),
        ..from_parent("X")
    };
    assert!(w.start(&options).is_err());
    let calls = w.git.calls.lock().unwrap().clone();
    assert_eq!(
        calls[1..],
        ["remove alejandroe-x", "delete alejandroe/x head-of-/app-wt"]
    );
    assert_eq!(w.sessions(), 1);
    w.db.execute("UPDATE tiles SET config_json = '{}'", [])
        .unwrap();
    assert!(plan(&w.db, &options)
        .unwrap_err()
        .contains("no saved Copilot conversation"));
}

#[test]
fn a_withdrawn_fork_keeps_a_worktree_someone_worked_in() {
    let w = world();
    let options = StartOptions {
        mode: Some("fork".into()),
        ..from_parent("X")
    };
    let made = make(
        &plan(&w.db, &options).unwrap(),
        &w.git,
        &w.home,
        &w.home.join("sessions"),
    )
    .unwrap();
    let file = Path::new(&made.directory).join("work.txt");
    std::fs::write(&file, "mine").unwrap();
    assert_eq!(
        undo(&made, &w.git, &w.home.join("sessions")),
        Some(made.directory.clone())
    );
    assert!(file.exists());
    assert!(
        !w.git
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.starts_with("delete")),
        "its branch stays with it"
    );
}

#[test]
fn a_first_message_is_kept_until_its_agent_has_it() {
    let w = world();
    let started = w
        .start(&StartOptions {
            goal: "Do it".into(),
            ..Default::default()
        })
        .unwrap();
    let tile = started.tile_id.as_str();
    let sessions = w.home.join("sessions");
    let waits = || waiting_to_start(&w.db).unwrap().len();
    let first = take(&w.db, tile).unwrap();
    assert_eq!(first.prompt, "Do it");
    assert_eq!(waits(), 0, "being given to a process");

    // The process ended before reading it, and another took over: the first
    // one's watcher no longer has a say.
    start_prompt_given(&w.db, first.claim, Some(u32::MAX - 1)).unwrap();
    let second = take(&w.db, tile).unwrap();
    assert_eq!(
        start_prompt_arrived(&w.db, first.claim, &sessions).unwrap(),
        None
    );
    release_start_prompt(&w.db, first.claim).unwrap();
    start_prompt_given(&w.db, second.claim, Some(std::process::id())).unwrap();
    assert_eq!(take(&w.db, tile), None, "its process still runs");

    // The app was closed before the session got it. The messages the session
    // had before, and the CLI's own empty one, don't count.
    std::fs::create_dir_all(sessions.join(SESSION)).unwrap();
    let events = sessions.join(SESSION).join("events.jsonl");
    let message =
        |text: &str| format!("{{\"type\":\"user.message\",\"data\":{{\"content\":\"{text}\"}}}}\n");
    std::fs::write(&events, message("Earlier")).unwrap();
    recover(&w.db, &sessions).unwrap();
    assert_eq!(waits(), 0, "it arrived with the first history");
    set_start_prompt(&w.db, tile, "Do it").unwrap();
    let history = std::fs::metadata(&events).unwrap().len();
    take_start_prompt(&w.db, tile, SESSION, history).unwrap();
    std::fs::write(&events, message("Earlier") + &message("")).unwrap();
    recover(&w.db, &sessions).unwrap();
    assert_eq!(waits(), 1);

    // The session has it: it isn't sent again after a restart.
    take_start_prompt(&w.db, tile, SESSION, history).unwrap();
    std::fs::write(&events, message("Earlier") + &message("Do it")).unwrap();
    recover(&w.db, &sessions).unwrap();
    assert_eq!(take(&w.db, tile), None);
    assert_eq!(waits(), 0);
}

#[test]
fn a_request_is_queued_only_when_the_session_has_no_first_message_of_its_own() {
    let w = world();
    let ask = ask_for_brief(&w.db, &from_parent("X")).unwrap();
    let status = || get_ask(&w.db, &ask.id).unwrap().status;
    set_start_prompt(&w.db, "t1", "Its own").unwrap();
    assert!(!queue_ask(&w.db, &ask.id, "t1").unwrap());
    assert_eq!(status(), "waiting");
    assert_eq!(w.prompt("t1"), "Its own");
    w.db.execute("DELETE FROM start_prompts", []).unwrap();
    assert!(queue_ask(&w.db, &ask.id, "t1").unwrap());
    assert_eq!(status(), "asked");
    let given = take(&w.db, "t1").unwrap();
    assert!(given.prompt.contains(&ask.id));

    // Its process ended before reading it, and the request was cancelled.
    release_start_prompt(&w.db, given.claim).unwrap();
    remove_ask(&w.db, &ask.id).unwrap();
    assert_eq!(take(&w.db, "t1"), None);

    let ask = ask_for_brief(&w.db, &from_parent("Y")).unwrap();
    queue_ask(&w.db, &ask.id, "t1").unwrap();
    claim_brief(&w.db, &ask.id).unwrap();
    assert_eq!(take(&w.db, "t1"), None, "started without a brief");
}

#[test]
fn an_entry_erased_before_the_agent_starts_never_reaches_it() {
    let w = world();
    topics::add_log(&w.db, "topic-w1", "The code is 1234", None, None).unwrap();
    topics::add_log(&w.db, "topic-w1", "Use tabs", None, None).unwrap();
    let first = w.start(&from_parent("A")).unwrap();
    let second = w.start(&from_parent("B")).unwrap();
    give_topic_context(&w.db, "w1", "t1").unwrap();
    topics::erase_log(&w.db, "topic-w1", 1).unwrap();
    let kept: String =
        w.db.query_row("SELECT group_concat(prompt) FROM start_prompts", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert!(!kept.contains("1234"));
    let prompt = w.prompt(&first.tile_id);
    assert!(
        prompt.contains("Use tabs") && !prompt.contains("1234"),
        "{prompt}"
    );
    topics::erase_log(&w.db, "topic-w1", 2).unwrap();
    let prompt = w.prompt(&second.tile_id);
    assert!(
        prompt.starts_with("## Goal\nB\n\n## If something is missing"),
        "{prompt}"
    );
    assert_eq!(take(&w.db, "t1"), None, "nothing left to say");
}

#[test]
fn a_restart_fails_a_start_that_was_under_way_and_settles_an_opened_fork() {
    let w = world();
    let sessions = w.home.join("sessions");
    let ask = ask_for_brief(&w.db, &from_parent("X")).unwrap();
    let options = claim_brief(&w.db, &ask.id).unwrap();
    recover(&w.db, &sessions).unwrap();
    assert_eq!(get_ask(&w.db, &ask.id).unwrap().status, "failed");
    w.start(&options).unwrap();
    assert!(
        list_asks(&w.db).unwrap().is_empty(),
        "saving the workstream settles its request"
    );

    let forked = w
        .start(&StartOptions {
            mode: Some("fork".into()),
            ..from_parent("Y")
        })
        .unwrap();
    recover(&w.db, &sessions).unwrap();
    let opening = opening_fork(&w.db, &forked.tile_id).unwrap().unwrap();
    let copy = opening.data["made"]["sessionId"].as_str().unwrap();
    let mut events = std::fs::OpenOptions::new()
        .append(true)
        .open(sessions.join(copy).join("events.jsonl"))
        .unwrap();
    std::io::Write::write_all(&mut events, b"{\"type\":\"session.resume\",\"data\":{}}\n").unwrap();
    recover(&w.db, &sessions).unwrap();
    assert!(list_asks(&w.db).unwrap().is_empty());
}

#[test]
fn two_requests_for_the_same_new_topic_share_it() {
    let w = world();
    let options = StartOptions {
        new_topic: Some("Fresh".into()),
        ..from_parent("X")
    };
    let sessions = w.home.join("sessions");
    let (one, two) = (
        plan(&w.db, &options).unwrap(),
        plan(&w.db, &options).unwrap(),
    );
    let made = make(&one, &w.git, &w.home, &sessions).unwrap();
    let first = record(&w.db, &one, &made, None).unwrap();
    let made = make(&two, &w.git, &w.home, &sessions).unwrap();
    assert_eq!(
        record(&w.db, &two, &made, None).unwrap().topic_id,
        first.topic_id
    );
}

#[test]
fn only_one_of_the_brief_and_start_without_a_brief_starts_it() {
    let w = world();
    let ask = ask_for_brief(&w.db, &from_parent("Rename\nsettings")).unwrap();
    let prompt = ask.data["prompt"].as_str().unwrap();
    assert!(
        prompt.contains("Rename settings")
            && prompt.contains(&format!("ask={}", ask.id))
            && !prompt.contains('\n')
    );
    assert_eq!(
        (ask.status.as_str(), ask.tile_id.as_deref()),
        ("waiting", Some("t1"))
    );
    mark_sending(&w.db, &ask.id).unwrap();
    recover(&w.db, &w.home).unwrap();
    mark_sending(&w.db, &ask.id).expect("a restart while typing sends it again");
    mark_asked(&w.db, &ask.id).unwrap();
    assert!(mark_sending(&w.db, &ask.id).is_err(), "asked once");
    assert_eq!(
        claim_brief(&w.db, &ask.id).unwrap().goal,
        "Rename\nsettings"
    );
    assert!(claim_brief(&w.db, &ask.id).is_err());
    fail_ask(&w.db, &ask.id, "git failed").unwrap();
    assert!(
        claim_brief(&w.db, &ask.id).is_ok(),
        "a failed start can be retried"
    );
    remove_ask(&w.db, &ask.id).unwrap();
    assert!(claim_brief(&w.db, &ask.id)
        .unwrap_err()
        .contains("already handled"));
}

#[test]
fn finishing_keeps_only_what_was_chosen_all_or_nothing() {
    let w = world();
    let ask = ask_to_finish(&w.db, "w1", "t1").unwrap();
    assert_eq!(
        ask_to_finish(&w.db, "w1", "t1").unwrap().id,
        ask.id,
        "one at a time"
    );
    let proposal = Proposal {
        outcome: "Shipped".into(),
        brief: "We use tabs.".into(),
        links: vec![Link {
            title: "Docs".into(),
            url: "https://d.test".into(),
        }],
    };
    assert!(save_proposal(&w.db, &ask.id, "other", &proposal).is_err());
    save_proposal(&w.db, &ask.id, "w1", &proposal).unwrap();
    let ready = get_ask(&w.db, &ask.id).unwrap();
    assert_eq!(
        (ready.status.as_str(), &ready.data["proposal"]["outcome"]),
        ("ready", &json!("Shipped"))
    );

    let bad = Proposal {
        links: vec![Link {
            title: "x".into(),
            url: "ftp://x".into(),
        }],
        ..proposal.clone()
    };
    assert!(finish(&w.db, "w1", &bad).is_err());
    assert!(
        topics::list_log(&w.db, "topic-w1").unwrap().is_empty(),
        "nothing half-saved"
    );
    finish(&w.db, "w1", &proposal).unwrap();
    let topic = topics::get_topic(&w.db, "topic-w1").unwrap();
    assert_eq!(
        (topic.log_count, topic.links.len()),
        (1, 0),
        "one entry, its links in it"
    );
    assert_eq!(
        topics::list_log(&w.db, "topic-w1").unwrap()[0]
            .text
            .as_deref(),
        Some("Shipped\n\nWe use tabs.\n\nLinks:\n- Docs: https://d.test")
    );
    let outcome: String =
        w.db.query_row("SELECT outcome FROM workstreams WHERE id = 'w1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(outcome, "Shipped");
    assert!(
        finish(&w.db, "w1", &proposal).is_err(),
        "it is archived with it, so nothing is saved twice"
    );
    assert_eq!(topics::list_log(&w.db, "topic-w1").unwrap().len(), 1);
    assert!(list_asks(&w.db).unwrap().is_empty());
}

#[test]
fn a_child_knows_its_parents_conversation_even_after_the_parent_is_deleted() {
    let w = world();
    let child = w.start(&from_parent("X")).unwrap().workstream_id;
    assert_eq!(
        parent_session(&w.db, &child).unwrap(),
        ("Parent".into(), "s1".into())
    );
    w.db.execute("DELETE FROM workstreams WHERE id = 'w1'", [])
        .unwrap();
    assert_eq!(parent_session(&w.db, &child).unwrap().1, "s1");
    let one_off = w
        .start(&StartOptions {
            goal: "Y".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(parent_session(&w.db, &one_off.workstream_id).is_err());
}

fn tile_of(db: &Connection, tile: &str) -> (String, Value) {
    let (kind, config): (String, String) = db
        .query_row(
            "SELECT tile_type, config_json FROM tiles WHERE id = ?1",
            [tile],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    (kind, serde_json::from_str(&config).unwrap())
}

fn mode_of(db: &Connection, ws: &str) -> String {
    db.query_row("SELECT mode FROM workstreams WHERE id = ?1", [ws], |r| {
        r.get(0)
    })
    .unwrap()
}

#[test]
fn a_pairing_workstream_opens_pair_pilot_on_its_goal_with_no_terminal() {
    let w = world();
    let started = w
        .start(&StartOptions {
            work_mode: Some("pairing".into()),
            place: Some("folder".into()),
            ..from_parent("Sketch the board")
        })
        .unwrap();
    let (kind, config) = tile_of(&w.db, &started.tile_id);
    assert_eq!(kind, "pair_pilot");
    assert!(config["pair"]["task"]
        .as_str()
        .unwrap()
        .contains("Sketch the board"));
    assert_eq!(mode_of(&w.db, &started.workstream_id), "pairing");
    assert_eq!(
        take(&w.db, &started.tile_id),
        None,
        "Pair Pilot has no terminal to give a first message to"
    );
    let tiles: i64 =
        w.db.query_row(
            "SELECT COUNT(*) FROM tiles WHERE workstream_id = ?1",
            [&started.workstream_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(tiles, 1);
}

#[test]
fn a_pipeline_workstream_takes_the_brief_as_its_main_input_and_waits_or_schedules() {
    let w = world();
    let manual = StartOptions {
        work_mode: Some("pipeline".into()),
        brief: Some("Use the dark palette from the design board.".into()),
        pipeline: Some(PipelineStart {
            template_id: "feature".into(),
            when: "manual".into(),
            ..Default::default()
        }),
        place: Some("folder".into()),
        ..from_parent("Dark mode")
    };
    let started = w.start(&manual).unwrap();
    assert_eq!(tile_of(&w.db, &started.tile_id).0, "pipeline");
    assert_eq!(mode_of(&w.db, &started.workstream_id), "pipeline");
    let saved = crate::pipelines::pipeline(&w.db, &started.workstream_id)
        .unwrap()
        .unwrap();
    assert_eq!(saved.config.template.id, "feature");
    assert_eq!(
        saved.config.inputs["idea"],
        "Dark mode\n\nUse the dark palette from the design board."
    );
    assert!(crate::pipelines::list(&w.db, Some(&started.workstream_id))
        .unwrap()
        .is_empty());
    let scheduled = StartOptions {
        work_mode: Some("pipeline".into()),
        pipeline: Some(PipelineStart {
            when: "schedule".into(),
            frequency: Some(json!({ "kind": "interval", "minutes": 30 })),
            ..Default::default()
        }),
        place: Some("folder".into()),
        ..from_parent("Summarise my PRs")
    };
    let started = w.start(&scheduled).unwrap();
    let saved = crate::pipelines::pipeline(&w.db, &started.workstream_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            saved.config.template.id.as_str(),
            saved.config.inputs["prompt"].as_str()
        ),
        ("one-task", "Summarise my PRs")
    );
    assert_eq!(
        saved.frequency,
        Some(json!({ "kind": "interval", "minutes": 30 }))
    );
    assert!(saved.next_run_at.is_some());
}

#[test]
fn a_monitor_template_puts_its_thread_in_its_topic_reusing_an_active_one() {
    let w = world();
    let watch = |goal: &str, link: &str, when: &str| StartOptions {
        work_mode: Some("pipeline".into()),
        pipeline: Some(PipelineStart {
            template_id: "ado-pipeline-watch".into(),
            inputs: [("pipeline".to_string(), link.to_string())].into(),
            when: when.into(),
            ..Default::default()
        }),
        place: Some("folder".into()),
        ..from_parent(goal)
    };
    let first = w
        .start(&watch(
            "Watch the build",
            "https://dev.azure.com/o/p/_build?definitionId=1",
            "event",
        ))
        .unwrap();
    assert_eq!(first.topic, "ADO pipelines");
    let saved = crate::pipelines::pipeline(&w.db, &first.workstream_id)
        .unwrap()
        .unwrap();
    assert_eq!(saved.config.trigger.unwrap().subject, "o/p/1");
    assert!(crate::pipelines::list(&w.db, Some(&first.workstream_id))
        .unwrap()
        .is_empty());
    let second = w
        .start(&watch(
            "Watch the release",
            "https://dev.azure.com/o/p/_build?definitionId=2",
            "manual",
        ))
        .unwrap();
    assert_eq!(second.topic_id, first.topic_id, "one topic per source");
    let saved = crate::pipelines::pipeline(&w.db, &second.workstream_id)
        .unwrap()
        .unwrap();
    assert_eq!(saved.config.trigger, None, "only On an event subscribes");
    crate::topics::set_topic_archived(&w.db, &first.topic_id, true).ok();
    w.db.execute(
        "UPDATE topics SET status = 'archived' WHERE id = ?1",
        [&first.topic_id],
    )
    .unwrap();
    let third = w
        .start(&watch(
            "Watch nightly",
            "https://dev.azure.com/o/p/_build?definitionId=3",
            "event",
        ))
        .unwrap();
    assert_ne!(
        third.topic_id, first.topic_id,
        "an archived topic isn't reused"
    );
    assert_eq!(third.topic, "ADO pipelines");
    let one_task = StartOptions {
        work_mode: Some("pipeline".into()),
        pipeline: Some(PipelineStart {
            when: "event".into(),
            ..Default::default()
        }),
        place: Some("folder".into()),
        ..from_parent("Summarise")
    };
    assert_eq!(
        w.start(&one_task).unwrap_err(),
        "Choose the event that starts it, and what to watch."
    );
}

#[test]
fn any_template_starts_on_the_event_picked_for_it() {
    let w = world();
    let on = |template: &str, when: &str, source: &str, subject: &str| {
        StartOptions {
        work_mode: Some("pipeline".into()),
        // As the Start dialog sends it.
        pipeline: Some(
            serde_json::from_value(json!({
                "templateId": template, "inputs": {}, "startAt": null, "when": when, "frequency": null,
                "trigger": { "source": source, "subject": subject },
            }))
            .unwrap(),
        ),
        place: Some("folder".into()),
        ..from_parent("Look into it")
    }
    };
    let link = "https://dev.azure.com/O/P/_build?definitionId=3";
    let started = w
        .start(&on("one-task", "event", "ado_run_failed", link))
        .unwrap();
    let saved = crate::pipelines::pipeline(&w.db, &started.workstream_id)
        .unwrap()
        .unwrap();
    assert_eq!(saved.config.trigger.unwrap().subject, "o/p/3");
    assert_eq!(saved.config.inputs["prompt"], "Look into it");
    assert!(crate::pipelines::list(&w.db, Some(&started.workstream_id))
        .unwrap()
        .is_empty());
    for (options, why) in [
        (
            on("one-task", "event", "sync_problem", "server"),
            "Sync server template",
        ),
        (
            on("one-task", "now", "pr_event", "p1"),
            "only when it runs on an event",
        ),
        (
            on("pr-reviews", "event", "ado_run_failed", link),
            "has its own event",
        ),
    ] {
        let error = w.start(&options).unwrap_err();
        assert!(error.contains(why), "{error}");
    }
}

#[test]
fn a_bad_mode_template_step_or_schedule_is_refused_before_anything_is_made() {
    let w = world();
    let with = |work_mode: &str, pipeline: PipelineStart| StartOptions {
        work_mode: Some(work_mode.into()),
        pipeline: Some(pipeline),
        place: Some("folder".into()),
        ..from_parent("x")
    };
    assert!(w
        .start(&with("drawing", PipelineStart::default()))
        .unwrap_err()
        .contains("Unknown mode"));
    assert!(w
        .start(&with(
            "pipeline",
            PipelineStart {
                template_id: "nope".into(),
                ..Default::default()
            }
        ))
        .unwrap_err()
        .contains("nope"));
    assert!(w
        .start(&with(
            "pipeline",
            PipelineStart {
                start_at: Some("nope".into()),
                ..Default::default()
            }
        ))
        .unwrap_err()
        .contains("nope"));
    assert_eq!(
        w.start(&with(
            "pipeline",
            PipelineStart {
                template_id: "feature".into(),
                start_at: Some("plan".into()),
                when: "manual".into(),
                ..Default::default()
            }
        ))
        .unwrap_err(),
        crate::pipelines::START_AT_NEEDS_NOW
    );
    let fast = PipelineStart {
        when: "schedule".into(),
        frequency: Some(json!({ "kind": "interval", "minutes": 1 })),
        ..Default::default()
    };
    assert_eq!(
        w.start(&with("pipeline", fast)).unwrap_err(),
        "A schedule can't run more often than every 5 minutes."
    );
    assert!(w
        .start(&with(
            "pipeline",
            PipelineStart {
                when: "later".into(),
                ..Default::default()
            }
        ))
        .unwrap_err()
        .contains("later"));
    let count: i64 =
        w.db.query_row("SELECT COUNT(*) FROM workstreams", [], |r| r.get(0))
            .unwrap();
    assert_eq!(count, 1, "only the parent");
}

#[test]
fn a_review_starts_in_pairing_in_the_prs_own_worktree() {
    let w = world();
    let prepared = crate::pr_review::Prepared {
        project_id: "p2".into(),
        repo_directory: "/kaksin".into(),
        directory: "/kaksin-review-pr-7".into(),
        name: "Review: Better".into(),
        goal: "Review PR 7: Better".into(),
        config: json!({"target": {"prId": 7}, "background": true}),
    };
    let started = start_review(&w.db, &from_parent("ignored"), &prepared).unwrap();
    assert_eq!(
        (started.name.as_str(), started.directory.as_str()),
        ("Review: Better", "/kaksin-review-pr-7")
    );
    assert_eq!(started.topic, "Parent");
    let (mode, kind, project, tile, config): (String, String, String, String, String) =
        w.db.query_row(
            "SELECT w.mode, w.workstream_type, w.project_id, t.tile_type, t.config_json
             FROM workstreams w JOIN tiles t ON t.workstream_id = w.id WHERE w.id = ?1",
            [&started.workstream_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap();
    assert_eq!(
        (
            mode.as_str(),
            kind.as_str(),
            project.as_str(),
            tile.as_str()
        ),
        ("pairing", "worktree", "p2", "pair_pilot")
    );
    let config: Value = serde_json::from_str(&config).unwrap();
    assert_eq!(config["pair"]["review"], prepared.config);
}

#[test]
fn a_pipeline_step_starts_a_workstream_from_its_own_conversation() {
    let w = world();
    w.db.execute(
        "UPDATE tiles SET tile_type = 'pipeline' WHERE id = 't1'",
        [],
    )
    .unwrap();
    // A step runs without a tile: it is known by its workstream's thread.
    let from_step = |goal: &str, mode: &str| StartOptions {
        parent_tile_id: Some(crate::pipelines::phone_thread("w1")),
        mode: Some(mode.into()),
        brief: (mode == "brief").then(|| "Do it.".into()),
        ..from_parent(goal)
    };
    let child = w.start(&from_step("Fix the first bug", "brief")).unwrap();
    assert_eq!(
        parent_session(&w.db, &child.workstream_id).unwrap(),
        ("Parent".into(), "s1".into())
    );
    let copy = w.start(&from_step("Try another way", "fork")).unwrap();
    assert!(w.db.query_row(
        "SELECT json_extract(config_json, '$.copilot_session_id') NOT IN ('s1') FROM tiles WHERE id = ?1",
        [&copy.tile_id],
        |r| r.get::<_, bool>(0),
    )
    .unwrap());

    // A tile of its own without a conversation still has none to copy.
    w.db.execute(
        "INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES ('t2', 'w1', 'copilot_session', '{}', '2', '2')",
        [],
    )
    .unwrap();
    let empty = StartOptions {
        parent_tile_id: Some("t2".into()),
        ..from_step("Copy nothing", "fork")
    };
    assert!(w
        .start(&empty)
        .unwrap_err()
        .contains("no saved Copilot conversation"));
}

#[test]
fn finishing_without_remembering_leaves_nothing() {
    let w = world();
    finish(&w.db, "w1", &Proposal::default()).unwrap();
    assert!(topics::list_log(&w.db, "topic-w1").unwrap().is_empty());
}

#[test]
fn many_finished_workstreams_stay_small_in_what_an_agent_is_given() {
    let w = world();
    for n in 1..=200 {
        let text = format!("Result {n}\n\nDetail{n} {}", "word ".repeat(240));
        topics::add_log(&w.db, "topic-w1", &text, None, None).unwrap();
    }
    let section = log_section(&w.db, "topic-w1").unwrap().unwrap();
    assert!(section.contains("Detail200 ") && !section.contains("Detail150 "));
    assert!(
        section.contains("- #180: Result 180\n"),
        "older ones in a line"
    );
    assert!(section.contains("even older"), "{section}");
    assert!(words(&section) < LOG_WORDS + 400, "{}", words(&section));
}
