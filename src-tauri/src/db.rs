use rusqlite::Connection;
use std::path::{Path, PathBuf};

/// Resolves the workstreams DB path with the following precedence:
/// 1. `WORKSTREAMS_DB_PATH` env var (absolute or relative path)
/// 2. Debug builds → `<cwd>/.dev/workstreams-dev.db`
/// 3. Release builds → `<data_local_dir>/workstreams/workstreams.db`
///
/// Always isolates dev work from the production database.
///
/// Migration: builds prior to v0.2.0 stored the release DB at
/// `<data_local_dir>/copilot-desktop/copilot-desktop.db`. If the new
/// location doesn't exist yet but the old one does, we copy the .db /
/// .db-wal / .db-shm files into the new folder on first launch so the
/// upgrade is transparent. The original is left in place as a backup.
pub fn resolve_db_path() -> PathBuf {
    if let Ok(p) = std::env::var("WORKSTREAMS_DB_PATH") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    if cfg!(debug_assertions) {
        return std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(".dev")
            .join("workstreams-dev.db");
    }
    let new_path = dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("workstreams")
        .join("workstreams.db");
    migrate_legacy_db_if_present(&new_path);
    new_path
}

/// One-shot copy from the pre-v0.2.0 `copilot-desktop/copilot-desktop.db`
/// location to `workstreams/workstreams.db`. Runs only when the new
/// location is missing and the legacy one exists. Best-effort: copy
/// failures fall through and the caller will simply open an empty DB
/// at the new path (so a corrupted legacy file can never block boot).
fn migrate_legacy_db_if_present(new_path: &Path) {
    if new_path.exists() {
        return;
    }
    let legacy_dir = match dirs::data_local_dir() {
        Some(d) => d.join("copilot-desktop"),
        None => return,
    };
    let legacy_db = legacy_dir.join("copilot-desktop.db");
    if !legacy_db.exists() {
        return;
    }
    let new_dir = match new_path.parent() {
        Some(d) => d,
        None => return,
    };
    if let Err(e) = std::fs::create_dir_all(new_dir) {
        eprintln!(
            "[workstreams] migrate: could not create {}: {e}",
            new_dir.display()
        );
        return;
    }
    let copy = |from_name: &str, to_name: &str| {
        let from = legacy_dir.join(from_name);
        if !from.exists() {
            return;
        }
        let to = new_dir.join(to_name);
        if let Err(e) = std::fs::copy(&from, &to) {
            eprintln!(
                "[workstreams] migrate: copy {} -> {} failed: {e}",
                from.display(),
                to.display()
            );
        } else {
            eprintln!(
                "[workstreams] migrated {} -> {}",
                from.display(),
                to.display()
            );
        }
    };
    copy("copilot-desktop.db", "workstreams.db");
    copy("copilot-desktop.db-wal", "workstreams.db-wal");
    copy("copilot-desktop.db-shm", "workstreams.db-shm");
}

