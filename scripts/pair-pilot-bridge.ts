/**
 * The real engine for headless Pair Pilot runs (ADR 051): the Rust engine in
 * the `pair_bridge` example over JSON lines, as a PairPilotPort, plus a
 * logging voice. Used by the real smoke runs (scripts/*.smoke.ts).
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import type { PairVoice } from "../src/domain/pair-pilot/controller";
import type { BuiltinRequest, CommitOutcome, PairFile, PairAgentHandlers, PairCliRequest, PairCommandResult, PairPilotPort, PairSendRequest } from "../src/domain/pair-pilot/types";

export const ROOT = resolve(__dirname, "..");
export const BRIDGE = join(ROOT, "src-tauri/target/debug/examples/pair_bridge");

export type ToolLog = { name: string; args: Record<string, unknown>; result: string; at: number };

/** The engine over the bridge's JSON lines, logging every tool call and result. */
export class BridgePort implements PairPilotPort {
  readonly tools: ToolLog[] = [];
  /** Every built-in read's gate request, and when and how it was answered. */
  readonly gates: Array<{ asked: number; answered: number; result: string }> = [];
  /** Every call as it reaches the tile, before its result. */
  readonly received: Array<{ name: string; at: number }> = [];
  private seq = 0;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private handlers: PairAgentHandlers | null = null;
  private term = new Map<string, (d: string) => void>();

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly tile = "smoke",
  ) {
    createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
  }

  private onLine(line: string) {
    let msg: { id?: number; ok?: boolean; data?: unknown; error?: string; event?: string; payload?: Record<string, unknown> };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.ok) p?.resolve(msg.data);
      else p?.reject(new Error(msg.error));
      return;
    }
    const payload = msg.payload ?? {};
    if (msg.event === "pair-pilot-tool" && this.handlers) {
      const call = { callId: String(payload.callId), name: String(payload.name), args: (payload.args ?? {}) as Record<string, unknown>, generation: payload.generation as number | undefined, mountId: payload.mountId as string | undefined };
      const handlers = this.handlers;
      this.received.push({ name: call.name, at: Date.now() });
      void this.call("tool_ack", { tileId: this.tile, mountId: call.mountId ?? "", callId: call.callId }).then(() => handlers.onToolCall(call)).then((result) => {
        this.tools.push({ name: call.name, args: call.args, result, at: Date.now() });
        return this.call("tool_result", { tileId: this.tile, mountId: call.mountId ?? "", callId: call.callId, result });
      });
    } else if (msg.event === "pair-pilot-gate" && this.handlers) {
      // A built-in read asks the tile's gate (ADR 052), as the Tauri adapter does.
      const handlers = this.handlers;
      const mountId = String(payload.mountId ?? "");
      const callId = String(payload.callId);
      const asked = Date.now();
      void this.call("tool_ack", { tileId: this.tile, mountId, callId })
        .then(() => (handlers.onGate ? handlers.onGate({ callId, generation: payload.generation as number | undefined, mountId, request: payload.request as BuiltinRequest | undefined }) : "denied"))
        .then((result) => {
          this.gates.push({ asked, answered: Date.now(), result });
          return this.call("tool_result", { tileId: this.tile, mountId, callId, result });
        });
    } else if (msg.event === "pair-pilot-event" && this.handlers) {
      const { tileId: _t, ...event } = payload;
      this.handlers.onEvent(event as never);
    } else if (msg.event === "pair-pilot-term") {
      this.term.get(String(payload.runId))?.(String(payload.data));
    }
  }

  call<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
    });
  }

  listModels = () => this.call<string[]>("list_models", {});
  connect(_tileId: string, h: PairAgentHandlers) {
    this.handlers = h;
    return () => (this.handlers = null);
  }
  async send(tileId: string, req: PairSendRequest) {
    return { sessionId: await this.call<string>("send", { tileId, ...req }) };
  }
  abort = (tileId: string, mountId: string) => this.call<number>("abort", { tileId, mountId });
  close = (tileId: string, mountId: string) => this.call<void>("close", { tileId, mountId });
  readFile = (root: string, path: string) => this.call<PairFile | null>("read_file", { root, path });
  commitFile = (root: string, path: string, content: string, expectedHash: string | null, opId: string) =>
    this.call<CommitOutcome>("commit_file", { root, path, content, expectedHash, opId });
  cancelOp = (opId: string) => this.call<void>("cancel_op", { opId });
  listFiles = (root: string) => this.call<string[]>("list_files", { root });
  snapshot = (root: string) => this.call<Record<string, string>>("snapshot", { root });
  async runCommand(tileId: string, req: { mountId: string; runId: string; cwd: string; command: string; timeoutMs: number }, onOutput: (d: string) => void) {
    this.term.set(req.runId, onOutput);
    try {
      return await this.call<PairCommandResult>("run_command", { tileId, ...req });
    } finally {
      this.term.delete(req.runId);
    }
  }
  killCommand = (tileId: string, mountId: string, runId: string) => this.call<void>("kill_command", { tileId, mountId, runId });
  onCliRequest(_t: string, _h: (req: PairCliRequest) => Promise<unknown>) {
    return () => {};
  }
  release = (tileId: string) => this.call<string | null>("release", { tileId });
  onSwitchRequest() {
    return () => {};
  }
}

/** No speakers in Node: "speaking" takes 15 ms per character, and is logged. */
export function loggingVoice(spoken: string[]): PairVoice {
  return {
    speak: (text, signal) =>
      new Promise<void>((resolve) => {
        if (!text.trim()) return resolve();
        spoken.push(text);
        const t = setTimeout(resolve, Math.min(6000, text.length * 15));
        signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
      }),
    pause() {},
    resume() {},
    cancel() {},
    setMuted() {},
  };
}

export function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = setInterval(() => {
      if (cond()) {
        clearInterval(tick);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(tick);
        reject(new Error(`Timed out waiting for ${what}`));
      }
    }, 100);
  });
}
