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
    },
    Event {
        id: String,
        root: String,
        stage: Stage,
        report: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<u32>,
    },
    Enter {
        stage: Stage,
    },
    StageDone {
        stage: Stage,
    },
    Finish,
}

impl Step {
    pub fn stage(&self) -> Stage {
        match self {
            Step::Turn { stage, .. }
            | Step::Event { stage, .. }
            | Step::Enter { stage }
            | Step::StageDone { stage } => *stage,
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

    fn with_attempt(&self, value: Option<u32>) -> Step {
        let mut step = self.clone();
        if let Step::Turn { attempt, .. } | Step::Event { attempt, .. } = &mut step {
            *attempt = value;
        }
        step
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Gate {
    /// grill, acceptance, plan, ship, question or failure.
    pub kind: String,
    pub stage: Stage,
    pub phase: Phase,
    pub title: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_step: Option<Step>,
    pub continuation: Vec<Step>,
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
    pub session_started: bool,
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
    Killed,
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
    },
}

pub const ASK_ON_INSTRUCTION: &str = "(From Workstreams: this is an unattended feature run. If you need a decision or information from the user before you can go on, do not guess: stop, and begin your final reply with NEEDS INPUT: followed by your question. The run waits for their answer.)";
pub const ASK_OFF_INSTRUCTION: &str = "(From Workstreams: this is an unattended feature run and nobody answers questions during it. When you need a decision, decide and state your assumption in your reply, then continue.)";
pub const REVIEW_FAILED_MARKER: &str = "REVIEW FAILED:";

pub fn compose_prompt(body: &str, config: &Config) -> String {
    let suffix = if config.agent_may_ask {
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

/// The prompt of a stage's own turn (`stagePrompt` in TS).
pub fn stage_prompt(config: &Config, stage: Stage, phase: Phase) -> String {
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
        Stage::Plan if phase == Phase::Rest => format!(
            "{intro}\n\nThe user approved the acceptance tests: mark {dir}acceptance.md approved, then go on with the after-grill skill and write plan.md and its todos."
        ),
        Stage::Plan => format!(
            "{intro}\n\nStage: Spec · Acceptance · Plan. Use the after-grill skill on {dir}grill-me.md (when there is no grill, work from the idea: {}).\n\n{}",
            config.idea,
            if config.gates.acceptance {
                "Write spec.md and acceptance.md, then stop: the user reviews the acceptance tests in Acceptance Review, and the run goes on when they approve them."
            } else {
                "Nobody reviews the acceptance tests in this run: mark acceptance.md approved yourself and go on to write plan.md and its todos in this turn."
            }
        ),
        Stage::Implement => format!(
            "{intro}\n\nStage: Implement. Implement the plan in {dir}plan.md, todo by todo, following this repository's AGENTS.md. Include the todo id in each commit message."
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
    }
}

fn log(effects: &mut Vec<Effect>, stage: Stage, entry: &'static str, text: impl Into<String>) {
    effects.push(Effect::Log {
        stage,
        entry,
        text: text.into(),
    });
}

fn event_steps(config: &Config, when: &str, stage: Stage, report: bool, root: &str) -> Vec<Step> {
    config
        .events
        .iter()
        .filter(|e| e.when == when)
        .map(|e| Step::Event {
            id: e.id.clone(),
            root: root.to_string(),
            stage,
            report,
            prompt: None,
            attempt: None,
        })
        .collect()
}

fn prepend(state: &mut EngineState, steps: Vec<Step>) {
    let rest = std::mem::take(&mut state.queue);
    state.queue = steps;
    state.queue.extend(rest);
}

fn complete_stage(state: &mut EngineState, config: &Config, stage: Stage) {
    let mut steps = if matches!(
        stage,
        Stage::Plan | Stage::Implement | Stage::Review | Stage::Validate
    ) {
        let when = format!("after:{}", stage.key());
        event_steps(config, &when, stage, false, &when)
    } else {
        vec![]
    };
    steps.push(Step::StageDone { stage });
    prepend(state, steps);
}

fn ship_steps(state: &mut EngineState, config: &Config) {
    if state.stages.get(&Stage::Ship) != Some(&StageState::Skipped) {
        state.stages.insert(Stage::Ship, StageState::Running);
    }
    let mut steps = event_steps(config, "run:finish", Stage::Ship, false, "run:finish");
    steps.push(Step::Finish);
    prepend(state, steps);
}

fn open_gate(
    state: &mut EngineState,
    config: &Config,
    effects: &mut Vec<Effect>,
    kind: &str,
    stage: Stage,
    phase: Phase,
    question: Option<String>,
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
    let continuation = std::mem::take(&mut state.queue);
    state.gate = Some(Gate {
        kind: kind.to_string(),
        stage,
        phase,
        title: title.clone(),
        text: text.clone(),
        question: question.clone(),
        failed_step: None,
        continuation,
    });
    state.queue = event_steps(config, "run:wait", stage, true, "run:wait");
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
    });
}

fn open_failure(
    state: &mut EngineState,
    config: &Config,
    effects: &mut Vec<Effect>,
    step: &Step,
    title: String,
    text: String,
    fire_fail: bool,
) {
    let stage = step.stage();
    let phase = match step {
        Step::Turn { phase, .. } => *phase,
        _ => Phase::Main,
    };
    let continuation = std::mem::take(&mut state.queue);
    state.gate = Some(Gate {
        kind: "failure".into(),
        stage,
        phase,
        title: title.clone(),
        text: text.clone(),
        question: None,
        failed_step: Some(step.with_attempt(Some(0))),
        continuation,
    });
    state.queue = if fire_fail {
        event_steps(config, "run:fail", stage, true, "run:fail")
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
    });
}

fn after_phase(
    state: &mut EngineState,
    config: &Config,
    effects: &mut Vec<Effect>,
    step: &Step,
    answer: &str,
) {
    let Step::Turn { stage, phase, .. } = step else {
        return;
    };
    let (stage, phase) = (*stage, *phase);
    match stage {
        Stage::Grill => {
            if config.gates.grill {
                return open_gate(state, config, effects, "grill", stage, phase, None);
            }
            log(
                effects,
                stage,
                "gate",
                "Grill gate off: the agent took every recommendation (reco (auto)).",
            );
            complete_stage(state, config, stage)
        }
        Stage::Plan => {
            if phase == Phase::Main && config.gates.acceptance {
                return open_gate(state, config, effects, "acceptance", stage, phase, None);
            }
            if config.gates.plan {
                return open_gate(state, config, effects, "plan", stage, phase, None);
            }
            complete_stage(state, config, stage)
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
                    config,
                    effects,
                    step,
                    "Review still failing after round 3".into(),
                    findings,
                    true,
                );
            }
            complete_stage(state, config, stage)
        }
        Stage::Ship => {
            if config.gates.ship {
                return open_gate(state, config, effects, "ship", stage, phase, None);
            }
            ship_steps(state, config)
        }
        _ => complete_stage(state, config, stage),
    }
}

