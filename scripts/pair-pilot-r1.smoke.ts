/**
 * Pair Pilot feedback round 1 (ADR 054): a REAL pairing with the shipped edit
 * transitions. The real Copilot SDK (through the Rust engine, in the headless
 * `pair_bridge` example) drives the real controller and tool host; the voice
 * is simulated and the UI is absent.
 *
 *   cargo build -p workstreams --example pair_bridge   (in src-tauri)
 *   npm run smoke:pair
 *
 * fizzbuzz.js starts without the fifteen case. The agent fixes it with a small
 * edit and adds a test, each edit a chapter: a card, a pause, the narration in
 * full, then typing — only what differs. Mid-way through an edit the navigator
 * presses "start of this edit": while it replays, nothing may complete. The
 * run's evidence goes to docs/pair-pilot/smoke-run-r1.md.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { PairController, type PairSnapshot } from "../src/domain/pair-pilot/controller";
import { formatClock, type TimelineEvent } from "../src/domain/pair-pilot/timeline";
import { BRIDGE, BridgePort, ROOT, loggingVoice, waitFor } from "./pair-pilot-bridge";

const MODEL = process.env.PAIR_SMOKE_MODEL ?? "claude-opus-5.5";
const TASK =
  "fizzbuzz.js is missing the FizzBuzz case for multiples of 15. Fix it with a small replace_code edit (do not rewrite the file), then add fizzbuzz.test.js with a node:test test covering 3, 5 and 15, then run node --test.";
const TILE = "smoke-r1";
const HOLD_MS = 8000;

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

/** Each chapter's beats in the order they happened, and whether a frame came before its typing beat. */
function beatsOf(events: readonly TimelineEvent[]) {
  const out: Array<{ file: string; title: string; phases: string[]; framesBeforeType: number; sentencesBeforeType: number }> = [];
  let cur: (typeof out)[number] | null = null;
  let typing = false;
  for (const e of events) {
    if (e.kind === "chapter") {
      cur = { file: e.file, title: e.title, phases: [], framesBeforeType: 0, sentencesBeforeType: 0 };
      out.push(cur);
      typing = false;
    } else if (cur && e.kind === "phase") {
      cur.phases.push(e.phase);
      if (e.phase === "type") typing = true;
    } else if (cur && !typing && (e.kind === "insert" || e.kind === "delete")) cur.framesBeforeType++;
    else if (cur && !typing && e.kind === "sentence") cur.sentencesBeforeType++;
  }
  return out;
}

