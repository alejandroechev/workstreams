//! The agent CLI's `pipeline.*` and `ws.mode` commands (ADR 064): parity with
//! the Pipeline view, the Start dialog's pipeline choice and the mode control.

use crate::agent_protocol::AgentError;
use crate::agent_registry::{
    may_act_on, optional_str, picked_event, required_str, Caller, CommandContext, CommandOutcome,
    StateChange,
};
use crate::pipeline_templates::{self as templates, Config};
use crate::pipelines::{self, Action, PipelineRun};
use serde_json::{json, Value};

fn pipeline_error(error: String) -> AgentError {
    AgentError::new(
        "PIPELINE",
        error,
        "Read it with pipeline.get to see what it waits for.",
    )
}

fn event_error(error: String) -> AgentError {
    AgentError::new(
        "BAD_PARAM",
        error,
        "For a template without a trigger, pass when=event event=pr_event subject=<repository> or event=ado_run_failed subject=<pipeline link>.",
    )
}

fn no_pipeline() -> AgentError {
    AgentError::new(
        "NO_PIPELINE",
        "This workstream has no pipeline",
        "Choose one with pipeline.start first.",
    )
}

/// A value as the agent CLI shows it: secret inputs (a monitor key) masked.
fn masked<T: serde::Serialize>(value: T) -> Value {
    let mut value = serde_json::to_value(value).unwrap_or_default();
    templates::mask_secrets(&mut value);
    value
}

fn changed(run: &PipelineRun, notices: Vec<pipelines::Notice>, action: &str) -> CommandOutcome {
    pipelines::announce(notices);
    pipelines::kick(&run.id);
    CommandOutcome::changed(
        masked(run),
        StateChange::new("pipeline_run", &run.id, action),
    )
}

/// The workstream named by `workstream=` (an id or an exact name), else the caller's.
fn target_workstream(context: &CommandContext, params: &Value) -> Result<String, AgentError> {
    let caller = context.caller()?;
    let id = match optional_str(params, "workstream") {
        Some(wanted) => {
            let found: Vec<String> = context
                .db
                .prepare("SELECT id FROM workstreams WHERE (id = ?1 OR name = ?1) AND status <> 'archived'")
                .and_then(|mut s| s.query_map([&wanted], |r| r.get(0))?.collect())
                .map_err(|e| AgentError::new("DB", e.to_string(), "Retry in a moment."))?;
            match found.as_slice() {
                [one] => one.clone(),
                [] => {
                    return Err(AgentError::new(
                        "NO_WORKSTREAM",
                        format!("No workstream {wanted}"),
                        "Use ws.list to find it.",
                    ))
                }
                _ => {
                    return Err(AgentError::new(
                        "AMBIGUOUS",
                        format!("Several workstreams are named {wanted}"),
                        "Pass its id instead.",
                    ))
                }
            }
        }
        None => caller.workstream_id().map(str::to_string).ok_or_else(|| {
            AgentError::new(
                "NO_WORKSTREAM",
                "Say which workstream",
                "Pass workstream=<id or name>.",
            )
        })?,
    };
    may_act_on(context.db, caller, &id)?;
    Ok(id)
}

fn target_run(context: &CommandContext, params: &Value) -> Result<PipelineRun, AgentError> {
    let caller = context.caller()?;
    let id = required_str(params, "id")?;
    let run = pipelines::get(context.db, &id)
        .map_err(pipeline_error)?
        .ok_or_else(|| {
            AgentError::new(
                "NO_SUCH_RUN",
                format!("No pipeline run {id}"),
                "Use pipeline.list to see the runs.",
            )
        })?;
    may_act_on(context.db, caller, &run.workstream_id)?;
    Ok(run)
}

/// `value` as JSON: an object as given, or JSON text (`config=@-`).
fn json_param(params: &Value, key: &str) -> Result<Option<Value>, AgentError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => serde_json::from_str(text).map(Some).map_err(|e| {
            AgentError::new(
                "BAD_PARAM",
                format!("{key} is not JSON: {e}"),
                format!("Pass {key} as a JSON object."),
            )
        }),
        Some(other) => Ok(Some(other.clone())),
    }
}

