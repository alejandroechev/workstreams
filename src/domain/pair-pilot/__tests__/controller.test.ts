import { describe, expect, it, vi } from "vitest";
import { KILL_RETRY_MS, NAV_CLI_TIMEOUT_MS, PairController, WAIT_CARD_DELAY_MS, PairCliError, STOP_TIMEOUT_MS, TERMINAL_CHAR_LIMIT, TERMINAL_LINE_LIMIT, capTerminal, navigatorPrompt, taskPrompt, type PairVoice } from "../controller";
import type { CommitOutcome, PairAgentHandlers, PairCliRequest, PairCommandResult, PairPilotPort, PairSendRequest, PairTileConfig } from "../types";
import { ManualClock, flush } from "./fake-clock";
import { SWITCH_NOTE, SWITCH_PROMPT_NOTE } from "../../session-switch";

/** A port the test drives by hand: it records sends and exposes the tile's handlers. */
class StubPort implements PairPilotPort {
  handlers: PairAgentHandlers | null = null;
  cli: ((req: PairCliRequest) => Promise<unknown>) | null = null;
  sends: PairSendRequest[] = [];
  aborts = 0;
  files = new Map<string, string>();
  sendError: Error | null = null;
  killed: string[] = [];
  listModels = async () => ["claude-opus-5.5", "gpt-6.2-sol"];
  connect(_tileId: string, h: PairAgentHandlers) {
    this.handlers = h;
    return () => (this.handlers = null);
  }
  async send(_tileId: string, req: PairSendRequest) {
    this.sends.push(req);
    if (this.sendError) throw this.sendError;
    return { sessionId: req.sessionId ?? "sess-1" };
  }
  /** Resolved by the test to acknowledge a Stop; null: acknowledge at once. */
  abortGate: Promise<void> | null = null;
  generation = 0;
  closes = 0;
  abortMounts: string[] = [];
  closeMounts: string[] = [];
  /** Set by the test: the abort rejects. */
  abortError: Error | null = null;
  async abort(_tileId: string, mountId: string) {
    this.aborts++;
    this.abortMounts.push(mountId);
    if (this.abortGate) await this.abortGate;
    if (this.abortError) throw this.abortError;
    return ++this.generation;
  }
  async close(_tileId: string, mountId: string) {
    this.closes++;
    this.closeMounts.push(mountId);
  }
  cancelledOps: string[] = [];
  async readFile(_root: string, p: string) {
    const content = this.files.get(p);
    return content === undefined ? null : { content, hash: `h:${content}` };
  }
  async commitFile(_root: string, p: string, c: string, expectedHash: string | null, opId: string): Promise<CommitOutcome> {
    if (this.cancelledOps.includes(opId)) return "cancelled";
    const now = this.files.get(p);
    if (expectedHash === null ? now !== undefined : `h:${now}` !== expectedHash) return "conflict";
    this.files.set(p, c);
    return "committed";
  }
  async cancelOp(opId: string) {
    this.cancelledOps.push(opId);
  }
  listed: string[] = [];
  async listFiles() {
    return this.listed;
  }
  snapshots = 0;
  async snapshot() {
    this.snapshots++;
    // Relative to the workspace, as the real ports give it.
    return Object.fromEntries([...this.files].map(([p, c]) => [p.replace(/^\/ws\//, ""), `h:${c}`]));
  }
  runCommand(_t: string, req: { mountId: string; runId: string; command: string }, onOutput: (d: string) => void): Promise<PairCommandResult> {
    onOutput("FizzBuzz\n");
    return Promise.resolve({ code: 0, output: "FizzBuzz\n", timedOut: false, killed: false });
  }
  async deletePath(_root: string, abs: string) {
    const content = this.files.get(abs);
    if (content === undefined) return null;
    this.files.delete(abs);
    return { removed: [{ path: abs.replace(/^\/ws\//, ""), content }], dir: false };
  }
  async killCommand(_t: string, mountId: string, runId: string) {
    this.killed.push(`${mountId}/${runId}`);
  }
  onCliRequest(_t: string, h: (req: PairCliRequest) => Promise<unknown>) {
    this.cli = h;
    return () => (this.cli = null);
  }
  async release() {
    return null;
  }
  onSwitchRequest() {
    return () => {};
  }
}

function voice(): PairVoice & { spoken: string[]; paused: number; resumed: number; cancels: number; muted: boolean } {
  return {
    spoken: [],
    paused: 0,
    resumed: 0,
    cancels: 0,
    muted: false,
    async speak(text) {
      if (text.trim()) this.spoken.push(text);
    },
    pause() {
      this.paused++;
    },
    resume() {
      this.resumed++;
    },
    cancel() {
      this.cancels++;
    },
    setMuted(m) {
      this.muted = m;
    },
  };
}

function setup(initial?: PairTileConfig) {
  const port = new StubPort();
  const v = voice();
  const clock = new ManualClock();
  const persisted: PairTileConfig[] = [];
  const traced: string[] = [];
  const c = new PairController({
    tileId: "t1",
    workspace: "/ws",
    port,
    voice: v,
    clock,
    rng: () => 0.5,
    initial,
    onPersist: (cfg) => persisted.push(cfg),
    trace: (e) => traced.push(e.type),
  });
  c.connect();
  return { c, port, v, clock, persisted, traced };
}

async function runUntil(clock: ManualClock, done: () => boolean, max = 500) {
  for (let i = 0; i < max && !done(); i++) {
    await flush();
    await clock.advance(50);
  }
}

describe("PairController", () => {
  it("starts a turn with the task prompt, the default model and the workspace", async () => {
    const { c, port } = setup();
    c.start("Build FizzBuzz");
    await flush();
    expect(port.sends[0]).toEqual({ mountId: expect.any(String), cwd: "/ws", model: "claude-opus-5.5", prompt: taskPrompt("Build FizzBuzz"), sessionId: null, cliCommand: null });
    const s = c.snapshot();
    expect(s.turnActive).toBe(true);
    expect(s.status).toBe("thinking");
    expect(s.sessionId).toBe("sess-1");
    expect(s.transcript.map((e) => [e.role, e.text])).toEqual([["navigator", "Build FizzBuzz"]]);
  });

  it("refuses an empty task and a second start while working", () => {
    const { c } = setup();
    expect(() => c.start("  ")).toThrow(PairCliError);
    c.start("x");
    expect(() => c.start("y")).toThrow(/already working/);
  });

  it("runs tool calls through the tool host and mirrors the live document", async () => {
    const { c, port, clock, traced } = setup();
    c.start("Build FizzBuzz");
    c.setSpeed(40);
    const p = port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "abc", explanation: "Typing." } });
    await runUntil(clock, () => port.files.has("/ws/a.js"));
    expect(await p).toBe("typed 3 chars into a.js");
    expect(port.files.get("/ws/a.js")).toBe("abc");
    expect(c.snapshot().liveDoc).toEqual({ path: "a.js", content: "abc", caret: null, highlight: null });
    expect(c.cliStatus().active_file).toBe("a.js");
    expect(traced).toContain("editor_insert");
  });

  it("answers unknown tools with an error", async () => {
    const { c, port } = setup();
    c.start("x");
    expect(await port.handlers!.onToolCall({ callId: "1", name: "rm_rf", args: {} })).toMatch(/^ERROR: unknown tool/);
  });

  it("idle ends the turn; a message and tool notes join the transcript", async () => {
    const { c, port } = setup();
    c.start("x");
    port.handlers!.onEvent({ kind: "turn_start" });
    port.handlers!.onEvent({ kind: "message", text: "  All done. " });
    port.handlers!.onEvent({ kind: "tool_note", text: "view a.js" });
    port.handlers!.onEvent({ kind: "error", message: "boom" });
    port.handlers!.onEvent({ kind: "idle", aborted: false });
    const s = c.snapshot();
    expect(s.turnActive).toBe(false);
    expect(s.status).toBe("idle");
    expect(s.transcript.slice(1).map((e) => [e.role, e.text])).toEqual([
      ["note", "All done."],
      ["tool", "view a.js"],
      ["system", "Agent error: boom"],
    ]);
  });

  it("submit while idle starts a new turn in the same session", async () => {
    const { c, port } = setup({ sessionId: "old", transcript: [{ id: 7, role: "agent", text: "Hi", ts: 1 }] });
    expect(c.snapshot().started).toBe(true);
    c.submit("what was the codeword?");
    await flush();
    expect(port.sends[0]).toMatchObject({ prompt: navigatorPrompt("what was the codeword?"), sessionId: "old" });
    expect(c.snapshot().transcript.slice(-1)[0]).toMatchObject({ id: 8, role: "navigator" });
  });

  it("after a switch from a session tile, the first message tells the agent it now drives as Pair Pilot (ADR 053)", async () => {
    const { c, port, persisted } = setup({ sessionId: "S1", switchedIn: true, transcript: [{ id: 1, role: "system", text: SWITCH_NOTE, ts: 1 }] });
    expect(c.snapshot().started).toBe(true);
    c.submit("now build it");
    await flush();
    expect(port.sends[0]!.sessionId).toBe("S1");
    expect(port.sends[0]!.prompt).toBe(`${SWITCH_PROMPT_NOTE}\n\n${navigatorPrompt("now build it")}`);
    expect(persisted.slice(-1)[0]!.switchedIn).toBe(false);
    port.handlers!.onEvent({ kind: "idle", aborted: false });
    await flush();
    c.submit("and test it");
    await flush();
    expect(port.sends.slice(1).every((s) => !s.prompt.includes(SWITCH_PROMPT_NOTE))).toBe(true);
  });

  it("the first keystroke pauses, clearing resumes, Enter interrupts and resumes", async () => {
    const { c, port, v, clock } = setup();
    c.start("x");
    c.setSpeed(10);
    const p = port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "f.js", code: "x".repeat(200), explanation: "" } });
    await runUntil(clock, () => (c.snapshot().liveDoc?.content.length ?? 0) > 5);
    c.askInput("w");
    expect(c.snapshot().paused).toBe(true);
    expect(v.paused).toBe(1);
    expect(c.cliStatus().state).toBe("paused");
    const frozen = c.snapshot().liveDoc!.content.length;
    await clock.advance(2000);
    await flush();
    expect(c.snapshot().liveDoc!.content.length).toBe(frozen);
    c.askInput("");
    expect(c.snapshot().paused).toBe(false);
    await runUntil(clock, () => c.snapshot().liveDoc!.content.length > frozen + 3);
    c.askInput("w");
    c.submit("why?");
    expect(c.snapshot().paused).toBe(false);
    await runUntil(clock, () => port.files.has("/ws/f.js"));
    expect(await p).toMatch(/^INTERRUPTED .*"why\?".*PARTLY applied and saved/s);
    expect(c.snapshot().unfinished).toEqual(["f.js"]);
  });

  it("typing an answer to ask_navigator does not pause, and Enter answers", async () => {
    const { c, port, clock } = setup();
    c.start("x");
    const p = port.handlers!.onToolCall({ callId: "1", name: "ask_navigator", args: { question: "Add a runner?" } });
    await runUntil(clock, () => c.snapshot().waitingQuestion !== null);
    expect(c.snapshot().status).toBe("waiting");
    c.askInput("y");
    expect(c.snapshot().paused).toBe(false);
    c.submit("yes please");
    expect(await p).toBe('The navigator answered: "yes please"');
    expect(c.snapshot().waitingQuestion).toBeNull();
  });

  it("a message while the agent thinks is queued", () => {
    const { c } = setup();
    c.start("x");
    c.submit("use tabs");
    expect(c.snapshot().transcript.slice(-1)[0]!.text).toMatch(/^Queued/);
  });

  it("Stop rolls the edit back, aborts the engine and ignores the dying turn", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/f.js", "BEFORE");
    c.start("x");
    c.setSpeed(10);
    c.pause();
    const p = port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "f.js", code: "y".repeat(100), explanation: "", mode: "append" } });
    c.resume();
    await runUntil(clock, () => (c.snapshot().liveDoc?.content.length ?? 0) > 8);
    c.stop();
    expect(await p).toMatch(/^ABORTED/);
    await flush();
    expect(port.aborts).toBe(1);
    expect(port.files.get("/ws/f.js")).toBe("BEFORE");
    expect(c.snapshot().liveDoc?.content).toBe("BEFORE");
    expect(c.cliStatus().state).toBe("idle");
    expect(await port.handlers!.onToolCall({ callId: "2", name: "say", args: { text: "late" } })).toMatch(/^ABORTED/);
    port.handlers!.onEvent({ kind: "idle", aborted: true });
    c.submit("next");
    port.handlers!.onEvent({ kind: "idle", aborted: true });
    expect(c.snapshot().turnActive).toBe(false);
  });

  it("stop while paused releases the pause", () => {
    const { c, v } = setup();
    c.start("x");
    c.pause();
    c.stop();
    expect(c.snapshot().paused).toBe(false);
    expect(v.resumed).toBe(1);
  });

  it("run_command streams into the terminal and an interruption kills it", async () => {
    const { c, port, clock } = setup();
    c.start("x");
    expect(await (async () => {
      const p = port.handlers!.onToolCall({ callId: "1", name: "run_command", args: { command: "node fizzbuzz.js", explanation: "" } });
      await runUntil(clock, () => c.snapshot().terminal.some((r) => r.done));
      return p;
    })()).toMatch(/exit code 0/);
    expect(c.snapshot().terminal[0]).toMatchObject({ command: "node fizzbuzz.js", output: "FizzBuzz\n", code: 0, done: true });
  });

  it("an interrupted command is killed by its run id", async () => {
    const { c, port, clock } = setup();
    port.runCommand = (_t, req) => new Promise((resolve) => {
      port.killed.length = 0;
      const check = setInterval(() => {
        if (port.killed.includes(`${req.mountId}/${req.runId}`)) {
          clearInterval(check);
          resolve({ code: null, output: "", timedOut: false, killed: true });
        }
      }, 1);
    });
    c.start("x");
    const p = port.handlers!.onToolCall({ callId: "1", name: "run_command", args: { command: "sleep 9", explanation: "" } });
    await runUntil(clock, () => c.snapshot().terminal.length > 0);
    c.submit("too slow");
    await runUntil(clock, () => c.snapshot().terminal.some((r) => r.done));
    expect(await p).toMatch(/was killed/);
    // The run is identified by this mount and its run id (round 3 f6).
    // (It may be killed more than once until it has ended: review round 3 #2.)
    expect([...new Set(port.killed)]).toEqual([`${port.sends[0].mountId}/r1`]);
  });

  it("a failed send ends the turn with a system note", async () => {
    const { c, port } = setup();
    port.sendError = new Error("no runtime");
    c.start("x");
    await flush();
    expect(c.snapshot().turnActive).toBe(false);
    expect(c.snapshot().transcript.slice(-1)[0]!.text).toBe("Could not reach the agent: no runtime");
  });

  it("persists model, session, transcript and settings", async () => {
    const { c, persisted, v } = setup();
    c.setModel("gpt-6.2-sol");
    c.setMuted(true);
    c.setSpeed(0);
    expect(v.muted).toBe(true);
    expect(persisted.slice(-1)[0]).toMatchObject({ model: "gpt-6.2-sol", muted: true, speed: 0, sessionId: null });
  });

  it("handles the pair.* CLI commands like the UI", async () => {
    const { port } = setup();
    expect(await port.cli!({ requestId: "r", cmd: "pair.start", params: { task: "Build FizzBuzz", model: "gpt-6.2-sol" } })).toMatchObject({ state: "running", model: "gpt-6.2-sol" });
    expect(await port.cli!({ requestId: "r", cmd: "pair.pause", params: {} })).toMatchObject({ state: "paused" });
    expect(await port.cli!({ requestId: "r", cmd: "pair.resume", params: {} })).toMatchObject({ state: "running" });
    expect(await port.cli!({ requestId: "r", cmd: "pair.pause", params: {} })).toMatchObject({ state: "paused" });
    // Interrupting resumes on its own, however the pause began.
    const said = (await port.cli!({ requestId: "r", cmd: "pair.say", params: { text: "why fifteen?" } })) as { state: string; transcript: Array<{ role: string; text: string }> };
    expect(said.transcript).toContainEqual({ role: "navigator", text: "why fifteen?" });
    expect(said.state).toBe("running");
    await expect(port.cli!({ requestId: "r", cmd: "pair.say", params: {} })).rejects.toThrow(/empty/);
    expect(await port.cli!({ requestId: "r", cmd: "pair.status", params: {} })).toMatchObject({ state: "running", session_id: "sess-1" });
    await expect(port.cli!({ requestId: "r", cmd: "pair.stop", params: {} })).rejects.toThrow(PairCliError);
    await expect(port.cli!({ requestId: "r", cmd: "pair.dance", params: {} })).rejects.toThrow(PairCliError);
  });

  it("pair.files lists the Files pane's tree as text (ADR 061), filtered like its search", async () => {
    const { port } = setup();
    port.listed = ["src/b.js", "README.md", "src/lib/deep.js", "src/a.js"];
    expect(await port.cli!({ requestId: "r", cmd: "pair.files", params: {} })).toEqual({
      files: ["README.md", "src/a.js", "src/b.js", "src/lib/deep.js"],
      tree: ["src/", "  lib/", "    deep.js", "  a.js", "  b.js", "README.md"].join("\n"),
    });
    expect(await port.cli!({ requestId: "r", cmd: "pair.files", params: { query: "deep" } })).toEqual({
      files: ["src/lib/deep.js"],
      tree: ["src/", "  lib/", "    deep.js"].join("\n"),
    });
  });

  it("dispose stops a running turn and unsubscribes", async () => {
    const { c, port } = setup();
    const onChange = vi.fn();
    c.start("x");
    c.dispose();
    c.dispose();
    await flush();
    expect(port.aborts).toBe(1);
    expect(port.handlers).toBeNull();
    expect(port.cli).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("reconnects after a dispose, as a remount does", () => {
    const port = new StubPort();
    const changes: unknown[] = [];
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: voice(), onChange: (s) => changes.push(s) });
    c.connect();
    c.dispose();
    c.connect();
    expect(port.handlers).not.toBeNull();
    c.setSpeed(5);
    expect(changes).toHaveLength(1);
  });

  it("resolves workspace-relative paths", () => {
    const { c } = setup();
    expect(c.relative("/ws/src/a.js")).toBe("src/a.js");
    expect(c.relative("/elsewhere/a.js")).toBeNull();
  });

  it("mirrors replacements: highlight, delete and insert on the live document, ignoring other files", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "let b = 2;\n");
    c.start("x");
    c.setSpeed(40);
    const p = port.handlers!.onToolCall({ callId: "1", name: "replace_code", args: { path: "a.js", find: "2", replace: "3", explanation: "" } });
    const seen: Array<string | null> = [];
    await runUntil(clock, () => {
      const d = c.snapshot().liveDoc;
      if (d?.highlight) seen.push("highlight");
      return port.files.get("/ws/a.js") === "let b = 3;\n";
    });
    expect(await p).toMatch(/^replaced/);
    expect(seen.length).toBeGreaterThan(0);
    const tools = c.tools as unknown as { deps: { ui: { broadcast(m: unknown): void } } };
    tools.deps.ui.broadcast({ type: "editor_insert", path: "other.js", at: 0, text: "x" });
    tools.deps.ui.broadcast({ type: "editor_delete", path: "other.js", from: 0, to: 1 });
    tools.deps.ui.broadcast({ type: "editor_highlight", path: "other.js", from: 0, to: 1 });
    tools.deps.ui.broadcast({ type: "term_data", id: "nope", data: "x" });
    tools.deps.ui.broadcast({ type: "term_exit", id: "nope", code: 0, timedOut: false, killed: false });
    expect(c.snapshot().liveDoc!.content).toBe("let b = 3;\n");
  });

  it("ignores blank submits, double pauses and resumes, and blank agent messages", async () => {
    const { c, port, v } = setup();
    c.submit("   ");
    expect(c.snapshot().transcript).toEqual([]);
    c.resume();
    c.pause();
    c.pause();
    expect(v.paused).toBe(1);
    c.resume();
    c.start("x");
    port.handlers!.onEvent({ kind: "message", text: "  " });
    port.handlers!.onEvent({ kind: "idle", aborted: false });
    port.handlers!.onEvent({ kind: "idle", aborted: false });
    expect(c.snapshot().transcript.map((e) => e.role)).toEqual(["navigator"]);
  });

  it("Stop when idle does not abort the engine", () => {
    const { c, port } = setup();
    c.stop();
    expect(port.aborts).toBe(0);
    expect(c.snapshot().transcript[0]!.text).toBe("Stopped by the navigator.");
  });

  it("an abort failure is noted in the transcript", async () => {
    const { c, port } = setup();
    port.abort = async () => {
      throw new Error("gone");
    };
    c.start("x");
    c.stop();
    await flush();
    expect(c.snapshot().transcript.slice(-1)[0]!.text).toBe("Abort failed: gone");
  });

  it("a non-Error send failure is reported too, and tool calls without args work", async () => {
    const { c, port } = setup();
    port.send = async () => {
      throw "offline";
    };
    c.start("x");
    await flush();
    expect(c.snapshot().transcript.slice(-1)[0]!.text).toBe("Could not reach the agent: offline");
    c.start("y");
    expect(await port.handlers!.onToolCall({ callId: "1", name: "say", args: undefined as never })).toBe("ERROR: text is empty.");
  });

  it("a CLI start without params is refused, and a model param is optional", async () => {
    const { port } = setup();
    await expect(port.cli!({ requestId: "r", cmd: "pair.start", params: undefined as never })).rejects.toThrow(/task is empty/);
    expect(await port.cli!({ requestId: "r", cmd: "pair.start", params: { task: "t", model: "" } })).toMatchObject({ model: "claude-opus-5.5" });
  });

  it("a message queued while the turn winds down starts the next turn", async () => {
    const { c, port } = setup();
    c.start("x");
    c.submit("one more thing");
    port.handlers!.onEvent({ kind: "idle", aborted: false });
    await flush();
    expect(port.sends.map((s) => s.prompt)).toEqual([taskPrompt("x"), navigatorPrompt("one more thing")]);
    expect(c.snapshot().status).toBe("thinking");
  });

  it("a command stopped before it starts is never sent to the engine (f5)", async () => {
    const { c, port } = setup();
    const calls: string[] = [];
    port.runCommand = async (_t, req) => {
      calls.push(req.command);
      return { code: 0, output: "", timedOut: false, killed: false };
    };
    const ac = new AbortController();
    ac.abort();
    const io = (c.tools as unknown as { deps: { io: { runCommand(cmd: string, s: AbortSignal, d: (x: string) => void, t: number): Promise<unknown> } } }).deps.io;
    expect(await io.runCommand("node x.js", ac.signal, () => {}, 1000)).toEqual({ code: null, output: "", timedOut: false, killed: true });
    expect(calls).toEqual([]);
  });

  it("saves the session id at once when the session opens (f9)", () => {
    const port = new StubPort();
    const saves: Array<{ cfg: PairTileConfig; urgent: boolean }> = [];
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: voice(), onPersist: (cfg, urgent) => saves.push({ cfg, urgent: !!urgent }) });
    c.connect();
    c.start("x");
    port.handlers!.onEvent({ kind: "session", sessionId: "s-early" });
    expect(c.snapshot().sessionId).toBe("s-early");
    expect(saves.slice(-1)[0]).toMatchObject({ cfg: { sessionId: "s-early" }, urgent: true });
  });

  it("Stop stays 'stopping' until the engine acknowledges; a message meanwhile waits, then starts the next turn (f3)", async () => {
    const { c, port } = setup();
    let ack!: () => void;
    port.abortGate = new Promise((r) => (ack = r));
    c.start("x");
    const stopping = c.stop();
    expect(c.snapshot().stopping).toBe(true);
    expect(c.cliStatus().state).toBe("stopping");
    expect(() => c.start("y")).toThrow(/stopping/);
    c.submit("next please");
    expect(port.sends).toHaveLength(1);
    ack();
    await stopping;
    await flush();
    expect(c.snapshot().stopping).toBe(false);
    expect(port.sends.map((s) => s.prompt)).toEqual([taskPrompt("x"), navigatorPrompt("next please")]);
  });

  it("calls and events of a retired generation are ignored once the Stop is acknowledged (f2, f3)", async () => {
    const { c, port } = setup();
    c.start("x");
    await c.stop();
    expect(c.cliStatus().state).toBe("idle");
    c.submit("again");
    await flush();
    expect(await port.handlers!.onToolCall({ callId: "old", name: "say", args: { text: "late" }, generation: 0 })).toMatch(/^ABORTED/);
    port.handlers!.onEvent({ kind: "idle", aborted: false, generation: 0 });
    expect(c.snapshot().turnActive).toBe(true);
    port.handlers!.onEvent({ kind: "message", text: "stale", generation: 0 });
    expect(c.snapshot().transcript.some((e) => e.text === "stale")).toBe(false);
    port.handlers!.onEvent({ kind: "idle", aborted: false, generation: 1 });
    expect(c.snapshot().turnActive).toBe(false);
  });

  it("closing the tile closes the native session (f4)", () => {
    const { c, port } = setup();
    c.dispose();
    expect(port.closes).toBe(1);
  });

  it("every native op carries this mount's id; another mount's calls and events are stale (round 2 f3)", async () => {
    const { c, port } = setup();
    c.start("x");
    const mount = port.sends[0].mountId;
    expect(mount).toBeTruthy();
    expect(await port.handlers!.onToolCall({ callId: "o", name: "say", args: { text: "ghost" }, mountId: "other" })).toMatch(/^ABORTED/);
    port.handlers!.onEvent({ kind: "message", text: "ghost", mountId: "other" });
    port.handlers!.onEvent({ kind: "idle", aborted: false, mountId: "other" });
    expect(c.snapshot().turnActive).toBe(true);
    expect(c.snapshot().transcript.some((e) => e.text === "ghost")).toBe(false);
    await c.stop();
    expect(port.abortMounts).toEqual([mount]);
    c.dispose();
    expect(port.closeMounts).toEqual([mount]);
  });

  it("a Stop the engine never acknowledges is bounded: the mount rotates and queued messages go out (round 2 f4)", async () => {
    const { c, port, clock } = setup();
    port.abortGate = new Promise(() => {});
    c.start("x");
    const first = port.sends[0].mountId;
    const stopping = c.stop();
    c.submit("next please");
    await clock.advance(STOP_TIMEOUT_MS);
    await stopping;
    await flush();
    expect(c.snapshot().stopping).toBe(false);
    expect(port.sends).toHaveLength(2);
    expect(port.sends[1].prompt).toBe(navigatorPrompt("next please"));
    expect(port.sends[1].mountId).not.toBe(first);
    // The old mount's late calls and events are fenced off.
    expect(await port.handlers!.onToolCall({ callId: "late", name: "say", args: { text: "late" }, mountId: first })).toMatch(/^ABORTED/);
    port.handlers!.onEvent({ kind: "idle", aborted: true, mountId: first });
    expect(c.snapshot().turnActive).toBe(true);
  });

  it("a failed abort rotates the mount too", async () => {
    const { c, port } = setup();
    port.abortError = new Error("rpc broke");
    c.start("x");
    const first = port.sends[0].mountId;
    await c.stop();
    c.submit("again");
    await flush();
    expect(port.sends[1].mountId).not.toBe(first);
  });

  it("an older send's failure never ends a newer turn (round 2 f3)", async () => {
    const { c, port } = setup();
    let fail!: (e: Error) => void;
    const slow = new Promise<{ sessionId: string }>((_, rej) => (fail = rej));
    const send = port.send.bind(port);
    let calls = 0;
    port.send = (t, req) => (++calls === 1 ? (port.sends.push(req), slow) : send(t, req));
    c.start("x");
    await c.stop();
    c.submit("again");
    await flush();
    expect(c.snapshot().turnActive).toBe(true);
    fail(new Error("old turn died"));
    await flush();
    expect(c.snapshot().turnActive).toBe(true);
    expect(c.snapshot().transcript.some((e) => e.text.includes("old turn died"))).toBe(false);
  });

  it("an idle with no turn running changes nothing", () => {
    const { c, port } = setup();
    const before = c.snapshot();
    port.handlers!.onEvent({ kind: "idle", aborted: false });
    expect(c.snapshot().status).toBe(before.status);
    expect(c.snapshot().turnActive).toBe(false);
  });

  it("Stop cancels the active op natively before aborting the engine (round 2 f7)", async () => {
    const { c, port, clock } = setup();
    c.start("x");
    const typing = port.handlers!.onToolCall({ callId: "a", name: "type_code", args: { path: "a.js", code: "const a = 1;\n".repeat(20) } });
    await clock.advance(200);
    const order: string[] = [];
    const cancel = port.cancelOp.bind(port);
    port.cancelOp = async (id) => {
      order.push(`cancel:${id}`);
      await cancel(id);
    };
    const abort = port.abort.bind(port);
    port.abort = async (t, m) => {
      order.push("abort");
      return abort(t, m);
    };
    await c.stop();
    await clock.advance(50);
    expect(await typing).toMatch(/^ABORTED/);
    expect(order[0]).toMatch(/^cancel:t1:.+:op1$/);
    expect(order[1]).toBe("abort");
    expect(port.files.has("/ws/a.js")).toBe(false);
  });
});