test("ADR 054: a real pairing — chapters with cards and narration first, minimal edits, a held replay, node --test", async () => {
  expect(existsSync(BRIDGE), `build the bridge first: cargo build -p workstreams --example pair_bridge`).toBe(true);
  const workspace = join(ROOT, ".dev/pair-smoke", `r1-${Date.now()}`);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "fizzbuzz.js"), OLD);
  const child = spawn(BRIDGE, [], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  const stderr: string[] = [];
  child.stderr.on("data", (d) => stderr.push(String(d)));
  const port = new BridgePort(child, TILE);
  const spoken: string[] = [];
  let snap: PairSnapshot | null = null;
  let thinkingSeen: { lastAction: string | null; reasoning: string | null } | null = null;
  const answered: string[] = [];
  const controller = new PairController({
    tileId: TILE,
    workspace,
    port,
    voice: loggingVoice(spoken),
    replayVoice: { speak: async () => {}, cancel() {}, setMuted() {} },
    // The shipped defaults: a 1.2 s card and narration before typing.
    initial: { model: MODEL, speed: 14 },
    onChange: (s) => {
      snap = s;
      if (s.thinking && (s.thinking.lastAction || s.thinking.reasoning)) thinkingSeen = { lastAction: s.thinking.lastAction, reasoning: s.thinking.reasoning ?? thinkingSeen?.reasoning ?? null };
    },
  });
  controller.connect();
  const started = Date.now();
  const evidence: string[] = [];
  let hold = { calls: 0, results: 0, after: { calls: 0, results: 0 }, live: "", liveAfter: "", reads: 0, chapter: 0 };
  try {
    controller.start(TASK, MODEL);
    // Mid-way through the second edit (the test file), press "start of this edit".
    await waitFor(() => !!snap && snap.playback.chapters.length >= 2 && snap.editing !== null && (snap.liveDoc?.content.length ?? 0) > 120, 10 * 60_000, "the second edit to be typing");
    hold = { calls: port.received.length, results: port.tools.length, after: { calls: 0, results: 0 }, live: snap!.liveDoc?.content ?? "", liveAfter: "", reads: 0, chapter: 0 };
    const holdFrom = Date.now();
    await controller.restartEdit();
    hold.chapter = snap!.playback.chapter?.index ?? 0;
    evidence.push(`"Start of this edit" at ${formatClock(snap!.playback.live)}: replaying edit ${hold.chapter} from its card, ${formatClock(snap!.playback.behindMs)} behind; stage ${snap!.view.stage?.phase ?? "none"}.`);
    await new Promise((r) => setTimeout(r, Math.min(HOLD_MS, Math.max(1000, snap!.playback.behindMs - 1000))));
    hold.reads = port.gates.filter((g) => g.result === "approved" && g.answered >= holdFrom && g.answered <= Date.now()).length;
    hold.after = { calls: port.received.length, results: port.tools.length };
    hold.liveAfter = snap!.liveDoc?.content ?? "";
    evidence.push(`While replaying: calls ${hold.calls}→${hold.after.calls}, results ${hold.results}→${hold.after.results}, live text unchanged=${hold.live === hold.liveAfter}, reads approved ${hold.reads}.`);
    controller.goLive();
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
      controller.submit("Please run the tests now with node --test.");
      await waitFor(() => !!snap && snap.turnActive, 30_000, "the follow-up turn to start");
      await waitFor(() => !!snap && !snap.turnActive, 6 * 60_000, "the follow-up turn to finish");
    }

    // ---- evidence ----
    const beats = beatsOf(controller.timeline.events);
    const chapters = controller.timeline.chapters();
    const edits = port.tools.filter((t) => t.name === "type_code" || t.name === "replace_code");
    const titled = edits.filter((t) => typeof t.args.title === "string" && String(t.args.title).trim()).length;
    // Minimal typing: what the fizzbuzz.js edits erased and typed, against a full retype.
    const fizzOpen = controller.timeline.events.findIndex((e) => e.kind === "chapter" && e.file === "fizzbuzz.js");
    const fizzEnd = controller.timeline.events.findIndex((e, i) => i > fizzOpen && (e.kind === "saved" || e.kind === "rollback") && "path" in e && e.path === "fizzbuzz.js");
    const fizzFrames = controller.timeline.events.slice(fizzOpen, fizzEnd).filter((e) => (e.kind === "insert" || e.kind === "delete") && e.path === "fizzbuzz.js");
    const typedChars = fizzFrames.reduce((n, e) => n + (e.kind === "insert" ? e.text.length : e.kind === "delete" ? e.to - e.from : 0), 0);
    const fizzEdit = edits.find((t) => String(t.args.path) === "fizzbuzz.js");
    const fullRetype = fizzEdit ? String(fizzEdit.args.find ?? OLD).length + String(fizzEdit.args.replace ?? fizzEdit.args.code ?? "").length : 0;
    const files = readdirSync(workspace);
    const verify = spawnSync("node", ["--test"], { cwd: workspace, encoding: "utf8" });
    const report = [
      "# Pair Pilot feedback round 1 — real Copilot smoke run (ADR 054)",
      "",
      `- Date: ${new Date().toISOString()}`,
      `- Model: ${MODEL}; engine: copilot-sdk over the installed Copilot CLI (examples/pair_bridge.rs); voice simulated, UI absent (the player is driven through the controller)`,
      `- Task: "${TASK}"`,
      `- Duration: ${Math.round((Date.now() - started) / 1000)} s; base typing speed 14 cps; pause between edits 1.2 s; narrate before typing on`,
      `- Files: ${files.join(", ")}`,
      `- node --test exit: ${verify.status}`,
      "",
      "## Chapters",
      "",
      ...chapters.map((c) => `- ${c.index}. **${c.title}** — ${c.file} (${c.mode}, lines ${c.startLine}–${c.endLine}) at ${formatClock(c.t)}: +${c.added} −${c.removed}`),
      `- Edits with the agent's own title: ${titled} of ${edits.length}`,
      "",
      "## Beats per edit",
      "",
      ...beats.map((b, i) => `- ${i + 1}. ${b.file}: ${b.phases.join(" → ")}; frames before typing: ${b.framesBeforeType}; sentences spoken before typing: ${b.sentencesBeforeType}`),
      "",
      "## Minimal typing",
      "",
      `- fizzbuzz.js edit: ${fizzEdit?.name ?? "none"}; characters erased + typed: ${typedChars}; a full erase-and-retype would be ${fullRetype}`,
      "",
      "## The held replay",
      "",
      ...evidence.map((e) => `- ${e}`),
      "",
      "## Thinking",
      "",
      `- Last thinking card seen: ${JSON.stringify(thinkingSeen)}`,
      "",
      "## Tool calls and results",
      "",
      ...port.tools.map((t, i) => `${i + 1}. \`${t.name}\` ${t.args.path ? `(${String(t.args.path)}${t.args.title ? `, "${String(t.args.title)}"` : ""})` : t.args.command ? `(\`${String(t.args.command)}\`)` : ""} → ${t.result.split("\n")[0]!.slice(0, 220)}`),
      "",
      "## Transcript",
      "",
      ...((snap as PairSnapshot | null)?.transcript ?? []).map((e) => `- **${e.role}**: ${e.text.replace(/\n/g, " ")}`),
      "",
    ].join("\n");
    mkdirSync(join(ROOT, "docs/pair-pilot"), { recursive: true });
    writeFileSync(join(ROOT, "docs/pair-pilot/smoke-run-r1.md"), report.split(ROOT).join("<repo>"));

    // The rewind hold still holds (ADR 052): nothing completed or started while replaying.
    expect(hold.after).toEqual({ calls: hold.calls, results: hold.results });
    expect(hold.liveAfter).toBe(hold.live);
    expect(hold.reads).toBe(0);
    expect(hold.chapter).toBeGreaterThan(0);
    // Every edit: a card, the narration in full, then typing; nothing typed before.
    expect(beats.length).toBeGreaterThanOrEqual(2);
    for (const b of beats) {
      expect(b.phases.slice(0, 1)).toEqual(["card"]);
      expect(b.phases).toContain("type");
      expect(b.framesBeforeType).toBe(0);
    }
    expect(beats.some((b) => b.phases.includes("narrate") && b.sentencesBeforeType > 0)).toBe(true);
    // Chapters with titles; the fizzbuzz.js fix typed far less than a full retype.
    expect(chapters.every((c) => c.title.trim().length > 0)).toBe(true);
    expect(titled).toBeGreaterThan(0);
    expect(typedChars).toBeGreaterThan(0);
    expect(typedChars).toBeLessThan(fullRetype / 2);
    expect(files).toEqual(expect.arrayContaining(["fizzbuzz.js", "fizzbuzz.test.js"]));
    expect(verify.status).toBe(0);
  } finally {
    controller.dispose();
    await new Promise((r) => setTimeout(r, 200));
    child.stdin.end();
    child.kill();
    if (stderr.length) console.log(stderr.join("").slice(-2000));
  }
});
