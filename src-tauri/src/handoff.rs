//! Starting a workstream from a goal, a brief, or a whole conversation
//! (ADR 063). The dialog, the one box and `ws.branch_off` all come through
//! here, in three steps, because a worktree or a large copy takes seconds and
//! must not hold the app-wide database lock:
//!
//! 1. [`plan`] reads what is needed (locked),
//! 2. [`make`] creates the folder, worktree and copy (unlocked),
//! 3. [`record`] saves the workstream (locked); [`undo`] takes back step 2.

use crate::agent_registry::Provisioner;
use crate::{session_fork, topics};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// How much of a topic's log a new workstream is given.
const LOG_WORDS: usize = 2000;
/// How many older entries it gets as one line each.
const HEADLINES: usize = 20;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StartOptions {
    pub goal: String,
    /// Taken from the goal when empty.
    pub name: Option<String>,
    /// `brief` (default) or `fork`: the parent's whole conversation.
    pub mode: Option<String>,
    pub brief: Option<String>,
    pub parent_workstream_id: Option<String>,
    pub parent_tile_id: Option<String>,
    /// An existing topic; otherwise `new_topic`; otherwise the parent's.
    pub topic_id: Option<String>,
    pub new_topic: Option<String>,
    pub project_id: Option<String>,
    /// `worktree`, `existing`, `repo` or `folder`, when chosen by hand.
    pub place: Option<String>,
    /// With `place = existing`: one of the repository's worktrees.
    pub worktree_path: Option<String>,
    /// `conversation` (default), `pairing` or `pipeline` (ADR 064).
    pub work_mode: Option<String>,
    /// What a Pipeline workstream runs, and when.
    pub pipeline: Option<PipelineStart>,
    /// Pairing on a PR's review (ADR 069).
    pub review: Option<crate::pr_review::ReviewStart>,
    /// The tile's `pair.review`, once the PR was fetched.
    #[serde(skip)]
    pub review_config: Option<Value>,
    /// The request this answers; it goes when the workstream is saved.
    #[serde(skip)]
    pub ask: Option<String>,
}

impl StartOptions {
    pub fn is_fork(&self) -> bool {
        self.mode.as_deref() == Some("fork")
    }

    pub fn work_mode(&self) -> &str {
        self.work_mode.as_deref().unwrap_or("conversation")
    }
}

/// A pipeline chosen when a workstream starts (B2): its template, the inputs
/// it declares (the main one defaults to the goal and brief), where to start,
/// and `now`, `manual`, `schedule` or `event`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PipelineStart {
    pub template_id: String,
    pub inputs: std::collections::BTreeMap<String, String>,
    pub start_at: Option<String>,
    pub when: String,
    pub frequency: Option<serde_json::Value>,
    /// With `event`, for a template without a trigger: the event, and what to watch.
    pub trigger: Option<crate::pipeline_templates::EventTrigger>,
}

impl PipelineStart {
    pub fn starts_now(&self) -> bool {
        self.when.is_empty() || self.when == "now"
    }
}

/// The pipeline a start chose, its main input filled from the goal and brief.
pub fn pipeline_config(
    options: &StartOptions,
) -> Result<Option<crate::pipeline_templates::Config>, String> {
    if options.work_mode() != "pipeline" {
        return Ok(None);
    }
    let chosen = options.pipeline.clone().unwrap_or_default();
    let id = if chosen.template_id.trim().is_empty() {
        "one-task"
    } else {
        chosen.template_id.trim()
    };
    let template =
        crate::pipeline_templates::find(crate::pipeline_templates::templates_dir().as_deref(), id)?;
    let mut inputs = chosen.inputs.clone();
    if let Some(main) = template.main_input() {
        let given = inputs
            .get(&main.id)
            .map(|t| t.trim().to_string())
            .unwrap_or_default();
        if given.is_empty() {
            let goal = options.goal.trim();
            let text = match options
                .brief
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
            {
                Some(brief) => format!("{goal}\n\n{brief}"),
                None => goal.to_string(),
            };
            inputs.insert(main.id.clone(), text);
        }
    }
    // Only "On an event" subscribes the thread.
    let config = crate::pipeline_templates::Config::new(template, inputs)
        .on_event(chosen.when == "event", chosen.trigger.clone())?;
    let problems = crate::pipeline_templates::validate_config(&config);
    if !problems.is_empty() {
        return Err(problems.join(" "));
    }
    if let Some(step) = chosen.start_at.as_deref().filter(|s| !s.is_empty()) {
        if config.step(step).is_none() {
            return Err(format!("The template has no step “{step}”."));
        }
        if !matches!(chosen.when.as_str(), "" | "now") {
            return Err(crate::pipelines::START_AT_NEEDS_NOW.into());
        }
    }
    match chosen.when.as_str() {
        "" | "now" | "manual" | "event" => {}
        "schedule" => crate::pipeline_schedule::validate_frequency(
            chosen
                .frequency
                .as_ref()
                .ok_or("Choose how often it runs.")?,
        )?,
        other => {
            return Err(format!(
                "Unknown time to run: {other}. Use now, manual, schedule or event."
            ))
        }
    }
    Ok(Some(config))
}

#[derive(Debug, Clone, PartialEq)]
struct Parent {
    id: String,
    name: String,
    directory: Option<String>,
    project_id: Option<String>,
    topic_id: String,
    session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct Repo {
    id: String,
    name: String,
    directory: String,
}

#[derive(Debug, Clone, PartialEq)]
enum Destination {
    Topic(String),
    New(String),
    /// A pipeline template's topic (monitors): an active one with that name, else a new one.
    Named(String),
    /// Its own topic, named after it.
    Own,
}

#[derive(Debug, Clone)]
pub struct Plan {
    options: StartOptions,
    name: String,
    parent: Option<Parent>,
    destination: Destination,
    repo: Option<Repo>,
    /// `worktree`, `existing`, `repo` or `folder`.
    place: &'static str,
    folder_root: String,
}

/// One of a repository's worktrees other than its main folder.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExistingWorktree {
    pub path: String,
    /// None when its HEAD is detached.
    pub branch: Option<String>,
}

/// Reads `git worktree list --porcelain`: every worktree but the first (the
/// repository's own folder), a bare one, or one whose folder is gone.
pub fn parse_worktrees(porcelain: &str) -> Vec<ExistingWorktree> {
    porcelain
        .split("\n\n")
        .skip(1)
        .filter_map(|entry| {
            let lines: Vec<&str> = entry.lines().map(str::trim).collect();
            let path = lines.iter().find_map(|l| l.strip_prefix("worktree "))?;
            if lines
                .iter()
                .any(|l| *l == "bare" || l.starts_with("prunable"))
            {
                return None;
            }
            let branch = lines
                .iter()
                .find_map(|l| l.strip_prefix("branch "))
                .map(|b| b.trim_start_matches("refs/heads/").to_string());
            Some(ExistingWorktree {
                path: path.to_string(),
                branch,
            })
        })
        .collect()
}