describe("PairController terminal history (round 3 f7)", () => {
  it("keeps only the last TERMINAL_LINE_LIMIT lines across runs, newest intact", async () => {
    const { c, port, clock } = setup();
    let n = 0;
    port.runCommand = (_t, _req, onOutput) => {
      for (let chunk = 0; chunk < 30; chunk++) {
        let data = "";
        for (let i = 0; i < 100; i++) data += `line ${++n}\n`;
        onOutput(data);
      }
      return Promise.resolve({ code: 0, output: "", timedOut: false, killed: false });
    };
    c.start("x");
    for (const cmd of ["one", "two"]) {
      const p = port.handlers!.onToolCall({ callId: cmd, name: "run_command", args: { command: cmd, explanation: "" } });
      await runUntil(clock, () => c.snapshot().terminal.filter((r) => r.done).length >= (cmd === "one" ? 1 : 2));
      await p;
    }
    const lines = c.snapshot().terminal.reduce((sum, r) => sum + r.output.split("\n").length - 1, 0);
    expect(lines).toBeLessThanOrEqual(TERMINAL_LINE_LIMIT);
    const last = c.snapshot().terminal.slice(-1)[0];
    expect(last.output.endsWith(`line ${n}\n`)).toBe(true);
    expect(last.command).toBe("two");
  });

  it("caps a single huge line by characters too", () => {
    expect(capTerminal([{ id: "t1", command: "x", output: "y".repeat(TERMINAL_CHAR_LIMIT * 2), code: 0, done: true, timedOut: false, killed: false }])[0].output.length).toBeLessThanOrEqual(TERMINAL_CHAR_LIMIT);
  });
});

