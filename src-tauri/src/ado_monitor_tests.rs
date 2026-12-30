//! Tests of `ado_monitor.rs`, which includes them under `#[cfg(test)]`.

use super::*;
use crate::pipeline_inbox::{self as inbox, Run};
use crate::pipeline_templates::{builtins, Config};
use std::collections::BTreeMap;

/// Before every run the tests feed in: a thread synced at it takes them all.
pub(crate) const OLD: &str = "2026-01-01T00:00:00.000Z";

pub(crate) fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::init_db(&conn).unwrap();
    conn
}

pub(crate) fn link(definition: u64) -> String {
    format!("https://dev.azure.com/skype/SCC/_build?definitionId={definition}")
}

pub(crate) fn subject(definition: u64) -> String {
    format!("skype/scc/{definition}")
}

/// An ADO pipeline watch thread on a pipeline (triage off unless `inputs`
/// say), in Pipeline mode with its Pipeline tile. Returns the workstream.
pub(crate) fn thread(
    db: &Connection,
    definition: u64,
    name: &str,
    inputs: &[(&str, &str)],
) -> String {
    let ws = crate::insert_workstream(
        db,
        crate::NewWorkstream {
            name: name.into(),
            directory: Some(format!("/w/{name}")),
            description: None,
            project_id: None,
            workstream_type: None,
            worktree_branch: None,
            created_by_session: None,
            topic_id: None,
            parent_id: None,
        },
    )
    .unwrap()
    .id;
    db.execute("UPDATE workstreams SET mode='pipeline' WHERE id=?1", [&ws])
        .unwrap();
    crate::insert_tile(db, &ws, "pipeline", Some(name.into()), Some("{}".into())).unwrap();
    let template = builtins().into_iter().find(|t| t.id == TEMPLATE).unwrap();
    let mut given = BTreeMap::from([
        ("pipeline".to_string(), link(definition)),
        ("triage".to_string(), "off".to_string()),
    ]);
    for (k, v) in inputs {
        given.insert(k.to_string(), v.to_string());
    }
    crate::pipelines::set_config(db, &ws, &Config::new(template, given)).unwrap();
    unseen(db, &ws);
    ws
}

/// As if the thread had been there before the poller looked: the next sync
/// says since when it watches (these tests are set in the past).
fn unseen(db: &Connection, ws: &str) {
    db.execute(
        "DELETE FROM ado_pipelines WHERE last_checked IS NULL AND subject IN (SELECT subject FROM ado_watchers WHERE workstream_id=?1)
         AND NOT EXISTS (SELECT 1 FROM ado_watchers w WHERE w.subject=ado_pipelines.subject AND w.workstream_id<>?1)",
        [ws],
    )
    .unwrap();
    db.execute("DELETE FROM ado_watchers WHERE workstream_id=?1", [ws])
        .unwrap();
}

/// Another thread with the same settings as `from`.
pub(crate) fn copy_thread(db: &Connection, from: &str, id: &str) {
    db.execute(
        "INSERT INTO workstreams (id, name, directory, mode, created_at, updated_at)
         SELECT ?2, ?2, directory, mode, 'x', 'x' FROM workstreams WHERE id=?1",
        [from, id],
    )
    .unwrap();
    db.execute(
        "INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES ('tile-'||?1, ?1, 'pipeline', '{}', 'x', 'x')",
        [id],
    )
    .unwrap();
    db.execute(
        "INSERT INTO pipelines (workstream_id, config_json, created_at, updated_at) SELECT ?2, config_json, 1, 1 FROM pipelines WHERE workstream_id=?1",
        [from, id],
    )
    .unwrap();
}

/// Changes one input of a thread's saved settings.
pub(crate) fn set_input(db: &Connection, ws: &str, key: &str, value: &str) {
    set_input_at(db, ws, key, value, crate::pipelines::now_ms());
}

fn set_input_at(db: &Connection, ws: &str, key: &str, value: &str, at: i64) {
    let mut config = crate::pipelines::pipeline(db, ws).unwrap().unwrap().config;
    config.inputs.insert(key.into(), value.into());
    crate::pipelines::set_config_at(db, ws, &config.normalized(), at).unwrap();
}

/// A watched pipeline as the old tests knew one: a thread in `mode`, synced
/// at [`OLD`], its default branch `main` known. Returns the state id.
pub(crate) fn watch(db: &Connection, definition: u64, name: &str, mode: Mode) -> String {
    thread(db, definition, name, &[("mode", mode.as_str())]);
    sync_at(db, OLD).unwrap();
    let id = state_id(db, &subject(definition)).unwrap().unwrap();
    db.execute(
        "UPDATE ado_pipelines SET name=?2, default_branch='main', default_branch_checked=1, default_branch_version=2, repo_backfilled=1 WHERE id=?1",
        params![id, name],
    )
    .unwrap();
    id
}

/// The (first) thread watching a pipeline, by state id.
pub(crate) fn thread_of(db: &Connection, state: &str) -> String {
    db.query_row(
        "SELECT w.workstream_id FROM ado_watchers w JOIN ado_pipelines p ON p.subject = w.subject
         WHERE p.id = ?1 ORDER BY w.rowid LIMIT 1",
        [state],
        |r| r.get(0),
    )
    .unwrap()
}

pub(crate) fn target(db: &Connection, id: &str) -> PipelineTarget {
    inbox::targets(db)
        .unwrap()
        .into_iter()
        .find(|t| t.id == id)
        .unwrap()
}

pub(crate) fn apply(db: &Connection, id: &str, runs: &[Run]) -> Vec<String> {
    inbox::apply_runs_on(
        db,
        Path::new("/nonexistent"),
        &target(db, id),
        runs,
        None,
        "2026-03-02",
        &mut vec![],
    )
    .unwrap()
}

pub(crate) fn run(id: u64, result: &str, finished: &str) -> Run {
    Run {
        id,
        number: format!("2026.{id}"),
        result: result.into(),
        branch: "main".into(),
        trigger: "Scheduled".into(),
        finished_at: finished.into(),
        repository: None,
        commit: format!("sha{id}"),
    }
}

pub(crate) fn runs_of(db: &Connection, ws: &str) -> Vec<crate::pipelines::PipelineRun> {
    crate::pipelines::list(db, Some(ws)).unwrap()
}

fn titles(run: &crate::pipelines::PipelineRun) -> Vec<String> {
    run.config.batch.iter().map(|e| e.title.clone()).collect()
}

fn inbox_runs(db: &Connection) -> Vec<u64> {
    inbox::items(db)
        .unwrap()
        .into_iter()
        .map(|i| i.run_id)
        .collect()
}

/// The thread's newest run, marked done so the next events start another.
fn finished_run(db: &Connection, ws: &str) -> crate::pipelines::PipelineRun {
    let run = runs_of(db, ws).remove(0);
    db.execute(
        "UPDATE pipeline_runs SET status='done' WHERE id=?1",
        [&run.id],
    )
    .unwrap();
    run
}

fn spawn_of(run: &PipelineRun) -> crate::pipeline_engine::Spawn {
    let mut engine = run.engine.clone();
    crate::pipeline_engine::advance(&mut engine, &run.config);
    crate::pipeline_engine::begin_step(&mut engine, &run.config).unwrap()
}

/// A step with time to spare that nobody stops.
fn unbounded() -> Placing<'static> {
    Placing {
        deadline: std::time::Instant::now() + GIT_LIMIT,
        stopped: &|| false,
    }
}

// ── Threads and state ──

#[test]
fn sync_keeps_state_per_pipeline_and_forgets_a_thread_that_stopped_watching() {
    let db = db();
    let a = thread(&db, 1, "A", &[]);
    let b = thread(&db, 1, "B", &[("mode", "failure_report")]);
    let c = thread(&db, 2, "C", &[]);
    let watching = sync_at(&db, OLD).unwrap();
    assert_eq!(
        watching
            .iter()
            .map(|w| w.workstream_id.clone())
            .collect::<Vec<_>>(),
        [a.clone(), b.clone(), c.clone()]
    );
    assert_eq!(watching[1].mode, Mode::FailureReport);
    assert_eq!(watching[1].schedule.as_str(), "days:1@09:00");
    let rows: Vec<(String, String, Option<String>)> = db
        .prepare(
            "SELECT p.subject, p.notify_after, MIN(w.report_since) FROM ado_pipelines p
             JOIN ado_watchers w ON w.subject = p.subject GROUP BY p.subject ORDER BY 1",
        )
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        rows,
        [
            (subject(1), OLD.to_string(), Some(OLD.to_string())),
            (subject(2), OLD.to_string(), None)
        ],
        "one state per pipeline; a report window only with a report thread"
    );
    // Paused: forgotten, so resuming starts afresh; its pipeline's report closes.
    crate::pipeline_schedule::set_paused(&db, &b, true, 0).unwrap();
    sync_at(&db, "2026-02-01T00:00:00.000Z").unwrap();
    let watchers: i64 = db
        .query_row("SELECT COUNT(*) FROM ado_watchers", [], |r| r.get(0))
        .unwrap();
    assert_eq!(watchers, 2);
    let since: Option<String> = db
        .query_row(
            "SELECT MIN(report_since) FROM ado_watchers WHERE subject=?1",
            [subject(1)],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(since, None);
    // A changed branch scope takes only runs from now on.
    set_input_at(&db, &a, "branches", "all", ms("2026-02-02T00:00:00Z"));
    sync_at(&db, "2026-02-03T00:00:00.000Z").unwrap();
    let since = |ws: &str| -> String {
        db.query_row(
            "SELECT since FROM ado_watchers WHERE workstream_id=?1",
            [ws],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(since(&a), "2026-02-02T00:00:00.000Z");
    assert_eq!(since(&c), OLD);
}

/// AT-1, AT-9 (X): a poll's failed runs reach only the thread watching that
/// pipeline in Failures mode, as one batch.
#[test]
fn a_polls_failures_are_one_batch_for_the_thread_watching_that_pipeline_only() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let y = watch(&db, 2, "Y", Mode::Failures);
    let started = apply(
        &db,
        &x,
        &[
            run(7, "failed", "2026-03-02T10:00:00Z"),
            run(8, "succeeded", "2026-03-02T10:30:00Z"),
            run(9, "failed", "2026-03-02T11:00:00Z"),
        ],
    );
    let xs = runs_of(&db, &thread_of(&db, &x));
    assert_eq!(started, [xs[0].id.clone()]);
    assert_eq!(xs.len(), 1);
    assert_eq!(xs[0].trigger, "event");
    assert_eq!(
        titles(&xs[0]),
        ["Run 2026.7 failed on main", "Run 2026.9 failed on main"]
    );
    let first = &xs[0].config.batch[0];
    assert_eq!(
        first.payload["detail"],
        "Branch: main\nTrigger: Scheduled\nFinished: 2026-03-02T10:00:00Z\nCommit: sha7"
    );
    assert_eq!(
        first.payload["url"],
        "https://dev.azure.com/skype/SCC/_build/results?buildId=7"
    );
    assert!(runs_of(&db, &thread_of(&db, &y)).is_empty());
    // Triage off: the Inbox keeps them in its Pipelines section, as before.
    assert_eq!(inbox_runs(&db), [9, 7]);
    // Seen again: nothing doubles.
    apply(&db, &x, &[run(7, "failed", "2026-03-02T10:00:00Z")]);
    let events: i64 = db
        .query_row("SELECT COUNT(*) FROM monitor_events", [], |r| r.get(0))
        .unwrap();
    assert_eq!(events, 2);
    assert_eq!(inbox_runs(&db).len(), 2);
}

#[test]
fn with_triage_on_a_failed_run_leaves_no_inbox_entry_by_itself() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    set_input(&db, &thread_of(&db, &x), "triage", "on");
    apply(&db, &x, &[run(7, "failed", "2026-03-02T10:00:00Z")]);
    assert_eq!(runs_of(&db, &thread_of(&db, &x)).len(), 1);
    assert!(inbox_runs(&db).is_empty());
}