/// A repository's existing worktrees, for the Start dialog.
pub fn repo_worktrees(
    db: &Connection,
    provisioner: &dyn Provisioner,
    project_id: &str,
) -> Result<Vec<ExistingWorktree>, String> {
    let repo =
        find_repo(db, project_id)?.ok_or_else(|| format!("No repository matches {project_id}"))?;
    Ok(provisioner.list_worktrees(&repo.directory))
}

/// What step 2 made, and so what [`undo`] removes.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Made {
    directory: String,
    branch: Option<String>,
    base_commit: Option<String>,
    repo_directory: Option<String>,
    own_folder: bool,
    /// A worktree that was already there: never removed.
    existing: bool,
    /// The copied conversation, and the size it had.
    session_id: Option<String>,
    copied_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    pub workstream_id: String,
    pub tile_id: String,
    pub topic_id: String,
    pub name: String,
    pub topic: String,
    pub directory: String,
    pub branch: Option<String>,
}

/// What the dialog shows before starting.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub place: &'static str,
    pub project_id: Option<String>,
    pub topic_id: Option<String>,
    /// Files with changes in the parent that the new workstream won't have.
    pub left_behind: usize,
}

fn err(error: impl std::fmt::Display) -> String {
    format!("DB error: {error}")
}

/// A short name from what was typed: its first words.
pub fn auto_name(goal: &str) -> String {
    let line = goal.trim().lines().next().unwrap_or_default();
    let mut name = String::new();
    for word in line.split_whitespace() {
        let longer = name.chars().count() + word.chars().count() + 1 > 48;
        if !name.is_empty() && longer {
            break;
        }
        if !name.is_empty() {
            name.push(' ');
        }
        name.extend(word.chars().take(48));
    }
    let name = name.trim_end_matches(|c: char| ".,;:!?".contains(c)).trim();
    let mut letters = name.chars();
    match letters.next() {
        Some(first) => first.to_uppercase().chain(letters).collect(),
        None => "New workstream".into(),
    }
}

/// ASCII, lowercase, dashes; safe as a folder and a branch name.
fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.to_lowercase().chars() {
        let c = match c {
            'á' | 'à' | 'ä' | 'â' | 'ã' | 'å' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' | 'õ' | 'ø' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            c => c,
        };
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 50 {
            break;
        }
    }
    match out.trim_end_matches('-') {
        "" => "workstream".into(),
        slug => slug.into(),
    }
}

fn find_repo(db: &Connection, wanted: &str) -> Result<Option<Repo>, String> {
    db.query_row(
        "SELECT id, name, directory FROM projects WHERE id = ?1 OR lower(name) = lower(?1)
         ORDER BY id = ?1 DESC, archived LIMIT 1",
        [wanted.trim()],
        |r| {
            Ok(Repo {
                id: r.get(0)?,
                name: r.get(1)?,
                directory: r.get(2)?,
            })
        },
    )
    .optional()
    .map_err(err)
}

/// The Copilot session a tile holds, from its config, in whatever mode it is.
fn tile_session(
    db: &Connection,
    workstream_id: &str,
    tile_id: Option<&str>,
) -> Result<Option<String>, String> {
    db.query_row(
        "SELECT COALESCE(json_extract(config_json, '$.copilot_session_id'), json_extract(config_json, '$.resume_by_id'), json_extract(config_json, '$.pair.sessionId')) AS session
         FROM tiles WHERE workstream_id = ?1 AND tile_type IN ('copilot_session', 'pair_pilot', 'pipeline') AND (?2 IS NULL OR id = ?2)
         ORDER BY session IS NULL, tile_type = 'pipeline' DESC, created_at LIMIT 1",
        params![workstream_id, tile_id],
        |r| r.get(0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(err)
}

fn is_tile(db: &Connection, id: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM tiles WHERE id = ?1)",
        [id],
        |r| r.get(0),
    )
    .map_err(err)
}

fn load_parent(db: &Connection, options: &StartOptions) -> Result<Option<Parent>, String> {
    let Some(id) = options.parent_workstream_id.as_deref() else {
        return Ok(None);
    };
    // A pipeline's step, or a turn the app asked for, runs without a tile of
    // its own: it is the workstream's agent.
    let tile_id = match options.parent_tile_id.as_deref() {
        Some(tile) if is_tile(db, tile)? => Some(tile),
        _ => None,
    };
    let session_id = tile_session(db, id, tile_id)?;
    db.query_row(
        "SELECT id, name, directory, project_id, topic_id FROM workstreams WHERE id = ?1",
        [id],
        |r| {
            Ok(Parent {
                id: r.get(0)?,
                name: r.get(1)?,
                directory: r.get(2)?,
                project_id: r.get(3)?,
                topic_id: r.get(4)?,
                session_id: session_id.clone(),
            })
        },
    )
    .optional()
    .map_err(err)?
    .map(Some)
    .ok_or_else(|| format!("No workstream with id {id}"))
}