/// Initialize the database schema. Creates all tables if they don't exist.
pub fn init_db(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("PRAGMA journal_mode=WAL;")?;
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            directory TEXT NOT NULL,
            git_remote TEXT,
            color TEXT NOT NULL DEFAULT '#89b4fa',
            copilot_command TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS workstreams (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT,
            directory TEXT,
            git_repo TEXT,
            git_branch TEXT,
            status TEXT NOT NULL DEFAULT 'active',
            project_id TEXT REFERENCES projects(id),
            workstream_type TEXT NOT NULL DEFAULT 'standalone',
            worktree_branch TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS workstream_layouts (
            workstream_id TEXT PRIMARY KEY REFERENCES workstreams(id) ON DELETE CASCADE,
            layout_mode TEXT NOT NULL DEFAULT 'adaptive',
            focused_tile_id TEXT,
            fullscreen_tile_id TEXT,
            tile_order_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tiles (
            id TEXT PRIMARY KEY,
            workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
            tile_type TEXT NOT NULL,
            title TEXT,
            config_json TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS terminal_scrollback (
            tile_id TEXT PRIMARY KEY REFERENCES tiles(id) ON DELETE CASCADE,
            scrollback_blob BLOB,
            encoding TEXT NOT NULL DEFAULT 'plain',
            saved_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT
        );

        CREATE TABLE IF NOT EXISTS visual_proofs (
            todo_id TEXT PRIMARY KEY,
            feature_id TEXT NOT NULL,
            screenshot_path TEXT NOT NULL,
            console_error_count INTEGER NOT NULL DEFAULT 0,
            captured_at TEXT NOT NULL
        );

        -- Every named command that ran, whoever ran it. One table, because the
        -- interesting question -- do agents drive the app differently from
        -- people? -- is unanswerable if the two are recorded separately.
        --
        -- Never stores free text: command ids and structured parameters only,
        -- no prompts, file contents or terminal output.
        CREATE TABLE IF NOT EXISTS command_log (
            id TEXT PRIMARY KEY,
            command TEXT NOT NULL,
            actor TEXT NOT NULL,
            workstream_id TEXT,
            params_json TEXT NOT NULL DEFAULT '{}',
            outcome TEXT NOT NULL,
            error_code TEXT,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );

        -- An agent-recommended reading order for one diff of a workstream
        -- (ADR 032). Latest only: one row per (workstream, mode, target).
        -- `target` is the Custom branch target, or '' for the other modes.
        -- The fingerprints are computed by the app at save time, never taken
        -- from the agent, so they always describe the diff git really showed.
        CREATE TABLE IF NOT EXISTS diff_orders (
            workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
            mode TEXT NOT NULL,
            target TEXT NOT NULL DEFAULT '',
            paths_json TEXT NOT NULL,
            -- Sorted (path, status) pairs: changes when a file joins or leaves.
            file_set_fingerprint TEXT NOT NULL,
            -- Both sides of every file: changes on any edit.
            content_fingerprint TEXT NOT NULL,
            saved_at TEXT NOT NULL,
            PRIMARY KEY (workstream_id, mode, target)
        );

        -- Diagram tile boards (ADR 043): the scene (Excalidraw elements and
        -- image files) lives here, not in the workstream folder, until the
        -- user saves a board to a file. Deleting the tile deletes its boards.
        CREATE TABLE IF NOT EXISTS diagram_boards (
            id TEXT PRIMARY KEY,
            tile_id TEXT NOT NULL REFERENCES tiles(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            position INTEGER NOT NULL DEFAULT 0,
            scene_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS diagram_boards_tile_idx ON diagram_boards (tile_id);
        -- Pair Pilot design boards (ADR 062): Notes (Markdown) and Sketch
        -- (Excalidraw scene) boards per canonical workspace folder, never in
        -- the folder itself. The id is immutable; names are unique per folder
        -- regardless of case (name_key). Times are ms epoch.
        CREATE TABLE IF NOT EXISTS pair_boards (
            id TEXT PRIMARY KEY,
            workspace TEXT NOT NULL,
            name TEXT NOT NULL,
            name_key TEXT NOT NULL,
            type TEXT NOT NULL CHECK (type IN ('notes', 'sketch')),
            content TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE (workspace, name_key)
        );
        -- Mermaid an agent asked to add to a board, waiting for the open tile to
        -- convert it into shapes (only the browser can). Applied ones are
        -- deleted; failed ones keep the parse error for the agent.
        CREATE TABLE IF NOT EXISTS diagram_additions (
            id TEXT PRIMARY KEY,
            board_id TEXT NOT NULL REFERENCES diagram_boards(id) ON DELETE CASCADE,
            mermaid TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            error TEXT,
            created_at TEXT NOT NULL
        );

        -- Copilot sessions the phone companion started (ADR 033), keyed by tile.
        -- Only these may send messages to the phone. Times are ms epoch.
        CREATE TABLE IF NOT EXISTS companion_sessions (
            tile_id TEXT PRIMARY KEY,
            workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
            request_id TEXT NOT NULL,
            prompt TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        -- What their agents sent back. `seq` keeps send order within a millisecond.
        CREATE TABLE IF NOT EXISTS companion_messages (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT NOT NULL UNIQUE,
            tile_id TEXT NOT NULL REFERENCES companion_sessions(tile_id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS companion_messages_tile_idx ON companion_messages (tile_id, at);
        -- Every agent send to the phone, for the 20/hour cap per tile (ADR 044).
        -- No foreign key: replacing or pruning a thread must not reset the count.
        CREATE TABLE IF NOT EXISTS companion_send_log (
            tile_id TEXT NOT NULL,
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS companion_send_log_tile_idx ON companion_send_log (tile_id, at);
        -- Processes (by token key) still running a session their tile was
        -- re-linked away from: they may not message the phone (ADR 044).
        CREATE TABLE IF NOT EXISTS companion_barred_processes (
            tile_id TEXT NOT NULL,
            process_key TEXT NOT NULL,
            PRIMARY KEY (tile_id, process_key)
        );

        -- The PR poller's state per repository: which account and ADO source
        -- it last polled as (events are listed for those), when, and its last
        -- error. Which repos are polled is the PR reviews threads' business
        -- (monitors as pipelines); pr_inbox_config held it before.
        CREATE TABLE IF NOT EXISTS pr_inbox_state (
            project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
            current_identity TEXT,
            current_source TEXT,
            last_checked TEXT,
            error TEXT
        );
        CREATE TABLE IF NOT EXISTS pr_inbox_baselines (
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            source TEXT NOT NULL,
            identity TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'reviewer',
            PRIMARY KEY (project_id, source, identity, role)
        );
        CREATE TABLE IF NOT EXISTS pr_inbox_seen (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            source TEXT NOT NULL,
            identity TEXT NOT NULL,
            pr_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            author TEXT NOT NULL,
            url TEXT NOT NULL,
            notified INTEGER NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0,
            discovered_at TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'reviewer',
            pr_status TEXT NOT NULL DEFAULT 'active',
            deep_synced INTEGER NOT NULL DEFAULT 0,
            comment_watermark TEXT NOT NULL DEFAULT '',
            votes_json TEXT NOT NULL DEFAULT '{}',
            policies_json TEXT NOT NULL DEFAULT '{}',
            UNIQUE(project_id, source, identity, pr_id)
        );
        -- One row per *notification*, where pr_inbox_seen holds one row per
        -- watched PR. A single PR now produces a stream (assigned, comments,
        -- votes, build gates, closure) rather than the single arrival event the
        -- inbox started with, so read state cannot live on the PR row.
        CREATE TABLE IF NOT EXISTS pr_inbox_events (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            source TEXT NOT NULL,
            identity TEXT NOT NULL,
            pr_id INTEGER NOT NULL,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            author TEXT NOT NULL,
            summary TEXT NOT NULL,
            url TEXT NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            dedupe_key TEXT NOT NULL,
            UNIQUE(project_id, source, identity, pr_id, kind, dedupe_key)
        );
        CREATE INDEX IF NOT EXISTS pr_inbox_events_unread_idx ON pr_inbox_events (is_read);
        -- (The ADO poller's state per pipeline, ado_pipelines, is made below:
        -- on a database from before monitor threads it is pipeline_watches
        -- until monitor_migration renames it.)
        -- One row per notification: a run reaching a result the mode watches.
        -- Unique on (pipeline, run, result), so a retried run that changes
        -- result notifies once more and never twice.
        -- One investigation workstream per failed pipeline run (ADR 038).
        -- session_started = 0 until the app has started its Copilot session.
        -- Messages agents send to the Inbox (ADR 041).
        CREATE TABLE IF NOT EXISTS agent_messages (
            id TEXT PRIMARY KEY,
            workstream_id TEXT NOT NULL,
            workstream_name TEXT NOT NULL,
            tile_id TEXT NOT NULL,
            level TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS agent_messages_tile_idx ON agent_messages (tile_id, created_at);
        -- Expired Inbox entries, so pollers don't report them again (ADR 041).
        CREATE TABLE IF NOT EXISTS inbox_tombstones (
            key TEXT PRIMARY KEY,
            expired_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS pipeline_investigations (
            event_id TEXT PRIMARY KEY,
            workstream_id TEXT NOT NULL,
            prompt TEXT NOT NULL,
            session_started INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS pipeline_events (
            id TEXT PRIMARY KEY,
            watch_id TEXT NOT NULL REFERENCES ado_pipelines(id) ON DELETE CASCADE,
            run_id INTEGER NOT NULL,
            run_number TEXT NOT NULL,
            result TEXT NOT NULL,
            branch TEXT NOT NULL,
            trigger_label TEXT NOT NULL,
            finished_at TEXT NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            UNIQUE(watch_id, run_id, result)
        );

        -- Runs kept for failure reports (ADR 045, ADR 067), once per pipeline
        -- however many threads report on it, while one of them hasn't reported
        -- them yet or a report lists them. step_state: none (not failed),
        -- pending (a timeline fetch is due), fetched, not_fetched (over the
        -- daily cap). (A database from before monitor threads also has
        -- digest_id here until monitor_migration moves it.)
        CREATE TABLE IF NOT EXISTS pipeline_digest_runs (
            watch_id TEXT NOT NULL,
            run_id INTEGER NOT NULL,
            run_number TEXT NOT NULL,
            result TEXT NOT NULL,
            branch TEXT NOT NULL,
            trigger_label TEXT NOT NULL,
            finished_at TEXT NOT NULL,
            commit_sha TEXT NOT NULL DEFAULT '',
            step TEXT,
            step_state TEXT NOT NULL DEFAULT 'none',
            fetch_day TEXT,
            seen_at TEXT NOT NULL,
            PRIMARY KEY (watch_id, run_id)
        );
        -- The runs each report lists, as they were when it was made: a retry
        -- changes the kept run above, never a report. Only a step still being
        -- fetched then is filled in, once.
        CREATE TABLE IF NOT EXISTS pipeline_digest_members (
            digest_id TEXT NOT NULL,
            watch_id TEXT NOT NULL,
            run_id INTEGER NOT NULL,
            run_number TEXT NOT NULL,
            result TEXT NOT NULL,
            branch TEXT NOT NULL,
            trigger_label TEXT NOT NULL,
            finished_at TEXT NOT NULL,
            commit_sha TEXT NOT NULL DEFAULT '',
            step TEXT,
            step_state TEXT NOT NULL DEFAULT 'none',
            PRIMARY KEY (digest_id, run_id)
        );
        CREATE INDEX IF NOT EXISTS pipeline_digest_members_run_idx ON pipeline_digest_members (watch_id, run_id);
        -- The runs each thread has reported or passed over, so it never reports
        -- one twice. A row goes once ado_watchers.since has moved past its run.
        CREATE TABLE IF NOT EXISTS ado_report_consumed (
            workstream_id TEXT NOT NULL,
            run_id INTEGER NOT NULL,
            finished_at TEXT NOT NULL,
            PRIMARY KEY (workstream_id, run_id)
        );
        -- When Mute all was on (ADR 045): a PR event with a time inside one
        -- is dropped even if first seen after unmuting.
        CREATE TABLE IF NOT EXISTS inbox_mute_intervals (
            start TEXT NOT NULL,
            end TEXT NOT NULL
        );
        -- Runs whose failing step was asked of ADO, per pipeline per local day
        -- (ADR 045): at most 20 distinct runs a day, retries included.
        CREATE TABLE IF NOT EXISTS pipeline_step_requests (
            watch_id TEXT NOT NULL,
            run_id INTEGER NOT NULL,
            day TEXT NOT NULL,
            PRIMARY KEY (watch_id, run_id, day)
        );
        -- One Inbox entry per failing Daily-failures pipeline per digest (ADR 045).
        CREATE TABLE IF NOT EXISTS pipeline_digests (
            id TEXT PRIMARY KEY,
            watch_id TEXT NOT NULL,
            window_start TEXT NOT NULL,
            window_end TEXT NOT NULL,
            total INTEGER NOT NULL,
            failed INTEGER NOT NULL,
            newest_result TEXT NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0,
            auto_pending INTEGER NOT NULL DEFAULT 0,
            auto_requested_at TEXT,
            created_at TEXT NOT NULL
        );

        -- Headless triages of a pipeline's failures (ADR 047): the report (or
        -- run) they triage, the session, the hidden worktree they ran in, and
        -- the verdict. status: running, no_issue, issue or inconclusive.
        -- in_inbox: an Issue found / Triage inconclusive entry was posted.
        CREATE TABLE IF NOT EXISTS pipeline_triages (
            id TEXT PRIMARY KEY,
            watch_id TEXT NOT NULL,
            source TEXT NOT NULL,
            automatic INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'running',
            verdict TEXT,
            reason TEXT,
            question TEXT,
            summary TEXT,
            session_id TEXT NOT NULL,
            prompt TEXT,
            report_json TEXT NOT NULL,
            repo_dir TEXT,
            project_id TEXT,
            cwd TEXT,
            worktree_path TEXT,
            branch TEXT,
            worktree_removed INTEGER NOT NULL DEFAULT 0,
            cleanup_claimed INTEGER NOT NULL DEFAULT 0,
            workstream_id TEXT,
            events_path TEXT,
            in_inbox INTEGER NOT NULL DEFAULT 0,
            is_read INTEGER NOT NULL DEFAULT 0,
            started_at TEXT NOT NULL,
            ended_at TEXT
        );
        CREATE INDEX IF NOT EXISTS pipeline_triages_watch_idx ON pipeline_triages (watch_id, started_at);

        -- Sync server monitoring (ADR 040): 24 hours of checks, the open
        -- problems, and a week of alert events for the Inbox.
        CREATE TABLE IF NOT EXISTS sync_checks (
            at INTEGER PRIMARY KEY,
            reachable INTEGER NOT NULL,
            latency_ms INTEGER NOT NULL,
            error TEXT,
            vitals TEXT,
            vitals_error TEXT
        );
        CREATE TABLE IF NOT EXISTS sync_problems (
            kind TEXT PRIMARY KEY,
            severity TEXT NOT NULL,
            started_at INTEGER NOT NULL,
            message TEXT NOT NULL,
            hint TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_events (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            event TEXT NOT NULL,
            at INTEGER NOT NULL,
            message TEXT NOT NULL,
            hint TEXT NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0
        );

        -- Topics (ADR 063): what you keep caring about. Every workstream is in
        -- exactly one; a one-off is a topic with one workstream.
        CREATE TABLE IF NOT EXISTS topics (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            default_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            auto_remember INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS tags (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS tags_name_unique ON tags (lower(name));
        CREATE TABLE IF NOT EXISTS topic_tags (
            topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
            tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
            PRIMARY KEY (topic_id, tag_id)
        );
        CREATE TABLE IF NOT EXISTS topic_repos (
            topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            PRIMARY KEY (topic_id, project_id)
        );
        CREATE TABLE IF NOT EXISTS topic_links (
            id TEXT PRIMARY KEY,
            topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            url TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        -- What was learned, append-only: the triggers below refuse every change
        -- except erasing an entry's text. The author has no foreign key, since
        -- an entry outlives the workstream that wrote it.
        CREATE TABLE IF NOT EXISTS topic_log (
            topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
            number INTEGER NOT NULL,
            text TEXT,
            replaces INTEGER,
            author_workstream_id TEXT,
            author_name TEXT,
            created_at TEXT NOT NULL,
            erased_at TEXT,
            PRIMARY KEY (topic_id, number)
        );
        -- The first message of a session, until its agent has it: handed over
        -- once, by whatever starts its process, and again if that process ended
        -- before reading it (ADR 063). `claim` names one attempt, `session_id` the
        -- session it goes to and `history` how long that was before.
        -- `ask_id` is the request it carries, if any: cancelling that cancels it.
        CREATE TABLE IF NOT EXISTS start_prompts (
            tile_id TEXT PRIMARY KEY REFERENCES tiles(id) ON DELETE CASCADE,
            prompt TEXT NOT NULL,
            claim INTEGER,
            pid INTEGER,
            session_id TEXT,
            history INTEGER NOT NULL DEFAULT 0,
            ask_id TEXT,
            created_at TEXT NOT NULL
        );
        -- The background review of a PR (ADR 069), one per Pair Pilot tile.
        -- `tour_ended`: only then may its findings be read, and a notice says
        -- when they are ready.
        CREATE TABLE IF NOT EXISTS pr_reviews (
            tile_id TEXT PRIMARY KEY REFERENCES tiles(id) ON DELETE CASCADE,
            run_id TEXT NOT NULL,
            pr_id INTEGER NOT NULL,
            status TEXT NOT NULL,
            findings_json TEXT NOT NULL DEFAULT '[]',
            error TEXT,
            tour_ended INTEGER NOT NULL DEFAULT 0,
            started_at TEXT NOT NULL,
            ended_at TEXT
        );
        -- Things under way between you and a session's agent: writing a brief
        -- for a new workstream, copying a conversation, proposing what to keep
        -- on Finish. A row goes when it is done, so it survives a restart.
        CREATE TABLE IF NOT EXISTS agent_asks (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
            tile_id TEXT,
            status TEXT NOT NULL,
            data_json TEXT NOT NULL DEFAULT '{}',
            error TEXT,
            created_at TEXT NOT NULL
        );
        -- `INSERT OR REPLACE` deletes the old row without the delete trigger.
        CREATE TRIGGER IF NOT EXISTS topic_log_no_replace BEFORE INSERT ON topic_log
        WHEN EXISTS (SELECT 1 FROM topic_log WHERE topic_id = NEW.topic_id AND number = NEW.number)
        BEGIN SELECT RAISE(ABORT, 'the topic log is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS topic_log_no_delete BEFORE DELETE ON topic_log
        BEGIN SELECT RAISE(ABORT, 'the topic log is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS topic_log_no_update BEFORE UPDATE ON topic_log
        WHEN NOT (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL AND NEW.text IS NULL
            AND NEW.topic_id = OLD.topic_id AND NEW.number = OLD.number
            AND NEW.replaces IS OLD.replaces AND NEW.created_at = OLD.created_at
            AND NEW.author_workstream_id IS OLD.author_workstream_id
            AND NEW.author_name IS OLD.author_name)
        BEGIN SELECT RAISE(ABORT, 'the topic log is append-only'); END;

        CREATE INDEX IF NOT EXISTS command_log_created_idx ON command_log (created_at);
        CREATE INDEX IF NOT EXISTS command_log_command_idx ON command_log (command);
        ",
    )?;

    // Migrations: add columns that may be missing from older schemas
    let migrations = [
        "ALTER TABLE workstreams ADD COLUMN project_id TEXT REFERENCES projects(id)",
        "ALTER TABLE workstreams ADD COLUMN workstream_type TEXT NOT NULL DEFAULT 'standalone'",
        "ALTER TABLE workstreams ADD COLUMN worktree_branch TEXT",
        "ALTER TABLE projects ADD COLUMN copilot_command TEXT",
        // Archived repositories remain available for existing workstreams and
        // can be restored later; ordinary repo lists hide them by default.
        "ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
        // Which Copilot session created this workstream, when one did. An agent
        // may act on its own workstream and ones it created, and that second
        // clause is unenforceable without a record of who created what. NULL
        // means "a human made this in the UI", which is the common case and not
        // an error.
        "ALTER TABLE workstreams ADD COLUMN created_by_session TEXT",
        // Diagram additions beyond Mermaid (ADR 048): `prompt_image` (a
        // generation the tile runs) and `image` (a picture an agent placed),
        // with their details as JSON.
        "ALTER TABLE diagram_additions ADD COLUMN kind TEXT NOT NULL DEFAULT 'mermaid'",
        "ALTER TABLE diagram_additions ADD COLUMN payload TEXT",
        // Whether a phone session's tile may still message the phone (ADR 033).
        // Cleared when the tile is re-linked to another Copilot session, which
        // must not inherit the phone's permission; its history stays.
        "ALTER TABLE companion_sessions ADD COLUMN can_send INTEGER NOT NULL DEFAULT 1",
        // Whether this workstream was open when the app last closed.
        //
        // "Loaded" was runtime-only state (a key in React's wsStates map), so
        // every launch started from an empty desk and the workstreams that
        // represent in-progress work had to be reopened by hand. It is
        // persisted here because the loaded set *is* how the user tracks what
        // they are working on.
        //
        // This records the set, not the processes: restoring it marks the rows
        // as loaded, and their tiles still mount lazily on first visit. Booting
        // 23 workstreams' worth of terminals and Copilot sessions at once is
        // not what "leave my desk as I left it" should cost.
        "ALTER TABLE workstreams ADD COLUMN is_loaded INTEGER NOT NULL DEFAULT 0",
        // Topics (ADR 063): the topic a workstream is in (triggers fill it, so it
        // is only NULL inside an insert), the workstream it was started from,
        // and what it achieved, kept when it is finished.
        "ALTER TABLE workstreams ADD COLUMN topic_id TEXT REFERENCES topics(id)",
        "ALTER TABLE workstreams ADD COLUMN parent_id TEXT",
        "ALTER TABLE workstreams ADD COLUMN parent_session_id TEXT",
        "ALTER TABLE workstreams ADD COLUMN outcome TEXT",
        // The PR inbox grew from "notify me when I am assigned a review" into a
        // per-PR event stream. Older databases predate every column below.
        // (pr_inbox_config is only there until monitor_migration moves it.)
        "ALTER TABLE pr_inbox_config ADD COLUMN watch_mode TEXT NOT NULL DEFAULT 'reviewer'",
        "ALTER TABLE pr_inbox_seen ADD COLUMN role TEXT NOT NULL DEFAULT 'reviewer'",
        "ALTER TABLE pr_inbox_seen ADD COLUMN pr_status TEXT NOT NULL DEFAULT 'active'",
        "ALTER TABLE pr_inbox_seen ADD COLUMN deep_synced INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE pr_inbox_seen ADD COLUMN comment_watermark TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE pr_inbox_seen ADD COLUMN votes_json TEXT NOT NULL DEFAULT '{}'",
        "ALTER TABLE pr_inbox_seen ADD COLUMN policies_json TEXT NOT NULL DEFAULT '{}'",
        // When a PR was last seen, and last had its detail read (ADR 045): a
        // transition without a time is re-baselined when these predate a mute's end.
        "ALTER TABLE pr_inbox_seen ADD COLUMN last_seen TEXT",
        // Whether a finished workstream's brief is kept without asking (ADR 063).
        "ALTER TABLE topics ADD COLUMN auto_remember INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE pr_inbox_seen ADD COLUMN last_deep TEXT",
        // What a mute rule matches an event on (ADR 036).
        "ALTER TABLE pr_inbox_events ADD COLUMN subject TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE pr_inbox_events ADD COLUMN outcome TEXT NOT NULL DEFAULT ''",
        // The repo ADO says a watched pipeline builds (JSON AdoRepoRef), and
        // the user's override: NULL = automatic, 'none', or a projects.id.
        "ALTER TABLE pipeline_watches ADD COLUMN ado_repo TEXT",
        "ALTER TABLE pipeline_watches ADD COLUMN repo_override TEXT",
        // Whether a pipeline without a stored repo has had its one definition
        // read, so one whose definition names none isn't asked every check.
        "ALTER TABLE pipeline_watches ADD COLUMN repo_backfilled INTEGER NOT NULL DEFAULT 0",
        // Whose runs notify (`default` or `all`), and the repo's default branch
        // as ADO reports it, read once for pipelines watched before this.
        "ALTER TABLE pipeline_watches ADD COLUMN branches TEXT NOT NULL DEFAULT 'default'",
        "ALTER TABLE pipeline_watches ADD COLUMN default_branch TEXT",
        "ALTER TABLE pipeline_watches ADD COLUMN default_branch_checked INTEGER NOT NULL DEFAULT 0",
        // How the default branch was read (pipeline_inbox::DEFAULT_BRANCH_VERSION):
        // 0 = from the pipeline definition, so each such watch is read again once,
        // from its repository.
        "ALTER TABLE pipeline_watches ADD COLUMN default_branch_version INTEGER NOT NULL DEFAULT 0",
        // Daily digest (ADR 045): when the pipeline's current digest window
        // started (its last digest, or entering Daily failures), and whether a
        // digest also starts an investigation.
        "ALTER TABLE pipeline_watches ADD COLUMN digest_since TEXT",
        "ALTER TABLE pipeline_watches ADD COLUMN auto_investigate TEXT NOT NULL DEFAULT 'off'",
        // Failure reports (ADR 047): a pipeline's own schedule (`hours:N`,
        // `days:N@HH:MM`, `weekly:mon,thu@HH:MM`), and whether a due report
        // with failures is triaged headlessly first (`off` or `on`).
        "ALTER TABLE pipeline_watches ADD COLUMN report_schedule TEXT",
        "ALTER TABLE pipeline_watches ADD COLUMN triage TEXT NOT NULL DEFAULT 'off'",
        // How far back the poller knows every run of a Failure-report
        // pipeline, as of which check: a window is reported only once a check
        // after its slot reached its start (ADR 047).
        "ALTER TABLE pipeline_watches ADD COLUMN covered_back_to TEXT",
        "ALTER TABLE pipeline_watches ADD COLUMN covered_at TEXT",
        // A report that went to a triage instead of the Inbox (ADR 047).
        "ALTER TABLE pipeline_digests ADD COLUMN triage_id TEXT",
        // A triage worktree claimed for cleanup: an open meanwhile doesn't attach it.
        "ALTER TABLE pipeline_triages ADD COLUMN cleanup_claimed INTEGER NOT NULL DEFAULT 0",
        // The ADO pipeline a triage is of, so one runs per pipeline whatever its watch.
        "ALTER TABLE pipeline_triages ADD COLUMN ado_organization TEXT",
        "ALTER TABLE pipeline_triages ADD COLUMN ado_project TEXT",
        "ALTER TABLE pipeline_triages ADD COLUMN ado_definition INTEGER",
        "UPDATE pipeline_triages SET ado_organization=(SELECT organization FROM pipeline_watches w WHERE w.id=watch_id),
            ado_project=(SELECT project_id FROM pipeline_watches w WHERE w.id=watch_id),
            ado_definition=(SELECT definition_id FROM pipeline_watches w WHERE w.id=watch_id)
        WHERE ado_definition IS NULL",
        // Investigations of a whole digest (ADR 045): the pipeline, whether the
        // digest started it by itself, and follow-up prompts for an existing one.
        "ALTER TABLE pipeline_investigations ADD COLUMN watch_id TEXT",
        "ALTER TABLE pipeline_investigations ADD COLUMN auto INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE pipeline_investigations ADD COLUMN followup INTEGER NOT NULL DEFAULT 0",
        // The session a follow-up is for: sent only if the tile still runs it.
        "ALTER TABLE pipeline_investigations ADD COLUMN expected_session TEXT",
        "ALTER TABLE pipeline_investigations ADD COLUMN expected_tile TEXT",
        "ALTER TABLE pipeline_investigations ADD COLUMN reservation TEXT",
        // When a digest asked to start its investigation by itself: the rolling
        // 24-hour cap of auto-started investigations counts these.
        "ALTER TABLE pipeline_digests ADD COLUMN auto_requested_at TEXT",
        // The ADO pipeline watch thread a triage entry came from (monitors as
        // pipelines): its Fix in a new workstream and Open thread.
        "ALTER TABLE pipeline_triages ADD COLUMN thread_id TEXT",
    ];
    for sql in &migrations {
        // SQLite errors if column already exists — ignore that error
        let _ = conn.execute_batch(sql);
    }

    migrate_pr_inbox_events(conn)?;
    // A conversion to monitor threads an older build left half done starts over.
    if let Err(error) = crate::monitor_migration::undo_half_conversion(conn) {
        eprintln!("[monitors] couldn't restart converting the pipelines: {error}");
    }
    // Daily failures becomes Failure report, once (ADR 047); only a database
    // from before monitor threads still has pipeline watches to move.
    if table_exists(conn, "pipeline_watches") {
        match crate::pipeline_digest::migrate_daily_failures(conn) {
            Ok(0) => {}
            Ok(n) => {
                eprintln!(
                    "[pipeline-digest] moved {n} Daily-failures pipeline(s) to Failure report"
                )
            }
            Err(error) => eprintln!("[pipeline-digest] couldn't migrate Daily failures: {error}"),
        }
    }
    // The ADO poller's state per watched pipeline (monitors as pipelines):
    // which ADO pipeline (`subject`, as its threads name it), the last run
    // seen, the quiet period (`notify_after`: runs that finished before it
    // never notify) and how far back its runs are known. Which
    // pipelines are watched, and how, is the ADO pipeline watch threads'
    // business.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS ado_pipelines (
            id TEXT PRIMARY KEY,
            organization TEXT NOT NULL,
            project_id TEXT NOT NULL,
            project_name TEXT NOT NULL,
            definition_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            notify_after TEXT NOT NULL,
            last_run_id INTEGER,
            last_run_number TEXT,
            last_result TEXT,
            last_finished_at TEXT,
            last_checked TEXT,
            error TEXT,
            ado_repo TEXT,
            repo_backfilled INTEGER NOT NULL DEFAULT 0,
            default_branch TEXT,
            default_branch_checked INTEGER NOT NULL DEFAULT 0,
            default_branch_version INTEGER NOT NULL DEFAULT 0,
            covered_back_to TEXT,
            covered_at TEXT,
            subject TEXT,
            UNIQUE(organization COLLATE NOCASE, project_id COLLATE NOCASE, definition_id)
        );",
    )?;
    if let Err(error) = crate::monitor_migration::settle_subjects(conn) {
        eprintln!("[monitors] couldn't settle the pipelines' subjects: {error}");
    }
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS ado_pipelines_subject_idx ON ado_pipelines (subject);",
    )?;
    // Each ADO pipeline watch thread as the poller last saw it: its mode and
    // branches (`config_key`), since when it takes runs (`since`, reset when
    // they change or it is resumed), so it never replays older runs, and for a
    // failure-report thread when its open window started (`report_since`).
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS ado_watchers (
            workstream_id TEXT PRIMARY KEY,
            subject TEXT NOT NULL,
            config_key TEXT NOT NULL,
            since TEXT NOT NULL,
            report_since TEXT
        );",
    )?;
    // Each PR reviews thread that watches, and since when it takes events of
    // each role (`pr_inbox::watch_changed`).
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS pr_watchers (
            workstream_id TEXT PRIMARY KEY REFERENCES workstreams(id) ON DELETE CASCADE,
            project_id TEXT NOT NULL,
            mode TEXT NOT NULL,
            reviewer_since TEXT,
            author_since TEXT
        );",
    )?;
    // A table from before reports were per thread; it errors when it is there.
    let _ = conn.execute_batch("ALTER TABLE ado_watchers ADD COLUMN report_since TEXT");
    crate::pr_inbox::backfill_mute_keys(conn)?;

    crate::topics::migrate(conn)?;
    crate::pipelines::init_schema(conn)?;
    // A Pipeline thread's monitor events (monitors as pipelines): queued,
    // taken by a run, or skipped with why; one per dedup key per thread.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS monitor_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE,
            source TEXT NOT NULL,
            subject TEXT NOT NULL,
            dedup_key TEXT NOT NULL,
            title TEXT NOT NULL,
            payload_json TEXT NOT NULL DEFAULT '{}',
            received_at INTEGER NOT NULL,
            run_id TEXT,
            run_started_at INTEGER,
            skipped TEXT,
            UNIQUE (workstream_id, dedup_key)
        );
        CREATE INDEX IF NOT EXISTS monitor_events_queue_idx ON monitor_events (workstream_id, run_id, skipped);",
    )?;
    // Feature runs, Periodic sessions and goal loops became pipelines (ADR 064).
    match crate::pipelines::retire_old_runs(conn) {
        Ok(Some(backup)) => eprintln!("[pipeline] retired the old run tables; backup at {backup}"),
        Ok(None) => {}
        Err(error) => eprintln!("[pipeline] kept the old run tables: {error}"),
    }
    // Tasks, Code Review, Code Walkthrough, Learning packs, Workbench and the
    // old viewer tiles were removed (ADR 066). After the topics migration,
    // which still reads `work_lanes` on a database it has not migrated yet.
    match retire_unused_features(conn) {
        Ok(Some(backup)) => {
            eprintln!("[db] removed the retired features' tables; backup at {backup}")
        }
        Ok(None) => {}
        Err(error) => eprintln!("[db] kept the retired features' tables: {error}"),
    }
    // A database cleaned before the lane column went with its table.
    if let Err(error) = drop_dangling_lane_column(conn) {
        eprintln!("[db] couldn't drop workstreams.lane_id: {error}");
    }

    Ok(())
}

/// Drops `workstreams.lane_id` once `work_lanes` is gone: a foreign key to a
/// table that doesn't exist makes every insert into `workstreams` fail
/// ("no such table: main.work_lanes") while foreign keys are enforced.
pub fn drop_dangling_lane_column(conn: &Connection) -> Result<bool, String> {
    let has_column: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('workstreams') WHERE name = 'lane_id'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !has_column || table_exists(conn, "work_lanes") {
        return Ok(false);
    }
    conn.execute_batch("ALTER TABLE workstreams DROP COLUMN lane_id;")
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// Tables only the features removed in ADR 066 used, children first.
pub const RETIRED_TABLES: [&str; 10] = [
    "task_events",
    "task_labels",
    "subtasks",
    "tasks",
    "labels",
    "learning_jobs",
    "code_traces",
    "copilot_session_links",
    "workstream_pull_requests",
    "work_lanes",
];

/// Tile types removed in ADR 066.
pub const RETIRED_TILE_TYPES: [&str; 6] = [
    "code_review",
    "debug_walkthrough",
    "workbench",
    "code_viewer",
    "doc_viewer",
    "file_viewer",
];

fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1")
        .and_then(|mut s| s.exists([table]))
        .unwrap_or(false)
}

/// Removes what the features retired in ADR 066 left in the database: once,
/// when any of their tables is still there. A file database is copied next to
/// itself first (`<db>.before-cleanup.bak`, numbered when that exists) and
/// nothing is dropped if that fails. Their tiles go too, out of every layout,
/// and so do their settings (the devlog folder, the learning pairing).
/// `workstreams.lane_id` goes with `work_lanes`. Returns the backup's path,
/// when one was made.
pub fn retire_unused_features(conn: &Connection) -> Result<Option<String>, String> {
    let present: Vec<&str> = RETIRED_TABLES
        .iter()
        .copied()
        .filter(|t| table_exists(conn, t))
        .collect();
    if present.is_empty() {
        return Ok(None);
    }
    let file: String = conn
        .query_row(
            "SELECT file FROM pragma_database_list WHERE name = 'main'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let backup = if file.is_empty() {
        None
    } else {
        let mut path = format!("{file}.before-cleanup.bak");
        let mut n = 1;
        while Path::new(&path).exists() {
            n += 1;
            path = format!("{file}.before-cleanup-{n}.bak");
        }
        conn.execute("VACUUM INTO ?1", [&path])
            .map_err(|e| format!("couldn't back up the database to {path}: {e}"))?;
        Some(path)
    };
    let retired_types = RETIRED_TILE_TYPES
        .iter()
        .map(|t| format!("'{t}'"))
        .collect::<Vec<_>>()
        .join(", ");
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute_batch(&format!(
        "UPDATE workstream_layouts SET tile_order_json = (
             SELECT json_group_array(value) FROM (
                 SELECT j.value FROM json_each(workstream_layouts.tile_order_json) j
                 WHERE j.value NOT IN (SELECT id FROM tiles WHERE tile_type IN ({retired_types}))
                 ORDER BY j.key))
         WHERE json_valid(tile_order_json);
         UPDATE workstream_layouts SET focused_tile_id = NULL
         WHERE focused_tile_id IN (SELECT id FROM tiles WHERE tile_type IN ({retired_types}));
         UPDATE workstream_layouts SET fullscreen_tile_id = NULL
         WHERE fullscreen_tile_id IN (SELECT id FROM tiles WHERE tile_type IN ({retired_types}));
         DELETE FROM tiles WHERE tile_type IN ({retired_types});
         DELETE FROM settings WHERE key = 'app.devlog_directory' OR key LIKE 'learning.%';"
    ))
    .map_err(|e| e.to_string())?;
    for table in present {
        // Dropping `work_lanes` sets `workstreams.lane_id` to NULL (ON DELETE
        // SET NULL), which is what an unused column should hold.
        tx.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    drop_dangling_lane_column(conn)?;
    Ok(backup)
}

/// Carries a pre-event-stream inbox forward.
///
/// Two things cannot be expressed as `ALTER TABLE`. The baseline key gained a
/// `role`, so widening a repo from reviewer-only to authored starts a *fresh*
/// silent baseline instead of announcing every PR the user has ever opened; a
/// plain added column would keep the old three-column primary key and make the
/// second role unstorable. And the notifications themselves moved out of
/// `pr_inbox_seen` into `pr_inbox_events`, carrying their original ids so the
/// read state already on screen survives the upgrade.
fn migrate_pr_inbox_events(conn: &Connection) -> rusqlite::Result<()> {
    let keyed_by_role: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('pr_inbox_baselines') WHERE name='role'",
        [],
        |r| r.get(0),
    )?;
    if keyed_by_role == 0 {
        conn.execute_batch(
            "ALTER TABLE pr_inbox_baselines RENAME TO pr_inbox_baselines_old;
            CREATE TABLE pr_inbox_baselines (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                source TEXT NOT NULL,
                identity TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'reviewer',
                PRIMARY KEY (project_id, source, identity, role)
            );
            INSERT OR IGNORE INTO pr_inbox_baselines(project_id,source,identity,role)
                SELECT project_id, source, identity, 'reviewer' FROM pr_inbox_baselines_old;
            DROP TABLE pr_inbox_baselines_old;",
        )?;
    }
    // The old copy below took every notified PR, including ones you authored,
    // and showed them as "Assigned to you as reviewer". The poller gives its
    // events fresh ids, so a seen row's id marks one of those copies.
    conn.execute(
        "DELETE FROM pr_inbox_events WHERE kind='assigned'
        AND id IN (SELECT id FROM pr_inbox_seen WHERE role <> 'reviewer')",
        [],
    )?;
    // Once only: after read entries started to expire (ADR 041), re-running it
    // would bring an expired notification back, unread.
    let done: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM settings WHERE key='pr_inbox_events_migrated')",
        [],
        |r| r.get(0),
    )?;
    if done {
        return Ok(());
    }
    conn.execute(
        "INSERT OR IGNORE INTO pr_inbox_events
        (id,project_id,source,identity,pr_id,kind,title,author,summary,url,is_read,created_at,dedupe_key)
        SELECT id,project_id,source,identity,pr_id,'assigned',title,author,
            'Assigned to you as reviewer',url,is_read,discovered_at,''
        FROM pr_inbox_seen s WHERE notified=1 AND role='reviewer' AND NOT EXISTS (
            SELECT 1 FROM inbox_tombstones t WHERE t.key =
                'pr|'||s.project_id||'|'||s.source||'|'||s.identity||'|'||s.pr_id||'|assigned|')",
        [],
    )?;
    conn.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('pr_inbox_events_migrated', '1')",
        [],
    )?;
    Ok(())
}

/// Switches a Copilot session tile to a Pair Pilot tile or back, in place:
/// same id and position, new type and config (ADR 053).
pub fn switch_tile_type(
    conn: &Connection,
    tile_id: &str,
    to: &str,
    config_json: &str,
    now: &str,
) -> Result<(), String> {
    // A mode's main tile (ADR 064): any of the three becomes another.
    const MAIN: [&str; 3] = ["copilot_session", "pair_pilot", "pipeline"];
    if !MAIN.contains(&to) {
        return Err(format!("A tile can't be switched to {to}"));
    }
    let changed = conn
        .execute(
            "UPDATE tiles SET tile_type = ?1, config_json = ?2, updated_at = ?3
             WHERE id = ?4 AND tile_type IN ('copilot_session', 'pair_pilot', 'pipeline') AND tile_type <> ?1",
            (to, config_json, now, tile_id),
        )
        .map_err(|e| format!("DB error: {e}"))?;
    if changed == 0 {
        return Err(format!(
            "No Copilot session, Pair Pilot or Pipeline tile {tile_id} to switch to {to}"
        ));
    }
    Ok(())
}

/// Does `work` in full or not at all, inside the caller's transaction when
/// there is one (a savepoint, so these nest where `unchecked_transaction`
/// can't). What an error, or a panic, left half done is taken back.
pub fn atomic<T>(conn: &Connection, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    struct Undo<'a>(&'a Connection, bool);
    impl Drop for Undo<'_> {
        fn drop(&mut self) {
            if self.1 {
                let _ = self.0.execute_batch("ROLLBACK TO atomic; RELEASE atomic");
            }
        }
    }
    conn.execute_batch("SAVEPOINT atomic")
        .map_err(|e| e.to_string())?;
    let mut undo = Undo(conn, true);
    let done = work()?;
    conn.execute_batch("RELEASE atomic")
        .map_err(|e| e.to_string())?;
    undo.1 = false;
    Ok(done)
}

pub fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let conn = Connection::open(path)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    init_db(&conn)?;
    Ok(conn)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn your_own_prs_are_never_shown_as_review_assignments() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        init_db(&conn).unwrap();
        // A copy the old migration made of a PR you authored.
        conn.execute_batch(
            "INSERT INTO pr_inbox_seen (id,project_id,source,identity,pr_id,title,author,url,notified,is_read,discovered_at,role)
            VALUES ('mine','p','ado','me',7,'T','Me','u',1,0,'2026-11-06T00:00:00Z','author'),
                   ('review','p','ado','me',8,'T','Ana','u',1,0,'2026-11-06T00:00:00Z','reviewer');
            INSERT INTO pr_inbox_events (id,project_id,source,identity,pr_id,kind,title,author,summary,url,is_read,created_at,dedupe_key)
            VALUES ('mine','p','ado','me',7,'assigned','T','Me','Assigned to you as reviewer','u',0,'2026-11-06T00:00:00Z','');
            DELETE FROM settings WHERE key='pr_inbox_events_migrated';",
        )
        .unwrap();
        init_db(&conn).unwrap();
        let assigned: Vec<i64> = conn
            .prepare("SELECT pr_id FROM pr_inbox_events WHERE kind='assigned' ORDER BY pr_id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            assigned,
            vec![8],
            "only the PR you review; yours is removed and never copied"
        );
    }

    #[test]
    fn the_legacy_inbox_migration_never_brings_back_an_expired_assignment() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        init_db(&conn).unwrap();
        conn.execute(
            "DELETE FROM settings WHERE key='pr_inbox_events_migrated'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO pr_inbox_seen (id,project_id,source,identity,pr_id,title,author,url,notified,is_read,discovered_at)
            VALUES ('legacy','p','ado','me',7,'T','A','u',1,0,'2000-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        init_db(&conn).unwrap();
        let count = |c: &Connection| -> i64 {
            c.query_row("SELECT COUNT(*) FROM pr_inbox_events", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(count(&conn), 1, "carried forward once");
        conn.execute("UPDATE pr_inbox_events SET is_read=1", [])
            .unwrap();
        crate::inbox_retention::expire(&conn, "2026-01-01T00:00:00Z").unwrap();
        assert_eq!(count(&conn), 0);
        init_db(&conn).unwrap();
        assert_eq!(count(&conn), 0, "a restart does not resurrect it");
        // A database that expired it before the marker existed.
        conn.execute(
            "DELETE FROM settings WHERE key='pr_inbox_events_migrated'",
            [],
        )
        .unwrap();
        init_db(&conn).unwrap();
        assert_eq!(count(&conn), 0, "nor does the first marker-bearing start");
    }

    fn open_in_memory() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        conn
    }

    #[test]
    fn init_db_creates_all_tables() {
        let conn = open_in_memory();
        let expected = [
            "projects",
            "workstreams",
            "workstream_layouts",
            "tiles",
            "terminal_scrollback",
            "settings",
            "visual_proofs",
            "topics",
            "tags",
            "topic_tags",
            "topic_repos",
            "topic_links",
            "topic_log",
            "start_prompts",
            "agent_asks",
            "diff_orders",
            "diagram_boards",
            "diagram_additions",
            "pair_boards",
            "companion_sessions",
            "companion_messages",
            "sync_checks",
            "sync_problems",
            "sync_events",
            "pipelines",
            "pipeline_runs",
            "pipeline_run_log",
            "pipeline_run_todo_history",
        ];
        for table in &expected {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name = ?1",
                    [*table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "table {table} missing");
        }
    }

    /// B3: latest only. A second order for the same diff must replace the
    /// first, not sit beside it where a reader could pick the stale one.
    #[test]
    fn diff_orders_keep_one_row_per_workstream_mode_and_target() {
        let conn = open_in_memory();
        conn.execute(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w', 'W', 'x', 'x')",
            [],
        )
        .unwrap();
        let upsert = |paths: &str, target: &str| {
            conn.execute(
                "INSERT INTO diff_orders
                   (workstream_id, mode, target, paths_json, file_set_fingerprint,
                    content_fingerprint, saved_at)
                 VALUES ('w', 'custom_branch', ?2, ?1, 'f', 'c', 'now')
                 ON CONFLICT (workstream_id, mode, target) DO UPDATE SET
                   paths_json = excluded.paths_json",
                rusqlite::params![paths, target],
            )
            .unwrap();
        };
        upsert("[\"a\"]", "main");
        upsert("[\"b\"]", "main");
        upsert("[\"c\"]", "release");
        let rows: Vec<(String, String)> = conn
            .prepare("SELECT target, paths_json FROM diff_orders ORDER BY target")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                ("main".to_string(), "[\"b\"]".to_string()),
                ("release".to_string(), "[\"c\"]".to_string()),
            ]
        );
    }

    /// Scope enforcement lets an agent act on workstreams it created, which is
    /// unenforceable without recording who created each one.
    #[test]
    fn provenance_survives_a_rerun_and_leaves_existing_rows_alone() {
        let conn = open_in_memory();
        conn.execute(
            "INSERT INTO workstreams (id, name, status, created_at, updated_at)
             VALUES ('ws-old', 'Made in the UI', 'active', '2026-01-01', '2026-01-01')",
            [],
        )
        .unwrap();

        // Re-running init_db is how a second launch behaves; the column must
        // appear exactly once and must not disturb rows that predate it.
        init_db(&conn).unwrap();
        init_db(&conn).unwrap();

        let columns: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('workstreams') WHERE name='created_by_session'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(columns, 1, "created_by_session duplicated or missing");

        let existing: Option<String> = conn
            .query_row(
                "SELECT created_by_session FROM workstreams WHERE id = 'ws-old'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            existing, None,
            "a workstream created before provenance existed has none, and that is not an error"
        );
    }

    /// A scratch folder inside the crate's own `target/`, so the test never
    /// writes to a system temp directory.
    fn scratch_dir(name: &str) -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-scratch")
            .join(format!("{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The tables and data a database had while the ADR 066 features existed.
    fn with_retired_features(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE labels (id TEXT PRIMARY KEY, name TEXT NOT NULL);
             CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL,
                workstream_id TEXT REFERENCES workstreams(id) ON DELETE SET NULL);
             CREATE TABLE subtasks (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE);
             CREATE TABLE task_labels (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE);
             CREATE TABLE task_events (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE);
             CREATE TABLE learning_jobs (id TEXT PRIMARY KEY);
             CREATE TABLE code_traces (id TEXT PRIMARY KEY);
             CREATE TABLE copilot_session_links (tile_id TEXT PRIMARY KEY REFERENCES tiles(id) ON DELETE CASCADE);
             CREATE TABLE workstream_pull_requests (id TEXT PRIMARY KEY,
                workstream_id TEXT NOT NULL REFERENCES workstreams(id) ON DELETE CASCADE);
             CREATE TABLE work_lanes (id TEXT PRIMARY KEY, name TEXT NOT NULL);
             ALTER TABLE workstreams ADD COLUMN lane_id TEXT REFERENCES work_lanes(id) ON DELETE SET NULL;
             INSERT INTO work_lanes VALUES ('lane-1', 'Media');
             INSERT INTO workstreams (id, name, status, lane_id, created_at, updated_at)
                VALUES ('w1', 'Kept', 'active', 'lane-1', 'x', 'x');
             INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at) VALUES
                ('t-term', 'w1', 'terminal', '{}', 'x', 'x'),
                ('t-review', 'w1', 'code_review', '{}', 'x', 'x'),
                ('t-walk', 'w1', 'debug_walkthrough', '{}', 'x', 'x'),
                ('t-bench', 'w1', 'workbench', '{}', 'x', 'x'),
                ('t-code', 'w1', 'code_viewer', '{}', 'x', 'x'),
                ('t-doc', 'w1', 'doc_viewer', '{}', 'x', 'x'),
                ('t-file', 'w1', 'file_viewer', '{}', 'x', 'x'),
                ('t-repo', 'w1', 'file_explorer', '{}', 'x', 'x');
             INSERT INTO workstream_layouts (workstream_id, focused_tile_id, fullscreen_tile_id, tile_order_json, updated_at)
                VALUES ('w1', 't-bench', 't-term',
                    '[\"t-review\",\"t-term\",\"t-walk\",\"t-bench\",\"t-code\",\"t-doc\",\"t-file\",\"t-repo\"]', 'x');
             INSERT INTO copilot_session_links VALUES ('t-term');
             INSERT INTO tasks VALUES ('task-1', 'Ship it', 'w1');
             INSERT INTO subtasks VALUES ('sub-1', 'task-1');
             INSERT INTO labels VALUES ('label-1', 'AI');
             INSERT INTO task_labels VALUES ('task-1', 'label-1');
             INSERT INTO task_events VALUES ('event-1', 'task-1');
             INSERT INTO workstream_pull_requests VALUES ('pr-1', 'w1');
             INSERT INTO settings (key, value) VALUES
                ('app.devlog_directory', '/wiki/devlog'), ('learning.secret', 's'),
                ('learning.doc_url', 'automerge:x'), ('app.font.text', '13');",
        )
        .unwrap();
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// ADR 066: the removed features' tables, tiles and settings go once,
    /// after a backup, and nothing else changes.
    #[test]
    fn the_retired_features_are_backed_up_then_removed_once() {
        let dir = scratch_dir("retire");
        let path = dir.join("ws.db");
        let conn = open_db(&path).unwrap();
        with_retired_features(&conn);

        let backup = retire_unused_features(&conn).unwrap().expect("a backup");
        assert!(backup.ends_with("ws.db.before-cleanup.bak"), "{backup}");
        let kept = Connection::open(&backup).unwrap();
        assert_eq!(
            count(&kept, "SELECT COUNT(*) FROM tasks"),
            1,
            "the backup has the tasks"
        );
        assert_eq!(count(&kept, "SELECT COUNT(*) FROM tiles"), 8);

        let left = count(
            &conn,
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN
                ('task_events', 'task_labels', 'subtasks', 'tasks', 'labels', 'learning_jobs',
                 'code_traces', 'copilot_session_links', 'workstream_pull_requests', 'work_lanes')",
        );
        assert_eq!(left, 0, "every retired table is dropped");

        let tiles: Vec<String> = conn
            .prepare("SELECT id FROM tiles ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(tiles, ["t-repo", "t-term"]);
        let (order, focused, fullscreen): (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT tile_order_json, focused_tile_id, fullscreen_tile_id FROM workstream_layouts WHERE workstream_id = 'w1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            order, r#"["t-term","t-repo"]"#,
            "the layout keeps its order"
        );
        assert_eq!(focused, None, "a removed tile is not focused");
        assert_eq!(fullscreen.as_deref(), Some("t-term"));

        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM workstreams"),
            1,
            "the workstream outlives its lane"
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM pragma_table_info('workstreams') WHERE name = 'lane_id'"
            ),
            0,
            "the lane column goes with its table"
        );
        conn.execute(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w2', 'New', 'x', 'x')",
            [],
        )
        .expect("a workstream can still be made");
        let settings: Vec<String> = conn
            .prepare("SELECT key FROM settings WHERE key LIKE 'app.%' OR key LIKE 'learning.%' ORDER BY key")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(settings, ["app.font.text"]);

        assert_eq!(retire_unused_features(&conn).unwrap(), None, "once");
        drop(conn);
        // Reopening runs it again through init_db, still as a no-op.
        drop(open_db(&path).unwrap());
        assert!(!dir.join("ws.db.before-cleanup-2.bak").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_existing_backup_is_never_overwritten() {
        let dir = scratch_dir("retire-numbered");
        let path = dir.join("ws.db");
        std::fs::write(dir.join("ws.db.before-cleanup.bak"), "older").unwrap();
        let conn = open_db(&path).unwrap();
        conn.execute_batch("CREATE TABLE code_traces (id TEXT PRIMARY KEY);")
            .unwrap();

        let backup = retire_unused_features(&conn).unwrap().expect("a backup");
        assert!(backup.ends_with("ws.db.before-cleanup-2.bak"), "{backup}");
        assert_eq!(
            std::fs::read_to_string(dir.join("ws.db.before-cleanup.bak")).unwrap(),
            "older"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A database cleaned while the lane column stayed (its foreign key then
    /// pointed at nothing, and no workstream could be made) is repaired.
    #[test]
    fn a_lane_column_left_pointing_at_a_dropped_table_is_dropped() {
        let dir = scratch_dir("dangling-lane");
        let path = dir.join("ws.db");
        let conn = open_db(&path).unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = OFF;
             CREATE TABLE work_lanes (id TEXT PRIMARY KEY);
             ALTER TABLE workstreams ADD COLUMN lane_id TEXT REFERENCES work_lanes(id) ON DELETE SET NULL;
             DROP TABLE work_lanes;
             PRAGMA foreign_keys = ON;",
        )
        .unwrap();
        assert!(conn
            .execute(
                "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w', 'W', 'x', 'x')",
                [],
            )
            .unwrap_err()
            .to_string()
            .contains("work_lanes"));
        drop(conn);
        let conn = open_db(&path).unwrap();
        conn.execute(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w', 'W', 'x', 'x')",
            [],
        )
        .unwrap();
        assert!(!drop_dangling_lane_column(&conn).unwrap(), "once");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_new_database_has_none_of_the_retired_tables_or_the_lane_column() {
        let conn = open_in_memory();
        assert_eq!(retire_unused_features(&conn).unwrap(), None);
        for table in RETIRED_TABLES {
            assert!(!table_exists(&conn, table), "{table} is created");
        }
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM pragma_table_info('workstreams') WHERE name = 'lane_id'"
            ),
            0
        );
    }

    #[test]
    fn init_db_is_idempotent() {
        let conn = open_in_memory();
        // Run init again — should not error
        init_db(&conn).unwrap();
        init_db(&conn).unwrap();
    }

    #[test]
    fn open_db_creates_file_and_schema() {
        let tmp = std::env::temp_dir().join(format!("ws_db_test_{}.db", std::process::id()));
        std::fs::remove_file(&tmp).ok();
        let conn = open_db(&tmp).unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='projects'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
        drop(conn);
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn open_db_waits_for_concurrent_writers() {
        let tmp = std::env::temp_dir().join(format!(
            "ws_busy_timeout_{}_{}.db",
            std::process::id(),
            crate::now()
        ));
        std::fs::remove_file(&tmp).ok();
        let conn = open_db(&tmp).unwrap();
        let timeout_ms: u64 = conn
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .unwrap();
        assert_eq!(timeout_ms, 5_000);
        drop(conn);
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn resolve_db_path_respects_env_var() {
        // Save and restore to avoid affecting other tests.
        let prev = std::env::var("WORKSTREAMS_DB_PATH").ok();
        std::env::set_var("WORKSTREAMS_DB_PATH", "/tmp/custom-test.db");
        let path = resolve_db_path();
        assert_eq!(path, PathBuf::from("/tmp/custom-test.db"));
        match prev {
            Some(v) => std::env::set_var("WORKSTREAMS_DB_PATH", v),
            None => std::env::remove_var("WORKSTREAMS_DB_PATH"),
        }
    }

    #[test]
    fn resolve_db_path_ignores_empty_env_var() {
        let prev = std::env::var("WORKSTREAMS_DB_PATH").ok();
        std::env::set_var("WORKSTREAMS_DB_PATH", "   ");
        let path = resolve_db_path();
        // Should fall back, not return the empty/whitespace path.
        assert_ne!(path, PathBuf::from("   "));
        match prev {
            Some(v) => std::env::set_var("WORKSTREAMS_DB_PATH", v),
            None => std::env::remove_var("WORKSTREAMS_DB_PATH"),
        }
    }

    #[test]
    fn resolve_db_path_falls_back_to_dev_in_debug_builds() {
        let prev = std::env::var("WORKSTREAMS_DB_PATH").ok();
        std::env::remove_var("WORKSTREAMS_DB_PATH");
        let path = resolve_db_path();
        if cfg!(debug_assertions) {
            assert!(path.ends_with("workstreams-dev.db"));
            assert!(path.to_string_lossy().contains(".dev"));
        } else {
            // Release: uses <data_local_dir>/workstreams/workstreams.db
            assert!(path.ends_with("workstreams.db"));
            assert!(path
                .parent()
                .map(|p| p.ends_with("workstreams"))
                .unwrap_or(false));
        }
        if let Some(v) = prev {
            std::env::set_var("WORKSTREAMS_DB_PATH", v);
        }
    }

    #[test]
    fn migrate_legacy_db_is_noop_when_new_path_exists() {
        let tmp = std::env::temp_dir().join(format!(
            "ws-migrate-noop-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let new_dir = tmp.join("new");
        std::fs::create_dir_all(&new_dir).unwrap();
        let new_path = new_dir.join("workstreams.db");
        std::fs::write(&new_path, b"existing content").unwrap();

        super::migrate_legacy_db_if_present(&new_path);

        // File untouched.
        let after = std::fs::read(&new_path).unwrap();
        assert_eq!(after, b"existing content");
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn visual_proofs_table_can_insert_and_select() {
        let conn = open_in_memory();
        conn.execute(
            "INSERT INTO visual_proofs (todo_id, feature_id, screenshot_path, console_error_count, captured_at) VALUES ('t1', 'feat1', '/path/x.png', 0, 't')",
            [],
        )
        .unwrap();
        let path: String = conn
            .query_row(
                "SELECT screenshot_path FROM visual_proofs WHERE todo_id = 't1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(path, "/path/x.png");
    }

    #[test]
    fn projects_table_can_insert_and_select() {
        let conn = open_in_memory();
        conn.execute(
            "INSERT INTO projects (id, name, directory, color, created_at, updated_at) VALUES ('p1', 'Test', '/tmp', '#fff', 't1', 't1')",
            [],
        )
        .unwrap();
        let name: String = conn
            .query_row("SELECT name FROM projects WHERE id = 'p1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(name, "Test");
    }

    #[test]
    fn projects_copilot_command_defaults_null_and_round_trips() {
        let conn = open_in_memory();
        // Insert without the column → NULL (inherit global).
        conn.execute(
            "INSERT INTO projects (id, name, directory, color, created_at, updated_at) VALUES ('p1', 'Test', '/tmp', '#fff', 't1', 't1')",
            [],
        )
        .unwrap();
        let cmd: Option<String> = conn
            .query_row(
                "SELECT copilot_command FROM projects WHERE id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cmd, None, "new projects default to NULL (inherit)");

        // Set an override, then clear it back to NULL — mirrors update_project.
        conn.execute(
            "UPDATE projects SET copilot_command = 'copilot --yolo' WHERE id = 'p1'",
            [],
        )
        .unwrap();
        let set: Option<String> = conn
            .query_row(
                "SELECT copilot_command FROM projects WHERE id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(set.as_deref(), Some("copilot --yolo"));

        conn.execute(
            "UPDATE projects SET copilot_command = NULL WHERE id = 'p1'",
            [],
        )
        .unwrap();
        let cleared: Option<String> = conn
            .query_row(
                "SELECT copilot_command FROM projects WHERE id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cleared, None, "empty override clears back to inherit");
    }

    #[test]
    fn projects_archive_state_defaults_to_visible_and_round_trips() {
        let conn = open_in_memory();
        conn.execute(
            "INSERT INTO projects (id, name, directory, color, created_at, updated_at)
             VALUES ('p1', 'Test', '/tmp', '#fff', 't1', 't1')",
            [],
        )
        .unwrap();
        let archived: i64 = conn
            .query_row("SELECT archived FROM projects WHERE id = 'p1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(archived, 0);

        conn.execute("UPDATE projects SET archived = 1 WHERE id = 'p1'", [])
            .unwrap();
        let archived: i64 = conn
            .query_row("SELECT archived FROM projects WHERE id = 'p1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(archived, 1);
    }

    #[test]
    fn list_workstreams_query_includes_archived() {
        // Regression test for the bug where archived workstreams were filtered
        // out by 'WHERE status != archived' in list_workstreams, causing them
        // to disappear on app restart.
        let conn = open_in_memory();
        conn.execute_batch(
            "INSERT INTO workstreams (id, name, status, workstream_type, created_at, updated_at)
                VALUES ('w-active', 'A', 'active', 'standalone', 't1', 't1');
             INSERT INTO workstreams (id, name, status, workstream_type, created_at, updated_at)
                VALUES ('w-archived', 'B', 'archived', 'standalone', 't1', 't1');",
        )
        .unwrap();
        // Exact query mirrored from lib.rs::list_workstreams — must include archived.
        let mut stmt = conn
            .prepare("SELECT id, status FROM workstreams ORDER BY created_at ASC")
            .unwrap();
        let rows: Vec<(String, String)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(rows.len(), 2, "expected both active and archived rows");
        let statuses: std::collections::HashSet<&str> =
            rows.iter().map(|(_, s)| s.as_str()).collect();
        assert!(statuses.contains("active"));
        assert!(statuses.contains("archived"));
    }

    #[test]
    fn tiles_cascade_delete_with_workstream() {
        let conn = open_in_memory();
        conn.execute_batch(
            "INSERT INTO workstreams (id, name, status, workstream_type, created_at, updated_at) VALUES ('w1', 'WS', 'active', 'standalone', 't', 't');
             INSERT INTO tiles (id, workstream_id, tile_type, created_at, updated_at) VALUES ('t1', 'w1', 'terminal', 't', 't');"
        ).unwrap();
        conn.execute("PRAGMA foreign_keys = ON", []).unwrap();
        conn.execute("DELETE FROM workstreams WHERE id = 'w1'", [])
            .unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM tiles", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn settings_table_supports_upsert() {
        let conn = open_in_memory();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
            ["k1", "v1"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
            ["k1", "v2"],
        )
        .unwrap();
        let val: String = conn
            .query_row("SELECT value FROM settings WHERE key = 'k1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(val, "v2");
    }

    #[test]
    fn a_session_tile_and_a_pair_pilot_tile_switch_types_in_place() {
        let conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w1','W','t','t');
             INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at)
               VALUES ('a','w1','copilot_session','S','{}','t','t'), ('b','w1','terminal','T','{}','t','t');",
        )
        .unwrap();
        switch_tile_type(&conn, "a", "pair_pilot", r#"{"pair":{}}"#, "t2").unwrap();
        let row: (String, String, String) = conn
            .query_row(
                "SELECT tile_type, config_json, updated_at FROM tiles WHERE id = 'a'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            ("pair_pilot".into(), r#"{"pair":{}}"#.into(), "t2".into())
        );
        switch_tile_type(&conn, "a", "copilot_session", "{}", "t3").unwrap();
        // Only those two types switch, only into each other, and only existing tiles.
        assert!(switch_tile_type(&conn, "a", "copilot_session", "{}", "t").is_err());
        assert!(switch_tile_type(&conn, "b", "pair_pilot", "{}", "t").is_err());
        assert!(switch_tile_type(&conn, "a", "terminal", "{}", "t").is_err());
        assert!(switch_tile_type(&conn, "zz", "pair_pilot", "{}", "t").is_err());
    }
}