fn finished(state: &EngineState) -> bool {
    state.status == "stopped" || state.status == "done"
}

/// Applies every internal step at the front of the queue.
pub fn advance(state: &mut EngineState, config: &Config) -> Vec<Effect> {
    let mut effects = vec![];
    if finished(state) {
        return effects;
    }
    for _ in 0..1000 {
        let Some(front) = state.queue.first().cloned() else {
            break;
        };
        if let Step::Event { id, stage, .. } = &front {
            if !config.events.iter().any(|e| &e.id == id) {
                state.queue.remove(0);
                log(
                    &mut effects,
                    *stage,
                    "event",
                    format!("Event prompt {id} was removed from the config, so it didn't run."),
                );
                continue;
            }
        }
        if front.is_work() || state.gate.is_some() {
            break;
        }
        state.queue.remove(0);
        match front {
            Step::StageDone { stage } => {
                state.stages.insert(stage, StageState::Done);
                if let Some(next) = stage.next() {
                    prepend(state, vec![Step::Enter { stage: next }]);
                }
            }
            Step::Enter { stage: Stage::Ship } => {
                if config.skipped(Stage::Ship) {
                    state.stages.insert(Stage::Ship, StageState::Skipped);
                    log(&mut effects, Stage::Ship, "stage", "Skipped.");
                    ship_steps(state, config);
                } else if config.gates.ship {
                    open_gate(
                        state,
                        config,
                        &mut effects,
                        "ship",
                        Stage::Ship,
                        Phase::Main,
                        None,
                    );
                } else {
                    ship_steps(state, config);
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
                        }],
                    );
                }
            }
            Step::Finish => {
                if state.stages.get(&Stage::Ship) == Some(&StageState::Running) {
                    state.stages.insert(Stage::Ship, StageState::Done);
                }
                state.status = "done".into();
                log(&mut effects, Stage::Ship, "stage", "Run finished.");
                effects.push(Effect::Notify {
                    event: "finish",
                    stage: Stage::Ship,
                    title: "Finished".into(),
                    text: format!("The run “{}” finished.", config.name),
                });
            }
            Step::Turn { .. } | Step::Event { .. } => unreachable!(),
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
    state.running = Some(front.with_attempt(Some(front.attempt() + 1)));
    let first = !state.session_started;
    match front {
        Step::Turn {
            stage,
            phase,
            prompt,
            ..
        } => {
            let body = prompt.unwrap_or_else(|| stage_prompt(config, stage, phase));
            Some(Spawn {
                kind: "turn",
                stage,
                event_id: None,
                prompt: compose_prompt(&body, config),
                model: config.stage_model(stage),
                first,
            })
        }
        Step::Event {
            id, stage, prompt, ..
        } => {
            let text = config
                .events
                .iter()
                .find(|e| e.id == id)
                .map(|e| e.text.clone())
                .unwrap_or_default();
            Some(Spawn {
                kind: "event",
                stage,
                event_id: Some(id),
                prompt: compose_prompt(&prompt.unwrap_or(text), config),
                model: config.run_model(),
                first,
            })
        }
        _ => None,
    }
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
        Outcome::Killed => {}
        Outcome::Failed {
            session_started, ..
        } => state.session_started |= *session_started,
        _ => state.session_started = true,
    }
    let stage = step.stage();
    if outcome == Outcome::Killed {
        log(&mut effects, stage, "error", "You killed the stage.");
        open_failure(
            state,
            config,
            &mut effects,
            &step,
            format!("You killed the {} stage", stage.label()),
            "Its process was stopped. Retry it, resume with instructions, or stop the run.".into(),
            false,
        );
        return effects;
    }
    if let Step::Event {
        id, root, report, ..
    } = &step
    {
        if let Outcome::Failed { error, .. } = &outcome {
            if *report {
                log(
                    &mut effects,
                    stage,
                    "error",
                    format!("Event prompt “{id}” failed: {error}. Nothing chained to it runs."),
                );
            } else {
                let fire_fail = root != "run:finish" && root != "run:fail";
                open_failure(
                    state,
                    config,
                    &mut effects,
                    &step,
                    format!("Event prompt “{id}” failed"),
                    format!("{error}. Nothing chained to it runs."),
                    fire_fail,
                );
            }
            return effects;
        }
        log(
            &mut effects,
            stage,
            "event",
            format!("→ Event prompt “{id}” done."),
        );
        let when = format!("event:{id}");
        let children = event_steps(config, &when, stage, *report, root);
        prepend(state, children);
        return effects;
    }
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
                prepend(state, vec![step]);
                return effects;
            }
            open_failure(
                state,
                config,
                &mut effects,
                &step,
                format!("The {} stage failed", stage.label()),
                error,
                true,
            );
        }
        Outcome::NeedsInput { answer, question } => {
            if config.agent_may_ask {
                let phase = match &step {
                    Step::Turn { phase, .. } => *phase,
                    _ => Phase::Main,
                };
                open_gate(
                    state,
                    config,
                    &mut effects,
                    "question",
                    stage,
                    phase,
                    Some(question),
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
                config,
                &mut effects,
                &step,
                format!("The {} stage failed", stage.label()),
                "It ended without an answer that could be read.".into(),
                true,
            ),
        },
        Outcome::Killed => {}
    }
    effects
}

