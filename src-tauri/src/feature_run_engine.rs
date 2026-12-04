//! The feature-run engine (ADR 049): pure rules over a run's state — which
//! Copilot turn comes next, what a turn's outcome does, and what each gate
//! action does. The same rules and prompt texts as
//! `src/domain/feature-run-engine.ts` (which the memory backend drives).
//!
//! A run is a queue of steps. `advance` applies the internal ones (entering a
//! stage, finishing it, finishing the run); `begin_step` hands out the next
//! Copilot turn (a stage's prompt or an event prompt); `complete_step`
//! applies its outcome. A gate keeps the rest of the queue as its
//! continuation, and only "report" event prompts (when waiting, when the run
//! fails) run while it is open.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Idea,
    Grill,
    Plan,
    Implement,
    Review,
    Validate,
    Ship,
}

impl Stage {
    pub const ALL: [Stage; 7] = [
        Stage::Idea,
        Stage::Grill,
        Stage::Plan,
        Stage::Implement,
        Stage::Review,
        Stage::Validate,
        Stage::Ship,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Stage::Idea => "Idea",
            Stage::Grill => "Grill",
            Stage::Plan => "Spec · Acceptance · Plan",
            Stage::Implement => "Implement",
            Stage::Review => "Review",
            Stage::Validate => "Validate",
            Stage::Ship => "Ship",
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Stage::Idea => "idea",
            Stage::Grill => "grill",
            Stage::Plan => "plan",
            Stage::Implement => "implement",
            Stage::Review => "review",
            Stage::Validate => "validate",
            Stage::Ship => "ship",
        }
    }

    pub fn next(self) -> Option<Stage> {
        let at = Stage::ALL.iter().position(|s| *s == self)?;
        Stage::ALL.get(at + 1).copied()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StageState {
    NotStarted,
    Running,
    Waiting,
    Done,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Gates {
    pub grill: bool,
    pub acceptance: bool,
    pub plan: bool,
    pub ship: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventPrompt {
    pub id: String,
    pub when: String,
    pub text: String,
}

/// A run's config, as the dialog sends it (`FeatureRunConfig` in TS).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub idea: String,
    pub name: String,
    /// None: the project's default (no `--model` is passed).
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub stage_models: BTreeMap<Stage, String>,
    /// new_worktree, folder or worktree.
    #[serde(rename = "where")]
    pub where_kind: String,
    pub gates: Gates,
    pub agent_may_ask: bool,
    /// none, finish or every.
    pub phone: String,
    #[serde(default)]
    pub skip: BTreeMap<Stage, bool>,
    #[serde(default)]
    pub events: Vec<EventPrompt>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            idea: String::new(),
            name: String::new(),
            model: None,
            stage_models: BTreeMap::new(),
            where_kind: "new_worktree".into(),
            gates: Gates {
                grill: true,
                acceptance: true,
                plan: false,
                ship: true,
            },
            agent_may_ask: true,
            phone: "every".into(),
            skip: BTreeMap::new(),
            events: vec![],
        }
    }
}

impl Config {
    pub fn skipped(&self, stage: Stage) -> bool {
        self.skip.get(&stage).copied().unwrap_or(false)
    }

    /// The stage's override, else the run's model; None for the project default.
    pub fn stage_model(&self, stage: Stage) -> Option<String> {
        self.stage_models
            .get(&stage)
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .or_else(|| self.run_model())
    }

