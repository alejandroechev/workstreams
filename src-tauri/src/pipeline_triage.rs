//! Triage entries in the Inbox, and the hidden worktrees old triages left.
//!
//! Since monitor threads (monitors as pipelines, Phase 4), a pipeline's
//! failures are triaged by its ADO pipeline watch thread, in the thread's one
//! session and its own worktree (`ado_monitor`). Its triage step posts an
//! entry here only for ISSUE or when it can't tell: Issue found or Triage
//! inconclusive, with the report it looked at, which the Inbox offers to fix
//! in a new workstream (a branch-off from the thread) or to open in its
//! thread. NO_ISSUE leaves no trace.
//!
//! The headless triages of ADR 047 are gone; their rows stay readable, and
//! their hidden worktrees (`triage-worktrees/<id>`) left unopened are still
//! removed after 7 days, as before.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::periodic_runner as runner;
use crate::pipeline_digest::{Clock, PipelineDigest};

/// Days an unopened triage's hidden worktree is kept.
pub const WORKTREE_DAYS: i64 = 7;

/// The git cleanup needs; tests substitute a fake.
pub trait TriageGit: Send + Sync {
    /// Removes the worktree, and its branch when it has no commits of its own.
    fn remove_worktree(&self, repo: &str, path: &str, branch: &str) -> Result<(), String>;
}

/// How long git may take to remove a triage's worktree, all steps together.
pub const PLACEMENT_LIMIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);

/// Runs a command to its end, or kills it (its own process group, by PID)
/// once `limit` has passed.
pub(crate) fn run_bounded(
    command: std::process::Command,
    limit: std::time::Duration,
) -> Result<std::process::Output, String> {
    run_until(command, std::time::Instant::now() + limit, &|| false)
}