/// Closes the open gate when it is one of `kinds`; the gate's queue goes on
/// after any report prompts still waiting.
fn resolve_gate(state: &mut EngineState, kinds: &[&str], what: &str) -> Result<Gate, String> {
    let gate = state
        .gate
        .as_ref()
        .filter(|g| kinds.contains(&g.kind.as_str()))
        .cloned()
        .ok_or_else(|| format!("The run isn't waiting {what}."))?;
    state.gate = None;
    state.status = "running".into();
    state.stages.insert(gate.stage, StageState::Running);
    Ok(gate)
}

/// Puts `steps`, then the gate's continuation, after the report prompts.
fn resume_with(state: &mut EngineState, gate: Gate, steps: Vec<Step>) {
    state.queue.extend(steps);
    state.queue.extend(gate.continuation);
}

const APPROVABLE: [&str; 4] = ["grill", "acceptance", "plan", "ship"];

pub fn approve_gate(state: &mut EngineState, config: &Config) -> Result<Vec<Effect>, String> {
    let gate = resolve_gate(state, &APPROVABLE, "at a gate")?;
    let mut effects = vec![];
    log(
        &mut effects,
        gate.stage,
        "gate",
        format!("You approved: {}.", gate.title),
    );
    let reports = std::mem::take(&mut state.queue);
    match gate.kind.as_str() {
        "grill" => complete_stage(state, config, Stage::Grill),
        "acceptance" => state.queue.push(Step::Turn {
            stage: Stage::Plan,
            phase: Phase::Rest,
            prompt: None,
            attempt: None,
        }),
        "plan" => complete_stage(state, config, Stage::Plan),
        _ => ship_steps(state, config),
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
) -> Result<Vec<Effect>, String> {
    if text.trim().is_empty() {
        return Err("Say what should change.".into());
    }
    let gate = resolve_gate(state, &APPROVABLE, "at a gate")?;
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
    };
    resume_with(state, gate, vec![step]);
    Ok(effects)
}