describe("PairController Stop deadline (round 3 f3)", () => {
  it("covers the native cancel too: a hung cancel still ends the Stop in time and rotates the mount", async () => {
    const { c, port, clock } = setup();
    c.start("x");
    const first = port.sends[0].mountId;
    const typing = port.handlers!.onToolCall({ callId: "a", name: "type_code", args: { path: "a.js", code: "const a = 1;\n".repeat(20) } });
    await clock.advance(200);
    port.cancelOp = () => new Promise(() => {});
    const stopping = c.stop();
    c.submit("next");
    await clock.advance(STOP_TIMEOUT_MS);
    await stopping;
    await flush();
    expect(c.snapshot().stopping).toBe(false);
    expect(port.sends[1].mountId).not.toBe(first);
    expect(port.sends[1].prompt).toBe(navigatorPrompt("next"));
    void typing;
  });
});

describe("PairController run_command guard (AT-5)", () => {
  it("snapshots the workspace around a command and refuses one that writes files", async () => {
    const { c, port, clock } = setup();
    c.start("x");
    const ok = port.handlers!.onToolCall({ callId: "1", name: "run_command", args: { command: "node --test", explanation: "" } });
    await runUntil(clock, () => c.snapshot().terminal.some((r) => r.done));
    await ok;
    expect(port.snapshots).toBe(2);
    const refused = await port.handlers!.onToolCall({ callId: "2", name: "run_command", args: { command: "touch notes.txt", explanation: "" } });
    expect(refused).toMatch(/^REFUSED/);
    expect(c.snapshot().transcript.slice(-1)[0]).toMatchObject({ role: "warning" });
  });
});

