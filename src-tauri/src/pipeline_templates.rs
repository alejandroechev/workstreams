//! Pipeline templates (ADR 064): the built-ins shared with the frontend
//! (`src/domain/pipeline-templates.json`), YAML files in
//! `~/.workstreams/pipelines/`, a run's config, and their validation. The same
//! rules as `src/domain/pipelines.ts`.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

const BUILTINS: &str = include_str!("../../src/domain/pipeline-templates.json");

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EventPrompt {
    pub id: String,
    pub when: String,
    pub text: String,
}

/// Where an event comes from (the native pollers).
/// A mute with no end (9999-12-31): safe as a JavaScript number, unlike `i64::MAX`.
pub const FOREVER: i64 = 253_402_300_799_999;

pub const EVENT_SOURCES: [&str; 3] = ["sync_problem", "pr_event", "ado_run_failed"];
/// The events a user can pick for a template without a trigger. Not
/// `sync_problem`: the sync server is checked with the key its own template
/// asks for (`sync_monitor::thread`).
pub const EVENT_CHOICES: [&str; 2] = ["pr_event", "ado_run_failed"];
pub const PICK_EVENT: &str = "Choose the event that starts it, and what to watch.";
pub const NOTIFY_WHENS: [&str; 3] = ["always", "never", "marker"];
pub const NOTIFY_LEVELS: [&str; 3] = ["info", "needs-you", "failure"];

pub fn event_source_label(source: &str) -> &'static str {
    match source {
        "sync_problem" => "a sync server problem",
        "pr_event" => "a pull request event",
        "ado_run_failed" => "a failed Azure DevOps pipeline run",
        _ => "an event",
    }
}

/// A template's "On an event" trigger: the source, and what it watches (a
/// template string over the inputs).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TemplateTrigger {
    pub event: String,
    pub subject: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InputOption {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TemplateInput {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiline: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<InputOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    /// text, project (one of the app's repositories, by id) or schedule (a
    /// failure report's: `4h`, `2d@09:00`, `weekly:mon,thu@09:00`, ADR 047).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
    /// May be left empty; the form asks for the others before it starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
}

/// A step: a prompt turn or a gate. One struct with the fields of both, so a
/// file's mistakes come back as messages naming the field rather than as a
/// parse error.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TemplateStep {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unattended: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    /// Its prompt opens by asking for it, unless it names it already.
    pub skill: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub may_ask: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retries: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fail_marker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub produces: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<String>,
    /// `<input id>=<value>`: runs only when that input has that value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_input: Option<String>,
    /// always, never or marker: when a prompt step posts its answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_marker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet_marker: Option<String>,
    /// info, needs-you or failure: the Inbox level of its notices.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    /// A Notify step with `inbox: false` goes to the phone only: its events'
    /// source keeps their Inbox entries itself (the PR inbox's Pull requests).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbox: Option<bool>,
    /// `triage`: a prompt step's notice is the Inbox's triage entry (Issue
    /// found or Triage inconclusive, with Fix in a new workstream and Open
    /// thread) instead of a message (ADO pipeline watch threads).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
}

impl TemplateStep {
    pub fn is_gate(&self) -> bool {
        self.kind == "gate"
    }
    pub fn is_prompt(&self) -> bool {
        self.kind == "prompt"
    }
    pub fn is_notify(&self) -> bool {
        self.kind == "notify"
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PipelineTemplate {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub inputs: Vec<TemplateInput>,
    #[serde(default)]
    pub steps: Vec<TemplateStep>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<EventPrompt>,
    /// The topic a workstream started from it goes to (created when missing).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<TemplateTrigger>,
    /// A new thread's phone notices (none, finish or every); default every.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl PipelineTemplate {
    pub fn step(&self, id: &str) -> Option<&TemplateStep> {
        self.steps.iter().find(|s| s.id == id)
    }
    /// The input marked main, else the first, unless it is marked `main: false`.
    pub fn main_input(&self) -> Option<&TemplateInput> {
        self.inputs
            .iter()
            .find(|i| i.main == Some(true))
            .or_else(|| self.inputs.first().filter(|i| i.main != Some(false)))
    }
}

/// What a thread subscribes to: events of this source about this subject.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventTrigger {
    pub source: String,
    pub subject: String,
}

/// Per-thread limits on event-triggered runs (`Limits` in TS).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Limits {
    #[serde(rename = "cap24h")]
    pub cap_24h: i64,
    pub timeout_minutes: i64,
    pub keep_runs: i64,
}

/// The automatic triages ADR 047 allowed in any rolling 24 hours.
pub const DEFAULT_CAP: i64 = 10;

/// Today's triage limits (ADR 047's cap, periodic_runner::RUN_TIMEOUT_MS).
impl Default for Limits {
    fn default() -> Self {
        Limits {
            cap_24h: DEFAULT_CAP,
            timeout_minutes: (crate::periodic_runner::RUN_TIMEOUT_MS / 60_000) as i64,
            keep_runs: 10,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepNotify {
    pub when: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet: Option<String>,
}

/// One event a run handles (a `monitor_events` row).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchEvent {
    pub id: i64,
    pub source: String,
    pub subject: String,
    pub dedup_key: String,
    pub title: String,
    #[serde(default)]
    pub payload: serde_json::Value,
    pub at: i64,
}

/// A template as listed: valid, or with why it can't start (`TemplateEntry` in TS).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateEntry {
    pub id: String,
    pub name: String,
    pub builtin: bool,
    pub path: Option<String>,
    pub template: Option<PipelineTemplate>,
    pub errors: Vec<String>,
}

/// One run's settings (`PipelineConfig` in TS).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub template: PipelineTemplate,
    #[serde(default)]
    pub inputs: BTreeMap<String, String>,
    pub name: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub step_models: BTreeMap<String, String>,
    #[serde(default)]
    pub skip: BTreeMap<String, bool>,
    pub agent_may_ask: bool,
    /// none, finish or every.
    pub phone: String,
    #[serde(default)]
    pub events: Vec<EventPrompt>,
    /// "On an event": what it watches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<EventTrigger>,
    /// None: the defaults, when it runs on events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
    /// Per step, overriding the template's notify-when.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub step_notify: BTreeMap<String, StepNotify>,
    /// A run's events (set when it starts; not part of the saved settings).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub batch: Vec<BatchEvent>,
    /// A monitor thread's mutes: an event kind (its payload's `kind`, up to a
    /// `:`) → muted until (ms since the epoch). A muted event isn't delivered.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub mutes: BTreeMap<String, i64>,
    /// A monitor thread's thresholds, read by its source (the sync server's
    /// rules); empty means the source's defaults.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub thresholds: BTreeMap<String, f64>,
}

impl Config {
    pub fn new(template: PipelineTemplate, given: BTreeMap<String, String>) -> Config {
        let mut inputs = given;
        for input in &template.inputs {
            if let Some(default) = &input.default {
                if inputs.get(&input.id).is_none_or(|v| v.trim().is_empty()) {
                    inputs.insert(input.id.clone(), default.clone());
                }
            }
        }
        let main = template
            .main_input()
            .and_then(|i| inputs.get(&i.id))
            .filter(|v| !v.is_empty())
            .cloned()
            .unwrap_or_else(|| template.name.clone());
        let trigger = template.trigger.as_ref().map(|t| EventTrigger {
            source: t.event.clone(),
            subject: event_subject(&template, &inputs).unwrap_or_default(),
        });
        let phone = template.phone.clone().unwrap_or_else(|| "every".into());
        Config {
            events: template.events.clone(),
            name: derive_name(&main),
            template,
            inputs,
            model: None,
            step_models: BTreeMap::new(),
            skip: BTreeMap::new(),
            agent_may_ask: true,
            phone,
            trigger,
            limits: None,
            step_notify: BTreeMap::new(),
            batch: vec![],
            mutes: BTreeMap::new(),
            thresholds: BTreeMap::new(),
        }
    }

