//! Tests of `pipeline_engine.rs`, which includes them under `#[cfg(test)]`.
//! They follow `src/domain/__tests__/pipeline-engine.test.ts` case by case.

use super::*;
use crate::pipeline_templates::{builtins, Config, EventPrompt};

fn template(id: &str) -> crate::pipeline_templates::PipelineTemplate {
    builtins().into_iter().find(|t| t.id == id).unwrap()
}

fn feature() -> Config {
    let mut inputs = BTreeMap::new();
    inputs.insert("idea".to_string(), "Add a --version flag".to_string());
    Config::new(template("feature"), inputs)
}

fn one_task() -> Config {
    let mut inputs = BTreeMap::new();
    inputs.insert(
        "prompt".to_string(),
        "Summarise this week's PRs".to_string(),
    );
    Config::new(template("one-task"), inputs)
}

fn skip(mut config: Config, ids: &[&str]) -> Config {
    for id in ids {
        config.skip.insert((*id).into(), true);
    }
    config
}

fn fresh(config: &Config) -> EngineState {
    new_engine(config, None, false, &BTreeMap::new()).0
}

fn ok(answer: &str) -> Outcome {
    Outcome::Ok {
        answer: Some(answer.into()),
    }
}

/// Advances, starts the next turn and ends it with `answer`, until the run
/// stops at a gate or finishes. Returns the turns and every effect.
fn drive(
    config: &Config,
    state: &mut EngineState,
    answer: impl Fn(&str) -> Outcome,
) -> (Vec<String>, Vec<Effect>) {
    let mut turns = vec![];
    let mut effects = vec![];
    for _ in 0..50 {
        effects.extend(advance(state, config));
        if pending_check(state, config).is_some() {
            effects.extend(resolve_check(state, config, &[]));
            continue;
        }
        let Some(spawn) = begin_step(state, config) else {
            break;
        };
        turns.push(match &spawn.event_id {
            Some(id) => format!("event:{id}"),
            None => spawn.step.clone(),
        });
        effects.extend(complete_step(state, config, answer(&spawn.step)));
    }
    (turns, effects)
}

fn gate_id(state: &EngineState) -> String {
    state.gate.as_ref().unwrap().id.clone()
}

#[test]
fn the_feature_template_runs_every_step_and_waits_at_each_gate_that_is_on() {
    let config = feature();
    let mut state = fresh(&config);
    assert_eq!(drive(&config, &mut state, |_| ok("Done.")).0, ["grill"]);
    let gate = state.gate.clone().unwrap();
    assert_eq!(
        (
            gate.kind.as_str(),
            gate.step.as_str(),
            gate.review.as_deref()
        ),
        ("approve", "grill-gate", Some("grill"))
    );
    approve_gate(&mut state, &config, Some(&gate.id)).unwrap();
    assert_eq!(drive(&config, &mut state, |_| ok("Done.")).0, ["spec"]);
    approve_gate(&mut state, &config, None).unwrap();
    assert_eq!(
        drive(&config, &mut state, |_| ok("Done.")).0,
        ["plan", "implement", "review", "validate"]
    );
    assert_eq!(state.steps["plan-gate"], StepState::Skipped);
    assert_eq!(state.gate.as_ref().unwrap().step, "ship-gate");
    approve_gate(&mut state, &config, None).unwrap();
    let (_, effects) = drive(&config, &mut state, |_| ok("Done."));
    assert_eq!(state.status, "done");
    assert!(effects.iter().any(|e| matches!(
        e,
        Effect::Notify {
            event: "finish",
            ..
        }
    )));
}

#[test]
fn a_step_goes_on_alone_when_the_gate_after_it_is_off_even_if_the_gate_turns_on_meanwhile() {
    let config = skip(feature(), &["grill-gate", "acceptance-gate"]);
    let mut state = fresh(&config);
    assert_eq!(
        drive(&config, &mut state, |_| ok("Done.")).0,
        ["grill", "spec", "plan", "implement", "review", "validate"]
    );

    let unattended = skip(feature(), &["grill-gate"]);
    let mut state = fresh(&unattended);
    advance(&mut state, &unattended);
    let spawn = begin_step(&mut state, &unattended).unwrap();
    assert!(spawn
        .prompt
        .contains("Nobody answers the grill in this run"));
    assert!(spawn.prompt.contains("Add a --version flag"));
    assert!(spawn.first);
    let turned_on = feature();
    complete_step(&mut state, &turned_on, ok("Converged."));
    let (_, effects) = drive(&turned_on, &mut state, |_| ok("Done."));
    assert_eq!(state.steps["grill-gate"], StepState::Skipped);
    assert!(effects
        .iter()
        .any(|e| matches!(e, Effect::Log { text, .. } if text.contains("ran unattended"))));
}

