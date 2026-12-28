//! Tauri commands for pipelines and modes (ADR 064).
// @test-skip: thin Tauri wrappers; the logic and its tests are in pipelines.rs

use crate::pipeline_templates::{self as templates, Config, PipelineTemplate, TemplateEntry};
use crate::pipelines::{self, Action, Notice, Pipeline, PipelineRun, RunDetail};
use crate::AppState;
use std::collections::BTreeMap;
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, State};

pub fn session_root() -> PathBuf {
    crate::diagram_image::default_state_root().unwrap_or_else(|| PathBuf::from(".copilot-state"))
}

/// Turns what a pipeline changed into the events the UI listens for.
pub fn emit_notice(app: &AppHandle, notice: Notice) {
    let _ = match notice {
        Notice::Run(id) => app.emit("pipeline-run", serde_json::json!({ "id": id })),
        Notice::Inbox => app.emit(
            "state-changed",
            serde_json::json!({"entity": "agent_message", "id": "", "action": "added"}),
        ),
        Notice::Phone => app.emit(
            "state-changed",
            serde_json::json!({"entity": "companion_message", "id": "", "action": "added"}),
        ),
        Notice::Workstreams => app.emit(
            "state-changed",
            serde_json::json!({"entity": "workstream", "id": "", "action": "updated"}),
        ),
    };
}

pub fn announce(app: &AppHandle, notices: Vec<Notice>) {
    let mut seen = vec![];
    for notice in notices {
        if !seen.contains(&notice) {
            emit_notice(app, notice.clone());
            seen.push(notice);
        }
    }
}

#[tauri::command]
pub(crate) fn pipeline_templates() -> Vec<TemplateEntry> {
    templates::list(templates::templates_dir().as_deref())
}

/// Save as template: writes `<id>.yaml` in the templates folder.
#[tauri::command]
pub(crate) fn pipeline_template_save(template: PipelineTemplate) -> Result<String, String> {
    let dir = templates::templates_dir().ok_or("No home folder to keep templates in.")?;
    templates::save(&dir, &template).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) fn pipeline_settings(
    state: State<'_, AppState>,
    workstream_id: String,
) -> Result<Option<Pipeline>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipelines::pipeline(&db, &workstream_id)
}

/// Which workstreams' pipelines run on their own, for the sidebar.
#[tauri::command]
pub(crate) fn pipeline_automations(
    state: State<'_, AppState>,
) -> Result<Vec<pipelines::Automation>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipelines::automations(&db)
}

#[tauri::command]
pub(crate) fn pipeline_set_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
    config: Config,
) -> Result<(), String> {
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        pipelines::set_config(&db, &workstream_id, &config)?;
    }
    // A monitor thread's mutes or thresholds are read by its source at once.
    announce(&app, vec![Notice::Workstreams]);
    Ok(())
}

/// Saves the settings and the schedule together (applying the setup form).
#[tauri::command]
pub(crate) fn pipeline_configure(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
    config: Config,
    frequency: Option<serde_json::Value>,
) -> Result<Pipeline, String> {
    let p = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        crate::pipeline_schedule::configure(
            &db,
            &workstream_id,
            &config,
            frequency.as_ref(),
            pipelines::now_ms(),
        )?
    };
    announce(&app, vec![Notice::Workstreams]);
    Ok(p)
}

/// Which earlier steps' files already exist in the workstream's session (C3).
#[tauri::command]
pub(crate) fn pipeline_existing_files(
    state: State<'_, AppState>,
    workstream_id: String,
    config: Config,
) -> Result<BTreeMap<String, Vec<String>>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let session = pipelines::session_of(&db, &workstream_id)?;
    Ok(pipelines::existing_files(
        &session_root(),
        &session,
        &config,
        "",
    ))
}