    /// These settings with some inputs changed, for the same template chosen
    /// again; for another template, that one's defaults. The name follows a
    /// new main input (a new idea is a new feature folder).
    pub fn restarted(&self, template: PipelineTemplate, given: BTreeMap<String, String>) -> Config {
        if self.template.id != template.id {
            return Config::new(template, given);
        }
        let mut inputs = self.inputs.clone();
        inputs.extend(given);
        let fresh = Config::new(template, inputs);
        let main = |c: &Config| {
            c.template
                .main_input()
                .and_then(|i| c.inputs.get(&i.id).cloned())
        };
        Config {
            name: if main(self) == main(&fresh) {
                self.name.clone()
            } else {
                fresh.name
            },
            // An event picked for the template stays picked.
            trigger: fresh.trigger.or_else(|| {
                let own = fresh.template.trigger.is_some();
                self.trigger.clone().filter(|_| !own)
            }),
            template: fresh.template,
            inputs: fresh.inputs,
            batch: vec![],
            ..self.clone()
        }
    }

    /// These settings running on events or not (`withEvent` in TS): on the
    /// template's own event, else the one picked, else the one they had.
    pub fn on_event(
        mut self,
        on_event: bool,
        picked: Option<EventTrigger>,
    ) -> Result<Config, String> {
        let own = self.template.trigger.as_ref().map(|t| t.event.clone());
        if picked.is_some() && !on_event {
            return Err("An event starts it only when it runs on an event.".into());
        }
        if picked.is_some() && own.is_some() {
            return Err(
                "This template has its own event: set what it watches in its inputs.".into(),
            );
        }
        self.trigger = match own {
            _ if !on_event => None,
            Some(source) => Some(EventTrigger {
                source,
                subject: event_subject(&self.template, &self.inputs).unwrap_or_default(),
            }),
            None => match picked {
                Some(t) => Some(EventTrigger {
                    subject: normalize_subject(&t.source, &t.subject),
                    source: t.source,
                }),
                None => Some(self.trigger.take().ok_or(PICK_EVENT)?),
            },
        };
        Ok(self)
    }

    /// An input as an event's source reads it (an ADO pipeline's `mode`, a
    /// repository's `watch`). An event picked for a template reads none: its
    /// inputs are its own, whatever their ids.
    pub fn source_input(&self, id: &str) -> Option<&str> {
        self.template.trigger.as_ref()?;
        self.inputs.get(id).map(String::as_str)
    }

    /// Whether events of `kind` are muted at `at`. A mute covers its kind and
    /// every kind under it, part by part, whatever the case: `doc_size` covers
    /// `doc_size:abc`, `vote` every vote, `vote:Ana` Ana's votes.
    pub fn muted(&self, kind: &str, at: i64) -> bool {
        let kind = kind.to_lowercase();
        self.mutes.iter().any(|(key, until)| {
            let key = key.to_lowercase();
            *until > at
                && (kind == key
                    || kind
                        .strip_prefix(&key)
                        .is_some_and(|rest| rest.starts_with(':')))
        })
    }

    /// Takes back a secret input's value where it came back masked (an agent
    /// read the settings with `pipeline.get` and wrote them back).
    pub fn restore_secrets(&mut self, from: &Config) {
        for input in self
            .template
            .inputs
            .iter()
            .filter(|i| i.secret == Some(true))
        {
            if self.inputs.get(&input.id).map(String::as_str) == Some(SECRET_MASK) {
                match from.inputs.get(&input.id) {
                    Some(old) => self.inputs.insert(input.id.clone(), old.clone()),
                    None => self.inputs.remove(&input.id),
                };
            }
        }
    }

    /// The settings as saved: the trigger's subject follows the inputs, and a
    /// run's events stay with the run (`normalizeConfig` in TS).
    pub fn normalized(&self) -> Config {
        let mut next = self.clone();
        next.batch.clear();
        if let Some(trigger) = next.trigger.as_mut() {
            trigger.subject = event_subject(&self.template, &self.inputs)
                .unwrap_or_else(|| normalize_subject(&trigger.source, &trigger.subject));
        }
        next
    }

    /// The limits that apply: its own, the defaults when it runs on events, else none.
    pub fn limits_in_force(&self) -> Option<Limits> {
        match (&self.limits, &self.trigger) {
            (Some(limits), _) => Some(limits.clone()),
            (None, Some(_)) => Some(Limits::default()),
            _ => None,
        }
    }

    /// A step's notify-when: the run's override, else the template's.
    pub fn step_notify(&self, step: &TemplateStep) -> Option<StepNotify> {
        if let Some(own) = self.step_notify.get(&step.id) {
            return Some(own.clone());
        }
        if !step.is_prompt() {
            return None;
        }
        step.notify.as_ref().map(|when| StepNotify {
            when: when.clone(),
            marker: step.notify_marker.clone(),
            quiet: step.quiet_marker.clone(),
        })
    }

    /// Whether the steps post their own notices, so the run's end posts nothing.
    pub fn quiet_finish(&self) -> bool {
        self.template
            .steps
            .iter()
            .any(|s| s.is_notify() || self.step_notify(s).is_some())
    }

    /// Whether a step's `when_input` holds.
    pub fn input_holds(&self, step: &TemplateStep) -> bool {
        let Some(rule) = &step.when_input else {
            return true;
        };
        let (id, value) = rule.split_once('=').unwrap_or((rule.as_str(), ""));
        self.inputs.get(id).map(String::as_str).unwrap_or("") == value
    }

    /// Whether a run would go through this step: not skipped, and what it
    /// depends on holds.
    pub fn runs(&self, step: &TemplateStep) -> bool {
        !self.is_skipped(step) && self.input_holds(step)
    }

    /// Why no step would run though one isn't skipped (every step left on is
    /// ruled out by an input), and what would change that (`noStepRuns` in TS).
    pub fn no_step_runs(&self) -> Option<String> {
        let steps = &self.template.steps;
        if steps.iter().any(|s| self.runs(s)) || steps.iter().all(|s| self.is_skipped(s)) {
            return None;
        }
        let mut ways: Vec<String> = steps
            .iter()
            .filter(|s| self.is_skipped(s) && self.input_holds(s))
            .map(|s| format!("turn on “{}”", s.label))
            .collect();
        for step in steps.iter().filter(|s| !self.is_skipped(s)) {
            let Some((id, value)) = step.when_input.as_deref().and_then(|r| r.split_once('='))
            else {
                continue;
            };
            let input = self.template.inputs.iter().find(|i| i.id == id);
            let label = input.map_or(id, |i| i.label.as_str());
            let value = input
                .and_then(|i| i.options.as_ref())
                .and_then(|o| o.iter().find(|o| o.value == value))
                .map_or(value, |o| o.label.as_str());
            ways.push(format!("set “{label}” to “{value}”"));
        }
        Some(format!(
            "No step would run with these settings: {}.",
            ways.join(", or ")
        ))
    }

    /// Settings saved before [`Config::no_step_runs`] was refused: the step
    /// left on runs, by the input that ruled it out (never one you skipped).
    pub fn mended(mut self) -> Config {
        if self.no_step_runs().is_some() {
            let rule = self
                .template
                .steps
                .iter()
                .find(|s| !self.is_skipped(s))
                .and_then(|s| s.when_input.as_deref())
                .and_then(|r| r.split_once('='))
                .map(|(id, value)| (id.to_string(), value.to_string()));
            if let Some((id, value)) = rule {
                self.inputs.insert(id, value);
            }
        }
        self
    }

    pub fn step(&self, id: &str) -> Option<&TemplateStep> {
        self.template.step(id)
    }

    pub fn order(&self) -> Vec<String> {
        self.template.steps.iter().map(|s| s.id.clone()).collect()
    }

    pub fn label(&self, id: &str) -> String {
        self.step(id)
            .map(|s| s.label.clone())
            .unwrap_or_else(|| id.to_string())
    }

    pub fn is_skipped(&self, step: &TemplateStep) -> bool {
        self.skip
            .get(&step.id)
            .copied()
            .unwrap_or(step.skip.unwrap_or(false))
    }