/// Decides the topic and the folder (R1 C6, R2 C2): the parent's topic unless
/// another is named; a new worktree for the parent's repo; another repo as it
/// is; its own folder without one. What was chosen by hand wins.
pub fn plan(db: &Connection, options: &StartOptions) -> Result<Plan, String> {
    if options.goal.trim().is_empty() {
        return Err("Say what the new workstream is for.".into());
    }
    if !crate::pipelines::MODES.contains(&options.work_mode()) {
        return Err(format!(
            "Unknown mode “{}”: conversation, pairing or pipeline.",
            options.work_mode()
        ));
    }
    let pipeline = pipeline_config(options)?;
    let parent = load_parent(db, options)?;
    if options.is_fork()
        && parent
            .as_ref()
            .and_then(|p| p.session_id.as_ref())
            .is_none()
    {
        return Err("This workstream has no saved Copilot conversation to copy.".into());
    }
    let named = |s: &Option<String>| {
        s.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    // A monitor template's thread goes to its topic, whatever else was chosen.
    let template_topic = pipeline
        .as_ref()
        .and_then(|c| c.template.topic.clone())
        .filter(|t| !t.trim().is_empty());
    let destination = match (named(&options.topic_id), named(&options.new_topic), &parent) {
        _ if template_topic.is_some() => Destination::Named(template_topic.clone().unwrap()),
        (Some(id), _, _) => Destination::Topic(topics::get_topic(db, &id)?.id),
        (None, Some(name), _) => Destination::New(name),
        (None, None, Some(parent)) => Destination::Topic(parent.topic_id.clone()),
        (None, None, None) => Destination::Own,
    };
    let parents_repo = match parent.as_ref().and_then(|p| p.project_id.as_deref()) {
        Some(id) => find_repo(db, id)?,
        None => None,
    };
    let repo = match (named(&options.project_id), &destination) {
        (Some(id), _) => {
            Some(find_repo(db, &id)?.ok_or_else(|| format!("No repository matches {id}"))?)
        }
        _ if options.place.as_deref() == Some("folder") => None,
        // A topic of its own kind works where it usually does.
        (None, Destination::Topic(id))
            if parent.as_ref().is_some_and(|p| p.topic_id != *id) || parent.is_none() =>
        {
            match topics::get_topic(db, id)?.default_project_id {
                Some(project) => find_repo(db, &project)?,
                None => None,
            }
        }
        // "A Kaksin workstream" means the Kaksin repo when there is one.
        (None, Destination::New(name)) => find_repo(db, name)?.or(parents_repo.clone()),
        _ => parents_repo.clone(),
    };
    let same_repo = repo.is_some() && repo == parents_repo;
    let place = match (options.place.as_deref(), &repo) {
        (Some("folder"), _) | (None, None) => "folder",
        (Some("worktree"), Some(_)) => "worktree",
        (Some("existing"), Some(_)) => {
            if named(&options.worktree_path).is_none() {
                return Err("Choose one of the repository's worktrees.".into());
            }
            "existing"
        }
        (Some("repo"), Some(_)) => "repo",
        (None, Some(_)) if same_repo => "worktree",
        (None, Some(_)) => "repo",
        (Some(_), None) => return Err("Choose a repository for the new workstream.".into()),
        (Some(other), _) => return Err(format!("Unknown place: {other}")),
    };
    let folder_root: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key = 'companion.folder_root'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(err)?;
    Ok(Plan {
        name: named(&options.name).unwrap_or_else(|| auto_name(&options.goal)),
        options: options.clone(),
        parent,
        destination,
        repo: if place == "folder" { None } else { repo },
        place,
        folder_root: folder_root
            .filter(|r| !r.trim().is_empty())
            .unwrap_or_else(|| "~/Workstreams".into()),
    })
}

impl Plan {
    fn works_in_parents_folder(&self) -> bool {
        let parent = self.parent.as_ref().and_then(|p| p.directory.as_deref());
        self.place == "repo" && self.repo.as_ref().map(|r| r.directory.as_str()) == parent
    }

    pub fn preview(&self, provisioner: &dyn Provisioner) -> Preview {
        let parent = self.parent.as_ref().and_then(|p| p.directory.as_deref());
        Preview {
            place: self.place,
            project_id: self.repo.as_ref().map(|r| r.id.clone()),
            topic_id: match &self.destination {
                Destination::Topic(id) => Some(id.clone()),
                _ => None,
            },
            left_behind: match parent {
                Some(dir) if !self.works_in_parents_folder() => provisioner.uncommitted_files(dir),
                _ => 0,
            },
        }
    }
}

fn expand_home(root: &str, home: &Path) -> PathBuf {
    match root.trim() {
        "~" => home.to_path_buf(),
        root => match root.strip_prefix("~/") {
            Some(rest) => home.join(rest),
            None => PathBuf::from(root),
        },
    }
}

/// Never reuses a folder: an agent must start in an empty one.
fn create_own_folder(root: &Path, name: &str) -> Result<String, String> {
    std::fs::create_dir_all(root)
        .map_err(|e| format!("Couldn't create {}: {e}", root.display()))?;
    let slug = slug(name);
    for attempt in 1..=100 {
        let path = root.join(if attempt == 1 {
            slug.clone()
        } else {
            format!("{slug}-{attempt}")
        });
        match std::fs::create_dir(&path) {
            Ok(()) => return Ok(path.to_string_lossy().into_owned()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("Couldn't create {}: {e}", path.display())),
        }
    }
    Err(format!("Couldn't find a free folder name for {slug}"))
}

fn create_worktree(
    plan: &Plan,
    repo: &Repo,
    provisioner: &dyn Provisioner,
) -> Result<Made, String> {
    // From where the parent is, so its committed work comes along.
    let from = plan
        .parent
        .as_ref()
        .filter(|p| p.project_id.as_deref() == Some(repo.id.as_str()))
        .and_then(|p| p.directory.clone())
        .unwrap_or_else(|| repo.directory.clone());
    let commit = provisioner.resolve_commit(&from, "HEAD").ok_or_else(|| {
        format!(
            "{} has no commit to start a worktree from. Choose another place to work in.",
            repo.name
        )
    })?;
    let slug = slug(&plan.name);
    for attempt in 1..=50 {
        let branch = if attempt == 1 {
            format!("alejandroe/{slug}")
        } else {
            format!("alejandroe/{slug}-{attempt}")
        };
        if provisioner.branch_exists(&repo.directory, &branch)
            || provisioner
                .derive_worktree_path(&repo.directory, &branch)?
                .exists
        {
            continue;
        }
        let directory = provisioner.create_fresh_worktree(&repo.directory, &branch, &commit)?;
        return Ok(Made {
            directory,
            branch: Some(branch),
            base_commit: Some(commit),
            repo_directory: Some(repo.directory.clone()),
            ..Made::default()
        });
    }
    Err(format!("Couldn't find a free branch name for {slug}"))
}

/// Creates the folder or worktree, and the copy for a full fork. Slow, so it
/// takes no database. A failure leaves nothing behind.
pub fn make(
    plan: &Plan,
    provisioner: &dyn Provisioner,
    home: &Path,
    sessions_root: &Path,
) -> Result<Made, String> {
    let mut made = match (&plan.repo, plan.place) {
        (Some(repo), "worktree") => create_worktree(plan, repo, provisioner)?,
        (Some(repo), "existing") => {
            let wanted = plan
                .options
                .worktree_path
                .as_deref()
                .unwrap_or_default()
                .trim();
            let found = provisioner
                .list_worktrees(&repo.directory)
                .into_iter()
                .find(|w| w.path == wanted)
                .ok_or_else(|| format!("{wanted} isn't one of {}'s worktrees.", repo.name))?;
            Made {
                directory: found.path,
                branch: found.branch,
                existing: true,
                ..Made::default()
            }
        }
        (Some(repo), _) => Made {
            directory: repo.directory.clone(),
            ..Made::default()
        },
        (None, _) => Made {
            directory: create_own_folder(&expand_home(&plan.folder_root, home), &plan.name)?,
            own_folder: true,
            ..Made::default()
        },
    };
    if plan.options.is_fork() {
        let source = plan
            .parent
            .as_ref()
            .and_then(|p| p.session_id.as_deref())
            .unwrap_or_default();
        match session_fork::fork(
            &sessions_root.join(source),
            sessions_root,
            &made.directory,
            &plan.name,
        ) {
            Ok((id, bytes)) => {
                made.session_id = Some(id);
                made.copied_bytes = bytes;
            }
            Err(error) => {
                undo(&made, provisioner, sessions_root);
                return Err(error);
            }
        }
    }
    Ok(made)
}

/// Starts a workstream that works in its own new folder under the folder root
/// (the Start dialog's "Its own folder"), with no repository and no parent:
/// what a migration makes a monitor thread with. Nothing stays on failure.
pub fn start_in_own_folder(
    db: &Connection,
    options: &StartOptions,
    home: &Path,
) -> Result<Started, String> {
    let mut options = options.clone();
    options.place = Some("folder".into());
    options.project_id = None;
    options.parent_workstream_id = None;
    let plan = plan(db, &options)?;
    let made = Made {
        directory: create_own_folder(&expand_home(&plan.folder_root, home), &plan.name)?,
        own_folder: true,
        ..Made::default()
    };
    record(db, &plan, &made, None).inspect_err(|_| {
        let _ = std::fs::remove_dir(&made.directory);
    })
}

/// Starts a workstream that works in a repository's own folder (the Start
/// dialog's "The repository itself"), with no parent: what a migration makes
/// a PR reviews thread with. Nothing is made on disk.
pub fn start_in_repository(
    db: &Connection,
    options: &StartOptions,
    project_id: &str,
) -> Result<Started, String> {
    let mut options = options.clone();
    options.place = Some("repo".into());
    options.project_id = Some(project_id.to_string());
    options.parent_workstream_id = None;
    let plan = plan(db, &options)?;
    let made = Made {
        directory: plan
            .repo
            .as_ref()
            .map(|r| r.directory.clone())
            .ok_or("No repository to work in.")?,
        ..Made::default()
    };
    record(db, &plan, &made, None)
}

/// Starts the review of a PR (ADR 069) in the worktree already made for it.
pub fn start_review(
    db: &Connection,
    options: &StartOptions,
    prepared: &crate::pr_review::Prepared,
) -> Result<Started, String> {
    let options = StartOptions {
        goal: prepared.goal.clone(),
        name: Some(prepared.name.clone()),
        parent_workstream_id: options.parent_workstream_id.clone(),
        parent_tile_id: options.parent_tile_id.clone(),
        topic_id: options.topic_id.clone(),
        new_topic: options.new_topic.clone(),
        project_id: Some(prepared.project_id.clone()),
        place: Some("worktree".into()),
        work_mode: Some("pairing".into()),
        review_config: Some(prepared.config.clone()),
        ..StartOptions::default()
    };
    let plan = plan(db, &options)?;
    let made = Made {
        directory: prepared.directory.clone(),
        ..Made::default()
    };
    record(db, &plan, &made, None)
}

/// Takes back what [`make`] made, except a worktree something was changed in
/// meanwhile: its folder is returned, and it keeps its branch.
pub fn undo(made: &Made, provisioner: &dyn Provisioner, sessions_root: &Path) -> Option<String> {
    if let Some(session) = &made.session_id {
        session_fork::remove(sessions_root, session);
    }
    if let (Some(repo), Some(branch), false) = (&made.repo_directory, &made.branch, made.existing) {
        if provisioner
            .remove_unchanged_worktree(
                repo,
                &made.directory,
                branch,
                made.base_commit.as_deref().unwrap_or_default(),
            )
            .is_err()
        {
            return Some(made.directory.clone());
        }
        if let Some(commit) = &made.base_commit {
            provisioner.delete_branch_at(repo, branch, commit);
        }
    }
    // Only when empty: nothing an agent wrote is ever deleted.
    if made.own_folder && std::fs::remove_dir(&made.directory).is_err() {
        return Some(made.directory.clone());
    }
    None
}

fn words(text: &str) -> usize {
    text.split_whitespace().count()
}

fn day(created_at: &str) -> String {
    created_at
        .parse::<i64>()
        .ok()
        .and_then(|s| chrono::DateTime::from_timestamp(s, 0))
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

/// An entry's first line, short: a finished workstream's says what it achieved.
fn headline(text: &str) -> String {
    let line = text.trim().lines().next().unwrap_or_default().trim();
    match line.char_indices().nth(140) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line.to_string(),
    }
}

/// A topic's current entries, newest first: whole within the word limit, then
/// one line each, so what an agent is given stays small however many
/// workstreams were finished. `None` when there is nothing to say.
pub fn log_section(db: &Connection, topic_id: &str) -> Result<Option<String>, String> {
    let topic = topics::get_topic(db, topic_id)?;
    let current: Vec<_> = topics::list_log(db, topic_id)?
        .into_iter()
        .filter(topics::LogEntry::is_current)
        .rev()
        .collect();
    if current.is_empty() {
        return Ok(None);
    }
    let mut lines = Vec::new();
    let mut used = 0;
    for entry in &current {
        let text = entry.text.as_deref().unwrap_or_default();
        let size = words(text) + 4;
        if used + size > LOG_WORDS {
            break;
        }
        used += size;
        let from = entry
            .author_name
            .as_deref()
            .map(|n| format!(", from \"{n}\""))
            .unwrap_or_default();
        lines.push(format!(
            "- #{} ({}{from}): {text}",
            entry.number,
            day(&entry.created_at)
        ));
    }
    let older = &current[lines.len()..];
    let mut more = String::new();
    if !older.is_empty() {
        more.push_str("\n\nOlder ones, in a line each. Read a whole one when you need it: `workstreams agent call topic.log before=<number + 1> limit=1`");
        for entry in older.iter().take(HEADLINES) {
            let text = entry.text.as_deref().unwrap_or_default();
            more.push_str(&format!("\n- #{}: {}", entry.number, headline(text)));
        }
        if older.len() > HEADLINES {
            more.push_str(&format!(
                "\n{} even older: `workstreams agent call topic.log before={}`",
                older.len() - HEADLINES,
                older[HEADLINES - 1].number
            ));
        }
    }
    Ok(Some(format!(
        "## What we know about the topic \"{}\" (newest first; a newer entry wins over an older one)\n{}{more}",
        topic.name,
        lines.join("\n")
    )))
}

/// Stands for the topic's log in a kept first message. The log is filled in
/// when the message is handed over, so an entry erased meanwhile isn't in it.
/// A private-use character, which nobody types.
const TOPIC_LOG: &str = "\u{e000}topic-log\u{e000}";

/// The first message of the new workstream's agent.
fn first_prompt(
    db: &Connection,
    plan: &Plan,
    topic_id: &str,
    made: &Made,
) -> Result<String, String> {
    let goal = plan.options.goal.trim();
    let parent = plan.parent.as_ref();
    if plan.options.is_fork() {
        let files = made.session_id.as_deref().unwrap_or_default();
        return Ok(format!(
            "This is a full copy of the conversation in the workstream \"{}\", now continuing in its own workstream. \
             The original keeps going separately.\n\n\
             Your working folder is now {}. Work only there: every path above that points into {} belongs to the original, \
             so use the same file under your own folder instead. Your copy of this session's files is in \
             ~/.copilot/session-state/{files}/. Schedules, goals and running commands stayed with the original.\n\n\
             ## Goal\n{goal}",
            parent.map(|p| p.name.as_str()).unwrap_or_default(),
            made.directory,
            parent.and_then(|p| p.directory.as_deref()).unwrap_or("the original's folder"),
        ));
    }
    let mut parts = Vec::new();
    let log = log_section(db, topic_id)?.map(|_| TOPIC_LOG.to_string());
    if parent.is_none() && log.is_none() {
        return Ok(goal.to_string());
    }
    parts.push(format!("## Goal\n{goal}"));
    if let Some(brief) = plan
        .options
        .brief
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
    {
        parts.push(format!(
            "## Brief from the workstream you were started from\n{brief}"
        ));
    }
    parts.extend(log);
    if let Some(parent) = parent.filter(|p| p.session_id.is_some()) {
        parts.push(format!(
            "## If something is missing\nYou were started from the workstream \"{}\", where all of this was discussed. When you or the user need \
             something from before that isn't above, search that conversation before saying you don't know it: \
             `workstreams agent call ws.parent query=\"one or two words\"`. It is read-only and doesn't disturb it. Don't search for what is already above.",
            parent.name
        ));
    }
    Ok(parts.join("\n\n"))
}

/// The active topic named `name`, made when there is none (a monitor's topic).
pub fn active_topic(db: &Connection, name: &str, project: Option<&str>) -> Result<String, String> {
    let active = topics::find_topics(db, name)?
        .into_iter()
        .find(|t| t.status == "active" && t.name.trim().eq_ignore_ascii_case(name.trim()));
    match active {
        Some(topic) => Ok(topic.id),
        None => Ok(topics::create_topic(db, name, project)?.id),
    }
}

/// Saves the workstream, its session tile and its first message, together
/// (with whatever else the caller's transaction does, when it has one).
pub fn record(
    db: &Connection,
    plan: &Plan,
    made: &Made,
    created_by: Option<&str>,
) -> Result<Started, String> {
    crate::db::atomic(db, || record_in(db, plan, made, created_by))
}

fn record_in(
    tx: &Connection,
    plan: &Plan,
    made: &Made,
    created_by: Option<&str>,
) -> Result<Started, String> {
    let project = plan.repo.as_ref().map(|r| r.id.clone());
    let topic_id = match &plan.destination {
        Destination::Topic(id) => Some(id.clone()),
        // Two agents may ask for the same new topic while a worktree is made.
        Destination::New(name) => Some(match topics::find_topics(tx, name)?.first() {
            Some(topic) => topic.id.clone(),
            None => topics::create_topic(tx, name, project.as_deref())?.id,
        }),
        Destination::Named(name) => Some(active_topic(tx, name, project.as_deref())?),
        Destination::Own => None,
    };
    let workstream = crate::insert_workstream(
        tx,
        crate::NewWorkstream {
            name: plan.name.clone(),
            directory: Some(made.directory.clone()),
            description: None,
            project_id: project,
            workstream_type: Some(match plan.place {
                "worktree" => "worktree".into(),
                "existing" => "import_worktree".into(),
                "repo" => "base_repo".into(),
                _ => "standalone".into(),
            }),
            worktree_branch: made.branch.clone(),
            created_by_session: created_by.map(str::to_string),
            topic_id,
            parent_id: plan.parent.as_ref().map(|p| p.id.clone()),
        },
    )?;
    tx.execute(
        "UPDATE workstreams SET parent_session_id = ?2 WHERE id = ?1",
        params![
            workstream.id,
            plan.parent.as_ref().and_then(|p| p.session_id.clone())
        ],
    )
    .map_err(err)?;
    let mut config = json!({
        "session_name": plan.name,
        "cwd": made.directory,
        "is_resumed": made.session_id.is_some(),
        "pinned": true,
        "created_at": crate::now(),
    });
    if let Some(session) = &made.session_id {
        config["copilot_session_id"] = json!(session);
        config["resume_by_id"] = json!(session);
    }
    // The main tile of the mode it starts in (ADR 064), on the one session.
    let mode = plan.options.work_mode();
    let pipeline = pipeline_config(&plan.options)?;
    let (tile_type, tile_config) = match mode {
        "pairing" => {
            let mut pair = json!({ "task": first_prompt(tx, plan, &workstream.topic_id, made)? });
            if let Some(session) = &made.session_id {
                pair["sessionId"] = json!(session);
            }
            if let Some(review) = &plan.options.review_config {
                pair["review"] = review.clone();
            }
            ("pair_pilot", json!({ "pair": pair }))
        }
        "pipeline" => ("pipeline", config),
        _ => ("copilot_session", config),
    };
    let tile = crate::insert_tile(
        tx,
        &workstream.id,
        tile_type,
        Some(plan.name.clone()),
        Some(tile_config.to_string()),
    )?;
    tx.execute(
        "UPDATE workstreams SET mode = ?2 WHERE id = ?1",
        params![workstream.id, mode],
    )
    .map_err(err)?;
    if mode == "conversation" {
        let prompt = first_prompt(tx, plan, &workstream.topic_id, made)?;
        set_start_prompt(tx, &tile.id, &prompt)?;
    }
    if let Some(config) = &pipeline {
        crate::pipelines::set_config(tx, &workstream.id, config)?;
        let chosen = plan.options.pipeline.clone().unwrap_or_default();
        if chosen.when == "schedule" {
            crate::pipeline_schedule::set_schedule(
                tx,
                &workstream.id,
                chosen.frequency.as_ref(),
                crate::pipelines::now_ms(),
            )?;
        }
    }
    let started = Started {
        topic: topics::get_topic(tx, &workstream.topic_id)?.name,
        topic_id: workstream.topic_id,
        workstream_id: workstream.id,
        tile_id: tile.id,
        name: workstream.name,
        directory: made.directory.clone(),
        branch: made.branch.clone(),
    };
    if plan.options.is_fork() && mode == "conversation" {
        add_ask(
            tx,
            "fork",
            &plan
                .parent
                .as_ref()
                .map(|p| p.id.clone())
                .unwrap_or_default(),
            Some(&started.tile_id),
            "opening",
            &json!({ "options": plan.options, "made": made, "workstreamId": started.workstream_id }),
        )?;
    }
    if let Some(ask) = &plan.options.ask {
        remove_ask(tx, ask)?;
    }
    Ok(started)
}

// ── First messages ─────────────────────────────────────────────────────

pub fn set_start_prompt(db: &Connection, tile_id: &str, prompt: &str) -> Result<(), String> {
    db.execute(
        "INSERT OR REPLACE INTO start_prompts (tile_id, prompt, created_at) VALUES (?1, ?2, ?3)",
        params![tile_id, prompt, crate::now()],
    )
    .map_err(err)?;
    Ok(())
}

/// A first message on its way to a session: one attempt to deliver it.
#[derive(Debug, Clone, PartialEq)]
pub struct Delivery {
    pub prompt: String,
    pub claim: i64,
}

/// Hands over a tile's first message, once: again only when the process it was
/// given to has ended. It goes to `session_id`, which has `history` bytes so
/// far, and is kept until [`start_prompt_read`].
pub fn take_start_prompt(
    db: &Connection,
    tile_id: &str,
    session_id: &str,
    history: u64,
) -> Result<Option<Delivery>, String> {
    type Row = (String, Option<i64>, Option<u32>, String);
    let row: Option<Row> = db
        .query_row(
            "SELECT p.prompt, p.claim, p.pid, t.workstream_id FROM start_prompts p JOIN tiles t ON t.id = p.tile_id
             WHERE p.tile_id = ?1",
            [tile_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(err)?;
    let Some((prompt, claim, pid, workstream)) = row else {
        return Ok(None);
    };
    // The request it carries was cancelled or answered since.
    let dropped = db
        .execute(
            "DELETE FROM start_prompts WHERE tile_id = ?1 AND ask_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM agent_asks a WHERE a.id = ask_id AND a.status = 'asked')",
            [tile_id],
        )
        .map_err(err)?;
    if dropped > 0 {
        return Ok(None);
    }
    let ended = pid.is_some_and(|pid| !crate::session_poller::is_pid_alive(pid));
    if claim.is_some() && !ended {
        return Ok(None);
    }
    let prompt = if prompt.contains(TOPIC_LOG) {
        match log_section(db, &topics::topic_of(db, &workstream)?)? {
            Some(log) => prompt.replace(TOPIC_LOG, &log),
            // Everything was erased: nothing to give, or a section less.
            None if prompt.starts_with(TOPIC_LOG) => {
                db.execute("DELETE FROM start_prompts WHERE tile_id = ?1", [tile_id])
                    .map_err(err)?;
                return Ok(None);
            }
            None => prompt.replace(&format!("\n\n{TOPIC_LOG}"), ""),
        }
    } else {
        prompt
    };
    let claim = db
        .query_row(
            "UPDATE start_prompts SET claim = random(), pid = NULL, session_id = ?2, history = ?3
             WHERE tile_id = ?1 RETURNING claim",
            params![tile_id, session_id, history as i64],
            |r| r.get(0),
        )
        .map_err(err)?;
    Ok(Some(Delivery { prompt, claim }))
}

/// Whether a tile has a first message that nothing has taken yet.
pub fn has_start_prompt(db: &Connection, tile_id: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM start_prompts WHERE tile_id = ?1)",
        [tile_id],
        |r| r.get(0),
    )
    .map_err(err)
}

/// The process given the first message.
pub fn start_prompt_given(db: &Connection, claim: i64, pid: Option<u32>) -> Result<(), String> {
    db.execute(
        "UPDATE start_prompts SET pid = ?2 WHERE claim = ?1",
        params![claim, pid],
    )
    .map_err(err)?;
    Ok(())
}

/// The process ended before reading it: whatever starts the session next gets it.
pub fn release_start_prompt(db: &Connection, claim: i64) -> Result<(), String> {
    db.execute(
        "UPDATE start_prompts SET claim = NULL, pid = NULL WHERE claim = ?1",
        [claim],
    )
    .map_err(err)?;
    Ok(())
}

pub fn start_prompt_read(db: &Connection, claim: i64) -> Result<(), String> {
    db.execute("DELETE FROM start_prompts WHERE claim = ?1", [claim])
        .map_err(err)?;
    Ok(())
}

/// Whether the session has got this delivery; `None` when it is settled, or
/// another attempt has replaced it.
pub fn start_prompt_arrived(
    db: &Connection,
    claim: i64,
    sessions_root: &Path,
) -> Result<Option<bool>, String> {
    db.query_row(
        "SELECT session_id, history FROM start_prompts WHERE claim = ?1",
        [claim],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
    )
    .optional()
    .map_err(err)
    .map(|row| {
        row.map(|(session, history)| {
            session_fork::has_message(&sessions_root.join(session), history as u64)
        })
    })
}

/// Settles what was under way when the app last stopped, so nothing waits for
/// something that no longer runs.
pub fn recover(db: &Connection, sessions_root: &Path) -> Result<(), String> {
    db.execute(
        "UPDATE agent_asks SET status = 'failed', error = 'Workstreams was closed while this was starting.' WHERE status = 'working'",
        [],
    )
    .map_err(err)?;
    // Not confirmed as typed, and what it was typed into is gone.
    db.execute(
        "UPDATE agent_asks SET status = 'waiting' WHERE status = 'sending'",
        [],
    )
    .map_err(err)?;
    // A Pipeline or Pairing agent was answering in a turn of the app's own,
    // which ended with it: it is asked again.
    db.execute(
        "UPDATE agent_asks SET status = 'waiting' WHERE status = 'asked'
           AND tile_id IN (SELECT id FROM tiles WHERE tile_type IN ('pipeline', 'pair_pilot'))",
        [],
    )
    .map_err(err)?;
    let mut statement = db
        .prepare("SELECT claim FROM start_prompts WHERE claim IS NOT NULL")
        .map_err(err)?;
    let claims: Vec<i64> = statement
        .query_map([], |r| r.get(0))
        .and_then(Iterator::collect)
        .map_err(err)?;
    for claim in claims {
        match start_prompt_arrived(db, claim, sessions_root)? {
            Some(true) => start_prompt_read(db, claim)?,
            _ => release_start_prompt(db, claim)?,
        }
    }
    for ask in list_asks(db)? {
        let made: Made = serde_json::from_value(ask.data["made"].clone()).unwrap_or_default();
        if let Some(session) = made.session_id.filter(|_| ask.status == "opening") {
            if session_fork::has_opened(&sessions_root.join(session), made.copied_bytes) {
                remove_ask(db, &ask.id)?;
            }
        }
    }
    Ok(())
}

/// Workstreams whose agent still has to be started.
pub fn waiting_to_start(db: &Connection) -> Result<Vec<String>, String> {
    let mut statement = db
        .prepare(
            "SELECT DISTINCT t.workstream_id FROM start_prompts p JOIN tiles t ON t.id = p.tile_id
             JOIN workstreams w ON w.id = t.workstream_id WHERE p.claim IS NULL AND w.status NOT IN ('archived', 'archiving')",
        )
        .map_err(err)?;
    let rows = statement.query_map([], |r| r.get(0)).map_err(err)?;
    rows.collect::<Result<_, _>>().map_err(err)
}

/// A workstream made with the ordinary form in a topic that knows something:
/// its agent gets the log, and waits.
pub fn give_topic_context(
    db: &Connection,
    workstream_id: &str,
    tile_id: &str,
) -> Result<(), String> {
    if log_section(db, &topics::topic_of(db, workstream_id)?)?.is_some() {
        set_start_prompt(
            db,
            tile_id,
            &format!("{TOPIC_LOG}\n\nThis is background for a new workstream. Don't start anything yet: reply with one short line and wait for my request."),
        )?;
    }
    Ok(())
}

// ── Asks ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub id: String,
    /// `brief`, `fork` or `finish`.
    pub kind: String,
    /// The workstream it is about: the parent, or the one being finished.
    pub workstream_id: String,
    pub tile_id: Option<String>,
    /// `waiting` for an idle agent, `sending`, `asked`, `working`, `opening`, `ready` or `failed`.
    pub status: String,
    pub data: Value,
    pub error: Option<String>,
}

