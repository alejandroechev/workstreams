import { describe, expect, it } from "vitest";
import { MemoryBackend } from "../memory-backend";

describe("MemoryBackend session switching (ADR 053)", () => {
  it("reports a session's hand-off state from its turns, owners and model", async () => {
    const backend = new MemoryBackend();
    expect(await backend.sessionHandoffState("s")).toEqual({ open: false, owners: [], model: null });
    backend.setSessionTurnsForTests("s", 2, 1);
    backend.setSessionOwnersForTests("s", [42]);
    backend.setSessionModelForTests("s", "claude-sonnet-5.5");
    expect(await backend.sessionHandoffState("s")).toEqual({ open: true, owners: [42], model: "claude-sonnet-5.5" });
  });

  it("switches a session tile to Pair Pilot and back in place, and nothing else", async () => {
    const backend = new MemoryBackend();
    const ws = await backend.createWorkstream("W", "/w");
    const tile = await backend.createTile(ws.id, "copilot_session", "S", "{}");
    const term = await backend.createTile(ws.id, "terminal", "T", "{}");
    await backend.switchTileType(tile.id, "pair_pilot", '{"pair":{}}');
    let [now] = (await backend.listTiles(ws.id)).filter((t) => t.id === tile.id);
    expect(now).toMatchObject({ tile_type: "pair_pilot", config_json: '{"pair":{}}' });
    await expect(backend.switchTileType(tile.id, "pair_pilot", "{}")).rejects.toThrow(/No copilot_session tile/);
    await expect(backend.switchTileType(term.id, "copilot_session", "{}")).rejects.toThrow();
    await backend.switchTileType(tile.id, "copilot_session", "{}");
    [now] = (await backend.listTiles(ws.id)).filter((t) => t.id === tile.id);
    expect(now!.tile_type).toBe("copilot_session");
  });
});
