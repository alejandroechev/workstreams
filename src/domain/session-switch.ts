/**
 * Switching a workstream between its modes, in place (ADR 053, ADR 064): the
 * main tile is a Copilot session tile (Conversation), a Pair Pilot tile
 * (Pairing) or a Pipeline tile, always on the one session. Both sides share the CLI's session store, so the
 * conversation carries over by session id. The CLI does not stop two processes
 * from writing one session, though, so the switch hands it over: refuse while
 * a turn is in flight, stop this side's process, wait until no process holds
 * the session, and only then change the tile so the other side can resume it.
 */
import type { PairTileConfig, TranscriptEntry } from "./pair-pilot/types";
import type { WorkstreamMode } from "./types";

export type SwitchCode = "SWITCH_BUSY" | "NO_SESSION" | "SESSION_IN_USE" | "BAD_TILE" | "NOT_LOADED";

export class SwitchRefused extends Error {
  constructor(
    readonly code: SwitchCode,
    message: string,
  ) {
    super(message);
    this.name = "SwitchRefused";
  }
}

/** The transcript note a Pair Pilot tile opens with after a switch. */
export const SWITCH_NOTE = "Continued from a Copilot session";

/**
 * Prefixed to the first message after a switch (the spike: the model kept its
 * CLI habits for a turn, answering in text rather than through `say`).
 */
export const SWITCH_PROMPT_NOTE =
  "[Workstreams: this workstream just switched to Pairing mode. From now on you are the Pair Pilot driver: follow the Pair Pilot instructions and use only its tools.]";

/**
 * The first turn after a switch back to Conversation (C4): the interactive
 * CLI starts with it, so the agent drops Pair Pilot's or the pipeline's tools.
 */
export const CONVERSATION_NOTE =
  "[Workstreams: this workstream just switched to Conversation mode. You are in the interactive Copilot CLI again, with its usual tools; Pair Pilot's tools and the pipeline's step instructions no longer apply. Reply only “Ready.” and wait for the user.]";

export const MODE_LABELS: Record<WorkstreamMode, string> = { conversation: "Conversation", pairing: "Pairing", pipeline: "Pipeline" };

/** The main tile type each mode shows. */
export const MODE_TILE: Record<WorkstreamMode, "copilot_session" | "pair_pilot" | "pipeline"> = {
  conversation: "copilot_session",
  pairing: "pair_pilot",
  pipeline: "pipeline",
};

/** The mode a main tile shows, or null for any other tile. */
export function modeOfTile(tileType: string): WorkstreamMode | null {
  return (Object.keys(MODE_TILE) as WorkstreamMode[]).find((m) => MODE_TILE[m] === tileType) ?? null;
}

/** As `pipelines::main_tile`: the Pipeline tile, else the oldest Copilot session or Pair Pilot tile. */
export function mainTileId(tiles: ReadonlyArray<{ id: string; tile_type: string; created_at: string }>): string | null {
  const main = tiles.filter((t) => modeOfTile(t.tile_type));
  const pipeline = main.find((t) => t.tile_type === "pipeline");
  if (pipeline) return pipeline.id;
  return [...main].sort((a, b) => a.created_at.localeCompare(b.created_at))[0]?.id ?? null;
}

export const NOT_MAIN_TILE = "Only the workstream's main tile switches its mode: this is a helper tile.";

export interface HandoffState {
  /** A turn is in flight. */
  open: boolean;
  /** Live processes that still hold the session. */
  owners: number[];
  /** The model the session last ran with. */
  model: string | null;
}

export interface SwitchDeps {
  handoffState(sessionId: string): Promise<HandoffState>;
  /** Stops a session tile's process, resolving once it has exited. */
  closeTerminal(tileId: string): Promise<void>;
  /** Ends a Pair Pilot tile's engine session, resolving once its CLI process stopped. */
  releasePair(tileId: string): Promise<string | null>;
  /** Records the switch: the backend pauses a pipeline run (refused mid-step), changes the tile and the mode. */
  /** Records the switch; returns the config as committed (the backend keeps the stored session). */
  setMode(tileId: string, mode: WorkstreamMode, configJson: string): Promise<string | void>;
  sleep(ms: number): Promise<void>;
  /** The Copilot command a new session tile config records. */
  commandTemplate: string;
  now(): number;
}

export interface SwitchableTile {
  id: string;
  tile_type: string;
  config_json: string;
}

export interface SwitchResult {
  tile_id: string;
  tile_type: "pair_pilot" | "copilot_session" | "pipeline";
  mode: WorkstreamMode;
  config_json: string;
  /** Null only when the workstream had no session yet (a pipeline that never ran). */
  session_id: string | null;
}