fn add_ask(
    db: &Connection,
    kind: &str,
    workstream_id: &str,
    tile_id: Option<&str>,
    status: &str,
    data: &Value,
) -> Result<String, String> {
    let id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
    db.execute(
        "INSERT INTO agent_asks (id, kind, workstream_id, tile_id, status, data_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            id,
            kind,
            workstream_id,
            tile_id,
            status,
            data.to_string(),
            crate::now()
        ],
    )
    .map_err(err)?;
    Ok(id)
}

pub fn list_asks(db: &Connection) -> Result<Vec<Ask>, String> {
    let mut statement = db
        .prepare("SELECT id, kind, workstream_id, tile_id, status, data_json, error FROM agent_asks ORDER BY created_at, rowid")
        .map_err(err)?;
    let rows = statement
        .query_map([], |r| {
            Ok(Ask {
                id: r.get(0)?,
                kind: r.get(1)?,
                workstream_id: r.get(2)?,
                tile_id: r.get(3)?,
                status: r.get(4)?,
                data: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
                error: r.get(6)?,
            })
        })
        .map_err(err)?;
    rows.collect::<Result<_, _>>().map_err(err)
}

pub fn get_ask(db: &Connection, id: &str) -> Result<Ask, String> {
    list_asks(db)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "That request was already handled or cancelled.".into())
}