describe("PairController playback (ADR 052)", () => {
  /** A voice whose sentences each take `ms` of clock time, and a replay voice that records. */
  function timed(ms = 1000) {
    const port = new StubPort();
    const clock = new ManualClock();
    const v = voice();
    v.speak = async function (text, signal) {
      if (!text.trim()) return;
      this.spoken.push(text);
      await clock.sleep(ms, signal);
    };
    const replayed: string[] = [];
    const speeds: number[] = [];
    const replayVoice = {
      muted: false,
      cancels: 0,
      async speak(text: string) {
        replayed.push(text);
      },
      cancel() {
        this.cancels++;
      },
      setMuted(m: boolean) {
        this.muted = m;
      },
      setPlaybackSpeed(s: number) {
        speeds.push(s);
      },
    };
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: v, replayVoice, clock, rng: () => 0.5 });
    c.connect();
    return { c, port, clock, v, replayed, replayVoice, speeds };
  }

  async function sayAndType(t: ReturnType<typeof timed>) {
    t.c.start("x");
    t.c.setSpeed(40);
    const said = t.port.handlers!.onToolCall({ callId: "1", name: "say", args: { text: "Alpha one. Beta two." } });
    await runUntil(t.clock, () => false, 50);
    expect(await said).toBe("said");
    const typed = t.port.handlers!.onToolCall({ callId: "2", name: "type_code", args: { path: "a.js", code: "const a = 1;\n", explanation: "" } });
    await runUntil(t.clock, () => t.port.files.has("/ws/a.js"));
    expect(await typed).toMatch(/^typed/);
  }

  it("records what the tile showed, so stepping back shows the past, view-only", async () => {
    const t = timed();
    await sayAndType(t);
    expect(t.c.snapshot().playback).toMatchObject({ behind: false, speed: 1 });
    expect(t.c.snapshot().view.doc).toMatchObject({ path: "a.js", content: "const a = 1;\n" });
    t.c.step(-1);
    let s = t.c.snapshot();
    expect(s.playback.behind).toBe(true);
    expect(s.paused).toBe(true);
    expect(s.view.doc).toEqual({ path: "a.js", content: "", caret: null, highlight: null });
    t.c.step(-1);
    s = t.c.snapshot();
    expect(s.view.doc).toBeNull();
    expect(s.view.subtitle).toEqual({ role: "agent", text: "Beta two." });
    expect(t.port.files.get("/ws/a.js")).toBe("const a = 1;\n");
    expect(s.playback.markers.map((m) => m.kind)).toEqual(["question", "edit"]);
    t.c.goLive();
    s = t.c.snapshot();
    expect([s.playback.behind, s.paused]).toEqual([false, false]);
    expect(t.c.cliStatus().playhead).toEqual({ behind_ms: 0, speed: 1, chapter: 1 });
  });

  it("holds the live step while rewound, and lets it finish once playback reaches live", async () => {
    const t = timed();
    t.c.start("x");
    t.c.setSpeed(10);
    let result: string | undefined;
    void t.port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "abcdefghij".repeat(3), explanation: "" } }).then((r) => (result = r));
    await runUntil(t.clock, () => (t.c.snapshot().liveDoc?.content.length ?? 0) > 5);
    const edge = t.c.snapshot().playback.live;
    t.c.step(-1);
    const held = t.c.snapshot().liveDoc!.content.length;
    await runUntil(t.clock, () => false, 100);
    expect(t.c.snapshot().liveDoc!.content.length).toBe(held);
    expect(result).toBeUndefined();
    expect(t.c.snapshot().playback.live).toBe(edge);
    t.c.playPause();
    expect(t.c.snapshot().paused).toBe(false);
    await runUntil(t.clock, () => result !== undefined);
    expect(result).toBe("typed 30 chars into a.js");
    expect(t.c.snapshot().playback.behind).toBe(false);
  });

  it("speaks replayed sentences only at 1×; any other speed is subtitles only", async () => {
    const t = timed();
    await sayAndType(t);
    // A click on the timeline plays on from there.
    t.c.seek(0);
    expect(t.c.snapshot().paused).toBe(false);
    await runUntil(t.clock, () => t.replayed.length >= 2, 60);
    expect(t.replayed).toEqual(["Alpha one.", "Beta two."]);
    for (const speed of [1.25, 0.75, 2]) {
      t.c.setPlaySpeed(speed);
      t.c.seek(0);
      const subtitles = new Set<string>();
      for (let i = 0; i < 400 && t.c.snapshot().playback.behind; i++) {
        await t.clock.advance(50);
        subtitles.add(t.c.snapshot().view.subtitle?.text ?? "");
      }
      expect(subtitles.has("Beta two.")).toBe(true);
      expect(t.replayed).toHaveLength(2);
    }
    expect(t.speeds.slice(-1)).toEqual([2]);
    // Live keeps the chosen speed.
    expect(t.c.snapshot().playback).toMatchObject({ behind: false, speed: 2 });
  });

  it("the ask box's first keystroke pauses a replay too", async () => {
    const t = timed();
    await sayAndType(t);
    t.c.seek(0);
    t.c.askInput("w");
    expect(t.c.snapshot().paused).toBe(true);
    const at = t.c.snapshot().playback.position;
    await t.clock.advance(500);
    expect(t.c.snapshot().playback.position).toBe(at);
  });

  it("the live edge stands still while paused, rewound or idle", async () => {
    const t = timed();
    t.c.start("x");
    await t.clock.advance(1000);
    expect(t.c.snapshot().playback.live).toBe(1000);
    t.c.pause();
    await t.clock.advance(1000);
    expect(t.c.snapshot().playback.live).toBe(1000);
    t.c.resume();
    await t.clock.advance(500);
    expect(t.c.snapshot().playback.live).toBe(1500);
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    await t.clock.advance(5000);
    expect(t.c.snapshot().playback.live).toBe(1500);
  });

  it("drives the player from the CLI: seek, speed, live, and the playhead in status", async () => {
    const t = timed();
    await sayAndType(t);
    const cli = (cmd: string, params: Record<string, unknown> = {}) => t.port.cli!({ requestId: "r", cmd, params }) as Promise<ReturnType<PairController["cliStatus"]>>;
    let st = await cli("pair.seek", { beats: -2 });
    expect(st.playhead.behind_ms).toBeGreaterThan(0);
    expect(st.state).toBe("paused");
    st = await cli("pair.speed", { value: "1.25" });
    expect(st.playhead).toMatchObject({ speed: 1.25 });
    st = await cli("pair.live");
    expect(st.playhead).toEqual({ behind_ms: 0, speed: 1.25, chapter: 1 });
    st = await cli("pair.seek", { beats: 1 });
    expect(st.playhead.behind_ms).toBe(0);
    await expect(cli("pair.seek", { beats: 0 })).rejects.toThrow(/beats/);
    await expect(cli("pair.seek", {})).rejects.toThrow(/one of/);
    st = await cli("pair.speed", { value: "16" });
    expect(st.playhead.speed).toBe(16);
    await expect(cli("pair.speed", { value: 32 })).rejects.toThrow(/0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16/);
    await expect(cli("pair.speed", { value: 2, direction: "reverse" })).rejects.toThrow(/Reverse playback was removed/);
  });

  it("lists the tool calls and their results, with the engine's notes", async () => {
    const t = timed();
    await sayAndType(t);
    t.port.handlers!.onEvent({ kind: "tool_note", text: "view a.js" });
    expect(t.c.snapshot().toolCalls.map((c) => [c.tool, c.target ?? null, c.result.split(" ")[0]])).toEqual([
      ["say", null, "said"],
      ["type_code", "a.js", "typed"],
      ["note", null, "view"],
    ]);
  });

  async function twoEdits(t: ReturnType<typeof timed>) {
    await sayAndType(t);
    const second = t.port.handlers!.onToolCall({ callId: "3", name: "type_code", args: { path: "a.js", code: "const b = 2;\n", explanation: "" } });
    await runUntil(t.clock, () => t.port.files.get("/ws/a.js") === "const b = 2;\n");
    await second;
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    const edits = t.c.snapshot().playback.markers.filter((m) => m.kind === "edit");
    return edits[1]!.t;
  }

  it("a message sent while rewound carries that moment, then playback jumps to live", async () => {
    const t = timed();
    const secondEdit = await twoEdits(t);
    t.c.seek(secondEdit - 1);
    expect(t.c.snapshot().view.doc?.content).toBe("const a = 1;\n");
    t.c.submit("why this order?");
    expect(t.c.snapshot().playback.behind).toBe(false);
    const prompt = t.port.sends.slice(-1)[0]!.prompt;
    expect(prompt).toContain("why this order?");
    expect(prompt).toMatch(/They were looking at a\.js, line 1, as it was 0:0\d ago \(it has changed since\)/);
    expect(prompt).toContain("<<<VIEWING a.js\nconst a = 1;\nVIEWING>>>");
    expect(prompt).not.toContain("const b = 2;");
    expect(t.c.snapshot().transcript.slice(-1)[0]).toMatchObject({ role: "navigator", text: "why this order?" });
    expect(t.c.snapshot().view.subtitle).toEqual({ role: "navigator", text: "why this order?" });
  });

  it("the shown file and its visible lines can be given; a moment with no file says so", async () => {
    const t = timed();
    const secondEdit = await twoEdits(t);
    t.c.seek(secondEdit - 1);
    t.c.submit("and this?", { viewing: { path: "a.js", content: "const a = 1;\n", startLine: 1, endLine: 1 } });
    expect(t.port.sends.slice(-1)[0]!.prompt).toContain("a.js, line 1, as it was");
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    t.c.seek(0);
    t.c.submit("what now?");
    expect(t.port.sends.slice(-1)[0]!.prompt).toContain("before any file was open");
  });

  it("selections go with the message, and the transcript names them", async () => {
    const t = timed();
    await twoEdits(t);
    const chip = { id: 1, path: "a.js", startLine: 1, endLine: 1, text: "const a = 1;", agoMs: 4000 };
    t.c.submit("what was this for?", { selections: [chip] });
    const prompt = t.port.sends.slice(-1)[0]!.prompt;
    expect(prompt).toContain("They selected a.js line 1, as it was 0:04 ago:\n<<<SELECTION a.js:1\nconst a = 1;\nSELECTION>>>");
    expect(t.c.snapshot().transcript.slice(-1)[0]!.text).toBe("what was this for? — with a.js:1 (0:04 ago)");
  });

  it("pair.say takes selections by file and lines, read as the playhead shows them", async () => {
    const t = timed();
    const secondEdit = await twoEdits(t);
    t.port.files.set("/ws/other.js", "x\ny\n");
    t.c.seek(secondEdit - 1);
    const cli = (params: Record<string, unknown>) => t.port.cli!({ requestId: "r", cmd: "pair.say", params });
    await cli({ text: "why?", selections: [{ path: "a.js", start_line: 1, end_line: 1 }, { path: "other.js", start_line: 2, end_line: 2 }] });
    const prompt = t.port.sends.slice(-1)[0]!.prompt;
    expect(prompt).toContain("<<<SELECTION a.js:1\nconst a = 1;\nSELECTION>>>");
    expect(prompt).toContain("<<<SELECTION other.js:2\ny\nSELECTION>>>");
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    await cli({ text: "and now?", selections: [{ path: "a.js", start_line: 1, end_line: 1 }] });
    expect(t.port.sends.slice(-1)[0]!.prompt).toContain("<<<SELECTION a.js:1\nconst b = 2;\nSELECTION>>>");
    // From the CLI every value is text: the list arrives as JSON, the numbers as strings.
    await cli({ text: "as text?", selections: JSON.stringify([{ path: "a.js", start_line: "1", end_line: "1" }]) });
    expect(t.port.sends.slice(-1)[0]!.prompt).toContain("<<<SELECTION a.js:1\nconst b = 2;\nSELECTION>>>");
    await expect(cli({ text: "x", selections: "not json" })).rejects.toThrow(/selections/);
    await expect(cli({ text: "x", selections: [{ path: "a.js", start_line: 2, end_line: 1 }] })).rejects.toThrow(/start_line/);
    await expect(cli({ text: "x", selections: "a.js" })).rejects.toThrow(/selections/);
    await expect(cli({ text: "x", selections: [{ path: "missing.js", start_line: 1, end_line: 1 }] })).rejects.toThrow(/missing\.js/);
  });

  it("traces each UI event with its timeline time, for E2E specs", async () => {
    const port = new StubPort();
    const clock = new ManualClock();
    const traced: Array<{ type: string; role?: string; tau?: number }> = [];
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: voice(), clock, rng: () => 0.5, trace: (e) => traced.push(e) });
    c.connect();
    c.start("x");
    await clock.advance(700);
    c.submit("hi");
    expect(traced.filter((e) => e.role === "navigator").map((e) => e.tau)).toEqual([0, 700]);
  });

  it("review #8: pair.seek moves many beats in one step and refuses unsafe numbers", async () => {
    const t = timed();
    await sayAndType(t);
    const cli = (params: Record<string, unknown>) => t.port.cli!({ requestId: "r", cmd: "pair.seek", params }) as Promise<ReturnType<PairController["cliStatus"]>>;
    await cli({ beats: String(-Number.MAX_SAFE_INTEGER) });
    expect(t.c.snapshot().playback.position).toBe(0);
    await cli({ beats: Number.MAX_SAFE_INTEGER });
    expect(t.c.snapshot().playback.behind).toBe(false);
    await expect(cli({ beats: "9007199254740993" })).rejects.toThrow(/beats/);
    await expect(cli({ beats: "1e400" })).rejects.toThrow(/beats/);
    await expect(cli({ beats: "1.5" })).rejects.toThrow(/beats/);
  });

  it("review #4: a file's version at the playhead is never today's disk", async () => {
    const t = timed();
    await sayAndType(t);
    t.port.files.set("/ws/notes.md", "now\n");
    t.c.seek(0);
    expect(t.c.versionAtPlayhead("a.js")).toEqual({ state: "absent" });
    expect(t.c.versionAtPlayhead("notes.md")).toEqual({ state: "unknown" });
    const cli = (params: Record<string, unknown>) => t.port.cli!({ requestId: "r", cmd: "pair.say", params });
    await expect(cli({ text: "x", selections: [{ path: "a.js", start_line: 1, end_line: 1 }] })).rejects.toThrow(/a\.js did not exist/);
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    t.c.seek(0);
    await cli({ text: "and this?", selections: [{ path: "notes.md", start_line: 1, end_line: 1 }] });
    const prompt = t.port.sends.slice(-1)[0]!.prompt;
    expect(prompt).toContain("They selected notes.md line 1, as it is now (no earlier version is known):\n<<<SELECTION notes.md:1\nnow\nSELECTION>>>");
  });

  it("review #7: pair.say never sends after the tile closed, and uses one playhead throughout", async () => {
    const t = timed();
    const secondEdit = await (async () => {
      await sayAndType(t);
      const second = t.port.handlers!.onToolCall({ callId: "3", name: "type_code", args: { path: "a.js", code: "const b = 2;\n", explanation: "" } });
      await runUntil(t.clock, () => t.port.files.get("/ws/a.js") === "const b = 2;\n");
      await second;
      t.port.handlers!.onEvent({ kind: "idle", aborted: false });
      return t.c.snapshot().playback.markers.filter((m) => m.kind === "edit")[1]!.t;
    })();
    t.port.files.set("/ws/notes.md", "n\n");
    let release!: () => void;
    const read = t.port.readFile.bind(t.port);
    t.port.readFile = (root, p) => new Promise((r) => (release = () => r(read(root, p))));
    const cli = (params: Record<string, unknown>) => t.port.cli!({ requestId: "r", cmd: "pair.say", params });
    // One playhead: captured when the command arrives, even if the player moves meanwhile.
    t.c.seek(secondEdit - 1);
    const pending = cli({ text: "why?", selections: [{ path: "notes.md", start_line: 1, end_line: 1 }] });
    t.c.goLive();
    release();
    await pending;
    expect(t.port.sends.slice(-1)[0]!.prompt).toContain("<<<VIEWING a.js\nconst a = 1;\nVIEWING>>>");
    // Closed while it reads: nothing is sent.
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    const sends = t.port.sends.length;
    const closing = cli({ text: "late", selections: [{ path: "notes.md", start_line: 1, end_line: 1 }] });
    t.c.dispose();
    release();
    await expect(closing).rejects.toThrow(/closed/);
    expect(t.port.sends.length).toBe(sends);
  });

  it("review #1: a rewind waits for a native commit in flight; disk never changes while behind", async () => {
    const t = timed();
    t.c.start("x");
    t.c.setSpeed(40);
    let release!: () => void;
    const commit = t.port.commitFile.bind(t.port);
    t.port.commitFile = (...a) =>
      new Promise((r) => {
        release = () => r(commit(...a));
      });
    const behindWhenWritten: boolean[] = [];
    const set = t.port.files.set.bind(t.port.files);
    t.port.files.set = (k, v) => (behindWhenWritten.push(t.c.snapshot().playback.behind), set(k, v));
    let result: string | undefined;
    void t.port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "abc", explanation: "" } }).then((r) => (result = r));
    await runUntil(t.clock, () => t.c.gate.inFlight().includes("write"));
    t.c.step(-1);
    const seeking = t.port.cli!({ requestId: "r", cmd: "pair.seek", params: { beats: -1 } }) as Promise<ReturnType<PairController["cliStatus"]>>;
    expect(t.c.snapshot().playback.behind).toBe(false);
    release();
    const st = await seeking;
    expect(st.playhead.behind_ms).toBeGreaterThan(0);
    expect(t.c.snapshot().playback.behind).toBe(true);
    expect(behindWhenWritten).toEqual([false]);
    expect(t.port.files.get("/ws/a.js")).toBe("abc");
    // A result the gate may have caught is only given back at live.
    if (result === undefined) {
      t.c.goLive();
      await runUntil(t.clock, () => result !== undefined);
    }
    expect(result).toBe("typed 3 chars into a.js");
  });

  it("review #3: Stop releases a step held while rewound", async () => {
    const t = timed();
    t.c.start("x");
    t.c.setSpeed(10);
    let result: string | undefined;
    void t.port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "abcdefghij".repeat(3), explanation: "" } }).then((r) => (result = r));
    await runUntil(t.clock, () => (t.c.snapshot().liveDoc?.content.length ?? 0) > 5);
    t.c.step(-1);
    await runUntil(t.clock, () => false, 20);
    expect(result).toBeUndefined();
    void t.c.stop();
    await runUntil(t.clock, () => result !== undefined);
    expect(result).toMatch(/^ABORTED/);
  });

  /** A port whose next commit (or command) waits for the test. */
  function holdNext(t: ReturnType<typeof timed>, what: "commitFile" | "runCommand") {
    const h = { release: () => {}, started: false };
    if (what === "commitFile") {
      const commit = t.port.commitFile.bind(t.port);
      t.port.commitFile = (...a) => ((h.started = true), new Promise((r) => (h.release = () => r(commit(...a)))));
    } else {
      t.port.runCommand = () => ((h.started = true), new Promise((r) => (h.release = () => r({ code: 0, output: "ok\n", timedOut: false, killed: false }))));
    }
    return h;
  }

  it("round 2 #2: a rewind while a command runs waits for it to end, says so, and no new effect starts meanwhile", async () => {
    const t = timed();
    t.c.start("x");
    const cmd = holdNext(t, "runCommand");
    let result: string | undefined;
    void t.port.handlers!.onToolCall({ callId: "1", name: "run_command", args: { command: "npm test", explanation: "" } }).then((r) => (result = r));
    await runUntil(t.clock, () => cmd.started);
    expect(t.c.gate.inFlight()).toEqual(["command"]);
    let applied: boolean | undefined;
    void t.c.step(-1).then((ok) => (applied = ok));
    let s = t.c.snapshot();
    expect([s.playback.behind, s.playback.pending, t.c.gate.paused]).toEqual([false, "command", true]);
    // Nothing new starts while the rewind waits.
    const next = t.port.handlers!.onToolCall({ callId: "2", name: "say", args: { text: "Next." } });
    await runUntil(t.clock, () => false, 10);
    expect(t.c.snapshot().transcript.some((e) => e.text === "Next.")).toBe(false);
    cmd.release();
    await runUntil(t.clock, () => applied !== undefined);
    s = t.c.snapshot();
    expect([applied, s.playback.behind, s.playback.pending]).toEqual([true, true, null]);
    expect(result).toBeUndefined();
    t.c.goLive();
    let said: string | undefined;
    void next.then((r) => (said = r));
    await runUntil(t.clock, () => said !== undefined);
    expect(result).toMatch(/exit code 0/);
    expect(said).toBe("said");
  });

  it("round 2 #3: Enter cancels a rewind waiting for a write; it never happens later", async () => {
    const t = timed();
    t.c.start("x");
    const write = holdNext(t, "commitFile");
    let result: string | undefined;
    void t.port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "abc", explanation: "" } }).then((r) => (result = r));
    await runUntil(t.clock, () => write.started);
    const waiting = t.c.step(-1);
    expect(t.c.snapshot().playback.pending).toBe("write");
    t.c.submit("hm");
    expect(await waiting).toBe(false);
    expect(t.c.snapshot().playback.pending).toBeNull();
    write.release();
    await runUntil(t.clock, () => result !== undefined);
    expect(t.c.snapshot().playback.behind).toBe(false);
  });

  it("round 2 #3: Stop and dispose cancel a waiting rewind and release a stuck write", async () => {
    const t = timed();
    t.c.start("x");
    const write = holdNext(t, "commitFile");
    void t.port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "abc", explanation: "" } });
    await runUntil(t.clock, () => write.started);
    const waiting = t.c.step(-1);
    let stopped = false;
    void t.c.stop().then(() => (stopped = true));
    expect(await waiting).toBe(false);
    // The stuck write gets a bounded moment to report, then the turn is retired.
    await runUntil(t.clock, () => stopped);
    await runUntil(t.clock, () => !t.c.gate.busy, 10);
    expect(t.c.gate.busy).toBe(false);
    // Navigation is not wedged by the write that never finished.
    expect(await t.c.step(-1)).toBe(true);
    expect(t.c.snapshot().playback.behind).toBe(true);
    // Dispose settles a waiting rewind too.
    const t2 = timed();
    t2.c.start("x");
    const write2 = holdNext(t2, "commitFile");
    void t2.port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "abc", explanation: "" } });
    await runUntil(t2.clock, () => write2.started);
    const waiting2 = t2.c.step(-1);
    t2.c.dispose();
    expect(await waiting2).toBe(false);
  });

  it("round 2 #3: a CLI seek that cannot start in time fails, and never runs later", async () => {
    const t = timed();
    t.c.start("x");
    const write = holdNext(t, "commitFile");
    void t.port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "abc", explanation: "" } });
    await runUntil(t.clock, () => write.started);
    const seeking = t.port.cli!({ requestId: "r", cmd: "pair.seek", params: { beats: -1 } });
    const failed = expect(seeking).rejects.toThrow(/still running|try again/);
    await t.clock.advance(NAV_CLI_TIMEOUT_MS + 100);
    await failed;
    write.release();
    await runUntil(t.clock, () => !t.c.gate.busy);
    expect(t.c.snapshot().playback.behind).toBe(false);
  });

  it("round 2 #7: pair.say takes every in-memory version at the moment it arrives, before any disk read", async () => {
    const t = timed();
    await sayAndType(t);
    t.port.files.set("/ws/notes.md", "n\n");
    let release!: () => void;
    const read = t.port.readFile.bind(t.port);
    t.port.readFile = (root, p) => (p.endsWith("notes.md") ? new Promise((r) => (release = () => r(read(root, p)))) : read(root, p));
    const saying = t.port.cli!({ requestId: "r", cmd: "pair.say", params: { text: "same?", selections: [{ path: "notes.md", start_line: 1, end_line: 1 }, { path: "a.js", start_line: 1, end_line: 1 }] } });
    // While notes.md is read, the agent rewrites a.js.
    let rewritten = false;
    void t.port.handlers!.onToolCall({ callId: "9", name: "type_code", args: { path: "a.js", code: "const z = 9;\n", explanation: "" } }).then(() => (rewritten = true));
    await runUntil(t.clock, () => rewritten);
    expect(t.c.snapshot().liveDoc?.content).toBe("const z = 9;\n");
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    release();
    await saying;
    const received = t.port.sends.slice(-1)[0]?.prompt ?? "";
    expect(received).toContain("<<<SELECTION a.js:1\nconst a = 1;\nSELECTION>>>");
    expect(received).not.toContain("<<<SELECTION a.js:1\nconst z = 9;");
  });

  it("round 2 #10: typing pauses a replay even with the agent idle; clearing resumes it", async () => {
    const t = timed();
    await sayAndType(t);
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    await t.c.seek(0);
    expect(t.c.snapshot().paused).toBe(false);
    t.c.askInput("w");
    expect(t.c.snapshot().paused).toBe(true);
    const at = t.c.snapshot().playback.position;
    await t.clock.advance(300);
    expect(t.c.snapshot().playback.position).toBe(at);
    t.c.askInput("");
    expect(t.c.snapshot().paused).toBe(false);
    await t.clock.advance(300);
    expect(t.c.snapshot().playback.position).toBeGreaterThan(at);
  });

  it("round 3 #2: a stopped command is killed again until its process has ended; only then may the player rewind", async () => {
    const t = timed();
    t.c.start("x");
    const cmd = holdNext(t, "runCommand");
    void t.port.handlers!.onToolCall({ callId: "1", name: "run_command", args: { command: "npm test", explanation: "" } });
    await runUntil(t.clock, () => cmd.started);
    void t.c.stop();
    await runUntil(t.clock, () => false, 2);
    expect(t.port.killed.length).toBe(1);
    // The process does not die at once: the kill is sent again, and the player still cannot rewind.
    await t.clock.advance(KILL_RETRY_MS * 2 + 10);
    await flush();
    expect(t.port.killed.length).toBeGreaterThanOrEqual(3);
    expect(t.c.gate.inFlight()).toEqual(["command"]);
    let rewound: boolean | undefined;
    void t.c.step(-1).then((ok) => (rewound = ok));
    expect(t.c.snapshot().playback.pending).toBe("command");
    cmd.release();
    await runUntil(t.clock, () => rewound !== undefined);
    const kills = t.port.killed.length;
    await t.clock.advance(KILL_RETRY_MS * 3);
    expect(t.port.killed.length).toBe(kills);
    expect(rewound).toBe(true);
  });

  it("round 3 #4: a built-in read waits for live; another mount's is denied", async () => {
    const t = timed();
    t.c.start("x");
    expect(await t.port.handlers!.onGate!({ callId: "g1" })).toBe("approved");
    expect(await t.port.handlers!.onGate!({ callId: "g2", mountId: "someone-else" })).toBe("denied");
    t.c.pause();
    let held: string | undefined;
    void t.port.handlers!.onGate!({ callId: "g3" }).then((r) => (held = r));
    await runUntil(t.clock, () => false, 5);
    expect(held).toBeUndefined();
    t.c.resume();
    await runUntil(t.clock, () => held !== undefined);
    expect(held).toBe("approved");
  });

  it("mutes the replay voice with the live one", () => {
    const t = timed();
    t.c.setMuted(true);
    expect(t.replayVoice.muted).toBe(true);
  });
});