pub fn answer_question(
    state: &mut EngineState,
    _config: &Config,
    text: &str,
) -> Result<Vec<Effect>, String> {
    if text.trim().is_empty() {
        return Err("Write an answer.".into());
    }
    let gate = resolve_gate(state, &["question"], "for an answer")?;
    let mut effects = vec![];
    log(
        &mut effects,
        gate.stage,
        "gate",
        format!("You replied: “{text}”"),
    );
    let step = Step::Turn {
        stage: gate.stage,
        phase: gate.phase,
        prompt: Some(reply_prompt(text, gate.stage)),
        attempt: None,
    };
    resume_with(state, gate, vec![step]);
    Ok(effects)
}

pub fn retry_stage(state: &mut EngineState, _config: &Config) -> Result<Vec<Effect>, String> {
    let gate = resolve_gate(state, &["failure"], "at a failure")?;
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
) -> Result<Vec<Effect>, String> {
    if text.trim().is_empty() {
        return Err("Write the instructions.".into());
    }
    let gate = resolve_gate(state, &["failure"], "at a failure")?;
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
            ..
        }) => vec![Step::Turn {
            stage,
            phase,
            prompt: Some(resume_prompt(text, stage)),
            attempt,
        }],
        Some(Step::Event {
            id,
            root,
            stage,
            report,
            attempt,
            ..
        }) => {
            let original = config
                .events
                .iter()
                .find(|e| e.id == id)
                .map(|e| e.text.clone())
                .unwrap_or_default();
            vec![Step::Event {
                id,
                root,
                stage,
                report,
                prompt: Some(format!("The user's instructions: {text}\n\n{original}")),
                attempt,
            }]
        }
        _ => vec![],
    };
    resume_with(state, gate, step);
    Ok(effects)
}