/// Moves an ask on only from one of `from`, so two callers can't both act on it.
fn advance(db: &Connection, id: &str, from: &[&str], to: &str) -> Result<(), String> {
    let changed = db
        .execute(
            "UPDATE agent_asks SET status = ?2, error = NULL WHERE id = ?1 AND instr(?3, ',' || status || ',') > 0",
            params![id, to, format!(",{},", from.join(","))],
        )
        .map_err(err)?;
    if changed == 0 {
        return Err("That request was already handled or cancelled.".into());
    }
    Ok(())
}

pub fn fail_ask(db: &Connection, id: &str, error: &str) -> Result<(), String> {
    db.execute(
        "UPDATE agent_asks SET status = 'failed', error = ?2 WHERE id = ?1",
        params![id, error],
    )
    .map_err(err)?;
    Ok(())
}

pub fn remove_ask(db: &Connection, id: &str) -> Result<(), String> {
    db.execute(
        "DELETE FROM start_prompts WHERE ask_id = ?1 AND claim IS NULL",
        [id],
    )
    .map_err(err)?;
    db.execute("DELETE FROM agent_asks WHERE id = ?1", [id])
        .map_err(err)?;
    Ok(())
}

/// The message asking an agent for a brief. One line: it is typed into its terminal.
fn brief_prompt(id: &str, goal: &str) -> String {
    let goal = goal.split_whitespace().collect::<Vec<_>>().join(" ");
    format!(
        "I want a new workstream that branches off from this one. Its goal: {goal} -- Please write a brief for the agent that will work there, then carry on here \
         as before. Address that agent, which knows nothing of this conversation: at most 400 words, only what it needs to start: relevant decisions, key files, \
         constraints and preferences that apply to the goal, and open questions. Leave out everything unrelated to the goal, and these instructions. Start it by \
         running: workstreams agent call ws.branch_off ask={id} brief=@- with the brief on standard input (use a quoted heredoc). That agent does the work: \
         you only write the brief, and change no files."
    )
}

