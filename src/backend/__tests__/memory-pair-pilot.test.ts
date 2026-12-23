import { afterEach, describe, expect, it } from "vitest";
import { MemoryPairPilot, DEFAULT_FAKE_MODELS, fakeHash, simulateNode } from "../memory-pair-pilot";
import { taskPrompt, navigatorPrompt } from "../../domain/pair-pilot/controller";
import { FAKE_SNAPSHOT_COMMAND } from "../../domain/pair-pilot/fake-agent";
import type { PairAgentEvent } from "../../domain/pair-pilot/types";

function setup() {
  const files = new Map<string, string>();
  const port = new MemoryPairPilot({
    readFile: (p) => files.get(p) ?? null,
    writeFile: (p, c) => void files.set(p, c),
    listPaths: () => [...files.keys()],
    findPairTile: (ws) => (ws === "w1" ? "t1" : null),
    thinkMs: 0,
    storage: null,
  });
  return { files, port };
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
};

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__WS_PAIR_MODELS__;
  delete (window as unknown as Record<string, unknown>).__WS_PAIR_LOG__;
});

describe("MemoryPairPilot", () => {
  it("lists the seeded models, defaulting to a list with claude-opus-5.5", async () => {
    const { port } = setup();
    expect(await port.listModels()).toEqual(DEFAULT_FAKE_MODELS);
    expect(DEFAULT_FAKE_MODELS).toContain("claude-opus-5.5");
    (window as unknown as Record<string, unknown>).__WS_PAIR_MODELS__ = ["m1", "m2"];
    expect(await port.listModels()).toEqual(["m1", "m2"]);
  });

  it("runs a fake turn through the tile's handlers, logging tool results, then goes idle", async () => {
    const { port } = setup();
    const events: PairAgentEvent[] = [];
    port.connect("t1", {
      onToolCall: async (c) => (c.name === "ask_navigator" ? 'The navigator answered: "yes"' : `ok ${c.name}`),
      onEvent: (e) => events.push(e),
    });
    const { sessionId } = await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: taskPrompt("Build FizzBuzz"), sessionId: null });
    expect(sessionId).toMatch(/^fake-/);
    await until(() => events.some((e) => e.kind === "idle"));
    expect(events.slice(0, 2)).toEqual([{ kind: "session", sessionId, generation: 0, mountId: "m" }, { kind: "turn_start", generation: 0, mountId: "m" }]);
    expect(events.slice(-1)[0]).toEqual({ kind: "idle", aborted: false, generation: 0, mountId: "m" });
    const log = port.log.filter((l) => l.kind === "tool_result");
    expect(log.map((l) => l.name)).toEqual(["say", "type_code", "ask_navigator", "replace_code", "run_command", "say"]);
    // Each call is logged as it reaches the tile, before its result (ADR 052, AT-8).
    const calls = port.log.filter((l) => l.kind === "tool_call");
    expect(calls.map((l) => l.name)).toEqual(log.map((l) => l.name));
    expect(port.log.findIndex((l) => l.kind === "tool_call" && l.name === "type_code")).toBeLessThan(port.log.findIndex((l) => l.kind === "tool_result" && l.name === "type_code"));
    expect(port.log[0]).toMatchObject({ kind: "send", sessionId, resumed: false, model: "m" });
    expect((window as unknown as { __WS_PAIR_LOG__: unknown[] }).__WS_PAIR_LOG__.length).toBe(port.log.length);
  });

  it("resumes a given session id and refuses a second turn at once", async () => {
    const { port } = setup();
    port.connect("t1", { onToolCall: () => new Promise(() => {}), onEvent: () => {} });
    await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: navigatorPrompt("hi"), sessionId: "fake-old" });
    expect(port.log[0]).toMatchObject({ sessionId: "fake-old", resumed: true });
    await expect(port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: "x", sessionId: "fake-old" })).rejects.toThrow(/already/);
  });

  it("tags calls with the mount; another mount's abort and close do nothing; a new mount's send replaces the old turn (round 2 f3)", async () => {
    const { port } = setup();
    const calls: Array<string | undefined> = [];
    const events: PairAgentEvent[] = [];
    port.connect("t1", {
      onToolCall: (c) => {
        calls.push(c.mountId);
        return new Promise(() => {});
      },
      onEvent: (e) => events.push(e),
    });
    await port.send("t1", { mountId: "old", cwd: "/w", model: "m", prompt: taskPrompt("Build FizzBuzz"), sessionId: null });
    await until(() => calls.length > 0);
    expect(calls).toEqual(["old"]);
    expect(await port.abort("t1", "stranger")).toBe(0);
    await port.close("t1", "stranger");
    expect(events.some((e) => e.kind === "idle")).toBe(false);
    // A remount sends: the old mount's turn ends and its events stop.
    await port.send("t1", { mountId: "new", cwd: "/w", model: "m", prompt: navigatorPrompt("hi"), sessionId: null });
    await until(() => calls.length > 1);
    expect(calls).toEqual(["old", "new"]);
    expect(events.filter((e) => e.mountId === "old" && e.kind === "idle")).toEqual([]);
    expect(await port.abort("t1", "old")).toBe(1);
    expect(await port.abort("t1", "new")).toBe(2);
  });

  it("fails a turn for a tile with no connection", async () => {
    const { port } = setup();
    await expect(port.send("nobody", { mountId: "m", cwd: "/w", model: "m", prompt: "x", sessionId: null })).rejects.toThrow(/not connected/);
  });

  it("abort ends the turn as aborted", async () => {
    const { port } = setup();
    const events: PairAgentEvent[] = [];
    let release!: (v: string) => void;
    port.connect("t1", { onToolCall: () => new Promise((r) => (release = r)), onEvent: (e) => events.push(e) });
    await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: taskPrompt("Build FizzBuzz"), sessionId: null });
    await until(() => release !== undefined);
    const aborting = port.abort("t1", "m");
    release("ABORTED: stop");
    expect(await aborting).toBe(1);
    expect(events.some((e) => e.kind === "idle")).toBe(false);
    await port.close("t1", "m");
  });

  it("deletes a file, or a folder with what it held, inside the workspace only (delete_file)", async () => {
    const { port, files } = setup();
    files.set("/w/a.js", "a");
    files.set("/w/lib/b.js", "b");
    files.set("/w/lib/c.js", "c");
    expect(await port.deletePath("/w", "/w/a.js")).toEqual({ removed: [{ path: "a.js", content: "a" }], dir: false });
    expect(await port.deletePath("/w", "/w/lib")).toEqual({ removed: [{ path: "lib/b.js", content: "b" }, { path: "lib/c.js", content: "c" }], dir: true });
    expect(await port.deletePath("/w", "/w/none")).toBeNull();
    await expect(port.deletePath("/w", "/etc/passwd")).rejects.toThrow(/outside/);
  });

  it("reads, writes and lists workspace files", async () => {
    const { port, files } = setup();
    expect(await port.commitFile("/w", "/w/src/a.js", "x", null, "op1")).toBe("committed");
    await expect(port.commitFile("/w", "/etc/passwd", "x", null, "op2")).rejects.toThrow(/outside/);
    expect(files.get("/w/src/a.js")).toBe("x");
    const read = (await port.readFile("/w", "/w/src/a.js"))!;
    expect(read).toEqual({ content: "x", hash: fakeHash("x") });
    expect(await port.commitFile("/w", "/w/src/a.js", "y", null, "op3")).toBe("conflict");
    expect(await port.commitFile("/w", "/w/src/a.js", "y", "stale", "op4")).toBe("conflict");
    await port.cancelOp("op5");
    expect(await port.commitFile("/w", "/w/src/a.js", "y", read.hash, "op5")).toBe("cancelled");
    expect(await port.commitFile("/w", "/w/src/a.js", "y", read.hash, "op6")).toBe("committed");
    expect(await port.readFile("/w", "/w/none")).toBeNull();
    files.set("/other/x", "secret");
    await expect(port.readFile("/w", "/other/x")).rejects.toThrow(/outside/);
    files.set("/w/node_modules/x.js", "");
    files.set("/w/.dir", "");
    files.set("/other/b.js", "");
    expect(await port.listFiles("/w")).toEqual(["src/a.js"]);
  });

  it("simulates node scripts and other commands", async () => {
    const { port, files } = setup();
    files.set("/w/f.js", 'if (require.main === module) { console.log("FizzBuzz"); }');
    const out: string[] = [];
    expect(await port.runCommand("t1", { mountId: "m", runId: "r1", cwd: "/w", command: "node f.js", timeoutMs: 1000 }, (d) => out.push(d))).toEqual({
      code: 0, output: "FizzBuzz\n", timedOut: false, killed: false,
    });
    expect(out.join("")).toBe("FizzBuzz\n");
    expect((await port.runCommand("t1", { mountId: "m", runId: "r2", cwd: "/w", command: "node missing.js", timeoutMs: 1000 }, () => {})).code).toBe(1);
    expect((await port.runCommand("t1", { mountId: "m", runId: "r3", cwd: "/w", command: "ls", timeoutMs: 1000 }, () => {})).code).toBe(0);
    const sleeping = port.runCommand("t1", { mountId: "m", runId: "r4", cwd: "/w", command: "sleep 30", timeoutMs: 60_000 }, () => {});
    await port.killCommand("t1", "m", "r4");
    expect((await sleeping).killed).toBe(true);
    await port.killCommand("t1", "m", "none");
  });

  it("simulateNode reports thrown errors as exit 1", () => {
    expect(simulateNode("throw new Error('bad')")).toEqual({ code: 1, output: "Error: bad\n" });
    expect(simulateNode("console.error('e')")).toEqual({ code: 0, output: "e\n" });
  });

  it("relays pair.* CLI calls to the workstream's Pair Pilot tile", async () => {
    const { port } = setup();
    await expect(port.cliCall("w1", "pair.status", {})).rejects.toThrow(/not open/);
    const off = port.onCliRequest("t1", async (req) => ({ echoed: req.cmd, params: req.params }));
    expect(await port.cliCall("w1", "pair.status", { a: 1 })).toEqual({ echoed: "pair.status", params: { a: 1 } });
    await expect(port.cliCall("w2", "pair.status", {})).rejects.toThrow(/No Pair Pilot tile/);
    off();
  });

  it("relays pair.switch to the app's handler, and releases a tile's session whatever its mount (ADR 053)", async () => {
    const { port } = setup();
    const seen: unknown[] = [];
    await expect(port.cliCall("w1", "pair.switch", { tile: "s1" })).rejects.toThrow(/not open/);
    const off = port.onSwitchRequest(async (req) => (seen.push(req), { tile_id: req.tileId }));
    expect(await port.cliCall("w1", "pair.switch", { tile: "s1", to: "pair" })).toEqual({ tile_id: "s1" });
    // Without a tile, the workstream's Pair Pilot tile goes back.
    expect(await port.cliCall("w1", "pair.switch", {})).toEqual({ tile_id: "t1" });
    // force=true (the CLI passes it as text) asks the app to stop a busy pairing first.
    await port.cliCall("w1", "pair.switch", { force: "true" });
    expect(seen).toMatchObject([{ tileId: "s1", to: "pair" }, { tileId: "t1", to: "copilot" }, { tileId: "t1", to: "copilot", force: true }]);
    expect(seen[0]).not.toHaveProperty("force");
    await expect(port.cliCall("w2", "pair.switch", {})).rejects.toThrow(/No tile to switch/);
    // ws.mode (ADR 064) names the main tile and the mode.
    await port.cliCall("w1", "ws.mode", { tile: "s1", mode: "pipeline", force: true });
    expect(seen[3]).toMatchObject({ tileId: "s1", mode: "pipeline", force: true });
    await expect(port.cliCall("w1", "ws.mode", { mode: "pipeline" })).rejects.toThrow(/tile=/);
    off();
    await expect(port.cliCall("w1", "ws.mode", { tile: "s1", mode: "pipeline" })).rejects.toThrow(/not open/);

    port.connect("t1", { onToolCall: async () => "ok", onEvent: () => {} });
    const { sessionId } = await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: taskPrompt("x"), sessionId: null });
    expect(await port.release("t1")).toBe(sessionId);
    expect(await port.release("t1")).toBeNull();
    // The next send resumes the released session.
    await until(() => !port["running"].has("t1"));
    await port.send("t1", { mountId: "m2", cwd: "/w", model: "m", prompt: navigatorPrompt("hi"), sessionId });
    expect(port.log.filter((l) => l.kind === "send").slice(-1)[0]).toMatchObject({ resumed: true, sessionId });
  });

  it("remembers facts in storage across instances", async () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const mk = () => new MemoryPairPilot({ readFile: () => null, writeFile: () => {}, listPaths: () => [], findPairTile: () => null, thinkMs: 0, storage });
    const said: string[] = [];
    const a = mk();
    let idle = false;
    a.connect("t1", { onToolCall: async (c) => (said.push(String(c.args.text)), "said"), onEvent: (e) => (idle = e.kind === "idle") });
    await a.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: navigatorPrompt("the codeword is PELICAN"), sessionId: "fake-9" });
    await until(() => idle);
    idle = false;
    const b = mk();
    b.connect("t1", { onToolCall: async (c) => (said.push(String(c.args.text)), "said"), onEvent: (e) => (idle = e.kind === "idle") });
    await b.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: navigatorPrompt("what was the codeword?"), sessionId: "fake-9" });
    await until(() => idle);
    expect(said.slice(-1)[0]).toBe("The codeword was PELICAN.");
  });
});

