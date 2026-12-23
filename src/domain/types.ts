// @test-skip: pure type definitions, no runtime behavior
export interface Project {
  id: string;
  name: string;
  directory: string;
  git_remote: string | null;
  color: string;
  /** Optional per-project Copilot command override. null/empty = inherit the
   * global `copilotCommand` app setting. Resolved at spawn via
   * `resolveCopilotCommand`. */
  copilot_command: string | null;
  /** Archived repos stay persisted but are hidden from ordinary repo pickers. */
  archived?: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Workstream status. The first five are persisted user-facing states; the
 * last three are transient provisioning states used while a worktree is being
 * created or its directory deleted on archive (see worktree-provisioning.ts).
 */
export type WorkstreamStatus =
  | 'active'
  | 'working'
  | 'blocked'
  | 'in_review'
  | 'archived'
  | 'creating'
  | 'create_failed'
  | 'archiving';

/** Conversation, Pairing or Pipeline: what drives the workstream's one session (ADR 064). */
export type WorkstreamMode = "conversation" | "pairing" | "pipeline";

export interface Workstream {
  id: string;
  name: string;
  description: string | null;
  directory: string | null;
  git_repo: string | null;
  git_branch: string | null;
  status: WorkstreamStatus;
  project_id: string | null;
  workstream_type: string;
  worktree_branch: string | null;
  /** The topic it is in (ADR 063); the backend always sets one. */
  topic_id: string;
  /** The workstream it was started from. */
  parent_id?: string | null;
  /** What it achieved, kept when it is finished. */
  outcome?: string | null;
  /** How it is worked on (ADR 064); optional so fixtures read as Conversation. */
  mode?: WorkstreamMode;
  /**
   * Whether this workstream was open when the app last closed.
   *
   * Restoring the set does **not** restore the tiles: a workstream marked
   * loaded shows as loaded in the sidebar and mounts its tiles on first visit.
   * Optional so fixtures and older rows read as not loaded.
   */
  is_loaded?: boolean;
  created_at: string;
  updated_at: string;
}

export interface Tile {
  id: string;
  workstream_id: string;
  tile_type: TileType;
  title: string | null;
  config_json: string;
  created_at: string;
  updated_at: string;
}

export type TileType = "terminal" | "copilot_session" | "file_viewer" | "file_explorer" | "code_viewer" | "doc_viewer" | "session_meta" | "workbench" | "plan" | "code_review" | "debug_walkthrough" | "loop_control" | "diagram" | "periodic_session" | "pair_pilot" | "pipeline";

export interface CopilotConfigItem {
  name: string;
  category: string;
  source: string;
  path: string;
  description: string | null;
}

export interface TerminalConfig {
  command?: string;
  cwd?: string;
  shell?: string;
  process_pid?: number | null;
  process_status?: "spawning" | "running" | "exited" | "failed";
  exit_code?: number | null;
}

export interface CopilotSessionConfig {
  session_name: string;
  copilot_session_id?: string | null;
  command_template: string;
  cwd: string;
  is_resumed: boolean;
  created_at: string;
}

export interface CopilotSessionStats {
  session_id?: string | null;
  context_percent?: number | null;
  turn_count?: number | null;
  summary?: string | null;
  last_activity?: string | null;
  duration_minutes?: number | null;
  activity_status?: "thinking" | "tool_use" | "responding" | "idle" | "offline" | "background_task";
  current_tool?: string | null;
  process_alive?: boolean;
}

export interface WorkstreamLayout {
  workstream_id: string;
  layout_mode: string;
  focused_tile_id: string | null;
  fullscreen_tile_id: string | null;
  tile_order_json: string;
  updated_at: string;
}

export interface GridConfig {
  columns: string;
  rows: string;
  areas: string;
}

export type Direction = "left" | "right" | "up" | "down";