    pub fn run_model(&self) -> Option<String> {
        self.model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_string)
    }

    pub fn step_model(&self, step: &TemplateStep) -> Option<String> {
        let own = |m: Option<&String>| m.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
        own(self.step_models.get(&step.id))
            .or_else(|| {
                if step.is_prompt() {
                    own(step.model.as_ref())
                } else {
                    None
                }
            })
            .or_else(|| self.run_model())
    }
}

/// What a secret input's value reads as outside the app.
pub const SECRET_MASK: &str = "••••••";

/// Hides every secret input's value in a JSON document (any pipeline config
/// in it: settings, runs), so the agent CLI never shows a key.
pub fn mask_secrets(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            let secret: Vec<String> = map
                .get("template")
                .and_then(|t| t.get("inputs"))
                .and_then(|i| i.as_array())
                .map(|inputs| {
                    inputs
                        .iter()
                        .filter(|i| i.get("secret").and_then(|s| s.as_bool()) == Some(true))
                        .filter_map(|i| i.get("id").and_then(|id| id.as_str()).map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            if let Some(serde_json::Value::Object(inputs)) = map.get_mut("inputs") {
                for id in &secret {
                    if let Some(v) = inputs.get_mut(id) {
                        if v.as_str().is_some_and(|s| !s.is_empty()) {
                            *v = serde_json::Value::String(SECRET_MASK.into());
                        }
                    }
                }
            }
            for child in map.values_mut() {
                mask_secrets(child);
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(mask_secrets),
        _ => {}
    }
}

pub fn builtins() -> Vec<PipelineTemplate> {
    #[derive(Deserialize)]
    struct File {
        templates: Vec<PipelineTemplate>,
    }
    let file: File = serde_json::from_str(BUILTINS).expect("the built-in pipeline templates parse");
    file.templates
        .into_iter()
        .map(|mut t| {
            t.builtin = Some(true);
            t
        })
        .collect()
}

/// A slug from text's first words: a run's name and its feature folder.
pub fn derive_name(text: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    for c in text
        .chars()
        .flat_map(|c| fold(c).chars().collect::<Vec<_>>())
    {
        if c.is_ascii_alphanumeric() {
            word.push(c.to_ascii_lowercase());
        } else if !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    let name = words.into_iter().take(5).collect::<Vec<_>>().join("-");
    if name.is_empty() {
        "run".into()
    } else {
        name
    }
}

fn fold(c: char) -> String {
    match c {
        'á' | 'à' | 'ä' | 'â' | 'ã' | 'å' | 'Á' | 'À' | 'Ä' | 'Â' => "a".into(),
        'é' | 'è' | 'ë' | 'ê' | 'É' | 'È' => "e".into(),
        'í' | 'ì' | 'ï' | 'î' | 'Í' => "i".into(),
        'ó' | 'ò' | 'ö' | 'ô' | 'õ' | 'Ó' => "o".into(),
        'ú' | 'ù' | 'ü' | 'û' | 'Ú' => "u".into(),
        'ñ' | 'Ñ' => "n".into(),
        'ç' => "c".into(),
        c => c.to_string(),
    }
}

/// Fills `{{name}}`, `{{dir}}`, `{{implementer}}` and `{{inputs.<id>}}`;
/// anything else stays as it is.
pub fn render(text: &str, config: &Config, implementer: Option<&str>) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let key = after[..end].trim();
        match placeholder(key, config, implementer) {
            Some(value) => out.push_str(&value),
            None => out.push_str(&rest[start..start + 2 + end + 2]),
        }
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

fn placeholder(key: &str, config: &Config, implementer: Option<&str>) -> Option<String> {
    match key {
        "name" => Some(config.name.clone()),
        "dir" => Some(format!("files/features/{}/", config.name)),
        "implementer" => Some(implementer.unwrap_or("this session's model").to_string()),
        "events" => Some(format_events(&config.batch)),
        "event_count" => Some(config.batch.len().to_string()),
        _ => key
            .strip_prefix("inputs.")
            .map(|id| config.inputs.get(id).cloned().unwrap_or_default()),
    }
}

fn placeholders(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else { break };
        let key = after[..end].trim();
        if !key.is_empty()
            && key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
        {
            found.push(key.to_string());
        }
        rest = &after[end + 2..];
    }
    found
}

/// Whether a text shows the run's events itself.
pub fn shows_events(text: &str) -> bool {
    placeholders(text).iter().any(|key| key == "events")
}

/// A run's events as its prompts and notices show them (`formatEvents` in TS).
pub fn format_events(batch: &[BatchEvent]) -> String {
    if batch.is_empty() {
        return "(no events)".into();
    }
    batch
        .iter()
        .enumerate()
        .map(|(i, event)| {
            let mut lines = vec![format!("{}. {}", i + 1, event.title)];
            if let Some(detail) = event.payload.get("detail").and_then(|d| d.as_str()) {
                if !detail.trim().is_empty() {
                    lines.extend(detail.trim().split('\n').map(|l| format!("   {l}")));
                }
            }
            if let Some(url) = event.payload.get("url").and_then(|d| d.as_str()) {
                if !url.trim().is_empty() {
                    lines.push(format!("   {}", url.trim()));
                }
            }
            lines.join("\n")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(b) = std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// An ADO pipeline link's organization, project and definition id, as the
/// link writes them; None for anything else.
pub fn ado_link_parts(raw: &str) -> Option<(String, String, String)> {
    let text = raw.trim();
    let lower = text.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))?;
    let offset = text.len() - rest.len();
    let rest = &text[offset..];
    let rest = rest.split('#').next().unwrap_or_default();
    let (before_query, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (host, path) = before_query.split_once('/').unwrap_or((before_query, ""));
    let host = host.to_ascii_lowercase();
    let id = query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        k.eq_ignore_ascii_case("definitionid").then_some(v)
    });
    let segments: Vec<String> = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(percent_decode)
        .collect();
    let (org, project) = if host == "dev.azure.com" {
        (segments.first().cloned(), segments.get(1).cloned())
    } else if let Some(org) = host.strip_suffix(".visualstudio.com") {
        (Some(org.to_string()), segments.first().cloned())
    } else {
        (None, None)
    };
    match (org, project, id) {
        (Some(org), Some(project), Some(id))
            if !org.is_empty() && !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) =>
        {
            Some((org, project, id.to_string()))
        }
        _ => None,
    }
}

/// An ADO pipeline as `org/project/definitionId` (lowercase), from its link or
/// already in that form; anything else as it is, trimmed (`normalizeSubject`
/// in TS).
pub fn normalize_subject(source: &str, raw: &str) -> String {
    let text = raw.trim();
    if source != "ado_run_failed" {
        return text.to_string();
    }
    match ado_link_parts(text) {
        Some((org, project, id)) => format!("{org}/{project}/{id}").to_lowercase(),
        None => {
            let short = text.trim_matches('/');
            match crate::ado_monitor::parse_subject(short) {
                Some((org, project, id)) => format!("{org}/{project}/{id}").to_lowercase(),
                None => text.to_string(),
            }
        }
    }
}

/// Why an event picked for a template without a trigger can't start it
/// (`triggerProblem` in TS).
pub fn trigger_problem(trigger: &EventTrigger) -> Option<String> {
    let source = trigger.source.as_str();
    if source == "sync_problem" {
        return Some("Only the Sync server template runs on a sync server problem: it keeps the monitor key.".into());
    }
    if !EVENT_CHOICES.contains(&source) {
        return Some(format!(
            "Unknown event source “{source}”: {}.",
            EVENT_CHOICES.join(", ")
        ));
    }
    let subject = normalize_subject(source, &trigger.subject);
    match (source, subject.is_empty()) {
        ("pr_event", true) => Some("Choose the repository to watch.".into()),
        ("pr_event", false) => None,
        (_, true) => Some("Fill in the link of the pipeline to watch.".into()),
        _ if crate::ado_monitor::parse_subject(&subject).is_some() => None,
        _ => Some(format!(
            "“{subject}” isn't an Azure DevOps pipeline link (…/_build?definitionId=<number>)."
        )),
    }
}

/// What a template's event trigger watches, from the inputs.
pub fn event_subject(
    template: &PipelineTemplate,
    inputs: &BTreeMap<String, String>,
) -> Option<String> {
    let trigger = template.trigger.as_ref()?;
    let mut out = String::new();
    let mut rest = trigger.subject.as_str();
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        };
        match after[..end].trim().strip_prefix("inputs.") {
            Some(id) => out.push_str(inputs.get(id).map(String::as_str).unwrap_or("")),
            None => out.push_str(&rest[start..start + 2 + end + 2]),
        }
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    Some(normalize_subject(&trigger.event, &out))
}

fn slug_ok(id: &str) -> bool {
    let mut chars = id.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// A skill's name; a plugin's has its prefix (`plugin:skill`).
fn skill_name_ok(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ":._-".contains(c))
}

fn event_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

const RUN_WHEN: [&str; 3] = ["run:wait", "run:fail", "run:finish"];

const RUN_KEYS: [&str; 5] = ["name", "dir", "implementer", "events", "event_count"];

fn unknown_placeholders<'a>(
    texts: impl IntoIterator<Item = &'a str>,
    inputs: &BTreeSet<String>,
    keys: &[&str],
) -> Vec<String> {
    let mut out = vec![];
    for text in texts {
        for key in placeholders(text) {
            let known = keys.contains(&key.as_str())
                || key
                    .strip_prefix("inputs.")
                    .is_some_and(|id| inputs.contains(id));
            if !known {
                out.push(key);
            }
        }
    }
    out
}