/// Merges `config=` (JSON) over a base config: the run's, the thread's or the
/// template's defaults. A setting that is a map (limits, mutes, skip…) merges
/// key by key; null removes a key, or puts the whole setting back to its default.
fn merge_config(base: &Config, params: &Value) -> Result<Config, AgentError> {
    let mut merged = serde_json::to_value(base).unwrap_or_default();
    if let (Some(given), Some(target)) = (json_param(params, "config")?, merged.as_object_mut()) {
        let given = given.as_object().cloned().ok_or_else(|| {
            AgentError::new(
                "BAD_PARAM",
                "config is not a JSON object",
                "Pass config as a JSON object of settings.",
            )
        })?;
        for (key, value) in given {
            if key == "template" {
                continue;
            }
            let Value::Object(changes) = value else {
                if value.is_null() {
                    target.remove(&key);
                } else {
                    target.insert(key, value);
                }
                continue;
            };
            let mut map = match target.remove(&key) {
                Some(Value::Object(map)) => map,
                _ => Default::default(),
            };
            for (name, value) in changes {
                if value.is_null() {
                    map.remove(&name);
                } else {
                    map.insert(name, value);
                }
            }
            target.insert(key, Value::Object(map));
        }
    }
    let mut config: Config = serde_json::from_value(merged).map_err(|e| {
        AgentError::new(
            "BAD_PARAM",
            format!("config doesn't fit a pipeline: {e}"),
            "See pipeline.start's summary for its fields.",
        )
    })?;
    if !["none", "finish", "every"].contains(&config.phone.as_str()) {
        return Err(AgentError::new(
            "BAD_PARAM",
            format!("Unknown phone setting: {}", config.phone),
            "Use phone = none, finish or every.",
        ));
    }
    // A key read back masked from pipeline.get stays the one saved.
    config.restore_secrets(base);
    Ok(config)
}

fn frequency_param(params: &Value) -> Result<Option<Value>, AgentError> {
    optional_str(params, "frequency")
        .map(|text| {
            crate::pipeline_schedule::parse_frequency(&text).map_err(|e| {
                AgentError::new(
                    "BAD_PARAMS",
                    e,
                    "Use frequency=every:30m, hourly, daily:09:00 or weekly:mon:09:00.",
                )
            })
        })
        .transpose()
}

pub fn pipeline_templates(_: &CommandContext, _: &Value) -> Result<CommandOutcome, AgentError> {
    let entries = templates::list(templates::templates_dir().as_deref());
    Ok(CommandOutcome::read(
        json!({ "templates": entries, "folder": templates::templates_dir() }),
    ))
}

