/**
 * ADR 053: a REAL round trip of one Copilot session between the Copilot CLI
 * and Pair Pilot, with the same hand-off and config switches the app makes
 * (src/domain/session-switch.ts).
 *
 *   cargo build -p workstreams --example pair_bridge   (in src-tauri)
 *   npx vitest run --config vitest.smoke.config.ts scripts/pair-switch.smoke.ts
 *
 * 1. The Copilot CLI starts a session and is told codeword A (as a session tile would).
 * 2. Switch to Pair Pilot (toPairConfig): the real engine resumes that session with Pair Pilot's
 *    instructions and tools; it must recall A, type it into a file with type_code, and is told codeword B.
 * 3. Release Pair Pilot's session (its CLI process stops), switch back (toCopilotConfig +
 *    buildCopilotCommand → `--resume=<id>`), and the Copilot CLI must recall both A and B.
 * Evidence goes to docs/pair-pilot/smoke-switch.md.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { PairController, type PairSnapshot } from "../src/domain/pair-pilot/controller";
import { SWITCH_PROMPT_NOTE, toCopilotConfig, toPairConfig } from "../src/domain/session-switch";
import { buildCopilotCommand, parseCopilotSessionConfig } from "../src/domain/tile-config";
import { BRIDGE, BridgePort, ROOT, loggingVoice, waitFor } from "./pair-pilot-bridge";

const MODEL = process.env.PAIR_SMOKE_MODEL ?? "claude-sonnet-5.5";
const COMMAND = "copilot --yolo";
const TILE = "smoke-switch";

/** Live processes holding the session (its `inuse.<pid>.lock` files). */
function owners(sessionId: string): number[] {
  const dir = join(homedir(), ".copilot", "session-state", sessionId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((n) => /^inuse\.(\d+)\.lock$/.exec(n)?.[1])
    .filter((p): p is string => !!p)
    .map(Number)
    .filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
}

/** Runs the Copilot CLI non-interactively; the command line is the session tile's. */
function copilot(cwd: string, commandLine: string, extra: string[]): { status: number | null; out: string } {
  const [program, ...args] = commandLine.split(/\s+/);
  const r = spawnSync(program!, [...args, ...extra, "--model", MODEL, "--no-ask-user"], { cwd, encoding: "utf8", timeout: 5 * 60_000 });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

test("ADR 053: one Copilot session, Copilot CLI → Pair Pilot → Copilot CLI, remembering across both switches", async () => {
  expect(existsSync(BRIDGE), "build the bridge first: cargo build -p workstreams --example pair_bridge").toBe(true);
  const workspace = join(ROOT, ".dev/pair-smoke", `switch-${Date.now()}`);
  mkdirSync(workspace, { recursive: true });
  const a = `ALBATROSS-${Math.floor(Math.random() * 900 + 100)}`;
  const b = `HERON-${Math.floor(Math.random() * 900 + 100)}`;
  const sessionId = randomUUID();
  const evidence: string[] = [];
  const started = Date.now();

  // 1. The Copilot CLI's own session.
  const first = copilot(workspace, COMMAND, ["-p", `Remember this codeword for later: ${a}. Reply with just OK.`, `--session-id=${sessionId}`]);
  evidence.push(`1. \`${COMMAND} -p … --session-id=${sessionId}\` → exit ${first.status}: ${JSON.stringify(first.out.trim().split("\n").filter(Boolean).slice(0, 2).join(" | "))}`);
  expect(first.status).toBe(0);
  expect(owners(sessionId)).toEqual([]);
  const copilotCfg = JSON.stringify({ session_name: "Smoke", command_template: COMMAND, cwd: workspace, is_resumed: true, copilot_session_id: sessionId, created_at: new Date().toISOString() });

  // 2. Switched to Pair Pilot.
  const pairCfg = JSON.parse(toPairConfig(copilotCfg, { model: MODEL, now: Date.now() })).pair;
  const child = spawn(BRIDGE, [], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  const stderr: string[] = [];
  child.stderr.on("data", (d) => stderr.push(String(d)));
  const port = new BridgePort(child, TILE);
  const sends: string[] = [];
  const realSend = port.send.bind(port);
  port.send = (tileId, req) => (sends.push(req.prompt), realSend(tileId, req));
  const spoken: string[] = [];
  let snap: PairSnapshot | null = null;
  const answered: string[] = [];
  const controller = new PairController({ tileId: TILE, workspace, port, voice: loggingVoice(spoken), initial: { ...pairCfg, speed: 80 }, onChange: (s) => (snap = s) });
  controller.connect();
  const turn = async (text: string) => {
    controller.submit(text);
    await waitFor(() => !!snap && snap.turnActive, 30_000, "the turn to start");
    await waitFor(
      () => {
        const s = snap!;
        if (s.waitingQuestion && !answered.includes(s.waitingQuestion)) {
          answered.push(s.waitingQuestion);
          controller.submit("Yes, go ahead.");
        }
        return !s.turnActive;
      },
      6 * 60_000,
      "the turn to finish",
    );
  };
  let pairAnswer = "";
  let released: string | null = null;
  let back = { status: null as number | null, out: "" };
  let resumeLine = "";
  try {
    expect(controller.snapshot().started).toBe(true);
    await turn("What was the codeword I gave you earlier? Tell me, then type a file codeword.txt containing just that codeword.");
    const toolsUsed = port.tools.map((t) => t.name);
    pairAnswer = [...port.tools.filter((t) => t.name === "say").map((t) => String(t.args.text)), ...(snap!.transcript.filter((e) => e.role === "agent").map((e) => e.text))].join(" ");
    const file = existsSync(join(workspace, "codeword.txt")) ? readFileSync(join(workspace, "codeword.txt"), "utf8") : null;
    evidence.push(`2. Pair Pilot resumed ${snap!.sessionId}; first prompt starts with the switch note: ${sends[0]!.startsWith(SWITCH_PROMPT_NOTE)}`);
    evidence.push(`   tools: ${toolsUsed.join(", ")}; codeword.txt = ${JSON.stringify(file)}`);
    evidence.push(`   answer: ${JSON.stringify(pairAnswer)}`);
    expect(snap!.sessionId).toBe(sessionId);
    expect(sends[0]!.startsWith(SWITCH_PROMPT_NOTE)).toBe(true);
    expect(pairAnswer).toContain(a);
    expect(file?.trim()).toBe(a);
    expect(toolsUsed).toContain("type_code");
    await turn(`New fact for later: the second codeword is ${b}. Acknowledge briefly.`);
    expect(sends.slice(1).every((p) => !p.includes(SWITCH_PROMPT_NOTE))).toBe(true);

    // 3. Released, then switched back to a session tile.
    const t0 = Date.now();
    released = await port.release(TILE);
    evidence.push(`3. release → ${released} in ${Date.now() - t0} ms; live owners after: ${JSON.stringify(owners(sessionId))}`);
    expect(released).toBe(sessionId);
    await waitFor(() => owners(sessionId).length === 0, 10_000, "the session to be free");
    const sessionCfg = parseCopilotSessionConfig(toCopilotConfig(JSON.stringify({ copilot: JSON.parse(copilotCfg), pair: { ...pairCfg, sessionId: snap!.sessionId } }), { cwd: workspace, commandTemplate: COMMAND, now: new Date().toISOString() }));
    resumeLine = buildCopilotCommand(sessionCfg, true);
    back = copilot(sessionCfg.cwd, resumeLine, ["-p", "What were the first and the second codewords I gave you? Answer in one line."]);
    evidence.push(`   \`${resumeLine} -p …\` → exit ${back.status}: ${JSON.stringify(back.out.trim().split("\n").filter((l) => l.includes(a) || l.includes(b)).join(" | "))}`);
    expect(resumeLine).toBe(`${COMMAND} --resume=${sessionId}`);
    expect(back.status).toBe(0);
    expect(back.out).toContain(a);
    expect(back.out).toContain(b);
  } finally {
    controller.dispose();
    await new Promise((r) => setTimeout(r, 200));
    child.stdin.end();
    child.kill();
    mkdirSync(join(ROOT, "docs/pair-pilot"), { recursive: true });
    const report = [
      "# Pair Pilot ⇄ Copilot session switch — real smoke run (ADR 053)",
      "",
      `- Date: ${new Date().toISOString()}`,
      `- Model: ${MODEL}; Copilot CLI: \`${COMMAND}\` (non-interactive \`-p\`; the interactive TUI was covered by the spike); Pair Pilot engine: copilot-sdk over the installed CLI (examples/pair_bridge.rs) with the real controller, voice simulated`,
      `- Codewords: first ${a} (told to the Copilot CLI), second ${b} (told to Pair Pilot)`,
      `- Duration: ${Math.round((Date.now() - started) / 1000)} s`,
      "",
      "## Steps",
      "",
      ...evidence,
      "",
      "## Pair Pilot tool calls",
      "",
      ...port.tools.map((t, i) => `${i + 1}. \`${t.name}\` ${t.args.path ? `(${String(t.args.path)})` : t.args.command ? `(\`${String(t.args.command)}\`)` : t.args.text ? JSON.stringify(String(t.args.text)) : ""} → ${t.result.split("\n")[0]!.slice(0, 160)}`),
      "",
      "## Copilot CLI after switching back",
      "",
      "```",
      back.out.trim().slice(0, 1500),
      "```",
      "",
    ].join("\n");
    writeFileSync(join(ROOT, "docs/pair-pilot/smoke-switch.md"), report.split(ROOT).join("<repo>").split(homedir()).join("~"));
    if (stderr.length) console.log(stderr.join("").slice(-2000));
  }
});