describe("PairController feedback round 1 (ADR 054)", () => {
  function setupTimed() {
    const port = new StubPort();
    const clock = new ManualClock();
    const v = voice();
    const speeds: number[] = [];
    v.setPlaybackSpeed = (s) => speeds.push(s);
    const persisted: PairTileConfig[] = [];
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: v, clock, rng: () => 0.5, onPersist: (cfg) => persisted.push(cfg) });
    c.connect();
    c.start("x");
    c.setSpeed(40);
    return { c, port, clock, v, speeds, persisted };
  }
  type T = ReturnType<typeof setupTimed>;
  async function edit(t: T, id: string, path: string, code: string, title?: string) {
    const p = t.port.handlers!.onToolCall({ callId: id, name: "type_code", args: { path, code, explanation: `Writing ${path}.`, ...(title ? { title } : {}) } });
    await runUntil(t.clock, () => t.port.files.get(`/ws/${path}`) === code);
    return p;
  }

  it("runs each edit as a card, a pause and a narration before typing, by default", async () => {
    const t = setupTimed();
    expect(t.c.cliStatus().settings).toMatchObject({ pause_ms: 1200, change_pause_ms: 800, narrate_first: true });
    void edit(t, "1", "a.js", "a\n", "Make a");
    await flush();
    expect(t.c.snapshot().view.stage).toMatchObject({ phase: "card", ms: 1200, chapter: { index: 1, title: "Make a", file: "a.js" } });
    expect(t.c.snapshot().liveDoc?.content).toBe("");
    await runUntil(t.clock, () => t.port.files.has("/ws/a.js"));
    const phases = t.c.timeline.events.flatMap((e) => (e.kind === "phase" ? [e.phase] : e.kind === "insert" ? ["insert"] : []));
    expect(phases.filter((x, i) => x !== phases[i - 1])).toEqual(["card", "narrate", "type", "insert"]);
    expect(t.c.snapshot().playback.chapters.map((c) => [c.index, c.file, c.title, c.added])).toEqual([[1, "a.js", "Make a", 1]]);
  });

  it("the player's speed paces the live agent: faster typing, a shorter card", async () => {
    const t = setupTimed();
    t.c.setPauseMs(2000);
    t.c.stepPlaySpeed(1);
    t.c.stepPlaySpeed(1);
    t.c.stepPlaySpeed(1);
    expect(t.c.snapshot().playback.speed).toBe(2);
    expect(t.speeds.slice(-1)).toEqual([2]);
    expect(t.persisted.slice(-1)[0]).toMatchObject({ playSpeed: 2, pauseMs: 2000, narrateFirst: true });
    void edit(t, "1", "a.js", "a\n");
    await flush();
    expect(t.c.snapshot().view.stage).toMatchObject({ phase: "card", ms: 1000 });
  });

  it("start of this edit replays it from its card; twice quickly goes to the edit before", async () => {
    const t = setupTimed();
    await edit(t, "1", "a.js", "a\n");
    await edit(t, "2", "b.js", "b\n");
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    const [one, two] = t.c.snapshot().playback.chapters;
    expect(await t.c.restartEdit()).toBe(true);
    let s = t.c.snapshot();
    expect([s.playback.behind, s.playback.position, s.paused, s.playback.chapter?.index]).toEqual([true, two!.t, false, 2]);
    expect(s.view.stage).toMatchObject({ phase: "card", chapter: { index: 2, switched: true, previous: "a.js" } });
    await t.clock.advance(500);
    await t.c.restartEdit();
    s = t.c.snapshot();
    expect([s.playback.position, s.playback.chapter?.index]).toEqual([one!.t, 1]);
    t.c.pause();
    await t.clock.advance(2000);
    await t.c.restartEdit();
    expect(t.c.snapshot().playback.chapter?.index).toBe(1);
    // Paused, a move keeps the player paused (nothing moves the view).
    expect(t.c.snapshot().paused).toBe(true);
    t.c.playPause();
    await t.c.nextEdit();
    expect(t.c.snapshot().playback.chapter?.index).toBe(2);
    await t.c.nextEdit();
    expect(t.c.snapshot().playback.behind).toBe(false);
    // A chapter clicked while paused stays paused there; past the last edit, live and still paused.
    t.c.pause();
    await t.c.seekChapter(1, false);
    expect([t.c.snapshot().playback.chapter?.index, t.c.snapshot().paused]).toEqual([1, true]);
    await t.c.nextEdit();
    await t.c.nextEdit();
    expect([t.c.snapshot().playback.behind, t.c.snapshot().paused]).toEqual([false, true]);
  });

  it("replaying an edit holds the live agent: no result returns until live", async () => {
    const t = setupTimed();
    await edit(t, "1", "a.js", "a\n");
    let result: string | undefined;
    void t.port.handlers!.onToolCall({ callId: "2", name: "say", args: { text: "Next I will test it." } }).then((r) => (result = r));
    await t.c.restartEdit();
    expect(t.c.gate.paused).toBe(true);
    await runUntil(t.clock, () => false, 20);
    expect(result).toBeUndefined();
    t.c.goLive();
    await runUntil(t.clock, () => result !== undefined);
    expect(result).toBe("said");
  });

  it("shows the thinking card at live: elapsed time, the last action and the whole reasoning so far", async () => {
    const t = setupTimed();
    await edit(t, "1", "a.js", "a\n");
    await flush();
    expect(t.c.snapshot().status).toBe("thinking");
    await t.clock.advance(3000);
    t.port.handlers!.onEvent({ kind: "reasoning", id: "r1", text: "**Plan**\nDeciding how", delta: true });
    t.port.handlers!.onEvent({ kind: "reasoning", id: "r1", text: " to test it", delta: true });
    const th = t.c.snapshot().thinking!;
    expect(th.lastAction).toBe("typed a.js");
    // In full, not one line (user-requested); markdown bold markers dropped.
    expect(th.reasoning).toBe("Plan\nDeciding how to test it");
    expect(th.elapsedMs).toBeGreaterThanOrEqual(3000);
    t.port.handlers!.onEvent({ kind: "reasoning", id: "r2", text: "Final summary." });
    expect(t.c.snapshot().thinking!.reasoning).toBe("Final summary.");
    void t.c.restartEdit();
    expect(t.c.snapshot().thinking).toBeNull();
  });

  it("pair.seek by edit, chapter and edit start, and pair.settings", async () => {
    const t = setupTimed();
    await edit(t, "1", "a.js", "a\n");
    await edit(t, "2", "b.js", "b\n");
    t.port.handlers!.onEvent({ kind: "idle", aborted: false });
    const cli = (cmd: string, params: Record<string, unknown> = {}) => t.port.cli!({ requestId: "r", cmd, params }) as Promise<ReturnType<PairController["cliStatus"]>>;
    let st = await cli("pair.seek", { edit: "-1" });
    expect(st.playhead.chapter).toBe(1);
    st = await cli("pair.seek", { edit: 1 });
    expect(st.playhead.chapter).toBe(2);
    st = await cli("pair.seek", { edit: 5 });
    expect(st.playhead.behind_ms).toBe(0);
    st = await cli("pair.seek", { chapter: "1" });
    expect(st.playhead.chapter).toBe(1);
    await t.clock.advance(400);
    st = await cli("pair.seek", { to: "edit-start" });
    expect(st.playhead).toMatchObject({ chapter: 1, behind_ms: t.c.snapshot().playback.live - t.c.snapshot().playback.chapters[0]!.t });
    expect(st.chapters.map((c) => [c.index, c.file, c.added])).toEqual([
      [1, "a.js", 1],
      [2, "b.js", 1],
    ]);
    await expect(cli("pair.seek", { chapter: 3 })).rejects.toThrow(/from 1 to 2/);
    await expect(cli("pair.seek", { to: "end" })).rejects.toThrow(/edit-start/);
    await expect(cli("pair.seek", { edit: 0 })).rejects.toThrow(/edit/);
    st = await cli("pair.settings", { pause_ms: "0", narrate_first: "false" });
    expect(st.settings).toMatchObject({ pause_ms: 0, narrate_first: false });
    // Both pauses go from 0 to 10 s.
    st = await cli("pair.settings", { pause_ms: "9500", change_pause_ms: "2500" });
    expect(st.settings).toMatchObject({ pause_ms: 9500, change_pause_ms: 2500 });
    await expect(cli("pair.settings", { pause_ms: "10001" })).rejects.toThrow(/pause_ms must be from 0 to 10000/);
    await expect(cli("pair.settings", { change_pause_ms: "-1" })).rejects.toThrow(/change_pause_ms must be from 0 to 10000/);
    // The command time limit, in seconds (user-requested).
    expect(st.settings.command_timeout_s).toBe(120);
    st = await cli("pair.settings", { command_timeout_s: "600" });
    expect(st.settings.command_timeout_s).toBe(600);
    await expect(cli("pair.settings", { command_timeout_s: "5" })).rejects.toThrow(/command_timeout_s must be from 10 to 1800/);
    await expect(cli("pair.settings", { narrate_first: "maybe" })).rejects.toThrow(/narrate_first/);
  });

  it("restores the pause, narration and speed from the tile config", () => {
    const port = new StubPort();
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: voice(), clock: new ManualClock(), initial: { pauseMs: 99_000, changePauseMs: 99_000, commandTimeoutMs: 99_000_000, narrateFirst: false, playSpeed: 0.75 } });
    expect(c.cliStatus().settings).toMatchObject({ pause_ms: 10_000, change_pause_ms: 10_000, command_timeout_s: 1800, narrate_first: false });
    expect(c.snapshot().playback.speed).toBe(0.75);
  });
});