/// Chooses a workstream's pipeline (template, inputs, settings) and starts it
/// now, leaves it for Run now, or schedules it.
pub fn pipeline_start(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream = target_workstream(context, params)?;
    let id = optional_str(params, "template").unwrap_or_else(|| "one-task".into());
    let template = templates::find(templates::templates_dir().as_deref(), &id)
        .map_err(|e| AgentError::new("NO_TEMPLATE", e, "Use pipeline.templates to see them."))?;
    let mut inputs: std::collections::BTreeMap<String, String> = match json_param(params, "inputs")?
    {
        Some(v) => serde_json::from_value(v).map_err(|e| {
            AgentError::new(
                "BAD_PARAM",
                format!("inputs: {e}"),
                "Pass inputs as a JSON object of strings.",
            )
        })?,
        None => Default::default(),
    };
    if let (Some(text), Some(main)) = (optional_str(params, "input"), template.main_input()) {
        inputs.insert(main.id.clone(), text);
    }
    let picked = picked_event(context.db, params)?;
    let has_trigger = template.trigger.is_some();
    let topic = template.topic.clone().filter(|t| !t.trim().is_empty());
    let saved = pipelines::pipeline(context.db, &workstream)
        .map_err(pipeline_error)?
        .map(|p| p.config);
    let base = match &saved {
        Some(saved) => saved.restarted(template, inputs),
        None => Config::new(template, inputs),
    };
    let mut config = merge_config(&base, params)?;
    if let Some(saved) = &saved {
        config.restore_secrets(saved);
    }
    let frequency = frequency_param(params)?;
    let when = optional_str(params, "when").unwrap_or_else(|| {
        if frequency.is_some() {
            "schedule".into()
        } else if has_trigger || picked.is_some() || config.trigger.is_some() {
            "event".into()
        } else {
            "now".into()
        }
    });
    // Only "On an event" subscribes the thread.
    let config = config
        .on_event(when == "event", picked)
        .map_err(event_error)?;
    let problems = templates::validate_config(&config);
    if !problems.is_empty() {
        return Err(AgentError::new(
            "BAD_PARAM",
            problems.join(" "),
            "Fill in every input the template declares.",
        ));
    }
    // A monitor template's thread lives in its topic (one per source).
    if let Some(name) = topic {
        let topic_id =
            crate::handoff::active_topic(context.db, &name, None).map_err(pipeline_error)?;
        if crate::topics::topic_of(context.db, &workstream).map_err(pipeline_error)? != topic_id {
            crate::topics::move_workstream(context.db, &workstream, &topic_id)
                .map_err(pipeline_error)?;
        }
    }
    let start_at = optional_str(params, "start_at").filter(|s| !s.is_empty());
    if start_at.is_some() && when != "now" {
        return Err(AgentError::new(
            "BAD_PARAM",
            pipelines::START_AT_NEEDS_NOW,
            "Drop start_at=, or pass when=now.",
        ));
    }
    let now = pipelines::now_ms();
    let mut notices = vec![];
    match when.as_str() {
        "now" => {
            let root = crate::pipeline_commands::session_root();
            let run = pipelines::start(
                context.db,
                &root,
                &workstream,
                config,
                start_at.as_deref(),
                "manual",
                &mut notices,
            )
            .map_err(pipeline_error)?;
            Ok(changed(&run, notices, "created"))
        }
        "manual" | "schedule" | "event" => {
            let frequency = if when == "schedule" {
                Some(frequency.ok_or_else(|| {
                    AgentError::new(
                        "MISSING_PARAM",
                        "A schedule needs frequency=",
                        "Pass frequency=every:30m, hourly, daily:09:00 or weekly:mon:09:00.",
                    )
                })?)
            } else {
                None
            };
            let saved = crate::pipeline_schedule::configure(
                context.db,
                &workstream,
                &config,
                frequency.as_ref(),
                now,
            )
            .map_err(pipeline_error)?;
            Ok(CommandOutcome::changed(
                masked(saved),
                StateChange::new("workstream", &workstream, "updated"),
            ))
        }
        other => Err(AgentError::new(
            "BAD_PARAMS",
            format!("Unknown when: {other}"),
            "Use when=now, manual, schedule or event.",
        )),
    }
}