describe("MemoryPairPilot edge cases", () => {
  it("non-Error throws, silent commands, stale unsubscribes and a closed tile", async () => {
    expect(simulateNode("throw 'boom'")).toEqual({ code: 1, output: "boom\n" });
    const { port, files } = setup();
    files.set("/w/quiet.js", "");
    const out: string[] = [];
    await port.runCommand("t1", { mountId: "m", runId: "r", cwd: "/w/", command: "node quiet.js", timeoutMs: 10 }, (d) => out.push(d));
    expect(out).toEqual([]);
    const off1 = port.connect("t1", { onToolCall: async () => "ok", onEvent: () => {} });
    const events: string[] = [];
    port.connect("t1", { onToolCall: () => new Promise(() => {}), onEvent: (e) => events.push(e.kind) });
    off1();
    const offCli1 = port.onCliRequest("t1", async () => 1);
    port.onCliRequest("t1", async () => 2);
    offCli1();
    expect(await port.cliCall("w1", "pair.status", {})).toBe(2);
    await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: navigatorPrompt("hi"), sessionId: null });
    expect(events).toContain("turn_start");
    const timed = await port.runCommand("t1", { mountId: "m", runId: "s", cwd: "/w", command: "sleep 1", timeoutMs: 5 }, () => {});
    expect(timed).toMatchObject({ timedOut: true, killed: false });
  });

  it("a tool call for a tile that disconnected mid-turn is ABORTED", async () => {
    const { port } = setup();
    let idle = false;
    const off = port.connect("t1", {
      onToolCall: async () => {
        off();
        return "said";
      },
      onEvent: (e) => (idle = e.kind === "idle"),
    });
    await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: taskPrompt("Build FizzBuzz"), sessionId: null });
    await until(() => port.log.some((l) => l.kind === "tool_result" && l.result.startsWith("ABORTED")));
    expect(idle).toBe(false);
  });
});

