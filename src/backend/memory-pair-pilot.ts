/**
 * The in-memory Pair Pilot port (ADR 051): the fake pair agent in place of
 * the Copilot SDK, the memory backend's files as the workspace, simulated
 * commands, and a pair.* CLI relay — so dev and E2E run fully offline.
 */
import { APPLIED_RESULT, FAKE_SNAPSHOT_COMMAND, FakePairAgent } from "../domain/pair-pilot/fake-agent";
import { relativeTo } from "../domain/pair-pilot/paths";
import type {
  BuiltinRequest,
  CommitOutcome,
  PairFile,
  PairAgentEvent,
  PairAgentHandlers,
  PairCliRequest,
  PairCommandResult,
  PairPilotPort,
  PairSendRequest,
  PairSwitchRequest,
} from "../domain/pair-pilot/types";

/** What a sibling of an interrupted call returns, as the native relay does. */
export const SKIPPED_RESULT = "SKIPPED: the navigator interrupted an earlier step, so this call was NOT run. Answer them with say first, then redo it if still appropriate.";
const ABORTED = "ABORTED: the navigator pressed Stop. Do not continue; wait for further instructions.";

/**
 * A tile's queue of tool calls, modelled on the native relay (ADR 051):
 * calls run one at a time in request order, each carries its turn
 * generation, and an interruption or a Stop retires the generation so queued
 * siblings return SKIPPED or ABORTED without reaching the tile.
 */
class FakeRelay {
  generation = 0;
  private nextSeq = 0;
  private nextRun = 0;
  private readonly retired = new Map<number, string>();
  private waiters: Array<() => void> = [];
  /** The running call's early end, when a Stop drops it as natively. */
  private dropRunning: ((result: string) => void) | null = null;

  async call(run: (generation: number) => Promise<string>): Promise<string> {
    const seq = this.nextSeq++;
    const generation = this.generation;
    while (this.nextRun !== seq) await new Promise<void>((r) => this.waiters.push(r));
    try {
      if (generation !== this.generation) return this.retired.get(generation) ?? ABORTED;
      const dropped = new Promise<string>((r) => (this.dropRunning = r));
      const result = await Promise.race([run(generation), dropped]);
      this.dropRunning = null;
      if (result.startsWith("INTERRUPTED")) this.retire(generation, SKIPPED_RESULT);
      return result;
    } finally {
      this.nextRun++;
      const w = this.waiters;
      this.waiters = [];
      for (const fn of w) fn();
    }
  }

  retire(generation: number, result: string): void {
    if (generation !== this.generation) return;
    this.retired.set(generation, result);
    this.generation++;
  }

  /** A Stop: the current generation is retired and its running call ends ABORTED at once. */
  abort(): void {
    this.retire(this.generation, ABORTED);
    this.dropRunning?.(ABORTED);
  }
}