type Json = Record<string, unknown>;

function parse(configJson: string): Json {
  try {
    const value = JSON.parse(configJson || "{}");
    return value && typeof value === "object" ? (value as Json) : {};
  } catch {
    return {};
  }
}

/**
 * Pair Pilot tiles say whether they are mid-turn: a turn the session has not
 * shown yet (still opening) is still a turn. Registered by the tile.
 */
export const pairActivity = (() => {
  const probes = new Map<string, { busy: () => boolean; stop?: () => Promise<void> }>();
  return {
    register(tileId: string, busy: () => boolean, stop?: () => Promise<void>): () => void {
      const entry = { busy, stop };
      probes.set(tileId, entry);
      return () => {
        if (probes.get(tileId) === entry) probes.delete(tileId);
      };
    },
    busy(tileId: string): boolean {
      return probes.get(tileId)?.busy() ?? false;
    },
    /** Stops the tile's turn (as its Stop), resolving once the engine acknowledged. */
    async stop(tileId: string): Promise<void> {
      await probes.get(tileId)?.stop?.();
    },
  };
})();

/** A session tile's config → a Pair Pilot tile's, opening straight into that session. */
export function toPairConfig(copilotConfigJson: string, opts: { model: string | null; now: number }): string {
  const { pair, ...copilot } = parse(copilotConfigJson);
  const sessionId = (copilot.copilot_session_id || copilot.resume_by_id) as string | undefined;
  if (!sessionId) {
    throw new SwitchRefused("NO_SESSION", "This session tile has no linked Copilot session yet. Send it a message first, or link one.");
  }
  const saved = (pair && typeof pair === "object" ? pair : {}) as PairTileConfig;
  const transcript: TranscriptEntry[] = saved.transcript ?? [];
  const id = transcript.reduce((m, e) => Math.max(m, e.id), 0) + 1;
  const model = opts.model ?? saved.model;
  const next: PairTileConfig = {
    ...saved,
    sessionId,
    ...(model ? { model } : {}),
    switchedIn: true,
    transcript: [...transcript, { id, role: "system", text: SWITCH_NOTE, ts: opts.now }],
  };
  return JSON.stringify({ copilot, pair: next });
}

/** A Pair Pilot tile's config → a session tile's that resumes its session. */
export function toCopilotConfig(pairConfigJson: string, opts: { cwd: string; commandTemplate: string; now: string }): string {
  const cfg = parse(pairConfigJson);
  const pair = (cfg.pair && typeof cfg.pair === "object" ? cfg.pair : {}) as PairTileConfig;
  const sessionId = pair.sessionId;
  if (!sessionId) {
    throw new SwitchRefused("NO_SESSION", "This Pair Pilot tile has no Copilot session yet. Start the pairing first.");
  }
  const earlier = (cfg.copilot && typeof cfg.copilot === "object" ? cfg.copilot : null) as Json | null;
  const base: Json = earlier ?? {
    session_name: pair.task?.trim() || "Pair Pilot session",
    command_template: opts.commandTemplate,
    cwd: opts.cwd,
    is_resumed: true,
    created_at: opts.now,
  };
  const { switchedIn: _switchedIn, ...kept } = pair;
  return JSON.stringify({ ...base, is_resumed: true, copilot_session_id: sessionId, resume_by_id: sessionId, pair: kept });
}

const FREE_POLL_MS = 250;
const FREE_WAIT_MS = 10_000;

/** Waits until no live process holds the session. */
async function waitFree(deps: SwitchDeps, sessionId: string): Promise<HandoffState> {
  for (let waited = 0; ; waited += FREE_POLL_MS) {
    const state = await deps.handoffState(sessionId);
    if (state.owners.length === 0) return state;
    if (waited >= FREE_WAIT_MS) {
      throw new SwitchRefused(
        "SESSION_IN_USE",
        `Another process (PID ${state.owners.join(", ")}) still holds Copilot session ${sessionId}, so it was not switched. Close it and try again.`,
      );
    }
    await deps.sleep(FREE_POLL_MS);
  }
}

const BUSY = (who: string) => new SwitchRefused("SWITCH_BUSY", `${who} is mid-turn. Wait for it to finish (or stop it), then switch.`);

/** The session a main tile's config names, whatever its type. */
export function sessionOfConfig(configJson: string): string | null {
  const cfg = parse(configJson);
  const pair = (cfg.pair && typeof cfg.pair === "object" ? cfg.pair : {}) as PairTileConfig;
  const found = [cfg.copilot_session_id, cfg.resume_by_id, pair.sessionId].find((v) => typeof v === "string" && v !== "");
  return (found as string | undefined) ?? null;
}

