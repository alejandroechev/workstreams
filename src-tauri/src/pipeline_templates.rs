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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TemplateInput {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiline: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main: Option<bool>,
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
}

impl TemplateStep {
    pub fn is_gate(&self) -> bool {
        self.kind == "gate"
    }
    pub fn is_prompt(&self) -> bool {
        self.kind == "prompt"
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl PipelineTemplate {
    pub fn step(&self, id: &str) -> Option<&TemplateStep> {
        self.steps.iter().find(|s| s.id == id)
    }
    pub fn main_input(&self) -> Option<&TemplateInput> {
        self.inputs
            .iter()
            .find(|i| i.main == Some(true))
            .or_else(|| self.inputs.first())
    }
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
}

impl Config {
    pub fn new(template: PipelineTemplate, inputs: BTreeMap<String, String>) -> Config {
        let main = template
            .main_input()
            .and_then(|i| inputs.get(&i.id))
            .cloned()
            .unwrap_or_else(|| template.name.clone());
        Config {
            events: template.events.clone(),
            name: derive_name(&main),
            template,
            inputs,
            model: None,
            step_models: BTreeMap::new(),
            skip: BTreeMap::new(),
            agent_may_ask: true,
            phone: "every".into(),
        }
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

fn slug_ok(id: &str) -> bool {
    let mut chars = id.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn event_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

const RUN_WHEN: [&str; 3] = ["run:wait", "run:fail", "run:finish"];

/// Why a template can't be used; empty when it can.
pub fn validate_template(template: &PipelineTemplate) -> Vec<String> {
    let mut problems = Vec::new();
    if !slug_ok(&template.id) {
        problems.push("id: use lowercase letters, digits and dashes.".to_string());
    }
    if template.name.trim().is_empty() {
        problems.push("name: give the template a name.".to_string());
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
                let texts = [step.prompt.clone(), step.unattended.clone()]
                    .into_iter()
                    .flatten()
                    .chain(step.requires.clone().unwrap_or_default())
                    .chain(step.produces.clone().unwrap_or_default());
                for text in texts {
                    for key in placeholders(&text) {
                        let known = matches!(key.as_str(), "name" | "dir" | "implementer")
                            || key
                                .strip_prefix("inputs.")
                                .is_some_and(|id| inputs.contains(id));
                        if !known {
                            problems.push(format!("{at}: unknown placeholder {{{{{key}}}}}."));
                        }
                    }
                }
            }
            "gate" => {
                if step.text.as_deref().unwrap_or("").trim().is_empty() {
                    problems.push(format!("{at}: say what the gate waits for."));
                }
            }
            _ => problems.push(format!("{at}: type must be prompt or gate.")),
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
            ["one-task", "feature"]
        );
        for t in &all {
            assert_eq!(validate_template(t), Vec::<String>::new(), "{}", t.id);
        }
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
        assert_eq!(entries.len(), 6);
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
}