describe("MemoryPairPilot relay: request order and generations (f2, f3)", () => {
  it("runs parallel calls one at a time in request order, and skips queued siblings after an interruption", async () => {
    const { port } = setup();
    const seen: Array<{ name: string; path: unknown; generation: unknown }> = [];
    let idle = false;
    port.connect("t1", {
      onToolCall: async (c) => {
        seen.push({ name: c.name, path: c.args.path, generation: c.generation });
        if (c.args.path === "a.js") return 'INTERRUPTED by the navigator. Their words: "wait". The edit to a.js was NOT applied.';
        return c.name === "say" ? "said" : "ok";
      },
      onEvent: (e) => (idle = idle || e.kind === "idle"),
    });
    await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: taskPrompt("Write two files in parallel"), sessionId: null });
    await until(() => idle);
    expect(seen[0]).toEqual({ name: "type_code", path: "a.js", generation: 0 });
    expect(seen.some((s) => s.path === "b.js")).toBe(false);
    const results = port.log.filter((l) => l.kind === "tool_result").map((l) => [l.name, l.args.path ?? null, l.result.split(":")[0]]);
    expect(results.slice(0, 3)).toEqual([
      ["type_code", "a.js", "INTERRUPTED by the navigator. Their words"],
      ["type_code", "b.js", "SKIPPED"],
      ["say", null, "SKIPPED"],
    ]);
    // The agent then answers the interruption, in the next generation.
    expect(seen[1]).toMatchObject({ name: "say", generation: 1 });
  });

  it("abort retires the generation, drops the running call as natively, hides the idle and returns the new generation", async () => {
    const { port } = setup();
    const events: string[] = [];
    let release!: (v: string) => void;
    port.connect("t1", {
      onToolCall: (c) => (c.name === "say" ? Promise.resolve("said") : new Promise((r) => (release = r))),
      onEvent: (e) => events.push(`${e.kind}@${e.generation}`),
    });
    await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: taskPrompt("Build FizzBuzz"), sessionId: null });
    await until(() => release !== undefined);
    // The tile never answers: the Stop does not wait for it.
    expect(await port.abort("t1", "m")).toBe(1);
    // No idle: the aborted turn's events are hidden (the fake's reasoning lines, ADR 054, came before it).
    expect(events.filter((e) => !e.startsWith("reasoning@"))).toEqual(["session@0", "turn_start@0"]);
    expect(await port.abort("t1", "m")).toBe(2);
  });
});