    pub fn run_model(&self) -> Option<String> {
        self.model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_string)
    }

    fn gate(&self, kind: &str) -> bool {
        match kind {
            "grill" => self.gates.grill,
            "acceptance" => self.gates.acceptance,
            "plan" => self.gates.plan,
            "ship" => self.gates.ship,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Main,
    Rest,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Step {
    Turn {
        stage: Stage,
        phase: Phase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<u32>,
        /// Every gate as the running turn's prompt was built with them, so
        /// its outcome opens the gates it was asked with.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        gates: Option<Gates>,
        /// Whether the running turn's prompt let the agent ask.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ask: Option<bool>,
        /// A revision asked at this gate: it comes back to it, whatever the
        /// config says now.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reopen: Option<String>,
    },
    Event {
        id: String,
        /// The trigger it was queued for; edited since, it doesn't run here.
        when: String,
        root: String,
        stage: Stage,
        report: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ask: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        activation: Option<String>,
    },
    Enter {
        stage: Stage,
    },
    StageDone {
        stage: Stage,
    },
    /// Runs the event prompts on a trigger one at a time, each picked from
    /// the config of that moment (an edit to prompts not started yet
    /// applies). `activation` names the root trigger's activation: a prompt
    /// runs at most once in it, across its whole chain
    /// (`EngineState::activations`); `done` is the older per-fire record.
    Fire {
        when: String,
        root: String,
        stage: Stage,
        report: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        done: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        activation: Option<String>,
    },
    /// Before Plan is done: acceptance.md must still exist (the runner
    /// checks the file).
    AcceptanceCheck,
    Finish,
}

impl Step {
    pub fn stage(&self) -> Stage {
        match self {
            Step::Turn { stage, .. }
            | Step::Event { stage, .. }
            | Step::Enter { stage }
            | Step::StageDone { stage }
            | Step::Fire { stage, .. } => *stage,
            Step::AcceptanceCheck => Stage::Plan,
            Step::Finish => Stage::Ship,
        }
    }

    fn is_work(&self) -> bool {
        matches!(self, Step::Turn { .. } | Step::Event { .. })
    }

    fn attempt(&self) -> u32 {
        match self {
            Step::Turn { attempt, .. } | Step::Event { attempt, .. } => attempt.unwrap_or(0),
            _ => 0,
        }
    }

    fn snapshot_ask(&self) -> Option<bool> {
        match self {
            Step::Turn { ask, .. } | Step::Event { ask, .. } => *ask,
            _ => None,
        }
    }

    fn with_attempt(&self, value: Option<u32>) -> Step {
        let mut step = self.clone();
        if let Step::Turn { attempt, .. } | Step::Event { attempt, .. } = &mut step {
            *attempt = value;
        }
        step
    }

    /// Without the running turn's snapshot: a re-run is prompted afresh.
    fn stripped(&self) -> Step {
        let mut step = self.clone();
        match &mut step {
            Step::Turn { gates, ask, .. } => {
                *gates = None;
                *ask = None;
            }
            Step::Event { ask, .. } => *ask = None,
            _ => {}
        }
        step
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Gate {
    /// Unique per run (`g<n>`): a delayed reply or action for an earlier gate
    /// is refused.
    #[serde(default)]
    pub id: String,
    /// grill, acceptance, plan, ship, question or failure.
    pub kind: String,
    pub stage: Stage,
    pub phase: Phase,
    pub title: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    /// What Retry / Resume runs again (failure gates), or what an answer
    /// resumes (questions).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_step: Option<Step>,
    pub continuation: Vec<Step>,
    /// The gate the run waited at when this failure gate opened (a killed
    /// report prompt); restored after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<Box<Gate>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineState {
    /// running, waiting, failed, stopped or done.
    pub status: String,
    pub stages: BTreeMap<Stage, StageState>,
    pub queue: Vec<Step>,
    pub gate: Option<Gate>,
    pub running: Option<Step>,
    /// Positive evidence the session exists (the runner's arrival signal).
    pub session_started: bool,
    #[serde(default)]
    pub gate_seq: u32,
    /// The id of the latest handed-out turn: Kill stage names it.
    #[serde(default)]
    pub execution: u64,
    /// Prompts started per trigger activation (see `Step::Fire`).
    #[serde(default)]
    pub activations: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub activation_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spawn {
    /// turn or event.
    pub kind: &'static str,
    pub stage: Stage,
    pub event_id: Option<String>,
    pub prompt: String,
    pub model: Option<String>,
    pub first: bool,
}

/// A turn's result. An answer is not evidence that the session exists: the
/// runner marks `EngineState::session_started` when the CLI's session-start
/// signal arrives; `session_started` here only carries what a failed or
/// killed turn showed. Never inferred from an exit code.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Ok {
        answer: Option<String>,
    },
    NeedsInput {
        answer: String,
        question: String,
    },
    Failed {
        error: String,
        no_retry: bool,
        session_started: bool,
    },
    Killed {
        session_started: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Effect {
    Log {
        stage: Stage,
        /// message, gate, event, error, config, assumption or stage.
        entry: &'static str,
        text: String,
    },
    Notify {
        /// gate, question, failure or finish.
        event: &'static str,
        stage: Stage,
        title: String,
        text: String,
        gate_id: Option<String>,
    },
}

pub const ASK_ON_INSTRUCTION: &str = "(From Workstreams: this is an unattended feature run. If you need a decision or information from the user before you can go on, do not guess: stop, and begin your final reply with NEEDS INPUT: followed by your question. The run waits for their answer.)";
pub const ASK_OFF_INSTRUCTION: &str = "(From Workstreams: this is an unattended feature run and nobody answers questions during it. When you need a decision, decide and state your assumption in your reply, then continue.)";
pub const REVIEW_FAILED_MARKER: &str = "REVIEW FAILED:";
/// Why a gate action is refused when its gate is no longer the open one.
pub const STALE_GATE: &str =
    "That gate was already handled: the run has moved on. Look at it again before acting.";
pub const NO_ACCEPTANCE: &str =
    "The planning turn didn't write acceptance.md, so the run can't go on to the acceptance gate or past planning";
/// Why a Kill stage is refused when the turn it named already ended.
pub const STALE_EXECUTION: &str =
    "That stage already ended: the run has moved on. Look at it again before killing anything.";

pub fn compose_prompt(body: &str, ask: bool) -> String {
    let suffix = if ask {
        ASK_ON_INSTRUCTION
    } else {
        ASK_OFF_INSTRUCTION
    };
    format!("{body}\n\n{suffix}")
}

fn feature_dir(config: &Config) -> String {
    format!("files/features/{}/", config.name)
}

fn preamble(config: &Config) -> String {
    format!(
        "You are running the feature \"{}\" as a Workstreams feature run, one stage at a time in this session. Keep its feature files (grill-me.md, spec.md, acceptance.md, plan.md) in this session's {} folder.",
        config.name,
        feature_dir(config)
    )
}

/// The prompt of a stage's own turn (`stagePrompt` in TS); `grill_skipped`
/// makes planning work from the idea alone.
pub fn stage_prompt(config: &Config, stage: Stage, phase: Phase, grill_skipped: bool) -> String {
    let intro = preamble(config);
    let dir = feature_dir(config);
    match stage {
        Stage::Grill => format!(
            "{intro}\n\nStage: Grill. Use the grill-me skill to grill this idea:\n\n{}\n\n{}",
            config.idea,
            if config.gates.grill {
                "Write grill-me.md with the first round of questions, then stop: the user answers them in the Plan tile's Answer mode, and the run goes on when they finish the round."
            } else {
                "Nobody answers the grill in this run: answer every question yourself with its Recommendation, Blocking questions included, and record each answer as `reco (auto)`. Then converge the grill."
            }
        ),
        Stage::Plan if phase == Phase::Rest && grill_skipped => format!(
            "{intro}\n\nThe user approved the acceptance tests: mark {dir}acceptance.md approved, then write {dir}plan.md and its todos (tracked in SQL), following the feature-plan skill's format."
        ),
        Stage::Plan if phase == Phase::Rest => format!(
            "{intro}\n\nThe user approved the acceptance tests: mark {dir}acceptance.md approved, then go on with the after-grill skill and write plan.md and its todos."
        ),
        Stage::Plan => {
            let source = if grill_skipped {
                format!("There is no grill for this run (the Grill stage was skipped), so there is no grill-me.md: don't look for one, and don't use the after-grill skill (it needs a grill). Working from the idea alone, write the feature's files yourself in {dir}, following the formats the after-grill and feature-plan skills use: spec.md (user stories and NFRs), acceptance.md (acceptance tests) and plan.md with its todos tracked in SQL. The idea:\n\n{}", config.idea)
            } else {
                format!("Use the after-grill skill on {dir}grill-me.md.")
            };
            format!(
                "{intro}\n\nStage: Spec · Acceptance · Plan. {source}\n\n{}",
                if config.gates.acceptance {
                    format!("Write spec.md and {dir}acceptance.md, then stop: the user reviews the acceptance tests in Acceptance Review, and the run goes on when they approve them.")
                } else {
                    "Nobody reviews the acceptance tests in this run: mark acceptance.md approved yourself and go on to write plan.md and its todos in this turn.".to_string()
                }
            )
        }
        Stage::Implement => format!(
            "{intro}\n\nStage: Implement. Implement the plan in {dir}plan.md, todo by todo, following this repository's AGENTS.md. Commit your work to this run's branch as you complete each todo (git commit), and include the todo id in each commit message."
        ),
        Stage::Review => format!(
            "{intro}\n\nStage: Review. Use the adversarial-review skill on this feature's changes, at most 3 rounds. The reviewer must be a model from the other model family than the one that wrote the code ({}). If findings are still open after round 3, begin your final reply with {REVIEW_FAILED_MARKER} followed by the open findings.",
            config
                .stage_model(Stage::Implement)
                .unwrap_or_else(|| "this session's model".into())
        ),
        Stage::Validate => format!(
            "{intro}\n\nStage: Validate. Use the validate-acceptance skill to run every acceptance test in {dir}acceptance.md and record the results."
        ),
        Stage::Ship => format!("{intro}\n\nStage: Ship."),
        Stage::Idea => intro,
    }
}

pub fn changes_prompt(text: &str, gate: &str, stage: Stage) -> String {
    format!(
        "The user requested changes to the {gate}: {text}\nRedo that part of the {} stage with them, then stop again for their review.",
        stage.label()
    )
}

pub fn reply_prompt(text: &str, stage: Stage) -> String {
    format!(
        "The user's answer: {text}\nContinue the {} stage.",
        stage.label()
    )
}

pub fn event_reply_prompt(text: &str, id: &str, original: &str) -> String {
    format!("The user's answer: {text}\nContinue the event prompt “{id}”:\n\n{original}")
}

pub fn resume_prompt(text: &str, stage: Stage) -> String {
    format!(
        "The user's instructions: {text}\nContinue the {} stage where it stopped.",
        stage.label()
    )
}

pub fn gate_label(kind: &str) -> &'static str {
    match kind {
        "grill" => "Grill",
        "acceptance" => "Acceptance tests",
        "plan" => "Plan",
        "ship" => "Before ship",
        _ => "",
    }
}

fn gate_text(kind: &str) -> &'static str {
    match kind {
        "grill" => "Answer the grill in Answer mode; finishing the round continues the run.",
        "acceptance" => {
            "Review the acceptance tests in Acceptance Review; approving there continues the run."
        }
        "plan" => "Look at the plan in the Graph tab, then approve it.",
        "ship" => "Look at the changes, then approve to run the ship prompts.",
        _ => "",
    }
}

pub fn when_label(when: &str) -> String {
    if let Some(id) = when.strip_prefix("event:") {
        return format!("after event prompt {id}");
    }
    match when {
        "after:plan" => "after Spec · Acceptance · Plan",
        "after:implement" => "after Implement",
        "after:review" => "after Review",
        "after:validate" => "after Validate",
        "run:wait" => "when waiting for me",
        "run:fail" => "when the run fails",
        "run:finish" => "when the run finishes",
        other => other,
    }
    .to_string()
}

const FIXED_TRIGGERS: [&str; 7] = [
    "after:plan",
    "after:implement",
    "after:review",
    "after:validate",
    "run:wait",
    "run:fail",
    "run:finish",
];

fn id_ok(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Why a set of event prompts can't be saved (`validateEventPrompts` in TS).
pub fn validate_events(events: &[EventPrompt]) -> Vec<String> {
    let mut problems: Vec<String> = vec![];
    let mut ids: Vec<&str> = vec![];
    for event in events {
        let id = event.id.trim();
        if id.is_empty() {
            let message = "Every event prompt needs an id.".to_string();
            if !problems.contains(&message) {
                problems.push(message);
            }
            continue;
        }
        if !id_ok(id) {
            problems.push(format!(
                "The id {id} may only use letters, digits, dashes and underscores."
            ));
        }
        if ids.contains(&id) {
            problems.push(format!("The id {id} is used twice."));
        }
        ids.push(id);
        if event.text.trim().is_empty() {
            problems.push(format!("Event prompt {id} has no prompt."));
        }
        if !FIXED_TRIGGERS.contains(&event.when.as_str()) && !event.when.starts_with("event:") {
            problems.push(format!("Event prompt {id} has an unknown When."));
        }
    }
    if !problems.is_empty() {
        return problems;
    }
    let mut parent: BTreeMap<&str, &str> = BTreeMap::new();
    for event in events {
        if let Some(target) = event.when.strip_prefix("event:") {
            if !ids.contains(&target) {
                problems.push(format!(
                    "{} runs after {target}, which doesn't exist.",
                    event.id
                ));
            } else {
                parent.insert(event.id.as_str(), target);
            }
        }
    }
    if !problems.is_empty() {
        return problems;
    }
    for event in events {
        let mut path = vec![event.id.as_str()];
        let mut at = parent.get(event.id.as_str()).copied();
        while let Some(next) = at {
            path.push(next);
            if next == event.id {
                return vec![format!(
                    "These event prompts chain in a cycle: {}",
                    path.join(" → ")
                )];
            }
            if path.len() > events.len() + 1 {
                break;
            }
            at = parent.get(next).copied();
        }
    }
    vec![]
}

/// Why a config can't start a run (`validateConfig` in TS).
pub fn validate_config(config: &Config) -> Vec<String> {
    let mut problems = vec![];
    if config.idea.trim().is_empty() {
        problems.push("Describe what you want built.".to_string());
    }
    let name = &config.name;
    if name.trim().is_empty() {
        problems.push("Give the run a name.".to_string());
    } else if !name
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        || !name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        problems.push("The name may only use lowercase letters, digits and dashes.".to_string());
    }
    if !["new_worktree", "folder", "worktree"].contains(&config.where_kind.as_str()) {
        problems.push("Choose where the code changes.".to_string());
    }
    if !["none", "finish", "every"].contains(&config.phone.as_str()) {
        problems.push("Choose the phone notifications.".to_string());
    }
    if config.skipped(Stage::Ship) {
        problems.push(
            "Ship can't be skipped: its event prompts only run past the before-ship gate."
                .to_string(),
        );
    }
    problems.extend(validate_events(&config.events));
    problems
}

pub fn new_engine() -> EngineState {
    let mut stages = BTreeMap::new();
    for stage in Stage::ALL {
        stages.insert(stage, StageState::NotStarted);
    }
    stages.insert(Stage::Idea, StageState::Done);
    EngineState {
        status: "running".into(),
        stages,
        queue: vec![Step::Enter {
            stage: Stage::Grill,
        }],
        gate: None,
        running: None,
        session_started: false,
        gate_seq: 0,
        execution: 0,
        activations: BTreeMap::new(),
        activation_seq: 0,
    }
}

fn log(effects: &mut Vec<Effect>, stage: Stage, entry: &'static str, text: impl Into<String>) {
    effects.push(Effect::Log {
        stage,
        entry,
        text: text.into(),
    });
}

/// run:wait and run:fail prompts only report their own failure (so nothing
/// loops); a failing run:finish prompt opens a failure gate like any other.
fn is_report(when: &str) -> bool {
    matches!(when, "run:wait" | "run:fail")
}

fn fire(when: &str, stage: Stage) -> Step {
    Step::Fire {
        when: when.to_string(),
        root: when.to_string(),
        stage,
        report: is_report(when),
        done: vec![],
        activation: None,
    }
}

fn prepend(state: &mut EngineState, steps: Vec<Step>) {
    let rest = std::mem::take(&mut state.queue);
    state.queue = steps;
    state.queue.extend(rest);
}

fn complete_stage(state: &mut EngineState, stage: Stage) {
    let mut steps = if matches!(
        stage,
        Stage::Plan | Stage::Implement | Stage::Review | Stage::Validate
    ) {
        vec![fire(&format!("after:{}", stage.key()), stage)]
    } else {
        vec![]
    };
    // After-Plan prompts run first; then acceptance.md must still be there.
    if stage == Stage::Plan {
        steps.push(Step::AcceptanceCheck);
    }
    steps.push(Step::StageDone { stage });
    prepend(state, steps);
}

fn ship_steps(state: &mut EngineState) {
    state.stages.insert(Stage::Ship, StageState::Running);
    prepend(state, vec![fire("run:finish", Stage::Ship), Step::Finish]);
}

fn next_gate_id(state: &mut EngineState) -> String {
    state.gate_seq += 1;
    format!("g{}", state.gate_seq)
}

#[allow(clippy::too_many_arguments)]
fn open_gate(
    state: &mut EngineState,
    effects: &mut Vec<Effect>,
    kind: &str,
    stage: Stage,
    phase: Phase,
    question: Option<String>,
    resume: Option<Step>,
) {
    let is_question = kind == "question";
    let title = if is_question {
        "The agent is asking".to_string()
    } else {
        gate_label(kind).to_string()
    };
    let text = if is_question {
        question.clone().unwrap_or_default()
    } else {
        gate_text(kind).to_string()
    };
    let id = next_gate_id(state);
    let continuation = std::mem::take(&mut state.queue);
    state.gate = Some(Gate {
        id: id.clone(),
        kind: kind.to_string(),
        stage,
        phase,
        title: title.clone(),
        text: text.clone(),
        question: question.clone(),
        failed_step: resume,
        continuation,
        previous: None,
    });
    state.queue = vec![fire("run:wait", stage)];
    state.status = "waiting".into();
    state.stages.insert(stage, StageState::Waiting);
    let line = if is_question {
        format!("NEEDS INPUT: {}", question.unwrap_or_default())
    } else {
        format!("Waiting for you: {title}.")
    };
    log(effects, stage, "gate", line);
    effects.push(Effect::Notify {
        event: if is_question { "question" } else { "gate" },
        stage,
        title,
        text,
        gate_id: Some(id),
    });
}

/// A failure gate; `step` None when there is nothing to re-run (a restart
/// between turns). A gate open now (a killed report prompt) is kept as
/// `previous` and comes back once this one is resolved.
fn open_failure(
    state: &mut EngineState,
    effects: &mut Vec<Effect>,
    step: Option<&Step>,
    stage: Stage,
    title: String,
    text: String,
    fire_fail: bool,
) {
    let phase = match step {
        Some(Step::Turn { phase, .. }) => *phase,
        _ => Phase::Main,
    };
    let id = next_gate_id(state);
    let continuation = std::mem::take(&mut state.queue);
    let previous = state.gate.take().map(Box::new);
    state.gate = Some(Gate {
        id: id.clone(),
        kind: "failure".into(),
        stage,
        phase,
        title: title.clone(),
        text: text.clone(),
        question: None,
        failed_step: step.map(|s| s.stripped().with_attempt(Some(0))),
        continuation,
        previous,
    });
    state.queue = if fire_fail {
        vec![fire("run:fail", stage)]
    } else {
        vec![]
    };
    state.status = "failed".into();
    state.stages.insert(stage, StageState::Failed);
    log(effects, stage, "error", format!("{title}: {text}"));
    effects.push(Effect::Notify {
        event: "failure",
        stage,
        title,
        text,
        gate_id: Some(id),
    });
}

fn after_phase(
    state: &mut EngineState,
    config: &Config,
    effects: &mut Vec<Effect>,
    step: &Step,
    answer: &str,
) {
    let Step::Turn {
        stage,
        phase,
        gates,
        reopen,
        ..
    } = step
    else {
        return;
    };
    let (stage, phase) = (*stage, *phase);
    let gates = gates.as_ref().unwrap_or(&config.gates);
    // A revision comes back to the gate it was asked at.
    if let Some(kind) = reopen {
        return open_gate(state, effects, kind, stage, phase, None, None);
    }
    match stage {
        Stage::Grill => {
            if gates.grill {
                return open_gate(state, effects, "grill", stage, phase, None, None);
            }
            log(
                effects,
                stage,
                "gate",
                "Grill gate off: the agent took every recommendation (reco (auto)).",
            );
            complete_stage(state, stage)
        }
        Stage::Plan => {
            if phase == Phase::Main && gates.acceptance {
                return open_gate(state, effects, "acceptance", stage, phase, None, None);
            }
            if gates.plan {
                return open_gate(state, effects, "plan", stage, phase, None, None);
            }
            complete_stage(state, stage)
        }
        Stage::Review => {
            let trimmed =
                answer.trim_start_matches(|c: char| c.is_whitespace() || c == '*' || c == '_');
            if let Some(rest) = trimmed.strip_prefix(REVIEW_FAILED_MARKER) {
                let rest =
                    rest.trim_start_matches(|c: char| c.is_whitespace() || c == '*' || c == '_');
                let findings = if rest.trim().is_empty() {
                    "Findings are still open after 3 rounds.".to_string()
                } else {
                    rest.trim().to_string()
                };
                return open_failure(
                    state,
                    effects,
                    Some(step),
                    stage,
                    "Review still failing after round 3".into(),
                    findings,
                    true,
                );
            }
            complete_stage(state, stage)
        }
        Stage::Ship => {
            if config.gates.ship {
                return open_gate(state, effects, "ship", stage, phase, None, None);
            }
            ship_steps(state)
        }
        _ => complete_stage(state, stage),
    }
}

fn finished(state: &EngineState) -> bool {
    state.status == "stopped" || state.status == "done"
}

/// Applies every internal step at the front of the queue.
pub fn advance(state: &mut EngineState, config: &Config) -> Vec<Effect> {
    let mut effects = vec![];
    // A turn not resolved yet (its end couldn't be stored): nothing moves past it.
    if finished(state) || state.running.is_some() {
        return effects;
    }
    for _ in 0..1000 {
        let Some(front) = state.queue.first().cloned() else {
            break;
        };
        if let Step::Event {
            id, when, stage, ..
        } = &front
        {
            let event = config.events.iter().find(|e| &e.id == id);
            if event.is_none_or(|e| &e.when != when) {
                state.queue.remove(0);
                log(
                    &mut effects,
                    *stage,
                    "event",
                    format!(
                        "Event prompt {id} was {}, so it didn't run here.",
                        if event.is_some() {
                            "moved to another trigger"
                        } else {
                            "removed from the config"
                        }
                    ),
                );
                continue;
            }
        }
        if front.is_work() || matches!(front, Step::AcceptanceCheck) {
            break;
        }
        if state.gate.is_some() && !matches!(front, Step::Fire { report: true, .. }) {
            break;
        }
        state.queue.remove(0);
        match front {
            Step::Fire {
                when,
                root,
                stage,
                report,
                done,
                activation,
            } => {
                let activation = activation.unwrap_or_else(|| {
                    state.activation_seq += 1;
                    let id = format!("a{}", state.activation_seq);
                    state.activations.insert(id.clone(), done);
                    id
                });
                let started = state.activations.entry(activation.clone()).or_default();
                let next = config
                    .events
                    .iter()
                    .find(|e| e.when == when && !started.contains(&e.id));
                if let Some(next) = next {
                    started.push(next.id.clone());
                    let event = Step::Event {
                        id: next.id.clone(),
                        when: when.clone(),
                        root: root.clone(),
                        stage,
                        report,
                        prompt: None,
                        attempt: None,
                        ask: None,
                        activation: Some(activation.clone()),
                    };
                    prepend(
                        state,
                        vec![
                            event,
                            Step::Fire {
                                when,
                                root,
                                stage,
                                report,
                                done: vec![],
                                activation: Some(activation),
                            },
                        ],
                    );
                }
            }
            Step::StageDone { stage } => {
                state.stages.insert(stage, StageState::Done);
                if let Some(next) = stage.next() {
                    prepend(state, vec![Step::Enter { stage: next }]);
                }
            }
            Step::Enter { stage: Stage::Ship } => {
                // Ship can't be skipped: its prompts only run past the gate.
                if config.gates.ship {
                    open_gate(
                        state,
                        &mut effects,
                        "ship",
                        Stage::Ship,
                        Phase::Main,
                        None,
                        None,
                    );
                } else {
                    ship_steps(state);
                }
            }
            Step::Enter { stage } => {
                if config.skipped(stage) {
                    state.stages.insert(stage, StageState::Skipped);
                    log(&mut effects, stage, "stage", "Skipped.");
                    if let Some(next) = stage.next() {
                        prepend(state, vec![Step::Enter { stage: next }]);
                    }
                } else {
                    state.stages.insert(stage, StageState::Running);
                    prepend(
                        state,
                        vec![Step::Turn {
                            stage,
                            phase: Phase::Main,
                            prompt: None,
                            attempt: None,
                            gates: None,
                            ask: None,
                            reopen: None,
                        }],
                    );
                }
            }
            Step::Finish => {
                if state.stages.get(&Stage::Ship) == Some(&StageState::Running) {
                    state.stages.insert(Stage::Ship, StageState::Done);
                }
                state.status = "done".into();
                state.activations.clear();
                log(&mut effects, Stage::Ship, "stage", "Run finished.");
                effects.push(Effect::Notify {
                    event: "finish",
                    stage: Stage::Ship,
                    title: "Finished".into(),
                    text: format!("The run “{}” finished.", config.name),
                    gate_id: None,
                });
            }
            Step::Turn { .. } | Step::Event { .. } | Step::AcceptanceCheck => unreachable!(),
        }
    }
    effects
}

/// Hands out the next Copilot turn, or None when the run is waiting,
/// finished or stopped.
pub fn begin_step(state: &mut EngineState, config: &Config) -> Option<Spawn> {
    if finished(state) || state.running.is_some() {
        return None;
    }
    let front = state.queue.first()?.clone();
    if !front.is_work() {
        return None;
    }
    if state.gate.is_some() && !matches!(front, Step::Event { report: true, .. }) {
        return None;
    }
    state.queue.remove(0);
    let first = !state.session_started;
    let ask_now = config.agent_may_ask;
    let attempt = Some(front.attempt() + 1);
    state.execution += 1;
    match front {
        Step::Turn {
            stage,
            phase,
            prompt,
            reopen,
            ..
        } => {
            let grill_skipped = state.stages.get(&Stage::Grill) == Some(&StageState::Skipped);
            let body = prompt
                .clone()
                .unwrap_or_else(|| stage_prompt(config, stage, phase, grill_skipped));
            state.running = Some(Step::Turn {
                stage,
                phase,
                prompt,
                attempt,
                gates: Some(config.gates.clone()),
                ask: Some(ask_now),
                reopen,
            });
            Some(Spawn {
                kind: "turn",
                stage,
                event_id: None,
                prompt: compose_prompt(&body, ask_now),
                model: config.stage_model(stage),
                first,
            })
        }
        Step::Event {
            id,
            when,
            root,
            stage,
            report,
            prompt,
            activation,
            ..
        } => {
            let text = config
                .events
                .iter()
                .find(|e| e.id == id)
                .map(|e| e.text.clone())
                .unwrap_or_default();
            let body = prompt.clone().unwrap_or(text);
            state.running = Some(Step::Event {
                id: id.clone(),
                when,
                root,
                stage,
                report,
                prompt,
                attempt,
                ask: Some(ask_now),
                activation,
            });
            Some(Spawn {
                kind: "event",
                stage,
                event_id: Some(id),
                prompt: compose_prompt(&body, ask_now),
                model: config.run_model(),
                first,
            })
        }
        _ => None,
    }
}

/// Whether the run waits for the Plan→Implement acceptance check (the runner
/// looks for the file).
pub fn pending_acceptance_check(state: &EngineState) -> bool {
    state.status == "running"
        && state.gate.is_none()
        && state.running.is_none()
        && matches!(state.queue.first(), Some(Step::AcceptanceCheck))
}

/// The Plan→Implement check: on with acceptance.md, else a recoverable
/// failure gate that checks again on retry (`resolveAcceptanceCheck` in TS).
pub fn resolve_acceptance_check(
    state: &mut EngineState,
    _config: &Config,
    exists: bool,
) -> Vec<Effect> {
    let mut effects = vec![];
    if !pending_acceptance_check(state) {
        return effects;
    }
    let check = state.queue.remove(0);
    if !exists {
        open_failure(
            state,
            &mut effects,
            Some(&check),
            Stage::Plan,
            "acceptance.md is missing".into(),
            "acceptance.md isn't in the feature's folder any more, so the run can't go past planning. Restore it, then retry.".into(),
            true,
        );
    }
    effects
}

/// Whether the running turn is a planning turn: its end may open the
/// acceptance gate or go past planning (the runner checks the file first).
pub fn needs_acceptance_check(state: &EngineState, _config: &Config) -> bool {
    matches!(
        &state.running,
        Some(Step::Turn {
            stage: Stage::Plan,
            ..
        })
    )
}

/// A planning turn whose end would open the acceptance gate or go past
/// planning (an answer, or a question while asking is off) without
/// acceptance.md is a recoverable failure instead (`acceptanceGuard` in TS).
pub fn acceptance_guard(
    state: &EngineState,
    config: &Config,
    outcome: Outcome,
    acceptance_exists: bool,
) -> Outcome {
    if acceptance_exists || !needs_acceptance_check(state, config) {
        return outcome;
    }
    let asks = state
        .running
        .as_ref()
        .and_then(Step::snapshot_ask)
        .unwrap_or(config.agent_may_ask);
    let proceeds = match &outcome {
        Outcome::Ok { .. } => true,
        Outcome::NeedsInput { .. } => !asks,
        _ => false,
    };
    if proceeds {
        Outcome::Failed {
            error: NO_ACCEPTANCE.into(),
            no_retry: true,
            session_started: true,
        }
    } else {
        outcome
    }
}

/// Refuses a Kill stage for a turn that is no longer the one running.
pub fn check_execution(state: &EngineState, execution: u64) -> Result<(), String> {
    if state.running.is_none() || state.execution != execution {
        return Err(STALE_EXECUTION.into());
    }
    Ok(())
}

/// The log line when an event prompt starts.
pub fn event_start_text(config: &Config, id: &str) -> String {
    let event = config.events.iter().find(|e| e.id == id);
    format!(
        "Event prompt “{id}” ({}): {}",
        event.map(|e| when_label(&e.when)).unwrap_or_default(),
        event.map(|e| e.text.as_str()).unwrap_or_default()
    )
}

fn complete_event(
    state: &mut EngineState,
    config: &Config,
    effects: &mut Vec<Effect>,
    step: &Step,
    outcome: Outcome,
) {
    let Step::Event {
        id,
        root,
        stage,
        report,
        ask,
        activation,
        ..
    } = step
    else {
        return;
    };
    let stage = *stage;
    let fail = |state: &mut EngineState, effects: &mut Vec<Effect>, error: String| {
        if *report {
            log(
                effects,
                stage,
                "error",
                format!("Event prompt “{id}” failed: {error}. Nothing chained to it runs."),
            );
        } else {
            open_failure(
                state,
                effects,
                Some(step),
                stage,
                format!("Event prompt “{id}” failed"),
                format!("{error}. Nothing chained to it runs."),
                true,
            );
        }
    };
    match outcome {
        Outcome::Failed { error, .. } => return fail(state, effects, error),
        // A question never counts as success: no chain starts from it.
        Outcome::NeedsInput { question, .. } => {
            if *report {
                return fail(
                    state,
                    effects,
                    format!("it asked “{question}”, and prompts on this trigger only report"),
                );
            }
            if !ask.unwrap_or(config.agent_may_ask) {
                return fail(
                    state,
                    effects,
                    format!("it asked “{question}” while asking is off"),
                );
            }
            let resume = step.stripped().with_attempt(Some(0));
            return open_gate(
                state,
                effects,
                "question",
                stage,
                Phase::Main,
                Some(question),
                Some(resume),
            );
        }
        Outcome::Ok { answer } => {
            if answer.as_deref().is_none_or(|a| a.trim().is_empty()) {
                return fail(
                    state,
                    effects,
                    "it ended without an answer that could be read".into(),
                );
            }
        }
        Outcome::Killed { .. } => return,
    }
    log(
        effects,
        stage,
        "event",
        format!("→ Event prompt “{id}” done."),
    );
    prepend(
        state,
        vec![Step::Fire {
            when: format!("event:{id}"),
            root: root.clone(),
            stage,
            report: *report,
            done: vec![],
            activation: activation.clone(),
        }],
    );
}

/// Applies the outcome of the running turn.
pub fn complete_step(state: &mut EngineState, config: &Config, outcome: Outcome) -> Vec<Effect> {
    let mut effects = vec![];
    let Some(step) = state.running.take() else {
        return effects;
    };
    if finished(state) {
        return effects;
    }
    match &outcome {
        Outcome::Ok { .. } | Outcome::NeedsInput { .. } => {}
        Outcome::Failed {
            session_started, ..
        }
        | Outcome::Killed { session_started } => state.session_started |= *session_started,
    }
    let stage = step.stage();
    if let Outcome::Killed { .. } = outcome {
        if let Step::Event {
            id, report: true, ..
        } = &step
        {
            // An explicit kill stops the run even here: a failure gate
            // without the fail prompts, keeping any gate the run waited at
            // for after it.
            open_failure(
                state,
                &mut effects,
                Some(&step),
                stage,
                format!("You killed the event prompt “{id}”"),
                "Its process was stopped and nothing chained to it runs. Retry it, resume with instructions, or stop the run.".into(),
                false,
            );
            return effects;
        }
        log(&mut effects, stage, "error", "You killed the stage.");
        open_failure(
            state,
            &mut effects,
            Some(&step),
            stage,
            format!("You killed the {} stage", stage.label()),
            "Its process was stopped. Retry it, resume with instructions, or stop the run.".into(),
            false,
        );
        return effects;
    }
    if let Step::Event { .. } = step {
        complete_event(state, config, &mut effects, &step, outcome);
        return effects;
    }
    let ask = step.snapshot_ask().unwrap_or(config.agent_may_ask);
    match outcome {
        Outcome::Failed {
            error, no_retry, ..
        } => {
            if step.attempt() < 2 && !no_retry {
                log(
                    &mut effects,
                    stage,
                    "error",
                    format!("{error}. Retrying once."),
                );
                prepend(state, vec![step.stripped()]);
                return effects;
            }
            open_failure(
                state,
                &mut effects,
                Some(&step),
                stage,
                format!("The {} stage failed", stage.label()),
                error,
                true,
            );
        }
        Outcome::NeedsInput { answer, question } => {
            if ask {
                let phase = match &step {
                    Step::Turn { phase, .. } => *phase,
                    _ => Phase::Main,
                };
                // Kept so the answer resumes it as it was (a revision's gate).
                let asked = step.stripped().with_attempt(Some(0));
                open_gate(
                    state,
                    &mut effects,
                    "question",
                    stage,
                    phase,
                    Some(question),
                    Some(asked),
                );
            } else {
                log(
                    &mut effects,
                    stage,
                    "assumption",
                    format!("The agent asked “{question}”; asking is off, so it decides and states its assumption."),
                );
                after_phase(state, config, &mut effects, &step, &answer);
            }
        }
        Outcome::Ok { answer } => match answer.filter(|a| !a.trim().is_empty()) {
            Some(answer) => after_phase(state, config, &mut effects, &step, &answer),
            None => open_failure(
                state,
                &mut effects,
                Some(&step),
                stage,
                format!("The {} stage failed", stage.label()),
                "It ended without an answer that could be read.".into(),
                true,
            ),
        },
        Outcome::Killed { .. } => {}
    }
    effects
}

/// Closes the open gate when it is one of `kinds` (and the one expected);
/// the gate's queue goes on after any report prompts still waiting.
fn resolve_gate(
    state: &mut EngineState,
    kinds: &[&str],
    what: &str,
    expected: Option<&str>,
) -> Result<Gate, String> {
    if let Some(expected) = expected {
        if state.gate.as_ref().map(|g| g.id.as_str()) != Some(expected) {
            return Err(STALE_GATE.into());
        }
    }
    let gate = state
        .gate
        .as_ref()
        .filter(|g| kinds.contains(&g.kind.as_str()))
        .cloned()
        .ok_or_else(|| format!("The run isn't waiting {what}."))?;
    state.gate = None;
    state.status = "running".into();
    state.stages.insert(gate.stage, StageState::Running);
    if let Some(previous) = gate.previous.clone() {
        // The gate the run waited at before a report prompt was killed comes back.
        let failure = previous.kind == "failure";
        state.status = if failure { "failed" } else { "waiting" }.into();
        state.stages.insert(
            previous.stage,
            if failure {
                StageState::Failed
            } else {
                StageState::Waiting
            },
        );
        state.gate = Some(*previous);
    }
    Ok(gate)
}

/// Puts `steps`, then the gate's continuation, after the report prompts.
fn resume_with(state: &mut EngineState, gate: Gate, steps: Vec<Step>) {
    state.queue.extend(steps);
    state.queue.extend(gate.continuation);
}

const APPROVABLE: [&str; 4] = ["grill", "acceptance", "plan", "ship"];

pub fn approve_gate(
    state: &mut EngineState,
    _config: &Config,
    expected: Option<&str>,
) -> Result<Vec<Effect>, String> {
    let gate = resolve_gate(state, &APPROVABLE, "at a gate", expected)?;
    let mut effects = vec![];
    log(
        &mut effects,
        gate.stage,
        "gate",
        format!("You approved: {}.", gate.title),
    );
    let reports = std::mem::take(&mut state.queue);
    match gate.kind.as_str() {
        "grill" => complete_stage(state, Stage::Grill),
        "acceptance" => state.queue.push(Step::Turn {
            stage: Stage::Plan,
            phase: Phase::Rest,
            prompt: None,
            attempt: None,
            gates: None,
            ask: None,
            reopen: None,
        }),
        "plan" => complete_stage(state, Stage::Plan),
        _ => ship_steps(state),
    }
    let head = std::mem::take(&mut state.queue);
    state.queue = reports;
    resume_with(state, gate, head);
    Ok(effects)
}

pub fn request_changes(
    state: &mut EngineState,
    _config: &Config,
    text: &str,
    expected: Option<&str>,
) -> Result<Vec<Effect>, String> {
    if text.trim().is_empty() {
        return Err("Say what should change.".into());
    }
    let gate = resolve_gate(state, &APPROVABLE, "at a gate", expected)?;
    let mut effects = vec![];
    log(
        &mut effects,
        gate.stage,
        "gate",
        format!(
            "You requested changes: “{text}”. The stage runs again and comes back to this gate."
        ),
    );
    let step = Step::Turn {
        stage: gate.stage,
        phase: gate.phase,
        prompt: Some(changes_prompt(text, &gate.title, gate.stage)),
        attempt: None,
        gates: None,
        ask: None,
        reopen: Some(gate.kind.clone()),
    };
    resume_with(state, gate, vec![step]);
    Ok(effects)
}

pub fn answer_question(
    state: &mut EngineState,
    config: &Config,
    text: &str,
    expected: Option<&str>,
) -> Result<Vec<Effect>, String> {
    if text.trim().is_empty() {
        return Err("Write an answer.".into());
    }
    let gate = resolve_gate(state, &["question"], "for an answer", expected)?;
    let mut effects = vec![];
    log(
        &mut effects,
        gate.stage,
        "gate",
        format!("You replied: “{text}”"),
    );
    let step = match gate.failed_step.clone() {
        Some(Step::Event {
            id,
            when,
            root,
            stage,
            report,
            activation,
            ..
        }) => {
            let original = config
                .events
                .iter()
                .find(|e| e.id == id)
                .map(|e| e.text.clone())
                .unwrap_or_default();
            Step::Event {
                prompt: Some(event_reply_prompt(text, &id, &original)),
                id,
                when,
                root,
                stage,
                report,
                attempt: None,
                ask: None,
                activation,
            }
        }
        // A revision's question keeps the gate it comes back to.
        asked => Step::Turn {
            stage: gate.stage,
            phase: gate.phase,
            prompt: Some(reply_prompt(text, gate.stage)),
            attempt: None,
            gates: None,
            ask: None,
            reopen: match asked {
                Some(Step::Turn { reopen, .. }) => reopen,
                _ => None,
            },
        },
    };
    resume_with(state, gate, vec![step]);
    Ok(effects)
}

pub fn retry_stage(
    state: &mut EngineState,
    _config: &Config,
    expected: Option<&str>,
) -> Result<Vec<Effect>, String> {
    let gate = resolve_gate(state, &["failure"], "at a failure", expected)?;
    let mut effects = vec![];
    log(&mut effects, gate.stage, "gate", "You retried the stage.");
    let step: Vec<Step> = gate.failed_step.iter().cloned().collect();
    resume_with(state, gate, step);
    Ok(effects)
}

pub fn resume_with_instructions(
    state: &mut EngineState,
    config: &Config,
    text: &str,
    expected: Option<&str>,
) -> Result<Vec<Effect>, String> {
    if text.trim().is_empty() {
        return Err("Write the instructions.".into());
    }
    let gate = resolve_gate(state, &["failure"], "at a failure", expected)?;
    let mut effects = vec![];
    log(
        &mut effects,
        gate.stage,
        "gate",
        format!("You resumed with instructions: “{text}”"),
    );
    let step = match gate.failed_step.clone() {
        Some(Step::Turn {
            stage,
            phase,
            attempt,
            reopen,
            ..
        }) => vec![Step::Turn {
            stage,
            phase,
            prompt: Some(resume_prompt(text, stage)),
            attempt,
            gates: None,
            ask: None,
            reopen,
        }],
        Some(Step::Event {
            id,
            when,
            root,
            stage,
            report,
            attempt,
            activation,
            ..
        }) => {
            let original = config
                .events
                .iter()
                .find(|e| e.id == id)
                .map(|e| e.text.clone())
                .unwrap_or_default();
            vec![Step::Event {
                prompt: Some(format!("The user's instructions: {text}\n\n{original}")),
                id,
                when,
                root,
                stage,
                report,
                attempt,
                ask: None,
                activation,
            }]
        }
        // The acceptance check: checked again.
        Some(other) => vec![other],
        None => vec![],
    };
    resume_with(state, gate, step);
    Ok(effects)
}

pub fn stop_run(state: &mut EngineState, expected: Option<&str>) -> Result<Vec<Effect>, String> {
    if finished(state) {
        return Err(format!("The run is already {}.", state.status));
    }
    if let Some(expected) = expected {
        if state.gate.as_ref().map(|g| g.id.as_str()) != Some(expected) {
            return Err(STALE_GATE.into());
        }
    }
    let mut effects = vec![];
    let at = state
        .gate
        .as_ref()
        .map(|g| g.stage)
        .or(state.running.as_ref().map(Step::stage))
        .unwrap_or(Stage::Ship);
    for value in state.stages.values_mut() {
        if matches!(value, StageState::Running | StageState::Waiting) {
            *value = StageState::Failed;
        }
    }
    state.status = "stopped".into();
    state.gate = None;
    state.queue.clear();
    state.activations.clear();
    log(
        &mut effects,
        at,
        "error",
        "You stopped the run. The worktree and branch are kept.",
    );
    Ok(effects)
}

/// A run found mid-turn, or between turns, when the app starts: that turn is
/// lost, so the run stops at a recoverable failure gate that keeps the rest
/// of the run (`interrupt` in TS).
pub fn interrupt(state: &mut EngineState, config: &Config) -> Vec<Effect> {
    if finished(state) {
        return vec![];
    }
    let mut effects = vec![];
    if state.running.is_some() {
        effects.extend(complete_step(
            state,
            config,
            Outcome::Failed {
                error: "The app closed while this stage ran".into(),
                no_retry: true,
                session_started: false,
            },
        ));
    }
    if state.status == "running" && state.gate.is_none() {
        let stage = Stage::ALL
            .into_iter()
            .find(|s| state.stages.get(s) == Some(&StageState::Running))
            .unwrap_or(Stage::Ship);
        open_failure(
            state,
            &mut effects,
            None,
            stage,
            "The app closed while the run was going".into(),
            "Retry to go on from where it was.".into(),
            false,
        );
    }
    effects
}

pub fn phone_label(setting: &str) -> &'static str {
    match setting {
        "none" => "None",
        "finish" => "Only when the run finishes or fails",
        _ => "Every gate, question and failure, and when it finishes",
    }
}

/// Whether a notification goes to the phone under the run's setting.
pub fn phone_wants(setting: &str, event: &str) -> bool {
    match setting {
        "none" => false,
        "finish" => event == "failure" || event == "finish",
        _ => true,
    }
}

/// One log line per change between two configs (`configChanges` in TS).
pub fn config_changes(before: &Config, after: &Config) -> Vec<String> {
    let mut out = vec![];
    for kind in ["grill", "acceptance", "plan", "ship"] {
        if before.gate(kind) != after.gate(kind) {
            out.push(format!(
                "Gate “{}” turned {}.",
                gate_label(kind),
                if after.gate(kind) { "on" } else { "off" }
            ));
        }
    }
    if before.agent_may_ask != after.agent_may_ask {
        out.push(format!(
            "“Let the agent stop and ask me” turned {}.",
            if after.agent_may_ask { "on" } else { "off" }
        ));
    }
    if before.phone != after.phone {
        out.push(format!(
            "Phone notifications set to {}.",
            phone_label(&after.phone)
        ));
    }
    for stage in Stage::ALL {
        if before.skipped(stage) != after.skipped(stage) {
            out.push(format!(
                "{} {}.",
                stage.label(),
                if after.skipped(stage) {
                    "set to Skip"
                } else {
                    "no longer skipped"
                }
            ));
        }
        let old = before.stage_models.get(&stage).cloned().unwrap_or_default();
        let new = after.stage_models.get(&stage).cloned().unwrap_or_default();
        if old != new {
            out.push(format!(
                "Model for {} set to {}.",
                stage.label(),
                if new.is_empty() {
                    "the run's model".to_string()
                } else {
                    new
                }
            ));
        }
    }
    if before.model.clone().unwrap_or_default() != after.model.clone().unwrap_or_default() {
        out.push(format!(
            "Model set to {}.",
            after
                .run_model()
                .unwrap_or_else(|| "the project default".into())
        ));
    }
    for event in &after.events {
        match before.events.iter().find(|e| e.id == event.id) {
            None => out.push(format!(
                "Event prompt {} added ({}).",
                event.id,
                when_label(&event.when)
            )),
            Some(old) if old.when != event.when || old.text != event.text => {
                out.push(format!("Event prompt {} changed.", event.id))
            }
            _ => {}
        }
    }
    for event in &before.events {
        if !after.events.iter().any(|e| e.id == event.id) {
            out.push(format!("Event prompt {} removed.", event.id));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok() -> Outcome {
        Outcome::Ok {
            answer: Some("Done.".into()),
        }
    }

    fn crash() -> Outcome {
        Outcome::Failed {
            error: "The run ended with exit code 1".into(),
            no_retry: false,
            session_started: true,
        }
    }

    fn all_off() -> Config {
        Config {
            idea: "Add a CONTRIBUTING.md".into(),
            name: "demo-run".into(),
            gates: Gates {
                grill: false,
                acceptance: false,
                plan: false,
                ship: false,
            },
            ..Config::default()
        }
    }

    fn event(id: &str, when: &str, text: &str) -> EventPrompt {
        EventPrompt {
            id: id.into(),
            when: when.into(),
            text: text.into(),
        }
    }

    /// Drives a run to its next wait, answering each spawn from `script`.
    /// advance, passing the Plan→Implement acceptance check as the runner
    /// does when the file is there.
    fn settle(state: &mut EngineState, config: &Config) -> Vec<Effect> {
        let mut effects = advance(state, config);
        while pending_acceptance_check(state) {
            effects.extend(resolve_acceptance_check(state, config, true));
            effects.extend(advance(state, config));
        }
        effects
    }

    fn drive(
        state: &mut EngineState,
        config: &Config,
        script: &dyn Fn(&Spawn, usize) -> Outcome,
    ) -> (Vec<Spawn>, Vec<Effect>) {
        drive_with(state, config, script, true)
    }

    fn drive_with(
        state: &mut EngineState,
        config: &Config,
        script: &dyn Fn(&Spawn, usize) -> Outcome,
        acceptance: bool,
    ) -> (Vec<Spawn>, Vec<Effect>) {
        let mut spawns = vec![];
        let mut effects = vec![];
        for _ in 0..100 {
            effects.extend(advance(state, config));
            if pending_acceptance_check(state) {
                effects.extend(resolve_acceptance_check(state, config, acceptance));
                continue;
            }
            let Some(spawn) = begin_step(state, config) else {
                return (spawns, effects);
            };
            let outcome = script(&spawn, spawns.len() + 1);
            spawns.push(spawn);
            // As the runner does: a turn that printed anything marks the
            // session started on arrival.
            if matches!(outcome, Outcome::Ok { .. } | Outcome::NeedsInput { .. }) {
                state.session_started = true;
            }
            effects.extend(complete_step(state, config, outcome));
        }
        panic!("did not settle")
    }

    fn names(spawns: &[Spawn]) -> Vec<String> {
        spawns
            .iter()
            .map(|s| {
                s.event_id
                    .clone()
                    .unwrap_or_else(|| s.stage.key().to_string())
            })
            .collect()
    }

    #[test]
    fn stages_run_in_order_in_one_session_and_skip_skips() {
        let mut config = all_off();
        config.skip.insert(Stage::Validate, true);
        config
            .events
            .push(event("after-v", "after:validate", "Note it."));
        let mut state = new_engine();
        let (spawns, effects) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(names(&spawns), ["grill", "plan", "implement", "review"]);
        assert_eq!(
            spawns.iter().map(|s| s.first).collect::<Vec<_>>(),
            [true, false, false, false]
        );
        assert!(spawns[0].prompt.contains("grill-me"));
        assert!(spawns[1].prompt.contains("after-grill"));
        assert!(spawns[2].prompt.contains("todo id in each commit message"));
        // The run's work lands on its branch as commits, one or more per todo (AT-6).
        assert!(spawns[2]
            .prompt
            .contains("Commit your work to this run's branch as you complete each todo"));
        assert!(spawns[3].prompt.contains("adversarial-review"));
        assert_eq!(state.status, "done");
        assert_eq!(state.stages[&Stage::Validate], StageState::Skipped);
        assert_eq!(state.stages[&Stage::Ship], StageState::Done);
        assert!(!effects
            .iter()
            .any(|e| matches!(e, Effect::Log { text, .. } if text.contains("after-v"))));
    }

    #[test]
    fn the_grill_gate_off_takes_every_recommendation_and_no_prompt_rules_on_pushing() {
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &all_off(), &|_, _| ok());
        assert!(spawns[0].prompt.contains("Blocking questions included"));
        assert!(spawns[0].prompt.contains("reco (auto)"));
        for spawn in &spawns {
            let lower = spawn.prompt.to_lowercase();
            assert!(
                !lower.contains("push")
                    && !lower.contains("deploy")
                    && !lower.contains("pull request"),
                "{}",
                spawn.prompt
            );
            assert!(!spawn
                .prompt
                .split(|c: char| !c.is_alphanumeric())
                .any(|w| w == "PR" || w == "PRs"));
        }
    }

    #[test]
    fn models_follow_the_stage_override() {
        let mut config = all_off();
        config.model = Some("claude-x".into());
        config.stage_models.insert(Stage::Review, "gpt-y".into());
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        let models: Vec<_> = spawns.iter().map(|s| s.model.clone().unwrap()).collect();
        assert_eq!(
            models,
            ["claude-x", "claude-x", "claude-x", "gpt-y", "claude-x"]
        );
        assert!(spawns[3].prompt.contains("other model family"));
    }

    #[test]
    fn gates_wait_and_approval_request_changes_and_stop_act_on_them() {
        let mut config = all_off();
        config.gates.acceptance = true;
        let mut state = new_engine();
        drive(&mut state, &config, &|_, _| ok());
        assert_eq!(state.gate.as_ref().unwrap().kind, "acceptance");
        assert_eq!(state.stages[&Stage::Plan], StageState::Waiting);
        assert_eq!(state.status, "waiting");
        request_changes(&mut state, &config, "Add a test for the empty state", None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(spawns.len(), 1);
        assert!(!spawns[0].first);
        assert!(spawns[0].prompt.contains("Add a test for the empty state"));
        assert_eq!(state.gate.as_ref().unwrap().kind, "acceptance");
        approve_gate(&mut state, &config, None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(names(&spawns), ["plan", "implement", "review", "validate"]);
        assert!(spawns[0].prompt.contains("approved the acceptance tests"));
        assert_eq!(state.status, "done");

        let mut grill = all_off();
        grill.gates.grill = true;
        let mut state = new_engine();
        let (_, effects) = drive(&mut state, &grill, &|_, _| ok());
        assert_eq!(state.gate.as_ref().unwrap().title, "Grill");
        assert!(effects
            .iter()
            .any(|e| matches!(e, Effect::Notify { event: "gate", .. })));
        stop_run(&mut state, None).unwrap();
        assert_eq!(state.status, "stopped");
        assert!(begin_step(&mut state, &grill).is_none());
        assert!(stop_run(&mut state, None).is_err());
    }

    #[test]
    fn questions_pause_or_become_assumptions() {
        let asks = |spawn: &Spawn, _: usize| {
            if spawn.stage == Stage::Implement && !spawn.prompt.contains("Reuse it") {
                Outcome::NeedsInput {
                    answer: "NEEDS INPUT: Reuse?".into(),
                    question: "Reuse?".into(),
                }
            } else {
                ok()
            }
        };
        let config = all_off();
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &asks);
        assert!(spawns[0].prompt.ends_with(ASK_ON_INSTRUCTION));
        assert_eq!(
            state.gate.as_ref().unwrap().question.as_deref(),
            Some("Reuse?")
        );
        answer_question(&mut state, &config, "Reuse it", None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &asks);
        assert_eq!(spawns[0].stage, Stage::Implement);
        assert!(spawns[0].prompt.contains("Reuse it"));
        assert_eq!(state.status, "done");

        let mut off = all_off();
        off.agent_may_ask = false;
        let mut state = new_engine();
        let (spawns, effects) = drive(&mut state, &off, &asks);
        assert!(spawns
            .iter()
            .all(|s| s.prompt.ends_with(ASK_OFF_INSTRUCTION)));
        assert!(ASK_OFF_INSTRUCTION.contains("decide and state your assumption"));
        assert_eq!(state.status, "done");
        assert!(effects.iter().any(|e| matches!(
            e,
            Effect::Log {
                entry: "assumption",
                ..
            }
        )));
    }

    #[test]
    fn a_crash_retries_once_then_fails_and_resume_carries_the_instructions() {
        let mut config = all_off();
        config
            .events
            .push(event("notify-fail", "run:fail", "Tell me it failed."));
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|s, _| {
            if s.stage == Stage::Implement {
                crash()
            } else {
                ok()
            }
        });
        assert_eq!(
            spawns
                .iter()
                .filter(|s| s.stage == Stage::Implement && s.kind == "turn")
                .count(),
            2
        );
        assert_eq!(state.status, "failed");
        assert_eq!(state.stages[&Stage::Implement], StageState::Failed);
        assert_eq!(
            spawns
                .iter()
                .filter(|s| s.event_id.as_deref() == Some("notify-fail"))
                .count(),
            1
        );
        resume_with_instructions(&mut state, &config, "Use the smaller fixture", None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert!(spawns[0].prompt.contains("Use the smaller fixture"));
        assert_eq!(state.status, "done");
    }

    #[test]
    fn a_kill_fails_the_stage_without_the_fail_prompts() {
        let mut config = all_off();
        config
            .events
            .push(event("notify-fail", "run:fail", "Tell me."));
        let mut state = new_engine();
        loop {
            settle(&mut state, &config);
            let spawn = begin_step(&mut state, &config).unwrap();
            if spawn.stage == Stage::Implement {
                break;
            }
            complete_step(&mut state, &config, ok());
        }
        complete_step(
            &mut state,
            &config,
            Outcome::Killed {
                session_started: false,
            },
        );
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert!(spawns.is_empty());
        let gate = state.gate.as_ref().unwrap();
        assert_eq!(gate.title, "You killed the Implement stage");
        assert_eq!(state.stages[&Stage::Implement], StageState::Failed);
        retry_stage(&mut state, &config, None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(spawns[0].stage, Stage::Implement);
    }

    #[test]
    fn review_failing_after_round_3_and_an_unreadable_answer_are_failures() {
        let mut state = new_engine();
        drive(&mut state, &all_off(), &|s, _| {
            if s.stage == Stage::Review {
                Outcome::Ok {
                    answer: Some("**REVIEW FAILED:** 1 finding open".into()),
                }
            } else {
                ok()
            }
        });
        let gate = state.gate.as_ref().unwrap();
        assert_eq!(gate.title, "Review still failing after round 3");
        assert_eq!(gate.text, "1 finding open");
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &all_off(), &|_, _| Outcome::Ok { answer: None });
        assert_eq!(spawns.len(), 1);
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");
    }

    #[test]
    fn event_prompts_run_on_their_triggers_and_chain() {
        let mut config = all_off();
        config.events = vec![
            event("draft-pr", "after:plan", "Create a draft PR."),
            event("push", "run:finish", "Push the branch."),
            event("apk", "event:push", "Build the APK."),
            event("notes", "after:implement", "Write notes."),
            event("notify-fail", "run:fail", "Tell me."),
        ];
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(
            names(&spawns),
            [
                "grill",
                "plan",
                "draft-pr",
                "implement",
                "notes",
                "review",
                "validate",
                "push",
                "apk"
            ]
        );
        assert!(spawns[8].prompt.starts_with("Build the APK."));
        // A finish prompt's failure is a failure gate (AT-13): the fail
        // prompts fire, the chain waits, and a retry runs the prompt then it.
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|s, _| {
            if s.event_id.as_deref() == Some("push") {
                crash()
            } else {
                ok()
            }
        });
        assert!(!names(&spawns).contains(&"apk".to_string()));
        assert_eq!(names(&spawns).last().unwrap(), "notify-fail");
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");
        assert_eq!(state.status, "failed");
        retry_stage(&mut state, &config, None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(names(&spawns), ["push", "apk"]);
        assert_eq!(state.status, "done");
        // An after-stage prompt's failure fires them; retry goes on in order.
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|s, _| {
            if s.event_id.as_deref() == Some("notes") {
                crash()
            } else {
                ok()
            }
        });
        assert_eq!(names(&spawns).last().unwrap(), "notify-fail");
        retry_stage(&mut state, &config, None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(
            names(&spawns),
            ["notes", "review", "validate", "push", "apk"]
        );
    }

    #[test]
    fn waiting_prompts_run_while_the_run_waits() {
        let mut config = all_off();
        config.gates.grill = true;
        config.events.push(event("ping", "run:wait", "Ping me."));
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(names(&spawns), ["grill", "ping"]);
        assert_eq!(state.gate.as_ref().unwrap().kind, "grill");
    }

    #[test]
    fn a_config_edit_mid_run_applies_to_what_has_not_started() {
        let mut config = all_off();
        config.gates.ship = true;
        let mut state = new_engine();
        loop {
            settle(&mut state, &config);
            let spawn = begin_step(&mut state, &config).unwrap();
            if spawn.stage == Stage::Implement {
                break;
            }
            complete_step(&mut state, &config, ok());
        }
        let mut edited = config.clone();
        edited.gates.ship = false;
        edited
            .events
            .push(event("review-note", "after:review", "Note the review."));
        assert_eq!(
            config_changes(&config, &edited),
            [
                "Gate “Before ship” turned off.",
                "Event prompt review-note added (after Review)."
            ]
        );
        complete_step(&mut state, &edited, ok());
        let (spawns, _) = drive(&mut state, &edited, &|_, _| ok());
        assert_eq!(names(&spawns), ["review", "review-note", "validate"]);
        assert_eq!(state.status, "done");
    }

    #[test]
    fn a_run_interrupted_by_a_restart_stops_at_a_failure_gate() {
        let config = all_off();
        let mut state = new_engine();
        settle(&mut state, &config);
        begin_step(&mut state, &config).unwrap();
        interrupt(&mut state, &config);
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");
        assert_eq!(state.stages[&Stage::Grill], StageState::Failed);
        // A run between turns too.
        let mut state = new_engine();
        interrupt(&mut state, &config);
        assert_eq!(state.status, "failed");
        // A waiting run stays waiting.
        let mut gated = all_off();
        gated.gates.grill = true;
        let mut state = new_engine();
        drive(&mut state, &gated, &|_, _| ok());
        interrupt(&mut state, &gated);
        assert_eq!(state.status, "waiting");
    }

    #[test]
    fn validation_mirrors_the_dialog() {
        assert_eq!(
            validate_events(&[event("a", "event:b", "x"), event("b", "event:a", "y")]),
            ["These event prompts chain in a cycle: a → b → a"]
        );
        assert_eq!(
            validate_events(&[event("", "run:finish", "x")]),
            ["Every event prompt needs an id."]
        );
        assert_eq!(
            validate_events(&[event("b", "run:finish", "x"), event("b", "run:fail", "y")]),
            ["The id b is used twice."]
        );
        assert_eq!(
            validate_events(&[event("a", "event:zzz", "x")]),
            ["a runs after zzz, which doesn't exist."]
        );
        assert_eq!(
            validate_events(&[event("a", "sometime", "x")]),
            ["Event prompt a has an unknown When."]
        );
        let mut config = all_off();
        assert!(validate_config(&config).is_empty());
        config.name = "Bad Name".into();
        assert_eq!(
            validate_config(&config),
            ["The name may only use lowercase letters, digits and dashes."]
        );
        assert!(phone_wants("every", "gate"));
        assert!(!phone_wants("finish", "gate"));
        assert!(phone_wants("finish", "failure"));
        assert!(!phone_wants("none", "finish"));
    }

    #[test]
    fn the_state_round_trips_as_the_ui_reads_it() {
        let config = all_off();
        let mut state = new_engine();
        settle(&mut state, &config);
        begin_step(&mut state, &config);
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["running"]["kind"], "turn");
        assert_eq!(json["running"]["attempt"], 1);
        assert_eq!(json["stages"]["grill"], "running");
        assert_eq!(json["sessionStarted"], false);
        let back: EngineState = serde_json::from_value(json).unwrap();
        assert_eq!(back, state);
        let parsed: Config = serde_json::from_value(serde_json::json!({
            "idea": "x", "name": "n", "model": null, "stageModels": {"review": "m"},
            "where": "folder", "gates": {"grill": true, "acceptance": false, "plan": false, "ship": true},
            "agentMayAsk": false, "phone": "none", "skip": {"validate": true},
            "events": [{"id": "a", "when": "run:finish", "text": "t"}]
        }))
        .unwrap();
        assert_eq!(parsed.where_kind, "folder");
        assert!(parsed.skipped(Stage::Validate));
        assert_eq!(parsed.stage_model(Stage::Review).as_deref(), Some("m"));
    }

    fn turn_until(state: &mut EngineState, config: &Config, until: &dyn Fn(&Spawn) -> bool) {
        loop {
            settle(state, config);
            let spawn = begin_step(state, config).unwrap();
            if until(&spawn) {
                return;
            }
            complete_step(state, config, ok());
        }
    }

    #[test]
    fn f1_ship_cannot_be_skipped_and_its_prompts_wait_for_the_gate() {
        let mut config = all_off();
        config.gates.ship = true;
        config.skip.insert(Stage::Ship, true);
        assert!(validate_config(&config)
            .iter()
            .any(|p| p.starts_with("Ship can't be skipped")));
        config.events.push(event("push", "run:finish", "Push."));
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(state.gate.as_ref().unwrap().kind, "ship");
        assert!(!names(&spawns).contains(&"push".to_string()));
        approve_gate(&mut state, &config, None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(names(&spawns), ["push"]);
        assert_eq!(state.stages[&Stage::Ship], StageState::Done);
    }

    #[test]
    fn f2_killing_a_waiting_prompt_keeps_the_gate_and_its_continuation() {
        let mut config = all_off();
        config.gates.grill = true;
        config.events.push(event("ping", "run:wait", "Ping."));
        let mut state = new_engine();
        turn_until(&mut state, &config, &|s| {
            s.event_id.as_deref() == Some("ping")
        });
        let gate = state.gate.as_ref().unwrap().id.clone();
        complete_step(
            &mut state,
            &config,
            Outcome::Killed {
                session_started: true,
            },
        );
        // An explicit kill is a failure gate keeping the grill gate (round 3, f5).
        let failure = state.gate.as_ref().unwrap();
        assert_eq!(failure.kind, "failure");
        assert_eq!(failure.previous.as_ref().unwrap().id, gate);
        let failure = failure.id.clone();
        retry_stage(&mut state, &config, Some(&failure)).unwrap();
        assert_eq!(state.gate.as_ref().unwrap().id, gate);
        assert_eq!(state.stages[&Stage::Grill], StageState::Waiting);
        drive(&mut state, &config, &|_, _| ok());
        approve_gate(&mut state, &config, Some(&gate)).unwrap();
        drive(&mut state, &config, &|_, _| ok());
        assert_eq!(state.status, "done");
    }

    #[test]
    fn f5_a_restart_during_a_report_prompt_after_approval_is_a_recoverable_failure() {
        let mut config = all_off();
        config.gates.grill = true;
        config.events.push(event("ping", "run:wait", "Ping."));
        let mut state = new_engine();
        settle(&mut state, &config);
        begin_step(&mut state, &config).unwrap();
        complete_step(&mut state, &config, ok());
        approve_gate(&mut state, &config, None).unwrap();
        settle(&mut state, &config);
        assert_eq!(
            begin_step(&mut state, &config).unwrap().event_id.as_deref(),
            Some("ping")
        );
        interrupt(&mut state, &config);
        assert_eq!(state.status, "failed");
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");
        retry_stage(&mut state, &config, None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(names(&spawns), ["plan", "implement", "review", "validate"]);
        assert_eq!(state.status, "done");
    }

    #[test]
    fn f6_event_prompt_questions_and_unreadable_answers() {
        let mut config = all_off();
        config.events = vec![
            event("notes", "after:implement", "Write notes."),
            event("more", "event:notes", "More."),
        ];
        let asks = |s: &Spawn, _: usize| {
            if s.event_id.as_deref() == Some("notes") && !s.prompt.contains("Short ones") {
                Outcome::NeedsInput {
                    answer: "NEEDS INPUT: How long?".into(),
                    question: "How long?".into(),
                }
            } else {
                ok()
            }
        };
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &asks);
        assert_eq!(state.gate.as_ref().unwrap().kind, "question");
        assert!(!names(&spawns).contains(&"more".to_string()));
        answer_question(&mut state, &config, "Short ones", None).unwrap();
        let (spawns, _) = drive(&mut state, &config, &asks);
        assert_eq!(names(&spawns), ["notes", "more", "review", "validate"]);
        assert!(spawns[0].prompt.contains("Write notes."));
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|s, _| {
            if s.event_id.as_deref() == Some("notes") {
                Outcome::Ok { answer: None }
            } else {
                ok()
            }
        });
        assert!(!names(&spawns).contains(&"more".to_string()));
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");
    }

    #[test]
    fn f7_a_started_turn_is_read_as_it_was_prompted_and_queued_prompts_follow_edits() {
        let mut config = all_off();
        config.gates.grill = true;
        let mut state = new_engine();
        settle(&mut state, &config);
        assert!(begin_step(&mut state, &config)
            .unwrap()
            .prompt
            .contains("Answer mode"));
        let mut edited = config.clone();
        edited.gates.grill = false;
        complete_step(&mut state, &edited, ok());
        assert_eq!(state.gate.as_ref().unwrap().kind, "grill");

        let mut off = all_off();
        off.agent_may_ask = false;
        let mut state = new_engine();
        advance(&mut state, &off);
        begin_step(&mut state, &off).unwrap();
        let mut on = off.clone();
        on.agent_may_ask = true;
        complete_step(
            &mut state,
            &on,
            Outcome::NeedsInput {
                answer: "NEEDS INPUT: x?".into(),
                question: "x?".into(),
            },
        );
        assert!(state.gate.is_none());

        let mut config = all_off();
        config.events = vec![
            event("a", "after:implement", "A."),
            event("b", "after:implement", "B."),
        ];
        let mut state = new_engine();
        turn_until(&mut state, &config, &|s| s.stage == Stage::Implement);
        complete_step(&mut state, &config, ok());
        let mut edited = all_off();
        edited.events = vec![
            event("c", "after:implement", "C."),
            event("b", "after:review", "B."),
            event("a", "after:implement", "A."),
        ];
        let (spawns, _) = drive(&mut state, &edited, &|_, _| ok());
        assert_eq!(names(&spawns), ["c", "a", "review", "b", "validate"]);
    }

    #[test]
    fn f8_a_stale_gate_action_is_refused() {
        let mut config = all_off();
        config.gates.grill = true;
        config.gates.acceptance = true;
        let mut state = new_engine();
        let (_, effects) = drive(&mut state, &config, &|_, _| ok());
        let grill = state.gate.as_ref().unwrap().id.clone();
        assert!(effects
            .iter()
            .any(|e| matches!(e, Effect::Notify { gate_id: Some(id), .. } if *id == grill)));
        approve_gate(&mut state, &config, Some(&grill)).unwrap();
        drive(&mut state, &config, &|_, _| ok());
        assert_eq!(state.gate.as_ref().unwrap().kind, "acceptance");
        assert_eq!(
            approve_gate(&mut state, &config, Some(&grill)).unwrap_err(),
            STALE_GATE
        );
        assert_eq!(stop_run(&mut state, Some(&grill)).unwrap_err(), STALE_GATE);
        let current = state.gate.as_ref().unwrap().id.clone();
        approve_gate(&mut state, &config, Some(&current)).unwrap();
    }

    #[test]
    fn f9_session_start_needs_positive_evidence() {
        let config = all_off();
        let mut state = new_engine();
        settle(&mut state, &config);
        begin_step(&mut state, &config).unwrap();
        complete_step(
            &mut state,
            &config,
            Outcome::Failed {
                error: "exit 1".into(),
                no_retry: false,
                session_started: false,
            },
        );
        settle(&mut state, &config);
        assert!(begin_step(&mut state, &config).unwrap().first);
        complete_step(
            &mut state,
            &config,
            Outcome::Killed {
                session_started: true,
            },
        );
        retry_stage(&mut state, &config, None).unwrap();
        settle(&mut state, &config);
        assert!(!begin_step(&mut state, &config).unwrap().first);
    }

    #[test]
    fn f12_planning_without_a_grill_works_from_the_idea_and_checks_acceptance() {
        let mut config = all_off();
        config.skip.insert(Stage::Grill, true);
        config.gates.acceptance = true;
        let mut state = new_engine();
        settle(&mut state, &config);
        let spawn = begin_step(&mut state, &config).unwrap();
        assert_eq!(spawn.stage, Stage::Plan);
        assert!(spawn.prompt.contains("there is no grill-me.md"));
        assert!(spawn.prompt.contains(&config.idea));
        assert!(needs_acceptance_check(&state, &config));
        let outcome = acceptance_guard(&state, &config, ok(), false);
        complete_step(&mut state, &config, outcome);
        let gate = state.gate.as_ref().unwrap();
        assert_eq!(gate.kind, "failure");
        assert!(gate.text.contains("acceptance.md"));
        retry_stage(&mut state, &config, None).unwrap();
        settle(&mut state, &config);
        begin_step(&mut state, &config).unwrap();
        let outcome = acceptance_guard(&state, &config, ok(), true);
        complete_step(&mut state, &config, outcome);
        assert_eq!(state.gate.as_ref().unwrap().kind, "acceptance");
    }

    // ── Review round 2 ──

    fn needs(question: &str) -> Outcome {
        Outcome::NeedsInput {
            answer: format!("NEEDS INPUT: {question}"),
            question: question.into(),
        }
    }

    /// Drives until `stop` picks the begun spawn; the run is left running it.
    fn until(state: &mut EngineState, config: &Config, stop: &dyn Fn(&Spawn) -> bool) -> Spawn {
        for _ in 0..50 {
            settle(state, config);
            let spawn = begin_step(state, config).expect("a turn");
            if stop(&spawn) {
                return spawn;
            }
            state.session_started = true;
            complete_step(state, config, ok());
        }
        panic!("not reached")
    }

    #[test]
    fn r2_f1_nothing_advances_while_a_turn_is_unresolved() {
        let config = all_off();
        let mut state = new_engine();
        until(&mut state, &config, &|s| s.stage == Stage::Validate);
        state.queue = vec![Step::Finish];
        assert!(advance(&mut state, &config).is_empty());
        assert_eq!(state.status, "running");
    }

    #[test]
    fn r2_f4_each_turn_has_its_own_execution_id() {
        let config = all_off();
        let mut state = new_engine();
        settle(&mut state, &config);
        begin_step(&mut state, &config).unwrap();
        let first = state.execution;
        assert!(check_execution(&state, first).is_ok());
        state.session_started = true;
        complete_step(&mut state, &config, ok());
        assert_eq!(check_execution(&state, first).unwrap_err(), STALE_EXECUTION);
        settle(&mut state, &config);
        begin_step(&mut state, &config).unwrap();
        assert_eq!(state.execution, first + 1);
        assert_eq!(check_execution(&state, first).unwrap_err(), STALE_EXECUTION);
    }

    #[test]
    fn r2_f7_an_answer_is_not_evidence_the_session_exists() {
        let config = all_off();
        let mut state = new_engine();
        settle(&mut state, &config);
        begin_step(&mut state, &config).unwrap();
        complete_step(&mut state, &config, ok());
        assert!(!state.session_started);
        settle(&mut state, &config);
        assert!(begin_step(&mut state, &config).unwrap().first);
    }

    #[test]
    fn r2_f8_event_questions_never_start_children() {
        // Asking off: the trigger's failure policy (a failure gate).
        let mut config = all_off();
        config.agent_may_ask = false;
        config.events = vec![
            event("notes", "after:implement", "N."),
            event("more", "event:notes", "M."),
        ];
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|s, _| {
            if s.event_id.as_deref() == Some("notes") {
                needs("Which?")
            } else {
                ok()
            }
        });
        assert!(!names(&spawns).contains(&"more".to_string()));
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");
        // A when-waiting prompt still queued after approval only reports.
        let mut config = all_off();
        config.gates.grill = true;
        config.events = vec![
            event("ping", "run:wait", "P."),
            event("pong", "event:ping", "Q."),
        ];
        let mut state = new_engine();
        until(&mut state, &config, &|s| s.stage == Stage::Grill);
        state.session_started = true;
        complete_step(&mut state, &config, ok());
        let gate = state.gate.as_ref().unwrap().id.clone();
        approve_gate(&mut state, &config, Some(&gate)).unwrap();
        let (spawns, effects) = drive(&mut state, &config, &|s, _| {
            if s.event_id.as_deref() == Some("ping") {
                needs("Hm?")
            } else {
                ok()
            }
        });
        assert!(!names(&spawns).contains(&"pong".to_string()));
        assert_eq!(state.status, "done");
        assert!(effects.iter().any(|e| matches!(e, Effect::Log { entry: "error", text, .. } if text.contains("“ping” failed"))));
        // Killed after approval: a failure gate without fail prompts (round 3, f5).
        let mut state = new_engine();
        until(&mut state, &config, &|s| s.stage == Stage::Grill);
        state.session_started = true;
        complete_step(&mut state, &config, ok());
        let gate = state.gate.as_ref().unwrap().id.clone();
        approve_gate(&mut state, &config, Some(&gate)).unwrap();
        settle(&mut state, &config);
        let spawn = begin_step(&mut state, &config).unwrap();
        assert_eq!(spawn.event_id.as_deref(), Some("ping"));
        complete_step(
            &mut state,
            &config,
            Outcome::Killed {
                session_started: true,
            },
        );
        let failure = state.gate.as_ref().unwrap();
        assert_eq!(failure.kind, "failure");
        assert!(failure.previous.is_none());
        let failure = failure.id.clone();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert!(spawns.is_empty());
        retry_stage(&mut state, &config, Some(&failure)).unwrap();
        drive(&mut state, &config, &|_, _| ok());
        assert_eq!(state.status, "done");
    }

    #[test]
    fn r2_f9_a_started_turn_keeps_its_gates_and_unstarted_prompts_follow_the_order() {
        let config = all_off();
        let mut state = new_engine();
        until(&mut state, &config, &|s| s.stage == Stage::Plan);
        let mut edited = config.clone();
        edited.gates.plan = true;
        edited.gates.acceptance = true;
        state.session_started = true;
        complete_step(&mut state, &edited, ok());
        assert!(state.gate.is_none());

        let mut config = all_off();
        config.events = vec![
            event("a", "after:implement", "A."),
            event("b", "after:implement", "B."),
            event("c", "after:implement", "C."),
        ];
        let mut state = new_engine();
        until(&mut state, &config, &|s| s.event_id.as_deref() == Some("a"));
        let mut edited = all_off();
        edited.events = vec![
            event("c", "after:implement", "C."),
            event("a", "after:implement", "A."),
            event("b", "after:implement", "B."),
            event("d", "after:implement", "D."),
        ];
        state.session_started = true;
        complete_step(&mut state, &config, ok());
        let (spawns, _) = drive(&mut state, &edited, &|_, _| ok());
        assert_eq!(names(&spawns), ["c", "b", "d", "review", "validate"]);
    }

    #[test]
    fn r2_f10_every_path_past_planning_checks_acceptance() {
        let mut ask_off = all_off();
        ask_off.agent_may_ask = false;
        ask_off.gates.acceptance = true;
        let mut state = new_engine();
        until(&mut state, &ask_off, &|s| s.stage == Stage::Plan);
        let outcome = acceptance_guard(&state, &ask_off, needs("x?"), false);
        complete_step(&mut state, &ask_off, outcome);
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");

        let gate_off = all_off();
        let mut state = new_engine();
        until(&mut state, &gate_off, &|s| s.stage == Stage::Plan);
        assert_eq!(acceptance_guard(&state, &gate_off, ok(), true), ok());
        let outcome = acceptance_guard(&state, &gate_off, ok(), false);
        complete_step(&mut state, &gate_off, outcome);
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");

        let mut ask_on = all_off();
        ask_on.gates.acceptance = true;
        let mut state = new_engine();
        until(&mut state, &ask_on, &|s| s.stage == Stage::Plan);
        assert_eq!(
            acceptance_guard(&state, &ask_on, needs("x?"), false),
            needs("x?")
        );
    }

    #[test]
    fn r2_f10_without_a_grill_planning_writes_the_files_without_after_grill() {
        let mut config = all_off();
        config.skip.insert(Stage::Grill, true);
        config.gates.acceptance = true;
        let mut state = new_engine();
        settle(&mut state, &config);
        let spawn = begin_step(&mut state, &config).unwrap();
        assert!(!spawn.prompt.contains("Use the after-grill skill"));
        assert!(spawn.prompt.contains("don't use the after-grill skill"));
        for file in ["spec.md", "acceptance.md", "plan.md", "SQL"] {
            assert!(spawn.prompt.contains(file), "{file}");
        }
        state.session_started = true;
        complete_step(&mut state, &config, ok());
        let gate = state.gate.as_ref().unwrap().id.clone();
        approve_gate(&mut state, &config, Some(&gate)).unwrap();
        settle(&mut state, &config);
        let rest = begin_step(&mut state, &config).unwrap();
        assert!(!rest.prompt.contains("after-grill"));
        assert!(rest.prompt.contains("plan.md"));
    }

    // ── Review round 3 ──

    #[test]
    fn r3_f1_a_ship_revision_comes_back_to_the_ship_gate() {
        let mut config = all_off();
        config.gates.ship = true;
        config.events.push(event("push", "run:finish", "Push."));
        let mut state = new_engine();
        drive(&mut state, &config, &|_, _| ok());
        let gate = state.gate.as_ref().unwrap().clone();
        assert_eq!(gate.kind, "ship");
        request_changes(&mut state, &config, "Tidy the README", Some(&gate.id)).unwrap();
        settle(&mut state, &config);
        let spawn = begin_step(&mut state, &config).unwrap();
        assert_eq!(spawn.stage, Stage::Ship);
        let mut edited = config.clone();
        edited.gates.ship = false;
        state.session_started = true;
        complete_step(&mut state, &edited, ok());
        assert_eq!(state.gate.as_ref().unwrap().kind, "ship");
        let (spawns, _) = drive(&mut state, &edited, &|_, _| ok());
        assert!(!names(&spawns).contains(&"push".to_string()));
    }

    #[test]
    fn r3_f2_a_prompt_runs_once_per_activation_across_its_chain() {
        let mut config = all_off();
        config.events = vec![
            event("a", "after:implement", "A."),
            event("b", "event:a", "B."),
        ];
        let mut state = new_engine();
        until(&mut state, &config, &|s| s.event_id.as_deref() == Some("a"));
        let mut edited = all_off();
        edited.events = vec![
            event("a", "event:b", "A."),
            event("b", "after:implement", "B."),
        ];
        state.session_started = true;
        complete_step(&mut state, &config, ok());
        let (spawns, _) = drive(&mut state, &edited, &|_, _| ok());
        assert_eq!(names(&spawns), ["b", "review", "validate"]);
    }

    #[test]
    fn r3_f5_killing_a_wait_prompt_keeps_the_gate_for_recovery() {
        let mut config = all_off();
        config.gates.grill = true;
        config.events = vec![
            event("ping", "run:wait", "P."),
            event("tell", "run:fail", "T."),
        ];
        let mut state = new_engine();
        until(&mut state, &config, &|s| {
            s.event_id.as_deref() == Some("ping")
        });
        let grill = state.gate.as_ref().unwrap().clone();
        complete_step(
            &mut state,
            &config,
            Outcome::Killed {
                session_started: true,
            },
        );
        let failure = state.gate.as_ref().unwrap().clone();
        assert_eq!(failure.kind, "failure");
        assert_eq!(
            failure.previous.as_deref().map(|g| g.id.as_str()),
            Some(grill.id.as_str())
        );
        assert_eq!(state.status, "failed");
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert!(spawns.is_empty(), "no fail prompts");
        resume_with_instructions(&mut state, &config, "Shorter", Some(&failure.id)).unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(names(&spawns), ["ping"]);
        let back = state.gate.as_ref().unwrap();
        assert_eq!(
            (back.id.as_str(), back.kind.as_str()),
            (grill.id.as_str(), "grill")
        );
        assert_eq!(back.continuation, grill.continuation);
        assert_eq!(state.status, "waiting");
    }

    #[test]
    fn r3_f8_acceptance_is_checked_again_before_implement_and_on_retry() {
        let mut config = all_off();
        config.events = vec![event("tidy", "after:plan", "Tidy.")];
        let mut state = new_engine();
        drive_with(&mut state, &config, &|_, _| ok(), false);
        let gate = state.gate.as_ref().unwrap().clone();
        assert_eq!((gate.kind.as_str(), gate.stage), ("failure", Stage::Plan));
        assert_eq!(state.stages[&Stage::Implement], StageState::NotStarted);
        let (spawns, _) = drive_with(&mut state, &config, &|_, _| ok(), false);
        assert!(spawns.is_empty());
        retry_stage(&mut state, &config, Some(&gate.id)).unwrap();
        let (spawns, _) = drive_with(&mut state, &config, &|_, _| ok(), true);
        assert_eq!(names(&spawns), ["implement", "review", "validate"]);
        assert_eq!(state.status, "done");
    }

    #[test]
    fn r3_f1_a_revision_that_asks_still_comes_back_to_its_gate() {
        let mut config = all_off();
        config.gates.ship = true;
        let mut state = new_engine();
        drive(&mut state, &config, &|_, _| ok());
        let gate = state.gate.as_ref().unwrap().id.clone();
        request_changes(&mut state, &config, "Tidy", Some(&gate)).unwrap();
        drive(&mut state, &config, &|_, _| Outcome::NeedsInput {
            answer: "NEEDS INPUT: Which?".into(),
            question: "Which?".into(),
        });
        let question = state.gate.as_ref().unwrap().id.clone();
        answer_question(&mut state, &config, "That one", Some(&question)).unwrap();
        config.gates.ship = false;
        drive(&mut state, &config, &|_, _| ok());
        assert_eq!(state.gate.as_ref().unwrap().kind, "ship");
    }
}