/** A Pipeline tile's config from another main tile's: the session tile's shape, so Conversation resumes it as is. */
function toPipelineConfig(configJson: string, fromType: string, opts: { cwd: string; commandTemplate: string; now: string }): string {
  if (fromType !== "pair_pilot") return configJson || "{}";
  const cfg = parse(configJson);
  const pair = (cfg.pair && typeof cfg.pair === "object" ? cfg.pair : {}) as PairTileConfig;
  if (pair.sessionId) return toCopilotConfig(configJson, opts);
  const { switchedIn: _switchedIn, ...kept } = pair;
  return JSON.stringify({ session_name: pair.task?.trim() || "Pipeline", command_template: opts.commandTemplate, cwd: opts.cwd, created_at: opts.now, pair: kept });
}

/**
 * Switches a workstream's main tile to another mode, handing its session over
 * safely: refused while the side being left is mid-turn, that side's process
 * stopped, and the switch recorded only once no process holds the session.
 * Leaving Pipeline stops nothing here; the backend pauses the run, refusing
 * while a step is running. `force` (Pairing only): a busy pairing is stopped first.
 */
export async function switchMode(
  deps: SwitchDeps,
  tile: SwitchableTile,
  to: WorkstreamMode,
  opts: { workspace: string; force?: boolean },
): Promise<SwitchResult> {
  const from = modeOfTile(tile.tile_type);
  if (!from) throw new SwitchRefused("BAD_TILE", `A ${tile.tile_type} tile can't switch: only a workstream's Conversation, Pairing or Pipeline tile does.`);
  if (from === to) throw new SwitchRefused("BAD_TILE", `This workstream is already in ${MODE_LABELS[to]} mode.`);
  const nowIso = new Date(deps.now()).toISOString();
  const copilotOpts = { cwd: opts.workspace, commandTemplate: deps.commandTemplate, now: nowIso };
  let sessionId = sessionOfConfig(tile.config_json);
  // Built first: a config that can't be made is refused before anything stops.
  const build = (model: string | null): string => {
    if (to === "pairing") {
      if (from === "conversation" || sessionId) return toPairConfig(from === "pipeline" ? tile.config_json : tile.config_json, { model, now: deps.now() });
      const { pair: _pair, ...copilot } = parse(tile.config_json);
      return JSON.stringify({ copilot, pair: {} });
    }
    if (to === "conversation") return from === "pairing" ? toCopilotConfig(tile.config_json, copilotOpts) : tile.config_json || "{}";
    return toPipelineConfig(tile.config_json, tile.tile_type, copilotOpts);
  };
  build(null);
  let model: string | null = null;
  if (from === "conversation" && sessionId) {
    if ((await deps.handoffState(sessionId)).open) throw BUSY("Copilot");
    await deps.closeTerminal(tile.id);
    model = (await waitFree(deps, sessionId)).model;
  } else if (from === "conversation") {
    await deps.closeTerminal(tile.id);
  } else if (from === "pairing") {
    if (opts.force) {
      if (pairActivity.busy(tile.id)) await pairActivity.stop(tile.id);
    } else if (pairActivity.busy(tile.id) || (sessionId && (await deps.handoffState(sessionId)).open)) throw BUSY("Pair Pilot");
    await deps.releasePair(tile.id);
    if (sessionId) model = (await waitFree(deps, sessionId)).model;
  }
  const committed = await deps.setMode(tile.id, to, build(model));
  const config_json = typeof committed === "string" ? committed : build(model);
  sessionId = sessionOfConfig(config_json);
  return { tile_id: tile.id, tile_type: MODE_TILE[to], mode: to, config_json, session_id: sessionId };
}

/**
 * Switches a session tile to Pair Pilot or back (ADR 053's Switch button and
 * `pair.switch`): Conversation ⇄ Pairing.
 */
export async function switchTile(deps: SwitchDeps, tile: SwitchableTile, opts: { workspace: string; force?: boolean }): Promise<SwitchResult> {
  if (tile.tile_type === "copilot_session") {
    if (!sessionOfConfig(tile.config_json)) toPairConfig(tile.config_json, { model: null, now: deps.now() });
    return switchMode(deps, tile, "pairing", opts);
  }
  if (tile.tile_type === "pair_pilot") {
    if (!sessionOfConfig(tile.config_json)) toCopilotConfig(tile.config_json, { cwd: opts.workspace, commandTemplate: deps.commandTemplate, now: "" });
    return switchMode(deps, tile, "conversation", opts);
  }
  throw new SwitchRefused("BAD_TILE", `A ${tile.tile_type} tile can't switch: only Copilot session and Pair Pilot tiles do.`);
}