fn finish_prompt(id: &str) -> String {
    format!(
        "I'm finishing this workstream. Please write the brief its topic keeps, for agents that later work on the same topic and know nothing of this conversation, then stop. \
         Run: workstreams agent call ws.finish_proposal ask={id} proposal=@- with JSON on standard input (use a quoted heredoc), shaped like \
         {{\"outcome\": \"one sentence on what was achieved\", \"brief\": \"at most 250 words\", \"links\": [{{\"title\": \"...\", \"url\": \"https://...\"}}]}}. \
         In the brief: decisions and why, where things are, what to watch out for, and what is untested or unfinished. Only what will still matter later, with no secrets, and without repeating the outcome. \
         Links: only the few worth opening again, such as the pull request. If nothing is worth remembering, leave everything empty. Don't change any files."
    )
}

fn with_prompt(db: &Connection, id: &str, data: &Value, prompt: String) -> Result<Ask, String> {
    let mut data = data.clone();
    data["prompt"] = json!(prompt);
    db.execute(
        "UPDATE agent_asks SET data_json = ?2 WHERE id = ?1",
        params![id, data.to_string()],
    )
    .map_err(err)?;
    get_ask(db, id)
}

/// Asks the parent's agent for a brief; it starts the workstream itself.
pub fn ask_for_brief(db: &Connection, options: &StartOptions) -> Result<Ask, String> {
    let plan = plan(db, options)?;
    let parent = plan
        .parent
        .as_ref()
        .ok_or("A brief needs a workstream to come from.")?;
    if parent.session_id.is_none() {
        return Err("This workstream has no Copilot conversation to write a brief from.".into());
    }
    let data = json!({ "options": options, "name": plan.name });
    let id = add_ask(
        db,
        "brief",
        &parent.id,
        options.parent_tile_id.as_deref(),
        "waiting",
        &data,
    )?;
    with_prompt(db, &id, &data, brief_prompt(&id, &options.goal))
}