#[tauri::command]
pub(crate) fn pipeline_start(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
    config: Config,
    start_at: Option<String>,
) -> Result<PipelineRun, String> {
    let mut notices = vec![];
    let run = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        pipelines::start(
            &db,
            &session_root(),
            &workstream_id,
            config,
            start_at.as_deref(),
            "manual",
            &mut notices,
        )?
    };
    announce(&app, notices);
    pipelines::kick(&run.id);
    Ok(run)
}

#[tauri::command]
pub(crate) fn pipeline_runs(
    state: State<'_, AppState>,
    workstream_id: Option<String>,
) -> Result<Vec<PipelineRun>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipelines::list(&db, workstream_id.as_deref())
}

#[tauri::command]
pub(crate) fn pipeline_run(state: State<'_, AppState>, id: String) -> Result<RunDetail, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    pipelines::detail(&db, &id)
}

fn action(
    app: &AppHandle,
    state: &State<'_, AppState>,
    id: &str,
    action: Action,
    gate_id: Option<String>,
) -> Result<PipelineRun, String> {
    let mut notices = vec![];
    let (run, next) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let run = pipelines::act(&db, id, action, gate_id.as_deref(), &mut notices)?;
        // A run that ended lets the thread's queued events start the next one.
        let next = if run.status == "done" || run.status == "stopped" {
            crate::pipeline_events::settle(&db, &session_root(), &run.workstream_id, &mut notices)
                .unwrap_or(None)
        } else {
            None
        };
        (run, next)
    };
    announce(app, notices);
    pipelines::kick(id);
    if let Some(next) = next {
        pipelines::kick(&next);
    }
    Ok(run)
}

/// A thread's monitor events, newest first: queued, taken by a run, or skipped with why.
#[tauri::command]
pub(crate) fn pipeline_events(
    state: State<'_, AppState>,
    workstream_id: String,
) -> Result<Vec<crate::pipeline_events::StoredEvent>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    crate::pipeline_events::events(&db, &workstream_id, 50)
}

#[tauri::command]
pub(crate) fn pipeline_approve(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    gate_id: Option<String>,
) -> Result<PipelineRun, String> {
    action(&app, &state, &id, Action::Approve, gate_id)
}

#[tauri::command]
pub(crate) fn pipeline_request_changes(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    text: String,
    gate_id: Option<String>,
) -> Result<PipelineRun, String> {
    action(&app, &state, &id, Action::RequestChanges(text), gate_id)
}

#[tauri::command]
pub(crate) fn pipeline_answer(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    text: String,
    gate_id: Option<String>,
) -> Result<PipelineRun, String> {
    action(&app, &state, &id, Action::Answer(text), gate_id)
}

#[tauri::command]
pub(crate) fn pipeline_stop(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<PipelineRun, String> {
    action(&app, &state, &id, Action::Stop, None)
}

#[tauri::command]
pub(crate) fn pipeline_retry(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    gate_id: Option<String>,
) -> Result<PipelineRun, String> {
    action(&app, &state, &id, Action::Retry, gate_id)
}

#[tauri::command]
pub(crate) fn pipeline_resume(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    text: String,
    gate_id: Option<String>,
) -> Result<PipelineRun, String> {
    action(&app, &state, &id, Action::Resume(text), gate_id)
}

#[tauri::command]
pub(crate) fn pipeline_continue(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<PipelineRun, String> {
    action(&app, &state, &id, Action::Continue, None)
}

#[tauri::command]
pub(crate) fn pipeline_update_config(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    config: Config,
) -> Result<PipelineRun, String> {
    action(
        &app,
        &state,
        &id,
        Action::UpdateConfig(Box::new(config)),
        None,
    )
}

#[tauri::command]
pub(crate) fn pipeline_kill_step(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    execution: u64,
) -> Result<PipelineRun, String> {
    let mut notices = vec![];
    let run = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        pipelines::kill_step(&db, &id, execution, &mut notices)?
    };
    announce(&app, notices);
    pipelines::kick(&id);
    Ok(run)
}

/// Records a mode switch once the UI handed the session over (ADR 064).
#[tauri::command]
pub(crate) fn workstream_set_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
    tile_id: String,
    mode: String,
    config_json: String,
) -> Result<String, String> {
    let mut notices = vec![];
    let (switched, next) = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let switched = pipelines::set_mode(
            &db,
            &workstream_id,
            &tile_id,
            &mode,
            &config_json,
            &mut notices,
        )?;
        // Back in Pipeline: events queued meanwhile run as one batch.
        let next = if mode == "pipeline" {
            crate::pipeline_events::settle(&db, &session_root(), &workstream_id, &mut notices)
                .unwrap_or(None)
        } else {
            None
        };
        (switched, next)
    };
    announce(&app, notices);
    for run in switched.kick.iter().chain(next.iter()) {
        pipelines::kick(run);
    }
    Ok(switched.config_json)
}