pub fn stop_run(state: &mut EngineState) -> Result<Vec<Effect>, String> {
    if finished(state) {
        return Err(format!("The run is already {}.", state.status));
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
    log(
        &mut effects,
        at,
        "error",
        "You stopped the run. The worktree and branch are kept.",
    );
    Ok(effects)
}

/// A run found mid-turn when the app starts: that turn is lost, so the run
/// stops at a failure gate (restart safety).
pub fn interrupt(state: &mut EngineState, config: &Config) -> Vec<Effect> {
    if finished(state) {
        return vec![];
    }
    let mut effects = vec![];
    if state.running.is_none() {
        if state.status != "running" {
            return effects;
        }
        effects.extend(advance(state, config));
        if begin_step(state, config).is_none() {
            return effects;
        }
    }
    effects.extend(complete_step(
        state,
        config,
        Outcome::Failed {
            error: "The app closed while this stage ran".into(),
            no_retry: true,
            session_started: false,
        },
    ));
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
    fn drive(
        state: &mut EngineState,
        config: &Config,
        script: &dyn Fn(&Spawn, usize) -> Outcome,
    ) -> (Vec<Spawn>, Vec<Effect>) {
        let mut spawns = vec![];
        let mut effects = vec![];
        for _ in 0..100 {
            effects.extend(advance(state, config));
            let Some(spawn) = begin_step(state, config) else {
                return (spawns, effects);
            };
            let outcome = script(&spawn, spawns.len() + 1);
            spawns.push(spawn);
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
        request_changes(&mut state, &config, "Add a test for the empty state").unwrap();
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert_eq!(spawns.len(), 1);
        assert!(!spawns[0].first);
        assert!(spawns[0].prompt.contains("Add a test for the empty state"));
        assert_eq!(state.gate.as_ref().unwrap().kind, "acceptance");
        approve_gate(&mut state, &config).unwrap();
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
        stop_run(&mut state).unwrap();
        assert_eq!(state.status, "stopped");
        assert!(begin_step(&mut state, &grill).is_none());
        assert!(stop_run(&mut state).is_err());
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
        answer_question(&mut state, &config, "Reuse it").unwrap();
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
        resume_with_instructions(&mut state, &config, "Use the smaller fixture").unwrap();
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
            advance(&mut state, &config);
            let spawn = begin_step(&mut state, &config).unwrap();
            if spawn.stage == Stage::Implement {
                break;
            }
            complete_step(&mut state, &config, ok());
        }
        complete_step(&mut state, &config, Outcome::Killed);
        let (spawns, _) = drive(&mut state, &config, &|_, _| ok());
        assert!(spawns.is_empty());
        let gate = state.gate.as_ref().unwrap();
        assert_eq!(gate.title, "You killed the Implement stage");
        assert_eq!(state.stages[&Stage::Implement], StageState::Failed);
        retry_stage(&mut state, &config).unwrap();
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
        // A finish prompt's failure: a failure gate, no chain, no fail prompts.
        let mut state = new_engine();
        let (spawns, _) = drive(&mut state, &config, &|s, _| {
            if s.event_id.as_deref() == Some("push") {
                crash()
            } else {
                ok()
            }
        });
        assert!(!names(&spawns).contains(&"apk".to_string()));
        assert!(!names(&spawns).contains(&"notify-fail".to_string()));
        assert_eq!(state.gate.as_ref().unwrap().kind, "failure");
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
        retry_stage(&mut state, &config).unwrap();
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
            advance(&mut state, &config);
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
        advance(&mut state, &config);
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
        advance(&mut state, &config);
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
}
