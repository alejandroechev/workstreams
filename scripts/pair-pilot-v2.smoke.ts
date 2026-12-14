/**
 * AT-14 of Pair Pilot UI v2: a REAL pairing with the player, subtitles and a
 * selection (ADR 052). The real Copilot SDK (through the Rust engine, in the
 * headless `pair_bridge` example) drives the real controller and tool host;
 * the voice is simulated and the UI is absent, so the player is driven
 * through the controller exactly as its buttons and keys do.
 *
 *   cargo build -p workstreams --example pair_bridge   (in src-tauri)
 *   npm run smoke:pair
 *
 * Mid-way through fizzbuzz.js it rewinds about 30 s, waits there (nothing may
 * complete), selects a line of the past version and asks "why is this here?",
 * then lets the agent finish and runs `node --test`. The run's evidence goes
 * to docs/pair-pilot/smoke-run-v2.md.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { PairController, type PairSnapshot } from "../src/domain/pair-pilot/controller";
import { lineCount, sliceLines, type SelectionChip } from "../src/domain/pair-pilot/context";
import { formatClock } from "../src/domain/pair-pilot/timeline";
import { BRIDGE, BridgePort, ROOT, loggingVoice, waitFor } from "./pair-pilot-bridge";

const MODEL = process.env.PAIR_SMOKE_MODEL ?? "claude-opus-5.5";
const TASK = "Create fizzbuzz.js exporting fizzbuzz(n) and a node:test test, then run the test";
const TILE = "smoke-v2";
const QUESTION = "why is this here?";
const HOLD_MS = 8000;

/**
 * Identifier-like words of a line (lowercased), to see whether an answer refers
 * to it. Keywords are dropped unless the line has nothing else, so a selected
 * `function main() {` or `for (…) {` line can still be matched.
 */
function words(text: string): string[] {
  const common = new Set(["const", "let", "var", "return", "function", "for", "if", "else", "the", "and", "module", "exports"]);
  const all = [...new Set((text.match(/[A-Za-z_][A-Za-z0-9_]{2,}|\d+/g) ?? []).map((w) => w.toLowerCase()))];
  const specific = all.filter((w) => !common.has(w));
  return specific.length > 0 ? specific : all;
}

