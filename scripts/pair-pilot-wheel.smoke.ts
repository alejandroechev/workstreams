/**
 * Take the wheel (ADR 055): a REAL pairing in which the navigator takes the
 * wheel mid-session. The real Copilot SDK (through the Rust engine, in the
 * headless `pair_bridge` example) drives the real controller and tool host;
 * the voice is simulated and the UI is absent (the navigator acts through
 * the controller, as the tile does).
 *
 *   cargo build -p workstreams --example pair_bridge   (in src-tauri)
 *   npm run smoke:pair
 *
 * fizzbuzz.js starts without the fifteen case. Once the agent has fixed it,
 * the navigator takes the wheel: the agent's step finishes, then it is held
 * (nothing may complete while the navigator drives). The navigator changes a
 * line the agent wrote and hands back with a note. The agent must not have
 * its held call run, must acknowledge the change, keep it, re-read the file,
 * finish the test, and `node --test` must pass. Evidence goes to
 * docs/pair-pilot/smoke-run-wheel.md.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { PairController, type PairSnapshot } from "../src/domain/pair-pilot/controller";
import { formatClock } from "../src/domain/pair-pilot/timeline";
import { BRIDGE, BridgePort, ROOT, loggingVoice, waitFor } from "./pair-pilot-bridge";

const MODEL = process.env.PAIR_SMOKE_MODEL ?? "claude-opus-5.5";
const TASK =
  "fizzbuzz.js is missing the FizzBuzz case for multiples of 15. Fix it with a small replace_code edit (do not rewrite the file), then add fizzbuzz.test.js with a node:test test covering 3, 5 and 15, then run node --test.";
const TILE = "smoke-wheel";
const HOLD_MS = 6000;
const COMMENT = " // fifteen first: divisible by both three and five";
const NOTE = "I added a comment on your fifteen line. Keep it, and keep going with the test.";

const OLD = `function fizzbuzz(n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    if (i % 3 === 0) out.push("Fizz");
    else if (i % 5 === 0) out.push("Buzz");
    else out.push(String(i));
  }
  return out;
}

module.exports = { fizzbuzz };
`;

test("ADR 055: a real pairing — the navigator takes the wheel, edits the agent's line, hands back; the agent re-reads, acknowledges, finishes, node --test", async () => {
  expect(existsSync(BRIDGE), `build the bridge first: cargo build -p workstreams --example pair_bridge`).toBe(true);
  const workspace = join(ROOT, ".dev/pair-smoke", `wheel-${Date.now()}`);
  mkdirSync(workspace, { recursive: true });
  const file = join(workspace, "fizzbuzz.js");
  writeFileSync(file, OLD);
  const child = spawn(BRIDGE, [], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  const stderr: string[] = [];
  child.stderr.on("data", (d) => stderr.push(String(d)));
  const port = new BridgePort(child, TILE);
  // Every prompt the agent was sent, to see an idle hand back.
  const sends: string[] = [];
  const send = port.send.bind(port);
  port.send = (tileId, req) => {
    sends.push(req.prompt);
    return send(tileId, req);
  };
  const spoken: string[] = [];
  let snap: PairSnapshot | null = null;
  const answered: string[] = [];
  const controller = new PairController({
    tileId: TILE,
    workspace,
    port,
    voice: loggingVoice(spoken),
    replayVoice: { speak: async () => {}, cancel() {}, setMuted() {} },
    initial: { model: MODEL, speed: 30 },
    onChange: (s) => (snap = s),
  });
  controller.connect();
  const started = Date.now();
  const evidence: string[] = [];
  const answerQuestions = () => {
    const s = snap;
    if (s && s.waitingQuestion && !answered.includes(s.waitingQuestion) && s.wheel.state === "agent") {
      answered.push(s.waitingQuestion);
      controller.submit("Yes, go ahead.");
    }
  };
  let hold = { calls: 0, results: 0, after: { calls: 0, results: 0 }, disk: "", diskAfter: "", reads: 0 };
  let handedBackAt = 0;
  let spokenAtHandBack = 0;
  let toolsAtHandBack = 0;
  try {
    controller.start(TASK, MODEL);
    // Once the agent's fifteen fix is on disk, the navigator takes the wheel.
    await waitFor(
      () => {
        answerQuestions();
        return /FizzBuzz/.test(readFileSync(file, "utf8"));
      },
      10 * 60_000,
      "the agent's FizzBuzz fix to be saved",
    );
    // Mid-step if possible: while the agent types its next edit (the test file), so its step must finish first.
    await waitFor(
      () => {
        answerQuestions();
        return snap!.status === "typing" && (snap!.liveDoc?.content.length ?? 0) > 40;
      },
      3 * 60_000,
      "the agent to type its next edit",
    ).catch(() => evidence.push("The agent was not typing within 3 min; took the wheel anyway."));
    const takenAt = Date.now();
    const stateAtTake = `${snap!.status}${snap!.editing ? ` ${snap!.editing}` : ""}`;
    const resultsAtTake = port.tools.length;
    controller.takeWheel();
    evidence.push(`Took the wheel at ${formatClock(snap!.playback.live)} while the agent was ${stateAtTake}: wheel → ${snap!.wheel.state}.`);
    await waitFor(() => snap!.wheel.state === "driving", 5 * 60_000, "the agent's step to finish and hand over");
    const finished = port.tools.slice(resultsAtTake);
    evidence.push(`Driving after ${Math.round((Date.now() - takenAt) / 100) / 10} s; the step in progress finished first: ${finished.map((t) => `\`${t.name}\` → ${t.result.split("\n")[0]!.slice(0, 80)}`).join("; ") || "(none was running)"}.`);
    // Held: nothing completes, nothing is written by the agent, no read is approved.
    hold = { calls: port.received.length, results: port.tools.length, after: { calls: 0, results: 0 }, disk: readFileSync(file, "utf8"), diskAfter: "", reads: 0 };
    const holdFrom = Date.now();
    await new Promise((r) => setTimeout(r, HOLD_MS));
    hold.after = { calls: port.received.length, results: port.tools.length };
    hold.diskAfter = readFileSync(file, "utf8");
    hold.reads = port.gates.filter((g) => g.result === "approved" && g.answered >= holdFrom).length;
    evidence.push(`While driving (${HOLD_MS / 1000} s): calls ${hold.calls}→${hold.after.calls}, results ${hold.results}→${hold.after.results}, file unchanged=${hold.disk === hold.diskAfter}, reads approved ${hold.reads}.`);
    // The navigator changes the agent's fifteen line and hands back with a note.
    await controller.driveOpen("fizzbuzz.js");
    const mine = hold.diskAfter.replace(/^(.*FizzBuzz.*)$/m, (line) => `${line}${COMMENT}`);
    expect(mine).not.toBe(hold.diskAfter);
    controller.driveEdit("fizzbuzz.js", mine);
    await controller.driveFlush();
    expect(readFileSync(file, "utf8")).toBe(mine);
    toolsAtHandBack = port.tools.length;
    spokenAtHandBack = spoken.length;
    handedBackAt = Date.now();
    await controller.handBack(NOTE);
    evidence.push(`Handed back at ${formatClock(snap!.playback.live)} with the note "${NOTE}".`);
    await waitFor(
      () => {
        answerQuestions();
        return !!snap && !snap.turnActive && snap.wheel.state === "agent";
      },
      12 * 60_000,
      "the pairing to finish",
    );
    const ranTests = () => port.tools.some((t) => t.name === "run_command" && /node\s+--test/.test(String(t.args.command)) && /exit code 0/.test(t.result));
    if (!ranTests()) {
      controller.submit("Please run the tests now with node --test.");
      await waitFor(() => !!snap && snap.turnActive, 30_000, "the follow-up turn to start");
      await waitFor(() => !!snap && !snap.turnActive, 6 * 60_000, "the follow-up turn to finish");
    }

    // ---- evidence ----
    const notRun = port.tools.slice(toolsAtHandBack).find((t) => t.result.startsWith("NOT RUN: the navigator took the wheel"));
    const prompt = sends.find((p) => p.startsWith("The navigator drove and changed:"));
    const told = notRun?.result ?? prompt ?? "";
    const readsAfter = port.gates.filter((g) => g.result === "approved" && g.answered >= handedBackAt).length;
    const after = spoken.slice(spokenAtHandBack);
    const acknowledged = after.find((t) => /comment|your (change|edit)|you (added|changed|left)/i.test(t)) ?? null;
    const finalText = readFileSync(file, "utf8");
    const verify = spawnSync("node", ["--test"], { cwd: workspace, encoding: "utf8" });
    const chapters = controller.timeline.chapters();
    const report = [
      "# Take the wheel — real Copilot smoke run (ADR 055)",
      "",
      `- Date: ${new Date().toISOString()}`,
      `- Model: ${MODEL}; engine: copilot-sdk over the installed Copilot CLI (examples/pair_bridge.rs); voice simulated, UI absent (the navigator acts through the controller)`,
      `- Task: "${TASK}"`,
      `- Duration: ${Math.round((Date.now() - started) / 1000)} s`,
      `- node --test exit: ${verify.status}`,
      "",
      "## The drive",
      "",
      ...evidence.map((e) => `- ${e}`),
      `- The agent was told by: ${notRun ? `the NOT RUN result of its held \`${notRun.name}\` call` : prompt ? "a new prompt (it was idle)" : "nothing"}`,
      `- Built-in reads approved after the hand back: ${readsAfter}`,
      `- First acknowledgement: ${acknowledged ? `"${acknowledged}"` : "none"}`,
      `- The navigator's comment kept: ${finalText.includes(COMMENT.trim())}`,
      "",
      "## What the agent was told",
      "",
      "```",
      told,
      "```",
      "",
      "## Chapters",
      "",
      ...chapters.map((c) => `- ${c.index}. **${c.title}**${c.author === "navigator" ? " (you)" : ""} — ${c.file} at ${formatClock(c.t)}: +${c.added} −${c.removed}`),
      "",
      "## Tool calls and results",
      "",
      ...port.tools.map((t, i) => `${i + 1}. \`${t.name}\` ${t.args.path ? `(${String(t.args.path)})` : t.args.command ? `(\`${String(t.args.command)}\`)` : ""} → ${t.result.split("\n")[0]!.slice(0, 220)}`),
      "",
      "## Spoken after the hand back",
      "",
      ...after.map((t) => `- ${t}`),
      "",
      "## Transcript",
      "",
      ...((snap as PairSnapshot | null)?.transcript ?? []).map((e) => `- **${e.role}**: ${e.text.replace(/\n/g, " ")}`),
      "",
    ].join("\n");
    mkdirSync(join(ROOT, "docs/pair-pilot"), { recursive: true });
    writeFileSync(join(ROOT, "docs/pair-pilot/smoke-run-wheel.md"), report.split(ROOT).join("<repo>"));

    // Held while driving: nothing completed or started, the agent wrote nothing, no read ran.
    expect(hold.after.results).toBe(hold.results);
    expect(hold.diskAfter).toBe(hold.disk);
    expect(hold.reads).toBe(0);
    // The agent was told (NOT RUN, or a new prompt when idle), with the diff and the note.
    expect(told).toContain("fizzbuzz.js (modified, +1 −1)");
    expect(told).toContain(COMMENT.trim());
    expect(told).toContain(NOTE);
    // It re-read, acknowledged, kept the change, and finished: the tests pass.
    expect(readsAfter).toBeGreaterThan(0);
    expect(acknowledged).not.toBeNull();
    expect(finalText).toContain(COMMENT.trim());
    expect(chapters.some((c) => c.author === "navigator" && c.file === "fizzbuzz.js")).toBe(true);
    expect(verify.status).toBe(0);
  } finally {
    controller.dispose();
    await new Promise((r) => setTimeout(r, 200));
    child.stdin.end();
    child.kill();
    if (stderr.length) console.log(stderr.join("").slice(-2000));
  }
});