/// [`run_bounded`] to a deadline, or until `stopped` says so. Only this, which
/// has the process, kills it: its PID can't have become another's.
pub(crate) fn run_until(
    mut command: std::process::Command,
    deadline: std::time::Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<std::process::Output, String> {
    use std::io::Read;
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let pipe = |mut p: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = p.read_to_end(&mut buf);
            buf
        })
    };
    let out = child.stdout.take().map(|p| pipe(Box::new(p)));
    let err = child.stderr.take().map(|p| pipe(Box::new(p)));
    let began = std::time::Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        let halted = stopped();
        if halted || std::time::Instant::now() >= deadline {
            runner::kill_tree(child.id());
            let _ = child.wait();
            return Err(if halted {
                "stopped".into()
            } else {
                format!("timed out after {} s", began.elapsed().as_secs())
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    // What it left running may hold its output open: that isn't waited for
    // past the deadline either.
    while [&out, &err].into_iter().flatten().any(|p| !p.is_finished()) {
        if stopped() || std::time::Instant::now() >= deadline {
            return Err("its output never ended".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let read = |h: Option<std::thread::JoinHandle<Vec<u8>>>| {
        h.and_then(|h| h.join().ok()).unwrap_or_default()
    };
    Ok(std::process::Output {
        status,
        stdout: read(out),
        stderr: read(err),
    })
}

/// Git as the app runs it, every step within one [`PLACEMENT_LIMIT`] from
/// when it was made.
pub struct SystemGit {
    deadline: std::time::Instant,
}

impl SystemGit {
    pub fn new() -> Self {
        SystemGit {
            deadline: std::time::Instant::now() + PLACEMENT_LIMIT,
        }
    }

    pub(crate) fn remaining(&self) -> std::time::Duration {
        self.deadline
            .saturating_duration_since(std::time::Instant::now())
    }

    fn git(&self, repo: &str, args: &[&str]) -> Result<std::process::Output, String> {
        let mut command = crate::git_cmd();
        command.args(args).current_dir(repo);
        run_bounded(command, self.remaining()).map_err(|e| format!("git {}: {e}", args[0]))
    }

    fn git_ok(&self, repo: &str, args: &[&str]) -> Result<std::process::Output, String> {
        let out = self.git(repo, args)?;
        if out.status.success() {
            Ok(out)
        } else {
            Err(format!(
                "git {} failed: {}",
                args[0],
                String::from_utf8_lossy(&out.stderr).trim()
            ))
        }
    }
}

impl Default for SystemGit {
    fn default() -> Self {
        Self::new()
    }
}

impl TriageGit for SystemGit {
    fn remove_worktree(&self, repo: &str, path: &str, branch: &str) -> Result<(), String> {
        // Not forced: a worktree with changes stays.
        self.git_ok(repo, &["worktree", "remove", path])?;
        let own = self.git(repo, &["rev-list", "--count", branch, "--not", "--remotes"])?;
        if own.status.success() && String::from_utf8_lossy(&own.stdout).trim() == "0" {
            self.git_ok(repo, &["branch", "-D", branch])?;
        }
        Ok(())
    }
}

/// A hidden worktree to remove (after a NO_ISSUE, or 7 days unopened).
#[derive(Debug, Clone, PartialEq)]
pub struct Removal {
    pub id: String,
    pub repo_dir: String,
    pub path: String,
    pub branch: String,
}

/// Triages still running when the app starts died with it: inconclusive.
pub fn interrupt_running(db: &Connection, clock: &Clock) -> Result<usize, String> {
    let in_inbox = !crate::inbox_mute::is_muted_at(db, clock.now)?;
    db.execute(
        "UPDATE pipeline_triages SET status='inconclusive', reason='Interrupted: the app closed while the triage ran',
        in_inbox=?1, is_read=0, ended_at=?2 WHERE status='running'",
        params![in_inbox, clock.stamp()],
    )
    .map_err(|e| e.to_string())
}

/// Claims the hidden worktrees of triages never opened as a workstream,
/// older than [`WORKTREE_DAYS`], for removal: under the database lock, so an
/// open from now on doesn't attach them (it falls back to home), and an open
/// before makes them ineligible. Only paths `<root>/<triage id>` recorded
/// here qualify. Each claim ends with [`finish_cleanup`].
pub fn claim_stale(db: &Connection, root: &Path, clock: &Clock) -> Result<Vec<Removal>, String> {
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    let rows = {
        let mut stmt = tx
            .prepare(
                "SELECT id, repo_dir, worktree_path, branch FROM pipeline_triages
                WHERE worktree_path IS NOT NULL AND repo_dir IS NOT NULL AND branch IS NOT NULL
                AND worktree_removed=0 AND cleanup_claimed=0 AND workstream_id IS NULL AND status<>'running'
                AND julianday(started_at) <= julianday(?1) - ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![clock.stamp(), WORKTREE_DAYS], |r| {
                Ok(Removal {
                    id: r.get(0)?,
                    repo_dir: r.get(1)?,
                    path: r.get(2)?,
                    branch: r.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows.into_iter()
            .filter(|r| Path::new(&r.path) == root.join(&r.id))
            .collect::<Vec<_>>()
    };
    for removal in &rows {
        tx.execute(
            "UPDATE pipeline_triages SET cleanup_claimed=1 WHERE id=?1",
            [&removal.id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(rows)
}

/// Ends a cleanup claim: the worktree is marked removed only when it was;
/// otherwise (git refused, e.g. it has changes) it is kept and the claim given
/// back.
pub fn finish_cleanup(
    db: &Connection,
    removal: &Removal,
    removed: Result<(), String>,
) -> Result<(), String> {
    let gone = match removed {
        Ok(()) => true,
        Err(error) => {
            eprintln!(
                "[triage] Kept the triage worktree {}: {error}",
                removal.path
            );
            false
        }
    };
    db.execute(
        "UPDATE pipeline_triages SET cleanup_claimed=0, worktree_removed=MAX(worktree_removed, ?2) WHERE id=?1",
        params![removal.id, gone],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// Removes a hidden worktree through git (never forced: a triage's worktree
/// should be clean, and one with changes is kept), only when it is
/// `<root>/<id>`.
pub fn remove(git: &dyn TriageGit, root: &Path, removal: &Removal) -> Result<(), String> {
    if Path::new(&removal.path) != root.join(&removal.id) {
        return Err("not a triage worktree".into());
    }
    git.remove_worktree(&removal.repo_dir, &removal.path, &removal.branch)
}

/// Where old triages' hidden worktrees live: next to the database.
pub fn worktree_root() -> PathBuf {
    crate::db::resolve_db_path()
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("triage-worktrees")
}

/// Removes the hidden worktrees left unopened for 7 days (the poller's tick).
pub fn clean_stale(db: &Mutex<Connection>, git: &dyn TriageGit, root: &Path, clock: &Clock) {
    let stale = db
        .lock()
        .map_err(|e| e.to_string())
        .and_then(|db| claim_stale(&db, root, clock));
    match stale {
        Ok(stale) => {
            for removal in stale {
                let removed = remove(git, root, &removal);
                if let Ok(db) = db.lock() {
                    if let Err(error) = finish_cleanup(&db, &removal, removed) {
                        eprintln!("[triage] Could not record a cleanup: {error}");
                    }
                }
            }
        }
        Err(error) => eprintln!("[triage] Could not read stale triage worktrees: {error}"),
    }
}

// ── Reading them ────────────────────────────────────────────────────────

/// One triage, as its Inbox entry shows it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct TriageBrief {
    pub id: String,
    /// running, no_issue, issue or inconclusive.
    pub status: String,
    /// ISSUE or NO_ISSUE, when the reply gave one.
    pub verdict: Option<String>,
    pub reason: Option<String>,
    pub question: Option<String>,
    pub summary: Option<String>,
    pub automatic: bool,
    pub started_at: String,
    pub ended_at: Option<String>,
    /// Its Inbox entry was posted.
    pub in_inbox: bool,
    /// The workstream an old triage was opened in, while that exists.
    pub workstream_id: Option<String>,
}

/// An Issue found / Triage inconclusive entry in the Inbox.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct TriageEntry {
    #[serde(flatten)]
    pub brief: TriageBrief,
    pub pipeline_id: String,
    pub pipeline_name: String,
    pub session_id: String,
    pub is_read: bool,
    /// The report (or runs) it triaged.
    pub report: PipelineDigest,
    /// The ADO pipeline watch thread it ran in, while that exists: Fix in a
    /// new workstream branches off from it, Open thread opens it.
    pub thread_id: Option<String>,
}

const BRIEF: &str = "t.id, t.status, t.verdict, t.reason, t.question, t.summary, t.automatic, t.started_at, t.ended_at,
    t.in_inbox, ws.id";

fn brief(r: &rusqlite::Row) -> rusqlite::Result<TriageBrief> {
    Ok(TriageBrief {
        id: r.get(0)?,
        status: r.get(1)?,
        verdict: r.get(2)?,
        reason: r.get(3)?,
        question: r.get(4)?,
        summary: r.get(5)?,
        automatic: r.get(6)?,
        started_at: r.get(7)?,
        ended_at: r.get(8)?,
        in_inbox: r.get(9)?,
        workstream_id: r.get(10)?,
    })
}

/// Every triage Inbox entry, newest first.
pub fn entries(db: &Connection) -> Result<Vec<TriageEntry>, String> {
    let mut stmt = db
        .prepare(&format!(
            "SELECT {BRIEF}, t.watch_id, COALESCE(w.name, json_extract(t.report_json, '$.pipeline_name'), ''),
            t.session_id, t.is_read, t.report_json, th.id
            FROM pipeline_triages t LEFT JOIN ado_pipelines w ON w.id=t.watch_id
            LEFT JOIN workstreams ws ON ws.id=t.workstream_id
            LEFT JOIN workstreams th ON th.id=t.thread_id
            WHERE t.in_inbox=1 ORDER BY julianday(COALESCE(t.ended_at, t.started_at)) DESC, t.rowid DESC"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                brief(r)?,
                r.get::<_, String>(11)?,
                r.get::<_, String>(12)?,
                r.get::<_, String>(13)?,
                r.get::<_, bool>(14)?,
                r.get::<_, String>(15)?,
                r.get::<_, Option<String>>(16)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    // An entry whose report can't be read is left out rather than hiding the rest.
    Ok(rows
        .into_iter()
        .filter_map(
            |(brief, pipeline_id, pipeline_name, session_id, is_read, json, thread_id)| {
                let report = serde_json::from_str(&json)
                    .inspect_err(|e| eprintln!("[triage] unreadable report of {}: {e}", brief.id))
                    .ok()?;
                Some(TriageEntry {
                    brief,
                    pipeline_id,
                    pipeline_name,
                    session_id,
                    is_read,
                    report,
                    thread_id,
                })
            },
        )
        .collect())
}

/// Sets a triage entry's read state; false when `id` isn't one.
pub fn set_read(db: &Connection, id: &str, is_read: bool) -> Result<bool, String> {
    db.execute(
        "UPDATE pipeline_triages SET is_read=?2 WHERE id=?1 AND in_inbox=1",
        params![id, is_read],
    )
    .map(|n| n > 0)
    .map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "pipeline_triage_tests.rs"]
mod tests;
