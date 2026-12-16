/**
 * Switching one Copilot session between a session tile and a Pair Pilot tile,
 * in place (ADR 053). Both sides share the CLI's session store, so the
 * conversation carries over by session id. The CLI does not stop two processes
 * from writing one session, though, so the switch hands it over: refuse while
 * a turn is in flight, stop this side's process, wait until no process holds
 * the session, and only then change the tile so the other side can resume it.
 */
import type { PairTileConfig, TranscriptEntry } from "./pair-pilot/types";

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
  "[Workstreams: this Copilot session was just switched to Pair Pilot. From now on you are the Pair Pilot driver: follow the Pair Pilot instructions and use only its tools.]";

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
  switchTileType(tileId: string, tileType: "pair_pilot" | "copilot_session", configJson: string): Promise<void>;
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
  tile_type: "pair_pilot" | "copilot_session";
  config_json: string;
  session_id: string;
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

/**
 * Switches a session tile to Pair Pilot or back, handing the session over safely.
 * `force` (Pair Pilot → session only): a busy pairing is stopped first instead of refused.
 */
export async function switchTile(deps: SwitchDeps, tile: SwitchableTile, opts: { workspace: string; force?: boolean }): Promise<SwitchResult> {
  if (tile.tile_type === "copilot_session") {
    // Built first: a tile with no session is refused before anything stops.
    const probe = toPairConfig(tile.config_json, { model: null, now: deps.now() });
    const sessionId = (JSON.parse(probe).pair as PairTileConfig).sessionId!;
    if ((await deps.handoffState(sessionId)).open) throw BUSY("Copilot");
    await deps.closeTerminal(tile.id);
    const free = await waitFree(deps, sessionId);
    const config_json = toPairConfig(tile.config_json, { model: free.model, now: deps.now() });
    await deps.switchTileType(tile.id, "pair_pilot", config_json);
    return { tile_id: tile.id, tile_type: "pair_pilot", config_json, session_id: sessionId };
  }
  if (tile.tile_type === "pair_pilot") {
    const nowIso = new Date(deps.now()).toISOString();
    const opts2 = { cwd: opts.workspace, commandTemplate: deps.commandTemplate, now: nowIso };
    const probe = toCopilotConfig(tile.config_json, opts2);
    const sessionId = JSON.parse(probe).copilot_session_id as string;
    if (opts.force) {
      // Stopped, the turn's process ends with the release; the session tile resumes it.
      if (pairActivity.busy(tile.id)) await pairActivity.stop(tile.id);
    } else if (pairActivity.busy(tile.id) || (await deps.handoffState(sessionId)).open) throw BUSY("Pair Pilot");
    await deps.releasePair(tile.id);
    await waitFree(deps, sessionId);
    await deps.switchTileType(tile.id, "copilot_session", probe);
    return { tile_id: tile.id, tile_type: "copilot_session", config_json: probe, session_id: sessionId };
  }
  throw new SwitchRefused("BAD_TILE", `A ${tile.tile_type} tile can't switch: only Copilot session and Pair Pilot tiles do.`);
}
