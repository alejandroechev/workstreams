/** Starting a workstream from a goal, a brief or a whole conversation (ADR 063). */
import { defaultConfig, mainInput, validateConfig, withEvent, type EventTrigger, type PipelineConfig, type TemplateEntry } from "./pipelines";
import { START_AT_NEEDS_NOW, type PipelineWhen } from "./pipeline-setup";
import { validateFrequency, type ScheduleFrequency } from "./schedules";
import type { ReviewStart } from "./pair-pilot/review/start";
import { sessionOfConfig } from "./session-switch";
import type { Tile, WorkstreamMode } from "./types";

export type StartMode = "brief" | "fork";

/** What a new Pipeline workstream runs, and when (ADR 064, B2; `PipelineStart` in Rust). */
export interface PipelineStart {
  templateId: string;
  /** The main input defaults to the goal and brief. */
  inputs?: Record<string, string>;
  startAt?: string | null;
  when?: PipelineWhen;
  frequency?: ScheduleFrequency | null;
  /** On an event, for a template without a trigger: the event, and what to watch. */
  trigger?: EventTrigger | null;
}
export type Place = "worktree" | "existing" | "repo" | "folder";

/** One of a repository's worktrees other than its own folder (`handoff::ExistingWorktree`). */
export interface ExistingWorktree {
  path: string;
  /** Null when its HEAD is detached. */
  branch: string | null;
}

export interface StartOptions {
  goal: string;
  name?: string;
  mode?: StartMode;
  brief?: string;
  parentWorkstreamId?: string;
  parentTileId?: string;
  /** An existing topic; else `newTopic`; else the parent's. */
  topicId?: string;
  newTopic?: string;
  projectId?: string;
  /** Only when chosen by hand. */
  place?: Place;
  /** With `place: "existing"`: one of the repository's worktrees. */
  worktreePath?: string;
  /** Conversation (default), Pairing or Pipeline (ADR 064). */
  workMode?: WorkstreamMode;
  pipeline?: PipelineStart;
  /** Pairing on the review of a PR (ADR 069): it brings its own name, repository and worktree. */
  review?: ReviewStart;
}

/** The pipeline a start chose, its main input filled from the goal and brief (`pipeline_config` in Rust). */
export function pipelineStartConfig(options: StartOptions, entries: TemplateEntry[]): PipelineConfig | null {
  if ((options.workMode ?? "conversation") !== "pipeline") return null;
  const chosen = options.pipeline ?? { templateId: "one-task" };
  const id = chosen.templateId.trim() || "one-task";
  const entry = entries.find((e) => e.id === id);
  if (!entry) throw new Error(`There is no pipeline template “${id}”.`);
  if (!entry.template) throw new Error(`The template “${id}” can't be used: ${entry.errors.join(" ")}`);
  const inputs = { ...(chosen.inputs ?? {}) };
  const main = mainInput(entry.template);
  if (main && !(inputs[main.id] ?? "").trim()) {
    const brief = options.brief?.trim();
    inputs[main.id] = brief ? `${options.goal.trim()}\n\n${brief}` : options.goal.trim();
  }
  const when = chosen.when ?? "now";
  // Only "On an event" subscribes the thread.
  const config = withEvent(defaultConfig(entry.template, inputs), when === "event", chosen.trigger);
  const problems = validateConfig(config);
  if (problems.length > 0) throw new Error(problems.join(" "));
  if (chosen.startAt && !entry.template.steps.some((s) => s.id === chosen.startAt)) throw new Error(`The template has no step “${chosen.startAt}”.`);
  if (chosen.startAt && when !== "now") throw new Error(START_AT_NEEDS_NOW);
  if (when === "schedule") {
    const problem = chosen.frequency ? validateFrequency(chosen.frequency) : "Choose how often it runs.";
    if (problem) throw new Error(problem);
  }
  return config;
}

/** Where a workstream would work. */
export interface StartPreview {
  place: Place;
  projectId: string | null;
  topicId: string | null;
  /** Files with changes in the parent that wouldn't come along. */
  leftBehind: number;
}

