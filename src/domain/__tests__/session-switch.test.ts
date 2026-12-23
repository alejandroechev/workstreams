import { describe, expect, it, vi } from "vitest";
import {
  SWITCH_NOTE,
  SwitchRefused,
  pairActivity,
  switchTile,
  toCopilotConfig,
  toPairConfig,
  type SwitchDeps,
  switchMode,
  mainTileId,
  modeOfTile,
  sessionOfConfig,
} from "../session-switch";

const copilotCfg = JSON.stringify({
  session_name: "Design the cache",
  command_template: "copilot --yolo",
  cwd: "/repo",
  is_resumed: true,
  copilot_session_id: "S1",
  resume_by_id: "S1",
  created_at: "2026-12-01T00:00:00.000Z",
});

describe("toPairConfig", () => {
  it("opens Pair Pilot on the same session with the session's model and a note, keeping the session tile's config", () => {
    const cfg = JSON.parse(toPairConfig(copilotCfg, { model: "claude-sonnet-5.5", now: 42 }));
    expect(cfg.pair).toEqual({
      sessionId: "S1",
      model: "claude-sonnet-5.5",
      switchedIn: true,
      transcript: [{ id: 1, role: "system", text: SWITCH_NOTE, ts: 42 }],
    });
    expect(cfg.copilot.session_name).toBe("Design the cache");
    expect(cfg.copilot.cwd).toBe("/repo");
    // The session tile's own keys move under `copilot`, so no other code reads a Pair Pilot tile as a session tile.
    expect(cfg.copilot_session_id).toBeUndefined();
  });

  it("brings back the Pair Pilot settings of an earlier switch and appends to its transcript", () => {
    const earlier = JSON.stringify({
      ...JSON.parse(copilotCfg),
      pair: { model: "claude-opus-5.5", voice: "Ava", rate: 1.2, transcript: [{ id: 7, role: "agent", text: "Done.", ts: 1 }], sessionId: "OLD" },
    });
    const cfg = JSON.parse(toPairConfig(earlier, { model: null, now: 5 }));
    expect(cfg.pair.voice).toBe("Ava");
    expect(cfg.pair.rate).toBe(1.2);
    expect(cfg.pair.model).toBe("claude-opus-5.5");
    expect(cfg.pair.sessionId).toBe("S1");
    expect(cfg.pair.transcript.map((e: { id: number }) => e.id)).toEqual([7, 8]);
    expect(cfg.copilot.pair).toBeUndefined();
  });

  it("refuses a session tile with no linked session", () => {
    expect(() => toPairConfig(JSON.stringify({ session_name: "x" }), { model: null, now: 0 })).toThrow(SwitchRefused);
    expect(() => toPairConfig("not json", { model: null, now: 0 })).toThrow(/no linked Copilot session/);
  });

  it("falls back to the legacy resume_by_id", () => {
    const cfg = JSON.parse(toPairConfig(JSON.stringify({ resume_by_id: "L" }), { model: null, now: 0 }));
    expect(cfg.pair.sessionId).toBe("L");
    expect(cfg.pair.model).toBeUndefined();
  });
});

describe("toCopilotConfig", () => {
  const pairCfg = JSON.parse(toPairConfig(copilotCfg, { model: "m", now: 1 }));
  pairCfg.pair.switchedIn = false;
  pairCfg.pair.voice = "Ava";

  it("resumes the Pair Pilot session in a session tile and keeps the Pair Pilot settings for later", () => {
    const cfg = JSON.parse(toCopilotConfig(JSON.stringify(pairCfg), { cwd: "/ws", commandTemplate: "agency copilot --yolo", now: "T" }));
    expect(cfg).toMatchObject({
      session_name: "Design the cache",
      command_template: "copilot --yolo",
      cwd: "/repo",
      is_resumed: true,
      copilot_session_id: "S1",
      resume_by_id: "S1",
    });
    expect(cfg.pair.voice).toBe("Ava");
    expect(cfg.pair.switchedIn).toBeUndefined();
    expect(cfg.copilot).toBeUndefined();
  });

  it("makes a session tile config for a Pair Pilot tile that never was one", () => {
    const cfg = JSON.parse(toCopilotConfig(JSON.stringify({ pair: { sessionId: "P", task: "Build FizzBuzz" } }), { cwd: "/ws", commandTemplate: "copilot", now: "T" }));
    expect(cfg).toEqual({
      session_name: "Build FizzBuzz",
      command_template: "copilot",
      cwd: "/ws",
      is_resumed: true,
      created_at: "T",
      copilot_session_id: "P",
      resume_by_id: "P",
      pair: { sessionId: "P", task: "Build FizzBuzz" },
    });
    const untitled = JSON.parse(toCopilotConfig(JSON.stringify({ pair: { sessionId: "P" } }), { cwd: "/ws", commandTemplate: "copilot", now: "T" }));
    expect(untitled.session_name).toBe("Pair Pilot session");
  });

  it("refuses a Pair Pilot tile that has not started a session", () => {
    expect(() => toCopilotConfig(JSON.stringify({ pair: {} }), { cwd: "/ws", commandTemplate: "c", now: "T" })).toThrow(/has no Copilot session yet/);
    expect(() => toCopilotConfig("{", { cwd: "/ws", commandTemplate: "c", now: "T" })).toThrow(SwitchRefused);
  });
});

