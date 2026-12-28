//! Tests of `pipeline_triage.rs`, which includes them under `#[cfg(test)]`.

use super::*;

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::init_db(&conn).unwrap();
    conn
}

/// An old headless triage (ADR 047) with its hidden worktree.
fn old_triage(db: &Connection, id: &str, root: &Path, started: &str, opened: Option<&str>) {
    db.execute(
        "INSERT INTO pipeline_triages (id, watch_id, source, status, session_id, report_json, repo_dir, worktree_path, branch, workstream_id, started_at)
         VALUES (?1, 'w', 'report', 'no_issue', 's', '{}', '/repo', ?2, ?3, ?4, ?5)",
        params![
            id,
            root.join(id).to_string_lossy(),
            format!("triage/p-{id}"),
            opened,
            started
        ],
    )
    .unwrap();
}

struct FakeGit(Mutex<Vec<String>>, bool);

impl TriageGit for FakeGit {
    fn remove_worktree(&self, _: &str, path: &str, _: &str) -> Result<(), String> {
        self.0.lock().unwrap().push(path.to_string());
        if self.1 {
            Err("it has changes".into())
        } else {
            Ok(())
        }
    }
}

/// Old triages' hidden worktrees still go after 7 days, unless opened as a
/// workstream; one git keeps (it has changes) stays and is tried again.
#[test]
fn old_triage_worktrees_are_removed_after_seven_days_unless_opened() {
    let root = Path::new("/data/triage-worktrees");
    let db = db();
    old_triage(&db, "old", root, "2026-03-01T00:00:00.000Z", None);
    old_triage(&db, "opened", root, "2026-03-01T00:00:00.000Z", Some("ws"));
    old_triage(&db, "new", root, "2026-03-07T00:00:00.000Z", None);
    let clock = Clock {
        now: crate::pipeline_digest::parse_time("2026-03-09T00:00:00Z").unwrap(),
        zone: &crate::pipeline_digest::SystemZone,
    };
    let db = Mutex::new(db);
    let keeping = FakeGit(Mutex::new(vec![]), true);
    clean_stale(&db, &keeping, root, &clock);
    assert_eq!(*keeping.0.lock().unwrap(), ["/data/triage-worktrees/old"]);
    let git = FakeGit(Mutex::new(vec![]), false);
    clean_stale(&db, &git, root, &clock);
    clean_stale(&db, &git, root, &clock);
    assert_eq!(*git.0.lock().unwrap(), ["/data/triage-worktrees/old"]);
    let removed: bool = db
        .lock()
        .unwrap()
        .query_row(
            "SELECT worktree_removed FROM pipeline_triages WHERE id='old'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(removed);
}

#[test]
fn an_old_triage_left_running_is_inconclusive_and_entries_read_and_unread() {
    let db = db();
    db.execute(
        "INSERT INTO pipeline_triages (id, watch_id, source, status, session_id, report_json, started_at)
         VALUES ('t', 'gone', 'report', 'running', 's', ?1, '2026-03-01T00:00:00.000Z')",
        [serde_json::json!({
            "id": "d", "pipeline_id": "gone", "pipeline_name": "Nightly", "project": "SCC", "organization": "skype",
            "repo": null, "window_start": "x", "window_end": "y", "total": 1, "failed": 1, "state": "still_failing",
            "runs": [], "is_read": false, "created_at": "y", "investigation": null
        })
        .to_string()],
    )
    .unwrap();
    assert_eq!(interrupt_running(&db, &Clock::system()).unwrap(), 1);
    let entries = entries(&db).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].brief.status, "inconclusive");
    assert_eq!(
        entries[0].pipeline_name, "Nightly",
        "its pipeline's name, from its report"
    );
    assert_eq!(entries[0].thread_id, None);
    assert!(set_read(&db, "t", true).unwrap());
    assert!(entries_read(&db));
    assert!(!set_read(&db, "nope", true).unwrap());
}

fn entries_read(db: &Connection) -> bool {
    entries(db).unwrap().iter().all(|e| e.is_read)
}