pub fn pipeline_list(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    let caller = context.caller()?;
    let only = match optional_str(params, "workstream") {
        Some(_) => Some(target_workstream(context, params)?),
        None => None,
    };
    let runs: Vec<Value> = pipelines::list(context.db, only.as_deref())
        .map_err(pipeline_error)?
        .into_iter()
        .filter(|run| may_act_on(context.db, caller, &run.workstream_id).is_ok())
        .map(|run| {
            json!({
                "id": run.id, "workstreamId": run.workstream_id, "template": run.config.template.id, "status": run.status,
                "headline": crate::pipeline_engine::headline(&run.status, &run.engine, &run.config),
                "gate": run.engine.gate.as_ref().map(|g| json!({ "id": g.id, "kind": g.kind, "step": g.step, "title": g.title })),
                "trigger": run.trigger, "createdAt": run.created_at,
            })
        })
        .collect();
    // The threads too: a monitor that hasn't run yet has no run to list.
    let mut threads = vec![];
    for p in pipelines::pipelines(context.db).map_err(pipeline_error)? {
        let wanted = only.as_ref().is_none_or(|id| *id == p.workstream_id);
        if !wanted || may_act_on(context.db, caller, &p.workstream_id).is_err() {
            continue;
        }
        let row: Option<(String, String)> = context
            .db
            .query_row(
                "SELECT name, status FROM workstreams WHERE id = ?1",
                [&p.workstream_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        let Some((name, _)) = row.filter(|(_, status)| status != "archived") else {
            continue;
        };
        threads.push(json!({
            "workstreamId": p.workstream_id, "name": name, "template": p.config.template.id,
            "trigger": p.config.trigger, "frequency": p.frequency, "paused": p.paused,
            "lastResult": p.last_result, "lastError": p.last_error,
        }));
    }
    Ok(CommandOutcome::read(
        json!({ "runs": runs, "threads": threads }),
    ))
}

/// A run (`id=`), or a workstream's pipeline: its settings, schedule and current or latest run.
pub fn pipeline_get(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    if optional_str(params, "id").is_some() {
        let run = target_run(context, params)?;
        let detail = pipelines::detail(context.db, &run.id).map_err(pipeline_error)?;
        return Ok(CommandOutcome::read(masked(detail)));
    }
    let workstream = target_workstream(context, params)?;
    let settings = pipelines::pipeline(context.db, &workstream).map_err(pipeline_error)?;
    let runs = pipelines::list(context.db, Some(&workstream)).map_err(pipeline_error)?;
    let shown = runs
        .iter()
        .find(|r| r.status != "done" && r.status != "stopped")
        .or(runs.first());
    let run = match shown {
        Some(r) => Some(pipelines::detail(context.db, &r.id).map_err(pipeline_error)?),
        None => None,
    };
    let mode = pipelines::mode_of(context.db, &workstream).map_err(pipeline_error)?;
    let events =
        crate::pipeline_events::events(context.db, &workstream, 20).map_err(pipeline_error)?;
    let notify: serde_json::Map<String, Value> = settings
        .as_ref()
        .map(|p| {
            p.config
                .template
                .steps
                .iter()
                .filter_map(|s| {
                    p.config
                        .step_notify(s)
                        .map(|n| (s.id.clone(), serde_json::to_value(n).unwrap_or_default()))
                })
                .collect()
        })
        .unwrap_or_default();
    let mut data = masked(json!({
        "workstreamId": workstream, "mode": mode, "pipeline": settings, "run": run,
        "headline": shown.map(|r| crate::pipeline_engine::headline(&r.status, &r.engine, &r.config)),
        "trigger": settings.as_ref().and_then(|p| p.config.trigger.clone()),
        "limits": settings.as_ref().and_then(|p| p.config.limits_in_force()),
        "notify": notify,
        "events": events,
        "runs": runs.iter().map(|r| json!({ "id": r.id, "status": r.status, "trigger": r.trigger, "createdAt": r.created_at })).collect::<Vec<_>>(),
    }));
    // The settings an agent reads most, next to the whole of them (`pipeline`),
    // copied once masked.
    if let Some(p) = &settings {
        let config = data["pipeline"]["config"].clone();
        data["template"] = json!({ "id": p.config.template.id, "name": p.config.template.name });
        data["paused"] = json!(p.paused);
        data["phone"] = config["phone"].clone();
        data["inputs"] = config["inputs"].clone();
        data["mutes"] = json!(p.config.mutes);
        data["thresholds"] = json!(p.config.thresholds);
    }
    Ok(CommandOutcome::read(data))
}

/// Delivers an event to the Pipeline threads that watch it, as a native
/// source would (for trying a monitor out, and for an agent's own events).
pub fn pipeline_event(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    context.caller()?;
    let source = required_str(params, "source")?;
    let subject = required_str(params, "subject")?;
    let title = required_str(params, "title")?;
    let event = crate::pipeline_events::Event {
        dedup_key: optional_str(params, "key").unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        payload: json_param(params, "payload")?.unwrap_or_else(|| json!({})),
        at: pipelines::now_ms(),
        source,
        subject,
        title,
    };
    let mut notices = vec![];
    let delivery = crate::pipeline_events::deliver_event(
        context.db,
        &crate::pipeline_commands::session_root(),
        &event,
        &mut notices,
    )
    .map_err(|e| {
        AgentError::new(
            "BAD_PARAMS",
            e,
            "source = sync_problem | pr_event | ado_run_failed; key and title are required.",
        )
    })?;
    pipelines::announce(notices);
    for run in &delivery.started {
        pipelines::kick(run);
    }
    Ok(CommandOutcome::changed(
        serde_json::to_value(&delivery).unwrap_or_default(),
        StateChange::new("pipeline_event", &event.dedup_key, "delivered"),
    ))
}

pub fn pipeline_run_now(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream = target_workstream(context, params)?;
    let mut notices = vec![];
    let run = crate::pipeline_schedule::run_now(
        context.db,
        &crate::pipeline_commands::session_root(),
        &workstream,
        &mut notices,
    )
    .map_err(pipeline_error)?;
    Ok(changed(&run, notices, "created"))
}

/// Sets (`frequency=`), clears (`frequency=off`), pauses or resumes (`paused=`) a schedule.
pub fn pipeline_schedule(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    let workstream = target_workstream(context, params)?;
    let now = pipelines::now_ms();
    if optional_str(params, "frequency").as_deref() == Some("off") {
        crate::pipeline_schedule::set_schedule(context.db, &workstream, None, now)
            .map_err(pipeline_error)?;
    } else if let Some(frequency) = frequency_param(params)? {
        crate::pipeline_schedule::set_schedule(context.db, &workstream, Some(&frequency), now)
            .map_err(pipeline_error)?;
    }
    if let Some(paused) = optional_str(params, "paused") {
        let paused = match paused.as_str() {
            "true" | "yes" | "1" => true,
            "false" | "no" | "0" => false,
            other => {
                return Err(AgentError::new(
                    "BAD_PARAMS",
                    format!("paused={other}"),
                    "Use paused=true or paused=false.",
                ))
            }
        };
        crate::pipeline_schedule::set_paused(context.db, &workstream, paused, now)
            .map_err(pipeline_error)?;
    }
    let saved = pipelines::pipeline(context.db, &workstream)
        .map_err(pipeline_error)?
        .ok_or_else(no_pipeline)?;
    Ok(CommandOutcome::changed(
        masked(saved),
        StateChange::new("workstream", &workstream, "updated"),
    ))
}

fn act(
    context: &CommandContext,
    params: &Value,
    action: Action,
    label: &str,
) -> Result<CommandOutcome, AgentError> {
    let run = target_run(context, params)?;
    let gate_bound = !matches!(
        action,
        Action::Stop | Action::UpdateConfig(_) | Action::Pause | Action::Continue
    );
    let gate = if gate_bound {
        Some(required_str(params, "gate")?)
    } else {
        None
    };
    let mut notices = vec![];
    let run = pipelines::act(context.db, &run.id, action, gate.as_deref(), &mut notices)
        .map_err(pipeline_error)?;
    // A run that ended lets the thread's queued events start the next one.
    if run.status == "done" || run.status == "stopped" {
        if let Ok(Some(next)) = crate::pipeline_events::settle(
            context.db,
            &crate::pipeline_commands::session_root(),
            &run.workstream_id,
            &mut notices,
        ) {
            pipelines::kick(&next);
        }
    }
    Ok(changed(&run, notices, label))
}

pub fn pipeline_approve(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    act(context, params, Action::Approve, "approved")
}

pub fn pipeline_request_changes(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    let text = required_str(params, "text")?;
    act(
        context,
        params,
        Action::RequestChanges(text),
        "changes_requested",
    )
}

pub fn pipeline_answer(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    let text = required_str(params, "text")?;
    act(context, params, Action::Answer(text), "answered")
}

pub fn pipeline_retry(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    act(context, params, Action::Retry, "retried")
}

pub fn pipeline_resume(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    let text = required_str(params, "text")?;
    act(context, params, Action::Resume(text), "resumed")
}

pub fn pipeline_stop(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    act(context, params, Action::Stop, "stopped")
}

pub fn pipeline_continue(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    act(context, params, Action::Continue, "continued")
}

/// Changes a thread's saved settings (`workstream=`), its current run's
/// included, as saving them in the Pipeline view does; `when=event|manual`
/// turns its event trigger on or off, and `event=` with `subject=` changes
/// what a template without a trigger runs on.
fn update_thread(context: &CommandContext, params: &Value) -> Result<CommandOutcome, AgentError> {
    let workstream = target_workstream(context, params)?;
    let saved = pipelines::pipeline(context.db, &workstream)
        .map_err(pipeline_error)?
        .ok_or_else(no_pipeline)?;
    let mut config = merge_config(&saved.config, params)?;
    let picked = picked_event(context.db, params)?;
    match optional_str(params, "when").as_deref() {
        None if picked.is_none() => {}
        None | Some("event") => config = config.on_event(true, picked).map_err(event_error)?,
        Some("manual") => config = config.on_event(false, picked).map_err(event_error)?,
        Some(other) => {
            return Err(AgentError::new(
                "BAD_PARAMS",
                format!("Unknown when: {other}"),
                "Use when=event or manual; pipeline.schedule sets a schedule.",
            ))
        }
    }
    let mut notices = vec![];
    pipelines::set_config(context.db, &workstream, &config).map_err(pipeline_error)?;
    if let Some(run) = pipelines::current(context.db, &workstream).map_err(pipeline_error)? {
        let action = Action::UpdateConfig(Box::new(config));
        pipelines::act(context.db, &run.id, action, None, &mut notices).map_err(pipeline_error)?;
    }
    pipelines::announce(notices);
    let saved = pipelines::pipeline(context.db, &workstream)
        .map_err(pipeline_error)?
        .ok_or_else(no_pipeline)?;
    Ok(CommandOutcome::changed(
        masked(saved),
        StateChange::new("workstream", &workstream, "updated"),
    ))
}

pub fn pipeline_update_config(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    if optional_str(params, "id").is_none() && optional_str(params, "workstream").is_some() {
        if ["config", "when", "event"]
            .iter()
            .all(|key| params.get(key).is_none())
        {
            return Err(AgentError::new(
                "MISSING_PARAM",
                "config is required",
                "Pass config as a JSON object of the settings to change, when=event|manual, or event= and subject=.",
            ));
        }
        return update_thread(context, params);
    }
    let run = target_run(context, params)?;
    if params.get("config").is_none() {
        return Err(AgentError::new(
            "MISSING_PARAM",
            "config is required",
            "Pass config as a JSON object of the run's settings.",
        ));
    }
    let config = merge_config(&run.config, params)?;
    act(
        context,
        params,
        Action::UpdateConfig(Box::new(config)),
        "config_changed",
    )
}

pub fn pipeline_kill_step(
    context: &CommandContext,
    params: &Value,
) -> Result<CommandOutcome, AgentError> {
    let run = target_run(context, params)?;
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
                "Add execution=<engine.execution from pipeline.get>: the turn you mean to kill.",
            )
        })?;
    let mut notices = vec![];
    let run = pipelines::kill_step(context.db, &run.id, execution, &mut notices)
        .map_err(pipeline_error)?;
    Ok(changed(&run, notices, "killed"))
}