function deps(over: Partial<SwitchDeps> = {}): SwitchDeps & { calls: string[] } {
  const calls: string[] = [];
  const base: SwitchDeps = {
    handoffState: vi.fn(async () => ({ open: false, owners: [], model: "claude-sonnet-5.5" })),
    closeTerminal: vi.fn(async (id: string) => void calls.push(`close ${id}`)),
    releasePair: vi.fn(async (id: string) => (calls.push(`release ${id}`), "S1")),
    setMode: vi.fn(async (id: string, mode: string) => void calls.push(`switch ${id} ${mode}`)),
    sleep: vi.fn(async () => {}),
    commandTemplate: "copilot --yolo",
    now: () => 0,
  };
  return Object.assign(base, over, { calls });
}

describe("switchTile", () => {
  it("stops the session tile's process, waits for the session to be free, then makes the tile Pair Pilot", async () => {
    const d = deps();
    const owners = [[4242], []];
    d.handoffState = vi.fn(async () => ({ open: false, owners: owners.shift() ?? [], model: "claude-sonnet-5.5" }));
    const out = await switchTile(d, { id: "t1", tile_type: "copilot_session", config_json: copilotCfg }, { workspace: "/ws" });
    expect(d.calls).toEqual(["close t1", "switch t1 pairing"]);
    expect(out.tile_type).toBe("pair_pilot");
    expect(out.session_id).toBe("S1");
    expect(JSON.parse(out.config_json).pair.model).toBe("claude-sonnet-5.5");
  });

  it("releases Pair Pilot's session before making the tile a session tile again", async () => {
    const d = deps();
    const pairCfg = toPairConfig(copilotCfg, { model: "m", now: 1 });
    const out = await switchTile(d, { id: "t1", tile_type: "pair_pilot", config_json: pairCfg }, { workspace: "/ws" });
    expect(d.calls).toEqual(["release t1", "switch t1 conversation"]);
    expect(out).toMatchObject({ tile_id: "t1", tile_type: "copilot_session", session_id: "S1" });
  });

  it("refuses mid-turn without touching either side", async () => {
    const d = deps({ handoffState: vi.fn(async () => ({ open: true, owners: [1], model: null })) });
    await expect(switchTile(d, { id: "t1", tile_type: "copilot_session", config_json: copilotCfg }, { workspace: "/ws" })).rejects.toMatchObject({ code: "SWITCH_BUSY" });
    const pairCfg = toPairConfig(copilotCfg, { model: "m", now: 1 });
    await expect(switchTile(d, { id: "t1", tile_type: "pair_pilot", config_json: pairCfg }, { workspace: "/ws" })).rejects.toMatchObject({ code: "SWITCH_BUSY" });
    expect(d.calls).toEqual([]);
  });

  it("refuses while the Pair Pilot tile is still working on a turn the session has not shown yet", async () => {
    const d = deps();
    const off = pairActivity.register("t1", () => true);
    const pairCfg = toPairConfig(copilotCfg, { model: "m", now: 1 });
    await expect(switchTile(d, { id: "t1", tile_type: "pair_pilot", config_json: pairCfg }, { workspace: "/ws" })).rejects.toMatchObject({ code: "SWITCH_BUSY" });
    off();
    expect(pairActivity.busy("t1")).toBe(false);
    expect(d.calls).toEqual([]);
  });

  it("forced, a busy Pair Pilot tile stops its turn, then releases and switches to a session tile", async () => {
    const d = deps({ handoffState: vi.fn(async () => ({ open: true, owners: [], model: null })) });
    let busy = true;
    const off = pairActivity.register("t1", () => busy, async () => {
      d.calls.push("stop t1");
      busy = false;
    });
    const pairCfg = toPairConfig(copilotCfg, { model: "m", now: 1 });
    const out = await switchTile(d, { id: "t1", tile_type: "pair_pilot", config_json: pairCfg }, { workspace: "/ws", force: true });
    off();
    expect(d.calls).toEqual(["stop t1", "release t1", "switch t1 conversation"]);
    expect(out.tile_type).toBe("copilot_session");
  });

  it("force only applies to Pair Pilot → session: a busy session tile is still refused", async () => {
    const d = deps({ handoffState: vi.fn(async () => ({ open: true, owners: [1], model: null })) });
    await expect(switchTile(d, { id: "t1", tile_type: "copilot_session", config_json: copilotCfg }, { workspace: "/ws", force: true })).rejects.toMatchObject({ code: "SWITCH_BUSY" });
    expect(d.calls).toEqual([]);
  });

  it("gives up with SESSION_IN_USE when another process keeps the session", async () => {
    const d = deps({ handoffState: vi.fn(async () => ({ open: false, owners: [77], model: null })) });
    await expect(switchTile(d, { id: "t1", tile_type: "copilot_session", config_json: copilotCfg }, { workspace: "/ws" })).rejects.toMatchObject({ code: "SESSION_IN_USE" });
    // Its own process was stopped, but the tile type never changed.
    expect(d.calls).toEqual(["close t1"]);
    expect(d.sleep).toHaveBeenCalled();
  });

  it("refuses other tile types and tiles without a session", async () => {
    const d = deps();
    await expect(switchTile(d, { id: "t1", tile_type: "terminal", config_json: "{}" }, { workspace: "/ws" })).rejects.toMatchObject({ code: "BAD_TILE" });
    await expect(switchTile(d, { id: "t1", tile_type: "copilot_session", config_json: "{}" }, { workspace: "/ws" })).rejects.toMatchObject({ code: "NO_SESSION" });
    expect(d.calls).toEqual([]);
  });
});