test("AT-14: a real pairing — rewind, hold, select the past, ask, finish, node --test", async () => {
  expect(existsSync(BRIDGE), `build the bridge first: cargo build -p workstreams --example pair_bridge`).toBe(true);
  const workspace = join(ROOT, ".dev/pair-smoke", `v2-${Date.now()}`);
  mkdirSync(workspace, { recursive: true });
  const child = spawn(BRIDGE, [], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  const stderr: string[] = [];
  child.stderr.on("data", (d) => stderr.push(String(d)));
  const port = new BridgePort(child, TILE);
  const spoken: string[] = [];
  const replayed: string[] = [];
  const subtitles = new Set<string>();
  let snap: PairSnapshot | null = null;
  const answered: string[] = [];
  const controller = new PairController({
    tileId: TILE,
    workspace,
    port,
    voice: loggingVoice(spoken),
    replayVoice: { speak: async (t) => void replayed.push(t), cancel() {}, setMuted() {} },
    // Slow enough that "mid-way" leaves seconds to rewind into.
    initial: { model: MODEL, speed: 10 },
    onChange: (s) => {
      snap = s;
      if (s.view.subtitle) subtitles.add(`${s.view.subtitle.role}: ${s.view.subtitle.text}`);
    },
  });
  controller.connect();
  const started = Date.now();
  const evidence: string[] = [];
  let chip: SelectionChip | null = null;
  let readsWhileBehind = 0;
  let hold = { calls: 0, results: 0, after: { calls: 0, results: 0 }, live: "", liveAfter: "" };
  try {
    controller.start(TASK, MODEL);
    // Mid-way through fizzbuzz.js: rewind about 30 s (to a moment it had lines).
    await waitFor(() => !!snap && snap.editing === "fizzbuzz.js" && (snap.liveDoc?.content.length ?? 0) > 150, 8 * 60_000, "fizzbuzz.js to be half typed");
    const firstInsert = controller.timeline.events.find((e) => e.kind === "insert" && e.path === "fizzbuzz.js")!.t;
    const live = controller.timeline.now();
    const target = Math.max(live - 30_000, firstInsert + (live - firstInsert) / 4);
    // Paused first: a seek keeps the player's state (ADR 054), so it stays there.
    controller.pause();
    await controller.seek(target);
    const past = snap!.view.doc!;
    evidence.push(`Rewound ${formatClock(snap!.playback.behindMs)} (${snap!.playback.behindMs} ms) to ${past.path} at ${past.content.length} chars; live had ${snap!.liveDoc?.content.length} chars.`);
    // While behind, nothing completes and nothing new starts.
    hold = { calls: port.received.length, results: port.tools.length, after: { calls: 0, results: 0 }, live: snap!.liveDoc?.content ?? "", liveAfter: "" };
    const holdFrom = Date.now();
    await new Promise((r) => setTimeout(r, HOLD_MS));
    readsWhileBehind = port.gates.filter((g) => g.result === "approved" && g.answered >= holdFrom).length;
    hold.after = { calls: port.received.length, results: port.tools.length };
    hold.liveAfter = snap!.liveDoc?.content ?? "";
    evidence.push(`Held ${HOLD_MS} ms behind live: calls ${hold.calls}→${hold.after.calls}, results ${hold.results}→${hold.after.results}, live text unchanged=${hold.live === hold.liveAfter}.`);
    // Select the last complete, non-empty line of the past version.
    const lines = past.content.split("\n");
    let line = Math.min(lineCount(past.content), lines.length - 1);
    while (line > 1 && !lines[line - 1]!.trim()) line--;
    line = Math.max(1, line);
    chip = { id: 1, path: past.path, startLine: line, endLine: line, text: sliceLines(past.content, line, line), agoMs: snap!.playback.behindMs };
    evidence.push(`Selected ${past.path}:${line} as it was ${formatClock(chip.agoMs)} ago: ${JSON.stringify(chip.text)}`);
    controller.submit(QUESTION, { selections: [chip] });
    evidence.push(`After sending: behind=${snap!.playback.behind}.`);
    await waitFor(
      () => {
        const s = snap;
        if (!s) return false;
        if (s.waitingQuestion && !answered.includes(s.waitingQuestion)) {
          answered.push(s.waitingQuestion);
          controller.submit("Yes, go ahead.");
        }
        return !s.turnActive;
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
    const interrupted = port.tools.findIndex((t) => t.result.startsWith("INTERRUPTED") && t.result.includes(QUESTION));
    const received = interrupted >= 0 ? port.tools[interrupted]!.result : "";
    const answer = port.tools.find((t, i) => i > interrupted && t.name === "say");
    const answerText = String(answer?.args.text ?? "");
    const shared = words(chip.text).filter((w) => answerText.toLowerCase().includes(w));
    const files = readdirSync(workspace);
    const verify = spawnSync("node", ["--test"], { cwd: workspace, encoding: "utf8" });
    const report = [
      "# Pair Pilot v2 — real Copilot smoke run (AT-14)",
      "",
      `- Date: ${new Date().toISOString()}`,
      `- Model: ${MODEL}; engine: copilot-sdk over the installed Copilot CLI (examples/pair_bridge.rs); voice simulated, UI absent (the player is driven through the controller)`,
      `- Task: "${TASK}"`,
      `- Duration: ${Math.round((Date.now() - started) / 1000)} s; base typing speed 10 cps`,
      `- Files: ${files.join(", ")}`,
      `- node --test exit: ${verify.status}`,
      "",
      "## Player",
      "",
      ...evidence.map((e) => `- ${e}`),
      `- The agent received (the INTERRUPTED result): ${interrupted >= 0 ? "yes" : "no"}`,
      `- Its answer: ${JSON.stringify(answerText)}`,
      `- Words of the selected line in the answer: ${JSON.stringify(shared)}`,
      `- Sentences replayed aloud (1× forward only): ${replayed.length}`,
      `- Built-in reads asked the gate: ${port.gates.length} (${port.gates.filter((g) => g.result === "approved").length} approved); approved while behind: ${readsWhileBehind}`,
      "",
      "## What the agent received",
      "",
      "```",
      received,
      "```",
      "",
      "## Subtitles seen",
      "",
      ...[...subtitles].slice(0, 60).map((t) => `- ${t.replace(/\n/g, " ")}`),
      "",
      "## Tool calls and results",
      "",
      ...port.tools.map((t, i) => `${i + 1}. \`${t.name}\` ${t.args.path ? `(${String(t.args.path)}${t.args.mode ? `, ${String(t.args.mode)}` : ""})` : t.args.command ? `(\`${String(t.args.command)}\`)` : ""} → ${t.result.split("\n")[0]!.slice(0, 220)}`),
      "",
      "## Transcript",
      "",
      ...((snap as PairSnapshot | null)?.transcript ?? []).map((e) => `- **${e.role}**: ${e.text.replace(/\n/g, " ")}`),
      "",
    ].join("\n");
    mkdirSync(join(ROOT, "docs/pair-pilot"), { recursive: true });
    writeFileSync(join(ROOT, "docs/pair-pilot/smoke-run-v2.md"), report.split(ROOT).join("<repo>"));

    expect(hold.after).toEqual({ calls: hold.calls, results: hold.results });
    expect(hold.liveAfter).toBe(hold.live);
    // No built-in read was let through while behind (ADR 052).
    expect(readsWhileBehind).toBe(0);
    expect(interrupted).toBeGreaterThanOrEqual(0);
    expect(received).toContain(`<<<SELECTION ${chip.path}:${chip.startLine}\n${chip.text}\nSELECTION>>>`);
    expect(received).toMatch(/as it was \d+:\d\d ago/);
    expect(answer).toBeDefined();
    expect(shared.length).toBeGreaterThan(0);
    expect(subtitles.size).toBeGreaterThan(2);
    expect(files).toContain("fizzbuzz.js");
    expect(verify.status).toBe(0);
  } finally {
    controller.dispose();
    await new Promise((r) => setTimeout(r, 200));
    child.stdin.end();
    child.kill();
    if (stderr.length) console.log(stderr.join("").slice(-2000));
  }
});