/// Why a template can't be used; empty when it can.
pub fn validate_template(template: &PipelineTemplate) -> Vec<String> {
    let mut problems = Vec::new();
    if !slug_ok(&template.id) {
        problems.push("id: use lowercase letters, digits and dashes.".to_string());
    }
    if template.name.trim().is_empty() {
        problems.push("name: give the template a name.".to_string());
    }
    if template
        .topic
        .as_deref()
        .is_some_and(|t| t.trim().is_empty())
    {
        problems.push("topic: give the topic a name, or leave it out.".to_string());
    }
    if template
        .phone
        .as_deref()
        .is_some_and(|p| !["none", "finish", "every"].contains(&p))
    {
        problems.push("phone: none, finish or every.".to_string());
    }
    let mut inputs = BTreeSet::new();
    for input in &template.inputs {
        if !slug_ok(&input.id) {
            problems.push(format!("inputs: “{}” isn't a valid id.", input.id));
        }
        if !inputs.insert(input.id.clone()) {
            problems.push(format!("inputs: “{}” is used twice.", input.id));
        }
        if input.label.trim().is_empty() {
            problems.push(format!("inputs.{}: give it a label.", input.id));
        }
        if input
            .kind
            .as_deref()
            .is_some_and(|k| !["text", "project", "schedule"].contains(&k))
        {
            problems.push(format!(
                "inputs.{}: kind must be text, project or schedule.",
                input.id
            ));
        }
        if let Some(options) = &input.options {
            if options.is_empty()
                || options
                    .iter()
                    .any(|o| o.value.trim().is_empty() || o.label.trim().is_empty())
            {
                problems.push(format!(
                    "inputs.{}: every option needs a value and a label.",
                    input.id
                ));
            }
            if let Some(default) = &input.default {
                if !options.iter().any(|o| o.value == *default) {
                    problems.push(format!(
                        "inputs.{}: the default isn't one of its options.",
                        input.id
                    ));
                }
            }
        }
    }
    if let Some(main) = template.main_input().filter(|i| i.optional == Some(true)) {
        problems.push(format!(
            "inputs.{}: the main input can't be optional.",
            main.id
        ));
    }
    if let Some(trigger) = &template.trigger {
        if !EVENT_SOURCES.contains(&trigger.event.as_str()) {
            problems.push(format!(
                "trigger: unknown event source “{}”: {}.",
                trigger.event,
                EVENT_SOURCES.join(", ")
            ));
        }
        if trigger.subject.trim().is_empty() {
            problems.push("trigger: say what it watches (subject).".to_string());
        }
        for key in unknown_placeholders([trigger.subject.as_str()], &inputs, &[]) {
            problems.push(format!("trigger: unknown placeholder {{{{{key}}}}}."));
        }
    }
    if template.steps.is_empty() {
        problems.push("steps: a template needs at least one step.".to_string());
    }
    let mut ids = BTreeSet::new();
    for step in &template.steps {
        let at = format!("steps.{}", step.id);
        if !slug_ok(&step.id) {
            problems.push(format!(
                "{at}: use lowercase letters, digits and dashes for the id."
            ));
        }
        if !ids.insert(step.id.clone()) {
            problems.push(format!("{at}: the id is used twice."));
        }
        if step.label.trim().is_empty() {
            problems.push(format!("{at}: give it a label."));
        }
        match step.kind.as_str() {
            "prompt" => {
                if step.prompt.as_deref().unwrap_or("").trim().is_empty() {
                    problems.push(format!("{at}: the prompt is empty."));
                }
                if let Some(r) = step.retries {
                    if !(0..=3).contains(&r) {
                        problems.push(format!("{at}: retries must be 0 to 3."));
                    }
                }
                let texts: Vec<String> = [step.prompt.clone(), step.unattended.clone()]
                    .into_iter()
                    .flatten()
                    .chain(step.requires.clone().unwrap_or_default())
                    .chain(step.produces.clone().unwrap_or_default())
                    .collect();
                for key in
                    unknown_placeholders(texts.iter().map(String::as_str), &inputs, &RUN_KEYS)
                {
                    problems.push(format!("{at}: unknown placeholder {{{{{key}}}}}."));
                }
                if step
                    .notify
                    .as_deref()
                    .is_some_and(|n| !NOTIFY_WHENS.contains(&n))
                {
                    problems.push(format!("{at}: notify must be always, never or marker."));
                }
                if step.notify.as_deref() == Some("marker")
                    && step
                        .notify_marker
                        .as_deref()
                        .unwrap_or("")
                        .trim()
                        .is_empty()
                {
                    problems.push(format!("{at}: say which marker notifies (notify_marker)."));
                }
            }
            "gate" => {
                if step.text.as_deref().unwrap_or("").trim().is_empty() {
                    problems.push(format!("{at}: say what the gate waits for."));
                }
            }
            "notify" => {
                let text = step.text.as_deref().unwrap_or("");
                if text.trim().is_empty() {
                    problems.push(format!("{at}: say what it posts (text)."));
                }
                for key in unknown_placeholders([text], &inputs, &RUN_KEYS) {
                    problems.push(format!("{at}: unknown placeholder {{{{{key}}}}}."));
                }
            }
            _ => problems.push(format!("{at}: type must be prompt, gate or notify.")),
        }
        if step.inbox.is_some() && !step.is_notify() {
            problems.push(format!(
                "{at}: only a Notify step can stay out of the Inbox (inbox)."
            ));
        }
        match step.entry.as_deref() {
            None => {}
            Some("triage") if step.is_prompt() => {}
            Some("triage") => problems.push(format!(
                "{at}: only a prompt step's notice can be a triage entry (entry)."
            )),
            Some(other) => problems.push(format!("{at}: entry must be triage; got “{other}”.")),
        }
        if !step.is_prompt()
            && (step.notify.is_some()
                || step.notify_marker.is_some()
                || step.quiet_marker.is_some())
        {
            problems.push(format!(
                "{at}: only a prompt step notifies when its answer says so."
            ));
        }
        if (step.is_prompt() || step.is_notify())
            && step
                .level
                .as_deref()
                .is_some_and(|l| !NOTIFY_LEVELS.contains(&l))
        {
            problems.push(format!("{at}: level must be info, needs-you or failure."));
        }
        match &step.skill {
            Some(_) if !step.is_prompt() => {
                problems.push(format!("{at}: only a prompt step uses a skill."))
            }
            Some(name) if !skill_name_ok(name) => {
                problems.push(format!("{at}: skill must be one skill's name."))
            }
            _ => {}
        }
        if let Some(rule) = &step.when_input {
            let found = rule
                .split_once('=')
                .filter(|(id, _)| !id.is_empty())
                .and_then(|(id, value)| {
                    template
                        .inputs
                        .iter()
                        .find(|i| i.id == id)
                        .map(|i| (i, value))
                });
            match found {
                None => problems.push(format!(
                    "{at}: when_input must be <input id>=<value> with one of the template's inputs."
                )),
                Some((input, value)) => {
                    if let Some(options) = &input.options {
                        if !options.iter().any(|o| o.value == value) {
                            problems.push(format!(
                                "{at}: “{value}” isn't one of {}'s options.",
                                input.id
                            ));
                        }
                    }
                }
            }
        }
        if step.skip == Some(true) && step.optional == Some(false) {
            problems.push(format!(
                "{at}: a step that can't be skipped can't be skipped by default."
            ));
        }
    }
    problems.extend(validate_events(&template.events, &template.steps));
    problems
}