#[test]
fn runs_off_its_branches_before_it_watched_or_expired_never_reach_a_thread() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    let mut feature = run(2, "failed", "2026-03-02T10:00:00Z");
    feature.branch = "feature/x".into();
    db.execute(
        "INSERT INTO inbox_tombstones (key, expired_at) VALUES (?1, 'x')",
        [crate::inbox_retention::pipeline_key(&x, 3, "failed")],
    )
    .unwrap();
    apply(
        &db,
        &x,
        &[
            run(1, "failed", "2025-12-31T23:00:00Z"),
            feature.clone(),
            run(3, "failed", "2026-03-02T11:00:00Z"),
        ],
    );
    assert!(runs_of(&db, &ws).is_empty());
    // All branches, from now on: an older feature-branch run doesn't replay.
    set_input(&db, &ws, "branches", "all");
    apply(&db, &x, &[feature]);
    assert!(runs_of(&db, &ws).is_empty());
    let mut fresh = run(4, "failed", "2999-01-01T00:00:00Z");
    fresh.branch = "feature/y".into();
    apply(&db, &x, &[fresh]);
    assert_eq!(runs_of(&db, &ws).len(), 1);
}

#[test]
fn nothing_reaches_a_thread_while_the_inbox_is_muted() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    crate::inbox_mute::mute(&db, None).unwrap();
    apply(&db, &x, &[run(7, "failed", "2026-03-02T10:00:00Z")]);
    assert!(runs_of(&db, &thread_of(&db, &x)).is_empty());
    assert!(inbox_runs(&db).is_empty());
}

// ── Reports ──

fn report(db: &Connection, state: &str, first: u64) -> PipelineDigest {
    let id = uuid::Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO pipeline_digests (id, watch_id, window_start, window_end, total, failed, newest_result, created_at)
         VALUES (?1, ?2, '2026-03-02T08:00:00.000Z', '2026-03-02T12:00:00.000Z', 3, 2, 'failed', '2026-03-02T12:00:00.000Z')",
        params![id, state],
    )
    .unwrap();
    for (run, step) in [(first, Some("Run tests")), (first + 1, None)] {
        db.execute(
            "INSERT INTO pipeline_digest_runs (watch_id, run_id, run_number, result, branch, trigger_label, finished_at, step, step_state, seen_at)
             VALUES (?1, ?2, ?3, 'failed', 'main', 'CI', ?4, ?5, ?6, 'x')",
            params![
                state,
                run,
                format!("2026.{run}"),
                format!("2026-03-02T1{}:00:00Z", run - first + 1),
                step,
                if step.is_some() { "fetched" } else { "not_fetched" },
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO pipeline_digest_members (digest_id, watch_id, run_id, run_number, result, branch, trigger_label, finished_at, step, step_state)
             SELECT ?1, watch_id, run_id, run_number, result, branch, trigger_label, finished_at, step, step_state
             FROM pipeline_digest_runs WHERE watch_id=?2 AND run_id=?3",
            params![id, state, run],
        )
        .unwrap();
    }
    crate::pipeline_digest::digest_by_id(db, &id)
        .unwrap()
        .unwrap()
}

#[test]
fn a_report_event_names_its_period_and_each_failed_runs_failing_step() {
    let db = db();
    let y = watch(&db, 3, "Nightly", Mode::FailureReport);
    let made = report(&db, &y, 1);
    let event = report_event(&subject(3), &made);
    assert_eq!(event.title, "Failure report — Nightly · last 4 h");
    assert_eq!(event.dedup_key, format!("report:{}", made.id));
    let detail = event.payload["detail"].as_str().unwrap();
    assert!(
        detail.starts_with("2 of 3 runs failed in the last 4 h; still failing."),
        "{detail}"
    );
    assert!(detail.contains("- Run 2026.1 on main (CI), 2026-03-02T11:00:00Z: failing step: Run tests. https://dev.azure.com/skype/SCC/_build/results?buildId=1"), "{detail}");
    assert!(
        detail.contains("Run 2026.2 on main (CI), 2026-03-02T12:00:00Z: failing step not fetched (over today's limit)."),
        "{detail}"
    );
}

#[test]
fn a_report_is_queued_for_its_thread_only_and_shows_in_the_inbox_only_with_triage_off() {
    let db = db();
    let y = watch(&db, 3, "Nightly", Mode::FailureReport);
    let plain = thread_of(&db, &y);
    let triaging = thread(
        &db,
        3,
        "Nightly triage",
        &[("mode", "failure_report"), ("triage", "on")],
    );
    let watching = sync_at(&db, OLD).unwrap();
    for (w, visible) in watching.iter().zip([true, false]) {
        let (delivery, shown) =
            queue_report(&db, w, &report(&db, &y, 1 + 2 * visible as u64)).unwrap();
        assert_eq!(delivery.queued, vec![w.workstream_id.clone()]);
        assert!(delivery.started.is_empty(), "it starts once committed");
        assert_eq!(shown, visible);
    }
    // The app closed before starting them: the next start does.
    let started =
        pipeline_events::drain_all(&db, Path::new("/nonexistent"), 1, &mut vec![]).unwrap();
    assert_eq!(started.len(), 2);
    for ws in [&plain, &triaging] {
        assert_eq!(runs_of(&db, ws)[0].config.batch.len(), 1);
    }
}

// ── Triage entries ──

#[test]
fn an_issue_posts_one_triage_entry_with_its_report_session_and_thread() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    set_input(&db, &ws, "triage", "on");
    apply(
        &db,
        &x,
        &[
            run(7, "failed", "2026-03-02T10:00:00Z"),
            run(9, "failed", "2026-03-02T11:00:00Z"),
        ],
    );
    let run = finished_run(&db, &ws);
    let step = run.config.step("triage").unwrap().clone();
    assert!(post_triage(
        &db,
        &run,
        &step,
        "**ISSUE:** the build script broke\nSee step 3."
    )
    .unwrap());
    let entries = crate::pipeline_triage::entries(&db).unwrap();
    assert_eq!(entries.len(), 1);
    let entry = &entries[0];
    assert_eq!(
        (entry.brief.status.as_str(), entry.brief.verdict.as_deref()),
        ("issue", Some("ISSUE"))
    );
    assert_eq!(
        entry.brief.summary.as_deref(),
        Some("the build script broke\nSee step 3.")
    );
    assert_eq!(entry.thread_id.as_deref(), Some(ws.as_str()));
    assert_eq!(entry.session_id, run.session_id);
    assert_eq!(entry.pipeline_name, "X");
    assert_eq!(
        entry
            .report
            .runs
            .iter()
            .map(|r| r.run_id)
            .collect::<Vec<_>>(),
        [9, 7]
    );
    assert_eq!((entry.report.failed, entry.report.total), (2, 2));
    assert!(!entry.is_read);

    // Anything else that notifies is inconclusive, with why.
    assert!(post_triage(&db, &run, &step, "I could not read the logs.").unwrap());
    let entries = crate::pipeline_triage::entries(&db).unwrap();
    let inconclusive = entries
        .iter()
        .find(|e| e.brief.status == "inconclusive")
        .unwrap();
    assert_eq!(
        inconclusive.brief.reason.as_deref(),
        Some("The triage's reply didn't start with ISSUE: or NO_ISSUE:")
    );
    // Muted: nothing.
    crate::inbox_mute::mute(&db, None).unwrap();
    assert!(!post_triage(&db, &run, &step, "ISSUE: again").unwrap());
}