pub fn ask_to_finish(db: &Connection, workstream_id: &str, tile_id: &str) -> Result<Ask, String> {
    if let Some(ask) = list_asks(db)?
        .into_iter()
        .find(|a| a.kind == "finish" && a.workstream_id == workstream_id)
    {
        if ask.status != "failed" {
            return Ok(ask);
        }
        remove_ask(db, &ask.id)?;
    }
    let data = json!({});
    let id = add_ask(db, "finish", workstream_id, Some(tile_id), "waiting", &data)?;
    with_prompt(db, &id, &data, finish_prompt(&id))
}

/// An ask's prompt is about to be typed into its session.
pub fn mark_sending(db: &Connection, id: &str) -> Result<(), String> {
    advance(db, id, &["waiting"], "sending")
}

/// The agent has been given an ask's prompt.
pub fn mark_asked(db: &Connection, id: &str) -> Result<(), String> {
    advance(db, id, &["sending"], "asked")
}

/// Makes an ask the first message of its stopped session. Refuses, leaving the
/// ask waiting, when the session still has one of its own to get.
pub fn queue_ask(db: &Connection, id: &str, tile_id: &str) -> Result<bool, String> {
    if has_start_prompt(db, tile_id)? {
        return Ok(false);
    }
    let ask = get_ask(db, id)?;
    let tx = db.unchecked_transaction().map_err(err)?;
    advance(&tx, id, &["waiting", "sending"], "asked")?;
    set_start_prompt(
        &tx,
        tile_id,
        ask.data["prompt"].as_str().unwrap_or_default(),
    )?;
    tx.execute(
        "UPDATE start_prompts SET ask_id = ?2 WHERE tile_id = ?1",
        params![tile_id, id],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(true)
}

/// Takes a brief request to start it, with or without a brief; only one caller can.
pub fn claim_brief(db: &Connection, id: &str) -> Result<StartOptions, String> {
    let ask = get_ask(db, id)?;
    if ask.kind != "brief" {
        return Err("That isn't a request for a brief.".into());
    }
    let options: StartOptions =
        serde_json::from_value(ask.data["options"].clone()).map_err(|e| e.to_string())?;
    advance(
        db,
        id,
        &["waiting", "sending", "asked", "failed"],
        "working",
    )?;
    Ok(StartOptions {
        ask: Some(id.into()),
        ..options
    })
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Link {
    pub title: String,
    pub url: String,
}

/// What a finished workstream leaves on its topic: one entry, or none.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Proposal {
    pub outcome: String,
    pub brief: String,
    pub links: Vec<Link>,
}

impl Proposal {
    /// Its entry in the topic's log; what was achieved is its first line.
    /// `None` when there is nothing to remember.
    fn entry(&self) -> Result<Option<String>, String> {
        let mut parts: Vec<String> = [&self.outcome, &self.brief]
            .into_iter()
            .map(|text| text.trim().to_string())
            .filter(|text| !text.is_empty())
            .collect();
        let mut links = Vec::new();
        for link in &self.links {
            let url = topics::web_address(&link.url)?;
            let title = link.title.trim();
            links.push(if title.is_empty() {
                format!("- {url}")
            } else {
                format!("- {title}: {url}")
            });
        }
        if !links.is_empty() {
            parts.push(format!("Links:\n{}", links.join("\n")));
        }
        Ok((!parts.is_empty()).then(|| parts.join("\n\n")))
    }
}

pub fn save_proposal(
    db: &Connection,
    id: &str,
    workstream_id: &str,
    proposal: &Proposal,
) -> Result<(), String> {
    let ask = get_ask(db, id)?;
    if ask.kind != "finish" || ask.workstream_id != workstream_id {
        return Err("That request isn't about this workstream.".into());
    }
    advance(db, id, &["waiting", "sending", "asked", "ready"], "ready")?;
    let mut data = ask.data;
    data["proposal"] = json!(proposal);
    db.execute(
        "UPDATE agent_asks SET data_json = ?2 WHERE id = ?1",
        params![id, data.to_string()],
    )
    .map_err(err)?;
    Ok(())
}

/// Saves what you kept and archives the workstream, together or not at all, so
/// trying again after a failure can't save an entry twice.
pub fn finish(db: &Connection, workstream_id: &str, kept: &Proposal) -> Result<(), String> {
    let topic = topics::topic_of(db, workstream_id)?;
    let status: String = db
        .query_row(
            "SELECT status FROM workstreams WHERE id = ?1",
            [workstream_id],
            |r| r.get(0),
        )
        .map_err(err)?;
    if status == "archived" || status == "archiving" {
        return Err("This workstream is already archived.".into());
    }
    db.execute_batch("SAVEPOINT finish").map_err(err)?;
    let saved = (|| {
        let outcome = Some(kept.outcome.trim()).filter(|o| !o.is_empty());
        if let Some(text) = kept.entry()? {
            topics::insert_log(db, &topic, &text, None, Some(workstream_id))?;
        }
        db.execute(
            "UPDATE workstreams SET outcome = ?2, status = 'archived', updated_at = ?3 WHERE id = ?1",
            params![workstream_id, outcome, crate::now()],
        )
        .map_err(err)?;
        crate::pipeline_schedule::pause_workstream(db, workstream_id)?;
        crate::pipeline_events::watching_changed(db, workstream_id, crate::pipelines::now_ms())?;
        db.execute(
            "DELETE FROM agent_asks WHERE workstream_id = ?1 AND kind = 'finish'",
            [workstream_id],
        )
        .map_err(err)?;
        Ok(())
    })();
    db.execute_batch(if saved.is_ok() {
        "RELEASE finish"
    } else {
        "ROLLBACK TO finish; RELEASE finish"
    })
    .map_err(err)?;
    if saved.is_ok() {
        // Outside the savepoint: stopping commits its own transaction.
        crate::pipelines::stop_for_workstream(db, workstream_id)?;
    }
    saved
}

/// The fork a tile's process is about to open, if it hasn't been checked yet.
pub fn opening_fork(db: &Connection, tile_id: &str) -> Result<Option<Ask>, String> {
    Ok(list_asks(db)?.into_iter().find(|a| {
        a.kind == "fork" && a.status == "opening" && a.tile_id.as_deref() == Some(tile_id)
    }))
}

/// Takes a copy that didn't open back out, and keeps the request as failed so
/// you can start with a brief instead. Returns what to clean up on disk.
pub fn withdraw_fork(db: &Connection, ask: &Ask, error: &str) -> Result<Made, String> {
    let tx = db.unchecked_transaction().map_err(err)?;
    let child = ask.data["workstreamId"].as_str().unwrap_or_default();
    tx.execute("DELETE FROM workstreams WHERE id = ?1", [child])
        .map_err(err)?;
    fail_ask(&tx, &ask.id, error)?;
    tx.commit().map_err(err)?;
    serde_json::from_value(ask.data["made"].clone()).map_err(|e| e.to_string())
}

/// Where a child's parent conversation is, and the parent's name.
pub fn parent_session(db: &Connection, workstream_id: &str) -> Result<(String, String), String> {
    let (parent, session): (Option<String>, Option<String>) = db
        .query_row(
            "SELECT (SELECT p.name FROM workstreams p WHERE p.id = w.parent_id), w.parent_session_id
             FROM workstreams w WHERE w.id = ?1",
            [workstream_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    let session = session.ok_or("This workstream wasn't started from another one.")?;
    Ok((
        parent.unwrap_or_else(|| "a deleted workstream".into()),
        session,
    ))
}

#[cfg(test)]
#[path = "handoff_tests.rs"]
mod tests;