export interface StartedWorkstream {
  workstreamId: string;
  tileId: string;
  topicId: string;
  name: string;
  topic: string;
  directory: string;
  branch: string | null;
}

export interface ProposedEntry {
  text: string;
  replaces?: number | null;
}

export interface ProposedLink {
  title: string;
  url: string;
}

/** What a finished workstream leaves on its topic. */
export interface FinishProposal {
  outcome: string;
  entries: ProposedEntry[];
  links: ProposedLink[];
}

/** Something under way with a session's agent. */
export interface AgentAsk {
  id: string;
  kind: "brief" | "fork" | "finish";
  /** The workstream it is about: the parent, or the one being finished. */
  workstreamId: string;
  tileId: string | null;
  status: "waiting" | "sending" | "asked" | "working" | "opening" | "ready" | "failed";
  data: { options?: StartOptions; name?: string; prompt?: string; proposal?: FinishProposal; workstreamId?: string };
  error: string | null;
}

/** The line shown while an ask is under way. */
export function askLabel(ask: AgentAsk): string {
  if (ask.status === "failed") return ask.error || "It didn't work";
  if (ask.kind === "fork") return "Copying the conversation";
  if (ask.kind === "finish") return ask.status === "ready" ? "Ready to finish" : "Asking what to keep";
  return ask.status === "working" ? "Starting" : "Brief pending";
}

/** The tile of a workstream whose agent can be asked something. */
export interface AgentTile {
  tile: Tile;
  cwd?: string;
  sessionId: string | null;
  /** Typed into its terminal; otherwise (Pipeline, Pairing) asked in a turn of its own. */
  terminal: boolean;
}

const AGENT_TILES = ["pipeline", "copilot_session", "pair_pilot"];

/** A workstream's agent, in whatever mode: the tile that has a conversation, or `tileId`'s. */
export function agentTile(tiles: readonly Tile[], tileId?: string | null): AgentTile | null {
  const found = tiles.filter((t) => AGENT_TILES.includes(t.tile_type)).map((tile) => ({
    tile,
    cwd: (JSON.parse(tile.config_json || "{}") as { cwd?: string }).cwd,
    sessionId: sessionOfConfig(tile.config_json || "{}"),
    terminal: tile.tile_type === "copilot_session",
  }));
  if (tileId) return found.find((t) => t.tile.id === tileId) ?? null;
  const talking = found.filter((t) => t.sessionId);
  return talking.find((t) => t.tile.tile_type === "pipeline") ?? talking[0] ?? null;
}

export type AgentState = "idle" | "busy" | "typing" | "stopped";

/** Why each waiting ask hasn't gone to its agent yet, by id; one about to go has no reason. */
export function waitReasons(asks: readonly AgentAsk[], stateOf: (ask: AgentAsk) => AgentState): Record<string, string> {
  const going = new Set(asksToSend(asks, stateOf).map((a) => a.id));
  const reasons: Record<string, string> = {};
  for (const ask of asks) {
    if (ask.status !== "waiting" || !ask.tileId || going.has(ask.id)) continue;
    const state = stateOf(ask);
    reasons[ask.id] = state === "busy" ? "Goes out when its agent finishes its turn"
      : state === "typing" ? "Goes out when you send or clear what you are typing there"
      : "Goes out after another request to the same agent";
  }
  return reasons;
}

/**
 * Which waiting asks can go to their agents now. An agent gets one at a time,
 * never mid-turn and never into a message you are typing. A stopped one is
 * started with it.
 */
export function asksToSend(asks: readonly AgentAsk[], stateOf: (ask: AgentAsk) => AgentState): AgentAsk[] {
  const taken = new Set(asks.filter((a) => a.status === "asked" || a.status === "sending").map((a) => a.tileId));
  const ready: AgentAsk[] = [];
  for (const ask of asks) {
    if (ask.status !== "waiting" || !ask.tileId || taken.has(ask.tileId)) continue;
    // Held even when it can't go yet, so asks to one agent keep their order.
    taken.add(ask.tileId);
    const state = stateOf(ask);
    if (state === "idle" || state === "stopped") ready.push(ask);
  }
  return ready;
}