/// AT-3, AT-10 (Rust): the triage step's NO_ISSUE ends quietly; its ISSUE is
/// the triage entry, not a message.
#[test]
fn the_engine_posts_a_triage_steps_issue_as_a_triage_entry() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    set_input(&db, &ws, "triage", "on");
    for (n, answer, entries) in [
        (7, "NO_ISSUE: a flaky agent", 0),
        (8, "ISSUE: the build broke", 1),
    ] {
        apply(
            &db,
            &x,
            &[run(n, "failed", &format!("2026-03-02T1{n}:00:00Z"))],
        );
        let mut run = crate::pipelines::current(&db, &ws).unwrap().unwrap();
        let mut effects = crate::pipeline_engine::advance(&mut run.engine, &run.config);
        crate::pipeline_engine::begin_step(&mut run.engine, &run.config).unwrap();
        effects.extend(crate::pipeline_engine::complete_step(
            &mut run.engine,
            &run.config,
            crate::pipeline_engine::Outcome::Ok {
                answer: Some(answer.into()),
            },
        ));
        effects.extend(crate::pipeline_engine::advance(
            &mut run.engine,
            &run.config,
        ));
        crate::pipelines::commit(&db, &mut run, &effects, &mut vec![]).unwrap();
        db.execute(
            "UPDATE pipeline_runs SET status='done' WHERE id=?1",
            [&run.id],
        )
        .unwrap();
        assert_eq!(
            crate::pipeline_triage::entries(&db).unwrap().len(),
            entries,
            "{answer}"
        );
        let messages: i64 = db
            .query_row("SELECT COUNT(*) FROM agent_messages", [], |r| r.get(0))
            .unwrap();
        assert_eq!(messages, 0, "{answer}");
    }
}

