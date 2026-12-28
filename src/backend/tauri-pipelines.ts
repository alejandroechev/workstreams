/** Pipelines over the native `pipeline_*` commands (ADR 064). */
import { invoke } from "@tauri-apps/api/core";
import type { PipelineRun, PipelineRunDetail } from "../domain/pipeline-engine";
import type { PipelineAutomation, PipelineConfig, PipelineSettings, PipelineTemplate, StoredMonitorEvent, TemplateEntry } from "../domain/pipelines";
import type { ScheduleFrequency } from "../domain/schedules";
import type { PipelinesPort } from "./types";

export class TauriPipelines implements PipelinesPort {
  templates(): Promise<TemplateEntry[]> {
    return invoke<TemplateEntry[]>("pipeline_templates");
  }
  events(workstreamId: string): Promise<StoredMonitorEvent[]> {
    return invoke<StoredMonitorEvent[]>("pipeline_events", { workstreamId });
  }
  saveTemplate(template: PipelineTemplate): Promise<string> {
    return invoke<string>("pipeline_template_save", { template });
  }
  async settings(workstreamId: string): Promise<PipelineSettings | null> {
    return (await invoke<PipelineSettings | null>("pipeline_settings", { workstreamId })) ?? null;
  }
  automations(): Promise<PipelineAutomation[]> {
    return invoke<PipelineAutomation[]>("pipeline_automations");
  }
  setSettings(workstreamId: string, config: PipelineConfig): Promise<void> {
    return invoke("pipeline_set_settings", { workstreamId, config });
  }
  existingFiles(workstreamId: string, config: PipelineConfig): Promise<Record<string, string[]>> {
    return invoke<Record<string, string[]>>("pipeline_existing_files", { workstreamId, config });
  }
  start(workstreamId: string, config: PipelineConfig, startAt?: string | null): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_start", { workstreamId, config, startAt: startAt ?? null });
  }
  runs(workstreamId?: string | null): Promise<PipelineRun[]> {
    return invoke<PipelineRun[]>("pipeline_runs", { workstreamId: workstreamId ?? null });
  }
  run(id: string): Promise<PipelineRunDetail> {
    return invoke<PipelineRunDetail>("pipeline_run", { id });
  }
  approve(id: string, gateId: string): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_approve", { id, gateId });
  }
  requestChanges(id: string, text: string, gateId: string): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_request_changes", { id, text, gateId });
  }
  answer(id: string, text: string, gateId: string): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_answer", { id, text, gateId });
  }
  retry(id: string, gateId: string): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_retry", { id, gateId });
  }
  resume(id: string, text: string, gateId: string): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_resume", { id, text, gateId });
  }
  stop(id: string): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_stop", { id });
  }
  continueRun(id: string): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_continue", { id });
  }
  updateConfig(id: string, config: PipelineConfig): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_update_config", { id, config });
  }
  killStep(id: string, execution: number): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_kill_step", { id, execution });
  }
  configure(workstreamId: string, config: PipelineConfig, frequency: ScheduleFrequency | null): Promise<PipelineSettings> {
    return invoke<PipelineSettings>("pipeline_configure", { workstreamId, config, frequency });
  }
  setSchedule(workstreamId: string, frequency: ScheduleFrequency | null): Promise<PipelineSettings> {
    return invoke<PipelineSettings>("pipeline_set_schedule", { workstreamId, frequency });
  }
  pauseSchedule(workstreamId: string, paused: boolean): Promise<void> {
    return invoke("pipeline_pause_schedule", { workstreamId, paused });
  }
  runNow(workstreamId: string): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_run_now", { workstreamId });
  }
  phoneReply(workstreamId: string, text: string, gateId: string | null, runId?: string | null): Promise<PipelineRun> {
    return invoke<PipelineRun>("pipeline_phone_reply", { workstreamId, text, gateId, runId: runId === undefined ? undefined : runId ?? "" });
  }
}
