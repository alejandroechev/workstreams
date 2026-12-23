//! Named commands an agent may run, and the identity that bounds them.
//!
//! # Why a token
//!
//! The socket is per app *instance*, so every session of that app shares it.
//! That means a request cannot be trusted to say who sent it — an agent could
//! simply name a workstream it does not own. The app therefore mints a token
//! when it spawns a session, injects it into that session's environment, and
//! keeps the mapping to itself. A request proves its identity by presenting a
//! token the app issued; it can never name an identity directly.
//!
//! This is the mechanical half of the authority model. The other half — asking
//! a human before running a destructive command — is deliberately social: there
//! is no confirmation UI, so [`Command::destructive`] exists to be *stated* in
//! the CLI help and the skill, not to block.

// From the protocol module, not the transport: the registry is
// platform-independent and must keep compiling where the socket does not exist.
use crate::agent_protocol::{AgentError, AgentRequest, AgentResponse};
use rusqlite::{Connection, OptionalExtension};
use std::collections::HashMap;
use std::sync::Mutex;

/// Who is making a request, as far as the app can prove.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Caller {
    /// The app's own UI. Not reachable over the socket.
    Human,
    /// A session the app spawned, identified by a token it issued.
    Agent {
        tile_id: String,
        workstream_id: String,
        /// Names the process this token was issued to (a respawn gets a new
        /// one). Re-linking the tile bars its running processes from the phone
        /// in the database (ADR 044), checked under the lock at send time.
        process_key: String,
    },
}

/// Whether this caller may act on `workstream_id`.
///
/// An agent owns the workstream it runs in, plus any it created. The second
/// clause is what makes handoff and parallel runs possible: an agent has to be
/// able to follow up on the workstream it just provisioned.
///
/// Checked here, against `created_by_session` in the database, rather than
/// against anything the request said — the caller was resolved from a token the
/// app issued, so this is the app checking its own records.
pub fn may_act_on(db: &Connection, caller: &Caller, workstream_id: &str) -> Result<(), AgentError> {
    let Caller::Agent {
        tile_id,
        workstream_id: own,
        ..
    } = caller
    else {
        return Ok(()); // The UI is not fenced.
    };
    if own == workstream_id {
        return Ok(());
    }
    let created_by: Option<String> = db
        .query_row(
            "SELECT created_by_session FROM workstreams WHERE id = ?1",
            [workstream_id],
            |row| row.get(0),
        )
        .map_err(|_| {
            AgentError::new(
                "NO_SUCH_WORKSTREAM",
                format!("No workstream with id {workstream_id}"),
                "Use ws.list to see the workstreams you can act on.",
            )
        })?;
    if created_by.as_deref() == Some(tile_id.as_str()) {
        return Ok(());
    }
    Err(AgentError::new(
        "OUT_OF_SCOPE",
        format!("This session may not act on workstream {workstream_id}"),
        "You can act on your own workstream and ones you created. Ask the human to do this one.",
    ))
}

impl Caller {
    /// How this caller is recorded in the command log.
    ///
    /// Deliberately what the app can prove rather than what the caller claims:
    /// a command typed by hand inside a session tile is recorded as that
    /// session's agent, because the app genuinely cannot tell the difference and
    /// a confident lie in an audit trail is worse than a coarse truth.
    pub fn actor(&self) -> String {
        match self {
            Caller::Human => "human".to_string(),
            Caller::Agent { tile_id, .. } => format!("agent:{tile_id}"),
        }
    }

    pub fn workstream_id(&self) -> Option<&str> {
        match self {
            Caller::Human => None,
            Caller::Agent { workstream_id, .. } => Some(workstream_id),
        }
    }
}

/// Environment variable carrying the token the app issued to a session.
pub const TOKEN_ENV_VAR: &str = "WORKSTREAMS_AGENT_TOKEN";

/// Tokens the app has issued, mapped to the identity each one stands for.
///
/// In-memory on purpose: a token is meaningless once the app that minted it has
/// exited, and persisting one would outlive the session it names.
#[derive(Default)]
pub struct IdentityRegistry {
    tokens: Mutex<HashMap<String, Caller>>,
}

impl IdentityRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Issues a token for a session tile, replacing any previous one.
    ///
    /// Re-spawning a tile invalidates the old token, so a stale process holding
    /// it cannot keep acting on the workstream.
    pub fn issue(&self, tile_id: &str, workstream_id: &str) -> String {
        let token = mint_token();
        let mut tokens = self.tokens.lock().unwrap();
        tokens.retain(|_, caller| !matches!(caller, Caller::Agent { tile_id: existing, .. } if existing == tile_id));
        tokens.insert(
            token.clone(),
            Caller::Agent {
                tile_id: tile_id.to_string(),
                workstream_id: workstream_id.to_string(),
                process_key: uuid::Uuid::new_v4().to_string(),
            },
        );
        token
    }

    /// The processes currently holding a token for `tile_id` (normally one).
    pub fn process_keys(&self, tile_id: &str) -> Vec<String> {
        self.tokens
            .lock()
            .unwrap()
            .values()
            .filter_map(|caller| match caller {
                Caller::Agent {
                    tile_id: t,
                    process_key,
                    ..
                } if t == tile_id => Some(process_key.clone()),
                _ => None,
            })
            .collect()
    }

    /// Resolves a presented token, or explains that it is not usable.
    pub fn resolve(&self, token: Option<&str>) -> Result<Caller, AgentError> {
        let Some(token) = token.filter(|value| !value.trim().is_empty()) else {
            return Err(AgentError::new(
                "NO_IDENTITY",
                format!("{TOKEN_ENV_VAR} is not set"),
                "Run this from a Copilot session tile inside Workstreams; the app sets this itself.",
            ));
        };
        self.tokens
            .lock()
            .unwrap()
            .get(token)
            .cloned()
            .ok_or_else(|| {
                AgentError::new(
                    "STALE_IDENTITY",
                    "That token was not issued by this app instance",
                    "The app restarted, or the session was respawned. Open a fresh session tile.",
                )
            })
    }

    pub fn forget_tile(&self, tile_id: &str) {
        self.tokens.lock().unwrap().retain(
            |_, caller| !matches!(caller, Caller::Agent { tile_id: existing, .. } if existing == tile_id),
        );
    }
}

/// Builds a token.
///
/// Two v4 UUIDs rather than a hash of the clock and an allocation address: the
/// earlier version derived entropy from things an attacker can observe or
/// influence, and leaked the allocation it used as a source.
fn mint_token() -> String {
    format!(
        "wst_{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

/// Side effects that live outside the database.
///
/// A seam rather than a direct call into the app: creating a worktree is git
/// work, and the registry has to stay testable without a Tauri handle or a real
/// repository. The app supplies the real implementation; tests supply a fake.
pub trait Provisioner: Send + Sync {
    /// Where a worktree for `branch` off `project_directory` would live.
    fn derive_worktree_path(
        &self,
        project_directory: &str,
        branch: &str,
    ) -> Result<DerivedWorktree, String>;

    /// Creates the worktree and returns its path.
    fn create_worktree(
        &self,
        project_directory: &str,
        branch: &str,
        base_branch: Option<&str>,
    ) -> Result<String, String>;

    /// Creates a worktree on a new `branch` at `base_commit`, refusing a
    /// branch that exists by then (create-only, no reuse). Fakes may make it
    /// as `create_worktree` does.
    fn create_fresh_worktree(
        &self,
        project_directory: &str,
        branch: &str,
        base_commit: &str,
    ) -> Result<String, String> {
        self.create_worktree(project_directory, branch, Some(base_commit))
    }

    /// Fetches `branch` from origin into `project_directory`'s repo, so a
    /// worktree can start from `origin/<branch>`. Fakes need not fetch.
    fn fetch_branch(&self, _project_directory: &str, _branch: &str) -> Result<(), String> {
        Ok(())
    }

    /// Whether `branch` exists locally or on a remote of `project_directory`'s repo.
    fn branch_exists(&self, _project_directory: &str, _branch: &str) -> bool {
        false
    }

    /// The commit `rev` names in `directory`'s repo (a feature run's diff
    /// base), when it can be told.
    fn resolve_commit(&self, _directory: &str, _rev: &str) -> Option<String> {
        None
    }

    /// How many files have changes that aren't committed.
    fn uncommitted_files(&self, _directory: &str) -> usize {
        0
    }

    /// Deletes a branch we just made, if it still points at `commit`.
    fn delete_branch_at(&self, _project_directory: &str, _branch: &str, _commit: &str) {}

    /// Removes a worktree we made on `branch` at `commit`, unless anything in
    /// it changed, ignored files included.
    fn remove_unchanged_worktree(
        &self,
        _project_directory: &str,
        _path: &str,
        _branch: &str,
        _commit: &str,
    ) -> Result<(), String> {
        Ok(())
    }

    /// The repo's default branch name (`main`), when it can be told.
    fn default_branch(&self, _project_directory: &str) -> Option<String> {
        None
    }

    /// Removes a worktree an investigation made but won't use, and its branch
    /// when the branch has no commits of its own. Fakes need not.
    fn rollback_worktree(
        &self,
        _project_directory: &str,
        _path: &str,
        _branch: &str,
    ) -> Result<(), String> {
        Ok(())
    }
}

/// Where a worktree would go, and whether something is already there.
pub struct DerivedWorktree {
    pub path: String,
    pub exists: bool,
}

/// Everything a command handler is allowed to touch.
pub struct CommandContext<'a> {
    pub db: &'a Connection,
    /// `None` only for commands that declared they do not need one.
    pub caller: Option<&'a Caller>,
    /// `None` in tests that exercise no provisioning command.
    pub provisioner: Option<&'a dyn Provisioner>,
    /// Resolves pasted pipeline links (ADR 038). Asks ADO, so like
    /// worktree creation it runs while the request holds the DB lock.
    pub pipelines: Option<&'a dyn crate::pipeline_inbox::PipelineResolver>,
    /// Reads and publishes Planning data (ADR 039); asks ADO under the lock,
    /// like worktree creation.
    pub planning: Option<&'a dyn crate::ado_planning::PlanningGateway>,
    /// What `prepare` read before the lock was taken (an image's file).
    pub prepared: Option<&'a Prepared>,
}

/// Work a command needs done before the database is locked: reading and
/// decoding an image file must never hold the app-wide lock (r1-f7).
#[derive(Default)]
pub struct Prepared {
    /// `diagram.add_image`'s file, stored-size PNG and file name.
    pub image: Option<Result<(crate::diagram_image::StoredImage, String), AgentError>>,
}

/// Runs a request's lock-free part; called by the socket server before it
/// locks the database.
pub fn prepare(request: &AgentRequest) -> Prepared {
    let mut prepared = Prepared::default();
    if request.cmd == "diagram.add_image" {
        if let Some(path) = request.params.get("file").and_then(|f| f.as_str()) {
            if !path.trim().is_empty() {
                prepared.image = Some(load_image_file(path));
            }
        }
    }
    prepared
}

impl CommandContext<'_> {
    /// The identity behind this request.
    ///
    /// Infallible for any command with `requires_identity`, which the dispatcher
    /// checks before the handler runs.
    fn provisioner(&self) -> Result<&dyn Provisioner, AgentError> {
        self.provisioner.ok_or_else(|| {
            AgentError::new(
                "NO_PROVISIONER",
                "This build cannot create worktrees",
                "Report this as a bug.",
            )
        })
    }

    pub fn caller(&self) -> Result<&Caller, AgentError> {
        self.caller.ok_or_else(|| {
            AgentError::new(
                "NO_IDENTITY",
                "This command needs to know which session is asking",
                "Run it from a Copilot session tile inside Workstreams.",
            )
        })
    }
}

type Handler = fn(&CommandContext, &serde_json::Value) -> Result<CommandOutcome, AgentError>;

/// What changed, so the UI can refresh without polling.
///
/// The app does not watch its own database — it listens for one event and polls
/// loop summaries — so a write from outside the UI is invisible until the user
/// happens to click something. Handlers return this and the caller turns it into
/// a Tauri event.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct StateChange {
    pub entity: String,
    pub id: String,
    pub action: String,
}

impl StateChange {
    pub fn new(entity: &str, id: impl Into<String>, action: &str) -> Self {
        Self {
            entity: entity.to_string(),
            id: id.into(),
            action: action.to_string(),
        }
    }
}

/// What a handler produces: a payload, and optionally news of a change.
#[derive(Debug)]
pub struct CommandOutcome {
    pub data: serde_json::Value,
    pub change: Option<StateChange>,
}

impl CommandOutcome {
    /// A read: nothing changed, so nothing to announce.
    pub fn read(data: serde_json::Value) -> Self {
        Self { data, change: None }
    }

    pub fn changed(data: serde_json::Value, change: StateChange) -> Self {
        Self {
            data,
            change: Some(change),
        }
    }
}

/// One named thing an agent can ask the app to do.
pub struct Command {
    pub id: &'static str,
    /// One line, shown when a command is not found and in the CLI help.
    pub summary: &'static str,
    /// Parameter names safe to record verbatim in the audit log.
    ///
    /// An allowlist, not a blocklist. Length was tried as a proxy for prose and
    /// failed: "Patient has HIV" is 15 bytes. Anything not named here is counted
    /// rather than recorded, so an undeclared parameter cannot smuggle content
    /// into the log under a key nobody anticipated.
    ///
    /// Only structured, non-prose names belong here -- ids, flags, branches.
    pub log_params: &'static [&'static str],
    /// Whether this command needs to know which session is asking.
    ///
    /// A connectivity check must not, or an agent whose token is stale cannot
    /// tell "the app is unreachable" from "my identity expired" — two problems
    /// with different fixes.
    pub requires_identity: bool,
    /// Whether this needs the human's agreement first.
    ///
    /// Nothing enforces it — by decision there is no confirmation UI — so this
    /// flag exists to be surfaced in the help and the skill. It is a label on a
    /// social rule, not a lock.
    pub destructive: bool,
    pub handler: Handler,
}

/// The command surface.
///
/// Curated rather than a mirror of the app's ~120 Tauri commands: an agent that
/// can see `resize_pty` and `save_scrollback` has a harder job, and exposing
/// them would make them public API by accident.
pub const COMMANDS: &[Command] = &[
    Command {
        id: "inbox.list",
        log_params: &[],
        summary: "List PR notifications, read state and repo connection status",
        requires_identity: true,
        destructive: false,
        handler: inbox_list,
    },
    Command {
        id: "inbox.configure",
        log_params: &["repo", "enabled"],
        summary: "Enable or disable ADO reviewer notifications (params: repo, enabled=true|false)",
        requires_identity: true,
        destructive: false,
        handler: inbox_configure,
    },
    Command {
        id: "inbox.read",
        log_params: &["id", "read"],
        summary: "Mark a notification read or unread (params: id, read=true|false)",
        requires_identity: true,
        destructive: false,
        handler: inbox_read,
    },
    Command {
        id: "inbox.mute",
        log_params: &["id"],
        summary: "Stop tracking events like this notification, in every repo; marks existing ones read (params: id)",
        requires_identity: true,
        destructive: false,
        handler: inbox_mute,
    },
    Command {
        id: "inbox.unmute_all",
        log_params: &[],
        summary: "Track every kind of PR event again (clears all mutes)",
        requires_identity: true,
        destructive: false,
        handler: inbox_unmute_all,
    },
    Command {
        id: "planning.sprint",
        log_params: &[],
        summary: "Your user stories in Planning's selected sprint, with committed / done / to-go story points (ADR 039)",
        requires_identity: true,
        destructive: false,
        handler: planning_sprint,
    },
    Command {
        id: "planning.features",
        log_params: &[],
        summary: "Your open features: target date, done and pending story points, sprints left, at risk",
        requires_identity: true,
        destructive: false,
        handler: planning_features,
    },
    Command {
        id: "planning.feature",
        log_params: &["id"],
        summary: "One feature and its stories (params: id)",
        requires_identity: true,
        destructive: false,
        handler: planning_feature,
    },
    Command {
        id: "planning.move",
        log_params: &["story", "sprint"],
        summary: "Draft: move a story to a sprint (params: story, sprint = name or path); nothing reaches ADO until planning.publish",
        requires_identity: true,
        destructive: false,
        handler: planning_move,
    },
    Command {
        id: "planning.estimate",
        log_params: &["story", "points"],
        summary: "Draft: set a story's story points (params: story, points)",
        requires_identity: true,
        destructive: false,
        handler: planning_estimate,
    },
    Command {
        id: "sync.status",
        log_params: &[],
        summary: "The sync server's monitored state (ADR 040): whether one is configured, the latest check and vitals, open problems and active mutes",
        requires_identity: true,
        destructive: false,
        handler: sync_status,
    },
    Command {
        id: "sync.history",
        log_params: &["hours"],
        summary: "Stored sync server checks of the last hours (params: hours = 1..24, default 24)",
        requires_identity: true,
        destructive: false,
        handler: sync_history,
    },
    Command {
        id: "sync.mute",
        log_params: &["kind", "hours"],
        summary: "Mute a sync server problem kind's alerts (params: kind = unreachable | cpu | memory | disk | logins | doc_size | doc_growth, hours = default 24)",
        requires_identity: true,
        destructive: false,
        handler: sync_mute,
    },
    Command {
        id: "planning.orphan_prs",
        log_params: &["days"],
        summary: "Your PRs with no linked work item, across Planning's organization (params: days = 7 | 30 | 90, default the tab's range); hidden ones are flagged",
        requires_identity: true,
        destructive: false,
        handler: planning_orphan_prs,
    },
    Command {
        id: "planning.hide_pr",
        log_params: &["pr"],
        summary: "Hide an orphaned PR from the Orphaned PRs tab (params: pr)",
        requires_identity: true,
        destructive: false,
        handler: planning_hide_pr,
    },
    Command {
        id: "planning.unhide_pr",
        log_params: &["pr"],
        summary: "Show a hidden PR again (params: pr)",
        requires_identity: true,
        destructive: false,
        handler: planning_unhide_pr,
    },
    Command {
        id: "planning.hide_repo",
        log_params: &["repo"],
        summary: "Hide every orphaned PR of a repo (params: repo = \"Project/repo\" or repository id)",
        requires_identity: true,
        destructive: false,
        handler: planning_hide_repo,
    },
    Command {
        id: "planning.unhide_repo",
        log_params: &["repo"],
        summary: "Show a hidden repo's PRs again (params: repo)",
        requires_identity: true,
        destructive: false,
        handler: planning_unhide_repo,
    },
    Command {
        id: "planning.link_pr",
        log_params: &["pr", "item"],
        summary: "Draft: link an orphaned PR to one of your stories, a task of a sprint story, or a drafted story's temporary id (params: pr, item); written on planning.publish",
        requires_identity: true,
        destructive: false,
        handler: planning_link_pr,
    },
    Command {
        id: "planning.task_state",
        log_params: &["task", "state"],
        summary: "Draft: set a task's state (params: task = id of a task under a story in the selected sprint, state = New | Active | Blocked | Resolved | Closed); its state in ADO again drops the pending change",
        requires_identity: true,
        destructive: false,
        handler: planning_task_state,
    },
    Command {
        id: "planning.add_story",
        log_params: &["feature", "points"],
        summary: "Draft: add a user story to a feature (params: feature, title, points optional)",
        requires_identity: true,
        destructive: false,
        handler: planning_add_story,
    },
    Command {
        id: "planning.ktlo",
        log_params: &[],
        summary: "This semester's KTLO feature as ADO has it now (id, title, state, url, problem), or null when none is set",
        requires_identity: true,
        destructive: false,
        handler: planning_ktlo,
    },
    Command {
        id: "planning.set_ktlo",
        log_params: &["link"],
        summary: "Set the KTLO feature from its link (params: link = …/_workitems/edit/<id>); refused unless it's an open Feature in Planning's organization and project",
        requires_identity: true,
        destructive: false,
        handler: planning_set_ktlo,
    },
    Command {
        id: "planning.ktlo_story",
        log_params: &["pr", "points", "sprint"],
        summary: "Draft: a new story under the KTLO feature with an orphaned PR linked to it (params: pr, title = default the PR's title, points = default 1, sprint = name or path, default the sprint after the current one); returns its temporary id, which planning.link_pr accepts for more PRs",
        requires_identity: true,
        destructive: false,
        handler: planning_ktlo_story,
    },
    Command {
        id: "planning.publish",
        log_params: &[],
        summary: "Publish the planning draft to ADO; reports what was written and what changed in ADO meanwhile",
        requires_identity: true,
        destructive: false,
        handler: planning_publish,
    },
    Command {
        id: "inbox.pipelines",
        log_params: &[],
        summary: "List watched ADO pipelines: mode, last result, error, repo (ado_repo = what ADO says it builds; repos = its Workstreams repos; repo_source = auto | manual), and for failure_report its schedule (report_schedule, schedule_label), triage (on | off), last_triage {status: running | no_issue | issue | inconclusive, verdict, started_at, ended_at, summary} and triages (the last 10)",
        requires_identity: true,
        destructive: false,
        handler: inbox_pipelines,
    },
    Command {
        id: "inbox.pipeline_add",
        log_params: &["mode"],
        summary: "Watch the ADO pipeline a link points at (params: url = a pipeline or run link, mode=off|failures|successes|both|failure_report, default failures; failure_report starts every day at 09:00)",
        requires_identity: true,
        destructive: false,
        handler: inbox_pipeline_add,
    },
    Command {
        id: "inbox.pipeline_mode",
        log_params: &["pipeline", "id", "mode", "every"],
        summary: "Change what a watched pipeline notifies (params: pipeline = its id (or id=), mode=off|failures|successes|both|failure_report, every = the report schedule for failure_report: 4h (every 1-23 hours), 2d@09:00 (every 1-14 days at a local time) or weekly:mon,thu@09:00; failure_report posts one report entry per slot with failures instead of one per failed run; with every= on a pipeline already in failure_report only its schedule changes)",
        requires_identity: true,
        destructive: false,
        handler: inbox_pipeline_mode,
    },
    Command {
        id: "inbox.pipeline_branches",
        log_params: &["id", "branches"],
        summary: "Choose whose runs of a watched pipeline notify: the repo's default branch, or every branch (params: id, branches=default|all)",
        requires_identity: true,
        destructive: false,
        handler: inbox_pipeline_branches,
    },
    Command {
        id: "inbox.pipeline_triage",
        log_params: &["pipeline", "value"],
        summary: "Whether a Failure-report pipeline's due reports with failures are triaged first by a headless Copilot run (params: pipeline = its id, value=on|off); refused for a pipeline in any other mode. A NO_ISSUE verdict posts nothing; ISSUE or an inconclusive run posts one Inbox entry; at most the triage cap (inbox.triage_cap) start automatically in any 24 hours",
        requires_identity: true,
        destructive: false,
        handler: inbox_pipeline_triage,
    },
    Command {
        id: "inbox.triage",
        log_params: &["pipeline"],
        summary: "Triage now: start a headless triage of a pipeline's current failed runs (params: pipeline = its id, or a failure report id, or a failed run notification id); not counted against the cap; refused while one of that pipeline runs or while the Inbox is muted. Returns {id}; inbox.pipelines shows it as the pipeline's last_triage",
        requires_identity: true,
        destructive: false,
        handler: inbox_triage,
    },
    Command {
        id: "inbox.triage_cap",
        log_params: &["value"],
        summary: "Read or set the cap on automatic triages per rolling 24 hours (params: value=0-100, omit to read; default 10). At the cap a due report is posted as usual",
        requires_identity: true,
        destructive: false,
        handler: inbox_triage_cap,
    },
    Command {
        id: "inbox.mute_all_on",
        log_params: &["until"],
        summary: "Mute all: record nothing new in the Inbox from any source (PRs, pipelines, digests, agent messages, schedule notices, sync alerts) until turned off, or until a time (params: until = RFC 3339, e.g. 2026-12-01T08:00:00Z, optional). Muted events are dropped, never replayed. Not inbox.mute, which silences one kind of PR event",
        requires_identity: true,
        destructive: false,
        handler: inbox_mute_all_on,
    },
    Command {
        id: "inbox.mute_all_off",
        log_params: &[],
        summary: "Turn Mute all off: the Inbox records new events again; nothing from the muted time replays. Not inbox.unmute_all, which clears PR mute rules",
        requires_identity: true,
        destructive: false,
        handler: inbox_mute_all_off,
    },
    Command {
        id: "inbox.pipeline_set_repo",
        log_params: &["pipeline", "repo"],
        summary: "Set a watched pipeline's repo by hand (params: pipeline = its id, repo = a repo id, none, or auto to follow ADO again)",
        requires_identity: true,
        destructive: false,
        handler: inbox_pipeline_set_repo,
    },
    Command {
        id: "inbox.pipeline_remove",
        log_params: &["id"],
        summary: "Stop watching a pipeline and drop its notifications (params: id)",
        requires_identity: true,
        destructive: true,
        handler: inbox_pipeline_remove,
    },
    Command {
        id: "agent.ping",
        log_params: &[],
        summary: "Check that the app is reachable",
        requires_identity: false,
        destructive: false,
        handler: ping,
    },
    Command {
        id: "agent.whoami",
        log_params: &[],
        summary: "Report the workstream and tile this session is acting as",
        requires_identity: true,
        destructive: false,
        handler: whoami,
    },
    Command {
        id: "repo.list",
        log_params: &["filter"],
        summary: "List repositories (params: filter=not_archived|non_dormant|all; default not_archived)",
        requires_identity: true,
        destructive: false,
        handler: repo_list,
    },
    Command {
        id: "repo.archive",
        log_params: &["repo"],
        summary: "Archive a repository without deleting it (params: repo)",
        requires_identity: true,
        destructive: false,
        handler: repo_archive,
    },
    Command {
        id: "repo.unarchive",
        log_params: &["repo"],
        summary: "Restore an archived repository (params: repo)",
        requires_identity: true,
        destructive: false,
        handler: repo_unarchive,
    },
    Command {
        id: "ws.get",
        log_params: &["id"],
        summary: "Show one workstream in full: directory, repo, branch, type, status",
        requires_identity: true,
        destructive: false,
        handler: ws_get,
    },
    Command {
        id: "ws.list",
        log_params: &[],
        summary: "List workstreams this session may act on",
        requires_identity: true,
        destructive: false,
        handler: ws_list,
    },
    Command {
        id: "ws.create",
        log_params: &["projectId", "type", "branch"],
        summary: "Create a workstream. type=worktree needs repo+branch; type=base_repo needs repo; type=standalone needs directory. It gets its own topic, or topic= an existing one",
        requires_identity: true,
        destructive: false,
        handler: ws_create,
    },
    Command {
        id: "ws.branch_off",
        log_params: &["ask", "mode"],
        summary: "Start a new workstream from this one, with its own agent (params: goal; brief=@- up to 400 words: what its agent needs, with only what matters for the goal; mode=brief|fork, where fork copies this whole conversation instead of a brief; topic= a topic's name or id, default this one's, a new name creates it; repo=, place=worktree|repo|folder and name= to override where it works; work_mode=conversation|pairing|pipeline, default conversation; with pipeline: template= (default one-task, its main input the goal and brief), when=now|manual|schedule, frequency=every:30m|daily:09:00…, start_at=<step>; ask= when the app asked for the brief). Only when the user asks for it",
        requires_identity: true,
        destructive: false,
        handler: ws_branch_off,
    },
    Command {
        id: "ws.parent",
        log_params: &["from", "limit"],
        summary: "Read the conversation this workstream was started from, read-only (params: query = words to look for, or omit it for the latest messages; limit default 10; from = a message number to read on from)",
        requires_identity: true,
        destructive: false,
        handler: ws_parent,
    },
    Command {
        id: "ws.finish_proposal",
        log_params: &["ask"],
        summary: "Answer the app's request to finish this workstream: what its topic should remember (params: ask, proposal=@- as JSON {outcome, entries: [{text, replaces}], links: [{title, url}]}). The user chooses what to keep",
        requires_identity: true,
        destructive: false,
        handler: ws_finish_proposal,
    },
    Command {
        id: "topic.list",
        log_params: &["filter"],
        summary: "List topics: name, tags, repos, status and number of log entries (params: filter=active|all; default active)",
        requires_identity: true,
        destructive: false,
        handler: topic_list,
    },
    Command {
        id: "topic.get",
        log_params: &[],
        summary: "Show one topic with its workstreams, repos and links (params: topic = name or id; default this workstream's)",
        requires_identity: true,
        destructive: false,
        handler: topic_get,
    },
    Command {
        id: "topic.create",
        log_params: &[],
        summary: "Create a topic (params: name, repo = its default repository). Only when the user asks for it",
        requires_identity: true,
        destructive: false,
        handler: topic_create,
    },
    Command {
        id: "topic.move",
        log_params: &["ws"],
        summary: "Move a workstream to an existing topic (params: topic = name or id, ws; default this workstream)",
        requires_identity: true,
        destructive: false,
        handler: topic_move,
    },
    Command {
        id: "topic.tag",
        log_params: &[],
        summary: "Add or remove existing tags on this workstream's topic (params: add, remove = a tag's name). Tags are created in the app",
        requires_identity: true,
        destructive: false,
        handler: topic_tag,
    },
    Command {
        id: "topic.log",
        log_params: &["before", "limit"],
        summary: "Read a topic's log, newest first (params: topic; limit default 20; before = an entry number to page back; replaced=yes to include replaced entries)",
        requires_identity: true,
        destructive: false,
        handler: topic_log,
    },
    Command {
        id: "topic.log_add",
        log_params: &["replaces"],
        summary: "Add an entry to this workstream's topic log, which can't be edited later (params: text=@-, replaces = the number of an outdated entry). Only when the user asks for it, and never with secrets",
        requires_identity: true,
        destructive: false,
        handler: topic_log_add,
    },
    Command {
        id: "topic.link",
        log_params: &[],
        summary: "Add a link to this workstream's topic (params: url, title). Only when the user asks for it",
        requires_identity: true,
        destructive: false,
        handler: topic_link,
    },
    Command {
        id: "pr.link",
        log_params: &["ws"],
        summary: "Link a pull request to a workstream (params: url, note, ws)",
        requires_identity: true,
        destructive: false,
        handler: pr_link,
    },
    Command {
        id: "pr.unlink",
        log_params: &["ws"],
        summary: "Remove a pull request link (params: url or id, ws)",
        requires_identity: true,
        // Removes a link, not the pull request. Reversible with pr.link, so it
        // does not need the human's agreement first.
        destructive: false,
        handler: pr_unlink,
    },
    Command {
        id: "pr.list",
        log_params: &["ws"],
        summary: "List pull requests linked to a workstream (params: ws)",
        requires_identity: true,
        destructive: false,
        handler: pr_list,
    },
    Command {
        id: "diff.order.set",
        log_params: &["mode", "target"],
        summary: "Save a recommended reading order for this workstream's diff (params: mode, target, paths=a,b,c)",
        requires_identity: true,
        // Replaces only the previous order for the same diff, which the agent
        // can regenerate at any time.
        destructive: false,
        handler: diff_order_set,
    },
    Command {
        id: "diff.order.get",
        log_params: &["mode", "target"],
        summary: "Read this workstream's saved reading order and whether it still matches (params: mode, target)",
        requires_identity: true,
        destructive: false,
        handler: diff_order_get,
    },
    Command {
        id: "diagram.list",
        log_params: &[],
        summary: "List this workstream's Diagram boards (id, name, tile, shape count, pending additions)",
        requires_identity: true,
        destructive: false,
        handler: diagram_list,
    },
    Command {
        id: "diagram.get",
        log_params: &["board"],
        summary: "Read a Diagram board as text: labelled shapes and connections (params: board = id or name)",
        requires_identity: true,
        destructive: false,
        handler: diagram_get,
    },
    Command {
        id: "diagram.add",
        log_params: &["board"],
        summary: "Add a Mermaid diagram (flowchart, sequence, class, state) to a board as editable shapes, next to what is there (params: board = id or name, mermaid; mermaid=@- reads stdin). Never deletes or moves existing shapes",
        requires_identity: true,
        // Only appends shapes; the user's own shapes are never touched.
        destructive: false,
        handler: diagram_add,
    },
    Command {
        id: "diagram.prompt_image",
        log_params: &["board", "shape", "quality"],
        summary: "Generate an image from a prompt with Copilot's image tool and place it on a board, as the tile's Prompt image does (params: board = id or name, prompt; prompt=@- reads stdin; shape = square|landscape|portrait, default square; quality = auto|low|medium|high, default auto). Queued for the board's open tile; returns the addition id",
        requires_identity: true,
        // Only appends an image; nothing on the board is touched.
        destructive: false,
        handler: diagram_prompt_image,
    },
    Command {
        id: "diagram.add_image",
        log_params: &["board", "file"],
        summary: "Place a PNG or JPEG you already have on a board, to the right of the drawing, downscaled to at most 1024 px (params: board = id or name, file = path)",
        requires_identity: true,
        destructive: false,
        handler: diagram_add_image,
    },
    Command {
        id: "pair.start",
        log_params: &["model"],
        summary: "Start a pairing in this workstream's Pair Pilot tile, as its Start button does (params: task, model = optional model id)",
        requires_identity: true,
        destructive: false,
        handler: pair_start,
    },
    Command {
        id: "pair.say",
        log_params: &[],
        summary: "Send text to the Pair Pilot tile exactly like its ask box: answers a question, interrupts the current step, or starts a new turn when idle; sent while rewound it carries that moment and jumps to live (params: text, selections = optional JSON list of {path, start_line, end_line} sent with it as the playhead shows them)",
        requires_identity: true,
        destructive: false,
        handler: pair_say,
    },
    Command {
        id: "pair.pause",
        log_params: &[],
        summary: "Pause the Pair Pilot agent's typing and speech, like typing in its ask box (pair.say resumes on its own)",
        requires_identity: true,
        destructive: false,
        handler: pair_pause,
    },
    Command {
        id: "pair.resume",
        log_params: &[],
        summary: "Resume the Pair Pilot agent from where it paused, like clearing its ask box",
        requires_identity: true,
        destructive: false,
        handler: pair_resume,
    },
    Command {
        id: "pair.status",
        log_params: &[],
        summary: "Read the Pair Pilot tile's state (running, paused, idle), active file, model, session, latest transcript lines, playhead {behind_ms, speed, chapter}, settings {pause_ms, change_pause_ms, command_timeout_s, narrate_first, follow_file, follow_scroll}, the edits as chapters [{index, file, title, at_ms, added, removed, author}], who drives (wheel: agent, handing or driving) and the latest steps [{kind: tool (web, MCP, sub-agent: tool, text, done, success, result) or command (shell or run_command: text, done, success, code), at_ms}] (ADR 057)",
        requires_identity: true,
        destructive: false,
        handler: pair_status,
    },
    Command {
        id: "pair.files",
        log_params: &["query"],
        summary: "List the files the Pair Pilot tile's Files pane shows (ADR 061): the workspace's files (hidden files, .gitignore'd files, node_modules, .git, dist, build and target left out) plus the agent's files mid-work, as files = sorted paths and tree = the pane's tree as indented text, folders first and ending in / (params: query = optional, filters by name or path like the pane's search: every space-separated fragment, in order, case-insensitive). Open a file in the tile with its Files pane (⌘P / Ctrl+P)",
        requires_identity: true,
        destructive: false,
        handler: pair_files,
    },
    Command {
        id: "pair.boards",
        log_params: &[],
        summary: "List the Pair Pilot tile's design boards (ADR 062): the workspace folder's Notes (Markdown) and Sketch (Excalidraw) boards, kept in Workstreams' database (never in the repo), as boards = [{name, type: notes|sketch, updated_at (ms epoch), changed (\"3 min ago\")}] by name, like its Boards pane",
        requires_identity: true,
        destructive: false,
        handler: pair_boards,
    },
    Command {
        id: "pair.board",
        log_params: &["name"],
        summary: "Read a Pair Pilot design board as text, like the agent's read_board (ADR 062): {name, type, text} — a Notes board's Markdown, or a Sketch board described element by element (id, type, label, position and size, groups, frames, and the connections arrow from → to) (params: name = the board's name, board:<name> works too)",
        requires_identity: true,
        destructive: false,
        handler: pair_board,
    },
    Command {
        id: "pair.board.create",
        log_params: &["type", "name"],
        summary: "Create a Pair Pilot design board in the workspace folder, like the Boards pane's New board (ADR 062): type = notes (Markdown with a live preview, Mermaid included) or sketch (an Excalidraw canvas); name = 1–60 characters, no / or \\, unique in any case. Every Pair Pilot tile on the folder sees it; nothing is written in the workspace. Returns board = {id, name, type}",
        requires_identity: true,
        destructive: false,
        handler: pair_board_create,
    },
    Command {
        id: "pair.board.export",
        log_params: &["name", "format", "dir"],
        summary: "Export a Pair Pilot design board into the workspace, like its Export… button (ADR 062): a Notes board as format = md, a Sketch board as excalidraw, svg or png, written to <dir>/<board-name>.<ext> (dir = a workspace folder, default design; never outside it or .git), replacing an earlier export. Your unsaved board edits are saved first; the file is a normal change (a step in Changes). Returns path",
        requires_identity: true,
        destructive: false,
        handler: pair_board_export,
    },
    Command {
        id: "pair.seek",
        log_params: &["beats", "edit", "chapter", "to"],
        summary: "Move the Pair Pilot player (view-only; the agent holds while behind live). One of: edit = ±n edits from the current one, playing from that edit's card (past the last is live), like Option+→; to = edit-start, the start of the current edit, like ↺ / Option+←; chapter = n, the start of edit n (1-based), like a chapter on the timeline; beats = ±n beats (a sentence, an edit or a command), pausing there",
        requires_identity: true,
        destructive: false,
        handler: pair_seek,
    },
    Command {
        id: "pair.live",
        log_params: &[],
        summary: "Jump the Pair Pilot player back to live and play, like Option+L or the behind chip",
        requires_identity: true,
        destructive: false,
        handler: pair_live,
    },
    Command {
        id: "pair.speed",
        log_params: &["value", "direction"],
        summary: "Set the Pair Pilot player's speed, like its −/+ stepper: it paces the live agent and replays alike; the voice speaks only at 1×, every other speed is subtitles only (params: value = 0.5|0.75|1|1.25|1.5|2|3|4|6|8|12|16). Reverse playback was removed",
        requires_identity: true,
        destructive: false,
        handler: pair_speed,
    },
    Command {
        id: "pair.settings",
        log_params: &["pause_ms", "change_pause_ms", "command_timeout_s", "narrate_first", "follow_file", "follow_scroll"],
        summary: "Set how the Pair Pilot tile introduces each edit and follows the agent, like its Settings pane and file header (params: pause_ms = 0–10000, the pause between edits (half lingers on the last edit, half on the new chapter card); change_pause_ms = 0–10000, the linger on each finished change before the next one in the same edit; command_timeout_s = 10–1800, run_command's time limit (2 min by default); narrate_first = true|false, speak the explanation in full before typing; follow_file = true|false, show the agent's file; follow_scroll = true|false, scroll with the agent)",
        requires_identity: true,
        destructive: false,
        handler: pair_settings,
    },
    Command {
        id: "pair.wheel",
        log_params: &["action"],
        summary: "Take the wheel in the Pair Pilot tile, like its Take the wheel button (ADR 055): action = take (the agent finishes its current step, then waits, held, while you edit files in the tile; taking it rewound goes live first), now (while handing over: end the agent's step at once, as an interruption) or handback (save your edits and give the wheel back: the agent's held call is NOT RUN and gets your changes as diffs plus note = your note; an idle agent gets them as a new prompt). The status's wheel says who drives: agent, handing or driving",
        requires_identity: true,
        destructive: false,
        handler: pair_wheel,
    },
    Command {
        id: "pair.switch",
        log_params: &["tile", "to", "force"],
        summary: "Switch a Copilot session tile to a Pair Pilot tile continuing the same conversation, or a Pair Pilot tile back to a Copilot session tile, in place, like the tile's Switch button (params: tile = tile id, optional when the workstream has one such tile besides yours; to = pair|copilot, optional; force = true stops a mid-turn Pair Pilot first instead of refusing, Pair Pilot → session only). Refused while that session is mid-turn (unless forced); never your own tile",
        requires_identity: true,
        destructive: false,
        handler: pair_switch,
    },
    Command {
        id: "learning.check",
        log_params: &[],
        summary: "Queue a Rust Pocket check on this Mac (params: request = JSON {card_id, card_version, harness {before, after, cases|tests, constraints, serde}, source, toolchain?}; request=@- reads stdin). Returns the job; read its result with learning.jobs",
        requires_identity: true,
        destructive: false,
        handler: learning_check,
    },
    Command {
        id: "learning.help",
        log_params: &[],
        summary: "Queue a Rust Pocket tutor answer from Copilot, with no tools (params: request = JSON {card_id, card_version, level nudge|hint|solution, exercise, source, summary?, diagnostic?}; request=@- reads stdin). Returns the job; read its reply with learning.jobs",
        requires_identity: true,
        destructive: false,
        handler: learning_help,
    },
    Command {
        id: "learning.pack",
        log_params: &[],
        summary: "Queue a Rust Pocket pack draft: Copilot (no tools) writes it, then each card's reference solution must pass and its wrong answer must fail with the real compiler (params: request = JSON {topic, pack_id?, previous?, notes?}; request=@- reads stdin). Returns the job; read {pack, validation, valid, error} with learning.jobs",
        requires_identity: true,
        destructive: false,
        handler: learning_pack,
    },
    Command {
        id: "learning.jobs",
        log_params: &["id"],
        summary: "Rust Pocket check, help and pack jobs, newest first, or one job with its result (params: id = a job id, optional)",
        requires_identity: true,
        destructive: false,
        handler: learning_jobs,
    },
    Command {
        id: "inbox.message",
        // Never the body: it can be long, and it is the user's business.
        log_params: &["level", "title"],
        summary: "Send the user a message in the Workstreams Inbox (params: level=info|done|needs-you|error, title (≤120 chars), body (markdown, ≤20000 chars; body=@- reads stdin)). At most 20 per session per hour",
        requires_identity: true,
        destructive: false,
        handler: inbox_message,
    },
    Command {
        id: "companion.send",
        // Never the text: it can be long, and it is the user's business.
        log_params: &["kind"],
        summary: "Send a message to your phone from this session; a session the phone didn't start gets its own thread, named after the tile (params: kind=progress|result, text; text=@- reads stdin). At most 20 per session per hour; needs the phone companion on",
        requires_identity: true,
        destructive: false,
        handler: companion_send,
    },
    Command {
        id: "schedule.create",
        // Never the prompt: it is the user's business.
        log_params: &["frequency", "notify_inbox", "notify_phone"],
        summary: "Create a Periodic session tile in your workstream, on a fresh Copilot session: at each due time the app runs the prompt headless on that session (copilot -p, no terminal; a run can't wait for input and ends ok, failed, timed out or needs input) (params: prompt (prompt=@- reads stdin), frequency=hourly|every:<N>h|every:<N>m|daily:HH:MM|weekly:<day>:HH:MM (laptop time, at least every 5 minutes), notify_inbox=true|false, notify_phone=true|false). Your own tile is untouched; the first run is at the first scheduled time (ADR 046)",
        requires_identity: true,
        destructive: false,
        handler: schedule_create,
    },
    Command {
        id: "schedule.list",
        log_params: &[],
        summary: "Every periodic schedule: tile, workstream, session, prompt, frequency, paused, next and last run, last result (ok, failed, timed_out, needs_input, skipped, interrupted, running), consecutive failures",
        requires_identity: true,
        destructive: false,
        handler: schedule_list,
    },
    Command {
        id: "schedule.run",
        log_params: &["id", "tile"],
        summary: "Run a schedule now (params: id, or tile); skipped if a run is going, refused while its session is open interactively",
        requires_identity: true,
        destructive: false,
        handler: schedule_run,
    },
    Command {
        id: "schedule.pause",
        log_params: &["id", "tile"],
        summary: "Pause a schedule (params: id, or tile)",
        requires_identity: true,
        destructive: false,
        handler: schedule_pause,
    },
    Command {
        id: "schedule.resume",
        log_params: &["id", "tile"],
        summary: "Resume a paused schedule from now, clearing its failure count (params: id, or tile)",
        requires_identity: true,
        destructive: false,
        handler: schedule_resume,
    },
    Command {
        id: "schedule.delete",
        log_params: &["id", "tile"],
        summary: "Delete a schedule and its Periodic session tile; the Copilot session stays on disk (params: id, or tile)",
        requires_identity: true,
        destructive: true,
        handler: schedule_delete,
    },
    Command {
        id: "ws.update",
        log_params: &["id"],
        summary: "Rename or re-describe a workstream (params: id, name, description)",
        requires_identity: true,
        destructive: false,
        handler: ws_update,
    },
    Command {
        id: "ws.mode",
        log_params: &["workstream", "mode"],
        summary: "Switch a workstream to another mode on the same Copilot session (ADR 064): conversation (the Copilot CLI), pairing (Pair Pilot) or pipeline (its pipeline's steps run in the background). Refused while its agent or a pipeline step is mid-turn; leaving a pipeline pauses it and coming back goes on at the next step (params: mode, workstream = id or name, default yours (your own session can't switch itself), force=true stops a busy Pair Pilot first)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::ws_mode,
    },
    Command {
        id: "pipeline.templates",
        log_params: &[],
        summary: "Pipeline templates (ADR 064): the built-ins (one-task, feature) and the YAML files in ~/.workstreams/pipelines, each with its inputs and steps, or the errors that keep it from starting",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_templates,
    },
    Command {
        id: "pipeline.start",
        log_params: &["workstream", "template", "when", "start_at"],
        summary: "Choose a workstream's pipeline and start it (params: workstream = id or name, default yours; template = id, default one-task; input = its main input (the prompt, the idea; input=@- reads stdin); inputs = JSON of the others; start_at = a step id, earlier steps skipped; when = now (default) | manual (waits for pipeline.run_now) | schedule; frequency = every:30m | hourly | daily:09:00 | weekly:mon:09:00 (at least every 5 minutes); config = JSON of settings: skip {step: true}, stepModels, model, agentMayAsk, phone none|finish|every, events [{id, when, text}]). Runs on the workstream's own session; returns the run or the saved pipeline",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_start,
    },
    Command {
        id: "pipeline.list",
        log_params: &["workstream"],
        summary: "Pipeline runs you may act on, newest first: id, workstream, template, status (running, waiting, failed, stopped, done), headline (\"Step 3/10: Spec\" or \"Waiting for you\"), the waiting gate (params: workstream= to narrow)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_list,
    },
    Command {
        id: "pipeline.get",
        log_params: &["id", "workstream"],
        summary: "One run with its steps, gate and typed log (params: id), or a workstream's pipeline: its mode, settings, schedule, current or latest run and past runs (params: workstream = id or name, default yours)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_get,
    },
    Command {
        id: "pipeline.run_now",
        log_params: &["workstream"],
        summary: "Start a workstream's saved pipeline now (params: workstream = id or name, default yours)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_run_now,
    },
    Command {
        id: "pipeline.schedule",
        log_params: &["workstream", "frequency", "paused"],
        summary: "Set, clear, pause or resume a pipeline's schedule; runs happen in the same workstream and session, never more often than every 5 minutes, and a missed time is not caught up (params: workstream, frequency = every:30m | hourly | daily:09:00 | weekly:mon:09:00 | off, paused = true|false)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_schedule,
    },
    Command {
        id: "pipeline.approve",
        log_params: &["id"],
        summary: "Approve the gate a pipeline run waits at so it goes on (params: id, gate = engine.gate.id from pipeline.get; refused when another gate is open now)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_approve,
    },
    Command {
        id: "pipeline.request_changes",
        log_params: &["id"],
        summary: "At a gate: re-run the step before it with your text, then come back to the gate (params: id, text, gate as in approve; text=@- reads stdin)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_request_changes,
    },
    Command {
        id: "pipeline.answer",
        log_params: &["id"],
        summary: "Answer the agent's NEEDS INPUT question; the step resumes with it (params: id, text, gate as in approve; text=@- reads stdin)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_answer,
    },
    Command {
        id: "pipeline.retry",
        log_params: &["id"],
        summary: "At a failure gate: run the failed step or event prompt again (params: id, gate as in approve)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_retry,
    },
    Command {
        id: "pipeline.resume",
        log_params: &["id"],
        summary: "At a failure gate: resume the session with your instructions (params: id, text, gate as in approve; text=@- reads stdin)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_resume,
    },
    Command {
        id: "pipeline.continue",
        log_params: &["id"],
        summary: "Go on with a run paused because its session was open in another tile (params: id)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_continue,
    },
    Command {
        id: "pipeline.stop",
        log_params: &["id"],
        summary: "Stop a pipeline run, whatever it is doing (params: id)",
        requires_identity: true,
        destructive: true,
        handler: crate::pipeline_agent::pipeline_stop,
    },
    Command {
        id: "pipeline.kill_step",
        log_params: &["id"],
        summary: "Kill the running step's process group; the run waits at a failure gate (params: id, execution = engine.execution from pipeline.get: refused when that turn already ended)",
        requires_identity: true,
        destructive: true,
        handler: crate::pipeline_agent::pipeline_kill_step,
    },
    Command {
        id: "pipeline.update_config",
        log_params: &["id"],
        summary: "Change a running pipeline's Skip, models, asking, phone notifications and event prompts; applies to steps and prompts not started yet, each change logged (params: id, config = JSON as in pipeline.start; config=@- reads stdin)",
        requires_identity: true,
        destructive: false,
        handler: crate::pipeline_agent::pipeline_update_config,
    },
    Command {
        id: "feature_run.start",
        // Never the idea or the config: they are the user's business.
        log_params: &["name", "where"],
        summary: "Start a feature run from your workstream (ADR 049): one headless Copilot session runs Grill, Spec · Acceptance · Plan, Implement, Review, Validate and Ship, stopping at the gates (params: idea (idea=@- reads stdin), name = branch-safe, default derived from the idea, where = new_worktree|folder|worktree, default new_worktree (branch feature/<name> and a child workstream), config = JSON of the dialog's settings: gates {grill, acceptance, plan, ship}, agentMayAsk, phone none|finish|every, model, stageModels, skip, events [{id, when, text}]; config=@- reads stdin). Returns the run",
        requires_identity: true,
        destructive: false,
        handler: feature_run_start,
    },
    Command {
        id: "feature_run.list",
        log_params: &[],
        summary: "Feature runs started from workstreams you may act on, newest first: id, name, status (running, waiting, failed, stopped, done), stages, the waiting gate, branch, child workstream",
        requires_identity: true,
        destructive: false,
        handler: feature_run_list,
    },
    Command {
        id: "feature_run.get",
        log_params: &["id"],
        summary: "One feature run with its stages, gate and typed log (params: id)",
        requires_identity: true,
        destructive: false,
        handler: feature_run_get,
    },
    Command {
        id: "feature_run.approve",
        log_params: &["id"],
        summary: "Approve the gate a feature run waits at (grill, acceptance, plan or before ship) so it goes on (params: id, gate = engine.gate.id from feature_run.get; refused when another gate is open now)",
        requires_identity: true,
        destructive: false,
        handler: feature_run_approve,
    },
    Command {
        id: "feature_run.request_changes",
        log_params: &["id"],
        summary: "At a gate: re-run the stage in the run's session with your text, then come back to the gate (params: id, text, gate as in approve; text=@- reads stdin)",
        requires_identity: true,
        destructive: false,
        handler: feature_run_request_changes,
    },
    Command {
        id: "feature_run.answer",
        log_params: &["id"],
        summary: "Answer the agent's NEEDS INPUT question; the session resumes with it (params: id, text, gate as in approve; text=@- reads stdin)",
        requires_identity: true,
        destructive: false,
        handler: feature_run_answer,
    },
    Command {
        id: "feature_run.stop",
        log_params: &["id"],
        summary: "Stop a feature run, whatever it is doing; its worktree and branch are kept (params: id)",
        requires_identity: true,
        destructive: true,
        handler: feature_run_stop,
    },
    Command {
        id: "feature_run.kill_stage",
        log_params: &["id"],
        summary: "Kill the running stage's process group; the stage fails and the run waits at a failure gate (no \"when the run fails\" prompts) (params: id, execution = engine.execution from feature_run.get: refused when that turn already ended)",
        requires_identity: true,
        destructive: true,
        handler: feature_run_kill_stage,
    },
    Command {
        id: "feature_run.retry_stage",
        log_params: &["id"],
        summary: "At a failure gate: run the failed stage or event prompt again (params: id, gate as in approve)",
        requires_identity: true,
        destructive: false,
        handler: feature_run_retry_stage,
    },
    Command {
        id: "feature_run.resume",
        log_params: &["id"],
        summary: "At a failure gate: resume the session with your instructions (params: id, text, gate as in approve; text=@- reads stdin)",
        requires_identity: true,
        destructive: false,
        handler: feature_run_resume,
    },
    Command {
        id: "feature_run.update_config",
        log_params: &["id"],
        summary: "Change a running run's gates, asking, phone notifications, Skip, models and event prompts; applies to stages and prompts not started yet, each change logged (params: id, config = JSON as in feature_run.start; config=@- reads stdin)",
        requires_identity: true,
        destructive: false,
        handler: feature_run_update_config,
    },
];

/// Reads a required string parameter, explaining the shape when it is absent.
pub(crate) fn required_str(params: &serde_json::Value, key: &str) -> Result<String, AgentError> {
    params
        .get(key)
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            AgentError::new(
                "MISSING_PARAM",
                format!("Missing required parameter: {key}"),
                format!("Add {key}=<value> to the command."),
            )
        })
}

pub(crate) fn optional_str(params: &serde_json::Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
}

fn inbox_error(error: String) -> AgentError {
    AgentError::new("INBOX_ERROR", error, "Use inbox.list to inspect connection status. Configure an ADO repo and run az login if authentication fails.")
}

fn inbox_bool(params: &serde_json::Value, key: &str) -> Result<bool, AgentError> {
    match params.get(key) {
        Some(serde_json::Value::Bool(value)) => Ok(*value),
        Some(serde_json::Value::String(value)) if value == "true" => Ok(true),
        Some(serde_json::Value::String(value)) if value == "false" => Ok(false),
        _ => Err(AgentError::new(
            "INVALID_PARAM",
            format!("{key} must be true or false"),
            format!("Pass {key}=true or {key}=false."),
        )),
    }
}

fn inbox_list(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let snapshot = crate::pr_inbox::snapshot(context.db).map_err(inbox_error)?;
    Ok(CommandOutcome::read(serde_json::json!(snapshot)))
}

fn inbox_configure(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let repo = required_str(params, "repo")?;
    let id: String = context
        .db
        .query_row(
            "SELECT id FROM projects WHERE id=?1 OR name=?1 ORDER BY id=?1 DESC LIMIT 1",
            [&repo],
            |r| r.get(0),
        )
        .map_err(db_error)?;
    let mode = crate::pr_inbox::WatchMode::parse(&required_str(params, "mode")?).map_err(|e| {
        AgentError::new(
            "INVALID_PARAM",
            e,
            "Pass mode=off, mode=reviewer, mode=author or mode=both.",
        )
    })?;
    crate::pr_inbox::configure(context.db, &id, mode).map_err(inbox_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({"project_id":id,"mode":mode}),
        StateChange::new("pr_inbox", id, "configured"),
    ))
}

fn pipeline_mode_param(
    params: &serde_json::Value,
) -> Result<Option<crate::pipeline_inbox::PipelineMode>, AgentError> {
    params
        .get("mode")
        .and_then(|value| value.as_str())
        .map(|mode| {
            crate::pipeline_inbox::PipelineMode::parse(mode).map_err(|e| {
                AgentError::new(
                    "INVALID_PARAM",
                    e,
                    "Pass mode=off, mode=failures, mode=successes, mode=both or mode=failure_report.",
                )
            })
        })
        .transpose()
}

fn inbox_pipelines(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let rows = crate::pipeline_inbox::list(context.db).map_err(inbox_error)?;
    Ok(CommandOutcome::read(serde_json::json!(rows)))
}

fn inbox_pipeline_add(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let url = required_str(params, "url")?;
    let mode = pipeline_mode_param(params)?;
    let resolver = context.pipelines.ok_or_else(|| {
        AgentError::new(
            "NO_RESOLVER",
            "This build cannot read ADO pipelines",
            "Report this as a bug.",
        )
    })?;
    let pipeline = resolver.resolve(&url).map_err(inbox_error)?;
    let added = crate::pipeline_inbox::add(context.db, &pipeline, mode).map_err(inbox_error)?;
    let id = added.id.clone();
    Ok(CommandOutcome::changed(
        serde_json::json!(added),
        StateChange::new("pr_inbox", id, "pipeline_added"),
    ))
}

fn inbox_pipeline_mode(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = match optional_str(params, "pipeline") {
        Some(id) => id,
        None => required_str(params, "id")?,
    };
    let mode = pipeline_mode_param(params)?.ok_or_else(|| {
        AgentError::new(
            "INVALID_PARAM",
            "mode is required",
            "Pass mode=off, mode=failures, mode=successes, mode=both or mode=failure_report.",
        )
    })?;
    let schedule = optional_str(params, "every")
        .map(|every| {
            if mode != crate::pipeline_inbox::PipelineMode::FailureReport {
                return Err(AgentError::new(
                    "INVALID_PARAM",
                    "every= is only for mode=failure_report",
                    "Drop every=, or pass mode=failure_report.",
                ));
            }
            crate::pipeline_digest::Schedule::parse(&every).map_err(|e| {
                AgentError::new(
                    "INVALID_PARAM",
                    e,
                    "Pass every=4h (1-23 hours), every=2d@09:00 (1-14 days at HH:MM) or every=weekly:mon,thu@09:00.",
                )
            })
        })
        .transpose()?;
    let current = crate::pipeline_inbox::list(context.db)
        .map_err(inbox_error)?
        .into_iter()
        .find(|p| p.id == id)
        .map(|p| p.mode);
    match (&schedule, current) {
        // Already reporting: only its schedule changes; its window and kept runs stay.
        (Some(schedule), Some(crate::pipeline_inbox::PipelineMode::FailureReport)) => {
            crate::pipeline_digest::set_schedule(context.db, &id, schedule).map_err(inbox_error)?
        }
        _ => crate::pipeline_inbox::set_mode_with(context.db, &id, mode, schedule.as_ref())
            .map_err(inbox_error)?,
    }
    let schedule = crate::pipeline_inbox::list(context.db)
        .map_err(inbox_error)?
        .into_iter()
        .find(|p| p.id == id)
        .and_then(|p| p.report_schedule);
    Ok(CommandOutcome::changed(
        serde_json::json!({"id":id,"mode":mode,"report_schedule":schedule}),
        StateChange::new("pr_inbox", id, "pipeline_mode"),
    ))
}

fn inbox_pipeline_branches(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = required_str(params, "id")?;
    let branches = crate::pipeline_inbox::BranchScope::parse(&required_str(params, "branches")?)
        .map_err(|e| {
            AgentError::new("INVALID_PARAM", e, "Pass branches=default or branches=all.")
        })?;
    crate::pipeline_inbox::set_branches(context.db, &id, branches).map_err(inbox_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({"id":id,"branches":branches}),
        StateChange::new("pr_inbox", id, "pipeline_branches"),
    ))
}

fn inbox_pipeline_triage(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = required_str(params, "pipeline")?;
    let value = crate::pipeline_triage::TriageSetting::parse(&required_str(params, "value")?)
        .map_err(|e| AgentError::new("INVALID_PARAM", e, "Pass value=on or value=off."))?;
    crate::pipeline_triage::set_triage(context.db, &id, value).map_err(|e| {
        AgentError::new(
            "INBOX_ERROR",
            e,
            "Set the pipeline to Failure report first: inbox.pipeline_mode pipeline=<id> mode=failure_report every=1d@09:00.",
        )
    })?;
    Ok(CommandOutcome::changed(
        serde_json::json!({"id": id, "triage": value}),
        StateChange::new("pr_inbox", id, "pipeline_triage"),
    ))
}

fn inbox_triage(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let source = required_str(params, "pipeline")?;
    let id = crate::pipeline_triage::begin_now(
        context.db,
        &source,
        &crate::pipeline_digest::Clock::system(),
    )
    .map_err(inbox_error)?;
    crate::pipeline_triage::start(&id);
    Ok(CommandOutcome::changed(
        serde_json::json!({"id": id, "status": "running"}),
        StateChange::new("pr_inbox", &id, "triage_started"),
    ))
}

fn inbox_triage_cap(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let Some(value) = params.get("value") else {
        let cap = crate::pipeline_triage::cap(context.db).map_err(inbox_error)?;
        return Ok(CommandOutcome::read(serde_json::json!({"cap": cap})));
    };
    let parsed = value
        .as_i64()
        .or_else(|| value.as_str().and_then(|v| v.trim().parse().ok()))
        .ok_or_else(|| {
            AgentError::new(
                "INVALID_PARAM",
                "value must be a whole number",
                "Pass value=0 to value=100.",
            )
        })?;
    let cap = crate::pipeline_triage::set_cap(context.db, parsed)
        .map_err(|e| AgentError::new("INVALID_PARAM", e, "Pass value=0 to value=100."))?;
    Ok(CommandOutcome::changed(
        serde_json::json!({"cap": cap}),
        StateChange::new("pr_inbox", "triage_cap", "triage_cap"),
    ))
}

fn inbox_mute_all_on(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let until = optional_str(params, "until");
    let state = crate::inbox_mute::mute(context.db, until.as_deref()).map_err(|e| {
        AgentError::new(
            "INVALID_PARAM",
            e,
            "Omit until to mute until turned off, or pass a future time like until=2026-12-01T08:00:00Z.",
        )
    })?;
    Ok(CommandOutcome::changed(
        serde_json::json!(state),
        StateChange::new("pr_inbox", "mute", "muted"),
    ))
}

fn inbox_mute_all_off(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let state = crate::inbox_mute::unmute(context.db).map_err(inbox_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!(state),
        StateChange::new("pr_inbox", "mute", "unmuted"),
    ))
}

fn inbox_pipeline_set_repo(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = required_str(params, "pipeline")?;
    let repo = required_str(params, "repo")?;
    crate::pipeline_inbox::set_repo(context.db, &id, &repo).map_err(inbox_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({"id": id, "repo": repo}),
        StateChange::new("pr_inbox", id, "pipeline_repo"),
    ))
}

fn inbox_pipeline_remove(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = required_str(params, "id")?;
    crate::pipeline_inbox::remove(context.db, &id).map_err(inbox_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({"id":id,"removed":true}),
        StateChange::new("pr_inbox", id, "pipeline_removed"),
    ))
}

fn planning_error(error: String) -> AgentError {
    AgentError::new(
        "PLANNING_ERROR",
        error,
        "Connect Planning to your team in the app (paste a sprint or backlog link) and run az login if ADO refuses.",
    )
}

/// The planning gateway and fresh data for the selected sprint.
fn planning_data(
    context: &CommandContext,
) -> Result<crate::ado_planning::PlanningData, AgentError> {
    let gateway = context.planning.ok_or_else(|| {
        AgentError::new(
            "NO_PLANNING",
            "This build cannot read ADO planning data",
            "Report this as a bug.",
        )
    })?;
    let conn = crate::ado_planning::load_connection(context.db)
        .map_err(planning_error)?
        .ok_or_else(|| planning_error("Planning isn't connected to a team yet".into()))?;
    let selected = crate::ado_planning::selected_sprint(context.db).map_err(planning_error)?;
    let data = gateway
        .fetch(&conn, selected.as_deref())
        .map_err(planning_error)?;
    if selected.is_none() {
        crate::ado_planning::remember_default_sprint(context.db, &conn, &data.selected_sprint)
            .map_err(planning_error)?;
    }
    Ok(data)
}

fn param_i64(params: &serde_json::Value, key: &str) -> Result<i64, AgentError> {
    params
        .get(key)
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        })
        .ok_or_else(|| {
            AgentError::new(
                "INVALID_PARAM",
                format!("{key} must be a work item id"),
                format!("Pass {key}=<id>."),
            )
        })
}

fn param_points(params: &serde_json::Value) -> Result<Option<f64>, AgentError> {
    match params.get("points") {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(v) => v
            .as_f64()
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            .filter(|p| p.is_finite() && *p >= 0.0)
            .map(Some)
            .ok_or_else(|| {
                AgentError::new(
                    "INVALID_PARAM",
                    "points must be a number of story points",
                    "Pass points=3, for example.",
                )
            }),
    }
}

fn planning_sprint(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let data = planning_data(context)?;
    Ok(CommandOutcome::read(serde_json::json!(
        crate::ado_planning::sprint_summary(&data)
    )))
}

fn planning_features(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let data = planning_data(context)?;
    // The KTLO feature is left out, as in the Features tab.
    let ktlo = crate::ado_planning::ktlo_id(context.db).map_err(planning_error)?;
    let features: Vec<_> = crate::ado_planning::feature_summaries(&data)
        .into_iter()
        .filter(|f| Some(f.feature.id) != ktlo)
        .collect();
    Ok(CommandOutcome::read(serde_json::json!(features)))
}

fn planning_feature(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = param_i64(params, "id")?;
    let data = planning_data(context)?;
    let feature = crate::ado_planning::feature_summaries(&data)
        .into_iter()
        .find(|f| f.feature.id == id)
        .ok_or_else(|| planning_error(format!("Feature {id} isn't one of your open features")))?;
    Ok(CommandOutcome::read(serde_json::json!(feature)))
}

fn planning_story(
    data: &crate::ado_planning::PlanningData,
    id: i64,
) -> Result<crate::ado_planning::PlanItem, AgentError> {
    data.items
        .iter()
        .find(|i| i.id == id && i.kind == "User Story")
        .cloned()
        .ok_or_else(|| {
            planning_error(format!(
                "Story {id} isn't one of your stories or your features' stories"
            ))
        })
}

fn planning_add(
    context: &CommandContext,
    change: crate::ado_planning::Change,
) -> Result<CommandOutcome, AgentError> {
    let draft = crate::ado_planning::add_to_draft(context.db, change).map_err(planning_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "draft": draft.len() }),
        StateChange::new("planning", "draft", "changed"),
    ))
}

fn planning_move(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let story = param_i64(params, "story")?;
    let sprint = required_str(params, "sprint")?;
    let data = planning_data(context)?;
    let item = planning_story(&data, story)?;
    let path = data
        .iterations
        .iter()
        .find(|i| i.path == sprint || i.name.eq_ignore_ascii_case(&sprint))
        .map(|i| i.path.clone())
        .ok_or_else(|| planning_error(format!("No sprint named {sprint} in the team's sprints")))?;
    planning_add(
        context,
        crate::ado_planning::Change::Move {
            id: item.id,
            rev: item.rev,
            to_iteration: path,
            assign_to_me: item.assigned_to.is_none(),
        },
    )
}

fn planning_estimate(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let story = param_i64(params, "story")?;
    let points = param_points(params)?;
    let data = planning_data(context)?;
    let item = planning_story(&data, story)?;
    planning_add(
        context,
        crate::ado_planning::Change::Estimate {
            id: item.id,
            rev: item.rev,
            points,
        },
    )
}

fn sync_error(message: String) -> AgentError {
    AgentError::new(
        "SYNC_MONITOR",
        message,
        "Check Settings → Sync server monitoring.",
    )
}

fn sync_status(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let state =
        crate::sync_monitor::state(context.db, crate::sync_monitor_now()).map_err(sync_error)?;
    Ok(CommandOutcome::read(serde_json::json!({
        "configured": state.configured,
        "server_url": state.server_url,
        "has_key": state.has_key,
        "latest": state.checks.last(),
        "problems": state.problems,
        "mutes": state.mutes,
    })))
}

fn sync_history(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let hours = match params.get("hours") {
        None | Some(serde_json::Value::Null) => 24,
        Some(_) => param_i64(params, "hours")?.clamp(1, 24),
    };
    let since = crate::sync_monitor_now() - hours * 3_600_000;
    let checks = crate::sync_monitor::checks_since(context.db, since).map_err(sync_error)?;
    Ok(CommandOutcome::read(
        serde_json::json!({ "hours": hours, "checks": checks }),
    ))
}

fn sync_mute(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let kind = required_str(params, "kind")?;
    let hours = match params.get("hours") {
        None | Some(serde_json::Value::Null) => 24,
        Some(_) => param_i64(params, "hours")?.clamp(0, i64::from(u32::MAX)) as u32,
    };
    let until = crate::sync_monitor::mute(context.db, &kind, hours, crate::sync_monitor_now())
        .map_err(sync_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "kind": crate::sync_monitor::base_kind(&kind), "until": until }),
        StateChange::new("sync", "mutes", "changed"),
    ))
}

fn planning_orphan_list(
    context: &CommandContext,
    days: Option<u32>,
) -> Result<
    (
        Vec<crate::orphan_prs::OrphanPr>,
        crate::orphan_prs::Hidden,
        u32,
    ),
    AgentError,
> {
    let gateway = context.planning.ok_or_else(|| {
        AgentError::new(
            "NO_PLANNING",
            "This build cannot read ADO planning data",
            "Report this as a bug.",
        )
    })?;
    let conn = crate::ado_planning::load_connection(context.db)
        .map_err(planning_error)?
        .ok_or_else(|| planning_error("Planning isn't connected to a team yet".into()))?;
    let days = match days {
        Some(d) if crate::orphan_prs::RANGES.contains(&d) => d,
        Some(d) => {
            return Err(planning_error(format!(
                "The range is 7, 30 or 90 days, not {d}"
            )))
        }
        None => crate::orphan_prs::load_days(context.db).map_err(planning_error)?,
    };
    let prs = gateway
        .orphans(&conn.organization, days)
        .map_err(planning_error)?;
    let hidden = crate::orphan_prs::load_hidden(context.db).map_err(planning_error)?;
    Ok((prs, hidden, days))
}

fn planning_orphan_prs(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let days = match params.get("days") {
        None | Some(serde_json::Value::Null) => None,
        Some(_) => Some(param_i64(params, "days")?.clamp(0, i64::from(u32::MAX)) as u32),
    };
    let (prs, hidden, days) = planning_orphan_list(context, days)?;
    let prs: Vec<serde_json::Value> = prs
        .iter()
        .map(|p| {
            let mut v = serde_json::json!(p);
            v["hidden"] = serde_json::json!(p.is_hidden(&hidden));
            v
        })
        .collect();
    Ok(CommandOutcome::read(
        serde_json::json!({ "days": days, "prs": prs, "hidden": hidden }),
    ))
}

fn planning_find_orphan(
    context: &CommandContext,
    id: i64,
) -> Result<crate::orphan_prs::OrphanPr, AgentError> {
    let (prs, _, _) = planning_orphan_list(context, None)?;
    prs.into_iter().find(|p| p.id == id).ok_or_else(|| {
        planning_error(format!(
            "{id} isn't one of your orphaned PRs in the tab's range"
        ))
    })
}

fn planning_hidden_changed(hidden: crate::orphan_prs::Hidden) -> CommandOutcome {
    CommandOutcome::changed(
        serde_json::json!({ "hidden": hidden }),
        StateChange::new("planning", "orphans", "changed"),
    )
}

fn planning_hide_pr(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let pr = planning_find_orphan(context, param_i64(params, "pr")?)?;
    let entry = crate::orphan_prs::HiddenEntry {
        id: pr.id.to_string(),
        label: pr.title,
    };
    crate::orphan_prs::hide(context.db, "pr", entry)
        .map(planning_hidden_changed)
        .map_err(planning_error)
}

fn planning_unhide_pr(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = param_i64(params, "pr")?.to_string();
    crate::orphan_prs::unhide(context.db, "pr", &id)
        .map(planning_hidden_changed)
        .map_err(planning_error)
}

fn planning_hide_repo(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let repo = required_str(params, "repo")?;
    let (prs, _, _) = planning_orphan_list(context, None)?;
    let found = prs
        .iter()
        .find(|p| p.repo_id == repo || p.repo.eq_ignore_ascii_case(&repo))
        .ok_or_else(|| {
            planning_error(format!("No orphaned PR of yours is in a repo named {repo}"))
        })?;
    let entry = crate::orphan_prs::HiddenEntry {
        id: found.repo_id.clone(),
        label: found.repo.clone(),
    };
    crate::orphan_prs::hide(context.db, "repo", entry)
        .map(planning_hidden_changed)
        .map_err(planning_error)
}

fn planning_unhide_repo(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let repo = required_str(params, "repo")?;
    let hidden = crate::orphan_prs::load_hidden(context.db).map_err(planning_error)?;
    let id = hidden
        .repos
        .iter()
        .find(|h| h.id == repo || h.label.eq_ignore_ascii_case(&repo))
        .map(|h| h.id.clone())
        .unwrap_or(repo);
    crate::orphan_prs::unhide(context.db, "repo", &id)
        .map(planning_hidden_changed)
        .map_err(planning_error)
}

/// Links an orphaned PR to one of your stories or a task of a sprint story.
fn planning_link_pr(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let pr = planning_find_orphan(context, param_i64(params, "pr")?)?;
    let item = param_i64(params, "item")?;
    if item < 0 {
        // A drafted story: add_to_draft refuses a temporary id it doesn't hold.
        return planning_add(
            context,
            crate::ado_planning::Change::LinkPr {
                id: item,
                rev: 0,
                pr: crate::ado_planning::PrRef {
                    id: pr.id,
                    project_id: pr.project_id,
                    repo_id: pr.repo_id,
                    title: pr.title,
                },
            },
        );
    }
    let data = planning_data(context)?;
    let rev = data
        .items
        .iter()
        .filter(|i| i.kind == "User Story" && i.state != "Removed")
        .find(|i| i.id == item)
        .map(|i| i.rev)
        .or_else(|| {
            // Tasks of every story in the selected sprint, as the tab offers them.
            data.items
                .iter()
                .filter(|s| {
                    s.kind == "User Story"
                        && s.state != "Removed"
                        && s.iteration_path == data.selected_sprint
                })
                .flat_map(|s| s.tasks.iter())
                .find(|t| t.id == item)
                .map(|t| t.rev)
        })
        .ok_or_else(|| {
            planning_error(format!(
                "{item} isn't one of your stories or a task of a sprint story"
            ))
        })?;
    planning_add(
        context,
        crate::ado_planning::Change::LinkPr {
            id: item,
            rev,
            pr: crate::ado_planning::PrRef {
                id: pr.id,
                project_id: pr.project_id,
                repo_id: pr.repo_id,
                title: pr.title,
            },
        },
    )
}

fn planning_gateway<'a>(
    context: &CommandContext<'a>,
) -> Result<
    (
        &'a dyn crate::ado_planning::PlanningGateway,
        crate::ado_planning::PlanningConnection,
    ),
    AgentError,
> {
    let gateway = context.planning.ok_or_else(|| {
        AgentError::new(
            "NO_PLANNING",
            "This build cannot read ADO planning data",
            "Report this as a bug.",
        )
    })?;
    let conn = crate::ado_planning::load_connection(context.db)
        .map_err(planning_error)?
        .ok_or_else(|| planning_error("Planning isn't connected to a team yet".into()))?;
    Ok((gateway, conn))
}

fn planning_ktlo(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let (gateway, conn) = planning_gateway(context)?;
    let feature = match crate::ado_planning::ktlo_id(context.db).map_err(planning_error)? {
        Some(id) => Some(gateway.ktlo(&conn, id).map_err(planning_error)?),
        None => None,
    };
    Ok(CommandOutcome::read(serde_json::json!({ "ktlo": feature })))
}

fn planning_set_ktlo(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let link = required_str(params, "link")?;
    let (gateway, conn) = planning_gateway(context)?;
    let feature = gateway.check_ktlo(&conn, &link).map_err(planning_error)?;
    crate::ado_planning::save_ktlo(context.db, feature.id).map_err(planning_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "ktlo": feature }),
        StateChange::new("planning", "ktlo", "changed"),
    ))
}

/// Drafts a new story under the KTLO feature, with the PR linked to it.
fn planning_ktlo_story(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    use crate::ado_planning::{Change, PrRef};
    let (gateway, conn) = planning_gateway(context)?;
    let id = crate::ado_planning::ktlo_id(context.db)
        .map_err(planning_error)?
        .ok_or_else(|| {
            planning_error("Set the KTLO feature first (planning.set_ktlo link=…)".into())
        })?;
    let feature = gateway.ktlo(&conn, id).map_err(planning_error)?;
    if let Some(problem) = feature.problem {
        return Err(planning_error(problem));
    }
    let pr = planning_find_orphan(context, param_i64(params, "pr")?)?;
    let title = match params.get("title") {
        None | Some(serde_json::Value::Null) => pr.title.clone(),
        Some(_) => required_str(params, "title")?,
    };
    if title.trim().is_empty() {
        return Err(planning_error("A KTLO story needs a title".into()));
    }
    let points = match params.get("points") {
        None | Some(serde_json::Value::Null) => Some(1.0),
        Some(_) => param_points(params)?,
    };
    let data = planning_data(context)?;
    let sprints = crate::ado_planning::sprints_from_current(&data.iterations);
    let iteration = match params.get("sprint") {
        None | Some(serde_json::Value::Null) => crate::ado_planning::next_sprint(&data.iterations)
            .map(|i| i.path.clone())
            .ok_or_else(|| planning_error("ADO lists no current or future sprint".into()))?,
        Some(_) => {
            let wanted = required_str(params, "sprint")?;
            sprints
                .iter()
                .find(|i| {
                    i.path.eq_ignore_ascii_case(&wanted) || i.name.eq_ignore_ascii_case(&wanted)
                })
                .map(|i| i.path.clone())
                .ok_or_else(|| {
                    planning_error(format!(
                        "{wanted} isn't a sprint from the current one on: {}",
                        sprints
                            .iter()
                            .map(|i| i.name.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    ))
                })?
        }
    };
    let draft = crate::ado_planning::load_draft(context.db).map_err(planning_error)?;
    let temp_id = draft
        .iter()
        .filter_map(|c| match c {
            Change::CreateFeature { temp_id, .. } | Change::CreateStory { temp_id, .. } => {
                Some(*temp_id)
            }
            _ => None,
        })
        .min()
        .unwrap_or(0)
        .min(0)
        - 1;
    crate::ado_planning::add_to_draft(
        context.db,
        Change::CreateStory {
            temp_id,
            parent: feature.id,
            title: title.trim().to_string(),
            points,
            description: None,
            iteration: Some(iteration.clone()),
            order: None,
        },
    )
    .map_err(planning_error)?;
    let draft = crate::ado_planning::add_to_draft(
        context.db,
        Change::LinkPr {
            id: temp_id,
            rev: 0,
            pr: PrRef {
                id: pr.id,
                project_id: pr.project_id,
                repo_id: pr.repo_id,
                title: pr.title,
            },
        },
    )
    .map_err(planning_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "draft": draft.len(), "story": temp_id, "sprint": iteration, "points": points }),
        StateChange::new("planning", "draft", "changed"),
    ))
}

fn planning_task_state(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    use crate::ado_planning::Change;
    let id = param_i64(params, "task")?;
    let state = required_str(params, "state")?;
    if !crate::ado_planning::SETTABLE_STATES.contains(&state.as_str()) {
        return Err(planning_error(format!(
            "\"{state}\" isn't a state Planning sets; use New, Active, Blocked, Resolved or Closed"
        )));
    }
    let data = planning_data(context)?;
    let task = crate::ado_planning::sprint_summary(&data)
        .stories
        .into_iter()
        .flat_map(|s| s.tasks)
        .find(|t| t.id == id)
        .ok_or_else(|| {
            planning_error(format!(
                "{id} isn't a task of a story in the selected sprint"
            ))
        })?;
    if task.state == state {
        let base = crate::ado_planning::load_draft(context.db).map_err(planning_error)?;
        let next: Vec<Change> = base
            .iter()
            .filter(|c| !matches!(c, Change::SetState { id: t, .. } if *t == id))
            .cloned()
            .collect();
        crate::ado_planning::replace_draft(context.db, &next, Some(&base))
            .map_err(planning_error)?;
        return Ok(CommandOutcome::changed(
            serde_json::json!({ "draft": next.len() }),
            StateChange::new("planning", "draft", "changed"),
        ));
    }
    planning_add(
        context,
        Change::SetState {
            id,
            rev: task.rev,
            state,
        },
    )
}

fn planning_add_story(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let feature = param_i64(params, "feature")?;
    let title = required_str(params, "title")?;
    if title.trim().is_empty() {
        return Err(planning_error("A story needs a title".into()));
    }
    let points = param_points(params)?;
    let draft = crate::ado_planning::load_draft(context.db).map_err(planning_error)?;
    let known_new_feature = draft.iter().any(|c| matches!(c, crate::ado_planning::Change::CreateFeature { temp_id, .. } if *temp_id == feature));
    if !known_new_feature {
        let data = planning_data(context)?;
        if !data
            .items
            .iter()
            .any(|i| i.id == feature && i.kind == "Feature")
        {
            return Err(planning_error(format!(
                "Feature {feature} isn't one of your open features"
            )));
        }
    }
    let temp_id = draft
        .iter()
        .filter_map(|c| match c {
            crate::ado_planning::Change::CreateFeature { temp_id, .. }
            | crate::ado_planning::Change::CreateStory { temp_id, .. } => Some(*temp_id),
            _ => None,
        })
        .min()
        .unwrap_or(0)
        .min(0)
        - 1;
    planning_add(
        context,
        crate::ado_planning::Change::CreateStory {
            temp_id,
            parent: feature,
            title: title.trim().to_string(),
            points,
            description: None,
            iteration: None,
            order: None,
        },
    )
}

fn planning_publish(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let (_guard, draft) = crate::ado_planning::start_publish(context.db).map_err(planning_error)?;
    let data = planning_data(context)?;
    let gateway = context.planning.expect("checked by planning_data");
    let result = gateway.publish(&data, &draft).map_err(planning_error)?;
    crate::ado_planning::save_draft(context.db, &result.remaining).map_err(planning_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!(result),
        StateChange::new("planning", "draft", "published"),
    ))
}

fn inbox_read(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = required_str(params, "id")?;
    let read = inbox_bool(params, "read")?;
    crate::pr_inbox::set_read(context.db, &id, read).map_err(inbox_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({"id":id,"is_read":read}),
        StateChange::new("pr_inbox", id, "read"),
    ))
}

fn inbox_mute(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let id = required_str(params, "id")?;
    let rule = crate::pr_inbox::mute(context.db, &id).map_err(inbox_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!(rule),
        StateChange::new("pr_inbox", id, "muted"),
    ))
}

fn inbox_unmute_all(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let cleared = crate::pr_inbox::reset_mutes(context.db).map_err(inbox_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({"cleared": cleared}),
        StateChange::new("pr_inbox", "mutes", "reset"),
    ))
}

fn ws_list(
    context: &CommandContext,
    _params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let Caller::Agent {
        tile_id,
        workstream_id,
        ..
    } = caller
    else {
        return Ok(CommandOutcome::read(
            serde_json::json!({ "workstreams": [] }),
        ));
    };
    // Only what this session may act on. Listing everything would tell an agent
    // about work it cannot touch and invite it to try.
    let mut statement = context
        .db
        .prepare(
            "SELECT id, name, status, created_by_session FROM workstreams
             WHERE id = ?1 OR created_by_session = ?2 ORDER BY created_at DESC",
        )
        .map_err(db_error)?;
    let rows = statement
        .query_map([workstream_id, tile_id], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "status": row.get::<_, String>(2)?,
                "createdBySession": row.get::<_, Option<String>>(3)?,
            }))
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    Ok(CommandOutcome::read(
        serde_json::json!({ "workstreams": rows }),
    ))
}

/// Workstream kinds an agent may create.
const WORKSTREAM_TYPES: &[&str] = &["worktree", "base_repo", "standalone"];

fn ws_create(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let name = required_str(params, "name")?;

    // Explicit rather than inferred. The first version defaulted to
    // "standalone" and passed `branch` straight through to a column, so a
    // request that asked for a worktree got a workstream that merely *recorded*
    // a branch name: no worktree, no directory, nothing to open.
    let kind = optional_str(params, "type").unwrap_or_else(|| "worktree".to_string());
    if !WORKSTREAM_TYPES.contains(&kind.as_str()) {
        return Err(AgentError::new(
            "BAD_TYPE",
            format!("Unknown workstream type: {kind}"),
            format!("Use one of: {}.", WORKSTREAM_TYPES.join(", ")),
        ));
    }

    let branch = optional_str(params, "branch");
    if branch.is_some() && kind != "worktree" {
        return Err(AgentError::new(
            "BRANCH_NEEDS_WORKTREE",
            format!("branch was given but type is {kind}"),
            "Pass type=worktree to get a worktree on that branch, or drop branch=.",
        ));
    }

    let created_by_session = match caller {
        Caller::Agent { tile_id, .. } => Some(tile_id.clone()),
        Caller::Human => None,
    };

    // Checked before anything is made on disk.
    let topic_id = match optional_str(params, "topic") {
        Some(_) => Some(target_topic(context, params)?.id),
        None => None,
    };

    let (directory, project_id, worktree_branch) = match kind.as_str() {
        "worktree" => {
            let repo = required_str(params, "repo").map_err(|_| {
                AgentError::new(
                    "MISSING_PARAM",
                    "A worktree workstream needs a repository",
                    "Run repo.list, then pass repo=<id>.",
                )
            })?;
            let branch = branch.clone().ok_or_else(|| {
                AgentError::new(
                    "MISSING_PARAM",
                    "A worktree workstream needs a branch",
                    "Pass branch=<name>. An existing branch is checked out; a new one is created.",
                )
            })?;
            let project = load_project(context.db, &repo)?;
            let provisioner = context.provisioner()?;

            let derived = provisioner
                .derive_worktree_path(&project.directory, &branch)
                .map_err(|error| {
                    AgentError::new("WORKTREE_PATH_FAILED", error, "Check the repository path.")
                })?;
            if derived.exists {
                return Err(AgentError::new(
                    "WORKTREE_EXISTS",
                    format!("There is already a directory at {}", derived.path),
                    "Use a different branch, or ask the human whether to reuse that worktree.",
                ));
            }

            // Provision before recording. The failure this replaces left a
            // workstream row pointing at a worktree that was never created, so
            // it opened empty; if git fails now, nothing is written at all.
            let path = provisioner
                .create_worktree(
                    &project.directory,
                    &branch,
                    optional_str(params, "base").as_deref(),
                )
                .map_err(|error| {
                    AgentError::new(
                        "WORKTREE_FAILED",
                        error,
                        "Check the branch name and that the repository is clean.",
                    )
                })?;
            (Some(path), Some(project.id), Some(branch))
        }
        "base_repo" => {
            let repo = required_str(params, "repo").map_err(|_| {
                AgentError::new(
                    "MISSING_PARAM",
                    "A base_repo workstream needs a repository",
                    "Run repo.list, then pass repo=<id>.",
                )
            })?;
            let project = load_project(context.db, &repo)?;
            (Some(project.directory), Some(project.id), None)
        }
        _ => {
            let directory = required_str(params, "directory").map_err(|_| {
                AgentError::new(
                    "MISSING_PARAM",
                    "A standalone workstream needs a directory",
                    "Pass directory=<absolute path>, or use type=worktree with repo= and branch=.",
                )
            })?;
            (Some(directory), optional_str(params, "repo"), None)
        }
    };

    let workstream = crate::insert_workstream(
        context.db,
        crate::NewWorkstream {
            name: name.clone(),
            directory: directory.clone(),
            description: optional_str(params, "description"),
            project_id: project_id.clone(),
            workstream_type: Some(kind.clone()),
            worktree_branch: worktree_branch.clone(),
            // From the resolved identity, never a parameter: provenance is what
            // scope checks read.
            created_by_session,
            topic_id,
            parent_id: None,
        },
    )
    .map_err(|error| {
        AgentError::new(
            "CREATE_FAILED",
            error,
            "Check the name and repository, then retry.",
        )
    })?;

    // A workstream with no tile opens blank. The UI always creates a pinned
    // session tile here, so an agent-made one gets the same.
    let tile_config = serde_json::json!({
        "session_name": name,
        "cwd": directory,
        "is_resumed": false,
        "pinned": true,
        "created_at": crate::now(),
    })
    .to_string();
    let tile = crate::insert_tile(
        context.db,
        &workstream.id,
        "copilot_session",
        Some(name.clone()),
        Some(tile_config),
    )
    .map_err(|error| {
        AgentError::new(
            "TILE_FAILED",
            error,
            "The workstream exists but has no session tile; open it in the app.",
        )
    })?;
    crate::handoff::give_topic_context(context.db, &workstream.id, &tile.id)
        .map_err(topic_error)?;

    let change = StateChange::new("workstream", &workstream.id, "created");
    Ok(CommandOutcome::changed(
        serde_json::json!({
            "id": workstream.id,
            "name": workstream.name,
            "type": kind,
            "status": workstream.status,
            "directory": directory,
            "repoId": project_id,
            "branch": worktree_branch,
            "tileId": tile.id,
        }),
        change,
    ))
}

/// A repository the app knows about.
struct ProjectRow {
    id: String,
    directory: String,
}

fn load_project(db: &Connection, repo: &str) -> Result<ProjectRow, AgentError> {
    // Accept an id or a name, because an agent reading repo.list output has
    // both in front of it and either is a reasonable thing to type.
    db.query_row(
        "SELECT id, directory FROM projects
         WHERE (id = ?1 OR name = ?1) AND archived = 0",
        [repo],
        |row| {
            Ok(ProjectRow {
                id: row.get(0)?,
                directory: row.get(1)?,
            })
        },
    )
    .map_err(|_| {
        AgentError::new(
            "NO_SUCH_REPO",
            format!("No repository matches {repo}"),
            "Run repo.list to see the available repositories and their ids.",
        )
    })
}

fn repo_list(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    context.caller()?;
    let filter = optional_str(params, "filter").unwrap_or_else(|| "not_archived".to_string());
    let where_clause = match filter.as_str() {
        "not_archived" => "WHERE p.archived = 0",
        "non_dormant" => {
            "WHERE p.archived = 0
             AND EXISTS (
                 SELECT 1 FROM workstreams w
                 WHERE w.project_id = p.id
                   AND w.status NOT IN ('archived', 'archiving')
             )"
        }
        "all" => "",
        _ => {
            return Err(AgentError::new(
                "INVALID_FILTER",
                format!("Unknown repository filter: {filter}"),
                "Use filter=not_archived, filter=non_dormant, or filter=all.",
            ))
        }
    };
    let query = format!(
        "SELECT p.id, p.name, p.directory, p.archived,
                (
                    SELECT COUNT(*) FROM workstreams w
                    WHERE w.project_id = p.id
                      AND w.status NOT IN ('archived', 'archiving')
                )
         FROM projects p
         {where_clause}
         ORDER BY p.name"
    );
    let mut statement = context.db.prepare(&query).map_err(db_error)?;
    let rows = statement
        .query_map([], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "directory": row.get::<_, String>(2)?,
                "archived": row.get::<_, i64>(3)? != 0,
                "activeWorkstreamCount": row.get::<_, i64>(4)?,
            }))
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    Ok(CommandOutcome::read(serde_json::json!({ "repos": rows })))
}

fn set_repo_archived(
    context: &CommandContext,
    params: &serde_json::Value,
    archived: bool,
) -> Result<CommandOutcome, AgentError> {
    context.caller()?;
    let repo = required_str(params, "repo")?;
    let id = context
        .db
        .query_row(
            "SELECT id FROM projects WHERE id = ?1 OR name = ?1",
            [&repo],
            |row| row.get::<_, String>(0),
        )
        .map_err(|_| {
            AgentError::new(
                "NO_SUCH_REPO",
                format!("No repository matches {repo}"),
                "Run repo.list to see non-archived repositories, or open Repos in the app to inspect archived ones.",
            )
        })?;
    context
        .db
        .execute(
            "UPDATE projects SET archived = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![archived, crate::now(), id],
        )
        .map_err(db_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({
            "id": id,
            "archived": archived,
        }),
        StateChange::new(
            "project",
            &id,
            if archived { "archived" } else { "unarchived" },
        ),
    ))
}

fn repo_archive(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    set_repo_archived(context, params, true)
}

fn repo_unarchive(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    set_repo_archived(context, params, false)
}

fn parsed_json(text: Option<String>) -> serde_json::Value {
    text.and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn ws_get(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let id = required_str(params, "id")?;
    may_act_on(context.db, caller, &id)?;
    // Enough to verify the result of a create without opening the app, which
    // the previous id/name/status listing could not do.
    let detail = context
        .db
        .query_row(
            "SELECT w.id, w.name, w.status, w.directory, w.workstream_type,
                    w.worktree_branch, w.project_id, p.name,
                    (SELECT COUNT(*) FROM tiles t WHERE t.workstream_id = w.id),
                    (SELECT json_object('id', s.id, 'name', s.name) FROM workstreams s WHERE s.id = w.parent_id),
                    (SELECT json_group_array(json_object('id', c.id, 'name', c.name)) FROM workstreams c WHERE c.parent_id = w.id),
                    w.topic_id, (SELECT name FROM topics WHERE id = w.topic_id)
             FROM workstreams w LEFT JOIN projects p ON p.id = w.project_id
             WHERE w.id = ?1",
            [&id],
            |row| {
                Ok(serde_json::json!({
                    "id": row.get::<_, String>(0)?,
                    "name": row.get::<_, String>(1)?,
                    "status": row.get::<_, String>(2)?,
                    "directory": row.get::<_, Option<String>>(3)?,
                    "type": row.get::<_, Option<String>>(4)?,
                    "branch": row.get::<_, Option<String>>(5)?,
                    "repoId": row.get::<_, Option<String>>(6)?,
                    "repoName": row.get::<_, Option<String>>(7)?,
                    "tileCount": row.get::<_, i64>(8)?,
                    "startedFrom": parsed_json(row.get(9)?),
                    "started": parsed_json(row.get(10)?),
                    "topicId": row.get::<_, Option<String>>(11)?,
                    "topicName": row.get::<_, Option<String>>(12)?,
                }))
            },
        )
        .map_err(|_| {
            AgentError::new(
                "NO_SUCH_WORKSTREAM",
                format!("No workstream with id {id}"),
                "Run ws.list to see the workstreams you can act on.",
            )
        })?;
    Ok(CommandOutcome::read(detail))
}

fn ws_update(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let id = required_str(params, "id")?;
    may_act_on(context.db, caller, &id)?;

    let name = optional_str(params, "name");
    let description = optional_str(params, "description");
    if name.is_none() && description.is_none() {
        return Err(AgentError::new(
            "NOTHING_TO_UPDATE",
            "No updatable field was given",
            "Pass name=<value> or description=<value>.",
        ));
    }
    context
        .db
        .execute(
            "UPDATE workstreams
             SET name = COALESCE(?2, name),
                 description = COALESCE(?3, description),
                 updated_at = ?4
             WHERE id = ?1",
            rusqlite::params![id, name, description, crate::now()],
        )
        .map_err(db_error)?;
    let change = StateChange::new("workstream", &id, "updated");
    Ok(CommandOutcome::changed(
        serde_json::json!({ "id": id, "updated": true }),
        change,
    ))
}

/// Resolves which workstream a `pr.*` command acts on.
///
/// Defaults to the caller's own, because "link this PR" almost always means the
/// workstream the agent is sitting in, and making it type an id it already
/// implicitly knows is friction that invites mistakes. An explicit `ws=` is
/// still scope-checked.
fn target_workstream(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<String, AgentError> {
    let caller = context.caller()?;
    let id = match optional_str(params, "ws") {
        Some(explicit) => explicit,
        None => caller
            .workstream_id()
            .ok_or_else(|| {
                AgentError::new(
                    "NO_WORKSTREAM",
                    "This session is not attached to a workstream",
                    "Pass ws=<id> to say which workstream you mean.",
                )
            })?
            .to_string(),
    };
    may_act_on(context.db, caller, &id)?;
    Ok(id)
}

fn parse_pr(
    params: &serde_json::Value,
) -> Result<crate::pull_requests::PullRequestRef, AgentError> {
    let url = required_str(params, "url")?;
    crate::pull_requests::parse_pull_request_url(&url).map_err(|error| {
        AgentError::new(
            "BAD_PR_URL",
            error,
            "Paste the pull request URL from the browser, e.g. https://dev.azure.com/<org>/<project>/_git/<repo>/pullrequest/<id>",
        )
    })
}

fn pr_link(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream_id = target_workstream(context, params)?;
    let pr = parse_pr(params)?;
    let note = optional_str(params, "note");
    let now = crate::now();

    // Ask first purely so the answer can say whether this was new. The insert
    // below is still ON CONFLICT rather than conditional, so two agents racing
    // cannot both insert; this read only affects the wording of the reply.
    let already_linked: bool = context
        .db
        .query_row(
            "SELECT 1 FROM workstream_pull_requests WHERE workstream_id = ?1 AND identity = ?2",
            rusqlite::params![workstream_id, pr.identity()],
            |_| Ok(true),
        )
        .optional()
        .map_err(db_error)?
        .unwrap_or(false);

    // Idempotent: an agent that retries, or links a PR someone already linked,
    // should get the existing link rather than an error it has to interpret.
    context
        .db
        .execute(
            "INSERT INTO workstream_pull_requests
                (id, workstream_id, url, organization, project, repository, number,
                 identity, note, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
             ON CONFLICT(workstream_id, identity) DO UPDATE SET
                url = excluded.url,
                note = COALESCE(excluded.note, workstream_pull_requests.note),
                updated_at = excluded.updated_at",
            rusqlite::params![
                uuid::Uuid::new_v4().to_string(),
                workstream_id,
                pr.url,
                pr.organization,
                pr.project,
                pr.repository,
                pr.number,
                pr.identity(),
                note,
                now,
            ],
        )
        .map_err(db_error)?;

    let id: String = context
        .db
        .query_row(
            "SELECT id FROM workstream_pull_requests WHERE workstream_id = ?1 AND identity = ?2",
            rusqlite::params![workstream_id, pr.identity()],
            |row| row.get(0),
        )
        .map_err(db_error)?;

    Ok(CommandOutcome::changed(
        serde_json::json!({
            "id": id,
            "workstreamId": workstream_id,
            "label": pr.label(),
            "url": pr.url,
            "number": pr.number,
            "repository": pr.repository,
            "alreadyLinked": already_linked,
        }),
        StateChange::new("workstream", &workstream_id, "pr_linked"),
    ))
}

fn pr_unlink(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream_id = target_workstream(context, params)?;
    // By URL or by the link id from pr.list -- an agent has whichever is to
    // hand, and requiring the other is needless friction.
    let identity = match optional_str(params, "url") {
        Some(_) => Some(parse_pr(params)?.identity()),
        None => None,
    };
    let link_id = optional_str(params, "id");
    if identity.is_none() && link_id.is_none() {
        return Err(AgentError::new(
            "MISSING_PARAM",
            "Say which link to remove",
            "Pass url=<pull request url>, or id=<link id from pr.list>.",
        ));
    }

    let removed = context
        .db
        .execute(
            "DELETE FROM workstream_pull_requests
             WHERE workstream_id = ?1 AND (identity = ?2 OR id = ?3)",
            rusqlite::params![workstream_id, identity, link_id],
        )
        .map_err(db_error)?;
    if removed == 0 {
        return Err(AgentError::new(
            "NO_SUCH_LINK",
            "That pull request is not linked to this workstream",
            "Run pr.list to see what is linked.",
        ));
    }

    Ok(CommandOutcome::changed(
        serde_json::json!({ "workstreamId": workstream_id, "removed": removed }),
        StateChange::new("workstream", &workstream_id, "pr_unlinked"),
    ))
}

fn pr_list(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream_id = target_workstream(context, params)?;
    let mut statement = context
        .db
        .prepare(
            "SELECT id, url, repository, number, note, created_at
             FROM workstream_pull_requests
             WHERE workstream_id = ?1
             ORDER BY created_at DESC",
        )
        .map_err(db_error)?;
    let rows = statement
        .query_map([&workstream_id], |row| {
            let repository: String = row.get(2)?;
            let number: i64 = row.get(3)?;
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "url": row.get::<_, String>(1)?,
                // Precomputed so a listing is readable without the caller
                // having to reassemble it from parts.
                "label": format!("{repository}#{number}"),
                "repository": repository,
                "number": number,
                "note": row.get::<_, Option<String>>(4)?,
                "linkedAt": row.get::<_, String>(5)?,
            }))
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;

    Ok(CommandOutcome::read(serde_json::json!({
        "workstreamId": workstream_id,
        "pullRequests": rows,
    })))
}

fn topic_error(error: String) -> AgentError {
    AgentError::new(
        "TOPIC_ERROR",
        error,
        "Run topic.list to see the topics, or topic.log to see this one's entries.",
    )
}

/// The topic `topic=` names, or the caller's own.
fn target_topic(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<crate::topics::Topic, AgentError> {
    let Some(wanted) = optional_str(params, "topic") else {
        let id =
            crate::topics::topic_of(context.db, &own_workstream(context)?).map_err(topic_error)?;
        return crate::topics::get_topic(context.db, &id).map_err(topic_error);
    };
    let mut found = crate::topics::find_topics(context.db, &wanted).map_err(topic_error)?;
    match found.len() {
        1 => Ok(found.remove(0)),
        0 => Err(no_such_topic(context.db, &wanted)),
        _ => Err(ambiguous_topic(&wanted, &found)),
    }
}

fn ambiguous_topic(wanted: &str, found: &[crate::topics::Topic]) -> AgentError {
    let ids: Vec<_> = found.iter().map(|t| t.id.as_str()).collect();
    AgentError::new(
        "AMBIGUOUS_TOPIC",
        format!("{} topics are named {wanted}", found.len()),
        format!("Pass topic=<id>, one of: {}.", ids.join(", ")),
    )
}

fn no_such_topic(db: &Connection, wanted: &str) -> AgentError {
    let folded = wanted.trim().to_lowercase();
    let close: Vec<String> = crate::topics::list_topics(db)
        .unwrap_or_default()
        .into_iter()
        .filter(|t| t.status == "active")
        .map(|t| t.name)
        .filter(|name| {
            let name = name.to_lowercase();
            name.contains(&folded)
                || folded.contains(&name)
                || folded
                    .split_whitespace()
                    .any(|w| w.len() > 3 && name.contains(w))
        })
        .take(5)
        .collect();
    let hint = if close.is_empty() {
        "Run topic.list to see the topics.".to_string()
    } else {
        format!(
            "Did you mean: {}? Run topic.list to see them all.",
            close.join(", ")
        )
    };
    AgentError::new(
        "NO_SUCH_TOPIC",
        format!("There is no topic named {wanted}"),
        hint,
    )
}

fn topic_json(
    db: &Connection,
    topic: &crate::topics::Topic,
) -> Result<serde_json::Value, AgentError> {
    let names = |sql: &str| -> Result<Vec<String>, AgentError> {
        let mut statement = db.prepare(sql).map_err(db_error)?;
        let rows = statement
            .query_map([&topic.id], |r| r.get(0))
            .map_err(db_error)?;
        rows.collect::<Result<_, _>>().map_err(db_error)
    };
    Ok(serde_json::json!({
        "id": topic.id,
        "name": topic.name,
        "status": topic.status,
        "tags": names("SELECT t.name FROM topic_tags x JOIN tags t ON t.id = x.tag_id WHERE x.topic_id = ?1 ORDER BY t.name")?,
        "repos": names("SELECT p.name FROM topic_repos x JOIN projects p ON p.id = x.project_id WHERE x.topic_id = ?1 ORDER BY p.name")?,
        "logEntries": topic.log_count,
    }))
}

fn topic_list(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    context.caller()?;
    let all = match optional_str(params, "filter").as_deref() {
        None | Some("active") => false,
        Some("all") => true,
        Some(other) => {
            return Err(AgentError::new(
                "BAD_PARAMS",
                format!("Unknown filter: {other}"),
                "Use filter=active or filter=all.",
            ))
        }
    };
    let topics = crate::topics::list_topics(context.db)
        .map_err(topic_error)?
        .iter()
        .filter(|t| all || t.status == "active")
        .map(|t| topic_json(context.db, t))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(CommandOutcome::read(
        serde_json::json!({ "topics": topics }),
    ))
}

fn topic_get(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let topic = target_topic(context, params)?;
    let mut data = topic_json(context.db, &topic)?;
    let mut statement = context
        .db
        .prepare("SELECT id, name, status, outcome FROM workstreams WHERE topic_id = ?1 ORDER BY created_at")
        .map_err(db_error)?;
    let workstreams = statement
        .query_map([&topic.id], |r| {
            Ok(serde_json::json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "status": r.get::<_, String>(2)?,
                "outcome": r.get::<_, Option<String>>(3)?,
            }))
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    data["workstreams"] = serde_json::json!(workstreams);
    data["links"] = serde_json::json!(topic.links);
    Ok(CommandOutcome::read(data))
}

fn topic_create(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    context.caller()?;
    let name = required_str(params, "name")?;
    // A second topic by the same name is nearly always a slip, and makes both hard to name.
    if let Some(existing) = crate::topics::find_topics(context.db, &name)
        .map_err(topic_error)?
        .iter()
        .find(|t| t.status == "active")
    {
        return Err(AgentError::new(
            "TOPIC_EXISTS",
            format!("There is already a topic named {}", existing.name),
            format!("Use topic={}.", existing.id),
        ));
    }
    let repo = match optional_str(params, "repo") {
        Some(repo) => Some(load_project(context.db, &repo)?.id),
        None => None,
    };
    let topic =
        crate::topics::create_topic(context.db, &name, repo.as_deref()).map_err(topic_error)?;
    Ok(CommandOutcome::changed(
        topic_json(context.db, &topic)?,
        StateChange::new("topic", &topic.id, "created"),
    ))
}

fn topic_move(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream = target_workstream(context, params)?;
    required_str(params, "topic")?;
    let topic = target_topic(context, params)?;
    crate::topics::move_workstream(context.db, &workstream, &topic.id).map_err(topic_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "workstreamId": workstream, "topic": topic.name }),
        StateChange::new("topic", &topic.id, "moved"),
    ))
}

fn topic_tag(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let topic = target_topic(context, &serde_json::Value::Null)?;
    let tags = crate::topics::list_tags(context.db).map_err(topic_error)?;
    let find = |key: &str| -> Result<Option<String>, AgentError> {
        let Some(name) = optional_str(params, key) else {
            return Ok(None);
        };
        let folded = name.trim().to_lowercase();
        let known = tags
            .iter()
            .find(|t| t.name.to_lowercase() == folded)
            .map(|t| t.id.clone());
        known.map(Some).ok_or_else(|| {
            let names: Vec<_> = tags.iter().map(|t| t.name.as_str()).collect();
            AgentError::new(
                "NO_SUCH_TAG",
                format!("There is no tag named {name}"),
                format!(
                    "Tags: {}. Ask the user to create a new one in the app.",
                    names.join(", ")
                ),
            )
        })
    };
    let (add, remove) = (find("add")?, find("remove")?);
    if add.is_none() && remove.is_none() {
        return Err(AgentError::new(
            "MISSING_PARAM",
            "Nothing to change",
            "Pass add=<tag> or remove=<tag>.",
        ));
    }
    let mut ids = topic.tag_ids.clone();
    ids.retain(|id| Some(id) != remove.as_ref() && Some(id) != add.as_ref());
    ids.extend(add);
    crate::topics::set_tags(context.db, &topic.id, &ids).map_err(topic_error)?;
    let topic = crate::topics::get_topic(context.db, &topic.id).map_err(topic_error)?;
    Ok(CommandOutcome::changed(
        topic_json(context.db, &topic)?,
        StateChange::new("topic", &topic.id, "tagged"),
    ))
}

fn entry_number(params: &serde_json::Value, key: &str) -> Result<Option<i64>, AgentError> {
    let value = match params.get(key) {
        None | Some(serde_json::Value::Null) => return Ok(None),
        Some(serde_json::Value::String(text)) => {
            text.trim().trim_start_matches('#').parse::<i64>().ok()
        }
        Some(value) => value.as_i64(),
    };
    value.filter(|n| *n > 0).map(Some).ok_or_else(|| {
        AgentError::new(
            "BAD_PARAMS",
            format!("{key} must be a whole number above 0"),
            format!("For example {key}=3."),
        )
    })
}

fn topic_log(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let topic = target_topic(context, params)?;
    let limit = entry_number(params, "limit")?.unwrap_or(20).min(200) as usize;
    let before = entry_number(params, "before")?.unwrap_or(i64::MAX);
    let replaced = optional_str(params, "replaced").as_deref() == Some("yes");
    let mut entries: Vec<_> = crate::topics::list_log(context.db, &topic.id)
        .map_err(topic_error)?
        .into_iter()
        .filter(|e| e.number < before && (replaced || e.is_current()))
        .rev()
        .collect();
    let more = entries.len() > limit;
    entries.truncate(limit);
    let next = more.then(|| entries.last().map(|e| e.number)).flatten();
    Ok(CommandOutcome::read(
        serde_json::json!({ "topic": topic.name, "entries": entries, "next_before": next }),
    ))
}

fn topic_log_add(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream = own_workstream(context)?;
    let topic = target_topic(context, &serde_json::Value::Null)?;
    let entry = crate::topics::add_log(
        context.db,
        &topic.id,
        &required_str(params, "text")?,
        entry_number(params, "replaces")?,
        Some(&workstream),
    )
    .map_err(topic_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "topic": topic.name, "number": entry.number, "replaces": entry.replaces }),
        StateChange::new("topic", &topic.id, "logged"),
    ))
}

fn topic_link(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let topic = target_topic(context, &serde_json::Value::Null)?;
    let title = optional_str(params, "title").unwrap_or_default();
    let link =
        crate::topics::add_link(context.db, &topic.id, &title, &required_str(params, "url")?)
            .map_err(topic_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!(link),
        StateChange::new("topic", &topic.id, "linked"),
    ))
}

fn ws_finish_proposal(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream = own_workstream(context)?;
    let ask = required_str(params, "ask")?;
    let proposal: crate::handoff::Proposal = serde_json::from_str(&required_str(params, "proposal")?).map_err(|e| {
        AgentError::new(
            "BAD_PROPOSAL",
            format!("The proposal isn't valid JSON: {e}"),
            r#"Send {"outcome": "...", "entries": [{"text": "..."}], "links": [{"title": "...", "url": "https://..."}]}."#,
        )
    })?;
    crate::handoff::save_proposal(context.db, &ask, &workstream, &proposal)
        .map_err(handoff_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "saved": true, "next": "The user chooses what to keep. Nothing else to do." }),
        StateChange::new("ask", &ask, "ready"),
    ))
}

fn handoff_error(error: String) -> AgentError {
    AgentError::new(
        "BRANCH_OFF_FAILED",
        error,
        "Nothing was left behind. Fix the cause, or tell the user.",
    )
}

/// Commands that take seconds of disk or git work, so they hold the database
/// only while they need it. `None` for every other command.
pub fn dispatch_unlocked(
    request: &AgentRequest,
    db: &Mutex<Connection>,
    caller: Option<&Caller>,
    provisioner: &dyn Provisioner,
) -> Option<Result<CommandOutcome, AgentError>> {
    let caller = caller?;
    let with_db =
        |work: &mut dyn FnMut(&Connection) -> Result<(), AgentError>| -> Result<(), AgentError> {
            let db = db.lock().map_err(|_| {
                AgentError::new(
                    "APP_BUSY",
                    "The app's database is temporarily unavailable",
                    "Retry in a moment.",
                )
            })?;
            work(&db)
        };
    match request.cmd.as_str() {
        "ws.branch_off" => Some(branch_off(&with_db, caller, &request.params, provisioner)),
        "ws.parent" => Some(read_parent(&with_db, caller, &request.params)),
        _ => None,
    }
}

type WithDb<'a> =
    &'a dyn Fn(&mut dyn FnMut(&Connection) -> Result<(), AgentError>) -> Result<(), AgentError>;

/// The registry's own handlers, for callers that already hold the lock.
fn ws_branch_off(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    branch_off(
        &|work| work(context.db),
        context.caller()?,
        params,
        context.provisioner()?,
    )
}

fn ws_parent(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    read_parent(&|work| work(context.db), context.caller()?, params)
}

/// A brief is short on purpose. Agents count words roughly, so a little over
/// 400 is let through.
fn check_brief(brief: &str) -> Result<(), AgentError> {
    let words = brief.split_whitespace().count();
    if words <= 450 {
        return Ok(());
    }
    Err(AgentError::new(
        "BAD_PARAMS",
        format!("The brief has {words} words; the limit is 400"),
        "Keep only what the new agent needs to start, and run the command again. It can look up the rest with ws.parent.",
    ))
}

fn branch_off_options(
    db: &Connection,
    caller: &Caller,
    params: &serde_json::Value,
) -> Result<crate::handoff::StartOptions, AgentError> {
    let Caller::Agent {
        tile_id,
        workstream_id,
        ..
    } = caller
    else {
        return Err(AgentError::new(
            "NO_WORKSTREAM",
            "Only a session of a workstream can branch off",
            "Run this from the workstream's Copilot session.",
        ));
    };
    let mode = optional_str(params, "mode").unwrap_or_else(|| "brief".into());
    if !["brief", "fork"].contains(&mode.as_str()) {
        return Err(AgentError::new(
            "BAD_PARAMS",
            format!("Unknown mode: {mode}"),
            "Use mode=brief or mode=fork.",
        ));
    }
    let brief = optional_str(params, "brief");
    if mode == "brief" && brief.is_none() {
        return Err(AgentError::new("MISSING_PARAM", "The new agent needs a brief", "Pass brief=@- with at most 400 words on standard input, or mode=fork to copy the whole conversation."));
    }
    check_brief(brief.as_deref().unwrap_or_default())?;
    let (mut topic_id, mut new_topic) = (None, None);
    if let Some(wanted) = optional_str(params, "topic") {
        let found = crate::topics::find_topics(db, &wanted).map_err(topic_error)?;
        match found.as_slice() {
            [] => new_topic = Some(wanted),
            [one] => topic_id = Some(one.id.clone()),
            many => return Err(ambiguous_topic(&wanted, many)),
        }
    }
    Ok(crate::handoff::StartOptions {
        goal: required_str(params, "goal")?,
        name: optional_str(params, "name"),
        mode: Some(mode),
        brief,
        parent_workstream_id: Some(workstream_id.clone()),
        parent_tile_id: Some(tile_id.clone()),
        topic_id,
        new_topic,
        project_id: match optional_str(params, "repo") {
            Some(repo) => Some(load_project(db, &repo)?.id),
            None => None,
        },
        place: optional_str(params, "place"),
        work_mode: optional_str(params, "work_mode"),
        pipeline: pipeline_start_params(params)?,
        ask: None,
    })
}

/// `template=`, `start_at=`, `when=` and `frequency=` (ADR 064): what a new
/// Pipeline workstream runs; absent when none is given.
fn pipeline_start_params(
    params: &serde_json::Value,
) -> Result<Option<crate::handoff::PipelineStart>, AgentError> {
    let template = optional_str(params, "template");
    let when = optional_str(params, "when");
    let frequency = optional_str(params, "frequency");
    let start_at = optional_str(params, "start_at");
    if template.is_none() && when.is_none() && frequency.is_none() && start_at.is_none() {
        return Ok(None);
    }
    let frequency = match frequency {
        Some(text) => Some(
            crate::pipeline_schedule::parse_frequency(&text).map_err(|e| {
                AgentError::new(
                    "BAD_PARAMS",
                    e,
                    "Use frequency=every:30m, hourly, daily:09:00 or weekly:mon:09:00.",
                )
            })?,
        ),
        None => None,
    };
    let when = when.unwrap_or_else(|| {
        if frequency.is_some() {
            "schedule".into()
        } else {
            "now".into()
        }
    });
    Ok(Some(crate::handoff::PipelineStart {
        template_id: template.unwrap_or_else(|| "one-task".into()),
        inputs: Default::default(),
        start_at,
        when,
        frequency,
    }))
}

fn branch_off(
    with_db: WithDb,
    caller: &Caller,
    params: &serde_json::Value,
    provisioner: &dyn Provisioner,
) -> Result<CommandOutcome, AgentError> {
    let ask = optional_str(params, "ask");
    let mut options = None;
    with_db(&mut |db| {
        options = Some(match &ask {
            // What was chosen in the dialog; the agent only adds the brief.
            Some(ask) => {
                let brief = required_str(params, "brief")?;
                check_brief(&brief)?;
                let asked = crate::handoff::get_ask(db, ask).map_err(handoff_error)?;
                if Some(asked.workstream_id.as_str()) != caller.workstream_id() {
                    return Err(handoff_error(
                        "That request isn't for this workstream.".into(),
                    ));
                }
                let mut options = crate::handoff::claim_brief(db, ask).map_err(handoff_error)?;
                options.brief = Some(brief);
                options
            }
            None => branch_off_options(db, caller, params)?,
        });
        Ok(())
    })?;
    let options = options.unwrap_or_default();
    let created_by = match caller {
        Caller::Agent { tile_id, .. } => Some(tile_id.as_str()),
        Caller::Human => None,
    };
    let started =
        start_workstream(with_db, &options, provisioner, created_by).map_err(handoff_error);
    with_db(&mut |db| {
        match (&ask, &started) {
            (Some(ask), Ok(_)) => crate::handoff::remove_ask(db, ask),
            (Some(ask), Err(error)) => crate::handoff::fail_ask(db, ask, &error.message),
            (None, _) => Ok(()),
        }
        .map_err(handoff_error)
    })?;
    let (started, left_behind) = started?;
    let change = StateChange::new("workstream", &started.workstream_id, "started");
    let mut data = serde_json::json!(started);
    if left_behind > 0 {
        data["warning"] = serde_json::json!(format!("{left_behind} files with uncommitted changes stay here; the new workstream doesn't have them. Tell the user."));
    }
    Ok(CommandOutcome::changed(data, change))
}

/// Plans, makes and records a workstream, holding the database only to read
/// and to save. Shared with the app's own commands.
pub fn start_workstream(
    with_db: WithDb,
    options: &crate::handoff::StartOptions,
    provisioner: &dyn Provisioner,
    created_by: Option<&str>,
) -> Result<(crate::handoff::Started, usize), String> {
    use crate::handoff;
    let as_agent = |e: String| handoff_error(e);
    let mut plan = None;
    with_db(&mut |db| {
        plan = Some(handoff::plan(db, options).map_err(as_agent)?);
        Ok(())
    })
    .map_err(|e| e.message)?;
    let plan = plan.ok_or("Nothing was planned.")?;
    let left_behind = plan.preview(provisioner).left_behind;
    let home = dirs::home_dir().ok_or("no home directory")?;
    let sessions = crate::session_fork::sessions_root()?;
    let made = handoff::make(&plan, provisioner, &home, &sessions)?;
    let mut started = None;
    let saved = with_db(&mut |db| {
        started = Some(handoff::record(db, &plan, &made, created_by).map_err(as_agent)?);
        Ok(())
    });
    if let Err(error) = saved {
        handoff::undo(&made, provisioner, &sessions);
        return Err(error.message);
    }
    let started = started.ok_or("Nothing was saved.")?;
    // A pipeline chosen to run now starts on the new workstream's session (ADR 064).
    let chosen = options.pipeline.clone().unwrap_or_default();
    if options.work_mode() == "pipeline" && chosen.starts_now() {
        let mut run = None;
        let mut notices = vec![];
        with_db(&mut |db| {
            let config = crate::pipelines::pipeline(db, &started.workstream_id)
                .map_err(as_agent)?
                .ok_or_else(|| as_agent("The pipeline wasn't saved.".into()))?
                .config;
            run = Some(
                crate::pipelines::start(
                    db,
                    &crate::pipeline_commands::session_root(),
                    &started.workstream_id,
                    config,
                    chosen.start_at.as_deref().filter(|s| !s.is_empty()),
                    "manual",
                    &mut notices,
                )
                .map_err(as_agent)?,
            );
            Ok(())
        })
        .map_err(|e| e.message)?;
        crate::pipelines::announce(notices);
        if let Some(run) = run {
            crate::pipelines::kick(&run.id);
        }
    }
    Ok((started, left_behind))
}

fn read_parent(
    with_db: WithDb,
    caller: &Caller,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let own = caller
        .workstream_id()
        .map(str::to_string)
        .unwrap_or_default();
    let query = optional_str(params, "query");
    let limit = entry_number(params, "limit")?.unwrap_or(10).min(50) as usize;
    let from = entry_number(params, "from")?;
    let mut found = None;
    with_db(&mut |db| {
        found = Some(
            crate::handoff::parent_session(db, &own)
                .map_err(|e| AgentError::new("NO_PARENT", e, "Ask the user instead."))?,
        );
        Ok(())
    })?;
    let (name, session) = found.unwrap_or_default();
    let read = crate::session_poller::session_state_dir(&session)
        .and_then(|dir| crate::session_fork::read_messages(&dir, query.as_deref()))
        .map_err(|e| AgentError::new("NO_PARENT", e, "Ask the user instead."))?;
    let total = read.len();
    let mut messages: Vec<_> = match from {
        Some(from) => read
            .into_iter()
            .filter(|m| m.number as i64 >= from)
            .take(limit)
            .collect(),
        None => read.into_iter().skip(total.saturating_sub(limit)).collect(),
    };
    for message in &mut messages {
        if message.text.chars().count() > 4000 {
            message.text = message
                .text
                .chars()
                .take(4000)
                .chain(" [cut]".chars())
                .collect();
        }
    }
    Ok(CommandOutcome::read(
        serde_json::json!({ "parent": name, "matches": total, "messages": messages }),
    ))
}

/// The diff a `diff.order.*` call is about, and where it lives on disk.
///
/// The workstream always comes from the caller's own identity (A2): there is
/// no `ws=` override, so one session cannot order another's diff.
fn own_diff(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<(crate::diff_order::DiffKey, String), AgentError> {
    let caller = context.caller()?;
    let workstream_id = caller.workstream_id().ok_or_else(|| {
        AgentError::new(
            "NO_WORKSTREAM",
            "Only a session tile of a workstream can order that workstream's diff",
            "Run this from the workstream's Copilot session.",
        )
    })?;
    if let Some(named) = optional_str(params, "ws") {
        if named != workstream_id {
            return Err(AgentError::new(
                "FOREIGN_WORKSTREAM",
                format!("A session can only order its own workstream's diff, not {named}"),
                "Drop ws=, or run this from that workstream's session.",
            ));
        }
    }
    let key = crate::diff_order::DiffKey::new(
        workstream_id,
        &required_str(params, "mode")?,
        optional_str(params, "target").as_deref(),
    )
    .map_err(|e| AgentError::new("BAD_DIFF", e, "Use mode=unstaged|last_commit|branch_vs_master, or mode=custom_branch target=<branch>."))?;
    let directory: Option<String> = context
        .db
        .query_row(
            "SELECT directory FROM workstreams WHERE id = ?1",
            [workstream_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?
        .flatten();
    let directory = directory.filter(|d| !d.trim().is_empty()).ok_or_else(|| {
        AgentError::new(
            "NO_DIRECTORY",
            "This workstream has no directory, so it has no diff",
            "Attach the workstream to a repo first.",
        )
    })?;
    Ok((key, directory))
}

fn diff_error(error: String) -> AgentError {
    AgentError::new(
        "DIFF_ERROR",
        error,
        "Check that the workstream directory is a git repo and the mode/target exist.",
    )
}

/// Accepts `paths=a.ts,b.ts` from the CLI, a JSON array on the wire, or
/// `paths_json=["a.ts","b, odd.ts"]` for names a comma split would break.
fn order_paths(params: &serde_json::Value) -> Result<Vec<String>, AgentError> {
    let bad = |message: &str| {
        AgentError::new(
            "BAD_PARAM",
            message.to_string(),
            "Pass paths_json as a JSON array of strings, e.g. paths_json='[\"a.ts\",\"b.ts\"]'.",
        )
    };
    if let Some(raw) = params.get("paths_json") {
        if params.get("paths").is_some() {
            return Err(bad("Pass either paths or paths_json, not both"));
        }
        let raw = raw
            .as_str()
            .ok_or_else(|| bad("paths_json must be a JSON array of strings"))?;
        let parsed: Vec<String> = serde_json::from_str(raw)
            .map_err(|_| bad("paths_json must be a JSON array of strings"))?;
        // Exact names: no trimming, so a name with significant spaces survives.
        return if parsed.is_empty() {
            Err(bad("paths_json is empty; list every changed file"))
        } else {
            Ok(parsed)
        };
    }
    let paths: Vec<String> = match params.get("paths") {
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.as_str())
            .map(|path| path.trim().to_string())
            .collect(),
        Some(serde_json::Value::String(list)) => list
            .split(',')
            .map(|path| path.trim().to_string())
            .collect(),
        _ => Vec::new(),
    };
    let paths: Vec<String> = paths.into_iter().filter(|path| !path.is_empty()).collect();
    if paths.is_empty() {
        return Err(AgentError::new(
            "MISSING_PARAM",
            "Missing required parameter: paths",
            "Add paths=<file1>,<file2>,... listing every changed file in reading order.",
        ));
    }
    Ok(paths)
}

/// Sends a message from any Copilot session tile to the phone (ADR 033, widened by ADR 044).
///
/// The session is always the caller's own tile, resolved from the token the
/// app issued: there is no parameter naming a session.
fn companion_store_error(error: String) -> AgentError {
    AgentError::new(
        "STORE_ERROR",
        error,
        "Try again; if it keeps failing, give your result in the terminal.",
    )
}

fn learning_error(error: String) -> AgentError {
    AgentError::new(
        "LEARNING_FAILED",
        error,
        "Try again; if it persists, restart Workstreams.",
    )
}

fn learning_check(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    learning_enqueue(
        context,
        params,
        "check",
        "Send {card_id, card_version, harness: {before, after, cases or tests, constraints, serde}, source}.",
    )
}

fn learning_help(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    learning_enqueue(
        context,
        params,
        "help",
        "Send {card_id, card_version, level: nudge|hint|solution, exercise, source}.",
    )
}

fn learning_pack(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    learning_enqueue(
        context,
        params,
        "pack",
        "Send {topic}, or {topic, pack_id, previous, notes} to update an installed pack.",
    )
}

fn learning_enqueue(
    context: &CommandContext,
    params: &serde_json::Value,
    kind: &str,
    shape: &str,
) -> Result<CommandOutcome, AgentError> {
    let raw = required_str(params, "request")?;
    let mut value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| {
        AgentError::new(
            "BAD_REQUEST",
            format!("request is not JSON: {e}"),
            "Pass request=@- with a JSON object.",
        )
    })?;
    if !value.is_object() {
        return Err(AgentError::new(
            "BAD_REQUEST",
            "request is not a JSON object",
            shape,
        ));
    }
    if value.get("id").is_none() {
        value["id"] = serde_json::json!(uuid::Uuid::new_v4().to_string());
    }
    value["kind"] = serde_json::json!(kind);
    let request: crate::learning_jobs::JobRequest = serde_json::from_value(value).map_err(|e| {
        AgentError::new(
            "BAD_REQUEST",
            format!("request is not a {kind}: {e}"),
            shape,
        )
    })?;
    let job = crate::learning_jobs::enqueue(context.db, &request, "agent")
        .map_err(|e| AgentError::new("BAD_REQUEST", e, "Use a new id for a different request."))?;
    let id = job.id.clone();
    Ok(CommandOutcome::changed(
        serde_json::json!(job),
        StateChange::new("learning_job", id, "queued"),
    ))
}

fn learning_jobs(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    if let Some(id) = optional_str(params, "id") {
        let job = crate::learning_jobs::get(context.db, &id)
            .map_err(learning_error)?
            .ok_or_else(|| {
                AgentError::new(
                    "NOT_FOUND",
                    format!("No learning job {id}"),
                    "Run learning.jobs to list them.",
                )
            })?;
        return Ok(CommandOutcome::read(serde_json::json!(job)));
    }
    let jobs = crate::learning_jobs::list(context.db, 50).map_err(learning_error)?;
    Ok(CommandOutcome::read(serde_json::json!({ "jobs": jobs })))
}

fn inbox_message(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    const FALLBACK: &str = "Give the message in the terminal instead.";
    let Caller::Agent {
        tile_id,
        workstream_id,
        ..
    } = context.caller()?
    else {
        return Err(AgentError::new(
            "NOT_A_SESSION",
            "Only a Copilot session in Workstreams can message the Inbox",
            FALLBACK,
        ));
    };
    let text = |key: &str| {
        params
            .get(key)
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string()
    };
    use crate::inbox_messages::{send, Refusal};
    let message = match send(
        context.db,
        workstream_id,
        tile_id,
        &text("level"),
        &text("title"),
        &text("body"),
    ) {
        Ok(message) => message,
        // Mute all (ADR 045): dropped, not an error the agent should retry.
        Err(Refusal::Muted) => {
            return Ok(CommandOutcome::read(serde_json::json!({
                "dropped": true,
                "reason": "The user muted the Inbox (Mute all), so the message was not recorded. Give your result in the terminal instead."
            })))
        }
        Err(Refusal::Invalid(error)) => return Err(AgentError::new(
            "BAD_MESSAGE",
            error,
            "Send level=info|done|needs-you|error, a title of at most 120 characters and a body of at most 20000.",
        )),
        Err(Refusal::RateLimited) => return Err(AgentError::new(
            "RATE_LIMITED",
            "This session has sent 20 messages in the last hour",
            "Wait, or put the rest in one message.",
        )),
    };
    let id = message.id.clone();
    Ok(CommandOutcome::changed(
        serde_json::json!(message),
        StateChange::new("agent_message", id, "added"),
    ))
}

fn companion_send(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    const FALLBACK: &str = "Give your result in the terminal instead.";
    let Caller::Agent {
        tile_id,
        workstream_id,
        process_key,
    } = context.caller()?
    else {
        return Err(AgentError::new(
            "NOT_A_SESSION",
            "Only a Copilot session can send to the phone",
            FALLBACK,
        ));
    };
    if !crate::companion_messages::companion_enabled(context.db).map_err(companion_store_error)? {
        return Err(AgentError::new(
            "COMPANION_OFF",
            "The phone companion is off, so nothing was sent",
            FALLBACK,
        ));
    }
    // Terminal tiles get a token too: only a Copilot session tile of the
    // caller's own workstream may message the phone.
    let tile: Option<(String, String)> = context
        .db
        .query_row(
            "SELECT workstream_id, tile_type FROM tiles WHERE id = ?1",
            [tile_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| companion_store_error(e.to_string()))?;
    if !matches!(&tile, Some((ws, kind)) if ws == workstream_id && kind == "copilot_session") {
        return Err(AgentError::new(
            "NOT_A_SESSION",
            "Only a Copilot session tile can send to the phone",
            FALLBACK,
        ));
    }
    if crate::companion_messages::is_barred(context.db, tile_id, process_key)
        .map_err(companion_store_error)?
    {
        return Err(AgentError::new(
            "SESSION_RELINKED",
            "This tile was linked to another Copilot session, so this session can no longer send to the phone",
            FALLBACK,
        ));
    }
    let kind = required_str(params, "kind")?;
    let text = params
        .get("text")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string();
    crate::companion_messages::check_message(&kind, &text).map_err(|error| {
        AgentError::new(
            "BAD_MESSAGE",
            error,
            "Send kind=progress or kind=result with a non-empty text of at most 20000 characters.",
        )
    })?;
    let id = uuid::Uuid::new_v4().to_string();
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default();
    // Any session may message the phone (ADR 044): a laptop tile's first
    // message opens its thread, which the phone can then message back. The
    // cap is checked and counted in the same transaction as the send.
    use crate::companion_messages::{send_from_agent, SendRefusal};
    send_from_agent(context.db, tile_id, workstream_id, &id, &kind, &text, at).map_err(
        |refusal| match refusal {
            SendRefusal::RateLimited(cap) => AgentError::new(
                "RATE_LIMITED",
                format!("This session has sent {cap} messages to your phone in the last hour"),
                "Wait, or put the rest in one message; give anything urgent in the terminal.",
            ),
            SendRefusal::Store(error) => companion_store_error(error),
        },
    )?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "id": id, "kind": kind, "sent": true }),
        StateChange::new("companion_message", tile_id.clone(), "added"),
    ))
}

// ── Periodic schedules (ADR 044) ────────────────────────────────────

fn schedule_error(error: String) -> AgentError {
    AgentError::new(
        "BAD_SCHEDULE",
        error,
        "Use frequency=hourly|every:<N>h|every:<N>m|daily:HH:MM|weekly:<day>:HH:MM, at least 5 minutes apart, on a Copilot session tile without a schedule.",
    )
}

fn schedule_store_error(error: String) -> AgentError {
    AgentError::new(
        "STORE_ERROR",
        error,
        "Try again; if it keeps failing, ask the human.",
    )
}

fn optional_bool(params: &serde_json::Value, key: &str) -> Result<bool, AgentError> {
    if params.get(key).is_none() {
        return Ok(false);
    }
    inbox_bool(params, key)
}

/// A schedule with its tile's and workstream's names, for an agent reading it.
fn schedule_view(
    db: &Connection,
    schedule: &crate::periodic_schedules::Schedule,
) -> serde_json::Value {
    let names: (Option<String>, Option<String>) = db
        .query_row(
            "SELECT (SELECT title FROM tiles WHERE id = ?1), (SELECT name FROM workstreams WHERE id = ?2)",
            [&schedule.tile_id, &schedule.workstream_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap_or((None, None));
    let mut value = serde_json::json!(schedule);
    value["tile_title"] = serde_json::json!(names.0);
    value["workstream_name"] = serde_json::json!(names.1);
    value
}

/// The schedule named by `id` or `tile`, once the caller may act on its workstream.
fn schedule_target(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<crate::periodic_schedules::Schedule, AgentError> {
    let found = if let Some(id) = optional_str(params, "id") {
        crate::periodic_schedules::get(context.db, &id)
    } else if let Some(tile) = optional_str(params, "tile") {
        crate::periodic_schedules::for_tile(context.db, &tile)
    } else {
        return Err(AgentError::new(
            "MISSING_PARAM",
            "Missing required parameter: id",
            "Add id=<schedule id> (see schedule.list), or tile=<tile id>.",
        ));
    }
    .map_err(schedule_store_error)?
    .ok_or_else(|| {
        AgentError::new(
            "NO_SUCH_SCHEDULE",
            "No such schedule",
            "Use schedule.list to see the schedules.",
        )
    })?;
    may_act_on(context.db, context.caller()?, &found.workstream_id)?;
    Ok(found)
}

/// Run now and Resume wait for the workstream to be unarchived.
fn refuse_archived(
    context: &CommandContext,
    schedule: &crate::periodic_schedules::Schedule,
) -> Result<(), AgentError> {
    let status: Option<String> = context
        .db
        .query_row(
            "SELECT status FROM workstreams WHERE id = ?1",
            [&schedule.workstream_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| schedule_store_error(e.to_string()))?;
    if matches!(status.as_deref(), Some("archived" | "archiving")) {
        return Err(AgentError::new(
            "WORKSTREAM_ARCHIVED",
            "This schedule's workstream is archived",
            "Unarchive the workstream first; its schedules stay paused until resumed.",
        ));
    }
    Ok(())
}

/// A new Periodic session tile in the caller's workstream, on a fresh
/// Copilot session, with its schedule (ADR 046). The caller's own tile is
/// never touched.
fn schedule_create(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let Caller::Agent {
        workstream_id: workstream,
        ..
    } = caller
    else {
        return Err(AgentError::new(
            "NOT_A_SESSION",
            "Only a Copilot session in Workstreams can create a schedule here",
            "Use Add tile → Periodic session in the app.",
        ));
    };
    if params.get("tile").is_some() {
        return Err(schedule_error(
            "schedule.create makes a new Periodic session tile in your workstream; leave tile out."
                .into(),
        ));
    }
    let prompt = required_str(params, "prompt")?;
    let frequency_text = required_str(params, "frequency")?;
    let notify_inbox = optional_bool(params, "notify_inbox")?;
    let notify_phone = optional_bool(params, "notify_phone")?;
    may_act_on(context.db, caller, workstream)?;
    let frequency =
        crate::periodic_schedules::parse_frequency(&frequency_text).map_err(schedule_error)?;
    crate::periodic_schedules::validate_prompt(&prompt).map_err(schedule_error)?;
    let title: String = crate::periodic_schedules::tile_title(&prompt);
    let created_at = now_ms();
    // The tile and its schedule are stored together, or neither is.
    let tx = context
        .db
        .unchecked_transaction()
        .map_err(|e| schedule_store_error(e.to_string()))?;
    let tile = crate::insert_tile(&tx, workstream, "periodic_session", Some(title), None)
        .map_err(schedule_store_error)?;
    let schedule = crate::periodic_schedules::create(
        &tx,
        &crate::periodic_schedules::NewSchedule {
            tile_id: &tile.id,
            workstream_id: workstream,
            prompt: &prompt,
            frequency: &frequency,
            notify_inbox,
            notify_phone,
            next_run_at: None,
            created_at,
            session_id: None,
        },
    )
    .map_err(schedule_error)?;
    tx.commit()
        .map_err(|e| schedule_store_error(e.to_string()))?;
    let id = schedule.id.clone();
    Ok(CommandOutcome::changed(
        schedule_view(context.db, &schedule),
        StateChange::new("schedule", id, "created"),
    ))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn schedule_list(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let schedules = crate::periodic_schedules::list(context.db).map_err(schedule_store_error)?;
    // Only schedules the caller may act on: another workstream's prompts are not its business.
    let views: Vec<_> = schedules
        .iter()
        .filter(|schedule| may_act_on(context.db, caller, &schedule.workstream_id).is_ok())
        .map(|schedule| schedule_view(context.db, schedule))
        .collect();
    Ok(CommandOutcome::read(
        serde_json::json!({ "schedules": views }),
    ))
}

fn schedule_patch(
    context: &CommandContext,
    params: &serde_json::Value,
    patch: serde_json::Value,
    action: &str,
) -> Result<CommandOutcome, AgentError> {
    let target = schedule_target(context, params)?;
    if action == "run" || action == "resumed" {
        refuse_archived(context, &target)?;
    }
    let updated = crate::periodic_schedules::update(context.db, &target.id, &patch)
        .map_err(schedule_store_error)?;
    Ok(CommandOutcome::changed(
        schedule_view(context.db, &updated),
        StateChange::new("schedule", target.id, action),
    ))
}

fn schedule_run(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    // The app's runner picks the request up at once (state-changed) and runs it.
    schedule_patch(
        context,
        params,
        serde_json::json!({"run_requested": true, "run_requested_at": now_ms()}),
        "run",
    )
}

fn schedule_pause(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    schedule_patch(
        context,
        params,
        serde_json::json!({"paused": true}),
        "paused",
    )
}

fn schedule_resume(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    // next_run_at NULL: the app plans the next run from now, as for a new schedule.
    schedule_patch(
        context,
        params,
        serde_json::json!({"paused": false, "failures": 0, "next_run_at": null}),
        "resumed",
    )
}

fn schedule_delete(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let target = schedule_target(context, params)?;
    crate::periodic_schedules::delete(context.db, &target.id).map_err(schedule_store_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({ "id": target.id, "deleted": true }),
        StateChange::new("schedule", target.id, "deleted"),
    ))
}

/// The caller's own workstream: diagram commands never reach another one.
/// The tile end of `pair.*`: the app supplies one that relays to the UI.
///
/// The pairing's state lives in the tile (the tool host types and speaks
/// there), so these commands are answered by the tile itself. The registry
/// only resolves *which* tile, under the database lock; the relay then runs
/// after the lock is released, because the tile may need the database to
/// answer (ADR 051).
pub trait PairBridge {
    fn forward(
        &self,
        tile_id: &str,
        cmd: &str,
        params: &serde_json::Value,
    ) -> Result<serde_json::Value, AgentError>;
}

/// Resolves the caller's Pair Pilot tile and validates the parameters.
fn pair_relay(
    context: &CommandContext,
    cmd: &str,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream_id = own_workstream(context)?;
    let tile_id: Option<String> = context
        .db
        .query_row(
            "SELECT id FROM tiles WHERE workstream_id = ?1 AND tile_type = 'pair_pilot'
             ORDER BY created_at, id LIMIT 1",
            [&workstream_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| AgentError::new("DB", e.to_string(), "Retry in a moment."))?;
    let tile_id = tile_id.ok_or_else(|| {
        AgentError::new(
            "NO_PAIR_TILE",
            "This workstream has no Pair Pilot tile",
            "Add one with Add tile → Pair Pilot, or use New pairing workstream.",
        )
    })?;
    let text = |key: &str| {
        params
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
    if cmd == "pair.start" && text("task").is_none() {
        return Err(AgentError::new(
            "BAD_PARAMS",
            "pair.start needs a task",
            "Pass task=\"what to build\".",
        ));
    }
    if cmd == "pair.say" && text("text").is_none() {
        return Err(AgentError::new(
            "BAD_PARAMS",
            "pair.say needs text",
            "Pass text=\"your words\".",
        ));
    }
    if cmd == "pair.say" {
        if let Some(selections) = params.get("selections") {
            validate_pair_selections(selections)?;
        }
    }
    if cmd.starts_with("pair.board") {
        validate_pair_board_params(cmd, params)?;
    }
    if cmd == "pair.seek" {
        validate_pair_seek(params)?;
    }
    if cmd == "pair.speed" {
        let value = params.get("value").and_then(|v| match v {
            serde_json::Value::Number(n) => n.as_f64(),
            serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        });
        if !value.is_some_and(|v| PAIR_SPEEDS.contains(&v)) {
            return Err(AgentError::new(
                "BAD_PARAMS",
                "pair.speed needs value = 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12 or 16",
                "Pass value=1.5 (the −/+ stepper's speeds).",
            ));
        }
        if !matches!(text("direction"), None | Some("forward")) {
            return Err(AgentError::new(
                "BAD_PARAMS",
                "Reverse playback was removed (ADR 054)",
                "Use pair.seek edit=-1 or to=edit-start to go back.",
            ));
        }
    }
    if cmd == "pair.wheel" {
        let action = text("action");
        if !matches!(action, Some("take" | "now" | "handback")) {
            return Err(AgentError::new(
                "BAD_PARAMS",
                "pair.wheel needs action = take, now or handback",
                "Pass action=take, then action=handback note=\"what you changed\".",
            ));
        }
        if params.get("note").is_some() && action != Some("handback") {
            return Err(AgentError::new(
                "BAD_PARAMS",
                "pair.wheel's note goes with action=handback",
                "Pass action=handback note=\"…\".",
            ));
        }
    }
    if cmd == "pair.settings" {
        for (key, example) in [("pause_ms", 1200), ("change_pause_ms", 800)] {
            if params.get(key).is_some()
                && !matches!(whole_number(params.get(key)), Some(n) if (0..=10_000).contains(&n))
            {
                return Err(AgentError::new(
                    "BAD_PARAMS",
                    format!("pair.settings's {key} is a whole number from 0 to 10000"),
                    format!("Pass {key}={example}."),
                ));
            }
        }
        if params.get("command_timeout_s").is_some()
            && !matches!(whole_number(params.get("command_timeout_s")), Some(n) if (10..=1800).contains(&n))
        {
            return Err(AgentError::new(
                "BAD_PARAMS",
                "pair.settings's command_timeout_s is a whole number from 10 to 1800",
                "Pass command_timeout_s=300.",
            ));
        }
        for key in ["narrate_first", "follow_file", "follow_scroll"] {
            if !matches!(text(key), None | Some("true" | "false"))
                && !params.get(key).is_some_and(|v| v.is_boolean())
            {
                return Err(AgentError::new(
                    "BAD_PARAMS",
                    format!("pair.settings's {key} is true or false"),
                    format!("Pass {key}=false or {key}=true."),
                ));
            }
        }
    }
    Ok(CommandOutcome::read(serde_json::json!({
        "relay": {"tile_id": tile_id, "cmd": cmd, "params": params}
    })))
}

/// The player's speeds (ADR 054): the −/+ stepper's.
const PAIR_SPEEDS: [f64; 12] = [
    0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0, 4.0, 6.0, 8.0, 12.0, 16.0,
];

/// `pair.seek` takes exactly one of beats, edit, chapter or to (ADR 054).
fn validate_pair_seek(params: &serde_json::Value) -> Result<(), AgentError> {
    // The tile works in JavaScript numbers: counts must be safe integers.
    const MAX_SAFE: i64 = (1 << 53) - 1;
    let given: Vec<&str> = ["beats", "edit", "chapter", "to"]
        .into_iter()
        .filter(|k| {
            params
                .get(*k)
                .is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
        })
        .collect();
    let bad = |message: &str, hint: &str| Err(AgentError::new("BAD_PARAMS", message, hint));
    match given.as_slice() {
        ["to"] => {
            if params.get("to").and_then(|v| v.as_str()).map(str::trim) != Some("edit-start") {
                return bad("pair.seek's to is edit-start", "Pass to=edit-start.");
            }
        }
        ["chapter"] => {
            if !matches!(whole_number(params.get("chapter")), Some(n) if (1..=MAX_SAFE).contains(&n))
            {
                return bad(
                    "pair.seek's chapter is a whole number from 1",
                    "Pass chapter=1 for the first edit.",
                );
            }
        }
        [key @ ("beats" | "edit")] => {
            if !matches!(whole_number(params.get(*key)), Some(n) if n != 0 && (-MAX_SAFE..=MAX_SAFE).contains(&n))
            {
                return bad(
                    &format!("pair.seek needs a non-zero whole number of {key}"),
                    &format!("Pass {key}=-1 to go back one, {key}=1 to go forward."),
                );
            }
        }
        _ => {
            return bad(
                "pair.seek takes one of: edit, to, chapter or beats",
                "Pass edit=-1 (previous edit), to=edit-start, chapter=3 or beats=-1.",
            )
        }
    }
    Ok(())
}

fn pair_start(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.start", params)
}

fn pair_say(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.say", params)
}

fn pair_pause(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.pause", params)
}

fn pair_resume(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.resume", params)
}

fn pair_status(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.status", params)
}

fn pair_files(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.files", params)
}

fn pair_boards(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.boards", params)
}

fn pair_board(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.board", params)
}

fn pair_board_create(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.board.create", params)
}

fn pair_board_export(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.board.export", params)
}

/// `pair.board*`'s parameters (ADR 062), checked before the tile is asked:
/// a board name (as the board store checks it), a type, an export format and
/// a folder inside the workspace.
fn validate_pair_board_params(cmd: &str, params: &serde_json::Value) -> Result<(), AgentError> {
    let text = |key: &str| {
        params
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
    let bad = |message: String, hint: &str| AgentError::new("BAD_PARAMS", message, hint);
    if cmd == "pair.boards" {
        return Ok(());
    }
    let Some(name) = text("name") else {
        return Err(bad(format!("{cmd} needs name"), "Pass name=<board name>."));
    };
    let name = name.strip_prefix("board:").unwrap_or(name);
    if let Some(problem) = crate::pair_boards::name_problem(name) {
        return Err(bad(problem, "Pick another board name."));
    }
    if cmd == "pair.board.create" && !matches!(text("type"), Some("notes") | Some("sketch")) {
        return Err(bad(
            "pair.board.create needs type = notes or sketch".into(),
            "Pass type=notes or type=sketch.",
        ));
    }
    if cmd == "pair.board.export" {
        if !matches!(text("format"), Some("md" | "excalidraw" | "svg" | "png")) {
            return Err(bad(
                "pair.board.export needs format = md, excalidraw, svg or png".into(),
                "A Notes board exports as md; a Sketch board as excalidraw, svg or png.",
            ));
        }
        if let Some(dir) = text("dir") {
            let d = dir.replace('\\', "/");
            let absolute = d.starts_with('/') || d.as_bytes().get(1) == Some(&b':');
            if absolute || d.split('/').any(|part| part == ".." || part == ".git") {
                return Err(bad(
                    format!("pair.board.export's dir {dir} is not a folder inside the workspace"),
                    "Pass a workspace-relative folder like design or docs/design.",
                ));
            }
        }
    }
    Ok(())
}

fn pair_seek(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.seek", params)
}

fn pair_live(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.live", params)
}

fn pair_speed(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.speed", params)
}

fn pair_settings(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.settings", params)
}

fn pair_wheel(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    pair_relay(context, "pair.wheel", params)
}

/// `pair.switch` (ADR 053): resolves which tile of the caller's workstream
/// to switch and in which direction; the app's UI does the switch, because it
/// owns the tile's process and its place in the layout.
fn pair_switch(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream_id = own_workstream(context)?;
    let own_tile = match context.caller()? {
        Caller::Agent { tile_id, .. } => Some(tile_id.clone()),
        Caller::Human => None,
    };
    let text = |key: &str| {
        params
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
    let bad = |message: String| {
        AgentError::new(
            "BAD_PARAMS",
            message,
            "Pass tile=<id> (a Copilot session or Pair Pilot tile of this workstream) and optionally to=pair|copilot.",
        )
    };
    let to = text("to");
    if !matches!(to, None | Some("pair" | "copilot")) {
        return Err(bad("pair.switch's to is pair or copilot".to_string()));
    }
    let type_for = |to: &str| {
        if to == "pair" {
            "copilot_session"
        } else {
            "pair_pilot"
        }
    };
    let db_error = |e: rusqlite::Error| AgentError::new("DB", e.to_string(), "Retry in a moment.");
    let tile_id = match text("tile") {
        Some(id) => {
            let tile_type: Option<String> = context
                .db
                .query_row(
                    "SELECT tile_type FROM tiles WHERE id = ?1 AND workstream_id = ?2",
                    [id, workstream_id.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(db_error)?;
            let tile_type = tile_type.ok_or_else(|| {
                AgentError::new(
                    "NO_TILE",
                    format!("This workstream has no tile {id}"),
                    "Pass the id of one of this workstream's Copilot session or Pair Pilot tiles.",
                )
            })?;
            if !matches!(tile_type.as_str(), "copilot_session" | "pair_pilot") {
                return Err(bad(format!(
                    "Tile {id} is a {tile_type} tile: only Copilot session and Pair Pilot tiles switch"
                )));
            }
            if let Some(to) = to {
                if tile_type != type_for(to) {
                    return Err(bad(format!("Tile {id} is already a {tile_type} tile")));
                }
            }
            id.to_string()
        }
        None => {
            let mut statement = context
                .db
                .prepare(
                    "SELECT id, tile_type FROM tiles WHERE workstream_id = ?1
                     AND tile_type IN ('copilot_session', 'pair_pilot') ORDER BY created_at, id",
                )
                .map_err(db_error)?;
            let candidates: Vec<(String, String)> = statement
                .query_map([&workstream_id], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(db_error)?
                .filter_map(Result::ok)
                .filter(|(id, tile_type)| {
                    Some(id) != own_tile.as_ref() && to.is_none_or(|to| tile_type == type_for(to))
                })
                .collect();
            match candidates.as_slice() {
                [] => return Err(AgentError::new(
                    "NO_SWITCH_TILE",
                    "This workstream has no other Copilot session or Pair Pilot tile to switch",
                    "Your own session can't switch itself; the human can use its Switch button.",
                )),
                [(id, _)] => id.clone(),
                several => {
                    let ids: Vec<String> = several
                        .iter()
                        .map(|(id, tile_type)| format!("{id} ({tile_type})"))
                        .collect();
                    return Err(bad(format!(
                        "Several tiles could switch: {}",
                        ids.join(", ")
                    )));
                }
            }
        }
    };
    if Some(&tile_id) == own_tile.as_ref() {
        return Err(AgentError::new(
            "SWITCH_SELF",
            "A session can't switch its own tile: it is mid-turn running this command",
            "Ask the human to use the tile's Switch button once your turn is over.",
        ));
    }
    let tile_type: String = context
        .db
        .query_row(
            "SELECT tile_type FROM tiles WHERE id = ?1",
            [&tile_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    let to = if tile_type == "pair_pilot" {
        "copilot"
    } else {
        "pair"
    };
    let force = matches!(params.get("force"), Some(serde_json::Value::Bool(true)))
        || text("force") == Some("true");
    let mut relay_params = serde_json::json!({"to": to});
    if force {
        relay_params["force"] = serde_json::Value::Bool(true);
    }
    Ok(CommandOutcome::read(serde_json::json!({
        "relay": {"tile_id": tile_id, "cmd": "pair.switch", "params": relay_params}
    })))
}

/// A whole number given as a JSON number or, from the CLI, as a string.
fn whole_number(value: Option<&serde_json::Value>) -> Option<i64> {
    match value? {
        serde_json::Value::Number(n) => n.as_i64(),
        serde_json::Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// pair.say's selections: a JSON list (or its text, from the CLI) of
/// `{path, start_line, end_line?}` with 1 <= start_line <= end_line.
fn validate_pair_selections(value: &serde_json::Value) -> Result<(), AgentError> {
    let bad = || {
        AgentError::new(
            "BAD_PARAMS",
            "selections must be a JSON list of {path, start_line, end_line}",
            "Pass selections='[{\"path\":\"fizzbuzz.js\",\"start_line\":4,\"end_line\":5}]'.",
        )
    };
    let parsed;
    let list = match value {
        serde_json::Value::String(text) => {
            parsed = serde_json::from_str::<serde_json::Value>(text).map_err(|_| bad())?;
            &parsed
        }
        other => other,
    };
    let items = list.as_array().ok_or_else(bad)?;
    for item in items {
        let path = item.get("path").and_then(|p| p.as_str()).map(str::trim);
        let start = whole_number(item.get("start_line"));
        let end = whole_number(item.get("end_line")).or(start);
        match (path, start, end) {
            (Some(p), Some(a), Some(b)) if !p.is_empty() && a >= 1 && b >= a => {}
            _ => return Err(bad()),
        }
    }
    Ok(())
}

/// Finishes a `pair.*` command by asking the tile, once the lock is released.
/// Anything else passes through untouched.
pub fn complete_pair_relay(
    result: Result<CommandOutcome, AgentError>,
    bridge: Option<&dyn PairBridge>,
) -> Result<CommandOutcome, AgentError> {
    let outcome = result?;
    let Some(relay) = outcome.data.get("relay").cloned() else {
        return Ok(outcome);
    };
    let bridge = bridge.ok_or_else(|| {
        AgentError::new(
            "NO_PAIR_TILE",
            "No Pair Pilot tile is open to answer",
            "Open the workstream's Pair Pilot tile in the app, then retry.",
        )
    })?;
    let data = bridge.forward(
        relay["tile_id"].as_str().unwrap_or_default(),
        relay["cmd"].as_str().unwrap_or_default(),
        &relay["params"],
    )?;
    Ok(CommandOutcome::read(data))
}

fn own_workstream(context: &CommandContext) -> Result<String, AgentError> {
    let caller = context.caller()?;
    caller.workstream_id().map(str::to_string).ok_or_else(|| {
        AgentError::new(
            "NO_WORKSTREAM",
            "Only a session tile of a workstream can use its diagrams",
            "Run this from the workstream's Copilot session.",
        )
    })
}

fn diagram_error(message: String) -> AgentError {
    AgentError::new(
        "DIAGRAM",
        message,
        "Run diagram.list for this workstream's boards.",
    )
}

fn own_board(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<crate::diagrams::BoardRef, AgentError> {
    let workstream_id = own_workstream(context)?;
    let board = required_str(params, "board")?;
    crate::diagrams::find_board(context.db, &workstream_id, &board).map_err(diagram_error)
}

fn diagram_list(
    context: &CommandContext,
    _params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream_id = own_workstream(context)?;
    let boards =
        crate::diagrams::workstream_boards(context.db, &workstream_id).map_err(diagram_error)?;
    let mut out = Vec::new();
    for b in boards {
        let board = crate::diagrams::get_board(context.db, &b.id).map_err(diagram_error)?;
        let summary =
            crate::diagrams::summarize(board.map(|x| x.scene_json).as_deref().unwrap_or("{}"));
        let additions = crate::diagrams::additions(context.db, &b.id).map_err(diagram_error)?;
        out.push(serde_json::json!({
            "id": b.id,
            "name": b.name,
            "tile_id": b.tile_id,
            "tile_title": b.tile_title,
            "shapes": summary.shapes.len(),
            "connections": summary.connections.len(),
            "pending_additions": additions.iter().filter(|a| crate::diagrams::is_pending(a)).count(),
        }));
    }
    Ok(CommandOutcome::read(serde_json::json!({ "boards": out })))
}

fn diagram_get(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let b = own_board(context, params)?;
    let board = crate::diagrams::get_board(context.db, &b.id)
        .map_err(diagram_error)?
        .ok_or_else(|| diagram_error(format!("No board {}", b.id)))?;
    let summary = crate::diagrams::summarize(&board.scene_json);
    let additions = crate::diagrams::additions(context.db, &b.id).map_err(diagram_error)?;
    let pending = additions
        .iter()
        .filter(|a| crate::diagrams::is_pending(a))
        .count();
    let failed: Vec<_> = additions
        .iter()
        .filter(|a| !crate::diagrams::is_pending(a))
        .map(crate::diagrams::addition_view)
        .collect();
    Ok(CommandOutcome::read(serde_json::json!({
        "id": board.id,
        "name": board.name,
        "text": crate::diagrams::summary_text(&board.name, &summary, &additions),
        "shapes": summary.shapes,
        "connections": summary.connections,
        "images": summary.images,
        "pending_additions": pending,
        "failed_additions": failed,
        "additions": additions.iter().map(crate::diagrams::addition_view).collect::<Vec<_>>(),
    })))
}

/// A picture an agent asks to place, as the board stores it. The file must
/// be a regular file (a symbolic link is refused, not followed) of at most
/// 20 MB, and a PNG or JPEG within the decode limits (ADR 048).
fn load_image_file(path: &str) -> Result<(crate::diagram_image::StoredImage, String), AgentError> {
    let file = std::path::Path::new(path);
    let bytes =
        crate::diagram_image::read_regular_file(file, crate::diagram_image::MAX_INPUT_BYTES)
            .map_err(|e| {
                AgentError::new("BAD_FILE", e, "Pass file=<path to a PNG or JPEG file>.")
            })?;
    let image = crate::diagram_image::stored_png(&bytes).map_err(|e| {
        AgentError::new(
            "BAD_IMAGE",
            format!("{path}: {e}"),
            "Only PNG and JPEG images can be placed.",
        )
    })?;
    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "image.png".into());
    Ok((image, name))
}

fn diagram_prompt_image(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let b = own_board(context, params)?;
    let prompt = required_str(params, "prompt")?;
    let shape =
        crate::diagram_image::Shape::parse(&optional_str(params, "shape").unwrap_or_default())
            .map_err(|e| {
                AgentError::new("BAD_SHAPE", e, "Use shape=square, landscape or portrait.")
            })?;
    let quality =
        crate::diagram_image::Quality::parse(&optional_str(params, "quality").unwrap_or_default())
            .map_err(|e| {
                AgentError::new("BAD_QUALITY", e, "Use quality=auto, low, medium or high.")
            })?;
    let id = uuid::Uuid::new_v4().to_string();
    crate::diagrams::queue_prompt_image(
        context.db,
        &id,
        &b.id,
        &prompt,
        shape,
        quality,
        None,
        &crate::now(),
    )
    .map_err(|e| AgentError::new("BAD_PROMPT", e, "Send the prompt as prompt=@- on stdin."))?;
    Ok(CommandOutcome::changed(
        serde_json::json!({
            "addition_id": id,
            "board": b.id,
            "shape": shape.as_str(),
            "quality": quality.as_str(),
            "status": "pending",
            "note": "Generated by the board's open Diagram tile (a headless Copilot run with image_generation, about a minute) and placed on the board; diagram.get shows it until then, or why it failed.",
        }),
        StateChange::new("diagram", b.id, "addition_queued"),
    ))
}

fn diagram_add_image(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let b = own_board(context, params)?;
    let path = required_str(params, "file")?;
    // Read before the lock by the server; inline only for a context without it.
    let (image, name) = match context.prepared.and_then(|p| p.image.clone()) {
        Some(loaded) => loaded?,
        None => load_image_file(&path)?,
    };
    let id = uuid::Uuid::new_v4().to_string();
    crate::diagrams::queue_image(context.db, &id, &b.id, &image, &name, &crate::now())
        .map_err(diagram_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({
            "addition_id": id,
            "board": b.id,
            "status": "pending",
            "width": image.width,
            "height": image.height,
            "note": "Placed to the right of the drawing when the board's Diagram tile is open; stored as a PNG of at most 1024 px.",
        }),
        StateChange::new("diagram", b.id, "addition_queued"),
    ))
}

fn diagram_add(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let b = own_board(context, params)?;
    let mermaid = required_str(params, "mermaid")?;
    let id = uuid::Uuid::new_v4().to_string();
    let addition = crate::diagrams::queue_addition(context.db, &id, &b.id, &mermaid, &crate::now())
        .map_err(|e| {
            AgentError::new(
                "BAD_MERMAID",
                e,
                "Send the diagram text as mermaid=@- on stdin.",
            )
        })?;
    Ok(CommandOutcome::changed(
        serde_json::json!({
            "addition_id": addition.id,
            "board": b.id,
            "status": "pending",
            "note": "Drawn when the board's Diagram tile is open; diagram.get shows it pending until then, or the parse error if the Mermaid is invalid.",
        }),
        StateChange::new("diagram", b.id, "addition_queued"),
    ))
}

fn diff_order_set(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let (key, directory) = own_diff(context, params)?;
    let paths = order_paths(params)?;
    // The fingerprint is always the app's own (C3); anything the caller sent
    // under that name is ignored.
    let snapshot = crate::diff_order::snapshot(&directory, &key).map_err(diff_error)?;
    if let Err(mismatch) = crate::diff_order::check_paths(&snapshot, &paths) {
        let mut parts = Vec::new();
        for (label, list) in [
            ("unknown", &mismatch.unknown),
            ("missing", &mismatch.missing),
            ("duplicated", &mismatch.duplicates),
        ] {
            if !list.is_empty() {
                parts.push(format!("{label}: {}", list.join(", ")));
            }
        }
        return Err(AgentError::new(
            "ORDER_MISMATCH",
            format!(
                "The order must list every changed file exactly once ({})",
                parts.join("; ")
            ),
            format!(
                "Run diff.order.get mode={} for the exact changed_files, then list each once.",
                key.mode
            ),
        ));
    }
    crate::diff_order::save(context.db, &key, &paths, &snapshot).map_err(diff_error)?;
    Ok(CommandOutcome::changed(
        serde_json::json!({
            "mode": key.mode,
            "target": key.target,
            "count": paths.len(),
        }),
        StateChange::new("diff_order", key.workstream_id.clone(), "saved"),
    ))
}

fn diff_order_get(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let (key, directory) = own_diff(context, params)?;
    let current = crate::diff_order::snapshot(&directory, &key).map_err(diff_error)?;
    // The changed files are always returned: they are exactly the set
    // diff.order.set will validate against, which the agent needs before it
    // has ever saved an order.
    let order = crate::diff_order::load(context.db, &key)
        .map_err(diff_error)?
        .map(|stored| {
            serde_json::json!({
                "paths": stored.paths,
                "saved_at": stored.saved_at,
                "file_set_fingerprint": stored.file_set_fingerprint,
                "content_fingerprint": stored.content_fingerprint,
                "freshness": crate::diff_order::freshness(&stored, &current),
            })
        });
    Ok(CommandOutcome::read(serde_json::json!({
        "mode": key.mode,
        "target": key.target,
        "changed_files": current
            .files
            .iter()
            .map(|(path, status)| serde_json::json!({"path": path, "status": status}))
            .collect::<Vec<_>>(),
        "order": order,
    })))
}

fn db_error(error: rusqlite::Error) -> AgentError {
    AgentError::new(
        "DB_ERROR",
        format!("Database error: {error}"),
        "This is likely a bug; report it with the command you ran.",
    )
}

fn ping(
    _context: &CommandContext,
    _params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    Ok(CommandOutcome::read(
        serde_json::json!({ "pong": true, "pid": std::process::id() }),
    ))
}

fn whoami(
    context: &CommandContext,
    _params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    Ok(CommandOutcome::read(serde_json::json!({
        "actor": caller.actor(),
        "workstreamId": caller.workstream_id(),
    })))
}

pub fn find(id: &str) -> Option<&'static Command> {
    COMMANDS.iter().find(|command| command.id == id)
}

/// Routes a request to its handler.
pub fn dispatch(
    request: &AgentRequest,
    context: &CommandContext,
) -> Result<CommandOutcome, AgentError> {
    let Some(command) = find(&request.cmd) else {
        return Err(unknown_command(&request.cmd));
    };
    if command.requires_identity && context.caller.is_none() {
        return Err(AgentError::new(
            "NO_IDENTITY",
            format!("{} needs to know which session is asking", command.id),
            "Run it from a Copilot session tile inside Workstreams; the app sets the identity itself.",
        ));
    }
    (command.handler)(context, &request.params)
}

/// The error an agent sees when it names a command that does not exist.
///
/// Lists what *is* available, because an agent given only "unknown command"
/// guesses, and guessing is how a session burns its turns.
pub fn unknown_command(attempted: &str) -> AgentError {
    let available = COMMANDS
        .iter()
        .map(|command| command.id)
        .collect::<Vec<_>>()
        .join(", ");
    AgentError::new(
        "UNKNOWN_COMMAND",
        format!("No such command: {attempted}"),
        format!("Available commands: {available}"),
    )
}

/// Records a command in the audit log.
///
/// Best-effort: a logging failure must not turn a command that worked into one
/// that reports failure. The log is evidence, not a participant.
pub fn log_command(
    db: &Connection,
    command: &str,
    caller: Option<&Caller>,
    params: &serde_json::Value,
    result: &Result<CommandOutcome, AgentError>,
    duration_ms: u128,
) {
    let (outcome, error_code) = match result {
        Ok(_) => ("ok", None),
        Err(error) => ("error", Some(error.code.clone())),
    };
    let _ = db.execute(
        "INSERT INTO command_log
            (id, command, actor, workstream_id, params_json, outcome, error_code, duration_ms, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        rusqlite::params![
            uuid::Uuid::new_v4().to_string(),
            command,
            caller.map(Caller::actor).unwrap_or_else(|| "anonymous".to_string()),
            caller.and_then(|caller| caller.workstream_id().map(str::to_string)),
            summarise_params(find(command), params),
            outcome,
            error_code,
            duration_ms as i64,
            crate::now(),
        ],
    );
}

/// Summarises a call's parameters without recording any caller-supplied bytes.
///
/// Six rounds of review converged on this. Every earlier attempt tried to decide
/// which caller data was safe, and each one was wrong in a new way:
///
/// | Attempt | What it trusted | How it leaked |
/// | --- | --- | --- |
/// | Top-level keys | nested values | `{"a":{"description":…}}` |
/// | Per-level sensitivity | each child's own key | `{"prompt":{"text":…}}` |
/// | Sensitive-value flag | keys around values | `{"notes":{"<diagnosis>":true}}` |
/// | Length limits | short input | `"Patient has HIV"` is 15 bytes |
/// | Name allowlist | values under allowed names | `branch` is user-authored |
///
/// The last one is the instructive failure: allowlisting a *name* says nothing
/// about its *value*. A branch name is written by a person, and a rejected
/// `projectId` is simply whatever was typed.
///
/// So no caller bytes are recorded at all. What remains is which parameters were
/// present — a fact about the shape of the call rather than its content — and
/// how many were not recognised. Everything else in the row (command, actor,
/// workstream, outcome, duration) is derived by the app.
fn summarise_params(command: Option<&Command>, params: &serde_json::Value) -> String {
    let Some(object) = params.as_object() else {
        return "{}".to_string();
    };
    let allowed = command.map(|command| command.log_params).unwrap_or(&[]);

    // Sorted for stable rows, and drawn from the static allowlist rather than
    // from the request, so not one byte of caller input is echoed back.
    let mut present: Vec<&str> = allowed
        .iter()
        .copied()
        .filter(|name| object.contains_key(*name))
        .collect();
    present.sort_unstable();
    let withheld = object.len() - present.len();

    let mut summary = serde_json::Map::new();
    summary.insert("params".to_string(), serde_json::json!(present));
    if withheld > 0 {
        summary.insert("_withheld".to_string(), serde_json::json!(withheld));
    }
    serde_json::to_string(&summary).unwrap_or_else(|_| "{}".to_string())
}

/// Turns a handler result into a response.
pub fn respond(result: Result<CommandOutcome, AgentError>) -> AgentResponse {
    match result {
        Ok(outcome) => AgentResponse::ok(outcome.data),
        Err(error) => AgentResponse::failed(error),
    }
}

// ── Feature runs (ADR 049) ──────────────────────────────────────────

/// A build that can't make worktrees: a run in the workstream's own folder
/// still starts.
struct NoWorktrees;

impl Provisioner for NoWorktrees {
    fn derive_worktree_path(&self, _: &str, _: &str) -> Result<DerivedWorktree, String> {
        Err("This build cannot create worktrees.".into())
    }
    fn create_worktree(&self, _: &str, _: &str, _: Option<&str>) -> Result<String, String> {
        Err("This build cannot create worktrees.".into())
    }
}

fn feature_run_error(error: String) -> AgentError {
    AgentError::new(
        "FEATURE_RUN",
        error,
        "Read the run with feature_run.get to see what it waits for.",
    )
}

/// Tells the app's runner and UI about a run's change.
fn feature_run_changed(
    run: &crate::feature_runs::FeatureRun,
    notices: Vec<crate::feature_runs::Notice>,
    action: &str,
) -> CommandOutcome {
    crate::feature_runs::announce(notices);
    crate::feature_runs::kick(&run.id);
    CommandOutcome::changed(
        serde_json::to_value(run).unwrap_or_default(),
        StateChange::new("feature_run", &run.id, action),
    )
}

/// A branch-safe name from the idea's first words (`deriveName` in TS).
fn derive_run_name(idea: &str) -> String {
    let cleaned: String = idea
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect();
    cleaned
        .split_whitespace()
        .take(5)
        .collect::<Vec<_>>()
        .join("-")
}

/// The dialog's settings from `config` (JSON text or object), over the defaults.
fn feature_run_config(
    params: &serde_json::Value,
    base: serde_json::Value,
) -> Result<crate::feature_run_engine::Config, AgentError> {
    let mut merged = base;
    if let Some(raw) = params.get("config") {
        let given: serde_json::Value = match raw {
            serde_json::Value::String(text) => serde_json::from_str(text).map_err(|e| {
                AgentError::new(
                    "BAD_PARAM",
                    format!("config is not JSON: {e}"),
                    "Pass config as a JSON object of the run's settings.",
                )
            })?,
            other => other.clone(),
        };
        if let (Some(target), Some(source)) = (merged.as_object_mut(), given.as_object()) {
            for (key, value) in source {
                target.insert(key.clone(), value.clone());
            }
        }
    }
    serde_json::from_value(merged).map_err(|e| {
        AgentError::new(
            "BAD_PARAM",
            format!("config doesn't fit a feature run: {e}"),
            "See feature_run.start's summary for its fields.",
        )
    })
}

fn feature_run_target(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<crate::feature_runs::FeatureRun, AgentError> {
    let caller = context.caller()?;
    let id = required_str(params, "id")?;
    let run = crate::feature_runs::get(context.db, &id)
        .map_err(feature_run_error)?
        .ok_or_else(|| {
            AgentError::new(
                "NO_SUCH_RUN",
                format!("No feature run {id}"),
                "Use feature_run.list to see the runs.",
            )
        })?;
    may_act_on(context.db, caller, &run.origin_workstream_id)?;
    Ok(run)
}

fn feature_run_start(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let Some(workstream) = caller.workstream_id().map(str::to_string) else {
        return Err(AgentError::new(
            "NOT_A_SESSION",
            "Only a Copilot session in Workstreams can start a feature run here",
            "Use New feature run in the Plan tile.",
        ));
    };
    may_act_on(context.db, caller, &workstream)?;
    let idea = required_str(params, "idea")?;
    let name = optional_str(params, "name").unwrap_or_else(|| derive_run_name(&idea));
    let mut base =
        serde_json::to_value(crate::feature_run_engine::Config::default()).unwrap_or_default();
    base["idea"] = serde_json::json!(idea);
    base["name"] = serde_json::json!(name);
    if let Some(place) = optional_str(params, "where") {
        base["where"] = serde_json::json!(place);
    }
    let mut config = feature_run_config(params, base)?;
    config.idea = idea;
    config.name = name;
    let mut notices = vec![];
    let provisioner: &dyn Provisioner = context.provisioner.unwrap_or(&NoWorktrees);
    let run = crate::feature_runs::start(
        context.db,
        provisioner,
        &workstream,
        None,
        config,
        &mut notices,
    )
    .map_err(feature_run_error)?;
    Ok(feature_run_changed(&run, notices, "created"))
}

fn feature_run_list(
    context: &CommandContext,
    _: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let runs: Vec<_> = crate::feature_runs::list(context.db, None)
        .map_err(feature_run_error)?
        .into_iter()
        .filter(|run| may_act_on(context.db, caller, &run.origin_workstream_id).is_ok())
        .collect();
    Ok(CommandOutcome::read(serde_json::json!({ "runs": runs })))
}

fn feature_run_get(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let run = feature_run_target(context, params)?;
    let detail = crate::feature_runs::detail(context.db, &run.id).map_err(feature_run_error)?;
    Ok(CommandOutcome::read(
        serde_json::to_value(detail).unwrap_or_default(),
    ))
}

fn feature_run_act(
    context: &CommandContext,
    params: &serde_json::Value,
    action: crate::feature_runs::Action,
    label: &str,
) -> Result<CommandOutcome, AgentError> {
    let run = feature_run_target(context, params)?;
    let mut notices = vec![];
    // Gate actions name the gate they are for (f6); Stop and config edits
    // are run-level.
    let run_level = matches!(
        action,
        crate::feature_runs::Action::Stop | crate::feature_runs::Action::UpdateConfig(_)
    );
    let gate = if run_level {
        None
    } else {
        Some(required_str(params, "gate")?)
    };
    let run = crate::feature_runs::act(context.db, &run.id, action, gate.as_deref(), &mut notices)
        .map_err(feature_run_error)?;
    Ok(feature_run_changed(&run, notices, label))
}

fn feature_run_approve(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    feature_run_act(
        context,
        params,
        crate::feature_runs::Action::Approve,
        "approved",
    )
}

fn feature_run_request_changes(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let text = required_str(params, "text")?;
    feature_run_act(
        context,
        params,
        crate::feature_runs::Action::RequestChanges(text),
        "changes_requested",
    )
}

fn feature_run_answer(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let text = required_str(params, "text")?;
    feature_run_act(
        context,
        params,
        crate::feature_runs::Action::Answer(text),
        "answered",
    )
}

fn feature_run_stop(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    feature_run_act(
        context,
        params,
        crate::feature_runs::Action::Stop,
        "stopped",
    )
}

fn feature_run_retry_stage(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    feature_run_act(
        context,
        params,
        crate::feature_runs::Action::Retry,
        "retried",
    )
}

fn feature_run_resume(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let text = required_str(params, "text")?;
    feature_run_act(
        context,
        params,
        crate::feature_runs::Action::Resume(text),
        "resumed",
    )
}

fn feature_run_update_config(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let run = feature_run_target(context, params)?;
    if params.get("config").is_none() {
        return Err(AgentError::new(
            "MISSING_PARAM",
            "config is required",
            "Pass config as a JSON object of the run's settings.",
        ));
    }
    let base = serde_json::to_value(&run.config).unwrap_or_default();
    let config = feature_run_config(params, base)?;
    feature_run_act(
        context,
        params,
        crate::feature_runs::Action::UpdateConfig(Box::new(config)),
        "config_changed",
    )
}

fn feature_run_kill_stage(
    context: &CommandContext,
    params: &serde_json::Value,
) -> Result<CommandOutcome, AgentError> {
    let run = feature_run_target(context, params)?;
    let execution = params
        .get("execution")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
        })
        .ok_or_else(|| {
            AgentError::new(
                "MISSING_PARAM",
                "Missing required parameter: execution",
                "Add execution=<engine.execution from feature_run.get>: the turn you mean to kill.",
            )
        })?;
    let mut notices = vec![];
    let run = crate::feature_runs::kill_stage(context.db, &run.id, execution, &mut notices)
        .map_err(feature_run_error)?;
    Ok(feature_run_changed(&run, notices, "killed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        crate::db::init_db(&conn).expect("schema");
        conn
    }

    /// Records what it was asked to provision, so a test can assert the git
    /// work actually happened rather than trusting the response.
    #[derive(Default)]
    struct FakeProvisioner {
        created: Mutex<Vec<(String, String, Option<String>)>>,
        path_exists: bool,
        fail_with: Option<String>,
    }

    impl Provisioner for FakeProvisioner {
        fn resolve_commit(&self, _directory: &str, rev: &str) -> Option<String> {
            Some(format!("{rev}-sha"))
        }

        fn derive_worktree_path(
            &self,
            project_directory: &str,
            branch: &str,
        ) -> Result<DerivedWorktree, String> {
            Ok(DerivedWorktree {
                path: format!("{project_directory}-{}", branch.replace('/', "-")),
                exists: self.path_exists,
            })
        }

        fn create_worktree(
            &self,
            project_directory: &str,
            branch: &str,
            base_branch: Option<&str>,
        ) -> Result<String, String> {
            if let Some(error) = &self.fail_with {
                return Err(error.clone());
            }
            self.created.lock().unwrap().push((
                project_directory.to_string(),
                branch.to_string(),
                base_branch.map(str::to_string),
            ));
            Ok(format!("{project_directory}-{}", branch.replace('/', "-")))
        }
    }

    /// Resolves any well-formed pipeline link without ADO: a run id N belongs
    /// to pipeline N / 1000, named "pipeline-<id>".
    struct FakeResolver;
    impl crate::pipeline_inbox::PipelineResolver for FakeResolver {
        fn resolve(&self, link: &str) -> Result<crate::pipeline_inbox::ResolvedPipeline, String> {
            use crate::pipeline_inbox::LinkTarget;
            let link = crate::pipeline_inbox::parse_link(link)?;
            let definition_id = match link.target {
                LinkTarget::Definition(id) => id,
                LinkTarget::Run(run) => run / 1000,
            };
            Ok(crate::pipeline_inbox::ResolvedPipeline {
                repository: Some(crate::pipeline_inbox::AdoRepoRef {
                    id: format!("repo-{definition_id}-guid"),
                    kind: "azure".into(),
                    organization: link.organization.clone(),
                    project: link.project.clone(),
                    name: format!("repo-{definition_id}"),
                }),
                organization: link.organization,
                project_id: "guid".into(),
                project_name: link.project,
                definition_id,
                name: format!("pipeline-{definition_id}"),
                default_branch: None,
            })
        }
    }

    /// A tiny ADO: sprint S22 (current) and S23, feature 100 with stories 1
    /// (mine, Closed, 1 SP), 2 (mine, New, 3 SP in S22) and 3 (unassigned, 5 SP).
    struct FakePlanning;
    impl crate::ado_planning::PlanningGateway for FakePlanning {
        fn connect(&self, link: &str) -> Result<crate::ado_planning::PlanningConnection, String> {
            let l = crate::ado_planning::parse_team_link(link)?;
            Ok(crate::ado_planning::PlanningConnection {
                organization: l.organization,
                project: l.project,
                team: l.team,
                team_id: "t".into(),
                area_path: "P\\A".into(),
                backlog_iteration: "P\\CY26".into(),
                order_field: "Microsoft.VSTS.Common.StackRank".into(),
                effort_field: "Microsoft.VSTS.Scheduling.StoryPoints".into(),
            })
        }
        fn fetch(
            &self,
            conn: &crate::ado_planning::PlanningConnection,
            selected: Option<&str>,
        ) -> Result<crate::ado_planning::PlanningData, String> {
            use crate::ado_planning::{Iteration, Me, PlanItem, PlanningData};
            let item = |id: i64,
                        kind: &str,
                        state: &str,
                        mine: bool,
                        iteration: &str,
                        points: Option<f64>,
                        parent: Option<i64>| PlanItem {
                id,
                rev: 1,
                kind: kind.into(),
                title: format!("item {id}"),
                state: state.into(),
                assigned_to: mine.then(|| "Me".to_string()),
                assigned_to_me: mine,
                iteration_path: iteration.into(),
                story_points: points,
                order: None,
                target_date: (kind == "Feature").then(|| "2026-11-22".to_string()),
                parent_id: parent,
                tasks_done: 0,
                tasks_total: 0,
                url: format!("u/{id}"),
                tasks: Vec::new(),
            };
            let task = |id: i64, state: &str, mine: bool| crate::ado_planning::PlanTask {
                id,
                rev: 4,
                title: format!("task {id}"),
                state: state.into(),
                assigned_to: Some(if mine { "Me" } else { "Erwin" }.into()),
                assigned_to_me: mine,
                order: None,
                url: format!("u/{id}"),
            };
            let iterations = vec![
                Iteration {
                    name: "S22".into(),
                    path: "P\\S22".into(),
                    start: Some("2026-10-26".into()),
                    finish: Some("2026-11-08".into()),
                    timeframe: "current".into(),
                },
                Iteration {
                    name: "S23".into(),
                    path: "P\\S23".into(),
                    start: Some("2026-11-09".into()),
                    finish: Some("2026-11-22".into()),
                    timeframe: "future".into(),
                },
            ];
            Ok(PlanningData {
                connection: conn.clone(),
                me: Me {
                    id: "me".into(),
                    display_name: "Me".into(),
                    unique_name: "me@x.com".into(),
                },
                selected_sprint: selected.unwrap_or("P\\S22").into(),
                previous_sprint: None,
                iterations,
                items: vec![
                    item(100, "Feature", "Active", true, "P\\Q4", None, None),
                    item(
                        1,
                        "User Story",
                        "Closed",
                        true,
                        "P\\S22",
                        Some(1.0),
                        Some(100),
                    ),
                    PlanItem {
                        tasks: vec![task(20, "Active", true), task(21, "Closed", false)],
                        ..item(2, "User Story", "New", true, "P\\S22", Some(3.0), Some(100))
                    },
                    PlanItem {
                        tasks: vec![task(30, "New", true)],
                        ..item(3, "User Story", "New", false, "P\\Q4", Some(5.0), Some(100))
                    },
                    // A teammate's story in the sprint: its tasks can be link targets.
                    PlanItem {
                        tasks: vec![task(50, "Active", false)],
                        ..item(5, "User Story", "Active", false, "P\\S22", Some(2.0), None)
                    },
                ],
            })
        }
        fn publish(
            &self,
            _: &crate::ado_planning::PlanningData,
            draft: &[crate::ado_planning::Change],
        ) -> Result<crate::ado_planning::PublishResult, String> {
            use crate::ado_planning::{Change, Conflict, PublishResult};
            let mut result = PublishResult::default();
            for c in draft {
                match c {
                    Change::Move { id: 3, .. } => {
                        result.conflicts.push(Conflict {
                            id: 3,
                            title: "item 3".into(),
                            field: "System.IterationPath".into(),
                            ado_value: "P\\S24".into(),
                        });
                        result.remaining.push(c.clone());
                    }
                    Change::Move { id, .. } | Change::Estimate { id, .. } => {
                        result.written.push(*id)
                    }
                    Change::CreateStory { .. } => result.written.push(9001),
                    _ => {}
                }
            }
            Ok(result)
        }
        /// Feature 4533022 is the open KTLO feature, 4533000 last semester's
        /// (Closed); anything else is a User Story.
        fn ktlo(
            &self,
            conn: &crate::ado_planning::PlanningConnection,
            id: i64,
        ) -> Result<crate::ado_planning::KtloFeature, String> {
            let (state, problem) = match id {
                4533022 => ("Active", None),
                4533000 => (
                    "Closed",
                    Some("This KTLO feature is Closed — set this semester's.".to_string()),
                ),
                _ => (
                    "New",
                    Some(format!("#{id} is a User Story, not a Feature.")),
                ),
            };
            Ok(crate::ado_planning::KtloFeature {
                id,
                title: format!("KTLO {id}"),
                state: state.into(),
                url: format!(
                    "https://dev.azure.com/{}/{}/_workitems/edit/{id}",
                    conn.organization, conn.project
                ),
                problem,
            })
        }
        fn check_ktlo(
            &self,
            conn: &crate::ado_planning::PlanningConnection,
            link: &str,
        ) -> Result<crate::ado_planning::KtloFeature, String> {
            let link = crate::ado_planning::parse_work_item_link(link)?;
            let feature = self.ktlo(conn, link.id)?;
            match feature.problem.clone() {
                Some(p) => Err(p),
                None => Ok(feature),
            }
        }
        fn orphans(&self, _: &str, days: u32) -> Result<Vec<crate::orphan_prs::OrphanPr>, String> {
            let pr = |id: i64, repo: &str| crate::orphan_prs::OrphanPr {
                id,
                title: format!("PR {id}"),
                project: "SCC".into(),
                project_id: "scc-id".into(),
                repo: format!("SCC/{repo}"),
                repo_id: format!("{repo}-id"),
                state: "completed".into(),
                created: "2026-10-29T10:00:00Z".into(),
                url: format!("u/pr/{id}"),
            };
            Ok(if days >= 30 {
                vec![
                    pr(70, "engaine"),
                    pr(71, "engaine"),
                    pr(72, "media_components"),
                ]
            } else {
                vec![pr(70, "engaine")]
            })
        }
    }

    fn call(
        db: &Connection,
        caller: &Caller,
        cmd: &str,
        params: serde_json::Value,
    ) -> Result<CommandOutcome, AgentError> {
        call_with(db, caller, cmd, params, &FakeProvisioner::default())
    }

    fn call_with(
        db: &Connection,
        caller: &Caller,
        cmd: &str,
        params: serde_json::Value,
        provisioner: &dyn Provisioner,
    ) -> Result<CommandOutcome, AgentError> {
        let request = AgentRequest {
            cmd: cmd.to_string(),
            params,
            token: None,
        };
        let prepared = prepare(&request);
        dispatch(
            &request,
            &CommandContext {
                db,
                caller: Some(caller),
                provisioner: Some(provisioner),
                pipelines: Some(&FakeResolver),
                planning: Some(&FakePlanning),
                prepared: Some(&prepared),
            },
        )
    }

    fn seed_repo(db: &Connection, id: &str, directory: &str) {
        db.execute(
            "INSERT INTO projects (id, name, directory, color, created_at, updated_at)
             VALUES (?1, ?1, ?2, '#fff', '2026-01-01', '2026-01-01')",
            rusqlite::params![id, directory],
        )
        .unwrap();
    }

    fn agent(tile: &str, workstream: &str) -> Caller {
        Caller::Agent {
            tile_id: tile.to_string(),
            workstream_id: workstream.to_string(),
            process_key: process_key(tile),
        }
    }

    fn schedule_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::db::init_db(&db).unwrap();
        db.execute_batch(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w1', 'Courses', 'x', 'x'), ('w2', 'Infra', 'x', 'x');
             INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at) VALUES
               ('me', 'w1', 'copilot_session', 'Videos', '{}', 'x', 'x'),
               ('other', 'w1', 'copilot_session', 'Digest', '{}', 'x', 'x'),
               ('term', 'w1', 'terminal', 'Shell', '{}', 'x', 'x'),
               ('far', 'w2', 'copilot_session', 'CI', '{}', 'x', 'x');
             INSERT INTO workstream_layouts (workstream_id, layout_mode, tile_order_json, updated_at)
               VALUES ('w1', 'grid', '[]', 'x'), ('w2', 'grid', '[]', 'x');",
        )
        .unwrap();
        db
    }

    fn tile_type(db: &Connection, id: &str) -> Option<String> {
        db.query_row("SELECT tile_type FROM tiles WHERE id = ?1", [id], |r| {
            r.get(0)
        })
        .optional()
        .unwrap()
    }

    #[test]
    fn schedule_create_makes_a_new_periodic_tile_on_a_fresh_session_in_the_callers_workstream() {
        let db = schedule_db();
        let me = agent("me", "w1");
        let created = call(
            &db,
            &me,
            "schedule.create",
            serde_json::json!({"prompt":"Check videos\nand more","frequency":"daily:09:00"}),
        )
        .unwrap();
        let tile = created.data["tile_id"].as_str().unwrap().to_string();
        assert_ne!(tile, "me");
        assert_eq!(tile_type(&db, &tile).as_deref(), Some("periodic_session"));
        assert_eq!(created.data["workstream_id"], "w1");
        assert_eq!(created.data["tile_title"], "Check videos");
        let session = created.data["session_id"].as_str().unwrap();
        assert!(uuid::Uuid::parse_str(session).is_ok());
        assert_eq!(created.data["session_started"], false);
        assert_eq!(created.data["frequency"]["kind"], "daily");
        assert_eq!(created.data["notify_inbox"], false);
        assert!(
            created.data["next_run_at"].is_null(),
            "the app plans the first run"
        );
        assert_eq!(created.change.as_ref().unwrap().entity, "schedule");
        // The caller's own tile is untouched.
        assert_eq!(tile_type(&db, "me").as_deref(), Some("copilot_session"));
        let order: String = db
            .query_row(
                "SELECT tile_order_json FROM workstream_layouts WHERE workstream_id = 'w1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(order.contains(&tile), "the new tile is in the layout");
        let other = call(
            &db,
            &me,
            "schedule.create",
            serde_json::json!({"prompt":"Digest","frequency":"every:2h","notify_phone":"true"}),
        )
        .unwrap();
        assert_ne!(other.data["tile_id"], created.data["tile_id"]);
        assert_ne!(other.data["session_id"], created.data["session_id"]);
        assert_eq!(other.data["frequency"]["minutes"], 120);
        assert_eq!(other.data["notify_phone"], true);
        let listed = call(&db, &me, "schedule.list", serde_json::json!({})).unwrap();
        let rows = listed.data["schedules"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["workstream_name"], "Courses");
        assert_eq!(rows[0]["tile_title"], "Check videos");
        assert!(rows[0]["last_result"].is_null());
        // The last result, needs input included.
        let id = created.data["id"].as_str().unwrap();
        crate::periodic_schedules::update(
            &db,
            id,
            &serde_json::json!({"last_result":"needs_input"}),
        )
        .unwrap();
        let listed = call(&db, &me, "schedule.list", serde_json::json!({})).unwrap();
        assert_eq!(listed.data["schedules"][0]["last_result"], "needs_input");
        // A tile can no longer be named: every schedule has its own tile.
        let named = call(
            &db,
            &me,
            "schedule.create",
            serde_json::json!({"tile":"other","prompt":"x","frequency":"hourly"}),
        )
        .unwrap_err();
        assert_eq!(named.code, "BAD_SCHEDULE");
        // A terminal (not a session) can't create one.
        let terminal = call(
            &db,
            &Caller::Human,
            "schedule.create",
            serde_json::json!({"prompt":"x","frequency":"hourly"}),
        )
        .unwrap_err();
        assert_eq!(terminal.code, "NOT_A_SESSION");
    }

    #[test]
    fn schedule_create_refuses_under_five_minutes_and_stores_nothing() {
        let db = schedule_db();
        let error = call(
            &db,
            &agent("me", "w1"),
            "schedule.create",
            serde_json::json!({"prompt":"x","frequency":"every:1m"}),
        )
        .unwrap_err();
        assert_eq!(error.code, "BAD_SCHEDULE");
        assert!(error.message.contains("5 minutes"), "{}", error.message);
        for params in [
            serde_json::json!({"prompt":"x","frequency":"often"}),
            serde_json::json!({"prompt":"x","frequency":"hourly","tile":"term"}),
            serde_json::json!({"prompt":"x","frequency":"hourly","notify_inbox":"maybe"}),
        ] {
            assert!(call(&db, &agent("me", "w1"), "schedule.create", params).is_err());
        }
        assert_eq!(
            call(
                &db,
                &agent("me", "w1"),
                "schedule.create",
                serde_json::json!({"frequency":"hourly"})
            )
            .unwrap_err()
            .code,
            "MISSING_PARAM"
        );
        assert!(crate::periodic_schedules::list(&db).unwrap().is_empty());
        let periodic: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM tiles WHERE tile_type = 'periodic_session'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(periodic, 0, "a refused schedule leaves no tile");
    }

    #[test]
    fn schedule_commands_stay_in_the_callers_workstreams() {
        let db = schedule_db();
        let theirs = call(
            &db,
            &agent("far", "w2"),
            "schedule.create",
            serde_json::json!({"prompt":"x","frequency":"hourly"}),
        )
        .unwrap();
        let id = theirs.data["id"].as_str().unwrap().to_string();
        for cmd in [
            "schedule.run",
            "schedule.pause",
            "schedule.resume",
            "schedule.delete",
        ] {
            assert_eq!(
                call(&db, &agent("me", "w1"), cmd, serde_json::json!({"id": id}))
                    .unwrap_err()
                    .code,
                "OUT_OF_SCOPE",
                "{cmd}"
            );
        }
        assert_eq!(
            call(
                &db,
                &agent("me", "w1"),
                "schedule.run",
                serde_json::json!({"id":"nope"})
            )
            .unwrap_err()
            .code,
            "NO_SUCH_SCHEDULE"
        );
    }

    #[test]
    fn schedule_list_shows_only_the_callers_workstreams() {
        let db = schedule_db();
        call(
            &db,
            &agent("me", "w1"),
            "schedule.create",
            serde_json::json!({"prompt":"mine","frequency":"hourly"}),
        )
        .unwrap();
        call(
            &db,
            &agent("far", "w2"),
            "schedule.create",
            serde_json::json!({"prompt":"secret plan","frequency":"hourly"}),
        )
        .unwrap();
        let listed = call(
            &db,
            &agent("me", "w1"),
            "schedule.list",
            serde_json::json!({}),
        )
        .unwrap();
        let prompts: Vec<_> = listed.data["schedules"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["prompt"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(prompts, vec!["mine"]);
    }

    #[test]
    fn schedule_run_and_resume_are_refused_for_an_archived_workstream_and_run_is_timestamped() {
        let db = schedule_db();
        let me = agent("me", "w1");
        let created = call(
            &db,
            &me,
            "schedule.create",
            serde_json::json!({"prompt":"x","frequency":"hourly"}),
        )
        .unwrap();
        let id = created.data["id"].as_str().unwrap().to_string();
        let ran = call(&db, &me, "schedule.run", serde_json::json!({"id": id})).unwrap();
        assert!(ran.data["run_requested_at"].as_i64().unwrap() > 1_700_000_000_000);
        db.execute(
            "UPDATE workstreams SET status = 'archived' WHERE id = 'w1'",
            [],
        )
        .unwrap();
        for cmd in ["schedule.run", "schedule.resume"] {
            assert_eq!(
                call(&db, &me, cmd, serde_json::json!({"id": id}))
                    .unwrap_err()
                    .code,
                "WORKSTREAM_ARCHIVED",
                "{cmd}"
            );
        }
        // Pausing and deleting stay possible.
        call(&db, &me, "schedule.pause", serde_json::json!({"id": id})).unwrap();
    }

    #[test]
    fn schedule_controls_ask_for_a_run_pause_resume_and_delete() {
        let db = schedule_db();
        let me = agent("me", "w1");
        let created = call(
            &db,
            &me,
            "schedule.create",
            serde_json::json!({"prompt":"x","frequency":"hourly"}),
        )
        .unwrap();
        let id = created.data["id"].as_str().unwrap().to_string();
        let ran = call(&db, &me, "schedule.run", serde_json::json!({"id": id})).unwrap();
        assert_eq!(ran.data["run_requested"], true);
        assert_eq!(
            ran.change,
            Some(StateChange::new("schedule", id.clone(), "run"))
        );
        crate::periodic_schedules::update(
            &db,
            &id,
            &serde_json::json!({"failures":3,"next_run_at":5}),
        )
        .unwrap();
        let paused = call(&db, &me, "schedule.pause", serde_json::json!({"id": id})).unwrap();
        assert_eq!(paused.data["paused"], true);
        // By tile too.
        let tile = created.data["tile_id"].as_str().unwrap().to_string();
        let resumed = call(
            &db,
            &me,
            "schedule.resume",
            serde_json::json!({"tile": tile}),
        )
        .unwrap();
        assert_eq!(resumed.data["paused"], false);
        assert_eq!(resumed.data["failures"], 0);
        assert!(
            resumed.data["next_run_at"].is_null(),
            "re-planned by the app from now"
        );
        call(&db, &me, "schedule.delete", serde_json::json!({"id": id})).unwrap();
        assert!(crate::periodic_schedules::list(&db).unwrap().is_empty());
        assert_eq!(tile_type(&db, &tile), None, "its tile goes with it");
        assert!(tile_type(&db, "me").is_some());
        assert_eq!(
            call(&db, &me, "schedule.pause", serde_json::json!({}))
                .unwrap_err()
                .code,
            "MISSING_PARAM"
        );
    }

    fn phone_session_db(enabled: bool) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        crate::db::init_db(&db).unwrap();
        db.execute(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w1', 'W', 'x', 'x')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO settings (key, value) VALUES ('companion.enabled', ?1)",
            [if enabled { "1" } else { "0" }],
        )
        .unwrap();
        db.execute_batch(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('w2', 'Other', 'x', 'x');
             INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at) VALUES
               ('phone-tile', 'w1', 'copilot_session', 'Phone', '{}', 'x', 'x'),
               ('laptop-tile', 'w1', 'copilot_session', 'Laptop', '{}', 'x', 'x'),
               ('term', 'w1', 'terminal', 'Shell', '{}', 'x', 'x'),
               ('elsewhere', 'w2', 'copilot_session', 'Elsewhere', '{}', 'x', 'x');",
        )
        .unwrap();
        crate::companion_messages::record_session(&db, "phone-tile", "w1", "r1", "Do x", 1)
            .unwrap();
        db
    }

    /// The tile is re-linked as the app does it: under the DB lock, revoking
    /// its thread and barring the processes running now.
    fn relink(db: &Connection, tile: &str) {
        crate::companion_messages::revoke_tile(db, tile, &[process_key(tile)]).unwrap();
    }

    fn process_key(tile: &str) -> String {
        format!("proc-{tile}")
    }

    #[test]
    fn companion_send_refuses_a_terminal_tile_or_a_tile_outside_the_callers_workstream() {
        let db = phone_session_db(true);
        for caller in [
            agent("term", "w1"),
            agent("elsewhere", "w1"),
            agent("gone", "w1"),
        ] {
            let error = call(
                &db,
                &caller,
                "companion.send",
                serde_json::json!({"kind":"result","text":"x"}),
            )
            .unwrap_err();
            assert_eq!(error.code, "NOT_A_SESSION");
        }
        let threads: Vec<_> = crate::companion_messages::list(&db)
            .unwrap()
            .into_iter()
            .map(|s| s.tile_id)
            .collect();
        assert_eq!(threads, vec!["phone-tile"]);
    }

    #[test]
    fn companion_send_refuses_the_old_process_of_a_relinked_tile() {
        let db = phone_session_db(true);
        for tile in ["phone-tile", "laptop-tile"] {
            // The caller (token) was resolved before the re-link landed: the
            // permission is decided under the lock, at send time.
            let resolved_earlier = agent(tile, "w1");
            relink(&db, tile);
            let error = call(
                &db,
                &resolved_earlier,
                "companion.send",
                serde_json::json!({"kind":"result","text":"from the old session"}),
            )
            .unwrap_err();
            assert_eq!(error.code, "SESSION_RELINKED", "{tile}");
        }
        let sessions = crate::companion_messages::list(&db).unwrap();
        assert_eq!(sessions.len(), 1, "no thread opened for the laptop tile");
        assert!(!sessions[0].can_send && sessions[0].messages.is_empty());
    }

    #[test]
    fn the_phone_cap_survives_a_thread_being_replaced() {
        let db = phone_session_db(true);
        for i in 0..20 {
            call(
                &db,
                &agent("phone-tile", "w1"),
                "companion.send",
                serde_json::json!({"kind":"progress","text":format!("m{i}")}),
            )
            .unwrap();
        }
        // Re-linked, then a fresh process: the thread is replaced, the count is not.
        crate::companion_messages::revoke(&db, "phone-tile").unwrap();
        let error = call(
            &db,
            &agent("phone-tile", "w1"),
            "companion.send",
            serde_json::json!({"kind":"result","text":"x"}),
        )
        .unwrap_err();
        assert_eq!(error.code, "RATE_LIMITED");
        crate::companion_messages::prune(&db, i64::MAX / 2, 0).unwrap();
        assert_eq!(
            crate::companion_messages::sent_last_hour(&db, "phone-tile", now_ms()).unwrap(),
            20
        );
    }

    fn now_ms() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    }

    #[test]
    fn each_token_names_its_own_process_and_only_the_current_ones_are_listed() {
        let registry = IdentityRegistry::new();
        let old = registry.issue("tile-1", "ws");
        let Caller::Agent {
            process_key: old_key,
            ..
        } = registry.resolve(Some(&old)).unwrap()
        else {
            unreachable!()
        };
        let fresh = registry.issue("tile-1", "ws");
        let Caller::Agent { process_key, .. } = registry.resolve(Some(&fresh)).unwrap() else {
            unreachable!()
        };
        assert_ne!(process_key, old_key);
        assert_eq!(registry.process_keys("tile-1"), vec![process_key]);
        assert!(registry.process_keys("nobody").is_empty());
    }

    #[test]
    fn a_new_process_after_a_relink_may_message_the_phone_and_a_rollback_never_bars_one() {
        let db = phone_session_db(true);
        relink(&db, "phone-tile");
        let respawned = Caller::Agent {
            tile_id: "phone-tile".into(),
            workstream_id: "w1".into(),
            process_key: "proc-new".into(),
        };
        call(
            &db,
            &respawned,
            "companion.send",
            serde_json::json!({"kind":"result","text":"new"}),
        )
        .unwrap();
        // A delayed rollback of an older claim touches neither the thread nor the process.
        assert!(!crate::companion_messages::revoke_claim(&db, "phone-tile", "r1").unwrap());
        call(
            &db,
            &respawned,
            "companion.send",
            serde_json::json!({"kind":"result","text":"again"}),
        )
        .unwrap();
    }

    #[test]
    fn companion_send_stores_a_message_for_the_calling_phone_session() {
        let db = phone_session_db(true);
        let sent = call(
            &db,
            &agent("phone-tile", "w1"),
            "companion.send",
            serde_json::json!({"kind":"result","text":"# Done\n- a"}),
        )
        .unwrap();
        assert_eq!(sent.data["sent"], true);
        assert_eq!(
            sent.change,
            Some(StateChange::new("companion_message", "phone-tile", "added"))
        );
        let sessions = crate::companion_messages::list(&db).unwrap();
        assert_eq!(sessions[0].messages[0].text, "# Done\n- a");
        assert_eq!(sessions[0].messages[0].kind, "result");
    }

    #[test]
    fn learning_check_queues_a_job_and_learning_jobs_reports_it() {
        let db = memory_db();
        let caller = agent("t1", "w1");
        let request = serde_json::json!({
            "card_id": "even", "card_version": "2",
            "harness": {"cases": [{"name": "even_numbers", "body": "assert!(is_even(2));"}]},
            "source": "pub fn is_even(n: i32) -> bool { n % 2 == 0 }"
        });
        let queued = call(
            &db,
            &caller,
            "learning.check",
            serde_json::json!({"request": request.to_string()}),
        )
        .unwrap();
        let id = queued.data["id"].as_str().unwrap().to_string();
        assert_eq!(queued.data["status"], "queued");
        assert_eq!(queued.data["card_version"], "2");

        let one = call(&db, &caller, "learning.jobs", serde_json::json!({"id": id})).unwrap();
        assert_eq!(one.data["id"], id);
        let all = call(&db, &caller, "learning.jobs", serde_json::json!({})).unwrap();
        assert_eq!(all.data["jobs"].as_array().unwrap().len(), 1);

        let bad = call(
            &db,
            &caller,
            "learning.check",
            serde_json::json!({"request": "{\"source\": 1}"}),
        )
        .unwrap_err();
        assert_eq!(bad.code, "BAD_REQUEST");
        let missing = call(
            &db,
            &caller,
            "learning.jobs",
            serde_json::json!({"id": "nope"}),
        )
        .unwrap_err();
        assert_eq!(missing.code, "NOT_FOUND");
    }

    #[test]
    fn learning_pack_queues_a_pack_job() {
        let db = memory_db();
        let caller = agent("t1", "w1");
        let queued = call(
            &db,
            &caller,
            "learning.pack",
            serde_json::json!({"request": "{\"topic\": \"Slices\"}"}),
        )
        .unwrap();
        assert_eq!(
            (&queued.data["kind"], &queued.data["card_id"]),
            (
                &serde_json::json!("pack"),
                &serde_json::json!("pack-slices")
            )
        );
        let bad = call(
            &db,
            &caller,
            "learning.pack",
            serde_json::json!({"request": "{\"topic\": 3}"}),
        )
        .unwrap_err();
        assert_eq!(bad.code, "BAD_REQUEST");
    }

    #[test]
    fn learning_help_queues_a_help_job() {
        let db = memory_db();
        let caller = agent("t1", "w1");
        let request = serde_json::json!({
            "id": "h1", "card_id": "borrow", "card_version": "1", "level": "hint",
            "exercise": {"prompt": "Borrow it"}, "source": "&name"
        });
        let queued = call(
            &db,
            &caller,
            "learning.help",
            serde_json::json!({"request": request.to_string()}),
        )
        .unwrap();
        assert_eq!(
            (
                &queued.data["id"],
                &queued.data["kind"],
                &queued.data["status"]
            ),
            (
                &serde_json::json!("h1"),
                &serde_json::json!("help"),
                &serde_json::json!("queued")
            )
        );
        let bad = call(
            &db,
            &caller,
            "learning.help",
            serde_json::json!({"request": "{\"level\": 1}"}),
        )
        .unwrap_err();
        assert_eq!(bad.code, "BAD_REQUEST");
    }

    #[test]
    fn inbox_message_posts_to_the_inbox_and_enforces_its_contract() {
        let db = memory_db();
        db.execute_batch(
            "PRAGMA foreign_keys = OFF;
            INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('w1', 'Bench', '/b', 'now', 'now');",
        )
        .unwrap();
        let caller = agent("t1", "w1");
        let sent = call(
            &db,
            &caller,
            "inbox.message",
            serde_json::json!({"level":"done","title":"Benchmarks finished","body":"# p95\n- 38 → 21"}),
        )
        .unwrap();
        let id = sent.data["id"].as_str().unwrap().to_string();
        assert_eq!(sent.data["workstream_name"], "Bench");
        assert_eq!(
            sent.change,
            Some(StateChange::new("agent_message", &id, "added"))
        );
        let listed = call(&db, &caller, "inbox.list", serde_json::json!({})).unwrap();
        let message = &listed.data["agent_messages"][0];
        assert_eq!(
            (
                &message["id"],
                &message["title"],
                &message["level"],
                &message["is_read"]
            ),
            (
                &serde_json::json!(id),
                &serde_json::json!("Benchmarks finished"),
                &serde_json::json!("done"),
                &serde_json::json!(false)
            )
        );
        call(
            &db,
            &caller,
            "inbox.read",
            serde_json::json!({"id": id, "read": true}),
        )
        .unwrap();
        let listed = call(&db, &caller, "inbox.list", serde_json::json!({})).unwrap();
        assert_eq!(listed.data["agent_messages"][0]["is_read"], true);

        let refused = |params: serde_json::Value, who: &Caller| {
            call(&db, who, "inbox.message", params).unwrap_err()
        };
        let bad = refused(serde_json::json!({"level":"urgent","title":"t"}), &caller);
        assert_eq!(bad.code, "BAD_MESSAGE");
        assert!(bad.message.contains("info, done, needs-you, error"));
        assert!(refused(
            serde_json::json!({"level":"done","title":"x".repeat(121)}),
            &caller
        )
        .message
        .contains("120"));
        assert!(refused(serde_json::json!({"level":"done"}), &caller)
            .message
            .contains("title"));
        assert!(refused(
            serde_json::json!({"level":"done","title":"t","body":"x".repeat(20_001)}),
            &caller
        )
        .message
        .contains("20000"));
        assert_eq!(
            refused(
                serde_json::json!({"level":"done","title":"t"}),
                &Caller::Human
            )
            .code,
            "NOT_A_SESSION"
        );
        for _ in 0..19 {
            call(
                &db,
                &caller,
                "inbox.message",
                serde_json::json!({"level":"info","title":"t"}),
            )
            .unwrap();
        }
        assert_eq!(
            refused(serde_json::json!({"level":"info","title":"t"}), &caller).code,
            "RATE_LIMITED"
        );
    }

    #[test]
    fn companion_send_from_a_laptop_tile_opens_a_phone_thread_named_after_the_tile() {
        let db = phone_session_db(true);
        db.execute(
            "UPDATE tiles SET title = 'Summarise videos' WHERE id = 'laptop-tile'",
            [],
        )
        .unwrap();
        let sent = call(
            &db,
            &agent("laptop-tile", "w1"),
            "companion.send",
            serde_json::json!({"kind":"result","text":"3 new videos"}),
        )
        .unwrap();
        assert_eq!(sent.data["sent"], true);
        let sessions = crate::companion_messages::list(&db).unwrap();
        let thread = sessions
            .iter()
            .find(|s| s.tile_id == "laptop-tile")
            .expect("a thread for the laptop tile");
        assert_eq!(
            (
                thread.workstream_id.as_str(),
                thread.prompt.as_str(),
                thread.can_send
            ),
            ("w1", "Summarise videos", true)
        );
        assert_eq!(thread.messages.len(), 1);
        assert_eq!(thread.messages[0].text, "3 new videos");
        // The phone session is untouched, and the Inbox too.
        assert!(sessions
            .iter()
            .find(|s| s.tile_id == "phone-tile")
            .unwrap()
            .messages
            .is_empty());
        assert!(crate::inbox_messages::list(&db).unwrap().is_empty());
    }

    #[test]
    fn companion_send_caps_a_tile_at_20_phone_messages_an_hour_apart_from_the_inbox_cap() {
        let db = phone_session_db(true);
        let me = agent("phone-tile", "w1");
        // The Inbox's own cap is used up; the phone's is separate.
        for i in 0..20 {
            crate::inbox_messages::send(&db, "w1", "phone-tile", "info", &format!("i{i}"), "")
                .unwrap();
        }
        // What the phone sent (prompts) doesn't count.
        crate::companion_messages::add_prompt(&db, "phone-tile", "p1", "Do x", 1).unwrap();
        for i in 0..20 {
            call(
                &db,
                &me,
                "companion.send",
                serde_json::json!({"kind":"progress","text":format!("m{i}")}),
            )
            .unwrap();
        }
        for _ in 20..25 {
            let error = call(
                &db,
                &me,
                "companion.send",
                serde_json::json!({"kind":"result","text":"too many"}),
            )
            .unwrap_err();
            assert_eq!(error.code, "RATE_LIMITED");
            assert!(error.message.contains("20"), "{}", error.message);
        }
        let messages = &crate::companion_messages::list(&db).unwrap()[0].messages;
        assert_eq!(
            messages.len(),
            21,
            "20 sent plus the prompt; refused ones add nothing"
        );
    }

    #[test]
    fn companion_send_refuses_while_the_companion_is_off_and_queues_nothing() {
        let db = phone_session_db(false);
        let error = call(
            &db,
            &agent("phone-tile", "w1"),
            "companion.send",
            serde_json::json!({"kind":"result","text":"x"}),
        )
        .unwrap_err();
        assert_eq!(error.code, "COMPANION_OFF");
        assert!(error.message.contains("phone companion is off"));
        db.execute(
            "UPDATE settings SET value = '1' WHERE key = 'companion.enabled'",
            [],
        )
        .unwrap();
        assert!(crate::companion_messages::list(&db).unwrap()[0]
            .messages
            .is_empty());
    }

    #[test]
    fn companion_send_refuses_bad_kinds_and_sizes() {
        let db = phone_session_db(true);
        let me = agent("phone-tile", "w1");
        for params in [
            serde_json::json!({"kind":"question","text":"x"}),
            serde_json::json!({"kind":"result","text":"x".repeat(20_001)}),
            serde_json::json!({"kind":"result"}),
        ] {
            assert_eq!(
                call(&db, &me, "companion.send", params).unwrap_err().code,
                "BAD_MESSAGE"
            );
        }
        assert_eq!(
            call(&db, &me, "companion.send", serde_json::json!({"text":"x"}))
                .unwrap_err()
                .code,
            "MISSING_PARAM"
        );
        call(
            &db,
            &me,
            "companion.send",
            serde_json::json!({"kind":"progress","text":"x".repeat(20_000)}),
        )
        .unwrap();
        assert_eq!(
            crate::companion_messages::list(&db).unwrap()[0]
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn companion_send_from_a_relinked_tile_respawned_on_its_new_session_starts_a_fresh_thread() {
        let db = phone_session_db(true);
        crate::companion_messages::add_message(
            &db,
            "phone-tile",
            "old",
            "result",
            "old session",
            1,
        )
        .unwrap();
        crate::companion_messages::revoke(&db, "phone-tile").unwrap();
        call(
            &db,
            &agent("phone-tile", "w1"),
            "companion.send",
            serde_json::json!({"kind":"result","text":"new session"}),
        )
        .unwrap();
        let sessions = crate::companion_messages::list(&db).unwrap();
        assert!(sessions[0].can_send);
        assert_eq!(
            sessions[0]
                .messages
                .iter()
                .map(|m| m.text.as_str())
                .collect::<Vec<_>>(),
            vec!["new session"]
        );
    }

    #[test]
    fn companion_send_ignores_any_session_named_in_the_request() {
        let db = phone_session_db(true);
        call(
            &db,
            &agent("laptop-tile", "w1"),
            "companion.send",
            serde_json::json!({"kind":"result","text":"x","tile":"phone-tile","session":"phone-tile"}),
        )
        .unwrap();
        let sessions = crate::companion_messages::list(&db).unwrap();
        let phone = sessions.iter().find(|s| s.tile_id == "phone-tile").unwrap();
        assert!(phone.messages.is_empty(), "sent as the caller's own tile");
        assert_eq!(
            sessions
                .iter()
                .find(|s| s.tile_id == "laptop-tile")
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn a_token_resolves_to_the_identity_the_app_issued_it_for() {
        let registry = IdentityRegistry::new();
        let token = registry.issue("tile-1", "ws-abc");
        assert_eq!(
            registry.resolve(Some(&token)).expect("resolve").actor(),
            agent("tile-1", "ws-abc").actor()
        );
        assert_eq!(
            registry
                .resolve(Some(&token))
                .expect("resolve")
                .workstream_id(),
            Some("ws-abc")
        );
    }

    /// The property the whole scheme exists for: an agent cannot name an
    /// identity, only present one the app handed it.
    #[test]
    fn an_invented_token_is_refused() {
        let registry = IdentityRegistry::new();
        registry.issue("tile-1", "ws-abc");
        let error = registry
            .resolve(Some("wst_deadbeefdeadbeefdeadbeefdeadbeef"))
            .expect_err("a forged token must not resolve");
        assert_eq!(error.code, "STALE_IDENTITY");
        assert!(!error.hint.is_empty());
    }

    #[test]
    fn a_missing_token_is_a_different_failure_from_a_wrong_one() {
        let registry = IdentityRegistry::new();
        assert_eq!(registry.resolve(None).unwrap_err().code, "NO_IDENTITY");
        assert_eq!(
            registry.resolve(Some("  ")).unwrap_err().code,
            "NO_IDENTITY"
        );
    }

    /// A respawned tile must invalidate its old token, or a process left over
    /// from the previous spawn keeps acting on the workstream.
    #[test]
    fn respawning_a_tile_retires_its_previous_token() {
        let registry = IdentityRegistry::new();
        let first = registry.issue("tile-1", "ws-abc");
        let second = registry.issue("tile-1", "ws-abc");
        assert_ne!(first, second, "each spawn gets its own token");
        assert!(registry.resolve(Some(&first)).is_err());
        assert!(registry.resolve(Some(&second)).is_ok());
    }

    #[test]
    fn closing_a_tile_revokes_its_token() {
        let registry = IdentityRegistry::new();
        let token = registry.issue("tile-1", "ws-abc");
        registry.forget_tile("tile-1");
        assert!(registry.resolve(Some(&token)).is_err());
    }

    #[test]
    fn tokens_are_distinct_across_tiles() {
        let registry = IdentityRegistry::new();
        let first = registry.issue("tile-1", "ws-abc");
        let second = registry.issue("tile-2", "ws-xyz");
        assert_ne!(first, second);
        assert_eq!(
            registry.resolve(Some(&second)).expect("resolve").actor(),
            agent("tile-2", "ws-xyz").actor()
        );
        assert_eq!(
            registry
                .resolve(Some(&second))
                .expect("resolve")
                .workstream_id(),
            Some("ws-xyz")
        );
    }

    #[test]
    fn the_actor_label_names_the_session_rather_than_the_person() {
        assert_eq!(agent("tile-1", "ws-abc").actor(), "agent:tile-1");
        assert_eq!(Caller::Human.actor(), "human");
    }

    #[test]
    fn dispatch_routes_to_the_named_handler() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-abc");
        let data = dispatch(
            &AgentRequest {
                cmd: "agent.whoami".to_string(),
                params: serde_json::Value::Null,
                token: None,
            },
            &CommandContext {
                db: &db,
                caller: Some(&caller),
                provisioner: None,
                pipelines: None,
                planning: None,
                prepared: None,
            },
        )
        .expect("dispatch")
        .data;
        assert_eq!(data["actor"], "agent:tile-1");
        assert_eq!(data["workstreamId"], "ws-abc");
    }

    /// A connectivity check must survive a missing identity: an agent whose
    /// token went stale needs to separate "cannot reach the app" from "the app
    /// no longer knows me", because only one of them is fixed by restarting.
    #[test]
    fn sync_commands_report_history_and_mute() {
        let mut db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let off = call(&db, &caller, "sync.status", serde_json::Value::Null)
            .unwrap()
            .data;
        assert_eq!(off["configured"], false);
        db.execute(
            "INSERT INTO settings (key, value) VALUES ('companion.server_url', 'https://sync.example')",
            [],
        )
        .unwrap();
        let now = crate::sync_monitor_now();
        for (i, cpu) in [5.0, 92.0].iter().enumerate() {
            crate::sync_monitor::store_check(
                &db,
                &crate::sync_monitor::Check {
                    at: now - 60_000 * (2 - i as i64),
                    reachable: true,
                    latency_ms: 80,
                    error: None,
                    vitals: Some(serde_json::json!({"box": {"cpuPercent": cpu}})),
                    vitals_error: None,
                },
            )
            .unwrap();
        }
        crate::sync_monitor::store_check(
            &db,
            &crate::sync_monitor::Check {
                at: now - 3 * 3_600_000,
                reachable: true,
                latency_ms: 70,
                error: None,
                vitals: None,
                vitals_error: None,
            },
        )
        .unwrap();
        let problem = crate::sync_monitor::Problem {
            kind: "cpu".into(),
            severity: "critical".into(),
            started_at: now,
            message: "CPU 92%".into(),
            hint: "h".into(),
        };
        crate::sync_monitor::apply(&mut db, &[problem], &[]).unwrap();

        let status = call(&db, &caller, "sync.status", serde_json::Value::Null)
            .unwrap()
            .data;
        assert_eq!(status["configured"], true);
        assert_eq!(status["latest"]["vitals"]["box"]["cpuPercent"], 92.0);
        assert_eq!(status["problems"][0]["kind"], "cpu");
        let history = call(
            &db,
            &caller,
            "sync.history",
            serde_json::json!({"hours": 1}),
        )
        .unwrap()
        .data;
        assert_eq!(history["checks"].as_array().unwrap().len(), 2);
        let muted = call(
            &db,
            &caller,
            "sync.mute",
            serde_json::json!({"kind": "cpu", "hours": 24}),
        )
        .unwrap();
        assert!(muted.data["until"].as_i64().unwrap() > now);
        let status = call(&db, &caller, "sync.status", serde_json::Value::Null)
            .unwrap()
            .data;
        assert!(status["mutes"]["cpu"].as_i64().is_some());
        assert!(call(
            &db,
            &caller,
            "sync.mute",
            serde_json::json!({"kind": "weather"})
        )
        .is_err());
    }

    #[test]
    fn planning_orphan_commands_list_hide_and_link() {
        let _serial = crate::ado_planning::PUBLISH_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        use crate::ado_planning::{Change, PlanningGateway, PrRef};
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        crate::ado_planning::save_connection(
            &db,
            &FakePlanning
                .connect("https://dev.azure.com/o/P/_backlogs/backlog/T/Features")
                .unwrap(),
        )
        .unwrap();
        let list = |params: serde_json::Value| {
            call(&db, &caller, "planning.orphan_prs", params)
                .unwrap()
                .data
        };
        let all = list(serde_json::Value::Null);
        assert_eq!(all["days"], 30);
        assert_eq!(all["prs"].as_array().unwrap().len(), 3);
        for field in ["id", "title", "repo", "state", "created", "url", "hidden"] {
            assert!(all["prs"][0].get(field).is_some(), "{field}");
        }
        assert_eq!(
            list(serde_json::json!({"days": 7}))["prs"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(call(
            &db,
            &caller,
            "planning.orphan_prs",
            serde_json::json!({"days": 45})
        )
        .is_err());

        call(
            &db,
            &caller,
            "planning.hide_pr",
            serde_json::json!({"pr": 72}),
        )
        .unwrap();
        call(
            &db,
            &caller,
            "planning.hide_repo",
            serde_json::json!({"repo": "SCC/engaine"}),
        )
        .unwrap();
        let hidden = list(serde_json::Value::Null);
        assert!(hidden["prs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["hidden"] == true));
        assert_eq!(hidden["hidden"]["repos"][0]["label"], "SCC/engaine");
        call(
            &db,
            &caller,
            "planning.unhide_repo",
            serde_json::json!({"repo": "SCC/engaine"}),
        )
        .unwrap();
        call(
            &db,
            &caller,
            "planning.unhide_pr",
            serde_json::json!({"pr": 72}),
        )
        .unwrap();
        assert!(list(serde_json::Value::Null)["prs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["hidden"] == false));

        let linked = call(
            &db,
            &caller,
            "planning.link_pr",
            serde_json::json!({"pr": 70, "item": 20}),
        )
        .unwrap()
        .data;
        assert_eq!(linked["draft"], 1);
        assert_eq!(
            crate::ado_planning::load_draft(&db).unwrap(),
            vec![Change::LinkPr {
                id: 20,
                rev: 4,
                pr: PrRef {
                    id: 70,
                    project_id: "scc-id".into(),
                    repo_id: "engaine-id".into(),
                    title: "PR 70".into()
                }
            }],
            "a task of a sprint story, at its revision"
        );
        call(
            &db,
            &caller,
            "planning.link_pr",
            serde_json::json!({"pr": 71, "item": 2}),
        )
        .unwrap();
        call(
            &db,
            &caller,
            "planning.link_pr",
            serde_json::json!({"pr": 72, "item": 50}),
        )
        .unwrap();
        for (params, expect) in [
            (
                serde_json::json!({"pr": 404, "item": 2}),
                "isn't one of your orphaned PRs",
            ),
            (
                serde_json::json!({"pr": 72, "item": 100}),
                "isn't one of your stories or a task of a sprint story",
            ),
            (
                serde_json::json!({"pr": 72, "item": 30}),
                "isn't one of your stories or a task of a sprint story",
            ),
        ] {
            let err = call(&db, &caller, "planning.link_pr", params.clone()).unwrap_err();
            assert!(err.message.contains(expect), "{params}: {}", err.message);
        }
        assert_eq!(crate::ado_planning::load_draft(&db).unwrap().len(), 3);
    }

    #[test]
    fn planning_ktlo_commands_set_the_feature_and_draft_ktlo_stories() {
        let _serial = crate::ado_planning::PUBLISH_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        use crate::ado_planning::{Change, PlanningGateway};
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        crate::ado_planning::save_connection(
            &db,
            &FakePlanning
                .connect("https://dev.azure.com/o/P/_backlogs/backlog/T/Features")
                .unwrap(),
        )
        .unwrap();
        let link = |id: i64| format!("https://o.visualstudio.com/P/_workitems/edit/{id}");

        assert_eq!(
            call(&db, &caller, "planning.ktlo", serde_json::Value::Null)
                .unwrap()
                .data["ktlo"],
            serde_json::Value::Null
        );
        let err = call(
            &db,
            &caller,
            "planning.ktlo_story",
            serde_json::json!({"pr": 70}),
        )
        .unwrap_err();
        assert!(err.message.contains("KTLO feature"), "{}", err.message);
        let err = call(
            &db,
            &caller,
            "planning.set_ktlo",
            serde_json::json!({"link": link(2)}),
        )
        .unwrap_err();
        assert!(err.message.contains("not a Feature"), "{}", err.message);
        let set = call(
            &db,
            &caller,
            "planning.set_ktlo",
            serde_json::json!({"link": link(4533022)}),
        )
        .unwrap();
        assert_eq!(set.data["ktlo"]["id"], 4533022);
        let shown = call(&db, &caller, "planning.ktlo", serde_json::Value::Null)
            .unwrap()
            .data;
        assert_eq!(
            (
                shown["ktlo"]["id"].as_i64(),
                shown["ktlo"]["state"].as_str()
            ),
            (Some(4533022), Some("Active"))
        );

        let drafted = call(
            &db,
            &caller,
            "planning.ktlo_story",
            serde_json::json!({"pr": 70, "title": "Deps"}),
        )
        .unwrap();
        assert_eq!(drafted.data["story"], -1);
        call(
            &db,
            &caller,
            "planning.link_pr",
            serde_json::json!({"pr": 71, "item": -1}),
        )
        .unwrap();
        let draft = crate::ado_planning::load_draft(&db).unwrap();
        assert_eq!(
            draft[0],
            Change::CreateStory {
                temp_id: -1,
                parent: 4533022,
                title: "Deps".into(),
                points: Some(1.0),
                description: None,
                iteration: Some("P\\S23".into()),
                order: None,
            },
            "1 point and the sprint after the current one by default"
        );
        assert!(matches!(&draft[1], Change::LinkPr { id: -1, pr, .. } if pr.id == 70));
        assert!(matches!(&draft[2], Change::LinkPr { id: -1, pr, .. } if pr.id == 71));

        let titled = call(
            &db,
            &caller,
            "planning.ktlo_story",
            serde_json::json!({"pr": 72, "points": 2, "sprint": "S22"}),
        )
        .unwrap();
        assert_eq!(titled.data["story"], -2);
        let draft = crate::ado_planning::load_draft(&db).unwrap();
        assert!(matches!(
            &draft[3],
            Change::CreateStory { title, points: Some(p), iteration: Some(i), .. }
                if title == "PR 72" && *p == 2.0 && i == "P\\S22"
        ));

        for (params, expect) in [
            (
                serde_json::json!({"pr": 99}),
                "isn't one of your orphaned PRs",
            ),
            (
                serde_json::json!({"pr": 70, "sprint": "S21"}),
                "isn't a sprint from the current one on",
            ),
            (serde_json::json!({"pr": 70, "title": "  "}), "title"),
        ] {
            let err = call(&db, &caller, "planning.ktlo_story", params.clone()).unwrap_err();
            assert!(err.message.contains(expect), "{params}: {}", err.message);
        }
        let err = call(
            &db,
            &caller,
            "planning.link_pr",
            serde_json::json!({"pr": 70, "item": -9}),
        )
        .unwrap_err();
        assert!(err.message.contains("drafted"), "{}", err.message);

        // planning.features leaves the KTLO feature out (feature 100 is mine).
        crate::ado_planning::save_ktlo(&db, 100).unwrap();
        let features = call(&db, &caller, "planning.features", serde_json::Value::Null)
            .unwrap()
            .data;
        assert!(features.as_array().unwrap().is_empty(), "{features}");

        // Last semester's feature, closed: no new KTLO stories.
        crate::ado_planning::save_ktlo(&db, 4533000).unwrap();
        let err = call(
            &db,
            &caller,
            "planning.ktlo_story",
            serde_json::json!({"pr": 70}),
        )
        .unwrap_err();
        assert!(err.message.contains("Closed"), "{}", err.message);
    }

    #[test]
    fn planning_task_state_reads_tasks_and_drafts_their_state() {
        let _serial = crate::ado_planning::PUBLISH_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        use crate::ado_planning::{Change, PlanningGateway};
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        crate::ado_planning::save_connection(
            &db,
            &FakePlanning
                .connect("https://dev.azure.com/o/P/_backlogs/backlog/T/Features")
                .unwrap(),
        )
        .unwrap();
        let sprint = call(&db, &caller, "planning.sprint", serde_json::Value::Null)
            .unwrap()
            .data;
        let tasks = &sprint["stories"][1]["tasks"];
        assert_eq!(tasks[0]["id"], 20);
        assert_eq!(tasks[0]["title"], "task 20");
        assert_eq!(tasks[0]["state"], "Active");
        assert_eq!(tasks[1]["assigned_to"], "Erwin");

        let set = |task: i64, state: &str| {
            call(
                &db,
                &caller,
                "planning.task_state",
                serde_json::json!({"task": task, "state": state}),
            )
        };
        let outcome = set(20, "Closed").unwrap();
        assert_eq!(outcome.data["draft"], 1);
        assert_eq!(
            crate::ado_planning::load_draft(&db).unwrap(),
            vec![Change::SetState {
                id: 20,
                rev: 4,
                state: "Closed".into()
            }]
        );
        for (task, state, expect) in [
            (20, "Removed", "New, Active, Blocked, Resolved or Closed"),
            (20, "Done-ish", "New, Active, Blocked, Resolved or Closed"),
            (
                30,
                "Closed",
                "isn't a task of a story in the selected sprint",
            ),
            (
                2,
                "Closed",
                "isn't a task of a story in the selected sprint",
            ),
        ] {
            let err = set(task, state).unwrap_err();
            assert!(
                err.message.contains(expect),
                "{task} {state}: {}",
                err.message
            );
        }
        assert_eq!(crate::ado_planning::load_draft(&db).unwrap().len(), 1);
        // Back to its state in ADO: the pending change goes away.
        assert_eq!(set(20, "Active").unwrap().data["draft"], 0);
        assert!(crate::ado_planning::load_draft(&db).unwrap().is_empty());
    }

    #[test]
    fn planning_commands_read_and_change_the_ui_draft_and_publish_it() {
        let _serial = crate::ado_planning::PUBLISH_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        use crate::ado_planning::PlanningGateway;
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let unconnected =
            call(&db, &caller, "planning.sprint", serde_json::Value::Null).unwrap_err();
        assert!(
            unconnected.message.contains("isn't connected"),
            "{}",
            unconnected.message
        );
        crate::ado_planning::save_connection(
            &db,
            &FakePlanning
                .connect("https://dev.azure.com/o/P/_backlogs/backlog/T/Features")
                .unwrap(),
        )
        .unwrap();

        let sprint = call(&db, &caller, "planning.sprint", serde_json::Value::Null)
            .unwrap()
            .data;
        assert_eq!(
            (
                sprint["committed"].as_f64(),
                sprint["done"].as_f64(),
                sprint["to_go"].as_f64()
            ),
            (Some(4.0), Some(1.0), Some(3.0))
        );
        assert_eq!(sprint["stories"].as_array().unwrap().len(), 2);
        let features = call(&db, &caller, "planning.features", serde_json::Value::Null)
            .unwrap()
            .data;
        assert_eq!(
            (
                features[0]["done"].as_f64(),
                features[0]["pending"].as_f64()
            ),
            (Some(1.0), Some(8.0))
        );
        let feature = call(
            &db,
            &caller,
            "planning.feature",
            serde_json::json!({"id": 100}),
        )
        .unwrap()
        .data;
        assert_eq!(feature["stories"].as_array().unwrap().len(), 3);
        assert!(call(
            &db,
            &caller,
            "planning.feature",
            serde_json::json!({"id": 5})
        )
        .is_err());

        call(
            &db,
            &caller,
            "planning.move",
            serde_json::json!({"story": 2, "sprint": "S23"}),
        )
        .unwrap();
        call(
            &db,
            &caller,
            "planning.move",
            serde_json::json!({"story": 3, "sprint": "P\\S23"}),
        )
        .unwrap();
        call(
            &db,
            &caller,
            "planning.estimate",
            serde_json::json!({"story": 2, "points": 5}),
        )
        .unwrap();
        let added = call(
            &db,
            &caller,
            "planning.add_story",
            serde_json::json!({"feature": 100, "title": "New one", "points": 2.5}),
        )
        .unwrap()
        .data;
        assert_eq!(added["draft"], 4);
        assert!(call(
            &db,
            &caller,
            "planning.move",
            serde_json::json!({"story": 2, "sprint": "S99"})
        )
        .is_err());
        assert!(call(
            &db,
            &caller,
            "planning.move",
            serde_json::json!({"story": 404, "sprint": "S23"})
        )
        .is_err());
        let draft = crate::ado_planning::load_draft(&db).unwrap();
        assert!(
            draft.contains(&crate::ado_planning::Change::Move {
                id: 3,
                rev: 1,
                to_iteration: "P\\S23".into(),
                assign_to_me: true
            }),
            "picking up an unassigned story assigns it"
        );

        let published = call(&db, &caller, "planning.publish", serde_json::Value::Null)
            .unwrap()
            .data;
        assert_eq!(published["written"].as_array().unwrap().len(), 3);
        assert_eq!(published["conflicts"][0]["ado_value"], "P\\S24");
        assert_eq!(
            crate::ado_planning::load_draft(&db).unwrap().len(),
            1,
            "the conflicting change stays in the draft"
        );
    }

    #[test]
    fn pipeline_repo_commands_show_and_override_the_repo() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        for (id, name, remote) in [
            (
                "mc",
                "media_components",
                "https://dev.azure.com/skype/SCC/_git/repo-33770",
            ),
            (
                "acs",
                "acs_media_sdk",
                "https://dev.azure.com/skype/SCC/_git/acs_media_sdk",
            ),
        ] {
            db.execute(
                "INSERT INTO projects (id, name, directory, git_remote, color, created_at, updated_at) VALUES (?1, ?2, '/x', ?3, '#fff', 'now', 'now')",
                rusqlite::params![id, name, remote],
            )
            .unwrap();
        }
        let added = call(
            &db,
            &caller,
            "inbox.pipeline_add",
            serde_json::json!({"url":"https://dev.azure.com/skype/SCC/_build?definitionId=33770"}),
        )
        .unwrap();
        let id = added.data["id"].as_str().unwrap().to_string();
        let shown = |db: &Connection| {
            call(db, &caller, "inbox.pipelines", serde_json::Value::Null)
                .unwrap()
                .data[0]
                .clone()
        };
        let first = shown(&db);
        assert_eq!(first["ado_repo"]["name"], "repo-33770");
        assert_eq!(first["repos"][0]["id"], "mc");
        assert_eq!(first["repo_source"], "auto");

        let set = |repo: &str| {
            call(
                &db,
                &caller,
                "inbox.pipeline_set_repo",
                serde_json::json!({"pipeline": id, "repo": repo}),
            )
        };
        set("acs").unwrap();
        let manual = shown(&db);
        assert_eq!(
            (
                manual["repos"][0]["id"].as_str(),
                manual["repo_source"].as_str()
            ),
            (Some("acs"), Some("manual"))
        );
        set("none").unwrap();
        assert_eq!(shown(&db)["repos"].as_array().unwrap().len(), 0);
        set("auto").unwrap();
        assert_eq!(shown(&db), first);

        let err = call(
            &db,
            &caller,
            "inbox.pipeline_set_repo",
            serde_json::json!({"pipeline": "ghost", "repo": "auto"}),
        )
        .unwrap_err();
        assert!(err.message.contains("isn't watched"), "{}", err.message);
        let err = set("nope").unwrap_err();
        assert!(
            err.message.contains("No repo with id nope"),
            "{}",
            err.message
        );
    }

    #[test]
    fn pipeline_commands_do_what_the_inbox_ui_does() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let added = call(&db, &caller, "inbox.pipeline_add",
            serde_json::json!({"url":"https://dev.azure.com/skype/SCC/_build/results?buildId=33770001&view=logs"})).unwrap();
        assert_eq!(added.data["name"], "pipeline-33770");
        assert_eq!(added.data["project"], "SCC");
        assert_eq!(added.data["mode"], "failures");
        let id = added.data["id"].as_str().unwrap().to_string();

        let duplicate = call(&db, &caller, "inbox.pipeline_add",
            serde_json::json!({"url":"https://skype.visualstudio.com/SCC/_build?definitionId=33770"})).unwrap_err();
        assert!(
            duplicate.message.contains("Already watching"),
            "{}",
            duplicate.message
        );
        let bad = call(
            &db,
            &caller,
            "inbox.pipeline_add",
            serde_json::json!({"url":"https://github.com/o/r/actions/runs/1"}),
        )
        .unwrap_err();
        assert!(
            bad.message.contains("pipeline or run link"),
            "{}",
            bad.message
        );
        let with_mode = call(&db, &caller, "inbox.pipeline_add",
            serde_json::json!({"url":"https://dev.azure.com/skype/SCC/_build?definitionId=7","mode":"both"})).unwrap();
        assert_eq!(with_mode.data["mode"], "both");

        call(
            &db,
            &caller,
            "inbox.pipeline_mode",
            serde_json::json!({"id":id,"mode":"successes"}),
        )
        .unwrap();
        let daily = call(
            &db,
            &caller,
            "inbox.pipeline_mode",
            serde_json::json!({"id":with_mode.data["id"],"mode":"failure_report"}),
        )
        .unwrap();
        assert_eq!(daily.data["mode"], "failure_report");
        let wrong = call(
            &db,
            &caller,
            "inbox.pipeline_mode",
            serde_json::json!({"id":id,"mode":"sometimes"}),
        )
        .unwrap_err();
        assert!(wrong.hint.contains("failure_report"), "{}", wrong.hint);
        let scoped = call(
            &db,
            &caller,
            "inbox.pipeline_branches",
            serde_json::json!({"id":id,"branches":"all"}),
        )
        .unwrap();
        assert!(scoped.change.is_some());
        let bad_scope = call(
            &db,
            &caller,
            "inbox.pipeline_branches",
            serde_json::json!({"id":id,"branches":"feature/x"}),
        )
        .unwrap_err();
        assert_eq!(bad_scope.code, "INVALID_PARAM");
        let listed = call(&db, &caller, "inbox.pipelines", serde_json::Value::Null).unwrap();
        let rows = listed.data.as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .any(|r| r["id"] == id.as_str() && r["mode"] == "successes" && r["branches"] == "all"));
        assert!(rows
            .iter()
            .any(|r| r["id"] != id.as_str() && r["branches"] == "default"));

        // A notification for it shows in inbox.list and can be read.
        db.execute(
            "UPDATE pipeline_watches SET notify_after='2000-01-01T00:00:00Z'",
            [],
        )
        .unwrap();
        let target = crate::pipeline_inbox::targets(&db)
            .unwrap()
            .into_iter()
            .find(|t| t.id == id)
            .unwrap();
        crate::pipeline_inbox::apply_runs(
            &db,
            &target,
            &[crate::pipeline_inbox::Run {
                id: 33770001,
                number: "1".into(),
                result: "succeeded".into(),
                branch: "main".into(),
                trigger: "Scheduled".into(),
                finished_at: "2026-01-01T00:00:00Z".into(),
                repository: None,
                commit: String::new(),
            }],
        )
        .unwrap();
        let inbox = call(&db, &caller, "inbox.list", serde_json::Value::Null).unwrap();
        let item = &inbox.data["pipeline_items"][0];
        assert_eq!(item["pipeline_name"], "pipeline-33770");
        assert_eq!(item["is_read"], false);
        let event = item["id"].as_str().unwrap().to_string();
        call(
            &db,
            &caller,
            "inbox.read",
            serde_json::json!({"id":event,"read":true}),
        )
        .unwrap();
        let inbox = call(&db, &caller, "inbox.list", serde_json::Value::Null).unwrap();
        assert_eq!(inbox.data["pipeline_items"][0]["is_read"], true);

        call(
            &db,
            &caller,
            "inbox.pipeline_remove",
            serde_json::json!({"id":id}),
        )
        .unwrap();
        assert!(call(
            &db,
            &caller,
            "inbox.pipeline_remove",
            serde_json::json!({"id":id})
        )
        .is_err());
        let inbox = call(&db, &caller, "inbox.list", serde_json::Value::Null).unwrap();
        assert_eq!(inbox.data["pipelines"].as_array().unwrap().len(), 1);
        assert!(inbox.data["pipeline_items"].as_array().unwrap().is_empty());
    }

    #[test]
    fn ping_answers_without_an_identity_but_whoami_does_not() {
        let db = memory_db();
        let anonymous = CommandContext {
            db: &db,
            caller: None,
            provisioner: None,
            pipelines: None,
            planning: None,
            prepared: None,
        };

        assert_eq!(
            dispatch(
                &AgentRequest {
                    cmd: "agent.ping".to_string(),
                    params: serde_json::Value::Null,
                    token: None,
                },
                &anonymous,
            )
            .expect("ping needs no identity")
            .data["pong"],
            true
        );

        let error = dispatch(
            &AgentRequest {
                cmd: "agent.whoami".to_string(),
                params: serde_json::Value::Null,
                token: None,
            },
            &anonymous,
        )
        .expect_err("whoami must refuse");
        assert_eq!(error.code, "NO_IDENTITY");
    }

    #[test]
    fn an_unknown_command_lists_the_real_ones() {
        let error = unknown_command("ws.summon");
        assert_eq!(error.code, "UNKNOWN_COMMAND");
        for command in COMMANDS {
            assert!(
                error.hint.contains(command.id),
                "{} missing from the hint",
                command.id
            );
        }
    }

    // ── Scope ──────────────────────────────────────────────────────────────

    /// The fence in one test: own workstream yes, one it created yes, a
    /// stranger's no.
    #[test]
    fn an_agent_reaches_its_own_and_its_offspring_but_not_a_strangers() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        for (id, creator) in [
            ("ws-own", None),
            ("ws-made-by-me", Some("tile-1")),
            ("ws-someone-else", Some("tile-9")),
            ("ws-made-in-ui", None),
        ] {
            db.execute(
                "INSERT INTO workstreams (id, name, status, created_by_session, created_at, updated_at)
                 VALUES (?1, ?1, 'active', ?2, '2026-01-01', '2026-01-01')",
                rusqlite::params![id, creator],
            )
            .unwrap();
        }

        assert!(may_act_on(&db, &caller, "ws-own").is_ok());
        assert!(
            may_act_on(&db, &caller, "ws-made-by-me").is_ok(),
            "handoff depends on this"
        );

        for forbidden in ["ws-someone-else", "ws-made-in-ui"] {
            let error = may_act_on(&db, &caller, forbidden)
                .expect_err("a workstream this session did not create is out of scope");
            assert_eq!(error.code, "OUT_OF_SCOPE", "{forbidden}");
            assert!(error.hint.contains("Ask the human"));
        }

        let missing = may_act_on(&db, &caller, "ws-nope").expect_err("unknown id");
        assert_eq!(missing.code, "NO_SUCH_WORKSTREAM");
    }

    /// The UI is not fenced: a person acting through the app is the authority
    /// the fence exists to protect.
    #[test]
    fn the_human_is_not_fenced() {
        let db = memory_db();
        assert!(may_act_on(&db, &Caller::Human, "anything-at-all").is_ok());
    }

    // ── Entity commands ────────────────────────────────────────────────────

    /// Provenance must come from the resolved identity, never from the request,
    /// or an agent could grant itself scope over what it creates for others.
    #[test]
    fn creating_a_workstream_records_the_session_that_asked() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let created = call(
            &db,
            &caller,
            "ws.create",
            serde_json::json!({
                "name": "Alpha",
                "type": "standalone",
                "directory": "/tmp/alpha",
                "createdBySession": "tile-impostor",
            }),
        )
        .expect("create")
        .data;

        let id = created["id"].as_str().expect("id").to_string();
        let recorded: Option<String> = db
            .query_row(
                "SELECT created_by_session FROM workstreams WHERE id = ?1",
                [&id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            recorded.as_deref(),
            Some("tile-1"),
            "a parameter must not be able to forge provenance"
        );

        // The shared core ran, so the workstream is complete rather than a bare
        // row: the layout the UI relies on exists too.
        let layouts: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM workstream_layouts WHERE workstream_id = ?1",
                [&id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            layouts, 1,
            "an agent-made workstream must not be half-built"
        );

        // And it is immediately actionable by its creator.
        assert!(may_act_on(&db, &caller, &id).is_ok());
    }

    /// The reported failure, end to end: a worktree request produced a
    /// workstream with no directory, no repo and no tile -- so it had no colour
    /// and opened empty -- while recording a branch whose worktree was never
    /// created.
    #[test]
    fn a_worktree_workstream_is_fully_provisioned() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/code/waimea");
        let caller = agent("tile-1", "ws-own");
        let provisioner = FakeProvisioner::default();

        let created = call_with(
            &db,
            &caller,
            "ws.create",
            serde_json::json!({
                "name": "MediaStore Read Chunks",
                "type": "worktree",
                "repo": "repo-1",
                "branch": "eralvare/add-read-chunks",
            }),
            &provisioner,
        )
        .expect("create")
        .data;

        // The worktree was actually created, not merely named.
        assert_eq!(
            provisioner.created.lock().unwrap().as_slice(),
            &[(
                "/code/waimea".to_string(),
                "eralvare/add-read-chunks".to_string(),
                None
            )]
        );

        let id = created["id"].as_str().expect("id");
        let (directory, project, kind, branch): (
            Option<String>,
            Option<String>,
            String,
            Option<String>,
        ) = db
            .query_row(
                "SELECT directory, project_id, workstream_type, worktree_branch
                 FROM workstreams WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        // A directory, so the workstream opens on something.
        assert_eq!(
            directory.as_deref(),
            Some("/code/waimea-eralvare-add-read-chunks")
        );
        // A repository, which is where the sidebar colour comes from.
        assert_eq!(project.as_deref(), Some("repo-1"));
        assert_eq!(kind, "worktree");
        assert_eq!(branch.as_deref(), Some("eralvare/add-read-chunks"));

        // And a pinned session tile, or it opens blank.
        let tiles: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM tiles WHERE workstream_id = ?1 AND tile_type = 'copilot_session'",
                [id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tiles, 1);
    }

    /// If git fails, nothing is recorded. The earlier version wrote the row
    /// first, so a failed provision left a workstream pointing nowhere.
    #[test]
    fn a_failed_worktree_leaves_no_workstream_behind() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/code/waimea");
        let provisioner = FakeProvisioner {
            fail_with: Some("git worktree add failed: branch is checked out".to_string()),
            ..Default::default()
        };

        let error = call_with(
            &db,
            &agent("tile-1", "ws-own"),
            "ws.create",
            serde_json::json!({
                "name": "Doomed", "type": "worktree", "repo": "repo-1", "branch": "x",
            }),
            &provisioner,
        )
        .expect_err("git failed");
        assert_eq!(error.code, "WORKTREE_FAILED");

        let rows: i64 = db
            .query_row("SELECT COUNT(*) FROM workstreams", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            rows, 0,
            "a failed provision must not leave a half-built workstream"
        );
    }

    #[test]
    fn an_occupied_worktree_path_is_refused_before_anything_is_written() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/code/waimea");
        let provisioner = FakeProvisioner {
            path_exists: true,
            ..Default::default()
        };
        let error = call_with(
            &db,
            &agent("tile-1", "ws-own"),
            "ws.create",
            serde_json::json!({
                "name": "Clash", "type": "worktree", "repo": "repo-1", "branch": "x",
            }),
            &provisioner,
        )
        .expect_err("path taken");
        assert_eq!(error.code, "WORKTREE_EXISTS");
        assert!(provisioner.created.lock().unwrap().is_empty());
    }

    /// A base-repo workstream points at the repository itself and still carries
    /// the project, so it is coloured and opens on the code.
    #[test]
    fn a_base_repo_workstream_points_at_the_repository() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/code/waimea");
        let created = call(
            &db,
            &agent("tile-1", "ws-own"),
            "ws.create",
            serde_json::json!({ "name": "Waimea", "type": "base_repo", "repo": "repo-1" }),
        )
        .expect("create")
        .data;
        assert_eq!(created["directory"], "/code/waimea");
        assert_eq!(created["repoId"], "repo-1");
        assert_eq!(created["branch"], serde_json::Value::Null);
    }

    /// The silent failure that started this: `branch` was accepted by a create
    /// that could not act on it, and recorded as if it had.
    #[test]
    fn a_branch_without_a_worktree_type_is_refused_rather_than_recorded() {
        let db = memory_db();
        let error = call(
            &db,
            &agent("tile-1", "ws-own"),
            "ws.create",
            serde_json::json!({
                "name": "Alpha", "type": "standalone", "directory": "/tmp/a", "branch": "feature",
            }),
        )
        .expect_err("branch is meaningless here");
        assert_eq!(error.code, "BRANCH_NEEDS_WORKTREE");
        assert!(error.hint.contains("type=worktree"), "{}", error.hint);
    }

    #[test]
    fn a_worktree_without_a_repo_or_branch_says_which_is_missing() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/code/waimea");
        let caller = agent("tile-1", "ws-own");

        let error = call(
            &db,
            &caller,
            "ws.create",
            serde_json::json!({ "name": "A" }),
        )
        .expect_err("no repo");
        assert_eq!(error.code, "MISSING_PARAM");
        assert!(error.hint.contains("repo.list"), "{}", error.hint);

        let error = call(
            &db,
            &caller,
            "ws.create",
            serde_json::json!({ "name": "A", "repo": "repo-1" }),
        )
        .expect_err("no branch");
        assert!(error.message.contains("branch"), "{}", error.message);

        let error = call(
            &db,
            &caller,
            "ws.create",
            serde_json::json!({ "name": "A", "repo": "nope", "branch": "b" }),
        )
        .expect_err("unknown repo");
        assert_eq!(error.code, "NO_SUCH_REPO");
    }

    #[test]
    fn repos_are_listable_so_an_agent_can_find_one() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/code/waimea");
        let listed = call(
            &db,
            &agent("tile-1", "ws-own"),
            "repo.list",
            serde_json::Value::Null,
        )
        .expect("list")
        .data;
        assert_eq!(listed["repos"][0]["id"], "repo-1");
        assert_eq!(listed["repos"][0]["directory"], "/code/waimea");
    }

    #[test]
    fn inbox_commands_configure_list_and_validate_read_updates() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/repo");
        db.execute(
            "UPDATE projects SET git_remote='https://dev.azure.com/org/project/_git/repo'",
            [],
        )
        .unwrap();
        let caller = agent("tile-1", "ws-own");
        call(
            &db,
            &caller,
            "inbox.configure",
            serde_json::json!({"repo":"repo-1","mode":"both"}),
        )
        .unwrap();
        let listed = call(&db, &caller, "inbox.list", serde_json::Value::Null).unwrap();
        assert_eq!(listed.data["repos"][0]["enabled"], true);
        assert_eq!(listed.data["repos"][0]["mode"], "both");
        assert!(call(
            &db,
            &caller,
            "inbox.read",
            serde_json::json!({"id":"missing","read":true})
        )
        .is_err());
        assert!(call(
            &db,
            &caller,
            "inbox.configure",
            serde_json::json!({"repo":"repo-1","mode":"sometimes"})
        )
        .is_err());
        call(
            &db,
            &caller,
            "inbox.configure",
            serde_json::json!({"repo":"repo-1","mode":"off"}),
        )
        .unwrap();
        assert!(crate::pr_inbox::targets(&db).unwrap().is_empty());
    }

    #[test]
    fn inbox_mute_and_unmute_all_round_trip_through_the_agent_channel() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/repo");
        db.execute(
            "INSERT INTO pr_inbox_events (id,project_id,source,identity,pr_id,kind,title,author,summary,url,created_at,dedupe_key,subject,outcome)
            VALUES ('ev','repo-1','s','me',1,'policy','t','a','CI passed','u','t','k','CI','approved')",
            [],
        )
        .unwrap();
        let caller = agent("tile-1", "ws-own");
        let muted = call(&db, &caller, "inbox.mute", serde_json::json!({"id":"ev"})).unwrap();
        assert_eq!(muted.data["subject"], "CI");
        assert_eq!(muted.data["outcome"], "approved");
        let listed = call(&db, &caller, "inbox.list", serde_json::Value::Null).unwrap();
        assert_eq!(listed.data["mutes"].as_array().unwrap().len(), 1);
        assert!(call(
            &db,
            &caller,
            "inbox.mute",
            serde_json::json!({"id":"missing"})
        )
        .is_err());
        let reset = call(&db, &caller, "inbox.unmute_all", serde_json::Value::Null).unwrap();
        assert_eq!(reset.data["cleared"], 1);
    }

    /// US-9: failure_report takes its schedule with every=, validated; the
    /// global digest time is gone.
    #[test]
    fn failure_report_schedules_are_set_and_validated_through_the_agent_channel() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let added = call(
            &db,
            &caller,
            "inbox.pipeline_add",
            serde_json::json!({"url":"https://dev.azure.com/skype/SCC/_build?definitionId=1"}),
        )
        .unwrap();
        let id = added.data["id"].clone();
        let set = call(
            &db,
            &caller,
            "inbox.pipeline_mode",
            serde_json::json!({"pipeline": id, "mode": "failure_report", "every": "2d@09:00"}),
        )
        .unwrap();
        assert_eq!(set.data["report_schedule"], "days:2@09:00");
        for bad in ["30h", "20d@09:00", "weekly:@09:00"] {
            let refused = call(
                &db,
                &caller,
                "inbox.pipeline_mode",
                serde_json::json!({"pipeline": id, "mode": "failure_report", "every": bad}),
            )
            .unwrap_err();
            assert_eq!(refused.code, "INVALID_PARAM", "{bad}");
        }
        let weekly = call(
            &db,
            &caller,
            "inbox.pipeline_mode",
            serde_json::json!({"pipeline": id, "mode": "failure_report", "every": "weekly:mon,thu@09:00"}),
        )
        .unwrap();
        assert_eq!(weekly.data["report_schedule"], "weekly:mon,thu@09:00");
        let listed = call(&db, &caller, "inbox.pipelines", serde_json::Value::Null).unwrap();
        assert_eq!(listed.data[0]["schedule_label"], "Mon, Thu at 09:00");
        let off = call(
            &db,
            &caller,
            "inbox.pipeline_mode",
            serde_json::json!({"pipeline": id, "mode": "failures", "every": "4h"}),
        )
        .unwrap_err();
        assert!(off.message.contains("failure_report"), "{}", off.message);
        let gone = call(&db, &caller, "inbox.digest_time", serde_json::Value::Null).unwrap_err();
        assert_eq!(gone.code, "UNKNOWN_COMMAND");
        let listed = call(&db, &caller, "inbox.list", serde_json::Value::Null).unwrap();
        assert!(listed.data.get("digest_time").is_none());
    }

    /// US-9: triage is set only in Failure report, runs now, is capped and
    /// listed; the old commands are gone.
    #[test]
    fn triage_is_set_started_and_listed_through_the_agent_channel() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let report = call(&db, &caller, "inbox.pipeline_add",
            serde_json::json!({"url":"https://dev.azure.com/skype/SCC/_build?definitionId=1","mode":"failure_report"})).unwrap();
        let other = call(
            &db,
            &caller,
            "inbox.pipeline_add",
            serde_json::json!({"url":"https://dev.azure.com/skype/SCC/_build?definitionId=2"}),
        )
        .unwrap();
        let set = call(
            &db,
            &caller,
            "inbox.pipeline_triage",
            serde_json::json!({"pipeline": report.data["id"], "value": "on"}),
        )
        .unwrap();
        assert_eq!(set.data["triage"], "on");
        let refused = call(
            &db,
            &caller,
            "inbox.pipeline_triage",
            serde_json::json!({"pipeline": other.data["id"], "value": "on"}),
        )
        .unwrap_err();
        assert!(
            refused.message.contains("Failure report"),
            "{}",
            refused.message
        );
        let bad = call(
            &db,
            &caller,
            "inbox.pipeline_triage",
            serde_json::json!({"pipeline": report.data["id"], "value": "digest"}),
        )
        .unwrap_err();
        assert_eq!(bad.code, "INVALID_PARAM");
        // No failures yet: nothing to triage.
        let empty = call(
            &db,
            &caller,
            "inbox.triage",
            serde_json::json!({"pipeline": report.data["id"]}),
        )
        .unwrap_err();
        assert!(
            empty.message.contains("No failed runs"),
            "{}",
            empty.message
        );
        let id = report.data["id"].as_str().unwrap().to_string();
        db.execute(
            "INSERT INTO pipeline_digest_runs (watch_id,run_id,run_number,result,branch,trigger_label,finished_at,seen_at)
            VALUES (?1, 7, '7', 'failed', 'main', 'x', '2026-03-01T13:00:00Z', 'x')",
            [&id],
        )
        .unwrap();
        let started = call(
            &db,
            &caller,
            "inbox.triage",
            serde_json::json!({"pipeline": id}),
        )
        .unwrap();
        assert_eq!(started.data["status"], "running");
        let again = call(
            &db,
            &caller,
            "inbox.triage",
            serde_json::json!({"pipeline": id}),
        )
        .unwrap_err();
        assert!(
            again.message.contains("already running"),
            "{}",
            again.message
        );
        let listed = call(&db, &caller, "inbox.pipelines", serde_json::Value::Null).unwrap();
        let row = listed
            .data
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id)
            .unwrap()
            .clone();
        assert_eq!(row["triage"], "on");
        assert_eq!(row["schedule_label"], "every day at 09:00");
        assert_eq!(row["last_triage"]["status"], "running");
        assert_eq!(row["last_triage"]["id"], started.data["id"]);
        let cap = call(&db, &caller, "inbox.triage_cap", serde_json::Value::Null).unwrap();
        assert_eq!(cap.data["cap"], 10);
        let cap = call(
            &db,
            &caller,
            "inbox.triage_cap",
            serde_json::json!({"value": "4"}),
        )
        .unwrap();
        assert_eq!(cap.data["cap"], 4);
        assert_eq!(
            call(
                &db,
                &caller,
                "inbox.triage_cap",
                serde_json::json!({"value": "500"})
            )
            .unwrap_err()
            .code,
            "INVALID_PARAM"
        );
        for gone in [
            "inbox.pipeline_auto_investigate",
            "inbox.investigate",
            "inbox.digest_time",
        ] {
            assert_eq!(
                call(&db, &caller, gone, serde_json::Value::Null)
                    .unwrap_err()
                    .code,
                "UNKNOWN_COMMAND",
                "{gone}"
            );
        }
    }

    #[test]
    fn mute_all_turns_on_and_off_through_the_agent_channel_apart_from_pr_mutes() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let on = call(
            &db,
            &caller,
            "inbox.mute_all_on",
            serde_json::json!({"until":"2999-01-01T08:00:00Z"}),
        )
        .unwrap();
        assert_eq!(on.data["muted"], true);
        assert_eq!(on.data["until"], "2999-01-01T08:00:00.000Z");
        assert!(on.change.is_some());
        let bad = call(
            &db,
            &caller,
            "inbox.mute_all_on",
            serde_json::json!({"until":"2000-01-01T00:00:00Z"}),
        )
        .unwrap_err();
        assert_eq!(bad.code, "INVALID_PARAM");
        // inbox.unmute_all clears PR mute rules only.
        call(&db, &caller, "inbox.unmute_all", serde_json::Value::Null).unwrap();
        let listed = call(&db, &caller, "inbox.list", serde_json::Value::Null).unwrap();
        assert_eq!(listed.data["mute"]["muted"], true);
        let dropped = call(
            &db,
            &caller,
            "inbox.message",
            serde_json::json!({"level":"done","title":"Finished"}),
        )
        .unwrap();
        assert_eq!(dropped.data["dropped"], true);
        let off = call(&db, &caller, "inbox.mute_all_off", serde_json::Value::Null).unwrap();
        assert_eq!(off.data["muted"], false);
        let listed = call(&db, &caller, "inbox.list", serde_json::Value::Null).unwrap();
        assert_eq!(listed.data["mute"]["muted"], false);
        assert!(listed.data["agent_messages"].as_array().unwrap().is_empty());
        let forever = call(&db, &caller, "inbox.mute_all_on", serde_json::Value::Null).unwrap();
        assert_eq!(forever.data["until"], serde_json::Value::Null);
    }

    #[test]
    fn archived_repos_are_hidden_from_the_default_agent_list() {
        let db = memory_db();
        seed_repo(&db, "active", "/code/active");
        seed_repo(&db, "archived", "/code/archived");
        db.execute("UPDATE projects SET archived = 1 WHERE id = 'archived'", [])
            .unwrap();

        let listed = call(
            &db,
            &agent("tile-1", "ws-own"),
            "repo.list",
            serde_json::Value::Null,
        )
        .expect("list")
        .data;

        assert_eq!(listed["repos"].as_array().unwrap().len(), 1);
        assert_eq!(listed["repos"][0]["id"], "active");
    }

    #[test]
    fn repo_list_supports_all_and_non_dormant_filters() {
        let db = memory_db();
        seed_repo(&db, "active", "/code/active");
        seed_repo(&db, "dormant", "/code/dormant");
        seed_repo(&db, "archived", "/code/archived");
        db.execute("UPDATE projects SET archived = 1 WHERE id = 'archived'", [])
            .unwrap();
        db.execute(
            "INSERT INTO workstreams
             (id, name, status, project_id, created_at, updated_at)
             VALUES ('ws-1', 'One', 'active', 'active', 't', 't')",
            [],
        )
        .unwrap();
        let caller = agent("tile-1", "ws-own");

        let non_dormant = call(
            &db,
            &caller,
            "repo.list",
            serde_json::json!({ "filter": "non_dormant" }),
        )
        .expect("non-dormant")
        .data;
        assert_eq!(
            non_dormant["repos"],
            serde_json::json!([{
                "id": "active",
                "name": "active",
                "directory": "/code/active",
                "archived": false,
                "activeWorkstreamCount": 1,
            }])
        );

        let all = call(
            &db,
            &caller,
            "repo.list",
            serde_json::json!({ "filter": "all" }),
        )
        .expect("all")
        .data;
        assert_eq!(all["repos"].as_array().unwrap().len(), 3);
        assert!(all["repos"]
            .as_array()
            .unwrap()
            .iter()
            .any(|repo| repo["id"] == "archived" && repo["archived"] == true));
    }

    #[test]
    fn repo_archive_and_restore_preserve_the_repo() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/code/waimea");
        let caller = agent("tile-1", "ws-own");

        call(
            &db,
            &caller,
            "repo.archive",
            serde_json::json!({ "repo": "repo-1" }),
        )
        .expect("archive");
        let archived: i64 = db
            .query_row(
                "SELECT archived FROM projects WHERE id = 'repo-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(archived, 1);

        call(
            &db,
            &caller,
            "repo.unarchive",
            serde_json::json!({ "repo": "repo-1" }),
        )
        .expect("restore");
        let archived: i64 = db
            .query_row(
                "SELECT archived FROM projects WHERE id = 'repo-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(archived, 0);
    }

    /// ws.list returns only id/name/status, which is why the agent that hit this
    /// bug could not tell whether its request had worked.
    #[test]
    fn ws_get_reports_enough_to_verify_a_create() {
        let db = memory_db();
        seed_repo(&db, "repo-1", "/code/waimea");
        let caller = agent("tile-1", "ws-own");
        let created = call_with(
            &db,
            &caller,
            "ws.create",
            serde_json::json!({
                "name": "Alpha", "type": "worktree", "repo": "repo-1", "branch": "feature/x",
            }),
            &FakeProvisioner::default(),
        )
        .expect("create")
        .data;

        let detail = call(
            &db,
            &caller,
            "ws.get",
            serde_json::json!({ "id": created["id"] }),
        )
        .expect("get")
        .data;
        assert_eq!(detail["directory"], "/code/waimea-feature-x");
        assert_eq!(detail["repoName"], "repo-1");
        assert_eq!(detail["branch"], "feature/x");
        assert_eq!(detail["type"], "worktree");
        assert_eq!(detail["tileCount"], 1);
    }

    // ── Pull request links ─────────────────────────────────────────────────

    fn seed_workstream(db: &Connection, id: &str, creator: Option<&str>) {
        db.execute(
            "INSERT INTO workstreams (id, name, status, created_by_session, created_at, updated_at)
             VALUES (?1, ?1, 'active', ?2, '2026-01-01', '2026-01-01')",
            rusqlite::params![id, creator],
        )
        .unwrap();
    }

    const PR_ONE: &str = "https://dev.azure.com/org/proj/_git/repo/pullrequest/1";
    const PR_TWO: &str = "https://dev.azure.com/org/proj/_git/repo/pullrequest/2";

    /// The relationship the feature exists for: many PRs per workstream, and the
    /// same PR on more than one workstream.
    #[test]
    fn links_are_many_to_many() {
        let db = memory_db();
        seed_workstream(&db, "ws-own", None);
        seed_workstream(&db, "ws-other", Some("tile-1"));
        let caller = agent("tile-1", "ws-own");

        call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": PR_ONE }),
        )
        .expect("link 1");
        call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": PR_TWO }),
        )
        .expect("link 2");
        // Same PR, different workstream.
        call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": PR_ONE, "ws": "ws-other" }),
        )
        .expect("link across workstreams");

        let own = call(&db, &caller, "pr.list", serde_json::Value::Null)
            .expect("list")
            .data;
        let labels: Vec<&str> = own["pullRequests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["label"].as_str().unwrap())
            .collect();
        assert_eq!(labels.len(), 2, "{labels:?}");
        assert!(labels.contains(&"repo#1") && labels.contains(&"repo#2"));

        let other = call(
            &db,
            &caller,
            "pr.list",
            serde_json::json!({ "ws": "ws-other" }),
        )
        .expect("list other")
        .data;
        assert_eq!(other["pullRequests"].as_array().unwrap().len(), 1);
    }

    /// An agent retries. Linking the same PR twice must be a no-op that says so,
    /// not an error it has to interpret.
    #[test]
    fn linking_the_same_pull_request_twice_is_idempotent() {
        let db = memory_db();
        seed_workstream(&db, "ws-own", None);
        let caller = agent("tile-1", "ws-own");

        let first = call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": PR_ONE }),
        )
        .expect("first")
        .data;
        assert_eq!(first["alreadyLinked"], false);

        // Same PR, pasted in the other host shape and different casing.
        let again = call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": "https://dev.azure.com/Org/Proj/_git/Repo/pullrequest/1?_a=files" }),
        )
        .expect("second")
        .data;
        assert_eq!(again["alreadyLinked"], true);
        assert_eq!(again["id"], first["id"], "must reuse the existing link");

        let listed = call(&db, &caller, "pr.list", serde_json::Value::Null)
            .expect("list")
            .data;
        assert_eq!(
            listed["pullRequests"].as_array().unwrap().len(),
            1,
            "a re-link must not create a second row"
        );
    }

    #[test]
    fn a_note_survives_and_is_not_erased_by_a_relink() {
        let db = memory_db();
        seed_workstream(&db, "ws-own", None);
        let caller = agent("tile-1", "ws-own");
        call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": PR_ONE, "note": "fixes review round 2" }),
        )
        .expect("link");
        // Re-linking without a note must not silently discard the old one.
        call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": PR_ONE }),
        )
        .expect("relink");

        let listed = call(&db, &caller, "pr.list", serde_json::Value::Null)
            .expect("list")
            .data;
        assert_eq!(listed["pullRequests"][0]["note"], "fixes review round 2");
    }

    #[test]
    fn unlinking_works_by_url_or_by_link_id() {
        let db = memory_db();
        seed_workstream(&db, "ws-own", None);
        let caller = agent("tile-1", "ws-own");
        let first = call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": PR_ONE }),
        )
        .expect("link")
        .data;
        call(
            &db,
            &caller,
            "pr.link",
            serde_json::json!({ "url": PR_TWO }),
        )
        .expect("link");

        call(
            &db,
            &caller,
            "pr.unlink",
            serde_json::json!({ "id": first["id"] }),
        )
        .expect("unlink by id");
        call(
            &db,
            &caller,
            "pr.unlink",
            serde_json::json!({ "url": PR_TWO }),
        )
        .expect("unlink by url");

        let listed = call(&db, &caller, "pr.list", serde_json::Value::Null)
            .expect("list")
            .data;
        assert!(listed["pullRequests"].as_array().unwrap().is_empty());
    }

    #[test]
    fn unlinking_something_that_is_not_linked_says_so() {
        let db = memory_db();
        seed_workstream(&db, "ws-own", None);
        let caller = agent("tile-1", "ws-own");

        let error = call(
            &db,
            &caller,
            "pr.unlink",
            serde_json::json!({ "url": PR_ONE }),
        )
        .expect_err("not linked");
        assert_eq!(error.code, "NO_SUCH_LINK");

        let error =
            call(&db, &caller, "pr.unlink", serde_json::Value::Null).expect_err("nothing named");
        assert_eq!(error.code, "MISSING_PARAM");
    }

    /// The same fence as every other command: an agent cannot reach a
    /// workstream it neither owns nor created.
    #[test]
    fn linking_to_a_workstream_out_of_scope_is_refused() {
        let db = memory_db();
        seed_workstream(&db, "ws-own", None);
        seed_workstream(&db, "ws-stranger", Some("tile-9"));
        let caller = agent("tile-1", "ws-own");

        for command in ["pr.link", "pr.list", "pr.unlink"] {
            let error = call(
                &db,
                &caller,
                command,
                serde_json::json!({ "url": PR_ONE, "ws": "ws-stranger" }),
            )
            .expect_err("out of scope");
            assert_eq!(error.code, "OUT_OF_SCOPE", "{command}");
        }

        let leaked: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM workstream_pull_requests WHERE workstream_id = 'ws-stranger'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(leaked, 0, "the refusal must actually prevent the write");
    }

    #[test]
    fn a_malformed_pull_request_url_is_refused_with_an_example() {
        let db = memory_db();
        seed_workstream(&db, "ws-own", None);
        let error = call(
            &db,
            &agent("tile-1", "ws-own"),
            "pr.link",
            serde_json::json!({ "url": "https://github.com/owner/repo/pull/1" }),
        )
        .expect_err("not an ADO url");
        assert_eq!(error.code, "BAD_PR_URL");
        assert!(error.hint.contains("dev.azure.com"), "{}", error.hint);
    }

    /// The log must record which workstream was touched, never the PR URL --
    /// that is caller-supplied content.
    #[test]
    fn linking_records_the_workstream_but_not_the_url() {
        let logged = summarise_params(
            find("pr.link"),
            &serde_json::json!({ "ws": "ws-1", "url": PR_ONE, "note": "private context" }),
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&logged).unwrap()["params"],
            serde_json::json!(["ws"])
        );
        assert!(!logged.contains("pullrequest"), "{logged}");
        assert!(!logged.contains("private context"), "{logged}");
    }

    #[test]
    fn creating_without_a_name_says_which_parameter_is_missing() {
        let db = memory_db();
        let error = call(
            &db,
            &agent("tile-1", "ws-own"),
            "ws.create",
            serde_json::json!({}),
        )
        .expect_err("name is required");
        assert_eq!(error.code, "MISSING_PARAM");
        assert!(error.hint.contains("name="), "{}", error.hint);
    }

    #[test]
    fn listing_shows_only_what_this_session_may_touch() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        db.execute(
            "INSERT INTO workstreams (id, name, status, created_at, updated_at)
             VALUES ('ws-own', 'Mine', 'active', '2026-01-01', '2026-01-01')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workstreams (id, name, status, created_by_session, created_at, updated_at)
             VALUES ('ws-other', 'Theirs', 'active', 'tile-9', '2026-01-01', '2026-01-01')",
            [],
        )
        .unwrap();
        call(
            &db,
            &caller,
            "ws.create",
            serde_json::json!({ "name": "Made by me", "type": "standalone", "directory": "/tmp/x" }),
        )
        .expect("create");

        let listed = call(&db, &caller, "ws.list", serde_json::Value::Null)
            .expect("list")
            .data;
        let names: Vec<&str> = listed["workstreams"]
            .as_array()
            .expect("array")
            .iter()
            .map(|entry| entry["name"].as_str().unwrap_or_default())
            .collect();
        assert!(names.contains(&"Mine"));
        assert!(names.contains(&"Made by me"));
        assert!(
            !names.contains(&"Theirs"),
            "listing work an agent cannot touch only invites it to try: {names:?}"
        );
    }

    #[test]
    fn updating_a_workstream_out_of_scope_is_refused() {
        let db = memory_db();
        db.execute(
            "INSERT INTO workstreams (id, name, status, created_by_session, created_at, updated_at)
             VALUES ('ws-other', 'Theirs', 'active', 'tile-9', '2026-01-01', '2026-01-01')",
            [],
        )
        .unwrap();
        let error = call(
            &db,
            &agent("tile-1", "ws-own"),
            "ws.update",
            serde_json::json!({ "id": "ws-other", "name": "Hijacked" }),
        )
        .expect_err("out of scope");
        assert_eq!(error.code, "OUT_OF_SCOPE");

        let name: String = db
            .query_row(
                "SELECT name FROM workstreams WHERE id = 'ws-other'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            name, "Theirs",
            "the refusal must actually prevent the write"
        );
    }

    #[test]
    fn updating_with_nothing_to_change_says_so() {
        let db = memory_db();
        db.execute(
            "INSERT INTO workstreams (id, name, status, created_at, updated_at)
             VALUES ('ws-own', 'Mine', 'active', '2026-01-01', '2026-01-01')",
            [],
        )
        .unwrap();
        let error = call(
            &db,
            &agent("tile-1", "ws-own"),
            "ws.update",
            serde_json::json!({ "id": "ws-own" }),
        )
        .expect_err("nothing to update");
        assert_eq!(error.code, "NOTHING_TO_UPDATE");
    }

    // ── State change + log ─────────────────────────────────────────────────

    /// Writes must announce themselves; the UI has no other way to notice.
    #[test]
    fn writes_report_a_change_and_reads_do_not() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");

        let created = call(
            &db,
            &caller,
            "ws.create",
            serde_json::json!({ "name": "Alpha", "type": "standalone", "directory": "/tmp/a" }),
        )
        .expect("create");
        let change = created.change.expect("a create must announce itself");
        assert_eq!(change.entity, "workstream");
        assert_eq!(change.action, "created");
        assert_eq!(change.id, created.data["id"].as_str().unwrap());

        let listed = call(&db, &caller, "ws.list", serde_json::Value::Null).expect("list");
        assert!(
            listed.change.is_none(),
            "a read that announced a change would refresh the UI for nothing"
        );
    }

    #[test]
    fn the_log_records_the_actor_the_app_resolved() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let params = serde_json::json!({
            "name": "Alpha", "type": "standalone", "directory": "/tmp/alpha",
        });
        let result = call(&db, &caller, "ws.create", params.clone());
        log_command(&db, "ws.create", Some(&caller), &params, &result, 12);

        let (command, actor, workstream, outcome): (String, String, Option<String>, String) = db
            .query_row(
                "SELECT command, actor, workstream_id, outcome FROM command_log",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(command, "ws.create");
        assert_eq!(actor, "agent:tile-1");
        assert_eq!(workstream.as_deref(), Some("ws-own"));
        assert_eq!(outcome, "ok");
    }

    #[test]
    fn a_failure_is_logged_with_its_code_rather_than_dropped() {
        let db = memory_db();
        let caller = agent("tile-1", "ws-own");
        let params = serde_json::json!({});
        let result = call(&db, &caller, "ws.create", params.clone());
        log_command(&db, "ws.create", Some(&caller), &params, &result, 3);

        let (outcome, code): (String, Option<String>) = db
            .query_row("SELECT outcome, error_code FROM command_log", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(outcome, "error");
        assert_eq!(code.as_deref(), Some("MISSING_PARAM"));
    }

    /// The terminal property: no caller-supplied byte reaches the log, whatever
    /// its name, length, nesting or encoding.
    #[test]
    fn no_caller_supplied_content_reaches_the_log() {
        let prose = "Patient has HIV. Do not disclose.";
        for (command, payload) in [
            // Under an allowlisted name, which is where the previous attempt failed.
            (
                "ws.create",
                serde_json::json!({ "projectId": prose, "branch": prose }),
            ),
            ("ws.update", serde_json::json!({ "id": prose })),
            // As a key.
            ("ws.create", serde_json::json!({ prose: true })),
            // Nested, and in an array.
            ("ws.create", serde_json::json!({ "meta": [{ "x": prose }] })),
            // Unicode.
            (
                "ws.create",
                serde_json::json!({ "branch": "患者はHIV陽性です。" }),
            ),
            // Against a command that declares nothing.
            ("agent.ping", serde_json::json!({ "projectId": prose })),
        ] {
            let logged = summarise_params(find(command), &payload);
            for leaked in [prose, "Patient", "患者"] {
                assert!(
                    !logged.contains(leaked),
                    "{command} leaked {leaked:?} from {payload}: {logged}"
                );
            }
        }
    }

    /// Still useful: the row says which recognised parameters were present and
    /// how many were not, which is what an audit trail needs.
    #[test]
    fn the_shape_of_a_call_is_still_recorded() {
        let logged = summarise_params(
            find("ws.create"),
            &serde_json::json!({
                "projectId": "proj-1",
                "branch": "feature/x",
                "name": "Alpha",
                "description": "prose",
            }),
        );
        let parsed: serde_json::Value = serde_json::from_str(&logged).expect("parse");
        assert_eq!(parsed["params"], serde_json::json!(["branch", "projectId"]));
        assert_eq!(parsed["_withheld"], 2);
    }

    /// The marker is app-generated, so a caller cannot forge or overwrite it.
    #[test]
    fn a_caller_cannot_influence_the_withheld_count() {
        let logged = summarise_params(
            find("ws.update"),
            &serde_json::json!({ "id": "ws-1", "_withheld": 99, "params": ["forged"] }),
        );
        let parsed: serde_json::Value = serde_json::from_str(&logged).expect("parse");
        assert_eq!(parsed["params"], serde_json::json!(["id"]));
        assert_eq!(parsed["_withheld"], 2, "the count is ours, not theirs");
        assert!(!logged.contains("forged"), "{logged}");
    }

    #[test]
    fn an_unknown_command_records_nothing_but_a_count() {
        let logged = summarise_params(None, &serde_json::json!({ "anything": "private" }));
        assert!(!logged.contains("private"), "{logged}");
        assert!(logged.contains("\"_withheld\":1"), "{logged}");
    }

    /// Logging is evidence, not a participant: if it fails, the command that
    /// already succeeded must still be reported as succeeding.
    #[test]
    fn a_broken_log_does_not_fail_the_command() {
        let db = Connection::open_in_memory().expect("db"); // no schema at all
        let caller = agent("tile-1", "ws-own");
        let result: Result<CommandOutcome, AgentError> =
            Ok(CommandOutcome::read(serde_json::json!({})));
        log_command(
            &db,
            "ws.create",
            Some(&caller),
            &serde_json::json!({}),
            &result,
            1,
        );
        assert!(result.is_ok());
    }

    /// Guards the contract every error is supposed to keep, across the whole
    /// table rather than for the one command that happened to be tested.
    #[test]
    fn every_command_is_documented_and_uniquely_named() {
        let mut seen = std::collections::HashSet::new();
        for command in COMMANDS {
            assert!(
                seen.insert(command.id),
                "duplicate command id: {}",
                command.id
            );
            assert!(
                command.id.contains('.'),
                "{} should be namespaced, e.g. ws.create",
                command.id
            );
            assert!(
                !command.summary.trim().is_empty(),
                "{} needs a summary: it is what an agent reads when lost",
                command.id
            );
        }
    }

    // ── diagram.* ─────────────────────────────────────────────────────────

    fn pair_fixture() -> Connection {
        let db = memory_db();
        seed_workstream(&db, "w1", None);
        seed_workstream(&db, "w2", None);
        db.execute_batch(
            "INSERT INTO tiles (id, workstream_id, tile_type, title, created_at, updated_at) VALUES ('p1','w1','pair_pilot','Pair Pilot','t','t');",
        )
        .unwrap();
        db
    }

    /// A tile that answers like the real one: the command it got, as status.
    struct FakePairTile;

    impl PairBridge for FakePairTile {
        fn forward(
            &self,
            tile_id: &str,
            cmd: &str,
            params: &serde_json::Value,
        ) -> Result<serde_json::Value, AgentError> {
            if cmd == "pair.start" && params["task"] == "busy" {
                return Err(AgentError::new("PAIR", "already working", "stop it first"));
            }
            Ok(serde_json::json!({"tile": tile_id, "cmd": cmd, "params": params}))
        }
    }

    #[test]
    fn pair_commands_target_the_callers_pair_pilot_tile() {
        let db = pair_fixture();
        let me = agent("tile-1", "w1");
        for cmd in ["pair.status", "pair.pause", "pair.resume", "pair.files"] {
            let out = call(&db, &me, cmd, serde_json::json!({})).unwrap();
            assert_eq!(out.data["relay"]["tile_id"], "p1", "{cmd}");
            assert_eq!(out.data["relay"]["cmd"], cmd);
        }
        // Typing is the only control: there is no Stop (user decision 2026-12-11).
        assert!(call(&db, &me, "pair.stop", serde_json::json!({})).is_err());
        let start = call(
            &db,
            &me,
            "pair.start",
            serde_json::json!({"task": "Build FizzBuzz", "model": "m"}),
        )
        .unwrap();
        assert_eq!(start.data["relay"]["params"]["task"], "Build FizzBuzz");
        let relayed = complete_pair_relay(Ok(start), Some(&FakePairTile)).unwrap();
        assert_eq!(relayed.data["tile"], "p1");
        assert_eq!(relayed.data["params"]["model"], "m");
        let say = call(
            &db,
            &me,
            "pair.say",
            serde_json::json!({"text": "why fifteen?"}),
        )
        .unwrap();
        assert_eq!(say.data["relay"]["params"]["text"], "why fifteen?");
    }

    #[test]
    fn pair_commands_validate_their_parameters_and_need_a_pair_tile() {
        let db = pair_fixture();
        let me = agent("tile-1", "w1");
        assert_eq!(
            call(&db, &me, "pair.start", serde_json::json!({}))
                .unwrap_err()
                .code,
            "BAD_PARAMS"
        );
        assert_eq!(
            call(&db, &me, "pair.say", serde_json::json!({"text": " "}))
                .unwrap_err()
                .code,
            "BAD_PARAMS"
        );
        let other = agent("tile-2", "w2");
        assert_eq!(
            call(&db, &other, "pair.status", serde_json::json!({}))
                .unwrap_err()
                .code,
            "NO_PAIR_TILE"
        );
    }

    #[test]
    fn a_pair_relay_needs_a_bridge_and_passes_the_tiles_refusal_on() {
        let db = pair_fixture();
        let me = agent("tile-1", "w1");
        let start = || call(&db, &me, "pair.start", serde_json::json!({"task": "busy"}));
        assert_eq!(
            complete_pair_relay(start(), None).unwrap_err().code,
            "NO_PAIR_TILE"
        );
        assert_eq!(
            complete_pair_relay(start(), Some(&FakePairTile))
                .unwrap_err()
                .code,
            "PAIR"
        );
        // Anything that is not a relay passes through untouched.
        let other = CommandOutcome::read(serde_json::json!({"pong": true}));
        let passed = complete_pair_relay(Ok(other), None).unwrap();
        assert_eq!(passed.data["pong"], true);
    }

    #[test]
    fn pair_switch_resolves_the_tile_to_switch_and_never_the_callers_own() {
        let db = pair_fixture();
        db.execute_batch(
            "INSERT INTO tiles (id, workstream_id, tile_type, title, created_at, updated_at) VALUES
               ('tile-1','w1','copilot_session','Me','t','t'),
               ('s2','w1','copilot_session','Other','t','t'),
               ('x9','w2','copilot_session','Elsewhere','t','t'),
               ('term','w1','terminal','Shell','t','t');",
        )
        .unwrap();
        let me = agent("tile-1", "w1");
        let relay = |params: serde_json::Value| {
            call(&db, &me, "pair.switch", params).map(|out| out.data["relay"].clone())
        };
        let code = |params: serde_json::Value| relay(params).unwrap_err().code;
        // The workstream's one Pair Pilot tile goes back to a session tile …
        let back = relay(serde_json::json!({"to": "copilot"})).unwrap();
        assert_eq!(back["tile_id"], "p1");
        assert_eq!(back["cmd"], "pair.switch");
        assert_eq!(back["params"]["to"], "copilot");
        // … and the one session tile that isn't the caller's becomes Pair Pilot.
        let forth = relay(serde_json::json!({"to": "pair"})).unwrap();
        assert_eq!(forth["tile_id"], "s2");
        assert_eq!(forth["params"]["to"], "pair");
        // A named tile: its direction follows from its type.
        assert_eq!(
            relay(serde_json::json!({"tile": "p1"})).unwrap()["params"]["to"],
            "copilot"
        );
        // force=true travels to the app (it stops a busy pairing instead of refusing).
        let forced = relay(serde_json::json!({"to": "copilot", "force": "true"})).unwrap();
        assert_eq!(forced["params"]["force"], true);
        assert!(back["params"].get("force").is_none());
        // The caller's own session is mid-turn running this very command.
        assert_eq!(code(serde_json::json!({"tile": "tile-1"})), "SWITCH_SELF");
        // Not a switchable tile, not in this workstream, a wrong direction, or ambiguous.
        assert_eq!(code(serde_json::json!({"tile": "term"})), "BAD_PARAMS");
        assert_eq!(code(serde_json::json!({"tile": "x9"})), "NO_TILE");
        assert_eq!(
            code(serde_json::json!({"tile": "p1", "to": "pair"})),
            "BAD_PARAMS"
        );
        assert_eq!(code(serde_json::json!({"to": "sideways"})), "BAD_PARAMS");
        assert_eq!(code(serde_json::json!({})), "BAD_PARAMS");
        let other = agent("x9", "w2");
        assert_eq!(
            call(&db, &other, "pair.switch", serde_json::json!({}))
                .unwrap_err()
                .code,
            "NO_SWITCH_TILE"
        );
    }

    #[test]
    fn the_player_commands_relay_to_the_pair_tile_and_validate_their_parameters() {
        let db = pair_fixture();
        let me = agent("tile-1", "w1");
        let ok = |cmd: &str, params: serde_json::Value| {
            let out = call(&db, &me, cmd, params.clone()).unwrap();
            assert_eq!(out.data["relay"]["tile_id"], "p1", "{cmd}");
            assert_eq!(out.data["relay"]["cmd"], cmd);
            assert_eq!(out.data["relay"]["params"], params);
        };
        let bad = |cmd: &str, params: serde_json::Value| {
            assert_eq!(
                call(&db, &me, cmd, params.clone()).unwrap_err().code,
                "BAD_PARAMS",
                "{cmd} {params}"
            );
        };
        ok("pair.live", serde_json::json!({}));
        // ADR 061: the Files pane's tree, optionally filtered like its search.
        ok("pair.files", serde_json::json!({"query": "src a"}));
        // ADR 062: design boards.
        ok("pair.boards", serde_json::json!({}));
        ok("pair.board", serde_json::json!({"name": "plan"}));
        bad("pair.board", serde_json::json!({}));
        ok(
            "pair.board.create",
            serde_json::json!({"type": "sketch", "name": "login"}),
        );
        bad(
            "pair.board.create",
            serde_json::json!({"type": "doc", "name": "login"}),
        );
        bad("pair.board.create", serde_json::json!({"type": "notes"}));
        bad(
            "pair.board.create",
            serde_json::json!({"type": "notes", "name": "a/b"}),
        );
        bad(
            "pair.board.create",
            serde_json::json!({"type": "notes", "name": "x".repeat(61)}),
        );
        ok(
            "pair.board.export",
            serde_json::json!({"name": "plan", "format": "md"}),
        );
        ok(
            "pair.board.export",
            serde_json::json!({"name": "login", "format": "png", "dir": "docs/design"}),
        );
        bad("pair.board.export", serde_json::json!({"name": "plan"}));
        bad(
            "pair.board.export",
            serde_json::json!({"name": "plan", "format": "pdf"}),
        );
        bad("pair.board.export", serde_json::json!({"format": "md"}));
        bad(
            "pair.board.export",
            serde_json::json!({"name": "plan", "format": "md", "dir": "../out"}),
        );
        bad(
            "pair.board.export",
            serde_json::json!({"name": "plan", "format": "md", "dir": "/etc"}),
        );
        bad(
            "pair.board.export",
            serde_json::json!({"name": "plan", "format": "md", "dir": ".git/hooks"}),
        );
        ok("pair.seek", serde_json::json!({"beats": "-2"}));
        ok("pair.seek", serde_json::json!({"beats": 3}));
        bad("pair.seek", serde_json::json!({}));
        // ADR 054: by edit, to the edit's start, or to a chapter; exactly one.
        ok("pair.seek", serde_json::json!({"edit": "-1"}));
        ok("pair.seek", serde_json::json!({"edit": 2}));
        ok("pair.seek", serde_json::json!({"to": "edit-start"}));
        ok("pair.seek", serde_json::json!({"chapter": "3"}));
        bad("pair.seek", serde_json::json!({"edit": "0"}));
        bad("pair.seek", serde_json::json!({"to": "end"}));
        bad("pair.seek", serde_json::json!({"chapter": "0"}));
        bad("pair.seek", serde_json::json!({"edit": 1, "beats": 1}));
        bad("pair.seek", serde_json::json!({"beats": "0"}));
        bad("pair.seek", serde_json::json!({"beats": "back"}));
        // Review #8: beats must be a safe integer for the tile (|n| < 2^53).
        ok(
            "pair.seek",
            serde_json::json!({"beats": "-9007199254740991"}),
        );
        bad(
            "pair.seek",
            serde_json::json!({"beats": "9007199254740992"}),
        );
        bad(
            "pair.seek",
            serde_json::json!({"beats": "-99999999999999999999"}),
        );
        bad("pair.seek", serde_json::json!({"beats": 1.5}));
        // Round 2 #8: i64::MIN must not overflow the check.
        bad(
            "pair.seek",
            serde_json::json!({"beats": i64::MIN.to_string()}),
        );
        bad("pair.seek", serde_json::json!({"beats": i64::MIN}));
        // ADR 054: the stepper's speeds; reverse playback is gone.
        ok("pair.speed", serde_json::json!({"value": "1.25"}));
        ok("pair.speed", serde_json::json!({"value": 3}));
        ok(
            "pair.speed",
            serde_json::json!({"value": "0.5", "direction": "forward"}),
        );
        ok("pair.speed", serde_json::json!({"value": "8"}));
        ok("pair.speed", serde_json::json!({"value": 16}));
        bad("pair.speed", serde_json::json!({"value": "32"}));
        bad("pair.speed", serde_json::json!({"value": "5"}));
        bad("pair.speed", serde_json::json!({}));
        bad(
            "pair.speed",
            serde_json::json!({"value": "2", "direction": "reverse"}),
        );
        ok(
            "pair.settings",
            serde_json::json!({"pause_ms": "1200", "narrate_first": "false"}),
        );
        ok("pair.settings", serde_json::json!({"narrate_first": true}));
        ok(
            "pair.settings",
            serde_json::json!({"pause_ms": "10000", "change_pause_ms": "2500"}),
        );
        bad("pair.settings", serde_json::json!({"pause_ms": "10001"}));
        bad(
            "pair.settings",
            serde_json::json!({"change_pause_ms": "-1"}),
        );
        ok(
            "pair.settings",
            serde_json::json!({"command_timeout_s": "600"}),
        );
        bad(
            "pair.settings",
            serde_json::json!({"command_timeout_s": "5"}),
        );
        bad(
            "pair.settings",
            serde_json::json!({"command_timeout_s": "1801"}),
        );
        bad(
            "pair.settings",
            serde_json::json!({"narrate_first": "maybe"}),
        );
        ok(
            "pair.settings",
            serde_json::json!({"follow_file": "false", "follow_scroll": true}),
        );
        bad(
            "pair.settings",
            serde_json::json!({"follow_scroll": "sometimes"}),
        );
        ok(
            "pair.say",
            serde_json::json!({"text": "why?", "selections": r#"[{"path":"a.js","start_line":4,"end_line":5}]"#}),
        );
        bad(
            "pair.say",
            serde_json::json!({"text": "why?", "selections": "a.js:4"}),
        );
        bad(
            "pair.say",
            serde_json::json!({"text": "why?", "selections": r#"[{"path":"","start_line":4}]"#}),
        );
        bad(
            "pair.say",
            serde_json::json!({"text": "why?", "selections": r#"[{"path":"a.js","start_line":0}]"#}),
        );
        // ADR 055: take the wheel, take it now, hand back with a note.
        ok("pair.wheel", serde_json::json!({"action": "take"}));
        ok("pair.wheel", serde_json::json!({"action": "now"}));
        ok("pair.wheel", serde_json::json!({"action": "handback"}));
        ok(
            "pair.wheel",
            serde_json::json!({"action": "handback", "note": "renamed it"}),
        );
        bad("pair.wheel", serde_json::json!({}));
        bad("pair.wheel", serde_json::json!({"action": "steer"}));
        bad(
            "pair.wheel",
            serde_json::json!({"action": "take", "note": "only on handback"}),
        );
    }

    fn diagram_fixture() -> Connection {
        let db = memory_db();
        seed_workstream(&db, "w1", None);
        seed_workstream(&db, "w2", None);
        db.execute_batch(
            "INSERT INTO tiles (id, workstream_id, tile_type, title, created_at, updated_at) VALUES ('d1','w1','diagram','Diagram','t','t');
             INSERT INTO tiles (id, workstream_id, tile_type, title, created_at, updated_at) VALUES ('d2','w2','diagram','Theirs','t','t');",
        )
        .unwrap();
        crate::diagrams::create_board(&db, "b1", "d1", "Flow", "1").unwrap();
        crate::diagrams::create_board(&db, "b2", "d2", "Secret", "1").unwrap();
        crate::diagrams::save_scene(
            &db,
            "b1",
            r#"{"elements":[{"id":"a","type":"rectangle"},{"id":"ta","type":"text","containerId":"a","text":"API"}],"files":{}}"#,
            "2",
        )
        .unwrap();
        db
    }

    #[test]
    fn diagram_list_and_get_read_only_the_callers_workstream() {
        let db = diagram_fixture();
        let me = agent("tile-1", "w1");
        let list = call(&db, &me, "diagram.list", serde_json::json!({})).unwrap();
        assert_eq!(list.data["boards"].as_array().unwrap().len(), 1);
        assert_eq!(list.data["boards"][0]["name"], "Flow");
        assert_eq!(list.data["boards"][0]["shapes"], 1);
        let got = call(
            &db,
            &me,
            "diagram.get",
            serde_json::json!({"board": "flow"}),
        )
        .unwrap();
        assert_eq!(got.data["shapes"][0]["label"], "API");
        assert!(got.data["text"]
            .as_str()
            .unwrap()
            .contains("rectangle \"API\""));
        let err = call(&db, &me, "diagram.get", serde_json::json!({"board": "b2"})).unwrap_err();
        assert_eq!(err.code, "DIAGRAM");
    }

    #[test]
    fn diagram_add_queues_mermaid_for_the_tile_and_announces_it() {
        let db = diagram_fixture();
        let me = agent("tile-1", "w1");
        let added = call(
            &db,
            &me,
            "diagram.add",
            serde_json::json!({"board": "b1", "mermaid": "flowchart LR\nA-->B"}),
        )
        .unwrap();
        assert_eq!(added.data["status"], "pending");
        let change = added.change.expect("the open tile must hear about it");
        assert_eq!(
            (change.entity.as_str(), change.id.as_str()),
            ("diagram", "b1")
        );
        let got = call(&db, &me, "diagram.get", serde_json::json!({"board": "b1"})).unwrap();
        assert_eq!(got.data["pending_additions"], 1);
        assert!(got.data["text"].as_str().unwrap().contains("pending"));
        let scene = crate::diagrams::get_board(&db, "b1")
            .unwrap()
            .unwrap()
            .scene_json;
        assert!(scene.contains("\"API\""), "queueing never edits the scene");
        let empty = call(
            &db,
            &me,
            "diagram.add",
            serde_json::json!({"board": "b1", "mermaid": " "}),
        )
        .unwrap_err();
        assert!(["MISSING_PARAM", "BAD_MERMAID"].contains(&empty.code.as_str()));
        let foreign = call(
            &db,
            &me,
            "diagram.add",
            serde_json::json!({"board": "Secret", "mermaid": "flowchart LR\nA-->B"}),
        )
        .unwrap_err();
        assert_eq!(foreign.code, "DIAGRAM");
    }

    fn png_file(dir: &std::path::Path, name: &str, width: u32, height: u32) -> std::path::PathBuf {
        let img = image::RgbaImage::from_pixel(width, height, image::Rgba([1, 2, 3, 255]));
        let path = dir.join(name);
        image::DynamicImage::ImageRgba8(img)
            .save_with_format(&path, image::ImageFormat::Png)
            .unwrap();
        path
    }

    fn scratch_dir() -> std::path::PathBuf {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target/tmp")
            .join(format!("ws-agent-img-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn diagram_prompt_image_queues_a_generation_for_the_tile() {
        let db = diagram_fixture();
        let me = agent("tile-1", "w1");
        let queued = call(
            &db,
            &me,
            "diagram.prompt_image",
            serde_json::json!({"board": "Flow", "prompt": "a lighthouse\n", "shape": "portrait", "quality": "High"}),
        )
        .unwrap();
        let id = queued.data["addition_id"].as_str().unwrap().to_string();
        assert_eq!(queued.data["status"], "pending");
        assert_eq!(
            queued
                .change
                .as_ref()
                .map(|c| (c.entity.as_str(), c.id.as_str())),
            Some(("diagram", "b1"))
        );
        let added = crate::diagrams::get_addition(&db, &id).unwrap().unwrap();
        assert_eq!(
            (added.kind.as_str(), added.status.as_str()),
            ("prompt_image", "pending")
        );
        assert_eq!(added.payload.as_ref().unwrap()["prompt"], "a lighthouse\n");
        assert_eq!(added.payload.as_ref().unwrap()["shape"], "portrait");
        assert_eq!(added.payload.as_ref().unwrap()["quality"], "high");
        assert_eq!(queued.data["quality"], "high");
        let square = call(
            &db,
            &me,
            "diagram.prompt_image",
            serde_json::json!({"board": "b1", "prompt": "x"}),
        )
        .unwrap();
        let square =
            crate::diagrams::get_addition(&db, square.data["addition_id"].as_str().unwrap())
                .unwrap()
                .unwrap();
        let payload = square.payload.unwrap();
        assert_eq!(
            (payload["shape"].as_str(), payload["quality"].as_str()),
            (Some("square"), Some("auto"))
        );

        for (params, code) in [
            (
                serde_json::json!({"board": "b1", "prompt": "  "}),
                "MISSING_PARAM",
            ),
            (
                serde_json::json!({"board": "b1", "prompt": "x", "shape": "round"}),
                "BAD_SHAPE",
            ),
            (
                serde_json::json!({"board": "b1", "prompt": "x", "quality": "ultra"}),
                "BAD_QUALITY",
            ),
            (
                serde_json::json!({"board": "Secret", "prompt": "x"}),
                "DIAGRAM",
            ),
            (
                serde_json::json!({"board": "nope", "prompt": "x"}),
                "DIAGRAM",
            ),
        ] {
            let err = call(&db, &me, "diagram.prompt_image", params).unwrap_err();
            assert_eq!(err.code, code, "{}", err.message);
        }
    }

    #[test]
    fn diagram_add_image_queues_a_downscaled_png_and_refuses_bad_files() {
        let db = diagram_fixture();
        let me = agent("tile-1", "w1");
        let dir = scratch_dir();
        let big = png_file(&dir, "wide.png", 2000, 1000);
        let added = call(
            &db,
            &me,
            "diagram.add_image",
            serde_json::json!({"board": "b1", "file": big.to_str().unwrap()}),
        )
        .unwrap();
        assert_eq!(added.data["status"], "pending");
        assert_eq!(
            (added.data["width"].as_u64(), added.data["height"].as_u64()),
            (Some(1024), Some(512))
        );
        assert!(added.change.is_some());
        let stored =
            crate::diagrams::get_addition(&db, added.data["addition_id"].as_str().unwrap())
                .unwrap()
                .unwrap();
        assert_eq!(stored.kind, "image");
        let payload = stored.payload.unwrap();
        assert_eq!(payload["name"], "wide.png");
        assert!(payload["image"]["dataURL"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));

        std::fs::write(dir.join("notes.txt"), "hello").unwrap();
        for (file, code) in [
            (dir.join("missing.png"), "BAD_FILE"),
            (dir.clone(), "BAD_FILE"),
            (dir.join("notes.txt"), "BAD_IMAGE"),
        ] {
            let err = call(
                &db,
                &me,
                "diagram.add_image",
                serde_json::json!({"board": "b1", "file": file.to_str().unwrap()}),
            )
            .unwrap_err();
            assert_eq!(err.code, code, "{}", err.message);
        }
        let err = call(
            &db,
            &me,
            "diagram.add_image",
            serde_json::json!({"board": "Secret", "file": big.to_str().unwrap()}),
        )
        .unwrap_err();
        assert_eq!(err.code, "DIAGRAM");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// r1-f5/f7: an agent's file is read and decoded before the database is
    /// locked; a symlink is refused rather than followed.
    #[cfg(unix)]
    #[test]
    fn diagram_add_image_reads_its_file_before_the_lock_and_never_through_a_symlink() {
        let dir = scratch_dir();
        let real = png_file(&dir, "real.png", 40, 20);
        let link = dir.join("link.png");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let request = |cmd: &str, file: &std::path::Path| AgentRequest {
            cmd: cmd.into(),
            params: serde_json::json!({"board": "b1", "file": file.to_str().unwrap()}),
            token: None,
        };
        let prepared = prepare(&request("diagram.add_image", &real));
        let (image, name) = prepared.image.unwrap().unwrap();
        assert_eq!(
            (image.width, image.height, name.as_str()),
            (40, 20, "real.png")
        );
        assert!(prepare(&request("diagram.get", &real)).image.is_none());

        let db = diagram_fixture();
        let err = call(
            &db,
            &agent("tile-1", "w1"),
            "diagram.add_image",
            serde_json::json!({"board": "b1", "file": link.to_str().unwrap()}),
        )
        .unwrap_err();
        assert_eq!(err.code, "BAD_FILE");
        assert!(err.message.contains("symbolic link"), "{}", err.message);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn diagram_get_lists_pending_and_failed_image_additions_without_their_pixels() {
        let db = diagram_fixture();
        let me = agent("tile-1", "w1");
        let queued = call(
            &db,
            &me,
            "diagram.prompt_image",
            serde_json::json!({"board": "b1", "prompt": "a lighthouse"}),
        )
        .unwrap();
        let id = queued.data["addition_id"].as_str().unwrap();
        crate::diagrams::mark_image_running(&db, id, "S", 1).unwrap();
        let failed = crate::diagrams::queue_prompt_image(
            &db,
            "f1",
            "b1",
            "a fox",
            crate::diagram_image::Shape::Square,
            crate::diagram_image::Quality::Auto,
            Some(serde_json::json!({"elementId": "e", "dataURL": "data:image/png;base64,AAAA"})),
            "t",
        )
        .unwrap();
        crate::diagrams::mark_image_running(&db, &failed.id, "S2", 1).unwrap();
        crate::diagrams::finish_image(
            &db,
            &failed.id,
            &crate::diagram_image::ImageOutcome {
                status: "not_available".into(),
                error: Some(crate::diagram_image::NOT_AVAILABLE.into()),
                sent_prompt: None,
                image_path: None,
            },
            None,
            "t",
        )
        .unwrap();
        let got = call(&db, &me, "diagram.get", serde_json::json!({"board": "b1"})).unwrap();
        assert_eq!(got.data["pending_additions"], 1);
        let additions = got.data["additions"].as_array().unwrap();
        assert_eq!(
            additions
                .iter()
                .map(|a| (a["kind"].as_str().unwrap(), a["status"].as_str().unwrap()))
                .collect::<Vec<_>>(),
            [("prompt_image", "running"), ("prompt_image", "failed")]
        );
        assert_eq!(additions[0]["prompt"], "a lighthouse");
        assert_eq!(got.data["failed_additions"][0]["id"], "f1");
        let text = got.data["text"].as_str().unwrap();
        assert!(
            text.contains("Prompt image \"a lighthouse\" (square): generating"),
            "{text}"
        );
        assert!(text.contains("plan or organisation policy"), "{text}");
        assert!(
            !got.data.to_string().contains("base64"),
            "no image bytes in the agent's view"
        );
    }

    // ── diff.order.* ──────────────────────────────────────────────────────

    /// A workstream whose directory is a real repo with an Unstaged diff of
    /// `a.ts`, `b.ts` and `c.ts`.
    fn diff_order_fixture() -> (Connection, crate::diff_order::test_repo::Repo) {
        let repo = crate::diff_order::test_repo::Repo::new();
        repo.write("a.ts", "a1\n");
        repo.write("b.ts", "b1\n");
        repo.commit_all("init");
        repo.write("a.ts", "a2\n");
        repo.write("b.ts", "b2\n");
        repo.write("c.ts", "c\n");
        let db = memory_db();
        seed_workstream(&db, "w1", None);
        seed_workstream(&db, "w2", None);
        db.execute(
            "UPDATE workstreams SET directory = ?1 WHERE id IN ('w1', 'w2')",
            [repo.dir()],
        )
        .unwrap();
        (db, repo)
    }

    #[test]
    fn diff_order_set_stores_an_exact_order_with_app_computed_fingerprints() {
        let (db, _repo) = diff_order_fixture();
        let me = agent("tile-1", "w1");
        let saved = call(
            &db,
            &me,
            "diff.order.set",
            serde_json::json!({"mode":"unstaged","paths":"c.ts, a.ts,b.ts","fingerprint":"deadbeef"}),
        )
        .unwrap();
        assert_eq!(saved.data["count"], 3);
        assert!(saved.change.is_some(), "the UI must hear about it");
        let read = call(
            &db,
            &me,
            "diff.order.get",
            serde_json::json!({"mode":"unstaged"}),
        )
        .unwrap();
        assert_eq!(
            read.data["order"]["paths"],
            serde_json::json!(["c.ts", "a.ts", "b.ts"])
        );
        assert_eq!(read.data["order"]["freshness"], "current");
        assert_ne!(read.data["order"]["file_set_fingerprint"], "deadbeef");
        assert_eq!(
            read.data["order"]["file_set_fingerprint"]
                .as_str()
                .unwrap()
                .len(),
            64
        );
    }

    #[test]
    fn diff_order_set_accepts_a_json_array_of_paths_on_the_wire() {
        let (db, _repo) = diff_order_fixture();
        call(
            &db,
            &agent("tile-1", "w1"),
            "diff.order.set",
            serde_json::json!({"mode":"unstaged","paths":["b.ts","c.ts","a.ts"]}),
        )
        .unwrap();
    }

    /// C4: a partial or padded order must never be stored, and the agent must
    /// be told exactly what to fix.
    #[test]
    fn diff_order_set_rejects_unknown_and_missing_paths_by_name() {
        let (db, _repo) = diff_order_fixture();
        let me = agent("tile-1", "w1");
        let err = call(
            &db,
            &me,
            "diff.order.set",
            serde_json::json!({"mode":"unstaged","paths":"a.ts,b.ts,z.ts"}),
        )
        .unwrap_err();
        assert_eq!(err.code, "ORDER_MISMATCH");
        assert!(err.message.contains("unknown: z.ts"), "{}", err.message);
        assert!(err.message.contains("missing: c.ts"), "{}", err.message);
        let read = call(
            &db,
            &me,
            "diff.order.get",
            serde_json::json!({"mode":"unstaged"}),
        )
        .unwrap();
        assert_eq!(read.data["order"], serde_json::Value::Null);
        // The exact set to order is always available, before any save.
        assert_eq!(
            read.data["changed_files"],
            serde_json::json!([
                {"path":"a.ts","status":"M"},
                {"path":"b.ts","status":"M"},
                {"path":"c.ts","status":"A"},
            ])
        );
    }

    /// A2: only the workstream's own session. There is no `ws=` override, and
    /// a caller with no workstream (the CLI outside a session) is refused.
    #[test]
    fn diff_order_set_only_acts_on_the_callers_own_workstream() {
        let (db, _repo) = diff_order_fixture();
        let other = agent("tile-2", "w2");
        let err = call(
            &db,
            &other,
            "diff.order.set",
            serde_json::json!({"ws":"w1","mode":"unstaged","paths":"a.ts,b.ts,c.ts"}),
        )
        .unwrap_err();
        assert_eq!(err.code, "FOREIGN_WORKSTREAM");
        let err = call(
            &db,
            &Caller::Human,
            "diff.order.set",
            serde_json::json!({"mode":"unstaged","paths":"a.ts,b.ts,c.ts"}),
        )
        .unwrap_err();
        assert_eq!(err.code, "NO_WORKSTREAM");
        let read = call(
            &db,
            &agent("tile-1", "w1"),
            "diff.order.get",
            serde_json::json!({"mode":"unstaged"}),
        )
        .unwrap();
        assert_eq!(read.data["order"], serde_json::Value::Null);
    }

    #[test]
    fn diff_order_get_reports_drift_after_the_diff_moves_on() {
        let (db, repo) = diff_order_fixture();
        let me = agent("tile-1", "w1");
        call(
            &db,
            &me,
            "diff.order.set",
            serde_json::json!({"mode":"unstaged","paths":"a.ts,b.ts,c.ts"}),
        )
        .unwrap();
        repo.write("a.ts", "a3\n");
        let read = call(
            &db,
            &me,
            "diff.order.get",
            serde_json::json!({"mode":"unstaged"}),
        )
        .unwrap();
        assert_eq!(read.data["order"]["freshness"], "content_changed");
        repo.write("d.ts", "d\n");
        let read = call(
            &db,
            &me,
            "diff.order.get",
            serde_json::json!({"mode":"unstaged"}),
        )
        .unwrap();
        assert_eq!(read.data["order"]["freshness"], "files_changed");
    }

    #[test]
    fn diff_order_set_validates_the_mode_and_target() {
        let (db, _repo) = diff_order_fixture();
        let me = agent("tile-1", "w1");
        for params in [
            serde_json::json!({"mode":"staged","paths":"a.ts"}),
            serde_json::json!({"mode":"custom_branch","paths":"a.ts"}),
            serde_json::json!({"mode":"unstaged"}),
        ] {
            let err = call(&db, &me, "diff.order.set", params.clone()).unwrap_err();
            assert!(
                ["BAD_DIFF", "MISSING_PARAM"].contains(&err.code.as_str()),
                "{params}: {}",
                err.code
            );
        }
    }

    /// Review r1-f3: `paths=` splits on commas, so a file whose name holds one
    /// needs a lossless form the CLI can pass as a single string.
    #[test]
    fn diff_order_set_takes_a_lossless_json_list_for_awkward_names() {
        let (db, repo) = diff_order_fixture();
        repo.write("odd, name.ts", "x\n");
        let me = agent("tile-1", "w1");
        call(
            &db,
            &me,
            "diff.order.set",
            serde_json::json!({"mode":"unstaged","paths_json":"[\"odd, name.ts\",\"a.ts\",\"b.ts\",\"c.ts\"]"}),
        )
        .unwrap();
        let read = call(
            &db,
            &me,
            "diff.order.get",
            serde_json::json!({"mode":"unstaged"}),
        )
        .unwrap();
        assert_eq!(read.data["order"]["paths"][0], "odd, name.ts");

        for bad in ["not json", "[1, 2]", "{\"a\":1}"] {
            let err = call(
                &db,
                &me,
                "diff.order.set",
                serde_json::json!({"mode":"unstaged","paths_json": bad}),
            )
            .unwrap_err();
            assert_eq!(err.code, "BAD_PARAM", "{bad}");
        }
        let err = call(
            &db,
            &me,
            "diff.order.set",
            serde_json::json!({"mode":"unstaged","paths":"a.ts","paths_json":"[\"a.ts\"]"}),
        )
        .unwrap_err();
        assert_eq!(err.code, "BAD_PARAM", "both forms at once are ambiguous");
    }

    fn feature_db() -> Connection {
        let db = memory_db();
        db.execute_batch(
            "INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p1', 'repo', '/repo', 'x', 'x');
             INSERT INTO workstreams (id, name, directory, project_id, workstream_type, git_branch, created_at, updated_at)
               VALUES ('w1', 'workstreams', '/repo', 'p1', 'base_repo', 'master', 'x', 'x'),
                      ('w2', 'other', '/other', NULL, 'standalone', NULL, 'x', 'x');
             INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at)
               VALUES ('me', 'w1', 'copilot_session', 'Me', '{}', 'x', 'x');",
        )
        .unwrap();
        db
    }

    #[test]
    fn feature_run_commands_have_parity_with_the_ui() {
        let db = feature_db();
        let me = agent("me", "w1");
        let provisioner = FakeProvisioner::default();
        let started = call_with(
            &db,
            &me,
            "feature_run.start",
            serde_json::json!({
                "idea": "Add a CONTRIBUTING.md",
                "config": "{\"gates\":{\"grill\":true,\"acceptance\":false,\"plan\":false,\"ship\":false},\"phone\":\"none\"}"
            }),
            &provisioner,
        )
        .unwrap();
        let id = started.data["id"].as_str().unwrap().to_string();
        assert_eq!(started.data["name"], "add-a-contributing-md");
        assert_eq!(started.data["branch"], "feature/add-a-contributing-md");
        assert_eq!(started.data["config"]["phone"], "none");
        assert_eq!(started.change.as_ref().unwrap().entity, "feature_run");
        assert_eq!(provisioner.created.lock().unwrap().len(), 1);
        let listed = call(&db, &me, "feature_run.list", serde_json::json!({})).unwrap();
        assert_eq!(listed.data["runs"][0]["id"], id);
        // Play the grill turn, as the app's runner would.
        {
            let mut run = crate::feature_runs::get(&db, &id).unwrap().unwrap();
            crate::feature_run_engine::advance(&mut run.engine, &run.config);
            crate::feature_run_engine::begin_step(&mut run.engine, &run.config).unwrap();
            crate::feature_run_engine::complete_step(
                &mut run.engine,
                &run.config,
                crate::feature_run_engine::Outcome::Ok {
                    answer: Some("Written.".into()),
                },
            );
            crate::feature_runs::save(&db, &mut run).unwrap();
        }
        let got = call(&db, &me, "feature_run.get", serde_json::json!({"id": id})).unwrap();
        assert_eq!(got.data["run"]["engine"]["gate"]["kind"], "grill");
        assert_eq!(got.data["log"][0]["kind"], "config");
        let gate = got.data["run"]["engine"]["gate"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        // Gate actions must name their gate (f6, round 2).
        let unnamed = call(
            &db,
            &me,
            "feature_run.approve",
            serde_json::json!({"id": id}),
        )
        .unwrap_err();
        assert_eq!(unnamed.code, "MISSING_PARAM");
        assert!(unnamed.message.contains("gate"));
        let refused = call(
            &db,
            &me,
            "feature_run.answer",
            serde_json::json!({"id": id, "text": "x", "gate": gate}),
        )
        .unwrap_err();
        assert_eq!(refused.code, "FEATURE_RUN");
        assert!(refused.message.contains("isn't waiting for an answer"));
        // An action for a gate that is no longer open is refused (f8).
        let stale = call(
            &db,
            &me,
            "feature_run.approve",
            serde_json::json!({"id": id, "gate": "g999"}),
        )
        .unwrap_err();
        assert!(
            stale.message.contains("already handled"),
            "{}",
            stale.message
        );
        call(
            &db,
            &me,
            "feature_run.request_changes",
            serde_json::json!({"id": id, "text": "More questions", "gate": gate}),
        )
        .unwrap();
        let mut config: serde_json::Value = got.data["run"]["config"].clone();
        config["gates"]["ship"] = serde_json::json!(true);
        let updated = call(
            &db,
            &me,
            "feature_run.update_config",
            serde_json::json!({"id": id, "config": config.to_string()}),
        )
        .unwrap();
        assert_eq!(updated.data["config"]["gates"]["ship"], true);
        let kill = call(
            &db,
            &me,
            "feature_run.kill_stage",
            serde_json::json!({"id": id}),
        )
        .unwrap_err();
        assert!(kill.message.contains("execution"), "{}", kill.message);
        let kill = call(
            &db,
            &me,
            "feature_run.kill_stage",
            serde_json::json!({"id": id, "execution": "1"}),
        )
        .unwrap_err();
        assert!(kill.message.contains("No stage is running"));
        let stopped = call(&db, &me, "feature_run.stop", serde_json::json!({"id": id})).unwrap();
        assert_eq!(stopped.data["status"], "stopped");
        for cmd in ["feature_run.approve", "feature_run.retry_stage"] {
            assert!(
                call(&db, &me, cmd, serde_json::json!({"id": id})).is_err(),
                "{cmd}"
            );
        }
        assert!(call(
            &db,
            &me,
            "feature_run.resume",
            serde_json::json!({"id": id, "text": "go"})
        )
        .is_err());
        // Another workstream's runs are out of scope.
        let far = agent("far", "w2");
        let out = call(&db, &far, "feature_run.get", serde_json::json!({"id": id})).unwrap_err();
        assert_eq!(out.code, "OUT_OF_SCOPE");
        assert!(call(&db, &far, "feature_run.list", serde_json::json!({}))
            .unwrap()
            .data["runs"]
            .as_array()
            .unwrap()
            .is_empty());
        let bad = call(&db, &me, "feature_run.start", serde_json::json!({"idea": "x", "config": "{\"events\":[{\"id\":\"a\",\"when\":\"event:a\",\"text\":\"t\"}]}"})).unwrap_err();
        assert!(bad.message.contains("a → a"));
    }
}

#[cfg(test)]
#[path = "topic_command_tests.rs"]
mod topic_command_tests;
