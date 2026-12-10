/**
 * AT-16: a REAL pairing, end to end (ADR 051). The real Copilot SDK (through
 * the Rust engine, in the headless `pair_bridge` example) drives the real
 * TypeScript controller and tool host, exactly as in the tile; only the voice
 * is simulated (Node has no speechSynthesis) and the UI is absent.
 *
 *   cargo build -p workstreams --example pair_bridge   (in src-tauri)
 *   npm run smoke:pair
 *
 * Uses your Copilot CLI login and model claude-opus-5.5 (PAIR_SMOKE_MODEL to
 * change). Writes into .dev/pair-smoke/ and saves the run's transcript to
 * docs/pair-pilot/smoke-run.md.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { PairController, type PairSnapshot, type PairVoice } from "../src/domain/pair-pilot/controller";
import type { CommitOutcome, PairFile, PairAgentHandlers, PairCliRequest, PairCommandResult, PairPilotPort, PairSendRequest } from "../src/domain/pair-pilot/types";

const ROOT = resolve(__dirname, "..");
const BRIDGE = join(ROOT, "src-tauri/target/debug/examples/pair_bridge");
const MODEL = process.env.PAIR_SMOKE_MODEL ?? "claude-opus-5.5";
const TASK = "Create fizzbuzz.js exporting fizzbuzz(n) and a node:test test, then run the test";
const TILE = "smoke";

type ToolLog = { name: string; args: Record<string, unknown>; result: string; at: number };

/** The engine over the bridge's JSON lines, logging every tool call and result. */
class BridgePort implements PairPilotPort {
  readonly tools: ToolLog[] = [];
  private seq = 0;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private handlers: PairAgentHandlers | null = null;
  private term = new Map<string, (d: string) => void>();

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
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
      void this.call("tool_ack", { tileId: TILE, mountId: call.mountId ?? "", callId: call.callId }).then(() => handlers.onToolCall(call)).then((result) => {
        this.tools.push({ name: call.name, args: call.args, result, at: Date.now() });
        return this.call("tool_result", { tileId: TILE, mountId: call.mountId ?? "", callId: call.callId, result });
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
}

/** No speakers in Node: "speaking" takes 15 ms per character, and is logged. */
function loggingVoice(spoken: string[]): PairVoice {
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

function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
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

test("AT-16: a real pairing types, takes an interruption, finishes the file and runs the test", async () => {
  expect(existsSync(BRIDGE), `build the bridge first: cargo build -p workstreams --example pair_bridge`).toBe(true);
  const workspace = join(ROOT, ".dev/pair-smoke", `run-${Date.now()}`);
  mkdirSync(workspace, { recursive: true });
  const child = spawn(BRIDGE, [], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  const stderr: string[] = [];
  child.stderr.on("data", (d) => stderr.push(String(d)));
  const port = new BridgePort(child);
  const spoken: string[] = [];
  const inserts: Record<string, number> = {};
  let snap: PairSnapshot | null = null;
  let interruptedAt = 0;
  const answered: string[] = [];
  const controller = new PairController({
    tileId: TILE,
    workspace,
    port,
    voice: loggingVoice(spoken),
    initial: { model: MODEL, speed: 40 },
    onChange: (s) => (snap = s),
    trace: (e) => {
      if (e.type === "editor_insert") inserts[e.path] = (inserts[e.path] ?? 0) + 1;
    },
  });
  controller.connect();
  const started = Date.now();
  try {
    controller.start(TASK, MODEL);
    let lastTurnEnded = false;
    await waitFor(
      () => {
        const s = snap;
        if (!s) return false;
        // Interrupt once, mid-file, the way the ask box does: a keystroke, then Enter.
        if (!interruptedAt && s.editing === "fizzbuzz.js" && (s.liveDoc?.content.length ?? 0) > 60) {
          interruptedAt = Date.now();
          controller.askInput("w");
          controller.submit("why that order?");
        }
        if (s.waitingQuestion && !answered.includes(s.waitingQuestion)) {
          answered.push(s.waitingQuestion);
          controller.submit("Yes, go ahead.");
        }
        lastTurnEnded = !s.turnActive && interruptedAt > 0;
        return lastTurnEnded;
      },
      12 * 60_000,
      "the pairing to finish",
    );
    const ranTests = () => port.tools.some((t) => t.name === "run_command" && /node\s+--test/.test(String(t.args.command)) && /exit code 0/.test(t.result));
    if (!ranTests()) {
      controller.submit("Please run the test now with node --test.");
      await waitFor(() => !!snap && snap.turnActive, 30_000, "the follow-up turn to start");
      await waitFor(() => !!snap && !snap.turnActive, 6 * 60_000, "the follow-up turn to finish");
    }

    // ---- evidence ----
    const interrupted = port.tools.findIndex((t) => t.result.startsWith("INTERRUPTED"));
    const answer = port.tools.findIndex((t, i) => i > interrupted && t.name === "say" && t.result === "said");
    const finished = port.tools.findIndex(
      (t, i) =>
        i > interrupted &&
        ((t.name === "type_code" && t.args.mode === "append" && t.args.path === "fizzbuzz.js" && /^typed \d+ chars into fizzbuzz\.js/.test(t.result)) ||
          (t.name === "replace_code" && t.args.path === "fizzbuzz.js" && /^replaced/.test(t.result))),
    );
    const files = readdirSync(workspace);
    const testFile = files.find((f) => /test/i.test(f) && f.endsWith(".js"));
    const verify = spawnSync("node", ["--test"], { cwd: workspace, encoding: "utf8" });
    const terminal = (snap as PairSnapshot | null)?.terminal ?? [];
    const report = [
      "# Pair Pilot — real Copilot smoke run (AT-16)",
      "",
      `- Date: ${new Date().toISOString()}`,
      `- Model: ${MODEL}; engine: copilot-sdk 2.0.11 over the installed Copilot CLI (examples/pair_bridge.rs)`,
      `- Task: "${TASK}"`,
      `- Duration: ${Math.round((Date.now() - started) / 1000)} s; typing speed 40 cps; voice simulated (Node has no speechSynthesis)`,
      `- Files: ${files.join(", ")}`,
      `- Typing updates (editor_insert events): ${JSON.stringify(inserts)}`,
      `- Checks: say=${port.tools.some((t) => t.name === "say" && t.result === "said")}, typing=${(inserts["fizzbuzz.js"] ?? 0) > 10}, interrupted=${interrupted >= 0}, answered=${answer > interrupted}, finished=${finished > answer}, test file=${testFile ?? "none"}, node --test exit=${verify.status}`,
      "",
      "## Transcript",
      "",
      ...((snap as PairSnapshot | null)?.transcript ?? []).map((e) => `- **${e.role}**: ${e.text.replace(/\n/g, " ")}`),
      "",
      "## Tool calls and results",
      "",
      ...port.tools.map((t, i) => `${i + 1}. \`${t.name}\` ${t.args.path ? `(${String(t.args.path)}${t.args.mode ? `, ${String(t.args.mode)}` : ""})` : t.args.command ? `(\`${String(t.args.command)}\`)` : ""} → ${t.result.split("\n")[0]!.slice(0, 220)}`),
      "",
      "## Terminal",
      "",
      "```",
      ...terminal.map((r) => `$ ${r.command}\n${r.output.trimEnd()}\n[exit ${r.code ?? "?"}]`),
      "```",
      "",
      "## Spoken (simulated voice)",
      "",
      ...spoken.map((t) => `- ${t.replace(/\n/g, " ")}`),
      "",
    ].join("\n");
    mkdirSync(join(ROOT, "docs/pair-pilot"), { recursive: true });
    // Local paths stay local: the report names the repo root <repo>.
    writeFileSync(join(ROOT, "docs/pair-pilot/smoke-run.md"), report.split(ROOT).join("<repo>"));

    expect(port.tools.some((t) => t.name === "say" && t.result === "said")).toBe(true);
    expect(inserts["fizzbuzz.js"] ?? 0).toBeGreaterThan(10);
    expect(interrupted).toBeGreaterThanOrEqual(0);
    expect(answer).toBeGreaterThan(interrupted);
    expect(finished).toBeGreaterThan(answer);
    expect(files).toContain("fizzbuzz.js");
    expect(testFile).toBeTruthy();
    expect(terminal.some((r) => /node\s+--test/.test(r.command) && r.code === 0)).toBe(true);
    expect(verify.status).toBe(0);
  } finally {
    controller.dispose();
    await new Promise((r) => setTimeout(r, 200));
    child.stdin.end();
    child.kill();
    if (stderr.length) console.log(stderr.join("").slice(-2000));
  }
});
