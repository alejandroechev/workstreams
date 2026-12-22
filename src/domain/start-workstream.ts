/** Starting a workstream from a goal, a brief or a whole conversation (ADR 063). */

export type StartMode = "brief" | "fork";
export type Place = "worktree" | "repo" | "folder";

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

export type AgentState = "idle" | "busy" | "typing" | "stopped";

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
