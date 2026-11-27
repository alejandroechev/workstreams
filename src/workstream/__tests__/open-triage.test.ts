import { describe, expect, it, vi } from "vitest";
import { MemoryBackend } from "../../backend/memory-backend";
import { openTriage } from "../open-triage";

async function issueFound() {
  const b = new MemoryBackend();
  let now = new Date(2100, 2, 1, 8);
  b.setDigestClock(() => now);
  b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: 1, name: "CI-Main" });
  const { id } = await b.addPipelineWatch("https://dev.azure.com/skype/SCC/_build?definitionId=1", "failure_report");
  b.finishPipelineRun(id, { id: 1, number: "1", result: "failed", branch: "main", finished_at: new Date(2100, 2, 1, 9).toISOString() });
  const triage = await b.triagePipelineNow(id);
  now = new Date(2100, 2, 1, 10);
  b.finishTriage(triage, { answer: "VERDICT: ISSUE\nUnit test FooTest broke" });
  return { b, triage };
}

describe("Open in new workstream", () => {
  it("makes one workstream with a Copilot tile resuming the triage's session, and switches to it; again, the same", async () => {
    const { b, triage } = await issueFound();
    const deps = { backend: b, refreshWorkstreams: vi.fn(async () => {}), onTileCreated: vi.fn(), select: vi.fn() };
    const first = await openTriage(deps, triage);
    const session = (await b.getPrInbox()).pipeline_triages![0].session_id;
    const tiles = await b.listTiles(first);
    expect(tiles).toHaveLength(1);
    expect(JSON.parse(tiles[0].config_json)).toMatchObject({ copilot_session_id: session, resume_by_id: session, is_resumed: true });
    expect(deps.select).toHaveBeenLastCalledWith(first);
    expect(deps.refreshWorkstreams).toHaveBeenCalled();
    const second = await openTriage(deps, triage);
    expect(second).toBe(first);
    expect(await b.listTiles(first)).toHaveLength(1);
    expect(deps.onTileCreated).toHaveBeenCalledTimes(1);
    expect((await b.listWorkstreams()).length).toBe(1);
  });

  it("makes one workstream and one tile when opened twice at once (r1-f7)", async () => {
    const { b, triage } = await issueFound();
    const deps = { backend: b, refreshWorkstreams: vi.fn(async () => {}), onTileCreated: vi.fn(), select: vi.fn() };
    const [a, c] = await Promise.all([openTriage(deps, triage), openTriage(deps, triage)]);
    expect(a).toBe(c);
    expect((await b.listWorkstreams()).length).toBe(1);
    expect(await b.listTiles(a)).toHaveLength(1);
  });
});