// ── The thread's worktree (real git, in target/tmp) ──

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args([
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@t",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// A repo cloned from a bare origin (so origin/HEAD names main), and the
/// checkout that pushes to that origin.
struct Repos {
    base: std::path::PathBuf,
    repo: std::path::PathBuf,
    upstream: std::path::PathBuf,
}

impl Repos {
    fn new() -> Repos {
        let base = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target/tmp")
            .join(format!("ws-ado-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        sh(&base, &["init", "--bare", "-b", "main", "origin.git"]);
        sh(&base, &["clone", "origin.git", "upstream"]);
        let upstream = base.join("upstream");
        std::fs::write(upstream.join("a.txt"), "one").unwrap();
        sh(&upstream, &["add", "."]);
        sh(&upstream, &["commit", "-m", "one"]);
        sh(&upstream, &["push", "origin", "HEAD:main"]);
        sh(&base, &["clone", "origin.git", "repo"]);
        Repos {
            repo: base.join("repo"),
            upstream,
            base,
        }
    }

    fn push(&self, text: &str) -> String {
        std::fs::write(self.upstream.join("a.txt"), text).unwrap();
        sh(&self.upstream, &["commit", "-am", text]);
        sh(&self.upstream, &["push", "origin", "HEAD:main"]);
        sh(&self.upstream, &["rev-parse", "HEAD"])
    }
}

impl Drop for Repos {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

#[test]
fn a_worktree_is_brought_to_the_tip_only_when_clean_and_behind() {
    let repos = Repos::new();
    let repo = repos.repo.to_string_lossy().to_string();
    let Made { path, branch, .. } =
        create_worktree(&repo, "Nightly Build!", "main", &unbounded()).unwrap();
    assert_eq!(branch, "monitor/nightly-build");
    assert!(Path::new(&path).is_dir());
    assert!(
        path.starts_with(&*repos.base.to_string_lossy()),
        "where worktrees go: {path}"
    );
    let tip = sh(&repos.repo, &["rev-parse", "origin/main"]);
    assert_eq!(sh(Path::new(&path), &["rev-parse", "HEAD"]), tip);
    assert_eq!(
        update_worktree(&path, "main", &unbounded()),
        Update::AtTip(short(&tip))
    );
    // Behind: fast-forwarded to the new tip.
    let newer = repos.push("two");
    assert_eq!(
        update_worktree(&path, "main", &unbounded()),
        Update::Moved(short(&newer))
    );
    assert_eq!(sh(Path::new(&path), &["rev-parse", "HEAD"]), newer);
    // Local changes: left as it is, even when behind.
    repos.push("three");
    std::fs::write(Path::new(&path).join("a.txt"), "mine").unwrap();
    assert_eq!(update_worktree(&path, "main", &unbounded()), Update::Dirty);
    assert_eq!(sh(Path::new(&path), &["rev-parse", "HEAD"]), newer);
    // A commit of its own: left as it is.
    sh(Path::new(&path), &["commit", "-am", "mine"]);
    assert_eq!(
        update_worktree(&path, "main", &unbounded()),
        Update::Diverged
    );
    // A second worktree of the same name gets the next branch.
    let second = create_worktree(&repo, "Nightly Build!", "main", &unbounded())
        .unwrap()
        .branch;
    assert_eq!(second, "monitor/nightly-build-2");
}

/// AT-10 (Rust): two triages run in the thread's one session and its one
/// worktree, made at the first and brought to the tip before each; with
/// local changes the run says so and works on it as it is.
#[test]
fn every_triage_of_a_thread_runs_in_its_own_worktree_on_its_one_session() {
    let repos = Repos::new();
    let conn = db();
    conn.execute(
        "INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p', 'App', ?1, 'x', 'x')",
        [repos.repo.to_string_lossy()],
    )
    .unwrap();
    let x = watch(&conn, 1, "Nightly", Mode::Failures);
    let ws = thread_of(&conn, &x);
    set_input(&conn, &ws, "triage", "on");
    conn.execute(
        "UPDATE workstreams SET project_id='p', directory=?2, workstream_type='base_repo' WHERE id=?1",
        params![ws, repos.repo.to_string_lossy()],
    )
    .unwrap();
    apply(&conn, &x, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    let first = finished_run(&conn, &ws);
    let db = Mutex::new(conn);
    let made = prepare_turn(&db, &first, &spawn_of(&first), &unbounded()).unwrap();
    let path = made.cwd.clone().unwrap();
    assert_ne!(
        path,
        repos.repo.to_string_lossy(),
        "not the repository's own folder"
    );
    assert_eq!(made.note, None);
    assert!(made
        .log
        .unwrap()
        .starts_with("Made this thread's worktree of App at "));
    {
        let conn = db.lock().unwrap();
        let (directory, kind, branch): (String, String, String) = conn
            .query_row(
                "SELECT directory, workstream_type, worktree_branch FROM workstreams WHERE id=?1",
                [&ws],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            (directory.as_str(), kind.as_str(), branch.as_str()),
            (path.as_str(), "worktree", "monitor/nightly")
        );
    }
    // The next failure: the same session and worktree, brought to the new tip.
    let tip = repos.push("two");
    let second = {
        let conn = db.lock().unwrap();
        apply(&conn, &x, &[run(2, "failed", "2026-03-02T11:00:00Z")]);
        runs_of(&conn, &ws).remove(0)
    };
    assert_ne!(second.id, first.id);
    assert_eq!(
        second.session_id, first.session_id,
        "the thread's one session"
    );
    let moved = prepare_turn(&db, &second, &spawn_of(&second), &unbounded()).unwrap();
    assert_eq!(moved.cwd.as_deref(), Some(path.as_str()));
    assert_eq!(moved.note, None);
    assert_eq!(
        moved.log.as_deref(),
        Some(
            format!(
                "Brought the worktree to origin/main's tip ({}).",
                short(&tip)
            )
            .as_str()
        )
    );
    assert_eq!(sh(Path::new(&path), &["rev-parse", "HEAD"]), tip);
    // Local changes: kept, and the prompt and log say so.
    std::fs::write(Path::new(&path).join("a.txt"), "mine").unwrap();
    repos.push("three");
    let dirty = prepare_turn(&db, &second, &spawn_of(&second), &unbounded()).unwrap();
    assert_eq!(dirty.cwd.as_deref(), Some(path.as_str()));
    let note = dirty.note.unwrap();
    assert!(
        note.contains("has local changes, so it wasn't brought to origin/main's tip"),
        "{note}"
    );
    assert_eq!(dirty.log.as_deref(), Some(note.as_str()));
    assert_eq!(sh(Path::new(&path), &["rev-parse", "HEAD"]), tip);
}

#[test]
fn a_thread_without_a_repository_is_told_so_and_other_turns_are_left_alone() {
    let conn = db();
    let x = watch(&conn, 1, "Nightly", Mode::Failures);
    let ws = thread_of(&conn, &x);
    set_input(&conn, &ws, "triage", "on");
    apply(&conn, &x, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    let run = finished_run(&conn, &ws);
    let spawn = spawn_of(&run);
    let db = Mutex::new(conn);
    let prep = prepare_turn(&db, &run, &spawn, &unbounded()).unwrap();
    assert_eq!(prep.cwd, None);
    assert!(prep.note.unwrap().contains("no repository"));
    let mut other = run.clone();
    other.config.template.trigger = None;
    assert_eq!(prepare_turn(&db, &other, &spawn, &unbounded()), None);
}

// ── After the app was closed (US-12, AT-13) ──

/// What a check at `at` knew: every run back to the epoch.
fn covered(db: &Connection, state: &str, at: &str) {
    db.execute(
        "UPDATE ado_pipelines SET covered_back_to='1970-01-01T00:00:00.000Z', covered_at=?2 WHERE id=?1",
        params![state, at],
    )
    .unwrap();
}

fn clock(at: &str) -> crate::pipeline_digest::Clock<'static> {
    crate::pipeline_digest::Clock {
        now: parse_time(at).unwrap(),
        zone: &crate::pipeline_digest::SystemZone,
    }
}

fn due(db: &Connection, at: &str) -> usize {
    crate::pipeline_digest::run_due(db, Path::new("/nonexistent"), &clock(at), &mut vec![])
        .unwrap()
        .len()
}

fn ms(at: &str) -> i64 {
    parse_time(at).unwrap().timestamp_millis()
}

/// AT-13: the first poll after the start finds two failures: one run lists
/// both, and neither the scheduler's first pass nor the next polls add one.
#[test]
fn failures_found_on_the_first_poll_after_the_app_was_closed_run_once_as_one_batch() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    let restart = ms("2026-03-05T09:00:00Z");
    let tick = |now: i64, active: Option<i64>| {
        crate::pipeline_schedule::tick(
            &db,
            Path::new("/nonexistent"),
            now,
            active,
            &|_| false,
            &mut vec![],
        )
        .unwrap()
    };
    assert!(tick(restart, None).is_empty(), "nothing was waiting");
    let missed = [
        run(7, "failed", "2026-03-03T10:00:00Z"),
        run(8, "succeeded", "2026-03-03T12:00:00Z"),
        run(9, "failed", "2026-03-04T11:00:00Z"),
    ];
    let started = apply(&db, &x, &missed);
    assert_eq!(started.len(), 1);
    assert!(apply(&db, &x, &missed).is_empty());
    assert!(tick(restart + 20_000, Some(restart)).is_empty());
    let runs = runs_of(&db, &ws);
    assert_eq!(runs.len(), 1);
    assert_eq!(
        titles(&runs[0]),
        ["Run 2026.7 failed on main", "Run 2026.9 failed on main"]
    );
}

/// AT-13: one report for the windows missed while the app was closed, then
/// none until the next slot; an ordinary schedule due meanwhile doesn't run.
#[test]
fn a_missed_report_is_caught_up_once_and_an_ordinary_schedule_not_at_all() {
    let db = db();
    let y = watch(&db, 2, "Y", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    set_input(&db, &ws, "schedule", "4h");
    db.execute(
        "UPDATE ado_watchers SET report_since='2026-03-02T08:00:00.000Z' WHERE workstream_id=?1",
        [&ws],
    )
    .unwrap();
    let digest = thread(&db, 3, "Digest", &[]);
    let one_task = builtins().into_iter().find(|t| t.id == "one-task").unwrap();
    let config = Config::new(one_task, [("prompt".to_string(), "Go".to_string())].into());
    crate::pipeline_schedule::configure(
        &db,
        &digest,
        &config,
        Some(&json!({ "kind": "interval", "minutes": 60 })),
        ms("2026-03-02T08:00:00Z"),
    )
    .unwrap();

    // Closed from 09:00 to 17:00: the 12:00 and 16:00 slots were missed.
    let restart = "2026-03-02T17:00:00.000Z";
    assert_eq!(due(&db, restart), 0, "not before a check saw the window");
    apply(
        &db,
        &y,
        &[
            run(1, "failed", "2026-03-02T10:00:00Z"),
            run(2, "failed", "2026-03-02T15:00:00Z"),
        ],
    );
    covered(&db, &y, restart);
    assert_eq!(due(&db, restart), 1);
    covered(&db, &y, "2026-03-02T20:59:00.000Z");
    for at in ["2026-03-02T17:00:02Z", "2026-03-02T20:59:00Z"] {
        assert_eq!(due(&db, at), 0);
    }
    let reports = runs_of(&db, &ws);
    assert_eq!(reports.len(), 1);
    assert_eq!(titles(&reports[0]), ["Failure report — Y · last 9 h"]);
    let detail = reports[0].config.batch[0].payload["detail"]
        .as_str()
        .unwrap();
    assert!(detail.starts_with("2 of 2 runs failed"), "{detail}");

    let ticked = crate::pipeline_schedule::tick(
        &db,
        Path::new("/nonexistent"),
        ms(restart),
        None,
        &|_| false,
        &mut vec![],
    )
    .unwrap();
    assert!(ticked.is_empty());
    assert!(runs_of(&db, &digest).is_empty());
    let next = crate::pipelines::pipeline(&db, &digest)
        .unwrap()
        .unwrap()
        .next_run_at;
    assert_eq!(next, Some(ms("2026-03-02T18:00:00Z")), "planned afresh");
}

/// AT-13: windows older than max(7 days, the period) are not caught up.
#[test]
fn a_missed_report_with_only_older_failures_than_the_limit_never_runs() {
    let db = db();
    let y = watch(&db, 2, "Y", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    for (schedule, since, failure, restart) in [
        (
            "4h",
            "2026-03-01T08:00:00.000Z",
            "2026-03-01T10:00:00Z",
            "2026-03-09T10:00:00.000Z",
        ),
        // Every 10 days: the limit is the period, not 7 days.
        (
            "10d@09:00",
            "2026-04-01T12:00:00.000Z",
            "2026-04-02T10:00:00Z",
            "2026-05-01T12:00:00.000Z",
        ),
    ] {
        set_input(&db, &ws, "schedule", schedule);
        db.execute(
            "UPDATE ado_watchers SET report_since=?2 WHERE workstream_id=?1",
            params![ws, since],
        )
        .unwrap();
        let id = ms(failure) as u64;
        apply(&db, &y, &[run(id, "failed", failure)]);
        covered(&db, &y, restart);
        assert_eq!(due(&db, restart), 0, "{schedule}");
    }
    assert!(runs_of(&db, &ws).is_empty());
}

/// A pause isn't the app being closed: what finished during it isn't reported.
#[test]
fn a_report_thread_resumed_after_a_pause_starts_a_new_window() {
    let db = db();
    let y = watch(&db, 2, "Y", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    set_input(&db, &ws, "schedule", "4h");
    crate::pipeline_schedule::set_paused(&db, &ws, true, ms("2026-03-02T09:00:00Z")).unwrap();
    crate::pipeline_schedule::set_paused(&db, &ws, false, ms("2026-03-04T09:00:00Z")).unwrap();
    sync_at(&db, "2026-03-04T09:02:00.000Z").unwrap();
    let since: String = db
        .query_row(
            "SELECT report_since FROM ado_watchers WHERE workstream_id=?1",
            [&ws],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(since, "2026-03-04T09:00:00.000Z");
}

// ── One thread's report is its own (review round 1) ──

fn details(db: &Connection, ws: &str) -> Vec<String> {
    let mut all: Vec<String> = runs_of(db, ws)
        .iter()
        .map(|r| {
            r.config.batch[0].payload["detail"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    all.reverse();
    all
}

fn on(branch: &str, run: Run) -> Run {
    Run {
        branch: branch.into(),
        ..run
    }
}

/// Two report threads on one pipeline, polled once for both: each on its own
/// schedule, for its own branches, with every run it hasn't reported yet.
#[test]
fn report_threads_on_one_pipeline_keep_their_own_schedule_branches_and_runs() {
    let db = db();
    let a = thread(
        &db,
        1,
        "A",
        &[("mode", "failure_report"), ("schedule", "4h")],
    );
    let b = thread(
        &db,
        1,
        "B",
        &[
            ("mode", "failure_report"),
            ("schedule", "8h"),
            ("branches", "all"),
            ("triage", "on"),
        ],
    );
    sync_at(&db, "2026-03-02T08:00:00.000Z").unwrap();
    let state = state_id(&db, &subject(1)).unwrap().unwrap();
    db.execute(
        "UPDATE ado_pipelines SET default_branch='main', notify_after=?1",
        [OLD],
    )
    .unwrap();
    assert_eq!(
        inbox::targets(&db).unwrap().len(),
        1,
        "one request per poll"
    );
    apply(
        &db,
        &state,
        &[
            run(1, "failed", "2026-03-02T09:00:00Z"),
            on("feature/x", run(2, "failed", "2026-03-02T09:30:00Z")),
        ],
    );
    covered(&db, &state, "2026-03-02T12:00:00.000Z");
    assert_eq!(due(&db, "2026-03-02T12:00:00Z"), 1);
    assert_eq!(details(&db, &a).len(), 1);
    assert!(details(&db, &a)[0].starts_with("1 of 1 runs failed"));
    assert!(details(&db, &b).is_empty(), "every 8 hours, not every 4");
    finish_all(&db, &a);

    apply(&db, &state, &[run(3, "failed", "2026-03-02T15:00:00Z")]);
    covered(&db, &state, "2026-03-02T16:00:00.000Z");
    assert_eq!(due(&db, "2026-03-02T16:00:00Z"), 2);
    assert!(details(&db, &a)[1].starts_with("1 of 1 runs failed"));
    let all = &details(&db, &b)[0];
    assert!(
        all.starts_with("3 of 3 runs failed in the last 8 h"),
        "{all}"
    );
    // Each report lists its own runs; the triaging thread's stays hidden.
    let shown = crate::pipeline_digest::digests(&db).unwrap();
    assert_eq!(shown.len(), 2);
    assert!(shown.iter().all(|d| d.runs.len() == 1));
}

fn finish_all(db: &Connection, ws: &str) {
    for r in runs_of(db, ws) {
        if r.status != "stopped" {
            crate::pipelines::act(db, &r.id, crate::pipelines::Action::Stop, None, &mut vec![])
                .unwrap();
        }
    }
}

/// What finished while a report thread was paused, or before its branches
/// changed, isn't in its next report, though ADO still lists it.
#[test]
fn a_report_leaves_out_what_finished_while_its_thread_was_paused_or_watched_otherwise() {
    let db = db();
    let y = watch(&db, 2, "Y", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    set_input(&db, &ws, "schedule", "4h");
    crate::pipeline_schedule::set_paused(&db, &ws, true, ms("2026-03-02T09:00:00Z")).unwrap();
    crate::pipeline_schedule::set_paused(&db, &ws, false, ms("2026-03-04T09:00:00Z")).unwrap();
    sync_at(&db, "2026-03-04T09:02:00.000Z").unwrap();
    let listed = [
        run(1, "failed", "2026-03-03T10:00:00Z"),
        run(2, "failed", "2026-03-04T10:00:00Z"),
    ];
    apply(&db, &y, &listed);
    covered(&db, &y, "2026-03-04T13:00:00.000Z");
    assert_eq!(due(&db, "2026-03-04T13:00:00Z"), 1);
    assert!(details(&db, &ws)[0].starts_with("1 of 1 runs failed"));
    finish_all(&db, &ws);

    apply(&db, &y, &[run(3, "failed", "2026-03-04T14:00:00Z")]);
    set_input_at(&db, &ws, "branches", "all", ms("2026-03-04T15:00:00Z"));
    let feature = on("feature/x", run(4, "failed", "2026-03-04T14:30:00Z"));
    apply(
        &db,
        &y,
        &[feature, run(5, "failed", "2026-03-04T16:00:00Z")],
    );
    covered(&db, &y, "2026-03-04T19:00:00.000Z");
    assert_eq!(due(&db, "2026-03-04T19:00:00Z"), 1);
    assert!(details(&db, &ws)[1].starts_with("1 of 1 runs failed"));
}

/// ADO lists a rarely run pipeline's failure for months: reported once, it
/// is never in a later report, however long ago that was.
#[test]
fn a_reported_run_ado_still_lists_months_later_is_never_reported_again() {
    let db = db();
    let y = watch(&db, 2, "Y", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    set_input(&db, &ws, "schedule", "7d@09:00");
    let listed = [run(1, "failed", "2026-03-02T10:00:00Z")];
    let zone = crate::pipeline_digest::SystemZone;
    let mut now = parse_time("2026-03-04T12:00:00Z").unwrap();
    let mut reports = 0;
    for _ in 0..12 {
        let at = stamp(now);
        crate::inbox_retention::expire(&db, &at).unwrap();
        apply(&db, &y, &listed);
        covered(&db, &y, &at);
        let clock = crate::pipeline_digest::Clock { now, zone: &zone };
        reports +=
            crate::pipeline_digest::run_due(&db, Path::new("/nonexistent"), &clock, &mut vec![])
                .unwrap()
                .len();
        // Read, so retention drops the report and its runs.
        db.execute("UPDATE pipeline_digests SET is_read=1", [])
            .unwrap();
        now += chrono::Duration::days(8);
    }
    assert_eq!(reports, 1);
    assert_eq!(runs_of(&db, &ws).len(), 1);
}

/// A report's window moves on only with its event queued and its Inbox
/// visibility decided.
#[test]
fn a_report_that_fails_to_queue_stays_due_and_is_never_half_made() {
    let db = db();
    let y = watch(&db, 2, "Y", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    set_input(&db, &ws, "schedule", "4h");
    set_input(&db, &ws, "triage", "on");
    apply(&db, &y, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    let at = "2026-03-02T13:00:00.000Z";
    covered(&db, &y, at);
    let try_due =
        || crate::pipeline_digest::run_due(&db, Path::new("/nonexistent"), &clock(at), &mut vec![]);
    let reports = || -> i64 {
        db.query_row("SELECT COUNT(*) FROM pipeline_digests", [], |r| r.get(0))
            .unwrap()
    };
    for boom in [
        "CREATE TRIGGER boom BEFORE INSERT ON monitor_events BEGIN SELECT RAISE(ABORT, 'closed'); END;",
        "CREATE TRIGGER boom BEFORE UPDATE ON pipeline_digests BEGIN SELECT RAISE(ABORT, 'closed'); END;",
    ] {
        db.execute_batch(boom).unwrap();
        let _ = try_due();
        db.execute_batch("DROP TRIGGER boom").unwrap();
        assert!(crate::pipeline_digest::digests(&db).unwrap().is_empty(), "nothing half-made shows");
    }
    let made = try_due().unwrap().len() as i64;
    assert_eq!((reports(), runs_of(&db, &ws).len()), (1, 1), "{made}");
}

/// A failed run and its Inbox entry are kept together (triage off): neither,
/// and the next poll offers it again.
#[test]
fn a_check_that_fails_to_record_its_inbox_entries_queues_none_of_its_runs() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let failed = [run(7, "failed", "2026-03-02T10:00:00Z")];
    db.execute_batch("CREATE TRIGGER boom BEFORE INSERT ON pipeline_events BEGIN SELECT RAISE(ABORT, 'closed'); END;").unwrap();
    assert!(apply(&db, &x, &failed).is_empty());
    let events = |db: &Connection| pipeline_events::events(db, &thread_of(db, &x), 9).unwrap();
    assert_eq!(events(&db), []);
    db.execute_batch("DROP TRIGGER boom").unwrap();
    apply(&db, &x, &failed);
    assert_eq!(inbox_runs(&db), [7]);
    assert_eq!(runs_of(&db, &thread_of(&db, &x)).len(), 1);
}

// ── Boundaries, isolation and identity (review round 2) ──

fn since_of(db: &Connection, ws: &str) -> Option<(String, Option<String>)> {
    db.query_row(
        "SELECT since, report_since FROM ado_watchers WHERE workstream_id=?1",
        [ws],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .unwrap()
}

/// Paused and resumed between two polls: what failed during the pause never
/// runs, and what failed after it does, though no poll saw either change.
#[test]
fn a_pause_and_resume_between_polls_drops_only_what_failed_during_the_pause() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    crate::pipeline_schedule::set_paused(&db, &ws, true, ms("2026-03-02T09:00:00Z")).unwrap();
    crate::pipeline_schedule::set_paused(&db, &ws, false, ms("2026-03-02T11:00:00Z")).unwrap();
    apply(
        &db,
        &x,
        &[
            run(7, "failed", "2026-03-02T10:00:00Z"),
            run(8, "failed", "2026-03-02T11:01:00Z"),
        ],
    );
    let runs = runs_of(&db, &ws);
    assert_eq!(runs.len(), 1);
    assert_eq!(titles(&runs[0]), ["Run 2026.8 failed on main"]);
}

/// A thread in another mode still watches: its events wait and none is lost.
#[test]
fn a_thread_in_another_mode_keeps_watching_and_its_events_wait() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    let mode = |mode: &str| {
        db.execute(
            "UPDATE workstreams SET mode=?2 WHERE id=?1",
            params![ws, mode],
        )
        .unwrap();
    };
    mode("conversation");
    apply(&db, &x, &[run(7, "failed", "2026-03-02T10:00:00Z")]);
    assert!(runs_of(&db, &ws).is_empty());
    mode("pipeline");
    apply(&db, &x, &[run(8, "failed", "2026-03-02T11:00:00Z")]);
    assert_eq!(titles(&runs_of(&db, &ws)[0]).len(), 2);
}

/// Every way a thread stops or starts watching sets its no-replay point at
/// that moment; what doesn't change what it watches leaves it alone.
#[test]
fn every_change_of_what_a_thread_watches_sets_its_boundary_at_that_moment() {
    let db = db();
    let at = |hour: i64| ms("2026-03-02T00:00:00Z") + hour * 3_600_000;
    let since = |ws: &str| since_of(&db, ws).map(|(since, report)| (ms(&since), report.is_some()));
    let ws = thread(&db, 1, "X", &[]);
    let status = |status: &str, hour: i64| {
        crate::pipeline_schedule::set_workstream_status(&db, &ws, status, at(hour)).unwrap()
    };
    let trigger = |on: bool, hour: i64| {
        let mut config = crate::pipelines::pipeline(&db, &ws)
            .unwrap()
            .unwrap()
            .config;
        config.trigger = on.then(|| crate::pipeline_templates::EventTrigger {
            source: SOURCE.into(),
            subject: subject(1),
        });
        crate::pipelines::set_config_at(&db, &ws, &config, at(hour)).unwrap();
    };
    trigger(true, 1);
    assert_eq!(since(&ws), Some((at(1), false)), "made");
    set_input_at(&db, &ws, "triage", "on", at(2));
    db.execute("UPDATE workstreams SET mode='conversation'", [])
        .unwrap();
    sync_at(&db, &stamp(parse_time("2026-03-02T03:00:00Z").unwrap())).unwrap();
    assert_eq!(since(&ws), Some((at(1), false)), "watches as it did");
    status("archived", 4);
    assert_eq!(since(&ws), None);
    status("active", 5);
    assert_eq!(since(&ws), Some((at(5), false)), "restored");
    trigger(false, 6);
    assert_eq!(since(&ws), None);
    trigger(true, 7);
    assert_eq!(since(&ws), Some((at(7), false)), "on events again");
    set_input_at(&db, &ws, "mode", "failure_report", at(8));
    assert_eq!(since(&ws), Some((at(8), true)), "reports now");
    set_input_at(&db, &ws, "branches", "all", at(9));
    assert_eq!(since(&ws), Some((at(9), true)), "other branches");
    set_input_at(&db, &ws, "pipeline", &link(2), at(10));
    assert_eq!(since(&ws), Some((at(10), true)), "another pipeline");
    // The boundary is part of the change: neither is kept without the other.
    db.execute_batch("CREATE TRIGGER boom BEFORE DELETE ON ado_watchers BEGIN SELECT RAISE(ABORT, 'closed'); END;").unwrap();
    crate::pipeline_schedule::set_paused(&db, &ws, true, at(11)).unwrap_err();
    db.execute_batch("DROP TRIGGER boom").unwrap();
    assert!(
        !crate::pipelines::pipeline(&db, &ws)
            .unwrap()
            .unwrap()
            .paused
    );
    // Settings that can't be read watch nothing, and can be archived.
    db.execute("UPDATE pipelines SET config_json='{'", [])
        .unwrap();
    status("archived", 12);
    assert_eq!(since(&ws), None);
}

/// The short form of a pipeline, typed in any case, is the same pipeline.
#[test]
fn a_short_subject_in_any_case_shares_the_pipelines_state() {
    let db = db();
    let link = thread(&db, 42, "Link", &[]);
    let short = thread(&db, 42, "Short", &[("pipeline", " Skype/SCC/42/ ")]);
    sync_at(&db, OLD).unwrap();
    let state = state_id(&db, &subject(42)).unwrap().unwrap();
    assert_eq!(inbox::targets(&db).unwrap().len(), 1);
    apply(&db, &state, &[run(7, "failed", "2026-03-02T10:00:00Z")]);
    for ws in [link, short] {
        assert_eq!(runs_of(&db, &ws).len(), 1);
    }
}

/// A subscription saved before subjects were canonical still works, and one
/// that can't be kept stops only itself.
#[test]
fn an_old_or_broken_subscription_never_stops_the_other_threads() {
    let db = db();
    let old = thread(&db, 1, "Old", &[]);
    db.execute(
        "UPDATE pipelines SET config_json=replace(config_json, 'skype/scc/1\"', 'Skype/SCC/1\"') WHERE workstream_id=?1",
        [&old],
    )
    .unwrap();
    let bad = thread(&db, 666, "Bad", &[]);
    let good = thread(&db, 2, "Good", &[]);
    db.execute_batch(
        "CREATE TRIGGER boom BEFORE INSERT ON ado_pipelines WHEN NEW.definition_id=666
         BEGIN SELECT RAISE(ABORT, 'no such pipeline'); END;",
    )
    .unwrap();
    sync_at(&db, OLD).unwrap();
    for (definition, ws) in [(1, &old), (2, &good)] {
        let state = state_id(&db, &subject(definition)).unwrap().unwrap();
        apply(
            &db,
            &state,
            &[run(definition, "failed", "2026-03-02T10:00:00Z")],
        );
        assert_eq!(runs_of(&db, ws).len(), 1);
    }
    let error = crate::pipelines::pipeline(&db, &bad)
        .unwrap()
        .unwrap()
        .last_error
        .unwrap();
    assert!(error.contains("no such pipeline"), "{error}");
}

/// Settings changed during a run: its triage entry still names its pipeline.
#[test]
fn a_run_whose_settings_changed_still_posts_its_triage_for_its_pipeline() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    set_input(&db, &ws, "triage", "on");
    apply(&db, &x, &[run(7, "failed", "2026-03-02T10:00:00Z")]);
    let current = runs_of(&db, &ws).remove(0);
    let mut config = current.config.clone();
    config.trigger = None;
    config.phone = "all".into();
    let run = crate::pipelines::act(
        &db,
        &current.id,
        crate::pipelines::Action::UpdateConfig(Box::new(config)),
        None,
        &mut vec![],
    )
    .unwrap();
    let step = run.config.step("triage").unwrap().clone();
    post_triage(&db, &run, &step, "ISSUE: broken").unwrap();
    let entry = crate::pipeline_triage::entries(&db).unwrap().remove(0);
    assert_eq!(entry.pipeline_name, "X");
    assert_eq!(entry.report.pipeline_id, x);
}

/// A report still waiting for its triage outlives the Inbox's five days.
#[test]
fn a_report_waiting_for_its_thread_is_kept_until_its_run_is_over() {
    let db = db();
    let y = watch(&db, 3, "Nightly", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    set_input(&db, &ws, "schedule", "4h");
    set_input(&db, &ws, "triage", "on");
    db.execute(
        "UPDATE ado_watchers SET report_since='2026-03-02T08:00:00.000Z'",
        [],
    )
    .unwrap();
    db.execute("UPDATE workstreams SET mode='conversation'", [])
        .unwrap();
    apply(&db, &y, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    covered(&db, &y, "2026-03-02T12:00:00.000Z");
    assert_eq!(due(&db, "2026-03-02T12:00:00Z"), 1);
    let reports = |db: &Connection| -> i64 {
        db.query_row("SELECT COUNT(*) FROM pipeline_digests", [], |r| r.get(0))
            .unwrap()
    };
    crate::inbox_retention::expire(&db, "2026-03-20T12:00:00Z").unwrap();
    assert_eq!(reports(&db), 1, "still queued");
    db.execute("UPDATE workstreams SET mode='pipeline'", [])
        .unwrap();
    pipeline_events::drain_all(&db, Path::new("/nonexistent"), 1, &mut vec![]).unwrap();
    crate::inbox_retention::expire(&db, "2026-03-21T12:00:00Z").unwrap();
    let run = runs_of(&db, &ws).remove(0);
    let step = run.config.step("triage").unwrap().clone();
    post_triage(&db, &run, &step, "ISSUE: broken").unwrap();
    let entry = crate::pipeline_triage::entries(&db).unwrap().remove(0);
    assert_eq!(entry.report.runs.len(), 1);
    finish_all(&db, &ws);
    crate::inbox_retention::expire(&db, "2026-03-22T12:00:00Z").unwrap();
    assert_eq!(reports(&db), 0, "its run is over");
}

// ── Placing a turn is part of its step (review round 2) ──

/// A program that writes its PID to `<name>.pid` and never ends.
#[cfg(unix)]
fn endless(dir: &Path, name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let (script, pid) = (dir.join(name), dir.join(format!("{name}.pid")));
    let text = format!("#!/bin/sh\necho $$ > '{}'\nexec sleep 60\n", pid.display());
    std::fs::write(&script, text).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    (script, pid)
}

#[cfg(unix)]
fn pid_in(file: &Path) -> Option<i32> {
    std::fs::read_to_string(file).ok()?.trim().parse().ok()
}

/// Whether the process ended (it may take a moment to be reaped).
#[cfg(unix)]
fn ended(pid: i32) -> bool {
    (0..100).any(|_| {
        let gone = unsafe { libc::kill(pid, 0) } != 0;
        if !gone {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        gone
    })
}

/// A triaging thread in a repository, with a run ready for its first turn.
fn triage_in(repos: &Repos) -> (Connection, String, PipelineRun) {
    let conn = db();
    conn.execute(
        "INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p', 'App', ?1, 'x', 'x')",
        [repos.repo.to_string_lossy()],
    )
    .unwrap();
    let x = watch(&conn, 1, "Nightly", Mode::Failures);
    let ws = thread_of(&conn, &x);
    set_input(&conn, &ws, "triage", "on");
    conn.execute(
        "UPDATE workstreams SET project_id='p', directory=?2, workstream_type='base_repo' WHERE id=?1",
        params![ws, repos.repo.to_string_lossy()],
    )
    .unwrap();
    apply(&conn, &x, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    let run = runs_of(&conn, &ws).remove(0);
    (conn, ws, run)
}

fn directory_of(db: &Connection, ws: &str) -> String {
    db.query_row("SELECT directory FROM workstreams WHERE id=?1", [ws], |r| {
        r.get(0)
    })
    .unwrap()
}

/// The repo has only its own checkout and no monitor branch.
fn untouched(repos: &Repos) -> bool {
    sh(&repos.repo, &["worktree", "list"]).lines().count() == 1
        && sh(&repos.repo, &["for-each-ref", "refs/heads/monitor"]).is_empty()
        && std::fs::read_dir(&repos.base)
            .unwrap()
            .flatten()
            .all(|e| !e.file_name().to_string_lossy().contains("nightly"))
}

struct NeverLaunched(std::sync::Arc<std::sync::atomic::AtomicUsize>);

impl crate::periodic_runner::Launcher for NeverLaunched {
    fn launch(
        &self,
        _: &crate::periodic_runner::LaunchSpec,
    ) -> std::io::Result<std::process::Child> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Err(std::io::Error::other("launched"))
    }
}

/// Starts a triage run whose git waits on something [`endless`], stops it
/// once that has begun, and returns the database, once the run was let go,
/// and how many turns were launched.
#[cfg(unix)]
fn stopped_while_placing(
    repos: &Repos,
    conn: Connection,
    run: &PipelineRun,
    pid: &Path,
) -> (std::sync::Arc<Mutex<Connection>>, usize) {
    use std::sync::Arc;
    let db = Arc::new(Mutex::new(conn));
    let launches = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let runtime = crate::pipelines::Runtime::new(
        Arc::clone(&db),
        Arc::new(NeverLaunched(Arc::clone(&launches))),
        Arc::new(crate::periodic_runner::SystemClock),
        crate::pipelines::RuntimeHooks {
            events_root: repos.base.clone(),
            session_root: repos.base.clone(),
            notify: Arc::new(|_| {}),
            env: Arc::new(|_, _| vec![]),
            release: Arc::new(|_| {}),
            todos: Arc::new(|_| vec![]),
            busy: Arc::new(|_| false),
            prepare: Arc::new(prepare_turn),
        },
    );
    runtime.kick(&run.id);
    let wait = |done: &dyn Fn() -> bool| {
        (0..500).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            done()
        })
    };
    assert!(wait(&|| pid_in(pid).is_some()), "git waits");
    crate::pipelines::act(
        &db.lock().unwrap(),
        &run.id,
        crate::pipelines::Action::Stop,
        None,
        &mut vec![],
    )
    .unwrap();
    assert!(runtime.kill_process(&run.id, None));
    assert!(wait(&|| !runtime.is_driving(&run.id)));
    assert!(ended(pid_in(pid).unwrap()), "its whole process group");
    let launched = launches.load(std::sync::atomic::Ordering::SeqCst);
    (db, launched)
}

/// Stop while the turn's worktree is still being fetched ends that git too,
/// and neither a worktree nor a Copilot turn follows.
#[cfg(unix)]
#[test]
fn stop_ends_the_git_that_places_a_turn_and_nothing_follows() {
    let repos = Repos::new();
    let (ssh, pid) = endless(&repos.base, "ssh");
    sh(
        &repos.repo,
        &["config", "core.sshCommand", &format!("'{}'", ssh.display())],
    );
    sh(
        &repos.repo,
        &["remote", "set-url", "origin", "ssh://nowhere/app"],
    );
    let (conn, ws, run) = triage_in(&repos);
    let (db, launched) = stopped_while_placing(&repos, conn, &run, &pid);
    assert_eq!(launched, 0);
    let db = db.lock().unwrap();
    assert_eq!(runs_of(&db, &ws)[0].status, "stopped");
    assert_eq!(directory_of(&db, &ws), repos.repo.to_string_lossy());
    assert!(untouched(&repos));
}

/// A worktree whose making is cut short is taken back, never recorded.
#[cfg(unix)]
#[test]
fn a_half_made_worktree_is_taken_back_and_never_recorded() {
    let repos = Repos::new();
    let (hook, pid) = endless(&repos.repo.join(".git/hooks"), "post-checkout");
    let (conn, ws, run) = triage_in(&repos);
    let db = Mutex::new(conn);
    let stopped = || pid_in(&pid).is_some();
    let placing = Placing {
        deadline: std::time::Instant::now() + GIT_LIMIT,
        stopped: &stopped,
    };
    let prep = prepare_turn(&db, &run, &spawn_of(&run), &placing).unwrap();
    assert_eq!(prep.cwd, None);
    assert!(ended(pid_in(&pid).unwrap()));
    assert!(untouched(&repos));
    assert_eq!(
        directory_of(&db.lock().unwrap(), &ws),
        repos.repo.to_string_lossy()
    );
    // The next turn makes it.
    std::fs::remove_file(hook).unwrap();
    let made = prepare_turn(&db, &run, &spawn_of(&run), &unbounded()).unwrap();
    assert_eq!(
        made.cwd,
        Some(directory_of(&db.lock().unwrap(), &ws)),
        "{:?}",
        made.note
    );
}

/// All the git of one turn shares one deadline: past it nothing more runs,
/// and the worktree is left as it was.
#[test]
fn past_its_deadline_a_turns_git_changes_nothing() {
    let repos = Repos::new();
    let repo = repos.repo.to_string_lossy().to_string();
    let path = create_worktree(&repo, "Kept", "main", &unbounded())
        .unwrap()
        .path;
    let before = sh(Path::new(&path), &["rev-parse", "HEAD"]);
    repos.push("two");
    let late = Placing {
        deadline: std::time::Instant::now(),
        stopped: &|| false,
    };
    assert_eq!(
        update_worktree(&path, "main", &late),
        Update::NoFetch("git fetch: out of time".into())
    );
    assert_eq!(sh(Path::new(&path), &["rev-parse", "HEAD"]), before);
    let error = create_worktree(&repo, "Nightly", "main", &late).unwrap_err();
    assert_eq!(error.why, "git fetch: out of time");
    assert_eq!(sh(&repos.repo, &["worktree", "list"]).lines().count(), 2);
}

fn git_commands() -> usize {
    crate::GIT_COMMANDS.with(|n| n.get())
}

/// Every git command that places a turn answers to its Stop: once it is
/// stopped, wherever that is, no other one begins.
#[test]
fn no_git_command_begins_once_a_turn_is_stopped() {
    let repos = Repos::new();
    let repo = repos.repo.to_string_lossy().to_string();
    for allowed in 1..=4 {
        let before = git_commands();
        let placing = Placing {
            deadline: std::time::Instant::now() + GIT_LIMIT,
            stopped: &|| git_commands() - before >= allowed,
        };
        assert!(create_worktree(&repo, "Nightly", "main", &placing).is_err());
        assert_eq!(git_commands() - before, allowed);
        assert!(untouched(&repos));
    }
}

/// Another worktree made at the same place while this one was being made is
/// never taken for this step's, whenever it appears.
#[test]
fn a_cancelled_turn_never_removes_someone_elses_worktree() {
    // Before this step made anything, and once its folder is there, empty.
    for moment in 4..=6 {
        let repos = Repos::new();
        let repo = repos.repo.to_string_lossy().to_string();
        let path = repos.base.join("repo-nightly");
        let before = git_commands();
        let theirs = std::cell::Cell::new(false);
        let stopped = || {
            if git_commands() - before < moment {
                return false;
            }
            if !theirs.replace(true) && !path.join(".git").exists() {
                let at = path.to_string_lossy();
                sh(
                    &repos.repo,
                    &["worktree", "add", "-b", "mine/nightly", &at, "main"],
                );
                std::fs::write(path.join("a.txt"), "my work").unwrap();
            }
            true
        };
        let placing = Placing {
            deadline: std::time::Instant::now() + GIT_LIMIT,
            stopped: &stopped,
        };
        let made = create_worktree(&repo, "Nightly", "main", &placing);
        assert!(made.is_err());
        assert!(theirs.get());
        assert_eq!(
            std::fs::read_to_string(path.join("a.txt")).unwrap(),
            "my work",
            "after {moment} commands"
        );
        let ours = sh(&repos.repo, &["for-each-ref", "refs/heads/monitor"]);
        assert_eq!(ours, "", "its own branch goes");
    }
}

/// What a half-made worktree holds beyond its checkout may be someone's: it
/// is left, and the run's log says where.
#[cfg(unix)]
#[test]
fn a_half_made_worktree_with_files_of_its_own_is_left_and_the_log_says_so() {
    let repos = Repos::new();
    let (hook, pid) = endless(&repos.repo.join(".git/hooks"), "post-checkout");
    let text = std::fs::read_to_string(&hook).unwrap();
    std::fs::write(
        &hook,
        text.replace("#!/bin/sh\n", "#!/bin/sh\necho keep > notes.txt\n"),
    )
    .unwrap();
    let (conn, ws, run) = triage_in(&repos);
    let (db, launched) = stopped_while_placing(&repos, conn, &run, &pid);
    assert_eq!(launched, 0);
    let path = repos.base.join("repo-nightly");
    assert!(path.join("notes.txt").is_file());
    let db = db.lock().unwrap();
    assert_eq!(directory_of(&db, &ws), repos.repo.to_string_lossy());
    let log = crate::pipelines::detail(&db, &run.id).unwrap().log;
    let said = log.iter().find(|l| l.text.contains("Left "));
    let said = &said.unwrap_or_else(|| panic!("{log:?}")).text;
    assert!(said.contains(&*path.to_string_lossy()), "{said}");
}

/// Stopped halfway through writing the checkout: files not written yet are
/// nothing of anyone's, so it goes.
#[cfg(unix)]
#[test]
fn a_checkout_stopped_halfway_is_taken_back() {
    let repos = Repos::new();
    let (smudge, pid) = endless(&repos.base, "smudge");
    for (key, value) in [
        ("filter.slow.smudge", format!("'{}'", smudge.display())),
        ("filter.slow.clean", "cat".to_string()),
    ] {
        sh(&repos.repo, &["config", key, &value]);
    }
    std::fs::write(repos.upstream.join(".gitattributes"), "*.slow filter=slow").unwrap();
    std::fs::write(repos.upstream.join("b.slow"), "b").unwrap();
    sh(&repos.upstream, &["add", "."]);
    repos.push("two");
    let repo = repos.repo.to_string_lossy().to_string();
    let placing = Placing {
        deadline: std::time::Instant::now() + GIT_LIMIT,
        stopped: &|| pid_in(&pid).is_some(),
    };
    assert!(create_worktree(&repo, "Nightly", "main", &placing).is_err());
    assert!(untouched(&repos));
}

// ── Triage switched while events wait (review round 3) ──

fn reports_shown(db: &Connection) -> Vec<bool> {
    crate::pipeline_digest::digests(db)
        .unwrap()
        .iter()
        .map(|d| d.is_read)
        .collect()
}

fn mode_of(db: &Connection, ws: &str, mode: &str) {
    db.execute(
        "UPDATE workstreams SET mode=?2 WHERE id=?1",
        params![ws, mode],
    )
    .unwrap();
}

fn drained(db: &Connection) -> usize {
    pipeline_events::drain_all(db, Path::new("/nonexistent"), 1, &mut vec![])
        .unwrap()
        .len()
}

/// Queued to be triaged, then triage is turned off: the Inbox gets the entry
/// it was going without, once, whatever the thread was waiting for.
#[test]
fn a_failure_waiting_for_triage_reaches_the_inbox_when_triage_is_turned_off() {
    for waiting in ["conversation", "running", "waiting", "paused"] {
        let db = db();
        let x = watch(&db, 1, "X", Mode::Failures);
        let ws = thread_of(&db, &x);
        set_input(&db, &ws, "triage", "on");
        let busy = matches!(waiting, "running" | "waiting");
        if busy {
            apply(&db, &x, &[run(1, "failed", "2026-03-02T09:00:00Z")]);
            db.execute("UPDATE pipeline_runs SET status=?1", [waiting])
                .unwrap();
        } else {
            mode_of(&db, &ws, "conversation");
        }
        apply(&db, &x, &[run(2, "failed", "2026-03-02T10:00:00Z")]);
        if waiting == "paused" {
            crate::pipeline_schedule::set_paused(&db, &ws, true, 5).unwrap();
        }
        assert!(inbox_runs(&db).is_empty(), "{waiting}: to be triaged");
        set_input(&db, &ws, "triage", "off");
        // The one being triaged goes on being triaged.
        assert_eq!(inbox_runs(&db), [2], "{waiting}");
        for triage in ["on", "off"] {
            set_input(&db, &ws, "triage", triage);
            assert_eq!(inbox_runs(&db), [2], "{waiting}: once");
        }
        if waiting == "paused" {
            continue;
        }
        db.execute("UPDATE pipeline_runs SET status='done'", [])
            .unwrap();
        mode_of(&db, &ws, "pipeline");
        assert_eq!(drained(&db), 1);
        assert_eq!(inbox_runs(&db), [2], "{waiting}: once it ran");
    }
}

#[test]
fn a_report_waiting_for_triage_reaches_the_inbox_when_triage_is_turned_off() {
    let db = db();
    let y = watch(&db, 3, "Nightly", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    set_input(&db, &ws, "schedule", "4h");
    set_input(&db, &ws, "triage", "on");
    db.execute(
        "UPDATE ado_watchers SET report_since='2026-03-02T08:00:00.000Z'",
        [],
    )
    .unwrap();
    mode_of(&db, &ws, "conversation");
    apply(&db, &y, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    covered(&db, &y, "2026-03-02T12:00:00.000Z");
    assert_eq!(due(&db, "2026-03-02T12:00:00Z"), 1);
    assert!(reports_shown(&db).is_empty());
    set_input(&db, &ws, "triage", "off");
    assert_eq!(reports_shown(&db), [false], "unread");
    db.execute("UPDATE pipeline_digests SET is_read=1", [])
        .unwrap();
    mode_of(&db, &ws, "pipeline");
    assert_eq!(drained(&db), 1);
    assert_eq!(reports_shown(&db), [true], "read stays read");
}

/// The entry and the change of settings are kept together.
#[test]
fn triage_is_not_turned_off_without_the_entries_that_takes() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    set_input(&db, &ws, "triage", "on");
    mode_of(&db, &ws, "conversation");
    apply(&db, &x, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    db.execute_batch("CREATE TRIGGER boom BEFORE INSERT ON pipeline_events BEGIN SELECT RAISE(ABORT, 'closed'); END;").unwrap();
    let mut config = crate::pipelines::pipeline(&db, &ws)
        .unwrap()
        .unwrap()
        .config;
    config.inputs.insert("triage".into(), "off".into());
    crate::pipelines::set_config(&db, &ws, &config).unwrap_err();
    db.execute_batch("DROP TRIGGER boom").unwrap();
    let saved = crate::pipelines::pipeline(&db, &ws)
        .unwrap()
        .unwrap()
        .config;
    assert_eq!(saved.inputs["triage"], "on");
}

/// Turned on instead: what the Inbox already shows stays, once, and the
/// triage adds only its own answer.
#[test]
fn a_failure_already_in_the_inbox_stays_there_once_when_triage_is_turned_on() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    mode_of(&db, &ws, "conversation");
    apply(&db, &x, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    assert_eq!(inbox_runs(&db), [1]);
    set_input(&db, &ws, "triage", "on");
    mode_of(&db, &ws, "pipeline");
    assert_eq!(drained(&db), 1);
    let run = runs_of(&db, &ws).remove(0);
    let step = run.config.step("triage").unwrap().clone();
    post_triage(&db, &run, &step, "ISSUE: broken").unwrap();
    assert_eq!(inbox_runs(&db), [1]);
    assert_eq!(crate::pipeline_triage::entries(&db).unwrap().len(), 1);
}

/// Mute all keeps it out while it lasts; an entry read long ago and expired
/// never comes back.
#[test]
fn turning_triage_off_respects_mute_all_and_expired_entries() {
    let db = db();
    let x = watch(&db, 1, "X", Mode::Failures);
    let ws = thread_of(&db, &x);
    set_input(&db, &ws, "triage", "on");
    mode_of(&db, &ws, "conversation");
    apply(&db, &x, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    crate::inbox_mute::mute(&db, None).unwrap();
    set_input(&db, &ws, "triage", "off");
    assert_eq!(drained(&db), 0);
    assert!(inbox_runs(&db).is_empty(), "muted");
    crate::inbox_mute::unmute(&db).unwrap();
    assert_eq!(drained(&db), 0, "still in Conversation");
    assert_eq!(inbox_runs(&db), [1], "from before the mute");
    db.execute_batch("UPDATE pipeline_events SET is_read=1, created_at='2020-01-01T00:00:00Z'")
        .unwrap();
    crate::inbox_retention::expire(&db, "2026-12-28T00:00:00Z").unwrap();
    set_input(&db, &ws, "branches", "all");
    drained(&db);
    assert!(inbox_runs(&db).is_empty(), "expired");
}

// ── Settings that can't be read (review round 3) ──

/// Settings that can't be read aren't settings that changed: what the thread
/// had seen, reported and has yet to report stays, and the Inbox names it,
/// until they can be read again or it is archived.
#[test]
fn a_thread_whose_settings_cannot_be_read_keeps_its_place_and_says_so() {
    let db = db();
    let y = watch(&db, 1, "Reports", Mode::FailureReport);
    let ws = thread_of(&db, &y);
    set_input(&db, &ws, "schedule", "4h");
    let other = thread(&db, 1, "Other", &[]);
    sync_at(&db, OLD).unwrap();
    db.execute(
        "UPDATE ado_watchers SET report_since='2026-03-02T08:00:00.000Z' WHERE workstream_id=?1",
        [&ws],
    )
    .unwrap();
    apply(&db, &y, &[run(1, "failed", "2026-03-02T10:00:00Z")]);
    covered(&db, &y, "2026-03-02T12:00:00.000Z");
    assert_eq!(due(&db, "2026-03-02T12:00:00Z"), 1);
    apply(&db, &y, &[run(2, "failed", "2026-03-02T13:00:00Z")]);
    let state = |db: &Connection| {
        let reported: Vec<u64> = db
            .prepare("SELECT run_id FROM ado_report_consumed WHERE workstream_id=?1")
            .unwrap()
            .query_map([&ws], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        (since_of(db, &ws), reported)
    };
    let before = state(&db);
    assert_eq!(before.1, [1]);
    let problems = |db: &Connection| crate::pr_inbox::snapshot(db).unwrap().problems;
    assert_eq!(problems(&db), []);
    let config: String = db
        .query_row(
            "SELECT config_json FROM pipelines WHERE workstream_id=?1",
            [&ws],
            |r| r.get(0),
        )
        .unwrap();
    let save = |text: &str| {
        db.execute(
            "UPDATE pipelines SET config_json=?2 WHERE workstream_id=?1",
            params![ws, text],
        )
        .unwrap()
    };
    save("{ not json");
    sync_at(&db, "2026-03-02T14:00:00.000Z").unwrap();
    crate::pipeline_schedule::set_workstream_status(&db, &ws, "active", 5).unwrap();
    // The other thread keeps the pipeline polled meanwhile.
    apply(
        &db,
        &y,
        &[
            run(3, "failed", "2026-03-02T15:00:00Z"),
            on("feature/x", run(4, "failed", "2026-03-02T15:30:00Z")),
        ],
    );
    crate::inbox_retention::expire(&db, "2026-03-02T15:40:00Z").unwrap();
    assert_eq!(runs_of(&db, &other).len(), 1);
    assert_eq!(state(&db), before);
    let [problem] = &problems(&db)[..] else {
        panic!("{:?}", problems(&db));
    };
    assert_eq!(problem.source, "Reports");
    assert!(
        problem.message.contains("can't be read"),
        "{}",
        problem.message
    );

    save(&config);
    sync_at(&db, "2026-03-02T15:50:00.000Z").unwrap();
    assert_eq!(problems(&db), []);
    covered(&db, &y, "2026-03-02T16:00:00.000Z");
    db.execute("UPDATE pipeline_runs SET status='done'", [])
        .unwrap();
    assert_eq!(due(&db, "2026-03-02T16:00:00Z"), 1);
    let detail = &details(&db, &ws)[1];
    assert!(detail.starts_with("2 of 2 runs failed"), "{detail}");

    // Choosing its pipeline again mends it.
    save("{ not json");
    let config = serde_json::from_str(&config).unwrap();
    crate::pipeline_schedule::configure(&db, &ws, &config, None, 5).unwrap();
    assert_eq!(problems(&db), []);

    save("{ not json");
    crate::pipeline_schedule::set_workstream_status(&db, &ws, "archived", 5).unwrap();
    assert_eq!(problems(&db), []);
    assert_eq!(state(&db), (None, vec![]));
}

/// An event picked for a template without a trigger: failures on the default
/// branch, whatever its own inputs are called, and the run tells the user.
#[test]
fn a_picked_failed_run_event_reads_no_input_and_lists_nothing_in_the_inbox() {
    let db = db();
    let ws = thread(&db, 1, "X", &[]);
    let mut template = builtins().into_iter().find(|t| t.id == "one-task").unwrap();
    for (id, default) in [("mode", "failure_report"), ("branches", "all")] {
        template.inputs.push(
            serde_json::from_value(json!({ "id": id, "label": id, "default": default })).unwrap(),
        );
    }
    let mut config = Config::new(
        template,
        [("prompt".to_string(), "Find who broke it".to_string())].into(),
    );
    config.trigger = Some(crate::pipeline_templates::EventTrigger {
        source: SOURCE.into(),
        subject: link(1),
    });
    crate::pipelines::set_config(&db, &ws, &config).unwrap();
    unseen(&db, &ws);
    sync_at(&db, OLD).unwrap();
    let id = state_id(&db, &subject(1)).unwrap().unwrap();
    db.execute(
        "UPDATE ado_pipelines SET default_branch='main' WHERE id=?1",
        [&id],
    )
    .unwrap();
    let mut feature = run(8, "failed", "2026-03-02T11:00:00Z");
    feature.branch = "feature/x".into();
    apply(
        &db,
        &id,
        &[run(7, "failed", "2026-03-02T10:00:00Z"), feature],
    );
    let runs = runs_of(&db, &ws);
    assert_eq!(runs.len(), 1);
    assert_eq!(titles(&runs[0]), ["Run 2026.7 failed on main"]);
    assert!(inbox_runs(&db).is_empty());
    assert!(prepare_turn(
        &Mutex::new(Connection::open_in_memory().unwrap()),
        &runs[0],
        &spawn_of(&runs[0]),
        &unbounded()
    )
    .is_none());
}