/// Why a run's settings can't be saved; empty when they can.
pub fn validate_config(config: &Config) -> Vec<String> {
    let mut problems = Vec::new();
    if let Some(main) = config.template.main_input() {
        if config
            .inputs
            .get(&main.id)
            .is_none_or(|v| v.trim().is_empty())
        {
            problems.push(format!("Fill in “{}”.", main.label));
        }
    }
    for input in &config.template.inputs {
        if input.kind.as_deref() == Some("schedule") {
            if let Some(value) = config
                .inputs
                .get(&input.id)
                .filter(|v| !v.trim().is_empty())
            {
                if let Err(problem) = crate::pipeline_digest::Schedule::parse(value) {
                    problems.push(format!("{}: {problem}.", input.label));
                }
            }
        }
        if let (Some(options), Some(value)) = (&input.options, config.inputs.get(&input.id)) {
            if !value.trim().is_empty() && !options.iter().any(|o| o.value == *value) {
                let labels: Vec<&str> = options.iter().map(|o| o.label.as_str()).collect();
                problems.push(format!(
                    "{}: choose one of {}.",
                    input.label,
                    labels.join(", ")
                ));
            }
        }
    }
    if !slug_ok(&config.name) {
        problems.push("The name may only use lowercase letters, digits and dashes.".to_string());
    }
    for step in &config.template.steps {
        if config.skip.get(&step.id) == Some(&true) && step.optional == Some(false) {
            problems.push(format!("{} can't be skipped.", step.label));
        }
    }
    if config.template.steps.iter().all(|s| config.is_skipped(s)) {
        problems.push("At least one step must run.".to_string());
    }
    // An invalid choice is named already, and may be all that is wrong.
    if problems.is_empty() {
        problems.extend(config.no_step_runs());
    }
    if let Some(trigger) = &config.trigger {
        match &config.template.trigger {
            None => problems.extend(trigger_problem(trigger)),
            Some(own) if own.event != trigger.source => problems.push(format!(
                "This template runs on {}, not {}.",
                event_source_label(&own.event),
                trigger.source
            )),
            Some(_) => {
                if event_subject(&config.template, &config.inputs)
                    .unwrap_or_default()
                    .trim()
                    .is_empty()
                {
                    problems.push("Fill in what the event trigger watches.".to_string());
                }
            }
        }
    }
    if let Some(limits) = &config.limits {
        if !(1..=1000).contains(&limits.cap_24h) {
            problems.push("The 24-hour cap must be a whole number from 1 to 1000.".to_string());
        }
        if !(1..=1440).contains(&limits.timeout_minutes) {
            problems.push("The timeout must be 1 to 1440 minutes.".to_string());
        }
        if !(1..=1000).contains(&limits.keep_runs) {
            problems.push("Keep 1 to 1000 past runs.".to_string());
        }
    }
    if (!config.mutes.is_empty() || !config.thresholds.is_empty())
        && config.template.trigger.is_none()
    {
        problems.push("Mutes and thresholds are for a template that runs on events.".to_string());
    }
    if config
        .thresholds
        .values()
        .any(|v| !v.is_finite() || *v < 0.0)
    {
        problems.push("A threshold must be a number of 0 or more.".to_string());
    }
    for (id, rule) in &config.step_notify {
        match config.step(id).filter(|s| s.is_prompt()) {
            None => problems.push(format!("Notify: {id} isn't a prompt step.")),
            Some(step) if !NOTIFY_WHENS.contains(&rule.when.as_str()) => problems.push(format!(
                "Notify: {} must notify always, never or by marker.",
                step.label
            )),
            Some(step)
                if rule.when == "marker"
                    && rule.marker.as_deref().unwrap_or("").trim().is_empty() =>
            {
                problems.push(format!(
                    "Notify: say which marker makes {} notify.",
                    step.label
                ))
            }
            _ => {}
        }
    }
    problems.extend(validate_events(&config.events, &config.template.steps));
    problems
}

pub fn when_label(when: &str, steps: &[TemplateStep]) -> String {
    if let Some(id) = when.strip_prefix("event:") {
        return format!("after event prompt {id}");
    }
    if let Some(id) = when.strip_prefix("after:") {
        let label = steps
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.label.as_str())
            .unwrap_or(id);
        return format!("after {label}");
    }
    match when {
        "run:wait" => "when waiting for me".into(),
        "run:fail" => "when the run fails".into(),
        "run:finish" => "when the run finishes".into(),
        other => other.into(),
    }
}

pub fn validate_events(events: &[EventPrompt], steps: &[TemplateStep]) -> Vec<String> {
    let mut problems: Vec<String> = Vec::new();
    let mut ids = BTreeSet::new();
    for event in events {
        let id = event.id.trim();
        if id.is_empty() {
            let message = "Every event prompt needs an id.".to_string();
            if !problems.contains(&message) {
                problems.push(message);
            }
            continue;
        }
        if !event_id_ok(id) {
            problems.push(format!(
                "The id {id} may only use letters, digits, dashes and underscores."
            ));
        }
        if !ids.insert(id.to_string()) {
            problems.push(format!("The id {id} is used twice."));
        }
        if event.text.trim().is_empty() {
            problems.push(format!("Event prompt {id} has no prompt."));
        }
        if let Some(step) = event.when.strip_prefix("after:") {
            if !steps.iter().any(|s| s.id == step && s.is_prompt()) {
                problems.push(format!(
                    "{id} runs after {step}, which isn't a prompt step."
                ));
            }
        } else if !event.when.starts_with("event:") && !RUN_WHEN.contains(&event.when.as_str()) {
            problems.push(format!("{id} has an unknown trigger."));
        }
    }
    if !problems.is_empty() {
        return problems;
    }
    let mut parent = BTreeMap::new();
    for event in events {
        if let Some(target) = event.when.strip_prefix("event:") {
            if !ids.contains(target) {
                problems.push(format!(
                    "{} runs after {target}, which doesn't exist.",
                    event.id
                ));
            } else {
                parent.insert(event.id.clone(), target.to_string());
            }
        }
    }
    if !problems.is_empty() {
        return problems;
    }
    for event in events {
        let mut path = vec![event.id.clone()];
        let mut at = parent.get(&event.id).cloned();
        while let Some(next) = at {
            path.push(next.clone());
            if next == event.id {
                return vec![format!(
                    "These event prompts chain in a cycle: {}",
                    path.join(" → ")
                )];
            }
            if path.len() > events.len() + 1 {
                break;
            }
            at = parent.get(&next).cloned();
        }
    }
    vec![]
}

/// Where template files live: `WORKSTREAMS_PIPELINES_DIR`, else `~/.workstreams/pipelines`.
pub fn templates_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("WORKSTREAMS_PIPELINES_DIR") {
        if !dir.trim().is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    dirs::home_dir().map(|h| h.join(".workstreams").join("pipelines"))
}

