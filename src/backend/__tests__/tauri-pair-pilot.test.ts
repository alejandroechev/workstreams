import { beforeEach, describe, expect, it, vi } from "vitest";
import { TauriPairPilot } from "../tauri-pair-pilot";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(fn);
    return () => listeners.get(name)!.delete(fn);
  },
}));
const emit = (name: string, payload: unknown) => listeners.get(name)?.forEach((fn) => fn({ payload }));
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("TauriPairPilot", () => {
  let port: TauriPairPilot;
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    listeners.clear();
    port = new TauriPairPilot();
  });

  it("maps models, sends, abort, close and the file helpers to commands", async () => {
    invoke.mockResolvedValueOnce(["claude-opus-5.5"]).mockResolvedValueOnce("sess-1");
    expect(await port.listModels("copilot --yolo")).toEqual(["claude-opus-5.5"]);
    expect(await port.send("t1", { mountId: "m1", cwd: "/w", model: "m", prompt: "p", sessionId: null, cliCommand: "copilot" })).toEqual({ sessionId: "sess-1" });
    await port.abort("t1", "m1");
    await port.close("t1", "m1");
    await port.commitFile("/w", "/w/a.js", "x", "h1", "op1");
    await port.cancelOp("op2");
    await port.killCommand("t1", "m1", "r1");
    expect(invoke.mock.calls).toEqual([
      ["pair_list_models", { cliCommand: "copilot --yolo" }],
      ["pair_send", { tileId: "t1", mountId: "m1", cwd: "/w", model: "m", prompt: "p", sessionId: null, cliCommand: "copilot" }],
      ["pair_abort", { tileId: "t1", mountId: "m1" }],
      ["pair_close", { tileId: "t1", mountId: "m1" }],
      ["pair_commit_file", { root: "/w", path: "/w/a.js", content: "x", expectedHash: "h1", opId: "op1" }],
      ["pair_cancel_op", { opId: "op2" }],
      ["pair_kill_command", { tileId: "t1", mountId: "m1", runId: "r1" }],
    ]);
    invoke.mockResolvedValueOnce({ removed: [{ path: "a.js", content: "x" }], dir: false });
    expect(await port.deletePath("/w", "/w/a.js")).toEqual({ removed: [{ path: "a.js", content: "x" }], dir: false });
    expect(invoke).toHaveBeenLastCalledWith("pair_delete_path", { root: "/w", path: "/w/a.js" });
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(["a.js"]);
    expect(await port.readFile("/w", "/w/none")).toBeNull();
    expect(invoke).toHaveBeenLastCalledWith("pair_read_file", { root: "/w", path: "/w/none" });
    expect(await port.listFiles("/w")).toEqual(["a.js"]);
    invoke.mockResolvedValueOnce(undefined);
    expect(await port.listModels()).toEqual([]);
  });

  it("relays the tile's tool calls and events, answering with the tool result", async () => {
    const events: unknown[] = [];
    const off = port.connect("t1", {
      onToolCall: async (c) => `did ${c.name} ${String(c.args.path)}`,
      onEvent: (e) => events.push(e),
    });
    await flush();
    emit("pair-pilot-tool", { tileId: "other", callId: "x", name: "say", args: {} });
    emit("pair-pilot-tool", { tileId: "t1", callId: "c1", name: "type_code", args: { path: "a.js" }, mountId: "m1" });
    emit("pair-pilot-event", { tileId: "t1", kind: "idle", aborted: false });
    emit("pair-pilot-event", { tileId: "other", kind: "idle", aborted: false });
    await flush();
    expect(invoke).toHaveBeenCalledWith("pair_tool_ack", { tileId: "t1", mountId: "m1", callId: "c1" });
    expect(invoke).toHaveBeenCalledWith("pair_tool_result", { tileId: "t1", mountId: "m1", callId: "c1", result: "did type_code a.js" });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(events).toEqual([{ kind: "idle", aborted: false }]);
    off();
    await flush();
    emit("pair-pilot-event", { tileId: "t1", kind: "idle", aborted: false });
    expect(events).toHaveLength(1);
  });

  it("relays a built-in read's gate request to the tile and answers it (review round 3 #4)", async () => {
    const gates: string[] = [];
    port.connect("t1", {
      onToolCall: async () => "x",
      onEvent: () => {},
      onGate: async (g) => (gates.push(g.callId), g.callId === "g1" ? "approved" : "denied"),
    });
    await flush();
    emit("pair-pilot-gate", { tileId: "t1", callId: "g1", mountId: "m1", generation: 2 });
    emit("pair-pilot-gate", { tileId: "other", callId: "g9", mountId: "m1" });
    await flush();
    expect(gates).toEqual(["g1"]);
    expect(invoke).toHaveBeenCalledWith("pair_tool_ack", { tileId: "t1", mountId: "m1", callId: "g1" });
    expect(invoke).toHaveBeenCalledWith("pair_tool_result", { tileId: "t1", mountId: "m1", callId: "g1", result: "approved" });
  });

  it("passes a built-in tool's request to the gate and answers with what the tile says, a write's applied too (ADR 057)", async () => {
    const seen: unknown[] = [];
    port.connect("t1", { onToolCall: async () => "x", onEvent: () => {}, onGate: async (g) => (seen.push(g.request), "applied") });
    await flush();
    const request = { kind: "write", path: "/w/a.js", content: "x", intention: "", deleted: false, moved: false };
    emit("pair-pilot-gate", { tileId: "t1", callId: "g2", mountId: "m1", request });
    await flush();
    expect(seen).toEqual([request]);
    expect(invoke).toHaveBeenCalledWith("pair_tool_result", { tileId: "t1", mountId: "m1", callId: "g2", result: "applied" });
  });

  it("a tile without a gate handler denies built-in reads", async () => {
    port.connect("t1", { onToolCall: async () => "x", onEvent: () => {} });
    await flush();
    emit("pair-pilot-gate", { tileId: "t1", callId: "g1", mountId: "m1" });
    await flush();
    expect(invoke).toHaveBeenCalledWith("pair_tool_result", { tileId: "t1", mountId: "m1", callId: "g1", result: "denied" });
  });

  it("a tool call that throws answers with an error", async () => {
    port.connect("t1", { onToolCall: async () => { throw new Error("bad"); }, onEvent: () => {} });
    await flush();
    emit("pair-pilot-tool", { tileId: "t1", callId: "c1", name: "say", args: {} });
    await flush();
    expect(invoke).toHaveBeenCalledWith("pair_tool_result", { tileId: "t1", mountId: "", callId: "c1", result: "ERROR: bad" });
  });

  it("streams a command's output for its run only", async () => {
    let finish!: (v: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const out: string[] = [];
    const p = port.runCommand("t1", { mountId: "m1", runId: "r1", cwd: "/w", command: "ls", timeoutMs: 1000 }, (d) => out.push(d));
    await flush();
    emit("pair-pilot-term", { tileId: "t1", mountId: "m1", runId: "r1", data: "a.js\n" });
    emit("pair-pilot-term", { tileId: "t1", mountId: "m1", runId: "r2", data: "nope" });
    emit("pair-pilot-term", { tileId: "t1", mountId: "old", runId: "r1", data: "another mount's r1" });
    finish({ code: 0, output: "a.js\n", timedOut: false, killed: false });
    expect(await p).toEqual({ code: 0, output: "a.js\n", timedOut: false, killed: false });
    expect(out).toEqual(["a.js\n"]);
    expect(invoke).toHaveBeenCalledWith("pair_run_command", { tileId: "t1", mountId: "m1", runId: "r1", cwd: "/w", command: "ls", timeoutMs: 1000 });
    emit("pair-pilot-term", { tileId: "t1", mountId: "m1", runId: "r1", data: "late" });
    expect(out).toEqual(["a.js\n"]);
  });

  it("answers pair.* CLI requests for the tile, including refusals", async () => {
    const off = port.onCliRequest("t1", async (req) => {
      if (req.cmd === "pair.start") throw Object.assign(new Error("busy"), { code: "PAIR_BUSY" });
      return { state: "idle" };
    });
    await flush();
    emit("pair-pilot-cli", { requestId: "q1", tileId: "t1", cmd: "pair.status", params: {} });
    emit("pair-pilot-cli", { requestId: "q2", tileId: "t1", cmd: "pair.start", params: {} });
    emit("pair-pilot-cli", { requestId: "q3", tileId: "t2", cmd: "pair.status", params: {} });
    await flush();
    expect(invoke).toHaveBeenCalledWith("pair_cli_reply", { requestId: "q1", ok: true, data: { state: "idle" }, error: null, code: null });
    // The code travels on its own, so the CLI reports it as the structured code (review round 3 #6).
    expect(invoke).toHaveBeenCalledWith("pair_cli_reply", { requestId: "q2", ok: false, data: null, error: "busy", code: "PAIR_BUSY" });
    expect(invoke).toHaveBeenCalledTimes(2);
    off();
  });
});