#[tauri::command]
pub(crate) fn pipeline_set_schedule(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
    frequency: Option<serde_json::Value>,
) -> Result<Pipeline, String> {
    let p = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        crate::pipeline_schedule::set_schedule(
            &db,
            &workstream_id,
            frequency.as_ref(),
            pipelines::now_ms(),
        )?
    };
    announce(&app, vec![Notice::Workstreams]);
    Ok(p)
}

#[tauri::command]
pub(crate) fn pipeline_pause_schedule(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
    paused: bool,
) -> Result<(), String> {
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        crate::pipeline_schedule::set_paused(&db, &workstream_id, paused, pipelines::now_ms())?;
    }
    announce(&app, vec![Notice::Workstreams]);
    Ok(())
}

#[tauri::command]
pub(crate) fn pipeline_run_now(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
) -> Result<PipelineRun, String> {
    let mut notices = vec![];
    let run = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        crate::pipeline_schedule::run_now(&db, &session_root(), &workstream_id, &mut notices)?
    };
    announce(&app, notices);
    pipelines::kick(&run.id);
    Ok(run)
}

/// The scheduler: one pass every 20 s, on its own thread.
pub fn spawn_scheduler(app: AppHandle, db: std::sync::Arc<std::sync::Mutex<rusqlite::Connection>>) {
    std::thread::spawn(move || {
        let mut last: Option<i64> = None;
        loop {
            let now = pipelines::now_ms();
            let active_since =
                last.filter(|l| now - l <= crate::pipeline_schedule::MAX_TICK_GAP_MS);
            let mut notices = vec![];
            let started = match db.lock() {
                Ok(conn) => crate::pipeline_schedule::tick(
                    &conn,
                    &session_root(),
                    now,
                    active_since,
                    &|session| {
                        crate::session_poller::session_state_dir(session)
                            .map(|dir| crate::session_poller::check_process_alive(&dir))
                            .unwrap_or(false)
                    },
                    &mut notices,
                )
                .unwrap_or_else(|error| {
                    eprintln!("[pipeline] scheduler pass failed: {error}");
                    vec![]
                }),
                Err(_) => vec![],
            };
            announce(&app, notices);
            for run in started {
                pipelines::kick(&run);
            }
            last = Some(now);
            std::thread::sleep(std::time::Duration::from_millis(
                crate::pipeline_schedule::TICK_MS,
            ));
        }
    });
}

/// A reply in a Pipeline workstream's phone thread (ADR 064, D11).
#[tauri::command]
pub(crate) fn pipeline_phone_reply(
    app: AppHandle,
    state: State<'_, AppState>,
    workstream_id: String,
    text: String,
    gate_id: Option<String>,
    run_id: Option<String>,
) -> Result<PipelineRun, String> {
    let mut notices = vec![];
    let run = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        pipelines::phone_reply_to_workstream(
            &db,
            &session_root(),
            &workstream_id,
            &text,
            gate_id.as_deref(),
            run_id.as_deref(),
            &mut notices,
        )?
    };
    announce(&app, notices);
    pipelines::kick(&run.id);
    Ok(run)
}