/// `ws.mode`: switches a workstream's main tile to another mode. The app's UI
/// does the switch (it owns the tile's process), so this resolves the tile and
/// relays; a session can't switch its own workstream mid-turn.
pub fn ws_mode(context: &CommandContext, params: &Value) -> Result<CommandOutcome, AgentError> {
    let workstream = target_workstream(context, params)?;
    let to = required_str(params, "mode")?;
    if !pipelines::MODES.contains(&to.as_str()) {
        return Err(AgentError::new(
            "BAD_PARAMS",
            format!("Unknown mode {to}"),
            "Use mode=conversation, pairing or pipeline.",
        ));
    }
    let (tile, tile_type, _) = pipelines::main_tile(context.db, &workstream)
        .map_err(pipeline_error)?
        .ok_or_else(|| {
            AgentError::new(
                "NO_MAIN_TILE",
                "This workstream has no Conversation, Pairing or Pipeline tile",
                "Start one with ws.branch_off or the Start dialog.",
            )
        })?;
    if pipelines::tile_type_of(&to) == Some(tile_type.as_str()) {
        return Err(AgentError::new(
            "SAME_MODE",
            format!(
                "The workstream is already in {} mode",
                pipelines::mode_label(&to)
            ),
            "Nothing to switch.",
        ));
    }
    if let Caller::Agent { tile_id, .. } = context.caller()? {
        if *tile_id == tile {
            return Err(AgentError::new(
                "SWITCH_SELF",
                "A session can't switch its own workstream: it is mid-turn running this command",
                "Ask the human to use the mode control once your turn is over.",
            ));
        }
    }
    // A pipeline mid-step refuses here already, before the UI stops anything.
    if let Some(run) = pipelines::current(context.db, &workstream).map_err(pipeline_error)? {
        if tile_type == "pipeline" && run.engine.running.is_some() {
            return Err(AgentError::new(
                "SWITCH_BUSY",
                crate::pipeline_engine::BUSY,
                "Try again once the step ended.",
            ));
        }
    }
    let force = optional_str(params, "force").is_some_and(|f| f == "true");
    Ok(CommandOutcome::read(
        json!({ "relay": { "tile_id": tile, "cmd": "ws.mode", "params": { "mode": to, "force": force } } }),
    ))
}

#[cfg(test)]
#[path = "pipeline_agent_tests.rs"]
mod tests;