describe("TauriPairPilot switching (ADR 053)", () => {
  let port: TauriPairPilot;
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    listeners.clear();
    port = new TauriPairPilot();
  });

  it("releases a tile's session through pair_release", async () => {
    invoke.mockResolvedValueOnce("S1").mockResolvedValueOnce(undefined);
    expect(await port.release("t1")).toBe("S1");
    expect(invoke).toHaveBeenLastCalledWith("pair_release", { tileId: "t1" });
    expect(await port.release("t2")).toBeNull();
  });

  it("answers pair.switch for any tile, and the tile's own pair.* handler never sees it", async () => {
    const tileSaw: string[] = [];
    port.onCliRequest("t1", async (req) => (tileSaw.push(req.cmd), {}));
    const off = port.onSwitchRequest(async (req) => {
      if (req.force) return { tile_id: req.tileId, tile_type: "copilot_session", forced: true };
      if (req.to === "copilot") throw Object.assign(new Error("mid-turn"), { code: "SWITCH_BUSY" });
      return { tile_id: req.tileId, tile_type: "pair_pilot" };
    });
    await flush();
    emit("pair-pilot-cli", { requestId: "q1", tileId: "s9", cmd: "pair.switch", params: { to: "pair" } });
    emit("pair-pilot-cli", { requestId: "q2", tileId: "t1", cmd: "pair.switch", params: { to: "copilot" } });
    emit("pair-pilot-cli", { requestId: "q3", tileId: "t1", cmd: "pair.status", params: {} });
    emit("pair-pilot-cli", { requestId: "q5", tileId: "t1", cmd: "pair.switch", params: { to: "copilot", force: true } });
    await flush();
    expect(invoke).toHaveBeenCalledWith("pair_cli_reply", { requestId: "q5", ok: true, data: { tile_id: "t1", tile_type: "copilot_session", forced: true }, error: null, code: null });
    expect(invoke).toHaveBeenCalledWith("pair_cli_reply", { requestId: "q1", ok: true, data: { tile_id: "s9", tile_type: "pair_pilot" }, error: null, code: null });
    expect(invoke).toHaveBeenCalledWith("pair_cli_reply", { requestId: "q2", ok: false, data: null, error: "mid-turn", code: "SWITCH_BUSY" });
    expect(tileSaw).toEqual(["pair.status"]);
    off();
    emit("pair-pilot-cli", { requestId: "q4", tileId: "s9", cmd: "pair.switch", params: {} });
    await flush();
    expect(invoke.mock.calls.filter((c) => c[0] === "pair_cli_reply")).toHaveLength(4);
  });

  it("relays ws.mode to the switch handler with its mode (ADR 064)", async () => {
    const port = new TauriPairPilot();
    const seen: unknown[] = [];
    const off = port.onSwitchRequest(async (req) => {
      seen.push(req);
      return { tile_id: req.tileId, mode: req.mode };
    });
    await flush();
    emit("pair-pilot-cli", { requestId: "m1", tileId: "t7", cmd: "ws.mode", params: { mode: "pipeline", force: false } });
    await flush();
    expect(seen).toEqual([{ requestId: "m1", tileId: "t7", to: "pair", mode: "pipeline" }]);
    expect(invoke).toHaveBeenCalledWith("pair_cli_reply", { requestId: "m1", ok: true, data: { tile_id: "t7", mode: "pipeline" }, error: null, code: null });
    off();
  });
});