#[test]
fn a_run_starts_at_a_chosen_step_naming_the_files_already_there() {
    let config = feature();
    let mut existing = BTreeMap::new();
    existing.insert(
        "grill".to_string(),
        vec!["files/features/add-a-version-flag/grill-me.md".to_string()],
    );
    let (mut state, effects) = new_engine(&config, Some("spec"), true, &existing);
    assert_eq!(state.steps["grill"], StepState::Skipped);
    assert_eq!(state.steps["grill-gate"], StepState::Skipped);
    assert!(effects.iter().any(|e| matches!(e, Effect::Log { text, .. }
        if text == "Skipped: the run started at Spec · Acceptance. Already there: files/features/add-a-version-flag/grill-me.md.")));
    advance(&mut state, &config);
    let spawn = begin_step(&mut state, &config).unwrap();
    assert_eq!(spawn.step, "spec");
    assert!(!spawn.first, "the session already exists");
}

#[test]
fn the_review_step_fails_on_its_marker() {
    let config = skip(feature(), &["grill-gate", "acceptance-gate"]);
    let mut state = fresh(&config);
    drive(&config, &mut state, |step| {
        ok(if step == "review" {
            "**REVIEW FAILED:** 2 major findings open"
        } else {
            "Done."
        })
    });
    assert_eq!(state.status, "failed");
    let gate = state.gate.as_ref().unwrap();
    assert_eq!(
        (gate.kind.as_str(), gate.step.as_str(), gate.text.as_str()),
        ("failure", "review", "2 major findings open")
    );
}

#[test]
fn a_step_cant_go_on_without_the_files_it_requires() {
    let config = skip(feature(), &["grill-gate"]);
    let (mut state, _) = new_engine(&config, Some("spec"), true, &BTreeMap::new());
    advance(&mut state, &config);
    begin_step(&mut state, &config).unwrap();
    let wanted = vec!["files/features/add-a-version-flag/acceptance.md".to_string()];
    assert_eq!(running_requires(&state, &config), wanted);
    assert!(matches!(
        requires_guard(&state, &config, ok("Wrote spec.md"), &wanted),
        Outcome::Failed { no_retry: true, .. }
    ));
    complete_step(&mut state, &config, ok("Done."));
    advance(&mut state, &config);
    assert_eq!(pending_check(&state, &config).unwrap().1, wanted);
    resolve_check(&mut state, &config, &wanted);
    let gate = state.gate.as_ref().unwrap();
    assert_eq!(
        (gate.kind.as_str(), gate.step.as_str()),
        ("failure", "spec")
    );
    retry_step(&mut state, None).unwrap();
    advance(&mut state, &config);
    assert!(
        pending_check(&state, &config).is_some(),
        "retry checks again"
    );
}

#[test]
fn changes_run_the_step_again_and_come_back_to_the_same_gate() {
    let config = feature();
    let mut state = fresh(&config);
    drive(&config, &mut state, |_| ok("Done."));
    approve_gate(&mut state, &config, None).unwrap();
    drive(&config, &mut state, |_| ok("Done."));
    let first = gate_id(&state);
    assert_eq!(
        request_changes(&mut state, &config, "  ", None).unwrap_err(),
        "Say what should change."
    );
    request_changes(
        &mut state,
        &config,
        "Add a test for the phone",
        Some(&first),
    )
    .unwrap();
    advance(&mut state, &config);
    let spawn = begin_step(&mut state, &config).unwrap();
    assert_eq!(spawn.step, "spec");
    assert!(spawn.prompt.contains("Add a test for the phone"));
    complete_step(&mut state, &config, ok("Updated."));
    drive(&config, &mut state, |_| ok("Done."));
    assert_eq!(state.gate.as_ref().unwrap().step, "acceptance-gate");
    assert_eq!(
        approve_gate(&mut state, &config, Some(&first)).unwrap_err(),
        STALE_GATE
    );
}

#[test]
fn an_answer_resumes_the_step() {
    let config = one_task();
    let mut state = fresh(&config);
    advance(&mut state, &config);
    begin_step(&mut state, &config).unwrap();
    complete_step(
        &mut state,
        &config,
        Outcome::NeedsInput {
            answer: "NEEDS INPUT: which repo?".into(),
            question: "Which repo?".into(),
        },
    );
    let gate = state.gate.clone().unwrap();
    assert_eq!(
        (gate.kind.as_str(), gate.question.as_deref()),
        ("question", Some("Which repo?"))
    );
    answer_question(&mut state, &config, "workstreams", Some(&gate.id)).unwrap();
    advance(&mut state, &config);
    assert!(begin_step(&mut state, &config)
        .unwrap()
        .prompt
        .contains("The user's answer: workstreams"));
}