fn read_file(path: &Path) -> TemplateEntry {
    let stem = path
        .file_stem()
        .map(|s| {
            s.to_string_lossy()
                .trim_end_matches(".pipeline")
                .to_string()
        })
        .unwrap_or_default();
    let shown = path.to_string_lossy().into_owned();
    let failed = |error: String| TemplateEntry {
        id: stem.clone(),
        name: stem.clone(),
        builtin: false,
        path: Some(shown.clone()),
        template: None,
        errors: vec![error],
    };
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) => return failed(format!("The file can't be read: {e}")),
    };
    match serde_yaml::from_str::<PipelineTemplate>(&text) {
        Err(e) => failed(e.to_string()),
        Ok(mut template) => {
            template.builtin = None;
            template.path = Some(shown.clone());
            let mut errors = validate_template(&template);
            if template.id != stem {
                errors.push(format!(
                    "id: the file is named {stem}, so the id must be {stem} too."
                ));
            }
            TemplateEntry {
                id: template.id.clone(),
                name: template.name.clone(),
                builtin: false,
                path: Some(shown),
                template: if errors.is_empty() {
                    Some(template)
                } else {
                    None
                },
                errors,
            }
        }
    }
}

/// The built-ins, then every `*.yaml` file in `dir`, by id.
pub fn list(dir: Option<&Path>) -> Vec<TemplateEntry> {
    let builtins = builtins();
    let mut entries: Vec<TemplateEntry> = builtins
        .iter()
        .map(|t| TemplateEntry {
            id: t.id.clone(),
            name: t.name.clone(),
            builtin: true,
            path: None,
            template: Some(t.clone()),
            errors: vec![],
        })
        .collect();
    let mut files: Vec<PathBuf> = dir
        .and_then(|d| std::fs::read_dir(d).ok())
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "yaml" || e == "yml"))
        .collect();
    files.sort();
    for file in files {
        let mut entry = read_file(&file);
        if builtins.iter().any(|b| b.id == entry.id) {
            entry.template = None;
            entry
                .errors
                .push(format!("id: {} is a built-in template's id.", entry.id));
        }
        entries.push(entry);
    }
    entries
}

/// A template to start a run from, by id.
pub fn find(dir: Option<&Path>, id: &str) -> Result<PipelineTemplate, String> {
    let entry = list(dir)
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("There is no pipeline template “{id}”."))?;
    entry.template.ok_or_else(|| {
        format!(
            "The template “{id}” can't be used: {}",
            entry.errors.join(" ")
        )
    })
}