describe("TauriPairPilot edge cases", () => {
  let port: TauriPairPilot;
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    listeners.clear();
    port = new TauriPairPilot();
  });

  it("unsubscribing before listen resolves drops the late listener, and events after unsubscribe are ignored", async () => {
    const seen: unknown[] = [];
    const off = port.connect("t1", { onToolCall: async () => "x", onEvent: (e) => seen.push(e) });
    off();
    await flush();
    emit("pair-pilot-event", { tileId: "t1", kind: "idle", aborted: false });
    expect(seen).toEqual([]);
  });

  it("fills in missing args and params, and refuses with a plain error", async () => {
    port.connect("t1", { onToolCall: async (c) => JSON.stringify(c.args), onEvent: () => {} });
    port.onCliRequest("t1", async (req) => {
      if (req.cmd === "pair.pause") throw "nope";
      return req.params;
    });
    await flush();
    emit("pair-pilot-tool", { tileId: "t1", callId: "c1", name: "say" });
    emit("pair-pilot-cli", { requestId: "q1", tileId: "t1", cmd: "pair.status" });
    emit("pair-pilot-cli", { requestId: "q2", tileId: "t1", cmd: "pair.pause", params: {} });
    await flush();
    expect(invoke).toHaveBeenCalledWith("pair_tool_result", { tileId: "t1", mountId: "", callId: "c1", result: "{}" });
    expect(invoke).toHaveBeenCalledWith("pair_cli_reply", { requestId: "q1", ok: true, data: {}, error: null, code: null });
    expect(invoke).toHaveBeenCalledWith("pair_cli_reply", { requestId: "q2", ok: false, data: null, error: "nope", code: null });
    invoke.mockResolvedValueOnce("s");
    await port.send("t1", { mountId: "m1", cwd: "/w", model: "m", prompt: "p", sessionId: null });
    expect(invoke).toHaveBeenLastCalledWith("pair_send", { tileId: "t1", mountId: "m1", cwd: "/w", model: "m", prompt: "p", sessionId: null, cliCommand: null });
    invoke.mockResolvedValueOnce(undefined);
    expect(await port.listFiles("/w")).toEqual([]);
    invoke.mockResolvedValueOnce(undefined);
    expect(await port.readFile("/w", "/w/a")).toBeNull();
  });
});