describe("MemoryPairPilot.snapshot (AT-5)", () => {
  it("hashes the workspace's files, skipping dependencies, VCS and build output", async () => {
    const { files, port } = setup();
    files.set("/w/a.js", "a");
    files.set("/w/src/b.js", "b");
    files.set("/w/node_modules/x/i.js", "x");
    files.set("/w/.git/HEAD", "x");
    files.set("/w/dist/out.js", "x");
    files.set("/other/c.js", "c");
    const snap = await port.snapshot("/w");
    expect(Object.keys(snap).sort()).toEqual(["a.js", "src/b.js"]);
    expect(snap["a.js"]).toBe(fakeHash("a"));
  });
});

describe("MemoryPairPilot: a test run that updates a snapshot (AT-5)", () => {
  it("writes the snapshot file as a side effect, like a real test runner would", async () => {
    const { files, port } = setup();
    const r = await port.runCommand("t1", { mountId: "m", runId: "r1", cwd: "/w", command: FAKE_SNAPSHOT_COMMAND, timeoutMs: 1000 }, () => {});
    expect(r.code).toBe(0);
    expect(files.get("/w/fizzbuzz.test.js.snapshot")).toBe("exports[`fizzbuzz 1`] = `\"1\"`;\n");
  });
});

describe("MemoryPairPilot: the built-in tools (ADR 057)", () => {
  it("asks the tile's gate for web, write and shell tools, as the engine does, mirroring their events", async () => {
    const { port, files } = setup();
    const events: PairAgentEvent[] = [];
    const gates: unknown[] = [];
    port.connect("t1", {
      onToolCall: async () => "said",
      onEvent: (e) => events.push(e),
      onGate: async (g) => {
        gates.push(g.request);
        if (g.request?.kind === "write") {
          files.set(`/w/${g.request.path}`, g.request.content ?? "");
          return "applied";
        }
        return "approved";
      },
    });
    await port.send("t1", { mountId: "m", cwd: "/w", model: "m", prompt: taskPrompt("Try the new tools"), sessionId: null });
    await until(() => events.some((e) => e.kind === "idle"));
    expect(gates.map((g) => (g as { kind: string }).kind)).toEqual(["url", "write", "shell"]);
    const note = events.find((e) => e.kind === "tool_note" && e.tool === "web_search");
    expect(note).toMatchObject({ text: "web_search fizzbuzz rules", args: '{"query":"fizzbuzz rules"}' });
    expect(events.find((e) => e.kind === "tool_end" && e.callId === (note as { readId: string }).readId)).toMatchObject({ success: true, result: expect.stringContaining("FizzBuzz") });
    expect(files.get("/w/fizzbuzz.js")).toContain("function fizzbuzz");
    expect(events.find((e) => e.kind === "tool_output")).toMatchObject({ text: "hello\n" });
    expect(files.get("/w/hello.txt")).toBe("hello\n");
    expect(port.log.filter((l) => l.kind === "tool_result").map((l) => [l.name, l.result])).toContainEqual(["edit", "Applied in the navigator's shared editor (typed live). The file now contains your change; do not retry."]);
  });
});