describe("PairController review round 1 (ADR 054)", () => {
  it("#8 the live document and its replay agree frame by frame, highlight included", async () => {
    const port = new StubPort();
    const clock = new ManualClock();
    port.files.set("/ws/a.js", "one\ntwo\nthree\n");
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: voice(), clock, rng: () => 0.5, initial: { pauseMs: 300 } });
    c.connect();
    c.start("x");
    c.setSpeed(20);
    const seen: Array<[string, string]> = [];
    const p = port.handlers!.onToolCall({ callId: "1", name: "replace_code", args: { path: "a.js", find: "two\n", replace: "TWO!\n", explanation: "" } });
    for (let i = 0; i < 200 && !port.files.get("/ws/a.js")!.includes("TWO!"); i++) {
      await flush();
      await clock.advance(25);
      const live = c.snapshot().liveDoc;
      const replay = c.timeline.docAt(c.timeline.now());
      seen.push([JSON.stringify(live), JSON.stringify(replay)]);
    }
    await p;
    expect(seen.length).toBeGreaterThan(3);
    for (const [live, replay] of seen) expect(replay).toBe(live);
  });
});

describe("PairController: an edit left during its card or narration (review #3)", () => {
  for (const how of ["Enter", "Stop"] as const) {
    for (const phase of ["card", "narrate"] as const) {
      it(`${how} during the ${phase} ends the stage, live and when replayed`, async () => {
        const port = new StubPort();
        const clock = new ManualClock();
        const v = voice();
        // Narration takes time, so it can be interrupted.
        v.speak = async function (text, signal) {
          if (text.trim()) await clock.sleep(3000, signal);
        };
        port.files.set("/ws/b.js", "b\n");
        const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: v, clock, rng: () => 0.5, initial: { pauseMs: 1000 } });
        c.connect();
        c.start("x");
        // A previous edit in another file: this one's card is a file switch.
        const first = port.handlers!.onToolCall({ callId: "0", name: "type_code", args: { path: "b.js", code: "b2\n", explanation: "", mode: "overwrite" } });
        await runUntil(clock, () => port.files.get("/ws/b.js") === "b2\n");
        await first;
        const p = port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code: "a\n", explanation: "Writing a." } });
        await runUntil(clock, () => c.snapshot().view.stage?.phase === phase);
        expect(c.snapshot().view.stage).toMatchObject({ phase, chapter: { switched: true } });
        const during = c.snapshot().view.stage!.since;
        await clock.advance(100);
        if (how === "Enter") c.submit("wait");
        else void c.stop();
        await runUntil(clock, () => false, 10);
        await p;
        expect(c.snapshot().view.stage).toBeNull();
        expect(port.files.has("/ws/a.js")).toBe(false);
        // Replayed: the beat shows at its moment, and ends where it ended.
        expect(c.timeline.editStageAt(during)).toMatchObject({ phase });
        expect(c.timeline.editStageAt(c.timeline.now())).toBeNull();
        expect(c.timeline.events.some((e) => e.kind === "phase" && e.phase === "end")).toBe(true);
      });
    }
  }
});

describe("PairController: Follow file and Follow scroll", () => {
  it("are on by default, persisted, restored, and set from the CLI", async () => {
    const port = new StubPort();
    const persisted: PairTileConfig[] = [];
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: voice(), clock: new ManualClock(), onPersist: (cfg) => persisted.push(cfg) });
    c.connect();
    expect(c.snapshot().settings).toMatchObject({ followFile: true, followScroll: true });
    expect(c.cliStatus().settings).toMatchObject({ follow_file: true, follow_scroll: true });
    c.setFollowScroll(false);
    c.setFollowFile(false);
    expect(persisted.slice(-1)[0]).toMatchObject({ followFile: false, followScroll: false });
    const cli = (params: Record<string, unknown>) => port.cli!({ requestId: "r", cmd: "pair.settings", params }) as Promise<ReturnType<PairController["cliStatus"]>>;
    const st = await cli({ follow_file: "true", follow_scroll: true });
    expect(st.settings).toMatchObject({ follow_file: true, follow_scroll: true });
    await expect(cli({ follow_scroll: "sometimes" })).rejects.toThrow(/follow_scroll/);
    const restored = new PairController({ tileId: "t2", workspace: "/ws", port: new StubPort(), voice: voice(), clock: new ManualClock(), initial: { followFile: false, followScroll: false } });
    expect(restored.snapshot().settings).toMatchObject({ followFile: false, followScroll: false });
  });
});

describe("PairController at 16×", () => {
  it("shrinks the edit's card, keeps the voice silent (subtitles only), and types at 16× the base speed", async () => {
    const port = new StubPort();
    const clock = new ManualClock();
    const v = voice();
    const speeds: number[] = [];
    v.setPlaybackSpeed = (s) => speeds.push(s);
    const c = new PairController({ tileId: "t1", workspace: "/ws", port, voice: v, clock, rng: () => 0.5, initial: { pauseMs: 1200, playSpeed: 16, speed: 20 } });
    c.connect();
    c.start("x");
    expect(speeds.slice(-1)).toEqual([16]);
    const code = "x".repeat(640);
    void port.handlers!.onToolCall({ callId: "1", name: "type_code", args: { path: "a.js", code, explanation: "Typing it." } });
    await flush();
    expect(c.snapshot().view.stage).toMatchObject({ phase: "card", ms: 75 });
    const started = clock.now();
    await runUntil(clock, () => port.files.get("/ws/a.js") === code, 400);
    // 640 chars at 20 × 16 = 320 chars/s: about 2 s, not the 32 s of 1×.
    expect(clock.now() - started).toBeLessThan(4_000);
  });
});

describe("PairController: delete_file (user-requested)", () => {
  const call = (port: StubPort, id: string, name: string, args: Record<string, unknown>) => port.handlers!.onToolCall({ callId: id, name, args });

  it("deletes the file: a Deleted step; rewound before it the file shows again, after it it is gone", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    let typed: string | undefined;
    void call(port, "1", "type_code", { path: "old.js", code: "one\n", explanation: "" }).then((r) => (typed = r));
    await runUntil(clock, () => typed !== undefined);
    let deleted: string | undefined;
    void call(port, "2", "delete_file", { path: "old.js", explanation: "Not needed." }).then((r) => (deleted = r));
    await runUntil(clock, () => deleted !== undefined);
    expect(deleted).toBe("deleted old.js");
    expect(port.files.has("/ws/old.js")).toBe(false);
    const step = c.snapshot().playback.chapters.slice(-1)[0]!;
    expect(step).toMatchObject({ file: "old.js", mode: "delete", title: "Deleted `old.js`", before: "one\n", after: "" });
    expect(c.timeline.versionAt("old.js", c.timeline.now())).toEqual({ state: "absent" });
    expect(c.timeline.versionAt("old.js", step.t - 1)).toEqual({ state: "known", content: "one\n" });
    // At the step's start (where a rewind lands), the file still shows: it goes after its card.
    expect(c.timeline.versionAt("old.js", step.t)).toEqual({ state: "known", content: "one\n" });
    expect(c.snapshot().playback.chapters.filter((ch) => ch.mode === "delete")).toHaveLength(1);
    expect(step).toMatchObject({ added: 0, removed: 1 });
  });
});

describe("PairController: files a command changes are steps (user-requested: tooling may write files)", () => {
  const call = (port: StubPort, id: string, name: string, args: Record<string, unknown>) => port.handlers!.onToolCall({ callId: id, name, args });

  it("a file a command reformatted is a step whose before is the content the timeline knew", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    let typed: string | undefined;
    void call(port, "1", "type_code", { path: "a.js", code: "one\ntwo\n", explanation: "" }).then((r) => (typed = r));
    await runUntil(clock, () => typed !== undefined);
    port.runCommand = async (_t, _req, onOutput) => {
      port.files.set("/ws/a.js", "one\nTWO\n");
      onOutput("");
      return { code: 0, output: "", timedOut: false, killed: false };
    };
    let ran: string | undefined;
    void call(port, "2", "run_command", { command: "npm run fmt", explanation: "" }).then((r) => (ran = r));
    await runUntil(clock, () => ran !== undefined);
    expect(ran).toMatch(/Files it changed \(shown to the navigator as steps\): a\.js \(modified\)/);
    const step = c.snapshot().playback.chapters.find((ch) => ch.title === "Changed by `npm run fmt`");
    expect(step).toMatchObject({ file: "a.js", mode: "overwrite", startLine: 2, endLine: 2 });
  });
});