describe("TauriPairPilot acknowledgements and generations (f2, f4)", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    listeners.clear();
  });

  it("acknowledges a tool call before running it, passing its generation on, and abort returns the new generation", async () => {
    const port = new TauriPairPilot();
    const calls: unknown[] = [];
    const events: unknown[] = [];
    port.connect("t1", {
      onToolCall: async (c) => {
        calls.push(c);
        expect(invoke).toHaveBeenCalledWith("pair_tool_ack", { tileId: "t1", mountId: "m2", callId: "c1" });
        return "said";
      },
      onEvent: (e) => events.push(e),
    });
    await flush();
    emit("pair-pilot-tool", { tileId: "t1", callId: "c1", name: "say", args: { text: "hi" }, generation: 3, seq: 0, mountId: "m2" });
    emit("pair-pilot-event", { tileId: "t1", kind: "idle", aborted: false, generation: 3 });
    await flush();
    expect(calls).toEqual([{ callId: "c1", name: "say", args: { text: "hi" }, generation: 3, mountId: "m2" }]);
    expect(events).toEqual([{ kind: "idle", aborted: false, generation: 3 }]);
    invoke.mockResolvedValueOnce(4);
    expect(await port.abort("t1", "m2")).toBe(4);
  });
});

describe("TauriPairPilot.snapshot (AT-5)", () => {
  it("asks the engine for the workspace's file hashes", async () => {
    invoke.mockReset();
    invoke.mockResolvedValueOnce({ "a.js": "h1" }).mockResolvedValueOnce(undefined);
    const port = new TauriPairPilot();
    expect(await port.snapshot("/w")).toEqual({ "a.js": "h1" });
    expect(invoke).toHaveBeenCalledWith("pair_snapshot", { root: "/w" });
    expect(await port.snapshot("/w")).toEqual({});
  });
});