#[test]
fn a_crashed_step_retries_as_often_as_it_allows() {
    let config = one_task();
    let crash = || Outcome::Failed {
        error: "exit 1".into(),
        no_retry: false,
        session_started: false,
    };
    let mut state = fresh(&config);
    assert_eq!(drive(&config, &mut state, |_| crash()).0, ["task", "task"]);
    assert_eq!(state.gate.as_ref().unwrap().kind, "failure");
    let mut none = one_task();
    none.template.steps[0].retries = Some(0);
    let mut state = fresh(&none);
    assert_eq!(drive(&none, &mut state, |_| crash()).0, ["task"]);
}

#[test]
fn one_task_finishes_with_its_answer() {
    let config = one_task();
    let mut state = fresh(&config);
    let (_, effects) = drive(&config, &mut state, |_| ok("12 PRs merged, 3 waiting."));
    assert_eq!(state.status, "done");
    assert!(effects.iter().any(|e| matches!(e, Effect::Notify { event: "finish", text, .. } if text == "12 PRs merged, 3 waiting.")));
    assert_eq!(
        stop_run(&mut state, &config, None).unwrap_err(),
        "The run is already done."
    );
}

#[test]
fn stepping_in_pauses_between_steps_and_goes_on_at_the_next() {
    let config = skip(feature(), &["grill-gate", "acceptance-gate"]);
    let (mut state, _) = new_engine(&config, Some("implement"), true, &BTreeMap::new());
    advance(&mut state, &config);
    begin_step(&mut state, &config).unwrap();
    assert_eq!(pause(&mut state, &config).unwrap_err(), BUSY);
    complete_step(&mut state, &config, ok("Implemented."));
    advance(&mut state, &config);
    pause(&mut state, &config).unwrap();
    assert!(state.paused);
    advance(&mut state, &config);
    assert!(begin_step(&mut state, &config).is_none());
    assert_eq!(headline("running", &state, &config), "Paused");
    resume(&mut state, &config);
    advance(&mut state, &config);
    assert_eq!(begin_step(&mut state, &config).unwrap().step, "review");
}

#[test]
fn a_run_at_a_gate_keeps_waiting_and_the_headline_names_the_step() {
    let config = feature();
    let mut state = fresh(&config);
    advance(&mut state, &config);
    assert_eq!(headline("running", &state, &config), "Step 1/10: Grill");
    drive(&config, &mut state, |_| ok("Done."));
    pause(&mut state, &config).unwrap();
    assert!(
        state.paused,
        "approved meanwhile, it still waits for Pipeline mode"
    );
    assert_eq!(state.status, "waiting");
    assert_eq!(headline("waiting", &state, &config), "Waiting for you");
    let gate = state.gate.clone().unwrap().id;
    approve_gate(&mut state, &config, Some(&gate)).unwrap();
    advance(&mut state, &config);
    assert!(begin_step(&mut state, &config).is_none());
    resume(&mut state, &config);
    advance(&mut state, &config);
    assert_eq!(begin_step(&mut state, &config).unwrap().step, "spec");
}

#[test]
fn event_prompts_run_after_their_step_and_their_chain_after_them() {
    let mut config = one_task();
    config.events = vec![
        EventPrompt {
            id: "notify".into(),
            when: "after:task".into(),
            text: "Post it".into(),
        },
        EventPrompt {
            id: "chain".into(),
            when: "event:notify".into(),
            text: "Then this".into(),
        },
        EventPrompt {
            id: "end".into(),
            when: "run:finish".into(),
            text: "Wrap up".into(),
        },
    ];
    let mut state = fresh(&config);
    assert_eq!(
        drive(&config, &mut state, |_| ok("Done.")).0,
        ["task", "event:notify", "event:chain", "event:end"]
    );
}

#[test]
fn the_state_round_trips_as_the_frontend_reads_it() {
    let config = feature();
    let mut state = fresh(&config);
    drive(&config, &mut state, |_| ok("Done."));
    let json = serde_json::to_value(&state).unwrap();
    assert_eq!(json["status"], "waiting");
    assert_eq!(json["steps"]["grill"], "done");
    assert_eq!(json["gate"]["kind"], "approve");
    assert_eq!(json["gate"]["review"], "grill");
    assert!(json["queue"].is_array());
    assert!(json["gate"]["continuation"].is_array());
    assert_eq!(json["gate"]["id"], "g1");
    let back: EngineState = serde_json::from_value(json).unwrap();
    assert_eq!(back, state);
}