describe("mainTileId", () => {
  it("is the Pipeline tile, else the oldest Copilot session or Pair Pilot tile; helpers aren't", () => {
    const t = (id: string, tile_type: string, created_at: string) => ({ id, tile_type, created_at });
    expect(mainTileId([t("a", "terminal", "1"), t("b", "copilot_session", "3"), t("c", "pair_pilot", "2")])).toBe("c");
    expect(mainTileId([t("b", "copilot_session", "1"), t("p", "pipeline", "9")])).toBe("p");
    expect(mainTileId([t("a", "terminal", "1")])).toBeNull();
  });
});

describe("switchMode (ADR 064)", () => {
  it("launches from the config the backend committed, which keeps the session it stored", async () => {
    const d = deps({ setMode: vi.fn(async () => JSON.stringify({ copilot_session_id: "S-stored", resume_by_id: "S-stored", cwd: "/ws" })) });
    const out = await switchMode(d, { id: "t1", tile_type: "pipeline", config_json: "{}" }, "conversation", { workspace: "/ws" });
    expect(out.session_id).toBe("S-stored");
    expect(JSON.parse(out.config_json).copilot_session_id).toBe("S-stored");
  });

  it("turns a conversation into a pipeline on the same session, after its terminal stopped", async () => {
    const d = deps();
    const out = await switchMode(d, { id: "t1", tile_type: "copilot_session", config_json: copilotCfg }, "pipeline", { workspace: "/ws" });
    expect(d.calls).toEqual(["close t1", "switch t1 pipeline"]);
    expect(out).toMatchObject({ tile_type: "pipeline", mode: "pipeline", session_id: "S1" });
  });

  it("leaves a pipeline without stopping anything (the backend pauses the run)", async () => {
    const d = deps();
    const out = await switchMode(d, { id: "t1", tile_type: "pipeline", config_json: copilotCfg }, "conversation", { workspace: "/ws" });
    expect(d.calls).toEqual(["switch t1 conversation"]);
    expect(out.session_id).toBe("S1");
    const pair = await switchMode(d, { id: "t1", tile_type: "pipeline", config_json: copilotCfg }, "pairing", { workspace: "/ws" });
    expect(JSON.parse(pair.config_json).pair).toMatchObject({ sessionId: "S1", switchedIn: true });
  });

  it("moves a pairing into a pipeline, with or without a session", async () => {
    const d = deps();
    const pairCfg = toPairConfig(copilotCfg, { model: "m", now: 1 });
    const out = await switchMode(d, { id: "t1", tile_type: "pair_pilot", config_json: pairCfg }, "pipeline", { workspace: "/ws" });
    expect(d.calls).toEqual(["release t1", "switch t1 pipeline"]);
    expect(JSON.parse(out.config_json).copilot_session_id).toBe("S1");
    const fresh = await switchMode(d, { id: "t2", tile_type: "pair_pilot", config_json: JSON.stringify({ pair: { task: "Draw" } }) }, "pipeline", { workspace: "/ws" });
    expect(fresh.session_id).toBeNull();
    expect(JSON.parse(fresh.config_json)).toMatchObject({ session_name: "Draw", cwd: "/ws" });
  });

  it("starts a pairing from a pipeline that never ran, and a conversation with no session yet", async () => {
    const d = deps();
    const pair = await switchMode(d, { id: "t1", tile_type: "pipeline", config_json: "{}" }, "pairing", { workspace: "/ws" });
    expect(JSON.parse(pair.config_json).pair).toEqual({});
    const chat = await switchMode(d, { id: "t2", tile_type: "copilot_session", config_json: "{}" }, "pipeline", { workspace: "/ws" });
    expect(chat.session_id).toBeNull();
    expect(d.calls).toEqual(["switch t1 pairing", "close t2", "switch t2 pipeline"]);
  });

  it("refuses the mode it is already in, and other tiles", async () => {
    const d = deps();
    await expect(switchMode(d, { id: "t1", tile_type: "pipeline", config_json: "{}" }, "pipeline", { workspace: "/ws" })).rejects.toThrow(/already in Pipeline/);
    await expect(switchMode(d, { id: "t1", tile_type: "terminal", config_json: "{}" }, "pipeline", { workspace: "/ws" })).rejects.toMatchObject({ code: "BAD_TILE" });
    expect(modeOfTile("pair_pilot")).toBe("pairing");
    expect(sessionOfConfig("{")).toBeNull();
    expect(d.calls).toEqual([]);
  });
});