describe("PairController: take the wheel (ADR 055)", () => {
  const call = (port: StubPort, id: string, name: string, args: Record<string, unknown>) => port.handlers!.onToolCall({ callId: id, name, args });

  it("while handing over, the player's speed still changes (the agent's last step plays faster); driving, it doesn't", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    void call(port, "1", "type_code", { path: "a.js", code: "one\ntwo\nthree\nfour\n", explanation: "Typing." });
    await runUntil(clock, () => c.snapshot().status === "typing");
    c.takeWheel();
    expect(c.snapshot().wheel.state).toBe("handing");
    const before = c.snapshot().playback.speed;
    c.stepPlaySpeed(1);
    expect(c.snapshot().playback.speed).toBeGreaterThan(before);
    expect(c.setPlaySpeed(4)).toBe(true);
    await runUntil(clock, () => c.snapshot().wheel.state === "driving");
    expect(c.setPlaySpeed(2)).toBe(false);
  });

  it("takes after the current step: it finishes and returns; the next call is held; hand back answers it NOT RUN with the report", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    let first: string | undefined;
    void call(port, "1", "type_code", { path: "a.js", code: "one\ntwo\n", explanation: "Typing." }).then((r) => (first = r));
    await runUntil(clock, () => c.snapshot().status === "typing");
    c.takeWheel();
    expect(c.snapshot().wheel.state).toBe("handing");
    expect(c.cliStatus().wheel).toBe("handing");
    await runUntil(clock, () => first !== undefined);
    expect(first).toBe("typed 8 chars into a.js");
    await runUntil(clock, () => c.snapshot().wheel.state === "driving");
    expect(c.snapshot().paused).toBe(true);
    expect(c.snapshot().playback.behind).toBe(false);
    // The agent's next call is held: not run, not answered.
    let held: string | undefined;
    void call(port, "2", "replace_code", { path: "a.js", find: "two", replace: "2", explanation: "Short." }).then((r) => (held = r));
    await runUntil(clock, () => false, 20);
    expect(held).toBeUndefined();
    expect(port.files.get("/ws/a.js")).toBe("one\ntwo\n");
    // The navigator edits; it is saved 500 ms after typing stops.
    await c.driveOpen("a.js");
    expect(c.snapshot().wheel.files["a.js"]).toMatchObject({ content: "one\ntwo\n", created: false });
    c.driveEdit("a.js", "one\nTWO\n");
    await clock.advance(300);
    await flush();
    expect(port.files.get("/ws/a.js")).toBe("one\ntwo\n");
    await clock.advance(300);
    await flush();
    await flush();
    expect(port.files.get("/ws/a.js")).toBe("one\nTWO\n");
    expect(c.snapshot().wheel.savedAt).not.toBeNull();
    const nav = last(c.snapshot().playback.chapters)!;
    expect(nav).toMatchObject({ author: "navigator", file: "a.js", added: 1, removed: 1 });
    await c.handBack("kept it upper case");
    await runUntil(clock, () => held !== undefined);
    expect(held).toMatch(/^NOT RUN: the navigator took the wheel and changed files\./);
    expect(held).toContain("a.js (modified, +1 −1)");
    expect(held).toContain("-two\n+TWO");
    expect(held).toContain('Their note: "kept it upper case"');
    expect(port.files.get("/ws/a.js")).toBe("one\nTWO\n");
    expect(c.snapshot().wheel.state).toBe("agent");
    expect(c.snapshot().paused).toBe(false);
    expect(c.snapshot().transcript.some((e) => e.role === "navigator" && /Handed back/.test(e.text))).toBe(true);
  });

  it("Take it now ends the step early through the interrupt path", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    let first: string | undefined;
    void call(port, "1", "type_code", { path: "a.js", code: "x".repeat(400), explanation: "Typing." }).then((r) => (first = r));
    await runUntil(clock, () => c.snapshot().status === "typing");
    await runUntil(clock, () => (c.snapshot().liveDoc?.content.length ?? 0) > 10);
    c.takeWheel();
    c.takeWheelNow();
    await runUntil(clock, () => first !== undefined);
    expect(first).toMatch(/^INTERRUPTED by the navigator\. Their words: "I'm taking the wheel/);
    expect(first).toContain("PARTLY applied");
    await runUntil(clock, () => c.snapshot().wheel.state === "driving");
  });

  it("a message sent while handing over is not lost: it interrupts the step, then you drive", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    let first: string | undefined;
    void call(port, "1", "type_code", { path: "a.js", code: "x".repeat(400), explanation: "Typing." }).then((r) => (first = r));
    await runUntil(clock, () => (c.snapshot().liveDoc?.content.length ?? 0) > 10);
    c.takeWheel();
    await port.cli!({ requestId: "r", cmd: "pair.say", params: { text: "wait, use y" } });
    await runUntil(clock, () => first !== undefined);
    expect(first).toMatch(/^INTERRUPTED by the navigator\. Their words: "wait, use y"/);
    await runUntil(clock, () => c.snapshot().wheel.state === "driving");
  });

  it("taking the wheel while rewound jumps to live first; the player is refused while driving", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    await runUntil(clock, () => false, 10);
    void c.seek(0);
    expect(c.snapshot().playback.behind).toBe(true);
    c.takeWheel();
    expect(c.snapshot().playback.behind).toBe(false);
    // The agent is thinking (no step): driving at once.
    expect(c.snapshot().wheel.state).toBe("driving");
    const cli = (cmd: string, params: Record<string, unknown> = {}) => port.cli!({ requestId: "r", cmd, params });
    for (const [cmd, params] of [["pair.seek", { edit: -1 }], ["pair.speed", { value: 2 }], ["pair.live", {}], ["pair.say", { text: "hi" }], ["pair.resume", {}]] as const) {
      await expect(cli(cmd, params)).rejects.toMatchObject({ code: "PAIR_DRIVING" });
    }
    c.playPause();
    void c.seek(0);
    c.stepPlaySpeed(1);
    expect(c.snapshot().playback.behind).toBe(false);
    expect(c.snapshot().playback.speed).toBe(1);
    expect(c.snapshot().paused).toBe(true);
  });

  it("an idle agent is not held; handing back sends it a new prompt with the report", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.takeWheel();
    expect(c.snapshot().wheel.state).toBe("driving");
    await c.driveOpen("a.js");
    c.driveEdit("a.js", "uno\n");
    await c.handBack("");
    expect(port.files.get("/ws/a.js")).toBe("uno\n");
    const sent = last(port.sends)!;
    expect(sent.prompt).toMatch(/^The navigator drove and changed:/);
    expect(sent.prompt).toContain("a.js (modified, +1 −1)");
    expect(c.snapshot().turnActive).toBe(true);
    await runUntil(clock, () => false, 2);
  });

  it("nothing changed and no note: the held call runs as asked, and an idle agent gets nothing", async () => {
    const { c, port, clock } = setup();
    c.takeWheel();
    await c.handBack("");
    expect(port.sends).toHaveLength(0);
    c.start("build it");
    c.takeWheel();
    let held: string | undefined;
    void call(port, "1", "say", { text: "Hello." }).then((r) => (held = r));
    await runUntil(clock, () => false, 10);
    expect(held).toBeUndefined();
    await c.handBack(" ");
    await runUntil(clock, () => held !== undefined);
    expect(held).toBe("said");
  });

  it("creates a file in the workspace (never outside it), saved on hand back, as a navigator chapter", async () => {
    const { c, port } = setup();
    c.takeWheel();
    await expect(c.driveOpen("../escape.js", { create: true })).rejects.toThrow(/outside the workspace/);
    await expect(c.driveOpen("missing.js")).rejects.toThrow(/does not exist/);
    await c.driveOpen("notes/todo.md", { create: true });
    expect(c.snapshot().wheel.files["notes/todo.md"]).toMatchObject({ content: "", created: true });
    expect(port.files.get("/ws/notes/todo.md")).toBe("");
    c.driveEdit("notes/todo.md", "- ship it\n");
    await c.handBack("");
    expect(port.files.get("/ws/notes/todo.md")).toBe("- ship it\n");
    expect(last(port.sends)!.prompt).toContain("notes/todo.md (created, +1 −0)");
    expect(last(c.snapshot().playback.chapters)).toMatchObject({ author: "navigator", file: "notes/todo.md", mode: "new" });
  });

  it("keeps a CRLF file's newlines when writing the navigator's edit", async () => {
    const { c, port } = setup();
    port.files.set("/ws/w.txt", "a\r\nb\r\n");
    c.takeWheel();
    await c.driveOpen("w.txt");
    // The editor works in LF; the controller writes the file's own newlines.
    c.driveEdit("w.txt", "a\nB\n");
    await c.driveFlush();
    expect(port.files.get("/ws/w.txt")).toBe("a\r\nB\r\n");
  });

  it("drives from the CLI: pair.wheel take, then handback with a note", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.start("build it");
    const cli = (params: Record<string, unknown>) => port.cli!({ requestId: "r", cmd: "pair.wheel", params }) as Promise<ReturnType<PairController["cliStatus"]>>;
    expect((await cli({ action: "take" })).wheel).toBe("driving");
    let held: string | undefined;
    void call(port, "1", "say", { text: "Hello." }).then((r) => (held = r));
    await c.driveOpen("a.js");
    c.driveEdit("a.js", "two\n");
    expect((await cli({ action: "handback", note: "your turn" })).wheel).toBe("agent");
    await runUntil(clock, () => held !== undefined);
    expect(held).toContain('Their note: "your turn"');
    await expect(cli({ action: "steer" })).rejects.toMatchObject({ code: "BAD_PARAMS" });
    await expect(cli({ action: "handback" })).rejects.toMatchObject({ code: "NOT_DRIVING" });
    await expect(cli({ action: "now" })).rejects.toMatchObject({ code: "NOT_DRIVING" });
  });

  it("a report no call took before the turn ended goes as a new prompt", async () => {
    const { c, port } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.start("build it");
    c.takeWheel();
    await c.driveOpen("a.js");
    c.driveEdit("a.js", "two\n");
    await c.handBack("");
    const sends = port.sends.length;
    port.handlers!.onEvent({ kind: "idle", aborted: false });
    expect(port.sends).toHaveLength(sends + 1);
    expect(last(port.sends)!.prompt).toMatch(/^The navigator drove and changed:/);
  });

  it("closing the tile while driving saves the edits and keeps the report for the next message", async () => {
    const { c, port, persisted } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.takeWheel();
    await c.driveOpen("a.js");
    c.driveEdit("a.js", "two\n");
    c.dispose();
    await flush();
    expect(port.files.get("/ws/a.js")).toBe("two\n");
    const report = last(persisted)!.handBack;
    expect(report).toContain("a.js (modified, +1 −1)");
    // The next mount sends it with the next message.
    const next = setup({ ...last(persisted)!, transcript: [{ id: 1, role: "navigator", text: "x", ts: 0 }] });
    next.c.submit("carry on");
    expect(last(next.port.sends)!.prompt).toMatch(/^The navigator drove and changed:[\s\S]*The navigator says: "carry on"$/);
    expect(last(next.persisted)!.handBack ?? null).toBeNull();
  });

  it("Stop while driving ends driving; the report goes with the next message", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.start("build it");
    c.takeWheel();
    await c.driveOpen("a.js");
    c.driveEdit("a.js", "two\n");
    await c.stop();
    await runUntil(clock, () => false, 5);
    expect(c.snapshot().wheel.state).toBe("agent");
    expect(port.files.get("/ws/a.js")).toBe("two\n");
    c.submit("go on");
    expect(last(port.sends)!.prompt).toMatch(/^The navigator drove and changed:/);
  });
});

function last<T>(list: readonly T[]): T | undefined {
  return list[list.length - 1];
}

describe("PairController: take the wheel — review fixes (ADR 055)", () => {
  const call = (port: StubPort, id: string, name: string, args: Record<string, unknown>) => port.handlers!.onToolCall({ callId: id, name, args });
  /** Holds every commit until `release()`; `outcome` replaces the stub's own when set. */
  function slowCommits(port: StubPort) {
    const commit = port.commitFile.bind(port);
    const ctl = { held: [] as Array<() => void>, outcome: null as null | (() => Promise<CommitOutcome>), release: () => ctl.held.splice(0).forEach((r) => r()) };
    port.commitFile = async (root, p, c, h, op) => {
      await new Promise<void>((r) => ctl.held.push(r));
      return ctl.outcome ? ctl.outcome() : commit(root, p, c, h, op);
    };
    return ctl;
  }

  it("#1 after a Stop with a command still running, taking the wheel (and Take it now) waits for it to end", async () => {
    const { c, port, clock } = setup();
    let end!: (r: PairCommandResult) => void;
    port.runCommand = () => new Promise<PairCommandResult>((r) => (end = r));
    c.start("build it");
    void call(port, "1", "run_command", { command: "node slow.js", explanation: "" });
    await runUntil(clock, () => c.gate.inFlight().includes("command"));
    await c.stop();
    expect(c.gate.inFlight()).toContain("command");
    c.takeWheel();
    expect(c.snapshot().wheel.state).toBe("handing");
    c.takeWheelNow();
    await runUntil(clock, () => false, 10);
    expect(c.snapshot().wheel.state).toBe("handing");
    end({ code: null, output: "", timedOut: false, killed: true });
    await runUntil(clock, () => c.snapshot().wheel.state === "driving");
    expect(c.gate.inFlight()).toEqual([]);
  });

  it("#2 a read approved before the take is drained before driving; no read is admitted while handing over or driving", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    expect(await port.handlers!.onGate!({ callId: "g1" })).toBe("approved");
    port.handlers!.onEvent({ kind: "tool_note", text: "view a.js", readId: "r1" });
    c.takeWheel();
    expect(c.snapshot().wheel.state).toBe("handing");
    let second: string | undefined;
    void port.handlers!.onGate!({ callId: "g2" }).then((r) => (second = r));
    await runUntil(clock, () => false, 10);
    expect(c.snapshot().wheel.state).toBe("handing");
    expect(second).toBeUndefined();
    port.handlers!.onEvent({ kind: "tool_end", callId: "r1" });
    await runUntil(clock, () => c.snapshot().wheel.state === "driving");
    await runUntil(clock, () => false, 10);
    expect(second).toBeUndefined();
    await c.handBack("");
    await runUntil(clock, () => second !== undefined);
    expect(second).toBe("approved");
  });

  it("#3 hand back freezes editing and saves the last revision, even one typed while an autosave was in flight", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.takeWheel();
    await c.driveOpen("a.js");
    const slow = slowCommits(port);
    c.driveEdit("a.js", "v1\n");
    await clock.advance(600);
    expect(slow.held).toHaveLength(1);
    c.driveEdit("a.js", "v2\n");
    const done = c.handBack("note");
    await flush();
    expect(c.snapshot().wheel.finishing).toBe(true);
    // Frozen: typing during the hand back is refused.
    c.driveEdit("a.js", "v3\n");
    for (let i = 0; i < 5; i++) {
      slow.release();
      await flush();
    }
    expect(await done).toBe(true);
    expect(port.files.get("/ws/a.js")).toBe("v2\n");
    expect(c.snapshot().wheel.state).toBe("agent");
    expect(last(port.sends)!.prompt).toContain("+v2");
  });

  it("#3 a failed save keeps the wheel and your draft, says why, and the hand back can be retried", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.start("build it");
    c.takeWheel();
    await c.driveOpen("a.js");
    const commit = port.commitFile.bind(port);
    port.commitFile = async () => {
      throw new Error("disk full");
    };
    c.driveEdit("a.js", "two\n");
    expect(await c.handBack("my note")).toBe(false);
    expect(c.snapshot().wheel).toMatchObject({ state: "driving", finishing: false });
    expect(c.snapshot().wheel.error).toMatch(/disk full/);
    expect(c.snapshot().wheel.files["a.js"]!.content).toBe("two\n");
    port.commitFile = commit;
    expect(await c.handBack("my note")).toBe(true);
    expect(port.files.get("/ws/a.js")).toBe("two\n");
    await runUntil(clock, () => false, 2);
  });

  it("#4 a write landing right after your save is a conflict: never overwritten; you keep your draft and choose", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.takeWheel();
    await c.driveOpen("a.js");
    const commit = port.commitFile.bind(port);
    port.commitFile = async (root, p, content, h, op) => {
      const out = await commit(root, p, content, h, op);
      // Someone else writes between the commit and its readback.
      port.files.set(p, "external\n");
      return out;
    };
    c.driveEdit("a.js", "mine\n");
    await c.driveFlush();
    port.commitFile = commit;
    expect(c.snapshot().wheel.conflicts).toEqual(["a.js"]);
    expect(c.snapshot().wheel.error).toMatch(/a\.js changed on disk/);
    expect(c.snapshot().wheel.files["a.js"]!.content).toBe("mine\n");
    // Autosave never overwrites it, and the hand back waits for a choice.
    c.driveEdit("a.js", "mine 2\n");
    await clock.advance(600);
    await flush();
    expect(port.files.get("/ws/a.js")).toBe("external\n");
    expect(await c.handBack("")).toBe(false);
    await c.driveResolve("a.js", "mine");
    expect(port.files.get("/ws/a.js")).toBe("mine 2\n");
    expect(c.snapshot().wheel.conflicts).toEqual([]);
    expect(await c.handBack("")).toBe(true);
  });

  it("#3 pair.wheel handback fails with SAVE_FAILED while a save is refused, keeping the wheel", async () => {
    const { c, port } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.takeWheel();
    await c.driveOpen("a.js");
    port.commitFile = async () => {
      throw new Error("disk full");
    };
    c.driveEdit("a.js", "two\n");
    await expect(port.cli!({ requestId: "r", cmd: "pair.wheel", params: { action: "handback" } })).rejects.toMatchObject({ code: "SAVE_FAILED", message: expect.stringMatching(/disk full/) });
    expect(c.snapshot().wheel.state).toBe("driving");
  });

  it("#4 choosing the disk's version takes it into the editor", async () => {
    const { c, port } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.takeWheel();
    await c.driveOpen("a.js");
    port.files.set("/ws/a.js", "external\n");
    c.driveEdit("a.js", "mine\n");
    await c.driveFlush();
    expect(c.snapshot().wheel.conflicts).toEqual(["a.js"]);
    await c.driveResolve("a.js", "disk");
    expect(c.snapshot().wheel.files["a.js"]!.content).toBe("external\n");
    expect(port.files.get("/ws/a.js")).toBe("external\n");
    expect(c.snapshot().wheel.conflicts).toEqual([]);
  });

  it("#5 creating a file goes through the drive's queue: a hand back waits for it and reports it", async () => {
    const { c, port } = setup();
    c.takeWheel();
    const slow = slowCommits(port);
    const created = c.driveOpen("new.md", { create: true });
    await flush();
    const done = c.handBack("");
    await flush();
    expect(port.files.has("/ws/new.md")).toBe(false);
    for (let i = 0; i < 5; i++) {
      slow.release();
      await flush();
    }
    await created;
    expect(await done).toBe(true);
    expect(port.files.get("/ws/new.md")).toBe("");
    expect(last(port.sends)!.prompt).toContain("new.md (created, +0 −0)");
  });

  it("#5 Stop reports only what was confirmed saved, and the next turn waits for the saves to settle", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    port.files.set("/ws/b.js", "bee\n");
    c.start("build it");
    c.takeWheel();
    await c.driveOpen("a.js");
    await c.driveOpen("b.js");
    const slow = slowCommits(port);
    let n = 0;
    // a.js is saved; b.js changed on disk meanwhile, so its save is refused.
    slow.outcome = async () => (++n === 1 ? (port.files.set("/ws/a.js", "two\n"), "committed") : "conflict");
    c.driveEdit("a.js", "two\n");
    c.driveEdit("b.js", "BEE\n");
    await c.stop();
    const sends = port.sends.length;
    c.submit("go on");
    await flush();
    expect(port.sends).toHaveLength(sends);
    for (let i = 0; i < 8; i++) {
      slow.release();
      await flush();
    }
    await runUntil(clock, () => port.sends.length > sends);
    const prompt = last(port.sends)!.prompt;
    expect(prompt).toContain("a.js (modified, +1 −1)");
    expect(prompt).not.toContain("b.js");
    expect(prompt).toMatch(/The navigator says: "go on"$/);
  });

  it("#6 taken while the agent asks its question: the hold starts once the question waits; the hand back answers it", async () => {
    const { c, port, v, clock } = setup();
    let spoken!: () => void;
    v.speak = (_t, signal) =>
      new Promise<void>((r) => {
        spoken = r;
        signal.addEventListener("abort", () => r(), { once: true });
      });
    port.files.set("/ws/a.js", "one\n");
    c.start("build it");
    let answer: string | undefined;
    void call(port, "1", "ask_navigator", { question: "Add a runner?" }).then((r) => (answer = r));
    await runUntil(clock, () => c.snapshot().status === "speaking");
    c.takeWheel();
    expect(c.snapshot().wheel.state).toBe("handing");
    spoken();
    await runUntil(clock, () => c.snapshot().wheel.state === "driving");
    expect(answer).toBeUndefined();
    await c.driveOpen("a.js");
    c.driveEdit("a.js", "uno\n");
    await c.handBack("no runner");
    await runUntil(clock, () => answer !== undefined);
    expect(answer).toMatch(/^The navigator answered: "I took the wheel instead of answering\./);
    expect(answer).toContain("a.js (modified, +1 −1)");
    expect(answer).toContain("no runner");
  });

  it("#7 handing back to a waiting question: calls queued before it are NOT RUN, never run stale", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.start("build it");
    let answer: string | undefined;
    let queued: string | undefined;
    void call(port, "1", "ask_navigator", { question: "Add a runner?" }).then((r) => (answer = r));
    void call(port, "2", "type_code", { path: "a.js", code: "agent\n", explanation: "" }).then((r) => (queued = r));
    await runUntil(clock, () => c.snapshot().waitingQuestion !== null);
    c.takeWheel();
    await runUntil(clock, () => c.snapshot().wheel.state === "driving");
    await c.driveOpen("a.js");
    c.driveEdit("a.js", "mine\n");
    await c.handBack("");
    await runUntil(clock, () => answer !== undefined && queued !== undefined);
    expect(answer).toContain("I took the wheel instead of answering");
    expect(queued).toMatch(/^NOT RUN: the navigator took the wheel while this call waited/);
    expect(port.files.get("/ws/a.js")).toBe("mine\n");
  });

  it("#8 a mixed-newline file edited, saved and undone is byte-identical: nothing to report, the held call runs", async () => {
    const { c, port, clock } = setup();
    const raw = "a\r\nb\nc\n";
    port.files.set("/ws/m.txt", raw);
    c.start("build it");
    c.takeWheel();
    let held: string | undefined;
    void call(port, "1", "say", { text: "Hello." }).then((r) => (held = r));
    await c.driveOpen("m.txt");
    c.driveEdit("m.txt", "a\nbX\nc\n");
    await c.driveFlush();
    // A changed line keeps its own newline; the others are untouched.
    expect(port.files.get("/ws/m.txt")).toBe("a\r\nbX\nc\n");
    c.driveEdit("m.txt", "a\nb\nc\n");
    await c.driveFlush();
    expect(port.files.get("/ws/m.txt")).toBe(raw);
    await c.handBack("");
    await runUntil(clock, () => held !== undefined);
    expect(held).toBe("said");
  });
});