/** A file's version, as the native side's SHA-256 would be (FNV-1a here). */
export function fakeHash(content: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    h ^= content.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${h.toString(16)}:${content.length}`;
}

export const DEFAULT_FAKE_MODELS = ["claude-opus-5.5", "claude-sonnet-5.5", "gpt-6.2-sol", "claude-haiku-5.5"];

export type FakePairLogEntry =
  | { kind: "send"; tileId: string; sessionId: string; resumed: boolean; model: string; prompt: string }
  /** A call reached the tile (it starts there; its result comes later). */
  | { kind: "tool_call"; tileId: string; name: string; args: Record<string, unknown> }
  | { kind: "tool_result"; tileId: string; name: string; args: Record<string, unknown>; result: string };

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface MemoryPairPilotDeps {
  readFile(path: string): string | null;
  writeFile(path: string, content: string): void;
  /** Removes a file (delete_file). */
  removeFile?(path: string): void;
  listPaths(): string[];
  /** The Pair Pilot tile in a workstream, for the CLI relay. */
  findPairTile(workstreamId: string): string | null;
  thinkMs: number;
  /** Where the fake keeps per-session facts (localStorage in the browser). */
  storage: StorageLike | null;
}

type Win = { __WS_PAIR_MODELS__?: string[]; __WS_PAIR_LOG__?: FakePairLogEntry[] };

const IGNORED = /(^|\/)(node_modules|\.git|target|dist)(\/|$)/;
const SNAPSHOT_SKIP = /(^|\/)(node_modules|\.git|target|dist|build)(\/|$)/;

/** Runs a CommonJS script the way `node file.js` would, capturing its console. */
export function simulateNode(code: string): { code: number; output: string } {
  let output = "";
  const print = (...args: unknown[]) => {
    output += `${args.map(String).join(" ")}\n`;
  };
  const module = { exports: {} as Record<string, unknown> };
  const require = Object.assign(
    (name: string) => {
      throw new Error(`Cannot find module '${name}'`);
    },
    { main: module },
  );
  try {
    new Function("module", "exports", "require", "console", code)(module, module.exports, require, { log: print, error: print, info: print, warn: print });
    return { code: 0, output };
  } catch (e) {
    return { code: 1, output: `${output}${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}\n` };
  }
}

export class MemoryPairPilot implements PairPilotPort {
  readonly log: FakePairLogEntry[] = [];
  private readonly handlers = new Map<string, PairAgentHandlers>();
  private readonly cli = new Map<string, (req: PairCliRequest) => Promise<unknown>>();
  private switcher: ((req: PairSwitchRequest) => Promise<unknown>) | null = null;
  private readonly running = new Map<string, { aborted: boolean; ended: Promise<void> }>();
  private readonly relays = new Map<string, FakeRelay>();
  private readonly cancelledOps = new Set<string>();
  private readonly open = new Map<string, string>();
  /** The tile mount that owns each tile's session, as natively. */
  private readonly mounts = new Map<string, string>();
  private readonly kills = new Map<string, () => void>();
  private readonly facts = new Map<string, string>();
  private seq = 0;

  constructor(private readonly deps: MemoryPairPilotDeps) {}

  async listModels(): Promise<string[]> {
    return this.win()?.__WS_PAIR_MODELS__ ?? DEFAULT_FAKE_MODELS;
  }

  connect(tileId: string, handlers: PairAgentHandlers): () => void {
    this.handlers.set(tileId, handlers);
    return () => {
      if (this.handlers.get(tileId) === handlers) this.handlers.delete(tileId);
    };
  }

  async send(tileId: string, req: PairSendRequest): Promise<{ sessionId: string }> {
    if (!this.handlers.has(tileId)) throw new Error("The Pair Pilot tile is not connected.");
    const owner = this.mounts.get(tileId);
    if (owner !== undefined && owner !== req.mountId) {
      // A new mount replaces the old mount's session, ending its turn.
      await this.abort(tileId, owner);
      this.open.delete(tileId);
    }
    this.mounts.set(tileId, req.mountId);
    const mountId = req.mountId;
    if (this.running.has(tileId)) throw new Error("A turn is already running for this tile.");
    const resumed = req.sessionId !== null && this.open.get(tileId) !== req.sessionId;
    const sessionId = req.sessionId ?? `fake-${Date.now().toString(36)}-${++this.seq}`;
    this.open.set(tileId, sessionId);
    this.record({ kind: "send", tileId, sessionId, resumed, model: req.model, prompt: req.prompt });
    let end!: () => void;
    const state = { aborted: false, ended: new Promise<void>((r) => (end = r)) };
    this.running.set(tileId, state);
    const handler = () => this.handlers.get(tileId);
    const relay = this.relay(tileId);
    const emit = (e: PairAgentEvent) => {
      // The aborted turn's events never reach the tile, as natively.
      if (!state.aborted) handler()?.onEvent({ ...e, generation: relay.generation, mountId });
    };
    const agent = new FakePairAgent({ thinkMs: this.deps.thinkMs, memory: this.memory(), isAborted: () => state.aborted });
    void (async () => {
      emit({ kind: "session", sessionId });
      emit({ kind: "turn_start" });
      try {
        await agent.runTurn(req.prompt, {
          call: async (name, args) => {
            const result = await relay.call(async (generation) => {
              const h = handler();
              if (h && !state.aborted) this.record({ kind: "tool_call", tileId, name, args });
              return h && !state.aborted ? h.onToolCall({ callId: `c${++this.seq}`, name, args, generation, mountId }) : "ABORTED: the tile closed.";
            });
            this.record({ kind: "tool_result", tileId, name, args, result });
            return result;
          },
          event: emit,
          builtin: (name, args, request) => this.builtin(tileId, req.cwd, name, args, request, handler, emit, state, mountId),
        }, sessionId);
      } finally {
        this.running.delete(tileId);
        emit({ kind: "idle", aborted: false });
        end();
      }
    })();
    return { sessionId };
  }

  /**
   * A built-in tool, as the engine runs one (ADR 057): its start note, the
   * tile's gate for its request (a write is the tile's: applied or refused),
   * then — approved — the fake's result (a canned web result; a shell
   * command's output and its file), and its end.
   */
  private async builtin(
    tileId: string,
    cwd: string,
    name: string,
    args: Record<string, unknown>,
    request: BuiltinRequest,
    handler: () => PairAgentHandlers | undefined,
    emit: (e: PairAgentEvent) => void,
    state: { aborted: boolean },
    mountId: string,
  ): Promise<string> {
    const h = handler();
    if (!h || state.aborted) return "ABORTED: the tile closed.";
    const id = `b${++this.seq}`;
    const target = String(args.query ?? args.url ?? args.command ?? args.path ?? "");
    if (request.kind !== "write") emit({ kind: "tool_note", text: `${name} ${target}`.trim(), readId: id, tool: name, args: JSON.stringify(args) });
    this.record({ kind: "tool_call", tileId, name, args });
    const answer = h.onGate ? await h.onGate({ callId: `g${id}`, request: { ...request, toolCallId: id }, generation: this.relay(tileId).generation, mountId }) : "denied";
    let result: string;
    let success = true;
    if (request.kind === "write") {
      result = answer === "applied" ? APPLIED_RESULT : answer.startsWith("refused:") ? answer.slice("refused:".length) : "Not written.";
      success = false;
    } else if (answer !== "approved") {
      result = "Not run: denied.";
      success = false;
    } else if (request.kind === "shell") {
      // `echo X | tee F` and `echo X > F`: the output, and the file written.
      const m = /^echo (.*?) (?:\| tee|>) (\S+)$/.exec(request.command);
      result = m ? `${m[1]}\n` : "";
      if (m) this.deps.writeFile(`${cwd.replace(/\/+$/, "")}/${m[2]}`, `${m[1]}\n`);
      if (result && /tee/.test(request.command)) emit({ kind: "tool_output", callId: id, text: result });
    } else result = `Results for "${target}": FizzBuzz prints Fizz for multiples of 3, Buzz for 5 and FizzBuzz for 15.`;
    if (request.kind !== "write") emit({ kind: "tool_end", callId: id, success, result });
    this.record({ kind: "tool_result", tileId, name, args, result });
    return result;
  }

  /** Stops the turn; resolves (bounded) once it ended, with the new generation. */
  async abort(tileId: string, mountId: string): Promise<number> {
    const relay = this.relay(tileId);
    const owner = this.mounts.get(tileId);
    if (owner !== undefined && owner !== mountId) return relay.generation;
    relay.abort();
    const state = this.running.get(tileId);
    if (state) {
      state.aborted = true;
      await Promise.race([state.ended, new Promise((r) => setTimeout(r, 5000))]);
    }
    return relay.generation;
  }

  private relay(tileId: string): FakeRelay {
    let relay = this.relays.get(tileId);
    if (!relay) {
      relay = new FakeRelay();
      this.relays.set(tileId, relay);
    }
    return relay;
  }

  async close(tileId: string, mountId: string): Promise<void> {
    const owner = this.mounts.get(tileId);
    if (owner !== undefined && owner !== mountId) return;
    await this.abort(tileId, mountId);
    this.open.delete(tileId);
  }

  async readFile(root: string, path: string): Promise<PairFile | null> {
    if (relativeTo(root, path) === null) throw new Error(`${path} is outside the workspace.`);
    const content = this.deps.readFile(path);
    return content === null ? null : { content, hash: fakeHash(content) };
  }

  /** The native conditional commit, in memory. */
  async commitFile(root: string, path: string, content: string, expectedHash: string | null, opId: string): Promise<CommitOutcome> {
    if (relativeTo(root, path) === null) throw new Error(`${path} is outside the workspace.`);
    if (this.cancelledOps.has(opId)) return "cancelled";
    const now = this.deps.readFile(path);
    const matches = expectedHash === null ? now === null : now !== null && fakeHash(now) === expectedHash;
    if (!matches) return "conflict";
    this.deps.writeFile(path, content);
    return "committed";
  }

  /** delete_file, in memory: a file, or every file under a folder. */
  async deletePath(root: string, path: string): Promise<{ removed: Array<{ path: string; content: string | null }>; dir: boolean } | null> {
    const rel = relativeTo(root, path);
    if (rel === null || rel === "") throw new Error(`${path} is outside the workspace.`);
    const remove = (p: string) => (this.deps.removeFile ? this.deps.removeFile(p) : this.deps.writeFile(p, ""));
    const one = this.deps.readFile(path);
    if (one !== null) {
      remove(path);
      return { removed: [{ path: rel, content: one }], dir: false };
    }
    const under = this.deps.listPaths().filter((p) => p.startsWith(`${path.replace(/\/+$/, "")}/`));
    if (under.length === 0) return null;
    const removed = under.filter((p) => !p.endsWith(".dir")).map((p) => ({ path: relativeTo(root, p)!, content: this.deps.readFile(p) }));
    for (const p of under) remove(p);
    return { removed, dir: true };
  }

  async cancelOp(opId: string): Promise<void> {
    this.cancelledOps.add(opId);
  }

  async listFiles(root: string): Promise<string[]> {
    return this.deps
      .listPaths()
      .map((p) => relativeTo(root, p))
      .filter((p): p is string => p !== null && !IGNORED.test(p) && !p.endsWith(".dir"))
      .sort();
  }

  /** Path → hash of the workspace's files, skipping dependencies, VCS and build output. */
  async snapshot(root: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const path of this.deps.listPaths()) {
      const rel = relativeTo(root, path);
      if (rel === null || SNAPSHOT_SKIP.test(rel) || rel.endsWith(".dir")) continue;
      const content = this.deps.readFile(path);
      if (content !== null) out[rel] = fakeHash(content);
    }
    return out;
  }

  runCommand(
    tileId: string,
    req: { mountId: string; runId: string; cwd: string; command: string; timeoutMs: number },
    onOutput: (data: string) => void,
  ): Promise<PairCommandResult> {
    const key = `${tileId}:${req.mountId}:${req.runId}`;
    if (/^sleep\b/.test(req.command)) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => finish(false), req.timeoutMs);
        const finish = (killed: boolean) => {
          clearTimeout(timer);
          this.kills.delete(key);
          resolve({ code: null, output: "", timedOut: !killed, killed });
        };
        this.kills.set(key, () => finish(true));
      });
    }
    if (req.command.trim() === FAKE_SNAPSHOT_COMMAND) {
      // Like a real test runner updating its snapshots: a file changes without being typed.
      this.deps.writeFile(`${req.cwd.replace(/\/+$/, "")}/fizzbuzz.test.js.snapshot`, "exports[`fizzbuzz 1`] = `\"1\"`;\n");
      const output = "# pass 1\n# snapshots updated\n";
      onOutput(output);
      return Promise.resolve({ code: 0, output, timedOut: false, killed: false });
    }
    const node = /^node\s+(\S+)$/.exec(req.command.trim());
    let result: { code: number; output: string };
    if (node) {
      const code = this.deps.readFile(`${req.cwd.replace(/\/+$/, "")}/${node[1]}`);
      result = code === null ? { code: 1, output: `Error: Cannot find module '${node[1]}'\n` } : simulateNode(code);
    } else {
      result = { code: 0, output: `(simulated) ${req.command}\n` };
    }
    if (result.output) onOutput(result.output);
    return Promise.resolve({ code: result.code, output: result.output, timedOut: false, killed: false });
  }

  async killCommand(tileId: string, mountId: string, runId: string): Promise<void> {
    this.kills.get(`${tileId}:${mountId}:${runId}`)?.();
  }

  onCliRequest(tileId: string, handler: (req: PairCliRequest) => Promise<unknown>): () => void {
    this.cli.set(tileId, handler);
    return () => {
      if (this.cli.get(tileId) === handler) this.cli.delete(tileId);
    };
  }

  async release(tileId: string): Promise<string | null> {
    const owner = this.mounts.get(tileId);
    const id = this.open.get(tileId) ?? null;
    if (owner !== undefined) await this.abort(tileId, owner);
    this.open.delete(tileId);
    this.mounts.delete(tileId);
    return id;
  }

  onSwitchRequest(handler: (req: PairSwitchRequest) => Promise<unknown>): () => void {
    this.switcher = handler;
    return () => {
      if (this.switcher === handler) this.switcher = null;
    };
  }

  /** What `workstreams agent call pair.*` does against the native registry. */
  async cliCall(workstreamId: string, cmd: string, params: Record<string, unknown>): Promise<unknown> {
    if (cmd === "ws.mode") {
      // As pipeline_agent::ws_mode relays it: the named tile to the mode.
      if (typeof params.tile !== "string") throw new Error("Pass tile= (the workstream's main tile).");
      if (!this.switcher) throw new Error("The app is not open.");
      const mode = params.mode as PairSwitchRequest["mode"];
      const force = params.force === true || params.force === "true";
      return this.switcher({ requestId: `cli-${++this.seq}`, tileId: params.tile, to: "pair", mode, ...(force ? { force } : {}) });
    }
    if (cmd === "pair.switch") {
      // Simplified resolution: a named tile, or the workstream's Pair Pilot tile back to a session tile.
      const named = typeof params.tile === "string" ? params.tile : null;
      const tileId = named ?? this.deps.findPairTile(workstreamId);
      if (!tileId) throw new Error("No tile to switch in this workstream.");
      if (!this.switcher) throw new Error("The app is not open.");
      const to = params.to === "pair" || params.to === "copilot" ? params.to : named ? "pair" : "copilot";
      const force = params.force === true || params.force === "true";
      return this.switcher({ requestId: `cli-${++this.seq}`, tileId, to, ...(force ? { force } : {}) });
    }
    const tileId = this.deps.findPairTile(workstreamId);
    if (!tileId) throw new Error("No Pair Pilot tile in this workstream.");
    const handler = this.cli.get(tileId);
    if (!handler) throw new Error("The Pair Pilot tile is not open.");
    return handler({ requestId: `cli-${++this.seq}`, cmd, params });
  }

  private memory() {
    const storage = this.deps.storage;
    return {
      get: (k: string) => (storage ? storage.getItem(`ws-pair-fake:${k}`) : this.facts.get(k) ?? null),
      set: (k: string, v: string) => (storage ? storage.setItem(`ws-pair-fake:${k}`, v) : void this.facts.set(k, v)),
    };
  }

  private record(entry: FakePairLogEntry): void {
    this.log.push(entry);
    const w = this.win();
    if (w) (w.__WS_PAIR_LOG__ ??= []).push(entry);
  }

  private win(): Win | undefined {
    return typeof window === "undefined" ? undefined : (window as unknown as Win);
  }
}