/// Writes a template file, refusing a built-in's id or an existing file.
pub fn save(dir: &Path, template: &PipelineTemplate) -> Result<PathBuf, String> {
    let mut template = template.clone();
    template.builtin = None;
    template.path = None;
    let problems = validate_template(&template);
    if !problems.is_empty() {
        return Err(problems.join(" "));
    }
    if builtins().iter().any(|b| b.id == template.id) {
        return Err(format!("{} is a built-in template's id.", template.id));
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{}.yaml", template.id));
    if path.exists() {
        return Err(format!("A template named {} already exists.", template.id));
    }
    let yaml = serde_yaml::to_string(&template).map_err(|e| e.to_string())?;
    std::fs::write(&path, yaml).map_err(|e| e.to_string())?;
    Ok(path)
}

const CLI_USAGE: &str =
    "Usage: workstreams pipeline validate <file.yaml> | workstreams pipeline list";

/// `workstreams pipeline …` (ADR 064): checks a template file, or lists the
/// templates, without the app. Ok is what to print; Err fails the command.
pub fn run_cli(args: &[String]) -> Result<String, String> {
    match args.first().map(String::as_str) {
        Some("validate") => {
            let path = args.get(1).ok_or(CLI_USAGE)?;
            let mut entry = read_file(Path::new(path));
            if builtins().iter().any(|b| b.id == entry.id) {
                entry
                    .errors
                    .push(format!("id: {} is a built-in template's id.", entry.id));
            }
            let out = serde_json::json!({ "ok": entry.errors.is_empty(), "id": entry.id, "errors": entry.errors });
            if entry.errors.is_empty() {
                Ok(out.to_string())
            } else {
                Err(out.to_string())
            }
        }
        Some("list") => {
            let entries: Vec<serde_json::Value> = list(templates_dir().as_deref())
                .into_iter()
                .map(|e| serde_json::json!({ "id": e.id, "name": e.name, "builtin": e.builtin, "path": e.path, "errors": e.errors }))
                .collect();
            Ok(serde_json::Value::from(entries).to_string())
        }
        _ => Err(CLI_USAGE.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cli_validates_a_file_and_lists_the_templates() {
        let dir = std::env::temp_dir().join(format!("ws-tpl-cli-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let good = dir.join("digest.yaml");
        std::fs::write(&good, "id: digest\nname: Digest\ninputs:\n  - id: prompt\n    label: Prompt\nsteps:\n  - id: task\n    type: prompt\n    label: Summarise\n    prompt: \"{{inputs.prompt}}\"\n").unwrap();
        let out: serde_json::Value = serde_json::from_str(
            &run_cli(&["validate".into(), good.to_string_lossy().into()]).unwrap(),
        )
        .unwrap();
        assert_eq!(out["ok"], true);
        let bad = dir.join("bad.yaml");
        std::fs::write(
            &bad,
            "id: bad\nname: Bad\nsteps:\n  - id: x\n    type: shell\n    label: X\n",
        )
        .unwrap();
        let err: serde_json::Value = serde_json::from_str(
            &run_cli(&["validate".into(), bad.to_string_lossy().into()]).unwrap_err(),
        )
        .unwrap();
        assert_eq!(err["ok"], false);
        assert!(err["errors"][0].as_str().unwrap().contains("type"), "{err}");
        let builtin = dir.join("feature.yaml");
        std::fs::write(&builtin, "id: feature\nname: F\nsteps:\n  - id: t\n    type: prompt\n    label: T\n    prompt: x\n").unwrap();
        assert!(
            run_cli(&["validate".into(), builtin.to_string_lossy().into()])
                .unwrap_err()
                .contains("built-in")
        );
        let listed: serde_json::Value =
            serde_json::from_str(&run_cli(&["list".into()]).unwrap()).unwrap();
        assert_eq!(listed[0]["id"], "one-task");
        assert!(run_cli(&[]).unwrap_err().starts_with("Usage"));
        std::fs::remove_dir_all(&dir).ok();
    }

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ws-pipelines-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_built_ins_are_valid_and_shared_with_the_frontend() {
        let all = builtins();
        assert_eq!(
            all.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            [
                "one-task",
                "feature",
                "ado-pipeline-watch",
                "pr-reviews",
                "sync-server"
            ]
        );
        let monitors: Vec<(Option<&str>, Option<&str>)> = all[2..]
            .iter()
            .map(|t| {
                (
                    t.topic.as_deref(),
                    t.trigger.as_ref().map(|g| g.event.as_str()),
                )
            })
            .collect();
        assert_eq!(
            monitors,
            [
                (Some("ADO pipelines"), Some("ado_run_failed")),
                (Some("PR reviews"), Some("pr_event")),
                (Some("Sync server"), Some("sync_problem"))
            ]
        );
        for t in &all {
            assert_eq!(validate_template(t), Vec::<String>::new(), "{}", t.id);
        }
        let phones: Vec<String> = all
            .iter()
            .map(|t| Config::new(t.clone(), BTreeMap::new()).phone)
            .collect();
        assert_eq!(
            phones,
            ["every", "every", "every", "none", "every"],
            "PR reviews notify as before: the Inbox only"
        );
        let feature = &all[1];
        assert_eq!(feature.main_input().unwrap().id, "idea");
        assert_eq!(feature.step("ship-gate").unwrap().optional, Some(false));
    }

    #[test]
    fn a_file_is_listed_valid_or_with_exactly_what_is_wrong() {
        let dir = temp();
        std::fs::write(
            dir.join("digest.yaml"),
            "id: digest\nname: Digest\ninputs:\n  - id: topic\n    label: Topic\nsteps:\n  - id: collect\n    type: prompt\n    label: Collect\n    prompt: Summarise {{inputs.topic}}\n",
        )
        .unwrap();
        std::fs::write(dir.join("broken.yaml"), "id: broken\nname: Broken\nsteps:\n  - id: a\n    type: prompt\n    label: A\n    prompt: Use {{inputs.nope}}\n").unwrap();
        std::fs::write(dir.join("typo.yaml"), "id: typo\nname: Typo\nstepz: []\n").unwrap();
        std::fs::write(dir.join("feature.yaml"), "id: feature\nname: Mine\nsteps:\n  - id: a\n    type: gate\n    label: A\n    text: t\n").unwrap();
        std::fs::write(dir.join("notes.txt"), "ignored").unwrap();
        let entries = list(Some(&dir));
        let by = |id: &str| entries.iter().find(|e| e.id == id && !e.builtin).unwrap();
        assert!(by("digest").template.is_some());
        assert_eq!(
            by("broken").errors,
            ["steps.a: unknown placeholder {{inputs.nope}}."]
        );
        assert!(
            by("typo").errors[0].contains("unknown field `stepz`"),
            "{:?}",
            by("typo").errors
        );
        assert_eq!(
            by("feature").errors,
            ["id: feature is a built-in template's id."]
        );
        assert_eq!(entries.len(), 9);
        assert!(find(Some(&dir), "broken")
            .unwrap_err()
            .contains("can't be used"));
        assert_eq!(find(Some(&dir), "digest").unwrap().name, "Digest");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn saving_writes_a_file_that_lists_back_and_refuses_clashes() {
        let dir = temp();
        let mut mine = builtins().remove(1);
        mine.id = "my-feature".into();
        mine.name = "My feature".into();
        let path = save(&dir, &mine).unwrap();
        assert!(path.ends_with("my-feature.yaml"));
        let listed = find(Some(&dir), "my-feature").unwrap();
        assert_eq!(listed.steps, mine.steps);
        assert!(save(&dir, &mine).unwrap_err().contains("already exists"));
        mine.id = "one-task".into();
        assert!(save(&dir, &mine).unwrap_err().contains("built-in"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn placeholders_fill_and_names_fold() {
        let mut inputs = BTreeMap::new();
        inputs.insert("idea".to_string(), "Añadir el comando npx".to_string());
        let config = Config::new(builtins().remove(1), inputs);
        assert_eq!(config.name, "anadir-el-comando-npx");
        assert_eq!(
            render("{{name}} {{dir}} {{ inputs.idea }} {{implementer}} {{other}}", &config, None),
            "anadir-el-comando-npx files/features/anadir-el-comando-npx/ Añadir el comando npx this session's model {{other}}"
        );
        assert_eq!(derive_name("!!!"), "run");
        let mut bad = config.clone();
        bad.skip.insert("ship-gate".into(), true);
        bad.inputs.clear();
        assert_eq!(
            validate_config(&bad),
            ["Fill in “Idea”.", "Before ship can't be skipped."]
        );
    }

    fn watch() -> PipelineTemplate {
        serde_json::from_value(serde_json::json!({
            "id": "watch", "name": "Watch", "topic": "ADO pipelines",
            "inputs": [
                { "id": "pipeline", "label": "Pipeline link", "main": false },
                { "id": "triage", "label": "Triage", "options": [{ "value": "on", "label": "On" }, { "value": "off", "label": "Off" }], "default": "on" }
            ],
            "trigger": { "event": "ado_run_failed", "subject": "{{inputs.pipeline}}" },
            "steps": [
                { "id": "triage", "type": "prompt", "label": "Triage", "prompt": "{{events}}", "notify": "marker", "notify_marker": "ISSUE:", "when_input": "triage=on" },
                { "id": "post", "type": "notify", "label": "Post", "text": "{{event_count}}: {{events}}", "when_input": "triage=off" }
            ]
        }))
        .unwrap()
    }

    const LINK: &str =
        "https://dev.azure.com/Contoso/My%20Project/_build?definitionId=42&_a=summary";

    #[test]
    fn an_event_trigger_watches_what_its_inputs_name_an_ado_link_as_org_project_definition() {
        assert_eq!(
            normalize_subject("ado_run_failed", LINK),
            "contoso/my project/42"
        );
        assert_eq!(
            normalize_subject(
                "ado_run_failed",
                " https://contoso.visualstudio.com/Proj/_build?definitionId=7 "
            ),
            "contoso/proj/7"
        );
        assert_eq!(
            normalize_subject("ado_run_failed", "https://example.com/x?definitionId=7"),
            "https://example.com/x?definitionId=7"
        );
        assert_eq!(normalize_subject("pr_event", " repo-1 "), "repo-1");
        let config = Config::new(watch(), [("pipeline".to_string(), LINK.to_string())].into());
        assert!(watch().main_input().is_none());
        assert_eq!(config.inputs["triage"], "on");
        assert_eq!(config.name, "watch");
        assert_eq!(
            config.trigger,
            Some(EventTrigger {
                source: "ado_run_failed".into(),
                subject: "contoso/my project/42".into()
            })
        );
        assert_eq!(validate_template(&watch()), Vec::<String>::new());
        assert_eq!(validate_config(&config), Vec::<String>::new());
        assert_eq!(config.limits_in_force(), Some(Limits::default()));
        assert_eq!(
            (
                Limits::default().cap_24h,
                Limits::default().timeout_minutes,
                Limits::default().keep_runs
            ),
            (10, 60, 10)
        );
        assert!(config.quiet_finish());
        let mut moved = config.clone();
        moved.inputs.insert(
            "pipeline".into(),
            "https://dev.azure.com/a/b/_build?definitionId=9".into(),
        );
        moved.batch = vec![BatchEvent {
            id: 1,
            source: "x".into(),
            subject: "y".into(),
            dedup_key: "k".into(),
            title: "t".into(),
            payload: serde_json::Value::Null,
            at: 1,
        }];
        let saved = moved.normalized();
        assert_eq!(saved.trigger.unwrap().subject, "a/b/9");
        assert!(saved.batch.is_empty());
        let json = serde_json::to_value(Limits {
            cap_24h: 2,
            timeout_minutes: 1,
            keep_runs: 3,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "cap24h": 2, "timeoutMinutes": 1, "keepRuns": 3 })
        );
        let partial: Limits = serde_json::from_value(serde_json::json!({ "cap24h": 2 })).unwrap();
        assert_eq!(partial.timeout_minutes, 60);
    }

    #[test]
    fn an_input_may_be_optional_but_not_the_main_one() {
        let template = |inputs: serde_json::Value| -> PipelineTemplate {
            serde_json::from_value(serde_json::json!({
                "id": "x", "name": "X", "inputs": inputs,
                "steps": [{ "id": "a", "type": "prompt", "label": "A", "prompt": "Go {{inputs.who}}" }]
            }))
            .unwrap()
        };
        let who = serde_json::json!({ "id": "who", "label": "Who", "optional": true });
        assert_eq!(
            validate_template(&template(serde_json::json!([who]))),
            ["inputs.who: the main input can't be optional."]
        );
        let good = template(serde_json::json!([{ "id": "task", "label": "Task" }, who]));
        assert_eq!(validate_template(&good), Vec::<String>::new());
        let config = Config::new(good, [("task".to_string(), "Go".to_string())].into());
        assert_eq!(validate_config(&config), Vec::<String>::new());
        assert_eq!(render("[{{inputs.who}}]", &config, None), "[]");
    }

    #[test]
    fn a_skill_is_one_skills_name_on_a_prompt_step() {
        let at = |mut step: serde_json::Value| {
            step["id"] = "a".into();
            step["label"] = "A".into();
            let template = serde_json::json!({ "id": "x", "name": "X", "steps": [step] });
            validate_template(&serde_json::from_value(template).unwrap())
        };
        let prompt =
            |skill: &str| serde_json::json!({ "type": "prompt", "prompt": "Go", "skill": skill });
        assert_eq!(at(prompt("plugin:some-skill")), Vec::<String>::new());
        assert_eq!(
            at(prompt("use this one")),
            ["steps.a: skill must be one skill's name."]
        );
        assert_eq!(
            at(serde_json::json!({ "type": "gate", "text": "OK?", "skill": "cfv" })),
            ["steps.a: only a prompt step uses a skill."]
        );
    }

    #[test]
    fn a_monitor_templates_mistakes_are_named_as_in_typescript() {
        let bad: PipelineTemplate = serde_json::from_value(serde_json::json!({
            "id": "watch", "name": "Watch", "topic": " ", "phone": "loud",
            "inputs": [{ "id": "x", "label": "X", "options": [{ "value": "a", "label": "A" }], "default": "b", "kind": "file" }],
            "trigger": { "event": "mail", "subject": "{{inputs.y}}" },
            "steps": [
                { "id": "a", "type": "prompt", "label": "A", "prompt": "{{events}}", "notify": "marker", "level": "loud", "when_input": "x=c" },
                { "id": "b", "type": "gate", "label": "B", "text": "t", "notify": "always", "when_input": "nope", "inbox": false },
                { "id": "c", "type": "notify", "label": "C", "text": " " }
            ]
        }))
        .unwrap();
        assert_eq!(
            validate_template(&bad),
            [
                "topic: give the topic a name, or leave it out.",
                "phone: none, finish or every.",
                "inputs.x: kind must be text, project or schedule.",
                "inputs.x: the default isn't one of its options.",
                "trigger: unknown event source “mail”: sync_problem, pr_event, ado_run_failed.",
                "trigger: unknown placeholder {{inputs.y}}.",
                "steps.a: say which marker notifies (notify_marker).",
                "steps.a: level must be info, needs-you or failure.",
                "steps.a: “c” isn't one of x's options.",
                "steps.b: only a Notify step can stay out of the Inbox (inbox).",
                "steps.b: only a prompt step notifies when its answer says so.",
                "steps.b: when_input must be <input id>=<value> with one of the template's inputs.",
                "steps.c: say what it posts (text).",
            ]
        );
        let mut config = Config::new(
            watch(),
            [
                ("pipeline".to_string(), LINK.to_string()),
                ("triage".to_string(), "maybe".to_string()),
            ]
            .into(),
        );
        config.limits = Some(Limits {
            cap_24h: 0,
            timeout_minutes: 2000,
            keep_runs: 0,
        });
        config.step_notify.insert(
            "post".into(),
            StepNotify {
                when: "always".into(),
                marker: None,
                quiet: None,
            },
        );
        config.step_notify.insert(
            "triage".into(),
            StepNotify {
                when: "marker".into(),
                marker: None,
                quiet: None,
            },
        );
        assert_eq!(
            validate_config(&config),
            [
                "Triage: choose one of On, Off.",
                "The 24-hour cap must be a whole number from 1 to 1000.",
                "The timeout must be 1 to 1440 minutes.",
                "Keep 1 to 1000 past runs.",
                "Notify: post isn't a prompt step.",
                "Notify: say which marker makes Triage notify.",
            ]
        );
        let mut empty = Config::new(watch(), BTreeMap::new());
        empty.inputs.insert("pipeline".into(), " ".into());
        assert_eq!(
            validate_config(&empty),
            ["Fill in what the event trigger watches."]
        );
        let task = |source: &str, subject: &str| {
            let mut config = Config::new(
                builtins().remove(0),
                [("prompt".to_string(), "x".to_string())].into(),
            );
            config.trigger = Some(EventTrigger {
                source: source.into(),
                subject: subject.into(),
            });
            config
        };
        assert!(validate_config(&task("pr_event", "r")).is_empty());
        for (source, subject, problem) in [
            ("pr_event", "", "Choose the repository to watch."),
            ("ado_run_failed", " ", "Fill in the link of the pipeline to watch."),
            ("ado_run_failed", "x", "“x” isn't an Azure DevOps pipeline link (…/_build?definitionId=<number>)."),
            ("sync_problem", "server", "Only the Sync server template runs on a sync server problem: it keeps the monitor key."),
            ("mail", "x", "Unknown event source “mail”: pr_event, ado_run_failed."),
        ] {
            assert_eq!(validate_config(&task(source, subject)), [problem]);
        }
        assert_eq!(
            task("ado_run_failed", LINK)
                .normalized()
                .trigger
                .unwrap()
                .subject,
            "contoso/my project/42"
        );
        assert_eq!(format_events(&[]), "(no events)");
    }

    fn sync_server() -> PipelineTemplate {
        builtins()
            .into_iter()
            .find(|t| t.id == "sync-server")
            .unwrap()
    }

    #[test]
    fn a_monitor_thread_mutes_an_event_kind_until_a_time() {
        let mut config = Config::new(sync_server(), BTreeMap::new());
        config.mutes.insert("doc_size".into(), 1_000);
        assert!(config.muted("doc_size:abc", 999));
        assert!(config.muted("doc_size", 999));
        assert!(!config.muted("doc_size:abc", 1_000), "the mute has ended");
        assert!(!config.muted("cpu", 0));
        assert!(validate_config(&config).is_empty());
        config.thresholds.insert("cpuPercent".into(), -1.0);
        assert_eq!(
            validate_config(&config),
            ["A threshold must be a number of 0 or more."]
        );
        let mut plain = Config::new(
            builtins().remove(0),
            [("prompt".to_string(), "x".to_string())].into(),
        );
        plain.mutes.insert("cpu".into(), 5);
        assert_eq!(
            validate_config(&plain),
            ["Mutes and thresholds are for a template that runs on events."]
        );
    }

    #[test]
    fn a_mute_covers_its_kind_and_everything_under_it_whatever_the_case() {
        let mut config = Config::new(sync_server(), BTreeMap::new());
        config.mutes.insert("vote".into(), FOREVER);
        config
            .mutes
            .insert("policy:Comment requirements:approved".into(), FOREVER);
        config.mutes.insert("comment:Bot".into(), FOREVER);
        assert!(config.muted("vote:Ana:10", 0));
        assert!(config.muted("policy:comment requirements:approved", 0));
        assert!(!config.muted("policy:Comment requirements:rejected", 0));
        assert!(config.muted("comment:bot", 0));
        assert!(
            !config.muted("comment:Bottom", 0),
            "a whole part, not a prefix of it"
        );
        assert!(!config.muted("closed:Ana:completed", 0));
    }

    #[test]
    fn secret_inputs_are_masked_and_a_masked_value_written_back_keeps_the_old_one() {
        let config = Config::new(
            sync_server(),
            [("key".to_string(), "s3cret".to_string())].into(),
        );
        let mut shown =
            serde_json::json!({ "pipeline": { "config": config }, "runs": [{ "config": config }] });
        mask_secrets(&mut shown);
        let text = shown.to_string();
        assert!(!text.contains("s3cret"), "{text}");
        assert_eq!(shown["pipeline"]["config"]["inputs"]["key"], SECRET_MASK);
        assert_eq!(shown["runs"][0]["config"]["inputs"]["key"], SECRET_MASK);
        let mut back: Config = serde_json::from_value(shown["pipeline"]["config"].clone()).unwrap();
        back.restore_secrets(&config);
        assert_eq!(back.inputs["key"], "s3cret");
        let mut changed = back.clone();
        changed.inputs.insert("key".into(), "new".into());
        changed.restore_secrets(&config);
        assert_eq!(changed.inputs["key"], "new", "a new key is kept");
        let mut empty = serde_json::json!({ "template": { "inputs": [{ "id": "key", "secret": true }] }, "inputs": { "key": "" } });
        mask_secrets(&mut empty);
        assert_eq!(empty["inputs"]["key"], "", "an empty key stays empty");
    }
}