describe("PairController: the card while a tool works (user-reported)", () => {
  it("a running command shows 'Running `cmd`… m:ss' after a short delay, then back to thinking", async () => {
    const { c, port, clock } = setup();
    let end!: (r: PairCommandResult) => void;
    port.runCommand = () => new Promise<PairCommandResult>((r) => (end = r));
    c.start("build it");
    void port.handlers!.onToolCall({ callId: "1", name: "run_command", args: { command: "node --test", explanation: "" } });
    await runUntil(clock, () => c.snapshot().status === "running");
    // Quick steps never flash the card.
    expect(c.snapshot().thinking).toBeNull();
    await clock.advance(WAIT_CARD_DELAY_MS + 1500);
    expect(c.snapshot().thinking).toMatchObject({ kind: "command", label: "Running a command…", detail: "node --test" });
    expect(c.snapshot().thinking!.elapsedMs).toBeGreaterThanOrEqual(1500);
    end({ code: 0, output: "", timedOut: false, killed: false });
    await runUntil(clock, () => c.snapshot().status === "thinking");
    expect(c.snapshot().thinking).toMatchObject({ kind: "thinking", label: "Thinking…" });
  });

  it("a built-in read shows what it reads or searches; an unknown tool the generic state", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    port.handlers!.onEvent({ kind: "tool_note", text: "view fizzbuzz.js", readId: "r1" });
    await clock.advance(100);
    expect(c.snapshot().thinking).toMatchObject({ label: "Thinking…" });
    await clock.advance(WAIT_CARD_DELAY_MS);
    expect(c.snapshot().thinking).toMatchObject({ kind: "read", label: "Reading a file…", detail: "fizzbuzz.js" });
    port.handlers!.onEvent({ kind: "tool_end", callId: "r1" });
    expect(c.snapshot().thinking).toMatchObject({ kind: "thinking" });
    port.handlers!.onEvent({ kind: "tool_note", text: "grep fizzbuzz", readId: "r2" });
    port.handlers!.onEvent({ kind: "tool_note", text: "mystery x", readId: "r3" });
    await clock.advance(WAIT_CARD_DELAY_MS + 10);
    expect(c.snapshot().thinking!.label).toBe("Waiting for a tool…");
    port.handlers!.onEvent({ kind: "tool_end", callId: "r3" });
    expect(c.snapshot().thinking).toMatchObject({ label: "Searching…", detail: "fizzbuzz" });
    // Held (rewound) or driving: no card.
    c.takeWheel();
    expect(c.snapshot().thinking).toBeNull();
  });
});

describe("PairController: the reasoning shows only on the thinking card (user-requested)", () => {
  it("is never read aloud, never a subtitle and never recorded as a sentence", async () => {
    const { c, port, v, clock } = setup();
    c.start("build it");
    port.handlers!.onEvent({ kind: "reasoning", id: "r1", text: "One is here. Two is here.", delta: true });
    await runUntil(clock, () => false, 10);
    expect(v.spoken).toEqual([]);
    expect(c.snapshot().view.subtitle?.role).not.toBe("reasoning");
    expect(c.timeline.events.filter((e) => e.kind === "sentence")).toEqual([]);
    expect(c.snapshot().thinking?.reasoning).toBe("One is here. Two is here.");
  });
});

describe("PairController.applySettings: the global Pair Pilot settings (user-requested)", () => {
  it("applies every setting another tile changed, persisting once, and only when something changed", () => {
    const { c, v, persisted } = setup();
    const speeds: number[] = [];
    v.setPlaybackSpeed = (s) => speeds.push(s);
    const before = persisted.length;
    c.applySettings({ model: "gpt-6.2-sol", speed: 33, muted: true, pauseMs: 500, narrateFirst: false });
    const s = c.snapshot();
    expect(s.model).toBe("gpt-6.2-sol");
    expect(s.settings).toMatchObject({ speed: 33, muted: true, pauseMs: 500, narrateFirst: false, followFile: true, followScroll: true });
    expect(v.muted).toBe(true);
    expect(persisted.length).toBe(before + 1);
    c.applySettings({ speed: 33, voice: "ignored here" });
    expect(persisted.length).toBe(before + 1);
    // Follow and the player's speed are this tile's own, never another's (ADR 056).
    c.applySettings({ followFile: false, followScroll: false, playSpeed: 2 } as Parameters<PairController["applySettings"]>[0]);
    expect(c.snapshot().settings).toMatchObject({ followFile: true, followScroll: true });
    expect(c.snapshot().playback.speed).toBe(1);
    expect(speeds).toEqual([]);
  });
});

describe("PairController: the opened tool set (ADR 057)", () => {
  it("a web tool: approved at live, a step with its args and result on the timeline and in pair.status", async () => {
    const { c, port, clock } = setup();
    c.start("build it");
    port.handlers!.onEvent({ kind: "tool_note", text: "web_fetch https://example.com", readId: "w1", tool: "web_fetch", args: '{"url":"https://example.com"}' });
    expect(await port.handlers!.onGate!({ callId: "g1", request: { kind: "url", url: "https://example.com", toolCallId: "w1" } })).toBe("approved");
    expect(c.tools.readsInFlight).toBe(1);
    await clock.advance(WAIT_CARD_DELAY_MS + 10);
    expect(c.snapshot().thinking).toMatchObject({ label: "Fetching a page…", detail: "https://example.com" });
    expect(c.snapshot().view.tool).toMatchObject({ tool: "web_fetch", done: false });
    port.handlers!.onEvent({ kind: "tool_end", callId: "w1", success: true, result: "Example Domain" });
    expect(c.tools.readsInFlight).toBe(0);
    expect(c.snapshot().view.tool).toMatchObject({ tool: "web_fetch", args: '{"url":"https://example.com"}', result: "Example Domain", done: true, success: true });
    expect(last(c.snapshot().toolCalls)).toMatchObject({ tool: "web_fetch", target: "web_fetch https://example.com", result: "Example Domain" });
    expect(last(c.cliStatus().steps)).toEqual({ kind: "tool", tool: "web_fetch", text: "web_fetch https://example.com", at_ms: expect.any(Number), done: true, success: true, result: "Example Domain" });
    expect(c.snapshot().playback.markers.some((m) => m.kind === "tool")).toBe(true);
  });

  it("a built-in edit is typed in the shared editor and answered applied; a write outside is refused", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.js", "one\n");
    c.start("build it");
    let answer: string | undefined;
    void port.handlers!.onGate!({ callId: "g2", request: { kind: "write", path: "/ws/a.js", content: "one\ntwo\n", intention: "Add two." } }).then((a) => (answer = a));
    await runUntil(clock, () => answer !== undefined);
    expect(answer).toBe("applied");
    expect(port.files.get("/ws/a.js")).toBe("one\ntwo\n");
    expect(last(c.snapshot().playback.chapters)).toMatchObject({ file: "a.js", title: "Add two." });
    expect(await port.handlers!.onGate!({ callId: "g3", request: { kind: "write", path: "/tmp/x", content: "x", intention: "" } })).toMatch(/^refused:.*outside the workspace/);
  });

  it("a built-in shell command: its output in the terminal, a file it changed as a marked step, reported in pair.status", async () => {
    const { c, port, clock } = setup();
    port.files.set("/ws/a.txt", "old\n");
    c.start("build it");
    port.handlers!.onEvent({ kind: "tool_note", text: "bash echo new > a.txt", readId: "b1", tool: "bash", args: '{"command":"echo new > a.txt"}' });
    expect(await port.handlers!.onGate!({ callId: "g4", request: { kind: "shell", toolCallId: "b1", command: "echo new > a.txt", possiblePaths: ["a.txt"] } })).toBe("approved");
    port.handlers!.onEvent({ kind: "tool_output", callId: "b1", text: "wrote it\n" });
    expect(last(c.snapshot().terminal)).toMatchObject({ id: "b1", command: "echo new > a.txt", output: "wrote it\n", done: false });
    port.files.set("/ws/a.txt", "new\n");
    port.handlers!.onEvent({ kind: "tool_end", callId: "b1", success: true, result: "wrote it" });
    await runUntil(clock, () => c.snapshot().playback.chapters.length > 0);
    expect(last(c.snapshot().terminal)).toMatchObject({ done: true, code: 0 });
    expect(last(c.snapshot().playback.chapters)).toMatchObject({ file: "a.txt", title: "Changed by `echo new > a.txt`", before: "old\n", after: "new\n", added: 1, removed: 1 });
    expect(last(c.cliStatus().steps)).toMatchObject({ kind: "command", text: "echo new > a.txt", done: true, success: true });
    expect(c.gate.inFlight()).toEqual([]);
  });
});
